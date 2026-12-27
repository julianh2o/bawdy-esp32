"""Pattern assistant: an LLM chat that writes and edits Lua patterns, for the editor's chat panel.

Talks to any OpenAI-compatible chat-completions API, so the same code works with a local Ollama server
(``http://<host>:11434/v1``), DeepSeek's API (``https://api.deepseek.com``), or any other compatible provider.
Configured with environment variables (or the matching ``sequencer.py`` flags):

    ASSISTANT_BASE_URL   API root, e.g. http://10.10.0.40:11434/v1 (unset: the assistant is off)
    ASSISTANT_MODEL      model name, e.g. qwen3-coder:30b or deepseek-chat
    ASSISTANT_API_KEY    bearer token, if the provider needs one (Ollama doesn't)
    ASSISTANT_TIMEOUT    seconds a whole reply may take before it's cut off (default 600)
    ASSISTANT_REASONING_EFFORT  how hard a thinking model thinks: none, low, medium or high; unset = the model's
                         default. Sent as ``reasoning_effort``, which Ollama and DeepSeek both accept.
    ASSISTANT_DISPLAY_NAME  name shown in the editor (default: the model)
    STRATA_BASE_URL      a preferred provider, e.g. Strata on kvasir (http://10.10.0.40:8080/v1); used whenever it's
                         healthy, with the ASSISTANT_* provider as the fallback. Also STRATA_MODEL (default
                         ``qwen3.8-flash-next``, which matches whichever quant Strata has loaded), STRATA_API_KEY,
                         STRATA_REASONING_EFFORT, STRATA_DISPLAY_NAME.

Each provider's health is a cheap ``GET {base_url}/models`` (cached 15 s): down, a rejected key, or the model not
being served/loaded all count as unhealthy, and a request goes to the first healthy provider.

The browser never sees the key or the provider URL: it posts the conversation and the editor's code to
``/api/assistant/chat`` and gets the reply streamed back as server-sent events.
"""

from __future__ import annotations

import json
import os
import re
import time
import threading
from datetime import datetime, timezone
import urllib.error
import urllib.request
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Iterator, Mapping
from urllib.parse import urlparse

PROMPT_FILE = Path(__file__).resolve().parent / "assistant_prompt.md"

MAX_MESSAGES = 40  # conversation turns kept per request (the oldest are dropped)
MAX_MESSAGE_CHARS = 20_000  # per message, to keep a runaway paste from blowing the context
MAX_SOURCE_CHARS = 30_000
CONNECT_TIMEOUT = 600.0  # a local model can take minutes to load into VRAM before the first token
HEALTH_TTL = 15.0
PROBE_TIMEOUT = 3.0
# Strata (kvasir) serves Qwen3.8 Flash Next under an id that names its quant; the family name matches any of them.
STRATA_DEFAULT_MODEL = "qwen3.8-flash-next"
_health_cache: dict[tuple[str, str, str], tuple[float, dict[str, Any]]] = {}
_health_lock = threading.Lock()

_THINK_RE = re.compile(r"<think>.*?(</think>|$)", re.S)


@dataclass(frozen=True)
class AssistantProvider:
    name: str
    display_name: str
    base_url: str
    model: str
    api_key: str = ""
    reasoning_effort: str = ""
    temperature: float = 0.3
    timeout: float = 600.0

    @property
    def enabled(self) -> bool:
        return bool(self.base_url and self.model)


