/**
 * Audit log repository — append-only database persistence (SQLite/PostgreSQL portable)
 * with automatic PII redaction.
 */
const crypto = require('crypto');
const { query } = require('../pool');
const { redactText, redactDeep } = require('../../services/piiService');

function parseJsonObject(val) {
  if (!val) return {};
  if (typeof val === 'object') return val;
  try {
    const parsed = JSON.parse(val);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

function normalizeAuditRow(row) {
  if (!row) return null;
  return {
    ...row,
    metadata: parseJsonObject(row.metadata)
  };
}

async function recordAuditLog(entry, client = null) {
  const exec = client ? client.query.bind(client) : query;
  const {
    ticketId = null,
    ticketNumber = null,
    action,
    actorId = null,
    actorLabel = 'System',
    requestId = null,
    details = '',
    metadata = {}
  } = entry;

  const id = crypto.randomUUID();
  const createdAt = new Date().toISOString();
  const res = await exec(
    `INSERT INTO audit_logs (
       id, ticket_id, ticket_number, action, actor_id, actor_label, request_id, details, metadata, created_at, updated_at
     ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $10)
     RETURNING id, ticket_id, ticket_number, action, actor_id, actor_label, request_id, details, metadata, created_at`,
    [
      id,
      ticketId,
      ticketNumber,
      String(action),
      actorId,
      redactText(actorLabel),
      requestId,
      redactText(details),
      JSON.stringify(redactDeep(metadata)),
      createdAt
    ]
  );
  return normalizeAuditRow(res.rows[0]);
}

async function listAuditLogs({ ticketId = null, action = null, limit = 100, offset = 0 } = {}) {
  const clauses = [];
  const params = [];

  if (ticketId) {
    params.push(ticketId);
    clauses.push(`ticket_id = $${params.length}`);
  }
  if (action) {
    params.push(action);
    clauses.push(`action = $${params.length}`);
  }

  const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
  params.push(Math.min(Math.max(Number(limit) || 100, 1), 500));
  const limitIdx = params.length;
  params.push(Math.max(Number(offset) || 0, 0));
  const offsetIdx = params.length;

  const res = await query(
    `SELECT id, ticket_id, ticket_number, action, actor_id, actor_label, request_id, details, metadata, created_at
     FROM audit_logs
     ${whereSql}
     ORDER BY created_at DESC
     LIMIT $${limitIdx} OFFSET $${offsetIdx}`,
    params
  );
  return res.rows.map(normalizeAuditRow);
}

module.exports = { recordAuditLog, listAuditLogs };
