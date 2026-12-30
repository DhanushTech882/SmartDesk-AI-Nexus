"use client";

import React from "react";
import Link from "next/link";
import {
  Sparkles,
  Mic,
  ShieldCheck,
  Workflow,
  Radio,
  Clock,
  ArrowRight,
  Lock,
  CheckCircle2,
  Home,
  Zap,
  Users,
} from "lucide-react";
import { useAuth } from "@/context/AuthContext";

const FEATURES = [
  {
    icon: Mic,
    title: "Voice-First AI Intake",
    description:
      "Record or upload support audio. Whisper transcription and structured extraction automatically create categorized, prioritized IT tickets.",
    accent: "bg-blue-50 text-brand-blue border-blue-200",
  },
  {
    icon: Workflow,
    title: "Enterprise ITSM Workflow",
    description:
      "Full lifecycle governance from Employee submission through Admin assignment, Agent triage, resolution review, and final closure approval.",
    accent: "bg-indigo-50 text-indigo-600 border-indigo-200",
  },
  {
    icon: ShieldCheck,
    title: "PII & RBAC Shield",
    description:
      "Automated redaction masks emails, phones, cards, passwords, and API keys before LLM calls and storage, backed by strict role isolation.",
    accent: "bg-teal-50 text-brand-success border-teal-200",
  },
  {
    icon: Radio,
    title: "SLA & Outage Radar",
    description:
      "Real-time response and resolution SLA tracking with pause/resume rules, incident clustering, and executive analytics across departments.",
    accent: "bg-amber-50 text-brand-warning border-amber-200",
  },
];

const STEPS = [
  {
    step: "01",
    title: "Speak or Submit",
    description:
      "Employees report issues in seconds via Voice Studio or the guided Manual Ticket form with built-in PII protection.",
  },
  {
    step: "02",
    title: "AI Triage & Assign",
    description:
      "Tickets are categorized, scored with SLA targets, and routed by Admin to Networking, Software, Hardware, or Security agents.",
  },
  {
    step: "03",
    title: "Verify & Close",
    description:
      "Agents investigate and submit resolutions. Admin reviews, sends the final summary email, and closes tickets with a full audit trail.",
  },
];

const ROLES = [
  {
    icon: Home,
    title: "Employee Hub",
    badge: "Self-Service",
    points: [
      "Create tickets by voice or form",
      "Track live status & SLA updates",
      "View guided troubleshooting tips",
    ],
  },
  {
    icon: Zap,
    title: "Agent Console",
    badge: "IT Triage",
    points: [
      "Manage shared support queue",
      "Keep internal notes private",
      "Request info & submit resolutions",
    ],
  },
  {
    icon: Users,
    title: "Admin Governance",
    badge: "Oversight",
    points: [
      "Assign agents & manage accounts",
      "Approve or return resolutions",
      "Monitor analytics & audit logs",
    ],
  },
];

