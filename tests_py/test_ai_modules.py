import json
import sys
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import MagicMock, patch

import pytest

ROOT = Path(__file__).resolve().parent.parent
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

import config
import ticket_extractor
import transcription


def test_default_models_match_phase1_spec():
    assert config.GROQ_WHISPER_MODEL == "whisper-large-v3"
    assert config.GROQ_CHAT_MODEL == "openai/gpt-oss-20b"


def test_extract_ticket_info_uses_os_import_and_redacts_before_llm(monkeypatch):
    monkeypatch.setenv("GROQ_API_KEY", "test_key_placeholder")
    monkeypatch.setenv("GROQ_CHAT_MODEL", "openai/gpt-oss-20b")
    monkeypatch.setattr(config, "USE_MOCK_SERVICES", False)
    monkeypatch.setattr(config, "IS_PRODUCTION", True)
    monkeypatch.setattr(config, "ALLOW_HEURISTIC_FALLBACK", False)

    captured = {}

    def fake_create(**kwargs):
        captured.update(kwargs)
        payload = {
            "title": "VPN Drops Repeatedly",
            "description": "VPN disconnects every 10 minutes.",
            "category": "Networking",
            "priority": "High",
            "assigned_department": "Networking Team",
            "sentiment": "Frustrated",
            "ticket_summary": "VPN disconnects frequently.",
            "suggested_resolution": "1. Flush DNS",
            "can_auto_resolve": True,
            "runbook_action": "flush_dns_vpn",
        }
        return SimpleNamespace(
            choices=[SimpleNamespace(message=SimpleNamespace(content=json.dumps(payload)))]
        )

    fake_client = MagicMock()
    fake_client.chat.completions.create.side_effect = fake_create

    with patch.object(ticket_extractor, "Groq", return_value=fake_client):
        result = ticket_extractor.extract_ticket_info(
            "This is Alice Smith, EMP-1984, email alice@corp.com, password is SecretValue123! VPN keeps dropping."
        )

    assert captured["model"] == "openai/gpt-oss-20b"
    user_msg = captured["messages"][1]["content"]
    assert "SecretValue123!" not in user_msg
    assert "alice@corp.com" not in user_msg
    assert result["email"] == "alice@corp.com"
    assert result["category"] == "Networking"
    assert result["is_heuristic"] is False


def test_transcription_rejects_empty_and_bad_extension():
    with pytest.raises(transcription.TranscriptionError) as exc1:
        transcription.transcribe_audio_detailed(b"", "empty.wav")
    assert exc1.value.status_code == 400

    with pytest.raises(transcription.TranscriptionError) as exc2:
        transcription.transcribe_audio_detailed(b"hello world", "notes.txt")
    assert exc2.value.status_code == 415
