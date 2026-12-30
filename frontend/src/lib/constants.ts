export type UserRole = "employee" | "agent" | "admin";

export const PRIORITIES = ["Critical", "High", "Medium", "Low"] as const;
export type Priority = (typeof PRIORITIES)[number];

export const STATUSES = [
  "Open",
  "Pending",
  "In Progress",
  "Resolved",
  "Resolved (Autonomous)",
  "Closed",
] as const;
export type TicketStatus = (typeof STATUSES)[number];

export const CATEGORIES = [
  "Networking",
  "Hardware",
  "Email & Collaboration",
  "Application Support",
  "Infrastructure",
  "Cybersecurity",
  "Management",
  "Accounts",
] as const;
export type TicketCategory = (typeof CATEGORIES)[number];

export const DEPARTMENTS = [
  "Networking Team",
  "Hardware Support Team",
  "Email & Collaboration Team",
  "Application Support Team",
  "Infrastructure Team",
  "Cybersecurity Team",
  "Management Team",
  "Accounts Team",
] as const;
export type DepartmentTeam = (typeof DEPARTMENTS)[number];

export const AGENT_DEPARTMENTS = [
  "Networking",
  "Software",
  "Hardware",
  "Security",
] as const;
export type AgentDepartment = (typeof AGENT_DEPARTMENTS)[number];

export const EMPLOYEE_DEPARTMENTS = [
  "Engineering",
  "IT Support",
  "IT Administration",
  "Finance",
  "Human Resources",
  "Operations",
  "Testing",
  "Security",
  "Product",
  "Sales",
  "Marketing",
  "Legal",
  "Customer Support",
  "SRE",
  "General",
  ...DEPARTMENTS,
] as const;

export const SLA_HOURS_BY_PRIORITY: Record<Priority, { response: number; resolution: number }> = {
  Critical: { response: 0.5, resolution: 2 },
  High: { response: 1, resolution: 4 },
  Medium: { response: 4, resolution: 12 },
  Low: { response: 4, resolution: 12 },
};

export const MAX_UPLOAD_MB = 25;
export const MAX_UPLOAD_BYTES = MAX_UPLOAD_MB * 1024 * 1024;
export const ALLOWED_AUDIO_EXTS = [
  ".mp3",
  ".wav",
  ".m4a",
  ".webm",
  ".ogg",
  ".oga",
  ".flac",
  ".aac",
  ".mp4",
  ".mpeg",
  ".mpga",
];

/**
 * Formats a UTC ISO timestamp into the user's local browser timezone.
 */
export function formatLocalDateTime(isoUtc: string | null | undefined): string {
  if (!isoUtc) return "—";
  const d = new Date(isoUtc);
  if (Number.isNaN(d.getTime())) return "—";
  return d.toLocaleString(undefined, {
    year: "numeric",
    month: "short",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  });
}

export function formatLocalDate(isoUtc: string | null | undefined): string {
  if (!isoUtc) return "—";
  const d = new Date(isoUtc);
  if (Number.isNaN(d.getTime())) return "—";
  return d.toLocaleDateString(undefined, {
    year: "numeric",
    month: "short",
    day: "2-digit",
  });
}

export function formatRelativeRemaining(dueIso: string | null | undefined): string {
  if (!dueIso) return "—";
  const due = new Date(dueIso).getTime();
  if (Number.isNaN(due)) return "—";
  const diffMin = Math.round((due - Date.now()) / 60000);
  if (diffMin < 0) return `Overdue by ${Math.abs(diffMin)}m`;
  if (diffMin < 60) return `${diffMin}m remaining`;
  const hrs = Math.floor(diffMin / 60);
  const mins = diffMin % 60;
  return `${hrs}h ${mins}m remaining`;
}

/**
 * Formats sentiment and customer emotion without duplicating identical labels
 * (e.g. avoids "Frustrated (Frustrated)").
 */
export function formatSentimentLabel(
  sentiment: string | null | undefined,
  emotion: string | null | undefined
): string {
  const s = (sentiment || "").trim();
  const e = (emotion || "").trim();
  if (!s && !e) return "Neutral";
  if (!s) return e;
  if (!e || s.toLowerCase() === e.toLowerCase()) return s;
  return `${s} (${e})`;
}
