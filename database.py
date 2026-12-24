"""
Unified Database Layer for Python Modules.
Shares the EXACT SAME SQLite database (`backend/data/smartdesk.db`) with the Node.js
Express backend when DB_CLIENT=sqlite (default temporary dev setup), OR PostgreSQL
when DB_CLIENT=postgres.

Does NOT write to the legacy conflicting `tickets.db`.
"""
from __future__ import annotations

import json
import os
import secrets
import sqlite3
import uuid
from contextlib import contextmanager
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any, Dict, List, Optional

import config
from pii_service import redact_deep, redact_text, redact_word_timestamps

_pg_pool = None
SQLITE_MIGRATIONS_DIR = Path(__file__).resolve().parent / "backend" / "db" / "sqlite"

ALLOWED_UPDATE_COLUMNS = {
    "title",
    "description",
    "category",
    "priority",
    "status",
    "assigned_team",
    "resolution_notes",
}


def _now_iso() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.%f")[:-3] + "Z"


def _is_postgres() -> bool:
    return config.DB_CLIENT == "postgres"


def _get_pg_pool():
    global _pg_pool
    if _pg_pool is not None:
        return _pg_pool
    if not config.DATABASE_URL:
        raise RuntimeError("DATABASE_URL is required when DB_CLIENT=postgres.")
    from psycopg2.pool import ThreadedConnectionPool
    _pg_pool = ThreadedConnectionPool(minconn=1, maxconn=10, dsn=config.DATABASE_URL)
    return _pg_pool


def _ensure_sqlite_schema(conn: sqlite3.Connection) -> None:
    conn.execute("PRAGMA foreign_keys = ON;")
    conn.execute("PRAGMA journal_mode = WAL;")
    conn.execute("PRAGMA busy_timeout = 5000;")
    conn.execute(
        """CREATE TABLE IF NOT EXISTS schema_migrations (
             version    TEXT PRIMARY KEY,
             checksum   TEXT NOT NULL,
             applied_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
           )"""
    )
    if not SQLITE_MIGRATIONS_DIR.exists():
        return
    import hashlib
    for sql_file in sorted(SQLITE_MIGRATIONS_DIR.glob("*.sql")):
        sql_text = sql_file.read_text(encoding="utf-8")
        checksum = hashlib.sha256(sql_text.encode("utf-8")).hexdigest()
        existing = conn.execute(
            "SELECT checksum FROM schema_migrations WHERE version = ?", (sql_file.name,)
        ).fetchone()
        if existing:
            continue
        conn.executescript(sql_text)
        conn.execute(
            "INSERT INTO schema_migrations (version, checksum) VALUES (?, ?)",
            (sql_file.name, checksum),
        )
    conn.commit()


@contextmanager
def get_conn():
    if _is_postgres():
        pool = _get_pg_pool()
        conn = pool.getconn()
        try:
            with conn.cursor() as cur:
                cur.execute("SET TIME ZONE 'UTC'")
            yield conn
            conn.commit()
        except Exception:
            conn.rollback()
            raise
        finally:
            pool.putconn(conn)
    else:
        db_path = Path(config.SQLITE_DB_PATH)
        db_path.parent.mkdir(parents=True, exist_ok=True)
        conn = sqlite3.connect(str(db_path), timeout=10.0)
        conn.row_factory = sqlite3.Row
        try:
            conn.execute("PRAGMA foreign_keys = ON;")
            conn.execute("PRAGMA journal_mode = WAL;")
            conn.execute("PRAGMA busy_timeout = 5000;")
            yield conn
            conn.commit()
        except Exception:
            conn.rollback()
            raise
        finally:
            conn.close()


def _exec(conn, sql_pg: str, params: tuple | list = (), fetch: str = "none"):
    """Executes parameterized SQL cleanly on either SQLite (`?`) or PostgreSQL (`%s`)."""
    if _is_postgres():
        from psycopg2.extras import RealDictCursor
        with conn.cursor(cursor_factory=RealDictCursor) as cur:
            cur.execute(sql_pg, params)
            if fetch == "one":
                row = cur.fetchone()
                return dict(row) if row else None
            if fetch == "all":
                return [dict(r) for r in cur.fetchall()]
            return cur.rowcount
    else:
        sql_sqlite = sql_pg.replace("%s", "?")
        cur = conn.execute(sql_sqlite, params)
        if fetch == "one":
            row = cur.fetchone()
            return dict(row) if row else None
        if fetch == "all":
            return [dict(r) for r in cur.fetchall()]
        return cur.rowcount