@dataclass(frozen=True)
class AssistantConfig:
    base_url: str = ""
    model: str = ""
    api_key: str = ""
    temperature: float = 0.3
    timeout: float = 600.0  # whole reply, including thinking; stops a model stuck in a reasoning loop
    reasoning_effort: str = ""  # "" leaves the model's default
    display_name: str = ""
    strata_base_url: str = ""
    strata_model: str = ""
    strata_api_key: str = ""
    strata_reasoning_effort: str = ""
    strata_display_name: str = ""

    @property
    def providers(self) -> list[AssistantProvider]:
        result = []
        if self.strata_base_url:
            result.append(AssistantProvider("strata", self.strata_display_name or "Qwen3.8 Flash Next (Strata)", self.strata_base_url,
                self.strata_model or STRATA_DEFAULT_MODEL, self.strata_api_key, self.strata_reasoning_effort, self.temperature,
                self.timeout))
        if self.base_url and self.model:
            result.append(AssistantProvider("local", self.display_name or self.model, self.base_url, self.model,
                self.api_key, self.reasoning_effort, self.temperature, self.timeout))
        return result

    @classmethod
    def from_env(cls, environ: Mapping[str, str] | None = None) -> AssistantConfig:
        env: Mapping[str, str] = os.environ if environ is None else environ
        return cls(
            base_url=(env.get("ASSISTANT_BASE_URL") or "").strip().rstrip("/"),
            model=(env.get("ASSISTANT_MODEL") or "").strip(),
            api_key=(env.get("ASSISTANT_API_KEY") or "").strip(),
            temperature=float(env.get("ASSISTANT_TEMPERATURE") or 0.3),
            timeout=float(env.get("ASSISTANT_TIMEOUT") or 600),
            reasoning_effort=(env.get("ASSISTANT_REASONING_EFFORT") or "").strip().lower(),
            display_name=(env.get("ASSISTANT_DISPLAY_NAME") or "").strip(),
            strata_base_url=(env.get("STRATA_BASE_URL") or "").strip().rstrip("/"),
            strata_model=(env.get("STRATA_MODEL") or "").strip(),
            strata_api_key=(env.get("STRATA_API_KEY") or "").strip(),
            strata_reasoning_effort=(env.get("STRATA_REASONING_EFFORT") or "").strip().lower(),
            strata_display_name=(env.get("STRATA_DISPLAY_NAME") or "").strip(),
        )

    def describe(self) -> dict[str, Any]:
        """What the browser may know: whether it's on, the model and the provider's host (no key, no path)."""
        active = self.active()
        provider, health = active if active else (self.providers[0] if self.providers else None, None)
        return {
            "enabled": self.enabled,
            "model": (health or {}).get("model") or (provider.model if provider else ""),
            "provider": (urlparse(provider.base_url).hostname or "") if provider else "",
            "display_name": provider.display_name if provider else "",
        }

    @property
    def enabled(self) -> bool:
        return bool(self.providers)

    def active(self, force: bool = False) -> tuple[AssistantProvider, dict[str, Any]] | None:
        """The first healthy provider (highest priority first) and its health, or None when every one is down."""
        for provider in self.providers:
            health = provider_health(provider, force=force)
            if health["healthy"]:
                return provider, health
        return None

    def active_provider(self) -> AssistantProvider | None:
        active = self.active()
        return active[0] if active else None

    def status(self) -> dict[str, Any]:
        results = [(p, provider_health(p)) for p in self.providers]
        active = next(((p, h) for p, h in results if h["healthy"]), None)
        return {"enabled": self.enabled,
                "active": ({"name": active[0].name, "display_name": active[0].display_name, "model": active[1]["model"],
                            "healthy": True} if active else None),
                "providers": [{"name": p.name, "display_name": p.display_name, "healthy": h["healthy"],
                               "reason": h["reason"], "checked_at": h["checked_at"]} for p, h in results]}


def _pick_model(wanted: str, served: list[str]) -> str | None:
    """The served model id to request for the configured ``wanted`` name, or None if the server doesn't have it.

    Exact id first, then an Ollama tag (``name:latest``), then a family prefix: Strata serves one model under a long
    id (``qwen3.8-flash-next-unsloth-ud-q4_k_xl``), so ``qwen3.8-flash-next`` keeps working when its quant changes.
    A server that lists exactly one model (Strata) gets that model even when the configured name has gone stale.
    """
    if not served:
        return wanted  # nothing listed (or an unparseable list): trust the config
    w = wanted.lower()
    for test in (lambda s: s == w, lambda s: s.startswith(w + ":"), lambda s: s.startswith(w + "-")):
        hit = next((s for s in served if test(s.lower())), None)
        if hit:
            return hit
    return served[0] if len(served) == 1 else None


