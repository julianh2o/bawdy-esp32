"""Play page storage: saved looper patterns + usage events (lightd/play.py) and their /api/play routes."""

import json
import tempfile
import unittest
import urllib.error
import urllib.request
from pathlib import Path

from lightd import ApiServer, Lightd
from lightd.play import MAX_EVENTS_PER_POST, PlayError, PlayStore

from test_lightd import RunsTest


def loops(planes=("laser-wall",), n=1):
    layer = {"id": "a", "name": "Sweeps", "mode": "sweeps", "planes": list(planes), "len": 2.0, "muted": False,
             "events": [{"mode": "sweeps", "planes": list(planes), "pts": [[0.1, 0.2, 0.3]], "end": 0.5}]}
    return {"anchor": 1000.0, "base": 2.0, "colourCount": n, "layers": [dict(layer, id=str(i)) for i in range(n)]}


class TestPlayStore(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.dir = Path(self.tmp.name) / "play"

    def tearDown(self):
        self.tmp.cleanup()

    def test_save_list_get_delete_persist(self):
        store = PlayStore(self.dir)
        saved = store.save_pattern({"name": "  Disco   wall ", "author": "Jules", "loops": loops(("b", "a"), 2)})
        self.assertEqual(saved["name"], "Disco wall")
        self.assertEqual(saved["layers"], 2)
        self.assertEqual(saved["planes"], ["a", "b"])
        reopened = PlayStore(self.dir)
        self.assertEqual([p["id"] for p in reopened.list_patterns()], [saved["id"]])
        full = reopened.get_pattern(saved["id"])
        self.assertEqual(full["loops"]["layers"][0]["events"][0]["pts"], [[0.1, 0.2, 0.3]])
        reopened.delete_pattern(saved["id"])
        self.assertEqual(PlayStore(self.dir).list_patterns(), [])
        with self.assertRaises(PlayError) as e:
            reopened.get_pattern(saved["id"])
        self.assertEqual(e.exception.status, 404)

    def test_newest_first(self):
        store = PlayStore(None)
        first = store.save_pattern({"name": "one", "author": "a", "loops": loops()})
        second = store.save_pattern({"name": "two", "author": "a", "loops": loops()})
        store._patterns[0]["created"] -= 10
        self.assertEqual([p["id"] for p in store.list_patterns()], [second["id"], first["id"]])

    def test_rejects_bad_patterns(self):
        store = PlayStore(None)
        for body in [
            {"author": "a", "loops": loops()},
            {"name": "x", "author": " ", "loops": loops()},
            {"name": "x" * 65, "author": "a", "loops": loops()},
            {"name": "x", "author": "a", "loops": {"base": 2, "layers": []}},
            {"name": "x", "author": "a", "loops": {**loops(), "base": 0}},
            {"name": "x", "author": "a", "loops": {**loops(), "layers": [{"len": 1, "planes": []}]}},
            {"name": "x", "author": "a", "loops": {**loops(), "layers": [{"len": -1, "planes": [], "events": []}]}},
        ]:
            with self.assertRaises(PlayError, msg=body) as e:
                store.save_pattern(body)
            self.assertEqual(e.exception.status, 400)

    def test_events_append_filter_and_rotate(self):
        store = PlayStore(self.dir)
        self.assertEqual(store.add_events([{"type": "open", "session": "s1"}, {"type": "mode", "mode": "zoom"}]), 2)
        store.add_events([{"type": "mode", "mode": "grid"}])
        res = store.events()
        self.assertEqual(res["total"], 3)
        self.assertEqual(res["counts"], {"open": 1, "mode": 2})
        self.assertTrue(all("received" in e for e in res["events"]))
        self.assertEqual([e["mode"] for e in store.events(500, "mode")["events"]], ["zoom", "grid"])
        self.assertEqual(len(store.events(1)["events"]), 1)
        lines = (self.dir / "events.jsonl").read_text().splitlines()
        self.assertEqual(json.loads(lines[0])["session"], "s1")
        # rotation keeps one old file and still reads both
        import lightd.play as play
        old = play.MAX_EVENT_BYTES
        play.MAX_EVENT_BYTES = 10
        try:
            store.add_events([{"type": "save"}])
        finally:
            play.MAX_EVENT_BYTES = old
        self.assertTrue((self.dir / "events.jsonl.1").exists())
        self.assertEqual(store.events()["total"], 4)

    def test_rejects_bad_events(self):
        store = PlayStore(None)
        for events in [None, [], [{"no": "type"}], [{"type": "Bad Type"}], [{"type": "x", "blob": "y" * 5000}],
                       [{"type": "x"}] * (MAX_EVENTS_PER_POST + 1)]:
            with self.assertRaises(PlayError, msg=str(events)[:40]):
                store.add_events(events)
        self.assertEqual(store.events()["total"], 0)


class TestPlayApi(RunsTest):
    def setUp(self):
        super().setUp()
        self.tmp = tempfile.TemporaryDirectory()
        app = Lightd(self.registry.store, self.registry, self.lib, self.runs, self.loop,
                     play=PlayStore(Path(self.tmp.name) / "play"))
        self.server = ApiServer(app, "127.0.0.1", 0)
        self.server.start()

    def tearDown(self):
        self.server.stop()
        self.tmp.cleanup()
        super().tearDown()

    def call(self, method, path, body=None):
        req = urllib.request.Request(f"http://127.0.0.1:{self.server.port}{path}", method=method,
                                     data=json.dumps(body).encode() if body is not None else None,
                                     headers={"Content-Type": "application/json"})
        try:
            with urllib.request.urlopen(req, timeout=5) as resp:
                return resp.status, json.loads(resp.read())
        except urllib.error.HTTPError as e:
            return e.code, json.loads(e.read())

    def test_pattern_routes(self):
        status, res = self.call("POST", "/api/play/patterns", {"name": "Wave", "author": "Bri", "loops": loops()})
        self.assertEqual(status, 200)
        pid = res["id"]
        self.assertEqual(self.call("GET", "/api/play/patterns")[1]["patterns"][0]["author"], "Bri")
        self.assertEqual(self.call("GET", f"/api/play/patterns/{pid}")[1]["loops"]["base"], 2.0)
        status, res = self.call("POST", "/api/play/patterns", {"name": "", "author": "Bri", "loops": loops()})
        self.assertEqual((status, res["status"]), (400, "error"))
        self.assertEqual(self.call("DELETE", f"/api/play/patterns/{pid}")[0], 200)
        self.assertEqual(self.call("GET", f"/api/play/patterns/{pid}")[0], 404)
        self.assertEqual(self.call("PUT", "/api/play/patterns")[0], 404)

    def test_big_pattern_fits_the_play_body_limit(self):
        doc = loops()
        doc["layers"][0]["events"] = [{"mode": "draw", "planes": ["p"], "end": 1,
                                       "pts": [[i / 64, 0.123456, 0.654321] for i in range(64)]}] * 24
        doc["layers"] = [dict(doc["layers"][0], id=str(i)) for i in range(16)]
        self.assertGreater(len(json.dumps(doc)), 256 * 1024)
        status, _ = self.call("POST", "/api/play/patterns", {"name": "Big", "author": "x", "loops": doc})
        self.assertEqual(status, 200)

    def test_event_routes(self):
        status, res = self.call("POST", "/api/play/events", {"events": [{"type": "open"}, {"type": "record.start"}]})
        self.assertEqual((status, res["added"]), (200, 2))
        status, res = self.call("GET", "/api/play/events?limit=1")
        self.assertEqual([e["type"] for e in res["events"]], ["record.start"])
        self.assertEqual(res["counts"], {"open": 1, "record.start": 1})
        self.assertEqual(self.call("GET", "/api/play/events?type=open")[1]["total"], 1)
        self.assertEqual(self.call("GET", "/api/play/events?limit=x")[0], 400)
        self.assertEqual(self.call("POST", "/api/play/events", {"events": "nope"})[0], 400)


if __name__ == "__main__":
    unittest.main()
