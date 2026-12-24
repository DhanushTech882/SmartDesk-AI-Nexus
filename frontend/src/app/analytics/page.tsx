"use client";

import React, { useState, useEffect, useCallback } from "react";
import {
  BarChart3,
  Zap,
  Clock,
  ShieldCheck,
  Smile,
  Frown,
  Meh,
  AlertCircle,
  RefreshCw,
} from "lucide-react";
import { ProtectedRoute } from "@/components/auth/ProtectedRoute";
import { apiFetch } from "@/lib/api";

interface AnalyticsMetrics {
  total_tickets: number;
  autonomous_resolutions: number;
  autonomous_rate_percent: number;
  active_backlog: number;
  resolved_total: number;
  mttr_minutes: number | null;
  mttr_sample_count: number;
  avg_first_response_minutes: number | null;
  first_response_sample_count: number;
  response_sla_compliance_rate: number | null;
  resolution_sla_compliance_rate: number | null;
  sla_total_tracked: number;
  response_breached_count: number;
  resolution_breached_count: number;
  sentiment_breakdown: { Frustrated: number; Neutral: number; Positive: number };
  sentiment_percentages: { Frustrated: number; Neutral: number; Positive: number };
  runbook_stats: Array<{
    runbook_action: string;
    total_runs: number;
    success_runs: number;
    success_rate_percent: number;
    execution_mode: string;
  }>;
  generated_at_utc: string;
}

