import { getPublicApiUrl } from "./config";
import type { IssuedVoucher } from "./voucherApi";

export type PortalLanguage = "en" | "fr";

export interface CustomerProfile {
  id: string;
  name: string;
  username: string | null;
  phoneNumber: string | null;
  maskedPhone: string;
  preferredLanguage: PortalLanguage;
  status: "active" | "disabled";
  hasPassword: boolean;
  mustChangePassword?: boolean;
  credentialsSmsStatus?: string;
  credentialsSmsSentAt?: string | null;
  credentialsSmsError?: string;
  passwordUpdatedAt: string | null;
  lastLoginAt: string | null;
  createdAt: string | null;
}

export interface CustomerSessionInfo {
  id: string;
  authMethod: "password" | "voucher" | "otp" | "qr";
  userAgent: string;
  ipAddress: string;
  lastSeenAt: string;
  expiresAt: string;
  createdAt: string;
  current?: boolean;
}

export interface CustomerPackageItem {
  id: string;
  transactionId: string | null;
  reference: string | null;
  maskedVoucherRef: string;
  packageName: string;
  durationSeconds: number | null;
  amountPesewas: number | null;
  currency: string;
  dataLimitBytes: number | null;
  downloadBytes: number;
  uploadBytes: number;
  totalBytes: number;
  remainingBytes: number | null;
  percentUsed: number | null;
  status: "active" | "expired" | "exhausted" | "pending" | "revoked" | "failed";
  sessionActive: boolean;
  routerName: string | null;
  routerLocation: string | null;
  accountingSource: "live-mikrotik" | "recorded" | "unavailable";
  lastAccountingSyncAt: string | null;
  lastAccountingError: string | null;
  lastConnectedAt: string | null;
  lastDisconnectedAt: string | null;
  purchasedAt: string | null;
  activatedAt: string | null;
  expiresAt: string | null;
}

export interface CustomerOverviewResponse {
  customer: CustomerProfile;
  activePackage: CustomerPackageItem | null;
  activePackageCount: number;
  totalPackageCount: number;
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
  notificationsUnreadCount: number;
}

export interface UsageSeriesPoint {
  period: string;
  label: string;
  downloadBytes: number;
  uploadBytes: number;
  totalBytes: number;
  sampleCount: number;
  source: string;
}

export interface CustomerUsageSeriesResponse {
  granularity: "hourly" | "daily" | "weekly" | "monthly" | "custom";
  from: string;
  to: string;
  points: UsageSeriesPoint[];
  totals: {
    downloadBytes: number;
    uploadBytes: number;
    totalBytes: number;
  };
  hasData: boolean;
}

export interface CustomerHistoryResponse {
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
    lastSeenAt: string;
    endedAt: string | null;
    active: boolean;
    downloadBytes: number;
    uploadBytes: number;
    totalBytes: number;
    source: string;
    discrepancyDetected: boolean;
  }>;
  purchases: Array<{
    id: string;
    reference: string;
    packageName: string;
    amountPesewas: number;
    currency: string;
    status: string;
    activationStatus: string;
    createdAt: string;
    dataLimitBytes: number | null;
  }>;
  packages: CustomerPackageItem[];
}

export interface CustomerNotificationItem {
  id: string;
  type: string;
  severity: "info" | "warning" | "critical";
  title: string;
  message: string;
  titleEn: string;
  titleFr: string;
  messageEn: string;
  messageFr: string;
  read: boolean;
  readAt: string | null;
  createdAt: string;
}

export interface CatalogPackageItem {
  id: string;
  name: string;
  description: string;
  pricePesewas: number;
  currency: string;
  validityHours: number;
  durationSeconds: number;
  dataLimitBytes: number | null;
  benefits: string[];
}

export class CustomerApiError extends Error {
  readonly status: number;
  constructor(message: string, status: number) {
    super(message);
    this.name = "CustomerApiError";
    this.status = status;
  }
}

async function customerRequest<T>(path: string, init: RequestInit = {}): Promise<T> {
  const response = await fetch(getPublicApiUrl(`/api/customer${path}`), {
    ...init,
    credentials: "include",
    cache: "no-store",
    headers: {
      Accept: "application/json",
      ...(init.body ? { "Content-Type": "application/json" } : {}),
      ...init.headers,
    },
  });

  if (response.status === 204) return undefined as T;
  const payload = await response.json().catch(() => null);
  if (!response.ok) {
    const message =
      payload?.error?.message ||
      payload?.message ||
      `Request failed (${response.status}).`;
    throw new CustomerApiError(message, response.status);
  }
  return payload as T;
}

export function loginCustomerPassword(identifier: string, password: string, rememberMe = false) {
  return customerRequest<{ customer: CustomerProfile; session: CustomerSessionInfo }>(
    "/auth/login",
    {
      method: "POST",
      body: JSON.stringify({ identifier, password, rememberMe }),
    },
  );
}

export function loginCustomerQr(token: string) {
  return customerRequest<{
    authenticated: boolean;
    mode: string;
    authMethod: string;
    routerConfirmed: boolean;
    routerNotice?: string;
    customer?: CustomerProfile | null;
    session?: CustomerSessionInfo | null;
  }>("/auth/qr", {
    method: "POST",
    body: JSON.stringify({ token }),
  });
}

