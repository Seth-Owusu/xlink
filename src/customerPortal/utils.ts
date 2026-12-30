import type { PortalLanguage } from "../customerApi";

export function formatBytes(bytes: number | null | undefined): string {
  const n = Number(bytes ?? 0);
  if (!Number.isFinite(n) || n <= 0) return "0 MB";
  if (n >= 1024 ** 3) return `${(n / 1024 ** 3).toFixed(2)} GB`;
  if (n >= 1024 ** 2) return `${(n / 1024 ** 2).toFixed(1)} MB`;
  return `${Math.max(1, Math.round(n / 1024))} KB`;
}

export function bytesToDisplayUnit(bytes: number, preferGb: boolean): number {
  const n = Number(bytes ?? 0);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Number((n / (preferGb ? 1024 ** 3 : 1024 ** 2)).toFixed(2));
}

export function formatGhs(pesewas: number | null | undefined): string {
  if (pesewas === null || pesewas === undefined || !Number.isFinite(Number(pesewas))) return "—";
  return `GH₵ ${(Number(pesewas) / 100).toFixed(2)}`;
}

export function formatDateTime(value: string | null | undefined, lang: PortalLanguage): string {
  if (!value) return "—";
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return "—";
  return new Intl.DateTimeFormat(lang === "fr" ? "fr-FR" : "en-GB", {
    day: "2-digit",
    month: "short",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  }).format(d);
}

export function formatShortDate(value: string | null | undefined, lang: PortalLanguage): string {
  if (!value) return "—";
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return "—";
  return new Intl.DateTimeFormat(lang === "fr" ? "fr-FR" : "en-GB", {
    day: "2-digit",
    month: "short",
    year: "numeric",
  }).format(d);
}

export function formatRemainingTime(expiresAt: string | null | undefined, lang: PortalLanguage): string {
  if (!expiresAt) return "—";
  const diffMs = new Date(expiresAt).getTime() - Date.now();
  if (Number.isNaN(diffMs)) return "—";
  if (diffMs <= 0) return lang === "fr" ? "Expire" : "Expired";
  const totalMinutes = Math.floor(diffMs / 60_000);
  const days = Math.floor(totalMinutes / (60 * 24));
  const hours = Math.floor((totalMinutes % (60 * 24)) / 60);
  const minutes = totalMinutes % 60;
  if (days > 0) return `${days}d ${hours}h`;
  if (hours > 0) return `${hours}h ${minutes}m`;
  return `${Math.max(1, minutes)}m`;
}

export function statusClassName(status: string): string {
  switch (status) {
    case "active":
      return "cp-status cp-status--ok";
    case "exhausted":
    case "failed":
    case "revoked":
    case "disabled":
      return "cp-status cp-status--err";
    case "pending":
      return "cp-status cp-status--warn";
    default:
      return "cp-status";
  }
}

export function readStoredPortalLanguage(): PortalLanguage {
  try {
    const val = window.localStorage.getItem("xlink.language");
    return val === "fr" ? "fr" : "en";
  } catch {
    return "en";
  }
}

export function writeStoredPortalLanguage(lang: PortalLanguage): void {
  try {
    window.localStorage.setItem("xlink.language", lang);
  } catch {
    // Ignore storage errors
  }
}