export const WelcomeLanding: React.FC = () => {
  const { companyName } = useAuth();

  return (
    <div className="min-h-screen flex flex-col bg-brand-bg text-brand-text">
      {/* Public Top Navigation */}
      <header className="sticky top-0 z-30 bg-white/90 backdrop-blur-md border-b border-brand-border">
        <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 h-16 flex items-center justify-between gap-4">
          <Link href="/" className="flex items-center gap-2.5 min-w-0">
            <div className="w-9 h-9 rounded-lg bg-brand-navy flex items-center justify-center shadow-subtle shrink-0">
              <Sparkles className="w-4 h-4 text-brand-blue" />
            </div>
            <div className="min-w-0">
              <div className="flex items-center gap-1.5">
                <span className="font-bold text-sm sm:text-base text-brand-navy tracking-tight truncate">
                  {companyName}
                </span>
                <span className="text-[10px] font-bold px-1.5 py-0.5 bg-blue-50 text-brand-blue border border-blue-200 rounded shrink-0">
                  ITSM
                </span>
              </div>
              <p className="hidden sm:block text-[10px] text-brand-muted font-medium truncate">
                Enterprise Cognitive Support Desk
              </p>
            </div>
          </Link>

          <nav className="flex items-center gap-2 sm:gap-3 shrink-0" aria-label="Authentication navigation">
            <Link
              href="/login"
              className="px-3 sm:px-4 py-2 rounded-lg text-xs sm:text-sm font-semibold text-brand-navy hover:bg-slate-100 transition-colors"
            >
              Sign In
            </Link>
            <Link
              href="/login?tab=register"
              className="inline-flex items-center gap-1.5 px-3.5 sm:px-4 py-2 rounded-lg bg-brand-blue hover:bg-brand-blue-hover text-white text-xs sm:text-sm font-semibold shadow-subtle transition-colors"
            >
              <span>Create Account</span>
              <ArrowRight className="w-3.5 h-3.5 hidden sm:inline" />
            </Link>
          </nav>
        </div>
      </header>

      <main className="flex-1">
        {/* Hero Section */}
        <section className="relative overflow-hidden border-b border-brand-border bg-white">
          <div className="absolute inset-0 bg-[radial-gradient(circle_at_top_right,rgba(37,99,235,0.08),transparent_50%),radial-gradient(circle_at_bottom_left,rgba(15,118,110,0.06),transparent_45%)] pointer-events-none" />
          <div className="relative max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 py-14 sm:py-20 lg:py-24 grid grid-cols-1 lg:grid-cols-12 gap-10 lg:gap-12 items-center">
            <div className="lg:col-span-7 space-y-6">
              <div className="inline-flex items-center gap-2 px-3 py-1.5 rounded-full bg-blue-50 border border-blue-200 text-brand-blue text-xs font-semibold">
                <Sparkles className="w-3.5 h-3.5" />
                <span>Voice-First Enterprise IT Service Management</span>
              </div>

              <h1 className="text-3xl sm:text-4xl lg:text-5xl font-extrabold text-brand-navy tracking-tight leading-[1.12]">
                Welcome to{" "}
                <span className="text-brand-blue">{companyName}</span>
                <span className="block mt-1">
                  Faster IT Support, Powered by AI.
                </span>
              </h1>

              <p className="text-sm sm:text-base text-brand-muted leading-relaxed max-w-2xl">
                Turn spoken or written IT requests into structured, SLA-tracked
                tickets automatically—with built-in PII redaction, verified
                account security, and end-to-end Admin approval workflows.
              </p>

              <div className="flex flex-wrap items-center gap-3 pt-1">
                <Link
                  href="/login?tab=register"
                  className="inline-flex items-center justify-center gap-2 px-5 py-3 rounded-lg bg-brand-blue hover:bg-brand-blue-hover text-white text-sm font-semibold shadow-card transition-colors"
                >
                  <span>Get Started Free</span>
                  <ArrowRight className="w-4 h-4" />
                </Link>
                <Link
                  href="/login"
                  className="inline-flex items-center justify-center gap-2 px-5 py-3 rounded-lg bg-white hover:bg-slate-50 border border-brand-border text-brand-navy text-sm font-semibold shadow-subtle transition-colors"
                >
                  <Lock className="w-4 h-4 text-brand-muted" />
                  <span>Sign In to Portal</span>
                </Link>
              </div>

              <div className="flex flex-wrap items-center gap-x-5 gap-y-2 pt-2 text-xs text-brand-muted font-medium">
                <span className="inline-flex items-center gap-1.5">
                  <CheckCircle2 className="w-4 h-4 text-brand-success" />
                  Email OTP Verification
                </span>
                <span className="inline-flex items-center gap-1.5">
                  <CheckCircle2 className="w-4 h-4 text-brand-success" />
                  Auto PII Redaction
                </span>
                <span className="inline-flex items-center gap-1.5">
                  <CheckCircle2 className="w-4 h-4 text-brand-success" />
                  Role-Based Access Control
                </span>
              </div>
            </div>

            {/* Interactive Workflow Preview Card */}
            <div className="lg:col-span-5">
              <div className="rounded-2xl bg-brand-navy text-white p-5 sm:p-6 shadow-modal border border-slate-800 space-y-4">
                <div className="flex items-center justify-between border-b border-slate-800 pb-3">
                  <div className="flex items-center gap-2">
                    <span className="w-2.5 h-2.5 rounded-full bg-emerald-400" />
                    <span className="text-xs font-semibold text-slate-200">
                      Autonomous Intake Pipeline
                    </span>
                  </div>
                  <span className="text-[10px] font-mono px-2 py-0.5 rounded bg-slate-800 text-blue-300">
                    LIVE FLOW
                  </span>
                </div>

                <div className="space-y-3 text-xs">
                  <div className="p-3.5 rounded-xl bg-slate-900/90 border border-slate-800 flex items-start gap-3">
                    <div className="w-8 h-8 rounded-lg bg-blue-500/15 text-blue-400 flex items-center justify-center shrink-0">
                      <Mic className="w-4 h-4" />
                    </div>
                    <div className="min-w-0">
                      <p className="font-semibold text-slate-100">1. Voice Captured</p>
                      <p className="text-slate-400 mt-0.5 leading-relaxed">
                        &ldquo;VPN keeps disconnecting on Windows 11. Reach me at{" "}
                        <span className="text-emerald-300 font-mono">[REDACTED_EMAIL]</span>.&rdquo;
                      </p>
                    </div>
                  </div>

                  <div className="p-3.5 rounded-xl bg-slate-900/90 border border-slate-800 flex items-start gap-3">
                    <div className="w-8 h-8 rounded-lg bg-teal-500/15 text-teal-300 flex items-center justify-center shrink-0">
                      <ShieldCheck className="w-4 h-4" />
                    </div>
                    <div className="min-w-0">
                      <p className="font-semibold text-slate-100">2. Classified & Protected</p>
                      <div className="flex flex-wrap gap-1.5 mt-1.5">
                        <span className="px-2 py-0.5 rounded bg-slate-800 text-slate-200 text-[10px] font-semibold">
                          Networking
                        </span>
                        <span className="px-2 py-0.5 rounded bg-amber-500/20 text-amber-300 text-[10px] font-semibold">
                          High Priority
                        </span>
                        <span className="px-2 py-0.5 rounded bg-teal-500/20 text-teal-300 text-[10px] font-semibold inline-flex items-center gap-1">
                          <Clock className="w-2.5 h-2.5" />
                          4h SLA
                        </span>
                      </div>
                    </div>
                  </div>

                  <div className="p-3.5 rounded-xl bg-slate-900/90 border border-slate-800 flex items-start gap-3">
                    <div className="w-8 h-8 rounded-lg bg-indigo-500/15 text-indigo-300 flex items-center justify-center shrink-0">
                      <CheckCircle2 className="w-4 h-4" />
                    </div>
                    <div className="min-w-0">
                      <p className="font-semibold text-slate-100">3. Tracked to Closure</p>
                      <p className="text-slate-400 mt-0.5">
                        Assigned → Accepted → Admin Approved → Final Email → Closed
                      </p>
                    </div>
                  </div>
                </div>
              </div>
            </div>
          </div>
        </section>

        {/* Core Capabilities */}
        <section className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 py-14 sm:py-16">
          <div className="max-w-2xl mb-10">
            <p className="text-xs font-bold uppercase tracking-wider text-brand-blue mb-2">
              Platform Capabilities
            </p>
            <h2 className="text-2xl sm:text-3xl font-bold text-brand-navy tracking-tight">
              Everything your IT team needs in one place
            </h2>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-5">
            {FEATURES.map((item) => {
              const Icon = item.icon;
              return (
                <div
                  key={item.title}
                  className="bg-white border border-brand-border rounded-xl p-5 shadow-subtle hover:shadow-card transition-shadow space-y-3"
                >
                  <div
                    className={`w-10 h-10 rounded-lg border flex items-center justify-center ${item.accent}`}
                  >
                    <Icon className="w-5 h-5" />
                  </div>
                  <h3 className="text-sm font-bold text-brand-navy">
                    {item.title}
                  </h3>
                  <p className="text-xs text-brand-muted leading-relaxed">
                    {item.description}
                  </p>
                </div>
              );
            })}
          </div>
        </section>

        {/* How It Works */}
        <section className="border-y border-brand-border bg-white">
          <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 py-14 sm:py-16">
            <div className="max-w-2xl mb-10">
              <p className="text-xs font-bold uppercase tracking-wider text-brand-blue mb-2">
                How It Works
              </p>
              <h2 className="text-2xl sm:text-3xl font-bold text-brand-navy tracking-tight">
                From issue report to verified resolution in 3 steps
              </h2>
            </div>

            <div className="grid grid-cols-1 md:grid-cols-3 gap-6">
              {STEPS.map((s) => (
                <div
                  key={s.step}
                  className="rounded-xl bg-brand-bg border border-brand-border p-6 space-y-2.5"
                >
                  <span className="inline-block text-xs font-mono font-bold px-2.5 py-1 rounded-md bg-brand-navy text-white">
                    Step {s.step}
                  </span>
                  <h3 className="text-base font-bold text-brand-navy">
                    {s.title}
                  </h3>
                  <p className="text-xs sm:text-sm text-brand-muted leading-relaxed">
                    {s.description}
                  </p>
                </div>
              ))}
            </div>
          </div>
        </section>

        {/* Role Workspaces */}
        <section className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 py-14 sm:py-16">
          <div className="max-w-2xl mb-10">
            <p className="text-xs font-bold uppercase tracking-wider text-brand-blue mb-2">
              Built for Every Role
            </p>
            <h2 className="text-2xl sm:text-3xl font-bold text-brand-navy tracking-tight">
              Dedicated portals with server-enforced permissions
            </h2>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-3 gap-5">
            {ROLES.map((r) => {
              const Icon = r.icon;
              return (
                <div
                  key={r.title}
                  className="bg-white border border-brand-border rounded-xl p-6 shadow-subtle space-y-4"
                >
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex items-center gap-2.5">
                      <div className="w-9 h-9 rounded-lg bg-slate-100 text-brand-navy flex items-center justify-center shrink-0">
                        <Icon className="w-4 h-4" />
                      </div>
                      <h3 className="text-sm font-bold text-brand-navy">
                        {r.title}
                      </h3>
                    </div>
                    <span className="text-[10px] font-bold px-2 py-0.5 rounded bg-blue-50 text-brand-blue border border-blue-200 shrink-0">
                      {r.badge}
                    </span>
                  </div>
                  <ul className="space-y-2 text-xs text-brand-muted">
                    {r.points.map((pt) => (
                      <li key={pt} className="flex items-center gap-2">
                        <CheckCircle2 className="w-3.5 h-3.5 text-brand-success shrink-0" />
                        <span>{pt}</span>
                      </li>
                    ))}
                  </ul>
                </div>
              );
            })}
          </div>
        </section>

        {/* Bottom CTA */}
        <section className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 pb-16">
          <div className="rounded-2xl bg-brand-navy text-white px-6 py-10 sm:px-10 sm:py-12 flex flex-col md:flex-row items-start md:items-center justify-between gap-6 shadow-card">
            <div className="space-y-2 max-w-xl">
              <h2 className="text-xl sm:text-2xl font-bold tracking-tight">
                Ready to enter {companyName}?
              </h2>
              <p className="text-xs sm:text-sm text-slate-300 leading-relaxed">
                Sign in with your verified corporate account or register as an
                employee with email OTP verification.
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-3 shrink-0">
              <Link
                href="/login?tab=register"
                className="inline-flex items-center gap-2 px-5 py-2.5 rounded-lg bg-brand-blue hover:bg-brand-blue-hover text-white text-xs sm:text-sm font-semibold transition-colors"
              >
                <span>Create Account</span>
                <ArrowRight className="w-4 h-4" />
              </Link>
              <Link
                href="/login"
                className="inline-flex items-center gap-2 px-5 py-2.5 rounded-lg bg-white/10 hover:bg-white/20 text-white border border-white/20 text-xs sm:text-sm font-semibold transition-colors"
              >
                <span>Sign In</span>
              </Link>
            </div>
          </div>
        </section>
      </main>

      {/* Public Footer */}
      <footer className="border-t border-brand-border bg-white py-6 text-xs text-brand-muted">
        <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 flex flex-col sm:flex-row items-center justify-between gap-3 text-center sm:text-left">
          <div className="flex items-center gap-2">
            <span className="font-semibold text-brand-navy">{companyName} ITSM</span>
            <span>•</span>
            <span>Enterprise Cognitive Support Desk</span>
          </div>
          <div className="flex items-center gap-3 text-[11px]">
            <span>HTTP-only Sessions</span>
            <span>•</span>
            <span>PII Shield Active</span>
          </div>
        </div>
      </footer>
    </div>
  );
};
