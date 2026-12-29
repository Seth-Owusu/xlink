import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { useLocation } from "react-router-dom";
import { AdminApiError, getCurrentAdmin, type AdminIdentity } from "../adminApi";

export type AdminAuthStatus = "idle" | "loading" | "authenticated" | "unauthenticated" | "error";

export interface AdminAuthContextValue {
  admin: AdminIdentity | null;
  status: AdminAuthStatus;
  error: string | null;
  refresh: () => Promise<AdminIdentity | null>;
  setAuthenticated: (identity: AdminIdentity) => void;
  clearAuth: () => void;
}

const AdminAuthContext = createContext<AdminAuthContextValue | null>(null);

export function resolveSafeAdminDestination(from: unknown): string {
  if (typeof from === "string") {
    if (
      from.startsWith("/admin") &&
      !from.startsWith("/admin/login") &&
      !from.startsWith("//")
    ) {
      return from;
    }
    return "/admin";
  }

  if (typeof from === "object" && from !== null && "pathname" in from) {
    const pathname = typeof from.pathname === "string" ? from.pathname : "";
    const search =
      "search" in from && typeof from.search === "string" ? from.search : "";
    const hash =
      "hash" in from && typeof from.hash === "string" ? from.hash : "";
    const candidate = `${pathname}${search}${hash}`;
    return resolveSafeAdminDestination(candidate);
  }

  return "/admin";
}

export function AdminAuthProvider({ children }: { children: ReactNode }) {
  const location = useLocation();
  const isAdminRoute =
    location.pathname === "/admin" || location.pathname.startsWith("/admin/");
  const [admin, setAdmin] = useState<AdminIdentity | null>(null);
  const [status, setStatus] = useState<AdminAuthStatus>(isAdminRoute ? "loading" : "idle");
  const [error, setError] = useState<string | null>(null);
  const requestSeqRef = useRef(0);
  const initializedRef = useRef(false);

  const setAuthenticated = useCallback((identity: AdminIdentity) => {
    requestSeqRef.current += 1;
    initializedRef.current = true;
    setAdmin(identity);
    setError(null);
    setStatus("authenticated");
  }, []);

  const clearAuth = useCallback(() => {
    requestSeqRef.current += 1;
    initializedRef.current = true;
    setAdmin(null);
    setError(null);
    setStatus("unauthenticated");
  }, []);

  const refresh = useCallback(async (): Promise<AdminIdentity | null> => {
    const seq = requestSeqRef.current + 1;
    requestSeqRef.current = seq;
    setStatus((current) => (current === "authenticated" ? current : "loading"));
    setError(null);

    try {
      const identity = await getCurrentAdmin();
      if (requestSeqRef.current !== seq) return null;
      initializedRef.current = true;
      setAdmin(identity);
      setStatus("authenticated");
      return identity;
    } catch (cause: unknown) {
      if (requestSeqRef.current !== seq) return null;
      initializedRef.current = true;
      if (cause instanceof AdminApiError && cause.status === 401) {
        setAdmin(null);
        setError(null);
        setStatus("unauthenticated");
        return null;
      }
      setError(
        cause instanceof Error
          ? cause.message
          : "Unable to verify your administrator session.",
      );
      setStatus("error");
      return null;
    }
  }, []);

  useEffect(() => {
    if (!isAdminRoute) return;
    if (initializedRef.current && status !== "idle") return;
    void refresh();
  }, [isAdminRoute, refresh, status]);

  const value = useMemo<AdminAuthContextValue>(
    () => ({
      admin,
      status,
      error,
      refresh,
      setAuthenticated,
      clearAuth,
    }),
    [admin, clearAuth, error, refresh, setAuthenticated, status],
  );

  return (
    <AdminAuthContext.Provider value={value}>
      {children}
    </AdminAuthContext.Provider>
  );
}

export function useAdminAuth(): AdminAuthContextValue {
  const context = useContext(AdminAuthContext);
  if (!context) {
    throw new Error("useAdminAuth must be used inside AdminAuthProvider.");
  }
  return context;
}
