import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from pii_service import (
    extract_contact_info,
    is_valid_luhn,
    redact_deep,
    redact_text,
    redact_word_timestamps,
)


def test_redact_email_and_phone():
    out = redact_text("Reach me at alice@originx.corp or +1-555-839-2011 on 2026-12-22.")
    assert "[REDACTED_EMAIL]" in out
    assert "[REDACTED_PHONE]" in out
    assert "alice@originx.corp" not in out
    assert "2026-12-22" in out


def test_redact_card_luhn_and_ssn():
    assert is_valid_luhn("4111-1111-1111-1111") is True
    assert is_valid_luhn("4111-2222-3333-4444") is False
    out = redact_text("Card 4111-1111-1111-1111 SSN 123-45-6789")
    assert "[REDACTED_CARD]" in out
    assert "[REDACTED_SSN]" in out


def test_redact_password_and_api_keys():
    out = redact_text("password is SecretPass99! key gsk_1234567890abcdefghijklmno sk-proj-1234567890abcdefghijklmno")
    assert "[REDACTED_PASSWORD]" in out
    assert "[REDACTED_API_KEY]" in out
    assert "SecretPass99!" not in out
    assert "gsk_1234567890" not in out


def test_redact_word_timestamps_preserves_timing():
    words = [
        {"word": "password", "start": 0.0, "end": 0.4},
        {"word": "is", "start": 0.4, "end": 0.6},
        {"word": "Hidden123!", "start": 0.6, "end": 1.1},
    ]
    res = redact_word_timestamps(words)
    assert res[2]["word"] == "[REDACTED_PASSWORD]"
    assert res[2]["start"] == 0.6
    assert res[2]["end"] == 1.1


def test_redact_deep_and_contact_extract():
    nested = {"api_key": "abc", "note": "bob@corp.com"}
    safe = redact_deep(nested)
    assert safe["api_key"] == "[REDACTED_SECRET]"
    assert "[REDACTED_EMAIL]" in safe["note"]

    info = extract_contact_info("My name is Alice Smith, EMP-1234, alice@corp.com, +1-555-839-2011")
    assert info["employee_name"] == "Alice Smith"
    assert info["employee_id"] == "EMP-1234"
    assert info["email"] == "alice@corp.com"


def test_redact_spoken_multiword_passwords():
    assert redact_text("My temporary password is secret value 99") == "My temporary password is [REDACTED_PASSWORD]"
    assert redact_text("Password is blue sky 42 and my VPN keeps dropping.") == "Password is [REDACTED_PASSWORD] and my VPN keeps dropping."
    assert redact_text("Passphrase is correct horse battery staple") == "Passphrase is [REDACTED_PASSWORD]"
    assert redact_text('My new password is "winter oak 2026!"') == 'My new password is "[REDACTED_PASSWORD]"'
    assert redact_text("My password is red horse battery 7. Please check Okta.") == "My password is [REDACTED_PASSWORD]. Please check Okta."


def test_redact_spoken_emails_and_extract():
    samples = [
        "alex at example.com",
        "alex dot kumar at example dot com",
        "alex underscore kumar at example dot com",
        "alex hyphen kumar at example dot com",
        "Reach me at alex dot kumar at corp dot co dot uk today.",
    ]
    for s in samples:
        out = redact_text(s)
        assert "[REDACTED_EMAIL]" in out, f"Expected redaction for: {s} -> {out}"
        assert "alex" not in out.lower(), f"Leaked local part for: {s} -> {out}"

    info = extract_contact_info("My email is alex dot kumar at example dot com.")
    assert info["email"] == "alex.kumar@example.com"


