# SmartDesk AI Nexus — Enterprise Cognitive ITSM Platform (SQLite Development Setup)

SmartDesk AI replaces manual IT ticket intake with a **secure, voice-first ITSM platform** powered by **Groq Whisper Large V3** and **`openai/gpt-oss-20b`**.

> **Current Database Mode (Temporary Development Setup):**
> - Uses a **single centralized SQLite database file**: `backend/data/smartdesk.db` via Node.js 24 built-in `node:sqlite` (`DatabaseSync`) — **zero PostgreSQL installation required**.
> - **Both Node.js (`backend/db/pool.js`) and Python (`database.py`) share `backend/data/smartdesk.db`** with `PRAGMA foreign_keys = ON`, `WAL` journal mode, and `busy_timeout = 5000`.
> - Legacy files `backend/data/embedded_db.json` and root `tickets.db` are **preserved untouched** (never deleted or overwritten).
> - **Future PostgreSQL Migration Path:** Switch `DB_CLIENT=postgres` and supply `DATABASE_URL=postgresql://...` — the exact same repository/service interface and mirrored migrations (`backend/db/migrations/`) remain ready.

---

## Database Schema (15 Normalized Tables)

`roles`, `users`, `sessions`, `transcripts`, `incidents`, `tickets`, `incident_tickets`, `ticket_comments`, `ticket_assignments`, `sla_records`, `sla_events`, `ticket_status_history`, `runbook_executions`, `audit_logs`, `notifications` (plus `schema_migrations`).

See [backend/db/DATABASE_MIGRATION_PLAN.md](backend/db/DATABASE_MIGRATION_PLAN.md) for backup, legacy import (`embedded_db.json` / `tickets.db`), and future PostgreSQL migration steps.

---

## Quick Start (Local Development — No PostgreSQL Needed)

### 1. Configure Environment
```powershell
Copy-Item .env.example .env
# Edit .env with your GROQ_API_KEY (DB_CLIENT=sqlite is already the default)
```

### 2. Initialize SQLite Database & Migrations
```powershell
cd backend
npm install
npm run migrate
npm run migrate:status
```
This creates and migrates `backend/data/smartdesk.db` automatically (also runs idempotently on server startup).

### 3. Optional: Backup & Migrate Legacy `embedded_db.json` (Non-Destructive)
```powershell
cd backend
# Dry run first (reads only, zero writes):
npm run migrate:legacy -- --dry-run
# Creates timestamped backup in backend/data/backups/ then imports idempotently:
npm run migrate:legacy
```

### 4. Start Backend & Frontend
```powershell
# Terminal 1
cd backend
npm start

# Terminal 2
cd frontend
npm install
npm run dev
```
Open `http://localhost:3000` and register an account at `/login`.

> **Promoting an Admin/Agent Account (SQLite):**
> ```powershell
> node -e "const {DatabaseSync}=require('node:sqlite'); const db=new DatabaseSync('backend/data/smartdesk.db'); db.prepare(\"UPDATE users SET role_id=(SELECT id FROM roles WHERE name='admin') WHERE email=?\").run('you@company.com');"
> ```

---

## Running Tests

```powershell
# Node.js backend unit & SQLite integration tests
cd backend
npm test

# Frontend TypeScript check & production build
cd ../frontend
npx tsc --noEmit
npm run build

# Python unit tests
cd ..
pytest tests_py -v
```

---

## Switching to PostgreSQL Later

1. Provision PostgreSQL 16 and set in `.env`:
   ```env
   DB_CLIENT=postgres
   DATABASE_URL=postgresql://USER:PASSWORD@HOST:5432/smartdesk_itsm
   ```
2. Run PostgreSQL migrations:
   ```powershell
   cd backend
   npm run migrate
   ```
3. See [backend/db/DATABASE_MIGRATION_PLAN.md](backend/db/DATABASE_MIGRATION_PLAN.md) for transferring data from `backend/data/smartdesk.db` to PostgreSQL.
