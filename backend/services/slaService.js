/**
 * SLA Lifecycle Service — Pure UTC calculations + DB helper operations (SQLite/PostgreSQL portable).
 * Persists lifecycle events into `sla_events` table.
 */
const crypto = require('crypto');
const { SLA_TARGETS_HOURS, RESOLVED_STATUSES } = require('../constants/itsm');

function getSlaTargetsMinutes(priority) {
  const target = SLA_TARGETS_HOURS[priority] || SLA_TARGETS_HOURS.Medium;
  return {
    responseTargetMin: Math.round(target.response * 60),
    resolutionTargetMin: Math.round(target.resolution * 60)
  };
}

function buildInitialSlaRecord(priority, startDate = new Date()) {
  const start = startDate instanceof Date ? startDate : new Date(startDate);
  const { responseTargetMin, resolutionTargetMin } = getSlaTargetsMinutes(priority);
  const startMs = start.getTime();
  return {
    priority,
    responseTargetMin,
    resolutionTargetMin,
    startedAt: start.toISOString(),
    responseDueAt: new Date(startMs + responseTargetMin * 60 * 1000).toISOString(),
    resolutionDueAt: new Date(startMs + resolutionTargetMin * 60 * 1000).toISOString(),
    firstRespondedAt: null,
    resolvedAt: null,
    pausedAt: null,
    pauseReason: null,
    totalPausedSeconds: 0,
    responseBreached: false,
    resolutionBreached: false
  };
}

function evaluateBreachFlags(slaRow, nowDate = new Date()) {
  const nowMs = nowDate.getTime();
  const isPaused = Boolean(slaRow.paused_at || slaRow.pausedAt);

  const responseDue = slaRow.response_due_at || slaRow.responseDueAt;
  const resolutionDue = slaRow.resolution_due_at || slaRow.resolutionDueAt;
  const firstResponded = slaRow.first_responded_at || slaRow.firstRespondedAt;
  const resolvedAt = slaRow.resolved_at || slaRow.resolvedAt;

  const responseDueMs = new Date(responseDue).getTime();
  const resolutionDueMs = new Date(resolutionDue).getTime();

  const responseBreached = firstResponded
    ? new Date(firstResponded).getTime() > responseDueMs
    : (!isPaused && nowMs > responseDueMs);

  const resolutionBreached = resolvedAt
    ? new Date(resolvedAt).getTime() > resolutionDueMs
    : (!isPaused && nowMs > resolutionDueMs);

  return { responseBreached, resolutionBreached };
}

function recalculateForPriorityChange(slaRow, newPriority, nowDate = new Date()) {
  const { responseTargetMin, resolutionTargetMin } = getSlaTargetsMinutes(newPriority);
  const startMs = new Date(slaRow.started_at).getTime();
  const pausedMs = Number(slaRow.total_paused_seconds || 0) * 1000;

  const responseDueAt = new Date(startMs + responseTargetMin * 60 * 1000 + pausedMs).toISOString();
  const resolutionDueAt = new Date(startMs + resolutionTargetMin * 60 * 1000 + pausedMs).toISOString();

  const updated = {
    ...slaRow,
    priority: newPriority,
    response_target_min: responseTargetMin,
    resolution_target_min: resolutionTargetMin,
    response_due_at: responseDueAt,
    resolution_due_at: resolutionDueAt
  };

  const { responseBreached, resolutionBreached } = evaluateBreachFlags(updated, nowDate);
  return {
    priority: newPriority,
    responseTargetMin,
    resolutionTargetMin,
    responseDueAt,
    resolutionDueAt,
    responseBreached,
    resolutionBreached
  };
}

