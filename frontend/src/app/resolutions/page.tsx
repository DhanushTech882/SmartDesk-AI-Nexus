"use client";

import React, { useState, useEffect, useCallback } from "react";
import {
  CheckCircle2,
  XCircle,
  Mail,
  Lock,
  RefreshCw,
  AlertCircle,
  Clock,
  MessageSquare,
  History,
  Send,
  ShieldCheck,
} from "lucide-react";
import { ProtectedRoute } from "@/components/auth/ProtectedRoute";
import { apiFetch } from "@/lib/api";
import { formatLocalDateTime } from "@/lib/constants";

interface PendingResolution {
  resolution_id: string;
  ticket_id: string;
  ticket_number: string;
  ticket_title: string;
  category: string;
  priority: string;
  workflow_stage: string;
  ticket_status: string;
  requester_name: string | null;
  requester_email: string | null;
  assigned_agent_id: string | null;
  assigned_agent_name: string | null;
  assigned_team: string | null;
  submitted_by_name: string | null;
  submitted_by_department: string | null;
  submitted_at: string;
  resolution_summary: string;
  troubleshooting_steps: string;
  resolution_notes: string | null;
  resolution_status: "pending_admin" | "approved" | "rejected";
  admin_comment: string | null;
  final_email_subject: string | null;
  final_email_body: string | null;
  final_email_recipient: string | null;
  final_email_status: "pending" | "sent" | "failed" | null;
  final_email_sent_at: string | null;
  final_email_error: string | null;
}

interface TicketDetailBundle {
  ticket: {
    id: string;
    ticket_number: string;
    title: string;
    description: string;
    workflow_stage: string;
    status: string;
    requester_name: string | null;
    requester_email: string | null;
    assigned_agent_name: string | null;
    final_email_sent_at: string | null;
  };
  comments: Array<{
    id: string;
    author_name: string | null;
    author_role: string | null;
    body: string;
    visibility: string;
    is_internal: boolean;
    created_at: string;
  }>;
  statusHistory: Array<{
    id: string;
    from_status: string | null;
    to_status: string;
    note: string | null;
    created_at: string;
  }>;
  resolutions: Array<{
    id: string;
    status: string;
    resolution_summary: string;
    troubleshooting_steps: string;
    resolution_notes: string | null;
    admin_comment: string | null;
    submitted_by_name: string | null;
    reviewed_by_name: string | null;
    created_at: string;
  }>;
  emailDeliveryLogs: Array<{
    id: string;
    event_type: string;
    recipient_email: string;
    status: string;
    error_message: string | null;
    attempts: number;
    sent_at: string | null;
  }>;
}

