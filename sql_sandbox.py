"""Safe, ephemeral in-memory SQLite sandbox for OpsQuest SQL Lab."""

from __future__ import annotations

import json
import sqlite3
import time
from typing import Any

MAX_ROWS = 50
MAX_QUERY_LEN = 2000
MAX_MS = 250

SCHEMA_AND_SEED = """
CREATE TABLE servers (
    id INTEGER PRIMARY KEY,
    hostname TEXT NOT NULL,
    region TEXT NOT NULL,
    role TEXT NOT NULL,
    status TEXT NOT NULL,
    cpu_pct INTEGER NOT NULL
);

CREATE TABLE incidents (
    id INTEGER PRIMARY KEY,
    server_id INTEGER NOT NULL,
    severity TEXT NOT NULL,
    summary TEXT NOT NULL,
    duration_min INTEGER NOT NULL,
    status TEXT NOT NULL,
    created_at TEXT NOT NULL,
    FOREIGN KEY (server_id) REFERENCES servers(id)
);

CREATE TABLE http_logs (
    id INTEGER PRIMARY KEY,
    server_id INTEGER NOT NULL,
    path TEXT NOT NULL,
    status_code INTEGER NOT NULL,
    latency_ms INTEGER NOT NULL,
    logged_at TEXT NOT NULL,
    FOREIGN KEY (server_id) REFERENCES servers(id)
);

INSERT INTO servers VALUES
    (1, 'alb-edge-1',  'ap-south-1', 'proxy',   'healthy',   34),
    (2, 'api-app-1',   'ap-south-1', 'backend', 'degraded',  87),
    (3, 'api-app-2',   'ap-south-1', 'backend', 'healthy',   42),
    (4, 'db-mysql-1',  'ap-south-1', 'db',      'unhealthy', 93),
    (5, 'worker-1',    'eu-west-1',  'worker',  'healthy',   28),
    (6, 'cdn-node-1',  'eu-west-1',  'proxy',   'degraded',  76);

INSERT INTO incidents VALUES
    (101, 2, 'P2', 'Elevated 502 on /checkout',     35, 'resolved', '2026-12-20 09:10'),
    (102, 4, 'P1', 'Primary MySQL connection pool', 50, 'resolved', '2026-12-21 14:20'),
    (103, 2, 'P2', 'ECS healthcheck flapping',      25, 'resolved', '2026-12-22 18:05'),
    (104, 6, 'P3', 'Edge cache bypass spike',       15, 'resolved', '2026-12-23 07:45'),
    (105, 4, 'P2', 'Slow replication lag',          30, 'open',     '2026-12-24 11:30'),
    (106, 2, 'P3', 'Disk usage > 85% alert',        10, 'resolved', '2026-12-24 22:00');

INSERT INTO http_logs VALUES
    (1,  1, '/health',    200,  12, '2026-12-25 10:00:01'),
    (2,  2, '/checkout',  502, 840, '2026-12-25 10:00:05'),
    (3,  2, '/checkout',  504, 1520,'2026-12-25 10:00:09'),
    (4,  3, '/checkout',  200,  95, '2026-12-25 10:00:12'),
    (5,  2, '/login',     500, 610, '2026-12-25 10:00:18'),
    (6,  3, '/login',     200,  48, '2026-12-25 10:00:22'),
    (7,  6, '/assets/app',200,  31, '2026-12-25 10:00:28'),
    (8,  2, '/api/orders',502, 920, '2026-12-25 10:00:35'),
    (9,  3, '/api/orders',200, 110, '2026-12-25 10:00:40'),
    (10, 4, '/health',    503, 730, '2026-12-25 10:00:44');
"""

ALLOWED_ACTIONS = {
    sqlite3.SQLITE_SELECT,
    sqlite3.SQLITE_READ,
    sqlite3.SQLITE_FUNCTION,
    sqlite3.SQLITE_CREATE_INDEX,
    sqlite3.SQLITE_CREATE_TABLE,
    sqlite3.SQLITE_INSERT,
    sqlite3.SQLITE_REINDEX,
    sqlite3.SQLITE_ANALYZE,
}

# Only read/query/index statements accepted from user input; reject file/ATTACH/PRAGMA/DROP/DELETE/UPDATE.
FORBIDDEN_KEYWORDS = (
    "attach",
    "detach",
    "pragma",
    "load_extension",
    "vacuum",
    "drop ",
    "delete ",
    "update ",
    "alter ",
    "replace ",
    "insert ",
)


def _strip_sql_comments(sql: str) -> str:
    lines = []
    for line in sql.splitlines():
        trimmed = line.strip()
        if trimmed.startswith("--"):
            continue
        lines.append(line)
    return "\n".join(lines).strip()


