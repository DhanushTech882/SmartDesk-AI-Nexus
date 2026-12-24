/**
 * Ticket Repository — Parameterized, portable SQLite/PostgreSQL queries
 * enforcing ownership, SLA lifecycle events, and atomic transactions.
 */
const crypto = require('crypto');
const { query, withTransaction } = require('../pool');
const {
  createSlaRecord,
  updateSlaRecordOnPriorityChange,
  updateSlaRecordOnStatusChange,
  markFirstResponseIfMissing
} = require('../../services/slaService');
const { recordAuditLog } = require('./auditRepo');
const { redactText } = require('../../services/piiService');
const { defaultTeamForCategory, normalizeRunbook } = require('../../constants/itsm');
const { ValidationError } = require('../../utils/errors');

function parseJson(val, fallback) {
  if (val === null || val === undefined) return fallback;
  if (typeof val === 'object') return val;
  try {
    return JSON.parse(val);
  } catch {
    return fallback;
  }
}

function generateTicketNumber(now = new Date()) {
  const datePart = now.toISOString().slice(0, 10).replace(/-/g, '');
  const randPart = crypto.randomBytes(3).toString('hex').toUpperCase();
  return `SMD-${datePart}-${randPart}`;
}

function mapTicketRow(row) {
  if (!row) return null;
  const nowMs = Date.now();
  const isPaused = Boolean(row.sla_paused_at);
  const resDueMs = row.sla_due_at ? new Date(row.sla_due_at).getTime() : null;
  const respDueMs = row.sla_response_due_at ? new Date(row.sla_response_due_at).getTime() : null;
  const isResolved = ['Resolved', 'Resolved (Autonomous)', 'Closed'].includes(row.status);

  const liveResolutionBreached = Boolean(
    row.sla_resolution_breached || (!isPaused && !isResolved && resDueMs && nowMs > resDueMs)
  );
  const liveResponseBreached = Boolean(
    row.sla_response_breached || (!isPaused && !row.sla_first_responded_at && respDueMs && nowMs > respDueMs)
  );

  const words = parseJson(row.word_timestamps, []);

  return {
    id: row.id,
    ticket_id: row.id,
    ticket_number: row.ticket_number,
    requester_id: row.requester_id,
    requester_name: row.requester_name,
    requester_email: row.requester_email,
    requester_phone: row.requester_phone,
    employee_code: row.employee_code,
    transcript_id: row.transcript_id,
    incident_id: row.incident_id,
    title: row.title,
    description: row.description,
    category: row.category,
    priority: row.priority,
    status: row.status,
    assigned_team: row.assigned_team,
    assigned_agent_id: row.assigned_agent_id,
    assigned_agent_name: row.assigned_agent_name || null,
    sentiment: row.sentiment,
    customer_emotion: row.customer_emotion,
    summary: row.summary,
    suggested_resolution: row.suggested_resolution,
    resolution_notes: row.resolution_notes,
    can_auto_resolve: Boolean(row.can_auto_resolve),
    runbook_action: row.runbook_action,
    runbook_status: row.runbook_status,
    extraction_source: row.extraction_source,
    extraction_model: row.extraction_model,
    is_heuristic: Boolean(row.is_heuristic),
    sla_started_at: row.sla_started_at || null,
    sla_response_due_at: row.sla_response_due_at || null,
    sla_due_at: row.sla_due_at || null,
    sla_first_responded_at: row.sla_first_responded_at || null,
    sla_resolved_at: row.sla_resolved_at || null,
    resolved_at: row.sla_resolved_at || null,
    sla_paused_at: row.sla_paused_at || null,
    sla_pause_reason: row.sla_pause_reason || null,
    sla_response_breached: liveResponseBreached,
    sla_breached: liveResolutionBreached,
    sla_resolution_breached: liveResolutionBreached,
    sla_response_target_min: row.sla_response_target_min || null,
    sla_resolution_target_min: row.sla_resolution_target_min || null,
    archived_at: row.archived_at,
    created_at: row.created_at,
    updated_at: row.updated_at,
    ticket_date: row.created_at,
    file_name: row.file_name || null,
    raw_text: row.raw_text || null,
    transcript_status: row.transcript_status || null,
    audio_available: Boolean(row.storage_key),
    detailed_payload: row.transcript_id
      ? {
          duration: row.duration_seconds !== null && row.duration_seconds !== undefined ? Number(row.duration_seconds) : null,
          language: row.language || null,
          words: Array.isArray(words) ? words : [],
          audio_anonymized: Boolean(row.audio_anonymized)
        }
      : null
  };
}

