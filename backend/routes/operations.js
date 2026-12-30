/**
 * Operations, Telemetry, Runbooks, Incidents, Broadcasts, Audit Logs & Health Routes.
 * Portable across SQLite (default dev) and PostgreSQL (future prod).
 */
const crypto = require('crypto');
const express = require('express');
const { z } = require('zod');
const { RUNBOOK_DEFINITIONS, ACTIVE_STATUSES, RESOLVED_STATUSES } = require('../constants/itsm');
const { requireAuth, requireRole } = require('../middleware/auth');
const { validate } = require('../middleware/validate');
const { asyncHandler } = require('../middleware/errorHandler');
const { query, withTransaction, checkHealth } = require('../db/pool');
const { listTickets, getTicketById } = require('../db/repositories/ticketRepo');
const { listAuditLogs, recordAuditLog } = require('../db/repositories/auditRepo');
const { getAnalyticsSummary } = require('../services/analyticsService');
const { updateSlaRecordOnStatusChange } = require('../services/slaService');
const { redactText } = require('../services/piiService');
const { NotFoundError, ValidationError, ConflictError } = require('../utils/errors');

const router = express.Router();

function parseJsonSafe(val, fallback) {
  if (val === null || val === undefined) return fallback;
  if (typeof val === 'object') return val;
  try { return JSON.parse(val); } catch { return fallback; }
}

// Liveness & Readiness health endpoints (no secrets exposed)
router.get('/health', async (req, res) => {
  const db = await checkHealth();
  const status = db.ok ? 200 : 503;
  return res.status(status).json({
    status: db.ok ? 'healthy' : 'degraded',
    service: 'smartdesk-ai-backend',
    dbClient: db.client,
    database: db.ok ? 'connected' : 'unavailable',
    timeUtc: new Date().toISOString()
  });
});

router.get('/ready', async (req, res) => {
  const db = await checkHealth();
  if (!db.ok) {
    return res.status(503).json({ ready: false, dbClient: db.client, database: 'unavailable' });
  }
  return res.status(200).json({ ready: true, dbClient: db.client, database: 'connected' });
});

router.get('/company', (req, res) => {
  return res.status(200).json({
    name: process.env.COMPANY_NAME || 'Smart Desk Ai',
    domain: process.env.COMPANY_DOMAIN || 'originx.corp',
    supportEmail: process.env.SUPPORT_EMAIL || 'it-support@originx.corp',
    version: '1.0.0-sqlite-dev'
  });
});

// History feed (Agent / Admin only; scoped via SQL)
router.get(
  '/history',
  requireAuth,
  requireRole('agent', 'admin'),
  asyncHandler(async (req, res) => {
    const { search, status, priority, category, limit, offset } = req.query;
    const { tickets, total } = await listTickets({
      user: req.user,
      search,
      status,
      priority,
      category,
      limit,
      offset
    });
    return res.status(200).json({ success: true, tickets, total });
  })
);

// Pending & Approved-Awaiting-Email Resolutions Queue (Admin only)
router.get(
  '/resolutions/pending',
  requireAuth,
  requireRole('admin'),
  asyncHandler(async (req, res) => {
    const rows = await query(
      `SELECT
         r.id AS resolution_id,
         r.ticket_id,
         r.resolution_summary,
         r.troubleshooting_steps,
         r.resolution_notes,
         r.status AS resolution_status,
         r.admin_comment,
         r.final_email_subject,
         r.final_email_body,
         r.final_email_recipient,
         r.final_email_status,
         r.final_email_sent_at,
         r.final_email_error,
         r.created_at AS submitted_at,
         r.reviewed_at,
         u_sub.full_name AS submitted_by_name,
         u_sub.department AS submitted_by_department,
         t.ticket_number,
         t.title AS ticket_title,
         t.category,
         t.priority,
         t.workflow_stage,
         t.status AS ticket_status,
         t.requester_name,
         t.requester_email,
         t.assigned_agent_id,
         u_agent.full_name AS assigned_agent_name,
         t.assigned_team
       FROM ticket_resolutions r
       INNER JOIN tickets t ON t.id = r.ticket_id
       LEFT JOIN users u_sub ON u_sub.id = r.submitted_by_id
       LEFT JOIN users u_agent ON u_agent.id = t.assigned_agent_id
       WHERE t.archived_at IS NULL
         AND t.workflow_stage != 'CLOSED'
         AND r.status IN ('pending_admin', 'approved')
       ORDER BY r.created_at DESC`
    );

    return res.status(200).json({ success: true, resolutions: rows.rows });
  })
);

