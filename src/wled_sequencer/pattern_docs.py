"""The pattern-writing guide served as markdown at /docs, for AI agents (and people) writing Lua patterns.

Built from ``pattern_docs.md`` plus the runtime sections of the assistant's system prompt, so the docs and the
editor's AI assistant always describe the same contract.
"""

from __future__ import annotations

import re
from pathlib import Path

from wled_sequencer.assistant import PROMPT_FILE

DOCS_FILE = Path(__file__).resolve().parent / "pattern_docs.md"
GUIDE_START = "## What a pattern is"  # first runtime section of the assistant prompt
GUIDE_END = "## How to answer"  # assistant-only instructions start here
_HOST_RE = re.compile(r"[A-Za-z0-9.\-]+(:\d{1,5})?")


def guide_sections(prompt: str | None = None) -> str:
    """The assistant prompt's runtime reference (what a pattern is, params, rules, mistakes, examples)."""
    text = PROMPT_FILE.read_text(encoding="utf-8") if prompt is None else prompt
    start, end = text.find(GUIDE_START), text.find(GUIDE_END)
    if start < 0 or end < start:
        raise ValueError(f"assistant prompt is missing the '{GUIDE_START}' / '{GUIDE_END}' headings")
    return text[start:end].strip()


def base_url(host: str | None, proto: str | None) -> str:
    """Absolute base URL for examples, from the request's Host and X-Forwarded-Proto (sanitised)."""
    host = (host or "").strip()
    if not _HOST_RE.fullmatch(host):
        host = "localhost"
    scheme = "https" if (proto or "").split(",")[0].strip().lower() == "https" else "http"
    return f"{scheme}://{host}"


def render(base: str) -> str:
    template = DOCS_FILE.read_text(encoding="utf-8")
    return template.replace("{{PATTERN_GUIDE}}", guide_sections()).replace("{{BASE}}", base)
