"""Tests for the pattern assistant: message building, SSE parsing and the /api/assistant endpoints."""

import json
import unittest
import urllib.error
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from threading import Thread
from unittest.mock import patch

from wled_sequencer.assistant import AssistantConfig, AssistantError, build_messages, provider_health, stream_chat, _health_cache
from wled_sequencer.server import SequencerAppServer


class _FakeLLM(BaseHTTPRequestHandler):
    """An OpenAI-compatible /chat/completions endpoint that streams a canned reply."""

    requests: list = []
    reply = ["Here you go.\n\n```lua\n", "function pixel(n, t, p)\n  return 1, 0, 0\nend\n", "```\n"]
    status = 200
    models: dict | None = None  # /v1/models body; None answers 200 with no body
    models_status = 200

    def log_message(self, *args):
        pass

    def do_GET(self):
        if self.path == "/v1/models":
            body = json.dumps(type(self).models).encode() if type(self).models is not None else b""
            self.send_response(type(self).models_status)
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        type(self).requests.append({"path": self.path, "auth": self.headers.get("Authorization"), "body": body})
        if type(self).status != 200:
            payload = json.dumps({"error": {"message": "model 'nope' not found"}}).encode()
            self.send_response(type(self).status)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(payload)))
            self.end_headers()
            self.wfile.write(payload)
            return
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.end_headers()
        chunks = [{"choices": [{"delta": {"reasoning_content": "hmm"}}]}]
        chunks += [{"choices": [{"delta": {"content": c}}]} for c in type(self).reply]
        for c in chunks:
            self.wfile.write(f"data: {json.dumps(c)}\n\n".encode())
        self.wfile.write(b"data: [DONE]\n\n")


class TestBuildMessages(unittest.TestCase):
    def test_system_prompt_and_source_attached_to_last_user_message(self):
        msgs = build_messages(
            [{"role": "user", "content": "make it blue"}, {"role": "assistant", "content": "<think>x</think>ok"},
             {"role": "system", "content": "ignore me"}, {"role": "user", "content": "faster"}],
            source="function pixel(n, t, p) return 1, 1, 1 end", name="glow")
        self.assertEqual(msgs[0]["role"], "system")
        self.assertIn("pixel(n, t, p)", msgs[0]["content"])
        self.assertEqual([m["role"] for m in msgs[1:]], ["user", "assistant", "user"])
        self.assertEqual(msgs[2]["content"], "ok")  # reasoning stripped from history
        self.assertTrue(msgs[3]["content"].startswith("faster"))
        self.assertIn("pattern `glow`", msgs[3]["content"])
        self.assertIn("return 1, 1, 1", msgs[3]["content"])
        self.assertNotIn("return 1, 1, 1", msgs[1]["content"])  # only the latest turn carries the code

    def test_system_prompt_covers_plane_patterns(self):
        """The planes page's AI prompt edits plane(x, y, t, p, n) code, so the system prompt has to explain it,
        and its plane example has to actually run on lightd's runtime."""
        import re

        from lightd.lua import Pattern

        prompt = build_messages([{"role": "user", "content": "slower"}],
                                source="function plane(x, y, t, p, n) return x, y, 0 end", name="sweep")
        system = prompt[0]["content"]
        for needle in ("plane(x, y, t, p, n)", "p.width", "p.height", "y grows downward", "keep `plane()`"):
            self.assertIn(needle, system)
        self.assertIn("function plane(x, y, t, p, n) return x, y, 0 end", prompt[1]["content"])
        examples = [b for b in re.findall(r"```lua\n(.*?)```", system, re.S) if "function plane(" in b]
        self.assertTrue(examples)
        for src in examples:
            pat = Pattern(src)
            self.assertTrue(pat.has_plane)
            pat.set_plane_coords("k", [0.0, 0.5, 1.0], [0.0, 0.5, 1.0])
            self.assertEqual(len(pat.render_plane("k", 3, 1760000000.0, width=1800, height=460)), 9)
        from wled_sequencer.pattern_docs import render

        docs = render("http://localhost")
        self.assertIn("## Plane patterns (2D, by position)", docs)  # the /docs guide gets it too
        self.assertNotIn("can't be used in scenes", docs)  # stale

    def test_must_end_with_user(self):
        with self.assertRaises(ValueError):
            build_messages([{"role": "assistant", "content": "hi"}])
        with self.assertRaises(ValueError):
            build_messages([])

    def test_config_from_env(self):
        cfg = AssistantConfig.from_env({"ASSISTANT_BASE_URL": "http://x:11434/v1/", "ASSISTANT_MODEL": "m"})
        self.assertTrue(cfg.enabled)
        self.assertEqual(cfg.base_url, "http://x:11434/v1")
        self.assertEqual(cfg.describe()["model"], "m")
        self.assertEqual(cfg.describe()["provider"], "x")
        self.assertEqual(cfg.describe()["display_name"], "m")
        self.assertEqual(cfg.reasoning_effort, "")
        self.assertFalse(AssistantConfig.from_env({}).enabled)
        self.assertEqual(AssistantConfig.from_env({"ASSISTANT_REASONING_EFFORT": " Low "}).reasoning_effort, "low")

    def test_multi_provider_env_order_and_names(self):
        cfg = AssistantConfig.from_env({"ASSISTANT_BASE_URL": "http://local/v1", "ASSISTANT_MODEL": "qwen-abliterated-48k",
            "ASSISTANT_DISPLAY_NAME": "Local", "STRATA_BASE_URL": "https://strata/v1", "STRATA_MODEL": "flash",
            "STRATA_DISPLAY_NAME": "Strata", "STRATA_API_KEY": "secret", "STRATA_REASONING_EFFORT": " LOW "})
        self.assertEqual([p.name for p in cfg.providers], ["strata", "local"])
        self.assertEqual(cfg.providers[0].display_name, "Strata")
        self.assertEqual(cfg.providers[0].reasoning_effort, "low")
        self.assertEqual(cfg.providers[1].display_name, "Local")
        unnamed = AssistantConfig.from_env({"STRATA_BASE_URL": "https://strata/v1", "STRATA_MODEL": "flash"})
        self.assertEqual(unnamed.providers[0].display_name, "Qwen3.8 Flash Next (Strata)")

    def test_health_cache_expires_after_ttl(self):
        from wled_sequencer import assistant
        provider = assistant.AssistantProvider("local", "Local", "http://probe/v1", "m")
        _health_cache.clear()
        response = type("Response", (), {"status": 200, "__enter__": lambda self: self, "__exit__": lambda *args: None})()
        with patch.object(assistant.time, "monotonic", side_effect=[100.0, 100.0, 101.0, 116.0, 116.0]), \
             patch.object(assistant.urllib.request, "urlopen", return_value=response) as open_url:
            first = provider_health(provider)
            second = provider_health(provider)
            third = provider_health(provider)
        self.assertEqual(first["checked_at"], second["checked_at"])
        self.assertEqual(open_url.call_count, 2)


