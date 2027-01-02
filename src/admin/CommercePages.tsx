import { useCallback, useEffect, useMemo, useState, type FormEvent } from "react";
import { Link } from "react-router-dom";
import {
  AlertTriangle,
  CheckCircle2,
  Download,
  Eye,
  Plus,
  Printer,
  QrCode,
  RefreshCw,
  Search,
  Send,
  ShieldOff,
  Ticket,
  Users,
  X,
} from "lucide-react";
import {
  blockAdminConnection,
  createAdminPackage,
  disableAdminPackage,
  disconnectAdminConnection,
  extendAdminConnection,
  generateAdminVouchers,
  getAdminConnections,
  getAdminCustomerDetail,
  getAdminCustomerUsage,
  getAdminCustomers,
  getAdminPackages,
  getAdminTransactions,
  getAdminVoucherDetail,
  getAdminVouchers,
  regenerateAdminVoucherQr,
  resendAdminCustomerCredentialsSms,
  resendAdminVoucherSms,
  revokeAdminVoucher,
  revokeAdminVoucherQr,
  updateAdminCustomer,
  updateAdminPackage,
  type AdminCustomerSmsDeliveryItem,
  type AdminCustomerUsageResponse,
  type AdminIdentity,
  type AdminPackage,
} from "../adminApi";
import {
  formatVoucherData,
  formatVoucherDuration,
  type IssuedVoucher,
  type VoucherRecord,
} from "../voucherApi";
import { VoucherCard } from "../voucher/VoucherCard";
import { downloadBulkVouchersPdf } from "../voucher/voucherPdf";
import {
  downloadCsvFile,
  formatDateTime,
  formatGhs,
  formatValiditySeconds,
  plainStatusLabel,
  statusTone,
} from "./utils";

/* =========================================================================
 * CUSTOMERS
 * ========================================================================= */
