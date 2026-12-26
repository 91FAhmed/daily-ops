"""SQLite persistence, auth, and streak/progress helpers for OpsQuest."""

from __future__ import annotations

import datetime as dt
import hashlib
import hmac
import json
import os
import secrets
import sqlite3
from pathlib import Path
from typing import Any

DEFAULT_DB_PATH = Path(__file__).resolve().parent / "data" / "opsquest.db"

LEVELS = [
    (0, "Intern"),
    (120, "Triage Scout"),
    (300, "Log Detective"),
    (600, "Incident Responder"),
    (1000, "Cloud Guardian"),
    (1550, "SRE Apprentice"),
    (2250, "Ops Commander"),
]

VALID_TRACKS = {"cloud-support", "noc", "devops", "app-support"}


def today_iso() -> str:
    return dt.date.today().isoformat()


def default_state(start_date: str | None = None) -> dict[str, Any]:
    return {
        "activeTrack": "cloud-support",
        "reminderTime": "20:00",
        "notificationsEnabled": False,
        "soundEnabled": True,
        "xp": 0,
        "streak": 0,
        "bestStreak": 0,
        "freezes": 1,
        "lastFreezeAwardStreak": 0,
        "lastActiveDate": None,
        "startDate": start_date or today_iso(),
        "frozenDates": [],
        "dailyLogs": {},
        "completedDays": [],
        "completedLessons": [],
        "aptitudeHistory": [],
        "missedQuestionIds": [],
        "projectChecklist": {},
        "completedProjects": [],
        "projectLinks": {},
        "claimedChests": [],
        "badges": [],
        "capstonePreviewUnlocked": {},
        "srs": {},
        "domainStats": {},
        "mockHistory": [],
        "completedCoding": [],
        "reviewLessons": [],
    }


def compute_level(xp: int) -> dict[str, Any]:
    current_idx = 0
    for idx, (threshold, _) in enumerate(LEVELS):
        if xp >= threshold:
            current_idx = idx
    threshold, name = LEVELS[current_idx]
    next_threshold = LEVELS[current_idx + 1][0] if current_idx + 1 < len(LEVELS) else threshold + 500
    progress = min(1.0, max(0.0, (xp - threshold) / max(1, next_threshold - threshold)))
    return {
        "level": current_idx + 1,
        "title": name,
        "currentThreshold": threshold,
        "nextThreshold": next_threshold,
        "progress": round(progress, 3),
    }


