import { getPublicApiUrl } from "./config";
import type { IssuedVoucher, VoucherRecord } from "./voucherApi";
import type { HotspotPackage } from "./types";

export interface AdminIdentity {
  id: string;
  email: string;
  role: "owner" | "administrator" | "support";
}

export interface AdminPackage extends HotspotPackage {
  durationSeconds: number;
  dataLimitBytes?: number | null;
  enabled: boolean;
  deviceLimit?: number | null;
  speedLimits?: {
    uploadKbps?: number | null;
    downloadKbps?: number | null;
  };
  sessionPolicy?: "single" | "multiple";
  createdAt?: string;
  updatedAt?: string;
}

export type AdminPackageInput = Omit<
  AdminPackage,
  "id" | "createdAt" | "updatedAt" | "validityHours"
>;

export interface AdminRouterMapping {
  packageId: string;
  profileName: string;
}

export interface AdminRouter {
  id: string;
  displayName: string;
  location: string;
  vendor: "mikrotik" | "ruijie" | "unknown";
  managementMode: "private-network" | "cloud";
  managementAddress: string;
  deviceModel: string;
  firmwareVersion: string;
  hotspotSettings: {
    ssid: string;
    portalProfile: string;
    packageMappings: AdminRouterMapping[];
  };
  setupProfile: {
    routerState: "blank" | "working";
    wifiVouchers: boolean;
    pppoeLines: boolean;
    brandedPortal: boolean;
    blockHotspotSharing: boolean;
    capacity: "S" | "M" | "L" | "XL";
    loginPageAddress: string;
    officeNetwork: boolean;
    internetPort: string;
  };
  enabled: boolean;
  connectionStatus: "unknown" | "online" | "offline";
  registrationStatus: "unregistered" | "pending" | "registered";
  registeredAt?: string | null;
  gatewayHandshakeAt?: string | null;
  routerAuthenticatedAt?: string | null;
  createdAt?: string;
  updatedAt?: string;
}

export interface AdminGatewayRevocation {
  status: "pending" | "not_required";
  jobId?: string;
}

export interface AdminRouterMutationResult {
  router: AdminRouter;
  gatewayRevocation?: AdminGatewayRevocation;
}

export interface AdminRouterDisableResult extends AdminRouterMutationResult {
  gatewayRevocation: AdminGatewayRevocation;
}

export type AdminRouterInput = Omit<
  AdminRouter,
  | "id"
  | "vendor"
  | "connectionStatus"
  | "registrationStatus"
  | "registeredAt"
  | "gatewayHandshakeAt"
  | "routerAuthenticatedAt"
  | "createdAt"
  | "updatedAt"
> & {
  vendor: "mikrotik" | "ruijie";
};

export interface AdminRouterEnrollment {
  routerId: string;
  status: "unregistered" | "pending" | "expired" | "registered";
  createdAt: string | null;
  expiresAt: string | null;
  registeredAt: string | null;
}

export interface AdminRouterInstallationScript {
  script: string;
  expiresAt: string;
  gatewayId: string;
}

export interface AdminGatewayReadiness {
  status: "available" | "unavailable";
  reason: string;
  lastAgentHeartbeatAt?: string | null;
  interfaceName?: string | null;
  peerCount?: number;
}

export interface AdminGatewayRegistration {
  id: string;
  routerId: string;
  gatewayId: string;
  routerIdentity: string;
  tunnelAddress: string;
  status: "pending" | "connected" | "offline" | "revoked";
  active: boolean;
  provisioningStatus:
    | "not_requested"
    | "queued"
    | "provisioning"
    | "provisioned"
    | "failed"
    | "revocation_pending"
    | "revocation_failed"
    | "revoked";
  provisioningJobId: string | null;
  publicKeyFingerprint: string | null;
  registeredAt: string;
  connectedAt: string | null;
  lastHandshakeAt: string | null;
  lastAgentHeartbeatAt: string | null;
  transferRxBytes: number | null;
  transferTxBytes: number | null;
  allowedIps: string[];
  statusReason: string | null;
  revokedAt: string | null;
}

export type AdminGatewayJobStatus =
  | "queued"
  | "running"
  | "succeeded"
  | "failed"
  | "cancelled";

export type AdminGatewayAuditCategory =
  | "pending"
  | "active"
  | "completed"
  | "failed"
  | "inconsistent";

export interface AdminGatewayAuditPagination {
  page: number;
  pageSize: number;
  total: number;
  totalPages: number;
}

export interface AdminGatewayAuditRegistration {
  id: string;
  routerId: string;
  routerIdentity: string | null;
  gatewayId: string | null;
  status: string | null;
  active: boolean | null;
  provisioningStatus: string | null;
  provisioningJobId: string | null;
  tunnelAddress: string | null;
  tunnelAddressReserved: boolean | null;
  registeredAt: string | null;
  connectedAt: string | null;
  lastHandshakeAt: string | null;
  revokedAt: string | null;
  createdAt: string | null;
  updatedAt: string | null;
}

export interface AdminGatewayOperationsAudit {
  jobs: Array<{
    id: string;
    jobId: string;
    gatewayId: string;
    routerId: string;
    routerIdentity: string;
    operation: string;
    status: string;
    category: AdminGatewayAuditCategory;
    consistency: "consistent" | "inconsistent";
    issues: string[];
    active: boolean;
    attempts: number;
    errorCode: string | null;
    leaseExpiresAt: string | null;
    completedAt: string | null;
    createdAt: string | null;
    updatedAt: string | null;
    registration: AdminGatewayAuditRegistration | null;
  }>;
  pagination: AdminGatewayAuditPagination;
  statusCounts: Record<AdminGatewayJobStatus, number> & {
    unrecognized: number;
    total: number;
  };
  registrationAudit: {
    records: Array<{
      registration: AdminGatewayAuditRegistration;
      job: {
        jobId: string;
        operation: string;
        status: string;
        active: boolean;
        createdAt: string | null;
        updatedAt: string | null;
        completedAt: string | null;
      } | null;
      category: AdminGatewayAuditCategory;
      consistency: "consistent" | "inconsistent";
      issues: string[];
    }>;
    pagination: AdminGatewayAuditPagination;
  };
}

export class AdminApiError extends Error {
  readonly status: number;
  readonly code?: string;

  constructor(message: string, status: number, code?: string) {
    super(message);
    this.name = "AdminApiError";
    this.status = status;
    this.code = code;
  }
}