// Active IT Agents & Admins directory for ticket assignment (Agent / Admin only; safe fields only)
router.get(
  '/agents',
  requireAuth,
  requireRole('agent', 'admin'),
  asyncHandler(async (req, res) => {
    const resRows = await query(
      `SELECT u.id, u.full_name, u.email, u.department, u.is_active, r.name AS role_name
       FROM users u
       INNER JOIN roles r ON r.id = u.role_id
       WHERE r.name IN ('agent', 'admin')
       ORDER BY u.full_name ASC`
    );

    const agents = resRows.rows
      .filter((row) => Boolean(row.is_active))
      .map((row) => ({
        id: row.id,
        fullName: row.full_name,
        email: row.email,
        department: row.department,
        role: row.role_name
      }));

    return res.status(200).json({ success: true, agents });
  })
);

// Real DB-backed Analytics (Admin only)
router.get(
  '/analytics',
  requireAuth,
  requireRole('admin'),
  asyncHandler(async (req, res) => {
    const metrics = await getAnalyticsSummary();
    return res.status(200).json({ success: true, ...metrics });
  })
);

// Real sliding time-window Incident Clustering (Agent / Admin) + incident_tickets persistence
router.get(
  '/incidents/clusters',
  requireAuth,
  requireRole('agent', 'admin'),
  asyncHandler(async (req, res) => {
    const windowMinutes = Math.min(Math.max(Number(req.query.windowMinutes) || 60, 15), 1440);
    const cutoffIso = new Date(Date.now() - windowMinutes * 60 * 1000).toISOString();
    const statusPlaceholders = ACTIVE_STATUSES.map((_, i) => `$${i + 1}`).join(', ');
    const cutoffIdx = ACTIVE_STATUSES.length + 1;

    const resRows = await query(
      `SELECT id, ticket_number, title, category, priority, status, created_at
       FROM tickets
       WHERE archived_at IS NULL
         AND status IN (${statusPlaceholders})
         AND created_at >= $${cutoffIdx}
       ORDER BY created_at DESC`,
      [...ACTIVE_STATUSES, cutoffIso]
    );

    const groups = new Map();
    for (const row of resRows.rows) {
      const cat = row.category || 'Application Support';
      if (!groups.has(cat)) groups.set(cat, []);
      groups.get(cat).push(row);
    }

    const clusters = [];
    await withTransaction(async (client) => {
      const nowIso = new Date().toISOString();
      for (const [category, items] of groups.entries()) {
        const criticalCount = items.filter((t) => t.priority === 'Critical').length;
        const highCount = items.filter((t) => t.priority === 'High').length;
        let severity = 'Normal';
        if (items.length >= 3 || criticalCount >= 2) severity = 'Critical Outage';
        else if (items.length >= 2 || (criticalCount >= 1 && highCount >= 1)) severity = 'Major Warning';

        const incidentKey = `cluster-${category.toLowerCase().replace(/\s+/g, '-')}`;
        const primarySymptom = items[0]?.title || 'Multiple reports';
        const suggestedAction = severity === 'Normal'
          ? 'Continue monitoring ticket volume.'
          : `Elevated ${category} volume within ${windowMinutes} minutes. Review correlated tickets and consider issuing an advisory.`;

        // Upsert incident record & persist incident_tickets group links
        const existingInc = await client.query('SELECT id FROM incidents WHERE incident_key = $1', [incidentKey]);
        let incidentId;
        if (existingInc.rowCount > 0) {
          incidentId = existingInc.rows[0].id;
          await client.query(
            `UPDATE incidents
             SET title = $1, severity = $2, window_minutes = $3, ticket_count = $4,
                 primary_symptom = $5, suggested_action = $6, updated_at = $7
             WHERE id = $8`,
            [`${category} Incident Cluster`, severity, windowMinutes, items.length, primarySymptom, suggestedAction, nowIso, incidentId]
          );
        } else {
          incidentId = crypto.randomUUID();
          await client.query(
            `INSERT INTO incidents (
               id, incident_key, title, category, severity, status,
               window_minutes, ticket_count, primary_symptom, suggested_action,
               metadata, detected_at, created_at, updated_at
             ) VALUES ($1, $2, $3, $4, $5, 'Active', $6, $7, $8, $9, '{}', $10, $10, $10)`,
            [incidentId, incidentKey, `${category} Incident Cluster`, category, severity, windowMinutes, items.length, primarySymptom, suggestedAction, nowIso]
          );
        }

        for (const t of items) {
          const linkExists = await client.query(
            'SELECT id FROM incident_tickets WHERE incident_id = $1 AND ticket_id = $2',
            [incidentId, t.id]
          );
          if (linkExists.rowCount === 0) {
            await client.query(
              `INSERT INTO incident_tickets (id, incident_id, ticket_id, added_at)
               VALUES ($1, $2, $3, $4)`,
              [crypto.randomUUID(), incidentId, t.id, nowIso]
            );
          }
        }

        clusters.push({
          id: incidentId,
          incident_key: incidentKey,
          category,
          window_minutes: windowMinutes,
          ticket_count: items.length,
          severity,
          primary_symptom: primarySymptom,
          tickets: items.map((t) => ({
            id: t.id,
            number: t.ticket_number,
            title: t.title,
            priority: t.priority,
            created_at: t.created_at
          })),
          suggested_action: suggestedAction
        });
      }
    });

    return res.status(200).json({
      success: true,
      window_minutes: windowMinutes,
      clusters,
      total_active_tickets: resRows.rowCount,
      outages_detected: clusters.filter((c) => c.severity !== 'Normal').length
    });
  })
);

