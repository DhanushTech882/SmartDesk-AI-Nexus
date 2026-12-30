/**
 * Scoped In-App Notification Service (SQLite/PostgreSQL portable).
 * - Deduplicates via unique `idempotency_key`.
 * - Redacts PII before persistence.
 * - Never leaks internal notes to employees.
 */
const crypto = require('crypto');
const { query } = require('../db/pool');
const { redactText } = require('./piiService');

async function createInAppNotification(
  {
    ticketId = null,
    incidentId = null,
    createdById = null,
    recipientUserId = null,
    recipientRole = null,
    eventType = 'ticket_update',
    severity = 'Info',
    title,
    message,
    affectedService = null,
    idempotencyKey = null,
    deliveryStatus = 'Stored',
    metadata = {}
  },
  client = null
) {
  const exec = client ? client.query.bind(client) : query;

  if (idempotencyKey) {
    const existing = await exec(
      'SELECT id FROM notifications WHERE idempotency_key = $1 LIMIT 1',
      [idempotencyKey]
    );
    if (existing.rowCount > 0) {
      return { id: existing.rows[0].id, deduplicated: true };
    }
  }

  const allowedSeverity = ['Info', 'Medium', 'High', 'Critical'].includes(severity) ? severity : 'Info';
  const id = crypto.randomUUID();
  const nowIso = new Date().toISOString();

  try {
    await exec(
      `INSERT INTO notifications (
         id, ticket_id, incident_id, created_by_id, recipient_user_id, recipient_role,
         event_type, idempotency_key, channel, severity, title, message,
         affected_service, delivery_status, metadata, created_at, updated_at
       ) VALUES (
         $1, $2, $3, $4, $5, $6,
         $7, $8, 'system', $9, $10, $11,
         $12, $13, $14, $15, $15
       )`,
      [
        id,
        ticketId,
        incidentId,
        createdById,
        recipientUserId,
        recipientRole,
        eventType,
        idempotencyKey,
        allowedSeverity,
        redactText(String(title || 'Ticket Update')).slice(0, 200),
        redactText(String(message || '')).slice(0, 2000),
        affectedService ? String(affectedService).slice(0, 150) : null,
        deliveryStatus,
        JSON.stringify(metadata || {}),
        nowIso
      ]
    );
    return { id, deduplicated: false };
  } catch (err) {
    if (idempotencyKey && (err?.code === '23505' || /unique constraint failed/i.test(String(err?.message || '')))) {
      return { id: null, deduplicated: true };
    }
    throw err;
  }
}

/**
 * Normalizes a timestamp (Date, ISO string, or epoch) into a canonical ISO-8601 UTC string
 * suitable for cross-engine (SQLite/PostgreSQL) idempotency keys. Returns null for empty/invalid values.
 */
function normalizeTimestampForKey(value) {
  if (value === null || value === undefined || value === '') return null;
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return null;
  return date.toISOString();
}

module.exports = { createInAppNotification, normalizeTimestampForKey };