const BASE_SELECT = `
  SELECT
    t.*,
    u_agent.full_name AS assigned_agent_name,
    s.started_at AS sla_started_at,
    s.response_due_at AS sla_response_due_at,
    s.resolution_due_at AS sla_due_at,
    s.first_responded_at AS sla_first_responded_at,
    s.resolved_at AS sla_resolved_at,
    s.paused_at AS sla_paused_at,
    s.pause_reason AS sla_pause_reason,
    s.response_breached AS sla_response_breached,
    s.resolution_breached AS sla_resolution_breached,
    s.response_target_min AS sla_response_target_min,
    s.resolution_target_min AS sla_resolution_target_min,
    tr.file_name,
    tr.raw_text,
    tr.status AS transcript_status,
    tr.duration_seconds,
    tr.language,
    tr.word_timestamps,
    tr.storage_key,
    tr.audio_anonymized
  FROM tickets t
  LEFT JOIN users u_agent ON u_agent.id = t.assigned_agent_id
  LEFT JOIN sla_records s ON s.ticket_id = t.id
  LEFT JOIN transcripts tr ON tr.id = t.transcript_id
`;

async function listTickets({ user, search, status, priority, category, includeArchived = false, limit = 100, offset = 0 }) {
  const clauses = [];
  const params = [];

  if (!includeArchived || user.role !== 'admin') {
    clauses.push('t.archived_at IS NULL');
  }

  // Server-side ownership enforcement: employees ONLY see their own tickets
  if (user.role === 'employee') {
    params.push(user.id);
    clauses.push(`t.requester_id = $${params.length}`);
  }

  if (status && status !== 'All') {
    params.push(status);
    clauses.push(`t.status = $${params.length}`);
  }
  if (priority && priority !== 'All') {
    params.push(priority);
    clauses.push(`t.priority = $${params.length}`);
  }
  if (category && category !== 'All') {
    params.push(category);
    clauses.push(`t.category = $${params.length}`);
  }
  if (search && String(search).trim()) {
    const q = `%${String(search).trim().toLowerCase()}%`;
    params.push(q);
    const idx = params.length;
    clauses.push(`(LOWER(t.ticket_number) LIKE $${idx} OR LOWER(t.title) LIKE $${idx} OR LOWER(t.description) LIKE $${idx} OR LOWER(COALESCE(t.category,'')) LIKE $${idx})`);
  }

  const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
  const countParams = params.slice();
  params.push(Math.min(Math.max(Number(limit) || 100, 1), 200));
  const limitIdx = params.length;
  params.push(Math.max(Number(offset) || 0, 0));
  const offsetIdx = params.length;

  const res = await query(
    `${BASE_SELECT} ${whereSql} ORDER BY t.created_at DESC LIMIT $${limitIdx} OFFSET $${offsetIdx}`,
    params
  );

  const countRes = await query(
    `SELECT COUNT(*) AS total FROM tickets t ${whereSql}`,
    countParams
  );

  return {
    tickets: res.rows.map(mapTicketRow),
    total: Number(countRes.rows[0]?.total || 0)
  };
}

async function getTicketById(ticketId) {
  const res = await query(`${BASE_SELECT} WHERE t.id = $1`, [ticketId]);
  return res.rowCount > 0 ? mapTicketRow(res.rows[0]) : null;
}

async function getTicketByIdempotencyKey(idempotencyKey) {
  if (!idempotencyKey) return null;
  const res = await query(`${BASE_SELECT} WHERE t.idempotency_key = $1`, [idempotencyKey]);
  return res.rowCount > 0 ? mapTicketRow(res.rows[0]) : null;
}

