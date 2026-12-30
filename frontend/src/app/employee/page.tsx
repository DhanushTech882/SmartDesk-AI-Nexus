"use client";

import React, { useState, useEffect, useCallback, useMemo } from "react";
import Link from "next/link";
import { useAuth } from "@/context/AuthContext";
import { ProtectedRoute } from "@/components/auth/ProtectedRoute";
import { apiFetch } from "@/lib/api";
import {
  CATEGORIES,
  PRIORITIES,
  STATUSES,
  formatLocalDateTime,
  formatRelativeRemaining,
} from "@/lib/constants";
import {
  Send,
  Clock,
  CheckCircle2,
  AlertCircle,
  FileText,
  Wifi,
  Lock,
  Laptop,
  ArrowRight,
  ShieldCheck,
  RefreshCw,
  Sparkles,
  Search,
  Bell,
  User,
  Mic,
  History,
  MessageSquare,
  X,
  Lightbulb,
  AlertTriangle,
  Inbox,
} from "lucide-react";

interface Ticket {
  id: string;
  ticket_number: string;
  title: string;
  category: string;
  priority: string;
  status: string;
  workflow_stage?: string | null;
  description?: string;
  summary?: string | null;
  assigned_team?: string | null;
  assigned_agent_name?: string | null;
  created_at: string;
  updated_at?: string;
  sla_started_at?: string | null;
  sla_response_due_at?: string | null;
  sla_due_at?: string | null;
  sla_first_responded_at?: string | null;
  sla_resolved_at?: string | null;
  sla_breached?: boolean;
  sla_response_breached?: boolean;
  sla_paused_at?: string | null;
  sla_pause_reason?: string | null;
}