// Scoped notifications feed (employees receive ONLY global advisories + updates on their own tickets)
router.get(
  '/notifications',
  requireAuth,
  asyncHandler(async (req, res) => {
    const isEmployee = req.user.role === 'employee';
    const items = [];

    // 1. Global portal advisories
    const bannerRes = await query(
      `SELECT id, severity, title, message, affected_service, created_at
       FROM notifications
       WHERE channel = 'portal_banner'
       ORDER BY created_at DESC
       LIMIT 15`
    );
    for (const b of bannerRes.rows) {
      items.push({
        id: `banner:${b.id}`,
        kind: 'advisory',
        severity: b.severity,
        title: b.title,
        message: b.message,
        affectedService: b.affected_service,
        ticketId: null,
        ticketNumber: null,
        createdAt: b.created_at
      });
    }

    // 2. Explicit ticket-scoped rows in notifications table (role & ownership strictly enforced)
    const explicitNotifRes = isEmployee
      ? await query(
          `SELECT n.id, n.ticket_id, t.ticket_number, n.severity, n.title, n.message, n.affected_service, n.event_type, n.created_at
           FROM notifications n
           LEFT JOIN tickets t ON t.id = n.ticket_id
           WHERE n.channel != 'portal_banner'
             AND (
               n.recipient_user_id = $1
               OR (n.recipient_user_id IS NULL AND n.recipient_role IS NULL AND t.requester_id = $1 AND t.archived_at IS NULL)
             )
           ORDER BY n.created_at DESC
           LIMIT 30`,
          [req.user.id]
        )
      : req.user.role === 'agent'
        ? await query(
            `SELECT n.id, n.ticket_id, t.ticket_number, n.severity, n.title, n.message, n.affected_service, n.event_type, n.created_at
             FROM notifications n
             LEFT JOIN tickets t ON t.id = n.ticket_id
             WHERE n.channel != 'portal_banner'
               AND (n.recipient_user_id = $1 OR n.recipient_role = 'agent' OR (n.recipient_user_id IS NULL AND n.recipient_role IS NULL))
             ORDER BY n.created_at DESC
             LIMIT 30`,
            [req.user.id]
          )
        : await query(
            `SELECT n.id, n.ticket_id, t.ticket_number, n.severity, n.title, n.message, n.affected_service, n.event_type, n.created_at
             FROM notifications n
             LEFT JOIN tickets t ON t.id = n.ticket_id
             WHERE n.channel != 'portal_banner'
             ORDER BY n.created_at DESC
             LIMIT 30`
          );
    for (const n of explicitNotifRes.rows) {
      items.push({
        id: `notif:${n.id}`,
        kind: 'ticket_notification',
        severity: n.severity,
        title: n.title,
        message: n.message,
        affectedService: n.affected_service,
        ticketId: n.ticket_id,
        ticketNumber: n.ticket_number || null,
        createdAt: n.created_at
      });
    }

    // 3. Derived ticket activity notifications strictly scoped to owned tickets (no internal notes leaked)
    const commentWhere = isEmployee
      ? 't.requester_id = $1 AND t.archived_at IS NULL AND c.is_internal = FALSE AND (c.author_id IS NULL OR c.author_id != $1)'
      : 't.archived_at IS NULL AND c.is_internal = FALSE AND (c.author_id IS NULL OR c.author_id != $1)';
    const commentRes = await query(
      `SELECT c.id, c.ticket_id, t.ticket_number, t.title AS ticket_title,
              c.body, c.created_at, u.full_name AS author_name
       FROM ticket_comments c
       INNER JOIN tickets t ON t.id = c.ticket_id
       LEFT JOIN users u ON u.id = c.author_id
       WHERE ${commentWhere}
       ORDER BY c.created_at DESC
       LIMIT 20`,
      [req.user.id]
    );
    for (const c of commentRes.rows) {
      items.push({
        id: `comment:${c.id}`,
        kind: 'comment',
        severity: 'Info',
        title: `New reply on ${c.ticket_number}`,
        message: `${c.author_name || 'IT Support'}: ${String(c.body || '').slice(0, 140)}`,
        affectedService: c.ticket_title,
        ticketId: c.ticket_id,
        ticketNumber: c.ticket_number,
        createdAt: c.created_at
      });
    }

    const statusWhere = isEmployee
      ? 't.requester_id = $1 AND t.archived_at IS NULL AND h.from_status IS NOT NULL AND (h.changed_by_id IS NULL OR h.changed_by_id != $1)'
      : 't.archived_at IS NULL AND h.from_status IS NOT NULL AND (h.changed_by_id IS NULL OR h.changed_by_id != $1)';
    const statusRes = await query(
      `SELECT h.id, h.ticket_id, t.ticket_number, t.title AS ticket_title,
              h.from_status, h.to_status, h.note, h.created_at
       FROM ticket_status_history h
       INNER JOIN tickets t ON t.id = h.ticket_id
       WHERE ${statusWhere}
       ORDER BY h.created_at DESC
       LIMIT 20`,
      [req.user.id]
    );
    for (const h of statusRes.rows) {
      items.push({
        id: `status:${h.id}`,
        kind: 'status_change',
        severity: h.to_status.includes('Resolved') || h.to_status === 'Closed' ? 'Info' : 'Medium',
        title: `${h.ticket_number} moved to ${h.to_status}`,
        message: h.note || `Status changed from ${h.from_status} to ${h.to_status}.`,
        affectedService: h.ticket_title,
        ticketId: h.ticket_id,
        ticketNumber: h.ticket_number,
        createdAt: h.created_at
      });
    }

    items.sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());
    const sliced = items.slice(0, 50);

    return res.status(200).json({
      success: true,
      notifications: sliced,
      total: sliced.length
    });
  })
);