async function adminRequest<T>(path: string, init: RequestInit = {}): Promise<T> {
  const response = await fetch(getPublicApiUrl(`/api/admin${path}`), {
    ...init,
    credentials: "include",
    cache: "no-store",
    headers: {
      Accept: "application/json",
      ...(init.body ? { "Content-Type": "application/json" } : {}),
      ...init.headers,
    },
  });

  if (response.status === 204) {
    return undefined as T;
  }

  const responseBody = await response.text();
  let payload: unknown;
  if (responseBody) {
    try {
      payload = JSON.parse(responseBody);
    } catch {
      if (response.ok) {
        throw new AdminApiError("The admin service returned an invalid response.", response.status);
      }
    }
  } else if (response.ok) {
    throw new AdminApiError("The admin service returned an empty response.", response.status);
  }

  if (!response.ok) {
    const message =
      typeof payload === "object" &&
      payload !== null &&
      "error" in payload &&
      typeof payload.error === "object" &&
      payload.error !== null &&
      "message" in payload.error &&
      typeof payload.error.message === "string"
        ? payload.error.message
        : response.status === 401
          ? "Sign in is required."
          : response.status >= 500
            ? "The admin service is unavailable. Start the API server and verify its database connection."
            : `The admin request failed (HTTP ${response.status}).`;
    const code = getAdminDataErrorCode(payload) ?? undefined;
    throw new AdminApiError(message, response.status, code);
  }
  return payload as T;
}

export async function getCurrentAdmin(): Promise<AdminIdentity> {
  const result = await adminRequest<{ admin: AdminIdentity }>("/auth/me");
  return result.admin;
}

export async function loginAdmin(email: string, password: string): Promise<AdminIdentity> {
  const result = await adminRequest<{ admin: AdminIdentity }>("/auth/login", {
    method: "POST",
    body: JSON.stringify({ email, password }),
  });
  return result.admin;
}

export async function logoutAdmin(): Promise<void> {
  await adminRequest<void>("/auth/logout", { method: "POST" });
}

export async function getAdminPackages(): Promise<AdminPackage[]> {
  const result = await adminRequest<{ packages: AdminPackage[] }>("/packages");
  return result.packages;
}

export async function createAdminPackage(plan: AdminPackageInput): Promise<AdminPackage> {
  const result = await adminRequest<{ package: AdminPackage }>("/packages", {
    method: "POST",
    body: JSON.stringify({
      ...plan,
      currency: "GHS",
      pricePesewas: plan.pricePesewas,
      durationSeconds: plan.durationSeconds,
    }),
  });
  return result.package;
}

export async function updateAdminPackage(
  id: string,
  plan: Partial<AdminPackage>,
): Promise<AdminPackage> {
  const result = await adminRequest<{ package: AdminPackage }>(`/packages/${encodeURIComponent(id)}`, {
    method: "PATCH",
    body: JSON.stringify(plan),
  });
  return result.package;
}

export async function disableAdminPackage(id: string): Promise<AdminPackage> {
  const result = await adminRequest<{ package: AdminPackage }>(`/packages/${encodeURIComponent(id)}`, {
    method: "DELETE",
  });
  return result.package;
}

export async function getAdminRouters(): Promise<AdminRouter[]> {
  const result = await adminRequest<{ routers: AdminRouter[] }>("/routers");
  return result.routers;
}

export async function createAdminRouter(router: AdminRouterInput): Promise<AdminRouter> {
  const result = await adminRequest<{ router: AdminRouter }>("/routers", {
    method: "POST",
    body: JSON.stringify(router),
  });
  return result.router;
}

export async function updateAdminRouter(
  id: string,
  router: Partial<AdminRouterInput>,
): Promise<AdminRouterMutationResult> {
  return adminRequest<AdminRouterMutationResult>(`/routers/${encodeURIComponent(id)}`, {
    method: "PATCH",
    body: JSON.stringify(router),
  });
}

export async function disableAdminRouter(id: string): Promise<AdminRouterDisableResult> {
  return adminRequest<AdminRouterDisableResult>(`/routers/${encodeURIComponent(id)}`, {
    method: "DELETE",
  });
}

export async function getAdminGatewayReadiness(): Promise<AdminGatewayReadiness> {
  const result = await adminRequest<{ gateway: AdminGatewayReadiness }>("/provisioning/gateway");
  return result.gateway;
}

export async function getAdminGatewayRegistrations(): Promise<AdminGatewayRegistration[]> {
  const result = await adminRequest<{ registrations: AdminGatewayRegistration[] }>(
    "/router-gateway/registrations",
  );
  return result.registrations;
}

export async function getAdminRouterGatewayRegistration(
  id: string,
): Promise<AdminGatewayRegistration | null> {
  const result = await adminRequest<{ registration: AdminGatewayRegistration | null }>(
    `/routers/${encodeURIComponent(id)}/gateway-registration`,
  );
  return result.registration;
}

export async function registerAdminRouterGateway(
  id: string,
  wireGuardPublicKey: string,
): Promise<{ registration: AdminGatewayRegistration; idempotent?: boolean }> {
  return adminRequest<{ registration: AdminGatewayRegistration; idempotent?: boolean }>(
    `/routers/${encodeURIComponent(id)}/gateway-registration`,
    {
      method: "POST",
      body: JSON.stringify({ wireGuardPublicKey }),
    },
  );
}

export async function provisionAdminRouterGateway(
  id: string,
): Promise<{ job: { jobId: string; operation: "provision"; status: string; idempotent: boolean } | null; registration: AdminGatewayRegistration }> {
  return adminRequest(
    `/routers/${encodeURIComponent(id)}/gateway-provisioning`,
    { method: "POST" },
  );
}

export async function revokeAdminRouterGateway(
  id: string,
): Promise<{ job: { jobId: string; operation: "revoke"; status: string; idempotent: boolean } | null; registration: AdminGatewayRegistration; idempotent?: boolean }> {
  return adminRequest(
    `/routers/${encodeURIComponent(id)}/gateway-registration`,
    { method: "DELETE" },
  );
}

export async function getAdminRouterEnrollment(id: string): Promise<AdminRouterEnrollment> {
  const result = await adminRequest<{ enrollment: AdminRouterEnrollment }>(
    `/routers/${encodeURIComponent(id)}/enrollment`,
  );
  return result.enrollment;
}

