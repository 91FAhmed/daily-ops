#!/usr/bin/env python3
"""Zero-dependency local HTTP server for OpsQuest.

Serves static assets from ./public (same folder deployed to Cloudflare Pages / Vercel)
and provides SQLite-backed /api/* endpoints for auth & progress sync.
"""

from __future__ import annotations

import http.cookies
import json
import mimetypes
import os
import urllib.parse
import urllib.request
from http import HTTPStatus
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any

from db import OpsQuestDB, compute_level
from sql_sandbox import get_schema_info, run_sandbox_sql

BASE_DIR = Path(__file__).resolve().parent
PUBLIC_DIR = BASE_DIR / "public"
SESSION_COOKIE = "opsquest_session"
GOOGLE_CLIENT_ID = os.environ.get("GOOGLE_CLIENT_ID", "").strip()

DB = OpsQuestDB(os.environ.get("OPSQUEST_DB_PATH") or (BASE_DIR / "data" / "opsquest.db"))


def verify_google_id_token(id_token: str) -> dict[str, Any]:
    """Verify a Google Identity Services ID token via Google's tokeninfo endpoint."""
    if not GOOGLE_CLIENT_ID:
        raise ValueError("GOOGLE_CLIENT_ID is not configured on this server.")
    if not id_token or len(id_token) < 20:
        raise ValueError("Missing Google ID token.")
    url = "https://oauth2.googleapis.com/tokeninfo?id_token=" + urllib.parse.quote(id_token, safe="")
    req = urllib.request.Request(url, headers={"Accept": "application/json"})
    with urllib.request.urlopen(req, timeout=8) as resp:
        data = json.loads(resp.read().decode("utf-8"))
    if data.get("aud") != GOOGLE_CLIENT_ID:
        raise ValueError("Google token audience mismatch.")
    if str(data.get("email_verified", "")).lower() != "true":
        raise ValueError("Google email is not verified.")
    return {
        "email": data["email"],
        "name": data.get("name") or data["email"].split("@")[0],
        "picture": data.get("picture") or "",
    }