def recompute_streak(state: dict[str, Any], ref_date: dt.date | None = None) -> dict[str, Any]:
    """Recompute streak, applying available streak freezes gently to single missed days."""
    today = ref_date or dt.date.today()
    daily_logs: dict[str, Any] = state.get("dailyLogs") or {}
    frozen_dates = set(state.get("frozenDates") or [])

    done_dates = sorted(
        d for d, info in daily_logs.items() if isinstance(info, dict) and info.get("done")
    )

    if not done_dates:
        state["streak"] = 0
        state["lastActiveDate"] = None
        state["frozenDates"] = sorted(frozen_dates)
        return state

    last_done_str = done_dates[-1]
    last_done = dt.date.fromisoformat(last_done_str)
    state["lastActiveDate"] = last_done_str

    # Walk forward from first completion to today-1? Even simpler & fairer:
    # Auto-spend a freeze for isolated missed days right before today if user still has freezes.
    freezes = int(state.get("freezes", 0))
    gap = (today - last_done).days
    if gap >= 2 and gap - 1 <= freezes:
        for offset in range(1, gap):
            missed_str = (last_done + dt.timedelta(days=offset)).isoformat()
            if missed_str not in frozen_dates and freezes > 0:
                frozen_dates.add(missed_str)
                freezes -= 1
    state["freezes"] = freezes

    # Walk backward from today (if today done) or yesterday (if today not done yet).
    cursor = today if (daily_logs.get(today.isoformat()) or {}).get("done") else today - dt.timedelta(days=1)
    streak = 0
    while True:
        iso = cursor.isoformat()
        if (daily_logs.get(iso) or {}).get("done"):
            streak += 1
            cursor -= dt.timedelta(days=1)
        elif iso in frozen_dates:
            cursor -= dt.timedelta(days=1)
        else:
            break

    state["streak"] = streak
    state["bestStreak"] = max(int(state.get("bestStreak", 0)), streak)

    # Award +1 freeze (cap 3) every time streak crosses a new multiple of 7
    last_award = int(state.get("lastFreezeAwardStreak", 0))
    if streak >= 7 and (streak // 7) * 7 > last_award:
        state["freezes"] = min(3, int(state.get("freezes", 0)) + 1)
        state["lastFreezeAwardStreak"] = (streak // 7) * 7

    state["frozenDates"] = sorted(frozen_dates)
    return state


def hash_password(password: str, salt_hex: str | None = None) -> str:
    salt = bytes.fromhex(salt_hex) if salt_hex else secrets.token_bytes(16)
    derived = hashlib.scrypt(password.encode("utf-8"), salt=salt, n=2**14, r=8, p=1)
    return f"scrypt${salt.hex()}${derived.hex()}"


def verify_password(password: str, stored_hash: str) -> bool:
    try:
        scheme, salt_hex, expected_hex = stored_hash.split("$", 2)
        if scheme != "scrypt":
            return False
        candidate = hash_password(password, salt_hex).split("$", 2)[2]
        return hmac.compare_digest(candidate, expected_hex)
    except Exception:
        return False


def hash_token(token: str) -> str:
    return hashlib.sha256(token.encode("utf-8")).hexdigest()


def normalize_email(email: str) -> str:
    return (email or "").strip().lower()


def is_valid_email(email: str) -> bool:
    return "@" in email and "." in email.split("@")[-1] and len(email) <= 254


def sanitize_state(raw: dict[str, Any], existing: dict[str, Any] | None = None) -> dict[str, Any]:
    base = default_state((existing or {}).get("startDate"))
    if not isinstance(raw, dict):
        return base
    for key in base:
        if key in raw:
            base[key] = raw[key]
    if base.get("activeTrack") not in VALID_TRACKS:
        base["activeTrack"] = "cloud-support"
    reminder = str(base.get("reminderTime") or "20:00")
    if len(reminder) != 5 or reminder[2] != ":":
        reminder = "20:00"
    base["reminderTime"] = reminder
    base["xp"] = max(0, int(base.get("xp") or 0))
    base["freezes"] = max(0, min(3, int(base.get("freezes") or 0)))
    base["notificationsEnabled"] = bool(base.get("notificationsEnabled"))
    base["soundEnabled"] = bool(base.get("soundEnabled", True))
    if not isinstance(base.get("dailyLogs"), dict):
        base["dailyLogs"] = {}
    if not isinstance(base.get("projectChecklist"), dict):
        base["projectChecklist"] = {}
    if not isinstance(base.get("projectLinks"), dict):
        base["projectLinks"] = {}
    if not isinstance(base.get("capstonePreviewUnlocked"), dict):
        base["capstonePreviewUnlocked"] = {}
    if not isinstance(base.get("srs"), dict):
        base["srs"] = {}
    if not isinstance(base.get("domainStats"), dict):
        base["domainStats"] = {}
    if not isinstance(base.get("mockHistory"), list):
        base["mockHistory"] = []
    if not isinstance(base.get("completedCoding"), list):
        base["completedCoding"] = []
    if not isinstance(base.get("reviewLessons"), list):
        base["reviewLessons"] = []
    return recompute_streak(base)


class OpsQuestDB:
    def __init__(self, db_path: Path | str = DEFAULT_DB_PATH):
        self.db_path = Path(db_path)
        self.db_path.parent.mkdir(parents=True, exist_ok=True)
        self.init_schema()

    def connect(self) -> sqlite3.Connection:
        conn = sqlite3.connect(self.db_path)
        conn.row_factory = sqlite3.Row
        conn.execute("PRAGMA foreign_keys = ON")
        return conn

    def init_schema(self) -> None:
        with self.connect() as conn:
            conn.executescript(
                """
                CREATE TABLE IF NOT EXISTS users (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    email TEXT UNIQUE NOT NULL,
                    name TEXT NOT NULL,
                    password_hash TEXT,
                    auth_provider TEXT NOT NULL DEFAULT 'local',
                    picture_url TEXT,
                    created_at TEXT NOT NULL
                );

                CREATE TABLE IF NOT EXISTS sessions (
                    token_hash TEXT PRIMARY KEY,
                    user_id INTEGER NOT NULL,
                    expires_at TEXT NOT NULL,
                    created_at TEXT NOT NULL,
                    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
                );

                CREATE TABLE IF NOT EXISTS progress (
                    user_id INTEGER PRIMARY KEY,
                    state_json TEXT NOT NULL,
                    xp INTEGER NOT NULL DEFAULT 0,
                    streak INTEGER NOT NULL DEFAULT 0,
                    best_streak INTEGER NOT NULL DEFAULT 0,
                    last_active_date TEXT,
                    reminder_time TEXT NOT NULL DEFAULT '20:00',
                    updated_at TEXT NOT NULL,
                    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
                );
                """
            )

    def _now_iso(self) -> str:
        return dt.datetime.now(dt.timezone.utc).isoformat(timespec="seconds")

    def ensure_user_progress(self, conn: sqlite3.Connection, user_id: int) -> dict[str, Any]:
        row = conn.execute(
            "SELECT state_json FROM progress WHERE user_id = ?", (user_id,)
        ).fetchone()
        if row:
            state = sanitize_state(json.loads(row["state_json"]))
            return state
        state = default_state()
        conn.execute(
            """
            INSERT INTO progress (user_id, state_json, xp, streak, best_streak, last_active_date, reminder_time, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (user_id, json.dumps(state), 0, 0, 0, None, state["reminderTime"], self._now_iso()),
        )
        return state

    def create_local_user(self, email: str, password: str, name: str = "") -> dict[str, Any]:
        email = normalize_email(email)
        if not is_valid_email(email):
            raise ValueError("Please enter a valid email address.")
        if len(password) < 6:
            raise ValueError("Password must be at least 6 characters.")
        display_name = (name or email.split("@")[0]).strip()[:60]
        now = self._now_iso()
        with self.connect() as conn:
            existing = conn.execute("SELECT id FROM users WHERE email = ?", (email,)).fetchone()
            if existing:
                raise ValueError("An account with this email already exists. Switch to Sign In.")
            cur = conn.execute(
                """
                INSERT INTO users (email, name, password_hash, auth_provider, created_at)
                VALUES (?, ?, ?, 'local', ?)
                """,
                (email, display_name, hash_password(password), now),
            )
            user_id = cur.lastrowid
            self.ensure_user_progress(conn, user_id)
            return self.get_user_by_id(user_id, conn=conn)

    def authenticate_local_user(self, email: str, password: str) -> dict[str, Any]:
        email = normalize_email(email)
        with self.connect() as conn:
            row = conn.execute("SELECT * FROM users WHERE email = ?", (email,)).fetchone()
            if not row or not row["password_hash"]:
                raise ValueError("No local password account found for that email.")
            if not verify_password(password, row["password_hash"]):
                raise ValueError("Incorrect password.")
            return {
                "id": row["id"],
                "email": row["email"],
                "name": row["name"],
                "authProvider": row["auth_provider"],
                "pictureUrl": row["picture_url"],
            }

    def upsert_google_user(self, email: str, name: str, picture_url: str = "") -> dict[str, Any]:
        email = normalize_email(email)
        if not is_valid_email(email):
            raise ValueError("Invalid email from Google.")
        display_name = (name or email.split("@")[0]).strip()[:60]
        now = self._now_iso()
        with self.connect() as conn:
            row = conn.execute("SELECT id FROM users WHERE email = ?", (email,)).fetchone()
            if row:
                user_id = row["id"]
                conn.execute(
                    "UPDATE users SET name = ?, picture_url = ?, auth_provider = 'google' WHERE id = ?",
                    (display_name, picture_url or None, user_id),
                )
            else:
                cur = conn.execute(
                    """
                    INSERT INTO users (email, name, password_hash, auth_provider, picture_url, created_at)
                    VALUES (?, ?, NULL, 'google', ?, ?)
                    """,
                    (email, display_name, picture_url or None, now),
                )
                user_id = cur.lastrowid
                self.ensure_user_progress(conn, user_id)
            return self.get_user_by_id(user_id, conn=conn)

    def get_user_by_id(self, user_id: int, conn: sqlite3.Connection | None = None) -> dict[str, Any] | None:
        own = conn is None
        c = conn or self.connect()
        try:
            row = c.execute(
                "SELECT id, email, name, auth_provider, picture_url FROM users WHERE id = ?",
                (user_id,),
            ).fetchone()
            if not row:
                return None
            return {
                "id": row["id"],
                "email": row["email"],
                "name": row["name"],
                "authProvider": row["auth_provider"],
                "pictureUrl": row["picture_url"],
            }
        finally:
            if own:
                c.close()

    def create_session(self, user_id: int, days: int = 30) -> str:
        raw_token = secrets.token_urlsafe(32)
        expires = (dt.datetime.now(dt.timezone.utc) + dt.timedelta(days=days)).isoformat(timespec="seconds")
        with self.connect() as conn:
            conn.execute(
                "INSERT INTO sessions (token_hash, user_id, expires_at, created_at) VALUES (?, ?, ?, ?)",
                (hash_token(raw_token), user_id, expires, self._now_iso()),
            )
        return raw_token

    def get_session_user(self, raw_token: str | None) -> dict[str, Any] | None:
        if not raw_token:
            return None
        now = self._now_iso()
        with self.connect() as conn:
            row = conn.execute(
                """
                SELECT u.id, u.email, u.name, u.auth_provider, u.picture_url, s.expires_at
                FROM sessions s
                JOIN users u ON u.id = s.user_id
                WHERE s.token_hash = ?
                """,
                (hash_token(raw_token),),
            ).fetchone()
            if not row:
                return None
            if row["expires_at"] < now:
                conn.execute("DELETE FROM sessions WHERE token_hash = ?", (hash_token(raw_token),))
                return None
            return {
                "id": row["id"],
                "email": row["email"],
                "name": row["name"],
                "authProvider": row["auth_provider"],
                "pictureUrl": row["picture_url"],
            }

    def delete_session(self, raw_token: str | None) -> None:
        if not raw_token:
            return
        with self.connect() as conn:
            conn.execute("DELETE FROM sessions WHERE token_hash = ?", (hash_token(raw_token),))

    def get_state(self, user_id: int) -> dict[str, Any]:
        with self.connect() as conn:
            return self.ensure_user_progress(conn, user_id)

    def save_state(self, user_id: int, new_state: dict[str, Any]) -> dict[str, Any]:
        with self.connect() as conn:
            existing = self.ensure_user_progress(conn, user_id)
            clean = sanitize_state(new_state, existing=existing)
            conn.execute(
                """
                INSERT INTO progress (user_id, state_json, xp, streak, best_streak, last_active_date, reminder_time, updated_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?)
                ON CONFLICT(user_id) DO UPDATE SET
                    state_json = excluded.state_json,
                    xp = excluded.xp,
                    streak = excluded.streak,
                    best_streak = excluded.best_streak,
                    last_active_date = excluded.last_active_date,
                    reminder_time = excluded.reminder_time,
                    updated_at = excluded.updated_at
                """,
                (
                    user_id,
                    json.dumps(clean),
                    int(clean["xp"]),
                    int(clean["streak"]),
                    int(clean["bestStreak"]),
                    clean.get("lastActiveDate"),
                    clean["reminderTime"],
                    self._now_iso(),
                ),
            )
            return clean

    def list_reminder_candidates(self, ref_date: str | None = None) -> list[dict[str, Any]]:
        """Return accounts whose daily quest is not yet finished for ref_date."""
        today = ref_date or today_iso()
        with self.connect() as conn:
            rows = conn.execute(
                """
                SELECT u.email, u.name, p.streak, p.last_active_date, p.reminder_time, p.state_json
                FROM progress p
                JOIN users u ON u.id = p.user_id
                """
            ).fetchall()
        results: list[dict[str, Any]] = []
        for row in rows:
            state = sanitize_state(json.loads(row["state_json"]))
            done_today = bool((state.get("dailyLogs", {}).get(today) or {}).get("done"))
            results.append(
                {
                    "email": row["email"],
                    "name": row["name"],
                    "streak": state["streak"],
                    "freezes": state["freezes"],
                    "doneToday": done_today,
                    "reminderTime": row["reminder_time"],
                    "activeTrack": state["activeTrack"],
                    "lastActiveDate": state.get("lastActiveDate"),
                }
            )
        return results
