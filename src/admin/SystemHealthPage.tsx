import { useCallback, useEffect, useMemo, useState } from "react";
import { Link, useNavigate, useParams } from "react-router-dom";
import {
  Activity,
  AlertTriangle,
  ArrowLeft,
  Bell,
  Check,
  CheckCircle2,
  Clock,
  Copy,
  Database,
  Globe,
  HardDrive,
  Lock,
  MessageSquare,
  RefreshCw,
  Router as RouterIcon,
  Search,
  Send,
  Server,
  ShieldAlert,
  ShieldCheck,
  Sliders,
  Terminal,
  Wifi,
  X,
  XCircle,
} from "lucide-react";
import {
  acknowledgeSystemHealthAlert,
  getSystemHealthAlerts,
  getSystemHealthHistory,
  getSystemHealthOverview,
  getSystemHealthRouterDetail,
  getSystemHealthRouters,
  resolveSystemHealthAlert,
  runSystemHealthRouterAction,
  sendSystemHealthTestNotification,
  triggerSystemHealthCheck,
  updateSystemHealthPreferences,
  type HealthAlertPreferences,
  type HealthAlertRecord,
  type HealthComponent,
  type HealthHistoryEntry,
  type HealthOverviewResponse,
  type HealthStatus,
  type RouterHealthRecord,
} from "../systemHealthApi";
import type { AdminIdentity } from "../adminApi";

type HealthTab = "overview" | "services" | "routers" | "alerts" | "history";

const STATUS_META: Record<HealthStatus, { label: string; className: string }> = {
  operational: { label: "Operational", className: "xl-sh-status--ok" },
  degraded: { label: "Degraded", className: "xl-sh-status--warn" },
  offline: { label: "Offline", className: "xl-sh-status--bad" },
  checking: { label: "Checking", className: "xl-sh-status--info" },
  unknown: { label: "Unknown", className: "xl-sh-status--muted" },
  not_configured: { label: "Not Configured", className: "xl-sh-status--muted" },
};

function formatDateTime(value: string | null | undefined): string {
  if (!value) return "Never";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "Unknown";
  return date.toLocaleString();
}

