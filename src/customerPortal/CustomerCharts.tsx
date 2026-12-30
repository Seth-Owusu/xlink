import {
  Area,
  AreaChart,
  Bar,
  BarChart,
  CartesianGrid,
  Cell,
  Pie,
  PieChart,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts";
import type { UsageSeriesPoint } from "../customerApi";
import type { CustomerTranslations } from "./translations";
import { bytesToDisplayUnit, formatBytes } from "./utils";

interface ChartsProps {
  points: UsageSeriesPoint[];
  t: CustomerTranslations;
}

export function CombinedUsageChart({ points, t }: ChartsProps) {
  const maxBytes = points.reduce((m, p) => Math.max(m, p.totalBytes), 0);
  const preferGb = maxBytes >= 1024 ** 3;
  const unit = preferGb ? "GB" : "MB";

  const data = points.map((p) => ({
    label: p.label,
    download: bytesToDisplayUnit(p.downloadBytes, preferGb),
    upload: bytesToDisplayUnit(p.uploadBytes, preferGb),
    total: bytesToDisplayUnit(p.totalBytes, preferGb),
    rawDownload: p.downloadBytes,
    rawUpload: p.uploadBytes,
    rawTotal: p.totalBytes,
  }));

  if (data.length === 0) {
    return <div className="cp-empty">{t.noChartData}</div>;
  }

  return (
    <div className="cp-chart-box">
      <ResponsiveContainer width="100%" height={260}>
        <AreaChart data={data} margin={{ top: 10, right: 12, left: 0, bottom: 0 }}>
          <CartesianGrid strokeDasharray="3 3" stroke="#e5e7eb" vertical={false} />
          <XAxis
            dataKey="label"
            tick={{ fontSize: 11, fill: "#5c6470" }}
            axisLine={{ stroke: "#e5e7eb" }}
            tickLine={false}
          />
          <YAxis
            tick={{ fontSize: 11, fill: "#5c6470" }}
            axisLine={false}
            tickLine={false}
            tickFormatter={(v) => `${v} ${unit}`}
            width={64}
          />
          <Tooltip
            contentStyle={{
              backgroundColor: "#ffffff",
              border: "1px solid #d1d5db",
              borderRadius: "6px",
              fontSize: "12px",
              color: "#0f1115",
            }}
            formatter={(_val, name, item) => {
              const payload = item?.payload;
              if (name === "download") return [formatBytes(payload?.rawDownload), t.downloadUsed];
              if (name === "upload") return [formatBytes(payload?.rawUpload), t.uploadUsed];
              return [formatBytes(payload?.rawTotal), t.totalConsumed];
            }}
          />
          <Area
            type="monotone"
            dataKey="download"
            stroke="#111827"
            strokeWidth={2}
            fill="#111827"
            fillOpacity={0.08}
            isAnimationActive={false}
          />
          <Area
            type="monotone"
            dataKey="upload"
            stroke="#6b7280"
            strokeWidth={1.75}
            fill="#6b7280"
            fillOpacity={0.08}
            isAnimationActive={false}
          />
        </AreaChart>
      </ResponsiveContainer>
      <div className="cp-legend">
        <span><i className="cp-swatch cp-swatch--dark" />{t.downloadUsed}</span>
        <span><i className="cp-swatch cp-swatch--muted" />{t.uploadUsed}</span>
      </div>
    </div>
  );
}

export function SingleDirectionBarChart({
  points,
  direction,
  t,
}: ChartsProps & { direction: "download" | "upload" }) {
  const field = direction === "download" ? "downloadBytes" : "uploadBytes";
  const maxBytes = points.reduce((m, p) => Math.max(m, p[field]), 0);
  const preferGb = maxBytes >= 1024 ** 3;
  const unit = preferGb ? "GB" : "MB";

  const data = points.map((p) => ({
    label: p.label,
    value: bytesToDisplayUnit(p[field], preferGb),
    raw: p[field],
  }));

  if (data.length === 0) {
    return <div className="cp-empty">{t.noChartData}</div>;
  }

  return (
    <div className="cp-chart-box">
      <ResponsiveContainer width="100%" height={220}>
        <BarChart data={data} margin={{ top: 8, right: 8, left: 0, bottom: 0 }}>
          <CartesianGrid strokeDasharray="3 3" stroke="#e5e7eb" vertical={false} />
          <XAxis
            dataKey="label"
            tick={{ fontSize: 11, fill: "#5c6470" }}
            axisLine={{ stroke: "#e5e7eb" }}
            tickLine={false}
          />
          <YAxis
            tick={{ fontSize: 11, fill: "#5c6470" }}
            axisLine={false}
            tickLine={false}
            tickFormatter={(v) => `${v} ${unit}`}
            width={62}
          />
          <Tooltip
            contentStyle={{
              backgroundColor: "#ffffff",
              border: "1px solid #d1d5db",
              borderRadius: "6px",
              fontSize: "12px",
              color: "#0f1115",
            }}
            formatter={(_val, _name, item) => [
              formatBytes(item?.payload?.raw),
              direction === "download" ? t.downloadUsed : t.uploadUsed,
            ]}
          />
          <Bar
            dataKey="value"
            fill={direction === "download" ? "#111827" : "#6b7280"}
            radius={[3, 3, 0, 0]}
            isAnimationActive={false}
          />
        </BarChart>
      </ResponsiveContainer>
    </div>
  );
}

export function AllowanceDonutChart({
  dataLimitBytes,
  totalBytes,
  t,
}: {
  dataLimitBytes: number | null;
  totalBytes: number;
  t: CustomerTranslations;
}) {
  if (!dataLimitBytes || dataLimitBytes <= 0) {
    return (
      <div className="cp-allowance-unlimited">
        <strong>{t.unlimited}</strong>
        <span>{formatBytes(totalBytes)} {t.usedLabel}</span>
      </div>
    );
  }
  const used = Math.min(totalBytes, dataLimitBytes);
  const remaining = Math.max(0, dataLimitBytes - used);
  const percent = Math.min(100, Math.round((used / dataLimitBytes) * 1000) / 10);

  const chartData = [
    { name: t.usedLabel, value: used },
    { name: t.remainingLabel, value: remaining || 0.001 },
  ];

  return (
    <div className="cp-allowance-wrap">
      <div className="cp-donut-shell">
        <ResponsiveContainer width="100%" height={180}>
          <PieChart>
            <Pie
              data={chartData}
              dataKey="value"
              nameKey="name"
              innerRadius={56}
              outerRadius={76}
              startAngle={90}
              endAngle={-270}
              stroke="none"
              isAnimationActive={false}
            >
              <Cell fill="#111827" />
              <Cell fill="#e5e7eb" />
            </Pie>
            <Tooltip
              contentStyle={{
                backgroundColor: "#ffffff",
                border: "1px solid #d1d5db",
                borderRadius: "6px",
                fontSize: "12px",
                color: "#0f1115",
              }}
              formatter={(value) => formatBytes(Number(value))}
            />
          </PieChart>
        </ResponsiveContainer>
        <div className="cp-donut-center">
          <strong>{percent}%</strong>
          <span>{t.percentUsedLabel}</span>
        </div>
      </div>
      <dl className="cp-allowance-stats">
        <div><dt>{t.totalPurchased}</dt><dd>{formatBytes(dataLimitBytes)}</dd></div>
        <div><dt>{t.usedLabel}</dt><dd>{formatBytes(used)}</dd></div>
        <div><dt>{t.remainingLabel}</dt><dd>{formatBytes(remaining)}</dd></div>
      </dl>
    </div>
  );
}