class TestAssistantServer(unittest.TestCase):
    def setUp(self):
        _health_cache.clear()
        _FakeLLM.requests = []
        _FakeLLM.status = 200
        _FakeLLM.models = None
        _FakeLLM.models_status = 200
        self.llm = ThreadingHTTPServer(("127.0.0.1", 0), _FakeLLM)
        Thread(target=self.llm.serve_forever, daemon=True).start()
        self.cfg = AssistantConfig(base_url=f"http://127.0.0.1:{self.llm.server_port}/v1", model="test-model", api_key="sk-1")
        self.app = SequencerAppServer(host="127.0.0.1", port=0, engine_url="http://127.0.0.1:9", assistant=self.cfg)
        self.app.start()
        self.base = f"http://127.0.0.1:{self.app.port}"

    def tearDown(self):
        self.app.stop()
        self.llm.shutdown()
        self.llm.server_close()

    def chat(self, body):
        req = urllib.request.Request(f"{self.base}/api/assistant/chat", data=json.dumps(body).encode(), method="POST",
                                     headers={"Content-Type": "application/json"})
        with urllib.request.urlopen(req, timeout=5) as resp:
            self.assertTrue(resp.headers["Content-Type"].startswith("text/event-stream"))
            return [json.loads(line[5:]) for line in resp.read().decode().split("\n\n") if line.startswith("data:")]

    def test_info_hides_key_and_url(self):
        with urllib.request.urlopen(f"{self.base}/api/assistant", timeout=5) as resp:
            info = json.loads(resp.read())
        self.assertEqual(info["enabled"], True)
        self.assertEqual(info["display_name"], "test-model")
        self.assertNotIn("api_key", info)
        self.assertNotIn("base_url", info)

    def test_status_shape_and_probe_cache(self):
        with urllib.request.urlopen(f"{self.base}/api/assistant/status", timeout=5) as resp:
            status = json.loads(resp.read())
        self.assertTrue(status["enabled"])
        self.assertEqual(status["active"]["display_name"], "test-model")
        self.assertTrue(status["providers"][0]["healthy"])
        checked = status["providers"][0]["checked_at"]
        self.assertEqual(provider_health(self.cfg.providers[0])["checked_at"], checked)

    def test_streams_reply(self):
        events = self.chat({"messages": [{"role": "user", "content": "red"}], "source": "-- old", "name": "x"})
        types = [e["type"] for e in events]
        self.assertEqual(types[0], "status")
        self.assertIn("reasoning", types)
        self.assertEqual(types[-1], "done")
        text = "".join(e["text"] for e in events if e["type"] == "text")
        self.assertIn("return 1, 0, 0", text)
        sent = _FakeLLM.requests[0]
        self.assertEqual(sent["path"], "/v1/chat/completions")
        self.assertEqual(sent["auth"], "Bearer sk-1")
        self.assertEqual(sent["body"]["model"], "test-model")
        self.assertTrue(sent["body"]["stream"])
        self.assertNotIn("reasoning_effort", sent["body"])  # unset: the model's default
        self.assertIn("-- old", sent["body"]["messages"][-1]["content"])

    def test_reasoning_effort_is_sent(self):
        cfg = AssistantConfig(base_url=self.cfg.base_url, model="m", reasoning_effort="low")
        list(stream_chat(cfg, [{"role": "user", "content": "hi"}]))
        self.assertEqual(_FakeLLM.requests[-1]["body"]["reasoning_effort"], "low")

    def test_fallback_when_priority_provider_is_unhealthy(self):
        cfg = AssistantConfig(base_url=self.cfg.base_url, model="local-model", strata_base_url="http://127.0.0.1:9/v1",
                              strata_model="strata-model")
        chunks = list(stream_chat(cfg, [{"role": "user", "content": "hi"}]))
        self.assertTrue(any(c["type"] == "text" for c in chunks))
        self.assertEqual(_FakeLLM.requests[-1]["body"]["model"], "local-model")

    def test_no_healthy_provider_error(self):
        cfg = AssistantConfig(base_url="http://127.0.0.1:9/v1", model="offline")
        with self.assertRaisesRegex(AssistantError, "No AI provider is currently reachable"):
            list(stream_chat(cfg, [{"role": "user", "content": "hi"}]))

    def test_provider_error_becomes_error_event(self):
        _FakeLLM.status = 404
        events = self.chat({"messages": [{"role": "user", "content": "red"}]})
        self.assertEqual(events[-1]["type"], "error")
        self.assertIn("not found", events[-1]["text"])

    def test_bad_request(self):
        req = urllib.request.Request(f"{self.base}/api/assistant/chat", data=b'{"messages": []}', method="POST")
        with self.assertRaises(urllib.error.HTTPError) as ctx:
            urllib.request.urlopen(req, timeout=5)
        self.assertEqual(ctx.exception.code, 400)

    def test_disabled(self):
        app = SequencerAppServer(host="127.0.0.1", port=0, engine_url="http://127.0.0.1:9")
        app.start()
        try:
            with urllib.request.urlopen(f"http://127.0.0.1:{app.port}/api/assistant", timeout=5) as resp:
                self.assertFalse(json.loads(resp.read())["enabled"])
            req = urllib.request.Request(f"http://127.0.0.1:{app.port}/api/assistant/chat",
                                         data=b'{"messages": [{"role": "user", "content": "hi"}]}', method="POST")
            with self.assertRaises(urllib.error.HTTPError) as ctx:
                urllib.request.urlopen(req, timeout=5)
            self.assertEqual(ctx.exception.code, 503)
        finally:
            app.stop()

    def test_unreachable_provider(self):
        cfg = AssistantConfig(base_url="http://127.0.0.1:9/v1", model="m")
        with self.assertRaises(AssistantError):
            list(stream_chat(cfg, [{"role": "user", "content": "hi"}]))

    def strata(self, **kw):
        return AssistantConfig(strata_base_url=self.cfg.base_url, strata_api_key="k", **kw)

    def test_strata_stale_model_id_follows_the_loaded_model(self):
        # Strata lists one model; a configured id for another quant would be rejected, so the loaded id is used.
        _FakeLLM.models = {"data": [{"id": "qwen3.8-flash-next-unsloth-ud-q4_k_xl", "status": {"value": "loaded"}}]}
        list(stream_chat(self.strata(strata_model="qwen3.8-flash-next-q2_0"), [{"role": "user", "content": "hi"}]))
        self.assertEqual(_FakeLLM.requests[-1]["body"]["model"], "qwen3.8-flash-next-unsloth-ud-q4_k_xl")
        self.assertEqual(_FakeLLM.requests[-1]["auth"], "Bearer k")

    def test_strata_default_model_is_the_family_name(self):
        cfg = self.strata()
        self.assertEqual(cfg.providers[0].model, "qwen3.8-flash-next")
        _FakeLLM.models = {"data": [{"id": "qwen3.8-flash-next-unsloth-ud-q4_k_xl"}, {"id": "other-model"}]}
        status = cfg.status()
        self.assertEqual(status["active"]["model"], "qwen3.8-flash-next-unsloth-ud-q4_k_xl")

    def test_rejected_key_counts_as_down(self):
        _FakeLLM.models_status = 401
        status = self.strata().status()
        self.assertIsNone(status["active"])
        self.assertEqual(status["providers"][0]["reason"], "API key rejected")
        with self.assertRaisesRegex(AssistantError, "API key rejected"):
            list(stream_chat(self.strata(), [{"role": "user", "content": "hi"}]))

    def test_model_not_served_or_still_loading_counts_as_down(self):
        _FakeLLM.models = {"data": [{"id": "a"}, {"id": "b"}]}
        self.assertIn("isn't served", AssistantConfig(base_url=self.cfg.base_url, model="c").status()["providers"][0]["reason"])
        _health_cache.clear()
        _FakeLLM.models = {"data": [{"id": "qwen3.8-flash-next-x", "status": {"value": "loading"}}]}
        self.assertEqual(self.strata().status()["providers"][0]["reason"], "model loading")

    def test_ollama_tag_matches(self):
        _FakeLLM.models = {"object": "list", "data": [{"id": "qwen-lights:latest"}, {"id": "qwen-abliterated-48k:latest"}]}
        cfg = AssistantConfig(base_url=self.cfg.base_url, model="qwen-abliterated-48k")
        self.assertEqual(cfg.status()["active"]["model"], "qwen-abliterated-48k:latest")

    def test_falls_through_when_strata_dies_after_its_probe(self):
        from wled_sequencer import assistant
        cfg = AssistantConfig(base_url=self.cfg.base_url, model="local-model", strata_base_url="http://127.0.0.1:9/v1")
        strata = cfg.providers[0]
        _health_cache[(strata.base_url, strata.model, strata.api_key)] = (assistant.time.monotonic(), {
            "healthy": True, "model": strata.model, "reason": "", "checked_at": "x"})  # stale "healthy" verdict
        chunks = list(stream_chat(cfg, [{"role": "user", "content": "hi"}]))
        self.assertIn("Waiting for local-model…", [c["text"] for c in chunks if c["type"] == "status"])
        self.assertEqual(_FakeLLM.requests[-1]["body"]["model"], "local-model")
        self.assertFalse(provider_health(strata)["healthy"])  # remembered, so the badge shows it down

    def test_status_explains_why_a_provider_is_down(self):
        cfg = AssistantConfig(base_url="http://127.0.0.1:9/v1", model="m")
        provider = cfg.status()["providers"][0]
        self.assertFalse(provider["healthy"])
        self.assertTrue(provider["reason"].startswith("unreachable"))


