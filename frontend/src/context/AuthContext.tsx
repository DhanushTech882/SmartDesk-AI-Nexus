"use client";

import React, { createContext, useContext, useState, useEffect, useCallback } from "react";
import { apiFetch, ApiError } from "@/lib/api";
import type { UserRole } from "@/lib/constants";

export type { UserRole };

export interface UserProfile {
  id: string;
  name: string;
  fullName: string;
  email: string;
  role: UserRole;
  department: string;
  employeeCode?: string | null;
}

interface RegisterInput {
  email: string;
  password: string;
  fullName: string;
  department?: string;
  employeeCode?: string;
}

interface UpdateProfileInput {
  fullName: string;
  department: string;
  employeeCode?: string | null;
}

interface AuthContextType {
  user: UserProfile | null;
  isLoading: boolean;
  companyName: string;
  refreshSession: () => Promise<void>;
  login: (email: string, password: string) => Promise<UserProfile>;
  register: (data: RegisterInput) => Promise<UserProfile>;
  updateProfile: (data: UpdateProfileInput) => Promise<UserProfile>;
  logout: () => Promise<void>;
}

const AuthContext = createContext<AuthContextType>({
  user: null,
  isLoading: true,
  companyName: "Origin X",
  refreshSession: async () => {},
  login: async () => {
    throw new Error("AuthProvider not initialized");
  },
  register: async () => {
    throw new Error("AuthProvider not initialized");
  },
  updateProfile: async () => {
    throw new Error("AuthProvider not initialized");
  },
  logout: async () => {},
});

export const AuthProvider = ({ children }: { children: React.ReactNode }) => {
  const [user, setUser] = useState<UserProfile | null>(null);
  const [isLoading, setIsLoading] = useState(true);
  const [companyName, setCompanyName] = useState("Origin X");

  const refreshSession = useCallback(async () => {
    setIsLoading(true);
    try {
      const data = await apiFetch<{ success: boolean; user: UserProfile }>("/api/auth/me");
      setUser(data.user || null);
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        setUser(null);
      } else {
        setUser(null);
      }
    } finally {
      setIsLoading(false);
    }
  }, []);

  useEffect(() => {
    refreshSession();
    apiFetch<{ name?: string }>("/api/company")
      .then((c) => {
        if (c?.name) setCompanyName(c.name);
      })
      .catch(() => {});
  }, [refreshSession]);

  const login = useCallback(async (email: string, password: string) => {
    const data = await apiFetch<{ success: boolean; user: UserProfile }>("/api/auth/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email, password }),
    });
    setUser(data.user);
    return data.user;
  }, []);

  const register = useCallback(async (input: RegisterInput) => {
    const data = await apiFetch<{ success: boolean; user: UserProfile }>("/api/auth/register", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(input),
    });
    return data.user;
  }, []);

  const updateProfile = useCallback(async (input: UpdateProfileInput) => {
    const data = await apiFetch<{ success: boolean; user: UserProfile }>("/api/auth/profile", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(input),
    });
    setUser(data.user);
    return data.user;
  }, []);

  const logout = useCallback(async () => {
    try {
      await apiFetch("/api/auth/logout", { method: "POST" });
    } finally {
      setUser(null);
    }
  }, []);

  return (
    <AuthContext.Provider
      value={{
        user,
        isLoading,
        companyName,
        refreshSession,
        login,
        register,
        updateProfile,
        logout,
      }}
    >
      {children}
    </AuthContext.Provider>
  );
};

export const useAuth = () => useContext(AuthContext);