export async function createAdminRouterEnrollment(
  id: string,
): Promise<{ enrollment: AdminRouterEnrollment & { token: string } }> {
  return adminRequest<{ enrollment: AdminRouterEnrollment & { token: string } }>(
    `/routers/${encodeURIComponent(id)}/enrollment`,
    { method: "POST" },
  );
}

export type RouterOnboardingMode = "preserve-existing" | "fresh-xlink";

export interface AdminRouterOnboardingStatus {
  routerId: string;
  onboardingMode: RouterOnboardingMode;
  overallState: string;
  manageable: boolean;
  hardwareVerified: boolean;
  stages: {
    profile: {
      ready: boolean;
      vendor: string | null;
      deviceModel: string;
      firmwareVersion: string;
    };
    gatewayAgent: {
      status: string;
      reason: string | null;
      lastAgentHeartbeatAt: string | null;
    };
    enrollment: {
      status: string;
      registeredAt: string | null;
      expiresAt: string | null;
    };
    wireguardTunnel: {
      status: string;
      provisioningStatus: string;
      routerIdentity: string | null;
      tunnelAddress: string | null;
      lastHandshakeAt: string | null;
      transferRxBytes: number | null;
      transferTxBytes: number | null;
    };
    routerBootstrap: {
      reported: boolean;
      verifiedAt: string | null;
      report: {
        boardName?: string;
        architecture?: string;
        routerOsVersion?: string;
        tunnelAddress?: string;
        apiPort?: number;
        apiServiceEnabled?: boolean;
        tlsCertificatePresent?: boolean;
        firewallRuleInstalled?: boolean;
      } | null;
      tlsActivation?: {
        routerId: string;
        tunnelAddress: string;
        certificateName: string;
        apiPort: number;
        sanExtension: string;
        routerOsCommands: string[];
      } | null;
    };
    managementProxy: {
      proxyOnline: boolean;
      lastPollAt: string | null;
      managementConnectionStatus: string;
      routerOsStatus: string;
    };
  };
  apiCredentialHandoff?: {
    available: boolean;
    expiresAt: string | null;
  };
  connectionSummary?: {
    stage:
      | "ready"
      | "setting_up"
      | "connecting_securely"
      | "finishing_setup"
      | "connected"
      | "needs_attention";
    headline: string;
    message: string;
    connected: boolean;
    connectedSince: string | null;
    canRetry: boolean;
  };
  missingPrerequisites: string[];
}

export interface ClaimedRouterApiCredentials {
  routerId: string;
  username: string;
  password: string;
  port: number;
  credentialsFilePath: string;
  requiredMode: string;
  oneTimeConsumed: boolean;
}

export async function claimAdminRouterApiCredentialHandoff(
  id: string,
): Promise<ClaimedRouterApiCredentials> {
  return adminRequest<ClaimedRouterApiCredentials>(
    `/routers/${encodeURIComponent(id)}/api-credential-handoff/claim`,
    { method: "POST" },
  );
}

export async function getAdminRouterOnboardingStatus(
  id: string,
): Promise<AdminRouterOnboardingStatus> {
  return adminRequest<AdminRouterOnboardingStatus>(
    `/routers/${encodeURIComponent(id)}/onboarding-status`,
  );
}

export async function createAdminRouterInstallationScript(
  id: string,
  options: { mode?: RouterOnboardingMode } = {},
): Promise<AdminRouterInstallationScript & { mode?: RouterOnboardingMode }> {
  return adminRequest<AdminRouterInstallationScript & { mode?: RouterOnboardingMode }>(
    `/routers/${encodeURIComponent(id)}/installation-script`,
    {
      method: "POST",
      ...(options.mode ? { body: JSON.stringify({ mode: options.mode }) } : {}),
    },
  );
}

export async function revokeAdminRouterEnrollment(
  id: string,
): Promise<AdminRouterEnrollment> {
  const result = await adminRequest<{ enrollment: AdminRouterEnrollment }>(
    `/routers/${encodeURIComponent(id)}/enrollment`,
    { method: "DELETE" },
  );
  return result.enrollment;
}

export interface AdminDashboardData {
  summary: {
    revenueTodayPesewas: number;
    revenueMonthPesewas: number;
    successfulTransactions: number;
    failedTransactions: number;
    totalCustomers: number;
    activeSessions: number;
    totalRouters: number;
    paymentsToday: number;
    paymentsMonth: number;
    compensationTrackedPesewas: number;
    customerCompensationRatePercent: number;
  };
  recentTransactions: Array<{
    id: string;
    reference: string;
    customerPhone: string | null;
    packageName: string | null;
    amountPesewas: number;
    status: string;
    activationStatus: string;
    smsStatus: string;
    createdAt: string;
  }>;
  topBuyers: Array<{
    buyerPhone: string;
    purchaseCount: number;
    totalSpentPesewas: number;
    compensationPesewas: number;
  }>;
}

async function adminDataRequest<T>(path: string, init: RequestInit = {}): Promise<T> {
  const response = await fetch(getPublicApiUrl(`/api/admin/data${path}`), {
    ...init,
    credentials: "include",
    cache: "no-store",
    headers: {
      Accept: "application/json",
      ...(init.body ? { "Content-Type": "application/json" } : {}),
      ...init.headers,
    },
  });
  const text = await response.text();
  let payload: unknown = null;
  try {
    payload = text ? JSON.parse(text) : null;
  } catch {
    const message = response.ok
      ? "The administration data service returned invalid JSON."
      : `The administration data service failed (HTTP ${response.status}).`;
    throw new AdminApiError(message, response.status);
  }
  if (!response.ok) {
    const message = getAdminDataErrorMessage(payload)
      ?? (response.status === 401
        ? "Sign in is required."
        : "The administration data service is unavailable.");
    const code = getAdminDataErrorCode(payload) ?? undefined;
    throw new AdminApiError(message, response.status, code);
  }
  if (!payload) {
    throw new AdminApiError("The administration data service returned an empty response.", response.status);
  }
  return payload as T;
}

function getAdminDataErrorMessage(payload: unknown): string | null {
  if (typeof payload !== "object" || payload === null) return null;
  if ("error" in payload) {
    const error = payload.error;
    if (typeof error === "object" && error !== null && "message" in error && typeof error.message === "string" && error.message.trim()) {
      return error.message;
    }
  }
  if ("record" in payload) {
    const record = payload.record;
    if (typeof record === "object" && record !== null && "failureReason" in record && typeof record.failureReason === "string" && record.failureReason.trim()) {
      return record.failureReason;
    }
  }
  return null;
}

