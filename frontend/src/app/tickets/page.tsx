"use client";

import React, { useState } from "react";
import { useRouter } from "next/navigation";
import {
  Send,
  RotateCcw,
  ShieldAlert,
  Clock,
  Sparkles,
  Info,
} from "lucide-react";
import { ProtectedRoute } from "@/components/auth/ProtectedRoute";
import { apiFetch } from "@/lib/api";
import {
  CATEGORIES,
  PRIORITIES,
  SLA_HOURS_BY_PRIORITY,
  Priority,
} from "@/lib/constants";
import {
  Button,
  Input,
  Textarea,
  FormField,
  Select,
  Card,
  CardHeader,
  CardTitle,
  CardDescription,
  CardContent,
  Badge,
  PageHeader,
  Alert,
  MetricCard,
} from "@/components/ui";

function CreateTicketFormContent() {
  const router = useRouter();

  const [title, setTitle] = useState("");
  const [description, setDescription] = useState("");
  const [priority, setPriority] = useState<Priority>("Medium");
  const [category, setCategory] = useState<string>("Application Support");
  const [status, setStatus] = useState<"idle" | "submitting" | "error" | "success">("idle");
  const [errorMessage, setErrorMessage] = useState("");
  const [createdNumber, setCreatedNumber] = useState("");
  const [fieldErrors, setFieldErrors] = useState<{ title?: string; description?: string }>({});

  const slaTarget = SLA_HOURS_BY_PRIORITY[priority] || SLA_HOURS_BY_PRIORITY.Medium;

  const validate = () => {
    const errors: { title?: string; description?: string } = {};
    if (title.trim().length < 3) {
      errors.title = "Ticket title must be at least 3 characters.";
    }
    if (description.trim().length < 5) {
      errors.description = "Detailed problem description must be at least 5 characters.";
    }
    setFieldErrors(errors);
    return Object.keys(errors).length === 0;
  };

  const handleReset = () => {
    setTitle("");
    setDescription("");
    setPriority("Medium");
    setCategory("Application Support");
    setFieldErrors({});
    setStatus("idle");
    setErrorMessage("");
    setCreatedNumber("");
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!validate()) {
      setStatus("error");
      setErrorMessage("Please complete all required fields before dispatching.");
      return;
    }

    setStatus("submitting");
    setErrorMessage("");

    try {
      const data = await apiFetch<{ ticketNumber: string }>("/api/tickets", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          title: title.trim(),
          description: description.trim(),
          priority,
          category,
        }),
      });
      setCreatedNumber(data.ticketNumber || "");
      setStatus("success");
      setTimeout(() => {
        router.push("/employee");
      }, 1200);
    } catch (err: any) {
      setErrorMessage(err?.message || "Failed to submit ticket.");
      setStatus("error");
    }
  };

  const getPriorityBadgeVariant = (p: string): "default" | "success" | "warning" | "error" | "neutral" => {
    switch (p.toLowerCase()) {
      case "critical":
      case "high":
        return "error";
      case "medium":
        return "warning";
      case "low":
        return "neutral";
      default:
        return "default";
    }
  };

  return (
    <div>
      <PageHeader
        title="Manual Ticket Dispatch"
        description="Submit service desk tickets directly into the database with automated SLA calculation and PII redaction."
        badge={<Badge variant="default" dot>ITSM Standard</Badge>}
        breadcrumbs={[
          { label: "Operations", href: "/employee" },
          { label: "Dispatch New Ticket" },
        ]}
      />

      <div className="grid grid-cols-1 sm:grid-cols-3 gap-4 mb-8">
        <MetricCard
          title="Response SLA Target"
          value={`${slaTarget.response}h`}
          subtext={`Based on ${priority} priority`}
          icon={<Clock className="w-4 h-4" />}
        />
        <MetricCard
          title="Resolution SLA Target"
          value={`${slaTarget.resolution}h`}
          change={priority}
          trend="neutral"
          subtext="Tracked in UTC, shown in local timezone"
          icon={<ShieldAlert className="w-4 h-4" />}
        />
        <MetricCard
          title="PII Masking"
          value="Active"
          subtext="Secrets, cards, emails & phones redacted"
          icon={<Sparkles className="w-4 h-4" />}
        />
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-3 gap-8">
        <div className="lg:col-span-2">
          <Card padding="lg">
            <CardHeader>
              <div className="flex items-center justify-between">
                <div>
                  <CardTitle>Ticket Information</CardTitle>
                  <CardDescription>
                    Provide accurate details to ensure rapid routing to the proper team.
                  </CardDescription>
                </div>
                <Badge variant={getPriorityBadgeVariant(priority)} dot>
                  {priority} Priority
                </Badge>
              </div>
            </CardHeader>

            <form onSubmit={handleSubmit} className="space-y-6">
              {status === "error" && (
                <Alert variant="error" title="Submission Error" onClose={() => setStatus("idle")}>
                  {errorMessage}
                </Alert>
              )}

              {status === "success" && (
                <Alert variant="success" title="Ticket Dispatched Successfully">
                  Ticket {createdNumber ? `#${createdNumber}` : ""} saved to the database. Redirecting...
                </Alert>
              )}

              <FormField
                label="Ticket Title"
                htmlFor="ticket-title"
                required
                error={fieldErrors.title}
                helperText="Summarize the core technical problem in one clear sentence."
              >
                <Input
                  id="ticket-title"
                  maxLength={200}
                  placeholder="e.g. GlobalProtect VPN fails to authenticate on Windows 11"
                  value={title}
                  onChange={(e) => {
                    setTitle(e.target.value);
                    if (fieldErrors.title) setFieldErrors({ ...fieldErrors, title: undefined });
                  }}
                  disabled={status === "submitting" || status === "success"}
                  isError={Boolean(fieldErrors.title)}
                />
              </FormField>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                <FormField label="Category" htmlFor="ticket-category" required>
                  <Select
                    id="ticket-category"
                    value={category}
                    onChange={(e) => setCategory(e.target.value)}
                    disabled={status === "submitting" || status === "success"}
                    options={CATEGORIES.map((c) => ({ value: c, label: c }))}
                  />
                </FormField>

                <FormField label="Priority Level" htmlFor="ticket-priority" required>
                  <Select
                    id="ticket-priority"
                    value={priority}
                    onChange={(e) => setPriority(e.target.value as Priority)}
                    disabled={status === "submitting" || status === "success"}
                    options={PRIORITIES.map((p) => ({
                      value: p,
                      label: `${p} — ${SLA_HOURS_BY_PRIORITY[p].resolution}h resolution SLA`,
                    }))}
                  />
                </FormField>
              </div>

              <FormField
                label="Problem Description"
                htmlFor="ticket-description"
                required
                error={fieldErrors.description}
                helperText="Include reproduction steps, exact error messages, and business impact."
              >
                <Textarea
                  id="ticket-description"
                  rows={6}
                  maxLength={8000}
                  placeholder="Provide detailed description of what happened..."
                  value={description}
                  onChange={(e) => {
                    setDescription(e.target.value);
                    if (fieldErrors.description) setFieldErrors({ ...fieldErrors, description: undefined });
                  }}
                  disabled={status === "submitting" || status === "success"}
                  isError={Boolean(fieldErrors.description)}
                />
              </FormField>

              <div className="pt-4 border-t border-brand-border flex items-center justify-end gap-3">
                <Button
                  type="button"
                  variant="outline"
                  onClick={handleReset}
                  disabled={status === "submitting" || status === "success"}
                  leftIcon={<RotateCcw className="w-4 h-4" />}
                >
                  Reset Form
                </Button>
                <Button
                  type="submit"
                  variant="primary"
                  disabled={status === "submitting" || status === "success"}
                  isLoading={status === "submitting"}
                  leftIcon={<Send className="w-4 h-4" />}
                >
                  {status === "submitting" ? "Dispatching..." : "Dispatch Ticket"}
                </Button>
              </div>
            </form>
          </Card>
        </div>

        <div className="space-y-6">
          <Card padding="md">
            <CardHeader>
              <CardTitle className="text-sm">ITIL Dispatch Guidelines</CardTitle>
              <CardDescription>SLA targets by priority.</CardDescription>
            </CardHeader>
            <CardContent className="space-y-3 text-xs text-brand-muted leading-relaxed">
              <div className="p-3 rounded-lg bg-slate-50 border border-brand-border space-y-1.5">
                <p className="font-semibold text-brand-navy flex items-center gap-1.5">
                  <Info className="w-3.5 h-3.5 text-brand-blue" />
                  <span>SLA Policy</span>
                </p>
                <ul className="space-y-1 list-disc list-inside">
                  <li>Critical: 30m response / 2h resolution</li>
                  <li>High: 1h response / 4h resolution</li>
                  <li>Medium: 4h response / 12h resolution</li>
                  <li>Low: 4h response / 12h resolution</li>
                </ul>
              </div>
            </CardContent>
          </Card>

          <Card padding="md" className="bg-slate-50/70">
            <CardHeader>
              <CardTitle className="text-xs uppercase tracking-wider text-slate-500 font-bold">
                Security Notice
              </CardTitle>
            </CardHeader>
            <CardContent className="text-xs text-brand-muted space-y-2">
              <p>
                Do not submit passwords, API keys, or card numbers. Automated PII masking runs before database persistence. Enable HTTPS/TLS at your reverse proxy in production.
              </p>
            </CardContent>
          </Card>
        </div>
      </div>
    </div>
  );
}

export default function CreateTicketForm() {
  return (
    <ProtectedRoute>
      <CreateTicketFormContent />
    </ProtectedRoute>
  );
}
