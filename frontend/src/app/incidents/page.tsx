"use client";

import React, { useState, useEffect, useCallback } from "react";
import Link from "next/link";
import {
  Radio,
  ShieldAlert,
  Users,
  Bell,
  RefreshCw,
  CheckCircle2,
  ArrowRight,
  Send,
  AlertCircle,
} from "lucide-react";
import { ProtectedRoute } from "@/components/auth/ProtectedRoute";
import { useAuth } from "@/context/AuthContext";
import { apiFetch } from "@/lib/api";
import { formatLocalDateTime } from "@/lib/constants";

interface Cluster {
  id: string;
  category: string;
  window_minutes: number;
  ticket_count: number;
  severity: string;
  primary_symptom: string;
  tickets: Array<{ id: string; number: string; title: string; priority: string }>;
  suggested_action: string;
}

interface Broadcast {
  id: string;
  severity: string;
  title: string;
  message: string;
  affected_service: string;
  delivery_status: string;
  created_at: string;
}

function IncidentsRadarContent() {
  const { user } = useAuth();
  const [windowMinutes, setWindowMinutes] = useState(60);
  const [clusters, setClusters] = useState<Cluster[]>([]);
  const [broadcasts, setBroadcasts] = useState<Broadcast[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [outagesDetected, setOutagesDetected] = useState(0);

  const [broadcastTitle, setBroadcastTitle] = useState("");
  const [broadcastMessage, setBroadcastMessage] = useState("");
  const [broadcastSeverity, setBroadcastSeverity] = useState<"Info" | "Medium" | "High" | "Critical">("High");
  const [broadcastStatus, setBroadcastStatus] = useState<"idle" | "sending" | "sent">("idle");
  const [broadcastError, setBroadcastError] = useState<string | null>(null);

  const fetchClusters = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [clusterData, bData] = await Promise.all([
        apiFetch<{ clusters: Cluster[]; outages_detected: number }>(
          `/api/incidents/clusters?windowMinutes=${windowMinutes}`
        ),
        apiFetch<{ broadcasts: Broadcast[] }>("/api/incidents/broadcasts"),
      ]);
      setClusters(clusterData.clusters || []);
      setOutagesDetected(clusterData.outages_detected || 0);
      setBroadcasts(bData.broadcasts || []);
    } catch (err: any) {
      setError(err?.message || "Failed to load incident clusters.");
    } finally {
      setLoading(false);
    }
  }, [windowMinutes]);

  useEffect(() => {
    fetchClusters();
  }, [fetchClusters]);

  const handleBroadcast = async (e: React.FormEvent) => {
    e.preventDefault();
    setBroadcastError(null);

    if (broadcastTitle.trim().length < 4) {
      setBroadcastError("Headline must be at least 4 characters.");
      return;
    }
    if (broadcastMessage.trim().length < 10) {
      setBroadcastError("Advisory message must be at least 10 characters.");
      return;
    }

    setBroadcastStatus("sending");
    try {
      await apiFetch("/api/incidents/broadcast", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          title: broadcastTitle.trim(),
          message: broadcastMessage.trim(),
          severity: broadcastSeverity,
        }),
      });
      setBroadcastStatus("sent");
      setBroadcastTitle("");
      setBroadcastMessage("");
      fetchClusters();
      setTimeout(() => setBroadcastStatus("idle"), 2500);
    } catch (err: any) {
      setBroadcastStatus("idle");
      setBroadcastError(err?.message || "Failed to publish advisory.");
    }
  };

  return (
    <div className="space-y-8 max-w-6xl mx-auto">
      <div className="flex flex-wrap items-center justify-between gap-4 border-b border-slate-200 pb-6">
        <div>
          <div className="inline-flex items-center gap-2 px-3 py-1 rounded-full bg-red-950 text-red-300 text-xs font-bold tracking-wide mb-2">
            <Radio className="w-3.5 h-3.5 text-red-400 animate-pulse" />
            <span>Time-Window Outage Radar</span>
          </div>
          <h1 className="text-3xl md:text-4xl font-extrabold text-slate-900 tracking-tight">
            Incident Clustering & Advisories
          </h1>
          <p className="text-slate-600 text-xs md:text-sm mt-1 max-w-2xl">
            Groups active unresolved tickets within a sliding UTC time window by category and priority.
          </p>
        </div>

        <div className="flex items-center gap-2">
          <select
            value={windowMinutes}
            onChange={(e) => setWindowMinutes(Number(e.target.value))}
            className="px-3 py-2 rounded-xl bg-white border border-slate-300 text-xs font-semibold text-slate-800"
          >
            <option value={30}>Last 30 mins</option>
            <option value={60}>Last 60 mins</option>
            <option value={240}>Last 4 hours</option>
            <option value={1440}>Last 24 hours</option>
          </select>
          <button
            onClick={fetchClusters}
            disabled={loading}
            className="px-4 py-2 rounded-xl bg-slate-900 hover:bg-slate-800 text-xs font-semibold text-white flex items-center gap-2 transition-all shadow-md"
          >
            <RefreshCw className={`w-4 h-4 ${loading ? "animate-spin" : ""}`} />
            <span>Scan</span>
          </button>
        </div>
      </div>

      {error && (
        <div role="alert" className="p-4 rounded-xl bg-red-50 border border-red-200 text-red-700 text-xs flex items-center justify-between">
          <span className="flex items-center gap-2">
            <AlertCircle className="w-4 h-4" />
            {error}
          </span>
          <button onClick={fetchClusters} className="px-3 py-1 rounded bg-red-600 text-white font-semibold">
            Retry
          </button>
        </div>
      )}

      {outagesDetected > 0 ? (
        <div className="p-5 rounded-2xl bg-gradient-to-r from-red-950 via-slate-900 to-amber-950 border border-red-700/60 flex flex-wrap items-center justify-between gap-4 shadow-xl">
          <div className="flex items-center gap-4">
            <div className="p-3 bg-red-900/60 rounded-xl text-red-300 border border-red-700">
              <ShieldAlert className="w-7 h-7" />
            </div>
            <div>
              <h3 className="text-base font-bold text-white">
                Elevated Ticket Volume Detected ({outagesDetected} Service Area{outagesDetected > 1 ? "s" : ""})
              </h3>
              <p className="text-xs text-red-200 mt-0.5">
                Detected inside the last {windowMinutes}-minute sliding window.
              </p>
            </div>
          </div>
          {user?.role === "admin" && (
            <a
              href="#broadcast-section"
              className="px-4 py-2 rounded-xl bg-red-600 hover:bg-red-500 text-white text-xs font-bold shadow-lg"
            >
              Publish Portal Advisory
            </a>
          )}
        </div>
      ) : (
        !loading && (
          <div className="p-4 rounded-xl bg-emerald-950/90 border border-emerald-800 flex items-center gap-3 text-emerald-200 text-xs font-medium">
            <CheckCircle2 className="w-5 h-5 text-emerald-400" />
            <span>No outage clusters detected in the last {windowMinutes} minutes.</span>
          </div>
        )
      )}

      {loading ? (
        <div className="py-16 text-center text-xs text-slate-500 flex items-center justify-center gap-2">
          <RefreshCw className="w-5 h-5 animate-spin text-indigo-600" />
          <span>Scanning active ticket clusters...</span>
        </div>
      ) : clusters.length === 0 ? (
        <div className="py-12 text-center text-xs text-slate-500 bg-white border border-slate-200 rounded-2xl">
          No active unresolved tickets found in the last {windowMinutes} minutes.
        </div>
      ) : (
        <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-6">
          {clusters.map((cluster) => {
            const isCritical = cluster.severity.includes("Critical");
            const isWarning = cluster.severity.includes("Warning");
            return (
              <div
                key={cluster.id}
                className={`p-6 rounded-2xl bg-slate-900 border shadow-xl flex flex-col justify-between ${
                  isCritical ? "border-red-600" : isWarning ? "border-amber-600" : "border-slate-800"
                }`}
              >
                <div className="space-y-3">
                  <div className="flex items-center justify-between">
                    <span className="text-xs font-bold uppercase tracking-wider text-slate-400">
                      {cluster.category}
                    </span>
                    <span
                      className={`text-[10px] font-bold px-2 py-0.5 rounded-full ${
                        isCritical
                          ? "bg-red-950 text-red-400 border border-red-800"
                          : isWarning
                          ? "bg-amber-950 text-amber-400 border border-amber-800"
                          : "bg-emerald-950 text-emerald-400 border border-emerald-800"
                      }`}
                    >
                      {cluster.severity}
                    </span>
                  </div>

                  <h3 className="text-base font-extrabold text-white leading-snug">
                    {cluster.primary_symptom}
                  </h3>

                  <div className="flex items-center gap-3 text-xs text-slate-400">
                    <span className="flex items-center gap-1 font-semibold text-slate-200">
                      <Users className="w-3.5 h-3.5 text-indigo-400" />
                      {cluster.ticket_count} ticket{cluster.ticket_count === 1 ? "" : "s"}
                    </span>
                    <span>•</span>
                    <span>{cluster.window_minutes}m window</span>
                  </div>

                  <div className="space-y-1 pt-2 border-t border-slate-800">
                    {cluster.tickets.map((t) => (
                      <div
                        key={t.id}
                        className="flex items-center justify-between text-[11px] bg-slate-950 px-2.5 py-1.5 rounded-lg border border-slate-800 text-slate-300"
                      >
                        <span className="font-mono text-indigo-400 font-bold">{t.number}</span>
                        <span className="truncate max-w-[140px]">{t.title}</span>
                      </div>
                    ))}
                  </div>
                </div>

                <div className="mt-5 pt-3 border-t border-slate-800">
                  <p className="text-[11px] text-slate-400 leading-relaxed mb-3">
                    {cluster.suggested_action}
                  </p>
                  <Link
                    href="/console"
                    className="w-full py-2 rounded-xl bg-slate-800 hover:bg-slate-700 text-white text-xs font-semibold flex items-center justify-center gap-2 border border-slate-700"
                  >
                    <span>Triage in Console</span>
                    <ArrowRight className="w-3.5 h-3.5" />
                  </Link>
                </div>
              </div>
            );
          })}
        </div>
      )}

      {/* Broadcast History */}
      {broadcasts.length > 0 && (
        <div className="bg-white border border-slate-200 rounded-2xl p-6 space-y-3">
          <h2 className="text-sm font-bold text-slate-900">Recent Portal Advisories</h2>
          <div className="space-y-2">
            {broadcasts.map((b) => (
              <div key={b.id} className="p-3 rounded-xl bg-slate-50 border border-slate-200 flex flex-wrap items-start justify-between gap-2 text-xs">
                <div>
                  <span className="font-bold text-slate-900">[{b.severity}] {b.title}</span>
                  <p className="text-slate-600 mt-0.5">{b.message}</p>
                </div>
                <span className="text-[10px] text-slate-500">
                  {formatLocalDateTime(b.created_at)} • {b.delivery_status}
                </span>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Broadcast Form (Admin Only) */}
      {user?.role === "admin" && (
        <div id="broadcast-section" className="bg-slate-900 border border-slate-800 rounded-2xl p-6 md:p-8 shadow-2xl space-y-5">
          <div className="flex items-center gap-3">
            <div className="p-2.5 bg-amber-950/80 border border-amber-800 rounded-xl text-amber-400">
              <Bell className="w-5 h-5" />
            </div>
            <div>
              <h2 className="text-lg font-extrabold text-white">
                Publish Portal Incident Advisory
              </h2>
              <p className="text-xs text-slate-400">
                Stores an advisory banner visible in the Employee Hub. (Slack/Teams webhook delivery deferred to Phase 2.)
              </p>
            </div>
          </div>

          {broadcastError && (
            <div role="alert" className="p-3 rounded-xl bg-red-950/80 border border-red-800 text-red-200 text-xs flex items-center gap-2">
              <AlertCircle className="w-4 h-4 shrink-0" />
              <span>{broadcastError}</span>
            </div>
          )}

          <form onSubmit={handleBroadcast} className="space-y-4 max-w-2xl">
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
              <div className="sm:col-span-2">
                <label className="block text-xs font-bold uppercase tracking-wider text-slate-400 mb-1.5">
                  Incident Headline
                </label>
                <input
                  type="text"
                  required
                  placeholder="e.g. Investigating GlobalProtect VPN Interruption"
                  value={broadcastTitle}
                  onChange={(e) => setBroadcastTitle(e.target.value)}
                  className="w-full bg-slate-950 border border-slate-800 rounded-xl px-4 py-2.5 text-xs text-slate-200 focus:outline-none focus:border-amber-500"
                />
              </div>
              <div>
                <label className="block text-xs font-bold uppercase tracking-wider text-slate-400 mb-1.5">
                  Severity
                </label>
                <select
                  value={broadcastSeverity}
                  onChange={(e) => setBroadcastSeverity(e.target.value as any)}
                  className="w-full bg-slate-950 border border-slate-800 rounded-xl px-3 py-2.5 text-xs text-slate-200 focus:outline-none focus:border-amber-500"
                >
                  <option value="Info">Info</option>
                  <option value="Medium">Medium</option>
                  <option value="High">High</option>
                  <option value="Critical">Critical</option>
                </select>
              </div>
            </div>

            <div>
              <label className="block text-xs font-bold uppercase tracking-wider text-slate-400 mb-1.5">
                Employee Instructions & Remediation Status
              </label>
              <textarea
                rows={3}
                required
                placeholder="Provide clear workaround instructions..."
                value={broadcastMessage}
                onChange={(e) => setBroadcastMessage(e.target.value)}
                className="w-full bg-slate-950 border border-slate-800 rounded-xl px-4 py-2.5 text-xs text-slate-200 focus:outline-none focus:border-amber-500"
              />
            </div>

            <button
              type="submit"
              disabled={broadcastStatus === "sending"}
              className="px-6 py-2.5 rounded-xl bg-amber-600 hover:bg-amber-500 text-white font-bold text-xs flex items-center gap-2 shadow-lg"
            >
              {broadcastStatus === "sending" ? (
                <>
                  <RefreshCw className="w-3.5 h-3.5 animate-spin" />
                  <span>Publishing...</span>
                </>
              ) : broadcastStatus === "sent" ? (
                <>
                  <CheckCircle2 className="w-3.5 h-3.5" />
                  <span>Advisory Published!</span>
                </>
              ) : (
                <>
                  <Send className="w-3.5 h-3.5" />
                  <span>Publish Portal Advisory</span>
                </>
              )}
            </button>
          </form>
        </div>
      )}
    </div>
  );
}

export default function IncidentsRadar() {
  return (
    <ProtectedRoute allowedRoles={["agent", "admin"]}>
      <IncidentsRadarContent />
    </ProtectedRoute>
  );
}