def _probe(provider: AssistantProvider) -> tuple[bool, str, str]:
    """GET {base_url}/models once: (healthy, model id to request, reason when not healthy)."""
    req = urllib.request.Request(f"{provider.base_url}/models", method="GET")
    if provider.api_key:
        req.add_header("Authorization", f"Bearer {provider.api_key}")
    try:
        with urllib.request.urlopen(req, timeout=PROBE_TIMEOUT) as response:
            if not 200 <= response.status < 300:
                return False, provider.model, f"HTTP {response.status}"
            try:
                listing = json.loads(response.read() or b"{}")
            except (ValueError, AttributeError, TypeError):
                listing = {}
    except urllib.error.HTTPError as e:
        return False, provider.model, ("API key rejected" if e.code in (401, 403) else f"HTTP {e.code}")
    except Exception as e:  # refused, timed out, DNS: the server is down or unreachable
        return False, provider.model, f"unreachable ({getattr(e, 'reason', e)})"
    entries = [m for m in (listing.get("data") or []) if isinstance(m, dict) and m.get("id")] if isinstance(listing, dict) else []
    model = _pick_model(provider.model, [str(m["id"]) for m in entries])
    if model is None:
        return False, provider.model, f"model {provider.model} isn't served there"
    state = next((m.get("status") for m in entries if m["id"] == model), None)
    state = state.get("value") if isinstance(state, dict) else state
    if isinstance(state, str) and state.lower() not in ("loaded", "ready"):
        return False, model, f"model {state}"  # Strata reports loading/unloaded here
    return True, model, ""


def provider_health(provider: AssistantProvider, force: bool = False) -> dict[str, Any]:
    """Cached health of one provider: ``{healthy, model, reason, checked_at}`` (re-probed after HEALTH_TTL)."""
    key = (provider.base_url, provider.model, provider.api_key)
    now = time.monotonic()
    with _health_lock:
        cached = _health_cache.get(key)
        if cached and not force and now - cached[0] < HEALTH_TTL:
            return dict(cached[1])
        healthy, model, reason = _probe(provider)
        result = {"healthy": healthy, "model": model, "reason": reason, "checked_at": datetime.now(timezone.utc).isoformat()}
        _health_cache[key] = (time.monotonic(), result)
        return dict(result)


def mark_unhealthy(provider: AssistantProvider, reason: str) -> None:
    """Record a failure seen mid-request so the next request (and the UI badge) skip this provider until re-probed."""
    with _health_lock:
        _health_cache[(provider.base_url, provider.model, provider.api_key)] = (time.monotonic(), {
            "healthy": False, "model": provider.model, "reason": reason, "checked_at": datetime.now(timezone.utc).isoformat()})


class AssistantError(Exception):
    """The provider couldn't be reached or returned an error."""


def system_prompt() -> str:
    return PROMPT_FILE.read_text(encoding="utf-8")


def build_messages(history: list[dict[str, Any]], source: str = "", name: str = "") -> list[dict[str, str]]:
    """System prompt + the conversation, with the editor's current code attached to the last user message.

    ``history`` is the browser's transcript: ``[{"role": "user"|"assistant", "content": str}, ...]`` ending with a
    user message. Other roles and empty messages are dropped; long ones are cut.
    """
    turns: list[dict[str, str]] = []
    for m in history[-MAX_MESSAGES:]:
        if not isinstance(m, dict) or m.get("role") not in ("user", "assistant"):
            continue
        content = str(m.get("content") or "").strip()
        if not content:
            continue
        if m["role"] == "assistant":
            content = _THINK_RE.sub("", content).strip()  # don't feed reasoning back in
        turns.append({"role": m["role"], "content": content[:MAX_MESSAGE_CHARS]})
    if not turns or turns[-1]["role"] != "user":
        raise ValueError("The conversation must end with a user message.")

    if source.strip():
        label = f"pattern `{name}`" if name else "an unsaved pattern"
        code = source[:MAX_SOURCE_CHARS]
        turns[-1] = {
            "role": "user",
            "content": f"{turns[-1]['content']}\n\n---\nThe editor currently holds {label}:\n```lua\n{code}\n```",
        }
    return [{"role": "system", "content": system_prompt()}, *turns]


