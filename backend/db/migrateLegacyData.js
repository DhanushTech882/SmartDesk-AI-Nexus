/**
 * Safe, non-destructive, idempotent migrator from legacy JSON store
 * (`backend/data/embedded_db.json`) into the active unified database
 * (SQLite `backend/data/smartdesk.db` by default, or PostgreSQL when DB_CLIENT=postgres).
 *
 * - Creates a timestamped backup copy in `backend/data/backups/` before reading.
 * - NEVER deletes or modifies `embedded_db.json`.
 * - Redacts PII on all imported transcripts, word timestamps, descriptions, and audit details.
 * - Preserves existing UUIDs and `ticket_number`s where valid.
 *
 * Usage:
 *   node db/migrateLegacyData.js [--source path/to/embedded_db.json] [--dry-run]
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

require('dotenv').config({ path: path.join(__dirname, '..', '.env') });
require('dotenv').config({ path: path.join(__dirname, '..', '..', '.env') });

const { getDbClient, getSqliteDbPath, withTransaction, ensureInitialized, closePool } = require('./pool');
const { redactText, redactWordTimestamps, redactDeep } = require('../services/piiService');
const {
  normalizeCategory,
  normalizePriority,
  normalizeStatus,
  normalizeSentiment,
  normalizeRunbook,
  defaultTeamForCategory,
  SLA_TARGETS_HOURS
} = require('../constants/itsm');

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DEFAULT_LEGACY_NAMESPACE = 'smartdesk:legacy-migration:v1';

/**
 * Generates a stable, RFC 4122-compatible UUID (version 5 / variant 10xx layout)
 * deterministically from a namespace and source-record identity via SHA-256.
 */