def test_spoken_emails_after_stopword_matches():
    single_cases = [
        ("Please reach me at alex.kumar at example.com", ["alex.kumar", "example.com"], 1, "alex.kumar@example.com"),
        ("Contact me at john dot smith at example dot org", ["john", "smith", "example"], 1, "john.smith@example.org"),
        ("Send it to support at example.com", ["support", "example.com"], 1, "support@example.com"),
        ("Call us at maria.chen at corp.org regarding the VPN outage.", ["maria.chen", "corp.org"], 1, "maria.chen@corp.org"),
        ("Email is at dev.ops at originx.corp and backup is onops@originx.corp.", ["dev.ops", "originx.corp", "onops@originx.corp"], 2, "dev.ops@originx.corp"),
    ]
    for text, forbidden, expected_count, extracted in single_cases:
        out = redact_text(text)
        assert out.count("[REDACTED_EMAIL]") == expected_count, f"Wrong count for: {text} -> {out}"
        for token in forbidden:
            assert token.lower() not in out.lower(), f"Leaked {token} in: {out}"
        assert extract_contact_info(text)["email"] == extracted

    multi = "Please reach me at alex.kumar at example.com or contact us at jane.doe at corp.org. My temporary password is blue rocket forty two."
    multi_out = redact_text(multi)
    assert multi_out.count("[REDACTED_EMAIL]") == 2
    assert multi_out.count("[REDACTED_PASSWORD]") == 1
    for leaked in ("alex.kumar", "example.com", "jane.doe", "corp.org", "blue rocket", "forty two"):
        assert leaked not in multi_out.lower()

    words = [
        {"word": "Please", "start": 12.0, "end": 12.3},
        {"word": "reach", "start": 12.3, "end": 12.6},
        {"word": "me", "start": 12.6, "end": 12.8},
        {"word": "at", "start": 12.8, "end": 13.0},
        {"word": "alex.kumar", "start": 13.94, "end": 15.02},
        {"word": "at", "start": 15.02, "end": 15.32},
        {"word": "example.com.", "start": 15.32, "end": 16.46},
        {"word": "Also,", "start": 17.0, "end": 17.3},
        {"word": "my", "start": 17.3, "end": 17.5},
        {"word": "temporary", "start": 17.5, "end": 18.0},
        {"word": "password", "start": 18.0, "end": 18.5},
        {"word": "is", "start": 18.5, "end": 18.7},
        {"word": "blue", "start": 20.12, "end": 20.4},
        {"word": "rocket", "start": 20.4, "end": 20.8},
        {"word": "forty", "start": 20.8, "end": 21.0},
        {"word": "two.", "start": 21.0, "end": 21.24},
    ]
    res = redact_word_timestamps(words)
    assert len(res) == len(words)
    for i in (4, 5, 6):
        assert res[i]["word"] == "[REDACTED_EMAIL]"
        assert res[i]["start"] == words[i]["start"]
        assert res[i]["end"] == words[i]["end"]
    for i in (12, 13, 14, 15):
        assert res[i]["word"] == "[REDACTED_PASSWORD]"
        assert res[i]["start"] == words[i]["start"]
        assert res[i]["end"] == words[i]["end"]
    assert res[2]["word"] == "me"
    assert res[3]["word"] == "at"


def test_no_false_positives_on_technical_text():
    safe_samples = [
        "My email password is expired and I cannot access DNS or VPN resources.",
        "My password is not working after the Windows update.",
        "Password is required to sign into the corporate VPN portal.",
        "I reset my email and VPN client, error at line 42 on the DNS server.",
        "Meeting at office tomorrow after fixing the laptop screen.",
    ]
    for s in safe_samples:
        assert redact_text(s) == s, f"False positive on: {s}"


def test_redact_word_timestamps_spoken_password_and_email():
    words = [
        {"word": "My", "start": 0.0, "end": 0.2},
        {"word": "temporary", "start": 0.2, "end": 0.6},
        {"word": "password", "start": 0.6, "end": 1.0},
        {"word": "is", "start": 1.0, "end": 1.2},
        {"word": "secret", "start": 1.2, "end": 1.5},
        {"word": "value", "start": 1.5, "end": 1.8},
        {"word": "99.", "start": 1.8, "end": 2.2},
        {"word": "Email", "start": 2.3, "end": 2.6},
        {"word": "alex", "start": 2.6, "end": 2.9},
        {"word": "dot", "start": 2.9, "end": 3.1},
        {"word": "kumar", "start": 3.1, "end": 3.4},
        {"word": "at", "start": 3.4, "end": 3.6},
        {"word": "example", "start": 3.6, "end": 3.9},
        {"word": "dot", "start": 3.9, "end": 4.1},
        {"word": "com", "start": 4.1, "end": 4.4},
    ]
    res = redact_word_timestamps(words)
    assert len(res) == len(words)
    for i in (4, 5, 6):
        assert res[i]["word"] == "[REDACTED_PASSWORD]"
        assert res[i]["start"] == words[i]["start"]
        assert res[i]["end"] == words[i]["end"]
    for i in range(8, 15):
        assert res[i]["word"] == "[REDACTED_EMAIL]"
        assert res[i]["start"] == words[i]["start"]
        assert res[i]["end"] == words[i]["end"]
    assert res[0]["word"] == "My"
    assert res[7]["word"] == "Email"


def test_redact_deep_spoken_pii():
    nested = {
        "transcript": "My temporary password is secret value 99 and email alex hyphen kumar at example dot com",
        "meta": {"note": "Passphrase is alpha beta 77", "password": "raw-field-password"},
    }
    safe = redact_deep(nested)
    assert "secret" not in safe["transcript"]
    assert "value 99" not in safe["transcript"]
    assert "alex" not in safe["transcript"]
    assert "[REDACTED_PASSWORD]" in safe["transcript"]
    assert "[REDACTED_EMAIL]" in safe["transcript"]
    assert safe["meta"]["note"] == "Passphrase is [REDACTED_PASSWORD]"
    assert safe["meta"]["password"] == "[REDACTED_SECRET]"
