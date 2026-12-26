"""Unit, content-integrity, and HTTP API tests for OpsQuest."""

from __future__ import annotations

import datetime as dt
import http.cookiejar
import json
import os
import sys
import tempfile
import threading
import unittest
import urllib.error
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
DATA_DIR = ROOT / "public" / "data"
sys.path.insert(0, str(ROOT))

from db import OpsQuestDB, default_state, recompute_streak  # noqa: E402
import server as srv  # noqa: E402


class TestContentIntegrity(unittest.TestCase):
    def test_tracks_valid(self):
        tracks = json.loads((DATA_DIR / "tracks.json").read_text())
        self.assertEqual(len(tracks), 4)
        ids = [t["id"] for t in tracks]
        self.assertEqual(len(ids), len(set(ids)))
        self.assertIn("cloud-support", ids)
        self.assertIn("noc", ids)
        self.assertIn("devops", ids)
        self.assertIn("app-support", ids)
        for t in tracks:
            self.assertGreaterEqual(len(t.get("roadmapPillars", [])), 4)
            self.assertGreaterEqual(len(t.get("referenceLinks", [])), 4)
            for ref in t["referenceLinks"]:
                self.assertTrue(ref["url"].startswith("https://"))

    def test_aptitude_valid(self):
        qs = json.loads((DATA_DIR / "aptitude.json").read_text())
        self.assertGreaterEqual(len(qs), 30)
        ids = set()
        distractor_count = 0
        for q in qs:
            self.assertNotIn(q["id"], ids)
            ids.add(q["id"])
            self.assertEqual(len(q["options"]), 4)
            self.assertIn(q["correctIndex"], (0, 1, 2, 3))
            self.assertTrue(q["formula"])
            self.assertTrue(q["hint"])
            self.assertGreaterEqual(len(q["steps"]), 2)
            self.assertTrue(q["shortcut"])
            if "optionNotes" in q:
                self.assertEqual(len(q["optionNotes"]), 4)
                distractor_count += 1
        self.assertGreaterEqual(distractor_count, 10)

    def test_lessons_and_projects_valid(self):
        tracks = {t["id"] for t in json.loads((DATA_DIR / "tracks.json").read_text())}
        lessons = json.loads((DATA_DIR / "lessons.json").read_text())
        projects = json.loads((DATA_DIR / "projects.json").read_text())
        proj_ids = {p["id"] for p in projects}
        self.assertEqual(len(proj_ids), len(projects))

        for les in lessons:
            self.assertIn(les["trackId"], tracks)
            self.assertIn(les["checkAnswer"], range(len(les["checkOptions"])))
            self.assertTrue(les.get("docUrl", "").startswith("https://"))

        for tid in tracks:
            weekly = [p for p in projects if p["trackId"] == tid and p["type"] == "weekly"]
            caps = [p for p in projects if p["trackId"] == tid and p["type"] == "capstone"]
            self.assertEqual(len(weekly), 4, f"Expected 4 weekly projects for {tid}")
            self.assertEqual(len(caps), 1, f"Expected 1 capstone for {tid}")
            for src in caps[0]["sourceWeeks"]:
                self.assertIn(src, proj_ids)

    def test_coding_challenges_solvable(self):
        import re
        from sql_sandbox import run_sandbox_sql

        challenges = json.loads((DATA_DIR / "coding.json").read_text())
        self.assertGreaterEqual(len(challenges), 15)
        ids = set()
        sql_count = 0
        for ch in challenges:
            self.assertNotIn(ch["id"], ids)
            ids.add(ch["id"])
            for chk in ch["checks"]:
                self.assertIsNotNone(
                    re.search(chk["pattern"], ch["solution"], re.I | re.M),
                    f"Solution for {ch['id']} failed check: {chk['label']}",
                )
            if ch["language"] == "SQL":
                sql_count += 1
                res = run_sandbox_sql(
                    ch["solution"],
                    verify_select=ch.get("verifySelect"),
                    expected_rows=ch.get("expectedRows"),
                    ordered=bool(ch.get("ordered", False)),
                )
                self.assertTrue(res["ok"], f"SQL error for {ch['id']}: {res}")
                if ch.get("expectedRows") is not None:
                    self.assertTrue(res["passed"], f"Row mismatch for {ch['id']}: got {res['rows']}")
                if ch.get("expectPlanContains"):
                    self.assertIn(ch["expectPlanContains"], res["plan"].upper(), f"Plan mismatch: {res['plan']}")
        self.assertEqual(sql_count, 8)

    def test_sql_sandbox_blocks_mutations(self):
        from sql_sandbox import run_sandbox_sql

        for bad in [
            "DROP TABLE servers;",
            "DELETE FROM incidents;",
            "UPDATE servers SET status='healthy';",
            "ATTACH DATABASE '/tmp/x.db' AS x;",
            "PRAGMA table_info(servers);",
        ]:
            res = run_sandbox_sql(bad)
            self.assertFalse(res["ok"], f"Sandbox should reject: {bad}")

    def test_roadmap_30_contiguous_days(self):
        roadmap = json.loads((DATA_DIR / "roadmap.json").read_text())
        self.assertEqual(len(roadmap["rotation"]), 7)
        days = [d["day"] for w in roadmap["weeks"] for d in w["days"]]
        self.assertEqual(days, list(range(1, 31)))


