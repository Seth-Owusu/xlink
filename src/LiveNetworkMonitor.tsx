import { useEffect, useMemo, useRef, useState } from "react";
import {
  Activity,
  AlertTriangle,
  ArrowDown,
  ArrowUp,
  CheckCircle2,
  Clock3,
  Cpu,
  Eye,
  Globe,
  HardDrive,
  Info,
  Laptop,
  Lock,
  Monitor,
  Network,
  RefreshCw,
  Router as RouterIcon,
  ShieldCheck,
  Sliders,
  Smartphone,
  Tablet,
  UserMinus,
  Wifi,
  X,
} from "lucide-react";
import type {
  ActivityEvent,
  AdminIdentity,
  HistoryPoint,
  LiveDevice,
  LiveNetworkSnapshot,
  RecentlyDisconnectedDevice,
} from "./adminApi";
import {
  blockLiveDevice,
  disconnectLiveDevice,
  extendLiveDevice,
  getLiveDeviceHistory,
  getLiveNetworkSnapshot,
  subscribeLiveNetworkStream,
  testRouterConnection,
  updateNetworkThresholds,
} from "./adminApi";

export function formatSpeed(bps: number | null | undefined): string {
  if (bps == null || isNaN(bps) || bps <= 0) return "0 bps";
  if (bps < 1000) return `${Math.round(bps)} bps`;
  if (bps < 1000 * 1000) return `${(bps / 1000).toFixed(1)} Kbps`;
  return `${(bps / (1000 * 1000)).toFixed(2)} Mbps`;
}

