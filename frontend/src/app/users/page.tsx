"use client";

import React, { useState, useEffect, useCallback } from "react";
import {
  Users,
  Search,
  RefreshCw,
  ShieldCheck,
  UserCheck,
  UserX,
  AlertCircle,
  CheckCircle2,
  X,
  Shield,
} from "lucide-react";
import { ProtectedRoute } from "@/components/auth/ProtectedRoute";
import { useAuth } from "@/context/AuthContext";
import { apiFetch } from "@/lib/api";
import { formatLocalDateTime, UserRole } from "@/lib/constants";

interface AdminUserRecord {
  id: string;
  email: string;
  fullName: string;
  department: string;
  employeeCode: string | null;
  role: UserRole;
  isActive: boolean;
  lastLoginAt: string | null;
  createdAt: string;
  updatedAt: string;
}

interface UserSummary {
  total: number;
  active: number;
  inactive: number;
  admins: number;
  activeAdmins: number;
  agents: number;
  employees: number;
}

const ROLE_OPTIONS: UserRole[] = ["employee", "agent", "admin"];

function getRoleBadgeClasses(role: UserRole): string {
  if (role === "admin") return "bg-purple-950/90 text-purple-300 border border-purple-700";
  if (role === "agent") return "bg-cyan-950/80 text-cyan-300 border border-cyan-800";
  return "bg-slate-800 text-slate-300 border border-slate-700";
}

