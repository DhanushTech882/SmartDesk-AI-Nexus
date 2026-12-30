/**
 * SMTP Email Delivery Service for SmartDesk AI (Node.js)
 *
 * Reads credentials strictly from environment variables:
 *   SMTP_HOST, SMTP_PORT (default 587), SMTP_USER, SMTP_PASS (or SMTP_PASSWORD), SMTP_FROM (or SMTP_SENDER)
 *   ADMIN_NOTIFICATION_EMAIL (default: dhandhan554354@gmail.com)
 *   APP_PUBLIC_URL / FRONTEND_URL (default: http://localhost:3000)
 *
 * Security guarantees:
 * - Never hardcodes SMTP credentials or secrets.
 * - Uses verified SMTP_FROM as sender identity (never spoofs an unverified Gmail From header).
 * - Never logs OTP values, SMTP passwords, or API keys.
 * - Records idempotent delivery outcomes in `email_delivery_logs` (prevents duplicate emails).
 * - Never reports delivery success unless the SMTP provider accepts the message.
 * - Supports transport injection (`setMailTransport`) strictly for automated offline tests.
 */
const crypto = require('crypto');
const nodemailer = require('nodemailer');
const { query } = require('../db/pool');
const { AppError } = require('../utils/errors');
const logger = require('../utils/logger');
const { createInAppNotification } = require('./notificationService');

const DEFAULT_ADMIN_EMAIL = 'dhandhan554354@gmail.com';
let injectedTransport = null;

function setMailTransport(transport) {
  injectedTransport = transport || null;
}

function getAdminNotificationEmail() {
  return (process.env.ADMIN_NOTIFICATION_EMAIL || DEFAULT_ADMIN_EMAIL).trim().toLowerCase();
}

function getAppBaseUrl() {
  return (process.env.APP_PUBLIC_URL || process.env.FRONTEND_URL || 'http://localhost:3000').replace(/\/+$/, '');
}

function getSmtpConfig() {
  const host = (process.env.SMTP_HOST || '').trim();
  const rawPort = (process.env.SMTP_PORT || '587').trim();
  const port = Number(rawPort);
  const user = (process.env.SMTP_USER || '').trim();
  const pass = process.env.SMTP_PASS || process.env.SMTP_PASSWORD || '';
  const from = (process.env.SMTP_FROM || process.env.SMTP_SENDER || user || '').trim();
  const secure = process.env.SMTP_SECURE !== undefined
    ? process.env.SMTP_SECURE === 'true'
    : port === 465;

  const missing = [];
  if (!host) missing.push('SMTP_HOST');
  if (!Number.isInteger(port) || port < 1 || port > 65535) missing.push('SMTP_PORT');
  if (!user) missing.push('SMTP_USER');
  if (!pass) missing.push('SMTP_PASS');
  if (!from) missing.push('SMTP_FROM');

  return { host, port, user, pass, from, secure, configured: missing.length === 0, missing };
}

function getSmtpConfigStatus() {
  if (injectedTransport) {
    return { configured: true, missing: [], mode: 'mock' };
  }
  const cfg = getSmtpConfig();
  return { configured: cfg.configured, missing: cfg.missing, mode: 'smtp' };
}

function assertEmailDeliveryConfigured() {
  const status = getSmtpConfigStatus();
  if (!status.configured) {
    throw new AppError(
      `Email verification delivery is not configured on the server. Missing environment variable(s): ${status.missing.join(', ')}.`,
      {
        statusCode: 503,
        code: 'EMAIL_DELIVERY_NOT_CONFIGURED',
        details: { missing: status.missing },
        expose: true
      }
    );
  }
}

