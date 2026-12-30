export type HealthStatus =
  | "operational"
  | "degraded"
  | "offline"
  | "checking"
  | "unknown"
  | "not_configured";

export interface HealthComponent {
  key: string;
  category: "core" | "infrastructure" | "router" | "payment" | "messaging" | "jobs" | "security" | "logs";
  displayName: string;
  status: HealthStatus;
  responseTimeMs: number | null;
  errorCode: string | null;
  message: string;
  explanation?: string;
  correctiveAction?: string;
  details: Record<string, unknown> | null;
}

export interface RouterDiagnosticStages {
  registered: boolean;
  peerProvisioned: boolean;
  handshakeEstablished: boolean;
  tunnelReachable: boolean;
  managementApiVerified: boolean;
}

export interface RouterHealthRecord {
  routerId: string;
  displayName: string;
  identity: string | null;
  model: string;
  routerOsVersion: string;
  site: string;
  enabled: boolean;
  tunnelAddress: string | null;
  status: HealthStatus;
  fullyConnected: boolean;
  stages: RouterDiagnosticStages;
  wireGuardStatus: string;
  vpnTunnelStatus: string;
  managementApiStatus: string;
  lastHandshakeAt: string | null;
  lastSeenAt: string | null;
  lastSuccessfulCheckAt: string | null;
  transferRxBytes: number;
  transferTxBytes: number;
  recentFailureCount: number;
  statusReason: string | null;
}

export interface HealthAlertPreferences {
  enabled: boolean;
  inAppEnabled: boolean;
  telegramEnabled: boolean;
  smsEnabled: boolean;
  smsRecipients: string[];
  cooldownMinutes: number;
  recoveryNotifications: boolean;
  memoryWarningPercent: number;
  memoryCriticalPercent: number;
  diskWarningPercent: number;
  diskCriticalPercent: number;
  cpuWarningPercent: number;
  cpuCriticalPercent: number;
  retentionDays: number;
}

export interface HealthSummary {
  overallStatus: HealthStatus;
  operationalCount: number;
  degradedCount: number;
  offlineCount: number;
  unknownCount: number;
  notConfiguredCount: number;
  totalComponents: number;
  activeAlerts: number;
  checkedAt: string;
  lastSuccessfulCheckAt: string | null;
  lastCheckError?: string | null;
}

export interface HealthOverviewResponse {
  summary: HealthSummary;
  components: HealthComponent[];
  preferences: HealthAlertPreferences;
}

export interface HealthAlertRecord {
  id: string;
  incidentKey: string;
  componentKey: string;
  displayName: string;
  severity: "info" | "warning" | "critical";
  status: "open" | "acknowledged" | "resolved";
  title: string;
  message: string;
  errorCode: string | null;
  occurrences: number;
  firstDetectedAt: string;
  lastDetectedAt: string;
  lastNotifiedAt: string | null;
  notificationChannels: string[];
  acknowledgedBy: string | null;
  acknowledgedAt: string | null;
  resolvedBy: string | null;
  resolvedAt: string | null;
  autoResolved: boolean;
}

export interface HealthHistoryEntry {
  id: string;
  componentKey: string;
  category: string;
  displayName: string;
  status: HealthStatus;
  responseTimeMs: number | null;
  errorCode: string | null;
  message: string;
  checkedAt: string;
  recoveredAt: string | null;
}

export interface HealthHistoryResponse {
  range: "24h" | "7d" | "30d";
  since: string;
  checks: HealthHistoryEntry[];
  uptimeByComponent: Record<string, { samples: number; uptimePercent: number | null }>;
}

const API_BASE = ((import.meta.env.VITE_API_BASE_URL as string | undefined) ?? "").replace(/\/+$/, "");

async function healthRequest<T>(path: string, init: RequestInit = {}): Promise<T> {
  const response = await fetch(`${API_BASE}/api/admin/system-health${path}`, {
    ...init,
    credentials: "include",
    headers: {
      Accept: "application/json",
      ...(init.body ? { "Content-Type": "application/json" } : {}),
      ...init.headers,
    },
  });
  if (!response.ok) {
    let message = `Request failed (${response.status}).`;
    try {
      const payload = await response.json();
      if (typeof payload?.error?.message === "string") message = payload.error.message;
    } catch {
      // keep default
    }
    throw new Error(message);
  }
  return response.json() as Promise<T>;
}

export function getSystemHealthOverview(): Promise<HealthOverviewResponse> {
  return healthRequest<HealthOverviewResponse>("/overview");
}

export function getSystemHealthRouters(): Promise<{ checkedAt: string; routers: RouterHealthRecord[] }> {
  return healthRequest<{ checkedAt: string; routers: RouterHealthRecord[] }>("/routers");
}

export function getSystemHealthRouterDetail(routerId: string): Promise<{
  router: RouterHealthRecord;
  logs: Array<{ source: string; timestamp: string | null; status: string; message: string }>;
}> {
  return healthRequest(`/routers/${encodeURIComponent(routerId)}`);
}

export function runSystemHealthRouterAction(
  routerId: string,
  action: "connection_test" | "refresh" | "reconcile_peer",
): Promise<{ action: string; status?: string; router: RouterHealthRecord | null }> {
  return healthRequest(`/routers/${encodeURIComponent(routerId)}/actions`, {
    method: "POST",
    body: JSON.stringify({ action }),
  });
}

export function getSystemHealthAlerts(params: {
  status?: string;
  severity?: string;
  componentKey?: string;
} = {}): Promise<{ alerts: HealthAlertRecord[] }> {
  const qs = new URLSearchParams();
  if (params.status) qs.set("status", params.status);
  if (params.severity) qs.set("severity", params.severity);
  if (params.componentKey) qs.set("componentKey", params.componentKey);
  const query = qs.toString();
  return healthRequest(`/alerts${query ? `?${query}` : ""}`);
}

export function acknowledgeSystemHealthAlert(id: string): Promise<{ alert: HealthAlertRecord }> {
  return healthRequest(`/alerts/${encodeURIComponent(id)}/acknowledge`, { method: "POST" });
}

export function resolveSystemHealthAlert(id: string): Promise<{ alert: HealthAlertRecord }> {
  return healthRequest(`/alerts/${encodeURIComponent(id)}/resolve`, { method: "POST" });
}

export function updateSystemHealthPreferences(
  patch: Partial<HealthAlertPreferences>,
): Promise<{ preferences: HealthAlertPreferences }> {
  return healthRequest("/alerts/preferences", {
    method: "PATCH",
    body: JSON.stringify(patch),
  });
}

export function getSystemHealthHistory(params: {
  componentKey?: string;
  status?: string;
  range?: "24h" | "7d" | "30d";
} = {}): Promise<HealthHistoryResponse> {
  const qs = new URLSearchParams();
  if (params.componentKey) qs.set("componentKey", params.componentKey);
  if (params.status) qs.set("status", params.status);
  if (params.range) qs.set("range", params.range);
  const query = qs.toString();
  return healthRequest(`/history${query ? `?${query}` : ""}`);
}

export function triggerSystemHealthCheck(): Promise<HealthOverviewResponse & { routers: RouterHealthRecord[] }> {
  return healthRequest("/check", { method: "POST" });
}

export function sendSystemHealthTestNotification(input: {
  channel: "in_app" | "telegram" | "sms";
  recipient?: string;
  confirmed: true;
}): Promise<{ sent: boolean; channel: string; message: string }> {
  return healthRequest("/test-notification", {
    method: "POST",
    body: JSON.stringify(input),
  });
}
