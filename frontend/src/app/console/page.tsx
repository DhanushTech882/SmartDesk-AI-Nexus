"use client";

import React, { useState, useEffect, useRef, useCallback } from "react";
import {
  Search,
  Zap,
  Shield,
  RefreshCw,
  Terminal,
  Copy,
  Check,
  AlertCircle,
  Clock,
  UserCheck,
  CheckCircle2,
  Send,
  Lock,
  MessageSquare,
  Save,
  History,
  ArrowUpRight,
} from "lucide-react";
import { ProtectedRoute } from "@/components/auth/ProtectedRoute";
import { useAuth } from "@/context/AuthContext";
import { apiFetch } from "@/lib/api";
import {
  DEPARTMENTS,
  PRIORITIES,
  STATUSES,
  formatLocalDateTime,
  formatRelativeRemaining,
  formatSentimentLabel,
} from "@/lib/constants";

interface TicketRecord {
  ticket_id: string;
  ticket_number: string;
  title: string;
  description: string;
  status: string;
  priority: string;
  category: string;
  sentiment: string;
  customer_emotion: string;
  assigned_team: string;
  assigned_agent_id?: string | null;
  assigned_agent_name?: string | null;
  workflow_stage?: string | null;
  department?: string | null;
  recommended_agent_department?: string | null;
  summary: string;
  suggested_resolution: string;
  resolution_notes?: string | null;
  can_auto_resolve: boolean;
  runbook_action: string;
  runbook_status: string;
  sla_due_at: string | null;
  sla_breached: boolean;
  sla_paused_at: string | null;
  sla_resolved_at?: string | null;
  created_at: string;
  transcript_id: string | null;
  audio_available: boolean;
  file_name: string | null;
  raw_text: string | null;
  detailed_payload: {
    duration?: number | null;
    language?: string | null;
    words?: Array<{ word: string; start: number; end: number }>;
  } | null;
}

interface AgentOption {
  id: string;
  fullName: string;
  email: string;
  department: string;
  role: string;
}

interface TicketComment {
  id: string;
  author_name?: string | null;
  author_role?: string | null;
  body: string;
  is_internal: boolean;
  visibility?: string;
  created_at: string;
}

interface StatusHistoryEntry {
  id: string;
  from_status?: string | null;
  to_status: string;
  note?: string | null;
  changed_by_name?: string | null;
  created_at: string;
}

const RESOLVED_STATUS_SET = new Set(["Resolved", "Resolved (Autonomous)", "Closed"]);