function escapeHtml(value) {
  return String(value || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function sanitizeErrorMessage(err) {
  const raw = String(err?.message || err?.code || 'SMTP delivery failed.');
  return raw
    .replace(/postgres(?:ql)?:\/\/[^\s]+/gi, 'postgresql://[REDACTED]')
    .replace(/(?:pass(?:word)?|token|key|secret)\s*[:=]\s*\S+/gi, '[REDACTED]')
    .slice(0, 400);
}

function createTransport(cfg) {
  return injectedTransport || nodemailer.createTransport({
    host: cfg.host,
    port: cfg.port,
    secure: cfg.secure,
    auth: { user: cfg.user, pass: cfg.pass },
    connectionTimeout: 10000,
    greetingTimeout: 10000,
    socketTimeout: 15000
  });
}

function buildEmailLayout({ heading, preheader, bodyHtml, footerNote }) {
  const companyName = (process.env.COMPANY_NAME || 'SmartDesk AI').trim();
  return `
    <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; max-width: 580px; margin: 0 auto; padding: 24px; color: #0f172a; border: 1px solid #e2e8f0; border-radius: 12px; background: #ffffff;">
      <div style="border-bottom: 1px solid #e2e8f0; padding-bottom: 12px; margin-bottom: 18px;">
        <p style="margin: 0; font-size: 11px; font-weight: 700; letter-spacing: 0.08em; text-transform: uppercase; color: #2563eb;">${escapeHtml(companyName)} • Enterprise ITSM</p>
        <h2 style="margin: 6px 0 0; font-size: 18px; color: #0f172a;">${escapeHtml(heading)}</h2>
        ${preheader ? `<p style="margin: 4px 0 0; font-size: 12px; color: #64748b;">${escapeHtml(preheader)}</p>` : ''}
      </div>
      <div style="font-size: 14px; line-height: 1.55; color: #334155;">
        ${bodyHtml}
      </div>
      <div style="border-top: 1px solid #e2e8f0; margin-top: 20px; padding-top: 12px; font-size: 11px; color: #64748b;">
        ${escapeHtml(footerNote || `This is an automated notification from ${companyName}.`)}
      </div>
    </div>
  `.trim();
}

function buildKeyValueTable(rows) {
  const cells = rows
    .filter((r) => r && r[1] !== undefined && r[1] !== null && String(r[1]).trim() !== '')
    .map(([label, value]) => `
      <tr>
        <td style="padding: 6px 10px; font-weight: 600; color: #475569; width: 34%; border-bottom: 1px solid #f1f5f9; vertical-align: top;">${escapeHtml(label)}</td>
        <td style="padding: 6px 10px; color: #0f172a; border-bottom: 1px solid #f1f5f9; white-space: pre-wrap;">${escapeHtml(value)}</td>
      </tr>
    `).join('');
  return `<table style="width: 100%; border-collapse: collapse; margin: 14px 0; background: #f8fafc; border-radius: 8px; overflow: hidden; font-size: 13px;">${cells}</table>`;
}

async function sendVerificationOtpEmail({ to, fullName, otp, expiresMinutes = 5 }) {
  assertEmailDeliveryConfigured();

  const companyName = (process.env.COMPANY_NAME || 'SmartDesk AI').trim();
  const cfg = getSmtpConfig();
  const fromAddress = cfg.from || 'no-reply@smartdesk.local';

  const safeName = escapeHtml(fullName || 'Employee');
  const subject = `${companyName} — Verify your email address`;
  const textBody = [
    `Hello ${fullName || 'Employee'},`,
    '',
    `Your verification code for ${companyName} is: ${otp}`,
    '',
    `This code expires in ${expiresMinutes} minutes and can only be used once.`,
    'If you did not request an account, you can safely ignore this email.',
    '',
    'Never share this code with anyone.'
  ].join('\n');

  const htmlBody = `
    <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; max-width: 480px; margin: 0 auto; padding: 24px; color: #0f172a; border: 1px solid #e2e8f0; border-radius: 12px;">
      <h2 style="margin: 0 0 12px; font-size: 18px; color: #0f172a;">Verify your ${escapeHtml(companyName)} account</h2>
      <p style="margin: 0 0 16px; font-size: 14px; color: #334155;">Hello ${safeName},</p>
      <p style="margin: 0 0 16px; font-size: 14px; color: #334155;">Use the one-time verification code below to activate your employee account:</p>
      <div style="text-align: center; padding: 16px; margin: 16px 0; background: #f1f5f9; border-radius: 8px; font-size: 28px; font-weight: 700; letter-spacing: 6px; font-family: monospace; color: #1e3a8a;">
        ${escapeHtml(otp)}
      </div>
      <p style="margin: 0 0 8px; font-size: 12px; color: #64748b;">This code expires in <strong>${Number(expiresMinutes)} minutes</strong> and can only be used once.</p>
      <p style="margin: 0; font-size: 12px; color: #64748b;">If you did not request this registration, please ignore this email.</p>
    </div>
  `.trim();

  try {
    const transport = createTransport(cfg);
    await transport.sendMail({ from: fromAddress, to, subject, text: textBody, html: htmlBody });
    logger.info('verification_otp_email_sent', { mode: injectedTransport ? 'mock' : 'smtp' });
    return { delivered: true, mode: injectedTransport ? 'mock' : 'smtp' };
  } catch (err) {
    logger.error('verification_otp_email_failed', {
      mode: injectedTransport ? 'mock' : 'smtp',
      errorName: err?.name || 'Error',
      errorCode: err?.code || null
    });
    throw new AppError(
      'Unable to deliver verification email right now. Please try again later or contact your administrator.',
      { statusCode: 502, code: 'EMAIL_DELIVERY_FAILED', expose: true }
    );
  }
}

async function sendPasswordResetOtpEmail({ to, fullName, otp, expiresMinutes = 5 }) {
  assertEmailDeliveryConfigured();

  const companyName = (process.env.COMPANY_NAME || 'Smart Desk Ai').trim();
  const cfg = getSmtpConfig();
  const fromAddress = cfg.from || 'no-reply@smartdesk.local';

  const safeName = escapeHtml(fullName || 'Employee');
  const subject = `${companyName} — Password reset verification code`;
  const textBody = [
    `Hello ${fullName || 'Employee'},`,
    '',
    `We received a request to reset your ${companyName} password.`,
    `Your password reset code is: ${otp}`,
    '',
    `This code expires in ${expiresMinutes} minutes and can only be used once.`,
    'If you did not request a password reset, you can safely ignore this email — your password will remain unchanged.',
    '',
    'Never share this code with anyone.'
  ].join('\n');

  const htmlBody = buildEmailLayout({
    heading: 'Reset your password',
    preheader: `One-time verification code expires in ${Number(expiresMinutes)} minutes.`,
    bodyHtml: `
      <p style="margin: 0 0 14px;">Hello ${safeName},</p>
      <p style="margin: 0 0 14px;">Use the one-time verification code below to reset your ${escapeHtml(companyName)} account password:</p>
      <div style="text-align: center; padding: 16px; margin: 16px 0; background: #f1f5f9; border-radius: 8px; font-size: 28px; font-weight: 700; letter-spacing: 6px; font-family: monospace; color: #1e3a8a;">
        ${escapeHtml(otp)}
      </div>
      <p style="margin: 0 0 8px; font-size: 12px; color: #64748b;">This code expires in <strong>${Number(expiresMinutes)} minutes</strong> and can only be used once.</p>
      <p style="margin: 0; font-size: 12px; color: #64748b;">If you did not request this reset, you can safely ignore this email.</p>
    `,
    footerNote: `Security notice from ${companyName}. Never share your reset code.`
  });

  try {
    const transport = createTransport(cfg);
    await transport.sendMail({ from: fromAddress, to, subject, text: textBody, html: htmlBody });
    logger.info('password_reset_otp_email_sent', { mode: injectedTransport ? 'mock' : 'smtp' });
    return { delivered: true, mode: injectedTransport ? 'mock' : 'smtp' };
  } catch (err) {
    logger.error('password_reset_otp_email_failed', {
      mode: injectedTransport ? 'mock' : 'smtp',
      errorName: err?.name || 'Error',
      errorCode: err?.code || null
    });
    throw new AppError(
      'Unable to deliver password reset email right now. Please try again later or contact your administrator.',
      { statusCode: 502, code: 'EMAIL_DELIVERY_FAILED', expose: true }
    );
  }
}

async function sendPasswordResetConfirmationEmail({ to, fullName }) {
  if (!getSmtpConfigStatus().configured) {
    return { delivered: false, skipped: true };
  }

  const companyName = (process.env.COMPANY_NAME || 'Smart Desk Ai').trim();
  const cfg = getSmtpConfig();
  const fromAddress = cfg.from || 'no-reply@smartdesk.local';

  const safeName = escapeHtml(fullName || 'Employee');
  const subject = `${companyName} — Your password was changed`;
  const textBody = [
    `Hello ${fullName || 'Employee'},`,
    '',
    `Your ${companyName} password was successfully changed.`,
    'All previously active sessions have been signed out for your security.',
    '',
    'If you did not make this change, contact your IT administrator immediately.'
  ].join('\n');

  const htmlBody = buildEmailLayout({
    heading: 'Password changed successfully',
    preheader: 'All previous active sessions were signed out.',
    bodyHtml: `
      <p style="margin: 0 0 12px;">Hello ${safeName},</p>
      <p style="margin: 0 0 12px;">Your ${escapeHtml(companyName)} account password was updated successfully.</p>
      <p style="margin: 0 0 12px;">All previously active sessions have been signed out for your protection.</p>
      <p style="margin: 0; font-size: 12px; color: #b42318;"><strong>Did not do this?</strong> Contact your IT administrator immediately.</p>
    `,
    footerNote: `Security alert from ${companyName}.`
  });

  try {
    const transport = createTransport(cfg);
    await transport.sendMail({ from: fromAddress, to, subject, text: textBody, html: htmlBody });
    logger.info('password_reset_confirmation_email_sent', { mode: injectedTransport ? 'mock' : 'smtp' });
    return { delivered: true, mode: injectedTransport ? 'mock' : 'smtp' };
  } catch (err) {
    logger.error('password_reset_confirmation_email_failed', {
      mode: injectedTransport ? 'mock' : 'smtp',
      errorName: err?.name || 'Error',
      errorCode: err?.code || null
    });
    return { delivered: false, skipped: false };
  }
}

/**
 * Idempotent workflow email sender backed by `email_delivery_logs`.
 * - Never sends duplicate emails for an idempotencyKey already marked `sent`.
 * - Allows safe retry when a prior attempt is `failed`.
 * - Never reports success unless SMTP accepts the message.
 */
async function sendWorkflowEmail({
  idempotencyKey,
  ticketId = null,
  eventType,
  to,
  subject,
  textBody,
  htmlBody,
  replyTo = null,
  allowRetryOnFailure = true
}) {
  const recipient = String(to || '').trim().toLowerCase();
  if (!recipient || !recipient.includes('@')) {
    return {
      delivered: false,
      skipped: true,
      errorCode: 'INVALID_RECIPIENT',
      errorMessage: 'No valid recipient email address is configured.'
    };
  }

  const nowIso = new Date().toISOString();
  let logId = null;

  // Atomic, race-safe idempotency claim (portable across SQLite 3.35+ and PostgreSQL 9.5+)
  if (idempotencyKey) {
    const candidateLogId = crypto.randomUUID();
    let inserted;
    try {
      inserted = await query(
        `INSERT INTO email_delivery_logs (
           id, idempotency_key, ticket_id, event_type, recipient_email, subject,
           status, attempts, created_at, updated_at
         ) VALUES ($1, $2, $3, $4, $5, $6, 'pending', 1, $7, $7)
         ON CONFLICT (idempotency_key) DO NOTHING
         RETURNING id`,
        [candidateLogId, idempotencyKey, ticketId, eventType, recipient, subject, nowIso]
      );
    } catch (err) {
      const isUniqueViolation = err?.code === '23505' || /unique constraint failed/i.test(String(err?.message || ''));
      if (!isUniqueViolation) throw err;
      inserted = { rowCount: 0, rows: [] };
    }

    if (inserted.rowCount > 0) {
      logId = inserted.rows[0].id;
    } else {
      const existing = await query(
        'SELECT id, status, smtp_message_id, attempts FROM email_delivery_logs WHERE idempotency_key = $1 LIMIT 1',
        [idempotencyKey]
      );
      if (existing.rowCount === 0) {
        const err = new Error('Email delivery log conflict occurred, but existing record could not be loaded.');
        err.code = 'EMAIL_LOG_CONFLICT';
        throw err;
      }
      const row = existing.rows[0];
      if (row.status === 'sent') {
        return {
          delivered: true,
          skipped: true,
          reason: 'already_sent',
          messageId: row.smtp_message_id || null,
          logId: row.id
        };
      }
      if (row.status === 'pending') {
        return {
          delivered: false,
          skipped: true,
          reason: 'in_progress',
          errorCode: 'EMAIL_DELIVERY_IN_PROGRESS',
          errorMessage: 'An email delivery attempt for this event is already in progress.',
          logId: row.id
        };
      }
      if (row.status === 'failed' && !allowRetryOnFailure) {
        return {
          delivered: false,
          skipped: true,
          reason: 'previous_failure',
          errorCode: 'EMAIL_DELIVERY_FAILED',
          errorMessage: 'Previous email delivery failed.',
          logId: row.id
        };
      }
      const claimed = await query(
        `UPDATE email_delivery_logs
         SET status = 'pending', subject = $1, recipient_email = $2,
             attempts = attempts + 1, error_message = NULL, updated_at = $3
         WHERE id = $4 AND status = 'failed'
         RETURNING id`,
        [subject, recipient, nowIso, row.id]
      );
      if (claimed.rowCount === 0) {
        return {
          delivered: false,
          skipped: true,
          reason: 'in_progress',
          errorCode: 'EMAIL_DELIVERY_IN_PROGRESS',
          errorMessage: 'An email delivery retry for this event is already in progress.',
          logId: row.id
        };
      }
      logId = claimed.rows[0].id;
    }
  }

  const status = getSmtpConfigStatus();
  if (!status.configured) {
    const errorMessage = `SMTP is not configured. Missing: ${status.missing.join(', ')}.`;
    if (logId) {
      await query(
        `UPDATE email_delivery_logs SET status = 'failed', error_message = $1, updated_at = $2 WHERE id = $3`,
        [errorMessage, new Date().toISOString(), logId]
      );
    }
    await createInAppNotification({
      ticketId,
      recipientRole: 'admin',
      eventType: 'email_delivery_failure',
      severity: 'High',
      title: `Email delivery not configured (${eventType})`,
      message: errorMessage,
      idempotencyKey: idempotencyKey ? `email_fail_notif:${idempotencyKey}:${Date.now()}` : null
    }).catch(() => {});
    return {
      delivered: false,
      skipped: false,
      errorCode: 'EMAIL_DELIVERY_NOT_CONFIGURED',
      errorMessage,
      logId
    };
  }

  const cfg = getSmtpConfig();
  const fromAddress = cfg.from || 'no-reply@smartdesk.local';
  const mailOptions = {
    from: fromAddress,
    to: recipient,
    subject,
    text: textBody,
    html: htmlBody
  };
  if (replyTo && String(replyTo).includes('@')) {
    mailOptions.replyTo = String(replyTo).trim();
  }

  try {
    const transport = createTransport(cfg);
    const info = await transport.sendMail(mailOptions);
    const messageId = info?.messageId || null;
    const sentAt = new Date().toISOString();

    if (logId) {
      await query(
        `UPDATE email_delivery_logs
         SET status = 'sent', smtp_message_id = $1, sent_at = $2, error_message = NULL, updated_at = $2
         WHERE id = $3`,
        [messageId, sentAt, logId]
      );
    }

    logger.info('workflow_email_sent', {
      eventType,
      mode: injectedTransport ? 'mock' : 'smtp',
      hasMessageId: Boolean(messageId)
    });

    return {
      delivered: true,
      skipped: false,
      mode: injectedTransport ? 'mock' : 'smtp',
      messageId,
      sentAt,
      logId
    };
  } catch (err) {
    const errorMessage = sanitizeErrorMessage(err);
    const failedAt = new Date().toISOString();
    if (logId) {
      await query(
        `UPDATE email_delivery_logs
         SET status = 'failed', error_message = $1, updated_at = $2
         WHERE id = $3`,
        [errorMessage, failedAt, logId]
      );
    }
    logger.error('workflow_email_failed', {
      eventType,
      mode: injectedTransport ? 'mock' : 'smtp',
      errorName: err?.name || 'Error',
      errorCode: err?.code || null
    });
    await createInAppNotification({
      ticketId,
      recipientRole: 'admin',
      eventType: 'email_delivery_failure',
      severity: 'High',
      title: `Email delivery failed (${eventType})`,
      message: `Unable to deliver "${subject}" to ${recipient}: ${errorMessage}`
    }).catch(() => {});

    return {
      delivered: false,
      skipped: false,
      errorCode: 'EMAIL_DELIVERY_FAILED',
      errorMessage,
      logId
    };
  }
}

async function sendTicketCreatedAdminEmail({ ticket }) {
  const adminEmail = getAdminNotificationEmail();
  const subject = `New IT Support Ticket Created – ${ticket.ticket_number}`;
  const link = `${getAppBaseUrl()}/console`;
  const rows = [
    ['Ticket ID', ticket.ticket_number],
    ['Employee Name', ticket.requester_name || 'Employee'],
    ['Employee Email', ticket.requester_email || '—'],
    ['Department', ticket.department || ticket.assigned_team || '—'],
    ['Issue Category', ticket.category],
    ['Priority', ticket.priority],
    ['Title', ticket.title],
    ['Description', ticket.description]
  ];
  const textBody = [
    'A new IT support ticket has been created and requires Admin triage/assignment.',
    '',
    ...rows.map(([k, v]) => `${k}: ${v}`),
    '',
    `Review & Assign Agent: ${link}`
  ].join('\n');
  const htmlBody = buildEmailLayout({
    heading: `New Ticket Created: ${ticket.ticket_number}`,
    preheader: `Priority: ${ticket.priority} • Category: ${ticket.category}`,
    bodyHtml: `
      <p style="margin: 0 0 12px;">A new IT support ticket has been submitted and is awaiting Agent assignment.</p>
      ${buildKeyValueTable(rows)}
      <p style="margin: 16px 0 0;"><a href="${escapeHtml(link)}" style="display:inline-block;padding:10px 18px;background:#2563eb;color:#ffffff;text-decoration:none;border-radius:8px;font-weight:600;font-size:13px;">Open Admin Ticket Console</a></p>
    `
  });
  return sendWorkflowEmail({
    idempotencyKey: `ticket_created_admin:${ticket.id}`,
    ticketId: ticket.id,
    eventType: 'ticket_created_admin',
    to: adminEmail,
    subject,
    textBody,
    htmlBody,
    replyTo: ticket.requester_email || null
  });
}

async function sendTicketAssignedAgentEmail({ ticket, agent, assignmentId, assignedBy, reason }) {
  const subject = `New IT Support Ticket Assigned – ${ticket.ticket_number}`;
  const link = `${getAppBaseUrl()}/console`;
  const rows = [
    ['Ticket ID', ticket.ticket_number],
    ['Employee Name', ticket.requester_name || 'Employee'],
    ['Employee Department', ticket.department || '—'],
    ['Issue Category', ticket.category],
    ['Priority', ticket.priority],
    ['Assigned Department', agent.department],
    ['Assigned By', assignedBy?.fullName || 'IT Admin'],
    ['Assignment Notes', reason || 'Please review, accept, and investigate.'],
    ['Problem Description', ticket.description]
  ];
  const textBody = [
    `Hello ${agent.fullName},`,
    '',
    'A support ticket has been assigned to you.',
    '',
    ...rows.map(([k, v]) => `${k}: ${v}`),
    '',
    `Open Agent Console: ${link}`
  ].join('\n');
  const htmlBody = buildEmailLayout({
    heading: `Ticket Assigned: ${ticket.ticket_number}`,
    preheader: `Assigned to ${agent.fullName} (${agent.department})`,
    bodyHtml: `
      <p style="margin: 0 0 12px;">Hello <strong>${escapeHtml(agent.fullName)}</strong>, a support ticket has been assigned to you.</p>
      ${buildKeyValueTable(rows)}
      <p style="margin: 16px 0 0;"><a href="${escapeHtml(link)}" style="display:inline-block;padding:10px 18px;background:#0891b2;color:#ffffff;text-decoration:none;border-radius:8px;font-weight:600;font-size:13px;">Open Agent Console</a></p>
    `
  });
  return sendWorkflowEmail({
    idempotencyKey: `ticket_assigned_agent:${ticket.id}:${assignmentId}`,
    ticketId: ticket.id,
    eventType: 'ticket_assigned_agent',
    to: agent.email,
    subject,
    textBody,
    htmlBody,
    replyTo: getAdminNotificationEmail()
  });
}

async function sendTicketAssignedEmployeeEmail({ ticket, agent, assignmentId }) {
  const subject = `Your IT Support Ticket Has Been Assigned – ${ticket.ticket_number}`;
  const link = `${getAppBaseUrl()}/employee`;
  const rows = [
    ['Ticket ID', ticket.ticket_number],
    ['Issue Summary', ticket.title],
    ['Assigned Agent', agent.fullName],
    ['Agent Department', agent.department],
    ['Current Status', 'ASSIGNED'],
    ['Next Steps', 'Your assigned IT support agent will review your ticket, accept it, and share progress updates or follow-up questions.']
  ];
  const textBody = [
    `Hello ${ticket.requester_name || 'Employee'},`,
    '',
    'Your IT support ticket has been assigned to a specialist.',
    '',
    ...rows.map(([k, v]) => `${k}: ${v}`),
    '',
    `Track your ticket: ${link}`
  ].join('\n');
  const htmlBody = buildEmailLayout({
    heading: `Ticket Assigned: ${ticket.ticket_number}`,
    preheader: `Assigned to ${agent.fullName} (${agent.department})`,
    bodyHtml: `
      <p style="margin: 0 0 12px;">Hello <strong>${escapeHtml(ticket.requester_name || 'Employee')}</strong>, your IT support ticket has been assigned to a support specialist.</p>
      ${buildKeyValueTable(rows)}
      <p style="margin: 16px 0 0;"><a href="${escapeHtml(link)}" style="display:inline-block;padding:10px 18px;background:#2563eb;color:#ffffff;text-decoration:none;border-radius:8px;font-weight:600;font-size:13px;">Track Ticket in Employee Hub</a></p>
    `
  });
  return sendWorkflowEmail({
    idempotencyKey: `ticket_assigned_employee:${ticket.id}:${assignmentId}`,
    ticketId: ticket.id,
    eventType: 'ticket_assigned_employee',
    to: ticket.requester_email,
    subject,
    textBody,
    htmlBody,
    replyTo: getAdminNotificationEmail()
  });
}

async function sendConversationReplyEmail({ ticket, comment, sender, recipientEmail, recipientName, isAdditionalInfo = false }) {
  // HARD SAFETY GUARD: internal or agent/admin notes must NEVER email employees
  if (comment.is_internal || comment.visibility === 'internal' || comment.visibility === 'agent_admin') {
    return { delivered: false, skipped: true, reason: 'internal_note_blocked' };
  }

  const subject = isAdditionalInfo
    ? `Additional Information Requested – ${ticket.ticket_number}`
    : `New Reply on IT Support Ticket – ${ticket.ticket_number}`;
  const link = `${getAppBaseUrl()}${sender.role === 'employee' ? '/console' : '/employee'}`;
  const rows = [
    ['Ticket ID', ticket.ticket_number],
    ['From', `${sender.fullName} (${sender.role})`],
    ['Current Status', ticket.workflow_stage || ticket.status],
    ['Message', comment.body]
  ];
  const textBody = [
    `Hello ${recipientName || 'User'},`,
    '',
    isAdditionalInfo
      ? 'IT Support needs additional information to continue working on your ticket:'
      : 'A new reply has been posted on your ticket:',
    '',
    ...rows.map(([k, v]) => `${k}: ${v}`),
    '',
    `View & Reply: ${link}`
  ].join('\n');
  const htmlBody = buildEmailLayout({
    heading: isAdditionalInfo ? `Info Requested: ${ticket.ticket_number}` : `New Reply: ${ticket.ticket_number}`,
    bodyHtml: `
      <p style="margin: 0 0 12px;">Hello <strong>${escapeHtml(recipientName || 'User')}</strong>, ${isAdditionalInfo ? 'IT Support has requested additional information on your ticket.' : 'there is a new reply on your ticket.'}</p>
      ${buildKeyValueTable(rows)}
      <p style="margin: 16px 0 0;"><a href="${escapeHtml(link)}" style="display:inline-block;padding:10px 18px;background:#2563eb;color:#ffffff;text-decoration:none;border-radius:8px;font-weight:600;font-size:13px;">Open Ticket Conversation</a></p>
    `
  });
  return sendWorkflowEmail({
    idempotencyKey: `reply:${comment.id}:${recipientEmail.toLowerCase()}`,
    ticketId: ticket.id,
    eventType: isAdditionalInfo ? 'additional_info_requested' : 'ticket_reply',
    to: recipientEmail,
    subject,
    textBody,
    htmlBody,
    replyTo: getAdminNotificationEmail()
  });
}

async function sendResolutionSubmittedAdminEmail({ ticket, resolution, agent }) {
  const subject = `Ticket Resolution Awaiting Approval – ${ticket.ticket_number}`;
  const link = `${getAppBaseUrl()}/console`;
  const rows = [
    ['Ticket ID', ticket.ticket_number],
    ['Issue Title', ticket.title],
    ['Submitted By', `${agent.fullName} (${agent.department})`],
    ['Resolution Summary', resolution.resolution_summary],
    ['Troubleshooting Steps', resolution.troubleshooting_steps || '—'],
    ['Resolution Notes', resolution.resolution_notes || '—']
  ];
  const textBody = [
    'An Agent has submitted a ticket resolution for Admin review and approval.',
    '',
    ...rows.map(([k, v]) => `${k}: ${v}`),
    '',
    `Review Pending Resolutions: ${link}`
  ].join('\n');
  const htmlBody = buildEmailLayout({
    heading: `Resolution Awaiting Approval: ${ticket.ticket_number}`,
    preheader: `Submitted by ${agent.fullName}`,
    bodyHtml: `
      <p style="margin: 0 0 12px;">An Agent has submitted a resolution for Admin approval before closing the ticket and emailing the employee.</p>
      ${buildKeyValueTable(rows)}
      <p style="margin: 16px 0 0;"><a href="${escapeHtml(link)}" style="display:inline-block;padding:10px 18px;background:#7c3aed;color:#ffffff;text-decoration:none;border-radius:8px;font-weight:600;font-size:13px;">Review Pending Resolution</a></p>
    `
  });
  return sendWorkflowEmail({
    idempotencyKey: `resolution_submitted_admin:${resolution.id}`,
    ticketId: ticket.id,
    eventType: 'resolution_submitted_admin',
    to: getAdminNotificationEmail(),
    subject,
    textBody,
    htmlBody
  });
}

async function sendResolutionRejectedAgentEmail({ ticket, resolution, agent, adminComment }) {
  const subject = `Ticket Resolution Requires Revision – ${ticket.ticket_number}`;
  const link = `${getAppBaseUrl()}/console`;
  const rows = [
    ['Ticket ID', ticket.ticket_number],
    ['Current Status', 'IN_PROGRESS'],
    ['Admin Feedback', adminComment || 'Additional investigation or clarification is needed.'],
    ['Previous Summary', resolution.resolution_summary]
  ];
  const textBody = [
    `Hello ${agent.fullName},`,
    '',
    'Your submitted resolution was returned by an Admin for further work.',
    '',
    ...rows.map(([k, v]) => `${k}: ${v}`),
    '',
    `Open Agent Console: ${link}`
  ].join('\n');
  const htmlBody = buildEmailLayout({
    heading: `Resolution Returned: ${ticket.ticket_number}`,
    bodyHtml: `
      <p style="margin: 0 0 12px;">Hello <strong>${escapeHtml(agent.fullName)}</strong>, your submitted resolution was returned by an Admin and the ticket is back in <strong>IN_PROGRESS</strong>.</p>
      ${buildKeyValueTable(rows)}
      <p style="margin: 16px 0 0;"><a href="${escapeHtml(link)}" style="display:inline-block;padding:10px 18px;background:#d97706;color:#ffffff;text-decoration:none;border-radius:8px;font-weight:600;font-size:13px;">Open Agent Console</a></p>
    `
  });
  return sendWorkflowEmail({
    idempotencyKey: `resolution_rejected_agent:${resolution.id}`,
    ticketId: ticket.id,
    eventType: 'resolution_rejected_agent',
    to: agent.email,
    subject,
    textBody,
    htmlBody,
    replyTo: getAdminNotificationEmail()
  });
}

function buildDefaultFinalResolutionEmail({ ticket, resolution, agentName }) {
  const resolvedDate = new Date().toISOString().slice(0, 10);
  const subject = `Your IT Support Ticket Has Been Resolved – ${ticket.ticket_number}`;
  const body = [
    `Hello ${ticket.requester_name || 'Employee'},`,
    '',
    `Your IT support ticket (${ticket.ticket_number}) has been reviewed and approved as resolved by our IT Administration team.`,
    '',
    `Ticket ID: ${ticket.ticket_number}`,
    `Original Issue: ${ticket.title}`,
    `Assigned Agent: ${agentName || ticket.assigned_agent_name || ticket.assigned_team || 'IT Support Team'}`,
    `Resolution Date: ${resolvedDate} (UTC)`,
    '',
    'Final Resolution Summary:',
    resolution.resolution_summary,
    '',
    'Troubleshooting Steps Performed:',
    resolution.troubleshooting_steps || 'Verified issue resolution with IT Support.',
    '',
    'Feedback / Follow-Up:',
    'If the issue returns or you have feedback on our service, please reply to this email or open your ticket in the Employee Hub.',
    '',
    'Thank you,',
    `${(process.env.COMPANY_NAME || 'SmartDesk AI').trim()} IT Support Team`
  ].join('\n');
  return { subject, body, resolvedDate };
}

async function sendFinalResolutionEmployeeEmail({ ticket, resolution, subject, body, recipientEmail }) {
  const htmlBody = buildEmailLayout({
    heading: `Ticket Resolved: ${ticket.ticket_number}`,
    preheader: `Original issue: ${ticket.title}`,
    bodyHtml: `
      <div style="white-space: pre-wrap; font-size: 13.5px; color: #1e293b;">${escapeHtml(body)}</div>
      <p style="margin: 18px 0 0;"><a href="${escapeHtml(getAppBaseUrl())}/employee" style="display:inline-block;padding:10px 18px;background:#059669;color:#ffffff;text-decoration:none;border-radius:8px;font-weight:600;font-size:13px;">View Ticket in Employee Hub</a></p>
    `,
    footerNote: 'You can reply directly to this email if you need follow-up assistance.'
  });
  return sendWorkflowEmail({
    idempotencyKey: `resolution_final_employee:${resolution.id}`,
    ticketId: ticket.id,
    eventType: 'resolution_final_employee',
    to: recipientEmail || ticket.requester_email,
    subject: subject || `Your IT Support Ticket Has Been Resolved – ${ticket.ticket_number}`,
    textBody: body,
    htmlBody,
    replyTo: getAdminNotificationEmail(),
    allowRetryOnFailure: true
  });
}

module.exports = {
  DEFAULT_ADMIN_EMAIL,
  setMailTransport,
  getAdminNotificationEmail,
  getAppBaseUrl,
  getSmtpConfigStatus,
  assertEmailDeliveryConfigured,
  sendVerificationOtpEmail,
  sendPasswordResetOtpEmail,
  sendPasswordResetConfirmationEmail,
  sendWorkflowEmail,
  sendTicketCreatedAdminEmail,
  sendTicketAssignedAgentEmail,
  sendTicketAssignedEmployeeEmail,
  sendConversationReplyEmail,
  sendResolutionSubmittedAdminEmail,
  sendResolutionRejectedAgentEmail,
  buildDefaultFinalResolutionEmail,
  sendFinalResolutionEmployeeEmail
};
