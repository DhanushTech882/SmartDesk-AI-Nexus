/**
 * Real Database-Backed Executive ITSM & SLA Analytics Service (SQLite/PostgreSQL portable).
 * Zero hardcoded compliance percentages, MTTR benchmarks, or fabricated labor figures.
 */
const { query } = require('../db/pool');

async function getAnalyticsSummary() {
  const [countsRes, sentimentRes, slaRowsRes, runbookRes] = await Promise.all([
    query(`
      SELECT
        COUNT(*) AS total_tickets,
        SUM(CASE WHEN status = 'Resolved (Autonomous)' THEN 1 ELSE 0 END) AS autonomous_resolutions,
        SUM(CASE WHEN status IN ('Open', 'Pending', 'In Progress') THEN 1 ELSE 0 END) AS active_backlog,
        SUM(CASE WHEN status IN ('Resolved', 'Resolved (Autonomous)', 'Closed') THEN 1 ELSE 0 END) AS resolved_total
      FROM tickets
      WHERE archived_at IS NULL
    `),
    query(`
      SELECT sentiment, COUNT(*) AS count
      FROM tickets
      WHERE archived_at IS NULL
      GROUP BY sentiment
    `),
    query(`
      SELECT
        s.started_at,
        s.response_due_at,
        s.resolution_due_at,
        s.first_responded_at,
        s.resolved_at,
        s.paused_at,
        s.total_paused_seconds,
        s.response_breached,
        s.resolution_breached
      FROM sla_records s
      INNER JOIN tickets t ON t.id = s.ticket_id
      WHERE t.archived_at IS NULL
    `),
    query(`
      SELECT
        runbook_action,
        COUNT(*) AS total_runs,
        SUM(CASE WHEN status = 'Success' THEN 1 ELSE 0 END) AS success_runs,
        MAX(execution_mode) AS execution_mode
      FROM runbook_executions
      GROUP BY runbook_action
      ORDER BY total_runs DESC
    `)
  ]);

  const rawCounts = countsRes.rows[0] || {};
  const total = Number(rawCounts.total_tickets || 0);
  const autonomousResolutions = Number(rawCounts.autonomous_resolutions || 0);
  const activeBacklog = Number(rawCounts.active_backlog || 0);
  const resolvedTotal = Number(rawCounts.resolved_total || 0);

  const sentMap = { Frustrated: 0, Neutral: 0, Positive: 0 };
  for (const row of sentimentRes.rows) {
    const c = Number(row.count || 0);
    if (row.sentiment === 'Frustrated' || row.sentiment === 'Angry') sentMap.Frustrated += c;
    else if (row.sentiment === 'Positive') sentMap.Positive += c;
    else sentMap.Neutral += c;
  }

  const sentimentPercentages = {
    Frustrated: total > 0 ? +((sentMap.Frustrated / total) * 100).toFixed(1) : 0,
    Neutral: total > 0 ? +((sentMap.Neutral / total) * 100).toFixed(1) : 0,
    Positive: total > 0 ? +((sentMap.Positive / total) * 100).toFixed(1) : 0
  };

  // Engine-agnostic UTC SLA, MTTR & FRT calculation
  const nowMs = Date.now();
  const slaRows = slaRowsRes.rows || [];
  let responseBreachedCount = 0;
  let resolutionBreachedCount = 0;
  let mttrSumMin = 0;
  let mttrCount = 0;
  let frtSumMin = 0;
  let frtCount = 0;

  for (const s of slaRows) {
    const isPaused = Boolean(s.paused_at);
    const respDueMs = s.response_due_at ? new Date(s.response_due_at).getTime() : NaN;
    const resDueMs = s.resolution_due_at ? new Date(s.resolution_due_at).getTime() : NaN;
    const startMs = s.started_at ? new Date(s.started_at).getTime() : NaN;
    const firstRespMs = s.first_responded_at ? new Date(s.first_responded_at).getTime() : NaN;
    const resolvedMs = s.resolved_at ? new Date(s.resolved_at).getTime() : NaN;
    const pausedSec = Number(s.total_paused_seconds || 0);

    const respBreached = Boolean(s.response_breached) ||
      (!isPaused && Number.isNaN(firstRespMs) && !Number.isNaN(respDueMs) && nowMs > respDueMs);
    const resBreached = Boolean(s.resolution_breached) ||
      (!isPaused && Number.isNaN(resolvedMs) && !Number.isNaN(resDueMs) && nowMs > resDueMs);

    if (respBreached) responseBreachedCount += 1;
    if (resBreached) resolutionBreachedCount += 1;

    if (!Number.isNaN(resolvedMs) && !Number.isNaN(startMs)) {
      const elapsedSec = Math.max(0, (resolvedMs - startMs) / 1000 - pausedSec);
      mttrSumMin += elapsedSec / 60;
      mttrCount += 1;
    }
    if (!Number.isNaN(firstRespMs) && !Number.isNaN(startMs)) {
      const frtSec = Math.max(0, (firstRespMs - startMs) / 1000);
      frtSumMin += frtSec / 60;
      frtCount += 1;
    }
  }

  const slaTotal = slaRows.length;
  const responseComplianceRate = slaTotal > 0
    ? +(((Math.max(0, slaTotal - responseBreachedCount)) / slaTotal) * 100).toFixed(1)
    : null;
  const resolutionComplianceRate = slaTotal > 0
    ? +(((Math.max(0, slaTotal - resolutionBreachedCount)) / slaTotal) * 100).toFixed(1)
    : null;

  return {
    total_tickets: total,
    autonomous_resolutions: autonomousResolutions,
    autonomous_rate_percent: total > 0 ? +((autonomousResolutions / total) * 100).toFixed(1) : 0,
    active_backlog: activeBacklog,
    resolved_total: resolvedTotal,
    mttr_minutes: mttrCount > 0 ? +(mttrSumMin / mttrCount).toFixed(1) : null,
    mttr_sample_count: mttrCount,
    avg_first_response_minutes: frtCount > 0 ? +(frtSumMin / frtCount).toFixed(1) : null,
    first_response_sample_count: frtCount,
    response_sla_compliance_rate: responseComplianceRate,
    resolution_sla_compliance_rate: resolutionComplianceRate,
    sla_compliance_rate: resolutionComplianceRate,
    sla_total_tracked: slaTotal,
    response_breached_count: responseBreachedCount,
    resolution_breached_count: resolutionBreachedCount,
    sentiment_breakdown: sentMap,
    sentiment_percentages: sentimentPercentages,
    runbook_stats: (runbookRes.rows || []).map((r) => {
      const totalRuns = Number(r.total_runs || 0);
      const successRuns = Number(r.success_runs || 0);
      return {
        runbook_action: r.runbook_action,
        total_runs: totalRuns,
        success_runs: successRuns,
        success_rate_percent: totalRuns > 0 ? +((successRuns / totalRuns) * 100).toFixed(1) : 0,
        execution_mode: r.execution_mode
      };
    }),
    generated_at_utc: new Date().toISOString()
  };
}

module.exports = { getAnalyticsSummary };
