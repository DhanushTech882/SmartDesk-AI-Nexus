"""
SMTP Email Notification Service.
Reads credentials STRICTLY from environment variables (never from database tables).
Logs delivery outcomes safely without exposing secrets or raw SMTP passwords.
"""
from __future__ import annotations

import logging
import smtplib
from email.mime.multipart import MIMEMultipart
from email.mime.text import MIMEText

import config
from pii_service import redact_text

logger = logging.getLogger(__name__)


def send_support_email(recipient_email: str, subject: str, body: str) -> dict:
    """
    Sends a support notification email using environment SMTP settings.
    Returns { status: 'Sent' | 'Skipped' | 'Failed', detail: str }.
    """
    smtp_host = config.SMTP_HOST.strip()
    smtp_port = config.SMTP_PORT
    smtp_user = config.SMTP_USER.strip()
    smtp_password = config.SMTP_PASSWORD
    smtp_sender = (config.SMTP_SENDER or smtp_user).strip()

    if not all([smtp_host, smtp_user, smtp_password]):
        logger.info("SMTP environment variables not configured; skipping email dispatch.")
        return {"status": "Skipped", "detail": "SMTP environment variables not configured."}

    try:
        msg = MIMEMultipart()
        msg["From"] = smtp_sender
        msg["To"] = recipient_email
        msg["Subject"] = redact_text(subject)
        msg.attach(MIMEText(redact_text(body), "plain", "utf-8"))

        if smtp_port == 465:
            server_conn = smtplib.SMTP_SSL(smtp_host, smtp_port, timeout=10)
        else:
            server_conn = smtplib.SMTP(smtp_host, smtp_port, timeout=10)

        with server_conn as server:
            if smtp_port != 465:
                server.starttls()
            server.login(smtp_user, smtp_password)
            server.sendmail(smtp_sender, recipient_email, msg.as_string())

        logger.info("Support email sent successfully.")
        return {"status": "Sent", "detail": "Delivered via SMTP."}
    except Exception as exc:
        logger.error("SMTP transmission failed: %s", type(exc).__name__)
        return {"status": "Failed", "detail": f"SMTP error: {type(exc).__name__}"}