def create_database() -> None:
    """Ensures shared SQLite schema exists or verifies PostgreSQL connectivity."""
    with get_conn() as conn:
        if _is_postgres():
            _exec(conn, "SELECT 1", fetch="one")
        else:
            _ensure_sqlite_schema(conn)


def _generate_ticket_number() -> str:
    date_str = datetime.now(timezone.utc).strftime("%Y%m%d")
    return f"SMD-{date_str}-{secrets.token_hex(3).upper()}"


def _normalize_row(row: Dict[str, Any]) -> Dict[str, Any]:
    out = dict(row)
    out.setdefault("employee_name", out.get("requester_name"))
    out.setdefault("employee_id", out.get("employee_code"))
    out.setdefault("mobile_number", out.get("requester_phone"))
    out.setdefault("email", out.get("requester_email"))
    out.setdefault("assigned_department", out.get("assigned_team"))
    out.setdefault("ticket_summary", out.get("summary"))
    out.setdefault("transcript", out.get("raw_text") or "")
    for key in ("created_at", "updated_at", "resolved_at", "sla_due_at", "sla_response_due_at"):
        if isinstance(out.get(key), datetime):
            out[key] = out[key].astimezone(timezone.utc).isoformat()
    return out


_BASE_SELECT = """
    SELECT
      t.*,
      s.response_due_at AS sla_response_due_at,
      s.resolution_due_at AS sla_due_at,
      s.resolved_at AS resolved_at,
      s.paused_at AS sla_paused_at,
      s.response_breached AS sla_response_breached,
      s.resolution_breached AS sla_resolution_breached,
      tr.raw_text AS raw_text,
      tr.file_name AS file_name
    FROM tickets t
    LEFT JOIN sla_records s ON s.ticket_id = t.id
    LEFT JOIN transcripts tr ON tr.id = t.transcript_id
"""


