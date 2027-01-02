import { useCallback, useEffect, useMemo, useState } from "react";
import { Link } from "react-router-dom";
import {
  AlertTriangle,
  ChevronRight,
  CreditCard,
  Package,
  Plus,
  RefreshCw,
  Router as RouterIcon,
  Send,
  Ticket,
  Users,
} from "lucide-react";
import {
  getAdminDashboard,
  getAdminNetwork,
  getAdminNotifications,
  getAdminSettings,
  getAdminSmsBalance,
  getAdminTransactions,
  getAdminVouchers,
  type AdminDashboardData,
  type AdminNetworkRouterStatus,
  type AdminSmsBalance,
} from "../adminApi";
import type { VoucherRecord } from "../voucherApi";
import {
  formatDateTime,
  formatGhs,
  formatIsoDateKey,
  getGreeting,
  plainStatusLabel,
  statusTone,
} from "./utils";

type RangePreset = "today" | "7d" | "30d" | "custom";

interface TxRecord {
  id?: string;
  reference?: string;
  customerPhone?: string | null;
  packageName?: string | null;
  amountPesewas?: number;
  status?: string;
  activationStatus?: string;
  createdAt?: string;
}

interface ChartPoint {
  key: string;
  label: string;
  amountPesewas: number;
  count: number;
}

function buildRevenueSeries(
  transactions: TxRecord[],
  range: RangePreset,
  customStart: string,
  customEnd: string,
): { points: ChartPoint[]; totalPesewas: number; prevTotalPesewas: number | null; count: number } {
  const paid = transactions.filter((t) => t.status === "success" && t.createdAt);
  const today = new Date();
  today.setHours(0, 0, 0, 0);

  let start = new Date(today);
  let end = new Date(today);
  end.setHours(23, 59, 59, 999);

  if (range === "7d") {
    start.setDate(today.getDate() - 6);
  } else if (range === "30d") {
    start.setDate(today.getDate() - 29);
  } else if (range === "custom") {
    if (customStart) start = new Date(`${customStart}T00:00:00`);
    else start.setDate(today.getDate() - 13);
    if (customEnd) end = new Date(`${customEnd}T23:59:59.999`);
  }

  if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime()) || start > end) {
    return { points: [], totalPesewas: 0, prevTotalPesewas: null, count: 0 };
  }

  const daySpanMs = end.getTime() - start.getTime() + 1;
  const prevStart = new Date(start.getTime() - daySpanMs);
  const prevEnd = new Date(start.getTime() - 1);

  const buckets = new Map<string, ChartPoint>();
  if (range === "today") {
    for (let h = 0; h < 24; h += 3) {
      const key = `${String(h).padStart(2, "0")}`;
      buckets.set(key, { key, label: `${key}:00`, amountPesewas: 0, count: 0 });
    }
  } else {
    const cursor = new Date(start);
    cursor.setHours(0, 0, 0, 0);
    const limit = new Date(end);
    limit.setHours(0, 0, 0, 0);
    let safety = 0;
    while (cursor <= limit && safety < 180) {
      const key = formatIsoDateKey(cursor);
      buckets.set(key, {
        key,
        label: cursor.toLocaleDateString(undefined, { month: "short", day: "numeric" }),
        amountPesewas: 0,
        count: 0,
      });
      cursor.setDate(cursor.getDate() + 1);
      safety += 1;
    }
  }

  let totalPesewas = 0;
  let prevTotalPesewas = 0;
  let count = 0;

  for (const tx of paid) {
    const dt = new Date(String(tx.createdAt));
    if (Number.isNaN(dt.getTime())) continue;
    const amt = Number(tx.amountPesewas ?? 0);
    if (dt >= start && dt <= end) {
      totalPesewas += amt;
      count += 1;
      if (range === "today") {
        const slot = `${String(Math.floor(dt.getHours() / 3) * 3).padStart(2, "0")}`;
        const bucket = buckets.get(slot);
        if (bucket) {
          bucket.amountPesewas += amt;
          bucket.count += 1;
        }
      } else {
        const key = formatIsoDateKey(dt);
        const bucket = buckets.get(key);
        if (bucket) {
          bucket.amountPesewas += amt;
          bucket.count += 1;
        }
      }
    } else if (dt >= prevStart && dt <= prevEnd) {
      prevTotalPesewas += amt;
    }
  }

  return {
    points: Array.from(buckets.values()),
    totalPesewas,
    prevTotalPesewas: paid.length > 0 ? prevTotalPesewas : null,
    count,
  };
}