function AnalyticsDashboardContent() {
  const [metrics, setMetrics] = useState<AnalyticsMetrics | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const fetchAnalytics = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const data = await apiFetch<AnalyticsMetrics>("/api/analytics");
      setMetrics(data);
    } catch (err: any) {
      setError(err?.message || "Failed to load analytics metrics.");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    fetchAnalytics();
  }, [fetchAnalytics]);

  const frustratedPct = metrics?.sentiment_percentages?.Frustrated ?? 0;
  const neutralPct = metrics?.sentiment_percentages?.Neutral ?? 0;
  const positivePct = metrics?.sentiment_percentages?.Positive ?? 0;

  return (
    <div className="space-y-8 max-w-6xl mx-auto">
      <div className="flex flex-wrap items-center justify-between gap-4 border-b border-slate-200 pb-6">
        <div>
          <div className="inline-flex items-center gap-2 px-3 py-1 rounded-full bg-indigo-950 text-indigo-300 text-xs font-bold tracking-wide mb-2">
            <BarChart3 className="w-3.5 h-3.5 text-indigo-400" />
            <span>Executive ITSM Intelligence</span>
          </div>
          <h1 className="text-3xl md:text-4xl font-extrabold text-slate-900 tracking-tight">
            SLA Performance & Live Telemetry
          </h1>
          <p className="text-slate-600 text-xs md:text-sm mt-1 max-w-2xl">
            100% database-computed metrics from live database records (zero hardcoded benchmarks).
          </p>
        </div>

        <button
          onClick={fetchAnalytics}
          disabled={loading}
          className="px-4 py-2 rounded-xl bg-slate-900 hover:bg-slate-800 text-xs font-semibold text-white flex items-center gap-2 transition-all shadow-md"
        >
          <RefreshCw className={`w-4 h-4 ${loading ? "animate-spin" : ""}`} />
          <span>Refresh Telemetry</span>
        </button>
      </div>

      {error && (
        <div role="alert" className="p-4 rounded-xl bg-red-50 border border-red-200 text-red-700 text-xs flex items-center justify-between gap-3">
          <span className="flex items-center gap-2">
            <AlertCircle className="w-4 h-4 shrink-0" />
            {error}
          </span>
          <button
            onClick={fetchAnalytics}
            className="px-3 py-1 rounded bg-red-600 hover:bg-red-700 text-white font-semibold"
          >
            Retry
          </button>
        </div>
      )}

      {loading && !metrics ? (
        <div className="py-20 text-center text-slate-500 text-xs flex items-center justify-center gap-2">
          <RefreshCw className="w-5 h-5 animate-spin text-indigo-600" />
          <span>Calculating live metrics from database...</span>
        </div>
      ) : metrics ? (
        <>
          <div className="grid grid-cols-1 md:grid-cols-4 gap-5">
            <div className="p-5 bg-slate-900 border border-slate-800 rounded-2xl shadow-xl space-y-2">
              <div className="flex items-center justify-between text-slate-400">
                <span className="text-xs font-bold uppercase tracking-wider">Total Volume</span>
                <span className="text-[11px] bg-slate-800 px-2 py-0.5 rounded text-slate-300">
                  Active: {metrics.active_backlog}
                </span>
              </div>
              <div className="text-3xl font-extrabold text-white">{metrics.total_tickets}</div>
              <p className="text-[11px] text-slate-400">
                Resolved: {metrics.resolved_total}
              </p>
            </div>

            <div className="p-5 bg-gradient-to-br from-indigo-950 via-slate-900 to-slate-900 border border-indigo-700/60 rounded-2xl shadow-xl space-y-2">
              <div className="flex items-center justify-between text-indigo-300">
                <span className="text-xs font-bold uppercase tracking-wider">Runbook Rate</span>
                <Zap className="w-4 h-4 text-emerald-400" />
              </div>
              <div className="text-3xl font-extrabold text-white">
                {metrics.autonomous_rate_percent}%
              </div>
              <p className="text-[11px] text-slate-300">
                {metrics.autonomous_resolutions} marked Resolved (Autonomous)
              </p>
            </div>

            <div className="p-5 bg-slate-900 border border-slate-800 rounded-2xl shadow-xl space-y-2">
              <div className="flex items-center justify-between text-slate-400">
                <span className="text-xs font-bold uppercase tracking-wider">Avg MTTR</span>
                <Clock className="w-4 h-4 text-blue-400" />
              </div>
              <div className="text-3xl font-extrabold text-white">
                {metrics.mttr_minutes !== null ? (
                  <>
                    {metrics.mttr_minutes} <span className="text-sm font-normal text-slate-400">mins</span>
                  </>
                ) : (
                  <span className="text-lg text-slate-400">No data</span>
                )}
              </div>
              <p className="text-[11px] text-slate-400">
                Sample: {metrics.mttr_sample_count} resolved • FRT:{" "}
                {metrics.avg_first_response_minutes !== null
                  ? `${metrics.avg_first_response_minutes}m`
                  : "N/A"}
              </p>
            </div>

            <div className="p-5 bg-slate-900 border border-slate-800 rounded-2xl shadow-xl space-y-2">
              <div className="flex items-center justify-between text-slate-400">
                <span className="text-xs font-bold uppercase tracking-wider">SLA Adherence</span>
                <ShieldCheck className="w-4 h-4 text-emerald-400" />
              </div>
              <div className="text-3xl font-extrabold text-emerald-400">
                {metrics.resolution_sla_compliance_rate !== null
                  ? `${metrics.resolution_sla_compliance_rate}%`
                  : "N/A"}
              </div>
              <p className="text-[11px] text-slate-400">
                Response SLA:{" "}
                {metrics.response_sla_compliance_rate !== null
                  ? `${metrics.response_sla_compliance_rate}%`
                  : "N/A"}{" "}
                • Breached: {metrics.resolution_breached_count}/{metrics.sla_total_tracked}
              </p>
            </div>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-12 gap-6">
            <div className="md:col-span-7 bg-slate-900 border border-slate-800 rounded-2xl p-6 shadow-xl space-y-5">
              <div className="flex items-center justify-between border-b border-slate-800 pb-3">
                <h2 className="text-sm font-bold uppercase tracking-wider text-slate-200">
                  Transcript Sentiment Breakdown
                </h2>
                <span className="text-xs text-slate-400">Live counts & percentages</span>
              </div>

              <div className="grid grid-cols-3 gap-4 text-center">
                <div className="p-4 bg-red-950/40 border border-red-800/50 rounded-xl space-y-1">
                  <Frown className="w-6 h-6 text-red-400 mx-auto" />
                  <div className="text-2xl font-bold text-red-300">{frustratedPct}%</div>
                  <span className="text-xs font-semibold text-red-400">
                    Frustrated / Angry ({metrics.sentiment_breakdown.Frustrated})
                  </span>
                </div>

                <div className="p-4 bg-slate-950 border border-slate-800 rounded-xl space-y-1">
                  <Meh className="w-6 h-6 text-slate-400 mx-auto" />
                  <div className="text-2xl font-bold text-slate-200">{neutralPct}%</div>
                  <span className="text-xs font-semibold text-slate-400">
                    Neutral ({metrics.sentiment_breakdown.Neutral})
                  </span>
                </div>

                <div className="p-4 bg-emerald-950/40 border border-emerald-800/50 rounded-xl space-y-1">
                  <Smile className="w-6 h-6 text-emerald-400 mx-auto" />
                  <div className="text-2xl font-bold text-emerald-300">{positivePct}%</div>
                  <span className="text-xs font-semibold text-emerald-400">
                    Positive ({metrics.sentiment_breakdown.Positive})
                  </span>
                </div>
              </div>

              <div className="space-y-2">
                <div className="flex items-center justify-between text-xs text-slate-400">
                  <span>Distribution</span>
                  <span>{metrics.total_tickets} total tickets</span>
                </div>
                <div className="w-full bg-slate-800 h-2.5 rounded-full overflow-hidden flex">
                  <div className="bg-red-500 h-full" style={{ width: `${frustratedPct}%` }} />
                  <div className="bg-slate-400 h-full" style={{ width: `${neutralPct}%` }} />
                  <div className="bg-emerald-500 h-full" style={{ width: `${positivePct}%` }} />
                </div>
              </div>
            </div>

            <div className="md:col-span-5 bg-slate-900 border border-slate-800 rounded-2xl p-6 shadow-xl space-y-4">
              <div className="flex items-center justify-between border-b border-slate-800 pb-3">
                <h2 className="text-sm font-bold uppercase tracking-wider text-slate-200">
                  Runbook Executions
                </h2>
                <span className="text-[11px] text-amber-300 font-semibold">Phase 1: Simulated</span>
              </div>

              {metrics.runbook_stats.length === 0 ? (
                <div className="py-8 text-center text-xs text-slate-400">
                  No runbook executions recorded yet.
                </div>
              ) : (
                <div className="space-y-3">
                  {metrics.runbook_stats.map((rb) => (
                    <div
                      key={rb.runbook_action}
                      className="p-3 bg-slate-950 border border-slate-800 rounded-xl flex items-center justify-between"
                    >
                      <div className="text-xs space-y-0.5">
                        <p className="font-bold text-slate-200 font-mono">{rb.runbook_action}</p>
                        <p className="text-[11px] text-slate-400">
                          {rb.total_runs} runs • mode: {rb.execution_mode}
                        </p>
                      </div>
                      <span className="text-xs font-bold text-emerald-400 bg-emerald-950 px-2 py-0.5 rounded border border-emerald-800">
                        {rb.success_rate_percent}%
                      </span>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>
        </>
      ) : null}
    </div>
  );
}

export default function AnalyticsDashboard() {
  return (
    <ProtectedRoute allowedRoles={["admin"]}>
      <AnalyticsDashboardContent />
    </ProtectedRoute>
  );
}
