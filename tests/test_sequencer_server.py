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

    def test_play_page(self) -> None:
        status, html = self.get("/play")
        self.assertEqual(status, 200)
        self.assertIn("/js/play.js", html)
        self.assertIn('name="apple-mobile-web-app-capable"', html)
        for id_ in ("pad", "trails", "record", "layers", "clear", "planes", "colour", "size", "done", "message",
                    "brushes", "colour-setting", "size-setting"):
            self.assertIn(f'id="{id_}"', html)
        for mode in ("sweeps", "ripples", "draw"):
            self.assertIn(f'data-mode="{mode}"', html)
        for brush in ("rainbow", "glitter", "twinkle", "flame"):
            self.assertIn(f'data-brush="{brush}"', html)
        for url in ("/play?kiosk", "/play?kiosk=1"):  # kiosk mode is the same page, switched on in play.js
            self.assertEqual(self.get(url), (status, html), url)
        status, js = self.get("/js/play.js")
        self.assertEqual(status, 200)
        self.assertIn("./play-loop.js", js)
        self.assertIn('has("kiosk")', js)
        self.assertEqual(self.get("/js/play-loop.js")[0], 200)
        status, css = self.get("/css/play.css")
        self.assertEqual(status, 200)
        self.assertIn("touch-action: none", css)
        self.assertIn('href="/play"', self.get("/")[1])  # linked from the dashboard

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
        # Live drive is the one place that PATCHes runs (params only, no restart): exactly one PATCH call, inside
        # driveSend.
        self.assertEqual(js.count('"PATCH"'), 1)
        drive = js[js.index("async function driveSend()"):]
        drive = drive[:drive.index("\n}\n")]
        self.assertIn('"PATCH"', drive)
        self.assertNotIn("deckOn", js)  # the orange deck boxes are gone: deck slots are clicked directly
        _, config = self.get("/js/config.js")
        self.assertIn("function wledLink", config)  # setup: IP links to the board's WLED page
        # Setup is hidden from the UI: no gear on the Interface, no Setup link or needs-setup banner on the dashboard.
        _, dash = self.get("/")
        self.assertNotIn('href="/config"', dash)
        self.assertNotIn("setup-banner", dash)
        self.assertNotIn('href="/config"', html)

    def test_lights_zones_live_drive_and_bud(self) -> None:
        """Lights page v4: zone headings, load here, live drive, vendored icons, collapsed params, undo, Bud."""
        _, html = self.get("/interface")
        for id_ in ("params-toggle", "params-chips", "library-search", "drive-all-btn", "selbar", "toast", "bh-deck", "bh-lights"):
            self.assertIn(f'id="{id_}"', html)
        self.assertIn('src="https://iris.julianverse.net/bud.js"', html)
        self.assertIn('<iris-bud service="lights"></iris-bud>', html)
        self.assertIn('class="bud-lift"', html)  # lifted above the phone Send bar
        _, js = self.get("/js/patterns.js")
        for needle in ("function loadHere", "function toggleLiveDrive", "function toggleDeckDrive", "function clearKeys",
                       "function restoreRuns", "zoneOf", "/identify", "navigator.vibrate"):
            self.assertIn(needle, js)
        self.assertNotIn("el(\"strong\", {}, c.id)", js)  # controller heads are gone
        status, icons = self.get("/js/icons.js")
        self.assertEqual(status, 200)
        self.assertIn("ISC", icons)  # Lucide's license note travels with the vendored paths
        for name in ("brush", "corner-down-right", "zap", "square", "play", "save", "save-plus", "trash", "x", "pencil",
                     "sparkles", "plus"):
            self.assertIn(f'"{name}"' if "-" in name else f"{name}:", icons)
        _, css = self.get("/css/patterns.css")
        self.assertIn("iris-bud:not(:defined)", css)  # no broken circle when iris isn't reachable
        _, config = self.get("/js/config.js")
        for needle in ("function renderZones", "zonesToFile", "zones: zonesToFile()"):
            self.assertIn(needle, config)
        _, config_html = self.get("/config")
        self.assertIn('id="zones-list"', config_html)

    def test_page_pills_on_every_page(self) -> None:
        """Controls, Lights, Planes, Wand and Play share one pill row, the current page marked; Setup (/config) stays
        reachable by URL only."""
        pills = {"/": "Controls", "/interface": "Lights", "/planes": "Planes", "/wand": "Wand", "/play": "Play"}
        for page, name in pills.items():
            status, html = self.get(page)
            self.assertEqual(status, 200, page)
            self.assertIn('href="/css/nav.css', html, page)
            self.assertIn('<nav class="pagenav"', html, page)
            for href, label in pills.items():
                self.assertIn(f'href="{href}"', html, page)
                self.assertIn(f">{label}</a>", html, page)
            self.assertIn(f'href="{page}" aria-current="page">{name}</a>', html, page)
            self.assertEqual(html.count('aria-current="page"'), 1, page)
            self.assertNotIn('href="/config"', html, page)
            self.assertIn(f"<title>{name}</title>", html, page)
        _, lights = self.get("/interface")
        self.assertNotIn(">Interface<", lights)  # renamed to Lights
        self.assertIn('id="output-toggle"', lights)  # its page controls stay on the bar
        self.assertEqual(self.get("/css/nav.css")[0], 200)

    def test_planes_page_layout(self) -> None:
        _, html = self.get("/planes")
        for id_ in ("plane-select", "new-plane-btn", "new-plane-form", "guide-switch", "guide-on", "preview-on",
                    "test-status", "send-btn", "plane-square", "ai-form", "ai-input", "ai-status", "inspector"):
            self.assertIn(f'id="{id_}"', html)
        self.assertNotIn('id="plane-list"', html)  # the list column became a dropdown
        # Send sits right beside its status pill
        self.assertRegex(html, r'<span class="pl-send">\s*<span id="test-status"[^>]*>[^<]*</span>\s*<button[^>]*id="send-btn"')
        _, js = self.get("/js/planes.js")
        for needle in ("pv_square", "pv_check", "drawWarpedGuide", "squareToQuad", "guide-unwarp", "askQuick"):
            self.assertIn(needle, js)
        _, assistant = self.get("/js/assistant.js")
        self.assertIn("(pixel|plane)", assistant)  # replies with plane() code count as Lua
        self.assertIn("panel = true", assistant)  # quick mode without the chat panel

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

    def test_play_installs_as_its_own_kiosk_app(self) -> None:
        with urllib.request.urlopen(f"http://127.0.0.1:{self.app.port}/play.webmanifest", timeout=5) as resp:
            self.assertEqual(resp.headers.get_content_type(), "application/manifest+json")
            manifest = json.loads(resp.read())
        self.assertEqual((manifest["id"], manifest["start_url"], manifest["scope"]), ("/play", "/play?kiosk", "/play"))
        self.assertEqual(manifest["display"], "fullscreen")
        status, html = self.get("/play")
        self.assertEqual(status, 200)
        self.assertIn('<link rel="manifest" href="/play.webmanifest">', html)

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