export function formatBytes(bytes: number | null | undefined): string {
  if (bytes == null || isNaN(bytes) || bytes <= 0) return "0 B";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

export function formatRelativeTime(isoString: string): string {
  if (!isoString) return "—";
  const date = new Date(isoString);
  const diffSec = Math.floor((Date.now() - date.getTime()) / 1000);
  if (diffSec < 5) return "Just now";
  if (diffSec < 60) return `${diffSec}s ago`;
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHours = Math.floor(diffMin / 60);
  if (diffHours < 24) return `${diffHours}h ago`;
  return date.toLocaleDateString();
}

function formatDuration(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds <= 0) return "0s";
  const wholeSeconds = Math.floor(seconds);
  if (wholeSeconds < 60) return `${wholeSeconds}s`;
  const minutes = Math.floor(wholeSeconds / 60);
  if (minutes < 60) return `${minutes}m ${wholeSeconds % 60}s`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ${minutes % 60}m`;
  const days = Math.floor(hours / 24);
  return `${days}d ${hours % 24}h`;
}

function useAnimatedNumber(target: number, duration = 500): number {
  const [value, setValue] = useState(target);
  const prevRef = useRef(target);

  useEffect(() => {
    if (typeof window !== "undefined" && window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
      setValue(target);
      prevRef.current = target;
      return;
    }
    const startVal = prevRef.current;
    const diff = target - startVal;
    if (diff === 0) {
      setValue(target);
      return;
    }
    const startTime = performance.now();
    let rafId: number;

    const step = (now: number) => {
      const elapsed = now - startTime;
      const progress = Math.min(elapsed / duration, 1);
      const ease = 1 - Math.pow(1 - progress, 3);
      const next = Math.round(startVal + diff * ease);
      setValue(next);
      if (progress < 1) {
        rafId = requestAnimationFrame(step);
      } else {
        setValue(target);
        prevRef.current = target;
      }
    };

    rafId = requestAnimationFrame(step);
    return () => cancelAnimationFrame(rafId);
  }, [target, duration]);

  return value;
}

function DeviceIcon({ type }: { type: LiveDevice["deviceType"] }) {
  switch (type) {
    case "smartphone":
      return <Smartphone size={16} aria-label="Smartphone" />;
    case "laptop":
      return <Laptop size={16} aria-label="Laptop" />;
    case "tablet":
      return <Tablet size={16} aria-label="Tablet" />;
    case "desktop":
      return <Monitor size={16} aria-label="Desktop" />;
    case "network":
      return <RouterIcon size={16} aria-label="Network device" />;
    default:
      return <HardDrive size={16} aria-label="Device" />;
  }
}

// Live Metric Card with animated number transition
function MetricCard({
  label,
  value,
  unit,
  numericValue,
  icon: Icon,
  badge,
  badgeType = "neutral",
  isUnavailable = false,
  unavailableNote,
}: {
  label: string;
  value?: string;
  unit?: string;
  numericValue?: number;
  icon: typeof Activity;
  badge?: string;
  badgeType?: "success" | "warning" | "danger" | "neutral";
  isUnavailable?: boolean;
  unavailableNote?: string;
}) {
  const animatedNumber = useAnimatedNumber(numericValue ?? 0);
  const displayValue = numericValue !== undefined ? animatedNumber.toLocaleString() : value ?? "—";

  return (
    <article className={`live-metric-card${isUnavailable ? " live-metric-card--unavailable" : ""}`}>
      <div className="live-metric-header">
        <span className="live-metric-label">{label}</span>
        <div className="live-metric-header-right">
          {badge && (
            <span className={`live-status-pill live-status-pill--${badgeType}`}>
              {badgeType === "success" && <span className="live-pulse-dot" aria-hidden="true" />}
              {badge}
            </span>
          )}
          <Icon size={16} className="live-metric-icon" aria-hidden="true" />
        </div>
      </div>
      <div className="live-metric-body">
        {isUnavailable ? (
          <div className="live-metric-unavailable">
            <strong>Unavailable</strong>
            <span>{unavailableNote || "Router offline or unconfigured"}</span>
          </div>
        ) : (
          <div className="live-metric-value-wrap">
            <strong className="live-metric-value">{displayValue}</strong>
            {unit && <span className="live-metric-unit">{unit}</span>}
          </div>
        )}
      </div>
    </article>
  );
}

// Interactive SVG Traffic Chart
function LiveTrafficChart({
  history,
  range,
  onRangeChange,
}: {
  history: { "5m": HistoryPoint[]; "30m": HistoryPoint[]; "1h": HistoryPoint[]; "24h": HistoryPoint[] };
  range: "5m" | "30m" | "1h" | "24h";
  onRangeChange: (range: "5m" | "30m" | "1h" | "24h") => void;
}) {
  const [metricMode, setMetricMode] = useState<"bandwidth" | "sessions">("bandwidth");
  const [hoverIndex, setHoverIndex] = useState<number | null>(null);

  const points = useMemo(() => history[range] || [], [history, range]);

  // Chart dimensions
  const width = 640;
  const height = 180;
  const padLeft = 55;
  const padRight = 20;
  const padTop = 15;
  const padBottom = 25;

  const chartW = width - padLeft - padRight;
  const chartH = height - padTop - padBottom;

  const maxVal = useMemo(() => {
    if (points.length === 0) return metricMode === "bandwidth" ? 1000000 : 10;
    if (metricMode === "bandwidth") {
      const highest = Math.max(...points.map((p) => Math.max(p.downloadSpeedBps, p.uploadSpeedBps)), 1000);
      return Math.ceil(highest * 1.25);
    } else {
      const highest = Math.max(...points.map((p) => Math.max(p.activeUsers, p.activeSessions)), 1);
      return Math.ceil(highest * 1.3);
    }
  }, [points, metricMode]);

  // Path generators
  const { downloadPath, downloadAreaPath, uploadPath, uploadAreaPath, sessionsPath, usersPath } = useMemo(() => {
    if (points.length < 2) {
      return {
        downloadPath: "",
        downloadAreaPath: "",
        uploadPath: "",
        uploadAreaPath: "",
        sessionsPath: "",
        usersPath: "",
      };
    }

    const n = points.length;
    const xStep = chartW / (n - 1);

    const getX = (i: number) => padLeft + i * xStep;
    const getY = (val: number) => padTop + chartH - (Math.min(val, maxVal) / maxVal) * chartH;

    const buildLine = (getter: (p: HistoryPoint) => number) =>
      points.map((p, i) => `${i === 0 ? "M" : "L"} ${getX(i).toFixed(1)} ${getY(getter(p)).toFixed(1)}`).join(" ");

    const buildArea = (getter: (p: HistoryPoint) => number) => {
      const line = buildLine(getter);
      const lastX = getX(n - 1);
      const firstX = getX(0);
      const zeroY = padTop + chartH;
      return `${line} L ${lastX.toFixed(1)} ${zeroY} L ${firstX.toFixed(1)} ${zeroY} Z`;
    };

    return {
      downloadPath: buildLine((p) => p.downloadSpeedBps),
      downloadAreaPath: buildArea((p) => p.downloadSpeedBps),
      uploadPath: buildLine((p) => p.uploadSpeedBps),
      uploadAreaPath: buildArea((p) => p.uploadSpeedBps),
      sessionsPath: buildLine((p) => p.activeSessions),
      usersPath: buildLine((p) => p.activeUsers),
    };
  }, [points, chartW, chartH, maxVal]);

  const samplingIntervalText =
    range === "5m" ? "5s sampling" : range === "30m" ? "30s sampling" : range === "1h" ? "1m sampling" : "15m sampling";

  return (
    <section className="live-panel live-chart-panel" aria-label="Network Traffic Charts">
      <div className="live-panel-header">
        <div className="live-panel-title">
          <Activity size={18} className="live-panel-icon" />
          <h2>Live Traffic & Sessions</h2>
          <span className="live-source-tag">MikroTik RouterOS Telemetry</span>
        </div>
        <div className="live-chart-controls">
          <div className="live-chart-metric-toggle" role="group" aria-label="Metric toggle">
            <button
              type="button"
              className={`live-toggle-btn${metricMode === "bandwidth" ? " live-toggle-btn--active" : ""}`}
              onClick={() => setMetricMode("bandwidth")}
            >
              Bandwidth (Rate)
            </button>
            <button
              type="button"
              className={`live-toggle-btn${metricMode === "sessions" ? " live-toggle-btn--active" : ""}`}
              onClick={() => setMetricMode("sessions")}
            >
              Users & Sessions
            </button>
          </div>
          <div className="live-range-selector" role="group" aria-label="Time range">
            {(["5m", "30m", "1h", "24h"] as const).map((r) => (
              <button
                key={r}
                type="button"
                className={`live-range-btn${range === r ? " live-range-btn--active" : ""}`}
                onClick={() => onRangeChange(r)}
              >
                {r}
              </button>
            ))}
          </div>
        </div>
      </div>

      <div className="live-chart-body">
        {points.length === 0 ? (
          <div className="live-chart-empty">Collecting real MikroTik traffic telemetry…</div>
        ) : (
          <div className="live-svg-wrap">
            <svg
              className="live-traffic-svg"
              viewBox={`0 0 ${width} ${height}`}
              preserveAspectRatio="none"
              onMouseLeave={() => setHoverIndex(null)}
              onMouseMove={(e) => {
                const rect = e.currentTarget.getBoundingClientRect();
                const mouseX = ((e.clientX - rect.left) / rect.width) * width;
                if (mouseX >= padLeft && mouseX <= width - padRight) {
                  const frac = (mouseX - padLeft) / chartW;
                  const idx = Math.round(frac * (points.length - 1));
                  setHoverIndex(Math.max(0, Math.min(points.length - 1, idx)));
                }
              }}
            >
              {/* Y Grid lines and labels */}
              {[0, 0.5, 1].map((frac) => {
                const y = padTop + chartH * (1 - frac);
                const labelVal = maxVal * frac;
                const formatted = metricMode === "bandwidth" ? formatSpeed(labelVal) : Math.round(labelVal).toString();
                return (
                  <g key={frac}>
                    <line x1={padLeft} y1={y} x2={width - padRight} y2={y} className="live-chart-grid-line" />
                    <text x={padLeft - 8} y={y + 3} className="live-chart-axis-label" textAnchor="end">
                      {formatted}
                    </text>
                  </g>
                );
              })}

              {/* Time bounds */}
              <text x={padLeft} y={height - 6} className="live-chart-axis-label" textAnchor="start">
                -{range}
              </text>
              <text x={width - padRight} y={height - 6} className="live-chart-axis-label" textAnchor="end">
                Now
              </text>

              {/* Data paths */}
              {metricMode === "bandwidth" ? (
                <>
                  <path d={downloadAreaPath} className="live-chart-area-download" />
                  <path d={downloadPath} className="live-chart-line-download" />
                  <path d={uploadAreaPath} className="live-chart-area-upload" />
                  <path d={uploadPath} className="live-chart-line-upload" />
                </>
              ) : (
                <>
                  <path d={sessionsPath} className="live-chart-line-sessions" />
                  <path d={usersPath} className="live-chart-line-users" />
                </>
              )}

              {/* Hover crosshair line */}
              {hoverIndex !== null && points[hoverIndex] && (
                <line
                  x1={padLeft + (hoverIndex / (points.length - 1)) * chartW}
                  y1={padTop}
                  x2={padLeft + (hoverIndex / (points.length - 1)) * chartW}
                  y2={padTop + chartH}
                  className="live-chart-crosshair"
                />
              )}
            </svg>

            {/* Hover Tooltip Overlay */}
            {hoverIndex !== null && points[hoverIndex] && (
              <div
                className="live-chart-tooltip"
                style={{
                  left: `${((padLeft + (hoverIndex / (points.length - 1)) * chartW) / width) * 100}%`,
                }}
              >
                <div className="live-tooltip-time">
                  {new Date(points[hoverIndex].timestamp).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" })}
                </div>
                {metricMode === "bandwidth" ? (
                  <>
                    <div className="live-tooltip-row live-tooltip-row--download">
                      <span>Download:</span>
                      <strong>{formatSpeed(points[hoverIndex].downloadSpeedBps)}</strong>
                    </div>
                    <div className="live-tooltip-row live-tooltip-row--upload">
                      <span>Upload:</span>
                      <strong>{formatSpeed(points[hoverIndex].uploadSpeedBps)}</strong>
                    </div>
                  </>
                ) : (
                  <>
                    <div className="live-tooltip-row live-tooltip-row--sessions">
                      <span>Active sessions:</span>
                      <strong>{points[hoverIndex].activeSessions}</strong>
                    </div>
                    <div className="live-tooltip-row live-tooltip-row--users">
                      <span>Unique users:</span>
                      <strong>{points[hoverIndex].activeUsers}</strong>
                    </div>
                  </>
                )}
              </div>
            )}
          </div>
        )}

        <div className="live-chart-footer">
          <div className="live-chart-legend">
            {metricMode === "bandwidth" ? (
              <>
                <span className="live-legend-item">
                  <span className="live-legend-dot live-legend-dot--download" /> Download (Rate)
                </span>
                <span className="live-legend-item">
                  <span className="live-legend-dot live-legend-dot--upload" /> Upload (Rate)
                </span>
              </>
            ) : (
              <>
                <span className="live-legend-item">
                  <span className="live-legend-dot live-legend-dot--sessions" /> Hotspot Sessions
                </span>
                <span className="live-legend-item">
                  <span className="live-legend-dot live-legend-dot--users" /> Authenticated Users
                </span>
              </>
            )}
          </div>
          <span className="live-chart-interval">{samplingIntervalText}</span>
        </div>
      </div>
    </section>
  );
}

// Network Capacity and Health Widget
function NetworkHealthCard({
  health,
  onConfigureThresholds,
  canManage,
}: {
  health: LiveNetworkSnapshot["health"];
  onConfigureThresholds: () => void;
  canManage: boolean;
}) {
  const routerOnline = health.routerStatus === "online";
  const capacityUsed = health.capacityUtilization ?? 0;
  const cpuLoad = health.cpuLoad ?? 0;
  const memUsed = health.memoryUsedPercent ?? 0;

  return (
    <section className="live-panel live-health-panel" aria-label="Network Health & Capacity">
      <div className="live-panel-header">
        <div className="live-panel-title">
          <Cpu size={18} className="live-panel-icon" />
          <h2>Network Capacity & Health</h2>
        </div>
        {canManage && (
          <button
            type="button"
            className="admin-table-action-button live-thresholds-btn"
            onClick={onConfigureThresholds}
          >
            <Sliders size={14} /> Configure thresholds
          </button>
        )}
      </div>

      {health.warnings.length > 0 && (
        <div className="live-warning-banner" role="alert">
          <AlertTriangle size={16} className="live-warning-icon" />
          <div className="live-warning-text">
            {health.warnings.map((w, i) => (
              <span key={i}>{w}</span>
            ))}
          </div>
        </div>
      )}

      <div className="live-health-grid">
        {/* Capacity utilization */}
        <div className="live-health-metric">
          <div className="live-health-metric-top">
            <span>Target Capacity ({health.capacityTarget} devices)</span>
            <strong>{routerOnline ? `${capacityUsed}%` : "—"}</strong>
          </div>
          <div className="live-progress-bar">
            <div
              className={`live-progress-fill${health.isCapacityWarning ? " live-progress-fill--warning" : ""}`}
              style={{ width: `${Math.min(100, capacityUsed)}%` }}
            />
          </div>
        </div>

        {/* Router CPU */}
        <div className="live-health-metric">
          <div className="live-health-metric-top">
            <span>Router CPU Load</span>
            <strong>{routerOnline && health.cpuLoad != null ? `${cpuLoad}%` : "—"}</strong>
          </div>
          <div className="live-progress-bar">
            <div
              className={`live-progress-fill${health.isCpuWarning ? " live-progress-fill--warning" : ""}`}
              style={{ width: `${Math.min(100, cpuLoad)}%` }}
            />
          </div>
        </div>

        {/* Router Memory */}
        <div className="live-health-metric">
          <div className="live-health-metric-top">
            <span>Router Memory Used</span>
            <strong>{routerOnline && health.memoryUsedPercent != null ? `${memUsed}%` : "—"}</strong>
          </div>
          <div className="live-progress-bar">
            <div
              className={`live-progress-fill${health.isMemoryWarning ? " live-progress-fill--warning" : ""}`}
              style={{ width: `${Math.min(100, memUsed)}%` }}
            />
          </div>
        </div>

        {/* Access point inventory */}
        <div className="live-health-metric">
          <div className="live-health-metric-top">
            <span>Access Point Status</span>
            <span className="live-status-pill live-status-pill--neutral">Not Configured</span>
          </div>
          <p className="live-subtext">Physical AP inventory not detected or mapped.</p>
        </div>
      </div>

      <div className="live-health-specs">
        <div className="live-spec-item">
          <span>Identity:</span>
          <strong>{health.identity || "Unknown"}</strong>
        </div>
        <div className="live-spec-item">
          <span>Board & OS:</span>
          <strong>{health.boardName ? `${health.boardName} (v${health.routerOsVersion || "?"})` : "—"}</strong>
        </div>
        <div className="live-spec-item">
          <span>Uptime:</span>
          <strong>{health.routerUptime || "—"}</strong>
        </div>
        <div className="live-spec-item">
          <span>API Latency:</span>
          <strong>{health.latencyMs != null ? `${health.latencyMs} ms` : "—"}</strong>
        </div>
        <div className="live-spec-item">
          <span>WAN Interface:</span>
          <strong className={
            health.wanStatus === "up"
              ? "live-text-success"
              : health.wanStatus === "down"
                ? "live-text-danger"
                : ""
          }>
            {health.wanInterface ? `${health.wanInterface} · ${health.wanStatus.toUpperCase()}` : "Unknown"}
          </strong>
        </div>
        <div className="live-spec-item">
          <span>LAN Interface:</span>
          <strong className={
            health.lanStatus === "up"
              ? "live-text-success"
              : health.lanStatus === "down"
                ? "live-text-danger"
                : ""
          }>
            {health.lanInterface ? `${health.lanInterface} · ${health.lanStatus.toUpperCase()}` : "Unknown"}
          </strong>
        </div>
        <div className="live-spec-item">
          <span>Hotspot server:</span>
          <strong>{health.hotspotServer ? `${health.hotspotServer} · ${health.hotspotServerStatus}` : "Unknown"}</strong>
        </div>
      </div>
    </section>
  );
}

// Live Connected Devices Table
function LiveDevicesTable({
  devices,
  recentlyDisconnected,
  onViewDetails,
  onDisconnect,
  onBlock,
  onExtend,
  actionBusy,
  canManage,
}: {
  devices: LiveDevice[];
  recentlyDisconnected: RecentlyDisconnectedDevice[];
  onViewDetails: (device: LiveDevice) => void;
  onDisconnect: (device: LiveDevice) => void;
  onBlock: (device: LiveDevice) => void;
  onExtend: (device: LiveDevice) => void;
  actionBusy: boolean;
  canManage: boolean;
}) {
  const [filterTab, setFilterTab] = useState<"all" | "online" | "disconnected" | "expired" | "high_usage">("all");
  const [search, setSearch] = useState("");

  const counts = useMemo(() => {
    return {
      all: devices.length + recentlyDisconnected.length,
      online: devices.filter((d) => d.status === "online").length,
      disconnected: recentlyDisconnected.length,
      expired: devices.filter((d) => d.isExpired).length,
      high_usage: devices.filter((d) => d.isHighUsage).length,
    };
  }, [devices, recentlyDisconnected]);

  const filteredDevices = useMemo(() => {
    if (filterTab === "disconnected") return [];
    return devices.filter((d) => {
      if (filterTab === "online" && d.status !== "online") return false;
      if (filterTab === "expired" && !d.isExpired) return false;
      if (filterTab === "high_usage" && !d.isHighUsage) return false;
      if (search.trim()) {
        const q = search.toLowerCase();
        return (
          d.deviceName.toLowerCase().includes(q) ||
          d.macAddress.toLowerCase().includes(q) ||
          d.ipAddress.toLowerCase().includes(q) ||
          d.username.toLowerCase().includes(q) ||
          (d.customerPhone && d.customerPhone.includes(q)) ||
          d.packageName.toLowerCase().includes(q)
        );
      }
      return true;
    });
  }, [devices, filterTab, search]);

  const filteredDisconnected = useMemo(() => {
    if (filterTab !== "all" && filterTab !== "disconnected") return [];
    return recentlyDisconnected.filter((d) => {
      if (search.trim()) {
        return d.username.toLowerCase().includes(search.toLowerCase());
      }
      return true;
    });
  }, [recentlyDisconnected, filterTab, search]);

  return (
    <section className="live-panel live-devices-panel" aria-label="Connected Devices">
      <div className="live-panel-header">
        <div className="live-panel-title">
          <Wifi size={18} className="live-panel-icon" />
          <h2>Connected Devices & HotSpot Sessions</h2>
        </div>
        <div className="live-devices-filters">
          <input
            className="admin-search live-devices-search"
            placeholder="Search MAC, IP, user, phone…"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            aria-label="Search connected devices"
          />
        </div>
      </div>

      {/* Tabs */}
      <div className="live-tabs" role="tablist">
        <button
          type="button"
          role="tab"
          aria-selected={filterTab === "all"}
          className={`live-tab${filterTab === "all" ? " live-tab--active" : ""}`}
          onClick={() => setFilterTab("all")}
        >
          All devices <span className="live-tab-badge">{counts.all}</span>
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={filterTab === "online"}
          className={`live-tab${filterTab === "online" ? " live-tab--active" : ""}`}
          onClick={() => setFilterTab("online")}
        >
          Online <span className="live-tab-badge">{counts.online}</span>
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={filterTab === "disconnected"}
          className={`live-tab${filterTab === "disconnected" ? " live-tab--active" : ""}`}
          onClick={() => setFilterTab("disconnected")}
        >
          Recently disconnected <span className="live-tab-badge">{counts.disconnected}</span>
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={filterTab === "expired"}
          className={`live-tab${filterTab === "expired" ? " live-tab--active" : ""}`}
          onClick={() => setFilterTab("expired")}
        >
          Expired <span className="live-tab-badge">{counts.expired}</span>
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={filterTab === "high_usage"}
          className={`live-tab${filterTab === "high_usage" ? " live-tab--active" : ""}`}
          onClick={() => setFilterTab("high_usage")}
        >
          High usage <span className="live-tab-badge">{counts.high_usage}</span>
        </button>
      </div>

      {/* Table */}
      <div className="admin-table-wrap live-devices-table-wrap">
        <table className="admin-table live-devices-table">
          <thead>
            <tr>
              <th>Device</th>
              <th>Customer</th>
              <th>IP & MAC</th>
              <th>HotSpot User</th>
              <th>Duration</th>
              <th>Current Rate</th>
              <th>Total Data</th>
              <th>Package</th>
              <th>Status</th>
              <th>Actions</th>
            </tr>
          </thead>
          <tbody>
            {filteredDevices.map((dev) => (
              <tr key={dev.id} className="live-device-row">
                <td>
                  <div className="live-device-cell">
                    <span className="live-device-icon-box">
                      <DeviceIcon type={dev.deviceType} />
                    </span>
                    <div className="live-device-names">
                      <strong>{dev.deviceName}</strong>
                      <span className="live-subtext">{dev.deviceType}</span>
                    </div>
                  </div>
                </td>
                <td>
                  <div className="live-customer-cell">
                    <span>{dev.customerPhone || "Walk-in"}</span>
                  </div>
                </td>
                <td>
                  <div className="live-net-cell">
                    <code>{dev.ipAddress}</code>
                    <code className="live-subtext">{dev.macAddress}</code>
                  </div>
                </td>
                <td>
                  <code className="live-username-code">{dev.username}</code>
                </td>
                <td>
                  <div className="live-duration-cell">
                    <span>{dev.durationFormatted}</span>
                    <span className="live-subtext">{new Date(dev.connectedAt).toLocaleTimeString()}</span>
                  </div>
                </td>
                <td>
                  <div className="live-rate-cell">
                    <span className="live-rate-down">
                      <ArrowDown size={12} /> {formatSpeed(dev.downloadSpeedBps)}
                    </span>
                    <span className="live-rate-up">
                      <ArrowUp size={12} /> {formatSpeed(dev.uploadSpeedBps)}
                    </span>
                  </div>
                </td>
                <td>
                  <div className="live-data-cell">
                    <span>↓ {formatBytes(dev.totalDownloadedBytes)}</span>
                    <span className="live-subtext">↑ {formatBytes(dev.totalUploadedBytes)}</span>
                  </div>
                </td>
                <td>
                  <div className="live-package-cell">
                    <span>{dev.packageName}</span>
                    {dev.packageExpiry && (
                      <span className={dev.isExpired ? "live-text-danger" : "live-subtext"}>
                        {dev.isExpired ? "Expired" : new Date(dev.packageExpiry).toLocaleDateString()}
                      </span>
                    )}
                  </div>
                </td>
                <td>
                  {dev.status === "online" ? (
                    <span className="live-status-pill live-status-pill--success">
                      <span className="live-pulse-dot" /> Online
                    </span>
                  ) : dev.status === "expired" ? (
                    <span className="live-status-pill live-status-pill--warning">Expired</span>
                  ) : (
                    <span className="live-status-pill live-status-pill--neutral">Disconnected</span>
                  )}
                </td>
                <td>
                  <div className="live-actions-cell">
                    <button
                      type="button"
                      className="live-icon-action-btn"
                      title="View device details"
                      onClick={() => onViewDetails(dev)}
                    >
                      <Eye size={15} />
                    </button>
                    {canManage && (
                      <>
                        <button
                          type="button"
                          className="admin-table-action-button"
                          disabled={actionBusy}
                          onClick={() => onExtend(dev)}
                        >
                          Extend
                        </button>
                        <button
                          type="button"
                          className="admin-table-action-button live-btn-danger"
                          disabled={actionBusy}
                          onClick={() => onDisconnect(dev)}
                        >
                          Disconnect
                        </button>
                        <button
                          type="button"
                          className="admin-table-action-button live-btn-danger"
                          disabled={actionBusy}
                          onClick={() => onBlock(dev)}
                        >
                          Block
                        </button>
                      </>
                    )}
                  </div>
                </td>
              </tr>
            ))}

            {/* Recently Disconnected Rows */}
            {filteredDisconnected.map((disc) => (
              <tr key={disc.id} className="live-device-row live-device-row--disconnected">
                <td>
                  <div className="live-device-cell">
                    <span className="live-device-icon-box live-device-icon-box--disconnected">
                      <UserMinus size={16} />
                    </span>
                    <div className="live-device-names">
                      <strong>{disc.username}</strong>
                      <span className="live-subtext">Disconnected user</span>
                    </div>
                  </div>
                </td>
                <td>—</td>
                <td>—</td>
                <td>
                  <code>{disc.username}</code>
                </td>
                <td>
                  <span className="live-subtext">{formatRelativeTime(disc.disconnectedAt)}</span>
                </td>
                <td>—</td>
                <td>{formatBytes(disc.totalBytes)}</td>
                <td>—</td>
                <td>
                  <span className="live-status-pill live-status-pill--neutral">Disconnected</span>
                </td>
                <td>
                  <span className="live-subtext">{disc.reason}</span>
                </td>
              </tr>
            ))}

            {filteredDevices.length === 0 && filteredDisconnected.length === 0 && (
              <tr>
                <td colSpan={10} className="admin-table-empty">
                  No devices match the selected filter.
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
    </section>
  );
}

// Live Activity Event Feed
function LiveActivityFeed({ events }: { events: ActivityEvent[] }) {
  const [filter, setFilter] = useState<"all" | "connect" | "security" | "admin">("all");

  const filteredEvents = useMemo(() => {
    return events.filter((e) => {
      if (filter === "connect") return e.type.includes("device") || e.type.includes("auth");
      if (filter === "security") return e.type.includes("block") || e.type.includes("failed");
      if (filter === "admin") return e.type.includes("admin");
      return true;
    });
  }, [events, filter]);

  return (
    <section className="live-panel live-activity-panel" aria-label="Activity Feed">
      <div className="live-panel-header">
        <div className="live-panel-title">
          <Clock3 size={18} className="live-panel-icon" />
          <h2>Live Activity Stream</h2>
        </div>
        <div className="live-activity-filter-chips">
          {(["all", "connect", "security", "admin"] as const).map((chip) => (
            <button
              key={chip}
              type="button"
              className={`live-chip-btn${filter === chip ? " live-chip-btn--active" : ""}`}
              onClick={() => setFilter(chip)}
            >
              {chip === "all" ? "All events" : chip === "connect" ? "Connections" : chip === "security" ? "Security" : "Admin"}
            </button>
          ))}
        </div>
      </div>

      <div className="live-activity-list" tabIndex={0} aria-label="Event stream">
        {filteredEvents.length === 0 ? (
          <div className="live-activity-empty">No recent activity recorded.</div>
        ) : (
          filteredEvents.map((evt) => {
            const isConnect = evt.type.includes("connected");
            const isDisconnect = evt.type.includes("disconnect");
            const isBlock = evt.type.includes("blocked");
            const isAdmin = evt.type.includes("admin");

            return (
              <div key={evt.id} className={`live-activity-item live-activity-item--${evt.severity}`}>
                <div className="live-activity-icon-wrap">
                  {isConnect ? (
                    <CheckCircle2 size={16} className="live-icon-connect" />
                  ) : isDisconnect ? (
                    <UserMinus size={16} className="live-icon-disconnect" />
                  ) : isBlock ? (
                    <Lock size={16} className="live-icon-block" />
                  ) : isAdmin ? (
                    <ShieldCheck size={16} className="live-icon-admin" />
                  ) : (
                    <Info size={16} />
                  )}
                </div>
                <div className="live-activity-content">
                  <div className="live-activity-top">
                    <strong>{evt.title}</strong>
                    <time dateTime={evt.createdAt} title={new Date(evt.createdAt).toLocaleString()}>
                      {formatRelativeTime(evt.createdAt)}
                    </time>
                  </div>
                  <p className="live-activity-message">{evt.message}</p>
                </div>
              </div>
            );
          })
        )}
      </div>
    </section>
  );
}

// Device Detail & History Modal
function DeviceDetailModal({
  device,
  onClose,
  onDisconnect,
  onBlock,
  onExtend,
  canManage,
}: {
  device: LiveDevice;
  onClose: () => void;
  onDisconnect: (dev: LiveDevice) => void;
  onBlock: (dev: LiveDevice) => void;
  onExtend: (dev: LiveDevice) => void;
  canManage: boolean;
}) {
  const [history, setHistory] = useState<{
    sessions: Array<Record<string, unknown>>;
    totalSessions: number;
    totalDownloadedBytes: number;
    totalUploadedBytes: number;
  } | null>(null);

  useEffect(() => {
    let active = true;
    getLiveDeviceHistory(device.macAddress !== "—" ? device.macAddress : device.username)
      .then((res) => {
        if (active) setHistory(res);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [device]);

  return (
    <div className="live-modal-overlay" role="dialog" aria-modal="true" aria-labelledby="modal-title">
      <div className="live-modal-card">
        <div className="live-modal-header">
          <div className="live-modal-title-wrap">
            <DeviceIcon type={device.deviceType} />
            <h2 id="modal-title">{device.deviceName}</h2>
          </div>
          <button type="button" className="live-modal-close" onClick={onClose} aria-label="Close dialog">
            <X size={18} />
          </button>
        </div>

        <div className="live-modal-body">
          <div className="live-modal-specs-grid">
            <div className="live-modal-field">
              <span>Device Type:</span>
              <strong>{device.deviceType}</strong>
            </div>
            <div className="live-modal-field">
              <span>MAC Address:</span>
              <code>{device.macAddress}</code>
            </div>
            <div className="live-modal-field">
              <span>IP Address:</span>
              <code>{device.ipAddress}</code>
            </div>
            <div className="live-modal-field">
              <span>HotSpot User:</span>
              <code>{device.username}</code>
            </div>
            <div className="live-modal-field">
              <span>Customer Phone:</span>
              <strong>{device.customerPhone || "Walk-in Guest"}</strong>
            </div>
            <div className="live-modal-field">
              <span>Package:</span>
              <strong>{device.packageName}</strong>
            </div>
            <div className="live-modal-field">
              <span>Connected Since:</span>
              <strong>{new Date(device.connectedAt).toLocaleString()}</strong>
            </div>
            <div className="live-modal-field">
              <span>Session Duration:</span>
              <strong>{device.durationFormatted}</strong>
            </div>
            <div className="live-modal-field">
              <span>Current Download:</span>
              <strong>{formatSpeed(device.downloadSpeedBps)}</strong>
            </div>
            <div className="live-modal-field">
              <span>Current Upload:</span>
              <strong>{formatSpeed(device.uploadSpeedBps)}</strong>
            </div>
            <div className="live-modal-field">
              <span>Total Downloaded:</span>
              <strong>{formatBytes(device.totalDownloadedBytes)}</strong>
            </div>
            <div className="live-modal-field">
              <span>Total Uploaded:</span>
              <strong>{formatBytes(device.totalUploadedBytes)}</strong>
            </div>
          </div>

          <div className="live-modal-section">
            <h3>Session History & Data Consumption</h3>
            {history && history.sessions.length > 0 ? (
              <div className="admin-table-wrap">
                <table className="admin-table">
                  <thead>
                    <tr>
                      <th>Started</th>
                      <th>Duration</th>
                      <th>Downloaded</th>
                      <th>Uploaded</th>
                    </tr>
                  </thead>
                  <tbody>
                    {history.sessions.map((sess, idx) => (
                      <tr key={idx}>
                        <td>{new Date(String(sess.startedAt)).toLocaleString()}</td>
                        <td>{formatDuration(Number(sess.durationSeconds))}</td>
                        <td>{formatBytes(Number(sess.downloadBytes))}</td>
                        <td>{formatBytes(Number(sess.uploadBytes))}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            ) : (
              <p className="live-subtext">No prior recorded sessions for this device.</p>
            )}
          </div>
        </div>

        <div className="live-modal-footer">
          {canManage && (
            <div className="live-modal-actions">
              <button
                type="button"
                className="admin-table-action-button"
                onClick={() => {
                  onExtend(device);
                  onClose();
                }}
              >
                Extend 24h
              </button>
              <button
                type="button"
                className="admin-table-action-button live-btn-danger"
                onClick={() => {
                  onDisconnect(device);
                  onClose();
                }}
              >
                Disconnect
              </button>
              <button
                type="button"
                className="admin-table-action-button live-btn-danger"
                onClick={() => {
                  onBlock(device);
                  onClose();
                }}
              >
                Block Device
              </button>
            </div>
          )}
          <button type="button" className="admin-cancel" onClick={onClose}>
            Close
          </button>
        </div>
      </div>
    </div>
  );
}

// Threshold Configuration Modal
function ThresholdModal({
  current,
  onClose,
  onSave,
}: {
  current: LiveNetworkSnapshot["health"]["thresholds"];
  onClose: () => void;
  onSave: (thresholds: Partial<LiveNetworkSnapshot["health"]["thresholds"]>) => Promise<void>;
}) {
  const [target, setTarget] = useState(current.capacityTarget);
  const [capWarn, setCapWarn] = useState(current.capacityWarningPercent);
  const [cpuWarn, setCpuWarn] = useState(current.cpuWarningPercent);
  const [memWarn, setMemWarn] = useState(current.memoryWarningPercent);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    setSaving(true);
    setError(null);
    try {
      await onSave({
        capacityTarget: Number(target),
        capacityWarningPercent: Number(capWarn),
        cpuWarningPercent: Number(cpuWarn),
        memoryWarningPercent: Number(memWarn),
      });
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to save thresholds.");
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="live-modal-overlay" role="dialog" aria-modal="true" aria-labelledby="thresh-title">
      <div className="live-modal-card live-modal-card--compact">
        <div className="live-modal-header">
          <h2 id="thresh-title">Configure Capacity Thresholds</h2>
          <button type="button" className="live-modal-close" onClick={onClose} aria-label="Close dialog">
            <X size={18} />
          </button>
        </div>

        <form onSubmit={handleSubmit}>
          <div className="live-modal-body">
            {error && <p className="admin-feedback admin-feedback--error" role="alert">{error}</p>}
            <p className="live-subtext">
              Set realistic operational targets for this access point site. When utilization exceeds these
              thresholds, dashboard alerts will trigger.
            </p>

            <div className="live-form-grid">
              <label>
                Target Device Capacity
                <input
                  type="number"
                  min="5"
                  max="5000"
                  required
                  value={target}
                  onChange={(e) => setTarget(Number(e.target.value))}
                />
              </label>

              <label>
                Capacity Warning Threshold (%)
                <input
                  type="number"
                  min="20"
                  max="100"
                  required
                  value={capWarn}
                  onChange={(e) => setCapWarn(Number(e.target.value))}
                />
              </label>

              <label>
                CPU Warning Threshold (%)
                <input
                  type="number"
                  min="20"
                  max="100"
                  required
                  value={cpuWarn}
                  onChange={(e) => setCpuWarn(Number(e.target.value))}
                />
              </label>

              <label>
                Memory Warning Threshold (%)
                <input
                  type="number"
                  min="20"
                  max="100"
                  required
                  value={memWarn}
                  onChange={(e) => setMemWarn(Number(e.target.value))}
                />
              </label>
            </div>
          </div>

          <div className="live-modal-footer">
            <button type="submit" className="admin-primary-button" disabled={saving}>
              {saving ? "Saving…" : "Save thresholds"}
            </button>
            <button type="button" className="admin-cancel" onClick={onClose}>
              Cancel
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}

// Main Live Network Monitor Page Component
export function AdminLiveMonitor({ admin }: { admin: AdminIdentity }) {
  const [snapshot, setSnapshot] = useState<LiveNetworkSnapshot | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [actionBusy, setActionBusy] = useState(false);
  const [connectionMode, setConnectionMode] = useState<"stream" | "polling">("stream");
  const [chartRange, setChartRange] = useState<"5m" | "30m" | "1h" | "24h">("5m");

  const [selectedDevice, setSelectedDevice] = useState<LiveDevice | null>(null);
  const [thresholdModalOpen, setThresholdModalOpen] = useState(false);

  const canManage = admin.role !== "support";

  // Real-time synchronization
  useEffect(() => {
    let active = true;

    // Load initial snapshot
    getLiveNetworkSnapshot()
      .then((data) => {
        if (!active) return;
        setSnapshot(data);
        setLoading(false);
      })
      .catch((err) => {
        if (!active) return;
        setError(err instanceof Error ? err.message : "Failed to load live network snapshot.");
        setLoading(false);
      });

    // Subscribe to SSE stream
    let closeStream: (() => void) | null = null;
    let pollInterval: ReturnType<typeof setInterval> | null = null;

    try {
      closeStream = subscribeLiveNetworkStream(
        (data) => {
          if (!active) return;
          setSnapshot(data);
          setConnectionMode("stream");
        },
        (event) => {
          if (!active) return;
          setSnapshot((prev) => {
            if (!prev) return prev;
            return {
              ...prev,
              events: [event, ...prev.events.slice(0, 49)],
            };
          });
        },
        () => {
          // SSE failed or disconnected: Fall back to polling
          if (!active) return;
          setConnectionMode("polling");
        },
      );
    } catch {
      setConnectionMode("polling");
    }

    // Controlled interval polling backup (4 seconds)
    pollInterval = setInterval(() => {
      if (!active) return;
      getLiveNetworkSnapshot()
        .then((data) => {
          if (active) setSnapshot(data);
        })
        .catch(() => {});
    }, 4000);

    return () => {
      active = false;
      if (closeStream) closeStream();
      if (pollInterval) clearInterval(pollInterval);
    };
  }, []);

  async function handleRefresh() {
    setActionBusy(true);
    setError(null);
    try {
      const refreshed = await getLiveNetworkSnapshot(true);
      setSnapshot(refreshed);
      setMessage("Telemetry refreshed.");
      setTimeout(() => setMessage(null), 3000);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Unable to refresh network telemetry.");
    } finally {
      setActionBusy(false);
    }
  }

  async function handleConnectionTest() {
    setActionBusy(true);
    setError(null);
    try {
      const result = await testRouterConnection();
      setSnapshot(await getLiveNetworkSnapshot(true));
      setMessage(
        result.connected
          ? result.message
          : `${result.message} (${result.diagnosticCode})`,
      );
      setTimeout(() => setMessage(null), 5000);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Router connection test failed.");
    } finally {
      setActionBusy(false);
    }
  }

  async function handleDisconnect(device: LiveDevice) {
    if (!window.confirm(`Disconnect session for ${device.deviceName} (${device.username})?`)) return;
    setActionBusy(true);
    setError(null);
    try {
      await disconnectLiveDevice(device.macAddress !== "—" ? device.macAddress : device.username, device.username);
      setMessage(`Disconnected ${device.username}.`);
      setSnapshot(await getLiveNetworkSnapshot(true));
      setTimeout(() => setMessage(null), 3000);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Unable to disconnect device.");
    } finally {
      setActionBusy(false);
    }
  }

  async function handleBlock(device: LiveDevice) {
    if (!window.confirm(`Block HotSpot account ${device.username}? The account will be revoked.`)) return;
    setActionBusy(true);
    setError(null);
    try {
      await blockLiveDevice(device.macAddress !== "—" ? device.macAddress : device.username, device.username);
      setMessage(`Blocked ${device.username}.`);
      setSnapshot(await getLiveNetworkSnapshot(true));
      setTimeout(() => setMessage(null), 3000);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Unable to block device.");
    } finally {
      setActionBusy(false);
    }
  }

  async function handleExtend(device: LiveDevice) {
    const hours = window.prompt("Extend package by how many hours?", "24");
    if (!hours || isNaN(Number(hours)) || Number(hours) < 1) return;
    setActionBusy(true);
    setError(null);
    try {
      await extendLiveDevice(device.username, Number(hours) * 3600, device.username);
      setMessage(`Extended package by ${hours} hours.`);
      setSnapshot(await getLiveNetworkSnapshot(true));
      setTimeout(() => setMessage(null), 3000);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Unable to extend package.");
    } finally {
      setActionBusy(false);
    }
  }

  async function handleSaveThresholds(newThresh: Partial<LiveNetworkSnapshot["health"]["thresholds"]>) {
    const updated = await updateNetworkThresholds(newThresh);
    if (snapshot) {
      setSnapshot({
        ...snapshot,
        health: {
          ...snapshot.health,
          thresholds: updated.thresholds,
        },
      });
    }
    setMessage("Network capacity thresholds saved.");
    setTimeout(() => setMessage(null), 3000);
  }

  if (loading && !snapshot) {
    return (
      <div className="live-loading-state" role="status">
        <Activity size={24} className="live-loading-spinner" />
        <p>Connecting to live network telemetry…</p>
      </div>
    );
  }

  const overview = snapshot?.overview;
  const health = snapshot?.health;
  const connection = snapshot?.connection;
  const isRouterOnline = overview?.routerStatus === "online";
  const isConnectorConnected = connection?.connectorStatus === "connected";
  const hasLiveSessions = isRouterOnline && Boolean(connection?.sessionsAvailable);
  const hasLiveTraffic = isRouterOnline && Boolean(connection?.trafficAvailable);
  const ispState =
    health?.wanStatus === "up"
      ? "online"
      : health?.wanStatus === "down" && isRouterOnline
        ? "offline"
        : "unknown";
  const accessPointState =
    overview?.accessPointStatus === "online" || overview?.accessPointStatus === "up"
      ? "online"
      : overview?.accessPointStatus === "offline" || overview?.accessPointStatus === "down"
        ? "offline"
        : overview?.accessPointStatus === "unconfigured"
          ? "unconfigured"
          : "unknown";
  const isWanPathActive = ispState === "online" && isRouterOnline;
  const isAccessPointPathActive = isRouterOnline && accessPointState === "online";

  return (
    <div className="live-monitor-container">
      {/* Top Banner */}
      <div className="live-monitor-header-bar">
        <div className="live-header-info">
          <h1>Live Network Operations Monitor</h1>
          <div className="live-header-meta">
            <span
              className={`live-status-pill live-status-pill--${isRouterOnline ? "success" : "danger"}`}
            >
              {isRouterOnline && <span className="live-pulse-dot" />}
              {isRouterOnline ? "Router Online" : "Router Offline"}
            </span>
            <span className={`live-status-pill live-status-pill--${connection?.transport === "outbound-agent" && isConnectorConnected ? "success" : "warning"}`}>
              {connection?.transport === "direct"
                ? "Direct Connection"
                : isConnectorConnected
                  ? "Connector Connected"
                  : connection?.reconnectionStatus === "reconnecting"
                    ? "Connector Reconnecting"
                    : "Connector Disconnected"}
            </span>
            <span className="live-status-pill live-status-pill--neutral">VPN Not Used</span>
            <span className="live-subtext">
              {connectionMode === "stream" ? "SSE Push Active" : "Controlled Polling (4s)"}
            </span>
            {snapshot?.lastSyncAt && (
              <span className="live-subtext">
                Last synced: {new Date(snapshot.lastSyncAt).toLocaleTimeString()}
              </span>
            )}
          </div>
        </div>
        <div className="live-header-actions">
          {canManage && (
            <button
              type="button"
              className="admin-table-action-button live-refresh-btn"
              disabled={actionBusy}
              onClick={() => void handleConnectionTest()}
            >
              <ShieldCheck size={14} /> Test Connection
            </button>
          )}
          <button
            type="button"
            className="admin-table-action-button live-refresh-btn"
            disabled={actionBusy}
            onClick={() => void handleRefresh()}
          >
            <RefreshCw size={14} className={actionBusy ? "live-spin" : ""} /> Refresh
          </button>
        </div>
      </div>

      {/* Offline / Error warning */}
      {!isRouterOnline && (
        <section className="live-offline-alert" role="alert">
          <AlertTriangle size={20} className="live-offline-alert-icon" />
          <div className="live-offline-alert-text">
            <strong>
              {connection?.connectorStatus === "disconnected"
                ? "On-site Connector Disconnected"
                : connection?.connectorStatus === "connected"
                  ? "Router Unreachable"
                  : "Router Status Unavailable"}
            </strong>
            <p>
              {connection?.lastError ||
                snapshot?.unavailableReason ||
                "Live router metrics are unavailable; no values are being fabricated."}
            </p>
          </div>
        </section>
      )}

      {connection && (
        <section className="live-connection-details" aria-label="Router Connection Details">
          <div>
            <span>Last successful communication</span>
            <strong>
              {connection.lastSuccessfulCommunicationAt
                ? new Date(connection.lastSuccessfulCommunicationAt).toLocaleString()
                : "No successful communication yet"}
            </strong>
          </div>
          <div>
            <span>Connector uptime</span>
            <strong>{formatConnectorUptime(connection.uptimeSeconds)}</strong>
          </div>
          <div>
            <span>Backend to router</span>
            <strong>{connection.backendToRouterStatus === "reachable" ? "Reachable" : "Unreachable"}</strong>
          </div>
          <div>
            <span>Router metrics</span>
            <strong>{connection.metricsStatus === "complete" ? "Complete" : connection.metricsStatus === "incomplete" ? "Incomplete" : "Unavailable"}</strong>
          </div>
          <div className="live-connection-error">
            <span>Last communication error</span>
            <strong>{connection.lastError || "None"}</strong>
          </div>
        </section>
      )}

      {error && <p className="admin-feedback admin-feedback--error" role="alert">{error}</p>}
      {message && <p className="admin-feedback" role="status">{message}</p>}

      {health && (
        <section className="live-connection-details" aria-label="Router hardware status">
          <div>
            <span>Router model</span>
            <strong>{health.boardName || "Unavailable"}</strong>
          </div>
          <div>
            <span>RouterOS version</span>
            <strong>{health.routerOsVersion || "Unavailable"}</strong>
          </div>
          <div>
            <span>Router IP address</span>
            <strong>{health.managementAddress || "Unavailable"}</strong>
          </div>
          <div>
            <span>Memory</span>
            <strong>{health.totalMemory != null && health.freeMemory != null
              ? `${formatBytes(health.totalMemory - health.freeMemory)} used / ${formatBytes(health.totalMemory)}`
              : "Unavailable"}</strong>
          </div>
          <div>
            <span>Storage</span>
            <strong>{health.totalStorage != null && health.freeStorage != null
              ? `${formatBytes(health.totalStorage - health.freeStorage)} used / ${formatBytes(health.totalStorage)}`
              : "Unavailable"}</strong>
          </div>
          <div>
            <span>WAN · {health.wanInterface || "interface unknown"}</span>
            <strong>{health.wanStatus.toUpperCase()}</strong>
          </div>
          <div>
            <span>LAN · {health.lanInterface || "interface unknown"}</span>
            <strong>{health.lanStatus.toUpperCase()}</strong>
          </div>
          <div>
            <span>Hotspot server · {health.hotspotServer || "unknown"}</span>
            <strong>{health.hotspotServerStatus}</strong>
          </div>
        </section>
      )}

      <section
        className="live-network-path"
        aria-label="Network path status"
        aria-live="polite"
      >
        <div className="live-network-path-header">
          <div>
            <span className="live-network-path-eyebrow">LIVE TOPOLOGY</span>
            <h2>Network path</h2>
          </div>
          <span className="live-network-path-caption">
            {isWanPathActive ? "WAN link monitored" : "Connection status at a glance"}
          </span>
        </div>
        <div className="live-network-path-flow">
          <div className={`live-network-node live-network-node--${ispState}`}>
            <span className="live-network-node-icon"><Globe size={21} aria-hidden="true" /></span>
            <span className="live-network-node-copy">
              <span className="live-network-node-label">ISP / WAN</span>
              <strong>{ispState === "online" ? "Online" : ispState === "offline" ? "Offline" : "Unknown"}</strong>
            </span>
            <span className="live-network-node-indicator" aria-hidden="true" />
          </div>
          <div
            className={`live-network-link${isWanPathActive ? " live-network-link--active" : ""}`}
            aria-hidden="true"
          >
            {isWanPathActive && <span className="live-network-packet" />}
          </div>
          <div className={`live-network-node live-network-node--${isRouterOnline ? "online" : "offline"}`}>
            <span className="live-network-node-icon"><RouterIcon size={21} aria-hidden="true" /></span>
            <span className="live-network-node-copy">
              <span className="live-network-node-label">Router</span>
              <strong>{isRouterOnline ? "Online" : "Offline"}</strong>
            </span>
            <span className="live-network-node-indicator" aria-hidden="true" />
          </div>
          <div
            className={`live-network-link${isAccessPointPathActive ? " live-network-link--active" : ""}`}
            aria-hidden="true"
          >
            {isAccessPointPathActive && <span className="live-network-packet" />}
          </div>
          <div className={`live-network-node live-network-node--${accessPointState}`}>
            <span className="live-network-node-icon"><Wifi size={21} aria-hidden="true" /></span>
            <span className="live-network-node-copy">
              <span className="live-network-node-label">Access point</span>
              <strong>
                {accessPointState === "online"
                  ? "Online"
                  : accessPointState === "offline"
                    ? "Offline"
                    : accessPointState === "unconfigured"
                      ? "Not configured"
                      : "Unknown"}
              </strong>
            </span>
            <span className="live-network-node-indicator" aria-hidden="true" />
          </div>
        </div>
        <p className="live-network-path-footnote">
          {overview?.accessPointLabel || "Access point status is not available"}
        </p>
      </section>

      {/* 1. Live Network Overview Cards */}
      <section className="live-metrics-grid" aria-label="Network Overview Metrics">
        <MetricCard
          label="Connected Customers"
          numericValue={overview?.connectedCustomers}
          icon={Activity}
          badge={isRouterOnline ? "Active" : undefined}
          badgeType="success"
          isUnavailable={!hasLiveSessions}
        />
        <MetricCard
          label="Connected Devices"
          numericValue={overview?.connectedDevices}
          icon={Wifi}
          badge={isRouterOnline ? `${overview?.connectedDevices || 0} online` : undefined}
          badgeType="success"
          isUnavailable={!hasLiveSessions}
        />
        <MetricCard
          label="Active HotSpot Sessions"
          numericValue={overview?.activeHotspotSessions}
          icon={RouterIcon}
          isUnavailable={!hasLiveSessions}
        />
        <MetricCard
          label="Download Speed"
          value={formatSpeed(overview?.downloadSpeedBps)}
          icon={ArrowDown}
          unit="Current rate"
          isUnavailable={!isRouterOnline || !connection?.speedAvailable}
        />
        <MetricCard
          label="Upload Speed"
          value={formatSpeed(overview?.uploadSpeedBps)}
          icon={ArrowUp}
          unit="Current rate"
          isUnavailable={!isRouterOnline || !connection?.speedAvailable}
        />
        <MetricCard
          label="Total Bandwidth Consumed"
          value={formatBytes(overview?.totalBandwidthBytes)}
          icon={Network}
          unit="Session traffic"
          isUnavailable={!hasLiveTraffic}
        />
        <MetricCard
          label="Router Status"
          value={isRouterOnline ? "Online" : "Offline"}
          icon={RouterIcon}
          badge={isRouterOnline ? `${health?.latencyMs ?? 0} ms` : "Disconnected"}
          badgeType={isRouterOnline ? "success" : "danger"}
          unit={overview?.routerUptime ? `Uptime: ${overview.routerUptime}` : undefined}
        />
        <MetricCard
          label="Access Point Status"
          value="Unconfigured"
          icon={Wifi}
          badge="Hardware AP"
          badgeType="neutral"
          isUnavailable={false}
          unavailableNote="AP inventory not configured"
        />
      </section>

      {/* 2. Network Traffic Charts & Capacity Health */}
      <div className="live-charts-health-layout">
        <LiveTrafficChart
          history={snapshot?.history || { "5m": [], "30m": [], "1h": [], "24h": [] }}
          range={chartRange}
          onRangeChange={setChartRange}
        />

        {health && (
          <NetworkHealthCard
            health={health}
            onConfigureThresholds={() => setThresholdModalOpen(true)}
            canManage={canManage}
          />
        )}
      </div>

      {/* 3. Live Connected Devices Table */}
      <LiveDevicesTable
        devices={snapshot?.devices || []}
        recentlyDisconnected={snapshot?.recentlyDisconnected || []}
        onViewDetails={setSelectedDevice}
        onDisconnect={(dev) => void handleDisconnect(dev)}
        onBlock={(dev) => void handleBlock(dev)}
        onExtend={(dev) => void handleExtend(dev)}
        actionBusy={actionBusy}
        canManage={canManage}
      />

      {/* 4. Live Activity Stream Feed */}
      <LiveActivityFeed events={snapshot?.events || []} />

      {/* Modals */}
      {selectedDevice && (
        <DeviceDetailModal
          device={selectedDevice}
          onClose={() => setSelectedDevice(null)}
          onDisconnect={(dev) => void handleDisconnect(dev)}
          onBlock={(dev) => void handleBlock(dev)}
          onExtend={(dev) => void handleExtend(dev)}
          canManage={canManage}
        />
      )}

      {thresholdModalOpen && health && (
        <ThresholdModal
          current={health.thresholds}
          onClose={() => setThresholdModalOpen(false)}
          onSave={handleSaveThresholds}
        />
      )}
    </div>
  );
}

function formatConnectorUptime(seconds: number | null): string {
  if (seconds === null) return "Unavailable";
  if (seconds < 60) return `${seconds}s`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m`;
  const hours = Math.floor(seconds / 3600);
  const days = Math.floor(hours / 24);
  return days > 0 ? `${days}d ${hours % 24}h` : `${hours}h ${Math.floor((seconds % 3600) / 60)}m`;
}