function getAdminDataErrorCode(payload: unknown): string | null {
  if (typeof payload !== "object" || payload === null || !("error" in payload)) return null;
  const error = payload.error;
  if (typeof error !== "object" || error === null || !("code" in error)) return null;
  return typeof error.code === "string" ? error.code : null;
}

export async function getAdminDashboard(): Promise<AdminDashboardData> {
  return adminDataRequest<AdminDashboardData>("/dashboard");
}

export async function getAdminGatewayOperationsAudit(input: {
  page: number;
  registrationPage: number;
  pageSize: number;
  status: "all" | AdminGatewayJobStatus;
}): Promise<AdminGatewayOperationsAudit> {
  const query = new URLSearchParams({
    page: String(input.page),
    registrationPage: String(input.registrationPage),
    pageSize: String(input.pageSize),
    status: input.status,
  });
  return adminDataRequest<AdminGatewayOperationsAudit>(`/gateway-operations?${query}`);
}

export async function getAdminCustomers(): Promise<{ customers: Array<Record<string, unknown>> }> {
  return adminDataRequest<{ customers: Array<Record<string, unknown>> }>("/customers");
}

export async function getAdminConnections(): Promise<{ connections: Array<Record<string, unknown>>; liveDataAvailable: boolean; unavailableReason: string }> {
  return adminDataRequest("/connections");
}

export async function getAdminTransactions(): Promise<{ transactions: Array<Record<string, unknown>> }> {
  return adminDataRequest("/transactions");
}

export async function getAdminVouchers(params: {
  search?: string;
  status?: string;
  packageId?: string;
} = {}): Promise<{ vouchers: VoucherRecord[] }> {
  const query = new URLSearchParams();
  if (params.search && params.search.trim()) query.set("search", params.search.trim());
  if (params.status && params.status !== "all") query.set("status", params.status);
  if (params.packageId && params.packageId !== "all") query.set("packageId", params.packageId);
  const suffix = query.toString() ? `?${query.toString()}` : "";
  return adminDataRequest<{ vouchers: VoucherRecord[] }>(`/vouchers${suffix}`);
}

export async function getAdminVoucherDetail(id: string): Promise<{ voucher: VoucherRecord }> {
  return adminDataRequest<{ voucher: VoucherRecord }>(`/vouchers/${encodeURIComponent(id)}`);
}


export async function getAdminAudit(): Promise<{ events: Array<Record<string, unknown>> }> {
  return adminDataRequest("/audit");
}

export async function getAdminStaff(): Promise<{ staff: Array<Record<string, unknown>> }> {
  return adminDataRequest("/staff");
}

export interface AdminNotificationItem {
  id: string;
  type: string;
  severity: "low" | "medium" | "high" | "critical" | string;
  title: string;
  message?: string;
  link?: string;
  read?: boolean;
  archived?: boolean;
  count?: number;
  createdAt?: string;
  source?: string;
  metadata?: Record<string, unknown> | null;
}

export interface AdminNotificationsResponse {
  notifications: AdminNotificationItem[];
  unreadCount?: number;
  total?: number;
  archivedCount?: number;
}

export async function getAdminNotifications(params: {
  filter?: "all" | "unread" | "urgent" | "archived";
  category?: string;
  limit?: number;
} = {}): Promise<AdminNotificationsResponse> {
  const query = new URLSearchParams();
  if (params.filter && params.filter !== "all") query.set("filter", params.filter);
  if (params.category && params.category !== "all") query.set("category", params.category);
  if (params.limit !== undefined) query.set("limit", String(params.limit));
  const suffix = query.toString() ? `?${query.toString()}` : "";
  return adminDataRequest(`/notifications${suffix}`);
}

export async function markAllAdminNotificationsRead(): Promise<{ updated: number; unreadCount: number }> {
  return adminDataRequest("/notifications/mark-all-read", { method: "POST" });
}

export async function archiveAdminNotification(id: string, archived = true): Promise<{ notification: AdminNotificationItem }> {
  return adminDataRequest(`/notifications/${encodeURIComponent(id)}/archive`, {
    method: "PATCH",
    body: JSON.stringify({ archived }),
  });
}

export function subscribeAdminNotificationsStream(
  onUpdate: (payload: { unreadCount: number; timestamp: number }) => void,
  onError?: () => void,
): () => void {
  const url = getPublicApiUrl("/api/admin/data/notifications/stream");
  const eventSource = new EventSource(url, { withCredentials: true });
  eventSource.addEventListener("notifications", (event) => {
    try {
      const data = JSON.parse(event.data) as { unreadCount?: number; timestamp?: number };
      if (typeof data.unreadCount === "number") {
        onUpdate({ unreadCount: data.unreadCount, timestamp: data.timestamp ?? Date.now() });
      }
    } catch {
      // Ignore malformed SSE event payload.
    }
  });
  eventSource.onerror = () => {
    if (onError) onError();
  };
  return () => {
    eventSource.close();
  };
}

export interface AdminNetworkRouterStatus {
  id: string;
  name: string;
  vendor?: string;
  model?: string | null;
  address: string;
  status: "unknown" | "online" | "offline";
  profileSaved?: boolean;
  tunnelStatus?: "connected" | "offline" | "revoked" | "not_configured";
  managementConnectionStatus?: "connected" | "disconnected" | "not_configured" | "unmatched" | "unknown";
  routerOsStatus?:
    | "authenticated"
    | "disconnected"
    | "authentication_failed"
    | "certificate_error"
    | "timeout"
    | "unavailable"
    | "unknown";
  manageable?: boolean;
  simulated?: boolean;
  managementReason?: string | null;
  lastHealthCheckAt: string | null;
}

export async function getAdminNetwork(): Promise<{
  routers: AdminNetworkRouterStatus[];
  accessPoints: Array<Record<string, unknown>>;
  unavailableReason: string;
}> {
  return adminDataRequest("/network");
}

export async function getAdminSettings(): Promise<{ settings: Record<string, unknown> }> {
  return adminDataRequest("/settings");
}