// List broadcast advisories
router.get(
  '/incidents/broadcasts',
  requireAuth,
  asyncHandler(async (req, res) => {
    const rows = await query(
      `SELECT id, severity, title, message, affected_service, delivery_status, created_at
       FROM notifications
       WHERE channel = 'portal_banner'
       ORDER BY created_at DESC
       LIMIT 20`
    );
    return res.status(200).json({ success: true, broadcasts: rows.rows });
  })
);

const broadcastSchema = z.object({
  title: z.string().trim().min(4, 'Headline must be at least 4 characters.').max(200),
  message: z.string().trim().min(10, 'Advisory message must be at least 10 characters.').max(3000),
  severity: z.enum(['Info', 'Medium', 'High', 'Critical']).default('High'),
  affectedService: z.string().trim().max(150).optional()
});

router.post(
  '/incidents/broadcast',
  requireAuth,
  requireRole('admin'),
  validate(broadcastSchema),
  asyncHandler(async (req, res) => {
    const cleanTitle = redactText(req.body.title);
    const cleanMessage = redactText(req.body.message);
    const affectedService = req.body.affectedService || 'Global Infrastructure';
    const nowIso = new Date().toISOString();

    const alert = await withTransaction(async (client) => {
      const insertRes = await client.query(
        `INSERT INTO notifications (
           id, created_by_id, channel, severity, title, message, affected_service, delivery_status, metadata, created_at, updated_at
         ) VALUES ($1, $2, 'portal_banner', $3, $4, $5, $6, 'Stored', $7, $8, $8)
         RETURNING id, severity, title, message, affected_service, delivery_status, created_at`,
        [
          crypto.randomUUID(),
          req.user.id,
          req.body.severity,
          cleanTitle,
          cleanMessage,
          affectedService,
          JSON.stringify({ externalChannelsDelivered: false, note: 'Stored for portal display; Slack/Teams webhooks not configured in Phase 1.' }),
          nowIso
        ]
      );

      await recordAuditLog(
        {
          action: 'INCIDENT_BROADCAST_PUBLISHED',
          actorId: req.user.id,
          actorLabel: req.user.fullName,
          requestId: req.requestId,
          details: `Published ${req.body.severity} advisory: ${cleanTitle}`
        },
        client
      );
      return insertRes.rows[0];
    });

    return res.status(201).json({
      success: true,
      alert,
      note: 'Advisory stored and visible in the portal. External Slack/Teams webhook delivery is deferred to Phase 2.'
    });
  })
);