def create_ticket(data: Dict[str, Any]) -> str:
    """Creates transcript, ticket, SLA record, SLA event, status history, and audit log atomically."""
    category = data.get("category") if data.get("category") in config.CATEGORIES else "Application Support"
    priority = data.get("priority") if data.get("priority") in config.PRIORITIES else "Medium"
    status = data.get("status") if data.get("status") in config.STATUSES else "Open"
    sentiment = data.get("sentiment") if data.get("sentiment") in config.SENTIMENTS else "Neutral"
    runbook_action = data.get("runbook_action") if data.get("runbook_action") in config.RUNBOOK_ACTIONS else "none"
    assigned_team = data.get("assigned_department") or data.get("assigned_team") or config.CATEGORY_TO_TEAM[category]
    ticket_number = data.get("ticket_number") or _generate_ticket_number()
    now_dt = datetime.now(timezone.utc)
    now_iso = now_dt.strftime("%Y-%m-%dT%H:%M:%S.%f")[:-3] + "Z"

    raw_transcript = data.get("transcript") or ""
    clean_transcript = redact_text(raw_transcript)
    redacted_words = redact_word_timestamps(data.get("words") or [])
    ticket_id = str(uuid.uuid4())

    with get_conn() as conn:
        if not _is_postgres():
            _ensure_sqlite_schema(conn)

        transcript_id = None
        if clean_transcript.strip():
            transcript_id = str(uuid.uuid4())
            _exec(
                conn,
                """INSERT INTO transcripts (
                     id, file_name, raw_text, language, duration_seconds, word_timestamps, status, created_at, updated_at
                   ) VALUES (%s, %s, %s, %s, %s, %s, 'Success', %s, %s)""",
                (
                    transcript_id,
                    data.get("file_name") or "voice_upload",
                    clean_transcript,
                    data.get("language"),
                    data.get("duration"),
                    json.dumps(redacted_words),
                    now_iso,
                    now_iso,
                ),
            )

        _exec(
            conn,
            """INSERT INTO tickets (
                 id, ticket_number, requester_name, requester_email, requester_phone, employee_code,
                 transcript_id, title, description, category, priority, status,
                 assigned_team, sentiment, summary, suggested_resolution,
                 can_auto_resolve, runbook_action, runbook_status,
                 extraction_source, extraction_model, is_heuristic, created_at, updated_at
               ) VALUES (
                 %s, %s, %s, %s, %s, %s,
                 %s, %s, %s, %s, %s, %s,
                 %s, %s, %s, %s,
                 %s, %s, 'Ready',
                 %s, %s, %s, %s, %s
               )""",
            (
                ticket_id,
                ticket_number,
                data.get("employee_name") or data.get("requester_name"),
                data.get("email") or data.get("requester_email"),
                data.get("mobile_number") or data.get("requester_phone"),
                data.get("employee_id") or data.get("employee_code"),
                transcript_id,
                redact_text(data.get("title") or "Untitled Ticket"),
                redact_text(data.get("description") or clean_transcript),
                category,
                priority,
                status,
                assigned_team,
                sentiment,
                redact_text(data.get("ticket_summary") or data.get("summary") or ""),
                redact_text(data.get("suggested_resolution") or ""),
                1 if (data.get("can_auto_resolve") and runbook_action != "none") else 0,
                runbook_action,
                data.get("extraction_source") or "python_streamlit",
                data.get("extraction_model"),
                1 if data.get("is_heuristic") else 0,
                now_iso,
                now_iso,
            ),
        )

        resp_h, res_h = config.SLA_HOURS_BY_PRIORITY[priority]
        resp_due = (now_dt + timedelta(hours=resp_h)).strftime("%Y-%m-%dT%H:%M:%S.%f")[:-3] + "Z"
        res_due = (now_dt + timedelta(hours=res_h)).strftime("%Y-%m-%dT%H:%M:%S.%f")[:-3] + "Z"
        sla_id = str(uuid.uuid4())
        _exec(
            conn,
            """INSERT INTO sla_records (
                 id, ticket_id, priority, response_target_min, resolution_target_min,
                 started_at, response_due_at, resolution_due_at, created_at, updated_at
               ) VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s, %s)""",
            (sla_id, ticket_id, priority, int(resp_h * 60), int(res_h * 60), now_iso, resp_due, res_due, now_iso, now_iso),
        )
        if not _is_postgres():
            _exec(
                conn,
                """INSERT INTO sla_events (id, sla_record_id, ticket_id, event_type, details, metadata, occurred_at, created_at)
                   VALUES (%s, %s, %s, 'created', %s, '{}', %s, %s)""",
                (str(uuid.uuid4()), sla_id, ticket_id, f"SLA started for priority {priority}.", now_iso, now_iso),
            )
        _exec(
            conn,
            """INSERT INTO ticket_status_history (id, ticket_id, from_status, to_status, note, created_at, updated_at)
               VALUES (%s, %s, NULL, %s, %s, %s, %s)""",
            (str(uuid.uuid4()), ticket_id, status, "Created via Python module", now_iso, now_iso),
        )
        _exec(
            conn,
            """INSERT INTO audit_logs (id, ticket_id, ticket_number, action, actor_label, details, metadata, created_at, updated_at)
               VALUES (%s, %s, %s, 'TICKET_INGESTED', 'SmartDesk Python Client', %s, '{}', %s, %s)""",
            (str(uuid.uuid4()), ticket_id, ticket_number, f"Category: {category}, Priority: {priority}", now_iso, now_iso),
        )

    return ticket_number


def get_ticket(ticket_number: str) -> Optional[Dict[str, Any]]:
    with get_conn() as conn:
        row = _exec(conn, f"{_BASE_SELECT} WHERE t.ticket_number = %s", (ticket_number,), fetch="one")
        return _normalize_row(row) if row else None


def get_all_tickets() -> List[Dict[str, Any]]:
    with get_conn() as conn:
        rows = _exec(conn, f"{_BASE_SELECT} WHERE t.archived_at IS NULL ORDER BY t.created_at DESC", fetch="all")
        return [_normalize_row(r) for r in rows]