async function getTicketDetailsWithHistory(ticketId, { includeInternalComments = false } = {}) {
  const ticket = await getTicketById(ticketId);
  if (!ticket) return null;

  const [commentsRes, statusRes, assignRes, auditRes, runbookRes, slaEventsRes] = await Promise.all([
    query(
      `SELECT c.id, c.ticket_id, c.author_id, u.full_name AS author_name, r.name AS author_role,
              c.body, c.is_internal, c.created_at
       FROM ticket_comments c
       LEFT JOIN users u ON u.id = c.author_id
       LEFT JOIN roles r ON r.id = u.role_id
       WHERE c.ticket_id = $1 ${includeInternalComments ? '' : 'AND c.is_internal = FALSE'}
       ORDER BY c.created_at ASC`,
      [ticketId]
    ),
    query(
      `SELECT h.id, h.from_status, h.to_status, h.note, h.created_at, u.full_name AS changed_by_name
       FROM ticket_status_history h
       LEFT JOIN users u ON u.id = h.changed_by_id
       WHERE h.ticket_id = $1
       ORDER BY h.created_at ASC`,
      [ticketId]
    ),
    query(
      `SELECT a.id, a.assigned_team, a.assigned_user_id, u1.full_name AS assigned_user_name,
              a.assigned_by_id, u2.full_name AS assigned_by_name, a.reason, a.is_current, a.created_at
       FROM ticket_assignments a
       LEFT JOIN users u1 ON u1.id = a.assigned_user_id
       LEFT JOIN users u2 ON u2.id = a.assigned_by_id
       WHERE a.ticket_id = $1
       ORDER BY a.created_at DESC`,
      [ticketId]
    ),
    query(
      `SELECT id, action, actor_label, details, metadata, created_at
       FROM audit_logs
       WHERE ticket_id = $1 ${includeInternalComments ? '' : "AND action NOT IN ('INTERNAL_NOTE_ADDED', 'RUNBOOK_EXECUTED_SIMULATED')"}
       ORDER BY created_at DESC`,
      [ticketId]
    ),
    includeInternalComments
      ? query(
          `SELECT id, runbook_action, runbook_name, execution_mode, status, action_steps, output_summary, started_at, completed_at
           FROM runbook_executions
           WHERE ticket_id = $1
           ORDER BY created_at DESC`,
          [ticketId]
        )
      : Promise.resolve({ rows: [] }),
    query(
      `SELECT id, event_type, details, metadata, occurred_at
       FROM sla_events
       WHERE ticket_id = $1
       ORDER BY occurred_at ASC`,
      [ticketId]
    )
  ]);

  return {
    ticket,
    comments: commentsRes.rows.map((c) => ({ ...c, is_internal: Boolean(c.is_internal) })),
    statusHistory: statusRes.rows,
    assignments: assignRes.rows.map((a) => ({ ...a, is_current: Boolean(a.is_current) })),
    auditLogs: auditRes.rows.map((a) => ({ ...a, metadata: parseJson(a.metadata, {}) })),
    runbookExecutions: runbookRes.rows.map((r) => ({ ...r, action_steps: parseJson(r.action_steps, []) })),
    slaEvents: slaEventsRes.rows.map((e) => ({ ...e, metadata: parseJson(e.metadata, {}) }))
  };
}

