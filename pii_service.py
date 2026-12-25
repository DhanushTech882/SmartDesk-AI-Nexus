"""
SmartDesk AI - Centralized PII Redaction & Contact Extraction Service (Python)
Mirrors backend/services/piiService.py so Node.js and Python share identical rules.

Detects and masks:
  - Private key blocks
  - Passwords / passphrases
  - Secret/API/token key-value pairs
  - Bearer tokens & JWTs
  - Known API key prefixes (sk-, gsk_, ghp_/gho_/github_pat_, AKIA, AIza, xox*-)
  - Long hex secrets (40+ chars)
  - Credit/debit cards (Luhn-validated to reduce false positives)
  - Social Security Numbers (SSN)
  - Email addresses
  - Phone numbers
"""
from __future__ import annotations

import re
from typing import Any, Dict, List, Tuple

EMAIL_RE = re.compile(r"\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b")
SSN_RE = re.compile(r"\b(?!000|666|9\d{2})\d{3}-(?!00)\d{2}-(?!0000)\d{4}\b")
CARD_CANDIDATE_RE = re.compile(r"\b(?:\d[ -]?){12,18}\d\b")
PHONE_RE = re.compile(
    r"(?:(?:\+|00)\d{1,3}[-.\s]*)?(?:\(\d{2,4}\)|\b\d{3})[-.\s]\d{3}[-.\s]\d{4}\b"
    r"|\+\d{1,3}[-.\s]?\d{3}[-.\s]?\d{4}\b"
    r"|\b\d{3}[-.\s]\d{4}\b"
)
EMPLOYEE_ID_RE = re.compile(r"\b(?:EMP-?\d+|E-?\d{3,}|STAFF-?\d+)\b", re.IGNORECASE)
# Spoken email normalization (handles Whisper transcripts such as:
# "alex at example.com", "alex dot kumar at example dot com",
# "alex underscore kumar at example dot com", "alex hyphen kumar at example dot com")
_KNOWN_SPOKEN_TLDS = "com|org|net|edu|gov|io|co|ai|app|dev|corp|info|biz|uk|us|in|de|fr|ca|au|me|tech|cloud|local"
_SPOKEN_SEP_WORD = r"(?:dot|underscore|hyphen|dash|plus)"
_SPOKEN_LOCAL_TOKEN = r"[A-Za-z0-9._%+-]+"
_SPOKEN_DOMAIN_LABEL = r"[A-Za-z0-9-]+"
SPOKEN_EMAIL_RE = re.compile(
    rf"\b({_SPOKEN_LOCAL_TOKEN}(?:[ \t]+{_SPOKEN_SEP_WORD}[ \t]+{_SPOKEN_LOCAL_TOKEN}){{0,4}})[ \t]+at[ \t]+("
    rf"{_SPOKEN_DOMAIN_LABEL}(?:\.{_SPOKEN_DOMAIN_LABEL})*\.[A-Za-z]{{2,24}}"
    rf"|{_SPOKEN_DOMAIN_LABEL}(?:[ \t]+dot[ \t]+{_SPOKEN_DOMAIN_LABEL}){{0,3}}[ \t]+dot[ \t]+(?:{_KNOWN_SPOKEN_TLDS})"
    r")\b",
    re.IGNORECASE,
)
_SPOKEN_EMAIL_LOCAL_STOPWORDS = {
    "me", "us", "is", "was", "are", "be", "it", "this", "that", "here", "there",
    "at", "to", "for", "from", "and", "or", "the", "a", "an", "in", "on",
    "email", "contact", "reach", "call", "mail", "login", "access", "error",
    "issue", "ticket", "vpn", "dns", "password", "working", "stuck", "looking",
}

