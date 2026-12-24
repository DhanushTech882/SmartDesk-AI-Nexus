"""
Audio Transcription Module (Groq Whisper Large V3).
- Validates format, magic bytes, size limit, empty/silent audio.
- Requests verbose_json with word-level timestamps.
- Redacts PII from BOTH transcript text AND word-level timestamps.
- NEVER silently mocks in production or on API failure.
"""
from __future__ import annotations

import logging
import os
import re
import struct
import tempfile
import time
from typing import Any, Dict, List

from groq import Groq
import config
from pii_service import redact_text, redact_word_timestamps

logger = logging.getLogger(__name__)

ALLOWED_EXTENSIONS = {".mp3", ".wav", ".m4a", ".webm", ".ogg", ".oga", ".flac", ".aac", ".mp4", ".mpeg", ".mpga"}
SILENCE_HALLUCINATIONS = re.compile(
    r"^(you|\.|\.\.\.|\?|!|thank you\.?|thanks for watching\.?|bye|goodbye|"
    r"\[music\]|\(music\)|music|\[applause\]|\(applause\)|\s*)$",
    re.IGNORECASE,
)


class TranscriptionError(Exception):
    """Raised when audio validation or Whisper transcription fails."""

    def __init__(self, message: str, status_code: int = 500):
        super().__init__(message)
        self.status_code = status_code


def _detect_magic_format(data: bytes) -> str | None:
    if len(data) < 4:
        return None
    if len(data) >= 12 and data[:4] == b"RIFF" and data[8:12] == b"WAVE":
        return "wav"
    if data[:4] == b"OggS":
        return "ogg"
    if data[:4] == b"fLaC":
        return "flac"
    if data[:4] == b"\x1a\x45\xdf\xa3":
        return "webm"
    if len(data) >= 8 and data[4:8] == b"ftyp":
        return "mp4"
    if data[:3] == b"ID3":
        return "mp3"
    if data[0] == 0xFF and (data[1] & 0xE0) == 0xE0:
        layer = (data[1] >> 1) & 0x03
        return "aac" if layer == 0 else "mp3"
    return None


def is_pcm_wav_silent(data: bytes, threshold: int = 60) -> bool:
    if len(data) < 44 or data[:4] != b"RIFF" or data[8:12] != b"WAVE":
        return False
    audio_format = None
    bits_per_sample = None
    offset = 12
    while offset + 8 <= len(data):
        chunk_id = data[offset : offset + 4]
        chunk_size = struct.unpack_from("<I", data, offset + 4)[0]
        body_start = offset + 8
        if chunk_id == b"fmt " and body_start + 16 <= len(data):
            audio_format = struct.unpack_from("<H", data, body_start)[0]
            bits_per_sample = struct.unpack_from("<H", data, body_start + 14)[0]
        elif chunk_id == b"data":
            if audio_format is not None and (audio_format != 1 or bits_per_sample != 16):
                return False
            data_end = min(len(data), body_start + chunk_size)
            if data_end <= body_start:
                return True
            sum_sq = 0
            count = 0
            max_amp = 0
            for i in range(body_start, data_end - 1, 2):
                sample = abs(struct.unpack_from("<h", data, i)[0])
                if sample > max_amp:
                    max_amp = sample
                sum_sq += sample * sample
                count += 1
                if count > 50000 and max_amp > threshold * 2:
                    return False
            if count == 0:
                return True
            rms = (sum_sq / count) ** 0.5
            return rms < threshold and max_amp < threshold * 2
        offset = body_start + chunk_size + (chunk_size % 2)
    return True


def _validate_audio(file_bytes: bytes, filename: str) -> str:
    if not file_bytes:
        raise TranscriptionError("Audio file is empty (0 bytes).", status_code=400)
    if len(file_bytes) > config.MAX_UPLOAD_BYTES:
        raise TranscriptionError(f"Audio file exceeds {config.MAX_UPLOAD_MB}MB limit.", status_code=413)
    ext = os.path.splitext(filename or "")[1].lower()
    if ext not in ALLOWED_EXTENSIONS:
        raise TranscriptionError(
            f"Unsupported audio format '{ext}'. Allowed: {', '.join(sorted(ALLOWED_EXTENSIONS))}",
            status_code=415,
        )
    magic = _detect_magic_format(file_bytes)
    if not magic:
        raise TranscriptionError("Audio file content is unrecognized or corrupt.", status_code=415)
    if magic == "wav" and is_pcm_wav_silent(file_bytes):
        raise TranscriptionError("No intelligible speech detected in WAV audio file.", status_code=422)
    return ext