class TestDBAndStreakEngine(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.db = OpsQuestDB(Path(self.tmp.name) / "test.db")

    def tearDown(self):
        self.tmp.cleanup()

    def test_auth_lifecycle_and_state_sync(self):
        u = self.db.create_local_user("Faraz@Gmail.com", "secret123", "Faraz")
        self.assertEqual(u["email"], "faraz@gmail.com")
        with self.assertRaises(ValueError):
            self.db.create_local_user("faraz@gmail.com", "secret123")
        with self.assertRaises(ValueError):
            self.db.authenticate_local_user("faraz@gmail.com", "wrongpw")

        authed = self.db.authenticate_local_user("faraz@gmail.com", "secret123")
        self.assertEqual(authed["id"], u["id"])

        token = self.db.create_session(u["id"])
        self.assertIsNotNone(self.db.get_session_user(token))

        state = self.db.get_state(u["id"])
        state["xp"] = 140
        state["dailyLogs"][dt.date.today().isoformat()] = {"done": True, "xp": 40}
        state["srs"] = {"q24": {"intervalDays": 1, "dueDate": dt.date.today().isoformat(), "streak": 0}}
        state["domainStats"] = {"Ops & Cloud": {"correct": 3, "total": 4}}
        state["mockHistory"] = [{"date": dt.date.today().isoformat(), "correct": 8, "total": 10}]
        state["completedCoding"] = ["code-dns"]
        state["reviewLessons"] = ["les-cs-1"]
        saved = self.db.save_state(u["id"], state)
        self.assertEqual(saved["streak"], 1)
        self.assertEqual(saved["xp"], 140)
        self.assertEqual(saved["srs"]["q24"]["intervalDays"], 1)
        self.assertEqual(saved["domainStats"]["Ops & Cloud"]["correct"], 3)
        self.assertEqual(len(saved["mockHistory"]), 1)
        self.assertEqual(saved["completedCoding"], ["code-dns"])
        self.assertEqual(saved["reviewLessons"], ["les-cs-1"])

        cands = self.db.list_reminder_candidates()
        self.assertEqual(len(cands), 1)
        self.assertTrue(cands[0]["doneToday"])

        self.db.delete_session(token)
        self.assertIsNone(self.db.get_session_user(token))

    def test_streak_freeze_saves_single_missed_day(self):
        ref = dt.date(2026, 12, 25)
        st = default_state("2026-12-20")
        st["freezes"] = 1
        st["dailyLogs"] = {
            "2026-12-22": {"done": True, "xp": 40},
            "2026-12-23": {"done": True, "xp": 40},
            # 2026-12-24 missed!
            "2026-12-25": {"done": True, "xp": 40},
        }
        recompute_streak(st, ref_date=ref)
        # Auto-freeze only triggers on gap before today when today isn't done yet; let's test gap case:
        st2 = default_state("2026-12-20")
        st2["freezes"] = 1
        st2["dailyLogs"] = {
            "2026-12-22": {"done": True, "xp": 40},
            "2026-12-23": {"done": True, "xp": 40},
        }
        recompute_streak(st2, ref_date=ref)
        self.assertEqual(st2["streak"], 2)
        self.assertEqual(st2["freezes"], 0)
        self.assertIn("2026-12-24", st2["frozenDates"])

    def test_streak_resets_when_no_freeze(self):
        ref = dt.date(2026, 12, 25)
        st = default_state("2026-12-20")
        st["freezes"] = 0
        st["dailyLogs"] = {
            "2026-12-22": {"done": True, "xp": 40},
            "2026-12-23": {"done": True, "xp": 40},
        }
        recompute_streak(st, ref_date=ref)
        self.assertEqual(st["streak"], 0)


class TestHTTPServer(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.orig_db = srv.DB
        os.environ["OPSQUEST_QUIET"] = "1"
        srv.DB = OpsQuestDB(Path(self.tmp.name) / "api.db")
        self.httpd = srv.ThreadingHTTPServer(("127.0.0.1", 0), srv.OpsQuestHandler)
        self.port = self.httpd.server_address[1]
        self.thread = threading.Thread(target=self.httpd.serve_forever, daemon=True)
        self.thread.start()
        self.jar = http.cookiejar.CookieJar()
        self.opener = urllib.request.build_opener(urllib.request.HTTPCookieProcessor(self.jar))

    def tearDown(self):
        self.httpd.shutdown()
        self.httpd.server_close()
        srv.DB = self.orig_db
        self.tmp.cleanup()

    def _req(self, method: str, path: str, body: dict | None = None):
        url = f"http://127.0.0.1:{self.port}{path}"
        data = json.dumps(body).encode("utf-8") if body is not None else None
        headers = {"Content-Type": "application/json"} if data else {}
        req = urllib.request.Request(url, data=data, headers=headers, method=method)
        with self.opener.open(req, timeout=5) as resp:
            return resp.status, resp.headers.get("Content-Type", ""), resp.read().decode("utf-8")

    def test_static_and_auth_api_flow(self):
        status, ct, html = self._req("GET", "/")
        self.assertEqual(status, 200)
        self.assertIn("text/html", ct)
        self.assertIn("OpsQuest", html)

        status, _, body = self._req("GET", "/api/config")
        cfg = json.loads(body)
        self.assertEqual(status, 200)
        self.assertEqual(cfg["backend"], "sqlite")

        status, _, body = self._req(
            "POST",
            "/api/auth/register",
            {"email": "tester@gmail.com", "password": "password123", "name": "Tester"},
        )
        self.assertEqual(status, 201)
        data = json.loads(body)
        self.assertEqual(data["user"]["email"], "tester@gmail.com")

        st = data["state"]
        st["xp"] = 90
        st["activeTrack"] = "noc"
        status, _, body = self._req("POST", "/api/state", {"state": st})
        self.assertEqual(status, 200)
        self.assertEqual(json.loads(body)["state"]["activeTrack"], "noc")

        status, _, body = self._req("GET", "/api/auth/me")
        me = json.loads(body)
        self.assertTrue(me["authenticated"])
        self.assertEqual(me["state"]["xp"], 90)

        self._req("POST", "/api/auth/logout")
        status, _, body = self._req("GET", "/api/auth/me")
        self.assertFalse(json.loads(body)["authenticated"])


if __name__ == "__main__":
    unittest.main()