PASSWORD_QUOTED_RE = re.compile(
    r"\b((?:(?:my|our|the)\s+)?(?:(?:temporary|temp|new|old|current|login|wifi|wi-fi|vpn|email)\s+)?"
    r"(?:password|passwd|pwd|passcode|passphrase|pass)\s*(?:is|=|:)\s*)([\"'])([^\"'\r\n]{1,120})\2",
    re.IGNORECASE,
)
PASSWORD_KV_RE = re.compile(
    r"\b((?:password|passwd|pwd|passcode|passphrase|pass)\s*(?:=|:)\s*)([^\s\"',;]+)",
    re.IGNORECASE,
)
PASSWORD_SPOKEN_PREFIX_RE = re.compile(
    r"\b((?:(?:my|our|the)\s+)?(?:(?:temporary|temp|new|old|current|login|wifi|wi-fi|vpn|email)\s+)?"
    r"(?:password|passwd|pwd|passcode|passphrase|pass)\s+is\s+)",
    re.IGNORECASE,
)
PASSWORD_RE = re.compile(
    r"\b((?:password|passwd|pwd|passcode|passphrase|pass)\s*(?:is|=|:)\s*)([\"']?)([^\s\"',;]+)\2",
    re.IGNORECASE,
)
_MAX_SPOKEN_PASSWORD_TOKENS = 6
_PASSWORD_STATUS_WORDS = {
    "expired", "expiring", "not", "locked", "unlocked", "reset", "wrong",
    "invalid", "incorrect", "missing", "forgotten", "forgot", "changed",
    "changing", "failing", "failed", "broken", "blocked", "working", "too",
    "required", "needed", "empty", "blank", "rejected", "denied", "lost",
    "disabled", "enabled", "suspended", "compromised", "leaked", "old",
    "stale", "corrupt", "unknown", "unrecognized", "being", "still", "also",
    "always", "never", "just", "already", "showing", "saying", "giving",
    "asking", "prompting", "getting", "having", "keeping", "unable",
    "cannot", "can't", "wont", "won't", "doesnt", "doesn't", "isnt", "isn't",
    "no", "none", "same", "different", "fine", "good", "bad", "ok", "okay",
    "out", "down", "up", "set", "pending", "active", "inactive", "revoked",
    "short", "weak", "strong", "a", "an", "the", "my", "your", "our", "their",
    "this", "that", "it", "very", "quite", "really", "now", "currently", "due",
}
_PASSWORD_STOP_WORDS = {
    "and", "but", "or", "so", "because", "then", "please", "thanks", "thank",
    "my", "our", "your", "their", "the", "this", "that", "when", "where", "while",
    "after", "before", "since", "until", "if", "on", "in", "at", "for", "to",
    "from", "with", "email", "phone", "mobile", "number", "vpn", "dns", "wifi",
    "wi-fi", "laptop", "system", "server", "account", "ticket", "error", "issue",
    "call", "reach", "contact", "also", "however", "now", "today", "i", "we",
    "you", "he", "she", "they", "it", "can", "could", "would", "will", "need",
    "want", "help", "cannot", "can't", "keeps", "keep", "here", "there", "currently",
}
BEARER_RE = re.compile(r"\b(Bearer\s+)([A-Za-z0-9._~+/=-]{12,})", re.IGNORECASE)
JWT_RE = re.compile(r"\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b")
API_KEY_RE = re.compile(
    r"\b(?:sk-(?:proj-|live-|test-)?[A-Za-z0-9_-]{20,}"
    r"|gsk_[A-Za-z0-9]{20,}"
    r"|gh[pousr]_[A-Za-z0-9]{30,}"
    r"|github_pat_[A-Za-z0-9_]{22,}"
    r"|AKIA[0-9A-Z]{16}"
    r"|AIza[0-9A-Za-z_-]{35}"
    r"|xox[baprs]-[A-Za-z0-9-]{10,})\b"
)
SECRET_KV_RE = re.compile(
    r"\b((?:api[_-]?key|access[_-]?token|auth[_-]?token|refresh[_-]?token|"
    r"client[_-]?secret|secret[_-]?key|private[_-]?key|secret)\s*(?:is|=|:)\s*)([\"']?)([^\s\"',;]{6,})\2",
    re.IGNORECASE,
)
PRIVATE_KEY_BLOCK_RE = re.compile(
    r"-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----"
)
HEX_SECRET_RE = re.compile(r"\b[0-9a-fA-F]{40,}\b")

SENSITIVE_KEYS = {
    "password", "passwd", "pwd", "password_hash", "passwordhash",
    "secret", "secret_key", "secretkey", "api_key", "apikey",
    "groq_api_key", "openai_api_key", "access_token", "accesstoken",
    "refresh_token", "refreshtoken", "token", "token_hash",
    "authorization", "cookie", "set-cookie", "smtp_password",
    "database_url", "private_key", "card_number", "ssn",
}

NAME_PATTERNS = [
    re.compile(r"(?:my name is|this is|i am|i'm)\s+([A-Z][a-z]+(?:\s+[A-Z][a-z]+)?)", re.IGNORECASE),
    re.compile(r"(?:speaking with|contact)\s+([A-Z][a-z]+(?:\s+[A-Z][a-z]+)?)", re.IGNORECASE),
]


def is_valid_luhn(raw: str) -> bool:
    digits = re.sub(r"[\s-]", "", str(raw or ""))
    if not re.fullmatch(r"\d{13,19}", digits):
        return False
    total = 0
    alt = False
    for ch in reversed(digits):
        n = int(ch)
        if alt:
            n *= 2
            if n > 9:
                n -= 9
        total += n
        alt = not alt
    return total % 10 == 0