def run_sandbox_sql(query: str, verify_select: str | None = None, expected_rows: list[list[Any]] | None = None, ordered: bool = False) -> dict[str, Any]:
    raw = (query or "").strip()
    if not raw:
        return {"ok": False, "error": "Enter a SQL query first."}
    if len(raw) > MAX_QUERY_LEN:
        return {"ok": False, "error": "Query too long (max 2000 chars)."}

    cleaned = _strip_sql_comments(raw)
    if not cleaned:
        return {"ok": False, "error": "Only comments found — write a SQL statement below them."}

    lowered = cleaned.lower()
    for bad in FORBIDDEN_KEYWORDS:
        if bad in lowered:
            return {"ok": False, "error": f"Blocked in sandbox: '{bad.strip().upper()}'. Use SELECT, WITH, EXPLAIN QUERY PLAN, or CREATE INDEX."}

    statements = [s.strip() for s in cleaned.split(";") if s.strip()]
    if len(statements) > 2:
        return {"ok": False, "error": "Run at most 2 statements at a time."}

    for stmt in statements:
        first = stmt.split(None, 1)[0].lower()
        if first not in ("select", "with", "explain", "create"):
            return {"ok": False, "error": f"Unsupported statement '{first.upper()}'. Allowed: SELECT, WITH, EXPLAIN, CREATE INDEX."}
        if first == "create" and not stmt.lower().startswith("create index"):
            return {"ok": False, "error": "Only CREATE INDEX is allowed (no CREATE TABLE/TRIGGER)."}

    conn = sqlite3.connect(":memory:")
    conn.executescript(SCHEMA_AND_SEED)

    deadline = time.monotonic() + (MAX_MS / 1000.0)
    conn.set_progress_handler(lambda: 1 if time.monotonic() > deadline else 0, 1000)

    def _auth(action: int, arg1: Any, arg2: Any, db_name: Any, trigger: Any) -> int:
        if action in (sqlite3.SQLITE_ATTACH, sqlite3.SQLITE_DETACH, sqlite3.SQLITE_PRAGMA):
            return sqlite3.SQLITE_DENY
        if action in (sqlite3.SQLITE_DELETE, sqlite3.SQLITE_UPDATE):
            return sqlite3.SQLITE_DENY
        return sqlite3.SQLITE_OK

    conn.set_authorizer(_auth)

    columns: list[str] = []
    rows: list[list[Any]] = []
    message = ""
    t0 = time.perf_counter()

    try:
        for stmt in statements:
            cur = conn.execute(stmt)
            if cur.description:
                columns = [d[0] for d in cur.description]
                fetched = cur.fetchmany(MAX_ROWS + 1)
                truncated = len(fetched) > MAX_ROWS
                rows = [[round(v, 2) if isinstance(v, float) else v for v in r] for r in fetched[:MAX_ROWS]]
                message = f"{len(rows)}{'+' if truncated else ''} row(s)"
            else:
                if stmt.lower().startswith("create index"):
                    message = "Index created."

        # If verify_select is supplied (e.g., CREATE INDEX drill), run EXPLAIN QUERY PLAN after user's statement
        plan_text = ""
        if verify_select:
            plan_rows = conn.execute(f"EXPLAIN QUERY PLAN {verify_select}").fetchall()
            plan_text = "\n".join(str(r[-1]) for r in plan_rows)
            if not columns:
                columns = ["id", "parent", "notused", "detail"]
                rows = [list(r) for r in plan_rows]

        elapsed_ms = round((time.perf_counter() - t0) * 1000, 2)

        passed = None
        if expected_rows is not None:
            norm_exp = [[round(v, 2) if isinstance(v, float) else v for v in r] for r in expected_rows]
            if ordered:
                passed = rows == norm_exp
            else:
                passed = sorted(json.dumps(r) for r in rows) == sorted(json.dumps(r) for r in norm_exp)

        return {
            "ok": True,
            "columns": columns,
            "rows": rows,
            "rowCount": len(rows),
            "elapsedMs": elapsed_ms,
            "message": message,
            "plan": plan_text,
            "passed": passed,
        }
    except sqlite3.OperationalError as exc:
        return {"ok": False, "error": f"SQL error: {exc}"}
    except Exception as exc:
        return {"ok": False, "error": f"Execution error: {exc}"}
    finally:
        conn.close()


def get_schema_info() -> dict[str, Any]:
    return {
        "tables": [
            {"name": "servers", "columns": ["id", "hostname", "region", "role", "status", "cpu_pct"], "rows": 6},
            {"name": "incidents", "columns": ["id", "server_id", "severity", "summary", "duration_min", "status", "created_at"], "rows": 6},
            {"name": "http_logs", "columns": ["id", "server_id", "path", "status_code", "latency_ms", "logged_at"], "rows": 10},
        ],
        "seedSql": SCHEMA_AND_SEED.strip(),
    }