async function createTicketTx(client, payload) {
  const {
    id = crypto.randomUUID(),
    requesterId = null,
    requesterName = null,
    requesterEmail = null,
    requesterPhone = null,
    employeeCode = null,
    transcriptId = null,
    title,
    description,
    category,
    priority = 'Medium',
    status = 'Open',
    assignedTeam = null,
    sentiment = 'Neutral',
    customerEmotion = 'Calm',
    summary = null,
    suggestedResolution = null,
    canAutoResolve = false,
    runbookAction = 'none',
    extractionSource = 'manual',
    extractionModel = null,
    isHeuristic = false,
    idempotencyKey = null,
    actorId = null,
    actorLabel = 'System',
    requestId = null,
    auditAction = 'TICKET_CREATED'
  } = payload;

  const nowIso = new Date().toISOString();
  const ticketNumber = generateTicketNumber();
  const resolvedTeam = assignedTeam || defaultTeamForCategory(category);
  const cleanTitle = redactText(title);
  const cleanDescription = redactText(description);
  const cleanSummary = summary ? redactText(summary) : cleanTitle;
  const cleanResolution = suggestedResolution ? redactText(suggestedResolution) : '1. Review ticket details.\n2. Investigate root cause.\n3. Follow up with requester.';

  const res = await client.query(
    `INSERT INTO tickets (
       id, ticket_number, requester_id, requester_name, requester_email, requester_phone,
       employee_code, transcript_id, title, description, category, priority, status,
       assigned_team, sentiment, customer_emotion, summary, suggested_resolution,
       can_auto_resolve, runbook_action, runbook_status, extraction_source,
       extraction_model, is_heuristic, idempotency_key, created_at, updated_at
     ) VALUES (
       $1, $2, $3, $4, $5, $6,
       $7, $8, $9, $10, $11, $12, $13,
       $14, $15, $16, $17, $18,
       $19, $20, 'Ready', $21,
       $22, $23, $24, $25, $25
     )
     RETURNING *`,
    [
      id,
      ticketNumber,
      requesterId,
      requesterName,
      requesterEmail,
      requesterPhone,
      employeeCode,
      transcriptId,
      cleanTitle,
      cleanDescription,
      category,
      priority,
      status,
      resolvedTeam,
      sentiment,
      customerEmotion,
      cleanSummary,
      cleanResolution,
      Boolean(canAutoResolve),
      normalizeRunbook(runbookAction),
      extractionSource,
      extractionModel,
      Boolean(isHeuristic),
      idempotencyKey,
      nowIso
    ]
  );

  const ticket = res.rows[0];
  const sla = await createSlaRecord(client, ticket.id, priority, ticket.created_at);

  await client.query(
    `INSERT INTO ticket_status_history (id, ticket_id, from_status, to_status, changed_by_id, note, created_at, updated_at)
     VALUES ($1, $2, NULL, $3, $4, $5, $6, $6)`,
    [crypto.randomUUID(), ticket.id, status, actorId, `Ticket created via ${extractionSource}.`, nowIso]
  );

  await client.query(
    `INSERT INTO ticket_assignments (id, ticket_id, assigned_team, assigned_by_id, reason, is_current, created_at, updated_at)
     VALUES ($1, $2, $3, $4, 'Initial routing', TRUE, $5, $5)`,
    [crypto.randomUUID(), ticket.id, resolvedTeam, actorId, nowIso]
  );

  await recordAuditLog(
    {
      ticketId: ticket.id,
      ticketNumber: ticket.ticket_number,
      action: auditAction,
      actorId,
      actorLabel,
      requestId,
      details: `Category: ${category}, Priority: ${priority}, Source: ${extractionSource}`
    },
    client
  );

  return { ticket, sla };
}

async function createTicket(payload) {
  const { ticket } = await withTransaction((client) => createTicketTx(client, payload));
  return getTicketById(ticket.id);
}