def search_ticket(query_str: str) -> List[Dict[str, Any]]:
    q = f"%{query_str.strip().lower()}%"
    with get_conn() as conn:
        rows = _exec(
            conn,
            f"""{_BASE_SELECT}
                WHERE t.archived_at IS NULL
                  AND (LOWER(t.ticket_number) LIKE %s OR LOWER(t.title) LIKE %s
                       OR LOWER(COALESCE(t.requester_name,'')) LIKE %s
                       OR LOWER(COALESCE(t.employee_code,'')) LIKE %s
                       OR LOWER(COALESCE(t.requester_email,'')) LIKE %s)
                ORDER BY t.created_at DESC""",
            (q, q, q, q, q),
            fetch="all",
        )
        return [_normalize_row(r) for r in rows]


def update_ticket(ticket_number: str, fields: Dict[str, Any]) -> bool:
    safe_items = [(k, v) for k, v in fields.items() if k in ALLOWED_UPDATE_COLUMNS]
    if not safe_items:
        return False
    set_sql = ", ".join(f"{col} = %s" for col, _ in safe_items) + ", updated_at = %s"
    values = [
        redact_text(v) if isinstance(v, str) and col in ("title", "description", "resolution_notes") else v
        for col, v in safe_items
    ]
    values.extend([_now_iso(), ticket_number])
    with get_conn() as conn:
        count = _exec(conn, f"UPDATE tickets SET {set_sql} WHERE ticket_number = %s AND archived_at IS NULL", tuple(values))
        return count > 0


def update_ticket_status(ticket_number: str, status: str) -> bool:
    if status not in config.STATUSES:
        raise ValueError(f"Invalid status '{status}'. Allowed: {config.STATUSES}")
    now_iso = _now_iso()
    with get_conn() as conn:
        row = _exec(conn, "SELECT id, status FROM tickets WHERE ticket_number = %s AND archived_at IS NULL", (ticket_number,), fetch="one")
        if not row:
            return False
        _exec(conn, "UPDATE tickets SET status = %s, updated_at = %s WHERE id = %s", (status, now_iso, row["id"]))
        if status in config.RESOLVED_STATUSES:
            _exec(conn, "UPDATE sla_records SET resolved_at = COALESCE(resolved_at, %s), updated_at = %s WHERE ticket_id = %s", (now_iso, now_iso, row["id"]))
        _exec(
            conn,
            "INSERT INTO ticket_status_history (id, ticket_id, from_status, to_status, created_at, updated_at) VALUES (%s, %s, %s, %s, %s, %s)",
            (str(uuid.uuid4()), row["id"], row["status"], status, now_iso, now_iso),
        )
        _exec(
            conn,
            """INSERT INTO audit_logs (id, ticket_id, ticket_number, action, actor_label, details, metadata, created_at, updated_at)
               VALUES (%s, %s, %s, 'STATUS_UPDATED', 'SmartDesk Python Client', %s, '{}', %s, %s)""",
            (str(uuid.uuid4()), row["id"], ticket_number, f"{row['status']} -> {status}", now_iso, now_iso),
        )
        return True


def archive_ticket(ticket_number: str) -> bool:
    now_iso = _now_iso()
    with get_conn() as conn:
        row = _exec(conn, "SELECT id FROM tickets WHERE ticket_number = %s AND archived_at IS NULL", (ticket_number,), fetch="one")
        if not row:
            return False
        _exec(conn, "UPDATE tickets SET archived_at = %s, updated_at = %s WHERE id = %s", (now_iso, now_iso, row["id"]))
        _exec(
            conn,
            """INSERT INTO audit_logs (id, ticket_id, ticket_number, action, actor_label, details, metadata, created_at, updated_at)
               VALUES (%s, %s, %s, 'TICKET_ARCHIVED', 'SmartDesk Python Client', 'Archived ticket', '{}', %s, %s)""",
            (str(uuid.uuid4()), row["id"], ticket_number, now_iso, now_iso),
        )
        return True


def delete_ticket(ticket_number: str) -> bool:
    return archive_ticket(ticket_number)


