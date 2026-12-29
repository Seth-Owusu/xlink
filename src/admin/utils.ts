export function formatGhs(pesewas: number | null | undefined): string {
  const value = Number(pesewas ?? 0);
  if (!Number.isFinite(value)) return "GH₵0.00";
  return `GH₵${(value / 100).toLocaleString("en-GH", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;
}

export function formatValiditySeconds(seconds: number | null | undefined): string {
  const total = Number(seconds ?? 0);
  if (!Number.isFinite(total) || total <= 0) return "—";
  if (total % (30 * 86400) === 0) {
    const months = total / (30 * 86400);
    return months === 1 ? "1 month" : `${months} months`;
  }
  if (total % (7 * 86400) === 0) {
    const weeks = total / (7 * 86400);
    return weeks === 1 ? "1 week" : `${weeks} weeks`;
  }
  if (total % 86400 === 0) {
    const days = total / 86400;
    return days === 1 ? "1 day" : `${days} days`;
  }
  if (total % 3600 === 0) {
    const hours = total / 3600;
    return hours === 1 ? "1 hour" : `${hours} hours`;
  }
  if (total % 60 === 0) {
    const mins = total / 60;
    return mins === 1 ? "1 minute" : `${mins} minutes`;
  }
  return `${total} seconds`;
}

export function formatDateTime(value: string | null | undefined): string {
  if (!value) return "—";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "—";
  return date.toLocaleString(undefined, {
    year: "numeric",
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

export function formatRelativeTime(value: string | null | undefined): string {
  if (!value) return "Never";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "—";
  const diffSeconds = Math.floor((Date.now() - date.getTime()) / 1000);
  if (diffSeconds < 5) return "Just now";
  if (diffSeconds < 60) return `${diffSeconds}s ago`;
  const diffMins = Math.floor(diffSeconds / 60);
  if (diffMins < 60) return `${diffMins}m ago`;
  const diffHours = Math.floor(diffMins / 60);
  if (diffHours < 24) return `${diffHours}h ago`;
  const diffDays = Math.floor(diffHours / 24);
  return diffDays === 1 ? "Yesterday" : `${diffDays}d ago`;
}

export function formatBytes(bytes: number | null | undefined): string {
  const num = Number(bytes ?? 0);
  if (!Number.isFinite(num) || num <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB"];
  let idx = 0;
  let val = num;
  while (val >= 1024 && idx < units.length - 1) {
    val /= 1024;
    idx += 1;
  }
  return `${val.toFixed(val >= 10 || idx === 0 ? 0 : 1)} ${units[idx]}`;
}

export function getGreeting(now = new Date()): string {
  const hour = now.getHours();
  if (hour < 12) return "Good morning";
  if (hour < 17) return "Good afternoon";
  return "Good evening";
}

export type StatusTone = "ok" | "warn" | "bad" | "info" | "neutral";

export function statusTone(raw: unknown): StatusTone {
  const s = String(raw ?? "").toLowerCase().trim();
  if (["success", "active", "online", "connected", "sent", "delivered", "enabled", "available", "provisioned", "authenticated", "registered", "ready", "true"].includes(s)) {
    return "ok";
  }
  if (["pending", "expired", "warning", "unverified", "queued", "provisioning", "uncertain", "activation_uncertain", "timeout", "medium"].includes(s)) {
    return "warn";
  }
  if (["failed", "disabled", "blocked", "offline", "disconnected", "revoked", "high", "critical", "inactive", "error", "unavailable", "certificate_error", "authentication_failed", "revocation_failed", "cancelled"].includes(s)) {
    return "bad";
  }
  if (["unused", "info", "running", "payment", "router"].includes(s)) {
    return "info";
  }
  return "neutral";
}

export function plainStatusLabel(raw: unknown): string {
  const s = String(raw ?? "").toLowerCase().trim();
  const map: Record<string, string> = {
    success: "Paid",
    pending: "Pending",
    failed: "Failed",
    unused: "Unused",
    used: "Redeemed",
    active: "Active",
    inactive: "Inactive",
    expired: "Expired",
    disabled: "Disabled",
    blocked: "Blocked",
    online: "Connected",
    offline: "Offline",
    connected: "Connected",
    disconnected: "Disconnected",
    unknown: "Not connected",
    unregistered: "Not connected",
    registered: "Connecting securely",
    provisioned: "Connected",
    queued: "Setting up",
    provisioning: "Connecting securely",
    revoked: "Disconnected",
    revocation_pending: "Disconnecting",
    revocation_failed: "Connection needs attention",
    not_requested: "Not started",
    not_verified: "Not connected",
    reconciling: "Checking connection",
    activation_uncertain: "Connection needs attention",
    uncertain: "Connection needs attention",
    succeeded: "Done",
    available: "Online",
    unavailable: "Offline",
  };
  return map[s] ?? (raw ? String(raw).replace(/[_-]+/g, " ") : "Not connected");
}

export function downloadCsvFile(
  filename: string,
  headers: string[],
  rows: Array<Array<string | number>>,
): void {
  const escapeCell = (value: string | number) => {
    const str = String(value ?? "");
    const safe = /^[=+\-@\t\r]/.test(str) ? `'${str}` : str;
    return `"${safe.replace(/"/g, '""')}"`;
  };
  const csv = [headers, ...rows].map((row) => row.map(escapeCell).join(",")).join("\n");
  const blob = new Blob([csv], { type: "text/csv;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  link.remove();
  URL.revokeObjectURL(url);
}

export async function copyToClipboard(text: string): Promise<void> {
  if (navigator.clipboard && window.isSecureContext) {
    await navigator.clipboard.writeText(text);
    return;
  }
  const textarea = document.createElement("textarea");
  textarea.value = text;
  textarea.style.position = "fixed";
  textarea.style.opacity = "0";
  document.body.appendChild(textarea);
  textarea.select();
  const ok = document.execCommand("copy");
  textarea.remove();
  if (!ok) {
    throw new Error("Copy failed. Select the text and copy it manually.");
  }
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseIpv4Int(ip: string): number | null {
  const parts = ip.trim().split(".");
  if (parts.length !== 4) return null;
  let value = 0;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const n = Number(part);
    if (n < 0 || n > 255) return null;
    value = ((value << 8) | n) >>> 0;
  }
  return value;
}

export function parseCidrRange(cidr: string): { start: number; end: number; prefix: number } | null {
  const [ip, prefixStr, extra] = cidr.trim().split("/");
  if (extra !== undefined || !ip || !prefixStr || !/^\d{1,2}$/.test(prefixStr)) return null;
  const prefix = Number(prefixStr);
  if (prefix < 0 || prefix > 32) return null;
  const ipInt = parseIpv4Int(ip);
  if (ipInt === null) return null;
  const mask = prefix === 0 ? 0 : (0xffffffff << (32 - prefix)) >>> 0;
  const start = (ipInt & mask) >>> 0;
  const end = (start | (~mask >>> 0)) >>> 0;
  return { start, end, prefix };
}

export function cidrsOverlap(a: string, b: string): boolean {
  const ra = parseCidrRange(a);
  const rb = parseCidrRange(b);
  if (!ra || !rb) return false;
  return ra.start <= rb.end && rb.start <= ra.end;
}

export function ipInCidr(ip: string, cidr: string): boolean {
  const ipInt = parseIpv4Int(ip);
  const range = parseCidrRange(cidr);
  if (ipInt === null || !range) return false;
  return ipInt >= range.start && ipInt <= range.end;
}

export function formatIsoDateKey(date: Date): string {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, "0");
  const d = String(date.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

export function detectRouterNetworkConflicts(input: {
  loginPageAddress: string;
  hotspotCidr?: string;
  pppoeCidr?: string;
  existingRouters?: Array<{ id: string; displayName: string; managementAddress?: string; setupProfile?: { loginPageAddress?: string } }>;
  editingRouterId?: string | null;
}): string[] {
  const issues: string[] = [];
  const hotspot = input.hotspotCidr ?? "192.168.90.0/24";
  const pppoe = input.pppoeCidr ?? "192.168.91.0/24";
  const loginIp = input.loginPageAddress.trim();

  if (cidrsOverlap(hotspot, pppoe)) {
    issues.push(`Hotspot range (${hotspot}) overlaps with PPPoE range (${pppoe}).`);
  }
  if (cidrsOverlap(hotspot, "10.89.0.0/24")) {
    issues.push(`Hotspot range (${hotspot}) overlaps with the XLINK gateway tunnel (10.89.0.0/24).`);
  }
  if (cidrsOverlap(pppoe, "10.89.0.0/24")) {
    issues.push(`PPPoE range (${pppoe}) overlaps with the XLINK gateway tunnel (10.89.0.0/24).`);
  }
  if (loginIp) {
    if (parseIpv4Int(loginIp) === null) {
      issues.push("Login page address must be a valid IPv4 address (for example, 192.168.90.1).");
    } else if (!ipInCidr(loginIp, hotspot)) {
      issues.push(`Login page address (${loginIp}) is outside the default hotspot network (${hotspot}).`);
    } else if (ipInCidr(loginIp, pppoe)) {
      issues.push(`Login page address (${loginIp}) overlaps with the PPPoE network (${pppoe}).`);
    } else if (ipInCidr(loginIp, "10.89.0.0/24")) {
      issues.push(`Login page address (${loginIp}) overlaps with the gateway tunnel subnet (10.89.0.0/24).`);
    }
  }
  return issues;
}