function AgentCommandCenterContent() {
  const { user: currentUser } = useAuth();
  const isAdmin = currentUser?.role === "admin";
  const [tickets, setTickets] = useState<TicketRecord[]>([]);
  const [selectedTicket, setSelectedTicket] = useState<TicketRecord | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [searchQuery, setSearchQuery] = useState("");
  const [filterPriority, setFilterPriority] = useState("All");
  const [filterStatus, setFilterStatus] = useState("All");

  // Agents directory for assignment
  const [agents, setAgents] = useState<AgentOption[]>([]);

  // Active ticket comments & history
  const [comments, setComments] = useState<TicketComment[]>([]);
  const [statusHistory, setStatusHistory] = useState<StatusHistoryEntry[]>([]);
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailError, setDetailError] = useState<string | null>(null);

  // Triage & lifecycle controls
  const [editPriority, setEditPriority] = useState("Medium");
  const [editStatus, setEditStatus] = useState("Open");
  const [statusNote, setStatusNote] = useState("");
  const [resolutionNotes, setResolutionNotes] = useState("");
  const [isSavingTriage, setIsSavingTriage] = useState(false);
  const [triageMessage, setTriageMessage] = useState<string | null>(null);
  const [triageError, setTriageError] = useState<string | null>(null);

  // Assignment controls
  const [assignTeam, setAssignTeam] = useState<string>(DEPARTMENTS[3]);
  const [assignUserId, setAssignUserId] = useState<string>("");
  const [assignReason, setAssignReason] = useState("");
  const [isAssigning, setIsAssigning] = useState(false);
  const [assignMessage, setAssignMessage] = useState<string | null>(null);
  const [assignError, setAssignError] = useState<string | null>(null);

  // Comment & Internal Note composer
  const [commentBody, setCommentBody] = useState("");
  const [isInternalNote, setIsInternalNote] = useState(false);
  const [commentVisibility, setCommentVisibility] = useState<"public" | "internal" | "agent_admin">("public");
  const [isPostingComment, setIsPostingComment] = useState(false);
  const [commentError, setCommentError] = useState<string | null>(null);
  const [commentSuccess, setCommentSuccess] = useState<string | null>(null);

  // Enterprise lifecycle state
  const [adminAgentId, setAdminAgentId] = useState("");
  const [adminAssignConfirmed, setAdminAssignConfirmed] = useState(false);
  const [adminAssignBusy, setAdminAssignBusy] = useState(false);
  const [adminAssignMsg, setAdminAssignMsg] = useState<string | null>(null);
  const [adminAssignErr, setAdminAssignErr] = useState<string | null>(null);

  const [acceptBusy, setAcceptBusy] = useState(false);
  const [reqInfoMsg, setReqInfoMsg] = useState("");
  const [reqInfoBusy, setReqInfoBusy] = useState(false);
  const [workflowMsg, setWorkflowMsg] = useState<string | null>(null);
  const [workflowErr, setWorkflowErr] = useState<string | null>(null);

  const [resSummary, setResSummary] = useState("");
  const [resSteps, setResSteps] = useState("");
  const [resNotes, setResNotes] = useState("");
  const [resConfirmed, setResConfirmed] = useState(false);
  const [submittingRes, setSubmittingRes] = useState(false);

  // Real <audio> playback state
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const [activeWordIdx, setActiveWordIdx] = useState<number | null>(null);

  // Runbook execution state (reset on ticket change)
  const [isExecutingRunbook, setIsExecutingRunbook] = useState(false);
  const [runbookLogs, setRunbookLogs] = useState<string[]>([]);
  const [runbookError, setRunbookError] = useState<string | null>(null);

  // Canned replies
  const [cannedReplies, setCannedReplies] = useState<Array<{ tone: string; badge?: string; content: string }>>([]);
  const [replyError, setReplyError] = useState<string | null>(null);
  const [copiedIdx, setCopiedIdx] = useState<number | null>(null);

  const fetchTickets = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const data = await apiFetch<{ tickets: TicketRecord[] }>("/api/history");
      const list = Array.isArray(data.tickets) ? data.tickets : [];
      setTickets(list);
      setSelectedTicket((prev) => {
        if (!prev) return list[0] || null;
        return list.find((t) => t.ticket_id === prev.ticket_id) || list[0] || null;
      });
    } catch (err: any) {
      setError(err?.message || "Failed to load tickets.");
    } finally {
      setLoading(false);
    }
  }, []);

  const fetchAgents = useCallback(async () => {
    try {
      const data = await apiFetch<{ agents: AgentOption[] }>("/api/agents");
      setAgents(Array.isArray(data.agents) ? data.agents : []);
    } catch {
      // Non-blocking: team assignment still works even if directory fails
      setAgents([]);
    }
  }, []);

  const fetchTicketDetails = useCallback(async (ticketId: string) => {
    setDetailLoading(true);
    setDetailError(null);
    try {
      const data = await apiFetch<{
        ticket: TicketRecord;
        comments: TicketComment[];
        statusHistory: StatusHistoryEntry[];
      }>(`/api/tickets/${ticketId}`);
      setComments(Array.isArray(data.comments) ? data.comments : []);
      setStatusHistory(Array.isArray(data.statusHistory) ? data.statusHistory : []);
      if (data.ticket) {
        setSelectedTicket((prev) => (prev && prev.ticket_id === ticketId ? { ...prev, ...data.ticket } : prev));
        setEditPriority(data.ticket.priority);
        setEditStatus(data.ticket.status);
        setResolutionNotes(data.ticket.resolution_notes || "");
        setAssignTeam(data.ticket.assigned_team || DEPARTMENTS[3]);
        setAssignUserId(data.ticket.assigned_agent_id || "");
      }
    } catch (err: any) {
      setDetailError(err?.message || "Failed to load ticket conversation and history.");
    } finally {
      setDetailLoading(false);
    }
  }, []);

  useEffect(() => {
    fetchTickets();
    fetchAgents();
  }, [fetchTickets, fetchAgents]);

  const fetchReplyTemplates = useCallback(async (ticketId: string) => {
    setReplyError(null);
    try {
      const data = await apiFetch<{ replies: Array<{ tone: string; badge?: string; content: string }> }>(
        `/api/tickets/${ticketId}/generate-reply`,
        { method: "POST" }
      );
      if (Array.isArray(data.replies)) setCannedReplies(data.replies);
    } catch (err: any) {
      setReplyError(err?.message || "Failed to load reply templates.");
    }
  }, []);

  // Reset per-ticket states and load details + reply templates when selection changes
  const selectedTicketId = selectedTicket?.ticket_id || null;
  useEffect(() => {
    setRunbookLogs([]);
    setRunbookError(null);
    setActiveWordIdx(null);
    setCannedReplies([]);
    setReplyError(null);
    setTriageMessage(null);
    setTriageError(null);
    setAssignMessage(null);
    setAssignError(null);
    setCommentError(null);
    setCommentSuccess(null);
    setStatusNote("");
    setAssignReason("");
    setCommentBody("");
    setCommentVisibility("public");
    setIsInternalNote(false);
    setAdminAssignConfirmed(false);
    setAdminAssignMsg(null);
    setAdminAssignErr(null);
    setWorkflowMsg(null);
    setWorkflowErr(null);
    setReqInfoMsg("");
    setResSummary("");
    setResSteps("");
    setResNotes("");
    setResConfirmed(false);
    setComments([]);
    setStatusHistory([]);

    if (!selectedTicketId) return;

    fetchTicketDetails(selectedTicketId);

    let active = true;
    apiFetch<{ replies: Array<{ tone: string; badge?: string; content: string }> }>(
      `/api/tickets/${selectedTicketId}/generate-reply`,
      { method: "POST" }
    )
      .then((data) => {
        if (active && Array.isArray(data.replies)) setCannedReplies(data.replies);
      })
      .catch((err: any) => {
        if (active) setReplyError(err?.message || "Failed to load reply templates.");
      });

    return () => {
      active = false;
    };
  }, [selectedTicketId, fetchTicketDetails]);

  const handleSaveTriage = async (overrideStatus?: string) => {
    if (!selectedTicket) return;
    const nextStatus = overrideStatus || editStatus;
    setIsSavingTriage(true);
    setTriageMessage(null);
    setTriageError(null);
    try {
      const data = await apiFetch<{ ticket: TicketRecord }>(
        `/api/tickets/${selectedTicket.ticket_id}`,
        {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            priority: editPriority,
            status: nextStatus,
            status_note: statusNote.trim() || undefined,
            resolution_notes:
              RESOLVED_STATUS_SET.has(nextStatus) || resolutionNotes.trim()
                ? resolutionNotes.trim() || null
                : undefined,
          }),
        }
      );
      setEditStatus(data.ticket.status);
      setEditPriority(data.ticket.priority);
      setStatusNote("");
      setTriageMessage(
        overrideStatus === "Resolved"
          ? `Ticket marked Resolved. SLA closed.`
          : `Saved (${data.ticket.priority} / ${data.ticket.status}). SLA updated.`
      );
      await Promise.all([
        fetchTickets(),
        fetchTicketDetails(selectedTicket.ticket_id),
        fetchReplyTemplates(selectedTicket.ticket_id),
      ]);
    } catch (err: any) {
      setTriageError(err?.message || "Failed to update ticket.");
    } finally {
      setIsSavingTriage(false);
    }
  };

  const handleAssignTicket = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedTicket) return;
    setIsAssigning(true);
    setAssignMessage(null);
    setAssignError(null);
    try {
      const data = await apiFetch<{ ticket: TicketRecord }>(
        `/api/tickets/${selectedTicket.ticket_id}/assign`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            assignedTeam: assignTeam,
            assignedUserId: assignUserId || null,
            reason: assignReason.trim() || null,
          }),
        }
      );
      setAssignReason("");
      setAssignMessage(
        `Assigned to ${data.ticket.assigned_team}${
          data.ticket.assigned_agent_name ? ` (${data.ticket.assigned_agent_name})` : ""
        }.`
      );
      await Promise.all([
        fetchTickets(),
        fetchTicketDetails(selectedTicket.ticket_id),
        fetchReplyTemplates(selectedTicket.ticket_id),
      ]);
    } catch (err: any) {
      setAssignError(err?.message || "Failed to assign ticket.");
    } finally {
      setIsAssigning(false);
    }
  };

  const handlePostComment = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedTicket || !commentBody.trim()) return;
    setIsPostingComment(true);
    setCommentError(null);
    setCommentSuccess(null);
    try {
      const data = await apiFetch<{ comment: TicketComment }>(
        `/api/tickets/${selectedTicket.ticket_id}/comments`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            body: commentBody.trim(),
            isInternal: commentVisibility !== "public",
            visibility: commentVisibility,
          }),
        }
      );
      setComments((prev) => [...prev, data.comment]);
      setCommentBody("");
      setCommentSuccess(
        data.comment.visibility === "internal"
          ? "Internal note saved (hidden from employee)."
          : data.comment.visibility === "agent_admin"
          ? "Agent/Admin message saved (hidden from employee)."
          : "Public reply sent to employee."
      );
      await fetchTickets();
    } catch (err: any) {
      setCommentError(err?.message || "Failed to post message.");
    } finally {
      setIsPostingComment(false);
    }
  };

  const handleAudioTimeUpdate = () => {
    const el = audioRef.current;
    const words = selectedTicket?.detailed_payload?.words;
    if (!el || !words || words.length === 0) return;
    const ct = el.currentTime;
    const idx = words.findIndex((w) => ct >= w.start && ct <= w.end);
    if (idx !== -1) setActiveWordIdx(idx);
  };

  const handleWordClick = (startSec: number, idx: number) => {
    setActiveWordIdx(idx);
    if (audioRef.current) {
      audioRef.current.currentTime = Math.max(0, startSec);
      audioRef.current.play().catch(() => {});
    }
  };

  const handleExecuteRunbook = async () => {
    if (!selectedTicket || !selectedTicket.runbook_action || selectedTicket.runbook_action === "none") return;
    setIsExecutingRunbook(true);
    setRunbookError(null);
    setRunbookLogs([`Submitting allowlisted runbook "${selectedTicket.runbook_action}"...`]);

    try {
      const result = await apiFetch<{
        executionMode: string;
        message: string;
        runbook: { actionSteps: string[] };
      }>("/api/runbooks/execute", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          ticketId: selectedTicket.ticket_id,
          runbookAction: selectedTicket.runbook_action,
        }),
      });

      const steps = Array.isArray(result.runbook?.actionSteps) ? result.runbook.actionSteps : [];
      setRunbookLogs([
        `Mode: ${result.executionMode.toUpperCase()}`,
        ...steps,
        result.message,
      ]);
      await Promise.all([
        fetchTickets(),
        fetchTicketDetails(selectedTicket.ticket_id),
        fetchReplyTemplates(selectedTicket.ticket_id),
      ]);
    } catch (err: any) {
      const msg = err?.message || "Runbook execution failed.";
      setRunbookError(msg);
      setRunbookLogs((prev) => [...prev, `Error: ${msg}`]);
    } finally {
      setIsExecutingRunbook(false);
    }
  };

  const copyReply = (text: string, idx: number) => {
    navigator.clipboard.writeText(text).catch(() => {});
    setCopiedIdx(idx);
    setTimeout(() => setCopiedIdx(null), 2000);
  };

  const useTemplateInReply = (text: string) => {
    setIsInternalNote(false);
    setCommentVisibility("public");
    setCommentBody(text);
    setCommentError(null);
    setCommentSuccess("Template loaded into Public Reply composer.");
  };

  const handleAdminAssignAgent = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedTicket || !adminAgentId || !adminAssignConfirmed) return;
    setAdminAssignBusy(true);
    setAdminAssignMsg(null);
    setAdminAssignErr(null);
    try {
      const data = await apiFetch<{
        message: string;
        emails?: { agent?: { delivered?: boolean }; employee?: { delivered?: boolean } };
      }>(`/api/tickets/${selectedTicket.ticket_id}/assign-agent`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          agentId: adminAgentId,
          reason: assignReason.trim() || null,
          confirmed: true,
        }),
      });
      const emailSummary = `Agent email: ${data.emails?.agent?.delivered ? "sent" : "not delivered"} • Employee email: ${data.emails?.employee?.delivered ? "sent" : "not delivered"}`;
      setAdminAssignMsg(`${data.message} (${emailSummary})`);
      setAdminAssignConfirmed(false);
      await Promise.all([fetchTickets(), fetchTicketDetails(selectedTicket.ticket_id)]);
    } catch (err: any) {
      setAdminAssignErr(err?.message || "Failed to assign Agent.");
    } finally {
      setAdminAssignBusy(false);
    }
  };

  const handleAcceptTicket = async () => {
    if (!selectedTicket) return;
    setAcceptBusy(true);
    setWorkflowMsg(null);
    setWorkflowErr(null);
    try {
      const data = await apiFetch<{ message: string }>(`/api/tickets/${selectedTicket.ticket_id}/accept`, {
        method: "POST",
      });
      setWorkflowMsg(data.message);
      await Promise.all([fetchTickets(), fetchTicketDetails(selectedTicket.ticket_id)]);
    } catch (err: any) {
      setWorkflowErr(err?.message || "Failed to accept ticket.");
    } finally {
      setAcceptBusy(false);
    }
  };

  const handleRequestInfo = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedTicket || reqInfoMsg.trim().length < 3) return;
    setReqInfoBusy(true);
    setWorkflowMsg(null);
    setWorkflowErr(null);
    try {
      const data = await apiFetch<{ message: string }>(`/api/tickets/${selectedTicket.ticket_id}/request-info`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ message: reqInfoMsg.trim() }),
      });
      setReqInfoMsg("");
      setWorkflowMsg(data.message);
      await Promise.all([fetchTickets(), fetchTicketDetails(selectedTicket.ticket_id)]);
    } catch (err: any) {
      setWorkflowErr(err?.message || "Failed to request additional info.");
    } finally {
      setReqInfoBusy(false);
    }
  };

  const handleSubmitResolution = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedTicket || !resConfirmed) return;
    setSubmittingRes(true);
    setWorkflowMsg(null);
    setWorkflowErr(null);
    try {
      const data = await apiFetch<{ message: string }>(`/api/tickets/${selectedTicket.ticket_id}/submit-resolution`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          resolutionSummary: resSummary.trim(),
          troubleshootingSteps: resSteps.trim(),
          resolutionNotes: resNotes.trim() || null,
        }),
      });
      setResSummary("");
      setResSteps("");
      setResNotes("");
      setResConfirmed(false);
      setWorkflowMsg(data.message);
      await Promise.all([fetchTickets(), fetchTicketDetails(selectedTicket.ticket_id)]);
    } catch (err: any) {
      setWorkflowErr(err?.message || "Failed to submit resolution for review.");
    } finally {
      setSubmittingRes(false);
    }
  };

  const filteredTickets = tickets.filter((t) => {
    const q = searchQuery.toLowerCase();
    const matchSearch =
      !q || (t.title + t.ticket_number + t.category + (t.assigned_team || "")).toLowerCase().includes(q);
    const matchPriority = filterPriority === "All" || t.priority === filterPriority;
    const matchStatus = filterStatus === "All" || t.status === filterStatus;
    return matchSearch && matchPriority && matchStatus;
  });

  const isSelectedResolved = Boolean(
    selectedTicket && RESOLVED_STATUS_SET.has(selectedTicket.status)
  );

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-4 bg-slate-900 border border-slate-800 rounded-xl px-5 py-3.5">
        <div className="flex items-center gap-3">
          <div className="p-2 bg-indigo-950 border border-indigo-700/60 rounded-lg text-indigo-400">
            <Terminal className="w-5 h-5" />
          </div>
          <div>
            <h1 className="text-lg font-bold text-white tracking-tight flex items-center gap-2">
              <span>IT Agent Command Center</span>
              <span className="text-xs px-2 py-0.5 rounded-full bg-emerald-950 text-emerald-300 border border-emerald-800 font-mono whitespace-nowrap shrink-0">
                {tickets.length} In Queue
              </span>
            </h1>
            <p className="text-xs text-slate-400">
              3-Pane Triage Console • Assignment, SLA & Lifecycle • Internal Notes & Public Replies • Runbooks (Simulated)
            </p>
          </div>
        </div>

        <button
          onClick={() => {
            fetchTickets();
            fetchAgents();
            if (selectedTicketId) {
              fetchTicketDetails(selectedTicketId);
              fetchReplyTemplates(selectedTicketId);
            }
          }}
          disabled={loading}
          className="px-3 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 border border-slate-700 text-xs font-semibold text-slate-200 flex items-center gap-1.5"
        >
          <RefreshCw className={`w-3.5 h-3.5 ${loading ? "animate-spin" : ""}`} />
          <span>Sync Queue</span>
        </button>
      </div>

      {error && (
        <div role="alert" className="p-4 rounded-xl bg-red-50 border border-red-200 text-red-700 text-xs flex items-center justify-between">
          <span className="flex items-center gap-2">
            <AlertCircle className="w-4 h-4" />
            {error}
          </span>
          <button onClick={fetchTickets} className="px-3 py-1 rounded bg-red-600 text-white font-semibold">
            Retry
          </button>
        </div>
      )}

      <div className="grid grid-cols-1 lg:grid-cols-12 gap-5 lg:h-[calc(100vh-230px)] lg:min-h-[680px]">
        {/* PANE 1: Ticket Queue */}
        <div className="lg:col-span-3 bg-slate-900 border border-slate-800 rounded-2xl flex flex-col overflow-hidden shadow-xl max-h-[520px] lg:max-h-none">
          <div className="p-3.5 border-b border-slate-800 space-y-2.5">
            <div className="relative">
              <Search className="w-3.5 h-3.5 absolute left-3 top-2.5 text-slate-500" />
              <input
                type="text"
                placeholder="Search tickets, team or ID..."
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                className="w-full bg-slate-950 border border-slate-800 rounded-lg pl-8 pr-3 py-1.5 text-xs text-slate-200 placeholder-slate-500 focus:outline-none focus:border-indigo-500"
              />
            </div>

            <div className="flex items-center gap-2">
              <select
                value={filterPriority}
                onChange={(e) => setFilterPriority(e.target.value)}
                className="w-1/2 bg-slate-950 border border-slate-800 rounded-lg px-2 py-1 text-[11px] text-slate-200"
              >
                <option value="All">All Priorities</option>
                {PRIORITIES.map((p) => (
                  <option key={p} value={p}>{p}</option>
                ))}
              </select>

              <select
                value={filterStatus}
                onChange={(e) => setFilterStatus(e.target.value)}
                className="w-1/2 bg-slate-950 border border-slate-800 rounded-lg px-2 py-1 text-[11px] text-slate-200"
              >
                <option value="All">All Statuses</option>
                {STATUSES.map((s) => (
                  <option key={s} value={s}>{s}</option>
                ))}
              </select>
            </div>
          </div>

          <div className="flex-1 overflow-y-auto p-2 space-y-1.5">
            {loading ? (
              <div className="py-10 text-center text-xs text-slate-400">Loading queue...</div>
            ) : filteredTickets.length === 0 ? (
              <div className="py-10 text-center text-xs text-slate-400">
                No tickets match the current filters.
              </div>
            ) : (
              filteredTickets.map((t) => {
                const isSelected = selectedTicket?.ticket_id === t.ticket_id;
                const isResolved = RESOLVED_STATUS_SET.has(t.status);
                return (
                  <div
                    key={t.ticket_id}
                    onClick={() => setSelectedTicket(t)}
                    className={`p-3 rounded-xl cursor-pointer transition-all border ${
                      isSelected
                        ? "bg-indigo-950/60 border-indigo-500"
                        : "bg-slate-950/60 border-slate-800 hover:bg-slate-800/60"
                    }`}
                  >
                    <div className="flex items-center justify-between mb-1">
                      <span className="text-[10px] font-mono font-bold text-slate-300">
                        {t.ticket_number}
                      </span>
                      <span
                        className={`text-[10px] font-bold px-1.5 py-0.5 rounded ${
                          t.priority === "Critical"
                            ? "bg-red-950 text-red-300 border border-red-800"
                            : t.priority === "High"
                            ? "bg-amber-950 text-amber-300 border border-amber-800"
                            : "bg-blue-950 text-blue-300 border border-blue-800"
                        }`}
                      >
                        {t.priority}
                      </span>
                    </div>
                    <h3 className="text-xs font-bold text-slate-100 line-clamp-2 break-words mb-1">
                      {t.title}
                    </h3>
                    <div className="flex items-center justify-between text-[10px] text-slate-400">
                      <span className="truncate max-w-[110px]">{t.assigned_team || t.category}</span>
                      <span className={isResolved ? "text-emerald-400 font-semibold" : "text-slate-300"}>
                        {t.status}
                      </span>
                    </div>
                    {t.can_auto_resolve && !isResolved && (
                      <div className="mt-2 flex items-center gap-1 text-[10px] text-emerald-400 font-bold bg-emerald-950/50 px-1.5 py-0.5 rounded border border-emerald-800/50">
                        <Zap className="w-3 h-3" />
                        <span>Runbook Ready (Simulated)</span>
                      </div>
                    )}
                  </div>
                );
              })
            )}
          </div>
        </div>

        {/* PANE 2: Details, Audio, Transcript, Comments & Internal Notes */}
        <div className="lg:col-span-5 bg-slate-900 border border-slate-800 rounded-2xl flex flex-col overflow-hidden shadow-xl">
          {selectedTicket ? (
            <div className="flex-1 overflow-y-auto p-5 space-y-5">
              <div className="border-b border-slate-800 pb-4">
                <div className="flex flex-wrap items-center gap-2 mb-1.5">
                  <span className="text-xs font-mono font-bold text-indigo-300 bg-indigo-950 px-2 py-0.5 rounded border border-indigo-800">
                    {selectedTicket.ticket_number}
                  </span>
                  <span className="text-xs px-2 py-0.5 rounded font-semibold bg-slate-800 text-slate-200">
                    {selectedTicket.category}
                  </span>
                  <span className={`text-xs px-2 py-0.5 rounded font-semibold ${
                    isSelectedResolved
                      ? "bg-emerald-950 text-emerald-300 border border-emerald-800"
                      : "bg-slate-800 text-slate-300"
                  }`}>
                    {selectedTicket.status}
                  </span>
                  <span className="text-[11px] text-slate-400 ml-auto">
                    {formatLocalDateTime(selectedTicket.created_at)}
                  </span>
                </div>
                <h2 className="text-lg font-extrabold text-white leading-tight break-words">
                  {selectedTicket.title}
                </h2>
                <div className="mt-2 flex flex-wrap items-center gap-3 text-[11px] text-slate-400">
                  <span>
                    Team: <strong className="text-slate-200">{selectedTicket.assigned_team || "Unassigned"}</strong>
                  </span>
                  <span>
                    Agent: <strong className="text-cyan-300">{selectedTicket.assigned_agent_name || "Unassigned"}</strong>
                  </span>
                </div>
                {selectedTicket.sla_due_at && (
                  <p className={`text-[11px] mt-1.5 flex items-center gap-1.5 ${
                    selectedTicket.sla_breached && !isSelectedResolved
                      ? "text-red-400 font-bold"
                      : "text-slate-400"
                  }`}>
                    <Clock className="w-3.5 h-3.5" />
                    <span>
                      SLA due {formatLocalDateTime(selectedTicket.sla_due_at)} ({formatRelativeRemaining(selectedTicket.sla_due_at)})
                      {selectedTicket.sla_paused_at ? " • PAUSED" : ""}
                      {isSelectedResolved ? (selectedTicket.sla_breached ? " • RESOLVED PAST SLA" : " • SLA MET") : ""}
                    </span>
                  </p>
                )}
              </div>

              {/* Real Audio Playback (raw audio is restricted & not anonymized) */}
              <div className="bg-slate-950 border border-slate-800 rounded-xl p-4 space-y-2">
                <div className="flex items-center justify-between">
                  <span className="text-xs font-bold uppercase tracking-wider text-slate-300">
                    Call Audio Recording
                  </span>
                  <span className="text-[10px] text-amber-300 font-mono">
                    Raw audio (restricted access)
                  </span>
                </div>
                {selectedTicket.transcript_id && selectedTicket.audio_available ? (
                  <audio
                    ref={audioRef}
                    controls
                    onTimeUpdate={handleAudioTimeUpdate}
                    src={`/api/transcripts/${selectedTicket.transcript_id}/audio`}
                    className="w-full h-9"
                  />
                ) : (
                  <p className="text-xs text-slate-400 italic py-1">
                    No stored audio file is available for this ticket.
                  </p>
                )}
              </div>

              {/* Word-Synced PII-Redacted Transcript */}
              <div className="space-y-2">
                <span className="text-xs font-bold uppercase tracking-wider text-slate-300 flex items-center gap-1.5">
                  <Shield className="w-3.5 h-3.5 text-emerald-400" />
                  <span>Redacted Transcript</span>
                </span>
                <div className="p-4 bg-slate-950 border border-slate-800 rounded-xl leading-relaxed text-xs text-slate-300 max-h-40 overflow-y-auto">
                  {selectedTicket.detailed_payload?.words &&
                  selectedTicket.detailed_payload.words.length > 0 ? (
                    <div className="leading-7">
                      {selectedTicket.detailed_payload.words.map((w, idx, arr) => {
                        const isActive = activeWordIdx === idx;
                        const isRedacted = typeof w.word === "string" && w.word.includes("[REDACTED");
                        return (
                          <React.Fragment key={idx}>
                            <span
                              onClick={() => handleWordClick(w.start, idx)}
                              title={`${w.start}s - ${w.end}s`}
                              className={`inline-block px-1 py-0.5 mb-0.5 rounded cursor-pointer transition-all ${
                                isActive
                                  ? "bg-indigo-600 text-white font-bold"
                                  : isRedacted
                                  ? "bg-red-950 text-red-300 font-mono border border-red-800"
                                  : "hover:bg-slate-800 text-slate-300"
                              }`}
                            >
                              {w.word}
                            </span>
                            {idx < arr.length - 1 ? " " : null}
                          </React.Fragment>
                        );
                      })}
                    </div>
                  ) : (
                    <p>{selectedTicket.raw_text || selectedTicket.description}</p>
                  )}
                </div>
              </div>

              <div className="p-4 bg-slate-950 border border-slate-800 rounded-xl space-y-2">
                <div className="flex items-center justify-between">
                  <span className="text-xs font-bold uppercase tracking-wider text-slate-400">
                    Description
                  </span>
                  <span className="text-xs text-amber-400 font-semibold">
                    {formatSentimentLabel(selectedTicket.sentiment, selectedTicket.customer_emotion)}
                  </span>
                </div>
                <p className="text-xs text-slate-300 leading-relaxed whitespace-pre-line">
                  {selectedTicket.description}
                </p>
              </div>

              {selectedTicket.resolution_notes && (
                <div className="p-3.5 bg-emerald-950/30 border border-emerald-800/50 rounded-xl space-y-1">
                  <span className="text-[10px] font-bold uppercase tracking-wider text-emerald-300">
                    Resolution Notes
                  </span>
                  <p className="text-xs text-emerald-100 whitespace-pre-line">
                    {selectedTicket.resolution_notes}
                  </p>
                </div>
              )}

              {/* Comments & Internal Notes Thread */}
              <div className="space-y-3 border-t border-slate-800 pt-4">
                <div className="flex items-center justify-between">
                  <span className="text-xs font-bold uppercase tracking-wider text-slate-300 flex items-center gap-1.5">
                    <MessageSquare className="w-3.5 h-3.5 text-cyan-400" />
                    <span>Conversation & Internal Notes ({comments.length})</span>
                  </span>
                  {detailLoading && <RefreshCw className="w-3.5 h-3.5 animate-spin text-slate-400" />}
                </div>

                {detailError && (
                  <p role="alert" className="text-xs text-red-300 bg-red-950/60 border border-red-800 rounded-lg p-2.5">
                    {detailError}
                  </p>
                )}

                {comments.length === 0 ? (
                  <p className="text-xs text-slate-400 italic bg-slate-950 border border-slate-800 rounded-xl p-3">
                    No replies or internal notes yet.
                  </p>
                ) : (
                  <div className="space-y-2 max-h-56 overflow-y-auto pr-1">
                    {comments.map((c) => (
                      <div
                        key={c.id}
                        className={`p-3 rounded-xl border space-y-1 ${
                          c.is_internal
                            ? "bg-amber-950/40 border-amber-700/70"
                            : "bg-slate-950 border-slate-800"
                        }`}
                      >
                        <div className="flex flex-wrap items-center justify-between gap-2 text-[10px]">
                          <div className="flex items-center gap-1.5">
                            <span className="font-bold text-slate-200">{c.author_name || "User"}</span>
                            <span className="uppercase text-cyan-400 font-semibold">{c.author_role || "user"}</span>
                            {c.is_internal ? (
                              <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-amber-900/70 text-amber-200 border border-amber-700 font-bold">
                                <Lock className="w-2.5 h-2.5" />
                                INTERNAL NOTE
                              </span>
                            ) : (
                              <span className="px-1.5 py-0.5 rounded bg-slate-800 text-slate-300 font-semibold">
                                PUBLIC
                              </span>
                            )}
                          </div>
                          <span className="text-slate-500">{formatLocalDateTime(c.created_at)}</span>
                        </div>
                        <p className="text-xs text-slate-200 whitespace-pre-wrap">{c.body}</p>
                      </div>
                    ))}
                  </div>
                )}

                {/* Reply / Internal Note Composer */}
                <form onSubmit={handlePostComment} className="space-y-2 bg-slate-950 border border-slate-800 rounded-xl p-3">
                  <div className="flex flex-wrap items-center gap-2">
                    <button
                      type="button"
                      onClick={() => {
                        setIsInternalNote(false);
                        setCommentVisibility("public");
                        setCommentSuccess(null);
                        setCommentError(null);
                      }}
                      className={`px-2.5 py-1 rounded-md text-[10px] font-bold flex items-center gap-1 transition-colors ${
                        commentVisibility === "public"
                          ? "bg-indigo-600 text-white"
                          : "bg-slate-800 text-slate-400 hover:text-slate-200"
                      }`}
                    >
                      <Send className="w-3 h-3" />
                      <span>Public Reply</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setIsInternalNote(true);
                        setCommentVisibility("internal");
                        setCommentSuccess(null);
                        setCommentError(null);
                      }}
                      className={`px-2.5 py-1 rounded-md text-[10px] font-bold flex items-center gap-1 transition-colors ${
                        commentVisibility === "internal"
                          ? "bg-amber-600 text-white"
                          : "bg-slate-800 text-slate-400 hover:text-slate-200"
                      }`}
                    >
                      <Lock className="w-3 h-3" />
                      <span>Internal Note</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setIsInternalNote(true);
                        setCommentVisibility("agent_admin");
                        setCommentSuccess(null);
                        setCommentError(null);
                      }}
                      className={`px-2.5 py-1 rounded-md text-[10px] font-bold flex items-center gap-1 transition-colors ${
                        commentVisibility === "agent_admin"
                          ? "bg-purple-600 text-white"
                          : "bg-slate-800 text-slate-400 hover:text-slate-200"
                      }`}
                    >
                      <Shield className="w-3 h-3" />
                      <span>Agent ↔ Admin</span>
                    </button>
                    {commentVisibility !== "public" && (
                      <span className="text-[10px] text-amber-300 ml-auto">Hidden from employee</span>
                    )}
                  </div>

                  <textarea
                    rows={2}
                    value={commentBody}
                    onChange={(e) => setCommentBody(e.target.value)}
                    placeholder={
                      isInternalNote
                        ? "Write a private diagnostic note for agents/admins..."
                        : "Write a public reply visible to the employee..."
                    }
                    className={`w-full px-3 py-2 rounded-lg bg-slate-900 border text-xs text-white placeholder-slate-500 focus:outline-none resize-none ${
                      isInternalNote
                        ? "border-amber-700/80 focus:border-amber-500"
                        : "border-slate-700 focus:border-indigo-500"
                    }`}
                  />

                  {commentError && (
                    <p role="alert" className="text-[11px] text-red-300">{commentError}</p>
                  )}
                  {commentSuccess && (
                    <p role="status" className="text-[11px] text-emerald-300">{commentSuccess}</p>
                  )}

                  <div className="flex justify-end">
                    <button
                      type="submit"
                      disabled={isPostingComment || !commentBody.trim()}
                      className={`px-3.5 py-1.5 rounded-lg text-white text-xs font-bold flex items-center gap-1.5 disabled:opacity-50 ${
                        isInternalNote
                          ? "bg-amber-600 hover:bg-amber-500"
                          : "bg-indigo-600 hover:bg-indigo-500"
                      }`}
                    >
                      {isPostingComment ? (
                        <RefreshCw className="w-3.5 h-3.5 animate-spin" />
                      ) : isInternalNote ? (
                        <Lock className="w-3.5 h-3.5" />
                      ) : (
                        <Send className="w-3.5 h-3.5" />
                      )}
                      <span>{isInternalNote ? "Save Note" : "Send Reply"}</span>
                    </button>
                  </div>
                </form>
              </div>

              {/* Compact Status History */}
              {statusHistory.length > 0 && (
                <div className="space-y-2 border-t border-slate-800 pt-4">
                  <span className="text-xs font-bold uppercase tracking-wider text-slate-400 flex items-center gap-1.5">
                    <History className="w-3.5 h-3.5" />
                    <span>Status History</span>
                  </span>
                  <div className="space-y-1">
                    {statusHistory.map((h) => (
                      <div key={h.id} className="text-[11px] text-slate-300 flex flex-wrap justify-between gap-2 bg-slate-950/70 rounded-lg px-3 py-1.5 border border-slate-800/70">
                        <span>
                          {h.from_status ? `${h.from_status} → ` : ""}
                          <strong className="text-white">{h.to_status}</strong>
                          {h.note ? ` — ${h.note}` : ""}
                        </span>
                        <span className="text-slate-500">{formatLocalDateTime(h.created_at)}</span>
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </div>
          ) : (
            <div className="flex-1 flex items-center justify-center text-slate-400 text-xs p-8">
              Select a ticket from the queue to inspect details.
            </div>
          )}
        </div>

        {/* PANE 3: Triage Controls, Assignment, Runbooks & Reply Templates */}
        <div className="lg:col-span-4 bg-slate-900 border border-slate-800 rounded-2xl flex flex-col overflow-hidden shadow-xl p-5">
          {selectedTicket ? (
            <div className="flex-1 overflow-y-auto space-y-5">
              {/* Priority, Status & Resolution */}
              <div className="p-4 bg-slate-950 border border-slate-800 rounded-xl space-y-3">
                <div className="flex items-center justify-between">
                  <span className="text-xs font-extrabold uppercase tracking-wider text-cyan-300">
                    Triage & Lifecycle
                  </span>
                  {selectedTicket.sla_paused_at && (
                    <span className="text-[10px] font-bold px-2 py-0.5 rounded bg-amber-950 text-amber-300 border border-amber-800">
                      SLA PAUSED
                    </span>
                  )}
                </div>

                <div className="grid grid-cols-2 gap-2.5">
                  <div>
                    <label className="block text-[10px] font-semibold text-slate-400 mb-1">Priority</label>
                    <select
                      value={editPriority}
                      onChange={(e) => setEditPriority(e.target.value)}
                      className="w-full bg-slate-900 border border-slate-700 rounded-lg px-2.5 py-1.5 text-xs text-white focus:outline-none focus:border-indigo-500"
                    >
                      {PRIORITIES.map((p) => (
                        <option key={p} value={p}>{p}</option>
                      ))}
                    </select>
                  </div>
                  <div>
                    <label className="block text-[10px] font-semibold text-slate-400 mb-1">Status</label>
                    <select
                      value={editStatus}
                      onChange={(e) => setEditStatus(e.target.value)}
                      className="w-full bg-slate-900 border border-slate-700 rounded-lg px-2.5 py-1.5 text-xs text-white focus:outline-none focus:border-indigo-500"
                    >
                      {STATUSES.filter((s) => isAdmin || s !== "Closed").map((s) => (
                        <option key={s} value={s}>{s}</option>
                      ))}
                    </select>
                  </div>
                </div>

                <div>
                  <label className="block text-[10px] font-semibold text-slate-400 mb-1">
                    Status / SLA Note (optional)
                  </label>
                  <input
                    type="text"
                    value={statusNote}
                    onChange={(e) => setStatusNote(e.target.value)}
                    placeholder="e.g. Waiting for VPN client logs..."
                    className="w-full bg-slate-900 border border-slate-700 rounded-lg px-2.5 py-1.5 text-xs text-white placeholder-slate-500 focus:outline-none focus:border-indigo-500"
                  />
                </div>

                <div>
                  <label className="block text-[10px] font-semibold text-slate-400 mb-1">
                    Resolution Notes
                  </label>
                  <textarea
                    rows={2}
                    value={resolutionNotes}
                    onChange={(e) => setResolutionNotes(e.target.value)}
                    placeholder="Document root cause or fix steps..."
                    className="w-full bg-slate-900 border border-slate-700 rounded-lg px-2.5 py-1.5 text-xs text-white placeholder-slate-500 focus:outline-none focus:border-indigo-500 resize-none"
                  />
                </div>

                {triageError && (
                  <p role="alert" className="text-[11px] text-red-300 bg-red-950/70 border border-red-800 rounded p-2">
                    {triageError}
                  </p>
                )}
                {triageMessage && (
                  <p role="status" className="text-[11px] text-emerald-300 bg-emerald-950/60 border border-emerald-800 rounded p-2">
                    {triageMessage}
                  </p>
                )}

                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    disabled={isSavingTriage}
                    onClick={() => handleSaveTriage()}
                    className="flex-1 py-2 rounded-lg bg-indigo-600 hover:bg-indigo-500 disabled:opacity-50 text-white text-xs font-bold flex items-center justify-center gap-1.5"
                  >
                    {isSavingTriage ? <RefreshCw className="w-3.5 h-3.5 animate-spin" /> : <Save className="w-3.5 h-3.5" />}
                    <span>Save Changes</span>
                  </button>
                  {isAdmin && !isSelectedResolved && (
                    <button
                      type="button"
                      disabled={isSavingTriage}
                      onClick={() => handleSaveTriage("Resolved")}
                      className="px-3 py-2 rounded-lg bg-emerald-600 hover:bg-emerald-500 disabled:opacity-50 text-white text-xs font-bold flex items-center gap-1.5"
                    >
                      <CheckCircle2 className="w-3.5 h-3.5" />
                      <span>Resolve</span>
                    </button>
                  )}
                </div>
              </div>

              {/* Enterprise Lifecycle Actions */}
              <div className="p-4 bg-slate-950 border border-purple-800/60 rounded-xl space-y-3">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-xs font-extrabold uppercase tracking-wider text-purple-300">
                    Workflow Stage
                  </span>
                  <span className="text-[10px] font-bold px-2 py-0.5 rounded bg-purple-950 text-purple-200 border border-purple-700">
                    {selectedTicket.workflow_stage || "OPEN"}
                  </span>
                </div>

                {workflowErr && <p role="alert" className="text-[11px] text-red-300 bg-red-950/70 border border-red-800 rounded p-2">{workflowErr}</p>}
                {workflowMsg && <p role="status" className="text-[11px] text-emerald-300 bg-emerald-950/60 border border-emerald-800 rounded p-2">{workflowMsg}</p>}

                {/* Accept Ticket (shown only when OPEN, ASSIGNED, or WAITING_EMPLOYEE) */}
                {["OPEN", "ASSIGNED", "WAITING_EMPLOYEE"].includes(selectedTicket.workflow_stage || "OPEN") && (
                  <button
                    type="button"
                    disabled={acceptBusy}
                    onClick={handleAcceptTicket}
                    className="w-full py-2 rounded-lg bg-cyan-600 hover:bg-cyan-500 disabled:opacity-50 text-white text-xs font-bold"
                  >
                    {acceptBusy ? "Accepting..." : "Accept Ticket (Move to IN_PROGRESS)"}
                  </button>
                )}

                {/* Request Additional Info */}
                {selectedTicket.workflow_stage !== "CLOSED" && (
                  <form onSubmit={handleRequestInfo} className="space-y-1.5 pt-2 border-t border-slate-800">
                    <label className="block text-[10px] font-semibold text-slate-400">
                      Request Info from Employee (pauses SLA & emails)
                    </label>
                    <input
                      type="text"
                      value={reqInfoMsg}
                      onChange={(e) => setReqInfoMsg(e.target.value)}
                      placeholder="Ask for logs, screenshot, or timestamp..."
                      className="w-full bg-slate-900 border border-slate-700 rounded-lg px-2.5 py-1.5 text-xs text-white placeholder-slate-500"
                    />
                    <button
                      type="submit"
                      disabled={reqInfoBusy || reqInfoMsg.trim().length < 3}
                      className="w-full py-1.5 rounded-lg bg-amber-700 hover:bg-amber-600 disabled:opacity-40 text-white text-[11px] font-bold"
                    >
                      {reqInfoBusy ? "Sending..." : "Request Additional Info"}
                    </button>
                  </form>
                )}

                {/* Submit Resolution for Admin Review (Agents cannot close directly!) */}
                {selectedTicket.workflow_stage !== "CLOSED" && (
                  <form onSubmit={handleSubmitResolution} className="space-y-2 pt-2 border-t border-slate-800">
                    <p className="text-[10px] font-bold uppercase tracking-wider text-emerald-300">
                      Submit Resolution for Admin Approval
                    </p>
                    <input
                      type="text"
                      required
                      value={resSummary}
                      onChange={(e) => setResSummary(e.target.value)}
                      placeholder="Resolution summary (required)"
                      className="w-full bg-slate-900 border border-slate-700 rounded-lg px-2.5 py-1.5 text-xs text-white placeholder-slate-500"
                    />
                    <textarea
                      rows={2}
                      required
                      value={resSteps}
                      onChange={(e) => setResSteps(e.target.value)}
                      placeholder="Troubleshooting steps performed (required)"
                      className="w-full bg-slate-900 border border-slate-700 rounded-lg px-2.5 py-1.5 text-xs text-white placeholder-slate-500 resize-none"
                    />
                    <input
                      type="text"
                      value={resNotes}
                      onChange={(e) => setResNotes(e.target.value)}
                      placeholder="Optional extra resolution notes"
                      className="w-full bg-slate-900 border border-slate-700 rounded-lg px-2.5 py-1.5 text-xs text-white placeholder-slate-500"
                    />
                    <label className="flex items-center gap-2 text-[10px] text-slate-300">
                      <input
                        type="checkbox"
                        checked={resConfirmed}
                        onChange={(e) => setResConfirmed(e.target.checked)}
                      />
                      <span>Confirm issue is resolved and ready for Admin review.</span>
                    </label>
                    <button
                      type="submit"
                      disabled={submittingRes || !resConfirmed || resSummary.trim().length < 5 || resSteps.trim().length < 3}
                      className="w-full py-2 rounded-lg bg-emerald-600 hover:bg-emerald-500 disabled:opacity-40 text-white text-xs font-bold"
                    >
                      {submittingRes ? "Submitting..." : "SUBMIT FOR ADMIN REVIEW"}
                    </button>
                  </form>
                )}

                {/* Admin-only Agent Assignment w/ Recommendation & Dual Emails */}
                {isAdmin && (
                  <form onSubmit={handleAdminAssignAgent} className="space-y-2 pt-3 border-t border-slate-800">
                    <p className="text-[10px] font-bold uppercase tracking-wider text-cyan-300">
                      Admin Agent Assignment (Emails Agent + Employee)
                    </p>
                    <p className="text-[10px] text-slate-400">
                      Recommended department:{" "}
                      <strong className="text-cyan-300">
                        {selectedTicket.recommended_agent_department || "Software"}
                      </strong>
                    </p>
                    <select
                      value={adminAgentId}
                      onChange={(e) => setAdminAgentId(e.target.value)}
                      className="w-full bg-slate-900 border border-slate-700 rounded-lg px-2.5 py-1.5 text-xs text-white"
                    >
                      <option value="">Select active Agent...</option>
                      {agents
                        .filter((a) => a.role === "agent")
                        .map((a) => {
                          const isRec = a.department === selectedTicket.recommended_agent_department;
                          return (
                            <option key={a.id} value={a.id}>
                              {a.fullName} — {a.department}{isRec ? " (Recommended)" : ""}
                            </option>
                          );
                        })}
                    </select>
                    <label className="flex items-center gap-2 text-[10px] text-slate-300">
                      <input
                        type="checkbox"
                        checked={adminAssignConfirmed}
                        onChange={(e) => setAdminAssignConfirmed(e.target.checked)}
                      />
                      <span>Confirm assigning this Agent & sending notifications.</span>
                    </label>
                    {adminAssignErr && <p className="text-[10px] text-red-300">{adminAssignErr}</p>}
                    {adminAssignMsg && <p className="text-[10px] text-emerald-300">{adminAssignMsg}</p>}
                    <button
                      type="submit"
                      disabled={adminAssignBusy || !adminAgentId || !adminAssignConfirmed}
                      className="w-full py-2 rounded-lg bg-indigo-600 hover:bg-indigo-500 disabled:opacity-40 text-white text-xs font-bold"
                    >
                      {adminAssignBusy ? "Assigning..." : "Assign Agent & Send Emails"}
                    </button>
                  </form>
                )}
              </div>

              {/* Ticket Assignment */}
              <form onSubmit={handleAssignTicket} className="p-4 bg-slate-950 border border-slate-800 rounded-xl space-y-3">
                <div className="flex items-center gap-1.5 text-xs font-extrabold uppercase tracking-wider text-indigo-300">
                  <UserCheck className="w-4 h-4 text-indigo-400" />
                  <span>Assignment</span>
                </div>

                <div>
                  <label className="block text-[10px] font-semibold text-slate-400 mb-1">Team</label>
                  <select
                    value={assignTeam}
                    onChange={(e) => setAssignTeam(e.target.value)}
                    className="w-full bg-slate-900 border border-slate-700 rounded-lg px-2.5 py-1.5 text-xs text-white focus:outline-none focus:border-indigo-500"
                  >
                    {DEPARTMENTS.map((team) => (
                      <option key={team} value={team}>{team}</option>
                    ))}
                  </select>
                </div>

                <div>
                  <label className="block text-[10px] font-semibold text-slate-400 mb-1">Assigned Agent</label>
                  <select
                    value={assignUserId}
                    onChange={(e) => setAssignUserId(e.target.value)}
                    className="w-full bg-slate-900 border border-slate-700 rounded-lg px-2.5 py-1.5 text-xs text-white focus:outline-none focus:border-indigo-500"
                  >
                    <option value="">Unassigned (Team queue)</option>
                    {agents.map((a) => (
                      <option key={a.id} value={a.id}>
                        {a.fullName} ({a.role})
                      </option>
                    ))}
                  </select>
                </div>

                <input
                  type="text"
                  value={assignReason}
                  onChange={(e) => setAssignReason(e.target.value)}
                  placeholder="Assignment reason (optional)"
                  className="w-full bg-slate-900 border border-slate-700 rounded-lg px-2.5 py-1.5 text-xs text-white placeholder-slate-500 focus:outline-none focus:border-indigo-500"
                />

                {assignError && (
                  <p role="alert" className="text-[11px] text-red-300 bg-red-950/70 border border-red-800 rounded p-2">
                    {assignError}
                  </p>
                )}
                {assignMessage && (
                  <p role="status" className="text-[11px] text-emerald-300 bg-emerald-950/60 border border-emerald-800 rounded p-2">
                    {assignMessage}
                  </p>
                )}

                <button
                  type="submit"
                  disabled={isAssigning}
                  className="w-full py-2 rounded-lg bg-slate-800 hover:bg-slate-700 border border-slate-600 disabled:opacity-50 text-white text-xs font-bold flex items-center justify-center gap-1.5"
                >
                  {isAssigning ? <RefreshCw className="w-3.5 h-3.5 animate-spin" /> : <UserCheck className="w-3.5 h-3.5" />}
                  <span>Assign Ticket</span>
                </button>
              </form>

              {/* Simulated Runbook */}
              <div className="p-4 bg-gradient-to-br from-indigo-950/80 via-slate-900 to-slate-950 border border-indigo-700/60 rounded-xl space-y-3">
                <div className="flex items-center justify-between">
                  <div className="flex items-center gap-1.5 text-xs font-extrabold uppercase tracking-wider text-indigo-300">
                    <Zap className="w-4 h-4 text-indigo-400" />
                    <span>Runbook (Simulated)</span>
                  </div>
                  <span
                    className={`text-[10px] font-mono px-2 py-0.5 rounded font-bold ${
                      isSelectedResolved
                        ? "bg-emerald-950 text-emerald-300 border border-emerald-800"
                        : "bg-indigo-950 text-indigo-200 border border-indigo-800"
                    }`}
                  >
                    {isSelectedResolved ? "RESOLVED" : "READY"}
                  </span>
                </div>

                <p className="text-xs text-slate-300 leading-relaxed">
                  {selectedTicket.can_auto_resolve && selectedTicket.runbook_action !== "none"
                    ? `Allowlisted playbook: "${selectedTicket.runbook_action}". Phase 1 logs a simulated execution (no live endpoint command runs).`
                    : "Manual engineering intervention required for this ticket."}
                </p>

                {runbookError && (
                  <div role="alert" className="p-2 rounded bg-red-950 border border-red-800 text-red-200 text-[11px]">
                    {runbookError}
                  </div>
                )}

                {selectedTicket.can_auto_resolve &&
                  selectedTicket.runbook_action !== "none" &&
                  !isSelectedResolved && (
                    <button
                      disabled={isExecutingRunbook}
                      onClick={handleExecuteRunbook}
                      className="w-full py-2.5 rounded-lg bg-emerald-600 hover:bg-emerald-500 disabled:opacity-60 text-white text-xs font-bold flex items-center justify-center gap-2"
                    >
                      {isExecutingRunbook ? (
                        <>
                          <RefreshCw className="w-3.5 h-3.5 animate-spin" />
                          <span>Running Playbook...</span>
                        </>
                      ) : (
                        <>
                          <Zap className="w-3.5 h-3.5" />
                          <span>Run Simulated Playbook</span>
                        </>
                      )}
                    </button>
                  )}

                {runbookLogs.length > 0 && (
                  <div className="p-2.5 bg-black/80 border border-slate-800 rounded-lg space-y-1 font-mono text-[10px] text-emerald-400">
                    {runbookLogs.map((log, idx) => (
                      <div key={idx} className="leading-snug">
                        <span className="text-slate-500">$ </span>
                        {log}
                      </div>
                    ))}
                  </div>
                )}
              </div>

              {/* Suggested Action Checklist */}
              {selectedTicket.suggested_resolution && (
                <div className="p-4 bg-indigo-950/30 border border-indigo-800/40 rounded-xl space-y-1.5">
                  <span className="text-[10px] font-bold uppercase tracking-wider text-indigo-300">
                    Suggested Action Checklist
                  </span>
                  <p className="text-xs text-slate-200 whitespace-pre-line leading-relaxed">
                    {selectedTicket.suggested_resolution}
                  </p>
                </div>
              )}

              {/* Response Templates */}
              <div className="space-y-2.5">
                <div className="flex items-center justify-between">
                  <span className="text-xs font-bold uppercase tracking-wider text-slate-300">
                    Response Templates
                  </span>
                  <span className="text-[10px] text-slate-400">Static templates</span>
                </div>

                {replyError && (
                  <p className="text-xs text-red-400">{replyError}</p>
                )}

                <div className="space-y-2">
                  {cannedReplies.map((reply, idx) => (
                    <div
                      key={idx}
                      className="p-3 bg-slate-950 border border-slate-800 rounded-xl space-y-2"
                    >
                      <div className="flex flex-wrap items-center justify-between gap-1.5">
                        <span className="text-[10px] font-bold text-indigo-300 uppercase tracking-wider">
                          {reply.tone}
                        </span>
                        <div className="flex items-center gap-1.5">
                          <button
                            type="button"
                            onClick={() => useTemplateInReply(reply.content)}
                            className="px-2 py-0.5 rounded bg-indigo-900/70 hover:bg-indigo-800 text-indigo-200 text-[10px] font-semibold flex items-center gap-1"
                          >
                            <ArrowUpRight className="w-3 h-3" />
                            <span>Use in Reply</span>
                          </button>
                          <button
                            type="button"
                            onClick={() => copyReply(reply.content, idx)}
                            className="px-2 py-0.5 rounded bg-slate-800 hover:bg-slate-700 text-slate-200 text-[10px] flex items-center gap-1"
                          >
                            {copiedIdx === idx ? (
                              <>
                                <Check className="w-3 h-3 text-emerald-400" />
                                <span className="text-emerald-400">Copied</span>
                              </>
                            ) : (
                              <>
                                <Copy className="w-3 h-3" />
                                <span>Copy</span>
                              </>
                            )}
                          </button>
                        </div>
                      </div>
                      <p className="text-xs text-slate-300 leading-relaxed">{reply.content}</p>
                    </div>
                  ))}
                </div>
              </div>
            </div>
          ) : (
            <div className="flex-1 flex items-center justify-center text-slate-400 text-xs">
              Select a ticket to view triage controls, runbooks and replies.
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

export default function AgentCommandCenter() {
  return (
    <ProtectedRoute allowedRoles={["agent", "admin"]}>
      <AgentCommandCenterContent />
    </ProtectedRoute>
  );
}