function AdminResolutionsContent() {
  const [items, setItems] = useState<PendingResolution[]>([]);
  const [selected, setSelected] = useState<PendingResolution | null>(null);
  const [detail, setDetail] = useState<TicketDetailBundle | null>(null);
  const [loading, setLoading] = useState(true);
  const [detailLoading, setDetailLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [actionMsg, setActionMsg] = useState<string | null>(null);
  const [actionErr, setActionErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  // Admin review inputs
  const [reviewComment, setReviewComment] = useState("");
  const [emailRecipient, setEmailRecipient] = useState("");
  const [emailSubject, setEmailSubject] = useState("");
  const [emailBody, setEmailBody] = useState("");
  const [closeConfirmed, setCloseConfirmed] = useState(false);

  const loadQueue = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const data = await apiFetch<{ resolutions: PendingResolution[] }>("/api/resolutions/pending");
      const list = Array.isArray(data.resolutions) ? data.resolutions : [];
      setItems(list);
      setSelected((prev) => {
        if (!prev) return list[0] || null;
        return list.find((r) => r.resolution_id === prev.resolution_id) || list[0] || null;
      });
    } catch (err: any) {
      setError(err?.message || "Failed to load pending resolutions.");
    } finally {
      setLoading(false);
    }
  }, []);

  const loadDetail = useCallback(async (ticketId: string) => {
    setDetailLoading(true);
    try {
      const data = await apiFetch<TicketDetailBundle>(`/api/tickets/${ticketId}`);
      setDetail(data);
    } catch {
      setDetail(null);
    } finally {
      setDetailLoading(false);
    }
  }, []);

  useEffect(() => {
    loadQueue();
  }, [loadQueue]);

  useEffect(() => {
    setActionMsg(null);
    setActionErr(null);
    setReviewComment("");
    setCloseConfirmed(false);
    if (!selected) {
      setDetail(null);
      setEmailRecipient("");
      setEmailSubject("");
      setEmailBody("");
      return;
    }
    setEmailRecipient(selected.final_email_recipient || selected.requester_email || "");
    setEmailSubject(
      selected.final_email_subject ||
        `Your IT Support Ticket Has Been Resolved – ${selected.ticket_number}`
    );
    setEmailBody(selected.final_email_body || "");
    loadDetail(selected.ticket_id);
  }, [selected?.resolution_id, loadDetail]);

  const handleApprove = async () => {
    if (!selected) return;
    setBusy(true);
    setActionMsg(null);
    setActionErr(null);
    try {
      const data = await apiFetch<{
        message: string;
        finalEmailPreview: { recipientEmail: string; subject: string; body: string };
      }>(`/api/tickets/${selected.ticket_id}/approve-resolution`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ adminComment: reviewComment.trim() || null }),
      });
      setEmailRecipient(data.finalEmailPreview.recipientEmail || "");
      setEmailSubject(data.finalEmailPreview.subject || "");
      setEmailBody(data.finalEmailPreview.body || "");
      setActionMsg(data.message);
      await Promise.all([loadQueue(), loadDetail(selected.ticket_id)]);
    } catch (err: any) {
      setActionErr(err?.message || "Failed to approve resolution.");
    } finally {
      setBusy(false);
    }
  };

  const handleReject = async () => {
    if (!selected) return;
    if (reviewComment.trim().length < 3) {
      setActionErr("Please provide feedback explaining why the resolution is returned to the Agent.");
      return;
    }
    setBusy(true);
    setActionMsg(null);
    setActionErr(null);
    try {
      const data = await apiFetch<{ message: string }>(
        `/api/tickets/${selected.ticket_id}/reject-resolution`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ adminComment: reviewComment.trim() }),
        }
      );
      setReviewComment("");
      setActionMsg(data.message);
      await loadQueue();
    } catch (err: any) {
      setActionErr(err?.message || "Failed to reject resolution.");
    } finally {
      setBusy(false);
    }
  };

  const handleSendFinalEmail = async () => {
    if (!selected) return;
    setBusy(true);
    setActionMsg(null);
    setActionErr(null);
    try {
      const data = await apiFetch<{ message: string }>(`/api/tickets/${selected.ticket_id}/send-final-email`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          recipientEmail: emailRecipient.trim(),
          subject: emailSubject.trim(),
          body: emailBody.trim(),
        }),
      });
      setActionMsg(data.message);
      await Promise.all([loadQueue(), loadDetail(selected.ticket_id)]);
    } catch (err: any) {
      setActionErr(
        err?.message || "Final email delivery failed. Ticket was NOT closed; fix SMTP issue and retry."
      );
      await Promise.all([loadQueue(), loadDetail(selected.ticket_id)]);
    } finally {
      setBusy(false);
    }
  };

  const handleCloseTicket = async () => {
    if (!selected || !closeConfirmed) return;
    setBusy(true);
    setActionMsg(null);
    setActionErr(null);
    try {
      const data = await apiFetch<{ message: string }>(`/api/tickets/${selected.ticket_id}/close`, {
        method: "POST",
      });
      setActionMsg(data.message);
      setCloseConfirmed(false);
      await loadQueue();
    } catch (err: any) {
      setActionErr(err?.message || "Unable to close ticket.");
    } finally {
      setBusy(false);
    }
  };

  const isEmailSent = selected?.final_email_status === "sent" || Boolean(detail?.ticket?.final_email_sent_at);

  return (
    <div className="space-y-6 max-w-7xl mx-auto">
      <div className="flex flex-wrap items-center justify-between gap-4 bg-slate-900 border border-slate-800 rounded-2xl px-6 py-5 shadow-xl">
        <div className="flex items-center gap-3">
          <div className="p-2.5 bg-purple-950/90 border border-purple-700/60 rounded-xl text-purple-300">
            <ShieldCheck className="w-5 h-5" />
          </div>
          <div>
            <h1 className="text-xl font-extrabold text-white tracking-tight">
              Pending Resolutions & Closure Queue
            </h1>
            <p className="text-xs text-slate-400 mt-0.5">
              Review Agent resolution submissions, return for rework or approve, send the final email via Brevo SMTP, and confirm ticket closure.
            </p>
          </div>
        </div>
        <button
          type="button"
          onClick={loadQueue}
          disabled={loading}
          className="px-4 py-2 rounded-xl bg-slate-800 hover:bg-slate-700 border border-slate-700 text-xs font-semibold text-slate-200 flex items-center gap-2"
        >
          <RefreshCw className={`w-3.5 h-3.5 ${loading ? "animate-spin" : ""}`} />
          <span>Refresh Queue</span>
        </button>
      </div>

      {error && (
        <div role="alert" className="p-4 rounded-xl bg-red-950/70 border border-red-800 text-red-200 text-xs flex items-center gap-2">
          <AlertCircle className="w-4 h-4 text-red-400" />
          <span>{error}</span>
        </div>
      )}
      {actionMsg && (
        <div role="status" className="p-3.5 rounded-xl bg-emerald-950/70 border border-emerald-800 text-emerald-200 text-xs flex items-center gap-2">
          <CheckCircle2 className="w-4 h-4 text-emerald-400" />
          <span>{actionMsg}</span>
        </div>
      )}
      {actionErr && (
        <div role="alert" className="p-3.5 rounded-xl bg-red-950/70 border border-red-800 text-red-200 text-xs flex items-center gap-2">
          <AlertCircle className="w-4 h-4 text-red-400" />
          <span>{actionErr}</span>
        </div>
      )}

      <div className="grid grid-cols-1 lg:grid-cols-12 gap-5">
        {/* Queue List */}
        <div className="lg:col-span-4 bg-slate-900 border border-slate-800 rounded-2xl p-4 space-y-2.5 max-h-[780px] overflow-y-auto">
          <p className="text-xs font-bold uppercase tracking-wider text-slate-400 px-1">
            Awaiting Action ({items.length})
          </p>
          {loading && items.length === 0 ? (
            <div className="py-12 text-center text-xs text-slate-400">Loading queue...</div>
          ) : items.length === 0 ? (
            <div className="py-12 text-center text-xs text-slate-400">
              No resolutions are currently awaiting Admin review or closure.
            </div>
          ) : (
            items.map((item) => {
              const active = selected?.resolution_id === item.resolution_id;
              return (
                <button
                  key={item.resolution_id}
                  type="button"
                  onClick={() => setSelected(item)}
                  className={`w-full text-left p-3.5 rounded-xl border transition-all space-y-1.5 ${
                    active
                      ? "bg-purple-950/50 border-purple-600 shadow-lg"
                      : "bg-slate-950 border-slate-800 hover:border-slate-700"
                  }`}
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-mono text-[11px] font-bold text-cyan-300">
                      {item.ticket_number}
                    </span>
                    <span
                      className={`text-[10px] font-bold px-2 py-0.5 rounded-full uppercase ${
                        item.resolution_status === "approved"
                          ? "bg-emerald-950 text-emerald-300 border border-emerald-800"
                          : "bg-amber-950 text-amber-300 border border-amber-800"
                      }`}
                    >
                      {item.resolution_status === "approved"
                        ? item.final_email_status === "sent"
                          ? "Ready to Close"
                          : "Email Pending"
                        : "Pending Review"}
                    </span>
                  </div>
                  <p className="text-xs font-bold text-white line-clamp-1">{item.ticket_title}</p>
                  <p className="text-[11px] text-slate-400 line-clamp-2">{item.resolution_summary}</p>
                  <p className="text-[10px] text-slate-500">
                    By {item.submitted_by_name || "Agent"} • {formatLocalDateTime(item.submitted_at)}
                  </p>
                </button>
              );
            })
          )}
        </div>

        {/* Detail & Actions */}
        <div className="lg:col-span-8 bg-slate-900 border border-slate-800 rounded-2xl p-6 space-y-5">
          {!selected ? (
            <div className="py-20 text-center text-xs text-slate-400">
              Select a pending resolution from the left queue to inspect and review.
            </div>
          ) : (
            <>
              <div className="border-b border-slate-800 pb-4 flex flex-wrap items-start justify-between gap-3">
                <div>
                  <div className="flex items-center gap-2">
                    <span className="font-mono text-xs font-bold text-cyan-300">{selected.ticket_number}</span>
                    <span className="text-[10px] font-bold px-2 py-0.5 rounded bg-slate-800 text-slate-200">
                      {selected.workflow_stage}
                    </span>
                  </div>
                  <h2 className="text-lg font-extrabold text-white mt-1">{selected.ticket_title}</h2>
                  <p className="text-xs text-slate-400 mt-0.5">
                    Employee: <strong className="text-slate-200">{selected.requester_name || "—"}</strong> ({selected.requester_email || "no email"}) •
                    Agent: <strong className="text-slate-200">{selected.submitted_by_name || selected.assigned_agent_name || "—"}</strong> ({selected.submitted_by_department || selected.assigned_team || "—"})
                  </p>
                </div>
                {detailLoading && <RefreshCw className="w-4 h-4 animate-spin text-slate-400" />}
              </div>

              {/* Submitted Resolution */}
              <div className="grid grid-cols-1 md:grid-cols-2 gap-3 text-xs">
                <div className="p-3.5 rounded-xl bg-slate-950 border border-slate-800 md:col-span-2">
                  <p className="text-[10px] font-bold uppercase text-purple-300 mb-1">Resolution Summary</p>
                  <p className="text-slate-100 whitespace-pre-wrap">{selected.resolution_summary}</p>
                </div>
                <div className="p-3.5 rounded-xl bg-slate-950 border border-slate-800">
                  <p className="text-[10px] font-bold uppercase text-slate-400 mb-1">Troubleshooting Steps</p>
                  <p className="text-slate-200 whitespace-pre-wrap">{selected.troubleshooting_steps || "—"}</p>
                </div>
                <div className="p-3.5 rounded-xl bg-slate-950 border border-slate-800">
                  <p className="text-[10px] font-bold uppercase text-slate-400 mb-1">Resolution Notes</p>
                  <p className="text-slate-200 whitespace-pre-wrap">{selected.resolution_notes || "—"}</p>
                </div>
              </div>

              {/* Approve / Reject Controls (when pending_admin) */}
              {selected.resolution_status === "pending_admin" && (
                <div className="p-4 rounded-xl bg-slate-950 border border-purple-800/70 space-y-3">
                  <p className="text-xs font-extrabold uppercase tracking-wider text-purple-300">
                    Admin Review Decision
                  </p>
                  <textarea
                    rows={2}
                    value={reviewComment}
                    onChange={(e) => setReviewComment(e.target.value)}
                    placeholder="Optional note on approval, OR required feedback when rejecting / returning to Agent..."
                    className="w-full px-3 py-2 rounded-lg bg-slate-900 border border-slate-700 text-xs text-white placeholder-slate-500 focus:outline-none focus:border-purple-500"
                  />
                  <div className="flex flex-wrap gap-2">
                    <button
                      type="button"
                      disabled={busy}
                      onClick={handleApprove}
                      className="px-4 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-500 disabled:opacity-50 text-white text-xs font-bold flex items-center gap-1.5"
                    >
                      <CheckCircle2 className="w-4 h-4" />
                      <span>Approve Resolution</span>
                    </button>
                    <button
                      type="button"
                      disabled={busy}
                      onClick={handleReject}
                      className="px-4 py-2 rounded-xl bg-rose-900/80 hover:bg-rose-800 border border-rose-700 disabled:opacity-50 text-rose-100 text-xs font-bold flex items-center gap-1.5"
                    >
                      <XCircle className="w-4 h-4" />
                      <span>Reject & Return to IN_PROGRESS</span>
                    </button>
                  </div>
                </div>
              )}

              {/* Final Resolution Email Preview & Closure (when approved) */}
              {selected.resolution_status === "approved" && (
                <div className="p-4 rounded-xl bg-slate-950 border border-emerald-800/70 space-y-3">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <p className="text-xs font-extrabold uppercase tracking-wider text-emerald-300 flex items-center gap-1.5">
                      <Mail className="w-4 h-4" />
                      <span>Final Resolution Email Preview</span>
                    </p>
                    {selected.final_email_status === "sent" && (
                      <span className="text-[10px] font-bold px-2 py-0.5 rounded bg-emerald-950 text-emerald-300 border border-emerald-700">
                        SMTP ACCEPTED
                      </span>
                    )}
                    {selected.final_email_status === "failed" && (
                      <span className="text-[10px] font-bold px-2 py-0.5 rounded bg-red-950 text-red-300 border border-red-700">
                        SMTP FAILED — RETRY SAFE
                      </span>
                    )}
                  </div>

                  {selected.final_email_error && (
                    <p className="text-[11px] text-red-300 bg-red-950/60 border border-red-800 rounded-lg p-2">
                      Last error: {selected.final_email_error}
                    </p>
                  )}

                  <div className="space-y-2 text-xs">
                    <div>
                      <label className="block text-[10px] font-semibold text-slate-400 mb-1">Employee Recipient Email</label>
                      <input
                        type="email"
                        value={emailRecipient}
                        disabled={isEmailSent}
                        onChange={(e) => setEmailRecipient(e.target.value)}
                        className="w-full px-3 py-2 rounded-lg bg-slate-900 border border-slate-700 text-white disabled:opacity-60"
                      />
                    </div>
                    <div>
                      <label className="block text-[10px] font-semibold text-slate-400 mb-1">Subject</label>
                      <input
                        type="text"
                        value={emailSubject}
                        disabled={isEmailSent}
                        onChange={(e) => setEmailSubject(e.target.value)}
                        className="w-full px-3 py-2 rounded-lg bg-slate-900 border border-slate-700 text-white disabled:opacity-60"
                      />
                    </div>
                    <div>
                      <label className="block text-[10px] font-semibold text-slate-400 mb-1">Message Body (Editable before sending)</label>
                      <textarea
                        rows={8}
                        value={emailBody}
                        disabled={isEmailSent}
                        onChange={(e) => setEmailBody(e.target.value)}
                        className="w-full px-3 py-2 rounded-lg bg-slate-900 border border-slate-700 text-white font-mono text-[11px] disabled:opacity-60"
                      />
                    </div>
                  </div>

                  <div className="flex flex-wrap items-center gap-3 pt-1">
                    <button
                      type="button"
                      disabled={busy || isEmailSent}
                      onClick={handleSendFinalEmail}
                      className="px-4 py-2 rounded-xl bg-cyan-600 hover:bg-cyan-500 disabled:opacity-40 text-white text-xs font-bold flex items-center gap-1.5"
                    >
                      <Send className="w-3.5 h-3.5" />
                      <span>{selected.final_email_status === "failed" ? "RETRY FINAL RESOLUTION EMAIL" : "SEND FINAL RESOLUTION EMAIL"}</span>
                    </button>
                  </div>

                  <div className="border-t border-slate-800 pt-3 space-y-2">
                    <label className="flex items-center gap-2 text-xs text-slate-300">
                      <input
                        type="checkbox"
                        checked={closeConfirmed}
                        disabled={!isEmailSent}
                        onChange={(e) => setCloseConfirmed(e.target.checked)}
                      />
                      <span>I confirm the final email has been delivered and approve closing {selected.ticket_number}.</span>
                    </label>
                    <button
                      type="button"
                      disabled={busy || !isEmailSent || !closeConfirmed}
                      onClick={handleCloseTicket}
                      className="px-4 py-2 rounded-xl bg-emerald-700 hover:bg-emerald-600 disabled:opacity-40 text-white text-xs font-bold flex items-center gap-1.5"
                    >
                      <Lock className="w-3.5 h-3.5" />
                      <span>CONFIRM & CLOSE TICKET</span>
                    </button>
                  </div>
                </div>
              )}

              {/* Full Conversation & Resolution History */}
              {detail && (
                <div className="grid grid-cols-1 md:grid-cols-2 gap-4 pt-2 border-t border-slate-800">
                  <div className="space-y-2">
                    <p className="text-xs font-bold uppercase tracking-wider text-slate-400 flex items-center gap-1.5">
                      <MessageSquare className="w-3.5 h-3.5" />
                      <span>Complete Conversation ({detail.comments.length})</span>
                    </p>
                    <div className="space-y-1.5 max-h-52 overflow-y-auto">
                      {detail.comments.length === 0 ? (
                        <p className="text-[11px] text-slate-500">No messages recorded.</p>
                      ) : (
                        detail.comments.map((c) => (
                          <div key={c.id} className="p-2.5 rounded-lg bg-slate-950 border border-slate-800 text-[11px]">
                            <div className="flex justify-between gap-2 text-[10px] text-slate-400">
                              <span className="font-bold text-slate-200">{c.author_name || "User"} ({c.visibility})</span>
                              <span>{formatLocalDateTime(c.created_at)}</span>
                            </div>
                            <p className="text-slate-300 mt-1 whitespace-pre-wrap">{c.body}</p>
                          </div>
                        ))
                      )}
                    </div>
                  </div>

                  <div className="space-y-2">
                    <p className="text-xs font-bold uppercase tracking-wider text-slate-400 flex items-center gap-1.5">
                      <History className="w-3.5 h-3.5" />
                      <span>Resolution Attempts ({detail.resolutions.length})</span>
                    </p>
                    <div className="space-y-1.5 max-h-52 overflow-y-auto">
                      {detail.resolutions.map((r) => (
                        <div key={r.id} className="p-2.5 rounded-lg bg-slate-950 border border-slate-800 text-[11px]">
                          <div className="flex justify-between text-[10px]">
                            <span className="font-bold uppercase text-purple-300">{r.status}</span>
                            <span className="text-slate-500">{formatLocalDateTime(r.created_at)}</span>
                          </div>
                          <p className="text-slate-200 mt-1">{r.resolution_summary}</p>
                          {r.admin_comment && (
                            <p className="text-amber-300 mt-1 text-[10px]">Admin: {r.admin_comment}</p>
                          )}
                        </div>
                      ))}
                    </div>
                  </div>
                </div>
              )}

              {/* Email Delivery Logs */}
              {detail && detail.emailDeliveryLogs && detail.emailDeliveryLogs.length > 0 && (
                <div className="space-y-1.5 pt-2 border-t border-slate-800">
                  <p className="text-[10px] font-bold uppercase tracking-wider text-slate-400 flex items-center gap-1.5">
                    <Clock className="w-3 h-3" />
                    <span>Email Delivery Log</span>
                  </p>
                  <div className="space-y-1 max-h-32 overflow-y-auto">
                    {detail.emailDeliveryLogs.map((el) => (
                      <div key={el.id} className="text-[10px] flex flex-wrap justify-between gap-2 bg-slate-950 border border-slate-800 rounded px-2.5 py-1.5 text-slate-300">
                        <span>
                          <strong className={el.status === "sent" ? "text-emerald-400" : "text-red-400"}>{el.status.toUpperCase()}</strong> • {el.event_type} → {el.recipient_email} (attempts: {el.attempts})
                        </span>
                        <span className="text-slate-500">{el.error_message || formatLocalDateTime(el.sent_at)}</span>
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </>
          )}
        </div>
      </div>
    </div>
  );
}

export default function AdminResolutionsPage() {
  return (
    <ProtectedRoute allowedRoles={["admin"]}>
      <AdminResolutionsContent />
    </ProtectedRoute>
  );
}