const runbookSchema = z.object({
  ticketId: z.string().uuid('Invalid ticketId.'),
  runbookAction: z.string().trim().min(1)
});

router.post(
  '/runbooks/execute',
  requireAuth,
  requireRole('agent', 'admin'),
  validate(runbookSchema),
  asyncHandler(async (req, res) => {
    const { ticketId, runbookAction } = req.body;
    const runbookDef = RUNBOOK_DEFINITIONS[runbookAction];
    if (!runbookDef) {
      throw new ValidationError(
        `Unknown or disallowed runbook action "${runbookAction}". Allowed: ${Object.keys(RUNBOOK_DEFINITIONS).join(', ')}`
      );
    }

    const result = await withTransaction(async (client) => {
      const tRes = await client.query('SELECT * FROM tickets WHERE id = $1 AND archived_at IS NULL', [ticketId]);
      if (tRes.rowCount === 0) throw new NotFoundError('Ticket not found.');
      const ticket = tRes.rows[0];

      if (RESOLVED_STATUSES.includes(ticket.status)) {
        throw new ConflictError(`Ticket ${ticket.ticket_number} is already resolved (${ticket.status}).`);
      }

      const executionSummary = `[SIMULATED] Runbook "${runbookDef.name}" recorded. Live endpoint automation is not enabled in Phase 1.`;
      const nowIso = new Date().toISOString();

      const execRes = await client.query(
        `INSERT INTO runbook_executions (
           id, ticket_id, executed_by_id, runbook_action, runbook_name,
           execution_mode, status, action_steps, output_summary, started_at, completed_at, created_at, updated_at
         ) VALUES ($1, $2, $3, $4, $5, 'simulated', 'Success', $6, $7, $8, $8, $8, $8)
         RETURNING *`,
        [
          crypto.randomUUID(),
          ticket.id,
          req.user.id,
          runbookAction,
          runbookDef.name,
          JSON.stringify(runbookDef.actionSteps),
          executionSummary,
          nowIso
        ]
      );

      await client.query(
        `UPDATE tickets
         SET status = 'Resolved (Autonomous)',
             runbook_status = 'Simulated Success',
             resolution_notes = $1,
             updated_at = $2
         WHERE id = $3`,
        [executionSummary, nowIso, ticket.id]
      );

      await updateSlaRecordOnStatusChange(client, ticket.id, ticket.status, 'Resolved (Autonomous)', {
        actorRole: req.user.role,
        note: executionSummary
      });

      await client.query(
        `INSERT INTO ticket_status_history (id, ticket_id, from_status, to_status, changed_by_id, note, created_at, updated_at)
         VALUES ($1, $2, $3, 'Resolved (Autonomous)', $4, $5, $6, $6)`,
        [crypto.randomUUID(), ticket.id, ticket.status, req.user.id, executionSummary, nowIso]
      );

      await recordAuditLog(
        {
          ticketId: ticket.id,
          ticketNumber: ticket.ticket_number,
          action: 'RUNBOOK_EXECUTED_SIMULATED',
          actorId: req.user.id,
          actorLabel: req.user.fullName,
          requestId: req.requestId,
          details: executionSummary
        },
        client
      );

      const execRow = execRes.rows[0];
      return { ...execRow, action_steps: parseJsonSafe(execRow.action_steps, []) };
    });

    const refreshed = await getTicketById(ticketId);
    return res.status(200).json({
      success: true,
      executionMode: 'simulated',
      message: `Simulated runbook "${runbookDef.name}" completed (no live endpoint command executed).`,
      runbook: runbookDef,
      execution: result,
      ticket: refreshed
    });
  })
);