export async function retryAdminActivation(transactionId: string): Promise<{
  activationStatus: string;
  reconciled?: boolean;
  commandId?: string;
}> {
  return adminDataRequest(`/transactions/${encodeURIComponent(transactionId)}/activation-retry`, { method: "POST" });
}

export interface AdminRouterOperation {
  commandId: string;
  siteId: string;
  transport: string;
  routerId: string | null;
  operation: string;
  sourceType: string | null;
  sourceId: string | null;
  status: "queued" | "running" | "succeeded" | "failed" | "expired" | "uncertain";
  attempts: number;
  errorCode: string | null;
  error: string | null;
  uncertain: boolean;
  reconciliationStatus: string | null;
  reconciledAt: string | null;
  leaseExpiresAt: string | null;
  createdAt: string | null;
  updatedAt: string | null;
}

export async function getAdminRouterOperations(params: {
  status?: string;
  routerId?: string;
  limit?: number;
} = {}): Promise<{ operations: AdminRouterOperation[] }> {
  const query = new URLSearchParams();
  if (params.status) query.set("status", params.status);
  if (params.routerId) query.set("routerId", params.routerId);
  if (params.limit !== undefined) query.set("limit", String(params.limit));
  const suffix = query.toString() ? `?${query.toString()}` : "";
  return adminDataRequest(`/router-operations${suffix}`);
}

export async function reconcileAdminRouterOperation(
  commandId: string,
  input: { routerId?: string; username?: string } = {},
): Promise<{
  ok: boolean;
  outcome?: string;
  status: string;
  uncertain?: boolean;
  reconciliationStatus?: string | null;
  errorCode?: string | null;
  error?: string | null;
}> {
  return adminDataRequest(`/router-operations/${encodeURIComponent(commandId)}/reconcile`, {
    method: "POST",
    body: JSON.stringify(input),
  });
}

export async function disconnectAdminConnection(accountId: string): Promise<void> {
  await adminDataRequest<{ status: string }>(`/connections/${encodeURIComponent(accountId)}/disconnect`, { method: "POST" });
}

export async function extendAdminConnection(accountId: string, additionalSeconds: number): Promise<{ expiresAt: string }> {
  return adminDataRequest<{ expiresAt: string }>(`/connections/${encodeURIComponent(accountId)}/extend`, {
    method: "POST",
    body: JSON.stringify({ additionalSeconds }),
  });
}

export async function blockAdminConnection(accountId: string): Promise<void> {
  await adminDataRequest<{ status: string }>(`/connections/${encodeURIComponent(accountId)}/block`, { method: "POST" });
}

export async function createAdminStaff(input: { email: string; password: string; role: "owner" | "administrator" | "support" }): Promise<{ staff: Record<string, unknown> }> {
  return adminDataRequest("/staff", { method: "POST", body: JSON.stringify(input) });
}

export async function updateAdminStaff(id: string, input: { email?: string; role?: "owner" | "administrator" | "support"; active?: boolean; password?: string }): Promise<{ staff: Record<string, unknown> }> {
  return adminDataRequest(`/staff/${encodeURIComponent(id)}`, { method: "PATCH", body: JSON.stringify(input) });
}

export async function deleteAdminStaff(id: string): Promise<void> {
  await adminDataRequest(`/staff/${encodeURIComponent(id)}`, { method: "DELETE" });
}

export async function generateAdminVouchers(input: {
  packageId: string;
  quantity: number;
  expiresAt: string | null;
  usageLimit?: number;
  codePrefix?: string;
  codeFormat?: "alphanumeric" | "numeric" | "letters" | "hex";
  codeLength?: number;
  codeSeparator?: "-" | "";
  passwordFormat?: "alphanumeric" | "numeric" | "letters" | "hex";
  passwordLength?: number;
}): Promise<{ vouchers: IssuedVoucher[] }> {
  return adminDataRequest("/vouchers/generate", { method: "POST", body: JSON.stringify(input) });
}

export async function disableAdminVoucher(id: string): Promise<void> {
  await adminDataRequest(`/vouchers/${encodeURIComponent(id)}/disable`, { method: "POST" });
}

export async function revokeAdminVoucher(id: string): Promise<{ revoked: boolean; voucher: VoucherRecord }> {
  return adminDataRequest(`/vouchers/${encodeURIComponent(id)}/revoke`, { method: "POST" });
}

export async function regenerateAdminVoucherQr(id: string): Promise<{
  voucher: VoucherRecord;
  qrDataUrl: string;
  qrLoginUrl: string;
  qrExpiresAt: string;
  qrTokenVersion: number;
}> {
  return adminDataRequest(`/vouchers/${encodeURIComponent(id)}/qr/regenerate`, { method: "POST" });
}

export async function revokeAdminVoucherQr(id: string): Promise<{ qrRevoked: boolean; voucher: VoucherRecord }> {
  return adminDataRequest(`/vouchers/${encodeURIComponent(id)}/qr/revoke`, { method: "POST" });
}

export async function resendAdminVoucherSms(
  id: string,
  phone?: string,
): Promise<{ sent: boolean; status: string; recipientPhone: string }> {
  return adminDataRequest(`/vouchers/${encodeURIComponent(id)}/resend-sms`, {
    method: "POST",
    body: JSON.stringify(phone ? { phone } : {}),
  });
}

export async function updateAdminSettings(input: Record<string, unknown>): Promise<{ settings: Record<string, unknown> }> {
  return adminDataRequest("/settings", { method: "PATCH", body: JSON.stringify(input) });
}

export async function getAdminReports(start = "", end = ""): Promise<Record<string, unknown>> {
  const query = new URLSearchParams();
  if (start) query.set("start", start);
  if (end) query.set("end", end);
  return adminDataRequest(`/reports${query.size ? `?${query.toString()}` : ""}`);
}

export async function createAdminNotification(input: { type: string; severity: string; title: string; message: string }): Promise<Record<string, unknown>> {
  return adminDataRequest("/notifications", { method: "POST", body: JSON.stringify(input) });
}

export async function markAdminNotificationRead(id: string, read = true): Promise<void> {
  await adminDataRequest(`/notifications/${encodeURIComponent(id)}/read`, { method: "PATCH", body: JSON.stringify({ read }) });
}

export async function deleteAdminNotification(id: string): Promise<void> {
  await adminDataRequest(`/notifications/${encodeURIComponent(id)}`, { method: "DELETE" });
}

