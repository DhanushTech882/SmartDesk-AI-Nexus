# SmartDesk AI Nexus — Backup & Database Migration Plan

## 1. Current Setup: Unified SQLite (`backend/data/smartdesk.db`)
- **Engine:** Built-in Node.js `node:sqlite` (`DatabaseSync`, Node v24+) and Python stdlib `sqlite3`.
- **Single Source of Truth:** `backend/data/smartdesk.db` (configurable via `SQLITE_DB_PATH`).
- **Concurrency & Safety:** `PRAGMA foreign_keys = ON`, `PRAGMA journal_mode = WAL`, `PRAGMA synchronous = NORMAL`, `PRAGMA busy_timeout = 5000`.
- **Migrations:** Applied idempotently from `backend/db/sqlite/*.sql` and tracked via SHA-256 checksums in `schema_migrations`.

## 2. Preserving Existing Legacy Data (Zero Data Loss)
The following legacy files are **never deleted or modified**:
- `backend/data/embedded_db.json`
- `tickets.db` (root directory legacy SQLite file used by older Streamlit code)

### Step A: Create Manual Backups Before Any Transfer
```powershell
New-Item -ItemType Directory -Force "backend\data\backups" | Out-Null
Copy-Item "backend\data\embedded_db.json" "backend\data\backups\embedded_db.$(Get-Date -Format yyyyMMddHHmmss).bak"
Copy-Item "tickets.db" "backend\data\backups\tickets.$(Get-Date -Format yyyyMMddHHmmss).bak"
```

### Step B: Preview & Import `embedded_db.json` → `backend/data/smartdesk.db`
```powershell
cd backend
npm run migrate:legacy -- --dry-run
npm run migrate:legacy
```
- Creates an automatic timestamped backup inside `backend/data/backups/`.
- Preserves valid UUIDs and `ticket_number`s (`ON CONFLICT DO NOTHING`).
- Redacts PII on all imported transcripts, word timestamps, descriptions, and audit details.
- Creates corresponding `sla_records` and `sla_events` rows.

### Step C: Python Legacy `tickets.db`
- Python `database.py` now targets `backend/data/smartdesk.db` directly by default (`DB_CLIENT=sqlite`).
- `tickets.db` is left untouched as an archive. If records need to be transferred from `tickets.db`, inspect them read-only (`sqlite3` URI `mode=ro`) and import after deduplicating by `ticket_number`.

## 3. Future Migration Path: SQLite → PostgreSQL 16
All application queries use portable ANSI SQL (`$1, $2` translated cleanly by `backend/db/pool.js`, ISO-8601 UTC timestamps, UUID text keys, and mirrored DDL in `backend/db/migrations/`).

When PostgreSQL is installed:
1. Back up `backend/data/smartdesk.db` (and its `-wal`/`-shm` files if present).
2. Set `DB_CLIENT=postgres` and `DATABASE_URL=postgresql://USER:PASSWORD@HOST:5432/smartdesk_itsm` in `.env`.
3. Run `cd backend && npm run migrate` to apply `backend/db/migrations/001_initial_schema.sql` and `002_seed_roles.sql`.
4. Note: PostgreSQL migration `001_initial_schema.sql` should also have `incident_tickets` and `sla_events` added in a `003_incident_groups_and_sla_events.sql` migration file before copying rows from SQLite.
5. Copy tables in foreign-key dependency order:
   `roles` → `users` → `sessions` → `transcripts` → `incidents` → `tickets` → `incident_tickets` → `ticket_comments` → `ticket_assignments` → `sla_records` → `sla_events` → `ticket_status_history` → `runbook_executions` → `audit_logs` → `notifications`.
6. Verify row counts, check `/api/health` (`dbClient: "postgres"`), and run `npm test`.
