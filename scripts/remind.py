#!/usr/bin/env python3
"""Check OpsQuest SQLite progress and fire a Linux desktop notification via notify-send."""

from __future__ import annotations

import argparse
import datetime as dt
import shutil
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

from db import DEFAULT_DB_PATH, OpsQuestDB  # noqa: E402


def send_desktop_notification(title: str, body: str, urgent: bool = False) -> bool:
    if not shutil.which("notify-send"):
        print(f"[DRY] {title}: {body}")
        return False
    cmd = ["notify-send", "-a", "OpsQuest", "-u", "critical" if urgent else "normal", title, body]
    res = subprocess.run(cmd, check=False)
    return res.returncode == 0


def main() -> int:
    parser = argparse.ArgumentParser(description="OpsQuest daily streak reminder")
    parser.add_argument("--db", default=str(DEFAULT_DB_PATH), help="Path to opsquest.db")
    parser.add_argument("--force", action="store_true", help="Send reminder even before reminderTime")
    parser.add_argument("--dry-run", action="store_true", help="Print status without firing notify-send")
    args = parser.parse_args()

    db_path = Path(args.db)
    if not db_path.exists():
        print(f"No database yet at {db_path}. Open OpsQuest and create an account first.")
        return 0

    db = OpsQuestDB(db_path)
    candidates = db.list_reminder_candidates()
    if not candidates:
        print("No local OpsQuest accounts found yet.")
        return 0

    now_hhmm = dt.datetime.now().strftime("%H:%M")
    sent = 0
    for c in candidates:
        if c["doneToday"]:
            print(f"OK   {c['email']}: already completed today (streak={c['streak']}).")
            continue
        if not args.force and now_hhmm < c["reminderTime"]:
            print(f"WAIT {c['email']}: reminder scheduled for {c['reminderTime']} (now {now_hhmm}).")
            continue
        title = (
            f"Keep your {c['streak']}-day OpsQuest streak!"
            if c["streak"] > 0
            else "OpsQuest: 1 quick quest today"
        )
        body = (
            f"Hi {c['name']} — one small {c['activeTrack']} task keeps your streak alive "
            f"(freezes left: {c['freezes']})."
        )
        if args.dry_run:
            print(f"[DRY] {c['email']} -> {title} | {body}")
        else:
            ok = send_desktop_notification(title, body, urgent=c["streak"] > 0)
            print(f"{'SENT' if ok else 'SKIP'} {c['email']}: {title}")
            if ok:
                sent += 1
    return 0 if sent >= 0 else 1


if __name__ == "__main__":
    raise SystemExit(main())