export async function getAdminCustomerMessages(): Promise<{ messages: Array<Record<string, unknown>> }> {
  return adminDataRequest("/customer-messages");
}

export async function markAdminCustomerMessageRead(id: string): Promise<void> {
  await adminDataRequest(`/customer-messages/${encodeURIComponent(id)}/read`, {
    method: "PATCH",
    body: JSON.stringify({ read: true }),
  });
}

export async function updateAdminCustomer(
  id: string,
  patch: {
    status?: "active" | "disabled";
    phoneNumber?: string;
    name?: string;
    preferredLanguage?: "en" | "fr";
  },
): Promise<{ customer: Record<string, unknown> }> {
  return adminDataRequest(`/customers/${encodeURIComponent(id)}`, {
    method: "PATCH",
    body: JSON.stringify(patch),
  });
}

export interface AdminCustomerSmsDeliveryItem {
  id: string;
  purpose: string;
  recipientPhone: string;
  language: string;
  status: string;
  attempts: number;
  maxAttempts: number;
  lastError: string;
  reference: string | null;
  nextAttemptAt: string | null;
  sentAt: string | null;
  createdAt: string | null;
}

export async function getAdminCustomerDetail(id: string): Promise<{
  customer: Record<string, unknown>;
  transactions: Array<Record<string, unknown>>;
  accounts: Array<Record<string, unknown>>;
  smsDeliveryHistory: AdminCustomerSmsDeliveryItem[];
}> {
  return adminDataRequest(`/customers/${encodeURIComponent(id)}`);
}

export async function resendAdminCustomerCredentialsSms(id: string): Promise<{
  ok: boolean;
  deliveryStatus: string;
  queued: boolean;
}> {
  return adminDataRequest(`/customers/${encodeURIComponent(id)}/resend-credentials-sms`, {
    method: "POST",
  });
}

export interface AdminSmsStatus {
  provider: string;
  configured: boolean;
  status: "configured" | "not_configured" | string;
  vasKeyConfigured: boolean;
  senderIdConfigured: boolean;
  deliveryConfirmationSupported: boolean;
  balanceCheckSupported: boolean;
  costReportingSupported: boolean;
  limitations: string[];
  permissions: {
    allowAdministratorSend: boolean;
    allowSupportSend: boolean;
    allowBulkSend: boolean;
    canSendIndividual: boolean;
    canSendBulk: boolean;
    canManageTemplates: boolean;
  };
  lowSmsBalanceThreshold: number;
}

export interface AdminSmsUsage {
  total: number;
  sent: number;
  delivered: number;
  failed: number;
  queued: number;
  notConfigured: number;
  todayCount: number;
  monthCount: number;
  estimatedSegments: number;
  byLanguage: { en: number; fr: number };
  bySource: { individual: number; bulk: number; automated: number };
  totalKnownCost: number | null;
  balanceSupported: boolean;
  costReportingSupported: boolean;
}

export interface AdminSmsBalance {
  available: boolean;
  supported: boolean;
  configured: boolean;
  status: "ok" | "not_configured" | "unsupported" | "error" | string;
  balance: number | null;
  unit: string;
  checkedAt: string;
  lowBalanceThreshold: number;
  isLow: boolean;
  error: string | null;
}

export interface AdminSmsTemplate {
  key: string;
  category: "automated" | "admin" | string;
  label: string;
  variables: string[];
  en: string;
  fr: string;
}

export interface AdminSmsCustomer {
  id: string;
  phoneNumber: string;
  name: string;
  preferredLanguage: "en" | "fr";
  status: string;
  activeSessions: number;
  purchaseCount: number;
  hasPaid: boolean;
  hasFailedPayment?: boolean;
  latestPackageId: string;
  latestPackageName: string;
  latestReference: string;
  latestExpiresAt: string;
  createdAt?: string;
}

export interface AdminSmsRecord {
  id: string;
  recipientPhone: string;
  customerId: string | null;
  customerName: string;
  message: string;
  language: "en" | "fr";
  templateKey: string;
  category: string;
  source: "individual" | "bulk" | "automated" | string;
  batchId: string | null;
  reference: string | null;
  status: "queued" | "sent" | "delivered" | "failed" | "not_configured" | string;
  provider: string;
  providerReference: string | null;
  deliveryConfirmationSupported: boolean;
  failureReason: string;
  attemptCount: number;
  costAmount: number | null;
  costCurrency: string | null;
  sentByEmail: string;
  sentAt: string | null;
  createdAt: string;
}

export interface AdminSmsBulkPreview {
  count: number;
  enCount: number;
  frCount: number;
  recipients: AdminSmsCustomer[];
}

export interface AdminSmsBulkFilters {
  search?: string;
  subscription?: "all" | "active" | "expired";
  packageId?: string;
  paymentStatus?: "all" | "paid" | "unpaid" | "failed";
  language?: "all" | "en" | "fr";
}

export async function getAdminSmsStatus(): Promise<AdminSmsStatus> {
  return adminDataRequest("/sms/status");
}

export async function getAdminSmsUsage(): Promise<AdminSmsUsage> {
  return adminDataRequest("/sms/usage");
}

export async function getAdminSmsBalance({ refresh = false }: { refresh?: boolean } = {}): Promise<AdminSmsBalance> {
  return adminDataRequest(`/sms/balance${refresh ? "?refresh=1" : ""}`);
}

export async function getAdminSmsTemplates(): Promise<{ templates: AdminSmsTemplate[] }> {
  return adminDataRequest("/sms/templates");
}

export async function updateAdminSmsTemplates(templates: Array<{ key: string; en: string; fr: string; label?: string }>): Promise<{ templates: AdminSmsTemplate[] }> {
  return adminDataRequest("/sms/templates", {
    method: "PUT",
    body: JSON.stringify({ templates }),
  });
}

export async function getAdminSmsCustomers(params: AdminSmsBulkFilters = {}): Promise<{ customers: AdminSmsCustomer[]; count: number }> {
  const query = new URLSearchParams();
  if (params.search) query.set("search", params.search);
  if (params.subscription && params.subscription !== "all") query.set("subscription", params.subscription);
  if (params.packageId && params.packageId !== "all") query.set("packageId", params.packageId);
  if (params.paymentStatus && params.paymentStatus !== "all") query.set("paymentStatus", params.paymentStatus);
  if (params.language && params.language !== "all") query.set("language", params.language);
  const suffix = query.toString() ? `?${query.toString()}` : "";
  return adminDataRequest(`/sms/customers${suffix}`);
}

