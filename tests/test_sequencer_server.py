"""Tests for the web UI server: static pages and the /engine proxy."""

import json
import unittest
import urllib.error
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from threading import Thread

from wled_sequencer.server import SequencerAppServer


class _Engine(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_GET(self):
        payload = json.dumps({"path": self.path}).encode()
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(payload)))
        self.end_headers()
        self.wfile.write(payload)


class TestWebServer(unittest.TestCase):
    def setUp(self) -> None:
        self.engine = ThreadingHTTPServer(("127.0.0.1", 0), _Engine)
        Thread(target=self.engine.serve_forever, daemon=True).start()
        self.app = SequencerAppServer(host="127.0.0.1", port=0, engine_url=f"http://127.0.0.1:{self.engine.server_port}")
        self.app.start()

    def tearDown(self) -> None:
        self.app.stop()
        self.engine.shutdown()
        self.engine.server_close()

    def get(self, path):
        try:
            with urllib.request.urlopen(f"http://127.0.0.1:{self.app.port}{path}", timeout=5) as resp:
                return resp.status, resp.read().decode()
        except urllib.error.HTTPError as e:
            return e.code, e.read().decode()

    def test_dashboard_at_root_editor_at_interface_and_setup_page(self) -> None:
        for path in ("/", "/dashboard"):
            status, html = self.get(path)
            self.assertEqual(status, 200)
            self.assertIn("/js/dashboard.js", html)
        for path in ("/interface", "/patterns"):
            status, html = self.get(path)
            self.assertEqual(status, 200)
            self.assertIn("/js/patterns.js", html)
        status, html = self.get("/config")
        self.assertEqual(status, 200)
        self.assertIn("/js/config.js", html)
        self.assertEqual(self.get("/js/patterns.js")[0], 200)

    def test_wand_page(self) -> None:
        status, html = self.get("/wand")
        self.assertEqual(status, 200)
        self.assertIn("/js/wand.js", html)
        for id_ in ("picker", "picker-summary", "arm-btn", "home-btn", "pad", "pad-dot", "done-btn", "pitch-sim"):
            self.assertIn(f'id="{id_}"', html)
        status, js = self.get("/js/wand.js")
        self.assertEqual(status, 200)
        self.assertIn("./wand-detect.js", js)
        self.assertEqual(self.get("/js/wand-detect.js")[0], 200)
        self.assertEqual(self.get("/css/wand.css")[0], 200)
        self.assertIn('href="/wand"', self.get("/")[1])  # linked from the dashboard

    def test_interface_v3_layout(self) -> None:
        """The Interface stages on deck by clicking slots and sends from one button; the deck checkboxes,
        the Load to deck button and the setup links are gone."""
        _, html = self.get("/interface")
        for id_ in ("selp", "board", "send-btn", "sel-clear-btn", "live-dot", "tint-deck", "tint-live",
                    "scene-save-btn", "scene-saveas-btn", "scene-delete-btn",
                    "deck-clear-btn", "stop-all-btn", "ed-scrim", "new-btn", "ask-ai-btn"):
            self.assertIn(f'id="{id_}"', html)
        for gone in ("run-btn", "refresh-btn", "save-scene-btn", "load-btn"):
            self.assertNotIn(f'id="{gone}"', html)
        _, js = self.get("/js/patterns.js")
        self.assertIn("lightd.deck", js)  # the deck lives in localStorage
        self.assertIn("/activate", js)  # Send on an unmodified scene activates it
        self.assertNotIn('"PATCH"', js)  # no live param PATCHes any more
        self.assertNotIn("deckOn", js)  # the orange deck boxes are gone: deck slots are clicked directly
        _, config = self.get("/js/config.js")
        self.assertIn("function wledLink", config)  # setup: IP links to the board's WLED page
        # Setup is hidden from the UI: no gear on the Interface, no Setup link or needs-setup banner on the dashboard.
        _, dash = self.get("/")
        self.assertNotIn('href="/config"', dash)
        self.assertNotIn("setup-banner", dash)
        self.assertNotIn('href="/config"', html)

    def test_app_icons_and_manifest_at_root(self) -> None:
        want = {
            "/favicon.svg": "image/svg+xml",
            "/favicon.ico": "image/x-icon",
            "/apple-touch-icon.png": "image/png",
            "/icon-192.png": "image/png",
            "/icon-512.png": "image/png",
            "/manifest.webmanifest": "application/manifest+json",
        }
        for path, ctype in want.items():
            with urllib.request.urlopen(f"http://127.0.0.1:{self.app.port}{path}", timeout=5) as resp:
                self.assertEqual(resp.status, 200, path)
                self.assertEqual(resp.headers.get_content_type(), ctype, path)
                body = resp.read()
            if path == "/manifest.webmanifest":
                manifest = json.loads(body)
                self.assertEqual(manifest["start_url"], "/")
                self.assertEqual([i["src"] for i in manifest["icons"]], ["/icon-192.png", "/icon-512.png"])
        for path in ("/", "/interface", "/config", "/logs"):
            status, html = self.get(path)
            self.assertEqual(status, 200, path)
            self.assertIn('<link rel="icon" type="image/svg+xml" href="/favicon.svg">', html, path)
            self.assertIn('<link rel="manifest" href="/manifest.webmanifest">', html, path)

    def test_no_traversal_or_unknown_files(self) -> None:
        self.assertEqual(self.get("/index.html")[0], 404)
        self.assertIn(self.get("/../server.py")[0], (403, 404))

    def test_engine_proxy(self) -> None:
        status, body = self.get("/engine/api/status?x=1")
        self.assertEqual(status, 200)
        self.assertEqual(json.loads(body), {"path": "/api/status?x=1"})

    def test_clock(self) -> None:
        import time

        before = time.time()
        status, body = self.get("/clock")
        self.assertEqual(status, 200)
        self.assertRegex(body, r"^\d+\.\d{2}$")
        self.assertAlmostEqual(float(body), before, delta=2)
        self.assertRegex(self.get("/clock/")[1], r"^\d+\.\d{2}$")  # trailing slash works too


if __name__ == "__main__":
    unittest.main()