def _is_phone_false_positive(candidate: str) -> bool:
    if re.fullmatch(r"\d{4}-\d{2}-\d{2}", candidate):
        return True
    if re.fullmatch(r"\d{3}-\d{2}-\d{4}", candidate):
        return True
    digits = re.sub(r"\D", "", candidate)
    return len(digits) < 7 or len(digits) > 15


def _normalize_spoken_email_parts(local_raw: str, domain_raw: str) -> str:
    local = re.sub(r"\s+dot\s+", ".", str(local_raw or ""), flags=re.IGNORECASE)
    local = re.sub(r"\s+underscore\s+", "_", local, flags=re.IGNORECASE)
    local = re.sub(r"\s+(?:hyphen|dash)\s+", "-", local, flags=re.IGNORECASE)
    local = re.sub(r"\s+plus\s+", "+", local, flags=re.IGNORECASE).strip()
    domain = re.sub(r"\s+dot\s+", ".", str(domain_raw or ""), flags=re.IGNORECASE).strip()
    return f"{local}@{domain}"


def _is_likely_spoken_email(local_raw: str) -> bool:
    trimmed = str(local_raw or "").strip()
    if not trimmed:
        return False
    if not re.search(r"\s+(?:dot|underscore|hyphen|dash|plus)\s+", trimmed, re.IGNORECASE):
        if trimmed.lower() in _SPOKEN_EMAIL_LOCAL_STOPWORDS:
            return False
    return True


def find_spoken_email_spans(text: str) -> List[Tuple[int, int, str]]:
    spans: List[Tuple[int, int, str]] = []
    if not text:
        return spans
    pos = 0
    while pos < len(text):
        m = SPOKEN_EMAIL_RE.search(text, pos)
        if m is None:
            break
        local_raw, domain_raw = m.group(1), m.group(2)
        retry_pos = max(m.start() + len(local_raw), m.start() + 1)
        if not _is_likely_spoken_email(local_raw):
            pos = retry_pos
            continue
        normalized = _normalize_spoken_email_parts(local_raw, domain_raw)
        if not re.fullmatch(r"[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,24}", normalized):
            pos = retry_pos
            continue
        spans.append((m.start(), m.end(), normalized))
        pos = max(m.end(), m.start() + 1)
    return spans


def normalize_spoken_emails(text: str) -> str:
    if not text or not isinstance(text, str):
        return ""
    spans = find_spoken_email_spans(text)
    if not spans:
        return text
    parts: List[str] = []
    cursor = 0
    for s, e, normalized in spans:
        parts.append(text[cursor:s])
        parts.append(normalized)
        cursor = e
    parts.append(text[cursor:])
    return "".join(parts)


def _clean_token_for_lookup(token: str) -> str:
    return re.sub(r'^["\'(\[{]+|["\')\]}.,;!?]+$', "", str(token or "")).lower()


def find_password_spans(text: str) -> List[Tuple[int, int]]:
    spans: List[Tuple[int, int]] = []
    if not text:
        return spans

    def _overlaps(s: int, e: int) -> bool:
        return any(s < sp_e and e > sp_s for sp_s, sp_e in spans)

    # 1. Quoted single/multi-word values
    for m in PASSWORD_QUOTED_RE.finditer(text):
        s, e = m.start(3), m.end(3)
        if e > s:
            spans.append((s, e))

    # 2. Unquoted key=value or key: value tokens
    for m in PASSWORD_KV_RE.finditer(text):
        raw_val = m.group(2)
        s = m.start(2)
        if _overlaps(s, s + len(raw_val)):
            continue
        clean_val = re.sub(r"[.,;]+$", "", raw_val)
        e = s + (len(clean_val) if clean_val else len(raw_val))
        if e > s:
            spans.append((s, e))

    # 3. Spoken "... password/passphrase is <1..N tokens>"
    for m in PASSWORD_SPOKEN_PREFIX_RE.finditer(text):
        value_start = m.end(1)
        if _overlaps(value_start, value_start + 1) or value_start >= len(text):
            continue
        ch = text[value_start]
        if ch in ('"', "'", "["):
            continue
        tail = text[value_start:]
        nl_match = re.search(r"[\r\n]", tail)
        line_slice = tail[:nl_match.start()] if nl_match else tail

        chosen_start = None
        chosen_end = None
        count = 0
        for tok_m in re.finditer(r"\S+", line_slice):
            if count >= _MAX_SPOKEN_PASSWORD_TOKENS:
                break
            raw_tok = tok_m.group(0)
            tok_start = value_start + tok_m.start()
            if raw_tok.startswith("["):
                break
            lookup = _clean_token_for_lookup(raw_tok)
            if not lookup:
                break
            if count == 0:
                if lookup in _PASSWORD_STATUS_WORDS:
                    break
                chosen_start = tok_start
            else:
                if lookup in _PASSWORD_STOP_WORDS:
                    break

            trimmed_tok = re.sub(r"[.,;!?]+$", "", raw_tok)
            has_boundary = len(trimmed_tok) < len(raw_tok)
            chosen_end = tok_start + (len(trimmed_tok) if trimmed_tok else len(raw_tok))
            count += 1
            if has_boundary:
                break

        if chosen_start is not None and chosen_end is not None and chosen_end > chosen_start and not _overlaps(chosen_start, chosen_end):
            spans.append((chosen_start, chosen_end))

    spans.sort(key=lambda pair: pair[0])
    return spans