class OpsQuestHandler(SimpleHTTPRequestHandler):
    def __init__(self, *args: Any, **kwargs: Any):
        super().__init__(*args, directory=str(PUBLIC_DIR), **kwargs)

    def log_message(self, format: str, *args: Any) -> None:
        if os.environ.get("OPSQUEST_QUIET") == "1":
            return
        super().log_message(format, *args)

    def _get_cookie_token(self) -> str | None:
        cookie_header = self.headers.get("Cookie")
        if not cookie_header:
            return None
        jar = http.cookies.SimpleCookie()
        try:
            jar.load(cookie_header)
        except http.cookies.CookieError:
            return None
        morsel = jar.get(SESSION_COOKIE)
        return morsel.value if morsel else None

    def _read_json_body(self) -> dict[str, Any]:
        length = int(self.headers.get("Content-Length") or 0)
        if length <= 0 or length > 512_000:
            return {}
        raw = self.rfile.read(length)
        return json.loads(raw.decode("utf-8"))

    def _send_json(
        self,
        payload: dict[str, Any],
        status: int = 200,
        set_cookie: str | None = None,
        clear_cookie: bool = False,
    ) -> None:
        body = json.dumps(payload).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        if set_cookie:
            self.send_header(
                "Set-Cookie",
                f"{SESSION_COOKIE}={set_cookie}; Path=/; HttpOnly; SameSite=Lax; Max-Age=2592000",
            )
        elif clear_cookie:
            self.send_header(
                "Set-Cookie",
                f"{SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0",
            )
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self) -> None:
        parsed = urllib.parse.urlparse(self.path)
        path = parsed.path

        if path == "/api/health":
            self._send_json({"ok": True, "mode": "sqlite"})
            return

        if path == "/api/config":
            self._send_json(
                {
                    "backend": "sqlite",
                    "googleClientId": GOOGLE_CLIENT_ID or None,
                    "googleOAuthEnabled": bool(GOOGLE_CLIENT_ID),
                    "localEmailAuthEnabled": True,
                }
            )
            return

        if path == "/api/auth/me":
            user = DB.get_session_user(self._get_cookie_token())
            if not user:
                self._send_json({"authenticated": False, "user": None, "state": None})
                return
            state = DB.get_state(user["id"])
            self._send_json(
                {
                    "authenticated": True,
                    "user": user,
                    "state": state,
                    "level": compute_level(state["xp"]),
                }
            )
            return

        if path == "/api/state":
            user = DB.get_session_user(self._get_cookie_token())
            if not user:
                self._send_json({"error": "Not signed in."}, status=HTTPStatus.UNAUTHORIZED)
                return
            state = DB.get_state(user["id"])
            self._send_json({"state": state, "level": compute_level(state["xp"])})
            return

        if path == "/api/reminders/status":
            self._send_json({"reminders": DB.list_reminder_candidates()})
            return

        if path == "/api/sql/schema":
            self._send_json(get_schema_info())
            return

        if path.startswith("/api/"):
            self._send_json({"error": "Endpoint not found."}, status=HTTPStatus.NOT_FOUND)
            return

        # Serve static assets from public/, fallback to index.html for unknown UI routes
        target = (PUBLIC_DIR / path.lstrip("/")).resolve()
        if str(target).startswith(str(PUBLIC_DIR.resolve())) and target.is_file():
            mime, _ = mimetypes.guess_type(str(target))
            data = target.read_bytes()
            self.send_response(HTTPStatus.OK)
            self.send_header("Content-Type", f"{mime or 'application/octet-stream'}")
            self.send_header("Content-Length", str(len(data)))
            if target.name == "sw.js":
                self.send_header("Cache-Control", "no-cache")
            self.end_headers()
            self.wfile.write(data)
            return

        index_file = PUBLIC_DIR / "index.html"
        if index_file.is_file() and not path.startswith("/data/"):
            data = index_file.read_bytes()
            self.send_response(HTTPStatus.OK)
            self.send_header("Content-Type", "text/html; charset=utf-8")
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)
            return

        self._send_json({"error": "Not found"}, status=HTTPStatus.NOT_FOUND)

    def do_POST(self) -> None:
        parsed = urllib.parse.urlparse(self.path)
        path = parsed.path

        try:
            body = self._read_json_body()
        except Exception:
            self._send_json({"error": "Invalid JSON body."}, status=HTTPStatus.BAD_REQUEST)
            return

        try:
            if path == "/api/auth/register":
                user = DB.create_local_user(
                    body.get("email", ""),
                    body.get("password", ""),
                    body.get("name", ""),
                )
                token = DB.create_session(user["id"])
                state = DB.get_state(user["id"])
                self._send_json(
                    {"user": user, "state": state, "level": compute_level(state["xp"])},
                    status=HTTPStatus.CREATED,
                    set_cookie=token,
                )
                return

            if path == "/api/auth/login":
                user = DB.authenticate_local_user(body.get("email", ""), body.get("password", ""))
                token = DB.create_session(user["id"])
                state = DB.get_state(user["id"])
                self._send_json(
                    {"user": user, "state": state, "level": compute_level(state["xp"])},
                    set_cookie=token,
                )
                return

            if path == "/api/auth/google":
                profile = verify_google_id_token(body.get("idToken", ""))
                user = DB.upsert_google_user(profile["email"], profile["name"], profile["picture"])
                token = DB.create_session(user["id"])
                state = DB.get_state(user["id"])
                self._send_json(
                    {"user": user, "state": state, "level": compute_level(state["xp"])},
                    set_cookie=token,
                )
                return

            if path == "/api/auth/logout":
                DB.delete_session(self._get_cookie_token())
                self._send_json({"ok": True}, clear_cookie=True)
                return

            if path == "/api/state":
                user = DB.get_session_user(self._get_cookie_token())
                if not user:
                    self._send_json({"error": "Not signed in."}, status=HTTPStatus.UNAUTHORIZED)
                    return
                saved = DB.save_state(user["id"], body.get("state") or {})
                self._send_json({"state": saved, "level": compute_level(saved["xp"])})
                return

            if path == "/api/sql/run":
                result = run_sandbox_sql(
                    body.get("query", ""),
                    verify_select=body.get("verifySelect"),
                    expected_rows=body.get("expectedRows"),
                    ordered=bool(body.get("ordered", False)),
                )
                self._send_json(result, status=HTTPStatus.OK)
                return

            self._send_json({"error": "Endpoint not found."}, status=HTTPStatus.NOT_FOUND)
        except ValueError as exc:
            self._send_json({"error": str(exc)}, status=HTTPStatus.BAD_REQUEST)
        except Exception as exc:
            self._send_json({"error": f"Server error: {exc}"}, status=HTTPStatus.INTERNAL_SERVER_ERROR)

    def do_PUT(self) -> None:
        self.do_POST()


def main() -> None:
    host = os.environ.get("HOST", "127.0.0.1")
    port = int(os.environ.get("PORT", "8080"))
    server = ThreadingHTTPServer((host, port), OpsQuestHandler)
    print(f"OpsQuest running at http://{host}:{port}")
    print(f"Serving static files from: {PUBLIC_DIR}")
    print(f"Google OAuth enabled: {bool(GOOGLE_CLIENT_ID)}")
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\nStopping OpsQuest...")
        server.server_close()


if __name__ == "__main__":
    main()