export async function sendAdminSms(input: {
  customerId?: string | null;
  phone?: string;
  customerName?: string;
  message: string;
  language: "en" | "fr" | "customer";
  templateKey?: string;
  idempotencyKey: string;
}): Promise<{ duplicate?: boolean; record: AdminSmsRecord }> {
  return adminDataRequest("/sms/send", {
    method: "POST",
    body: JSON.stringify(input),
  });
}

export async function previewAdminBulkSms(input: {
  filters: AdminSmsBulkFilters;
  selectedCustomerIds?: string[];
}): Promise<AdminSmsBulkPreview> {
  return adminDataRequest("/sms/bulk/preview", {
    method: "POST",
    body: JSON.stringify(input),
  });
}

export async function sendAdminBulkSms(input: {
  filters: AdminSmsBulkFilters;
  selectedCustomerIds?: string[];
  selectAllMatching: boolean;
  languageMode: "customer" | "en" | "fr";
  templateKey?: string;
  messageEn: string;
  messageFr: string;
  confirmed: true;
  idempotencyKey: string;
}): Promise<{
  duplicate?: boolean;
  batch: {
    batchId: string;
    recipientCount: number;
    sentCount: number;
    failedCount: number;
    queuedCount?: number;
    notConfiguredCount?: number;
    status: string;
  };
  results?: AdminSmsRecord[];
}> {
  return adminDataRequest("/sms/bulk", {
    method: "POST",
    body: JSON.stringify(input),
  });
}

export async function getAdminSmsHistory(params: {
  search?: string;
  status?: string;
  language?: string;
  source?: string;
  page?: number;
  limit?: number;
} = {}): Promise<{ items: AdminSmsRecord[]; total: number; page: number; limit: number; pages: number }> {
  const query = new URLSearchParams();
  if (params.search) query.set("search", params.search);
  if (params.status && params.status !== "all") query.set("status", params.status);
  if (params.language && params.language !== "all") query.set("language", params.language);
  if (params.source && params.source !== "all") query.set("source", params.source);
  if (params.page) query.set("page", String(params.page));
  if (params.limit) query.set("limit", String(params.limit));
  const suffix = query.toString() ? `?${query.toString()}` : "";
  return adminDataRequest(`/sms/history${suffix}`);
}

export interface LiveDevice {
  id: string;
  macAddress: string;
  ipAddress: string;
  username: string;
  deviceName: string;
  deviceType: "smartphone" | "laptop" | "tablet" | "desktop" | "network" | "other";
  customerName: string;
  customerPhone: string | null;
  packageName: string;
  packageExpiry: string | null;
  connectedAt: string;
  uptimeSeconds: number;
  durationFormatted: string;
  downloadSpeedBps: number;
  uploadSpeedBps: number;
  totalDownloadedBytes: number;
  totalUploadedBytes: number;
  totalBytes: number;
  status: "online" | "expired" | "disconnected";
  isExpired: boolean;
  isHighUsage: boolean;
  idleTime: string;
}

export interface RecentlyDisconnectedDevice {
  id: string;
  username: string;
  disconnectedAt: string;
  totalBytes: number;
  reason: string;
}

export interface HistoryPoint {
  timestamp: string;
  downloadSpeedBps: number;
  uploadSpeedBps: number;
  totalBandwidthBytes: number;
  activeUsers: number;
  activeSessions: number;
}

export interface ActivityEvent {
  id: string;
  type: string;
  severity: "info" | "warning" | "error" | "success";
  title: string;
  message: string;
  metadata: Record<string, unknown>;
  createdAt: string;
}

export interface LiveNetworkSnapshot {
  isLiveAvailable: boolean;
  unavailableReason: string | null;
  lastSyncAt: string | null;
  connection: {
    transport: string;
    connectionState: "connected" | "disconnected" | "authentication_failed" | "certificate_error" | "not_configured" | "unknown";
    connectorStatus: "connected" | "disconnected" | "unknown";
    reconnectionStatus: "connected" | "reconnecting" | "disconnected" | "unknown";
    connectedAt: string | null;
    lastSeenAt: string | null;
    lastSuccessfulCommunicationAt: string | null;
    lastError: string | null;
    uptimeSeconds: number | null;
    vpnStatus: "connected" | "disconnected" | "not-used";
    sessionsAvailable: boolean;
    trafficAvailable: boolean;
    speedAvailable: boolean;
    backendToRouterStatus: "reachable" | "unreachable";
    routerStatus: "online" | "offline";
    metricsStatus: "complete" | "incomplete" | "unavailable";
  };
  overview: {
    connectedCustomers: number;
    connectedDevices: number;
    activeHotspotSessions: number;
    downloadSpeedBps: number;
    uploadSpeedBps: number;
    totalBandwidthBytes: number;
    routerStatus: "online" | "offline";
    routerUptime: string | null;
    accessPointStatus: string;
    accessPointLabel: string;
  };
  health: {
    routerStatus: "online" | "offline";
    latencyMs: number | null;
    packetLossPercent: number | null;
    cpuLoad: number | null;
    memoryUsedPercent: number | null;
    totalMemory: number | null;
    freeMemory: number | null;
    totalStorage: number | null;
    freeStorage: number | null;
    storageUsedPercent: number | null;
    routerUptime: string | null;
    boardName: string | null;
    routerOsVersion: string | null;
    identity: string | null;
    metricsStatus: "complete" | "incomplete" | "unavailable";
    managementAddress: string | null;
    wanInterface: string | null;
    wanStatus: "up" | "down" | "unknown";
    lanInterface: string | null;
    lanStatus: "up" | "down" | "unknown";
    hotspotServer: string | null;
    hotspotServerStatus: "enabled" | "disabled" | "not-found" | "unknown";
    capacityTarget: number;
    capacityUtilization: number;
    isCapacityWarning: boolean;
    isCpuWarning: boolean;
    isMemoryWarning: boolean;
    warnings: string[];
    thresholds: {
      capacityTarget: number;
      capacityWarningPercent: number;
      cpuWarningPercent: number;
      memoryWarningPercent: number;
    };
  };
  devices: LiveDevice[];
  recentlyDisconnected: RecentlyDisconnectedDevice[];
  history: {
    "5m": HistoryPoint[];
    "30m": HistoryPoint[];
    "1h": HistoryPoint[];
    "24h": HistoryPoint[];
  };
  events: ActivityEvent[];
}