function RevenueSvgChart({ points }: { points: ChartPoint[] }) {
  const rawMax = Math.max(...points.map((p) => p.amountPesewas), 1);
  const maxVal = rawMax <= 100 ? 100 : Math.ceil(rawMax / 500) * 500;
  const width = 680;
  const height = 224;
  const padLeft = 66;
  const padRight = 18;
  const padTop = 18;
  const padBottom = 34;
  const plotW = width - padLeft - padRight;
  const plotH = height - padTop - padBottom;
  const count = Math.max(points.length, 1);
  const step = plotW / count;
  const barW = Math.max(6, Math.min(32, step * 0.58));
  const labelStride = Math.max(1, Math.ceil(points.length / 6));

  return (
    <svg viewBox={`0 0 ${width} ${height}`} preserveAspectRatio="xMidYMid meet" role="img" aria-label="Revenue bar chart">
      {[0, 0.5, 1].map((ratio) => {
        const y = padTop + plotH * (1 - ratio);
        const tickVal = Math.round(maxVal * ratio);
        const tickText = ratio === 0 ? "GH₵0" : `GH₵${(tickVal / 100).toLocaleString(undefined, { maximumFractionDigits: 0 })}`;
        return (
          <g key={ratio}>
            <line
              x1={padLeft}
              y1={y}
              x2={width - padRight}
              y2={y}
              stroke={ratio === 0 ? "#cbd5e1" : "#e2e8f0"}
              strokeWidth="1"
              strokeDasharray={ratio > 0 ? "3 3" : undefined}
            />
            <text
              x={padLeft - 10}
              y={y + 4}
              textAnchor="end"
              fontSize="11"
              fill="#64748b"
            >
              {tickText}
            </text>
          </g>
        );
      })}
      {points.map((pt, i) => {
        const isPositive = pt.amountPesewas > 0;
        const h = isPositive ? Math.max(5, (pt.amountPesewas / maxVal) * plotH) : 3;
        const x = padLeft + i * step + (step - barW) / 2;
        const y = padTop + plotH - h;
        const showLabel = i % labelStride === 0 || (i === points.length - 1 && (points.length - 1) % labelStride >= Math.ceil(labelStride / 2));
        return (
          <g key={pt.key}>
            <title>{`${pt.label}: ${formatGhs(pt.amountPesewas)} (${pt.count} paid)`}</title>
            <rect
              className={`xl-chart-bar${isPositive ? " xl-chart-bar--active" : ""}`}
              x={x}
              y={y}
              width={barW}
              height={h}
              rx="4"
              fill={isPositive ? "#2563eb" : "#e2e8f0"}
            />
            {showLabel ? (
              <text
                x={x + barW / 2}
                y={height - 12}
                textAnchor="middle"
                fontSize="11"
                fill="#526074"
              >
                {pt.label}
              </text>
            ) : null}
          </g>
        );
      })}
    </svg>
  );
}

