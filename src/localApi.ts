import { getPublicApiUrl } from "./config";
import type { IssuedVoucher } from "./voucherApi";

export interface LocalPurchaseResult {
  username: string;
  password: string;
  reference: string;
  packageName: string;
  phoneNumber: string;
  expiresAt: string;
  amountPesewas: number;
  originalAmountPesewas: number;
  mode: "local-simulation";
  voucher?: IssuedVoucher;
}

export interface LocalAccount {
  packageName: string;
  activatedAt: string;
  expiresAt: string;
  status: "active";
}

export interface LocalWorkspace {
  mode: "local-simulation";
  summary: {
    revenueTodayPesewas: number;
    revenueMonthPesewas: number;
    successfulPayments: number;
    activeSessions: number;
    customers: number;
    vouchersIssued: number;
    vouchersUsed: number;
  };
  transactions: Array<{
    reference: string;
    customerPhone: string;
    packageName: string;
    amountPesewas: number;
    originalAmountPesewas: number;
    currency: string;
    provider: string;
    status: string;
    activationStatus: string;
    createdAt: string;
    expiresAt: string;
  }>;
  customers: Array<{
    id: string;
    phoneNumber: string;
    status: string;
    purchaseCount: number;
    activeSessions: number;
    createdAt: string;
  }>;
  accounts: Array<{
    id: string;
    customerPhone: string;
    packageName: string;
    accessStatus: string;
    activatedAt: string;
    expiresAt: string;
  }>;
  vouchers: Array<{
    code: string;
    username: string;
    packageName: string;
    disabled: boolean;
    usedAt: string | null;
    createdAt: string;
  }>;
  auditEvents: Array<{
    actorId: string;
    action: string;
    resourceType: string;
    resourceId: string;
    createdAt: string;
  }>;
  staff: Array<{
    id: string;
    email: string;
    role: string;
    active: boolean;
  }>;
  promotions: Array<{
    code: string;
    percentOff: number;
    redemptions: number;
    disabled: boolean;
    createdAt: string;
  }>;
  settings: {
    images?: { heroUrl?: string; packagesUrl?: string };
    support?: { phone?: string; hours?: string };
    paymentMethods?: string[];
  };
  ipBindings: Array<{
    id: string;
    deviceName: string;
    ipAddress: string;
    macAddress: string;
    customerPhone: string;
    assignedAt: string;
    status: string;
  }>;
  expiredUsers: Array<{
    id: string;
    customerPhone: string;
    packageName: string;
    expiresAt: string;
    status: string;
  }>;
  expiredVouchers: Array<{
    code: string;
    username: string;
    packageName: string;
    expiresAt: string | null;
    status: string;
  }>;
  routers: Array<{
    id: string;
    name: string;
    ipAddress: string;
    status: string;
    location: string;
    uptime: string;
  }>;
  accessPoints: Array<{
    id: string;
    name: string;
    ssid: string;
    ipAddress: string;
    channel: string;
    clients: number;
    status: string;
  }>;
  network: { connected: false; message: string };
}

async function requestJson<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(getPublicApiUrl(path), {
    ...init,
    credentials: "include",
    headers: {
      Accept: "application/json",
      ...(init?.body ? { "Content-Type": "application/json" } : {}),
      ...init?.headers,
    },
  });
  const body = await response.text();
  let payload: unknown;
  if (body) {
    try {
      payload = JSON.parse(body);
    } catch {
      throw new Error("The local service returned an invalid response.");
    }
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
        : "The local request failed.";
    throw new Error(message);
  }
  if (payload === undefined) throw new Error("The local service returned an empty response.");
  return payload as T;
}

export async function isLocalSimulationEnabled(): Promise<boolean> {
  const runtime = await requestJson<{ localSimulation: boolean }>("/api/public/runtime");
  return runtime.localSimulation;
}

export async function createLocalPurchase(
  packageId: string,
  phone: string,
  promotionCode?: string,
  recipientPhone?: string,
  language?: "en" | "fr",
): Promise<LocalPurchaseResult> {
  return requestJson("/api/local/checkout", {
    method: "POST",
    body: JSON.stringify({
      packageId,
      phone,
      ...(promotionCode ? { promotionCode } : {}),
      ...(recipientPhone ? { recipientPhone } : {}),
      ...(language ? { language } : {}),
    }),
  });
}

export async function getLocalCustomerAccess(
  username: string,
  password: string,
): Promise<{ username: string; accounts: LocalAccount[] }> {
  return requestJson("/api/local/customer/access", {
    method: "POST",
    body: JSON.stringify({ username, password }),
  });
}

export async function getLocalWorkspace(): Promise<LocalWorkspace> {
  return requestJson("/api/local/admin/workspace");
}

export async function createLocalVouchers(
  packageId: string,
  count: number,
): Promise<Array<{ code: string; username: string; password: string; packageName: string; expiresAt: string | null }>> {
  const result = await requestJson<{
    vouchers: Array<{ code: string; username: string; password: string; packageName: string; expiresAt: string | null }>;
  }>("/api/local/admin/vouchers", {
    method: "POST",
    body: JSON.stringify({ packageId, count }),
  });
  return result.vouchers;
}

export async function disableLocalVoucher(username: string): Promise<void> {
  await requestJson(`/api/local/admin/vouchers/${encodeURIComponent(username)}`, {
    method: "DELETE",
  });
}

export async function updateLocalSettings(settings: LocalWorkspace["settings"]): Promise<void> {
  await requestJson("/api/local/admin/settings", {
    method: "PUT",
    body: JSON.stringify(settings),
  });
}

export async function createLocalPromotion(
  code: string,
  percentOff: number,
): Promise<void> {
  await requestJson("/api/local/admin/promotions", {
    method: "POST",
    body: JSON.stringify({ code, percentOff }),
  });
}

export async function disableLocalPromotion(code: string): Promise<void> {
  await requestJson(`/api/local/admin/promotions/${encodeURIComponent(code)}`, {
    method: "DELETE",
  });
}

export async function createLocalStaff(
  email: string,
  password: string,
  role: "administrator" | "support",
): Promise<void> {
  await requestJson("/api/local/admin/staff", {
    method: "POST",
    body: JSON.stringify({ email, password, role }),
  });
}

export async function disableLocalStaff(id: string): Promise<void> {
  await requestJson(`/api/local/admin/staff/${encodeURIComponent(id)}`, {
    method: "DELETE",
  });
}