function deterministicUuid(namespace, identity) {
  const hash = crypto
    .createHash('sha256')
    .update(`${String(namespace)}\0${String(identity)}`)
    .digest();
  const bytes = Buffer.from(hash.subarray(0, 16));
  bytes[6] = (bytes[6] & 0x0f) | 0x50;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = bytes.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

/**
 * Preserves existing valid UUIDs verbatim. For missing or invalid legacy IDs,
 * derives a deterministic UUID from the stable namespace, entity type, and
 * original ID (or canonical source-record identity when no ID is present).
 */
function toValidUuid(val, { namespace = DEFAULT_LEGACY_NAMESPACE, entity = 'record', fallbackIdentity = '' } = {}) {
  if (typeof val === 'string' && UUID_REGEX.test(val)) return val;
  const key = val !== null && val !== undefined && String(val).trim() !== ''
    ? `id:${String(val)}`
    : `fingerprint:${String(fallbackIdentity)}`;
  return deterministicUuid(`${namespace}:${entity}`, key);
}

function parseDate(val) {
  if (!val) return new Date().toISOString();
  const d = new Date(val);
  return Number.isNaN(d.getTime()) ? new Date().toISOString() : d.toISOString();
}

async function migrateJsonFile(sourcePath, { dryRun = false, namespace = null } = {}) {
  if (!fs.existsSync(sourcePath)) {
    throw new Error(`Legacy source file not found: ${sourcePath}`);
  }

  const migrationNamespace = namespace || `${DEFAULT_LEGACY_NAMESPACE}:${path.basename(sourcePath)}`;

  const raw = fs.readFileSync(sourcePath, 'utf-8');
  const data = JSON.parse(raw);

  const transcripts = Array.isArray(data.transcripts) ? data.transcripts : [];
  const tickets = Array.isArray(data.tickets) ? data.tickets : [];
  const auditLogs = Array.isArray(data.audit_logs) ? data.audit_logs : [];
  const broadcasts = Array.isArray(data.broadcasts) ? data.broadcasts : [];

  const summary = {
    targetClient: getDbClient(),
    targetPath: getDbClient() === 'sqlite' ? getSqliteDbPath() : 'postgresql',
    transcripts: 0,
    tickets: 0,
    slaRecords: 0,
    auditLogs: 0,
    notifications: 0,
    skipped: 0,
    backupPath: null,
    dryRun
  };

  if (dryRun) {
    return {
      ...summary,
      found: {
        transcripts: transcripts.length,
        tickets: tickets.length,
        auditLogs: auditLogs.length,
        broadcasts: broadcasts.length
      }
    };
  }

  const backupDir = path.join(path.dirname(sourcePath), 'backups');
  if (!fs.existsSync(backupDir)) fs.mkdirSync(backupDir, { recursive: true });
  const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
  const backupPath = path.join(backupDir, `${path.basename(sourcePath)}.${timestamp}.bak`);
  fs.copyFileSync(sourcePath, backupPath);
  summary.backupPath = backupPath;

  await ensureInitialized();

  await withTransaction(async (client) => {
    const transcriptIdMap = new Map();

    for (const tr of transcripts) {
      const id = toValidUuid(tr.id, {
        namespace: migrationNamespace,
        entity: 'transcript',
        fallbackIdentity: JSON.stringify({
          file_name: tr.file_name || '',
          created_at: tr.created_at || '',
          raw_text: tr.raw_text || '',
          duration: tr.detailed_payload?.duration ?? null
        })
      });
      transcriptIdMap.set(tr.id, id);
      const rawText = redactText(tr.raw_text || '');
      const words = redactWordTimestamps(tr.detailed_payload?.words || []);
      const createdAt = parseDate(tr.created_at);
      const res = await client.query(
        `INSERT INTO transcripts (
           id, file_name, storage_key, raw_text, language, duration_seconds,
           word_timestamps, redaction_stats, status, created_at, updated_at
         ) VALUES ($1, $2, NULL, $3, $4, $5, $6, '{}', $7, $8, $8)
         ON CONFLICT (id) DO NOTHING`,
        [
          id,
          tr.file_name || 'legacy_audio',
          rawText,
          tr.detailed_payload?.language || null,
          typeof tr.detailed_payload?.duration === 'number' ? tr.detailed_payload.duration : null,
          JSON.stringify(words),
          tr.status || 'Success',
          createdAt
        ]
      );
      if (res.rowCount > 0) summary.transcripts += 1;
      else summary.skipped += 1;
    }

    const ticketIdMap = new Map();
    for (const t of tickets) {
      const id = toValidUuid(t.id, {
        namespace: migrationNamespace,
        entity: 'ticket',
        fallbackIdentity: JSON.stringify({
          ticket_number: t.ticket_number || '',
          transcript_id: t.transcript_id || '',
          created_at: t.created_at || '',
          title: t.title || '',
          description: t.description || ''
        })
      });
      ticketIdMap.set(t.id, id);
      const category = normalizeCategory(t.category);
      const priority = normalizePriority(t.priority) || 'Medium';
      const status = normalizeStatus(t.status) || 'Open';
      const sentiment = normalizeSentiment(t.sentiment);
      const runbook = normalizeRunbook(t.runbook_action);
      const createdAt = parseDate(t.created_at);
      const updatedAt = parseDate(t.updated_at || t.created_at);
      const resolvedAt = t.resolved_at ? parseDate(t.resolved_at) : null;
      const ticketNumber = t.ticket_number || `SMD-LEG-${id.slice(0, 8).toUpperCase()}`;
      const mappedTranscriptId = t.transcript_id && transcriptIdMap.has(t.transcript_id)
        ? transcriptIdMap.get(t.transcript_id)
        : null;

      const res = await client.query(
        `INSERT INTO tickets (
           id, ticket_number, transcript_id, title, description, category, priority,
           status, assigned_team, sentiment, customer_emotion, summary,
           suggested_resolution, resolution_notes, can_auto_resolve, runbook_action,
           runbook_status, extraction_source, created_at, updated_at
         ) VALUES (
           $1, $2, $3, $4, $5, $6, $7,
           $8, $9, $10, $11, $12,
           $13, $14, $15, $16,
           $17, 'legacy_migration', $18, $19
         )
         ON CONFLICT (ticket_number) DO NOTHING`,
        [
          id,
          ticketNumber,
          mappedTranscriptId,
          redactText(t.title || 'Migrated Ticket'),
          redactText(t.description || ''),
          category,
          priority,
          status,
          t.assigned_team || defaultTeamForCategory(category),
          sentiment,
          t.customer_emotion || 'Calm',
          redactText(t.summary || ''),
          redactText(t.suggested_resolution || ''),
          t.resolution_notes ? redactText(t.resolution_notes) : null,
          Boolean(t.can_auto_resolve),
          runbook,
          t.runbook_status || 'Ready',
          createdAt,
          updatedAt
        ]
      );

      if (res.rowCount > 0) {
        summary.tickets += 1;
        const targets = SLA_TARGETS_HOURS[priority] || SLA_TARGETS_HOURS.Medium;
        const startMs = new Date(createdAt).getTime();
        const respDue = new Date(startMs + targets.response * 3600 * 1000).toISOString();
        const resDue = t.sla_due_at
          ? parseDate(t.sla_due_at)
          : new Date(startMs + targets.resolution * 3600 * 1000).toISOString();
        const resBreached = resolvedAt
          ? new Date(resolvedAt).getTime() > new Date(resDue).getTime()
          : Date.now() > new Date(resDue).getTime() && !['Resolved', 'Resolved (Autonomous)', 'Closed'].includes(status);

        const slaId = deterministicUuid(`${migrationNamespace}:sla_record`, id);
        const slaEventId = deterministicUuid(`${migrationNamespace}:sla_event:created`, `${slaId}:${id}`);
        const slaRes = await client.query(
          `INSERT INTO sla_records (
             id, ticket_id, priority, response_target_min, resolution_target_min,
             started_at, response_due_at, resolution_due_at, resolved_at,
             resolution_breached, created_at, updated_at
           ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $6, $6)
           ON CONFLICT (ticket_id) DO NOTHING`,
          [
            slaId,
            id,
            priority,
            Math.round(targets.response * 60),
            Math.round(targets.resolution * 60),
            createdAt,
            respDue,
            resDue,
            resolvedAt,
            resBreached
          ]
        );
        if (slaRes.rowCount > 0) {
          summary.slaRecords += 1;
          await client.query(
            `INSERT INTO sla_events (id, sla_record_id, ticket_id, event_type, details, metadata, occurred_at, created_at)
             VALUES ($1, $2, $3, 'created', $4, '{}', $5, $5)
             ON CONFLICT (id) DO NOTHING`,
            [slaEventId, slaId, id, 'SLA imported from legacy embedded_db.json', createdAt]
          );
        }
      } else {
        summary.skipped += 1;
      }
    }

    for (const log of auditLogs) {
      const id = toValidUuid(log.id, {
        namespace: migrationNamespace,
        entity: 'audit_log',
        fallbackIdentity: JSON.stringify({
          ticket_id: log.ticket_id || '',
          ticket_number: log.ticket_number || '',
          action: log.action || '',
          actor: log.actor || '',
          created_at: log.created_at || '',
          details: log.details || ''
        })
      });
      const mappedTicketId = log.ticket_id && ticketIdMap.has(log.ticket_id) ? ticketIdMap.get(log.ticket_id) : null;
      const createdAt = parseDate(log.created_at);
      const res = await client.query(
        `INSERT INTO audit_logs (id, ticket_id, ticket_number, action, actor_label, details, metadata, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $8)
         ON CONFLICT (id) DO NOTHING`,
        [
          id,
          mappedTicketId,
          log.ticket_number || null,
          log.action || 'LEGACY_EVENT',
          log.actor || 'Legacy System',
          redactText(log.details || ''),
          JSON.stringify(redactDeep({ migratedFrom: path.basename(sourcePath) })),
          createdAt
        ]
      );
      if (res.rowCount > 0) summary.auditLogs += 1;
    }

    for (const b of broadcasts) {
      const id = toValidUuid(b.id, {
        namespace: migrationNamespace,
        entity: 'notification',
        fallbackIdentity: JSON.stringify({
          title: b.title || '',
          severity: b.severity || '',
          affected_service: b.affected_service || '',
          created_at: b.created_at || '',
          message: b.message || ''
        })
      });
      const createdAt = parseDate(b.created_at);
      const res = await client.query(
        `INSERT INTO notifications (
           id, channel, severity, title, message, affected_service, delivery_status, metadata, created_at, updated_at
         ) VALUES ($1, 'portal_banner', $2, $3, $4, $5, 'Stored', '{}', $6, $6)
         ON CONFLICT (id) DO NOTHING`,
        [
          id,
          ['Info', 'Medium', 'High', 'Critical'].includes(b.severity) ? b.severity : 'High',
          redactText(b.title || 'Legacy Broadcast'),
          redactText(b.message || ''),
          b.affected_service || 'Global Infrastructure',
          createdAt
        ]
      );
      if (res.rowCount > 0) summary.notifications += 1;
    }
  });

  return summary;
}

if (require.main === module) {
  const args = process.argv.slice(2);
  const srcIdx = args.indexOf('--source');
  const sourcePath = srcIdx !== -1 && args[srcIdx + 1]
    ? path.resolve(args[srcIdx + 1])
    : path.join(__dirname, '..', 'data', 'embedded_db.json');
  const dryRun = args.includes('--dry-run');

  (async () => {
    try {
      const result = await migrateJsonFile(sourcePath, { dryRun });
      console.log('Legacy migration result:', JSON.stringify(result, null, 2));
    } catch (err) {
      console.error('Legacy migration failed:', err.message);
      process.exitCode = 1;
    } finally {
      await closePool();
    }
  })();
}

module.exports = {
  migrateJsonFile,
  deterministicUuid,
  toValidUuid,
  DEFAULT_LEGACY_NAMESPACE
};