def _replace_spans(text: str, spans: List[Tuple[int, int]], label: str) -> str:
    if not spans:
        return text
    parts: List[str] = []
    cursor = 0
    for s, e in spans:
        if s < cursor:
            continue
        parts.append(text[cursor:s])
        parts.append(label)
        cursor = e
    parts.append(text[cursor:])
    return "".join(parts)


def redact_with_summary(text: Any, mask_contacts: bool = True) -> Dict[str, Any]:
    counts = {
        "private_key": 0, "password": 0, "secret_key": 0,
        "api_key": 0, "access_token": 0, "card": 0,
        "ssn": 0, "email": 0, "phone": 0,
    }
    if text is None:
        return {"text": "", "counts": counts, "total_redactions": 0}
    sanitized = str(text)
    if not sanitized:
        return {"text": "", "counts": counts, "total_redactions": 0}

    def _sub_count(pattern: re.Pattern, repl_str: str, key: str) -> None:
        nonlocal sanitized
        def _cb(_m: re.Match) -> str:
            counts[key] += 1
            return repl_str
        sanitized = pattern.sub(_cb, sanitized)

    def _sub_kv(pattern: re.Pattern, label: str, key: str) -> None:
        nonlocal sanitized
        def _cb(m: re.Match) -> str:
            counts[key] += 1
            return f"{m.group(1)}{m.group(2)}{label}{m.group(2)}"
        sanitized = pattern.sub(_cb, sanitized)

    _sub_count(PRIVATE_KEY_BLOCK_RE, "[REDACTED_SECRET_KEY]", "private_key")
    pw_spans = find_password_spans(sanitized)
    if pw_spans:
        counts["password"] += len(pw_spans)
        sanitized = _replace_spans(sanitized, pw_spans, "[REDACTED_PASSWORD]")
    _sub_kv(SECRET_KV_RE, "[REDACTED_SECRET_KEY]", "secret_key")

    def _bearer_cb(m: re.Match) -> str:
        counts["access_token"] += 1
        return f"{m.group(1)}[REDACTED_ACCESS_TOKEN]"
    sanitized = BEARER_RE.sub(_bearer_cb, sanitized)

    _sub_count(JWT_RE, "[REDACTED_ACCESS_TOKEN]", "access_token")
    _sub_count(API_KEY_RE, "[REDACTED_API_KEY]", "api_key")
    _sub_count(HEX_SECRET_RE, "[REDACTED_SECRET_KEY]", "secret_key")

    def _card_cb(m: re.Match) -> str:
        if is_valid_luhn(m.group(0)):
            counts["card"] += 1
            return "[REDACTED_CARD]"
        return m.group(0)
    sanitized = CARD_CANDIDATE_RE.sub(_card_cb, sanitized)

    _sub_count(SSN_RE, "[REDACTED_SSN]", "ssn")

    if mask_contacts:
        sanitized = normalize_spoken_emails(sanitized)
        _sub_count(EMAIL_RE, "[REDACTED_EMAIL]", "email")
        def _phone_cb(m: re.Match) -> str:
            val = m.group(0)
            if _is_phone_false_positive(val):
                return val
            counts["phone"] += 1
            return "[REDACTED_PHONE]"
        sanitized = PHONE_RE.sub(_phone_cb, sanitized)

    return {"text": sanitized, "counts": counts, "total_redactions": sum(counts.values())}


def redact_text(text: Any, mask_contacts: bool = True) -> str:
    return redact_with_summary(text, mask_contacts=mask_contacts)["text"]