function applyStatusTransition(slaRow, fromStatus, toStatus, { actorRole = 'agent', note = null, nowDate = new Date() } = {}) {
  const nowIso = nowDate.toISOString();
  const nowMs = nowDate.getTime();

  let firstRespondedAt = slaRow.first_responded_at;
  let resolvedAt = slaRow.resolved_at;
  let pausedAt = slaRow.paused_at;
  let pauseReason = slaRow.pause_reason;
  let totalPausedSeconds = Number(slaRow.total_paused_seconds || 0);
  let responseDueAt = new Date(slaRow.response_due_at).toISOString();
  let resolutionDueAt = new Date(slaRow.resolution_due_at).toISOString();

  if (!firstRespondedAt && (actorRole === 'agent' || actorRole === 'admin') && toStatus !== 'Open') {
    firstRespondedAt = nowIso;
  }

  if (pausedAt && toStatus !== 'Pending') {
    const pausedSeconds = Math.max(0, Math.round((nowMs - new Date(pausedAt).getTime()) / 1000));
    totalPausedSeconds += pausedSeconds;
    const extendMs = pausedSeconds * 1000;
    if (!firstRespondedAt) {
      responseDueAt = new Date(new Date(responseDueAt).getTime() + extendMs).toISOString();
    }
    resolutionDueAt = new Date(new Date(resolutionDueAt).getTime() + extendMs).toISOString();
    pausedAt = null;
    pauseReason = null;
  }

  if (!pausedAt && toStatus === 'Pending' && !RESOLVED_STATUSES.includes(fromStatus)) {
    pausedAt = nowIso;
    pauseReason = note || 'Waiting for requester or external dependency.';
  }

  if (RESOLVED_STATUSES.includes(toStatus) && !resolvedAt) {
    resolvedAt = nowIso;
  } else if (!RESOLVED_STATUSES.includes(toStatus) && resolvedAt) {
    resolvedAt = null;
  }

  const nextState = {
    ...slaRow,
    first_responded_at: firstRespondedAt,
    resolved_at: resolvedAt,
    paused_at: pausedAt,
    pause_reason: pauseReason,
    total_paused_seconds: totalPausedSeconds,
    response_due_at: responseDueAt,
    resolution_due_at: resolutionDueAt
  };

  const { responseBreached, resolutionBreached } = evaluateBreachFlags(nextState, nowDate);
  return {
    firstRespondedAt,
    resolvedAt,
    pausedAt,
    pauseReason,
    totalPausedSeconds,
    responseDueAt,
    resolutionDueAt,
    responseBreached,
    resolutionBreached
  };
}

async function recordSlaEvent(client, { slaRecordId, ticketId, eventType, details = null, metadata = {}, occurredAt = null }) {
  const ts = occurredAt || new Date().toISOString();
  await client.query(
    `INSERT INTO sla_events (id, sla_record_id, ticket_id, event_type, details, metadata, occurred_at, created_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $7)`,
    [crypto.randomUUID(), slaRecordId, ticketId, eventType, details, JSON.stringify(metadata), ts]
  );
}

async function createSlaRecord(client, ticketId, priority, startDate = new Date()) {
  const sla = buildInitialSlaRecord(priority, startDate);
  const slaId = crypto.randomUUID();
  const res = await client.query(
    `INSERT INTO sla_records (
       id, ticket_id, priority, response_target_min, resolution_target_min,
       started_at, response_due_at, resolution_due_at,
       response_breached, resolution_breached, created_at, updated_at
     ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, FALSE, FALSE, $6, $6)
     RETURNING *`,
    [
      slaId,
      ticketId,
      sla.priority,
      sla.responseTargetMin,
      sla.resolutionTargetMin,
      sla.startedAt,
      sla.responseDueAt,
      sla.resolutionDueAt
    ]
  );
  await recordSlaEvent(client, {
    slaRecordId: slaId,
    ticketId,
    eventType: 'created',
    details: `SLA started for priority ${priority} (${sla.responseTargetMin}m response / ${sla.resolutionTargetMin}m resolution).`,
    occurredAt: sla.startedAt
  });
  return res.rows[0];
}

async function updateSlaRecordOnPriorityChange(client, ticketId, newPriority) {
  const existing = await client.query('SELECT * FROM sla_records WHERE ticket_id = $1', [ticketId]);
  if (existing.rowCount === 0) return null;
  const prev = existing.rows[0];
  const recalc = recalculateForPriorityChange(prev, newPriority);
  const nowIso = new Date().toISOString();
  const res = await client.query(
    `UPDATE sla_records
     SET priority = $1,
         response_target_min = $2,
         resolution_target_min = $3,
         response_due_at = $4,
         resolution_due_at = $5,
         response_breached = $6,
         resolution_breached = $7,
         updated_at = $8
     WHERE ticket_id = $9
     RETURNING *`,
    [
      recalc.priority,
      recalc.responseTargetMin,
      recalc.resolutionTargetMin,
      recalc.responseDueAt,
      recalc.resolutionDueAt,
      recalc.responseBreached,
      recalc.resolutionBreached,
      nowIso,
      ticketId
    ]
  );
  await recordSlaEvent(client, {
    slaRecordId: prev.id,
    ticketId,
    eventType: 'priority_recalculated',
    details: `Priority changed ${prev.priority} -> ${newPriority}; new resolution due ${recalc.resolutionDueAt}.`,
    metadata: { fromPriority: prev.priority, toPriority: newPriority },
    occurredAt: nowIso
  });
  return res.rows[0];
}