async function updateTicketWithLifecycle(ticketId, updates, { actor, requestId = null, statusNote = null }) {
  return withTransaction(async (client) => {
    const existingRes = await client.query('SELECT * FROM tickets WHERE id = $1 AND archived_at IS NULL', [ticketId]);
    if (existingRes.rowCount === 0) return null;
    const current = existingRes.rows[0];

    const sets = [];
    const params = [];
    const changedFields = [];

    if (updates.title !== undefined) {
      params.push(redactText(updates.title));
      sets.push(`title = $${params.length}`);
      changedFields.push('title');
    }
    if (updates.description !== undefined) {
      params.push(redactText(updates.description));
      sets.push(`description = $${params.length}`);
      changedFields.push('description');
    }
    if (updates.category !== undefined) {
      params.push(updates.category);
      sets.push(`category = $${params.length}`);
      changedFields.push('category');
    }
    if (updates.priority !== undefined) {
      params.push(updates.priority);
      sets.push(`priority = $${params.length}`);
      changedFields.push('priority');
    }
    if (updates.status !== undefined) {
      params.push(updates.status);
      sets.push(`status = $${params.length}`);
      changedFields.push('status');
    }
    if (updates.assigned_team !== undefined) {
      params.push(updates.assigned_team);
      sets.push(`assigned_team = $${params.length}`);
      changedFields.push('assigned_team');
    }
    if (updates.resolution_notes !== undefined) {
      params.push(updates.resolution_notes ? redactText(updates.resolution_notes) : null);
      sets.push(`resolution_notes = $${params.length}`);
      changedFields.push('resolution_notes');
    }

    const nowIso = new Date().toISOString();
    if (sets.length > 0) {
      params.push(nowIso);
      sets.push(`updated_at = $${params.length}`);
      params.push(ticketId);
      await client.query(`UPDATE tickets SET ${sets.join(', ')} WHERE id = $${params.length}`, params);
    }

    if (updates.priority && updates.priority !== current.priority) {
      await updateSlaRecordOnPriorityChange(client, ticketId, updates.priority);
    }

    if (updates.status && updates.status !== current.status) {
      await updateSlaRecordOnStatusChange(client, ticketId, current.status, updates.status, {
        actorRole: actor.role,
        note: statusNote
      });
      await client.query(
        `INSERT INTO ticket_status_history (id, ticket_id, from_status, to_status, changed_by_id, note, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $7)`,
        [crypto.randomUUID(), ticketId, current.status, updates.status, actor.id, statusNote ? redactText(statusNote) : null, nowIso]
      );
    }

    await recordAuditLog(
      {
        ticketId,
        ticketNumber: current.ticket_number,
        action: 'TICKET_UPDATED',
        actorId: actor.id,
        actorLabel: actor.fullName,
        requestId,
        details: `Updated fields: ${changedFields.join(', ') || 'none'}${updates.status && updates.status !== current.status ? ` (status: ${current.status} -> ${updates.status})` : ''}`
      },
      client
    );

    const refreshed = await client.query(`${BASE_SELECT} WHERE t.id = $1`, [ticketId]);
    return mapTicketRow(refreshed.rows[0]);
  });
}

async function addTicketComment(ticketId, { author, body, isInternal = false, requestId = null }) {
  return withTransaction(async (client) => {
    const tRes = await client.query('SELECT id, ticket_number FROM tickets WHERE id = $1 AND archived_at IS NULL', [ticketId]);
    if (tRes.rowCount === 0) return null;
    const ticket = tRes.rows[0];
    const nowIso = new Date().toISOString();

    const effectiveInternal = Boolean(isInternal && author.role !== 'employee');
    const cRes = await client.query(
      `INSERT INTO ticket_comments (id, ticket_id, author_id, body, is_internal, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, $6)
       RETURNING id, ticket_id, author_id, body, is_internal, created_at`,
      [crypto.randomUUID(), ticketId, author.id, redactText(body), effectiveInternal, nowIso]
    );

    if (!effectiveInternal) {
      await markFirstResponseIfMissing(client, ticketId, author.role);
    }

    await recordAuditLog(
      {
        ticketId,
        ticketNumber: ticket.ticket_number,
        action: effectiveInternal ? 'INTERNAL_NOTE_ADDED' : 'COMMENT_ADDED',
        actorId: author.id,
        actorLabel: author.fullName,
        requestId,
        details: effectiveInternal ? 'Added internal agent note.' : 'Added comment to ticket.'
      },
      client
    );

    return {
      ...cRes.rows[0],
      is_internal: Boolean(cRes.rows[0].is_internal),
      author_name: author.fullName,
      author_role: author.role
    };
  });
}