def redact_word_timestamps(words: List[Dict[str, Any]], mask_contacts: bool = True) -> List[Dict[str, Any]]:
    if not words:
        return []
    tokens = [
        {
            "word": str(w.get("word", "")),
            "start": float(w.get("start", 0.0)),
            "end": float(w.get("end", 0.0)),
        }
        for w in words
    ]
    offsets: List[Tuple[int, int]] = []
    joined_parts: List[str] = []
    cursor = 0
    for i, tok in enumerate(tokens):
        clean_w = tok["word"].strip()
        if i > 0:
            cursor += 1
            joined_parts.append(" ")
        start_idx = cursor
        joined_parts.append(clean_w)
        cursor += len(clean_w)
        offsets.append((start_idx, cursor))
    joined = "".join(joined_parts)

    spans: List[Tuple[int, int, str]] = []

    def _collect(pattern: re.Pattern, label: str, validator=None, group_idx: int = 0) -> None:
        for m in pattern.finditer(joined):
            if group_idx > 0:
                s, e = m.start(group_idx), m.end(group_idx)
            else:
                s, e = m.start(), m.end()
            val = joined[s:e]
            if validator and not validator(val):
                continue
            spans.append((s, e, label))

    _collect(PRIVATE_KEY_BLOCK_RE, "[REDACTED_SECRET_KEY]")
    for s, e in find_password_spans(joined):
        spans.append((s, e, "[REDACTED_PASSWORD]"))
    _collect(SECRET_KV_RE, "[REDACTED_SECRET_KEY]", None, 3)
    _collect(BEARER_RE, "[REDACTED_ACCESS_TOKEN]", None, 2)
    _collect(JWT_RE, "[REDACTED_ACCESS_TOKEN]")
    _collect(API_KEY_RE, "[REDACTED_API_KEY]")
    _collect(HEX_SECRET_RE, "[REDACTED_SECRET_KEY]")
    _collect(CARD_CANDIDATE_RE, "[REDACTED_CARD]", is_valid_luhn)
    _collect(SSN_RE, "[REDACTED_SSN]")
    if mask_contacts:
        for s, e, _norm in find_spoken_email_spans(joined):
            spans.append((s, e, "[REDACTED_EMAIL]"))
        _collect(EMAIL_RE, "[REDACTED_EMAIL]")
        _collect(PHONE_RE, "[REDACTED_PHONE]", lambda s: not _is_phone_false_positive(s))

    result = []
    for tok, (s_idx, e_idx) in zip(tokens, offsets):
        hit = next((lbl for (sp_s, sp_e, lbl) in spans if s_idx < sp_e and e_idx > sp_s), None)
        result.append({
            "word": hit if hit is not None else redact_text(tok["word"], mask_contacts=mask_contacts),
            "start": tok["start"],
            "end": tok["end"],
        })
    return result


def redact_deep(value: Any, mask_contacts: bool = True) -> Any:
    if value is None:
        return None
    if isinstance(value, str):
        return redact_text(value, mask_contacts=mask_contacts)
    if isinstance(value, list):
        return [redact_deep(v, mask_contacts=mask_contacts) for v in value]
    if isinstance(value, dict):
        out: Dict[str, Any] = {}
        for k, v in value.items():
            kl = str(k).lower()
            if kl in SENSITIVE_KEYS and v not in (None, ""):
                out[k] = "[REDACTED_SECRET]"
            elif kl in ("words", "word_timestamps", "wordtimestamps") and isinstance(v, list):
                out[k] = redact_word_timestamps(v, mask_contacts=mask_contacts)
            else:
                out[k] = redact_deep(v, mask_contacts=mask_contacts)
        return out
    return value


def extract_contact_info(text: str) -> Dict[str, str]:
    if not text or not isinstance(text, str):
        return {"employee_name": "", "employee_id": "", "mobile_number": "", "email": ""}

    normalized_for_email = normalize_spoken_emails(text)
    email_m = EMAIL_RE.search(normalized_for_email)
    email = email_m.group(0).strip() if email_m else ""

    phones = [m.group(0).strip() for m in PHONE_RE.finditer(text) if not _is_phone_false_positive(m.group(0))]
    mobile_number = phones[0] if phones else ""

    id_m = EMPLOYEE_ID_RE.search(text)
    employee_id = id_m.group(0).upper().strip() if id_m else ""

    employee_name = ""
    for pat in NAME_PATTERNS:
        m = pat.search(text)
        if m and m.group(1):
            cand = m.group(1).strip()
            if not re.fullmatch(r"(calling|calling from|support|help|it|here|today|now|a|the)", cand, re.IGNORECASE):
                employee_name = cand
                break

    return {
        "employee_name": employee_name,
        "employee_id": employee_id,
        "mobile_number": mobile_number,
        "email": email,
    }