def _dev_mock_transcript(filename: str) -> Dict[str, Any]:
    fn = (filename or "").lower()
    if any(k in fn for k in ("laptop", "hardware", "monitor", "screen")):
        text = "Hello, this is Sarah Chen, employee ID EMP-8821. My laptop won't turn on and blinks diagnostic LEDs."
    elif any(k in fn for k in ("okta", "sso", "lockout", "password")):
        text = "Hi, this is Michael Scott, employee ID EMP-9021. My Okta SSO account is locked out."
    else:
        text = "Hi, this is Sarah Connor, employee ID EMP-1984. My GlobalProtect VPN keeps dropping every ten minutes. Phone +1-555-0199."
    words = [
        {"word": w, "start": round(i * 0.35, 2), "end": round((i + 1) * 0.35, 2)}
        for i, w in enumerate(text.split())
    ]
    return {
        "text": text,
        "language": "en",
        "duration": round(len(words) * 0.35, 1),
        "words": words,
        "provider": "dev-mock",
        "model": "dev-mock-whisper",
    }


def transcribe_audio_detailed(file_bytes: bytes, filename: str = "") -> Dict[str, Any]:
    """
    Transcribes audio via Groq Whisper Large V3 and returns structured metadata:
      { text, language, duration, words, provider, model }
    Text and word timestamps are PII-redacted before returning.
    """
    ext = _validate_audio(file_bytes, filename)

    if config.USE_MOCK_SERVICES and not config.IS_PRODUCTION:
        logger.warning("Using development-only mock transcription.")
        mock = _dev_mock_transcript(filename)
        mock["text"] = redact_text(mock["text"])
        mock["words"] = redact_word_timestamps(mock["words"])
        return mock

    api_key = os.getenv("GROQ_API_KEY", config.GROQ_API_KEY)
    if not api_key:
        raise TranscriptionError(
            "GROQ_API_KEY is not configured. Mock mode is disabled in production.",
            status_code=503,
        )

    model_name = os.getenv("GROQ_WHISPER_MODEL", config.GROQ_WHISPER_MODEL)
    client = Groq(api_key=api_key, timeout=config.GROQ_TIMEOUT_SECONDS, max_retries=2)

    temp_path = ""
    try:
        with tempfile.NamedTemporaryFile(suffix=ext, delete=False) as tmp:
            tmp.write(file_bytes)
            temp_path = tmp.name

        last_err = None
        for attempt in range(1, 3):
            try:
                with open(temp_path, "rb") as audio_file:
                    resp = client.audio.transcriptions.create(
                        model=model_name,
                        file=audio_file,
                        response_format="verbose_json",
                        timestamp_granularities=["word"],
                    )
                raw_text = (getattr(resp, "text", None) or "").strip()
                if not raw_text:
                    raise TranscriptionError("Transcription provider returned empty text.", status_code=502)
                cleaned_alnum = re.sub(r"[^\w\s]", "", raw_text).strip()
                if not cleaned_alnum or SILENCE_HALLUCINATIONS.match(raw_text):
                    raise TranscriptionError(
                        "No intelligible speech detected in audio file.", status_code=422
                    )

                raw_words = getattr(resp, "words", None) or []
                norm_words: List[Dict[str, Any]] = []
                for w in raw_words:
                    if isinstance(w, dict):
                        norm_words.append(
                            {"word": str(w.get("word", "")), "start": float(w.get("start", 0.0)), "end": float(w.get("end", 0.0))}
                        )
                    else:
                        norm_words.append(
                            {"word": str(getattr(w, "word", "")), "start": float(getattr(w, "start", 0.0)), "end": float(getattr(w, "end", 0.0))}
                        )

                return {
                    "text": redact_text(raw_text),
                    "language": getattr(resp, "language", None),
                    "duration": float(resp.duration) if getattr(resp, "duration", None) is not None else None,
                    "words": redact_word_timestamps(norm_words),
                    "provider": "groq",
                    "model": model_name,
                }
            except TranscriptionError:
                raise
            except Exception as exc:
                last_err = exc
                status = getattr(exc, "status_code", 500)
                if attempt < 2 and status in (429, 500, 502, 503, 504):
                    time.sleep(0.5 * attempt)
                    continue
                raise TranscriptionError(
                    f"Groq Whisper transcription failed (status={status}).", status_code=502
                ) from exc

        raise TranscriptionError(f"Groq Whisper transcription failed: {type(last_err).__name__}", status_code=502)
    finally:
        if temp_path and os.path.exists(temp_path):
            try:
                os.remove(temp_path)
            except OSError:
                pass


def transcribe_audio(file_bytes: bytes, filename: str = "") -> str:
    """Backward-compatible wrapper returning redacted transcript text."""
    return transcribe_audio_detailed(file_bytes, filename)["text"]