const ticketIdParamSchema = z.object({ id: z.string().uuid('Invalid ticket ID.') });

function formatSlaDueTimestamp(value) {
  if (!value) return 'N/A';
  const d = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(d.getTime())) return 'N/A';
  const utcStr = `${d.toISOString().replace('T', ' ').slice(0, 16)} UTC`;
  const istParts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Kolkata',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false
  }).formatToParts(d);
  const part = (type) => istParts.find((p) => p.type === type)?.value || '';
  const hour = part('hour') === '24' ? '00' : part('hour');
  const istStr = `${part('year')}-${part('month')}-${part('day')} ${hour}:${part('minute')} IST`;
  return `${utcStr} (${istStr})`;
}

router.post(
  '/tickets/:id/generate-reply',
  requireAuth,
  requireRole('agent', 'admin'),
  validate(ticketIdParamSchema, 'params'),
  asyncHandler(async (req, res) => {
    const ticket = await getTicketById(req.params.id);
    if (!ticket || ticket.archived_at) throw new NotFoundError('Ticket not found.');

    const slaLabel = formatSlaDueTimestamp(ticket.sla_due_at);
    const replies = [
      {
        tone: 'Empathetic & De-escalating',
        badge: 'Template',
        content: `Hi there, I understand how disruptive "${ticket.title}" is to your work. We have logged ticket #${ticket.ticket_number} under ${ticket.assigned_team} and will keep you updated.`
      },
      {
        tone: 'Technical & Action-Oriented',
        badge: 'Template',
        content: `Hello, regarding #${ticket.ticket_number} (${ticket.category}): please share any exact error codes or timestamps you observed while our team investigates.`
      },
      {
        tone: 'Executive Status Update',
        badge: 'Template',
        content: `Ticket #${ticket.ticket_number} ("${ticket.title}") is currently "${ticket.status}" with priority "${ticket.priority}". Target resolution SLA: ${slaLabel}.`
      }
    ];

    return res.status(200).json({
      success: true,
      ticketId: ticket.id,
      source: 'template',
      replies
    });
  })
);

const auditLogsQuerySchema = z.object({
  ticketId: z.preprocess(
    (v) => (typeof v === 'string' && v.trim() === '' ? undefined : v),
    z.string().uuid('Invalid ticketId UUID.').optional()
  ),
  action: z.string().trim().min(1).max(120).optional(),
  limit: z.string().optional(),
  offset: z.string().optional()
});

router.get(
  '/audit-logs',
  requireAuth,
  requireRole('admin'),
  validate(auditLogsQuerySchema, 'query'),
  asyncHandler(async (req, res) => {
    const logs = await listAuditLogs({
      ticketId: req.query.ticketId || null,
      action: req.query.action || null,
      limit: req.query.limit,
      offset: req.query.offset
    });
    return res.status(200).json({ success: true, auditLogs: logs });
  })
);

module.exports = router;
