import { getPublicApiUrl } from "./config";
import type { HotspotPackage } from "./types";

export interface AdminIdentity {
  id: string;
  email: string;
  role: "owner" | "administrator" | "support";
}

export interface AdminPackage extends HotspotPackage {
  durationSeconds: number;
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

  constructor(message: string, status: number) {
    super(message);
    this.name = "AdminApiError";
    this.status = status;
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
    throw new AdminApiError(message, response.status);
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
    throw new AdminApiError(message, response.status);
  }
  if (!payload) {
    throw new AdminApiError("The administration data service returned an empty response.", response.status);
  }
  return payload as T;
}

function getAdminDataErrorMessage(payload: unknown): string | null {
  if (typeof payload !== "object" || payload === null || !("error" in payload)) return null;
  const error = payload.error;
  if (typeof error !== "object" || error === null || !("message" in error)) return null;
  return typeof error.message === "string" ? error.message : null;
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

export async function getAdminVouchers(): Promise<{ vouchers: Array<Record<string, unknown>> }> {
  return adminDataRequest("/vouchers");
}


export async function getAdminAudit(): Promise<{ events: Array<Record<string, unknown>> }> {
  return adminDataRequest("/audit");
}

export async function getAdminStaff(): Promise<{ staff: Array<Record<string, unknown>> }> {
  return adminDataRequest("/staff");
}

export async function getAdminNotifications(): Promise<{ notifications: Array<{ severity: string; title: string; count: number }> }> {
  return adminDataRequest("/notifications");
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

export async function generateAdminVouchers(input: { packageId: string; quantity: number; expiresAt: string | null }): Promise<{ vouchers: Array<Record<string, unknown>> }> {
  return adminDataRequest("/vouchers/generate", { method: "POST", body: JSON.stringify(input) });
}

export async function disableAdminVoucher(id: string): Promise<void> {
  await adminDataRequest(`/vouchers/${encodeURIComponent(id)}/disable`, { method: "POST" });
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
