"""Server-side proxy for telemeter's visuals launcher (Cantrip / NYE / peachcore / Plex Visuals on the living-room TV).

Same TELEMETER_URL / TELEMETER_TOKEN as the music card; the token never reaches the browser.
"""
from wled_sequencer.music import Music, MusicError

VisualsError = MusicError  # same {message, code} error shape on the wire

LAUNCH_TIMEOUT = 75  # s: telemeter's launch sequence takes up to ~60 s (cold Sunshine + TV wake + stream check)
KINDS = ("cantrip", "nye", "plex", "peachcore")


class Visuals(Music):
    def _call(self, method, path, body=None, timeout=None):
        if not self.enabled:
            raise VisualsError(503, "Visuals aren't configured.", "not_configured")
        return super()._call(method, path, body, timeout)

    def state(self):
        try:
            return self._call("GET", "/visuals")
        except VisualsError as e:
            if e.status == 404:  # telemeter on demeter predates the visuals launcher: keep the card hidden
                raise VisualsError(503, "demeter's telemeter doesn't have the visuals launcher yet.", "not_deployed")
            raise

    def launch(self, kind, ident):
        return self._call("POST", "/visuals/launch", {"kind": kind, "id": ident}, timeout=LAUNCH_TIMEOUT)

    def stop(self):
        return self._call("POST", "/visuals/stop", {}, timeout=LAUNCH_TIMEOUT)

    @staticmethod
    def public(state):
        items = [{k: i.get(k) for k in ("kind", "id", "title", "duration_min")}
                 for i in state.get("items") or [] if isinstance(i, dict)]
        active = state.get("active")
        tv = state.get("tv") or {}
        stream = state.get("stream") or {}
        return {"items": items,
                "active": {k: active.get(k) for k in ("kind", "id", "title", "since")} if isinstance(active, dict) else None,
                "busy": state.get("busy"),
                "tv": {"on": bool(tv.get("on")), "reachable": bool(tv.get("reachable"))},
                "streaming": bool(stream.get("busy")),
                "plex_error": state.get("plex_error"),
                "peachcore_error": state.get("peachcore_error")}