export function requestCustomerRecovery(phone: string, language: PortalLanguage) {
  return customerRequest<{
    ok: boolean;
    message: string;
    cooldownSeconds: number;
    expiresInSeconds: number;
  }>("/auth/recovery/request", {
    method: "POST",
    body: JSON.stringify({ phone, language }),
  });
}

export function verifyCustomerRecovery(phone: string, code: string, language: PortalLanguage) {
  return customerRequest<{
    ok: boolean;
    message: string;
  }>("/auth/recovery/verify", {
    method: "POST",
    body: JSON.stringify({ phone, code, language }),
  });
}

export function requestCustomerOtp(phone: string, purpose: "login" | "password_reset", language: PortalLanguage) {
  return customerRequest<{
    ok: boolean;
    message: string;
    cooldownSeconds: number;
    expiresInSeconds: number;
  }>("/auth/otp/request", {
    method: "POST",
    body: JSON.stringify({ phone, purpose, language }),
  });
}

export function verifyCustomerOtp(phone: string, code: string) {
  return customerRequest<{ customer: CustomerProfile; session: CustomerSessionInfo }>(
    "/auth/otp/verify",
    {
      method: "POST",
      body: JSON.stringify({ phone, code }),
    },
  );
}

export function confirmCustomerPasswordReset(input: {
  phone: string;
  code: string;
  newPassword: string;
  username?: string;
}) {
  return customerRequest<{ ok: boolean; customer: CustomerProfile }>(
    "/auth/password-reset/confirm",
    {
      method: "POST",
      body: JSON.stringify(input),
    },
  );
}

export function logoutCustomer() {
  return customerRequest<{ ok: boolean }>("/auth/logout", { method: "POST" });
}

export function getCustomerMe() {
  return customerRequest<{ customer: CustomerProfile; session: CustomerSessionInfo }>("/me");
}

export function getCustomerOverview() {
  return customerRequest<CustomerOverviewResponse>("/overview");
}

export function getCustomerPackages() {
  return customerRequest<{ packages: CustomerPackageItem[] }>("/packages");
}

export function getCustomerUsage(params: {
  granularity: "hourly" | "daily" | "weekly" | "monthly" | "custom";
  from?: string;
  to?: string;
  accountId?: string;
}) {
  const qs = new URLSearchParams({ granularity: params.granularity });
  if (params.from) qs.set("from", params.from);
  if (params.to) qs.set("to", params.to);
  if (params.accountId) qs.set("accountId", params.accountId);
  return customerRequest<CustomerUsageSeriesResponse>(`/usage?${qs.toString()}`);
}

export function getCustomerHistory() {
  return customerRequest<CustomerHistoryResponse>("/history");
}

export function getCustomerNotifications(lang: PortalLanguage) {
  return customerRequest<{ notifications: CustomerNotificationItem[] }>(
    `/notifications?lang=${encodeURIComponent(lang)}`,
  );
}

export function markCustomerNotificationRead(id: string) {
  return customerRequest<{ ok: boolean }>(`/notifications/${encodeURIComponent(id)}/read`, {
    method: "PATCH",
  });
}

export function markAllCustomerNotificationsRead() {
  return customerRequest<{ ok: boolean; count: number }>("/notifications/mark-all-read", {
    method: "POST",
  });
}

export function updateCustomerProfile(patch: {
  name?: string;
  username?: string;
  preferredLanguage?: PortalLanguage;
}) {
  return customerRequest<{ customer: CustomerProfile }>("/profile", {
    method: "PATCH",
    body: JSON.stringify(patch),
  });
}

export function changeCustomerPassword(input: {
  currentPassword?: string;
  newPassword: string;
}) {
  return customerRequest<{ ok: boolean; customer: CustomerProfile }>("/password", {
    method: "POST",
    body: JSON.stringify(input),
  });
}

export function getCustomerSessions() {
  return customerRequest<{ sessions: CustomerSessionInfo[] }>("/sessions");
}

export function revokeCustomerSession(id: string) {
  return customerRequest<{ revoked: boolean }>(`/sessions/${encodeURIComponent(id)}`, {
    method: "DELETE",
  });
}

export function revokeOtherCustomerSessions() {
  return customerRequest<{ revokedCount: number }>("/sessions/revoke-others", {
    method: "POST",
  });
}

export function getCustomerCatalog() {
  return customerRequest<{ localSimulation: boolean; packages: CatalogPackageItem[] }>("/catalog");
}

export function purchaseCustomerPackage(input: {
  packageId: string;
  phone?: string;
  language: PortalLanguage;
}) {
  return customerRequest<
    | {
        mode: "local-simulation";
        purchase: {
          username: string;
          password: string;
          reference: string;
          packageName: string;
          amountPesewas: number;
          expiresAt: string;
          voucher?: IssuedVoucher;
        };
        voucher?: IssuedVoucher;
      }
    | {
        mode: "paystack";
        initializeEndpoint: string;
        prefill: {
          packageId: string;
          phone: string;
          buyingForSomeoneElse: boolean;
          language: PortalLanguage;
        };
      }
  >("/purchase", {
    method: "POST",
    body: JSON.stringify(input),
  });
}
