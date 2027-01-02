import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { FormEvent } from "react";
import { Link, useNavigate, useParams } from "react-router-dom";
import {
  AlertTriangle,
  Archive,
  CheckCheck,
  CheckCircle2,
  Download,
  ExternalLink,
  Eye,
  Info,
  Monitor,
  Plus,
  RefreshCw,
  RotateCcw,
  Save,
  Search,
  Send,
  ShieldCheck,
  Smartphone,
  Tablet,
  Trash2,
  X,
} from "lucide-react";
import {
  archiveAdminNotification,
  createAdminStaff,
  deleteAdminNotification,
  deleteAdminStaff,
  getAdminAudit,
  getAdminGatewayReadiness,
  getAdminNotifications,
  getAdminReports,
  getAdminSettings,
  getAdminSmsStatus,
  getAdminSmsUsage,
  getAdminStaff,
  getAdminTransactions,
  markAdminNotificationRead,
  markAllAdminNotificationsRead,
  reconcileAdminRouterOperation,
  retryAdminActivation,
  subscribeAdminNotificationsStream,
  updateAdminSettings,
  updateAdminStaff,
} from "../adminApi";
import type {
  AdminGatewayReadiness,
  AdminIdentity,
  AdminSmsStatus,
  AdminSmsUsage,
} from "../adminApi";
import {
  downloadCsvFile,
  formatDateTime,
  formatGhs,
  formatIsoDateKey,
  formatRelativeTime,
  isRecord,
  plainStatusLabel,
  statusTone,
} from "./utils";

/* ------------------------------------------------------------------ */
/* Shared helpers                                                     */
/* ------------------------------------------------------------------ */

function asString(value: unknown, fallback = ""): string {
  return typeof value === "string" ? value : fallback;
}

function asNumber(value: unknown, fallback = 0): number {
  const num = Number(value);
  return Number.isFinite(num) ? num : fallback;
}

function txId(tx: Record<string, unknown>): string {
  return asString(tx.id ?? tx._id);
}

function txReference(tx: Record<string, unknown>): string {
  return asString(tx.reference ?? tx.paymentReference ?? tx.txRef ?? txId(tx));
}

function txAmountPesewas(tx: Record<string, unknown>): number {
  if (typeof tx.amountPesewas === "number" || typeof tx.amountPesewas === "string") {
    return asNumber(tx.amountPesewas);
  }
  if (typeof tx.amount === "number") return tx.amount;
  return 0;
}

function txCustomerLabel(tx: Record<string, unknown>): string {
  const customer = isRecord(tx.customer) ? tx.customer : null;
  const direct = asString(
    tx.customerName ??
      tx.customerPhone ??
      tx.phone ??
      tx.email ??
      customer?.name ??
      customer?.phone ??
      customer?.email,
  );
  return direct || "Customer";
}

function txPackageName(tx: Record<string, unknown>): string {
  const snap = isRecord(tx.packageSnapshot) ? tx.packageSnapshot : null;
  const pkg = isRecord(tx.package) ? tx.package : null;
  return asString(tx.packageName ?? snap?.name ?? pkg?.name) || "—";
}

function txRouterName(tx: Record<string, unknown>): string {
  const router = isRecord(tx.router) ? tx.router : null;
  return asString(tx.routerName ?? router?.displayName ?? router?.name) || "—";
}

function txMethodLabel(tx: Record<string, unknown>): string {
  const provider = asString(tx.provider);
  const channel = asString(tx.channel ?? tx.paymentMethod ?? tx.method);
  const combined = [provider, channel].filter(Boolean).join(" / ");
  return combined || "Paystack";
}

/* ------------------------------------------------------------------ */
/* 1. PaymentsPage                                                    */
/* ------------------------------------------------------------------ */

type PaymentFilter = "all" | "success" | "pending" | "failed";