async function updateSlaRecordOnStatusChange(client, ticketId, fromStatus, toStatus, opts = {}) {
  const existing = await client.query('SELECT * FROM sla_records WHERE ticket_id = $1', [ticketId]);
  if (existing.rowCount === 0) return null;
  const prev = existing.rows[0];
  const nowDate = opts.nowDate || new Date();
  const nowIso = nowDate.toISOString();
  const next = applyStatusTransition(prev, fromStatus, toStatus, { ...opts, nowDate });

  const res = await client.query(
    `UPDATE sla_records
     SET first_responded_at = $1,
         resolved_at = $2,
         paused_at = $3,
         pause_reason = $4,
         total_paused_seconds = $5,
         response_due_at = $6,
         resolution_due_at = $7,
         response_breached = $8,
         resolution_breached = $9,
         updated_at = $10
     WHERE ticket_id = $11
     RETURNING *`,
    [
      next.firstRespondedAt,
      next.resolvedAt,
      next.pausedAt,
      next.pauseReason,
      next.totalPausedSeconds,
      next.responseDueAt,
      next.resolutionDueAt,
      next.responseBreached,
      next.resolutionBreached,
      nowIso,
      ticketId
    ]
  );

  if (!prev.first_responded_at && next.firstRespondedAt) {
    await recordSlaEvent(client, {
      slaRecordId: prev.id,
      ticketId,
      eventType: 'first_response',
      details: `First response recorded on transition to ${toStatus}.`,
      occurredAt: next.firstRespondedAt
    });
  }
  if (!prev.paused_at && next.pausedAt) {
    await recordSlaEvent(client, {
      slaRecordId: prev.id,
      ticketId,
      eventType: 'paused',
      details: next.pauseReason || 'SLA paused while Pending.',
      occurredAt: next.pausedAt
    });
  }
  if (prev.paused_at && !next.pausedAt) {
    await recordSlaEvent(client, {
      slaRecordId: prev.id,
      ticketId,
      eventType: 'resumed',
      details: `SLA resumed leaving Pending; total paused ${next.totalPausedSeconds}s.`,
      occurredAt: nowIso
    });
  }
  if (!prev.resolved_at && next.resolvedAt) {
    await recordSlaEvent(client, {
      slaRecordId: prev.id,
      ticketId,
      eventType: 'resolved',
      details: `Ticket resolved (${toStatus}).`,
      occurredAt: next.resolvedAt
    });
  } else if (prev.resolved_at && !next.resolvedAt) {
    await recordSlaEvent(client, {
      slaRecordId: prev.id,
      ticketId,
      eventType: 'reopened',
      details: `Ticket reopened (${fromStatus} -> ${toStatus}).`,
      occurredAt: nowIso
    });
  }
  if (!prev.response_breached && next.responseBreached) {
    await recordSlaEvent(client, {
      slaRecordId: prev.id,
      ticketId,
      eventType: 'response_breached',
      details: 'Response SLA target exceeded.',
      occurredAt: nowIso
    });
  }
  if (!prev.resolution_breached && next.resolutionBreached) {
    await recordSlaEvent(client, {
      slaRecordId: prev.id,
      ticketId,
      eventType: 'resolution_breached',
      details: 'Resolution SLA target exceeded.',
      occurredAt: nowIso
    });
  }

  return res.rows[0];
}

async function markFirstResponseIfMissing(client, ticketId, actorRole, nowDate = new Date()) {
  if (actorRole !== 'agent' && actorRole !== 'admin') return null;
  const existing = await client.query('SELECT * FROM sla_records WHERE ticket_id = $1', [ticketId]);
  if (existing.rowCount === 0) return null;
  const row = existing.rows[0];
  if (row.first_responded_at) return row;

  const firstRespondedAt = nowDate.toISOString();
  const responseBreached = new Date(firstRespondedAt).getTime() > new Date(row.response_due_at).getTime();
  const res = await client.query(
    `UPDATE sla_records
     SET first_responded_at = $1, response_breached = $2, updated_at = $1
     WHERE ticket_id = $3
     RETURNING *`,
    [firstRespondedAt, responseBreached, ticketId]
  );
  await recordSlaEvent(client, {
    slaRecordId: row.id,
    ticketId,
    eventType: 'first_response',
    details: `First response recorded by ${actorRole}.`,
    occurredAt: firstRespondedAt
  });
  return res.rows[0];
}

module.exports = {
  getSlaTargetsMinutes,
  buildInitialSlaRecord,
  evaluateBreachFlags,
  recalculateForPriorityChange,
  applyStatusTransition,
  recordSlaEvent,
  createSlaRecord,
  updateSlaRecordOnPriorityChange,
  updateSlaRecordOnStatusChange,
  markFirstResponseIfMissing
};
