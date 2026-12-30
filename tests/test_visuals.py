"""Tests for the dashboard visuals proxy (/api/dashboard/visuals*) against a fake telemeter."""

import json
import unittest

from test_music import TOKEN, MusicProxyBase

from wled_sequencer.visuals import Visuals

STATE = {
    "items": [{"kind": "cantrip", "id": "cantrip", "title": "Cantrip"},
              {"kind": "nye", "id": "nye", "title": "NYE countdown"},
              {"kind": "plex", "id": "29891", "title": "Ink In Water", "duration_min": 60,
               "thumb": "/library/metadata/29891/thumb/1"},
              {"kind": "peachcore", "id": "saenger", "title": "saenger"},
              {"kind": "peachcore", "id": "jellyfish", "title": "jellyfish"}],
    "active": {"kind": "cantrip", "id": "cantrip", "title": "Cantrip", "since": "2026-12-27T10:00:00Z"},
    "busy": None,
    "tv": {"reachable": True, "on": True, "app": "com.limelight.webos", "power": "Active"},
    "stream": {"sunshine": True, "busy": True},
    "plex_error": None,
    "peachcore_error": "Couldn't list peachcore's graphs (needs the shop account on screen).",
}


class VisualsProxyBase(MusicProxyBase):
    def setUp(self) -> None:
        super().setUp()
        self.routes[("GET", "/visuals")] = (200, STATE)
        self.routes[("POST", "/visuals/launch")] = (200, STATE)
        self.routes[("POST", "/visuals/stop")] = (200, {**STATE, "active": None, "stream": {"busy": False}})
        self.app.server.visuals = self.make_visuals(self.tele_url)

    @property
    def tele_url(self):
        return f"http://127.0.0.1:{self.tele.server_port}"

    def make_visuals(self, url):
        return Visuals(url, TOKEN, timeout=3)


class TestVisualsProxy(VisualsProxyBase):
    def test_describe_reports_visuals_enabled(self) -> None:
        status, body = self.req("GET", "/api/dashboard")
        self.assertEqual(status, 200)
        self.assertTrue(body["visuals"])

    def test_state_sends_bearer_and_whitelists_fields(self) -> None:
        status, body = self.req("GET", "/api/dashboard/visuals")
        self.assertEqual(status, 200)
        self.assertEqual(self.calls[0][:3], ("GET", "/visuals", f"Bearer {TOKEN}"))
        self.assertEqual([i["id"] for i in body["items"]], ["cantrip", "nye", "29891", "saenger", "jellyfish"])
        self.assertEqual(body["items"][2], {"kind": "plex", "id": "29891", "title": "Ink In Water", "duration_min": 60})
        self.assertEqual(body["items"][3], {"kind": "peachcore", "id": "saenger", "title": "saenger",
                                            "duration_min": None})
        self.assertIn("peachcore", body["peachcore_error"])
        self.assertEqual(body["active"]["title"], "Cantrip")
        self.assertEqual(body["tv"], {"on": True, "reachable": True})
        self.assertTrue(body["streaming"])
        text = json.dumps(body)
        self.assertNotIn(TOKEN, text)
        self.assertNotIn("/library/metadata", text)  # Plex paths stay server-side

    def test_launch_and_stop_hit_upstream(self) -> None:
        status, _ = self.req("POST", "/api/dashboard/visuals/launch", {"kind": "plex", "id": "29891"})
        self.assertEqual(status, 200)
        status, body = self.req("POST", "/api/dashboard/visuals/stop", {})
        self.assertEqual(status, 200)
        self.assertIsNone(body["active"])
        self.assertFalse(body["streaming"])
        self.assertEqual([(m, p, b) for m, p, _, b in self.calls],
                         [("POST", "/visuals/launch", {"kind": "plex", "id": "29891"}), ("POST", "/visuals/stop", {})])

    def test_peachcore_launch_passes_validation(self) -> None:
        status, _ = self.req("POST", "/api/dashboard/visuals/launch", {"kind": "peachcore", "id": "saenger"})
        self.assertEqual(status, 200)
        self.assertEqual([(m, p, b) for m, p, _, b in self.calls],
                         [("POST", "/visuals/launch", {"kind": "peachcore", "id": "saenger"})])

    def test_bad_launch_never_reaches_upstream(self) -> None:
        for bad in ({"kind": "vlc", "id": "x"}, {"kind": "plex"}, {"kind": "plex", "id": 5}, {"kind": "plex", "id": ""},
                    {"kind": "plex", "id": "x" * 65}):
            status, body = self.req("POST", "/api/dashboard/visuals/launch", bad)
            self.assertEqual((status, body["code"]), (400, "bad_request"), bad)
        self.assertEqual(self.calls, [])

    def test_upstream_error_passes_through(self) -> None:
        self.routes[("POST", "/visuals/launch")] = (409, {"error": "Already starting something…", "code": "busy"})
        status, body = self.req("POST", "/api/dashboard/visuals/launch", {"kind": "cantrip", "id": "cantrip"})
        self.assertEqual((status, body), (409, {"message": "Already starting something…", "code": "busy"}))

    def test_old_telemeter_reports_not_deployed(self) -> None:
        self.routes[("GET", "/visuals")] = (404, {"error": "no route GET /visuals"})
        status, body = self.req("GET", "/api/dashboard/visuals")
        self.assertEqual((status, body["code"]), (503, "not_deployed"))

    def test_unknown_route_404(self) -> None:
        status, _ = self.req("POST", "/api/dashboard/visuals/pause", {})
        self.assertEqual(status, 404)
        self.assertEqual(self.calls, [])


class TestVisualsUnconfigured(VisualsProxyBase):
    def make_visuals(self, url):
        return Visuals("", "")

    def test_unconfigured(self) -> None:
        status, body = self.req("GET", "/api/dashboard")
        self.assertFalse(body["visuals"])
        status, body = self.req("GET", "/api/dashboard/visuals")
        self.assertEqual((status, body["code"]), (503, "not_configured"))
        self.assertEqual(self.calls, [])


class TestVisualsUnreachable(VisualsProxyBase):
    def make_visuals(self, url):
        return Visuals("http://127.0.0.1:9", TOKEN, timeout=1)

    def test_unreachable_is_502(self) -> None:
        status, body = self.req("POST", "/api/dashboard/visuals/stop", {})
        self.assertEqual((status, body["code"]), (502, "telemeter_unreachable"))


if __name__ == "__main__":
    unittest.main()
