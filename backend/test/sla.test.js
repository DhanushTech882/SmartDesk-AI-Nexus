const test = require('node:test');
const assert = require('node:assert/strict');
const {
  getSlaTargetsMinutes,
  buildInitialSlaRecord,
  evaluateBreachFlags,
  recalculateForPriorityChange,
  applyStatusTransition
} = require('../services/slaService');

test('SLA Lifecycle — Targets, Pause/Resume, Recalculation & Breach', async (t) => {
  await t.test('priority targets match Phase 1 spec (Critical 2h, High 4h, Medium/Low 12h)', () => {
    assert.equal(getSlaTargetsMinutes('Critical').resolutionTargetMin, 120);
    assert.equal(getSlaTargetsMinutes('High').resolutionTargetMin, 240);
    assert.equal(getSlaTargetsMinutes('Medium').resolutionTargetMin, 720);
    assert.equal(getSlaTargetsMinutes('Low').resolutionTargetMin, 720);
  });

  await t.test('initial SLA record stores UTC ISO timestamps', () => {
    const start = new Date('2026-12-01T10:00:00.000Z');
    const sla = buildInitialSlaRecord('High', start);
    assert.equal(sla.startedAt, '2026-12-01T10:00:00.000Z');
    assert.equal(sla.responseDueAt, '2026-12-01T11:00:00.000Z');
    assert.equal(sla.resolutionDueAt, '2026-12-01T14:00:00.000Z');
  });

  await t.test('recalculates SLA when priority changes', () => {
    const start = new Date('2026-12-01T10:00:00.000Z');
    const row = {
      started_at: start.toISOString(),
      response_due_at: '2026-12-01T14:00:00.000Z',
      resolution_due_at: '2026-12-01T22:00:00.000Z',
      total_paused_seconds: 0
    };
    const updated = recalculateForPriorityChange(row, 'Critical', new Date('2026-12-01T10:30:00.000Z'));
    assert.equal(updated.resolutionDueAt, '2026-12-01T12:00:00.000Z');
    assert.equal(updated.resolutionBreached, false);
  });

  await t.test('pauses on Pending and extends due time on resume', () => {
    const row = {
      started_at: '2026-12-01T10:00:00.000Z',
      response_due_at: '2026-12-01T11:00:00.000Z',
      resolution_due_at: '2026-12-01T14:00:00.000Z',
      first_responded_at: '2026-12-01T10:15:00.000Z',
      resolved_at: null,
      paused_at: null,
      pause_reason: null,
      total_paused_seconds: 0
    };

    const paused = applyStatusTransition(row, 'In Progress', 'Pending', {
      actorRole: 'agent',
      note: 'Waiting for user logs',
      nowDate: new Date('2026-12-01T11:00:00.000Z')
    });
    assert.equal(paused.pausedAt, '2026-12-01T11:00:00.000Z');

    const resumed = applyStatusTransition(
      {
        ...row,
        paused_at: paused.pausedAt,
        pause_reason: paused.pauseReason,
        total_paused_seconds: paused.totalPausedSeconds
      },
      'Pending',
      'In Progress',
      {
        actorRole: 'agent',
        nowDate: new Date('2026-12-01T11:30:00.000Z')
      }
    );
    assert.equal(resumed.pausedAt, null);
    assert.equal(resumed.totalPausedSeconds, 1800);
    assert.equal(resumed.resolutionDueAt, '2026-12-01T14:30:00.000Z');
  });

  await t.test('detects response and resolution SLA breaches accurately', () => {
    const flags = evaluateBreachFlags(
      {
        response_due_at: '2026-12-01T11:00:00.000Z',
        resolution_due_at: '2026-12-01T14:00:00.000Z',
        first_responded_at: '2026-12-01T11:05:00.000Z',
        resolved_at: '2026-12-01T13:55:00.000Z',
        paused_at: null
      },
      new Date('2026-12-01T15:00:00.000Z')
    );
    assert.equal(flags.responseBreached, true);
    assert.equal(flags.resolutionBreached, false);
  });
});