function AdminUsersContent() {
  const { user: currentUser } = useAuth();
  const [users, setUsers] = useState<AdminUserRecord[]>([]);
  const [summary, setSummary] = useState<UserSummary>({
    total: 0,
    active: 0,
    inactive: 0,
    admins: 0,
    activeAdmins: 0,
    agents: 0,
    employees: 0,
  });
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [actionSuccess, setActionSuccess] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  // Filters
  const [searchQuery, setSearchQuery] = useState("");
  const [roleFilter, setRoleFilter] = useState("All");
  const [statusFilter, setStatusFilter] = useState("All");

  // Pending role draft per user row
  const [roleDrafts, setRoleDrafts] = useState<Record<string, UserRole>>({});
  const [busyUserId, setBusyUserId] = useState<string | null>(null);

  // Safe details modal
  const [selectedUser, setSelectedUser] = useState<AdminUserRecord | null>(null);

  const fetchUsers = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const qs = new URLSearchParams();
      if (searchQuery.trim()) qs.set("search", searchQuery.trim());
      if (roleFilter !== "All") qs.set("role", roleFilter);
      if (statusFilter !== "All") qs.set("status", statusFilter);

      const data = await apiFetch<{
        success: boolean;
        users: AdminUserRecord[];
        summary: UserSummary;
      }>(`/api/users?${qs.toString()}`);

      const list = Array.isArray(data.users) ? data.users : [];
      setUsers(list);
      if (data.summary) setSummary(data.summary);

      const nextDrafts: Record<string, UserRole> = {};
      for (const u of list) {
        nextDrafts[u.id] = u.role;
      }
      setRoleDrafts(nextDrafts);
      setSelectedUser((prev) => (prev ? list.find((u) => u.id === prev.id) || null : null));
    } catch (err: any) {
      setError(err?.message || "Failed to load users.");
    } finally {
      setLoading(false);
    }
  }, [searchQuery, roleFilter, statusFilter]);

  useEffect(() => {
    const timer = setTimeout(() => {
      fetchUsers();
    }, 180);
    return () => clearTimeout(timer);
  }, [fetchUsers]);

  const globalActiveAdminsHint = summary.activeAdmins;

  const handleUpdateRole = async (target: AdminUserRecord) => {
    const nextRole = roleDrafts[target.id];
    if (!nextRole || nextRole === target.role) return;

    if (target.role === "admin" && nextRole !== "admin") {
      const confirmed = window.confirm(
        `Demote administrator "${target.fullName}" (${target.email}) to "${nextRole}"?`
      );
      if (!confirmed) {
        setRoleDrafts((prev) => ({ ...prev, [target.id]: target.role }));
        return;
      }
    }

    setBusyUserId(target.id);
    setActionError(null);
    setActionSuccess(null);
    try {
      const data = await apiFetch<{ message: string; user: AdminUserRecord }>(
        `/api/users/${target.id}/role`,
        {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ role: nextRole }),
        }
      );
      setActionSuccess(`${target.fullName}: ${data.message}`);
      await fetchUsers();
    } catch (err: any) {
      setActionError(err?.message || "Failed to update user role.");
      setRoleDrafts((prev) => ({ ...prev, [target.id]: target.role }));
    } finally {
      setBusyUserId(null);
    }
  };

  const handleToggleStatus = async (target: AdminUserRecord) => {
    const nextActive = !target.isActive;
    if (!nextActive) {
      const confirmed = window.confirm(
        `Deactivate "${target.fullName}" (${target.email})? Their active sessions will be revoked immediately.`
      );
      if (!confirmed) return;
    }

    setBusyUserId(target.id);
    setActionError(null);
    setActionSuccess(null);
    try {
      const data = await apiFetch<{ message: string; sessionsRevoked?: number }>(
        `/api/users/${target.id}/status`,
        {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ isActive: nextActive }),
        }
      );
      const revokeSuffix =
        !nextActive && typeof data.sessionsRevoked === "number"
          ? ` (${data.sessionsRevoked} session(s) revoked)`
          : "";
      setActionSuccess(`${target.fullName}: ${data.message}${revokeSuffix}`);
      await fetchUsers();
    } catch (err: any) {
      setActionError(err?.message || "Failed to update account status.");
    } finally {
      setBusyUserId(null);
    }
  };

  return (
    <div className="space-y-6 max-w-7xl mx-auto">
      {/* Header */}
      <div className="flex flex-wrap items-center justify-between gap-4 bg-slate-900 border border-slate-800 rounded-2xl px-6 py-5 shadow-xl">
        <div className="flex items-center gap-3">
          <div className="p-2.5 bg-purple-950/90 border border-purple-700/60 rounded-xl text-purple-300">
            <Users className="w-5 h-5" />
          </div>
          <div>
            <h1 className="text-xl font-extrabold text-white tracking-tight flex items-center gap-2">
              <span>User & Role Management</span>
              <span className="text-[11px] px-2 py-0.5 rounded-full bg-purple-950 text-purple-300 border border-purple-700 font-semibold">
                Admin Only
              </span>
            </h1>
            <p className="text-xs text-slate-400 mt-0.5">
              Manage RBAC roles, account status, and session revocation. Last active admin is protected server-side; secrets and password hashes are never exposed.
            </p>
          </div>
        </div>

        <button
          type="button"
          onClick={fetchUsers}
          disabled={loading}
          className="px-4 py-2 rounded-xl bg-slate-800 hover:bg-slate-700 border border-slate-700 text-xs font-semibold text-slate-200 flex items-center gap-2"
        >
          <RefreshCw className={`w-3.5 h-3.5 ${loading ? "animate-spin" : ""}`} />
          <span>Refresh Users</span>
        </button>
      </div>

      {/* KPI Cards */}
      <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-3">
        {[
          { label: "Total Users", value: summary.total, tone: "text-white" },
          { label: "Active", value: summary.active, tone: "text-emerald-400" },
          { label: "Inactive", value: summary.inactive, tone: "text-rose-400" },
          { label: "Admins", value: summary.admins, tone: "text-purple-300" },
          { label: "Agents", value: summary.agents, tone: "text-cyan-300" },
          { label: "Employees", value: summary.employees, tone: "text-slate-300" },
        ].map((card) => (
          <div key={card.label} className="rounded-2xl bg-slate-900 border border-slate-800 p-4">
            <p className="text-[11px] font-semibold text-slate-400">{card.label}</p>
            <p className={`text-2xl font-extrabold mt-1 ${card.tone}`}>{card.value}</p>
          </div>
        ))}
      </div>

      {/* Feedback Banners */}
      {actionSuccess && (
        <div role="status" className="p-3.5 rounded-xl bg-emerald-950/70 border border-emerald-800 text-emerald-200 text-xs flex items-center gap-2">
          <CheckCircle2 className="w-4 h-4 text-emerald-400 shrink-0" />
          <span>{actionSuccess}</span>
        </div>
      )}
      {actionError && (
        <div role="alert" className="p-3.5 rounded-xl bg-red-950/70 border border-red-800 text-red-200 text-xs flex items-center gap-2">
          <AlertCircle className="w-4 h-4 text-red-400 shrink-0" />
          <span>{actionError}</span>
        </div>
      )}
      {error && (
        <div role="alert" className="p-4 rounded-xl bg-red-950/70 border border-red-800 text-red-200 text-xs flex items-center justify-between gap-3">
          <span className="flex items-center gap-2">
            <AlertCircle className="w-4 h-4 text-red-400 shrink-0" />
            {error}
          </span>
          <button type="button" onClick={fetchUsers} className="px-3 py-1 rounded bg-red-800 hover:bg-red-700 text-white font-semibold">
            Retry
          </button>
        </div>
      )}

      {/* Search & Filters + Table */}
      <div className="rounded-2xl bg-slate-900 border border-slate-800 overflow-hidden shadow-xl">
        <div className="p-4 border-b border-slate-800 grid grid-cols-1 sm:grid-cols-3 gap-3">
          <div className="relative">
            <Search className="w-4 h-4 text-slate-500 absolute left-3 top-1/2 -translate-y-1/2" />
            <input
              type="text"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="Search name, email, department, code..."
              className="w-full pl-9 pr-3 py-2 rounded-xl bg-slate-950 border border-slate-800 text-xs text-white placeholder-slate-500 focus:outline-none focus:border-indigo-500"
            />
          </div>

          <select
            value={roleFilter}
            onChange={(e) => setRoleFilter(e.target.value)}
            className="px-3 py-2 rounded-xl bg-slate-950 border border-slate-800 text-xs text-white focus:outline-none focus:border-indigo-500"
          >
            <option value="All">All Roles</option>
            <option value="admin">Admin</option>
            <option value="agent">Agent</option>
            <option value="employee">Employee</option>
          </select>

          <select
            value={statusFilter}
            onChange={(e) => setStatusFilter(e.target.value)}
            className="px-3 py-2 rounded-xl bg-slate-950 border border-slate-800 text-xs text-white focus:outline-none focus:border-indigo-500"
          >
            <option value="All">All Statuses</option>
            <option value="active">Active</option>
            <option value="inactive">Inactive</option>
          </select>
        </div>

        {loading && users.length === 0 ? (
          <div className="py-16 text-center text-slate-400 text-xs flex items-center justify-center gap-2">
            <RefreshCw className="w-4 h-4 animate-spin text-indigo-400" />
            <span>Loading users...</span>
          </div>
        ) : users.length === 0 ? (
          <div className="py-16 text-center text-slate-400 text-xs">
            No users match the current filters.
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead className="bg-slate-950/90 border-b border-slate-800 text-[10px] uppercase tracking-wider text-slate-400">
                <tr>
                  <th className="py-3 px-3">User</th>
                  <th className="py-3 px-3">Department</th>
                  <th className="py-3 px-3">Role</th>
                  <th className="py-3 px-3">Status</th>
                  <th className="py-3 px-3">Last Login</th>
                  <th className="py-3 px-3 text-right">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-800/80">
                {users.map((u) => {
                  const isSelf = currentUser?.id === u.id;
                  const isLastActiveAdmin =
                    u.role === "admin" && u.isActive && globalActiveAdminsHint <= 1;
                  const draftRole = roleDrafts[u.id] || u.role;
                  const isBusy = busyUserId === u.id;
                  const roleChanged = draftRole !== u.role;

                  return (
                    <tr key={u.id} className="hover:bg-slate-800/30 transition-colors">
                      <td className="py-3 px-3">
                        <button
                          type="button"
                          onClick={() => setSelectedUser(u)}
                          className="text-left group"
                        >
                          <div className="flex items-center gap-2">
                            <span className="font-bold text-slate-100 group-hover:text-cyan-300 transition-colors">
                              {u.fullName}
                            </span>
                            {isSelf && (
                              <span className="px-1.5 py-0.5 rounded text-[9px] font-bold bg-indigo-950 text-indigo-300 border border-indigo-700">
                                YOU
                              </span>
                            )}
                            {isLastActiveAdmin && (
                              <span className="px-1.5 py-0.5 rounded text-[9px] font-bold bg-amber-950 text-amber-300 border border-amber-700">
                                PROTECTED
                              </span>
                            )}
                          </div>
                          <p className="text-[11px] text-slate-400 font-mono">{u.email}</p>
                          {u.employeeCode && (
                            <p className="text-[10px] text-slate-500">ID: {u.employeeCode}</p>
                          )}
                        </button>
                      </td>

                      <td className="py-3 px-3 text-slate-300">{u.department}</td>

                      <td className="py-3 px-3">
                        <div className="flex items-center gap-2">
                          <span className={`px-2 py-0.5 rounded text-[10px] font-bold uppercase ${getRoleBadgeClasses(u.role)}`}>
                            {u.role}
                          </span>
                          <select
                            aria-label={`Select role for ${u.email}`}
                            value={draftRole}
                            disabled={isBusy || isLastActiveAdmin}
                            onChange={(e) =>
                              setRoleDrafts((prev) => ({
                                ...prev,
                                [u.id]: e.target.value as UserRole,
                              }))
                            }
                            className="bg-slate-950 border border-slate-700 rounded-lg px-2 py-1 text-[11px] text-white disabled:opacity-50"
                          >
                            {ROLE_OPTIONS.map((r) => (
                              <option key={r} value={r}>
                                {r}
                              </option>
                            ))}
                          </select>
                        </div>
                      </td>

                      <td className="py-3 px-3">
                        <span
                          className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-bold ${
                            u.isActive
                              ? "bg-emerald-950/80 text-emerald-300 border border-emerald-800"
                              : "bg-rose-950/80 text-rose-300 border border-rose-800"
                          }`}
                        >
                          {u.isActive ? (
                            <UserCheck className="w-3 h-3" />
                          ) : (
                            <UserX className="w-3 h-3" />
                          )}
                          <span>{u.isActive ? "Active" : "Inactive"}</span>
                        </span>
                      </td>

                      <td className="py-3 px-3 text-[11px] text-slate-400">
                        {formatLocalDateTime(u.lastLoginAt)}
                      </td>

                      <td className="py-3.5 px-3">
                        <div className="flex items-center justify-end gap-1.5 whitespace-nowrap">
                          <button
                            type="button"
                            disabled={isBusy || !roleChanged || isLastActiveAdmin}
                            onClick={() => handleUpdateRole(u)}
                            className="px-2.5 py-1 rounded-lg bg-indigo-600 hover:bg-indigo-500 disabled:opacity-40 text-white text-[11px] font-bold transition-colors whitespace-nowrap"
                          >
                            Save Role
                          </button>
                          <button
                            type="button"
                            disabled={isBusy || isSelf || isLastActiveAdmin}
                            onClick={() => handleToggleStatus(u)}
                            title={
                              isSelf
                                ? "Cannot deactivate your own account"
                                : isLastActiveAdmin
                                ? "Cannot deactivate the last active admin"
                                : u.isActive
                                ? "Deactivate user and revoke sessions"
                                : "Reactivate user account"
                            }
                            className={`px-2.5 py-1 rounded-lg text-[11px] font-bold border disabled:opacity-40 transition-colors whitespace-nowrap ${
                              u.isActive
                                ? "bg-rose-950/80 hover:bg-rose-900 border-rose-800 text-rose-200"
                                : "bg-emerald-950/80 hover:bg-emerald-900 border-emerald-800 text-emerald-200"
                            }`}
                          >
                            {u.isActive ? "Deactivate" : "Activate"}
                          </button>
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {/* Safe User Details Modal */}
      {selectedUser && (
        <div
          className="fixed inset-0 z-50 bg-slate-950/80 backdrop-blur-sm flex items-center justify-center p-4"
          onClick={() => setSelectedUser(null)}
        >
          <div
            className="w-full max-w-lg rounded-2xl bg-slate-900 border border-slate-700 p-6 space-y-5 shadow-2xl"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-start justify-between border-b border-slate-800 pb-4">
              <div>
                <div className="flex items-center gap-2 mb-1">
                  <Shield className="w-4 h-4 text-purple-400" />
                  <span className="text-[11px] font-bold uppercase tracking-wider text-purple-300">
                    Safe Account Details
                  </span>
                </div>
                <h2 className="text-lg font-extrabold text-white">{selectedUser.fullName}</h2>
                <p className="text-xs text-slate-400 font-mono">{selectedUser.email}</p>
              </div>
              <button
                type="button"
                aria-label="Close user details"
                onClick={() => setSelectedUser(null)}
                className="p-1.5 rounded-lg text-slate-400 hover:text-white hover:bg-slate-800"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            <div className="grid grid-cols-2 gap-3 text-xs">
              <div className="p-3 rounded-xl bg-slate-950 border border-slate-800">
                <p className="text-slate-400">Role</p>
                <p className="text-white font-bold uppercase mt-0.5">{selectedUser.role}</p>
              </div>
              <div className="p-3 rounded-xl bg-slate-950 border border-slate-800">
                <p className="text-slate-400">Account Status</p>
                <p className={`font-bold mt-0.5 ${selectedUser.isActive ? "text-emerald-400" : "text-rose-400"}`}>
                  {selectedUser.isActive ? "Active" : "Inactive"}
                </p>
              </div>
              <div className="p-3 rounded-xl bg-slate-950 border border-slate-800">
                <p className="text-slate-400">Department</p>
                <p className="text-white font-semibold mt-0.5">{selectedUser.department}</p>
              </div>
              <div className="p-3 rounded-xl bg-slate-950 border border-slate-800">
                <p className="text-slate-400">Employee Code</p>
                <p className="text-white font-mono mt-0.5">{selectedUser.employeeCode || "—"}</p>
              </div>
              <div className="p-3 rounded-xl bg-slate-950 border border-slate-800">
                <p className="text-slate-400">Created</p>
                <p className="text-slate-200 mt-0.5">{formatLocalDateTime(selectedUser.createdAt)}</p>
              </div>
              <div className="p-3 rounded-xl bg-slate-950 border border-slate-800">
                <p className="text-slate-400">Last Login</p>
                <p className="text-slate-200 mt-0.5">{formatLocalDateTime(selectedUser.lastLoginAt)}</p>
              </div>
              <div className="col-span-2 p-3 rounded-xl bg-slate-950 border border-slate-800">
                <p className="text-slate-400">User UUID</p>
                <p className="text-slate-200 font-mono text-[11px] break-all mt-0.5">{selectedUser.id}</p>
              </div>
            </div>

            <div className="flex items-center gap-2 text-[11px] text-slate-400 pt-1">
              <ShieldCheck className="w-4 h-4 text-emerald-400 shrink-0" />
              <span>Password hashes, session tokens, and secrets are strictly excluded by the API.</span>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

export default function AdminUsersPage() {
  return (
    <ProtectedRoute allowedRoles={["admin"]}>
      <AdminUsersContent />
    </ProtectedRoute>
  );
}
