"""
Safe, read-only SQLite -> PostgreSQL migrator for legacy tickets.db.
- NEVER deletes or modifies tickets.db (opens in SQLite URI read-only mode).
- Creates a timestamped backup copy first.
- Redacts PII on imported transcripts/descriptions/notes/audit details.
- Idempotent (ON CONFLICT DO NOTHING).

Usage:
    python database/export_sqlite_to_pg.py [--sqlite tickets.db] [--dry-run]
"""
from __future__ import annotations

import argparse
import os
import shutil
import sqlite3
import sys
import uuid
from datetime import datetime, timezone
from pathlib import Path

ROOT_DIR = Path(__file__).resolve().parent.parent
if str(ROOT_DIR) not in sys.path:
    sys.path.insert(0, str(ROOT_DIR))

from dotenv import load_dotenv
load_dotenv(ROOT_DIR / ".env")

import psycopg2
from pii_service import redact_text, extract_contact_info

STATUS_MAP = {
    "pending": "Pending",
    "open": "Open",
    "work in progress": "In Progress",
    "in progress": "In Progress",
    "resolved": "Resolved",
    "resolved (autonomous)": "Resolved (Autonomous)",
    "closed": "Closed",
}

VALID_CATEGORIES = {
    "Networking", "Hardware", "Email & Collaboration", "Application Support",
    "Infrastructure", "Cybersecurity", "Management", "Accounts",
}
VALID_PRIORITIES = {"Critical", "High", "Medium", "Low"}
VALID_SENTIMENTS = {"Positive", "Neutral", "Frustrated", "Angry"}
VALID_RUNBOOKS = {"flush_dns_vpn", "okta_password_reset", "restart_service", "reprovision_email", "none"}
SLA_HOURS = {"Critical": (0.5, 2), "High": (1, 4), "Medium": (4, 12), "Low": (4, 12)}


def parse_dt(val: str | None) -> datetime:
    if not val:
        return datetime.now(timezone.utc)
    for fmt in ("%Y-%m-%d %H:%M:%S", "%Y-%m-%dT%H:%M:%S", "%Y-%m-%dT%H:%M:%S.%fZ"):
        try:
            return datetime.strptime(val[:26], fmt).replace(tzinfo=timezone.utc)
        except ValueError:
            continue
    return datetime.now(timezone.utc)