export function PaymentsPage() {
  const [transactions, setTransactions] = useState<Array<Record<string, unknown>>>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [filter, setFilter] = useState<PaymentFilter>("all");
  const [query, setQuery] = useState("");
  const [busyId, setBusyId] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const data = await getAdminTransactions();
      setTransactions(Array.isArray(data.transactions) ? data.transactions : []);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Unable to load payment history.");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const summary = useMemo(() => {
    let collected = 0;
    let paidCount = 0;
    let pendingCount = 0;
    let failedCount = 0;
    for (const tx of transactions) {
      const st = asString(tx.status).toLowerCase();
      if (st === "success") {
        collected += txAmountPesewas(tx);
        paidCount += 1;
      } else if (st === "pending") {
        pendingCount += 1;
      } else if (st === "failed") {
        failedCount += 1;
      }
    }
    return { collected, paidCount, pendingCount, failedCount };
  }, [transactions]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return transactions.filter((tx) => {
      const st = asString(tx.status).toLowerCase();
      if (filter !== "all" && st !== filter) return false;
      if (!q) return true;
      const haystack = [
        txReference(tx),
        txCustomerLabel(tx),
        txPackageName(tx),
        txRouterName(tx),
        txMethodLabel(tx),
        asString(tx.status),
        asString(tx.activationStatus),
      ]
        .join(" ")
        .toLowerCase();
      return haystack.includes(q);
    });
  }, [transactions, filter, query]);

  async function handleRetryActivation(tx: Record<string, unknown>) {
    const id = txId(tx);
    if (!id) return;
    setBusyId(id);
    setError(null);
    setNotice(null);
    try {
      const result = await retryAdminActivation(id);
      setNotice(
        `Activation retry finished (${plainStatusLabel(result.activationStatus)}).` +
          (result.reconciled ? " Connection was checked automatically." : ""),
      );
      await load();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Unable to retry hotspot activation.");
    } finally {
      setBusyId(null);
    }
  }

  async function handleReconcile(tx: Record<string, unknown>) {
    const id = txId(tx);
    const commandId = asString(tx.activationCommandId ?? tx.commandId);
    if (!commandId) return;
    setBusyId(id);
    setError(null);
    setNotice(null);
    try {
      const routerId = asString(tx.routerId) || undefined;
      const result = await reconcileAdminRouterOperation(commandId, { routerId });
      setNotice(
        result.ok
          ? `Payment activation checked (${plainStatusLabel(result.status)}).`
          : `Connection checked (${plainStatusLabel(result.status)}). ${result.error ?? ""}`.trim(),
      );
      await load();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Unable to check this payment connection right now.");
    } finally {
      setBusyId(null);
    }
  }

  function exportCsv() {
    downloadCsvFile(
      `xlink-payments-${formatIsoDateKey(new Date())}.csv`,
      ["Reference", "Customer", "Router", "Package", "Method", "Amount (GHS)", "Status", "Activation", "Date"],
      filtered.map((tx) => [
        txReference(tx),
        txCustomerLabel(tx),
        txRouterName(tx),
        txPackageName(tx),
        txMethodLabel(tx),
        (txAmountPesewas(tx) / 100).toFixed(2),
        plainStatusLabel(tx.status),
        plainStatusLabel(tx.activationStatus),
        asString(tx.createdAt),
      ]),
    );
  }

  return (
    <div>
      <div className="xl-page-head">
        <div>
          <h1>Payments</h1>
          <p>Track customer Mobile Money and card payments and fix stuck activations.</p>
        </div>
        <div className="xl-page-actions">
          <button type="button" className="xl-btn" onClick={() => void load()} disabled={loading}>
            <RefreshCw size={15} />
            Refresh
          </button>
          <button type="button" className="xl-btn" onClick={exportCsv} disabled={filtered.length === 0}>
            <Download size={15} />
            Export CSV
          </button>
        </div>
      </div>

      {notice && (
        <div className="xl-notice xl-notice--ok" role="status">
          <CheckCircle2 size={16} />
          <div className="xl-notice-body">{notice}</div>
        </div>
      )}
      {error && (
        <div className="xl-notice xl-notice--error" role="alert">
          <AlertTriangle size={16} />
          <div className="xl-notice-body">{error}</div>
        </div>
      )}

      <div className="xl-kpi-strip xl-kpi-strip--4">
        <div className="xl-kpi xl-kpi--blue">
          <div className="xl-kpi-label">Total collected</div>
          <div className="xl-kpi-value">{formatGhs(summary.collected)}</div>
          <div className="xl-kpi-sub">All verified paid orders</div>
        </div>
        <div className="xl-kpi xl-kpi--emerald">
          <div className="xl-kpi-label">Paid</div>
          <div className="xl-kpi-value">{summary.paidCount}</div>
          <div className="xl-kpi-sub xl-kpi-sub--ok">Confirmed by backend</div>
        </div>
        <div className="xl-kpi xl-kpi--amber">
          <div className="xl-kpi-label">Pending</div>
          <div className="xl-kpi-value">{summary.pendingCount}</div>
          <div className={`xl-kpi-sub ${summary.pendingCount > 0 ? "xl-kpi-sub--warn" : ""}`}>
            Awaiting confirmation
          </div>
        </div>
        <div className="xl-kpi xl-kpi--rose">
          <div className="xl-kpi-label">Failed</div>
          <div className="xl-kpi-value">{summary.failedCount}</div>
          <div className={`xl-kpi-sub ${summary.failedCount > 0 ? "xl-kpi-sub--bad" : ""}`}>
            Unsuccessful attempts
          </div>
        </div>
      </div>

      <div className="xl-notice xl-notice--info">
        <ShieldCheck size={16} />
        <div className="xl-notice-body">
          Paystack and Mobile Money payment statuses are verified directly on the backend. Refunds are not supported in the dashboard yet and must be handled in your payment provider console.
        </div>
      </div>

      <div className="xl-panel xl-panel--flush">
        <div className="xl-toolbar">
          <div className="xl-search-wrap">
            <Search size={15} className="xl-search-icon" />
            <input
              type="search"
              className="xl-input xl-input--search"
              placeholder="Search reference, customer, router, or package…"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
            />
          </div>
          <div className="xl-tabs" role="tablist" aria-label="Filter payments by status">
            {(["all", "success", "pending", "failed"] as PaymentFilter[]).map((key) => (
              <button
                key={key}
                type="button"
                role="tab"
                aria-selected={filter === key}
                className={`xl-tab ${filter === key ? "xl-tab--active" : ""}`}
                onClick={() => setFilter(key)}
              >
                {key === "all" ? "All" : plainStatusLabel(key)}
              </button>
            ))}
          </div>
        </div>

        {loading ? (
          <div style={{ padding: 24 }}>
            <div className="xl-skeleton" />
          </div>
        ) : filtered.length === 0 ? (
          <div className="xl-empty">
            <h3>No payments found</h3>
            <p>Try adjusting your search or status filter.</p>
          </div>
        ) : (
          <div className="xl-table-wrap">
            <table className="xl-table">
              <thead>
                <tr>
                  <th>Reference</th>
                  <th>Customer</th>
                  <th>Router</th>
                  <th>Package</th>
                  <th>Method</th>
                  <th className="xl-num">Amount</th>
                  <th>Status</th>
                  <th>Activation</th>
                  <th>Date</th>
                  <th>Actions</th>
                </tr>
              </thead>
              <tbody>
                {filtered.map((tx) => {
                  const id = txId(tx);
                  const status = asString(tx.status).toLowerCase();
                  const activationStatus = asString(tx.activationStatus).toLowerCase();
                  const commandId = asString(tx.activationCommandId ?? tx.commandId);
                  const canRetry = status === "success" && ["failed", "pending", "activation_uncertain", "uncertain"].includes(activationStatus);
                  const canReconcile = Boolean(commandId) && ["pending", "failed", "activation_uncertain", "uncertain", "running", "queued"].includes(activationStatus);
                  return (
                    <tr key={id || txReference(tx)}>
                      <td>
                        <span className="xl-mono">{txReference(tx)}</span>
                      </td>
                      <td>{txCustomerLabel(tx)}</td>
                      <td>{txRouterName(tx)}</td>
                      <td>{txPackageName(tx)}</td>
                      <td>{txMethodLabel(tx)}</td>
                      <td className="xl-num">{formatGhs(txAmountPesewas(tx))}</td>
                      <td>
                        <span className={`xl-status xl-status--${statusTone(status)}`}>
                          {plainStatusLabel(status)}
                        </span>
                      </td>
                      <td>
                        {activationStatus ? (
                          <span className={`xl-status xl-status--${statusTone(activationStatus)}`}>
                            {plainStatusLabel(activationStatus)}
                          </span>
                        ) : (
                          <span className="xl-cell-sub">—</span>
                        )}
                      </td>
                      <td>
                        <div>{formatDateTime(asString(tx.createdAt))}</div>
                        <div className="xl-cell-sub">{formatRelativeTime(asString(tx.createdAt))}</div>
                      </td>
                      <td>
                        <div className="xl-row-actions">
                          {canReconcile && (
                            <button
                              type="button"
                              className="xl-btn xl-btn--sm"
                              disabled={busyId === id}
                              onClick={() => void handleReconcile(tx)}
                            >
                              Check status
                            </button>
                          )}
                          {canRetry && (
                            <button
                              type="button"
                              className="xl-btn xl-btn--sm xl-btn--primary"
                              disabled={busyId === id}
                              onClick={() => void handleRetryActivation(tx)}
                            >
                              <RotateCcw size={13} />
                              Retry
                            </button>
                          )}
                          {!canReconcile && !canRetry && <span className="xl-cell-sub">—</span>}
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
}

/* ------------------------------------------------------------------ */
/* 2. LoginPageEditor                                                 */
/* ------------------------------------------------------------------ */

const portalPreviewStoragePrefix = "xlink-portal-preview:";
const portalPreviewWidths = {
  desktop: 1280,
  tablet: 768,
  phone: 390,
} as const;
type PortalPreviewSize = keyof typeof portalPreviewWidths;

const defaultPortalLayout = {
  sectionOrder: "hero-advertisements-packages",
  heroAlignment: "left",
  heroHeight: "standard",
  advertPosition: "center",
  advertSize: "medium",
  packageColumns: 3,
  theme: "original",
  typography: "system",
};

export function LoginPageEditor() {
  const [settings, setSettings] = useState<Record<string, unknown> | null>(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [previewSize, setPreviewSize] = useState<PortalPreviewSize>("phone");
  const [previewUrl, setPreviewUrl] = useState<string | null>(null);
  const formRef = useRef<HTMLFormElement | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const { settings: loaded } = await getAdminSettings();
      setSettings(loaded);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Unable to load login page settings.");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  function buildPayload(form: HTMLFormElement) {
    const values = new FormData(form);
    return {
      portalName: String(values.get("portalName") ?? "").trim(),
      heroTitle: String(values.get("heroTitle") ?? "").trim(),
      portalMessage: String(values.get("portalMessage") ?? "").trim(),
      logoUrl: String(values.get("logoUrl") ?? "").trim(),
      images: {
        heroUrl: String(values.get("heroUrl") ?? "").trim(),
        packagesUrl: String(values.get("packagesUrl") ?? "").trim(),
      },
      packageDisplayEnabled: values.get("packageDisplayEnabled") === "on",
      layout: {
        sectionOrder: String(values.get("sectionOrder") ?? defaultPortalLayout.sectionOrder),
        heroAlignment: String(values.get("heroAlignment") ?? defaultPortalLayout.heroAlignment),
        heroHeight: String(values.get("heroHeight") ?? defaultPortalLayout.heroHeight),
        advertPosition: String(values.get("advertPosition") ?? defaultPortalLayout.advertPosition),
        advertSize: String(values.get("advertSize") ?? defaultPortalLayout.advertSize),
        packageColumns: Number(values.get("packageColumns") ?? defaultPortalLayout.packageColumns),
        theme: String(values.get("theme") ?? defaultPortalLayout.theme),
        typography: String(values.get("typography") ?? defaultPortalLayout.typography),
      },
    };
  }

  function openPreview() {
    const form = formRef.current;
    if (!form || !form.reportValidity()) return;
    const payload = buildPayload(form);
    const advertisements = Array.isArray(settings?.advertisements)
      ? settings.advertisements
          .filter((advert) => isRecord(advert) && advert.enabled === true)
          .map((advert, index) => ({
            id: asString(advert.id, `advert-${index + 1}`),
            title: asString(advert.title),
            description: asString(advert.description),
            imageUrl: asString(advert.imageUrl),
            linkUrl: asString(advert.linkUrl),
          }))
      : [];

    const previewSettings = {
      ...payload,
      advertScrollDurationSeconds: asNumber(settings?.advertScrollDurationSeconds, 5),
      advertisements,
    };

    let previewKey: string | null = null;
    try {
      const uuid =
        typeof window.crypto?.randomUUID === "function"
          ? window.crypto.randomUUID()
          : `${Date.now()}`;
      previewKey = `${portalPreviewStoragePrefix}${uuid}`;
      window.localStorage.setItem(
        previewKey,
        JSON.stringify({
          expiresAt: Date.now() + 30 * 60 * 1000,
          settings: previewSettings,
        }),
      );
      const nextUrl = new URL("/", window.location.origin);
      nextUrl.searchParams.set("portalPreview", uuid);
      setPreviewUrl(nextUrl.toString());
      setError(null);
    } catch (cause) {
      if (previewKey) {
        try {
          window.localStorage.removeItem(previewKey);
        } catch {
          // ignore cleanup failure
        }
      }
      setError(cause instanceof Error ? cause.message : "Unable to build preview.");
    }
  }

  async function handleSave(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setSaving(true);
    setError(null);
    setNotice(null);
    try {
      const payload = buildPayload(event.currentTarget);
      await updateAdminSettings(payload);
      const refreshed = await getAdminSettings();
      setSettings(refreshed.settings);
      setNotice("Login page updated and published to customers.");
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Unable to save login page settings.");
    } finally {
      setSaving(false);
    }
  }

  if (loading) {
    return (
      <div className="xl-panel">
        <div className="xl-skeleton" />
      </div>
    );
  }
  if (error && !settings) {
    return (
      <div className="xl-notice xl-notice--error" role="alert">
        <AlertTriangle size={16} />
        <div className="xl-notice-body">{error}</div>
      </div>
    );
  }
  if (!settings) return null;

  const images = isRecord(settings.images) ? settings.images : {};
  const layout = isRecord(settings.layout) ? settings.layout : {};

  return (
    <div>
      <div className="xl-page-head">
        <div>
          <h1>Login page</h1>
          <p>Customize the page customers see when they join your Wi-Fi network.</p>
        </div>
        <div className="xl-page-actions">
          <button type="button" className="xl-btn" onClick={openPreview}>
            <Eye size={15} />
            Preview changes
          </button>
          <Link className="xl-btn" to="/" target="_blank" rel="noreferrer">
            <ExternalLink size={15} />
            Open live page
          </Link>
        </div>
      </div>

      {notice && (
        <div className="xl-notice xl-notice--ok" role="status">
          <CheckCircle2 size={16} />
          <div className="xl-notice-body">{notice}</div>
        </div>
      )}
      {error && (
        <div className="xl-notice xl-notice--error" role="alert">
          <AlertTriangle size={16} />
          <div className="xl-notice-body">{error}</div>
        </div>
      )}

      <div className="xl-grid-equal">
        <form ref={formRef} className="xl-panel" onSubmit={handleSave}>
          <div className="xl-panel-head">
            <h2>Branding and content</h2>
          </div>

          <div className="xl-form-grid">
            <label className="xl-field">
              <span className="xl-field-label">Business name on portal</span>
              <input
                className="xl-input"
                name="portalName"
                defaultValue={asString(settings.portalName, "XLINK HOTSPOT")}
                maxLength={100}
                required
              />
            </label>
            <label className="xl-field">
              <span className="xl-field-label">Main headline</span>
              <input
                className="xl-input"
                name="heroTitle"
                defaultValue={asString(settings.heroTitle, "Stay Connected for Less.")}
                maxLength={100}
                required
              />
            </label>
            <label className="xl-field xl-field--full">
              <span className="xl-field-label">Welcome message</span>
              <textarea
                className="xl-textarea"
                name="portalMessage"
                defaultValue={asString(settings.portalMessage)}
                maxLength={500}
                placeholder="Write a short welcome note or Wi-Fi instruction for visitors."
              />
            </label>
            <label className="xl-field xl-field--full">
              <span className="xl-field-label">Logo image URL</span>
              <input
                className="xl-input"
                name="logoUrl"
                type="url"
                defaultValue={asString(settings.logoUrl)}
                maxLength={2048}
                placeholder="https://example.com/logo.png"
              />
            </label>
            <label className="xl-field">
              <span className="xl-field-label">Welcome background image URL</span>
              <input
                className="xl-input"
                name="heroUrl"
                type="url"
                defaultValue={asString(images.heroUrl)}
                maxLength={2048}
                placeholder="Leave blank for default"
              />
            </label>
            <label className="xl-field">
              <span className="xl-field-label">Packages background image URL</span>
              <input
                className="xl-input"
                name="packagesUrl"
                type="url"
                defaultValue={asString(images.packagesUrl)}
                maxLength={2048}
                placeholder="Leave blank for default"
              />
            </label>
          </div>

          <div style={{ marginTop: 14 }}>
            <label className="xl-check">
              <input
                type="checkbox"
                name="packageDisplayEnabled"
                defaultChecked={settings.packageDisplayEnabled !== false}
              />
              <span className="xl-check-text">
                <strong>Show packages on the login page</strong>
                <span>Turn this off if you only want voucher sign-in shown to customers.</span>
              </span>
            </label>
          </div>

          <details className="xl-details" style={{ marginTop: 16 }}>
            <summary>Layout, colors, and fonts</summary>
            <div className="xl-details-body">
              <div className="xl-form-grid">
                <label className="xl-field">
                  <span className="xl-field-label">Section order</span>
                  <select
                    className="xl-select"
                    name="sectionOrder"
                    defaultValue={asString(layout.sectionOrder, defaultPortalLayout.sectionOrder)}
                  >
                    <option value="hero-advertisements-packages">Welcome → adverts → packages</option>
                    <option value="hero-packages-advertisements">Welcome → packages → adverts</option>
                    <option value="advertisements-hero-packages">Adverts → welcome → packages</option>
                    <option value="advertisements-packages-hero">Adverts → packages → welcome</option>
                    <option value="packages-hero-advertisements">Packages → welcome → adverts</option>
                    <option value="packages-advertisements-hero">Packages → adverts → welcome</option>
                  </select>
                </label>
                <label className="xl-field">
                  <span className="xl-field-label">Color theme</span>
                  <select
                    className="xl-select"
                    name="theme"
                    defaultValue={asString(layout.theme, defaultPortalLayout.theme)}
                  >
                    <option value="original">Original</option>
                    <option value="ocean">Ocean</option>
                    <option value="forest">Forest</option>
                    <option value="sunset">Sunset</option>
                  </select>
                </label>
                <label className="xl-field">
                  <span className="xl-field-label">Welcome alignment</span>
                  <select
                    className="xl-select"
                    name="heroAlignment"
                    defaultValue={asString(layout.heroAlignment, defaultPortalLayout.heroAlignment)}
                  >
                    <option value="left">Left</option>
                    <option value="center">Center</option>
                  </select>
                </label>
                <label className="xl-field">
                  <span className="xl-field-label">Welcome height</span>
                  <select
                    className="xl-select"
                    name="heroHeight"
                    defaultValue={asString(layout.heroHeight, defaultPortalLayout.heroHeight)}
                  >
                    <option value="compact">Compact</option>
                    <option value="standard">Standard</option>
                    <option value="tall">Tall</option>
                  </select>
                </label>
                <label className="xl-field">
                  <span className="xl-field-label">Advert position</span>
                  <select
                    className="xl-select"
                    name="advertPosition"
                    defaultValue={asString(layout.advertPosition, defaultPortalLayout.advertPosition)}
                  >
                    <option value="left">Left</option>
                    <option value="center">Center</option>
                    <option value="right">Right</option>
                  </select>
                </label>
                <label className="xl-field">
                  <span className="xl-field-label">Advert size</span>
                  <select
                    className="xl-select"
                    name="advertSize"
                    defaultValue={asString(layout.advertSize, defaultPortalLayout.advertSize)}
                  >
                    <option value="small">Small</option>
                    <option value="medium">Medium</option>
                    <option value="large">Large</option>
                  </select>
                </label>
                <label className="xl-field">
                  <span className="xl-field-label">Package columns (desktop)</span>
                  <select
                    className="xl-select"
                    name="packageColumns"
                    defaultValue={String(layout.packageColumns ?? defaultPortalLayout.packageColumns)}
                  >
                    <option value="1">1 column</option>
                    <option value="2">2 columns</option>
                    <option value="3">3 columns</option>
                    <option value="4">4 columns</option>
                  </select>
                </label>
                <label className="xl-field">
                  <span className="xl-field-label">Font style</span>
                  <select
                    className="xl-select"
                    name="typography"
                    defaultValue={asString(layout.typography, defaultPortalLayout.typography)}
                  >
                    <option value="system">Clean default</option>
                    <option value="modern">Modern</option>
                    <option value="classic">Classic</option>
                  </select>
                </label>
              </div>
            </div>
          </details>

          <p className="xl-help" style={{ marginTop: 14 }}>
            Image links must start with https:// or http://. Voucher and payment options are managed automatically based on your active packages and payment settings.
          </p>

          <div className="xl-form-actions">
            <button type="submit" className="xl-btn xl-btn--primary" disabled={saving}>
              <Save size={15} />
              {saving ? "Saving…" : "Save & publish"}
            </button>
            <button type="button" className="xl-btn" onClick={openPreview}>
              <Eye size={15} />
              Update preview
            </button>
          </div>
        </form>

        <section className="xl-panel" aria-label="Customer login page preview">
          <div className="xl-panel-head">
            <div>
              <h2>Preview</h2>
              <span className="xl-panel-meta">{portalPreviewWidths[previewSize]}px viewport</span>
            </div>
            <div className="xl-tabs" role="tablist" aria-label="Preview device size">
              <button
                type="button"
                role="tab"
                aria-selected={previewSize === "phone"}
                className={`xl-tab ${previewSize === "phone" ? "xl-tab--active" : ""}`}
                onClick={() => setPreviewSize("phone")}
              >
                <Smartphone size={13} /> Phone
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={previewSize === "tablet"}
                className={`xl-tab ${previewSize === "tablet" ? "xl-tab--active" : ""}`}
                onClick={() => setPreviewSize("tablet")}
              >
                <Tablet size={13} /> Tablet
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={previewSize === "desktop"}
                className={`xl-tab ${previewSize === "desktop" ? "xl-tab--active" : ""}`}
                onClick={() => setPreviewSize("desktop")}
              >
                <Monitor size={13} /> Desktop
              </button>
            </div>
          </div>

          {previewUrl ? (
            <div className="xl-preview-wrap">
              <iframe
                title={`Login page preview (${previewSize})`}
                src={previewUrl}
                style={{ width: portalPreviewWidths[previewSize], maxWidth: "100%", height: 640 }}
              />
            </div>
          ) : (
            <div className="xl-empty">
              <h3>Preview your unsaved edits</h3>
              <p>Click “Preview changes” to inspect how your login page will look on a phone, tablet, or computer before publishing.</p>
              <button type="button" className="xl-btn xl-btn--primary" onClick={openPreview}>
                <Eye size={15} />
                Preview changes
              </button>
            </div>
          )}
        </section>
      </div>
    </div>
  );
}

/* ------------------------------------------------------------------ */
/* 3. ReportsPage                                                     */
/* ------------------------------------------------------------------ */

type ReportPreset = "7d" | "30d" | "all" | "custom";

export function ReportsPage() {
  const [preset, setPreset] = useState<ReportPreset>("30d");
  const [startDate, setStartDate] = useState<string>(() => {
    const d = new Date();
    d.setDate(d.getDate() - 29);
    return formatIsoDateKey(d);
  });
  const [endDate, setEndDate] = useState<string>(() => formatIsoDateKey(new Date()));
  const [report, setReport] = useState<Record<string, unknown> | null>(null);
  const [transactions, setTransactions] = useState<Array<Record<string, unknown>>>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async (start: string, end: string) => {
    setLoading(true);
    setError(null);
    try {
      const [reportData, txData] = await Promise.all([
        getAdminReports(start, end),
        getAdminTransactions(),
      ]);
      setReport(reportData);
      setTransactions(Array.isArray(txData.transactions) ? txData.transactions : []);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Unable to load reports.");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (preset === "all") {
      void load("", "");
    } else {
      void load(startDate, endDate);
    }
  }, [preset, startDate, endDate, load]);

  function selectPreset(next: ReportPreset) {
    setPreset(next);
    const today = new Date();
    if (next === "7d") {
      const s = new Date(today);
      s.setDate(today.getDate() - 6);
      setStartDate(formatIsoDateKey(s));
      setEndDate(formatIsoDateKey(today));
    } else if (next === "30d") {
      const s = new Date(today);
      s.setDate(today.getDate() - 29);
      setStartDate(formatIsoDateKey(s));
      setEndDate(formatIsoDateKey(today));
    }
  }

  const revenueByStatus = Array.isArray(report?.revenueByStatus)
    ? (report.revenueByStatus as Array<Record<string, unknown>>)
    : [];
  const packageSales = Array.isArray(report?.packageSales)
    ? (report.packageSales as Array<Record<string, unknown>>)
    : [];
  const customerGrowth = Array.isArray(report?.customerGrowth)
    ? (report.customerGrowth as Array<Record<string, unknown>>)
    : [];
  const voucherStats = Array.isArray(report?.voucherStats)
    ? (report.voucherStats as Array<Record<string, unknown>>)
    : [];
  const connectionStats = Array.isArray(report?.connectionStats)
    ? (report.connectionStats as Array<Record<string, unknown>>)
    : [];
  const failedPaymentsCount = asNumber(report?.failedPayments, 0);

  const paidRevenuePesewas = revenueByStatus
    .filter((row) => asString(row._id).toLowerCase() === "success")
    .reduce((sum, row) => sum + asNumber(row.amountPesewas), 0);
  const paidOrdersCount = revenueByStatus
    .filter((row) => asString(row._id).toLowerCase() === "success")
    .reduce((sum, row) => sum + asNumber(row.count), 0);
  const newCustomersCount = customerGrowth.reduce((sum, row) => sum + asNumber(row.customers), 0);

  const dailySeries = useMemo(() => {
    const startMs = preset === "all" || !startDate ? null : new Date(`${startDate}T00:00:00`).getTime();
    const endMs = preset === "all" || !endDate ? null : new Date(`${endDate}T23:59:59.999`).getTime();
    const byDay = new Map<string, number>();
    for (const tx of transactions) {
      if (asString(tx.status).toLowerCase() !== "success") continue;
      const created = asString(tx.createdAt);
      if (!created) continue;
      const dt = new Date(created);
      if (Number.isNaN(dt.getTime())) continue;
      if (startMs !== null && dt.getTime() < startMs) continue;
      if (endMs !== null && dt.getTime() > endMs) continue;
      const key = formatIsoDateKey(dt);
      byDay.set(key, (byDay.get(key) ?? 0) + txAmountPesewas(tx));
    }
    return [...byDay.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([day, amountPesewas]) => ({ day, amountPesewas }));
  }, [transactions, preset, startDate, endDate]);

  const maxDaily = Math.max(...dailySeries.map((d) => d.amountPesewas), 1);
  const maxPackageRev = Math.max(...packageSales.map((p) => asNumber(p.revenuePesewas)), 1);
  const maxStatusRev = Math.max(...revenueByStatus.map((s) => asNumber(s.amountPesewas)), 1);

  function exportSummaryCsv() {
    downloadCsvFile(
      `xlink-report-${formatIsoDateKey(new Date())}.csv`,
      ["Section", "Label", "Count", "Amount (GHS)"],
      [
        ...revenueByStatus.map((r) => [
          "Revenue by status",
          plainStatusLabel(r._id),
          asNumber(r.count),
          (asNumber(r.amountPesewas) / 100).toFixed(2),
        ]),
        ...packageSales.map((p) => [
          "Package sales",
          asString(p._id, "Package"),
          asNumber(p.sales),
          (asNumber(p.revenuePesewas) / 100).toFixed(2),
        ]),
        ...customerGrowth.map((c) => ["New customers", asString(c._id), asNumber(c.customers), ""]),
        ...voucherStats.map((v) => ["Vouchers", v._id === true ? "Disabled" : "Enabled", asNumber(v.count), ""]),
        ...connectionStats.map((c) => ["Access status", plainStatusLabel(c._id), asNumber(c.count), ""]),
      ],
    );
  }

  return (
    <div>
      <div className="xl-page-head">
        <div>
          <h1>Reports</h1>
          <p>Review revenue, top packages, customer growth, and access activity.</p>
        </div>
        <div className="xl-page-actions">
          <button
            type="button"
            className="xl-btn"
            onClick={() => void load(preset === "all" ? "" : startDate, preset === "all" ? "" : endDate)}
            disabled={loading}
          >
            <RefreshCw size={15} />
            Refresh
          </button>
          <button type="button" className="xl-btn" onClick={exportSummaryCsv} disabled={!report}>
            <Download size={15} />
            Export CSV
          </button>
        </div>
      </div>

      {error && (
        <div className="xl-notice xl-notice--error" role="alert">
          <AlertTriangle size={16} />
          <div className="xl-notice-body">{error}</div>
        </div>
      )}

      <div className="xl-panel">
        <div className="xl-toolbar" style={{ padding: 0, borderBottom: "none" }}>
          <div className="xl-tabs" role="tablist" aria-label="Report date range">
            {(
              [
                ["7d", "Last 7 days"],
                ["30d", "Last 30 days"],
                ["all", "All time"],
                ["custom", "Custom"],
              ] as Array<[ReportPreset, string]>
            ).map(([key, label]) => (
              <button
                key={key}
                type="button"
                role="tab"
                aria-selected={preset === key}
                className={`xl-tab ${preset === key ? "xl-tab--active" : ""}`}
                onClick={() => selectPreset(key)}
              >
                {label}
              </button>
            ))}
          </div>
          {preset === "custom" && (
            <div className="xl-row-actions">
              <input
                type="date"
                className="xl-input"
                aria-label="Start date"
                value={startDate}
                onChange={(event) => setStartDate(event.target.value)}
              />
              <span className="xl-cell-sub">to</span>
              <input
                type="date"
                className="xl-input"
                aria-label="End date"
                value={endDate}
                onChange={(event) => setEndDate(event.target.value)}
              />
            </div>
          )}
        </div>
      </div>

      <div className="xl-kpi-strip xl-kpi-strip--4">
        <div className="xl-kpi xl-kpi--emerald">
          <div className="xl-kpi-label">Collected revenue</div>
          <div className="xl-kpi-value">{formatGhs(paidRevenuePesewas)}</div>
          <div className="xl-kpi-sub">{paidOrdersCount} paid orders</div>
        </div>
        <div className="xl-kpi xl-kpi--blue">
          <div className="xl-kpi-label">New customers</div>
          <div className="xl-kpi-value">{newCustomersCount}</div>
          <div className="xl-kpi-sub">In selected period</div>
        </div>
        <div className="xl-kpi xl-kpi--rose">
          <div className="xl-kpi-label">Failed payments</div>
          <div className="xl-kpi-value">{failedPaymentsCount}</div>
          <div className={`xl-kpi-sub ${failedPaymentsCount > 0 ? "xl-kpi-sub--bad" : "xl-kpi-sub--ok"}`}>
            {failedPaymentsCount > 0 ? "Check Payments tab" : "None in period"}
          </div>
        </div>
        <div className="xl-kpi xl-kpi--indigo">
          <div className="xl-kpi-label">Packages sold</div>
          <div className="xl-kpi-value">{packageSales.length}</div>
          <div className="xl-kpi-sub">Distinct plans with sales</div>
        </div>
      </div>

      {loading ? (
        <div className="xl-panel">
          <div className="xl-skeleton" />
        </div>
      ) : (
        <>
          <div className="xl-panel">
            <div className="xl-panel-head">
              <h2>Daily revenue</h2>
              <span className="xl-panel-meta">{dailySeries.length} active days</span>
            </div>
            {dailySeries.length === 0 ? (
              <div className="xl-empty">
                <p>No paid orders found in this date range.</p>
              </div>
            ) : (
              <div className="xl-chart">
                <svg
                  viewBox={`0 0 ${Math.max(dailySeries.length * 40, 320)} 180`}
                  style={{ width: "100%", height: 180, display: "block" }}
                  role="img"
                  aria-label="Daily collected revenue bar chart"
                >
                  {dailySeries.map((point, index) => {
                    const barW = Math.max(12, Math.min(28, 320 / Math.max(dailySeries.length, 1) - 8));
                    const step = Math.max(dailySeries.length * 40, 320) / dailySeries.length;
                    const x = index * step + (step - barW) / 2;
                    const h = Math.max(4, (point.amountPesewas / maxDaily) * 140);
                    const y = 152 - h;
                    return (
                      <g key={point.day}>
                        <rect x={x} y={y} width={barW} height={h} rx={2} fill="#111827" />
                        <text x={x + barW / 2} y={170} textAnchor="middle" fontSize="10" fill="#6b7280">
                          {point.day.slice(5)}
                        </text>
                        <title>{`${point.day}: ${formatGhs(point.amountPesewas)}`}</title>
                      </g>
                    );
                  })}
                </svg>
              </div>
            )}
          </div>

          <div className="xl-grid-equal">
            <div className="xl-panel">
              <div className="xl-panel-head">
                <h2>Package performance</h2>
              </div>
              {packageSales.length === 0 ? (
                <p className="xl-cell-sub">No package sales recorded in this period.</p>
              ) : (
                <div className="xl-bar-list">
                  {packageSales.map((pkg) => {
                    const rev = asNumber(pkg.revenuePesewas);
                    const pct = Math.max(2, (rev / maxPackageRev) * 100);
                    return (
                      <div key={asString(pkg._id, "pkg")} className="xl-bar-item">
                        <div className="xl-bar-head">
                          <span>{asString(pkg._id, "Unnamed package")}</span>
                          <span className="xl-tabular">
                            {formatGhs(rev)} · {asNumber(pkg.sales)} sold
                          </span>
                        </div>
                        <div className="xl-bar-track">
                          <div className="xl-bar-fill" style={{ width: `${pct}%` }} />
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>

            <div className="xl-panel">
              <div className="xl-panel-head">
                <h2>Payments by status</h2>
              </div>
              {revenueByStatus.length === 0 ? (
                <p className="xl-cell-sub">No transactions in this period.</p>
              ) : (
                <div className="xl-bar-list">
                  {revenueByStatus.map((row) => {
                    const amt = asNumber(row.amountPesewas);
                    const pct = Math.max(2, (amt / maxStatusRev) * 100);
                    return (
                      <div key={asString(row._id, "status")} className="xl-bar-item">
                        <div className="xl-bar-head">
                          <span>{plainStatusLabel(row._id)}</span>
                          <span className="xl-tabular">
                            {formatGhs(amt)} · {asNumber(row.count)} orders
                          </span>
                        </div>
                        <div className="xl-bar-track">
                          <div className="xl-bar-fill" style={{ width: `${pct}%` }} />
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          </div>

          <div className="xl-grid-equal">
            <div className="xl-panel xl-panel--flush">
              <div className="xl-panel-head" style={{ padding: "16px 20px" }}>
                <h2>Customer growth</h2>
              </div>
              {customerGrowth.length === 0 ? (
                <div className="xl-empty"><p>No new customers in this period.</p></div>
              ) : (
                <div className="xl-table-wrap">
                  <table className="xl-table">
                    <thead>
                      <tr>
                        <th>Date</th>
                        <th className="xl-num">New customers</th>
                      </tr>
                    </thead>
                    <tbody>
                      {customerGrowth.map((row) => (
                        <tr key={asString(row._id)}>
                          <td className="xl-mono">{asString(row._id)}</td>
                          <td className="xl-num">{asNumber(row.customers)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </div>

            <div className="xl-panel">
              <div className="xl-panel-head">
                <h2>Vouchers & access summary</h2>
              </div>
              <div className="xl-kv-grid">
                {voucherStats.map((row, idx) => (
                  <div key={`v-${idx}`}>
                    <div className="xl-kpi-label">{row._id === true ? "Disabled vouchers" : "Enabled vouchers"}</div>
                    <div className="xl-tabular" style={{ fontWeight: 600, fontSize: 16 }}>{asNumber(row.count)}</div>
                  </div>
                ))}
                {connectionStats.map((row, idx) => (
                  <div key={`c-${idx}`}>
                    <div className="xl-kpi-label">Access: {plainStatusLabel(row._id)}</div>
                    <div className="xl-tabular" style={{ fontWeight: 600, fontSize: 16 }}>{asNumber(row.count)}</div>
                  </div>
                ))}
              </div>
            </div>
          </div>
        </>
      )}
    </div>
  );
}

/* ------------------------------------------------------------------ */
/* 4. NotificationsPage                                               */
/* ------------------------------------------------------------------ */

type AlertFilter = "all" | "unread" | "high" | "archived";

function suggestedAlertAction(type: string): string {
  switch (type.toLowerCase()) {
    case "activation":
    case "payment_failed":
      return "Open Payments to inspect or retry failed orders.";
    case "payment":
    case "payment_success":
      return "Payment confirmed. Review receipt in Payments if needed.";
    case "router":
    case "router_offline":
    case "router_connection_failed":
    case "gateway_disconnected":
      return "Open Routers to check power, internet, and gateway status.";
    case "router_online":
      return "Router is back online.";
    case "voucher":
    case "voucher_low":
    case "voucher_generated":
      return "Open Vouchers to review or generate codes.";
    case "customer_new":
    case "subscription_expiry":
      return "Open Customers to review subscriber status.";
    case "sms_failed":
      return "Open SMS History to check provider error and retry if appropriate.";
    case "security":
      return "Open Settings → Team & permissions to review access activity.";
    default:
      return "Review the details and mark as read once handled.";
  }
}

function defaultAlertLink(type: string): string {
  const key = type.toLowerCase();
  if (key.startsWith("payment") || key === "activation") return "/admin/payments";
  if (key.startsWith("router") || key.startsWith("gateway")) return "/admin/routers";
  if (key.startsWith("voucher")) return "/admin/vouchers";
  if (key === "customer_new" || key === "subscription_expiry") return "/admin/customers";
  if (key === "sms_failed") return "/admin/sms?tab=history";
  if (key === "security") return "/admin/settings/team";
  return "";
}

function isEditableAlert(item: Record<string, unknown>): boolean {
  const id = asString(item.id);
  if (item.source === "live") return false;
  return !["activation-failures", "offline-routers", "failed-payments"].includes(id);
}

export function NotificationsPage() {
  const [items, setItems] = useState<Array<Record<string, unknown>>>([]);
  const [unreadCount, setUnreadCount] = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [filter, setFilter] = useState<AlertFilter>("all");
  const [category, setCategory] = useState("all");
  const [query, setQuery] = useState("");
  const [busyId, setBusyId] = useState<string | null>(null);
  const [markingAll, setMarkingAll] = useState(false);

  const load = useCallback(async (silent = false) => {
    if (!silent) setLoading(true);
    setError(null);
    try {
      const apiFilter = filter === "high" ? "urgent" : filter;
      const data = await getAdminNotifications({ filter: apiFilter, category, limit: 150 });
      const list = Array.isArray(data.notifications)
        ? (data.notifications as unknown as Array<Record<string, unknown>>)
        : [];
      setItems(list);
      setUnreadCount(
        typeof data.unreadCount === "number"
          ? data.unreadCount
          : list.filter((entry) => !entry.read && !entry.archived).length,
      );
    } catch (cause) {
      if (!silent) setError(cause instanceof Error ? cause.message : "Unable to load alerts.");
    } finally {
      if (!silent) setLoading(false);
    }
  }, [filter, category]);

  useEffect(() => {
    void load();
  }, [load]);

  // Live refresh via SSE with polling fallback
  useEffect(() => {
    let fallbackTimer: number | null = null;
    const startPolling = () => {
      if (fallbackTimer !== null) return;
      fallbackTimer = window.setInterval(() => {
        void load(true);
      }, 30_000);
    };

    let unsubscribe = () => {};
    try {
      unsubscribe = subscribeAdminNotificationsStream(
        () => {
          void load(true);
        },
        () => {
          startPolling();
        },
      );
    } catch {
      startPolling();
    }
    return () => {
      unsubscribe();
      if (fallbackTimer !== null) window.clearInterval(fallbackTimer);
    };
  }, [load]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return items.filter((item) => {
      const read = Boolean(item.read);
      const sev = asString(item.severity).toLowerCase();
      if (filter === "unread" && read) return false;
      if (filter === "high" && sev !== "high" && sev !== "critical") return false;
      if (!q) return true;
      return `${asString(item.title)} ${asString(item.message)} ${asString(item.type)}`.toLowerCase().includes(q);
    });
  }, [items, filter, query]);

  async function toggleRead(id: string, nextRead: boolean) {
    setBusyId(id);
    setError(null);
    try {
      await markAdminNotificationRead(id, nextRead);
      await load(true);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Unable to update alert.");
    } finally {
      setBusyId(null);
    }
  }

  async function handleMarkAllRead() {
    setMarkingAll(true);
    setError(null);
    try {
      await markAllAdminNotificationsRead();
      await load(true);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Unable to mark all alerts as read.");
    } finally {
      setMarkingAll(false);
    }
  }

  async function handleArchive(id: string, nextArchived: boolean) {
    setBusyId(id);
    setError(null);
    try {
      await archiveAdminNotification(id, nextArchived);
      await load(true);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Unable to archive alert.");
    } finally {
      setBusyId(null);
    }
  }

  async function removeItem(id: string) {
    setBusyId(id);
    setError(null);
    try {
      await deleteAdminNotification(id);
      await load(true);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Unable to delete alert.");
    } finally {
      setBusyId(null);
    }
  }

  return (
    <div>
      <div className="xl-page-head">
        <div>
          <h1>Alerts &amp; notifications</h1>
          <p>
            {unreadCount > 0 ? `${unreadCount} unread notification${unreadCount === 1 ? "" : "s"}. ` : ""}
            Live events from payments, vouchers, routers, subscriptions, and SMS delivery.
          </p>
        </div>
        <div className="xl-page-actions">
          {unreadCount > 0 && (
            <button
              type="button"
              className="xl-btn"
              onClick={() => void handleMarkAllRead()}
              disabled={markingAll}
            >
              <CheckCheck size={15} />
              Mark all read
            </button>
          )}
          <button type="button" className="xl-btn" onClick={() => void load()} disabled={loading}>
            <RefreshCw size={15} />
            Refresh
          </button>
        </div>
      </div>

      {error && (
        <div className="xl-notice xl-notice--error" role="alert">
          <AlertTriangle size={16} />
          <div className="xl-notice-body">{error}</div>
        </div>
      )}

      <div className="xl-panel xl-panel--flush">
        <div className="xl-toolbar">
          <div className="xl-search-wrap">
            <Search size={15} className="xl-search-icon" />
            <input
              type="search"
              className="xl-input xl-input--search"
              placeholder="Search alerts…"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
            />
          </div>
          <select
            className="xl-select"
            style={{ width: "auto" }}
            aria-label="Filter by category"
            value={category}
            onChange={(event) => setCategory(event.target.value)}
          >
            <option value="all">All categories</option>
            <option value="payment">Payments</option>
            <option value="customer">New customers</option>
            <option value="voucher">Vouchers</option>
            <option value="router">Routers &amp; gateway</option>
            <option value="subscription">Subscriptions</option>
            <option value="sms">SMS failures</option>
            <option value="system">System</option>
          </select>
          <div className="xl-tabs" role="tablist" aria-label="Filter alerts">
            {(
              [
                ["all", "All"],
                ["unread", "Unread"],
                ["high", "Urgent"],
                ["archived", "Archived"],
              ] as Array<[AlertFilter, string]>
            ).map(([key, label]) => (
              <button
                key={key}
                type="button"
                role="tab"
                aria-selected={filter === key}
                className={`xl-tab ${filter === key ? "xl-tab--active" : ""}`}
                onClick={() => setFilter(key)}
              >
                {label}
              </button>
            ))}
          </div>
        </div>

        {loading ? (
          <div style={{ padding: 24 }}>
            <div className="xl-skeleton" />
          </div>
        ) : filtered.length === 0 ? (
          <div className="xl-empty">
            <h3>All clear</h3>
            <p>No alerts match the current filter.</p>
          </div>
        ) : (
          <div className="xl-list">
            {filtered.map((item, idx) => {
              const id = asString(item.id, `alert-${idx}`);
              const editable = isEditableAlert(item);
              const read = Boolean(item.read);
              const archived = Boolean(item.archived);
              const type = asString(item.type, "system");
              const severity = asString(item.severity, "medium");
              const link = asString(item.link).startsWith("/admin")
                ? asString(item.link)
                : defaultAlertLink(type);
              return (
                <div key={id} className="xl-list-row">
                  <div className="xl-list-main">
                    <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                      <strong>{asString(item.title, "Alert")}</strong>
                      <span className={`xl-status xl-status--${statusTone(severity)}`}>
                        {severity === "high" ? "Urgent" : severity === "medium" ? "Attention" : "Info"}
                      </span>
                      {!read && !archived && <span className="xl-status xl-status--info">Unread</span>}
                      {archived && <span className="xl-status xl-status--neutral">Archived</span>}
                      {!editable && <span className="xl-cell-sub">Live system check</span>}
                    </div>
                    <p style={{ margin: "4px 0 0", color: "#374151" }}>{asString(item.message)}</p>
                    <p className="xl-cell-sub" style={{ marginTop: 4 }}>
                      Next step: {suggestedAlertAction(type)}
                      {asString(item.createdAt) ? ` · ${formatRelativeTime(asString(item.createdAt))}` : ""}
                    </p>
                  </div>
                  <div className="xl-list-side">
                    <div className="xl-row-actions">
                      {link && (
                        <Link className="xl-btn xl-btn--sm" to={link}>
                          Open
                        </Link>
                      )}
                      {editable && (
                        <>
                          <button
                            type="button"
                            className="xl-btn xl-btn--sm"
                            disabled={busyId === id}
                            onClick={() => void toggleRead(id, !read)}
                          >
                            {read ? "Mark unread" : "Mark read"}
                          </button>
                          <button
                            type="button"
                            className="xl-btn xl-btn--sm"
                            disabled={busyId === id}
                            onClick={() => void handleArchive(id, !archived)}
                            title={archived ? "Restore" : "Archive"}
                            aria-label={archived ? "Restore alert" : "Archive alert"}
                          >
                            <Archive size={14} />
                          </button>
                          <button
                            type="button"
                            className="xl-btn xl-btn--sm xl-btn--danger"
                            disabled={busyId === id}
                            onClick={() => void removeItem(id)}
                            aria-label="Delete alert"
                          >
                            <Trash2 size={14} />
                          </button>
                        </>
                      )}
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}

/* ------------------------------------------------------------------ */
/* 5. SettingsPage                                                    */
/* ------------------------------------------------------------------ */

type SettingsTab = "business" | "communications" | "network" | "team" | "support";

function normalizeSettingsTab(section: string | undefined): SettingsTab {
  if (section === "communications" || section === "sms" || section === "language" || section === "notifications") {
    return "communications";
  }
  if (section === "network" || section === "gateway") return "network";
  if (section === "team" || section === "staff") return "team";
  if (section === "support" || section === "security" || section === "audit") return "support";
  return "business";
}

export function SettingsPage({ admin }: { admin: AdminIdentity }) {
  const { section } = useParams();
  const navigate = useNavigate();
  const activeTab = normalizeSettingsTab(section);
  const canManage = admin.role === "owner" || admin.role === "administrator";
  const isOwner = admin.role === "owner";

  const [settings, setSettings] = useState<Record<string, unknown> | null>(null);
  const [gateway, setGateway] = useState<AdminGatewayReadiness | null>(null);
  const [smsStatus, setSmsStatus] = useState<AdminSmsStatus | null>(null);
  const [smsUsage, setSmsUsage] = useState<AdminSmsUsage | null>(null);
  const [staff, setStaff] = useState<Array<Record<string, unknown>>>([]);
  const [audit, setAudit] = useState<Array<Record<string, unknown>>>([]);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  // Team create/edit state
  const [newEmail, setNewEmail] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [newRole, setNewRole] = useState<"owner" | "administrator" | "support">("support");
  const [editingStaff, setEditingStaff] = useState<Record<string, unknown> | null>(null);
  const [editEmail, setEditEmail] = useState("");
  const [editRole, setEditRole] = useState<"owner" | "administrator" | "support">("support");
  const [editActive, setEditActive] = useState(true);
  const [editPassword, setEditPassword] = useState("");

  const loadAll = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [settingsRes, gatewayRes, smsStatusRes, smsUsageRes, staffRes, auditRes] = await Promise.all([
        getAdminSettings(),
        getAdminGatewayReadiness().catch(() => null),
        getAdminSmsStatus().catch(() => null),
        getAdminSmsUsage().catch(() => null),
        getAdminStaff().catch(() => ({ staff: [] })),
        getAdminAudit().catch(() => ({ events: [] })),
      ]);
      setSettings(settingsRes.settings);
      setGateway(gatewayRes);
      setSmsStatus(smsStatusRes);
      setSmsUsage(smsUsageRes);
      setStaff(Array.isArray(staffRes.staff) ? staffRes.staff : []);
      setAudit(Array.isArray(auditRes.events) ? auditRes.events : []);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Unable to load settings.");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  function switchTab(tab: SettingsTab) {
    navigate(tab === "business" ? "/admin/settings" : `/admin/settings/${tab}`);
  }

  async function saveBusinessSettings(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!canManage) return;
    const values = new FormData(event.currentTarget);
    setSaving(true);
    setError(null);
    setNotice(null);
    try {
      const payload: Record<string, unknown> = {
        businessName: String(values.get("businessName") ?? "").trim(),
        businessContact: String(values.get("businessContact") ?? "").trim(),
        supportPhone: String(values.get("supportPhone") ?? "").trim(),
        supportHours: String(values.get("supportHours") ?? "").trim(),
        wifiSsid: String(values.get("wifiSsid") ?? "").trim(),
        currency: String(values.get("currency") ?? "GHS").trim(),
        timezone: String(values.get("timezone") ?? "Africa/Accra").trim(),
        customerCompensationRatePercent: Number(values.get("customerCompensationRatePercent") ?? 0),
        paymentSettings: {
          callbackUrl: String(values.get("callbackUrl") ?? "").trim(),
          publicEnabled: values.get("publicEnabled") === "on",
        },
      };
      const result = await updateAdminSettings(payload);
      setSettings(result.settings);
      setNotice("Business and payment settings saved.");
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Unable to save settings.");
    } finally {
      setSaving(false);
    }
  }

  async function handleCreateStaff(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!canManage) return;
    setSaving(true);
    setError(null);
    setNotice(null);
    try {
      await createAdminStaff({
        email: newEmail.trim(),
        password: newPassword,
        role: newRole,
      });
      setNewEmail("");
      setNewPassword("");
      setNewRole("support");
      setNotice("Team member added.");
      await loadAll();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Unable to add team member.");
    } finally {
      setSaving(false);
    }
  }

  function openEditStaff(member: Record<string, unknown>) {
    setEditingStaff(member);
    setEditEmail(asString(member.email));
    const r = asString(member.role);
    setEditRole(r === "owner" || r === "administrator" ? r : "support");
    setEditActive(member.active !== false);
    setEditPassword("");
  }

  async function handleUpdateStaff(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!editingStaff) return;
    const id = asString(editingStaff.id ?? editingStaff._id);
    if (!id) return;
    setSaving(true);
    setError(null);
    setNotice(null);
    try {
      const payload: {
        email?: string;
        role?: "owner" | "administrator" | "support";
        active?: boolean;
        password?: string;
      } = {
        email: editEmail.trim(),
        role: editRole,
        active: editActive,
      };
      if (editPassword.trim()) payload.password = editPassword;
      await updateAdminStaff(id, payload);
      setEditingStaff(null);
      setNotice("Team member updated.");
      await loadAll();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Unable to update team member.");
    } finally {
      setSaving(false);
    }
  }

  async function handleDeleteStaff(member: Record<string, unknown>) {
    const id = asString(member.id ?? member._id);
    if (!id) return;
    if (!window.confirm(`Remove ${asString(member.email, "this account")} from admin access?`)) return;
    setSaving(true);
    setError(null);
    setNotice(null);
    try {
      await deleteAdminStaff(id);
      setNotice("Team member removed.");
      await loadAll();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Unable to remove team member.");
    } finally {
      setSaving(false);
    }
  }

  async function saveCommunicationSettings(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!canManage) return;
    const values = new FormData(event.currentTarget);
    const supportEn = values.get("lang_en") === "on";
    const supportFr = values.get("lang_fr") === "on";
    const supportedLanguages: string[] = [];
    if (supportEn) supportedLanguages.push("en");
    if (supportFr) supportedLanguages.push("fr");
    if (supportedLanguages.length === 0) {
      setError("Keep at least one customer language enabled.");
      return;
    }
    const defaultLangRaw = String(values.get("defaultLanguage") ?? "en");
    const defaultLanguage = supportedLanguages.includes(defaultLangRaw)
      ? defaultLangRaw
      : supportedLanguages[0];

    setSaving(true);
    setError(null);
    setNotice(null);
    try {
      const payload: Record<string, unknown> = {
        defaultLanguage,
        supportedLanguages,
        smsPermissions: {
          allowAdministratorSend: values.get("perm_allowAdministratorSend") === "on",
          allowSupportSend: values.get("perm_allowSupportSend") === "on",
          allowBulkSend: values.get("perm_allowBulkSend") === "on",
        },
        smsRules: {
          paymentSuccess: values.get("rule_paymentSuccess") === "on",
          voucherPurchase: values.get("rule_voucherPurchase") === "on",
          loginCredentials: values.get("rule_loginCredentials") === "on",
          subscriptionActivation: values.get("rule_subscriptionActivation") === "on",
          expiryReminder: values.get("rule_expiryReminder") === "on",
          subscriptionExpired: values.get("rule_subscriptionExpired") === "on",
          paymentFailure: values.get("rule_paymentFailure") === "on",
          accountSuspension: values.get("rule_accountSuspension") === "on",
          accountReactivation: values.get("rule_accountReactivation") === "on",
        },
        notificationPreferences: {
          paymentSuccess: values.get("notif_paymentSuccess") === "on",
          paymentFailed: values.get("notif_paymentFailed") === "on",
          customerNew: values.get("notif_customerNew") === "on",
          voucherGenerated: values.get("notif_voucherGenerated") === "on",
          voucherLow: values.get("notif_voucherLow") === "on",
          routerOnline: values.get("notif_routerOnline") === "on",
          routerOffline: values.get("notif_routerOffline") === "on",
          gatewayDisconnected: values.get("notif_gatewayDisconnected") === "on",
          routerConnectionFailed: values.get("notif_routerConnectionFailed") === "on",
          subscriptionExpiry: values.get("notif_subscriptionExpiry") === "on",
          smsFailed: values.get("notif_smsFailed") === "on",
          systemErrors: values.get("notif_systemErrors") === "on",
          lowVoucherThreshold: Math.max(1, Math.min(1000, Math.round(Number(values.get("lowVoucherThreshold") ?? 10)))),
          lowSmsBalanceThreshold: Math.max(0, Math.min(100000, Math.round(Number(values.get("lowSmsBalanceThreshold") ?? 100)))),
          expiryReminderHours: Math.max(1, Math.min(168, Math.round(Number(values.get("expiryReminderHours") ?? 2)))),
        },
      };
      const result = await updateAdminSettings(payload);
      setSettings(result.settings);
      setNotice("Language, SMS, and notification settings saved.");
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Unable to save communication settings.");
    } finally {
      setSaving(false);
    }
  }

  const paymentSettings = isRecord(settings?.paymentSettings) ? settings.paymentSettings : {};
  const supportedLangs = Array.isArray(settings?.supportedLanguages)
    ? (settings.supportedLanguages as string[])
    : ["en", "fr"];
  const smsPermissions = isRecord(settings?.smsPermissions) ? settings.smsPermissions : {};
  const smsRules = isRecord(settings?.smsRules) ? settings.smsRules : {};
  const notifPrefs = isRecord(settings?.notificationPreferences) ? settings.notificationPreferences : {};

  return (
    <div>
      <div className="xl-page-head">
        <div>
          <h1>Settings</h1>
          <p>Manage your business details, languages, SMS, notifications, team access, and gateway health.</p>
        </div>
        <div className="xl-page-actions">
          <button type="button" className="xl-btn" onClick={() => void loadAll()} disabled={loading}>
            <RefreshCw size={15} />
            Refresh
          </button>
        </div>
      </div>

      {notice && (
        <div className="xl-notice xl-notice--ok" role="status">
          <CheckCircle2 size={16} />
          <div className="xl-notice-body">{notice}</div>
        </div>
      )}
      {error && (
        <div className="xl-notice xl-notice--error" role="alert">
          <AlertTriangle size={16} />
          <div className="xl-notice-body">{error}</div>
        </div>
      )}

      <div className="xl-tabs" role="tablist" aria-label="Settings sections" style={{ marginBottom: 16 }}>
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === "business"}
          className={`xl-tab ${activeTab === "business" ? "xl-tab--active" : ""}`}
          onClick={() => switchTab("business")}
        >
          Business
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === "communications"}
          className={`xl-tab ${activeTab === "communications" ? "xl-tab--active" : ""}`}
          onClick={() => switchTab("communications")}
        >
          Language, SMS &amp; Alerts
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === "network"}
          className={`xl-tab ${activeTab === "network" ? "xl-tab--active" : ""}`}
          onClick={() => switchTab("network")}
        >
          Network &amp; gateway
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === "team"}
          className={`xl-tab ${activeTab === "team" ? "xl-tab--active" : ""}`}
          onClick={() => switchTab("team")}
        >
          Team &amp; permissions
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === "support"}
          className={`xl-tab ${activeTab === "support" ? "xl-tab--active" : ""}`}
          onClick={() => switchTab("support")}
        >
          Support &amp; security
        </button>
      </div>

      {loading ? (
        <div className="xl-panel">
          <div className="xl-skeleton" />
        </div>
      ) : activeTab === "business" ? (
        <form className="xl-panel" onSubmit={saveBusinessSettings}>
          <div className="xl-panel-head">
            <h2>Business & payment details</h2>
            {!canManage && <span className="xl-status xl-status--neutral">Read-only (support role)</span>}
          </div>

          <div className="xl-form-grid">
            <label className="xl-field">
              <span className="xl-field-label">Business name</span>
              <input
                className="xl-input"
                name="businessName"
                defaultValue={asString(settings?.businessName, "XLINK")}
                disabled={!canManage}
                maxLength={120}
              />
            </label>
            <label className="xl-field">
              <span className="xl-field-label">Wi-Fi network name (SSID)</span>
              <input
                className="xl-input"
                name="wifiSsid"
                defaultValue={asString(settings?.wifiSsid)}
                disabled={!canManage}
                maxLength={64}
                placeholder="e.g. XLINK-WiFi"
              />
            </label>
            <label className="xl-field">
              <span className="xl-field-label">Business email or contact</span>
              <input
                className="xl-input"
                name="businessContact"
                defaultValue={asString(settings?.businessContact)}
                disabled={!canManage}
                maxLength={160}
              />
            </label>
            <label className="xl-field">
              <span className="xl-field-label">Customer support phone</span>
              <input
                className="xl-input"
                name="supportPhone"
                defaultValue={asString(settings?.supportPhone)}
                disabled={!canManage}
                maxLength={40}
              />
            </label>
            <label className="xl-field">
              <span className="xl-field-label">Support hours</span>
              <input
                className="xl-input"
                name="supportHours"
                defaultValue={asString(settings?.supportHours)}
                disabled={!canManage}
                maxLength={120}
                placeholder="e.g. Mon–Sun, 8am–10pm"
              />
            </label>
            <label className="xl-field">
              <span className="xl-field-label">Currency</span>
              <input
                className="xl-input"
                name="currency"
                defaultValue={asString(settings?.currency, "GHS")}
                disabled={!canManage}
                maxLength={8}
              />
            </label>
            <label className="xl-field">
              <span className="xl-field-label">Timezone</span>
              <input
                className="xl-input"
                name="timezone"
                defaultValue={asString(settings?.timezone, "Africa/Accra")}
                disabled={!canManage}
                maxLength={64}
              />
            </label>
            <label className="xl-field">
              <span className="xl-field-label">Customer downtime compensation (%)</span>
              <input
                className="xl-input"
                name="customerCompensationRatePercent"
                type="number"
                min={0}
                max={100}
                step={0.5}
                defaultValue={asNumber(settings?.customerCompensationRatePercent, 0)}
                disabled={!canManage}
              />
            </label>
            <label className="xl-field xl-field--full">
              <span className="xl-field-label">Payment callback URL</span>
              <input
                className="xl-input xl-mono"
                name="callbackUrl"
                type="url"
                defaultValue={asString(paymentSettings.callbackUrl)}
                disabled={!canManage}
                placeholder="https://your-domain.com/"
              />
            </label>
          </div>

          <div style={{ marginTop: 14 }}>
            <label className="xl-check">
              <input
                type="checkbox"
                name="publicEnabled"
                defaultChecked={paymentSettings.publicEnabled !== false}
                disabled={!canManage}
              />
              <span className="xl-check-text">
                <strong>Allow customers to pay online</strong>
                <span>When turned off, only ticket usernames and passwords can be used to get online.</span>
              </span>
            </label>
          </div>

          {canManage && (
            <div className="xl-form-actions">
              <button type="submit" className="xl-btn xl-btn--primary" disabled={saving}>
                <Save size={15} />
                {saving ? "Saving…" : "Save settings"}
              </button>
            </div>
          )}
        </form>
      ) : activeTab === "communications" ? (
        <form onSubmit={saveCommunicationSettings} style={{ display: "grid", gap: 16 }}>
          <section className="xl-panel">
            <div className="xl-panel-head">
              <h2>SMS provider status &amp; usage</h2>
              <Link className="xl-btn xl-btn--sm" to="/admin/sms?tab=templates">
                <Send size={14} aria-hidden="true" />
                Manage SMS &amp; templates
              </Link>
            </div>
            <div className="xl-kv-grid">
              <div>
                <div className="xl-kpi-label">Moolre SMS adapter</div>
                <span className={`xl-status xl-status--${smsStatus?.configured ? "ok" : "warn"}`}>
                  {smsStatus?.configured ? "Configured" : "Not configured"}
                </span>
              </div>
              <div>
                <div className="xl-kpi-label">Sent today / month</div>
                <div style={{ fontWeight: 600 }}>
                  {smsUsage ? `${smsUsage.todayCount} / ${smsUsage.monthCount}` : "—"}
                </div>
              </div>
              <div>
                <div className="xl-kpi-label">Accepted / Failed</div>
                <div style={{ fontWeight: 600 }}>
                  {smsUsage ? `${smsUsage.sent} / ${smsUsage.failed}` : "—"}
                </div>
              </div>
              <div>
                <div className="xl-kpi-label">Language split</div>
                <div style={{ fontWeight: 600 }}>
                  {smsUsage ? `EN ${smsUsage.byLanguage.en} · FR ${smsUsage.byLanguage.fr}` : "—"}
                </div>
              </div>
            </div>
            <div className="xl-notice" role="note" style={{ marginTop: 14 }}>
              <Info size={16} aria-hidden="true" />
              <div className="xl-notice-body">
                {smsStatus?.limitations?.length
                  ? smsStatus.limitations.join(" ")
                  : "Credentials are stored strictly on the server (MOOLRE_SMS_VAS_KEY and MOOLRE_SMS_SENDER_ID)."}
              </div>
            </div>
          </section>

          <section className="xl-panel">
            <div className="xl-panel-head">
              <h2>Customer portal languages</h2>
              {!canManage && <span className="xl-status xl-status--neutral">Read-only</span>}
            </div>
            <div className="xl-form-grid">
              <label className="xl-field">
                <span className="xl-field-label">Default customer language</span>
                <select
                  className="xl-select"
                  name="defaultLanguage"
                  defaultValue={asString(settings?.defaultLanguage, "en")}
                  disabled={!canManage}
                >
                  <option value="en">English (EN)</option>
                  <option value="fr">French (FR)</option>
                </select>
              </label>
              <div className="xl-field">
                <span className="xl-field-label">Supported languages</span>
                <div style={{ display: "flex", gap: 16, paddingTop: 8 }}>
                  <label className="xl-check">
                    <input
                      type="checkbox"
                      name="lang_en"
                      defaultChecked={supportedLangs.includes("en")}
                      disabled={!canManage}
                    />
                    <span>English</span>
                  </label>
                  <label className="xl-check">
                    <input
                      type="checkbox"
                      name="lang_fr"
                      defaultChecked={supportedLangs.includes("fr")}
                      disabled={!canManage}
                    />
                    <span>French</span>
                  </label>
                </div>
              </div>
            </div>
          </section>

          <section className="xl-panel">
            <div className="xl-panel-head">
              <h2>SMS sending permissions</h2>
            </div>
            <div className="xl-settings-checks">
              <label className="xl-check">
                <input
                  type="checkbox"
                  name="perm_allowAdministratorSend"
                  defaultChecked={smsPermissions.allowAdministratorSend !== false}
                  disabled={!canManage}
                />
                <span className="xl-check-text">
                  <strong>Allow administrators to send SMS</strong>
                  <span>Owners can always send SMS regardless of this setting.</span>
                </span>
              </label>
              <label className="xl-check">
                <input
                  type="checkbox"
                  name="perm_allowSupportSend"
                  defaultChecked={Boolean(smsPermissions.allowSupportSend)}
                  disabled={!canManage}
                />
                <span className="xl-check-text">
                  <strong>Allow support staff to send SMS</strong>
                  <span>Enable only if support accounts should contact customers via SMS.</span>
                </span>
              </label>
              <label className="xl-check">
                <input
                  type="checkbox"
                  name="perm_allowBulkSend"
                  defaultChecked={smsPermissions.allowBulkSend !== false}
                  disabled={!canManage}
                />
                <span className="xl-check-text">
                  <strong>Allow non-owner bulk SMS campaigns</strong>
                  <span>When unchecked, only owners can send bulk SMS batches.</span>
                </span>
              </label>
            </div>
          </section>

          <section className="xl-panel">
            <div className="xl-panel-head">
              <h2>Automated EN/FR SMS triggers</h2>
            </div>
            <div className="xl-settings-checks xl-settings-checks--grid">
              {[
                ["paymentSuccess", "Successful payment", true],
                ["voucherPurchase", "Voucher purchase", true],
                ["loginCredentials", "Login credentials", true],
                ["subscriptionActivation", "Subscription activation", true],
                ["expiryReminder", "Expiry reminder", true],
                ["subscriptionExpired", "Subscription expired", true],
                ["paymentFailure", "Payment failure", false],
                ["accountSuspension", "Account suspension", true],
                ["accountReactivation", "Account reactivation", true],
              ].map(([key, label, def]) => (
                <label key={String(key)} className="xl-check">
                  <input
                    type="checkbox"
                    name={`rule_${key}`}
                    defaultChecked={smsRules[String(key)] !== undefined ? Boolean(smsRules[String(key)]) : Boolean(def)}
                    disabled={!canManage}
                  />
                  <span>{String(label)}</span>
                </label>
              ))}
            </div>
          </section>

          <section className="xl-panel">
            <div className="xl-panel-head">
              <h2>Admin notification preferences &amp; thresholds</h2>
            </div>
            <div className="xl-form-grid xl-form-grid--3" style={{ marginBottom: 16 }}>
              <label className="xl-field">
                <span className="xl-field-label">Low voucher alert threshold</span>
                <input
                  className="xl-input xl-tabular"
                  type="number"
                  min={1}
                  max={1000}
                  name="lowVoucherThreshold"
                  defaultValue={asNumber(notifPrefs.lowVoucherThreshold, 10)}
                  disabled={!canManage}
                />
              </label>
              <label className="xl-field">
                <span className="xl-field-label">Low SMS balance threshold (note)</span>
                <input
                  className="xl-input xl-tabular"
                  type="number"
                  min={0}
                  max={100000}
                  name="lowSmsBalanceThreshold"
                  defaultValue={asNumber(notifPrefs.lowSmsBalanceThreshold, 100)}
                  disabled={!canManage}
                />
                <span className="xl-help">Saved for reference; live balance is not exposed by Moolre send API.</span>
              </label>
              <label className="xl-field">
                <span className="xl-field-label">Expiry reminder lead time (hours)</span>
                <input
                  className="xl-input xl-tabular"
                  type="number"
                  min={1}
                  max={168}
                  name="expiryReminderHours"
                  defaultValue={asNumber(notifPrefs.expiryReminderHours, 2)}
                  disabled={!canManage}
                />
              </label>
            </div>
            <div className="xl-settings-checks xl-settings-checks--grid">
              {[
                ["paymentSuccess", "Successful payment"],
                ["paymentFailed", "Failed payment"],
                ["customerNew", "New customer"],
                ["voucherGenerated", "Vouchers generated"],
                ["voucherLow", "Vouchers running low"],
                ["routerOnline", "Router online"],
                ["routerOffline", "Router offline"],
                ["gatewayDisconnected", "Gateway disconnected"],
                ["routerConnectionFailed", "Router connection failure"],
                ["subscriptionExpiry", "Subscription expiry"],
                ["smsFailed", "SMS delivery failure"],
                ["systemErrors", "System errors"],
              ].map(([key, label]) => (
                <label key={key} className="xl-check">
                  <input
                    type="checkbox"
                    name={`notif_${key}`}
                    defaultChecked={notifPrefs[key] !== false}
                    disabled={!canManage}
                  />
                  <span>{label}</span>
                </label>
              ))}
            </div>
            {canManage && (
              <div className="xl-form-actions">
                <button type="submit" className="xl-btn xl-btn--primary" disabled={saving}>
                  <Save size={15} />
                  {saving ? "Saving…" : "Save language, SMS & alert settings"}
                </button>
              </div>
            )}
          </section>
        </form>
      ) : activeTab === "network" ? (
        <div className="xl-panel">
          <div className="xl-panel-head">
            <h2>Remote gateway readiness</h2>
            <Link className="xl-panel-link" to="/admin/routers">
              Open routers
            </Link>
          </div>
          {gateway ? (
            <div className="xl-kv-grid">
              <div>
                <div className="xl-kpi-label">Gateway status</div>
                <span className={`xl-status xl-status--${statusTone(gateway.status)}`}>
                  {gateway.status === "available" ? "Online" : "Offline"}
                </span>
              </div>
              <div>
                <div className="xl-kpi-label">Interface</div>
                <div className="xl-mono">{gateway.interfaceName || "—"}</div>
              </div>
              <div>
                <div className="xl-kpi-label">Connected peers</div>
                <div className="xl-tabular" style={{ fontWeight: 600 }}>
                  {typeof gateway.peerCount === "number" ? gateway.peerCount : "—"}
                </div>
              </div>
              <div>
                <div className="xl-kpi-label">Last heartbeat</div>
                <div>{gateway.lastAgentHeartbeatAt ? formatRelativeTime(gateway.lastAgentHeartbeatAt) : "Not reported"}</div>
              </div>
              <div>
                <div className="xl-kpi-label">Safe proxy mode</div>
                <div style={{ fontWeight: 600 }}>Kept off until router verification</div>
              </div>
              {gateway.reason && gateway.status !== "available" && (
                <div style={{ gridColumn: "1 / -1" }}>
                  <div className="xl-notice xl-notice--warn">
                    <AlertTriangle size={16} />
                    <div className="xl-notice-body">{gateway.reason}</div>
                  </div>
                </div>
              )}
            </div>
          ) : (
            <div className="xl-empty">
              <p>Gateway status could not be loaded right now.</p>
            </div>
          )}
        </div>
      ) : activeTab === "team" ? (
        <div style={{ display: "grid", gap: 16 }}>
          {canManage && (
            <form className="xl-panel" onSubmit={handleCreateStaff}>
              <div className="xl-panel-head">
                <h2>Add team member</h2>
              </div>
              <div className="xl-form-grid xl-form-grid--3">
                <label className="xl-field">
                  <span className="xl-field-label">Email address</span>
                  <input
                    className="xl-input"
                    type="email"
                    required
                    value={newEmail}
                    onChange={(event) => setNewEmail(event.target.value)}
                    placeholder="staff@example.com"
                  />
                </label>
                <label className="xl-field">
                  <span className="xl-field-label">Temporary password</span>
                  <input
                    className="xl-input"
                    type="password"
                    required
                    minLength={8}
                    value={newPassword}
                    onChange={(event) => setNewPassword(event.target.value)}
                    placeholder="Minimum 8 characters"
                  />
                </label>
                <label className="xl-field">
                  <span className="xl-field-label">Role</span>
                  <select
                    className="xl-select"
                    value={newRole}
                    onChange={(event) => {
                      const v = event.target.value;
                      if (v === "owner" || v === "administrator" || v === "support") setNewRole(v);
                    }}
                  >
                    <option value="support">Support (read-only)</option>
                    <option value="administrator">Administrator</option>
                    {isOwner && <option value="owner">Owner</option>}
                  </select>
                </label>
              </div>
              <div className="xl-form-actions">
                <button type="submit" className="xl-btn xl-btn--primary" disabled={saving}>
                  <Plus size={15} />
                  Add member
                </button>
              </div>
            </form>
          )}

          <div className="xl-panel xl-panel--flush">
            <div className="xl-panel-head" style={{ padding: "16px 20px" }}>
              <h2>Admin users</h2>
              <span className="xl-panel-meta">{staff.length} accounts</span>
            </div>
            {staff.length === 0 ? (
              <div className="xl-empty">
                <p>No team accounts returned for your permission level.</p>
              </div>
            ) : (
              <div className="xl-table-wrap">
                <table className="xl-table">
                  <thead>
                    <tr>
                      <th>Email</th>
                      <th>Role</th>
                      <th>Status</th>
                      <th>Last login</th>
                      {canManage && <th>Actions</th>}
                    </tr>
                  </thead>
                  <tbody>
                    {staff.map((member) => {
                      const id = asString(member.id ?? member._id);
                      const isSelf = asString(member.email).toLowerCase() === admin.email.toLowerCase();
                      return (
                        <tr key={id}>
                          <td>
                            {asString(member.email)}
                            {isSelf && <span className="xl-cell-sub"> (you)</span>}
                          </td>
                          <td style={{ textTransform: "capitalize" }}>{asString(member.role)}</td>
                          <td>
                            <span className={`xl-status xl-status--${member.active !== false ? "ok" : "bad"}`}>
                              {member.active !== false ? "Active" : "Disabled"}
                            </span>
                          </td>
                          <td>{formatRelativeTime(asString(member.lastLoginAt))}</td>
                          {canManage && (
                            <td>
                              <div className="xl-row-actions">
                                <button
                                  type="button"
                                  className="xl-btn xl-btn--sm"
                                  onClick={() => openEditStaff(member)}
                                >
                                  Edit
                                </button>
                                {!isSelf && (
                                  <button
                                    type="button"
                                    className="xl-btn xl-btn--sm xl-btn--danger"
                                    onClick={() => void handleDeleteStaff(member)}
                                  >
                                    Remove
                                  </button>
                                )}
                              </div>
                            </td>
                          )}
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </div>
      ) : (
        <div style={{ display: "grid", gap: 16 }}>
          <div className="xl-panel">
            <div className="xl-panel-head">
              <h2>Support information</h2>
            </div>
            <div className="xl-kv-grid">
              <div>
                <div className="xl-kpi-label">Support phone</div>
                <div>{asString(settings?.supportPhone) || "Not set"}</div>
              </div>
              <div>
                <div className="xl-kpi-label">Support hours</div>
                <div>{asString(settings?.supportHours) || "Not set"}</div>
              </div>
              <div>
                <div className="xl-kpi-label">Signed in as</div>
                <div>
                  {admin.email} ({admin.role})
                </div>
              </div>
              <div>
                <div className="xl-kpi-label">Quick tools</div>
                <div className="xl-row-actions">
                  <Link className="xl-btn xl-btn--sm" to="/admin/customer-messages">Customer messages</Link>
                  <Link className="xl-btn xl-btn--sm" to="/admin/live-monitor">Live monitor</Link>
                </div>
              </div>
            </div>
          </div>

          <div className="xl-panel xl-panel--flush">
            <div className="xl-panel-head" style={{ padding: "16px 20px" }}>
              <h2>Recent security & activity log</h2>
              <span className="xl-panel-meta">Latest {Math.min(audit.length, 40)} events</span>
            </div>
            {audit.length === 0 ? (
              <div className="xl-empty">
                <p>No activity log events available.</p>
              </div>
            ) : (
              <div className="xl-table-wrap">
                <table className="xl-table">
                  <thead>
                    <tr>
                      <th>Time</th>
                      <th>Person</th>
                      <th>Action</th>
                      <th>Item</th>
                    </tr>
                  </thead>
                  <tbody>
                    {audit.slice(0, 40).map((event, idx) => (
                      <tr key={asString(event.id, `audit-${idx}`)}>
                        <td>{formatDateTime(asString(event.createdAt))}</td>
                        <td>{asString(event.actor, "System")}</td>
                        <td>{asString(event.action).replace(/[_.-]+/g, " ")}</td>
                        <td className="xl-cell-sub">{asString(event.resourceType)} {asString(event.resourceId).slice(0, 8)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </div>
      )}

      {editingStaff && (
        <div className="xl-modal-backdrop" role="presentation" onClick={() => setEditingStaff(null)}>
          <div
            className="xl-modal"
            role="dialog"
            aria-modal="true"
            aria-labelledby="edit-staff-title"
            onClick={(event) => event.stopPropagation()}
          >
            <div className="xl-panel-head">
              <h2 id="edit-staff-title">Edit team member</h2>
              <button
                type="button"
                className="xl-btn xl-btn--ghost xl-btn--sm"
                onClick={() => setEditingStaff(null)}
                aria-label="Close"
              >
                <X size={16} />
              </button>
            </div>
            <form onSubmit={handleUpdateStaff}>
              <div className="xl-form-grid">
                <label className="xl-field xl-field--full">
                  <span className="xl-field-label">Email address</span>
                  <input
                    className="xl-input"
                    type="email"
                    required
                    value={editEmail}
                    onChange={(event) => setEditEmail(event.target.value)}
                  />
                </label>
                <label className="xl-field">
                  <span className="xl-field-label">Role</span>
                  <select
                    className="xl-select"
                    value={editRole}
                    onChange={(event) => {
                      const v = event.target.value;
                      if (v === "owner" || v === "administrator" || v === "support") setEditRole(v);
                    }}
                  >
                    <option value="support">Support (read-only)</option>
                    <option value="administrator">Administrator</option>
                    {isOwner && <option value="owner">Owner</option>}
                  </select>
                </label>
                <label className="xl-field">
                  <span className="xl-field-label">New password (optional)</span>
                  <input
                    className="xl-input"
                    type="password"
                    minLength={8}
                    value={editPassword}
                    onChange={(event) => setEditPassword(event.target.value)}
                    placeholder="Leave blank to keep"
                  />
                </label>
              </div>
              <div style={{ marginTop: 12 }}>
                <label className="xl-check">
                  <input
                    type="checkbox"
                    checked={editActive}
                    onChange={(event) => setEditActive(event.target.checked)}
                  />
                  <span className="xl-check-text">
                    <strong>Account enabled</strong>
                    <span>Uncheck to pause sign-in without deleting this account.</span>
                  </span>
                </label>
              </div>
              <div className="xl-form-actions">
                <button type="submit" className="xl-btn xl-btn--primary" disabled={saving}>
                  Save changes
                </button>
                <button type="button" className="xl-btn" onClick={() => setEditingStaff(null)}>
                  Cancel
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
}
