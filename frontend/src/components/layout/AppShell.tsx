"use client";

import React, { useState } from "react";
import { usePathname } from "next/navigation";
import { AppSidebar } from "./AppSidebar";
import { AppTopNavbar } from "./AppTopNavbar";
import { ErrorBoundary } from "@/components/ErrorBoundary";
import { useAuth } from "@/context/AuthContext";

export interface AppShellProps {
  children: React.ReactNode;
}

export const AppShell: React.FC<AppShellProps> = ({ children }) => {
  const pathname = usePathname();
  const { user, isLoading } = useAuth();
  const [isSidebarCollapsed, setIsSidebarCollapsed] = useState(false);
  const [isMobileSidebarOpen, setIsMobileSidebarOpen] = useState(false);

  // Render public welcome page and login screen without the authenticated workspace sidebar/navbar
  const isStandalonePublic =
    pathname === "/login" || (pathname === "/" && (isLoading || !user));

  if (isStandalonePublic) {
    return (
      <div className="min-h-screen bg-brand-bg text-brand-text">
        <ErrorBoundary>{children}</ErrorBoundary>
      </div>
    );
  }

  return (
    <div className="min-h-screen flex bg-brand-bg text-brand-text">
      <AppSidebar
        isCollapsed={isSidebarCollapsed}
        onToggleCollapse={() => setIsSidebarCollapsed(!isSidebarCollapsed)}
        isMobileOpen={isMobileSidebarOpen}
        onCloseMobile={() => setIsMobileSidebarOpen(false)}
      />

      <div className="flex-1 flex flex-col min-w-0">
        <AppTopNavbar onOpenMobileSidebar={() => setIsMobileSidebarOpen(true)} />

        <main className="flex-1 p-4 md:p-6 lg:p-8 max-w-7xl w-full mx-auto">
          <ErrorBoundary>{children}</ErrorBoundary>
        </main>

        <footer className="border-t border-brand-border bg-white py-5 text-xs text-brand-muted">
          <div className="max-w-7xl mx-auto px-4 lg:px-8 flex flex-col sm:flex-row items-center justify-between gap-3 text-center sm:text-left">
            <div className="flex items-center gap-2">
              <span className="font-semibold text-brand-navy">Smart Desk Ai ITSM</span>
              <span>•</span>
              <span>Enterprise Cognitive Support Desk</span>
            </div>
            <div className="flex items-center gap-3 text-[11px]">
              <span>Phase 1 Core Platform</span>
              <span>•</span>
              <span>Version 1.0</span>
            </div>
          </div>
        </footer>
      </div>
    </div>
  );
};
