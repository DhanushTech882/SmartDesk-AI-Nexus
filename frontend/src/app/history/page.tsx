"use client";

import React, { useEffect, useState, useCallback } from "react";
import {
  Archive,
  Search,
  Filter,
  Edit3,
  Trash2,
  Calendar,
  ChevronDown,
  ChevronUp,
  RefreshCw,
  X,
  AlertCircle,
} from "lucide-react";
import { ProtectedRoute } from "@/components/auth/ProtectedRoute";
import { useAuth } from "@/context/AuthContext";
import { apiFetch } from "@/lib/api";
import {
  CATEGORIES,
  PRIORITIES,
  STATUSES,
  formatLocalDateTime,
  formatRelativeRemaining,
} from "@/lib/constants";

interface TicketRecord {
  ticket_id: string;
  ticket_number: string;
  title: string;
  description: string;
  status: string;
  priority: string;
  category: string;
  assigned_team: string;
  ticket_date: string;
  sla_due_at: string | null;
  sla_breached: boolean;
  sla_paused_at: string | null;
  transcript_id: string | null;
  file_name: string | null;
  raw_text: string | null;
  detailed_payload: { duration?: number | null; language?: string | null } | null;
}

function HistoryDashboardContent() {
  const { user } = useAuth();
  const [records, setRecords] = useState<TicketRecord[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [actionError, setActionError] = useState("");

  const [search, setSearch] = useState("");
  const [priorityFilter, setPriorityFilter] = useState("All");
  const [categoryFilter, setCategoryFilter] = useState("All");
  const [statusFilter, setStatusFilter] = useState("All");

  const [expandedId, setExpandedId] = useState<string | null>(null);

  // Edit Drawer
  const [editingTicket, setEditingTicket] = useState<TicketRecord | null>(null);
  const [editTitle, setEditTitle] = useState("");
  const [editDescription, setEditDescription] = useState("");
  const [editPriority, setEditPriority] = useState("Medium");
  const [editCategory, setEditCategory] = useState("Application Support");
  const [editStatus, setEditStatus] = useState("Open");
  const [editStatusNote, setEditStatusNote] = useState("");
  const [updateStatus, setUpdateStatus] = useState<"idle" | "updating" | "error" | "success">("idle");
  const [updateError, setUpdateError] = useState("");

  const [deletingId, setDeletingId] = useState<string | null>(null);

  const fetchHistory = useCallback(async () => {
    setLoading(true);
    setError("");
    try {
      const qs = new URLSearchParams();
      if (search.trim()) qs.set("search", search.trim());
      if (priorityFilter !== "All") qs.set("priority", priorityFilter);
      if (categoryFilter !== "All") qs.set("category", categoryFilter);
      if (statusFilter !== "All") qs.set("status", statusFilter);

      const data = await apiFetch<{ tickets: TicketRecord[] }>(`/api/history?${qs.toString()}`);
      setRecords(Array.isArray(data.tickets) ? data.tickets : []);
    } catch (err: any) {
      setError(err?.message || "Could not fetch ticket records.");
    } finally {
      setLoading(false);
    }
  }, [search, priorityFilter, categoryFilter, statusFilter]);

  useEffect(() => {
    fetchHistory();
  }, [fetchHistory]);

  const handleUpdateTicket = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!editingTicket) return;

    setUpdateStatus("updating");
    setUpdateError("");
    try {
      await apiFetch(`/api/tickets/${editingTicket.ticket_id}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          title: editTitle.trim(),
          description: editDescription.trim(),
          priority: editPriority,
          category: editCategory,
          status: editStatus,
          status_note: editStatusNote.trim() || undefined,
        }),
      });
      setUpdateStatus("success");
      setTimeout(() => {
        setEditingTicket(null);
        setUpdateStatus("idle");
        setEditStatusNote("");
        fetchHistory();
      }, 600);
    } catch (err: any) {
      setUpdateStatus("error");
      setUpdateError(err?.message || "Failed to update ticket.");
    }
  };

  const handleArchiveTicket = async (ticketId: string) => {
    setActionError("");
    try {
      await apiFetch(`/api/tickets/${ticketId}`, { method: "DELETE" });
      setDeletingId(null);
      fetchHistory();
    } catch (err: any) {
      setActionError(err?.message || "Error archiving ticket.");
    }
  };

  const openEditPanel = (ticket: TicketRecord) => {
    setEditingTicket(ticket);
    setEditTitle(ticket.title);
    setEditDescription(ticket.description);
    setEditPriority(ticket.priority);
    setEditCategory(ticket.category);
    setEditStatus(ticket.status);
    setEditStatusNote("");
    setUpdateStatus("idle");
    setUpdateError("");
  };

  return (
    <div className="space-y-6 relative">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-3">
          <div className="p-2 bg-indigo-950 border border-indigo-800 rounded-lg text-indigo-300">
            <Archive className="w-5 h-5" />
          </div>
          <div>
            <h1 className="text-2xl font-extrabold text-slate-900">Ticket Command Queue</h1>
            <p className="text-slate-600 text-xs mt-0.5">
              Server-side search, transcript review, SLA status, and ticket updates.
            </p>
          </div>
        </div>

        <button
          onClick={fetchHistory}
          disabled={loading}
          className="px-3.5 py-2 bg-slate-900 border border-slate-800 rounded-xl hover:bg-slate-800 transition-colors text-white flex items-center gap-2 text-xs font-semibold"
        >
          <RefreshCw className={`w-3.5 h-3.5 ${loading ? "animate-spin" : ""}`} />
          <span>Refresh Queue</span>
        </button>
      </div>

      {actionError && (
        <div role="alert" className="p-3 rounded-xl bg-red-50 border border-red-200 text-red-700 text-xs flex items-center justify-between">
          <span className="flex items-center gap-2">
            <AlertCircle className="w-4 h-4" />
            {actionError}
          </span>
          <button onClick={() => setActionError("")} className="text-red-500 hover:text-red-700">
            <X className="w-4 h-4" />
          </button>
        </div>
      )}

      {/* Filter Toolbar */}
      <div className="bg-slate-900 border border-slate-800 p-4 rounded-xl grid grid-cols-1 md:grid-cols-4 gap-3">
        <div className="relative">
          <Search className="w-4 h-4 text-slate-500 absolute left-3 top-2.5" />
          <input
            type="text"
            className="w-full bg-slate-950 border border-slate-800 rounded-xl pl-9 pr-4 py-2 text-slate-200 placeholder-slate-500 focus:outline-none focus:border-indigo-500 text-xs"
            placeholder="Search ticket #, title, description..."
            value={search}
            onChange={(e) => setSearch(e.target.value)}
          />
        </div>

        <div className="flex gap-2">
          <span className="p-2 bg-slate-950 border border-slate-800 rounded-xl text-slate-400 shrink-0">
            <Filter className="w-4 h-4" />
          </span>
          <select
            className="w-full bg-slate-950 border border-slate-800 rounded-xl px-3 py-2 text-slate-200 focus:outline-none text-xs cursor-pointer"
            value={priorityFilter}
            onChange={(e) => setPriorityFilter(e.target.value)}
          >
            <option value="All">All Priorities</option>
            {PRIORITIES.map((p) => (
              <option key={p} value={p}>{p}</option>
            ))}
          </select>
        </div>

        <select
          className="w-full bg-slate-950 border border-slate-800 rounded-xl px-3 py-2 text-slate-200 focus:outline-none text-xs cursor-pointer"
          value={categoryFilter}
          onChange={(e) => setCategoryFilter(e.target.value)}
        >
          <option value="All">All Categories</option>
          {CATEGORIES.map((c) => (
            <option key={c} value={c}>{c}</option>
          ))}
        </select>

        <select
          className="w-full bg-slate-950 border border-slate-800 rounded-xl px-3 py-2 text-slate-200 focus:outline-none text-xs cursor-pointer"
          value={statusFilter}
          onChange={(e) => setStatusFilter(e.target.value)}
        >
          <option value="All">All Statuses</option>
          {STATUSES.map((s) => (
            <option key={s} value={s}>{s}</option>
          ))}
        </select>
      </div>

      {loading ? (
        <div className="py-20 text-center text-slate-500 flex flex-col items-center gap-3">
          <RefreshCw className="w-6 h-6 animate-spin text-indigo-600" />
          <span className="text-xs">Loading queue history...</span>
        </div>
      ) : error ? (
        <div role="alert" className="p-4 bg-red-50 border border-red-200 rounded-xl text-center text-red-700 text-xs space-y-2">
          <p>{error}</p>
          <button onClick={fetchHistory} className="px-3 py-1 rounded bg-red-600 text-white font-semibold">
            Retry
          </button>
        </div>
      ) : records.length === 0 ? (
        <div className="py-20 bg-white border border-slate-200 rounded-xl text-center text-slate-500 text-xs">
          No tickets matching your filters were found.
        </div>
      ) : (
        <div className="space-y-3">
          {records.map((r) => {
            const isExpanded = expandedId === r.ticket_id;
            const pColors: Record<string, string> = {
              Critical: "bg-red-950 text-red-300 border-red-700",
              High: "bg-amber-950 text-amber-300 border-amber-700",
              Medium: "bg-blue-950 text-blue-300 border-blue-700",
              Low: "bg-emerald-950 text-emerald-300 border-emerald-700",
            };
            const priorityBadge = pColors[r.priority] || "bg-slate-800 text-slate-300 border-slate-700";

            return (
              <div
                key={r.ticket_id}
                className={`border rounded-xl bg-slate-900 transition-colors ${
                  isExpanded ? "border-indigo-500" : "border-slate-800 hover:border-slate-700"
                }`}
              >
                <div
                  onClick={() => setExpandedId(isExpanded ? null : r.ticket_id)}
                  className="p-5 flex flex-wrap items-center justify-between gap-4 cursor-pointer select-none"
                >
                  <div className="flex-1 min-w-[220px]">
                    <div className="flex items-center gap-2 flex-wrap">
                      <span className="text-[11px] font-bold font-mono text-indigo-400">
                        {r.ticket_number}
                      </span>
                      <span className={`px-2 py-0.5 text-[10px] font-bold rounded border ${priorityBadge}`}>
                        {r.priority}
                      </span>
                      <span className="px-2 py-0.5 text-[10px] font-bold rounded border border-slate-700 bg-slate-950 text-slate-300">
                        {r.category}
                      </span>
                      <span className="px-2 py-0.5 text-[10px] font-bold rounded border border-indigo-800 bg-indigo-950 text-indigo-300">
                        {r.status}
                      </span>
                      {r.sla_breached && (
                        <span className="px-2 py-0.5 text-[10px] font-bold rounded border border-red-800 bg-red-950 text-red-300">
                          SLA Breached
                        </span>
                      )}
                      {r.sla_paused_at && (
                        <span className="px-2 py-0.5 text-[10px] font-bold rounded border border-amber-800 bg-amber-950 text-amber-300">
                          SLA Paused
                        </span>
                      )}
                    </div>

                    <h3 className="font-bold text-sm text-white mt-2">{r.title}</h3>
                    <p className="text-slate-400 text-xs mt-1 max-w-2xl truncate">{r.description}</p>
                  </div>

                  <div className="flex items-center gap-5 text-slate-400 shrink-0">
                    <div className="text-right text-xs">
                      <div className="font-semibold text-slate-300 flex items-center gap-1.5 justify-end">
                        <Calendar className="w-3.5 h-3.5 text-slate-500" />
                        <span>{formatLocalDateTime(r.ticket_date)}</span>
                      </div>
                      <div className="text-[10px] text-slate-400 mt-0.5">
                        {r.sla_due_at ? `SLA: ${formatRelativeRemaining(r.sla_due_at)}` : "Manual"}
                      </div>
                    </div>
                    {isExpanded ? <ChevronUp className="w-4 h-4" /> : <ChevronDown className="w-4 h-4" />}
                  </div>
                </div>

                {isExpanded && (
                  <div className="border-t border-slate-800 p-6 bg-slate-950/60 space-y-5">
                    <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
                      <div className="space-y-2">
                        <h4 className="text-[10px] font-bold uppercase tracking-wider text-slate-400">
                          Issue Description
                        </h4>
                        <div className="p-4 bg-slate-950 rounded-xl border border-slate-800 text-xs text-slate-300 leading-relaxed whitespace-pre-line">
                          {r.description}
                        </div>
                      </div>

                      <div className="space-y-2">
                        <h4 className="text-[10px] font-bold uppercase tracking-wider text-slate-400">
                          Associated Redacted Transcript
                        </h4>
                        {r.raw_text ? (
                          <div className="p-4 bg-slate-950 rounded-xl border border-slate-800 space-y-3 text-xs">
                            <p className="italic text-indigo-300">&ldquo;{r.raw_text}&rdquo;</p>
                            <div className="h-px bg-slate-800" />
                            <div className="grid grid-cols-2 gap-2 text-[10px] text-slate-400">
                              <div>File: <code className="text-slate-300">{r.file_name || "N/A"}</code></div>
                              <div>
                                Duration:{" "}
                                <code className="text-slate-300">
                                  {typeof r.detailed_payload?.duration === "number"
                                    ? `${r.detailed_payload.duration.toFixed(1)}s`
                                    : "N/A"}
                                </code>
                              </div>
                            </div>
                          </div>
                        ) : (
                          <div className="p-4 bg-slate-950 rounded-xl border border-slate-800 text-xs text-slate-400 italic">
                            No voice recording is linked to this ticket.
                          </div>
                        )}
                      </div>
                    </div>

                    <div className="flex flex-wrap items-center justify-between gap-3 border-t border-slate-800 pt-4">
                      <div className="flex items-center gap-3">
                        <button
                          onClick={() => openEditPanel(r)}
                          className="px-3.5 py-2 text-xs bg-slate-800 border border-slate-700 rounded-lg text-slate-200 hover:bg-slate-700 flex items-center gap-1.5 font-bold"
                        >
                          <Edit3 className="w-3.5 h-3.5" />
                          <span>Edit Details</span>
                        </button>

                        {user?.role === "admin" &&
                          (deletingId === r.ticket_id ? (
                            <div className="flex items-center gap-2 bg-red-950 border border-red-800 px-3 py-1.5 rounded-lg text-xs">
                              <span className="text-red-300 font-semibold">Archive ticket?</span>
                              <button
                                onClick={() => handleArchiveTicket(r.ticket_id)}
                                className="text-red-200 hover:underline font-bold"
                              >
                                Yes
                              </button>
                              <span className="text-slate-600">|</span>
                              <button
                                onClick={() => setDeletingId(null)}
                                className="text-slate-300 hover:underline"
                              >
                                No
                              </button>
                            </div>
                          ) : (
                            <button
                              onClick={() => setDeletingId(r.ticket_id)}
                              className="px-3.5 py-2 text-xs bg-red-950/60 border border-red-800/60 rounded-lg text-red-300 hover:bg-red-950 flex items-center gap-1.5 font-bold"
                            >
                              <Trash2 className="w-3.5 h-3.5" />
                              <span>Archive</span>
                            </button>
                          ))}
                      </div>
                      <span className="text-[10px] text-slate-500 font-mono">
                        UUID: {r.ticket_id}
                      </span>
                    </div>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}

      {/* Edit Drawer */}
      {editingTicket && (
        <div className="fixed inset-0 z-50 bg-slate-950/70 backdrop-blur-sm flex justify-end">
          <div className="w-full max-w-md bg-slate-900 border-l border-slate-800 h-full p-6 flex flex-col justify-between shadow-2xl text-slate-100 overflow-y-auto">
            <div>
              <div className="flex items-center justify-between mb-6">
                <div className="flex items-center gap-2">
                  <Edit3 className="w-4 h-4 text-indigo-400" />
                  <h2 className="text-lg font-bold">Edit {editingTicket.ticket_number}</h2>
                </div>
                <button
                  onClick={() => setEditingTicket(null)}
                  className="p-1 text-slate-400 hover:text-white"
                  aria-label="Close edit drawer"
                >
                  <X className="w-5 h-5" />
                </button>
              </div>

              <form id="edit-ticket-form" onSubmit={handleUpdateTicket} className="space-y-4">
                <div>
                  <label className="block text-[10px] font-bold uppercase tracking-wider text-slate-400 mb-1.5">
                    Title
                  </label>
                  <input
                    type="text"
                    required
                    className="w-full bg-slate-950 border border-slate-800 rounded-lg px-3.5 py-2 text-slate-200 text-xs"
                    value={editTitle}
                    onChange={(e) => setEditTitle(e.target.value)}
                  />
                </div>

                <div>
                  <label className="block text-[10px] font-bold uppercase tracking-wider text-slate-400 mb-1.5">
                    Description
                  </label>
                  <textarea
                    rows={4}
                    required
                    className="w-full bg-slate-950 border border-slate-800 rounded-lg px-3.5 py-2 text-slate-200 text-xs"
                    value={editDescription}
                    onChange={(e) => setEditDescription(e.target.value)}
                  />
                </div>

                <div className="grid grid-cols-2 gap-3">
                  <div>
                    <label className="block text-[10px] font-bold uppercase tracking-wider text-slate-400 mb-1.5">
                      Priority (recalculates SLA)
                    </label>
                    <select
                      className="w-full bg-slate-950 border border-slate-800 rounded-lg px-3 py-2 text-slate-200 text-xs"
                      value={editPriority}
                      onChange={(e) => setEditPriority(e.target.value)}
                    >
                      {PRIORITIES.map((p) => (
                        <option key={p} value={p}>{p}</option>
                      ))}
                    </select>
                  </div>

                  <div>
                    <label className="block text-[10px] font-bold uppercase tracking-wider text-slate-400 mb-1.5">
                      Category
                    </label>
                    <select
                      className="w-full bg-slate-950 border border-slate-800 rounded-lg px-3 py-2 text-slate-200 text-xs"
                      value={editCategory}
                      onChange={(e) => setEditCategory(e.target.value)}
                    >
                      {CATEGORIES.map((c) => (
                        <option key={c} value={c}>{c}</option>
                      ))}
                    </select>
                  </div>
                </div>

                <div>
                  <label className="block text-[10px] font-bold uppercase tracking-wider text-slate-400 mb-1.5">
                    Status (Pending pauses SLA)
                  </label>
                  <select
                    className="w-full bg-slate-950 border border-slate-800 rounded-lg px-3 py-2 text-slate-200 text-xs"
                    value={editStatus}
                    onChange={(e) => setEditStatus(e.target.value)}
                  >
                    {STATUSES.map((s) => (
                      <option key={s} value={s}>{s}</option>
                    ))}
                  </select>
                </div>

                <div>
                  <label className="block text-[10px] font-bold uppercase tracking-wider text-slate-400 mb-1.5">
                    Transition Note (optional)
                  </label>
                  <input
                    type="text"
                    placeholder="Reason for status change or SLA pause"
                    className="w-full bg-slate-950 border border-slate-800 rounded-lg px-3.5 py-2 text-slate-200 text-xs"
                    value={editStatusNote}
                    onChange={(e) => setEditStatusNote(e.target.value)}
                  />
                </div>

                {updateStatus === "error" && (
                  <div role="alert" className="p-2.5 bg-red-950 border border-red-800 text-red-200 text-xs rounded-lg">
                    {updateError}
                  </div>
                )}

                {updateStatus === "success" && (
                  <div className="p-2.5 bg-emerald-950 border border-emerald-800 text-emerald-200 text-xs rounded-lg">
                    Changes saved successfully!
                  </div>
                )}
              </form>
            </div>

            <div className="border-t border-slate-800 pt-4 mt-6 flex gap-3">
              <button
                type="button"
                onClick={() => setEditingTicket(null)}
                className="flex-1 py-2.5 px-4 bg-slate-950 border border-slate-800 rounded-lg text-slate-300 text-xs font-bold"
              >
                Cancel
              </button>
              <button
                type="submit"
                form="edit-ticket-form"
                disabled={updateStatus === "updating"}
                className="flex-1 py-2.5 px-4 bg-indigo-600 hover:bg-indigo-700 disabled:opacity-60 text-white rounded-lg text-xs font-bold"
              >
                {updateStatus === "updating" ? "Saving..." : "Save Changes"}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

export default function HistoryDashboard() {
  return (
    <ProtectedRoute allowedRoles={["agent", "admin"]}>
      <HistoryDashboardContent />
    </ProtectedRoute>
  );
}
