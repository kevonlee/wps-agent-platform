import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { api, ApiClientError, getErrorMessage, setCsrfToken } from "./api";
import type { AuthUser, DeploymentSummary } from "./types";
import { ROLE_LABELS } from "./format";

interface AuthContextValue {
  user: AuthUser | null;
  loading: boolean;
  login: (email: string, password: string) => Promise<AuthUser>;
  logout: () => Promise<void>;
  refresh: () => Promise<void>;
  can: (permission: string) => boolean;
  roleLabel: string;
}

const AuthContext = createContext<AuthContextValue | null>(null);

export function AuthProvider({ children }: { children: ReactNode }) {
  const queryClient = useQueryClient();
  const [user, setUser] = useState<AuthUser | null>(null);
  const [checked, setChecked] = useState(false);

  const loadMe = useCallback(async () => {
    try {
      const data = await api<AuthUser>("/api/v1/auth/me");
      setCsrfToken(data.csrf_token);
      setUser(data);
      return data;
    } catch (error) {
      setUser(null);
      if (error instanceof ApiClientError && error.status === 401) {
        // expected before login
      }
      return null;
    } finally {
      setChecked(true);
    }
  }, []);

  useEffect(() => {
    void loadMe();
  }, [loadMe]);

  useEffect(() => {
    const handler = () => {
      setUser(null);
      setCsrfToken("");
    };
    window.addEventListener("auth:unauthorized", handler);
    return () => window.removeEventListener("auth:unauthorized", handler);
  }, []);

  const login = useCallback(async (email: string, password: string) => {
    const data = await api<AuthUser>("/api/v1/auth/login", {
      method: "POST",
      body: { email, password },
    });
    setCsrfToken(data.csrf_token);
    setUser(data);
    queryClient.setQueryData(["me"], data);
    return data;
  }, [queryClient]);

  const logout = useCallback(async () => {
    try {
      await api("/api/v1/auth/logout", { method: "POST" });
    } catch (error) {
      if (!(error instanceof ApiClientError && error.status === 401)) {
        throw new Error(getErrorMessage(error));
      }
    }
    setCsrfToken("");
    setUser(null);
    queryClient.clear();
  }, [queryClient]);

  const refresh = useCallback(async () => {
    await loadMe();
  }, [loadMe]);

  const value = useMemo<AuthContextValue>(() => ({
    user,
    loading: !checked,
    login,
    logout,
    refresh,
    can: (permission: string) => Boolean(user?.permissions.includes(permission)),
    roleLabel: user ? ROLE_LABELS[user.role] ?? user.role : "",
  }), [user, checked, login, logout, refresh]);

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth(): AuthContextValue {
  const value = useContext(AuthContext);
  if (!value) throw new Error("useAuth must be used inside AuthProvider");
  return value;
}

export function useDeploymentQuery(enabled = true) {
  return useQuery({
    queryKey: ["deployment"],
    queryFn: () => api<DeploymentSummary>("/api/v1/deployment"),
    enabled,
    staleTime: 15000,
    refetchInterval: 30000,
  });
}