def _parse_sse_line(line: str) -> dict[str, Any] | None:
    line = line.strip()
    if not line.startswith("data:"):
        return None
    data = line[5:].strip()
    if data == "[DONE]":
        return {"done": True}
    try:
        return json.loads(data)
    except json.JSONDecodeError:
        return None


def stream_chat(config: AssistantConfig, messages: list[dict[str, str]]) -> Iterator[dict[str, str]]:
    """Yield ``{"type": "text"|"reasoning", "text": ...}`` chunks from a streaming chat completion.

    Reasoning models send their thinking separately (``reasoning_content`` on DeepSeek, ``reasoning`` on Ollama);
    it's passed on as "reasoning" so the UI can show progress without mixing it into the answer.
    """
    if not config.enabled:
        raise AssistantError("The assistant isn't configured (set ASSISTANT_BASE_URL and ASSISTANT_MODEL).")
    tried: list[str] = []
    for provider in config.providers:
        health = provider_health(provider)
        if not health["healthy"]:
            tried.append(f"{provider.display_name}: {health['reason'] or 'down'}")
            continue
        try:
            yield {"type": "status", "text": f"Waiting for {provider.display_name}…"}
            resp = _open_chat(provider, health["model"], messages)
        except _ProviderDown as e:  # it died between the probe and now: note it and fall through to the next one
            mark_unhealthy(provider, str(e))
            tried.append(f"{provider.display_name}: {e}")
            continue
        yield from _read_stream(resp, provider, health["model"], time.monotonic() + config.timeout)
        return
    raise AssistantError("No AI provider is currently reachable (" + "; ".join(tried) + ").")


class _ProviderDown(Exception):
    """The provider couldn't be reached at all (as opposed to answering with an error)."""


def _open_chat(provider: AssistantProvider, model: str, messages: list[dict[str, str]]):
    payload: dict[str, Any] = {
        "model": model,
        "messages": messages,
        "stream": True,
        "temperature": provider.temperature,
    }
    if provider.reasoning_effort:
        payload["reasoning_effort"] = provider.reasoning_effort
    body = json.dumps(payload).encode("utf-8")
    req = urllib.request.Request(f"{provider.base_url}/chat/completions", data=body, method="POST")
    req.add_header("Content-Type", "application/json")
    req.add_header("Accept", "text/event-stream")
    if provider.api_key:
        req.add_header("Authorization", f"Bearer {provider.api_key}")
    try:
        return urllib.request.urlopen(req, timeout=min(CONNECT_TIMEOUT, provider.timeout))
    except urllib.error.HTTPError as e:
        detail = e.read().decode("utf-8", "replace")[:500]
        try:
            detail = json.loads(detail).get("error", {}).get("message") or detail
        except (ValueError, AttributeError):
            pass
        raise AssistantError(f"{model}: HTTP {e.code}: {detail}") from e
    except (urllib.error.URLError, ConnectionError) as e:
        raise _ProviderDown(f"unreachable ({getattr(e, 'reason', e)})") from e
    except (TimeoutError, OSError) as e:
        raise AssistantError(f"Can't reach the model at {urlparse(provider.base_url).hostname}: {e}") from e


def _read_stream(resp, provider: AssistantProvider, model: str, deadline: float) -> Iterator[dict[str, str]]:
    with resp:
        for raw in resp:
            if time.monotonic() > deadline:
                raise AssistantError(f"{model} took longer than {provider.timeout:.0f} s; stopped.")
            event = _parse_sse_line(raw.decode("utf-8", "replace"))
            if event is None:
                continue
            if event.get("done"):
                return
            if event.get("error"):
                err = event["error"]
                raise AssistantError(err.get("message") if isinstance(err, dict) else str(err))
            for choice in event.get("choices") or []:
                delta = choice.get("delta") or {}
                thinking = delta.get("reasoning_content") or delta.get("reasoning")
                if thinking:
                    yield {"type": "reasoning", "text": thinking}
                if delta.get("content"):
                    yield {"type": "text", "text": delta["content"]}