export function OverviewPage() {
  const [dashboard, setDashboard] = useState<AdminDashboardData | null>(null);
  const [transactions, setTransactions] = useState<TxRecord[]>([]);
  const [routers, setRouters] = useState<AdminNetworkRouterStatus[]>([]);
  const [vouchers, setVouchers] = useState<VoucherRecord[]>([]);
  const [alerts, setAlerts] = useState<Array<{ id?: string; severity: string; title: string; message?: string; count: number }>>([]);
  const [businessName, setBusinessName] = useState("XLINK HOTSPOT");
  const [smsBalance, setSmsBalance] = useState<AdminSmsBalance | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [range, setRange] = useState<RangePreset>("7d");
  const [customStart, setCustomStart] = useState("");
  const [customEnd, setCustomEnd] = useState("");

  const loadAll = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [dash, txRes, netRes, vouchRes, notifRes, setRes, smsRes] = await Promise.allSettled([
        getAdminDashboard(),
        getAdminTransactions(),
        getAdminNetwork(),
        getAdminVouchers(),
        getAdminNotifications(),
        getAdminSettings(),
        getAdminSmsBalance(),
      ]);

      if (dash.status === "fulfilled") setDashboard(dash.value);
      else throw dash.reason;

      if (txRes.status === "fulfilled") setTransactions(txRes.value.transactions as TxRecord[]);
      if (netRes.status === "fulfilled") setRouters(netRes.value.routers ?? []);
      if (vouchRes.status === "fulfilled") setVouchers(vouchRes.value.vouchers ?? []);
      if (notifRes.status === "fulfilled") {
        setAlerts(notifRes.value.notifications as Array<{ id?: string; severity: string; title: string; message?: string; count: number }>);
      }
      if (setRes.status === "fulfilled" && typeof setRes.value.settings?.businessName === "string") {
        setBusinessName(setRes.value.settings.businessName);
      }
      if (smsRes.status === "fulfilled") setSmsBalance(smsRes.value);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Unable to load dashboard summary.");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  const series = useMemo(
    () => buildRevenueSeries(transactions, range, customStart, customEnd),
    [transactions, range, customStart, customEnd],
  );

  const pendingPayments = useMemo(
    () => transactions.filter((t) => t.status === "pending").length,
    [transactions],
  );
  const activeVouchers = useMemo(
    () => vouchers.filter((v) => v.status === "active" || v.status === "unused").length,
    [vouchers],
  );
  const unusedVouchers = useMemo(
    () => vouchers.filter((v) => v.status === "unused").length,
    [vouchers],
  );
  const connectedRouters = useMemo(
    () => routers.filter((r) => r.manageable === true && r.status === "online").length,
    [routers],
  );
  const offlineRouters = useMemo(
    () => routers.filter((r) => r.status === "offline").length,
    [routers],
  );

  const todayDateLabel = new Date().toLocaleDateString(undefined, {
    weekday: "long",
    month: "long",
    day: "numeric",
    year: "numeric",
  });

  if (loading && !dashboard) {
    return (
      <div className="xl-panel" role="status">
        <div className="xl-skeleton" style={{ width: "36%", height: 24 }} />
        <div className="xl-skeleton" style={{ width: "100%", height: 110 }} />
        <div className="xl-skeleton" style={{ width: "100%", height: 180 }} />
      </div>
    );
  }

  if (error) {
    return (
      <div className="xl-notice xl-notice--error" role="alert">
        <div className="xl-notice-body">
          <AlertTriangle size={18} aria-hidden="true" />
          <span>{error}</span>
        </div>
        <button type="button" className="xl-btn xl-btn--sm" onClick={() => void loadAll()}>
          Try again
        </button>
      </div>
    );
  }

  if (!dashboard) return null;

  const { summary } = dashboard;
  const activeAlerts = alerts.filter((a) => {
    const id = a.id ?? "";
    return id.startsWith("activation") || id.startsWith("offline") || id.startsWith("failed") || a.severity === "high";
  });

  const deltaLabel =
    series.prevTotalPesewas === null
      ? null
      : series.prevTotalPesewas === 0
        ? series.totalPesewas > 0
          ? "Up from GH₵0.00 in previous period"
          : "No change from previous period"
        : `${series.totalPesewas >= series.prevTotalPesewas ? "+" : ""}${Math.round(((series.totalPesewas - series.prevTotalPesewas) / series.prevTotalPesewas) * 100)}% vs previous period`;

  return (
    <>
      <div className="xl-page-head">
        <div>
          <h1>{getGreeting()}</h1>
          <p>
            {businessName} · {todayDateLabel}
          </p>
        </div>
        <div className="xl-page-actions">
          <button type="button" className="xl-btn" onClick={() => void loadAll()} disabled={loading}>
            <RefreshCw size={15} aria-hidden="true" />
            Refresh
          </button>
          <Link to="/admin/routers" className="xl-btn xl-btn--primary">
            <Plus size={15} aria-hidden="true" />
            Add router
          </Link>
        </div>
      </div>

      {/* Quick actions */}
      <div className="xl-quick-row" aria-label="Quick actions">
        <Link to="/admin/vouchers" className="xl-btn xl-quick-btn xl-quick-btn--blue">
          <Ticket size={15} aria-hidden="true" />
          Generate vouchers
        </Link>
        <Link to="/admin/packages" className="xl-btn xl-quick-btn xl-quick-btn--indigo">
          <Package size={15} aria-hidden="true" />
          Add package
        </Link>
        <Link to="/admin/customers" className="xl-btn xl-quick-btn xl-quick-btn--teal">
          <Users size={15} aria-hidden="true" />
          View customers
        </Link>
        <Link to="/admin/payments" className="xl-btn xl-quick-btn xl-quick-btn--emerald">
          <CreditCard size={15} aria-hidden="true" />
          View payments
        </Link>
        <Link to="/admin/sms" className="xl-btn xl-quick-btn xl-quick-btn--blue">
          <Send size={15} aria-hidden="true" />
          <span className="xl-tabular">
            {smsBalance?.available && smsBalance.balance !== null
              ? `SMS bundle: ${smsBalance.balance.toLocaleString()} ${smsBalance.unit}`
              : "SMS bundle"}
          </span>
        </Link>
      </div>

      {/* Needs attention */}
      {(activeAlerts.length > 0 || offlineRouters > 0 || (vouchers.length > 0 && unusedVouchers < 5) || Boolean(smsBalance?.available && smsBalance.isLow)) && (
        <section className="xl-notice xl-notice--warn" role="status" aria-label="Items needing attention">
          <div className="xl-notice-body">
            <AlertTriangle size={18} aria-hidden="true" style={{ flexShrink: 0, marginTop: 1 }} />
            <div>
              <strong>Needs attention</strong>
              <div style={{ marginTop: 4, display: "grid", gap: 2 }}>
                {activeAlerts.slice(0, 3).map((alert, idx) => (
                  <span key={alert.id ?? idx}>
                    {alert.title}
                    {alert.count > 1 ? ` (${alert.count})` : ""}
                  </span>
                ))}
                {activeAlerts.length === 0 && offlineRouters > 0 && (
                  <span>
                    {offlineRouters} {offlineRouters === 1 ? "router is" : "routers are"} currently offline.
                  </span>
                )}
                {vouchers.length > 0 && unusedVouchers < 5 && (
                  <span>Low voucher stock: only {unusedVouchers} unused vouchers left.</span>
                )}
                {smsBalance?.available && smsBalance.isLow && (
                  <span>
                    {smsBalance.balance === 0
                      ? "SMS bundle is empty — top up on Moolre."
                      : `Low SMS bundle: ${smsBalance.balance?.toLocaleString()} ${smsBalance.unit} remaining.`}
                  </span>
                )}
              </div>
            </div>
          </div>
          <Link to="/admin/notifications" className="xl-btn xl-btn--sm">
            Review alerts
          </Link>
        </section>
      )}

      {/* 6 Business Metrics */}
      <section className="xl-kpi-strip" aria-label="Business summary">
        <Link to="/admin/payments" className="xl-kpi xl-kpi--emerald">
          <div className="xl-kpi-head">
            <span className="xl-kpi-label">Revenue today</span>
            <span className="xl-kpi-icon" aria-hidden="true"><CreditCard size={15} /></span>
          </div>
          <strong className="xl-kpi-value">{formatGhs(summary.revenueTodayPesewas)}</strong>
          <span className="xl-kpi-sub">
            {summary.paymentsToday ?? 0} paid · {formatGhs(summary.revenueMonthPesewas)} this month
          </span>
        </Link>
        <Link to="/admin/customers" className="xl-kpi xl-kpi--blue">
          <div className="xl-kpi-head">
            <span className="xl-kpi-label">Active customers</span>
            <span className="xl-kpi-icon" aria-hidden="true"><Users size={15} /></span>
          </div>
          <strong className="xl-kpi-value">{summary.activeSessions}</strong>
          <span className="xl-kpi-sub">Active Wi-Fi sessions</span>
        </Link>
        <Link to="/admin/customers" className="xl-kpi xl-kpi--indigo">
          <div className="xl-kpi-head">
            <span className="xl-kpi-label">Total customers</span>
            <span className="xl-kpi-icon" aria-hidden="true"><Users size={15} /></span>
          </div>
          <strong className="xl-kpi-value">{summary.totalCustomers}</strong>
          <span className="xl-kpi-sub">Registered customer accounts</span>
        </Link>
        <Link to="/admin/vouchers" className="xl-kpi xl-kpi--amber">
          <div className="xl-kpi-head">
            <span className="xl-kpi-label">Active vouchers</span>
            <span className="xl-kpi-icon" aria-hidden="true"><Ticket size={15} /></span>
          </div>
          <strong className="xl-kpi-value">{activeVouchers}</strong>
          <span className={`xl-kpi-sub${vouchers.length > 0 && unusedVouchers < 5 ? " xl-kpi-sub--warn" : ""}`}>
            {unusedVouchers} unused ready to sell
          </span>
        </Link>
        <Link to="/admin/routers" className="xl-kpi xl-kpi--teal">
          <div className="xl-kpi-head">
            <span className="xl-kpi-label">Connected routers</span>
            <span className="xl-kpi-icon" aria-hidden="true"><RouterIcon size={15} /></span>
          </div>
          <strong className="xl-kpi-value">
            {connectedRouters} / {summary.totalRouters}
          </strong>
          <span className={`xl-kpi-sub${offlineRouters > 0 ? " xl-kpi-sub--bad" : ""}`}>
            {connectedRouters === 0 && summary.totalRouters > 0
              ? "Not yet verified remotely"
              : offlineRouters > 0
                ? `${offlineRouters} offline`
                : summary.totalRouters === 0
                  ? "No routers added yet"
                  : "Management API verified"}
          </span>
        </Link>
        <Link to="/admin/payments" className="xl-kpi xl-kpi--rose">
          <div className="xl-kpi-head">
            <span className="xl-kpi-label">Pending payments</span>
            <span className="xl-kpi-icon" aria-hidden="true"><AlertTriangle size={15} /></span>
          </div>
          <strong className="xl-kpi-value">{pendingPayments}</strong>
          <span className={`xl-kpi-sub${summary.failedTransactions > 0 ? " xl-kpi-sub--warn" : ""}`}>
            {summary.failedTransactions} failed total
          </span>
        </Link>
      </section>

      {/* Revenue chart + Router status */}
      <div className="xl-grid-2">
        <section className="xl-panel">
          <div className="xl-panel-head">
            <div>
              <h2>Revenue overview</h2>
              <p>Verified successful payments only.</p>
            </div>
            <div className="xl-tabs" role="tablist" aria-label="Revenue period">
              {([
                ["today", "Today"],
                ["7d", "7 days"],
                ["30d", "30 days"],
                ["custom", "Custom"],
              ] as const).map(([key, label]) => (
                <button
                  key={key}
                  type="button"
                  role="tab"
                  aria-selected={range === key}
                  className={`xl-tab${range === key ? " xl-tab--active" : ""}`}
                  onClick={() => setRange(key)}
                >
                  {label}
                </button>
              ))}
            </div>
          </div>

          {range === "custom" && (
            <div className="xl-toolbar">
              <label className="xl-field" style={{ flex: "0 1 170px" }}>
                <span className="xl-help">Start date</span>
                <input
                  type="date"
                  className="xl-input"
                  value={customStart}
                  onChange={(e) => setCustomStart(e.target.value)}
                />
              </label>
              <label className="xl-field" style={{ flex: "0 1 170px" }}>
                <span className="xl-help">End date</span>
                <input
                  type="date"
                  className="xl-input"
                  value={customEnd}
                  onChange={(e) => setCustomEnd(e.target.value)}
                />
              </label>
            </div>
          )}

          <div className="xl-chart-summary">
            <strong className="xl-chart-total">{formatGhs(series.totalPesewas)}</strong>
            <span className="xl-chart-caption">
              {series.count} paid {series.count === 1 ? "order" : "orders"}
              {deltaLabel ? ` · ${deltaLabel}` : ""}
            </span>
          </div>

          {series.count > 0 ? (
            <div className="xl-chart">
              <RevenueSvgChart points={series.points} />
            </div>
          ) : (
            <div className="xl-empty">
              <strong>No paid sales in this period</strong>
              <p>Verified Paystack and Mobile Money purchases will appear here automatically.</p>
            </div>
          )}
        </section>

        <section className="xl-panel xl-panel--flush">
          <div className="xl-panel-head">
            <div>
              <h2>Routers</h2>
              <p>Connection is only marked verified once the router responds.</p>
            </div>
            <Link to="/admin/routers" className="xl-panel-link">
              Manage <ChevronRight size={14} aria-hidden="true" />
            </Link>
          </div>
          {routers.length > 0 ? (
            <div className="xl-list">
              {routers.slice(0, 6).map((router) => {
                const isVerified = router.manageable === true && router.status === "online";
                const statusText = isVerified
                  ? "Connected"
                  : router.tunnelStatus === "connected"
                    ? "Tunnel up · API pending"
                    : router.status === "offline"
                      ? "Offline"
                      : "Not verified";
                const tone = isVerified ? "ok" : router.status === "offline" ? "bad" : "warn";
                return (
                  <div className="xl-list-row" key={router.id}>
                    <div className="xl-list-main">
                      <strong>{router.name}</strong>
                      <span>
                        {router.vendor === "mikrotik" ? "MikroTik" : router.vendor ?? "Router"}
                        {router.model ? ` · ${router.model}` : ""}
                      </span>
                    </div>
                    <div className="xl-list-side">
                      <span className={`xl-status xl-status--${tone}`}>{statusText}</span>
                      <span className="xl-cell-sub">
                        {router.lastHealthCheckAt ? formatDateTime(router.lastHealthCheckAt) : "No check yet"}
                      </span>
                    </div>
                  </div>
                );
              })}
            </div>
          ) : (
            <div className="xl-empty">
              <RouterIcon size={22} aria-hidden="true" />
              <strong>No routers added yet</strong>
              <p>Use the two-step setup wizard to connect your first MikroTik router.</p>
              <Link to="/admin/routers" className="xl-btn xl-btn--primary xl-btn--sm">
                Add router
              </Link>
            </div>
          )}
        </section>
      </div>

      {/* Recent activity + Top buyers */}
      <div className="xl-grid-2">
        <section className="xl-panel xl-panel--flush">
          <div className="xl-panel-head">
            <div>
              <h2>Recent activity</h2>
              <p>Latest payments and order updates.</p>
            </div>
            <Link to="/admin/payments" className="xl-panel-link">
              View all <ChevronRight size={14} aria-hidden="true" />
            </Link>
          </div>
          {dashboard.recentTransactions.length > 0 ? (
            <div className="xl-list">
              {dashboard.recentTransactions.slice(0, 8).map((tx) => (
                <div className="xl-list-row" key={tx.reference}>
                  <div className="xl-list-main">
                    <strong>
                      {tx.packageName ?? "Hotspot package"} · {tx.customerPhone ?? "Customer"}
                    </strong>
                    <span className="xl-mono">
                      {tx.reference} · {formatDateTime(tx.createdAt)}
                    </span>
                  </div>
                  <div className="xl-list-side">
                    <strong className="xl-tabular">{formatGhs(tx.amountPesewas)}</strong>
                    <span className={`xl-status xl-status--${statusTone(tx.status)}`}>
                      {plainStatusLabel(tx.status)}
                    </span>
                  </div>
                </div>
              ))}
            </div>
          ) : (
            <div className="xl-empty">
              <strong>No activity yet</strong>
              <p>Customer payments, voucher purchases, and connection updates will appear here.</p>
            </div>
          )}
        </section>

        <section className="xl-panel xl-panel--flush">
          <div className="xl-panel-head">
            <div>
              <h2>Top buyers</h2>
              <p>Customers ranked by verified spend.</p>
            </div>
            <Link to="/admin/customers" className="xl-panel-link">
              Customers <ChevronRight size={14} aria-hidden="true" />
            </Link>
          </div>
          {dashboard.topBuyers.length > 0 ? (
            <div className="xl-list">
              {dashboard.topBuyers.slice(0, 6).map((buyer, index) => (
                <div className="xl-list-row" key={buyer.buyerPhone}>
                  <div className="xl-list-main">
                    <strong>
                      {index + 1}. {buyer.buyerPhone}
                    </strong>
                    <span>
                      {buyer.purchaseCount} {buyer.purchaseCount === 1 ? "order" : "orders"}
                    </span>
                  </div>
                  <div className="xl-list-side">
                    <strong className="xl-tabular">{formatGhs(buyer.totalSpentPesewas)}</strong>
                  </div>
                </div>
              ))}
            </div>
          ) : (
            <div className="xl-empty">
              <strong>No purchases yet</strong>
              <p>Top customers will show once paid orders are recorded.</p>
            </div>
          )}
          <div style={{ padding: "12px 20px", borderTop: "1px solid var(--xl-line)", fontSize: 12, color: "var(--xl-muted)" }}>
            Customer compensation tracked: <strong className="xl-tabular" style={{ color: "var(--xl-ink)" }}>{formatGhs(summary.compensationTrackedPesewas)}</strong> ({summary.customerCompensationRatePercent}% rate, reporting only).
          </div>
        </section>
      </div>
    </>
  );
}