interface TicketComment {
  id: string;
  author_name?: string | null;
  author_role?: string | null;
  body: string;
  is_internal: boolean;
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

interface TicketDetailsResponse {
  ticket: Ticket;
  comments: TicketComment[];
  statusHistory: StatusHistoryEntry[];
  resolutions?: Array<{
    id: string;
    status: string;
    resolution_summary: string;
    troubleshooting_steps: string;
    reviewed_at?: string | null;
  }>;
}

interface SuggestionsResponse {
  source: string;
  summary: string;
  suggestions: string[];
  selfServiceTips: string[];
}

interface NotificationItem {
  id: string;
  kind: "advisory" | "ticket_notification" | "comment" | "status_change";
  severity: string;
  title: string;
  message: string;
  affectedService?: string | null;
  ticketId?: string | null;
  ticketNumber?: string | null;
  createdAt: string;
}

type PortalTab = "new" | "tickets" | "history" | "notifications" | "profile";

const RESOLVED_SET = new Set(["Resolved", "Resolved (Autonomous)", "Closed"]);

function getStatusBadgeClasses(status: string): string {
  if (RESOLVED_SET.has(status)) {
    return "bg-emerald-950/80 text-emerald-300 border border-emerald-800";
  }
  if (status === "In Progress") {
    return "bg-cyan-950/80 text-cyan-300 border border-cyan-800";
  }
  if (status === "Pending") {
    return "bg-amber-950/80 text-amber-300 border border-amber-800";
  }
  return "bg-indigo-950/80 text-indigo-300 border border-indigo-800";
}

function getPriorityBadgeClasses(priority: string): string {
  if (priority === "Critical") return "bg-red-950/90 text-red-300 border border-red-800";
  if (priority === "High") return "bg-rose-950/80 text-rose-300 border border-rose-800";
  if (priority === "Medium") return "bg-amber-950/70 text-amber-300 border border-amber-800/80";
  return "bg-slate-800 text-slate-300 border border-slate-700";
}

function EmployeePortalContent() {
  const { user, companyName, updateProfile } = useAuth();
  const [activeTab, setActiveTab] = useState<PortalTab>("new");
  const [nowTick, setNowTick] = useState<number>(() => Date.now());

  // New ticket form state
  const [ticketTitle, setTicketTitle] = useState("");
  const [ticketCategory, setTicketCategory] = useState<string>("Application Support");
  const [ticketPriority, setTicketPriority] = useState<string>("Medium");
  const [ticketDescription, setTicketDescription] = useState("");
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [submitSuccess, setSubmitSuccess] = useState<string | null>(null);
  const [submitError, setSubmitError] = useState<string | null>(null);

  // All personal tickets for KPI cards & History
  const [allTickets, setAllTickets] = useState<Ticket[]>([]);
  const [filteredTickets, setFilteredTickets] = useState<Ticket[]>([]);
  const [isLoadingTickets, setIsLoadingTickets] = useState(false);
  const [ticketsError, setTicketsError] = useState<string | null>(null);

  // Server-backed search & filters
  const [searchQuery, setSearchQuery] = useState("");
  const [statusFilter, setStatusFilter] = useState("All");
  const [priorityFilter, setPriorityFilter] = useState("All");
  const [categoryFilter, setCategoryFilter] = useState("All");

  // Ticket detail drawer / modal state
  const [selectedTicketId, setSelectedTicketId] = useState<string | null>(null);
  const [ticketDetail, setTicketDetail] = useState<TicketDetailsResponse | null>(null);
  const [isLoadingDetail, setIsLoadingDetail] = useState(false);
  const [detailError, setDetailError] = useState<string | null>(null);

  // Comments reply state
  const [replyBody, setReplyBody] = useState("");
  const [isSendingReply, setIsSendingReply] = useState(false);
  const [replyError, setReplyError] = useState<string | null>(null);
  const [replySuccess, setReplySuccess] = useState<string | null>(null);

  // AI self-service suggestions state
  const [suggestions, setSuggestions] = useState<SuggestionsResponse | null>(null);
  const [isLoadingSuggestions, setIsLoadingSuggestions] = useState(false);
  const [suggestionsError, setSuggestionsError] = useState<string | null>(null);

  // Personal notifications + portal advisories
  const [notifications, setNotifications] = useState<NotificationItem[]>([]);
  const [isLoadingNotifications, setIsLoadingNotifications] = useState(false);
  const [notificationsError, setNotificationsError] = useState<string | null>(null);

  // Profile form state (only allowed editable fields)
  const [profileFullName, setProfileFullName] = useState(user?.fullName || user?.name || "");
  const [profileDepartment, setProfileDepartment] = useState(user?.department || "General");
  const [profileEmployeeCode, setProfileEmployeeCode] = useState(user?.employeeCode || "");
  const [isSavingProfile, setIsSavingProfile] = useState(false);
  const [profileError, setProfileError] = useState<string | null>(null);
  const [profileSuccess, setProfileSuccess] = useState<string | null>(null);

  const quickPresets = [
    {
      title: "VPN keeps disconnecting every 5 minutes",
      category: "Networking",
      priority: "High",
      desc: "Unable to reach internal staging server. TAP adapter error on Windows 11.",
      icon: Wifi,
    },
    {
      title: "Okta MFA token expired / Locked out of email",
      category: "Accounts",
      priority: "High",
      desc: "Received multiple push prompts and now my corporate single sign-on is locked.",
      icon: Lock,
    },
    {
      title: "Laptop thermal throttling and fan noise",
      category: "Hardware",
      priority: "Medium",
      desc: "Workstation becomes unresponsive during builds. High CPU temperature.",
      icon: Laptop,
    },
  ];

  // Live SLA countdown refresh every 30s
  useEffect(() => {
    const id = setInterval(() => setNowTick(Date.now()), 30000);
    return () => clearInterval(id);
  }, []);

  useEffect(() => {
    if (user) {
      setProfileFullName(user.fullName || user.name || "");
      setProfileDepartment(user.department || "General");
      setProfileEmployeeCode(user.employeeCode || "");
    }
  }, [user]);

  const fetchAllTickets = useCallback(async () => {
    setIsLoadingTickets(true);
    setTicketsError(null);
    try {
      const data = await apiFetch<{ success: boolean; tickets: Ticket[] }>("/api/tickets?limit=200");
      setAllTickets(Array.isArray(data.tickets) ? data.tickets : []);
    } catch (err: any) {
      setTicketsError(err?.message || "Failed to load your tickets.");
    } finally {
      setIsLoadingTickets(false);
    }
  }, []);

  const fetchFilteredTickets = useCallback(async () => {
    const params = new URLSearchParams();
    params.set("limit", "100");
    if (searchQuery.trim()) params.set("search", searchQuery.trim());
    if (statusFilter !== "All") params.set("status", statusFilter);
    if (priorityFilter !== "All") params.set("priority", priorityFilter);
    if (categoryFilter !== "All") params.set("category", categoryFilter);

    setIsLoadingTickets(true);
    setTicketsError(null);
    try {
      const data = await apiFetch<{ success: boolean; tickets: Ticket[] }>(`/api/tickets?${params.toString()}`);
      setFilteredTickets(Array.isArray(data.tickets) ? data.tickets : []);
    } catch (err: any) {
      setTicketsError(err?.message || "Failed to filter your tickets.");
    } finally {
      setIsLoadingTickets(false);
    }
  }, [searchQuery, statusFilter, priorityFilter, categoryFilter]);

  const fetchNotifications = useCallback(async () => {
    setIsLoadingNotifications(true);
    setNotificationsError(null);
    try {
      const data = await apiFetch<{ success: boolean; notifications: NotificationItem[] }>("/api/notifications");
      setNotifications(Array.isArray(data.notifications) ? data.notifications : []);
    } catch (err: any) {
      setNotificationsError(err?.message || "Failed to load notifications.");
    } finally {
      setIsLoadingNotifications(false);
    }
  }, []);

  useEffect(() => {
    fetchAllTickets();
    fetchNotifications();
  }, [fetchAllTickets, fetchNotifications]);

  useEffect(() => {
    const handle = setTimeout(() => {
      fetchFilteredTickets();
    }, 200);
    return () => clearTimeout(handle);
  }, [fetchFilteredTickets]);

  const openTicketDetail = useCallback(async (ticketId: string) => {
    setSelectedTicketId(ticketId);
    setTicketDetail(null);
    setDetailError(null);
    setSuggestions(null);
    setSuggestionsError(null);
    setReplyBody("");
    setReplyError(null);
    setReplySuccess(null);
    setIsLoadingDetail(true);
    try {
      const data = await apiFetch<{ success: boolean } & TicketDetailsResponse>(`/api/tickets/${ticketId}`);
      setTicketDetail({
        ticket: data.ticket,
        comments: Array.isArray(data.comments) ? data.comments : [],
        statusHistory: Array.isArray(data.statusHistory) ? data.statusHistory : [],
        resolutions: Array.isArray(data.resolutions) ? data.resolutions : [],
      });
    } catch (err: any) {
      setDetailError(err?.message || "Could not load ticket details.");
    } finally {
      setIsLoadingDetail(false);
    }
  }, []);

  const closeTicketDetail = () => {
    setSelectedTicketId(null);
    setTicketDetail(null);
    setSuggestions(null);
    setReplyBody("");
    setReplyError(null);
    setReplySuccess(null);
  };

  const handleLoadSuggestions = async () => {
    if (!selectedTicketId) return;
    setIsLoadingSuggestions(true);
    setSuggestionsError(null);
    try {
      const data = await apiFetch<{ success: boolean } & SuggestionsResponse>(
        `/api/tickets/${selectedTicketId}/suggestions`
      );
      setSuggestions({
        source: data.source,
        summary: data.summary,
        suggestions: Array.isArray(data.suggestions) ? data.suggestions : [],
        selfServiceTips: Array.isArray(data.selfServiceTips) ? data.selfServiceTips : [],
      });
    } catch (err: any) {
      setSuggestionsError(err?.message || "Failed to load AI support suggestions.");
    } finally {
      setIsLoadingSuggestions(false);
    }
  };

  const handleSendReply = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedTicketId || !replyBody.trim()) return;
    setIsSendingReply(true);
    setReplyError(null);
    setReplySuccess(null);
    try {
      const data = await apiFetch<{ success: boolean; comment: TicketComment }>(
        `/api/tickets/${selectedTicketId}/comments`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ body: replyBody.trim() }),
        }
      );
      setTicketDetail((prev) =>
        prev
          ? {
              ...prev,
              comments: [...prev.comments, data.comment],
            }
          : prev
      );
      setReplyBody("");
      setReplySuccess("Reply posted to ticket thread.");
    } catch (err: any) {
      setReplyError(err?.message || "Failed to post reply.");
    } finally {
      setIsSendingReply(false);
    }
  };

  const handleApplyPreset = (p: (typeof quickPresets)[0]) => {
    setTicketTitle(p.title);
    setTicketCategory(p.category);
    setTicketPriority(p.priority);
    setTicketDescription(p.desc);
    setSubmitError(null);
    setSubmitSuccess(null);
  };

  const handleSubmitTicket = async (e: React.FormEvent) => {
    e.preventDefault();
    setSubmitSuccess(null);
    setSubmitError(null);

    if (ticketTitle.trim().length < 3) {
      setSubmitError("Ticket title must be at least 3 characters.");
      return;
    }
    if (ticketDescription.trim().length < 5) {
      setSubmitError("Please describe the issue (at least 5 characters).");
      return;
    }

    setIsSubmitting(true);
    try {
      const created = await apiFetch<{ ticketNumber?: string; ticketId?: string }>("/api/tickets", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          title: ticketTitle.trim(),
          category: ticketCategory,
          priority: ticketPriority,
          description: ticketDescription.trim(),
        }),
      });
      const displayId = created.ticketNumber || created.ticketId;
      setSubmitSuccess(`Ticket #${displayId} submitted successfully.`);
      setTicketTitle("");
      setTicketDescription("");
      await Promise.all([fetchAllTickets(), fetchFilteredTickets(), fetchNotifications()]);
    } catch (err: any) {
      setSubmitError(err?.message || "Could not submit ticket. Please retry.");
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleSaveProfile = async (e: React.FormEvent) => {
    e.preventDefault();
    setProfileError(null);
    setProfileSuccess(null);
    if (profileFullName.trim().length < 2) {
      setProfileError("Full name must be at least 2 characters.");
      return;
    }
    if (profileDepartment.trim().length < 1) {
      setProfileError("Department is required.");
      return;
    }

    setIsSavingProfile(true);
    try {
      await updateProfile({
        fullName: profileFullName.trim(),
        department: profileDepartment.trim(),
        employeeCode: profileEmployeeCode.trim() || null,
      });
      setProfileSuccess("Profile updated successfully.");
    } catch (err: any) {
      setProfileError(err?.message || "Failed to update profile.");
    } finally {
      setIsSavingProfile(false);
    }
  };

  const kpis = useMemo(() => {
    const total = allTickets.length;
    const active = allTickets.filter((t) => !RESOLVED_SET.has(t.status)).length;
    const resolved = allTickets.filter((t) => RESOLVED_SET.has(t.status)).length;
    const slaBreached = allTickets.filter((t) => Boolean(t.sla_breached)).length;
    const slaDueSoon = allTickets.filter((t) => {
      if (RESOLVED_SET.has(t.status) || t.sla_paused_at || t.sla_breached || !t.sla_due_at) return false;
      const diffMs = new Date(t.sla_due_at).getTime() - nowTick;
      return diffMs > 0 && diffMs <= 2 * 3600 * 1000;
    }).length;
    return { total, active, resolved, slaBreached, slaDueSoon };
  }, [allTickets, nowTick]);

  const advisories = useMemo(
    () => notifications.filter((n) => n.kind === "advisory").slice(0, 2),
    [notifications]
  );

  const historyTickets = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return allTickets.filter((t) => {
      if (!RESOLVED_SET.has(t.status)) return false;
      if (!q) return true;
      return (
        t.ticket_number.toLowerCase().includes(q) ||
        t.title.toLowerCase().includes(q) ||
        t.category.toLowerCase().includes(q)
      );
    });
  }, [allTickets, searchQuery]);

  const renderSlaBadge = (t: Ticket) => {
    if (RESOLVED_SET.has(t.status)) {
      return (
        <span className="px-2 py-0.5 rounded text-[10px] font-bold bg-emerald-950/70 text-emerald-300 border border-emerald-800/80">
          {t.sla_breached ? "Resolved (Past SLA)" : "SLA Met"}
        </span>
      );
    }
    if (t.sla_paused_at) {
      return (
        <span className="px-2 py-0.5 rounded text-[10px] font-bold bg-amber-950 text-amber-300 border border-amber-800">
          SLA Paused
        </span>
      );
    }
    if (t.sla_breached) {
      return (
        <span className="px-2 py-0.5 rounded text-[10px] font-bold bg-red-950 text-red-300 border border-red-800">
          SLA Breached
        </span>
      );
    }
    if (t.sla_due_at) {
      const remaining = formatRelativeRemaining(t.sla_due_at);
      return (
        <span className="px-2 py-0.5 rounded text-[10px] font-bold bg-cyan-950/70 text-cyan-300 border border-cyan-800/80">
          {remaining}
        </span>
      );
    }
    return null;
  };

  return (
    <div className="space-y-6 animate-in fade-in duration-300">
      {/* Active Advisory Banners */}
      {advisories.length > 0 && (
        <div className="space-y-2">
          {advisories.map((b) => (
            <div
              key={b.id}
              className="p-4 rounded-xl bg-amber-950/90 border border-amber-700 text-amber-100 text-xs flex items-start justify-between gap-4"
            >
              <div>
                <p className="font-bold">
                  [{b.severity}] {b.title}
                </p>
                <p className="text-amber-200/90 mt-0.5">{b.message}</p>
              </div>
              <span className="text-[10px] text-amber-300/80 whitespace-nowrap">
                {formatLocalDateTime(b.createdAt)}
              </span>
            </div>
          ))}
        </div>
      )}

      {/* Welcome Banner */}
      <div className="relative overflow-hidden rounded-3xl bg-gradient-to-r from-slate-900 via-indigo-950/80 to-slate-900 border border-slate-800 p-7 shadow-2xl">
        <div className="relative z-10 flex flex-col lg:flex-row lg:items-center justify-between gap-5">
          <div className="max-w-2xl">
            <div className="inline-flex items-center gap-2 px-3 py-1 rounded-full bg-cyan-500/10 border border-cyan-500/30 text-cyan-400 text-xs font-semibold mb-3">
              <Sparkles className="w-3.5 h-3.5" />
              <span>{companyName} Employee Self-Service Portal</span>
            </div>
            <h1 className="text-2xl sm:text-3xl font-extrabold text-white tracking-tight">
              Hi {user?.fullName || user?.name}, how can IT support you today?
            </h1>
            <p className="text-sm text-slate-300 mt-2 leading-relaxed">
              Submit support requests, record voice notes, track your personal SLA status, and reply directly to IT agents. Sensitive text data is automatically redacted before storage.
            </p>
          </div>
          <div className="flex flex-wrap gap-2.5 shrink-0">
            <Link
              href="/"
              className="px-4 py-2.5 rounded-xl bg-cyan-600 hover:bg-cyan-500 text-white text-xs font-bold flex items-center gap-2 transition-colors shadow-lg shadow-cyan-900/30"
            >
              <Mic className="w-4 h-4" />
              <span>Voice Intake Studio</span>
            </Link>
            <button
              type="button"
              onClick={() => setActiveTab("new")}
              className="px-4 py-2.5 rounded-xl bg-slate-800 hover:bg-slate-700 border border-slate-700 text-white text-xs font-bold flex items-center gap-2 transition-colors"
            >
              <FileText className="w-4 h-4" />
              <span>Create Ticket</span>
            </button>
          </div>
        </div>
      </div>

      {/* Overview KPI Cards */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-4">
        <button
          type="button"
          onClick={() => {
            setStatusFilter("All");
            setActiveTab("tickets");
          }}
          className="text-left rounded-2xl bg-slate-900/95 border border-slate-800 hover:border-indigo-500/60 p-5 transition-colors"
        >
          <div className="flex items-center justify-between text-slate-400 text-xs font-semibold">
            <span>My Total Tickets</span>
            <FileText className="w-4 h-4 text-indigo-400" />
          </div>
          <p className="text-2xl font-extrabold text-white mt-2">{kpis.total}</p>
          <p className="text-[11px] text-slate-400 mt-1">Strictly scoped to your account</p>
        </button>

        <button
          type="button"
          onClick={() => {
            setStatusFilter("Open");
            setActiveTab("tickets");
          }}
          className="text-left rounded-2xl bg-slate-900/95 border border-slate-800 hover:border-cyan-500/60 p-5 transition-colors"
        >
          <div className="flex items-center justify-between text-slate-400 text-xs font-semibold">
            <span>Active Requests</span>
            <Clock className="w-4 h-4 text-cyan-400" />
          </div>
          <p className="text-2xl font-extrabold text-white mt-2">{kpis.active}</p>
          <p className="text-[11px] text-slate-400 mt-1">Open, Pending, or In Progress</p>
        </button>

        <button
          type="button"
          onClick={() => setActiveTab("history")}
          className="text-left rounded-2xl bg-slate-900/95 border border-slate-800 hover:border-emerald-500/60 p-5 transition-colors"
        >
          <div className="flex items-center justify-between text-slate-400 text-xs font-semibold">
            <span>Resolved Tickets</span>
            <CheckCircle2 className="w-4 h-4 text-emerald-400" />
          </div>
          <p className="text-2xl font-extrabold text-white mt-2">{kpis.resolved}</p>
          <p className="text-[11px] text-slate-400 mt-1">View completed ticket history</p>
        </button>

        <button
          type="button"
          onClick={() => setActiveTab("notifications")}
          className="text-left rounded-2xl bg-slate-900/95 border border-slate-800 hover:border-amber-500/60 p-5 transition-colors"
        >
          <div className="flex items-center justify-between text-slate-400 text-xs font-semibold">
            <span>SLA & Updates</span>
            {kpis.slaBreached > 0 ? (
              <AlertTriangle className="w-4 h-4 text-rose-400" />
            ) : (
              <Bell className="w-4 h-4 text-amber-400" />
            )}
          </div>
          <p className="text-2xl font-extrabold text-white mt-2">{notifications.length}</p>
          <p className="text-[11px] text-slate-400 mt-1">
            {kpis.slaBreached > 0
              ? `${kpis.slaBreached} SLA breached`
              : kpis.slaDueSoon > 0
              ? `${kpis.slaDueSoon} due within 2h`
              : "All active SLAs on track"}
          </p>
        </button>
      </div>

      {/* Navigation Tabs */}
      <div className="flex flex-wrap items-center gap-2 border-b border-slate-800 pb-2">
        {(
          [
            { id: "new", label: "Create Ticket", icon: FileText },
            { id: "tickets", label: `My Tickets (${allTickets.length})`, icon: Clock },
            { id: "history", label: `Ticket History (${kpis.resolved})`, icon: History },
            { id: "notifications", label: `Notifications (${notifications.length})`, icon: Bell },
            { id: "profile", label: "Profile", icon: User },
          ] as Array<{ id: PortalTab; label: string; icon: React.ComponentType<{ className?: string }> }>
        ).map((tab) => {
          const Icon = tab.icon;
          const isActive = activeTab === tab.id;
          return (
            <button
              key={tab.id}
              type="button"
              onClick={() => setActiveTab(tab.id)}
              className={`flex items-center gap-2 px-4 py-2.5 rounded-xl font-bold text-xs tracking-wide transition-all ${
                isActive
                  ? "bg-indigo-600 text-white shadow-lg shadow-indigo-600/25"
                  : "text-slate-600 hover:text-slate-900 hover:bg-slate-200/70"
              }`}
            >
              <Icon className="w-4 h-4" />
              <span>{tab.label}</span>
            </button>
          );
        })}
      </div>

      {/* Tab 1: Create Ticket */}
      {activeTab === "new" && (
        <div className="grid grid-cols-1 lg:grid-cols-3 gap-8">
          <div className="lg:col-span-2 space-y-6">
            <div className="rounded-2xl bg-slate-900/95 border border-slate-800 p-6 space-y-5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h2 className="text-base font-bold text-white">Submit a Support Request</h2>
                <span className="text-[11px] text-slate-400">
                  Requester: <strong className="text-cyan-400">{user?.email}</strong>
                </span>
              </div>

              {submitSuccess && (
                <div role="status" className="p-4 rounded-xl bg-emerald-950/60 border border-emerald-800/80 text-emerald-300 text-xs flex items-center gap-3">
                  <CheckCircle2 className="w-5 h-5 text-emerald-400 shrink-0" />
                  <span>{submitSuccess}</span>
                </div>
              )}

              {submitError && (
                <div role="alert" className="p-4 rounded-xl bg-red-950/60 border border-red-800/80 text-red-200 text-xs flex items-center gap-3">
                  <AlertCircle className="w-5 h-5 text-red-400 shrink-0" />
                  <span>{submitError}</span>
                </div>
              )}

              <form onSubmit={handleSubmitTicket} className="space-y-4">
                <div>
                  <label className="block text-xs font-semibold text-slate-300 mb-1.5">
                    Issue Title / Summary *
                  </label>
                  <input
                    type="text"
                    required
                    value={ticketTitle}
                    onChange={(e) => setTicketTitle(e.target.value)}
                    placeholder="e.g. Cannot access corporate VPN"
                    className="w-full px-4 py-2.5 rounded-xl bg-slate-950 border border-slate-800 text-sm text-white placeholder-slate-500 focus:outline-none focus:border-indigo-500 transition-colors"
                  />
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
                  <div>
                    <label className="block text-xs font-semibold text-slate-300 mb-1.5">
                      Category
                    </label>
                    <select
                      value={ticketCategory}
                      onChange={(e) => setTicketCategory(e.target.value)}
                      className="w-full px-3 py-2.5 rounded-xl bg-slate-950 border border-slate-800 text-sm text-white focus:outline-none focus:border-indigo-500"
                    >
                      {CATEGORIES.map((cat) => (
                        <option key={cat} value={cat}>
                          {cat}
                        </option>
                      ))}
                    </select>
                  </div>

                  <div>
                    <label className="block text-xs font-semibold text-slate-300 mb-1.5">
                      Priority
                    </label>
                    <select
                      value={ticketPriority}
                      onChange={(e) => setTicketPriority(e.target.value)}
                      className="w-full px-3 py-2.5 rounded-xl bg-slate-950 border border-slate-800 text-sm text-white focus:outline-none focus:border-indigo-500"
                    >
                      {PRIORITIES.map((p) => (
                        <option key={p} value={p}>
                          {p}
                        </option>
                      ))}
                    </select>
                  </div>

                  <div>
                    <label className="block text-xs font-semibold text-slate-300 mb-1.5">
                      Department
                    </label>
                    <input
                      type="text"
                      disabled
                      value={user?.department || ""}
                      className="w-full px-3 py-2.5 rounded-xl bg-slate-950/60 border border-slate-800/80 text-xs text-slate-400"
                    />
                  </div>
                </div>

                <div>
                  <label className="block text-xs font-semibold text-slate-300 mb-1.5">
                    Description & Error Messages *
                  </label>
                  <textarea
                    rows={4}
                    required
                    value={ticketDescription}
                    onChange={(e) => setTicketDescription(e.target.value)}
                    placeholder="Describe what happened, any error codes, or steps to reproduce..."
                    className="w-full px-4 py-2.5 rounded-xl bg-slate-950 border border-slate-800 text-sm text-white placeholder-slate-500 focus:outline-none focus:border-indigo-500 transition-colors resize-none"
                  />
                </div>

                <div className="flex flex-wrap items-center justify-between gap-3 pt-2">
                  <div className="flex items-center gap-2 text-xs text-slate-400">
                    <ShieldCheck className="w-4 h-4 text-emerald-400" />
                    <span>Auto PII Masking & Server Ownership Active</span>
                  </div>
                  <button
                    type="submit"
                    disabled={isSubmitting}
                    className="px-6 py-2.5 rounded-xl bg-gradient-to-r from-indigo-600 to-cyan-600 hover:from-indigo-500 hover:to-cyan-500 text-white font-bold text-xs tracking-wide transition-all shadow-lg shadow-indigo-600/30 flex items-center gap-2 disabled:opacity-50"
                  >
                    {isSubmitting ? <RefreshCw className="w-4 h-4 animate-spin" /> : <Send className="w-4 h-4" />}
                    <span>{isSubmitting ? "Submitting..." : `Submit to ${companyName} IT`}</span>
                  </button>
                </div>
              </form>
            </div>
          </div>

          <div className="space-y-6">
            <div className="rounded-2xl bg-slate-900/95 border border-slate-800 p-5 space-y-4">
              <h3 className="text-xs font-bold uppercase tracking-wider text-slate-400">
                Common {companyName} Presets
              </h3>
              <p className="text-[11px] text-slate-500">Click any preset to auto-fill your ticket:</p>
              <div className="space-y-2.5">
                {quickPresets.map((p, idx) => {
                  const Icon = p.icon;
                  return (
                    <button
                      key={idx}
                      type="button"
                      onClick={() => handleApplyPreset(p)}
                      className="w-full text-left p-3 rounded-xl bg-slate-950 border border-slate-800 hover:border-indigo-500/50 hover:bg-slate-800/40 transition-all group"
                    >
                      <div className="flex items-center gap-2 text-xs font-bold text-slate-200 group-hover:text-cyan-400">
                        <Icon className="w-3.5 h-3.5 text-indigo-400" />
                        <span>{p.title}</span>
                      </div>
                      <p className="text-[10px] text-slate-400 mt-1 line-clamp-1">{p.desc}</p>
                    </button>
                  );
                })}
              </div>
            </div>

            <div className="rounded-2xl bg-gradient-to-br from-indigo-950/90 to-slate-900 border border-indigo-900/50 p-5 space-y-3">
              <div className="flex items-center gap-2 text-indigo-300 font-bold text-xs">
                <Mic className="w-4 h-4" />
                <span>Prefer Voice?</span>
              </div>
              <p className="text-[11px] text-slate-300 leading-relaxed">
                Launch the Voice Intake Studio to dictate your issue, preview the PII-masked transcript, and auto-create a ticket linked to your account.
              </p>
              <Link
                href="/"
                className="inline-flex items-center gap-1.5 text-xs font-bold text-cyan-400 hover:underline pt-1"
              >
                <span>Open Voice Intake Studio</span>
                <ArrowRight className="w-3.5 h-3.5" />
              </Link>
            </div>
          </div>
        </div>
      )}

      {/* Tab 2: My Tickets */}
      {activeTab === "tickets" && (
        <div className="rounded-2xl bg-slate-900/95 border border-slate-800 p-6 space-y-5">
          <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-800 pb-4">
            <div>
              <h2 className="text-base font-bold text-white">My Submitted Tickets</h2>
              <p className="text-xs text-slate-400">
                Showing only tickets owned by {user?.email} (enforced server-side). Select any ticket to view details, SLA, AI suggestions, and replies.
              </p>
            </div>
            <button
              type="button"
              onClick={() => {
                fetchAllTickets();
                fetchFilteredTickets();
              }}
              disabled={isLoadingTickets}
              className="px-3 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-xs font-semibold text-slate-300 flex items-center gap-1.5 transition-all"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${isLoadingTickets ? "animate-spin" : ""}`} />
              <span>Refresh</span>
            </button>
          </div>

          {/* Search & Filter Bar */}
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
            <div className="relative">
              <Search className="w-4 h-4 text-slate-500 absolute left-3 top-1/2 -translate-y-1/2" />
              <input
                type="text"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder="Search number, title, description..."
                className="w-full pl-9 pr-3 py-2 rounded-xl bg-slate-950 border border-slate-800 text-xs text-white placeholder-slate-500 focus:outline-none focus:border-indigo-500"
              />
            </div>
            <select
              value={statusFilter}
              onChange={(e) => setStatusFilter(e.target.value)}
              className="px-3 py-2 rounded-xl bg-slate-950 border border-slate-800 text-xs text-white focus:outline-none focus:border-indigo-500"
            >
              <option value="All">All Statuses</option>
              {STATUSES.map((s) => (
                <option key={s} value={s}>
                  {s}
                </option>
              ))}
            </select>
            <select
              value={priorityFilter}
              onChange={(e) => setPriorityFilter(e.target.value)}
              className="px-3 py-2 rounded-xl bg-slate-950 border border-slate-800 text-xs text-white focus:outline-none focus:border-indigo-500"
            >
              <option value="All">All Priorities</option>
              {PRIORITIES.map((p) => (
                <option key={p} value={p}>
                  {p}
                </option>
              ))}
            </select>
            <select
              value={categoryFilter}
              onChange={(e) => setCategoryFilter(e.target.value)}
              className="px-3 py-2 rounded-xl bg-slate-950 border border-slate-800 text-xs text-white focus:outline-none focus:border-indigo-500"
            >
              <option value="All">All Categories</option>
              {CATEGORIES.map((c) => (
                <option key={c} value={c}>
                  {c}
                </option>
              ))}
            </select>
          </div>

          {ticketsError && (
            <div role="alert" className="p-4 rounded-xl bg-red-950/60 border border-red-800 text-red-200 text-xs flex items-center justify-between gap-3">
              <span className="flex items-center gap-2">
                <AlertCircle className="w-4 h-4 text-red-400 shrink-0" />
                {ticketsError}
              </span>
              <button
                type="button"
                onClick={fetchFilteredTickets}
                className="px-3 py-1 rounded bg-red-900 hover:bg-red-800 text-white font-semibold"
              >
                Retry
              </button>
            </div>
          )}

          {isLoadingTickets ? (
            <div className="py-12 text-center text-slate-400 text-xs flex items-center justify-center gap-2">
              <RefreshCw className="w-4 h-4 animate-spin" />
              <span>Loading your tickets...</span>
            </div>
          ) : filteredTickets.length === 0 ? (
            <div className="py-12 text-center text-slate-400 text-xs space-y-2">
              <Inbox className="w-8 h-8 mx-auto text-slate-600" />
              <p>No matching tickets found.</p>
            </div>
          ) : (
            <div className="divide-y divide-slate-800/80">
              {filteredTickets.map((t) => (
                <button
                  key={t.id}
                  type="button"
                  onClick={() => openTicketDetail(t.id)}
                  className="w-full text-left py-4 px-2 rounded-lg hover:bg-slate-800/40 flex flex-col sm:flex-row sm:items-center justify-between gap-3 transition-colors"
                >
                  <div className="space-y-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-mono text-xs font-bold text-indigo-400">
                        {t.ticket_number}
                      </span>
                      <span className="px-2 py-0.5 rounded text-[10px] font-bold bg-slate-800 text-slate-300 border border-slate-700">
                        {t.category}
                      </span>
                      <span className={`px-2 py-0.5 rounded text-[10px] font-bold ${getPriorityBadgeClasses(t.priority)}`}>
                        {t.priority}
                      </span>
                      {renderSlaBadge(t)}
                    </div>
                    <h4 className="text-sm font-semibold text-slate-100">{t.title}</h4>
                    <p className="text-[11px] text-slate-400">
                      Team: <span className="text-slate-300">{t.assigned_team || "Unassigned"}</span>
                      {" • "}Submitted {formatLocalDateTime(t.created_at)}
                      {t.sla_due_at ? ` • SLA due ${formatLocalDateTime(t.sla_due_at)}` : ""}
                    </p>
                  </div>

                  <span className={`px-3 py-1 rounded-full text-xs font-bold flex items-center gap-1.5 self-start sm:self-center shrink-0 ${getStatusBadgeClasses(t.status)}`}>
                    {RESOLVED_SET.has(t.status) ? (
                      <CheckCircle2 className="w-3.5 h-3.5 text-emerald-400" />
                    ) : (
                      <Clock className="w-3.5 h-3.5 text-cyan-400" />
                    )}
                    <span>{t.workflow_stage || t.status}</span>
                  </span>
                </button>
              ))}
            </div>
          )}
        </div>
      )}

      {/* Tab 3: Ticket History (Personal Resolved/Closed Tickets) */}
      {activeTab === "history" && (
        <div className="rounded-2xl bg-slate-900/95 border border-slate-800 p-6 space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-800 pb-4">
            <div>
              <h2 className="text-base font-bold text-white">Personal Ticket History</h2>
              <p className="text-xs text-slate-400">
                Completed and closed requests submitted by your account.
              </p>
            </div>
            <div className="relative w-full sm:w-64">
              <Search className="w-4 h-4 text-slate-500 absolute left-3 top-1/2 -translate-y-1/2" />
              <input
                type="text"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder="Filter history..."
                className="w-full pl-9 pr-3 py-2 rounded-xl bg-slate-950 border border-slate-800 text-xs text-white placeholder-slate-500 focus:outline-none focus:border-indigo-500"
              />
            </div>
          </div>

          {historyTickets.length === 0 ? (
            <div className="py-12 text-center text-slate-400 text-xs">
              No resolved or closed tickets yet.
            </div>
          ) : (
            <div className="divide-y divide-slate-800/80">
              {historyTickets.map((t) => (
                <button
                  key={t.id}
                  type="button"
                  onClick={() => openTicketDetail(t.id)}
                  className="w-full text-left py-4 px-2 rounded-lg hover:bg-slate-800/40 flex flex-col sm:flex-row sm:items-center justify-between gap-3 transition-colors"
                >
                  <div className="space-y-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-mono text-xs font-bold text-emerald-400">{t.ticket_number}</span>
                      <span className="px-2 py-0.5 rounded text-[10px] font-bold bg-slate-800 text-slate-300 border border-slate-700">
                        {t.category}
                      </span>
                      <span className={`px-2 py-0.5 rounded text-[10px] font-bold ${getPriorityBadgeClasses(t.priority)}`}>
                        {t.priority}
                      </span>
                      {renderSlaBadge(t)}
                    </div>
                    <h4 className="text-sm font-semibold text-slate-100">{t.title}</h4>
                    <p className="text-[11px] text-slate-400">
                      Submitted {formatLocalDateTime(t.created_at)}
                      {t.sla_resolved_at ? ` • Resolved ${formatLocalDateTime(t.sla_resolved_at)}` : ""}
                    </p>
                  </div>
                  <span className={`px-3 py-1 rounded-full text-xs font-bold ${getStatusBadgeClasses(t.status)}`}>
                    {t.status}
                  </span>
                </button>
              ))}
            </div>
          )}
        </div>
      )}

      {/* Tab 4: Notifications */}
      {activeTab === "notifications" && (
        <div className="rounded-2xl bg-slate-900/95 border border-slate-800 p-6 space-y-4">
          <div className="flex items-center justify-between border-b border-slate-800 pb-4">
            <div>
              <h2 className="text-base font-bold text-white">Notifications & Advisories</h2>
              <p className="text-xs text-slate-400">
                Global IT advisories and real-time updates on your own tickets.
              </p>
            </div>
            <button
              type="button"
              onClick={fetchNotifications}
              disabled={isLoadingNotifications}
              className="px-3 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-xs font-semibold text-slate-300 flex items-center gap-1.5"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${isLoadingNotifications ? "animate-spin" : ""}`} />
              <span>Refresh</span>
            </button>
          </div>

          {notificationsError && (
            <div role="alert" className="p-4 rounded-xl bg-red-950/60 border border-red-800 text-red-200 text-xs flex items-center justify-between gap-3">
              <span>{notificationsError}</span>
              <button type="button" onClick={fetchNotifications} className="px-3 py-1 rounded bg-red-900 text-white font-semibold">
                Retry
              </button>
            </div>
          )}

          {isLoadingNotifications ? (
            <div className="py-12 text-center text-slate-400 text-xs flex items-center justify-center gap-2">
              <RefreshCw className="w-4 h-4 animate-spin" />
              <span>Loading notifications...</span>
            </div>
          ) : notifications.length === 0 ? (
            <div className="py-12 text-center text-slate-400 text-xs">
              You are all caught up. No notifications yet.
            </div>
          ) : (
            <div className="divide-y divide-slate-800/80">
              {notifications.map((n) => (
                <div key={n.id} className="py-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                  <div className="space-y-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span
                        className={`px-2 py-0.5 rounded text-[10px] font-bold ${
                          n.kind === "advisory"
                            ? "bg-amber-950 text-amber-300 border border-amber-700"
                            : n.kind === "comment"
                            ? "bg-cyan-950 text-cyan-300 border border-cyan-800"
                            : "bg-indigo-950 text-indigo-300 border border-indigo-800"
                        }`}
                      >
                        {n.kind === "advisory"
                          ? "IT Advisory"
                          : n.kind === "comment"
                          ? "Agent Reply"
                          : n.kind === "status_change"
                          ? "Status Update"
                          : "Ticket Notice"}
                      </span>
                      <span className="text-[11px] text-slate-400">{formatLocalDateTime(n.createdAt)}</span>
                    </div>
                    <h4 className="text-sm font-semibold text-white">{n.title}</h4>
                    <p className="text-xs text-slate-300">{n.message}</p>
                  </div>
                  {n.ticketId && (
                    <button
                      type="button"
                      onClick={() => openTicketDetail(n.ticketId!)}
                      className="px-3 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-cyan-300 text-xs font-semibold shrink-0 self-start sm:self-center"
                    >
                      View {n.ticketNumber || "Ticket"}
                    </button>
                  )}
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {/* Tab 5: Profile (strictly allowed self-service fields only) */}
      {activeTab === "profile" && (
        <div className="max-w-2xl rounded-2xl bg-slate-900/95 border border-slate-800 p-6 space-y-5">
          <div className="border-b border-slate-800 pb-4">
            <h2 className="text-base font-bold text-white">My Profile</h2>
            <p className="text-xs text-slate-400">
              Update your permitted contact details. Account role, email, and permissions are managed exclusively by IT Administrators.
            </p>
          </div>

          {profileSuccess && (
            <div role="status" className="p-3.5 rounded-xl bg-emerald-950/60 border border-emerald-800 text-emerald-300 text-xs flex items-center gap-2">
              <CheckCircle2 className="w-4 h-4 shrink-0" />
              <span>{profileSuccess}</span>
            </div>
          )}
          {profileError && (
            <div role="alert" className="p-3.5 rounded-xl bg-red-950/60 border border-red-800 text-red-200 text-xs flex items-center gap-2">
              <AlertCircle className="w-4 h-4 shrink-0" />
              <span>{profileError}</span>
            </div>
          )}

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 text-xs">
            <div className="p-3 rounded-xl bg-slate-950 border border-slate-800">
              <p className="text-slate-400 font-semibold">Work Email (Read-only)</p>
              <p className="text-white font-mono mt-1">{user?.email}</p>
            </div>
            <div className="p-3 rounded-xl bg-slate-950 border border-slate-800">
              <p className="text-slate-400 font-semibold">Assigned Role (Read-only)</p>
              <p className="text-cyan-300 font-bold uppercase mt-1">{user?.role}</p>
            </div>
          </div>

          <form onSubmit={handleSaveProfile} className="space-y-4">
            <div>
              <label className="block text-xs font-semibold text-slate-300 mb-1.5">Full Name *</label>
              <input
                type="text"
                required
                value={profileFullName}
                onChange={(e) => setProfileFullName(e.target.value)}
                className="w-full px-4 py-2.5 rounded-xl bg-slate-950 border border-slate-800 text-sm text-white focus:outline-none focus:border-indigo-500"
              />
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
              <div>
                <label className="block text-xs font-semibold text-slate-300 mb-1.5">Department *</label>
                <input
                  type="text"
                  required
                  value={profileDepartment}
                  onChange={(e) => setProfileDepartment(e.target.value)}
                  className="w-full px-4 py-2.5 rounded-xl bg-slate-950 border border-slate-800 text-sm text-white focus:outline-none focus:border-indigo-500"
                />
              </div>
              <div>
                <label className="block text-xs font-semibold text-slate-300 mb-1.5">Employee Code</label>
                <input
                  type="text"
                  value={profileEmployeeCode}
                  onChange={(e) => setProfileEmployeeCode(e.target.value)}
                  placeholder="EMP-1024"
                  className="w-full px-4 py-2.5 rounded-xl bg-slate-950 border border-slate-800 text-sm text-white focus:outline-none focus:border-indigo-500"
                />
              </div>
            </div>

            <div className="flex justify-end pt-2">
              <button
                type="submit"
                disabled={isSavingProfile}
                className="px-5 py-2.5 rounded-xl bg-indigo-600 hover:bg-indigo-500 text-white text-xs font-bold flex items-center gap-2 disabled:opacity-50"
              >
                {isSavingProfile && <RefreshCw className="w-4 h-4 animate-spin" />}
                <span>Save Profile</span>
              </button>
            </div>
          </form>
        </div>
      )}

      {/* Ticket Detail Modal (Read-only properties + permitted replies + AI self-service suggestions) */}
      {selectedTicketId && (
        <div
          className="fixed inset-0 !mt-0 z-[70] bg-slate-950/80 backdrop-blur-sm flex items-center justify-center p-4"
          onClick={closeTicketDetail}
        >
          <div
            className="w-full max-w-3xl max-h-[90vh] overflow-y-auto rounded-2xl bg-slate-900 border border-slate-700 p-6 space-y-6 shadow-2xl"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-start justify-between gap-4 border-b border-slate-800 pb-4">
              <div>
                {ticketDetail ? (
                  <>
                    <div className="flex flex-wrap items-center gap-2 mb-1.5">
                      <span className="font-mono text-xs font-bold text-indigo-400">
                        {ticketDetail.ticket.ticket_number}
                      </span>
                      <span className={`px-2 py-0.5 rounded text-[10px] font-bold ${getStatusBadgeClasses(ticketDetail.ticket.status)}`}>
                        {ticketDetail.ticket.workflow_stage || ticketDetail.ticket.status}
                      </span>
                      <span className={`px-2 py-0.5 rounded text-[10px] font-bold ${getPriorityBadgeClasses(ticketDetail.ticket.priority)}`}>
                        {ticketDetail.ticket.priority}
                      </span>
                      {renderSlaBadge(ticketDetail.ticket)}
                    </div>
                    <h3 className="text-lg font-bold text-white">{ticketDetail.ticket.title}</h3>
                  </>
                ) : (
                  <h3 className="text-base font-bold text-white">Ticket Details</h3>
                )}
              </div>
              <button
                type="button"
                onClick={closeTicketDetail}
                aria-label="Close ticket details"
                className="p-1.5 rounded-lg text-slate-400 hover:text-white hover:bg-slate-800"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            {isLoadingDetail ? (
              <div className="py-12 text-center text-slate-400 text-xs flex items-center justify-center gap-2">
                <RefreshCw className="w-4 h-4 animate-spin" />
                <span>Loading ticket details...</span>
              </div>
            ) : detailError ? (
              <div role="alert" className="p-4 rounded-xl bg-red-950/60 border border-red-800 text-red-200 text-xs">
                {detailError}
              </div>
            ) : ticketDetail ? (
              <>
                {/* Ticket Metadata Grid */}
                <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 text-xs">
                  <div className="p-3 rounded-xl bg-slate-950 border border-slate-800">
                    <p className="text-slate-400">Category</p>
                    <p className="text-white font-semibold mt-0.5">{ticketDetail.ticket.category}</p>
                  </div>
                  <div className="p-3 rounded-xl bg-slate-950 border border-slate-800">
                    <p className="text-slate-400">Assigned Team</p>
                    <p className="text-white font-semibold mt-0.5">{ticketDetail.ticket.assigned_team || "Unassigned"}</p>
                  </div>
                  <div className="p-3 rounded-xl bg-slate-950 border border-slate-800">
                    <p className="text-slate-400">Assigned Agent</p>
                    <p className="text-white font-semibold mt-0.5">{ticketDetail.ticket.assigned_agent_name || "Pending assignment"}</p>
                  </div>
                  <div className="p-3 rounded-xl bg-slate-950 border border-slate-800">
                    <p className="text-slate-400">Resolution SLA</p>
                    <p className="text-cyan-300 font-semibold mt-0.5">
                      {formatLocalDateTime(ticketDetail.ticket.sla_due_at)}
                    </p>
                  </div>
                </div>

                {/* Description */}
                <div className="space-y-1.5">
                  <h4 className="text-xs font-bold uppercase tracking-wider text-slate-400">Description</h4>
                  <p className="text-xs text-slate-200 leading-relaxed whitespace-pre-wrap bg-slate-950 border border-slate-800 rounded-xl p-4">
                    {ticketDetail.ticket.description}
                  </p>
                </div>

                {/* AI Support Suggestions */}
                <div className="rounded-xl bg-indigo-950/40 border border-indigo-800/60 p-4 space-y-3">
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex items-center gap-2 text-indigo-300 font-bold text-xs">
                      <Lightbulb className="w-4 h-4 text-cyan-400" />
                      <span>AI Support Suggestions</span>
                    </div>
                    <button
                      type="button"
                      onClick={handleLoadSuggestions}
                      disabled={isLoadingSuggestions}
                      className="px-3 py-1 rounded-lg bg-indigo-600 hover:bg-indigo-500 text-white text-[11px] font-bold flex items-center gap-1.5 disabled:opacity-50"
                    >
                      {isLoadingSuggestions && <RefreshCw className="w-3 h-3 animate-spin" />}
                      <span>{suggestions ? "Refresh" : "Get Suggestions"}</span>
                    </button>
                  </div>

                  {suggestionsError && (
                    <p className="text-xs text-red-300">{suggestionsError}</p>
                  )}

                  {suggestions ? (
                    <div className="space-y-2 text-xs text-slate-200">
                      <ul className="list-disc pl-5 space-y-1">
                        {suggestions.suggestions.map((step, i) => (
                          <li key={i}>{step}</li>
                        ))}
                      </ul>
                    </div>
                  ) : (
                    <p className="text-[11px] text-slate-400">
                      Click &quot;Get Suggestions&quot; to view guided troubleshooting steps for this request while IT investigates.
                    </p>
                  )}
                </div>

                {/* Comments & Reply */}
                <div className="space-y-3">
                  <h4 className="text-xs font-bold uppercase tracking-wider text-slate-400 flex items-center gap-2">
                    <MessageSquare className="w-3.5 h-3.5" />
                    <span>Conversation ({ticketDetail.comments.length})</span>
                  </h4>

                  {ticketDetail.comments.length === 0 ? (
                    <p className="text-xs text-slate-400 bg-slate-950 border border-slate-800 rounded-xl p-3">
                      No comments yet. Add extra context below if helpful.
                    </p>
                  ) : (
                    <div className="space-y-2 max-h-56 overflow-y-auto pr-1">
                      {ticketDetail.comments.map((c) => (
                        <div key={c.id} className="p-3 rounded-xl bg-slate-950 border border-slate-800 space-y-1">
                          <div className="flex items-center justify-between text-[11px]">
                            <span className="font-bold text-slate-200">
                              {c.author_name || "User"}{" "}
                              <span className="text-[10px] font-semibold text-cyan-400 uppercase">
                                ({c.author_role || "support"})
                              </span>
                            </span>
                            <span className="text-slate-500">{formatLocalDateTime(c.created_at)}</span>
                          </div>
                          <p className="text-xs text-slate-300 whitespace-pre-wrap">{c.body}</p>
                        </div>
                      ))}
                    </div>
                  )}

                  {replySuccess && (
                    <p role="status" className="text-xs text-emerald-300">{replySuccess}</p>
                  )}
                  {replyError && (
                    <p role="alert" className="text-xs text-red-300">{replyError}</p>
                  )}

                  <form onSubmit={handleSendReply} className="flex flex-col sm:flex-row gap-2">
                    <input
                      type="text"
                      value={replyBody}
                      onChange={(e) => setReplyBody(e.target.value)}
                      placeholder="Add a reply or update for your IT agent..."
                      className="flex-1 px-4 py-2 rounded-xl bg-slate-950 border border-slate-800 text-xs text-white placeholder-slate-500 focus:outline-none focus:border-indigo-500"
                    />
                    <button
                      type="submit"
                      disabled={isSendingReply || !replyBody.trim()}
                      className="px-4 py-2 rounded-xl bg-indigo-600 hover:bg-indigo-500 text-white text-xs font-bold flex items-center justify-center gap-1.5 disabled:opacity-50"
                    >
                      {isSendingReply ? <RefreshCw className="w-3.5 h-3.5 animate-spin" /> : <Send className="w-3.5 h-3.5" />}
                      <span>Reply</span>
                    </button>
                  </form>
                </div>

                {/* Status History */}
                {ticketDetail.statusHistory.length > 0 && (
                  <div className="space-y-2 border-t border-slate-800 pt-4">
                    <h4 className="text-xs font-bold uppercase tracking-wider text-slate-400">Status History</h4>
                    <div className="space-y-1.5">
                      {ticketDetail.statusHistory.map((h) => (
                        <div key={h.id} className="text-[11px] text-slate-300 flex flex-wrap items-center justify-between gap-2 bg-slate-950/70 rounded-lg px-3 py-2 border border-slate-800/80">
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
              </>
            ) : null}
          </div>
        </div>
      )}
    </div>
  );
}

export default function EmployeePortal() {
  return (
    <ProtectedRoute>
      <EmployeePortalContent />
    </ProtectedRoute>
  );
}
