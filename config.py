"""
Unified SmartDesk AI Configuration (Python).
Matches Node.js backend canonical enums, SLA targets, and Groq model defaults.
"""
from __future__ import annotations

import os
from dotenv import load_dotenv

load_dotenv()

APP_ENV: str = os.getenv("NODE_ENV", os.getenv("APP_ENV", "development")).strip().lower()
IS_PRODUCTION: bool = APP_ENV == "production"

# ── Core API & Unified Database Storage ────────────────────────────────────────
# Default temporary dev mode: shared SQLite file at backend/data/smartdesk.db
# Future prod mode: set DB_CLIENT=postgres and DATABASE_URL=postgresql://...
DB_CLIENT: str = os.getenv("DB_CLIENT", "sqlite").strip().lower()
if DB_CLIENT in ("postgresql", "pg"):
    DB_CLIENT = "postgres"
elif DB_CLIENT != "postgres":
    DB_CLIENT = "sqlite"

_DEFAULT_SHARED_SQLITE = os.path.join(os.path.dirname(os.path.abspath(__file__)), "backend", "data", "smartdesk.db")
SQLITE_DB_PATH: str = os.getenv("SQLITE_DB_PATH", _DEFAULT_SHARED_SQLITE)
if not os.path.isabs(SQLITE_DB_PATH):
    SQLITE_DB_PATH = os.path.abspath(SQLITE_DB_PATH)

DATABASE_URL: str = os.getenv("DATABASE_URL", "")
GROQ_API_KEY: str = os.getenv("GROQ_API_KEY", "")
GROQ_WHISPER_MODEL: str = os.getenv("GROQ_WHISPER_MODEL", "whisper-large-v3")
GROQ_CHAT_MODEL: str = os.getenv("GROQ_CHAT_MODEL", "openai/gpt-oss-20b")
GROQ_TIMEOUT_SECONDS: float = float(os.getenv("GROQ_TIMEOUT_SECONDS", "60"))
MAX_UPLOAD_MB: int = int(os.getenv("MAX_UPLOAD_MB", "25"))
MAX_UPLOAD_BYTES: int = max(1, MAX_UPLOAD_MB) * 1024 * 1024

# Legacy SQLite file retained ONLY for read-only migration utility
LEGACY_SQLITE_PATH: str = os.getenv("LEGACY_SQLITE_PATH", "tickets.db")

# Mock services strictly forbidden in production
_mock_str = os.getenv("USE_MOCK_SERVICES", "false").strip().lower()
USE_MOCK_SERVICES: bool = (not IS_PRODUCTION) and (_mock_str in ("true", "1", "yes"))

_fallback_str = os.getenv("ALLOW_HEURISTIC_FALLBACK", "false" if IS_PRODUCTION else "true").strip().lower()
ALLOW_HEURISTIC_FALLBACK: bool = _fallback_str in ("true", "1", "yes")

# ── Canonical ITSM Domain Model ────────────────────────────────────────────────
STATUSES = [
    "Open",
    "Pending",
    "In Progress",
    "Resolved",
    "Resolved (Autonomous)",
    "Closed",
]
ACTIVE_STATUSES = ["Open", "Pending", "In Progress"]
RESOLVED_STATUSES = ["Resolved", "Resolved (Autonomous)", "Closed"]

PRIORITIES = ["Critical", "High", "Medium", "Low"]
SENTIMENTS = ["Positive", "Neutral", "Frustrated", "Angry"]

DEPARTMENTS = [
    "Networking Team",
    "Hardware Support Team",
    "Email & Collaboration Team",
    "Application Support Team",
    "Infrastructure Team",
    "Cybersecurity Team",
    "Management Team",
    "Accounts Team",
]

CATEGORIES = [
    "Networking",
    "Hardware",
    "Email & Collaboration",
    "Application Support",
    "Infrastructure",
    "Cybersecurity",
    "Management",
    "Accounts",
]

CATEGORY_TO_TEAM = dict(zip(CATEGORIES, DEPARTMENTS))

RUNBOOK_ACTIONS = [
    "flush_dns_vpn",
    "okta_password_reset",
    "restart_service",
    "reprovision_email",
    "none",
]

# (response_hours, resolution_hours)
SLA_HOURS_BY_PRIORITY = {
    "Critical": (0.5, 2.0),
    "High": (1.0, 4.0),
    "Medium": (4.0, 12.0),
    "Low": (4.0, 12.0),
}

# ── Email Service SMTP Configuration (Env ONLY — never stored in DB) ───────────
SMTP_HOST: str = os.getenv("SMTP_HOST", "")
SMTP_PORT: int = int(os.getenv("SMTP_PORT", "587"))
SMTP_USER: str = os.getenv("SMTP_USER", "")
SMTP_PASSWORD: str = os.getenv("SMTP_PASSWORD", "")
SMTP_SENDER: str = os.getenv("SMTP_SENDER", "")


def get_config_summary() -> dict:
    """Returns a non-sensitive configuration summary safe for display."""
    return {
        "APP_ENV": APP_ENV,
        "DB_CLIENT": DB_CLIENT,
        "SQLITE_DB_PATH": os.path.basename(SQLITE_DB_PATH) if DB_CLIENT == "sqlite" else None,
        "POSTGRES_CONFIGURED": bool(DATABASE_URL),
        "HAS_GROQ_API_KEY": bool(GROQ_API_KEY),
        "USE_MOCK_SERVICES": USE_MOCK_SERVICES,
        "ALLOW_HEURISTIC_FALLBACK": ALLOW_HEURISTIC_FALLBACK,
        "GROQ_MODEL_WHISPER": GROQ_WHISPER_MODEL,
        "GROQ_MODEL_LLM": GROQ_CHAT_MODEL,
        "MAX_UPLOAD_MB": MAX_UPLOAD_MB,
    }