export async function getLiveNetworkSnapshot(refresh = false): Promise<LiveNetworkSnapshot> {
  return adminDataRequest<LiveNetworkSnapshot>(`/network/live${refresh ? "?refresh=true" : ""}`);
}

export interface RouterConnectionTestResult {
  connected: boolean;
  routerState: "connected" | "disconnected" | "authentication_failed" | "certificate_error" | "not_configured" | "unknown";
  diagnosticCode: string;
  message: string;
  status?: LiveNetworkSnapshot["health"];
}

export async function testRouterConnection(): Promise<RouterConnectionTestResult> {
  return adminDataRequest<RouterConnectionTestResult>("/network/test");
}

export async function updateNetworkThresholds(thresholds: Partial<LiveNetworkSnapshot["health"]["thresholds"]>): Promise<{ thresholds: LiveNetworkSnapshot["health"]["thresholds"] }> {
  return adminDataRequest<{ thresholds: LiveNetworkSnapshot["health"]["thresholds"] }>("/network/thresholds", {
    method: "PATCH",
    body: JSON.stringify(thresholds),
  });
}

export async function disconnectLiveDevice(identifier: string, username?: string): Promise<{ disconnected: boolean }> {
  return adminDataRequest<{ disconnected: boolean }>(`/devices/${encodeURIComponent(identifier)}/disconnect`, {
    method: "POST",
    body: JSON.stringify({ username }),
  });
}

export async function blockLiveDevice(identifier: string, username?: string): Promise<{ blocked: boolean }> {
  return adminDataRequest<{ blocked: boolean }>(`/devices/${encodeURIComponent(identifier)}/block`, {
    method: "POST",
    body: JSON.stringify({ username }),
  });
}

export async function unblockLiveDevice(identifier: string, username?: string): Promise<{ unblocked: boolean }> {
  return adminDataRequest<{ unblocked: boolean }>(`/devices/${encodeURIComponent(identifier)}/unblock`, {
    method: "POST",
    body: JSON.stringify({ username }),
  });
}

export async function extendLiveDevice(identifier: string, additionalSeconds: number, username?: string): Promise<{ extended: boolean; expiresAt?: string }> {
  return adminDataRequest<{ extended: boolean; expiresAt?: string }>(`/devices/${encodeURIComponent(identifier)}/extend`, {
    method: "POST",
    body: JSON.stringify({ additionalSeconds, username }),
  });
}

export async function getLiveDeviceHistory(identifier: string): Promise<{
  identifier: string;
  sessions: Array<Record<string, unknown>>;
  totalSessions: number;
  totalDownloadedBytes: number;
  totalUploadedBytes: number;
}> {
  return adminDataRequest(`/devices/${encodeURIComponent(identifier)}/history`);
}

export function subscribeLiveNetworkStream(
  onUpdate: (data: LiveNetworkSnapshot) => void,
  onActivity?: (event: ActivityEvent) => void,
  onError?: (err: Event) => void,
): () => void {
  const url = getPublicApiUrl("/api/admin/data/network/live/stream");
  const eventSource = new EventSource(url, { withCredentials: true });

  eventSource.addEventListener("snapshot", (event) => {
    try {
      const data = JSON.parse(event.data);
      onUpdate(data);
    } catch (e) {
      console.error("Failed to parse live snapshot SSE", e);
    }
  });

  eventSource.addEventListener("update", (event) => {
    try {
      const data = JSON.parse(event.data);
      onUpdate(data);
    } catch (e) {
      console.error("Failed to parse live update SSE", e);
    }
  });

  eventSource.addEventListener("activity", (event) => {
    if (onActivity) {
      try {
        const activity = JSON.parse(event.data);
        onActivity(activity);
      } catch (e) {
        console.error("Failed to parse activity SSE", e);
      }
    }
  });

  eventSource.onerror = (err) => {
    if (onError) onError(err);
  };

  return () => {
    eventSource.close();
  };
}

export interface AdminCustomerUsageResponse {
  overview: {
    totals: {
      dataLimitBytes: number | null;
      downloadBytes: number;
      uploadBytes: number;
      totalBytes: number;
      remainingBytes: number | null;
      percentUsed: number | null;
    };
    session: {
      active: boolean;
      activeCount: number;
      routerName: string | null;
      routerLocation: string | null;
      lastConnectedAt: string | null;
    };
    accounting: {
      status: "live" | "recorded" | "unavailable";
      lastSyncAt: string | null;
      error: string | null;
    };
  };
  packages: Array<{
    id: string;
    packageName: string;
    maskedVoucherRef: string;
    dataLimitBytes: number | null;
    downloadBytes: number;
    uploadBytes: number;
    totalBytes: number;
    remainingBytes: number | null;
    status: string;
    accountingSource: string;
    lastAccountingSyncAt: string | null;
    expiresAt: string | null;
  }>;
  usageByDate: Array<{
    date: string;
    downloadBytes: number;
    uploadBytes: number;
    totalBytes: number;
    source: string;
  }>;
  sessions: Array<{
    id: string;
    protocol: string;
    maskedVoucherRef: string;
    startedAt: string;
    endedAt: string | null;
    active: boolean;
    downloadBytes: number;
    uploadBytes: number;
    totalBytes: number;
    discrepancyDetected: boolean;
  }>;
  discrepancies: Array<{
    id: string;
    protocol: string;
    maskedVoucherRef: string;
    totalBytes: number;
    discrepancyDetected: boolean;
  }>;
}

export async function getAdminCustomerUsage(customerId: string): Promise<AdminCustomerUsageResponse> {
  return adminDataRequest<AdminCustomerUsageResponse>(
    `/customers/${encodeURIComponent(customerId)}/usage`,
  );
}

export async function getAdminAccountingStatus(): Promise<{
  sync: {
    lastRunAt: string | null;
    lastSuccessAt: string | null;
    lastError: string | null;
    available: boolean | null;
  };
  health: {
    totalActive: number;
    liveCount: number;
    unavailableCount: number;
    discrepantCount: number;
  };
  discrepancies: Array<{
    id: string;
    customerId: string | null;
    usernameReference: string;
    protocol: string;
    reason: string;
    totalBytes: number;
    lastSeenAt: string;
  }>;
}> {
  return adminDataRequest("/accounting/status");
}