def get_tickets_by_status() -> Dict[str, int]:
    with get_conn() as conn:
        rows = _exec(conn, "SELECT status, COUNT(*) AS c FROM tickets WHERE archived_at IS NULL GROUP BY status", fetch="all")
        return {r["status"]: int(r["c"]) for r in rows}


def get_tickets_by_department() -> Dict[str, int]:
    with get_conn() as conn:
        rows = _exec(conn, "SELECT assigned_team, COUNT(*) AS c FROM tickets WHERE archived_at IS NULL GROUP BY assigned_team", fetch="all")
        return {(r["assigned_team"] or "Unassigned"): int(r["c"]) for r in rows}


def get_tickets_by_priority() -> Dict[str, int]:
    with get_conn() as conn:
        rows = _exec(conn, "SELECT priority, COUNT(*) AS c FROM tickets WHERE archived_at IS NULL GROUP BY priority", fetch="all")
        return {r["priority"]: int(r["c"]) for r in rows}


def log_audit_action(ticket_number: str, action: str, actor: str = "SmartDesk Python", details: str = "", metadata: dict | None = None) -> None:
    now_iso = _now_iso()
    with get_conn() as conn:
        row = _exec(conn, "SELECT id FROM tickets WHERE ticket_number = %s", (ticket_number,), fetch="one")
        ticket_id = row["id"] if row else None
        _exec(
            conn,
            """INSERT INTO audit_logs (id, ticket_id, ticket_number, action, actor_label, details, metadata, created_at, updated_at)
               VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s)""",
            (str(uuid.uuid4()), ticket_id, ticket_number, action, redact_text(actor), redact_text(details), json.dumps(redact_deep(metadata or {})), now_iso, now_iso),
        )


def get_audit_logs(ticket_number: str) -> List[Dict[str, Any]]:
    with get_conn() as conn:
        return _exec(
            conn,
            """SELECT id, ticket_number, action, actor_label AS actor, details, created_at
               FROM audit_logs
               WHERE ticket_number = %s
               ORDER BY created_at ASC""",
            (ticket_number,),
            fetch="all",
        )


def execute_runbook(ticket_number: str, runbook_action: str, actor: str = "SmartDesk Python Client") -> Dict[str, Any]:
    if runbook_action not in config.RUNBOOK_ACTIONS or runbook_action == "none":
        raise ValueError(f"Disallowed runbook action: {runbook_action}")
    now_iso = _now_iso()
    summary = f"[SIMULATED] Playbook '{runbook_action}' logged (no live endpoint command executed)."
    with get_conn() as conn:
        row = _exec(conn, "SELECT id, status FROM tickets WHERE ticket_number = %s AND archived_at IS NULL", (ticket_number,), fetch="one")
        if not row:
            raise ValueError(f"Ticket not found: {ticket_number}")
        _exec(
            conn,
            """INSERT INTO runbook_executions (
                 id, ticket_id, runbook_action, runbook_name, execution_mode, status, action_steps, output_summary, started_at, completed_at, created_at, updated_at
               ) VALUES (%s, %s, %s, %s, 'simulated', 'Success', '[]', %s, %s, %s, %s, %s)""",
            (str(uuid.uuid4()), row["id"], runbook_action, runbook_action, summary, now_iso, now_iso, now_iso, now_iso),
        )
        _exec(
            conn,
            "UPDATE tickets SET status = 'Resolved (Autonomous)', runbook_status = 'Simulated Success', resolution_notes = %s, updated_at = %s WHERE id = %s",
            (summary, now_iso, row["id"]),
        )
        _exec(
            conn,
            "UPDATE sla_records SET resolved_at = COALESCE(resolved_at, %s), updated_at = %s WHERE ticket_id = %s",
            (now_iso, now_iso, row["id"]),
        )
        _exec(
            conn,
            """INSERT INTO audit_logs (id, ticket_id, ticket_number, action, actor_label, details, metadata, created_at, updated_at)
               VALUES (%s, %s, %s, 'RUNBOOK_EXECUTED_SIMULATED', %s, %s, '{}', %s, %s)""",
            (str(uuid.uuid4()), row["id"], ticket_number, redact_text(actor), summary, now_iso, now_iso),
        )
    return {"success": True, "execution_mode": "simulated", "ticket_number": ticket_number, "action": runbook_action, "details": summary}