export function CustomersPage() {
  const [customers, setCustomers] = useState<Array<Record<string, unknown>>>([]);
  const [connections, setConnections] = useState<Array<Record<string, unknown>>>([]);
  const [transactions, setTransactions] = useState<Array<Record<string, unknown>>>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [search, setSearch] = useState("");
  const [filter, setFilter] = useState<"all" | "active" | "disabled">("all");
  const [selected, setSelected] = useState<Record<string, unknown> | null>(null);
  const [selectedUsage, setSelectedUsage] = useState<AdminCustomerUsageResponse | null>(null);
  const [smsDeliveryHistory, setSmsDeliveryHistory] = useState<AdminCustomerSmsDeliveryItem[]>([]);
  const [detailLoading, setDetailLoading] = useState(false);
  const [usageLoading, setUsageLoading] = useState(false);
  const [confirmResendSms, setConfirmResendSms] = useState(false);
  const [busy, setBusy] = useState(false);

  function credentialSmsLabel(status: unknown) {
    switch (String(status ?? "not_sent")) {
      case "sent":
        return "Sent";
      case "queued":
        return "Queued (retrying)";
      case "pending":
        return "Pending";
      case "failed":
        return "Failed";
      case "not_configured":
        return "SMS not configured";
      default:
        return "Not sent";
    }
  }

  function credentialSmsTone(status: unknown): "ok" | "warn" | "error" | "neutral" {
    switch (String(status ?? "not_sent")) {
      case "sent":
        return "ok";
      case "queued":
      case "pending":
      case "not_configured":
        return "warn";
      case "failed":
        return "error";
      default:
        return "neutral";
    }
  }

  function formatUsageBytes(bytes: number | null | undefined) {
    const n = Number(bytes ?? 0);
    if (!Number.isFinite(n) || n <= 0) return "0 MB";
    if (n >= 1024 ** 3) return `${(n / 1024 ** 3).toFixed(2)} GB`;
    if (n >= 1024 ** 2) return `${(n / 1024 ** 2).toFixed(1)} MB`;
    return `${Math.max(1, Math.round(n / 1024))} KB`;
  }

  useEffect(() => {
    setConfirmResendSms(false);
    if (!selected?.id) {
      setSelectedUsage(null);
      setSmsDeliveryHistory([]);
      return;
    }
    const customerId = String(selected.id);
    let cancelled = false;
    setUsageLoading(true);
    setDetailLoading(true);
    getAdminCustomerUsage(customerId)
      .then((res) => {
        if (!cancelled) setSelectedUsage(res);
      })
      .catch(() => {
        if (!cancelled) setSelectedUsage(null);
      })
      .finally(() => {
        if (!cancelled) setUsageLoading(false);
      });
    getAdminCustomerDetail(customerId)
      .then((res) => {
        if (cancelled) return;
        setSmsDeliveryHistory(Array.isArray(res.smsDeliveryHistory) ? res.smsDeliveryHistory : []);
        if (res.customer) {
          setSelected((current) =>
            current && String(current.id) === customerId ? { ...current, ...res.customer } : current,
          );
        }
      })
      .catch(() => {
        if (!cancelled) setSmsDeliveryHistory([]);
      })
      .finally(() => {
        if (!cancelled) setDetailLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [selected?.id]);

  const loadAll = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [custRes, connRes, txRes] = await Promise.allSettled([
        getAdminCustomers(),
        getAdminConnections(),
        getAdminTransactions(),
      ]);
      if (custRes.status === "fulfilled") setCustomers(custRes.value.customers);
      else throw custRes.reason;
      if (connRes.status === "fulfilled") setConnections(connRes.value.connections);
      if (txRes.status === "fulfilled") setTransactions(txRes.value.transactions);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Unable to load customers.");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return customers.filter((row) => {
      const phone = String(row.phoneNumber ?? "").toLowerCase();
      const username = String(row.username ?? "").toLowerCase();
      const name = String(row.name ?? "").toLowerCase();
      const matchQuery = !q || phone.includes(q) || username.includes(q) || name.includes(q);
      const matchFilter = filter === "all" || String(row.status) === filter;
      return matchQuery && matchFilter;
    });
  }, [customers, search, filter]);

  async function runConnectionAction(id: string, action: "disconnect" | "extend" | "block") {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      if (action === "disconnect") await disconnectAdminConnection(id);
      if (action === "extend") await extendAdminConnection(id, 24 * 60 * 60);
      if (action === "block") await blockAdminConnection(id);
      setNotice(action === "extend" ? "Customer access extended by 24 hours." : `Customer access ${action === "block" ? "blocked" : "disconnected"}.`);
      await loadAll();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Unable to update customer access.");
    } finally {
      setBusy(false);
    }
  }

  async function updateCustomerProfile(
    customerId: string,
    patch: { preferredLanguage?: "en" | "fr"; name?: string; status?: "active" | "disabled" },
  ) {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const result = await updateAdminCustomer(customerId, patch);
      const updated = result.customer;
      setCustomers((current) =>
        current.map((item) =>
          String(item.id) === customerId ? { ...item, ...updated } : item,
        ),
      );
      setSelected((current) =>
        current && String(current.id) === customerId ? { ...current, ...updated } : current,
      );
      if (patch.status === "disabled") {
        setNotice("Customer account suspended and active sessions signed out.");
      } else if (patch.status === "active") {
        setNotice("Customer account reactivated.");
      } else {
        setNotice("Customer preferences updated.");
      }
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Unable to update customer account.");
    } finally {
      setBusy(false);
    }
  }

  async function handleResendCredentialsSms(customerId: string) {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const result = await resendAdminCustomerCredentialsSms(customerId);
      setConfirmResendSms(false);
      setNotice(
        result.deliveryStatus === "sent"
          ? "Account setup SMS sent with a new temporary password."
          : `Account setup SMS queued (${credentialSmsLabel(result.deliveryStatus)}).`,
      );
      const detail = await getAdminCustomerDetail(customerId);
      setSmsDeliveryHistory(Array.isArray(detail.smsDeliveryHistory) ? detail.smsDeliveryHistory : []);
      if (detail.customer) {
        setSelected((current) =>
          current && String(current.id) === customerId ? { ...current, ...detail.customer } : current,
        );
        setCustomers((current) =>
          current.map((item) =>
            String(item.id) === customerId ? { ...item, ...detail.customer } : item,
          ),
        );
      }
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Unable to resend account setup SMS.");
    } finally {
      setBusy(false);
    }
  }

  const selectedPhone = selected ? String(selected.phoneNumber ?? "") : "";
  const selectedConnections = selectedPhone
    ? connections.filter((c) => String(c.customerPhone ?? "") === selectedPhone)
    : [];
  const selectedPayments = selectedPhone
    ? transactions.filter((t) => String(t.customerPhone ?? t.buyerPhone ?? "") === selectedPhone)
    : [];

  return (
    <>
      <div className="xl-page-head">
        <div>
          <h1>Customers</h1>
          <p>Search subscribers, check active sessions, and review payment history.</p>
        </div>
      </div>

      {error && (
        <div className="xl-notice xl-notice--error" role="alert">
          <div className="xl-notice-body"><AlertTriangle size={16} /><span>{error}</span></div>
        </div>
      )}
      {notice && (
        <div className="xl-notice xl-notice--ok" role="status">
          <div className="xl-notice-body"><CheckCircle2 size={16} /><span>{notice}</span></div>
        </div>
      )}

      <div className="xl-toolbar">
        <div className="xl-search-wrap">
          <Search size={15} className="xl-search-icon" aria-hidden="true" />
          <input
            className="xl-input xl-input--search"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Search by username, phone number, or name"
            aria-label="Search customers"
          />
        </div>
        <div className="xl-tabs" role="tablist" aria-label="Filter customers">
          {([["all", "All"], ["active", "Active"], ["disabled", "Disabled"]] as const).map(([key, label]) => (
            <button
              key={key}
              type="button"
              role="tab"
              aria-selected={filter === key}
              className={`xl-tab${filter === key ? " xl-tab--active" : ""}`}
              onClick={() => setFilter(key)}
            >
              {label}
            </button>
          ))}
        </div>
      </div>

      <section className="xl-panel xl-panel--flush">
        <div className="xl-panel-head">
          <h2>Customer directory</h2>
          <span className="xl-panel-meta">{filtered.length} {filtered.length === 1 ? "customer" : "customers"}</span>
        </div>
        {loading ? (
          <div style={{ padding: 20 }} role="status"><div className="xl-skeleton" style={{ height: 42 }} /></div>
        ) : filtered.length === 0 ? (
          <div className="xl-empty">
            <Users size={22} aria-hidden="true" />
            <strong>No customers found</strong>
            <p>{search || filter !== "all" ? "Try clearing your search or status filter." : "Customers will appear here after their first Wi-Fi purchase."}</p>
          </div>
        ) : (
          <div className="xl-table-wrap">
            <table className="xl-table">
              <thead>
                <tr>
                  <th>Customer</th>
                  <th>Language</th>
                  <th>Status</th>
                  <th className="xl-num">Orders</th>
                  <th className="xl-num">Data used</th>
                  <th className="xl-num">Total spent</th>
                  <th>Active sessions</th>
                  <th>Joined</th>
                  <th>Details</th>
                </tr>
              </thead>
              <tbody>
                {filtered.map((row) => {
                  const lang = String(row.preferredLanguage ?? "en").toLowerCase() === "fr" ? "fr" : "en";
                  const name = String(row.name ?? "").trim();
                  const uname = String(row.username ?? "").trim();
                  return (
                    <tr key={String(row.id)}>
                      <td>
                        <strong>{name || uname || String(row.phoneNumber ?? "—")}</strong>
                        {(name || uname) && (
                          <span className="xl-cell-sub xl-mono">
                            {uname ? `@${uname} · ` : ""}{String(row.phoneNumber ?? "")}
                          </span>
                        )}
                      </td>
                      <td>{lang.toUpperCase()}</td>
                      <td>
                        <span className={`xl-status xl-status--${statusTone(row.status)}`}>
                          {plainStatusLabel(row.status)}
                        </span>
                        {Boolean(row.credentialsSmsStatus && String(row.credentialsSmsStatus) !== "not_sent") && (
                          <span className="xl-cell-sub">
                            SMS: {credentialSmsLabel(row.credentialsSmsStatus)}
                          </span>
                        )}
                      </td>
                      <td className="xl-num">{String(row.purchaseCount ?? 0)}</td>
                      <td className="xl-num xl-tabular">{formatUsageBytes(Number(row.totalBytesUsed ?? 0))}</td>
                      <td className="xl-num"><strong>{formatGhs(Number(row.totalPesewas ?? 0))}</strong></td>
                      <td>
                        <span className={`xl-status xl-status--${Number(row.activeSessions ?? 0) > 0 ? "ok" : "neutral"}`}>
                          {Number(row.activeSessions ?? 0)} active
                        </span>
                      </td>
                      <td>{formatDateTime(String(row.createdAt ?? ""))}</td>
                      <td>
                        <div className="xl-row-actions">
                          <button type="button" className="xl-btn xl-btn--sm" onClick={() => setSelected(row)}>
                            View
                          </button>
                          <Link
                            className="xl-btn xl-btn--sm"
                            to={`/admin/sms?customerId=${encodeURIComponent(String(row.id))}`}
                            aria-label={`Send SMS to ${String(row.phoneNumber ?? "customer")}`}
                          >
                            <Send size={13} aria-hidden="true" />
                          </Link>
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {selected && (
        <div className="xl-modal-backdrop" role="dialog" aria-modal="true" aria-label="Customer details" onClick={() => setSelected(null)}>
          <div className="xl-modal" onClick={(e) => e.stopPropagation()} style={{ width: "min(680px, 100%)" }}>
            <div className="xl-panel-head">
              <div>
                <h2>{selectedPhone || "Customer"}</h2>
                <p>Joined {formatDateTime(String(selected.createdAt ?? ""))}</p>
              </div>
              <button type="button" className="xl-btn xl-btn--sm xl-btn--ghost" aria-label="Close" onClick={() => setSelected(null)}>
                <X size={16} />
              </button>
            </div>

            <dl className="xl-kv-grid">
              <div><dt>Status</dt><dd>{plainStatusLabel(selected.status)}</dd></div>
              <div>
                <dt>Preferred language</dt>
                <dd>
                  <select
                    className="xl-select"
                    style={{ width: "auto", minWidth: 110, marginTop: 4 }}
                    aria-label="Customer preferred language"
                    disabled={busy}
                    value={String(selected.preferredLanguage ?? "en") === "fr" ? "fr" : "en"}
                    onChange={(e) =>
                      void updateCustomerProfile(String(selected.id), {
                        preferredLanguage: e.target.value === "fr" ? "fr" : "en",
                      })
                    }
                  >
                    <option value="en">English (EN)</option>
                    <option value="fr">French (FR)</option>
                  </select>
                </dd>
              </div>
              <div><dt>Total orders</dt><dd>{String(selected.purchaseCount ?? 0)}</dd></div>
              <div><dt>Total spent</dt><dd>{formatGhs(Number(selected.totalPesewas ?? 0))}</dd></div>
              <div><dt>Active sessions</dt><dd>{String(selected.activeSessions ?? 0)}</dd></div>
              <div>
                <dt>Quick action</dt>
                <dd style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                  <Link
                    className="xl-btn xl-btn--sm"
                    to={`/admin/sms?customerId=${encodeURIComponent(String(selected.id))}`}
                    onClick={() => setSelected(null)}
                  >
                    <Send size={13} aria-hidden="true" />
                    Send SMS
                  </Link>
                  <button
                    type="button"
                    className={`xl-btn xl-btn--sm${String(selected.status) === "disabled" ? "" : " xl-btn--danger"}`}
                    disabled={busy}
                    onClick={() =>
                      void updateCustomerProfile(String(selected.id), {
                        status: String(selected.status) === "disabled" ? "active" : "disabled",
                      })
                    }
                  >
                    {String(selected.status) === "disabled" ? "Reactivate" : "Suspend"}
                  </button>
                </dd>
              </div>
            </dl>

            <div className="xl-panel xl-panel--flush">
              <div className="xl-panel-head">
                <h3>Account access & SMS credentials</h3>
                <span className={`xl-status xl-status--${credentialSmsTone(selected.credentialsSmsStatus)}`}>
                  {credentialSmsLabel(selected.credentialsSmsStatus)}
                </span>
              </div>
              <div style={{ padding: 16 }}>
                <dl className="xl-kv-grid" style={{ marginBottom: 12 }}>
                  <div>
                    <dt>Username</dt>
                    <dd className="xl-mono">{String(selected.username ?? "Not assigned")}</dd>
                  </div>
                  <div>
                    <dt>Password status</dt>
                    <dd>
                      {selected.hasPassword
                        ? selected.mustChangePassword
                          ? "Temporary (change required)"
                          : "Configured"
                        : "Not set"}
                    </dd>
                  </div>
                  <div>
                    <dt>Last setup SMS</dt>
                    <dd>
                      {selected.credentialsSmsSentAt
                        ? formatDateTime(String(selected.credentialsSmsSentAt))
                        : "Not sent"}
                    </dd>
                  </div>
                  <div>
                    <dt>Last sign-in</dt>
                    <dd>
                      {selected.lastLoginAt
                        ? formatDateTime(String(selected.lastLoginAt))
                        : "Never"}
                    </dd>
                  </div>
                </dl>

                {Boolean(selected.credentialsSmsError) && (
                  <div className="xl-notice xl-notice--warn" style={{ marginBottom: 12 }}>
                    <div className="xl-notice-body">
                      <AlertTriangle size={15} />
                      <span>{String(selected.credentialsSmsError)}</span>
                    </div>
                  </div>
                )}

                <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap", marginBottom: 12 }}>
                  {confirmResendSms ? (
                    <>
                      <span style={{ fontSize: 13 }}>
                        Issue a new temporary password and send it via SMS? Previous password and sessions will be revoked.
                      </span>
                      <button
                        type="button"
                        className="xl-btn xl-btn--sm xl-btn--primary"
                        disabled={busy}
                        onClick={() => void handleResendCredentialsSms(String(selected.id))}
                      >
                        {busy ? "Sending…" : "Confirm resend"}
                      </button>
                      <button
                        type="button"
                        className="xl-btn xl-btn--sm"
                        disabled={busy}
                        onClick={() => setConfirmResendSms(false)}
                      >
                        Cancel
                      </button>
                    </>
                  ) : (
                    <button
                      type="button"
                      className="xl-btn xl-btn--sm"
                      disabled={busy || String(selected.status) === "disabled"}
                      onClick={() => setConfirmResendSms(true)}
                    >
                      <Send size={13} aria-hidden="true" />
                      Resend account setup SMS
                    </button>
                  )}
                </div>

                {detailLoading ? (
                  <div className="xl-skeleton" style={{ height: 28 }} />
                ) : smsDeliveryHistory.length === 0 ? (
                  <p style={{ margin: 0, fontSize: 13, color: "var(--xl-muted)" }}>
                    No credential SMS delivery attempts recorded yet.
                  </p>
                ) : (
                  <div className="xl-list">
                    {smsDeliveryHistory.slice(0, 5).map((entry) => (
                      <div className="xl-list-row" key={entry.id}>
                        <div className="xl-list-main">
                          <strong>
                            {entry.purpose === "password_recovery"
                              ? "Account recovery SMS"
                              : entry.purpose === "admin_resend"
                                ? "Admin resend setup SMS"
                                : "Account setup SMS"}
                          </strong>
                          <span>
                            Attempt {entry.attempts}/{entry.maxAttempts} · {formatDateTime(String(entry.sentAt ?? entry.createdAt ?? ""))}
                            {entry.lastError ? ` · ${entry.lastError}` : ""}
                          </span>
                        </div>
                        <span className={`xl-status xl-status--${credentialSmsTone(entry.status)}`}>
                          {credentialSmsLabel(entry.status)}
                        </span>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </div>

            <div className="xl-panel xl-panel--flush">
              <div className="xl-panel-head">
                <h3>Data usage & accounting</h3>
                {selectedUsage && (
                  <span className={`xl-status xl-status--${selectedUsage.overview.accounting.status === "live" ? "ok" : selectedUsage.overview.accounting.status === "unavailable" ? "warn" : "neutral"}`}>
                    {selectedUsage.overview.accounting.status === "live"
                      ? "Live router data"
                      : selectedUsage.overview.accounting.status === "unavailable"
                        ? "Router unavailable"
                        : "Last recorded"}
                  </span>
                )}
              </div>
              {usageLoading ? (
                <div style={{ padding: 16 }}><div className="xl-skeleton" style={{ height: 32 }} /></div>
              ) : !selectedUsage ? (
                <div className="xl-empty"><p>Usage accounting is unavailable right now.</p></div>
              ) : (
                <div style={{ padding: 16 }}>
                  <dl className="xl-kv-grid" style={{ marginBottom: selectedUsage.discrepancies.length > 0 ? 12 : 0 }}>
                    <div><dt>Download</dt><dd className="xl-tabular">{formatUsageBytes(selectedUsage.overview.totals.downloadBytes)}</dd></div>
                    <div><dt>Upload</dt><dd className="xl-tabular">{formatUsageBytes(selectedUsage.overview.totals.uploadBytes)}</dd></div>
                    <div><dt>Total used</dt><dd className="xl-tabular"><strong>{formatUsageBytes(selectedUsage.overview.totals.totalBytes)}</strong></dd></div>
                    <div><dt>Allowance</dt><dd className="xl-tabular">{selectedUsage.overview.totals.dataLimitBytes ? formatUsageBytes(selectedUsage.overview.totals.dataLimitBytes) : "Unlimited"}</dd></div>
                    <div><dt>Remaining</dt><dd className="xl-tabular">{selectedUsage.overview.totals.remainingBytes !== null ? formatUsageBytes(selectedUsage.overview.totals.remainingBytes) : "—"}</dd></div>
                    <div><dt>Last sync</dt><dd>{selectedUsage.overview.accounting.lastSyncAt ? formatDateTime(selectedUsage.overview.accounting.lastSyncAt) : "Not yet synced"}</dd></div>
                  </dl>
                  {selectedUsage.discrepancies.length > 0 && (
                    <div className="xl-notice xl-notice--warn" style={{ marginTop: 8 }}>
                      <div className="xl-notice-body">
                        <AlertTriangle size={15} />
                        <span>{selectedUsage.discrepancies.length} session counter reset(s) flagged for review.</span>
                      </div>
                    </div>
                  )}
                </div>
              )}
            </div>

            <div className="xl-panel xl-panel--flush">
              <div className="xl-panel-head"><h3>Access & sessions</h3></div>
              {selectedConnections.length === 0 ? (
                <div className="xl-empty"><p>No hotspot sessions recorded for this customer.</p></div>
              ) : (
                <div className="xl-list">
                  {selectedConnections.map((conn) => (
                    <div className="xl-list-row" key={String(conn.id)}>
                      <div className="xl-list-main">
                        <strong>{String(conn.packageName ?? "Hotspot access")}</strong>
                        <span>
                          {plainStatusLabel(conn.status)} · Expires {formatDateTime(String(conn.expiresAt ?? ""))}
                        </span>
                      </div>
                      <div className="xl-row-actions">
                        <button type="button" className="xl-btn xl-btn--sm" disabled={busy} onClick={() => void runConnectionAction(String(conn.id), "extend")}>+24h</button>
                        <button type="button" className="xl-btn xl-btn--sm" disabled={busy} onClick={() => void runConnectionAction(String(conn.id), "disconnect")}>Disconnect</button>
                        <button type="button" className="xl-btn xl-btn--sm xl-btn--danger" disabled={busy} onClick={() => void runConnectionAction(String(conn.id), "block")}>Block</button>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>

            <div className="xl-panel xl-panel--flush">
              <div className="xl-panel-head"><h3>Payment history</h3></div>
              {selectedPayments.length === 0 ? (
                <div className="xl-empty"><p>No payments found for this customer.</p></div>
              ) : (
                <div className="xl-list">
                  {selectedPayments.slice(0, 10).map((tx) => (
                    <div className="xl-list-row" key={String(tx.id ?? tx.reference)}>
                      <div className="xl-list-main">
                        <strong>{String(tx.packageName ?? "Package")}</strong>
                        <span className="xl-mono">{String(tx.reference ?? "")} · {formatDateTime(String(tx.createdAt ?? ""))}</span>
                      </div>
                      <div className="xl-list-side">
                        <strong className="xl-tabular">{formatGhs(Number(tx.amountPesewas ?? 0))}</strong>
                        <span className={`xl-status xl-status--${statusTone(tx.status)}`}>{plainStatusLabel(tx.status)}</span>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>
        </div>
      )}
    </>
  );
}

/* =========================================================================
 * PACKAGES
 * ========================================================================= */
export function PackagesPage({ admin }: { admin: AdminIdentity }) {
  const canEdit = admin.role !== "support";
  const [packages, setPackages] = useState<AdminPackage[]>([]);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [formOpen, setFormOpen] = useState(false);
  const [editing, setEditing] = useState<AdminPackage | null>(null);

  // Live form state for preview
  const [name, setName] = useState("");
  const [priceGhs, setPriceGhs] = useState("");
  const [durationAmount, setDurationAmount] = useState("24");
  const [durationUnit, setDurationUnit] = useState<"hours" | "days" | "weeks">("hours");
  const [description, setDescription] = useState("");
  const [benefitsText, setBenefitsText] = useState("");
  const [enabled, setEnabled] = useState(true);
  const [downloadKbps, setDownloadKbps] = useState("");
  const [uploadKbps, setUploadKbps] = useState("");
  const [deviceLimit, setDeviceLimit] = useState("");
  const [dataLimitGb, setDataLimitGb] = useState("");
  const [sessionPolicy, setSessionPolicy] = useState<"single" | "multiple">("single");

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      setPackages(await getAdminPackages());
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Unable to load packages.");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  function openCreate() {
    setEditing(null);
    setName("");
    setPriceGhs("");
    setDurationAmount("24");
    setDurationUnit("hours");
    setDescription("");
    setBenefitsText("");
    setEnabled(true);
    setDownloadKbps("");
    setUploadKbps("");
    setDeviceLimit("1");
    setDataLimitGb("");
    setSessionPolicy("single");
    setError(null);
    setFormOpen(true);
  }

  function openEdit(pkg: AdminPackage) {
    setEditing(pkg);
    setName(pkg.name);
    setPriceGhs((pkg.pricePesewas / 100).toFixed(2));
    if (pkg.durationSeconds % (7 * 86400) === 0) {
      setDurationAmount(String(pkg.durationSeconds / (7 * 86400)));
      setDurationUnit("weeks");
    } else if (pkg.durationSeconds % 86400 === 0) {
      setDurationAmount(String(pkg.durationSeconds / 86400));
      setDurationUnit("days");
    } else {
      setDurationAmount(String(pkg.durationSeconds / 3600));
      setDurationUnit("hours");
    }
    setDescription(pkg.description ?? "");
    setBenefitsText((pkg.benefits ?? []).join("\n"));
    setEnabled(pkg.enabled);
    setDownloadKbps(pkg.speedLimits?.downloadKbps ? String(pkg.speedLimits.downloadKbps) : "");
    setUploadKbps(pkg.speedLimits?.uploadKbps ? String(pkg.speedLimits.uploadKbps) : "");
    setDeviceLimit(pkg.deviceLimit ? String(pkg.deviceLimit) : "");
    setDataLimitGb(pkg.dataLimitBytes ? String(Number((pkg.dataLimitBytes / (1024 ** 3)).toFixed(2))) : "");
    setSessionPolicy(pkg.sessionPolicy === "multiple" ? "multiple" : "single");
    setError(null);
    setFormOpen(true);
  }

  const multiplier = durationUnit === "weeks" ? 7 * 86400 : durationUnit === "days" ? 86400 : 3600;
  const previewSeconds = Math.round(Number(durationAmount || 0) * multiplier);
  const previewPesewas = Math.round(Number(priceGhs || 0) * 100);
  const previewBenefits = benefitsText.split("\n").map((s) => s.trim()).filter(Boolean);

  async function handleSave(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!name.trim() || !Number.isFinite(previewPesewas) || previewPesewas <= 0 || !Number.isFinite(previewSeconds) || previewSeconds <= 0) {
      setError("Enter a package name, a positive price in GH₵, and a valid duration.");
      return;
    }
    const payload = {
      name: name.trim(),
      description: description.trim(),
      pricePesewas: previewPesewas,
      currency: "GHS" as const,
      durationSeconds: previewSeconds,
      enabled,
      benefits: previewBenefits,
      speedLimits: {
        uploadKbps: uploadKbps.trim() ? Math.round(Number(uploadKbps)) : null,
        downloadKbps: downloadKbps.trim() ? Math.round(Number(downloadKbps)) : null,
      },
      deviceLimit: deviceLimit.trim() ? Math.round(Number(deviceLimit)) : null,
      dataLimitBytes: dataLimitGb.trim() && Number(dataLimitGb) > 0
        ? Math.round(Number(dataLimitGb) * (1024 ** 3))
        : null,
      sessionPolicy,
    };
    setSaving(true);
    setError(null);
    setNotice(null);
    try {
      if (editing) await updateAdminPackage(editing.id, payload);
      else await createAdminPackage(payload);
      setNotice(editing ? "Package updated." : "Package created.");
      setFormOpen(false);
      await load();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Unable to save package.");
    } finally {
      setSaving(false);
    }
  }

  async function toggleEnabled(pkg: AdminPackage) {
    setError(null);
    try {
      await updateAdminPackage(pkg.id, {
        name: pkg.name,
        description: pkg.description ?? "",
        pricePesewas: pkg.pricePesewas,
        currency: "GHS",
        durationSeconds: pkg.durationSeconds,
        enabled: !pkg.enabled,
        benefits: pkg.benefits ?? [],
        speedLimits: pkg.speedLimits,
        deviceLimit: pkg.deviceLimit ?? null,
        sessionPolicy: pkg.sessionPolicy ?? "single",
      });
      setNotice(`${pkg.name} ${pkg.enabled ? "hidden from" : "shown on"} the login page.`);
      await load();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Unable to update package.");
    }
  }

  async function handleDelete(pkg: AdminPackage) {
    if (!window.confirm(`Disable ${pkg.name}? Past payment records will be kept.`)) return;
    setError(null);
    try {
      await disableAdminPackage(pkg.id);
      setNotice(`${pkg.name} disabled.`);
      await load();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Unable to disable package.");
    }
  }

  return (
    <>
      <div className="xl-page-head">
        <div>
          <h1>Packages</h1>
          <p>Create and price the Wi-Fi plans customers see on your login page.</p>
        </div>
        {canEdit && (
          <button type="button" className="xl-btn xl-btn--primary" onClick={openCreate}>
            <Plus size={15} aria-hidden="true" />
            Add package
          </button>
        )}
      </div>

      {error && <div className="xl-notice xl-notice--error" role="alert"><div className="xl-notice-body"><AlertTriangle size={16} /><span>{error}</span></div></div>}
      {notice && <div className="xl-notice xl-notice--ok" role="status"><div className="xl-notice-body"><CheckCircle2 size={16} /><span>{notice}</span></div></div>}

      {formOpen && (
        <div className="xl-grid-2">
          <form className="xl-panel" onSubmit={handleSave}>
            <div className="xl-panel-head">
              <h2>{editing ? "Edit package" : "New package"}</h2>
            </div>
            <div className="xl-form-grid">
              <div className="xl-field">
                <label htmlFor="xl-pkg-name">Package name *</label>
                <input id="xl-pkg-name" className="xl-input" value={name} onChange={(e) => setName(e.target.value)} placeholder="e.g. Daily Pass" required maxLength={80} />
              </div>
              <div className="xl-field">
                <label htmlFor="xl-pkg-price">Price (GH₵) *</label>
                <input id="xl-pkg-price" className="xl-input xl-tabular" type="number" min="0.01" step="0.01" value={priceGhs} onChange={(e) => setPriceGhs(e.target.value)} placeholder="5.00" required />
              </div>
              <div className="xl-field">
                <label htmlFor="xl-pkg-dur">Duration *</label>
                <input id="xl-pkg-dur" className="xl-input xl-tabular" type="number" min="0.5" step="any" value={durationAmount} onChange={(e) => setDurationAmount(e.target.value)} required />
              </div>
              <div className="xl-field">
                <label htmlFor="xl-pkg-unit">Unit</label>
                <select id="xl-pkg-unit" className="xl-select" value={durationUnit} onChange={(e) => setDurationUnit(e.target.value as "hours" | "days" | "weeks")}>
                  <option value="hours">Hours</option>
                  <option value="days">Days</option>
                  <option value="weeks">Weeks</option>
                </select>
              </div>
              <div className="xl-field xl-field--full">
                <label htmlFor="xl-pkg-desc">Short description</label>
                <input id="xl-pkg-desc" className="xl-input" value={description} onChange={(e) => setDescription(e.target.value)} placeholder="Fast Wi-Fi for browsing, video, and calls." maxLength={500} />
              </div>
              <div className="xl-field xl-field--full">
                <label htmlFor="xl-pkg-benefits">Benefits (one per line)</label>
                <textarea id="xl-pkg-benefits" className="xl-textarea" value={benefitsText} onChange={(e) => setBenefitsText(e.target.value)} placeholder={"Instant activation\nWorks on phone or laptop"} />
              </div>
              <label className="xl-check xl-field--full">
                <input type="checkbox" checked={enabled} onChange={(e) => setEnabled(e.target.checked)} />
                <span className="xl-check-text">
                  <strong>Show on customer login page</strong>
                  <span>Uncheck to pause sales without losing history.</span>
                </span>
              </label>
            </div>

            <details className="xl-details">
              <summary>Advanced speed & device limits</summary>
              <div className="xl-details-body">
                <div className="xl-form-grid">
                  <div className="xl-field">
                    <label htmlFor="xl-pkg-down">Download speed limit (Kbps)</label>
                    <input id="xl-pkg-down" className="xl-input xl-tabular" type="number" min="1" value={downloadKbps} onChange={(e) => setDownloadKbps(e.target.value)} placeholder="Leave blank for unlimited" />
                  </div>
                  <div className="xl-field">
                    <label htmlFor="xl-pkg-up">Upload speed limit (Kbps)</label>
                    <input id="xl-pkg-up" className="xl-input xl-tabular" type="number" min="1" value={uploadKbps} onChange={(e) => setUploadKbps(e.target.value)} placeholder="Leave blank for unlimited" />
                  </div>
                  <div className="xl-field">
                    <label htmlFor="xl-pkg-dev">Device limit</label>
                    <input id="xl-pkg-dev" className="xl-input xl-tabular" type="number" min="1" value={deviceLimit} onChange={(e) => setDeviceLimit(e.target.value)} placeholder="1" />
                  </div>
                  <div className="xl-field">
                    <label htmlFor="xl-pkg-data">Data allowance (GB)</label>
                    <input id="xl-pkg-data" className="xl-input xl-tabular" type="number" min="0.1" step="0.1" value={dataLimitGb} onChange={(e) => setDataLimitGb(e.target.value)} placeholder="Leave blank for unlimited" />
                  </div>
                  <div className="xl-field">
                    <label htmlFor="xl-pkg-sess">Session policy</label>
                    <select id="xl-pkg-sess" className="xl-select" value={sessionPolicy} onChange={(e) => setSessionPolicy(e.target.value === "multiple" ? "multiple" : "single")}>
                      <option value="single">Single device at a time</option>
                      <option value="multiple">Multiple devices</option>
                    </select>
                  </div>
                </div>
                <p className="xl-help">Optional data allowance is enforced in customer usage dashboards and MikroTik accounting reconciliation.</p>
              </div>
            </details>

            <div className="xl-form-actions">
              <button type="submit" className="xl-btn xl-btn--primary" disabled={saving}>
                {saving ? "Saving…" : editing ? "Save changes" : "Create package"}
              </button>
              <button type="button" className="xl-btn" onClick={() => setFormOpen(false)}>Cancel</button>
            </div>
          </form>

          <aside className="xl-panel">
            <div className="xl-panel-head">
              <h2>Customer preview</h2>
              <span className="xl-panel-meta">{enabled ? "Visible" : "Hidden"}</span>
            </div>
            <div className="xl-pkg-preview">
              <strong style={{ fontSize: 18 }}>{name.trim() || "Package name"}</strong>
              <span className="xl-pkg-preview-price">{formatGhs(previewPesewas > 0 ? previewPesewas : 0)}</span>
              <span style={{ fontSize: 13, color: "var(--xl-muted)" }}>
                Valid for {previewSeconds > 0 ? formatValiditySeconds(previewSeconds) : "—"}
              </span>
              {description.trim() && <p style={{ margin: 0, fontSize: 13 }}>{description.trim()}</p>}
              {previewBenefits.length > 0 && (
                <ul>
                  {previewBenefits.map((b, i) => <li key={i}>{b}</li>)}
                </ul>
              )}
            </div>
          </aside>
        </div>
      )}

      <section className="xl-panel xl-panel--flush">
        <div className="xl-panel-head">
          <h2>All packages</h2>
          <span className="xl-panel-meta">{packages.length} total</span>
        </div>
        {loading ? (
          <div style={{ padding: 20 }} role="status"><div className="xl-skeleton" style={{ height: 42 }} /></div>
        ) : packages.length === 0 ? (
          <div className="xl-empty">
            <strong>No packages created yet</strong>
            <p>Add your first Wi-Fi plan so customers can buy access on the login page.</p>
            {canEdit && <button type="button" className="xl-btn xl-btn--primary xl-btn--sm" onClick={openCreate}>Add package</button>}
          </div>
        ) : (
          <div className="xl-table-wrap">
            <table className="xl-table">
              <thead>
                <tr>
                  <th>Package</th>
                  <th className="xl-num">Price</th>
                  <th>Validity</th>
                  <th>Status</th>
                  {canEdit && <th>Actions</th>}
                </tr>
              </thead>
              <tbody>
                {packages.map((pkg) => (
                  <tr key={pkg.id}>
                    <td>
                      <strong>{pkg.name}</strong>
                      {pkg.description && <span className="xl-cell-sub">{pkg.description}</span>}
                    </td>
                    <td className="xl-num"><strong>{formatGhs(pkg.pricePesewas)}</strong></td>
                    <td>{formatValiditySeconds(pkg.durationSeconds)}</td>
                    <td>
                      <span className={`xl-status xl-status--${pkg.enabled ? "ok" : "neutral"}`}>
                        {pkg.enabled ? "Enabled" : "Disabled"}
                      </span>
                    </td>
                    {canEdit && (
                      <td>
                        <div className="xl-row-actions">
                          <button type="button" className="xl-btn xl-btn--sm" onClick={() => openEdit(pkg)}>Edit</button>
                          <button type="button" className="xl-btn xl-btn--sm" onClick={() => void toggleEnabled(pkg)}>
                            {pkg.enabled ? "Disable" : "Enable"}
                          </button>
                          {pkg.enabled && (
                            <button type="button" className="xl-btn xl-btn--sm xl-btn--danger" onClick={() => void handleDelete(pkg)}>
                              Delete
                            </button>
                          )}
                        </div>
                      </td>
                    )}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </>
  );
}

/* =========================================================================
 * VOUCHERS
 * ========================================================================= */
type TicketCodeFormat = "alphanumeric" | "numeric" | "letters" | "hex";
type TicketFormatPreset = "default" | "pin6" | "numeric8" | "vipLetters" | "compact6" | "custom";

interface TicketFormatConfig {
  preset: TicketFormatPreset;
  codePrefix: string;
  codeFormat: TicketCodeFormat;
  codeLength: number;
  codeSeparator: "-" | "";
  passwordFormat: TicketCodeFormat;
  passwordLength: number;
}

const TICKET_FORMAT_STORAGE_KEY = "xlink-admin-ticket-format";

const DEFAULT_TICKET_FORMAT: TicketFormatConfig = {
  preset: "default",
  codePrefix: "XL",
  codeFormat: "alphanumeric",
  codeLength: 8,
  codeSeparator: "-",
  passwordFormat: "alphanumeric",
  passwordLength: 8,
};

const TICKET_FORMAT_PRESETS: Record<Exclude<TicketFormatPreset, "custom">, Omit<TicketFormatConfig, "preset">> = {
  default: { codePrefix: "XL", codeFormat: "alphanumeric", codeLength: 8, codeSeparator: "-", passwordFormat: "alphanumeric", passwordLength: 8 },
  pin6: { codePrefix: "", codeFormat: "numeric", codeLength: 6, codeSeparator: "", passwordFormat: "numeric", passwordLength: 6 },
  numeric8: { codePrefix: "XL", codeFormat: "numeric", codeLength: 8, codeSeparator: "-", passwordFormat: "numeric", passwordLength: 6 },
  vipLetters: { codePrefix: "VIP", codeFormat: "letters", codeLength: 6, codeSeparator: "-", passwordFormat: "alphanumeric", passwordLength: 8 },
  compact6: { codePrefix: "", codeFormat: "alphanumeric", codeLength: 6, codeSeparator: "", passwordFormat: "alphanumeric", passwordLength: 6 },
};

const SAMPLE_BODIES: Record<TicketCodeFormat, string> = {
  alphanumeric: "4K8M9P2R7N3W5T6Y",
  numeric: "5829147036284915",
  letters: "KMPWTRNZBHGQDFSV",
  hex: "4A9C2E7F0B3D8156",
};

function loadSavedTicketFormat(): TicketFormatConfig {
  try {
    const raw = window.localStorage.getItem(TICKET_FORMAT_STORAGE_KEY);
    if (!raw) return DEFAULT_TICKET_FORMAT;
    const parsed = JSON.parse(raw) as Partial<TicketFormatConfig>;
    const validFormats = new Set<TicketCodeFormat>(["alphanumeric", "numeric", "letters", "hex"]);
    return {
      preset: parsed.preset && (parsed.preset === "custom" || parsed.preset in TICKET_FORMAT_PRESETS) ? parsed.preset : "default",
      codePrefix: String(parsed.codePrefix ?? "XL").toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 8),
      codeFormat: parsed.codeFormat && validFormats.has(parsed.codeFormat) ? parsed.codeFormat : "alphanumeric",
      codeLength: Math.min(16, Math.max(4, Number(parsed.codeLength) || 8)),
      codeSeparator: parsed.codeSeparator === "" ? "" : "-",
      passwordFormat: parsed.passwordFormat && validFormats.has(parsed.passwordFormat) ? parsed.passwordFormat : "alphanumeric",
      passwordLength: Math.min(16, Math.max(4, Number(parsed.passwordLength) || 8)),
    };
  } catch {
    return DEFAULT_TICKET_FORMAT;
  }
}

function formatSampleTicket(prefix: string, format: TicketCodeFormat, length: number, separator: "-" | ""): string {
  const safeLen = Math.min(16, Math.max(4, Number(length) || 8));
  const body = SAMPLE_BODIES[format].slice(0, safeLen);
  if (!separator) return `${prefix}${body}`;
  const chunks: string[] = [];
  for (let i = 0; i < body.length; i += 4) {
    chunks.push(body.slice(i, i + 4));
  }
  return prefix ? `${prefix}-${chunks.join("-")}` : chunks.join("-");
}

export function VouchersPage() {
  const [vouchers, setVouchers] = useState<VoucherRecord[]>([]);
  const [packages, setPackages] = useState<AdminPackage[]>([]);
  const [generated, setGenerated] = useState<IssuedVoucher[]>([]);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [search, setSearch] = useState("");
  const [statusFilter, setStatusFilter] = useState("all");
  const [packageFilter, setPackageFilter] = useState("all");
  const [ticketFormat, setTicketFormat] = useState<TicketFormatConfig>(() => loadSavedTicketFormat());

  const [detail, setDetail] = useState<VoucherRecord | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [regenCard, setRegenCard] = useState<IssuedVoucher | null>(null);
  const [smsPhone, setSmsPhone] = useState("");

  useEffect(() => {
    try {
      window.localStorage.setItem(TICKET_FORMAT_STORAGE_KEY, JSON.stringify(ticketFormat));
    } catch {
      // Ignore storage failures
    }
  }, [ticketFormat]);

  function applyPreset(preset: TicketFormatPreset) {
    if (preset === "custom") {
      setTicketFormat((curr) => ({ ...curr, preset: "custom" }));
      return;
    }
    setTicketFormat({ preset, ...TICKET_FORMAT_PRESETS[preset] });
  }

  const loadAll = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [vRes, pRes] = await Promise.all([getAdminVouchers(), getAdminPackages()]);
      setVouchers(vRes.vouchers);
      setPackages(pRes);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Unable to load vouchers.");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  async function handleGenerate(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const values = new FormData(form);
    const expiresRaw = String(values.get("expiresAt") ?? "");
    const usageLimitRaw = Number(values.get("usageLimit") || 1);
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const result = await generateAdminVouchers({
        packageId: String(values.get("packageId")),
        quantity: Number(values.get("quantity")),
        usageLimit: Number.isFinite(usageLimitRaw) && usageLimitRaw >= 1 ? Math.floor(usageLimitRaw) : 1,
        expiresAt: expiresRaw ? new Date(`${expiresRaw}T23:59:59.999Z`).toISOString() : null,
        codePrefix: ticketFormat.codePrefix,
        codeFormat: ticketFormat.codeFormat,
        codeLength: ticketFormat.codeLength,
        codeSeparator: ticketFormat.codeSeparator,
        passwordFormat: ticketFormat.passwordFormat,
        passwordLength: ticketFormat.passwordLength,
      });
      setGenerated(result.vouchers);
      setNotice(
        `${result.vouchers.length} unique voucher ${result.vouchers.length === 1 ? "code" : "codes"} generated with signed QR login codes.`,
      );
      form.reset();
      await loadAll();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Unable to generate vouchers.");
    } finally {
      setBusy(false);
    }
  }

  async function openDetail(id: string) {
    setDetailLoading(true);
    setRegenCard(null);
    setSmsPhone("");
    setError(null);
    try {
      const res = await getAdminVoucherDetail(id);
      setDetail(res.voucher);
      setSmsPhone(res.voucher.customerPhone || "");
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Unable to load voucher details.");
    } finally {
      setDetailLoading(false);
    }
  }

  async function handleRevoke(id: string) {
    if (!window.confirm("Revoke this voucher and its QR login code? It will no longer authenticate.")) return;
    setBusy(true);
    setError(null);
    try {
      const res = await revokeAdminVoucher(id);
      setNotice("Voucher revoked.");
      if (detail && detail.id === id) setDetail(res.voucher);
      await loadAll();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Unable to revoke voucher.");
    } finally {
      setBusy(false);
    }
  }

  async function handleRegenerateQr(target: VoucherRecord) {
    setBusy(true);
    setError(null);
    try {
      const res = await regenerateAdminVoucherQr(target.id);
      setDetail(res.voucher);
      setRegenCard({
        id: res.voucher.id,
        voucherCode: res.voucher.voucherCode || "—",
        username: res.voucher.username || "—",
        packageName: res.voucher.packageName || "Wi-Fi Package",
        dataLimitBytes: res.voucher.dataLimitBytes ?? null,
        durationSeconds: res.voucher.durationSeconds ?? null,
        pricePesewas: res.voucher.pricePesewas,
        currency: res.voucher.currency || "GHS",
        expiresAt: res.voucher.expiresAt ?? null,
        qrAvailable: true,
        qrExpiresAt: res.qrExpiresAt,
        qrLoginUrl: res.qrLoginUrl,
        qrDataUrl: res.qrDataUrl,
      });
      setNotice("New signed QR code generated. The previous QR code is now invalidated.");
      await loadAll();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Unable to regenerate QR code.");
    } finally {
      setBusy(false);
    }
  }

  async function handleRevokeQr(id: string) {
    if (!window.confirm("Revoke the active QR login token for this voucher?")) return;
    setBusy(true);
    setError(null);
    try {
      const res = await revokeAdminVoucherQr(id);
      setDetail(res.voucher);
      setRegenCard(null);
      setNotice("QR login code revoked.");
      await loadAll();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Unable to revoke QR code.");
    } finally {
      setBusy(false);
    }
  }

  async function handleResendSms(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!detail) return;
    setBusy(true);
    setError(null);
    try {
      const res = await resendAdminVoucherSms(detail.id, smsPhone.trim());
      setNotice(
        res.sent
          ? `Voucher information sent via SMS to ${res.recipientPhone}.`
          : `SMS status: ${res.status} (${res.recipientPhone}).`,
      );
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Unable to send voucher SMS.");
    } finally {
      setBusy(false);
    }
  }

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return vouchers.filter((v) => {
      const matchSearch =
        !q ||
        String(v.voucherCode ?? "").toLowerCase().includes(q) ||
        String(v.username ?? "").toLowerCase().includes(q) ||
        String(v.packageName ?? "").toLowerCase().includes(q) ||
        String(v.customerPhone ?? "").toLowerCase().includes(q) ||
        String(v.customerName ?? "").toLowerCase().includes(q) ||
        String(v.id ?? "").toLowerCase().includes(q);
      const matchStatus = statusFilter === "all" || String(v.status) === statusFilter;
      const matchPkg = packageFilter === "all" || String(v.packageId) === packageFilter;
      return matchSearch && matchStatus && matchPkg;
    });
  }, [vouchers, search, statusFilter, packageFilter]);

  const enabledPackages = packages.filter((p) => p.enabled);

  return (
    <>
      <div className="xl-page-head xl-no-print">
        <div>
          <h1>Vouchers &amp; QR Codes</h1>
          <p>
            Generate single or bulk vouchers with signed single-use QR login codes, track redemptions, and revoke or rotate access tokens.
          </p>
        </div>
      </div>

      {error && (
        <div className="xl-notice xl-notice--error xl-no-print" role="alert">
          <div className="xl-notice-body"><AlertTriangle size={16} /><span>{error}</span></div>
        </div>
      )}
      {notice && (
        <div className="xl-notice xl-notice--ok xl-no-print" role="status">
          <div className="xl-notice-body"><CheckCircle2 size={16} /><span>{notice}</span></div>
        </div>
      )}

      <form className="xl-panel xl-no-print" onSubmit={handleGenerate}>
        <div className="xl-panel-head">
          <h2>Generate vouchers</h2>
          <span className="xl-panel-meta">Up to 100 per batch · includes QR login codes</span>
        </div>
        <div className="xl-form-grid--4">
          <div className="xl-field">
            <label htmlFor="xl-v-pkg">Package *</label>
            <select id="xl-v-pkg" name="packageId" className="xl-select" required disabled={enabledPackages.length === 0}>
              {enabledPackages.length === 0 ? (
                <option value="">Create an enabled package first</option>
              ) : (
                enabledPackages.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name} · {formatGhs(p.pricePesewas)}
                  </option>
                ))
              )}
            </select>
          </div>
          <div className="xl-field">
            <label htmlFor="xl-v-qty">Quantity *</label>
            <input id="xl-v-qty" name="quantity" className="xl-input xl-tabular" type="number" min="1" max="100" defaultValue="1" required />
          </div>
          <div className="xl-field">
            <label htmlFor="xl-v-limit">Usage limit</label>
            <input id="xl-v-limit" name="usageLimit" className="xl-input xl-tabular" type="number" min="1" max="50" defaultValue="1" required />
          </div>
          <div className="xl-field">
            <label htmlFor="xl-v-exp">Expiry date (optional)</label>
            <input id="xl-v-exp" name="expiresAt" className="xl-input" type="date" />
          </div>
        </div>

        <div className="xl-ticket-format-box">
          <div className="xl-ticket-format-head">
            <h3>Ticket format &amp; length</h3>
            <span className="xl-panel-meta">Customize username and password style for this batch</span>
          </div>
          <div className="xl-form-grid--4">
            <div className="xl-field">
              <label htmlFor="xl-v-preset">Preset</label>
              <select
                id="xl-v-preset"
                className="xl-select"
                value={ticketFormat.preset}
                onChange={(e) => applyPreset(e.target.value as TicketFormatPreset)}
              >
                <option value="default">Default (XL-XXXX-XXXX)</option>
                <option value="pin6">Short PIN (6 digits)</option>
                <option value="numeric8">Numeric (XL-8 digits)</option>
                <option value="vipLetters">VIP Letters (VIP-6 letters)</option>
                <option value="compact6">Compact (6 chars)</option>
                <option value="custom">Custom</option>
              </select>
            </div>
            <div className="xl-field">
              <label htmlFor="xl-v-prefix">Prefix (optional)</label>
              <input
                id="xl-v-prefix"
                className="xl-input xl-mono"
                type="text"
                maxLength={8}
                placeholder="e.g. XL or VIP"
                value={ticketFormat.codePrefix}
                onChange={(e) =>
                  setTicketFormat((curr) => ({
                    ...curr,
                    preset: "custom",
                    codePrefix: e.target.value.toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 8),
                  }))
                }
              />
            </div>
            <div className="xl-field">
              <label htmlFor="xl-v-format">Username format</label>
              <select
                id="xl-v-format"
                className="xl-select"
                value={ticketFormat.codeFormat}
                onChange={(e) =>
                  setTicketFormat((curr) => ({
                    ...curr,
                    preset: "custom",
                    codeFormat: e.target.value as TicketCodeFormat,
                  }))
                }
              >
                <option value="alphanumeric">Letters &amp; numbers</option>
                <option value="numeric">Numbers only</option>
                <option value="letters">Letters only</option>
                <option value="hex">Hex (0–9, A–F)</option>
              </select>
            </div>
            <div className="xl-field">
              <label htmlFor="xl-v-len">Username length (4–16)</label>
              <input
                id="xl-v-len"
                className="xl-input xl-tabular"
                type="number"
                min={4}
                max={16}
                value={ticketFormat.codeLength}
                onChange={(e) =>
                  setTicketFormat((curr) => ({
                    ...curr,
                    preset: "custom",
                    codeLength: Math.min(16, Math.max(4, Math.floor(Number(e.target.value) || 4))),
                  }))
                }
              />
            </div>
            <div className="xl-field">
              <label htmlFor="xl-v-sep">Separator</label>
              <select
                id="xl-v-sep"
                className="xl-select"
                value={ticketFormat.codeSeparator}
                onChange={(e) =>
                  setTicketFormat((curr) => ({
                    ...curr,
                    preset: "custom",
                    codeSeparator: e.target.value === "" ? "" : "-",
                  }))
                }
              >
                <option value="-">Hyphens (-)</option>
                <option value="">None</option>
              </select>
            </div>
            <div className="xl-field">
              <label htmlFor="xl-v-pwfmt">Password format</label>
              <select
                id="xl-v-pwfmt"
                className="xl-select"
                value={ticketFormat.passwordFormat}
                onChange={(e) =>
                  setTicketFormat((curr) => ({
                    ...curr,
                    preset: "custom",
                    passwordFormat: e.target.value as TicketCodeFormat,
                  }))
                }
              >
                <option value="alphanumeric">Letters &amp; numbers</option>
                <option value="numeric">Numbers only</option>
                <option value="letters">Letters only</option>
                <option value="hex">Hex (0–9, A–F)</option>
              </select>
            </div>
            <div className="xl-field">
              <label htmlFor="xl-v-pwlen">Password length (4–16)</label>
              <input
                id="xl-v-pwlen"
                className="xl-input xl-tabular"
                type="number"
                min={4}
                max={16}
                value={ticketFormat.passwordLength}
                onChange={(e) =>
                  setTicketFormat((curr) => ({
                    ...curr,
                    preset: "custom",
                    passwordLength: Math.min(16, Math.max(4, Math.floor(Number(e.target.value) || 4))),
                  }))
                }
              />
            </div>
          </div>
          <div className="xl-ticket-preview" aria-live="polite">
            <span>
              Sample username:{" "}
              <strong>
                {formatSampleTicket(
                  ticketFormat.codePrefix,
                  ticketFormat.codeFormat,
                  ticketFormat.codeLength,
                  ticketFormat.codeSeparator,
                )}
              </strong>
            </span>
            <span>
              Sample password:{" "}
              <strong>
                {SAMPLE_BODIES[ticketFormat.passwordFormat].slice(0, ticketFormat.passwordLength)}
              </strong>
            </span>
          </div>
        </div>

        <div className="xl-form-actions">
          <button type="submit" className="xl-btn xl-btn--primary" disabled={busy || enabledPackages.length === 0}>
            <Ticket size={15} aria-hidden="true" />
            {busy ? "Generating…" : "Generate vouchers & QR codes"}
          </button>
          <span className="xl-help">
            Passwords are shown once below after generation. QR codes contain short-lived signed tokens, never plaintext passwords.
          </span>
        </div>
      </form>

      {generated.length > 0 && (
        <section className="xl-panel xl-print-area">
          <div className="xl-panel-head xl-no-print">
            <div>
              <h2>Generated vouchers ({generated.length})</h2>
              <p>Download PDF, print, or export CSV now — passwords are hashed on save and cannot be retrieved later.</p>
            </div>
            <div className="xl-page-actions">
              <button
                type="button"
                className="xl-btn xl-btn--sm"
                onClick={() => downloadBulkVouchersPdf(generated)}
              >
                <Download size={14} aria-hidden="true" />
                Download PDF sheet
              </button>
              <button
                type="button"
                className="xl-btn xl-btn--sm"
                onClick={() =>
                  downloadCsvFile(
                    "xlink-generated-vouchers.csv",
                    ["Username", "Password", "Package", "Price (GHS)", "Data", "Validity", "Expires"],
                    generated.map((v) => [
                      String(v.username || v.voucherCode || v.code || ""),
                      String(v.password || ""),
                      String(v.packageName || ""),
                      (Number(v.pricePesewas || 0) / 100).toFixed(2),
                      formatVoucherData(v.dataLimitBytes),
                      formatVoucherDuration(v.durationSeconds),
                      v.expiresAt ? formatDateTime(String(v.expiresAt)) : "On activation",
                    ]),
                  )
                }
              >
                <Download size={14} aria-hidden="true" />
                CSV
              </button>
              <button type="button" className="xl-btn xl-btn--sm xl-btn--primary" onClick={() => window.print()}>
                <Printer size={14} aria-hidden="true" />
                Print sheet
              </button>
              <button type="button" className="xl-btn xl-btn--sm" onClick={() => setGenerated([])}>
                <X size={14} aria-hidden="true" />
                Dismiss
              </button>
            </div>
          </div>
          <div className="xl-vcard-grid">
            {generated.map((v) => (
              <VoucherCard key={v.id} voucher={v} compact />
            ))}
          </div>
        </section>
      )}

      <div className="xl-toolbar xl-no-print">
        <div className="xl-search-wrap">
          <Search size={15} className="xl-search-icon" aria-hidden="true" />
          <input
            className="xl-input xl-input--search"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Search username, customer, package"
            aria-label="Search vouchers"
          />
        </div>
        <select
          className="xl-select"
          style={{ width: "auto", minWidth: 160 }}
          value={packageFilter}
          onChange={(e) => setPackageFilter(e.target.value)}
          aria-label="Filter by package"
        >
          <option value="all">All packages</option>
          {packages.map((p) => (
            <option key={p.id} value={p.id}>{p.name}</option>
          ))}
        </select>
        <div className="xl-tabs" role="tablist" aria-label="Filter voucher status">
          {([
            ["all", "All"],
            ["unused", "Unused"],
            ["active", "Active"],
            ["used", "Redeemed"],
            ["expired", "Expired"],
            ["revoked", "Revoked"],
            ["exhausted", "Exhausted"],
          ] as const).map(([key, label]) => (
            <button
              key={key}
              type="button"
              role="tab"
              aria-selected={statusFilter === key}
              className={`xl-tab${statusFilter === key ? " xl-tab--active" : ""}`}
              onClick={() => setStatusFilter(key)}
            >
              {label}
            </button>
          ))}
        </div>
        <button
          type="button"
          className="xl-btn xl-btn--sm"
          onClick={() =>
            downloadCsvFile(
              "xlink-vouchers-report.csv",
              ["Username", "Customer", "Package", "Price (GHS)", "Status", "Uses", "QR Status", "Created", "Redeemed", "Expires"],
              filtered.map((r) => [
                String(r.username || r.voucherCode || "—"),
                String(r.customerPhone || r.customerName || "—"),
                String(r.packageName ?? "—"),
                (Number(r.pricePesewas || 0) / 100).toFixed(2),
                String(r.status ?? ""),
                `${String(r.usageCount ?? 0)}/${String(r.usageLimit ?? 1)}`,
                String(r.qrStatus ?? (r.qrAvailable ? "available" : "unavailable")),
                formatDateTime(String(r.createdAt ?? "")),
                r.redeemedAt ? formatDateTime(String(r.redeemedAt)) : "—",
                r.expiresAt ? formatDateTime(String(r.expiresAt)) : "On activation",
              ]),
            )
          }
        >
          <Download size={14} aria-hidden="true" />
          Export CSV
        </button>
      </div>

      <section className="xl-panel xl-panel--flush xl-no-print">
        <div className="xl-panel-head">
          <h2>Voucher inventory</h2>
          <span className="xl-panel-meta">{filtered.length} vouchers</span>
        </div>
        {loading ? (
          <div style={{ padding: 20 }} role="status"><div className="xl-skeleton" style={{ height: 42 }} /></div>
        ) : filtered.length === 0 ? (
          <div className="xl-empty">
            <Ticket size={22} aria-hidden="true" />
            <strong>No vouchers match your filters</strong>
            <p>Generate a batch above or adjust your search and status filters.</p>
          </div>
        ) : (
          <div className="xl-table-wrap">
            <table className="xl-table">
              <thead>
                <tr>
                  <th>Username</th>
                  <th>Customer</th>
                  <th>Package</th>
                  <th className="xl-num">Price</th>
                  <th>Created</th>
                  <th>Redeemed</th>
                  <th>Expires</th>
                  <th>Status</th>
                  <th>QR</th>
                  <th>Actions</th>
                </tr>
              </thead>
              <tbody>
                {filtered.map((row) => (
                  <tr key={row.id}>
                    <td className="xl-mono"><strong>{row.username || row.voucherCode || "—"}</strong></td>
                    <td>{row.customerPhone || row.customerName || "—"}</td>
                    <td>{row.packageName || "—"}</td>
                    <td className="xl-num xl-tabular">{formatGhs(row.pricePesewas || 0)}</td>
                    <td>{formatDateTime(row.createdAt)}</td>
                    <td>{row.redeemedAt ? formatDateTime(row.redeemedAt) : "—"}</td>
                    <td>{row.expiresAt ? formatDateTime(row.expiresAt) : "On activation"}</td>
                    <td>
                      <span className={`xl-status xl-status--${statusTone(row.status)}`}>
                        {plainStatusLabel(row.status)}
                      </span>
                    </td>
                    <td>
                      <span className={`xl-status xl-status--${row.qrAvailable ? "ok" : row.qrRevoked ? "bad" : "neutral"}`}>
                        {row.qrAvailable ? "Ready" : row.qrStatus ? plainStatusLabel(row.qrStatus) : "Off"}
                      </span>
                    </td>
                    <td>
                      <div className="xl-table-actions">
                        <button
                          type="button"
                          className="xl-btn xl-btn--sm"
                          disabled={detailLoading}
                          onClick={() => void openDetail(row.id)}
                        >
                          <Eye size={13} aria-hidden="true" />
                          View
                        </button>
                        {!["revoked", "disabled"].includes(row.status) && (
                          <button
                            type="button"
                            className="xl-btn xl-btn--sm xl-btn--danger"
                            disabled={busy}
                            onClick={() => void handleRevoke(row.id)}
                          >
                            Revoke
                          </button>
                        )}
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {detail && (
        <div className="xl-modal-backdrop xl-no-print" onMouseDown={() => setDetail(null)}>
          <div
            className="xl-modal xl-modal--wide"
            role="dialog"
            aria-modal="true"
            aria-labelledby="xl-voucher-detail-title"
            onMouseDown={(e) => e.stopPropagation()}
          >
            <div className="xl-modal-head">
              <div>
                <h2 id="xl-voucher-detail-title">Ticket {detail.username || detail.voucherCode || detail.id}</h2>
                <p>No password hashes or stored credentials are displayed. Use customer recovery for lost passwords.</p>
              </div>
              <button type="button" className="xl-btn xl-btn--sm" onClick={() => setDetail(null)} aria-label="Close">
                <X size={16} />
              </button>
            </div>

            <div className="xl-modal-body">
              <div className="xl-detail-grid">
                <div><span>Status</span><strong className={`xl-status xl-status--${statusTone(detail.status)}`}>{plainStatusLabel(detail.status)}</strong></div>
                <div><span>Package</span><strong>{detail.packageName || "—"}</strong></div>
                <div><span>Username</span><strong className="xl-mono">{detail.username || detail.voucherCode || "—"}</strong></div>
                <div><span>Price</span><strong>{formatGhs(detail.pricePesewas || 0)}</strong></div>
                <div><span>Data</span><strong>{formatVoucherData(detail.dataLimitBytes)}</strong></div>
                <div><span>Validity</span><strong>{formatVoucherDuration(detail.durationSeconds)}</strong></div>
                <div><span>Customer</span><strong>{detail.customerPhone || detail.customerName || "Unassigned"}</strong></div>
                <div><span>Uses</span><strong>{detail.usageCount}/{detail.usageLimit}</strong></div>
                <div><span>QR Status</span><strong>{detail.qrAvailable ? `Active (v${detail.qrTokenVersion ?? 1})` : plainStatusLabel(detail.qrStatus || "unavailable")}</strong></div>
                <div><span>QR Expires</span><strong>{detail.qrExpiresAt ? formatDateTime(detail.qrExpiresAt) : "—"}</strong></div>
              </div>

              <div className="xl-detail-actions">
                {!["disabled", "revoked", "expired", "exhausted"].includes(detail.status) && (
                  <button
                    type="button"
                    className="xl-btn xl-btn--primary xl-btn--sm"
                    disabled={busy}
                    onClick={() => void handleRegenerateQr(detail)}
                  >
                    <RefreshCw size={14} aria-hidden="true" />
                    Regenerate QR code
                  </button>
                )}
                {detail.qrAvailable && (
                  <button
                    type="button"
                    className="xl-btn xl-btn--sm"
                    disabled={busy}
                    onClick={() => void handleRevokeQr(detail.id)}
                  >
                    <ShieldOff size={14} aria-hidden="true" />
                    Revoke QR
                  </button>
                )}
                {!["revoked", "disabled"].includes(detail.status) && (
                  <button
                    type="button"
                    className="xl-btn xl-btn--danger xl-btn--sm"
                    disabled={busy}
                    onClick={() => void handleRevoke(detail.id)}
                  >
                    Revoke voucher
                  </button>
                )}
              </div>

              {regenCard && (
                <div className="xl-regen-wrap">
                  <p className="xl-help"><QrCode size={14} aria-hidden="true" /> Freshly signed single-use QR card:</p>
                  <VoucherCard voucher={regenCard} />
                </div>
              )}

              <form className="xl-sms-resend-row" onSubmit={handleResendSms}>
                <div className="xl-field" style={{ flex: 1 }}>
                  <label htmlFor="xl-v-sms-phone">Resend voucher info via SMS</label>
                  <input
                    id="xl-v-sms-phone"
                    className="xl-input"
                    type="tel"
                    placeholder="024 123 4567"
                    value={smsPhone}
                    onChange={(e) => setSmsPhone(e.target.value)}
                  />
                </div>
                <button
                  type="submit"
                  className="xl-btn xl-btn--sm"
                  disabled={busy || !smsPhone.trim() || ["disabled", "revoked", "expired", "exhausted"].includes(detail.status)}
                >
                  <Send size={14} aria-hidden="true" />
                  Send SMS
                </button>
              </form>

              <div className="xl-attempts-section">
                <h3>Redemption &amp; sign-in attempts</h3>
                {!detail.redemptionAttempts || detail.redemptionAttempts.length === 0 ? (
                  <p className="xl-help">No redemption attempts recorded yet.</p>
                ) : (
                  <div className="xl-table-wrap">
                    <table className="xl-table">
                      <thead>
                        <tr>
                          <th>Time</th>
                          <th>Method</th>
                          <th>Outcome</th>
                          <th>Reason</th>
                        </tr>
                      </thead>
                      <tbody>
                        {detail.redemptionAttempts.slice().reverse().map((attempt, idx) => (
                          <tr key={`${attempt.attemptedAt}-${idx}`}>
                            <td>{formatDateTime(attempt.attemptedAt)}</td>
                            <td>{attempt.method}</td>
                            <td>
                              <span className={`xl-status xl-status--${attempt.outcome === "success" ? "ok" : "bad"}`}>
                                {attempt.outcome}
                              </span>
                            </td>
                            <td>{attempt.reason}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </div>
            </div>
          </div>
        </div>
      )}
    </>
  );
}
