export interface VoucherAttempt {
  method: "voucher" | "username" | "qr" | string;
  outcome: "success" | "denied" | string;
  reason: string;
  ipAddress?: string;
  attemptedAt: string;
}

export interface VoucherSpeedLimits {
  uploadKbps: number | null;
  downloadKbps: number | null;
}

export interface VoucherRecord {
  id: string;
  voucherCode: string | null;
  username: string | null;
  customerId?: string | null;
  customerPhone?: string | null;
  customerName?: string;
  transactionId?: string | null;
  hotspotAccountId?: string | null;
  packageId?: string;
  packageName: string | null;
  dataLimitBytes?: number | null;
  durationSeconds?: number | null;
  speedLimits?: VoucherSpeedLimits;
  deviceLimit?: number | null;
  sessionPolicy?: "single" | "multiple" | string;
  pricePesewas: number;
  currency: string;
  source?: "admin" | "purchase" | string;
  status: "unused" | "active" | "used" | "expired" | "revoked" | "disabled" | "exhausted" | string;
  usageCount: number;
  usageLimit: number;
  createdAt: string;
  redeemedAt?: string | null;
  expiresAt?: string | null;
  revokedAt?: string | null;
  qrAvailable: boolean;
  qrTokenVersion?: number;
  qrExpiresAt?: string | null;
  qrRevoked?: boolean;
  qrUsedAt?: string | null;
  qrStatus?: "available" | "used" | "revoked" | "expired" | "unavailable" | string;
  redemptionAttempts?: VoucherAttempt[];
}

export interface IssuedVoucher {
  id: string;
  voucherCode: string;
  code?: string;
  username: string;
  password?: string;
  packageId?: string;
  packageName: string;
  dataLimitBytes?: number | null;
  durationSeconds?: number | null;
  speedLimits?: VoucherSpeedLimits;
  deviceLimit?: number | null;
  pricePesewas: number;
  currency?: string;
  expiresAt?: string | null;
  usageLimit?: number;
  status?: string;
  qrAvailable?: boolean;
  qrExpiresAt?: string | null;
  qrLoginUrl?: string;
  qrDataUrl?: string;
}

export interface VoucherAuthResult {
  authenticated: boolean;
  mode: "local-simulation" | "live" | "remote" | "vps-proxy" | "direct" | "unconfigured" | string;
  authMethod: "voucher" | "password" | "qr" | string;
  routerConfirmed: boolean;
  routerNotice?: string;
  chapResponse?: string;
  voucher?: {
    id: string;
    voucherCode: string | null;
    username: string | null;
    packageName: string | null;
    dataLimitBytes?: number | null;
    durationSeconds?: number | null;
    pricePesewas?: number;
    expiresAt?: string | null;
    status?: string;
  };
  account?: {
    id: string;
    username: string;
    packageName: string;
    status: string;
    expiresAt: string | null;
    dataLimitBytes: number | null;
    totalBytes: number;
  } | null;
  customer?: {
    id: string;
    phoneNumber?: string | null;
    name?: string;
    username?: string | null;
    preferredLanguage?: string;
    status?: string;
  } | null;
  session?: {
    id: string;
    authMethod: string;
    expiresAt: string;
  } | null;
}

async function voucherRequest<T>(path: string, body: Record<string, unknown>): Promise<T> {
  const response = await fetch(path, {
    method: "POST",
    credentials: "include",
    headers: {
      Accept: "application/json",
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body),
  });
  let payload: unknown = null;
  try {
    payload = await response.json();
  } catch {
    payload = null;
  }
  if (!response.ok) {
    const message =
      (payload as { error?: { message?: string }; message?: string } | null)?.error?.message ||
      (payload as { message?: string } | null)?.message ||
      "Authentication failed. Please check your details and try again.";
    throw new Error(message);
  }
  return payload as T;
}

export function loginWithVoucherCode(input: {
  voucherCode: string;
  password: string;
  chapId?: string;
  chapChallenge?: string;
}): Promise<VoucherAuthResult> {
  return voucherRequest<VoucherAuthResult>("/api/vouchers/auth/voucher", input);
}

export function loginWithVoucherCredentials(input: {
  username: string;
  password: string;
  chapId?: string;
  chapChallenge?: string;
}): Promise<VoucherAuthResult> {
  return voucherRequest<VoucherAuthResult>("/api/vouchers/auth/credentials", input);
}

export function loginWithQrToken(token: string): Promise<VoucherAuthResult> {
  return voucherRequest<VoucherAuthResult>("/api/vouchers/auth/qr", { token });
}

export function formatVoucherPrice(pricePesewas: number, currency = "GHS"): string {
  const amount = Number(pricePesewas || 0) / 100;
  return `${currency} ${amount.toFixed(2)}`;
}

export function formatVoucherData(bytes?: number | null): string {
  if (bytes == null || !Number.isFinite(bytes) || bytes <= 0) return "Unlimited";
  const gb = bytes / (1024 * 1024 * 1024);
  if (gb >= 1) return `${Number.isInteger(gb) ? gb : gb.toFixed(1)} GB`;
  const mb = bytes / (1024 * 1024);
  return `${Math.round(mb)} MB`;
}

export function formatVoucherDuration(seconds?: number | null): string {
  if (seconds == null || !Number.isFinite(seconds) || seconds <= 0) return "Standard";
  if (seconds >= 86400) {
    const days = seconds / 86400;
    const label = Number.isInteger(days) ? `${days}` : days.toFixed(1);
    return `${label} ${days === 1 ? "day" : "days"}`;
  }
  const hours = seconds / 3600;
  if (hours >= 1) {
    const label = Number.isInteger(hours) ? `${hours}` : hours.toFixed(1);
    return `${label} ${hours === 1 ? "hour" : "hours"}`;
  }
  return `${Math.max(1, Math.round(seconds / 60))} mins`;
}

export function extractQrTokenFromScan(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  if (/^https?:\/\//i.test(trimmed) || trimmed.startsWith("/")) {
    try {
      const parsed = new URL(trimmed, window.location.origin);
      const param = parsed.searchParams.get("qr");
      if (param) return param.trim();
    } catch {
      return trimmed;
    }
  }
  return trimmed;
}
