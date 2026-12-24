"use client";

import React, { useEffect, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useAuth } from "@/context/AuthContext";
import { Menu, LogOut, LogIn, User } from "lucide-react";

interface AppTopNavbarProps {
  onOpenMobileSidebar: () => void;
}

export const AppTopNavbar: React.FC<AppTopNavbarProps> = ({
  onOpenMobileSidebar,
}) => {
  const { user, logout, companyName } = useAuth();
  const router = useRouter();
  const [health, setHealth] = useState<"checking" | "healthy" | "degraded">("checking");

  useEffect(() => {
    let active = true;
    const check = async () => {
      try {
        const res = await fetch("/api/health", { cache: "no-store" });
        if (!active) return;
        setHealth(res.ok ? "healthy" : "degraded");
      } catch {
        if (active) setHealth("degraded");
      }
    };
    check();
    const id = setInterval(check, 30000);
    return () => {
      active = false;
      clearInterval(id);
    };
  }, []);

  const handleLogout = async () => {
    await logout();
    router.push("/login");
  };

  return (
    <header className="h-16 bg-white border-b border-brand-border sticky top-0 z-20 flex items-center justify-between px-4 lg:px-8 select-none">
      <div className="flex items-center gap-3">
        <button
          onClick={onOpenMobileSidebar}
          className="lg:hidden p-2 rounded-lg text-brand-muted hover:text-brand-navy hover:bg-slate-100 transition-colors"
          aria-label="Open navigation sidebar"
        >
          <Menu className="w-5 h-5" />
        </button>

        <div className="hidden sm:flex items-center gap-2 text-xs text-brand-muted">
          <span className="font-semibold text-brand-navy">{companyName}</span>
          <span>/</span>
          <span className="capitalize">
            {user ? `${user.role} Workspace` : "Authentication"}
          </span>
        </div>
      </div>

      <div className="flex items-center gap-3">
        {/* Live backend health indicator */}
        <div
          className={`hidden md:flex items-center gap-1.5 px-2.5 py-1 rounded-full border text-[11px] font-semibold ${
            health === "healthy"
              ? "bg-teal-50 border-teal-200 text-brand-success"
              : health === "degraded"
              ? "bg-red-50 border-red-200 text-brand-error"
              : "bg-slate-50 border-brand-border text-brand-muted"
          }`}
        >
          <span
            className={`w-1.5 h-1.5 rounded-full ${
              health === "healthy"
                ? "bg-brand-success animate-pulse"
                : health === "degraded"
                ? "bg-brand-error"
                : "bg-slate-400"
            }`}
          />
          <span>
            {health === "healthy"
              ? "API Connected"
              : health === "degraded"
              ? "API Unavailable"
              : "Checking API..."}
          </span>
        </div>

        {user ? (
          <div className="flex items-center gap-2.5">
            <div className="flex items-center gap-2 px-3 py-1.5 rounded-xl border border-brand-border bg-white shadow-subtle">
              <User className="w-4 h-4 text-brand-blue" />
              <div className="text-left hidden sm:block">
                <p className="text-xs font-bold text-brand-navy leading-none">
                  {user.fullName || user.name}
                </p>
                <p className="text-[10px] text-brand-muted font-medium capitalize mt-0.5">
                  {user.role} • {user.department}
                </p>
              </div>
            </div>
            <button
              type="button"
              onClick={handleLogout}
              className="flex items-center gap-1.5 px-3 py-2 rounded-lg border border-brand-border hover:bg-slate-50 text-xs font-semibold text-brand-navy transition-colors"
              aria-label="Sign out"
            >
              <LogOut className="w-3.5 h-3.5" />
              <span className="hidden sm:inline">Sign Out</span>
            </button>
          </div>
        ) : (
          <Link
            href="/login"
            className="flex items-center gap-1.5 px-3.5 py-2 rounded-lg bg-brand-blue hover:bg-brand-blue-hover text-white text-xs font-semibold transition-colors"
          >
            <LogIn className="w-3.5 h-3.5" />
            <span>Sign In</span>
          </Link>
        )}
      </div>
    </header>
  );
};
