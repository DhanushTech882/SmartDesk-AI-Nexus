"use client";

import React, { createContext, useContext, useState, useEffect, useCallback } from "react";
import { apiFetch, ApiError } from "@/lib/api";
import type { UserRole } from "@/lib/constants";

export type { UserRole };

export interface UserProfile {
  id: string;
  username?: string | null;
  name: string;
  fullName: string;
  email: string;
  role: UserRole;
  department: string;
  employeeCode?: string | null;
  emailVerified?: boolean;
}

export interface RegisterInput {
  fullName: string;
  username: string;
  email: string;
  department: string;
  employeeCode: string;
  password: string;
  confirmPassword: string;
}

export interface RegisterOtpResponse {
  requiresVerification: boolean;
  email: string;
  expiresInSeconds: number;
  resendCooldownSeconds: number;
  maxResends?: number;
  message?: string;
}

export interface VerifyOtpResponse {
  verified: boolean;
  message: string;
  user: UserProfile;
}

export interface ResendOtpResponse {
  sent: boolean;
  message: string;
  expiresInSeconds: number;
  resendCooldownSeconds: number;
}

export interface ForgotPasswordResponse {
  sent: boolean;
  message: string;
  expiresInSeconds: number;
  resendCooldownSeconds: number;
}

export interface VerifyResetOtpResponse {
  verified: boolean;
  resetToken: string;
  expiresInSeconds: number;
}

export interface ResetPasswordResponse {
  reset: boolean;
  message: string;
  sessionsRevoked: number;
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
  register: (data: RegisterInput) => Promise<RegisterOtpResponse>;
  verifyOtp: (email: string, otp: string) => Promise<VerifyOtpResponse>;
  resendOtp: (email: string) => Promise<ResendOtpResponse>;
  forgotPassword: (email: string) => Promise<ForgotPasswordResponse>;
  verifyResetOtp: (email: string, otp: string) => Promise<VerifyResetOtpResponse>;
  resetPassword: (email: string, resetToken: string, newPassword: string, confirmPassword: string) => Promise<ResetPasswordResponse>;
  updateProfile: (data: UpdateProfileInput) => Promise<UserProfile>;
  logout: () => Promise<void>;
}

const AuthContext = createContext<AuthContextType>({
  user: null,
  isLoading: true,
  companyName: "Smart Desk Ai",
  refreshSession: async () => {},
  login: async () => {
    throw new Error("AuthProvider not initialized");
  },
  register: async () => {
    throw new Error("AuthProvider not initialized");
  },
  verifyOtp: async () => {
    throw new Error("AuthProvider not initialized");
  },
  resendOtp: async () => {
    throw new Error("AuthProvider not initialized");
  },
  forgotPassword: async () => {
    throw new Error("AuthProvider not initialized");
  },
  verifyResetOtp: async () => {
    throw new Error("AuthProvider not initialized");
  },
  resetPassword: async () => {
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
  const [companyName, setCompanyName] = useState("Smart Desk Ai");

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
    const data = await apiFetch<{ success: boolean } & RegisterOtpResponse>("/api/auth/register", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(input),
    });
    return {
      requiresVerification: Boolean(data.requiresVerification),
      email: data.email,
      expiresInSeconds: data.expiresInSeconds || 300,
      resendCooldownSeconds: data.resendCooldownSeconds || 60,
      maxResends: data.maxResends,
      message: data.message,
    };
  }, []);

  const verifyOtp = useCallback(async (email: string, otp: string) => {
    const data = await apiFetch<{ success: boolean } & VerifyOtpResponse>("/api/auth/verify-otp", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email, otp }),
    });
    return {
      verified: Boolean(data.verified),
      message: data.message,
      user: data.user,
    };
  }, []);

  const resendOtp = useCallback(async (email: string) => {
    const data = await apiFetch<{ success: boolean } & ResendOtpResponse>("/api/auth/resend-otp", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email }),
    });
    return {
      sent: Boolean(data.sent),
      message: data.message,
      expiresInSeconds: data.expiresInSeconds || 300,
      resendCooldownSeconds: data.resendCooldownSeconds || 60,
    };
  }, []);

  const forgotPassword = useCallback(async (email: string) => {
    const data = await apiFetch<{ success: boolean } & ForgotPasswordResponse>("/api/auth/forgot-password", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email }),
    });
    return {
      sent: Boolean(data.sent),
      message: data.message,
      expiresInSeconds: data.expiresInSeconds || 300,
      resendCooldownSeconds: data.resendCooldownSeconds || 60,
    };
  }, []);

  const verifyResetOtp = useCallback(async (email: string, otp: string) => {
    const data = await apiFetch<{ success: boolean } & VerifyResetOtpResponse>("/api/auth/verify-reset-otp", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email, otp }),
    });
    return {
      verified: Boolean(data.verified),
      resetToken: data.resetToken,
      expiresInSeconds: data.expiresInSeconds || 300,
    };
  }, []);

  const resetPassword = useCallback(
    async (email: string, resetToken: string, newPassword: string, confirmPassword: string) => {
      const data = await apiFetch<{ success: boolean } & ResetPasswordResponse>("/api/auth/reset-password", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email, resetToken, newPassword, confirmPassword }),
      });
      return {
        reset: Boolean(data.reset),
        message: data.message,
        sessionsRevoked: Number(data.sessionsRevoked || 0),
      };
    },
    []
  );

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
        verifyOtp,
        resendOtp,
        forgotPassword,
        verifyResetOtp,
        resetPassword,
        updateProfile,
        logout,
      }}
    >
      {children}
    </AuthContext.Provider>
  );
};

export const useAuth = () => useContext(AuthContext);