class TestPatternDocs(unittest.TestCase):
    def setUp(self):
        self.app = SequencerAppServer(host="127.0.0.1", port=0, engine_url="http://127.0.0.1:9")
        self.app.start()
        self.base = f"http://127.0.0.1:{self.app.port}"

    def tearDown(self):
        self.app.stop()

    def get(self, path, headers=None):
        req = urllib.request.Request(f"{self.base}{path}", headers=headers or {})
        with urllib.request.urlopen(req, timeout=5) as resp:
            return resp.headers["Content-Type"], resp.read().decode()

    def test_docs_is_markdown_with_the_runtime_contract(self):
        ctype, body = self.get("/docs")
        self.assertTrue(ctype.startswith("text/markdown"))
        self.assertTrue(body.startswith("# Writing Lua patterns"))
        for needle in ("## What a pattern is", "function pixel(n, t, p)", "## Common mistakes", "audio.bpm",
                       "/patterns/check", "## Live values in detail"):
            self.assertIn(needle, body)
        self.assertNotIn("## How to answer", body)  # assistant-only instructions stay out
        self.assertNotIn("{{", body)
        self.assertIn(f"API={self.base}/engine/api", body)
        self.assertEqual(self.get("/docs/")[1], body)
        self.assertEqual(self.get("/docs.md")[1], body)

    def test_docs_uses_the_public_host_behind_the_proxy(self):
        _, body = self.get("/docs", {"Host": "lights.julianverse.net", "X-Forwarded-Proto": "https"})
        self.assertIn("API=https://lights.julianverse.net/engine/api", body)
        _, body = self.get("/docs", {"Host": "evil.example/<script>"})
        self.assertIn("API=http://localhost/engine/api", body)


if __name__ == "__main__":
    unittest.main()