def migrate_sqlite(sqlite_path: Path, dry_run: bool = False) -> None:
    if not sqlite_path.exists():
        raise FileNotFoundError(f"SQLite database not found: {sqlite_path}")

    if not dry_run:
        backup_dir = sqlite_path.parent / "backups"
        backup_dir.mkdir(parents=True, exist_ok=True)
        ts = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%SZ")
        bak_path = backup_dir / f"{sqlite_path.name}.{ts}.bak"
        shutil.copy2(sqlite_path, bak_path)
        print(f"Backup created at: {bak_path}")

    uri = f"file:{sqlite_path.as_posix()}?mode=ro"
    sconn = sqlite3.connect(uri, uri=True)
    sconn.row_factory = sqlite3.Row
    try:
        scur = sconn.cursor()
        scur.execute("SELECT name FROM sqlite_master WHERE type='table'")
        tables = {r[0] for r in scur.fetchall()}
        tickets = [dict(r) for r in scur.execute("SELECT * FROM tickets").fetchall()] if "tickets" in tables else []
        audits = [dict(r) for r in scur.execute("SELECT * FROM ticket_audit_logs").fetchall()] if "ticket_audit_logs" in tables else []
    finally:
        sconn.close()

    print(f"Found {len(tickets)} tickets and {len(audits)} audit logs in {sqlite_path.name}")
    if dry_run:
        print("Dry-run complete; no PostgreSQL writes performed.")
        return

    db_url = os.getenv("DATABASE_URL")
    if not db_url:
        raise RuntimeError("DATABASE_URL environment variable is required.")

    pg = psycopg2.connect(db_url)
    inserted_tickets = 0
    inserted_audits = 0
    try:
        with pg:
            with pg.cursor() as cur:
                ticket_map = {}
                for t in tickets:
                    raw_transcript = t.get("transcript") or ""
                    contacts = extract_contact_info(raw_transcript)
                    cat = t.get("category") if t.get("category") in VALID_CATEGORIES else "Application Support"
                    prio = t.get("priority") if t.get("priority") in VALID_PRIORITIES else "Medium"
                    stat = STATUS_MAP.get((t.get("status") or "Open").strip().lower(), "Open")
                    sent = t.get("sentiment") if t.get("sentiment") in VALID_SENTIMENTS else "Neutral"
                    rb = t.get("runbook_action") if t.get("runbook_action") in VALID_RUNBOOKS else "none"
                    created_at = parse_dt(t.get("created_at"))
                    updated_at = parse_dt(t.get("updated_at") or t.get("created_at"))
                    resolved_at = parse_dt(t["resolved_at"]) if t.get("resolved_at") else None

                    tid = str(uuid.uuid5(uuid.NAMESPACE_DNS, f"smartdesk-sqlite-{t['ticket_number']}"))
                    tr_id = str(uuid.uuid5(uuid.NAMESPACE_DNS, f"smartdesk-sqlite-tr-{t['ticket_number']}"))
                    ticket_map[t["ticket_number"]] = tid

                    if raw_transcript.strip():
                        cur.execute(
                            """INSERT INTO transcripts (id, file_name, raw_text, status, created_at)
                               VALUES (%s, %s, %s, 'Success', %s)
                               ON CONFLICT (id) DO NOTHING""",
                            (tr_id, f"legacy_{t['ticket_number']}.wav", redact_text(raw_transcript), created_at),
                        )

                    cur.execute(
                        """INSERT INTO tickets (
                             id, ticket_number, requester_name, requester_email, requester_phone,
                             employee_code, transcript_id, title, description, category, priority,
                             status, assigned_team, sentiment, summary, suggested_resolution,
                             resolution_notes, can_auto_resolve, runbook_action, runbook_status,
                             extraction_source, created_at, updated_at
                           ) VALUES (
                             %s, %s, %s, %s, %s,
                             %s, %s, %s, %s, %s, %s,
                             %s, %s, %s, %s, %s,
                             %s, %s, %s, %s,
                             'sqlite_migration', %s, %s
                           )
                           ON CONFLICT (ticket_number) DO NOTHING""",
                        (
                            tid,
                            t["ticket_number"],
                            t.get("employee_name") or contacts["employee_name"] or None,
                            t.get("email") or contacts["email"] or None,
                            t.get("mobile_number") or contacts["mobile_number"] or None,
                            t.get("employee_id") or contacts["employee_id"] or None,
                            tr_id if raw_transcript.strip() else None,
                            redact_text(t.get("title") or "Migrated Ticket"),
                            redact_text(t.get("description") or ""),
                            cat,
                            prio,
                            stat,
                            t.get("assigned_department") or "Application Support Team",
                            sent,
                            redact_text(t.get("ticket_summary") or ""),
                            redact_text(t.get("suggested_resolution") or ""),
                            redact_text(t.get("resolution_notes")) if t.get("resolution_notes") else None,
                            bool(t.get("can_auto_resolve")),
                            rb,
                            t.get("runbook_status") or "Ready",
                            created_at,
                            updated_at,
                        ),
                    )
                    if cur.rowcount > 0:
                        inserted_tickets += 1
                        resp_h, res_h = SLA_HOURS[prio]
                        from datetime import timedelta
                        resp_due = created_at + timedelta(hours=resp_h)
                        res_due = created_at + timedelta(hours=res_h)
                        breached = (resolved_at > res_due) if resolved_at else (
                            datetime.now(timezone.utc) > res_due and stat not in ("Resolved", "Resolved (Autonomous)", "Closed")
                        )
                        cur.execute(
                            """INSERT INTO sla_records (
                                 ticket_id, priority, response_target_min, resolution_target_min,
                                 started_at, response_due_at, resolution_due_at, resolved_at,
                                 resolution_breached
                               ) VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s)
                               ON CONFLICT (ticket_id) DO NOTHING""",
                            (tid, prio, int(resp_h * 60), int(res_h * 60), created_at, resp_due, res_due, resolved_at, breached),
                        )

                for a in audits:
                    aid = str(uuid.uuid5(uuid.NAMESPACE_DNS, f"smartdesk-sqlite-audit-{a['id']}"))
                    cur.execute(
                        """INSERT INTO audit_logs (id, ticket_id, ticket_number, action, actor_label, details, created_at)
                           VALUES (%s, %s, %s, %s, %s, %s, %s)
                           ON CONFLICT (id) DO NOTHING""",
                        (
                            aid,
                            ticket_map.get(a.get("ticket_number")),
                            a.get("ticket_number"),
                            a.get("action") or "LEGACY_EVENT",
                            a.get("actor") or "Legacy SQLite",
                            redact_text(a.get("details") or ""),
                            parse_dt(a.get("created_at")),
                        ),
                    )
                    if cur.rowcount > 0:
                        inserted_audits += 1
        print(f"Migration committed: {inserted_tickets} tickets, {inserted_audits} audit logs inserted.")
    finally:
        pg.close()


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description="Migrate legacy SQLite tickets.db into PostgreSQL safely.")
    parser.add_argument("--sqlite", default=str(ROOT_DIR / "tickets.db"), help="Path to SQLite file")
    parser.add_argument("--dry-run", action="store_true", help="Inspect without writing to PostgreSQL")
    args = parser.parse_args()
    migrate_sqlite(Path(args.sqlite), dry_run=args.dry_run)