function formatBytes(bytes: unknown): string {
  if (typeof bytes !== "number" || !Number.isFinite(bytes) || bytes < 0) return "—";
  if (bytes < 1024) return `${bytes} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let value = bytes / 1024;
  let unitIndex = 0;
  while (value >= 1024 && unitIndex < units.length - 1) {
    value /= 1024;
    unitIndex += 1;
  }
  return `${value.toFixed(value >= 10 ? 1 : 2)} ${units[unitIndex]}`;
}

function formatUptime(seconds: unknown): string {
  if (typeof seconds !== "number" || !Number.isFinite(seconds) || seconds < 0) return "—";
  const d = Math.floor(seconds / 86400);
  const h = Math.floor((seconds % 86400) / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  if (d > 0) return `${d}d ${h}h ${m}m`;
  if (h > 0) return `${h}h ${m}m`;
  return `${m}m`;
}

function componentIcon(key: string) {
  switch (key) {
    case "frontend":
      return Globe;
    case "backend":
      return Server;
    case "database":
      return Database;
    case "vps_server":
      return HardDrive;
    case "gateway_agent":
    case "wireguard":
    case "vpn_tunnel":
      return Wifi;
    case "mikrotik_routers":
      return RouterIcon;
    case "sms_moolre":
    case "telegram":
      return MessageSquare;
    case "ssl_certificates":
      return Lock;
    case "system_logs":
      return Terminal;
    default:
      return Activity;
  }
}

function StatusBadge({ status }: { status: HealthStatus }) {
  const meta = STATUS_META[status] ?? STATUS_META.unknown;
  return (
    <span className={`xl-sh-status ${meta.className}`}>
      <span className="xl-sh-dot" aria-hidden="true" />
      {meta.label}
    </span>
  );
}

function UsageBar({
  label,
  percent,
  meta,
  warning = 80,
  critical = 92,
}: {
  label: string;
  percent: number | null;
  meta?: string;
  warning?: number;
  critical?: number;
}) {
  const clamped = percent === null ? null : Math.max(0, Math.min(100, percent));
  const tone = clamped === null
    ? "muted"
    : clamped >= critical
      ? "bad"
      : clamped >= warning
        ? "warn"
        : "ok";
  return (
    <div className="xl-sh-meter">
      <div className="xl-sh-meter-head">
        <span>{label}</span>
        <strong>{clamped === null ? "Not reported" : `${clamped.toFixed(1)}%`}</strong>
      </div>
      <div className="xl-sh-meter-track">
        <div
          className={`xl-sh-meter-fill xl-sh-meter-fill--${tone}`}
          style={{ width: `${clamped ?? 0}%` }}
        />
      </div>
      {meta && <p className="xl-sh-meter-meta">{meta}</p>}
    </div>
  );
}

export function SystemHealthPage({ admin }: { admin: AdminIdentity }) {
  const isManager = admin.role === "owner" || admin.role === "administrator";
  const [tab, setTab] = useState<HealthTab>("overview");
  const [overview, setOverview] = useState<HealthOverviewResponse | null>(null);
  const [routers, setRouters] = useState<RouterHealthRecord[]>([]);
  const [alerts, setAlerts] = useState<HealthAlertRecord[]>([]);
  const [alertFilter, setAlertFilter] = useState<"active" | "all" | "resolved">("active");
  const [historyRange, setHistoryRange] = useState<"24h" | "7d" | "30d">("24h");
  const [historyComponent, setHistoryComponent] = useState("");
  const [historyStatus, setHistoryStatus] = useState("");
  const [historyChecks, setHistoryChecks] = useState<HealthHistoryEntry[]>([]);
  const [uptimeMap, setUptimeMap] = useState<Record<string, { samples: number; uptimePercent: number | null }>>({});
  const [routerQuery, setRouterQuery] = useState("");
  const [refreshIntervalMs, setRefreshIntervalMs] = useState<number>(60_000);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [selectedComponent, setSelectedComponent] = useState<HealthComponent | null>(null);
  const [selectedHistory, setSelectedHistory] = useState<HealthHistoryEntry[]>([]);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [prefsDraft, setPrefsDraft] = useState<HealthAlertPreferences | null>(null);
  const [savingPrefs, setSavingPrefs] = useState(false);
  const [testModalOpen, setTestModalOpen] = useState(false);
  const [testChannel, setTestChannel] = useState<"in_app" | "telegram" | "sms">("in_app");
  const [testRecipient, setTestRecipient] = useState("");
  const [sendingTest, setSendingTest] = useState(false);

  const loadAll = useCallback(async (forceCheck = false) => {
    setError(null);
    if (forceCheck) setRefreshing(true);
    try {
      const ov = forceCheck && isManager
        ? await triggerSystemHealthCheck()
        : await getSystemHealthOverview();
      setOverview({
        summary: ov.summary,
        components: ov.components,
        preferences: ov.preferences,
      });
      setPrefsDraft((prev) => prev ?? ov.preferences);
      if ("routers" in ov && Array.isArray(ov.routers)) {
        setRouters(ov.routers);
      } else {
        const r = await getSystemHealthRouters();
        setRouters(r.routers);
      }
      const a = await getSystemHealthAlerts({ status: alertFilter });
      setAlerts(a.alerts);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Failed to load system health.");
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  }, [alertFilter, isManager]);

  const loadHistory = useCallback(async () => {
    try {
      const res = await getSystemHealthHistory({
        range: historyRange,
        componentKey: historyComponent || undefined,
        status: historyStatus || undefined,
      });
      setHistoryChecks(res.checks);
      setUptimeMap(res.uptimeByComponent);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Failed to load monitoring history.");
    }
  }, [historyRange, historyComponent, historyStatus]);

  useEffect(() => {
    void loadAll(false);
  }, [loadAll]);

  useEffect(() => {
    if (tab === "history") {
      void loadHistory();
    }
  }, [tab, loadHistory]);

  useEffect(() => {
    if (refreshIntervalMs <= 0) return undefined;
    const timer = window.setInterval(() => {
      void loadAll(false);
    }, refreshIntervalMs);
    return () => window.clearInterval(timer);
  }, [refreshIntervalMs, loadAll]);

  async function openComponentDetails(comp: HealthComponent) {
    setSelectedComponent(comp);
    setSelectedHistory([]);
    try {
      const hist = await getSystemHealthHistory({ componentKey: comp.key, range: "7d" });
      setSelectedHistory(hist.checks.slice(0, 15));
    } catch {
      // keep modal usable even if history fails
    }
  }

  async function copyDiagnostics(comp: HealthComponent) {
    const safeReport = {
      component: comp.key,
      name: comp.displayName,
      status: comp.status,
      responseTimeMs: comp.responseTimeMs,
      errorCode: comp.errorCode,
      message: comp.message,
      explanation: comp.explanation ?? null,
      correctiveAction: comp.correctiveAction ?? null,
      checkedAt: overview?.summary.checkedAt ?? null,
      details: comp.details,
    };
    try {
      await navigator.clipboard.writeText(JSON.stringify(safeReport, null, 2));
      setCopiedId(comp.key);
      window.setTimeout(() => setCopiedId(null), 2000);
    } catch {
      setError("Could not copy diagnostics report to clipboard.");
    }
  }

  async function handleAlertAction(id: string, action: "acknowledge" | "resolve") {
    try {
      if (action === "acknowledge") await acknowledgeSystemHealthAlert(id);
      else await resolveSystemHealthAlert(id);
      setNotice(`Alert ${action === "acknowledge" ? "acknowledged" : "marked resolved"}.`);
      await loadAll(false);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Failed to update alert.");
    }
  }

  async function handleSavePreferences() {
    if (!prefsDraft) return;
    setSavingPrefs(true);
    setError(null);
    setNotice(null);
    try {
      const res = await updateSystemHealthPreferences(prefsDraft);
      setPrefsDraft(res.preferences);
      setNotice("Alert preferences saved.");
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Unable to save preferences.");
    } finally {
      setSavingPrefs(false);
    }
  }

  async function handleSendTestNotification() {
    setSendingTest(true);
    setError(null);
    setNotice(null);
    try {
      const res = await sendSystemHealthTestNotification({
        channel: testChannel,
        ...(testChannel === "sms" ? { recipient: testRecipient.trim() } : {}),
        confirmed: true,
      });
      setNotice(res.message);
      setTestModalOpen(false);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Test notification failed.");
    } finally {
      setSendingTest(false);
    }
  }

  const filteredRouters = useMemo(() => {
    const q = routerQuery.trim().toLowerCase();
    if (!q) return routers;
    return routers.filter((r) =>
      [r.displayName, r.identity ?? "", r.model, r.site, r.tunnelAddress ?? ""]
        .some((v) => v.toLowerCase().includes(q)),
    );
  }, [routers, routerQuery]);

  const vpsComp = overview?.components.find((c) => c.key === "vps_server") ?? null;
  const backendComp = overview?.components.find((c) => c.key === "backend") ?? null;
  const wgComp = overview?.components.find((c) => c.key === "wireguard") ?? null;
  const logsComp = overview?.components.find((c) => c.key === "system_logs") ?? null;

  const groupedOverview = useMemo(() => {
    const comps = overview?.components ?? [];
    return [
      { title: "Core Platform", keys: ["frontend", "backend", "database"] },
      { title: "VPS, WireGuard & VPN", keys: ["vps_server", "gateway_agent", "wireguard", "vpn_tunnel", "mikrotik_routers"] },
      { title: "Payments & Messaging", keys: ["payments_paystack", "payments_momo", "payment_processing", "sms_moolre", "telegram"] },
      { title: "Workers, Services & Network", keys: ["background_workers", "customer_auth", "voucher_service", "hotspot_sessions", "internet_connectivity", "dns_resolution", "ssl_certificates", "system_logs"] },
    ].map((group) => ({
      title: group.title,
      items: group.keys
        .map((key) => comps.find((c) => c.key === key))
        .filter((item): item is HealthComponent => Boolean(item)),
    }));
  }, [overview]);

  if (loading && !overview) {
    return (
      <div className="xl-page">
        <div className="xl-page-head">
          <div>
            <h1>System Health</h1>
            <p>Running live checks across XLINK infrastructure and services…</p>
          </div>
        </div>
        <div className="xl-card xl-sh-empty">
          <RefreshCw size={20} className="xl-spin" />
          <span>Checking services…</span>
        </div>
      </div>
    );
  }

  const summary = overview?.summary;

  return (
    <div className="xl-page xl-sh-page">
      <div className="xl-page-head">
        <div>
          <h1>System Health</h1>
          <p>
            Live operational monitoring across frontend, API, database, VPS, WireGuard, routers, payments, messaging, and jobs.
          </p>
        </div>
        <div className="xl-sh-head-actions">
          <label className="xl-sh-refresh-select">
            <span>Auto-refresh</span>
            <select
              value={refreshIntervalMs}
              onChange={(e) => setRefreshIntervalMs(Number(e.target.value))}
            >
              <option value={0}>Off</option>
              <option value={30_000}>30s</option>
              <option value={60_000}>1 min</option>
              <option value={120_000}>2 min</option>
              <option value={300_000}>5 min</option>
            </select>
          </label>
          <button
            type="button"
            className="xl-btn xl-btn--primary"
            onClick={() => void loadAll(true)}
            disabled={refreshing}
          >
            <RefreshCw size={15} className={refreshing ? "xl-spin" : ""} aria-hidden="true" />
            <span>{refreshing ? "Checking…" : "Refresh All"}</span>
          </button>
        </div>
      </div>

      {error && (
        <div className="xl-sh-banner xl-sh-banner--bad" role="alert">
          <AlertTriangle size={16} aria-hidden="true" />
          <span>{error}</span>
          <button type="button" onClick={() => setError(null)} aria-label="Dismiss error">
            <X size={15} />
          </button>
        </div>
      )}
      {notice && (
        <div className="xl-sh-banner xl-sh-banner--ok" role="status">
          <CheckCircle2 size={16} aria-hidden="true" />
          <span>{notice}</span>
          <button type="button" onClick={() => setNotice(null)} aria-label="Dismiss notice">
            <X size={15} />
          </button>
        </div>
      )}

      {summary && (
        <div className="xl-sh-summary-grid">
          <div className="xl-card xl-sh-stat">
            <span className="xl-sh-stat-label">Overall System Health</span>
            <div className="xl-sh-stat-value">
              <StatusBadge status={summary.overallStatus} />
            </div>
          </div>
          <div className="xl-card xl-sh-stat xl-sh-stat--ok">
            <span className="xl-sh-stat-label">Operational</span>
            <strong className="xl-sh-stat-num xl-sh-text--ok">{summary.operationalCount}</strong>
          </div>
          <div className="xl-card xl-sh-stat xl-sh-stat--warn">
            <span className="xl-sh-stat-label">Degraded</span>
            <strong className="xl-sh-stat-num xl-sh-text--warn">{summary.degradedCount}</strong>
          </div>
          <div className="xl-card xl-sh-stat xl-sh-stat--bad">
            <span className="xl-sh-stat-label">Offline</span>
            <strong className="xl-sh-stat-num xl-sh-text--bad">{summary.offlineCount}</strong>
          </div>
          <div className={`xl-card xl-sh-stat${summary.activeAlerts > 0 ? " xl-sh-stat--bad" : " xl-sh-stat--indigo"}`}>
            <span className="xl-sh-stat-label">Active Alerts</span>
            <strong className={`xl-sh-stat-num${summary.activeAlerts > 0 ? " xl-sh-text--bad" : ""}`}>
              {summary.activeAlerts}
            </strong>
          </div>
          <div className="xl-card xl-sh-stat xl-sh-stat--teal">
            <span className="xl-sh-stat-label">Last Successful Check</span>
            <span className="xl-sh-stat-time">{formatDateTime(summary.lastSuccessfulCheckAt)}</span>
          </div>
        </div>
      )}

      <div className="xl-sh-tabs" role="tablist" aria-label="System health views">
        {([
          ["overview", "Overview"],
          ["services", "Services & Logs"],
          ["routers", `Routers (${routers.length})`],
          ["alerts", `Alerts${summary?.activeAlerts ? ` (${summary.activeAlerts})` : ""}`],
          ["history", "History & Uptime"],
        ] as Array<[HealthTab, string]>).map(([id, label]) => (
          <button
            key={id}
            type="button"
            role="tab"
            aria-selected={tab === id}
            className={`xl-sh-tab${tab === id ? " xl-sh-tab--active" : ""}`}
            onClick={() => setTab(id)}
          >
            {label}
          </button>
        ))}
      </div>

      {tab === "overview" && (
        <div className="xl-sh-stack">
          <div className="xl-sh-meters-grid">
            <div className="xl-card xl-sh-panel">
              <div className="xl-sh-panel-head">
                <h2>VPS Server Resources</h2>
                {vpsComp && <StatusBadge status={vpsComp.status} />}
              </div>
              <div className="xl-sh-meter-list">
                <UsageBar
                  label="CPU Usage"
                  percent={(vpsComp?.details?.cpuUsagePercent as number | null) ?? null}
                  warning={prefsDraft?.cpuWarningPercent ?? 80}
                  critical={prefsDraft?.cpuCriticalPercent ?? 95}
                  meta={vpsComp?.details?.cpuCores ? `${String(vpsComp.details.cpuCores)} core(s) · Load ${String(vpsComp.details.loadAverage1m ?? "—")}` : undefined}
                />
                <UsageBar
                  label="RAM Usage"
                  percent={(vpsComp?.details?.memoryUsagePercent as number | null) ?? null}
                  warning={prefsDraft?.memoryWarningPercent ?? 80}
                  critical={prefsDraft?.memoryCriticalPercent ?? 92}
                  meta={vpsComp?.details?.memoryTotalBytes ? `${formatBytes(vpsComp.details.memoryUsedBytes)} / ${formatBytes(vpsComp.details.memoryTotalBytes)}` : undefined}
                />
                <UsageBar
                  label="Disk Usage"
                  percent={(vpsComp?.details?.diskUsagePercent as number | null) ?? null}
                  warning={prefsDraft?.diskWarningPercent ?? 80}
                  critical={prefsDraft?.diskCriticalPercent ?? 92}
                  meta={vpsComp?.details?.diskAvailableBytes ? `${formatBytes(vpsComp.details.diskAvailableBytes)} free of ${formatBytes(vpsComp.details.diskTotalBytes)}` : undefined}
                />
              </div>
              <div className="xl-sh-kv-row">
                <span>Hostname: <strong>{String(vpsComp?.details?.hostname ?? "—")}</strong></span>
                <span>Uptime: <strong>{formatUptime(vpsComp?.details?.uptimeSeconds)}</strong></span>
                {isManager && Boolean(vpsComp?.details?.publicIp) && (
                  <span>Public IP: <code>{String(vpsComp?.details?.publicIp)}</code></span>
                )}
              </div>
            </div>

            <div className="xl-card xl-sh-panel">
              <div className="xl-sh-panel-head">
                <h2>Backend & WireGuard Snapshot</h2>
                {wgComp && <StatusBadge status={wgComp.status} />}
              </div>
              <div className="xl-sh-meter-list">
                <UsageBar
                  label="Backend Heap Usage"
                  percent={((backendComp?.details?.memory as Record<string, unknown> | undefined)?.heapUsagePercent as number | null) ?? null}
                  meta={backendComp?.details?.memory ? `RSS ${formatBytes((backendComp.details.memory as Record<string, unknown>).rssBytes)} · Node ${String(backendComp.details.nodeVersion ?? "")}` : undefined}
                />
                <UsageBar
                  label="Backend Process CPU"
                  percent={(backendComp?.details?.cpuUsagePercent as number | null) ?? null}
                  meta={`Active API requests: ${String(backendComp?.details?.activeRequests ?? 0)} · 5xx errors: ${String(backendComp?.details?.errorCount5xx ?? 0)}`}
                />
              </div>
              <div className="xl-sh-kv-row">
                <span>WG Interface: <strong>{String(wgComp?.details?.interfaceName ?? "wg0")}</strong></span>
                <span>Active Peers: <strong>{String(wgComp?.details?.activePeers ?? 0)} / {String(wgComp?.details?.configuredPeers ?? 0)}</strong></span>
                <span>Stale Handshakes: <strong>{String(wgComp?.details?.stalePeers ?? 0)}</strong></span>
              </div>
            </div>
          </div>

          {groupedOverview.map((group) => (
            <section key={group.title} className="xl-sh-group">
              <h2>{group.title}</h2>
              <div className="xl-sh-card-grid">
                {group.items.map((comp) => {
                  const Icon = componentIcon(comp.key);
                  const iconTone =
                    comp.status === "operational"
                      ? "ok"
                      : comp.status === "degraded"
                        ? "warn"
                        : comp.status === "offline"
                          ? "bad"
                          : comp.status === "checking"
                            ? "info"
                            : "muted";
                  return (
                    <article key={comp.key} className="xl-card xl-sh-comp-card">
                      <div className="xl-sh-comp-top">
                        <div className="xl-sh-comp-title">
                          <span className={`xl-sh-comp-icon xl-sh-comp-icon--${iconTone}`} aria-hidden="true">
                            <Icon size={16} />
                          </span>
                          <h3>{comp.displayName}</h3>
                        </div>
                        <StatusBadge status={comp.status} />
                      </div>
                      <p className="xl-sh-comp-msg">{comp.message}</p>
                      <div className="xl-sh-comp-foot">
                        <span className="xl-sh-latency">
                          <Clock size={13} aria-hidden="true" />
                          {comp.responseTimeMs !== null ? `${comp.responseTimeMs} ms` : "No probe latency"}
                        </span>
                        <button
                          type="button"
                          className="xl-btn xl-btn--sm"
                          onClick={() => void openComponentDetails(comp)}
                        >
                          View Details
                        </button>
                      </div>
                    </article>
                  );
                })}
              </div>
            </section>
          ))}
        </div>
      )}

      {tab === "services" && (
        <div className="xl-sh-stack">
          <div className="xl-card xl-sh-panel">
            <div className="xl-sh-panel-head">
              <h2>All Monitored Services</h2>
              <span>Last check: {formatDateTime(summary?.checkedAt)}</span>
            </div>
            <div className="xl-table-wrap">
              <table className="xl-table">
                <thead>
                  <tr>
                    <th>Component</th>
                    <th>Category</th>
                    <th>Status</th>
                    <th>Latency</th>
                    <th>Error Code</th>
                    <th>Diagnostic Summary</th>
                    <th />
                  </tr>
                </thead>
                <tbody>
                  {(overview?.components ?? []).map((comp) => (
                    <tr key={comp.key}>
                      <td><strong>{comp.displayName}</strong></td>
                      <td className="xl-sh-cap">{comp.category}</td>
                      <td><StatusBadge status={comp.status} /></td>
                      <td>{comp.responseTimeMs !== null ? `${comp.responseTimeMs} ms` : "—"}</td>
                      <td>{comp.errorCode ? <code>{comp.errorCode}</code> : "—"}</td>
                      <td>{comp.message}</td>
                      <td>
                        <button type="button" className="xl-btn xl-btn--sm" onClick={() => void openComponentDetails(comp)}>
                          View Details
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>

          <div className="xl-card xl-sh-panel">
            <div className="xl-sh-panel-head">
              <h2>Recent Sanitized Errors & Events</h2>
              {logsComp && <StatusBadge status={logsComp.status} />}
            </div>
            {Array.isArray(logsComp?.details?.events) && logsComp.details.events.length > 0 ? (
              <div className="xl-table-wrap">
                <table className="xl-table">
                  <thead>
                    <tr>
                      <th>Time</th>
                      <th>Source</th>
                      <th>Code</th>
                      <th>Message</th>
                    </tr>
                  </thead>
                  <tbody>
                    {(logsComp.details.events as Array<Record<string, unknown>>).map((ev, idx) => (
                      <tr key={`${String(ev.timestamp)}-${idx}`}>
                        <td>{formatDateTime(ev.timestamp as string)}</td>
                        <td><code>{String(ev.source)}</code></td>
                        <td><code>{String(ev.code)}</code></td>
                        <td>{String(ev.message)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            ) : (
              <p className="xl-sh-muted-note">No recent backend, router command, or gateway job errors recorded.</p>
            )}
          </div>
        </div>
      )}

      {tab === "routers" && (
        <div className="xl-card xl-sh-panel">
          <div className="xl-sh-panel-head">
            <h2>MikroTik Router Connectivity</h2>
            <div className="xl-sh-search">
              <Search size={15} aria-hidden="true" />
              <input
                type="search"
                placeholder="Search name, identity, model, site…"
                value={routerQuery}
                onChange={(e) => setRouterQuery(e.target.value)}
              />
            </div>
          </div>
          {filteredRouters.length === 0 ? (
            <p className="xl-sh-muted-note">No registered routers match your filter.</p>
          ) : (
            <div className="xl-table-wrap">
              <table className="xl-table">
                <thead>
                  <tr>
                    <th>Router</th>
                    <th>Identity / IP</th>
                    <th>Model / OS</th>
                    <th>Site</th>
                    <th>WireGuard</th>
                    <th>VPN Tunnel</th>
                    <th>Mgmt API</th>
                    <th>Overall</th>
                    <th>Last Seen</th>
                    <th />
                  </tr>
                </thead>
                <tbody>
                  {filteredRouters.map((router) => (
                    <tr key={router.routerId}>
                      <td><strong>{router.displayName}</strong></td>
                      <td>
                        <div>{router.tunnelAddress ?? "—"}</div>
                        {router.identity && <small className="xl-sh-sub">{router.identity.slice(0, 8)}…</small>}
                      </td>
                      <td>
                        <div>{router.model || "—"}</div>
                        {router.routerOsVersion && <small className="xl-sh-sub">RouterOS {router.routerOsVersion}</small>}
                      </td>
                      <td>{router.site || "—"}</td>
                      <td><code>{router.wireGuardStatus}</code></td>
                      <td><code>{router.vpnTunnelStatus}</code></td>
                      <td><code>{router.managementApiStatus}</code></td>
                      <td>
                        {router.fullyConnected ? (
                          <span className="xl-sh-status xl-sh-status--ok">
                            <span className="xl-sh-dot" aria-hidden="true" />
                            Fully Connected
                          </span>
                        ) : (
                          <StatusBadge status={router.status} />
                        )}
                      </td>
                      <td>{formatDateTime(router.lastSeenAt)}</td>
                      <td>
                        <Link
                          className="xl-btn xl-btn--sm"
                          to={`/admin/system-health/routers/${encodeURIComponent(router.routerId)}`}
                        >
                          Diagnostics
                        </Link>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}

      {tab === "alerts" && (
        <div className="xl-sh-stack">
          <div className="xl-card xl-sh-panel">
            <div className="xl-sh-panel-head">
              <h2>Infrastructure Alerts</h2>
              <div className="xl-sh-head-actions">
                <select value={alertFilter} onChange={(e) => setAlertFilter(e.target.value as "active" | "all" | "resolved")}>
                  <option value="active">Active & Acknowledged</option>
                  <option value="resolved">Resolved History</option>
                  <option value="all">All Alerts</option>
                </select>
                {isManager && (
                  <button type="button" className="xl-btn xl-btn--sm" onClick={() => setTestModalOpen(true)}>
                    <Send size={14} aria-hidden="true" />
                    <span>Send Test Notification</span>
                  </button>
                )}
              </div>
            </div>
            {alerts.length === 0 ? (
              <p className="xl-sh-muted-note">No alerts matching this filter.</p>
            ) : (
              <div className="xl-table-wrap">
                <table className="xl-table">
                  <thead>
                    <tr>
                      <th>Severity</th>
                      <th>Incident</th>
                      <th>Component</th>
                      <th>Status</th>
                      <th>Occurrences</th>
                      <th>Last Detected</th>
                      {isManager && <th />}
                    </tr>
                  </thead>
                  <tbody>
                    {alerts.map((alert) => (
                      <tr key={alert.id}>
                        <td>
                          <span className={`xl-sh-status ${alert.severity === "critical" ? "xl-sh-status--bad" : alert.severity === "warning" ? "xl-sh-status--warn" : "xl-sh-status--info"}`}>
                            {alert.severity}
                          </span>
                        </td>
                        <td>
                          <strong>{alert.title}</strong>
                          <div className="xl-sh-sub">{alert.message}</div>
                        </td>
                        <td>{alert.displayName}</td>
                        <td><code>{alert.status}</code></td>
                        <td>{alert.occurrences}</td>
                        <td>{formatDateTime(alert.lastDetectedAt)}</td>
                        {isManager && (
                          <td>
                            <div className="xl-sh-row-actions">
                              {alert.status === "open" && (
                                <button type="button" className="xl-btn xl-btn--sm" onClick={() => void handleAlertAction(alert.id, "acknowledge")}>
                                  Acknowledge
                                </button>
                              )}
                              {alert.status !== "resolved" && (
                                <button type="button" className="xl-btn xl-btn--sm" onClick={() => void handleAlertAction(alert.id, "resolve")}>
                                  Resolve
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
          </div>

          {isManager && prefsDraft && (
            <div className="xl-card xl-sh-panel">
              <div className="xl-sh-panel-head">
                <h2>
                  <Sliders size={16} aria-hidden="true" /> Alert & Threshold Preferences
                </h2>
                <button type="button" className="xl-btn xl-btn--primary xl-btn--sm" onClick={() => void handleSavePreferences()} disabled={savingPrefs}>
                  {savingPrefs ? "Saving…" : "Save Preferences"}
                </button>
              </div>
              <div className="xl-sh-prefs-grid">
                <label className="xl-sh-check">
                  <input type="checkbox" checked={prefsDraft.enabled} onChange={(e) => setPrefsDraft({ ...prefsDraft, enabled: e.target.checked })} />
                  <span>Enable automated incident alerting</span>
                </label>
                <label className="xl-sh-check">
                  <input type="checkbox" checked={prefsDraft.inAppEnabled} onChange={(e) => setPrefsDraft({ ...prefsDraft, inAppEnabled: e.target.checked })} />
                  <span>In-app admin alerts</span>
                </label>
                <label className="xl-sh-check">
                  <input type="checkbox" checked={prefsDraft.telegramEnabled} onChange={(e) => setPrefsDraft({ ...prefsDraft, telegramEnabled: e.target.checked })} />
                  <span>Telegram bot alerts</span>
                </label>
                <label className="xl-sh-check">
                  <input type="checkbox" checked={prefsDraft.smsEnabled} onChange={(e) => setPrefsDraft({ ...prefsDraft, smsEnabled: e.target.checked })} />
                  <span>Critical SMS alerts</span>
                </label>
                <label className="xl-sh-check">
                  <input type="checkbox" checked={prefsDraft.recoveryNotifications} onChange={(e) => setPrefsDraft({ ...prefsDraft, recoveryNotifications: e.target.checked })} />
                  <span>Send recovery notifications</span>
                </label>
                <label className="xl-sh-field">
                  <span>Cooldown (minutes)</span>
                  <input
                    type="number"
                    min={1}
                    max={1440}
                    value={prefsDraft.cooldownMinutes}
                    onChange={(e) => setPrefsDraft({ ...prefsDraft, cooldownMinutes: Number(e.target.value) })}
                  />
                </label>
                <label className="xl-sh-field">
                  <span>Memory Warn / Crit (%)</span>
                  <div className="xl-sh-pair">
                    <input type="number" min={50} max={98} value={prefsDraft.memoryWarningPercent} onChange={(e) => setPrefsDraft({ ...prefsDraft, memoryWarningPercent: Number(e.target.value) })} />
                    <input type="number" min={60} max={99} value={prefsDraft.memoryCriticalPercent} onChange={(e) => setPrefsDraft({ ...prefsDraft, memoryCriticalPercent: Number(e.target.value) })} />
                  </div>
                </label>
                <label className="xl-sh-field">
                  <span>Disk Warn / Crit (%)</span>
                  <div className="xl-sh-pair">
                    <input type="number" min={50} max={98} value={prefsDraft.diskWarningPercent} onChange={(e) => setPrefsDraft({ ...prefsDraft, diskWarningPercent: Number(e.target.value) })} />
                    <input type="number" min={60} max={99} value={prefsDraft.diskCriticalPercent} onChange={(e) => setPrefsDraft({ ...prefsDraft, diskCriticalPercent: Number(e.target.value) })} />
                  </div>
                </label>
                <label className="xl-sh-field">
                  <span>History Retention (days)</span>
                  <input type="number" min={1} max={180} value={prefsDraft.retentionDays} onChange={(e) => setPrefsDraft({ ...prefsDraft, retentionDays: Number(e.target.value) })} />
                </label>
              </div>
            </div>
          )}
        </div>
      )}

      {tab === "history" && (
        <div className="xl-sh-stack">
          <div className="xl-card xl-sh-panel">
            <div className="xl-sh-panel-head">
              <h2>Uptime Summary ({historyRange})</h2>
              <div className="xl-sh-head-actions">
                <select value={historyRange} onChange={(e) => setHistoryRange(e.target.value as "24h" | "7d" | "30d")}>
                  <option value="24h">Last 24 hours</option>
                  <option value="7d">Last 7 days</option>
                  <option value="30d">Last 30 days</option>
                </select>
                <select value={historyComponent} onChange={(e) => setHistoryComponent(e.target.value)}>
                  <option value="">All components</option>
                  {(overview?.components ?? []).map((c) => (
                    <option key={c.key} value={c.key}>{c.displayName}</option>
                  ))}
                </select>
                <select value={historyStatus} onChange={(e) => setHistoryStatus(e.target.value)}>
                  <option value="">All statuses</option>
                  <option value="operational">Operational</option>
                  <option value="degraded">Degraded</option>
                  <option value="offline">Offline</option>
                </select>
              </div>
            </div>
            <div className="xl-sh-uptime-grid">
              {(overview?.components ?? [])
                .filter((c) => !historyComponent || c.key === historyComponent)
                .map((c) => {
                  const stats = uptimeMap[c.key];
                  return (
                    <div key={c.key} className="xl-sh-uptime-item">
                      <span>{c.displayName}</span>
                      <strong>
                        {stats && stats.uptimePercent !== null
                          ? `${stats.uptimePercent}%`
                          : "Insufficient data"}
                      </strong>
                      <small>{stats ? `${stats.samples} sample(s)` : "0 samples"}</small>
                    </div>
                  );
                })}
            </div>
          </div>

          <div className="xl-card xl-sh-panel">
            <div className="xl-sh-panel-head">
              <h2>Health Check History</h2>
              <span>{historyChecks.length} record(s)</span>
            </div>
            {historyChecks.length === 0 ? (
              <p className="xl-sh-muted-note">No health check records stored for the selected window yet.</p>
            ) : (
              <div className="xl-table-wrap">
                <table className="xl-table">
                  <thead>
                    <tr>
                      <th>Checked At</th>
                      <th>Component</th>
                      <th>Status</th>
                      <th>Response</th>
                      <th>Error Code</th>
                      <th>Message</th>
                    </tr>
                  </thead>
                  <tbody>
                    {historyChecks.map((entry) => (
                      <tr key={entry.id}>
                        <td>{formatDateTime(entry.checkedAt)}</td>
                        <td><strong>{entry.displayName}</strong></td>
                        <td><StatusBadge status={entry.status} /></td>
                        <td>{entry.responseTimeMs !== null ? `${entry.responseTimeMs} ms` : "—"}</td>
                        <td>{entry.errorCode ? <code>{entry.errorCode}</code> : "—"}</td>
                        <td>{entry.message}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </div>
      )}

      {selectedComponent && (
        <div className="xl-modal-backdrop" onClick={() => setSelectedComponent(null)}>
          <div className="xl-modal" role="dialog" aria-modal="true" onClick={(e) => e.stopPropagation()}>
            <div className="xl-modal-head">
              <div>
                <h2>{selectedComponent.displayName}</h2>
                <p>Component key: <code>{selectedComponent.key}</code></p>
              </div>
              <button type="button" className="xl-btn xl-btn--sm" onClick={() => setSelectedComponent(null)} aria-label="Close">
                <X size={16} />
              </button>
            </div>
            <div className="xl-modal-body xl-sh-stack">
              <div className="xl-detail-grid">
                <div><span>Status</span><div><StatusBadge status={selectedComponent.status} /></div></div>
                <div><span>Response Time</span><div>{selectedComponent.responseTimeMs !== null ? `${selectedComponent.responseTimeMs} ms` : "—"}</div></div>
                <div><span>Error Code</span><div>{selectedComponent.errorCode ? <code>{selectedComponent.errorCode}</code> : "None"}</div></div>
                <div><span>Last Check</span><div>{formatDateTime(overview?.summary.checkedAt)}</div></div>
              </div>
              <div className="xl-sh-detail-box">
                <h4>Diagnostic Result</h4>
                <p>{selectedComponent.message}</p>
                {selectedComponent.explanation && <p className="xl-sh-sub">{selectedComponent.explanation}</p>}
              </div>
              {selectedComponent.correctiveAction && (
                <div className="xl-sh-detail-box">
                  <h4>Suggested Corrective Action</h4>
                  <p>{selectedComponent.correctiveAction}</p>
                </div>
              )}
              <div className="xl-sh-head-actions">
                <button type="button" className="xl-btn" onClick={() => void copyDiagnostics(selectedComponent)}>
                  {copiedId === selectedComponent.key ? <Check size={15} /> : <Copy size={15} />}
                  <span>{copiedId === selectedComponent.key ? "Copied!" : "Copy Diagnostics"}</span>
                </button>
              </div>
              {selectedComponent.details && (
                <div className="xl-sh-detail-box">
                  <h4>Sanitized Telemetry Snapshot</h4>
                  <pre className="xl-sh-pre">{JSON.stringify(selectedComponent.details, null, 2)}</pre>
                </div>
              )}
              {selectedHistory.length > 0 && (
                <div className="xl-sh-detail-box">
                  <h4>Recent Status History</h4>
                  <div className="xl-table-wrap">
                    <table className="xl-table">
                      <thead>
                        <tr><th>Time</th><th>Status</th><th>Message</th></tr>
                      </thead>
                      <tbody>
                        {selectedHistory.map((item) => (
                          <tr key={item.id}>
                            <td>{formatDateTime(item.checkedAt)}</td>
                            <td><StatusBadge status={item.status} /></td>
                            <td>{item.message}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </div>
              )}
            </div>
          </div>
        </div>
      )}

      {testModalOpen && (
        <div className="xl-modal-backdrop" onClick={() => setTestModalOpen(false)}>
          <div className="xl-modal xl-sh-modal-sm" role="dialog" aria-modal="true" onClick={(e) => e.stopPropagation()}>
            <div className="xl-modal-head">
              <div>
                <h2>Send Test Notification</h2>
                <p>Confirm before dispatching a real alert test.</p>
              </div>
              <button type="button" className="xl-btn xl-btn--sm" onClick={() => setTestModalOpen(false)} aria-label="Close">
                <X size={16} />
              </button>
            </div>
            <div className="xl-modal-body xl-sh-stack">
              <label className="xl-sh-field">
                <span>Channel</span>
                <select value={testChannel} onChange={(e) => setTestChannel(e.target.value as "in_app" | "telegram" | "sms")}>
                  <option value="in_app">In-app Admin Alert</option>
                  <option value="telegram">Telegram Bot</option>
                  <option value="sms">Moolre SMS</option>
                </select>
              </label>
              {testChannel === "sms" && (
                <label className="xl-sh-field">
                  <span>Recipient Phone (+233XXXXXXXXX)</span>
                  <input
                    type="tel"
                    placeholder="+233240000000"
                    value={testRecipient}
                    onChange={(e) => setTestRecipient(e.target.value)}
                  />
                </label>
              )}
              <p className="xl-sh-muted-note">
                This will send a single live test notification over the selected channel. No customer records are affected.
              </p>
              <div className="xl-sh-head-actions">
                <button type="button" className="xl-btn" onClick={() => setTestModalOpen(false)}>Cancel</button>
                <button type="button" className="xl-btn xl-btn--primary" onClick={() => void handleSendTestNotification()} disabled={sendingTest}>
                  {sendingTest ? "Sending…" : "Confirm & Send"}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

export function SystemHealthRouterDetailPage({ admin }: { admin: AdminIdentity }) {
  const { routerId = "" } = useParams();
  const navigate = useNavigate();
  const isManager = admin.role === "owner" || admin.role === "administrator";
  const [router, setRouter] = useState<RouterHealthRecord | null>(null);
  const [logs, setLogs] = useState<Array<{ source: string; timestamp: string | null; status: string; message: string }>>([]);
  const [loading, setLoading] = useState(true);
  const [acting, setActing] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const load = useCallback(async () => {
    setError(null);
    try {
      const res = await getSystemHealthRouterDetail(routerId);
      setRouter(res.router);
      setLogs(res.logs);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Failed to load router diagnostics.");
    } finally {
      setLoading(false);
    }
  }, [routerId]);

  useEffect(() => {
    void load();
  }, [load]);

  async function runAction(action: "connection_test" | "refresh" | "reconcile_peer") {
    setActing(action);
    setError(null);
    setNotice(null);
    try {
      const res = await runSystemHealthRouterAction(routerId, action);
      if (res.router) setRouter(res.router);
      setNotice(`Completed action: ${action.replace(/_/g, " ")}.`);
      await load();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Router action failed.");
    } finally {
      setActing(null);
    }
  }

  const stages: Array<[string, boolean]> = router
    ? [
        ["Router Registered", router.stages.registered],
        ["WireGuard Peer Provisioned", router.stages.peerProvisioned],
        ["WireGuard Handshake Established", router.stages.handshakeEstablished],
        ["Router Reachable Through Tunnel", router.stages.tunnelReachable],
        ["Management API Verified", router.stages.managementApiVerified],
      ]
    : [];

  return (
    <div className="xl-page xl-sh-page">
      <div className="xl-page-head">
        <div>
          <button type="button" className="xl-btn xl-btn--sm" onClick={() => navigate("/admin/system-health")}>
            <ArrowLeft size={14} aria-hidden="true" />
            <span>Back to System Health</span>
          </button>
          <h1 style={{ marginTop: 10 }}>{router?.displayName ?? "Router Diagnostics"}</h1>
          <p>{router?.site || "Site not specified"} · Tunnel IP: <code>{router?.tunnelAddress ?? "—"}</code></p>
        </div>
        {isManager && router && (
          <div className="xl-sh-head-actions">
            <button type="button" className="xl-btn" onClick={() => void runAction("connection_test")} disabled={Boolean(acting)}>
              <RefreshCw size={14} className={acting === "connection_test" ? "xl-spin" : ""} aria-hidden="true" />
              <span>Run Connection Test</span>
            </button>
            <button type="button" className="xl-btn" onClick={() => void runAction("refresh")} disabled={Boolean(acting)}>
              Refresh Status
            </button>
            <button type="button" className="xl-btn xl-btn--primary" onClick={() => void runAction("reconcile_peer")} disabled={Boolean(acting)}>
              Reconcile WireGuard Peer
            </button>
          </div>
        )}
      </div>

      {error && (
        <div className="xl-sh-banner xl-sh-banner--bad"><ShieldAlert size={16} /><span>{error}</span></div>
      )}
      {notice && (
        <div className="xl-sh-banner xl-sh-banner--ok"><ShieldCheck size={16} /><span>{notice}</span></div>
      )}

      {loading && !router ? (
        <div className="xl-card xl-sh-empty"><RefreshCw size={18} className="xl-spin" /><span>Loading diagnostics…</span></div>
      ) : router ? (
        <div className="xl-sh-stack">
          <div className="xl-card xl-sh-panel">
            <div className="xl-sh-panel-head">
              <h2>5-Stage Connectivity Verification</h2>
              {router.fullyConnected ? (
                <span className="xl-sh-status xl-sh-status--ok"><span className="xl-sh-dot" />FULLY CONNECTED</span>
              ) : (
                <StatusBadge status={router.status} />
              )}
            </div>
            <div className="xl-sh-stages">
              {stages.map(([label, passed]) => (
                <div key={label} className={`xl-sh-stage ${passed ? "xl-sh-stage--ok" : "xl-sh-stage--bad"}`}>
                  {passed ? <CheckCircle2 size={18} aria-hidden="true" /> : <XCircle size={18} aria-hidden="true" />}
                  <span>{label}</span>
                </div>
              ))}
            </div>
            <div className="xl-sh-kv-row">
              <span>Model: <strong>{router.model || "—"}</strong></span>
              <span>RouterOS: <strong>{router.routerOsVersion || "—"}</strong></span>
              <span>Last Handshake: <strong>{formatDateTime(router.lastHandshakeAt)}</strong></span>
              <span>Transfer RX/TX: <strong>{formatBytes(router.transferRxBytes)} / {formatBytes(router.transferTxBytes)}</strong></span>
              <span>Recent Failures: <strong>{router.recentFailureCount}</strong></span>
            </div>
          </div>

          <div className="xl-card xl-sh-panel">
            <div className="xl-sh-panel-head">
              <h2><Bell size={16} aria-hidden="true" /> Diagnostic Logs</h2>
            </div>
            {logs.length === 0 ? (
              <p className="xl-sh-muted-note">No audit, command, or gateway job logs found for this router.</p>
            ) : (
              <div className="xl-table-wrap">
                <table className="xl-table">
                  <thead>
                    <tr><th>Time</th><th>Source</th><th>Status</th><th>Message</th></tr>
                  </thead>
                  <tbody>
                    {logs.map((entry, idx) => (
                      <tr key={`${entry.timestamp}-${idx}`}>
                        <td>{formatDateTime(entry.timestamp)}</td>
                        <td><code>{entry.source}</code></td>
                        <td><code>{entry.status}</code></td>
                        <td>{entry.message}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </div>
      ) : null}
    </div>
  );
}