async function assignTicket(ticketId, { assignedTeam, assignedUserId = null, reason = null, actor, requestId = null }) {
  return withTransaction(async (client) => {
    const tRes = await client.query('SELECT id, ticket_number, assigned_team FROM tickets WHERE id = $1 AND archived_at IS NULL', [ticketId]);
    if (tRes.rowCount === 0) return null;
    const ticket = tRes.rows[0];
    const team = assignedTeam || ticket.assigned_team;
    const nowIso = new Date().toISOString();

    if (assignedUserId) {
      const targetUser = await client.query(
        `SELECT u.id, u.is_active, r.name AS role_name
         FROM users u
         INNER JOIN roles r ON r.id = u.role_id
         WHERE u.id = $1`,
        [assignedUserId]
      );
      if (targetUser.rowCount === 0) {
        throw new ValidationError('Assigned user was not found.');
      }
      const target = targetUser.rows[0];
      if (!Boolean(target.is_active) || (target.role_name !== 'agent' && target.role_name !== 'admin')) {
        throw new ValidationError('Tickets can only be assigned to an active agent or admin account.');
      }
    }

    await client.query('UPDATE ticket_assignments SET is_current = FALSE, updated_at = $1 WHERE ticket_id = $2 AND is_current = TRUE', [nowIso, ticketId]);
    await client.query(
      `INSERT INTO ticket_assignments (id, ticket_id, assigned_team, assigned_user_id, assigned_by_id, reason, is_current, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, TRUE, $7, $7)`,
      [crypto.randomUUID(), ticketId, team, assignedUserId, actor.id, reason ? redactText(reason) : null, nowIso]
    );
    await client.query(
      'UPDATE tickets SET assigned_team = $1, assigned_agent_id = $2, updated_at = $3 WHERE id = $4',
      [team, assignedUserId, nowIso, ticketId]
    );
    await markFirstResponseIfMissing(client, ticketId, actor.role);

    await recordAuditLog(
      {
        ticketId,
        ticketNumber: ticket.ticket_number,
        action: 'TICKET_ASSIGNED',
        actorId: actor.id,
        actorLabel: actor.fullName,
        requestId,
        details: `Assigned to team "${team}"${assignedUserId ? ` (agent ${assignedUserId})` : ''}.`
      },
      client
    );

    const refreshed = await client.query(`${BASE_SELECT} WHERE t.id = $1`, [ticketId]);
    return mapTicketRow(refreshed.rows[0]);
  });
}

async function archiveTicket(ticketId, { actor, hardDelete = false, requestId = null }) {
  return withTransaction(async (client) => {
    const tRes = await client.query('SELECT id, ticket_number FROM tickets WHERE id = $1', [ticketId]);
    if (tRes.rowCount === 0) return null;
    const ticket = tRes.rows[0];

    if (hardDelete) {
      await recordAuditLog(
        {
          ticketId: null,
          ticketNumber: ticket.ticket_number,
          action: 'TICKET_DELETED_PERMANENT',
          actorId: actor.id,
          actorLabel: actor.fullName,
          requestId,
          details: `Ticket ${ticket.ticket_number} permanently deleted.`
        },
        client
      );
      await client.query('DELETE FROM tickets WHERE id = $1', [ticketId]);
      return { id: ticketId, ticket_number: ticket.ticket_number, mode: 'deleted' };
    }

    const nowIso = new Date().toISOString();
    await client.query('UPDATE tickets SET archived_at = $1, updated_at = $1 WHERE id = $2', [nowIso, ticketId]);
    await recordAuditLog(
      {
        ticketId,
        ticketNumber: ticket.ticket_number,
        action: 'TICKET_ARCHIVED',
        actorId: actor.id,
        actorLabel: actor.fullName,
        requestId,
        details: `Ticket ${ticket.ticket_number} soft-archived.`
      },
      client
    );
    return { id: ticketId, ticket_number: ticket.ticket_number, mode: 'archived' };
  });
}

module.exports = {
  generateTicketNumber,
  mapTicketRow,
  listTickets,
  getTicketById,
  getTicketByIdempotencyKey,
  getTicketDetailsWithHistory,
  createTicketTx,
  createTicket,
  updateTicketWithLifecycle,
  addTicketComment,
  assignTicket,
  archiveTicket
};
