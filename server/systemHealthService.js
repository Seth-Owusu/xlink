import dns from "node:dns/promises";
import os from "node:os";
import tls from "node:tls";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import mongoose from "mongoose";
import { AuditLog } from "./models/AuditLog.js";
import { CustomerSession } from "./models/CustomerSession.js";
import { CredentialSmsJob } from "./models/CredentialSmsJob.js";
import { HotspotAccount } from "./models/HotspotAccount.js";
import { Notification } from "./models/Notification.js";
import { Router } from "./models/Router.js";
import { RouterCommand } from "./models/RouterCommand.js";
import { RouterGatewayAgentStatus } from "./models/RouterGatewayAgentStatus.js";
import { RouterGatewayJob } from "./models/RouterGatewayJob.js";
import { RouterGatewayRegistration } from "./models/RouterGatewayRegistration.js";
import { RouterProxyRouterHealth, RouterProxyStatus } from "./models/RouterProxyHealth.js";
import { SiteSettings } from "./models/SiteSettings.js";
import { SmsMessage } from "./models/SmsMessage.js";
import { SystemHealthAlert } from "./models/SystemHealthAlert.js";
import { SystemHealthCheck } from "./models/SystemHealthCheck.js";
import { Transaction } from "./models/Transaction.js";
import { Voucher } from "./models/Voucher.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
let appVersion = "0.1.0";
try {
  const pkg = JSON.parse(readFileSync(path.resolve(__dirname, "../package.json"), "utf8"));
  if (typeof pkg.version === "string") appVersion = pkg.version;
} catch {
  // Keep fallback version.
}

const DEFAULT_AGENT_HEARTBEAT_EXPIRY_MS = 45_000;
const DEFAULT_PROXY_HEARTBEAT_EXPIRY_MS = 60_000;
const DEFAULT_HISTORY_WRITE_INTERVAL_MS = 5 * 60 * 1000;
const DEFAULT_PROBE_TIMEOUT_MS = 5_000;

export const DEFAULT_HEALTH_ALERT_PREFERENCES = {
  enabled: true,
  inAppEnabled: true,
  telegramEnabled: true,
  smsEnabled: false,
  smsRecipients: [],
  cooldownMinutes: 15,
  recoveryNotifications: true,
  memoryWarningPercent: 80,
  memoryCriticalPercent: 92,
  diskWarningPercent: 80,
  diskCriticalPercent: 92,
  cpuWarningPercent: 80,
  cpuCriticalPercent: 95,
  retentionDays: 30,
};

const SECRET_PATTERNS = [
  /mongodb(?:\+srv)?:\/\/[^\s"'<>]+/gi,
  /bot\d{5,}:[A-Za-z0-9_-]{20,}/g,
  /\bsk_(?:live|test)_[A-Za-z0-9]{10,}\b/gi,
  /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi,
  /(?:password|passwd|secret|token|apikey|api_key|vaskey|private[_-]?key)["']?\s*[:=]\s*["']?[^\s"',;&}]+/gi,
];

export function redactSecrets(value) {
  if (value === null || value === undefined) return "";
  let text = typeof value === "string" ? value : value instanceof Error ? value.message : String(value);
  for (const pattern of SECRET_PATTERNS) {
    text = text.replace(pattern, "[REDACTED]");
  }
  return text.slice(0, 600);
}

function clampPercent(value) {
  if (typeof value !== "number" || !Number.isFinite(value)) return null;
  return Math.round(Math.max(0, Math.min(100, value)) * 10) / 10;
}

function toIso(value) {
  if (!value) return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

function safeDurationMs(start) {
  return Math.max(0, Date.now() - start);
}

function normalizeUrlCandidate(raw) {
  if (typeof raw !== "string" || !raw.trim()) return null;
  try {
    const parsed = new URL(raw.trim());
    if (!["http:", "https:"].includes(parsed.protocol)) return null;
    if (parsed.username || parsed.password) return null;
    return parsed.origin;
  } catch {
    return null;
  }
}

export function createRequestTelemetry() {
  let activeRequests = 0;
  let totalRequests = 0;
  let errorCount5xx = 0;
  let lastSuccessfulRequestAt = null;
  const recentErrors = [];
  const latencySamples = [];

  function middleware(req, res, next) {
    if (!req.path.startsWith("/api")) {
      next();
      return;
    }
    const start = Date.now();
    activeRequests += 1;
    totalRequests += 1;
    let finished = false;
    const done = () => {
      if (finished) return;
      finished = true;
      activeRequests = Math.max(0, activeRequests - 1);
      const durationMs = Date.now() - start;
      latencySamples.push(durationMs);
      if (latencySamples.length > 200) latencySamples.shift();
      if (res.statusCode >= 500) {
        errorCount5xx += 1;
        recentErrors.unshift({
          timestamp: new Date().toISOString(),
          method: req.method,
          path: req.path.split("?")[0].slice(0, 120),
          statusCode: res.statusCode,
          durationMs,
        });
        if (recentErrors.length > 50) recentErrors.length = 50;
      } else if (res.statusCode >= 200 && res.statusCode < 400) {
        lastSuccessfulRequestAt = new Date().toISOString();
      }
    };
    res.on("finish", done);
    res.on("close", done);
    next();
  }

  function snapshot() {
    const avgResponseTimeMs = latencySamples.length > 0
      ? Math.round(latencySamples.reduce((sum, item) => sum + item, 0) / latencySamples.length)
      : null;
    return {
      activeRequests,
      totalRequests,
      errorCount5xx,
      lastSuccessfulRequestAt,
      avgResponseTimeMs,
      recentErrors: [...recentErrors].slice(0, 20),
    };
  }

  return { middleware, snapshot };
}

export function createTelegramClient({
  botToken = process.env.TELEGRAM_BOT_TOKEN,
  chatId = process.env.TELEGRAM_CHAT_ID,
  fetchImpl = globalThis.fetch,
} = {}) {
  const token = typeof botToken === "string" ? botToken.trim() : "";
  const defaultChatId = typeof chatId === "string" ? chatId.trim() : "";
  const configured = token.length > 0 && defaultChatId.length > 0;

  async function verifyBot() {
    if (!token) {
      return {
        configured: false,
        ok: false,
        errorCode: "not_configured",
        message: "TELEGRAM_BOT_TOKEN is not configured.",
        responseTimeMs: null,
        botUsername: null,
      };
    }
    const start = Date.now();
    try {
      const response = await fetchImpl(`https://api.telegram.org/bot${token}/getMe`, {
        method: "GET",
        signal: AbortSignal.timeout(DEFAULT_PROBE_TIMEOUT_MS),
      });
      const responseTimeMs = safeDurationMs(start);
      let payload = null;
      try {
        payload = await response.json();
      } catch {
        payload = null;
      }
      if (!response.ok || payload?.ok !== true) {
        return {
          configured,
          ok: false,
          responseTimeMs,
          errorCode: response.status === 401 ? "invalid_token" : `http_${response.status}`,
          message: response.status === 401
            ? "Telegram bot token was rejected."
            : "Telegram API returned an error during bot check.",
          botUsername: null,
        };
      }
      return {
        configured,
        ok: true,
        responseTimeMs,
        errorCode: null,
        message: defaultChatId
          ? "Telegram bot API reachable and chat ID configured."
          : "Telegram bot reachable, but TELEGRAM_CHAT_ID is missing.",
        botUsername: typeof payload?.result?.username === "string" ? payload.result.username : null,
        chatIdConfigured: Boolean(defaultChatId),
      };
    } catch (error) {
      return {
        configured,
        ok: false,
        responseTimeMs: safeDurationMs(start),
        errorCode: error?.name === "TimeoutError" ? "timeout" : "network_error",
        message: redactSecrets(error?.message || "Unable to reach Telegram API."),
        botUsername: null,
      };
    }
  }

  async function sendMessage(text, { targetChatId = defaultChatId } = {}) {
    if (!token || !targetChatId) {
      throw new Error("Telegram bot token and chat ID are required.");
    }
    const safeText = redactSecrets(text).slice(0, 4000);
    const response = await fetchImpl(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        chat_id: targetChatId,
        text: safeText,
        disable_web_page_preview: true,
      }),
      signal: AbortSignal.timeout(DEFAULT_PROBE_TIMEOUT_MS),
    });
    let payload = null;
    try {
      payload = await response.json();
    } catch {
      payload = null;
    }
    if (!response.ok || payload?.ok !== true) {
      const err = new Error("Telegram rejected the notification message.");
      err.code = response.status === 401 ? "invalid_token" : `http_${response.status}`;
      throw err;
    }
    return {
      sent: true,
      messageId: payload?.result?.message_id ?? null,
    };
  }

  return {
    configured,
    hasToken: token.length > 0,
    hasChatId: defaultChatId.length > 0,
    verifyBot,
    sendMessage,
  };
}

function defaultTlsCheck(hostname, port = 443, timeoutMs = DEFAULT_PROBE_TIMEOUT_MS) {
  return new Promise((resolve) => {
    const start = Date.now();
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      resolve({ ...result, responseTimeMs: safeDurationMs(start) });
    };
    const socket = tls.connect(
      {
        host: hostname,
        port,
        servername: hostname,
        rejectUnauthorized: false,
        timeout: timeoutMs,
      },
      () => {
        try {
          const authorized = socket.authorized;
          const authorizationError = socket.authorizationError || null;
          const cert = socket.getPeerCertificate(false);
          socket.end();
          if (!cert || !cert.valid_to) {
            finish({
              ok: false,
              errorCode: "cert_missing",
              message: "No TLS certificate was returned by the server.",
              valid: false,
              validTo: null,
              validFrom: null,
              daysRemaining: null,
              issuer: null,
            });
            return;
          }
          const validToDate = new Date(cert.valid_to);
          const daysRemaining = Number.isNaN(validToDate.getTime())
            ? null
            : Math.floor((validToDate.getTime() - Date.now()) / (24 * 60 * 60 * 1000));
          const expired = daysRemaining !== null && daysRemaining < 0;
          finish({
            ok: authorized && !expired,
            errorCode: expired ? "cert_expired" : !authorized ? "cert_untrusted" : null,
            message: expired
              ? `Certificate expired ${Math.abs(daysRemaining)} day(s) ago.`
              : !authorized
                ? redactSecrets(`TLS certificate validation failed: ${authorizationError}`)
                : `Valid TLS certificate (${daysRemaining} day(s) remaining).`,
            valid: authorized && !expired,
            validFrom: toIso(cert.valid_from),
            validTo: toIso(cert.valid_to),
            daysRemaining,
            issuer: cert.issuer?.O || cert.issuer?.CN || null,
          });
        } catch (error) {
          socket.destroy();
          finish({
            ok: false,
            errorCode: "tls_error",
            message: redactSecrets(error?.message || "TLS inspection failed."),
            valid: false,
            validTo: null,
            validFrom: null,
            daysRemaining: null,
            issuer: null,
          });
        }
      },
    );
    socket.on("timeout", () => {
      socket.destroy();
      finish({
        ok: false,
        errorCode: "timeout",
        message: "TLS handshake timed out.",
        valid: false,
        validTo: null,
        validFrom: null,
        daysRemaining: null,
        issuer: null,
      });
    });
    socket.on("error", (error) => {
      socket.destroy();
      finish({
        ok: false,
        errorCode: error?.code || "tls_error",
        message: redactSecrets(error?.message || "TLS connection error."),
        valid: false,
        validTo: null,
        validFrom: null,
        daysRemaining: null,
        issuer: null,
      });
    });
  });
}

function overallStatusFromComponents(components) {
  const coreKeys = new Set([
    "backend",
    "database",
    "frontend",
    "gateway_agent",
    "wireguard",
    "vpn_tunnel",
    "payments_paystack",
  ]);
  const relevant = components.filter((c) => coreKeys.has(c.key));
  const monitored = relevant.filter((c) => !["not_configured", "unknown", "checking"].includes(c.status));
  if (monitored.some((c) => c.status === "offline")) {
    return monitored.every((c) => c.status === "offline") ? "offline" : "degraded";
  }
  if (components.some((c) => c.status === "offline")) {
    return "degraded";
  }
  if (components.some((c) => c.status === "degraded")) {
    return "degraded";
  }
  if (monitored.length > 0 && monitored.every((c) => c.status === "operational")) {
    return "operational";
  }
  return "unknown";
}

function sanitizeAlertPreferences(input, existing = DEFAULT_HEALTH_ALERT_PREFERENCES) {
  const next = { ...DEFAULT_HEALTH_ALERT_PREFERENCES, ...existing };
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new Error("Alert preferences must be an object.");
  }
  const allowed = new Set(Object.keys(DEFAULT_HEALTH_ALERT_PREFERENCES));
  for (const key of Object.keys(input)) {
    if (!allowed.has(key)) throw new Error(`Unsupported preference field: ${key}`);
  }
  for (const key of ["enabled", "inAppEnabled", "telegramEnabled", "smsEnabled", "recoveryNotifications"]) {
    if (key in input) {
      if (typeof input[key] !== "boolean") throw new Error(`${key} must be a boolean.`);
      next[key] = input[key];
    }
  }
  if ("smsRecipients" in input) {
    if (
      !Array.isArray(input.smsRecipients) ||
      input.smsRecipients.length > 10 ||
      !input.smsRecipients.every((p) => typeof p === "string" && /^\+233\d{9}$/.test(p.trim()))
    ) {
      throw new Error("SMS recipients must be up to 10 valid +233 phone numbers.");
    }
    next.smsRecipients = [...new Set(input.smsRecipients.map((p) => p.trim()))];
  }
  const ranges = {
    cooldownMinutes: [1, 1440],
    memoryWarningPercent: [50, 98],
    memoryCriticalPercent: [60, 99],
    diskWarningPercent: [50, 98],
    diskCriticalPercent: [60, 99],
    cpuWarningPercent: [50, 98],
    cpuCriticalPercent: [60, 99],
    retentionDays: [1, 180],
  };
  for (const [key, [min, max]] of Object.entries(ranges)) {
    if (key in input) {
      const value = Number(input[key]);
      if (!Number.isSafeInteger(value) || value < min || value > max) {
        throw new Error(`${key} must be a whole number between ${min} and ${max}.`);
      }
      next[key] = value;
    }
  }
  if (next.memoryCriticalPercent <= next.memoryWarningPercent) {
    throw new Error("Memory critical threshold must exceed warning threshold.");
  }
  if (next.diskCriticalPercent <= next.diskWarningPercent) {
    throw new Error("Disk critical threshold must exceed warning threshold.");
  }
  if (next.cpuCriticalPercent <= next.cpuWarningPercent) {
    throw new Error("CPU critical threshold must exceed warning threshold.");
  }
  return next;
}

export function createSystemHealthService({
  config = {},
  devStorage = null,
  isMongoConnected = () => mongoose.connection.readyState === 1,
  requestTelemetry = createRequestTelemetry(),
  notificationService = null,
  smsService = null,
  telegramClient = null,
  routerGatewayService = null,
  usageAccountingService = null,
  fetchImpl = globalThis.fetch,
  dnsLookup = (hostname) => dns.lookup(hostname),
  tlsCheck = defaultTlsCheck,
  now = () => new Date(),
  historyWriteIntervalMs = DEFAULT_HISTORY_WRITE_INTERVAL_MS,
  agentHeartbeatExpiryMs = DEFAULT_AGENT_HEARTBEAT_EXPIRY_MS,
  proxyHeartbeatExpiryMs = DEFAULT_PROXY_HEARTBEAT_EXPIRY_MS,
  logger = console,
} = {}) {
  const effectiveTelegram = telegramClient ?? createTelegramClient({
    botToken: process.env.TELEGRAM_BOT_TOKEN,
    chatId: process.env.TELEGRAM_CHAT_ID,
    fetchImpl,
  });

  let lastCpuUsage = process.cpuUsage();
  let lastCpuAt = Date.now();
  let lastSnapshot = null;
  let lastSuccessfulCheckAt = null;
  let lastCheckError = null;
  let checkInFlight = null;
  let workerTimer = null;
  let expiryLastSeenAt = null;
  const lastWrittenByComponent = new Map();
  const lastStatusByComponent = new Map();
  const telegramStats = {
    lastSuccessAt: null,
    lastFailureAt: null,
    lastError: null,
    sentCount: 0,
    failedCount: 0,
  };

  function hasDb() {
    return !devStorage && isMongoConnected();
  }

  function recordExpiryHeartbeat(timestamp = new Date()) {
    expiryLastSeenAt = timestamp instanceof Date ? timestamp.toISOString() : new Date(timestamp).toISOString();
  }

  async function loadPreferences() {
    try {
      if (hasDb()) {
        const settings = await SiteSettings.findOne({ key: "default" }).select("healthAlertPreferences").lean();
        return { ...DEFAULT_HEALTH_ALERT_PREFERENCES, ...(settings?.healthAlertPreferences ?? {}) };
      }
      if (devStorage?.healthStore?.getPreferences) {
        const stored = devStorage.healthStore.getPreferences();
        return { ...DEFAULT_HEALTH_ALERT_PREFERENCES, ...(stored ?? {}) };
      }
    } catch {
      // Fall back to defaults safely.
    }
    return { ...DEFAULT_HEALTH_ALERT_PREFERENCES };
  }

  async function savePreferences(input) {
    const existing = await loadPreferences();
    const next = sanitizeAlertPreferences(input, existing);
    if (hasDb()) {
      await SiteSettings.findOneAndUpdate(
        { key: "default" },
        { $set: { healthAlertPreferences: next } },
        { upsert: true, returnDocument: "after", setDefaultsOnInsert: true },
      );
      return next;
    }
    if (devStorage?.healthStore?.savePreferences) {
      return devStorage.healthStore.savePreferences(next);
    }
    return next;
  }

  function measureProcessCpuPercent() {
    const currentUsage = process.cpuUsage();
    const currentAt = Date.now();
    const elapsedMs = Math.max(1, currentAt - lastCpuAt);
    const deltaMicros =
      (currentUsage.user - lastCpuUsage.user) +
      (currentUsage.system - lastCpuUsage.system);
    lastCpuUsage = currentUsage;
    lastCpuAt = currentAt;
    const cores = Math.max(1, os.cpus()?.length || 1);
    const percent = (deltaMicros / (elapsedMs * 1000 * cores)) * 100;
    return clampPercent(percent);
  }

  async function checkFrontend() {
    const configuredUrl =
      normalizeUrlCandidate(process.env.PUBLIC_FRONTEND_URL) ||
      (Array.isArray(config.allowedOrigins)
        ? config.allowedOrigins.map(normalizeUrlCandidate).find((u) => u && !u.includes("localhost") && !u.includes("127.0.0.1"))
        : null) ||
      null;
    const commitSha =
      process.env.VERCEL_GIT_COMMIT_SHA ||
      process.env.RENDER_GIT_COMMIT ||
      process.env.GIT_COMMIT_SHA ||
      null;
    if (!configuredUrl) {
      return {
        key: "frontend",
        category: "core",
        displayName: "Frontend Application",
        status: "not_configured",
        responseTimeMs: null,
        errorCode: "frontend_url_missing",
        message: "No public frontend URL is configured (set PUBLIC_FRONTEND_URL or FRONTEND_ORIGINS).",
        explanation: "Without a configured public HTTPS origin, automated frontend availability and SSL checks cannot run.",
        correctiveAction: "Set PUBLIC_FRONTEND_URL (for example, https://xlink-iota.vercel.app) in server environment variables.",
        details: { url: null, httpStatus: null, commitSha },
      };
    }
    const start = Date.now();
    let httpStatus = null;
    let sslInfo = null;
    const parsed = new URL(configuredUrl);
    try {
      const response = await fetchImpl(configuredUrl, {
        method: "GET",
        redirect: "manual",
        signal: AbortSignal.timeout(DEFAULT_PROBE_TIMEOUT_MS),
      });
      httpStatus = response.status;
      const responseTimeMs = safeDurationMs(start);
      if (parsed.protocol === "https:") {
        sslInfo = await tlsCheck(parsed.hostname, Number(parsed.port || 443));
      }
      const ok = httpStatus >= 200 && httpStatus < 400;
      const sslBad = sslInfo && !sslInfo.ok;
      const sslWarn = sslInfo && sslInfo.ok && sslInfo.daysRemaining !== null && sslInfo.daysRemaining < 21;
      const status = !ok || sslBad ? "offline" : (responseTimeMs > 2500 || sslWarn) ? "degraded" : "operational";
      return {
        key: "frontend",
        category: "core",
        displayName: "Frontend Application",
        status,
        responseTimeMs,
        errorCode: !ok ? `http_${httpStatus}` : sslBad ? sslInfo.errorCode : sslWarn ? "cert_expiring_soon" : null,
        message: !ok
          ? `Frontend returned HTTP ${httpStatus}.`
          : sslBad
            ? sslInfo.message
            : sslWarn
              ? `Frontend reachable (HTTP ${httpStatus}) but SSL certificate expires in ${sslInfo.daysRemaining} days.`
              : `Frontend reachable (HTTP ${httpStatus}) in ${responseTimeMs}ms.`,
        explanation: "Verified by making a live HTTP GET request to the configured frontend origin and inspecting its TLS certificate.",
        correctiveAction: status === "operational"
          ? "No action required."
          : "Verify your frontend deployment status on Vercel and confirm DNS and HTTPS certificates are valid.",
        details: {
          url: configuredUrl,
          httpStatus,
          commitSha: commitSha ? commitSha.slice(0, 12) : null,
          ssl: sslInfo,
          lastSuccessAt: status === "operational" ? now().toISOString() : null,
        },
      };
    } catch (error) {
      return {
        key: "frontend",
        category: "core",
        displayName: "Frontend Application",
        status: "offline",
        responseTimeMs: safeDurationMs(start),
        errorCode: error?.name === "TimeoutError" ? "timeout" : "network_error",
        message: redactSecrets(error?.message || "Unable to reach frontend URL."),
        explanation: "An outbound HTTP request to the configured frontend URL failed or timed out.",
        correctiveAction: "Check frontend hosting availability, DNS resolution, and outbound firewall rules.",
        details: { url: configuredUrl, httpStatus, commitSha: commitSha ? commitSha.slice(0, 12) : null, ssl: sslInfo },
      };
    }
  }

  async function checkBackend(prefs) {
    const mem = process.memoryUsage();
    const totalMem = os.totalmem();
    const heapRatio = mem.heapTotal > 0 ? clampPercent((mem.heapUsed / mem.heapTotal) * 100) : null;
    const rssOfSystem = totalMem > 0 ? clampPercent((mem.rss / totalMem) * 100) : null;
    const cpuPercent = measureProcessCpuPercent();
    const telemetry = requestTelemetry.snapshot();
    const memHigh = rssOfSystem !== null && rssOfSystem >= prefs.memoryCriticalPercent;
    const memWarn = rssOfSystem !== null && rssOfSystem >= prefs.memoryWarningPercent;
    const status = memHigh ? "degraded" : memWarn || telemetry.errorCount5xx >= 10 ? "degraded" : "operational";
    return {
      key: "backend",
      category: "core",
      displayName: "Backend API",
      status,
      responseTimeMs: telemetry.avgResponseTimeMs ?? 0,
      errorCode: memHigh ? "memory_critical" : memWarn ? "memory_high" : telemetry.errorCount5xx >= 10 ? "elevated_5xx" : null,
      message: status === "operational"
        ? `API online (Node ${process.version}, uptime ${Math.round(process.uptime())}s).`
        : memWarn || memHigh
          ? `Backend running with elevated memory usage (${rssOfSystem}% of host RAM).`
          : `Backend running with ${telemetry.errorCount5xx} recent 5xx errors.`,
      explanation: "Measured directly from the running Node.js API process and live request middleware counters.",
      correctiveAction: status === "operational"
        ? "No action required."
        : "Inspect recent backend 5xx errors in System Logs and monitor heap/RSS memory growth.",
      details: {
        nodeVersion: process.version,
        appVersion,
        uptimeSeconds: Math.round(process.uptime()),
        memory: {
          rssBytes: mem.rss,
          heapUsedBytes: mem.heapUsed,
          heapTotalBytes: mem.heapTotal,
          externalBytes: mem.external,
          heapUsagePercent: heapRatio,
          rssSystemPercent: rssOfSystem,
        },
        cpuUsagePercent: cpuPercent,
        activeRequests: telemetry.activeRequests,
        totalRequests: telemetry.totalRequests,
        errorCount5xx: telemetry.errorCount5xx,
        avgResponseTimeMs: telemetry.avgResponseTimeMs,
        lastSuccessfulRequestAt: telemetry.lastSuccessfulRequestAt,
        recentErrors: telemetry.recentErrors,
      },
    };
  }

  async function checkDatabase() {
    if (!hasDb()) {
      const hasUri = Boolean(config.mongoUri || process.env.MONGODB_URI);
      return {
        key: "database",
        category: "core",
        displayName: "Database (MongoDB Atlas)",
        status: devStorage ? "degraded" : "offline",
        responseTimeMs: null,
        errorCode: devStorage ? (hasUri ? "mongo_connection_failed" : "in_memory_fallback") : "db_disconnected",
        message: devStorage
          ? hasUri
            ? "MONGODB_URI is set, but connection failed. Running on temporary in-memory storage."
            : "Running on temporary in-memory storage (MONGODB_URI not configured)."
          : "MongoDB connection is disconnected.",
        explanation: "Database readiness requires an active MongoDB Atlas connection that passes both ping and read/write verification.",
        correctiveAction: "Configure a reachable MONGODB_URI and confirm IP allowlist/network access in MongoDB Atlas.",
        details: {
          mode: devStorage ? "in-memory" : "disconnected",
          readyState: mongoose.connection.readyState,
          pingOk: false,
          readWriteOk: false,
          poolSize: null,
        },
      };
    }

    const start = Date.now();
    let pingOk = false;
    let readWriteOk = false;
    let poolInfo = null;
    try {
      const db = mongoose.connection.db;
      await db.admin().command({ ping: 1 });
      pingOk = true;

      const probeId = "system-health-probe";
      const probeCollection = db.collection("system_health_probes");
      const probeTime = now();
      await probeCollection.updateOne(
        { _id: probeId },
        { $set: { probedAt: probeTime, status: "ok" } },
        { upsert: true },
      );
      const doc = await probeCollection.findOne({ _id: probeId });
      readWriteOk = Boolean(doc && doc.status === "ok");

      const client = mongoose.connection.getClient?.();
      const maxPoolSize = client?.options?.maxPoolSize ?? null;
      poolInfo = {
        readyState: mongoose.connection.readyState,
        maxPoolSize,
        databaseName: mongoose.connection.name || null,
      };
      const responseTimeMs = safeDurationMs(start);
      const status = !readWriteOk ? "degraded" : responseTimeMs > 1500 ? "degraded" : "operational";
      return {
        key: "database",
        category: "core",
        displayName: "Database (MongoDB Atlas)",
        status,
        responseTimeMs,
        errorCode: !readWriteOk ? "read_write_failed" : responseTimeMs > 1500 ? "high_latency" : null,
        message: !readWriteOk
          ? "MongoDB ping succeeded, but read/write probe failed."
          : `MongoDB ping and read/write probe succeeded in ${responseTimeMs}ms.`,
        explanation: "Verified live using MongoDB admin ping and a non-destructive read/write probe on system_health_probes (no credentials exposed).",
        correctiveAction: status === "operational"
          ? "No action required."
          : "Check MongoDB Atlas cluster health, write permissions, and network latency.",
        details: {
          mode: "mongodb",
          readyState: mongoose.connection.readyState,
          pingOk,
          readWriteOk,
          pool: poolInfo,
          lastSuccessAt: now().toISOString(),
        },
      };
    } catch (error) {
      return {
        key: "database",
        category: "core",
        displayName: "Database (MongoDB Atlas)",
        status: "offline",
        responseTimeMs: safeDurationMs(start),
        errorCode: error?.name || "db_error",
        message: redactSecrets(error?.message || "MongoDB ping or read/write probe failed."),
        explanation: "MongoDB ping or probe operation raised an exception. Connection details are redacted.",
        correctiveAction: "Verify MongoDB Atlas availability, IP access list, and database user permissions.",
        details: {
          mode: "mongodb",
          readyState: mongoose.connection.readyState,
          pingOk,
          readWriteOk,
          pool: poolInfo,
        },
      };
    }
  }

  async function loadGatewayAndRouterData() {
    if (!hasDb()) {
      const snap = devStorage?.healthStore?.getDataSnapshot?.() ?? { routers: [] };
      return {
        agentStatus: null,
        proxyStatus: null,
        registrations: [],
        proxyRouterHealth: [],
        routers: snap.routers ?? [],
        gatewayJobs: [],
        routerCommands: [],
      };
    }
    const [agentStatus, proxyStatus, registrations, proxyRouterHealth, routers, gatewayJobs, routerCommands] =
      await Promise.all([
        config.routerGatewayId
          ? RouterGatewayAgentStatus.findOne({ gatewayId: config.routerGatewayId }).select("+gatewayPublicKey").lean()
          : RouterGatewayAgentStatus.findOne({}).sort({ lastSeenAt: -1 }).select("+gatewayPublicKey").lean(),
        config.routerGatewayId
          ? RouterProxyStatus.findOne({ gatewayId: config.routerGatewayId }).lean()
          : RouterProxyStatus.findOne({}).sort({ lastPollAt: -1 }).lean(),
        RouterGatewayRegistration.find({ active: true }).select("-wireGuardPublicKey").lean(),
        RouterProxyRouterHealth.find({}).lean(),
        Router.find({}).sort({ createdAt: -1 }).lean(),
        RouterGatewayJob.find({}).sort({ createdAt: -1 }).limit(200).lean(),
        RouterCommand.find({}).sort({ createdAt: -1 }).limit(200).lean(),
      ]);
    return {
      agentStatus,
      proxyStatus,
      registrations,
      proxyRouterHealth,
      routers,
      gatewayJobs,
      routerCommands,
    };
  }

  function buildGatewayInfrastructure(gwData, prefs, { includePublicIp = false } = {}) {
    const currentNow = now().getTime();
    const handshakeTtlMs = (config.routerGatewayHandshakeTtlSeconds ?? 120) * 1000;
    const gatewayConfigured = Boolean(config.routerGatewayEnabled && config.routerGatewayId);
    const agent = gwData.agentStatus;
    const proxy = gwData.proxyStatus;
    const host = agent?.hostMetrics ?? null;
    const agentAgeMs = agent?.lastSeenAt ? currentNow - new Date(agent.lastSeenAt).getTime() : null;
    const agentFresh = agentAgeMs !== null && agentAgeMs <= agentHeartbeatExpiryMs;
    const proxyAgeMs = proxy?.lastPollAt ? currentNow - new Date(proxy.lastPollAt).getTime() : null;
    const proxyFresh = proxyAgeMs !== null && proxyAgeMs <= proxyHeartbeatExpiryMs;

    // 1. Gateway Agent
    let gatewayAgentComponent;
    if (!gatewayConfigured && !agent) {
      gatewayAgentComponent = {
        key: "gateway_agent",
        category: "infrastructure",
        displayName: "VPS Gateway Agent",
        status: "not_configured",
        responseTimeMs: null,
        errorCode: "gateway_not_configured",
        message: "WireGuard gateway is not enabled on this backend (ROUTER_GATEWAY_ENABLED is false).",
        explanation: "No authenticated gateway heartbeat is expected until ROUTER_GATEWAY_ENABLED=true and the VPS agent is running.",
        correctiveAction: "Configure ROUTER_GATEWAY_* environment variables and start xlink-gateway-agent.service on the VPS.",
        details: { gatewayId: config.routerGatewayId ?? null, lastHeartbeatAt: null },
      };
    } else if (!agent) {
      gatewayAgentComponent = {
        key: "gateway_agent",
        category: "infrastructure",
        displayName: "VPS Gateway Agent",
        status: "offline",
        responseTimeMs: null,
        errorCode: "no_heartbeat",
        message: "No authenticated heartbeat has been received from the VPS gateway agent yet.",
        explanation: "The backend is configured for a gateway agent, but no signed status report is stored.",
        correctiveAction: "Check xlink-gateway-agent.service status, outbound HTTPS connectivity, and shared secret on the VPS.",
        details: { gatewayId: config.routerGatewayId ?? null, lastHeartbeatAt: null, peerCount: 0 },
      };
    } else {
      const publicKeyMatches = !config.routerGatewayPublicKey || agent.gatewayPublicKey === config.routerGatewayPublicKey;
      const interfaceMatches = !config.routerGatewayInterface || agent.interfaceName === config.routerGatewayInterface;
      const status = !agentFresh ? "offline" : (!publicKeyMatches || !interfaceMatches) ? "degraded" : "operational";
      gatewayAgentComponent = {
        key: "gateway_agent",
        category: "infrastructure",
        displayName: "VPS Gateway Agent",
        status,
        responseTimeMs: agentAgeMs !== null ? Math.max(0, Math.round(agentAgeMs)) : null,
        errorCode: !agentFresh ? "heartbeat_stale" : !publicKeyMatches ? "public_key_mismatch" : !interfaceMatches ? "interface_mismatch" : null,
        message: !agentFresh
          ? `Gateway agent heartbeat is stale (${Math.round(agentAgeMs / 1000)}s ago).`
          : (!publicKeyMatches || !interfaceMatches)
            ? "Gateway agent is reporting an unexpected interface or public key."
            : `Gateway agent ${agent.gatewayId} online (${Math.round(agentAgeMs / 1000)}s ago).`,
        explanation: "Derived from signed, timestamped, replay-protected POST /api/router-gateway/agent/status heartbeats.",
        correctiveAction: status === "operational"
          ? "No action required."
          : "Verify xlink-gateway-agent.service on the VPS and confirm interface/public key configuration matches.",
        details: {
          gatewayId: agent.gatewayId,
          interfaceName: agent.interfaceName,
          connectedAt: toIso(agent.connectedAt),
          lastHeartbeatAt: toIso(agent.lastSeenAt),
          heartbeatAgeSeconds: agentAgeMs !== null ? Math.round(agentAgeMs / 1000) : null,
          peerCount: agent.peerCount ?? 0,
        },
      };
    }

    // 2. VPS Server (only from real hostMetrics reported by gateway agent)
    let vpsComponent;
    if (!agent || !host) {
      vpsComponent = {
        key: "vps_server",
        category: "infrastructure",
        displayName: "VPS Server",
        status: !gatewayConfigured ? "not_configured" : !agentFresh ? "offline" : "unknown",
        responseTimeMs: null,
        errorCode: !gatewayConfigured ? "vps_not_configured" : !agentFresh ? "vps_unreachable" : "host_metrics_unavailable",
        message: !gatewayConfigured
          ? "VPS gateway monitoring is not configured."
          : !agentFresh
            ? "VPS gateway agent is offline; host metrics cannot be verified."
            : "Gateway agent is online, but host CPU/RAM/disk metrics have not been reported yet.",
        explanation: "Host telemetry is collected exclusively from authenticated gateway agent heartbeats—no values are estimated or fabricated.",
        correctiveAction: "Deploy the updated server/gatewayAgent.js to your VPS so it reports CPU, RAM, disk, and uptime in its signed heartbeat.",
        details: {
          hostname: null,
          os: null,
          uptimeSeconds: null,
          cpuUsagePercent: null,
          memoryUsagePercent: null,
          diskUsagePercent: null,
          diskAvailableBytes: null,
          publicIp: includePublicIp ? (config.routerGatewayEndpointAddress ?? null) : null,
          lastHeartbeatAt: toIso(agent?.lastSeenAt),
        },
      };
    } else {
      const warnings = [];
      const criticals = [];
      if (host.cpuUsagePercent !== null && host.cpuUsagePercent >= prefs.cpuCriticalPercent) criticals.push(`CPU ${host.cpuUsagePercent}%`);
      else if (host.cpuUsagePercent !== null && host.cpuUsagePercent >= prefs.cpuWarningPercent) warnings.push(`CPU ${host.cpuUsagePercent}%`);
      if (host.memoryUsagePercent !== null && host.memoryUsagePercent >= prefs.memoryCriticalPercent) criticals.push(`RAM ${host.memoryUsagePercent}%`);
      else if (host.memoryUsagePercent !== null && host.memoryUsagePercent >= prefs.memoryWarningPercent) warnings.push(`RAM ${host.memoryUsagePercent}%`);
      if (host.diskUsagePercent !== null && host.diskUsagePercent >= prefs.diskCriticalPercent) criticals.push(`Disk ${host.diskUsagePercent}%`);
      else if (host.diskUsagePercent !== null && host.diskUsagePercent >= prefs.diskWarningPercent) warnings.push(`Disk ${host.diskUsagePercent}%`);

      const status = !agentFresh ? "offline" : criticals.length > 0 ? "offline" : warnings.length > 0 ? "degraded" : "operational";
      vpsComponent = {
        key: "vps_server",
        category: "infrastructure",
        displayName: "VPS Server",
        status,
        responseTimeMs: null,
        errorCode: !agentFresh ? "vps_heartbeat_stale" : criticals.length > 0 ? "resource_critical" : warnings.length > 0 ? "resource_warning" : null,
        message: !agentFresh
          ? "Last VPS heartbeat is stale."
          : criticals.length > 0
            ? `Critical resource pressure: ${criticals.join(", ")}.`
            : warnings.length > 0
              ? `Elevated resource usage: ${warnings.join(", ")}.`
              : `VPS ${host.hostname || agent.gatewayId} reporting healthy resource usage.`,
        explanation: "Reported directly by the authenticated VPS gateway agent over HMAC-signed HTTPS.",
        correctiveAction: status === "operational"
          ? "No action required."
          : "SSH into the VPS to inspect high-usage processes, logs, or free disk space.",
        details: {
          hostname: host.hostname,
          os: [host.osPlatform, host.osRelease, host.arch].filter(Boolean).join(" ") || null,
          uptimeSeconds: host.uptimeSeconds,
          cpuCores: host.cpuCores,
          loadAverage1m: host.loadAverage1m,
          cpuUsagePercent: host.cpuUsagePercent,
          memoryTotalBytes: host.memoryTotalBytes,
          memoryUsedBytes: host.memoryUsedBytes,
          memoryUsagePercent: host.memoryUsagePercent,
          diskTotalBytes: host.diskTotalBytes,
          diskUsedBytes: host.diskUsedBytes,
          diskAvailableBytes: host.diskAvailableBytes,
          diskUsagePercent: host.diskUsagePercent,
          publicIp: includePublicIp ? (host.publicIp || config.routerGatewayEndpointAddress || null) : null,
          lastHeartbeatAt: toIso(host.reportedAt || agent.lastSeenAt),
        },
      };
    }

    // 3. WireGuard
    const activeRegs = gwData.registrations ?? [];
    let activePeerCount = 0;
    let stalePeerCount = 0;
    let missingHandshakeCount = 0;
    let totalRxBytes = 0;
    let totalTxBytes = 0;
    const peerSummaries = activeRegs.map((reg) => {
      const handshakeMs = reg.lastHandshakeAt ? new Date(reg.lastHandshakeAt).getTime() : null;
      const handshakeAgeSeconds = handshakeMs ? Math.max(0, Math.round((currentNow - handshakeMs) / 1000)) : null;
      const handshakeFresh = Boolean(
        handshakeMs &&
        handshakeMs <= currentNow + 30_000 &&
        currentNow - handshakeMs <= handshakeTtlMs,
      );
      const isConnected = reg.provisioningStatus === "provisioned" && reg.status === "connected" && agentFresh && handshakeFresh;
      if (isConnected) activePeerCount += 1;
      else if (handshakeMs) stalePeerCount += 1;
      else missingHandshakeCount += 1;
      totalRxBytes += reg.transferRxBytes ?? 0;
      totalTxBytes += reg.transferTxBytes ?? 0;
      return {
        routerId: String(reg.routerId),
        tunnelAddress: reg.tunnelAddress,
        provisioningStatus: reg.provisioningStatus,
        connectionStatus: isConnected ? "connected" : handshakeMs ? "stale" : "offline",
        statusReason: reg.statusReason ?? null,
        lastHandshakeAt: toIso(reg.lastHandshakeAt),
        handshakeAgeSeconds,
        transferRxBytes: reg.transferRxBytes ?? 0,
        transferTxBytes: reg.transferTxBytes ?? 0,
      };
    });

    let wireguardComponent;
    if (!gatewayConfigured && !agent) {
      wireguardComponent = {
        key: "wireguard",
        category: "infrastructure",
        displayName: "WireGuard Interface",
        status: "not_configured",
        responseTimeMs: null,
        errorCode: "wireguard_not_configured",
        message: "WireGuard gateway is not configured.",
        explanation: "Enable ROUTER_GATEWAY_ENABLED=true and configure the gateway interface to monitor WireGuard peers.",
        correctiveAction: "Configure WireGuard settings and deploy xlink-gateway-agent.service.",
        details: {
          interfaceName: config.routerGatewayInterface ?? "wg0",
          interfaceIp: config.routerGatewayTunnelAddress ?? null,
          listenPort: config.routerGatewayEndpointPort ?? null,
          configuredPeers: 0,
          activePeers: 0,
          stalePeers: 0,
          peers: [],
        },
      };
    } else if (!agentFresh) {
      wireguardComponent = {
        key: "wireguard",
        category: "infrastructure",
        displayName: "WireGuard Interface",
        status: "offline",
        responseTimeMs: null,
        errorCode: "gateway_offline",
        message: "WireGuard interface state cannot be verified because the gateway agent heartbeat is stale or missing.",
        explanation: "A WireGuard interface is only reported operational when confirmed by a fresh gateway heartbeat.",
        correctiveAction: "Restore xlink-gateway-agent.service and verify the wg0 interface is up on the VPS.",
        details: {
          interfaceName: agent?.interfaceName ?? config.routerGatewayInterface ?? "wg0",
          interfaceIp: host?.interfaceAddress ?? config.routerGatewayTunnelAddress ?? null,
          listenPort: host?.listenPort ?? config.routerGatewayEndpointPort ?? null,
          publicKey: config.routerGatewayPublicKey ?? null,
          handshakeTtlSeconds: config.routerGatewayHandshakeTtlSeconds ?? 120,
          configuredPeers: activeRegs.length,
          activePeers: 0,
          stalePeers: stalePeerCount,
          missingHandshakePeers: missingHandshakeCount,
          totalRxBytes,
          totalTxBytes,
          lastSyncAt: toIso(agent?.lastSeenAt),
          peers: peerSummaries,
        },
      };
    } else {
      const hasStale = activeRegs.length > 0 && (stalePeerCount > 0 || missingHandshakeCount > 0);
      const wgStatus = activeRegs.length > 0 && activePeerCount === 0 ? "degraded" : hasStale ? "degraded" : "operational";
      wireguardComponent = {
        key: "wireguard",
        category: "infrastructure",
        displayName: "WireGuard Interface",
        status: wgStatus,
        responseTimeMs: null,
        errorCode: hasStale ? "stale_or_missing_handshakes" : null,
        message: activeRegs.length === 0
          ? `Interface ${agent.interfaceName} online (0 configured peers).`
          : `Interface ${agent.interfaceName}: ${activePeerCount}/${activeRegs.length} peers connected, ${stalePeerCount} stale handshake(s).`,
        explanation: "Configured peers are only counted as connected when their latest handshake is fresh within the configured TTL threshold.",
        correctiveAction: wgStatus === "operational"
          ? "No action required."
          : "Inspect routers with stale or missing handshakes and verify UDP connectivity to the VPS.",
        details: {
          interfaceName: agent.interfaceName,
          interfaceIp: host?.interfaceAddress ?? config.routerGatewayTunnelAddress ?? null,
          listenPort: host?.listenPort ?? config.routerGatewayEndpointPort ?? null,
          publicKey: config.routerGatewayPublicKey ?? null,
          handshakeTtlSeconds: config.routerGatewayHandshakeTtlSeconds ?? 120,
          configuredPeers: activeRegs.length,
          reportedPeerCount: agent.peerCount ?? 0,
          activePeers: activePeerCount,
          stalePeers: stalePeerCount,
          missingHandshakePeers: missingHandshakeCount,
          totalRxBytes,
          totalTxBytes,
          lastSyncAt: toIso(agent.lastSeenAt),
          peers: peerSummaries,
        },
      };
    }

    // 4. Per-router 5-stage diagnostic breakdown + VPN tunnel summary
    const regByRouter = new Map(activeRegs.map((r) => [String(r.routerId), r]));
    const proxyByRouter = new Map((gwData.proxyRouterHealth ?? []).map((p) => [String(p.routerId), p]));
    const routerDiagnostics = (gwData.routers ?? []).map((router) => {
      const id = String(router._id ?? router.id);
      const reg = regByRouter.get(id) ?? null;
      const pHealth = proxyByRouter.get(id) ?? null;
      const registered = router.registrationStatus === "registered";
      const peerProvisioned = Boolean(reg && reg.active && reg.provisioningStatus === "provisioned");
      const handshakeMs = reg?.lastHandshakeAt ? new Date(reg.lastHandshakeAt).getTime() : null;
      const handshakeEstablished = Boolean(
        peerProvisioned &&
        handshakeMs &&
        handshakeMs <= currentNow + 30_000 &&
        currentNow - handshakeMs <= handshakeTtlMs,
      );
      const tunnelReachable = Boolean(peerProvisioned && handshakeEstablished && agentFresh && reg.status === "connected");
      const pReportedMs = pHealth?.reportedAt ? new Date(pHealth.reportedAt).getTime() : null;
      const pFresh = Boolean(pReportedMs && currentNow - pReportedMs <= proxyHeartbeatExpiryMs * 2);
      const mgmtState = pHealth?.managementConnectionStatus ?? "unknown";
      const managementApiVerified = Boolean(
        (pFresh && ["authenticated", "connected", "online"].includes(mgmtState)) ||
        (router.routerAuthenticatedAt && currentNow - new Date(router.routerAuthenticatedAt).getTime() <= 10 * 60 * 1000 && !pHealth),
      );
      const fullyConnected = registered && peerProvisioned && handshakeEstablished && tunnelReachable && managementApiVerified;
      const overallStatus = !router.enabled
        ? "not_configured"
        : fullyConnected
          ? "operational"
          : (peerProvisioned && (handshakeEstablished || tunnelReachable))
            ? "degraded"
            : registered
              ? "offline"
              : "unknown";
      const failedCommands = (gwData.routerCommands ?? []).filter(
        (cmd) => String(cmd.routerId) === id && ["failed", "expired", "uncertain"].includes(cmd.status),
      );
      return {
        routerId: id,
        displayName: router.displayName,
        identity: reg?.routerIdentity ?? null,
        model: router.deviceModel || router.bootstrapReport?.boardName || "",
        routerOsVersion: router.firmwareVersion || router.bootstrapReport?.routerOsVersion || router.metadata?.routerOsVersion || "",
        site: router.location || "",
        enabled: router.enabled !== false,
        tunnelAddress: reg?.tunnelAddress ?? router.bootstrapReport?.tunnelAddress ?? null,
        status: overallStatus,
        fullyConnected,
        stages: {
          registered,
          peerProvisioned,
          handshakeEstablished,
          tunnelReachable,
          managementApiVerified,
        },
        wireGuardStatus: !reg ? "not_configured" : peerProvisioned ? (handshakeEstablished ? "connected" : "stale") : reg.provisioningStatus,
        vpnTunnelStatus: tunnelReachable ? "reachable" : peerProvisioned ? "unreachable" : "not_provisioned",
        managementApiStatus: managementApiVerified ? "verified" : mgmtState,
        lastHandshakeAt: toIso(reg?.lastHandshakeAt),
        lastSeenAt: toIso(reg?.lastSeenAt ?? pHealth?.reportedAt),
        lastSuccessfulCheckAt: toIso(router.routerAuthenticatedAt ?? pHealth?.lastCheckedAt),
        transferRxBytes: reg?.transferRxBytes ?? 0,
        transferTxBytes: reg?.transferTxBytes ?? 0,
        recentFailureCount: failedCommands.length,
        statusReason: reg?.statusReason ?? null,
      };
    });

    const enabledRouters = routerDiagnostics.filter((r) => r.enabled);
    const fullyConnectedCount = enabledRouters.filter((r) => r.fullyConnected).length;

    let vpnComponent;
    if (!gatewayConfigured && !proxy) {
      vpnComponent = {
        key: "vpn_tunnel",
        category: "infrastructure",
        displayName: "VPN Tunnel & Management Proxy",
        status: "not_configured",
        responseTimeMs: null,
        errorCode: "vpn_not_configured",
        message: "VPN gateway and management proxy are not enabled on this server.",
        explanation: "Enable ROUTER_GATEWAY_ENABLED and ROUTER_GATEWAY_PROXY_MODE_ENABLED to monitor end-to-end router tunnels.",
        correctiveAction: "Configure the London VPS gateway and management proxy services.",
        details: { fullyConnectedRouters: 0, totalEnabledRouters: enabledRouters.length, proxyFresh: false },
      };
    } else {
      const status = !agentFresh && !proxyFresh
        ? "offline"
        : enabledRouters.length > 0 && fullyConnectedCount === 0
          ? "offline"
          : enabledRouters.length > 0 && fullyConnectedCount < enabledRouters.length
            ? "degraded"
            : !proxyFresh
              ? "degraded"
              : "operational";
      vpnComponent = {
        key: "vpn_tunnel",
        category: "infrastructure",
        displayName: "VPN Tunnel & Management Proxy",
        status,
        responseTimeMs: proxyAgeMs !== null ? Math.max(0, Math.round(proxyAgeMs)) : null,
        errorCode: status === "operational" ? null : !proxyFresh ? "proxy_heartbeat_stale" : "routers_not_fully_connected",
        message: enabledRouters.length === 0
          ? proxyFresh
            ? "Management proxy online (no enabled routers registered)."
            : "Management proxy heartbeat is stale or missing."
          : `${fullyConnectedCount}/${enabledRouters.length} router(s) fully connected through VPN and verified by management API.`,
        explanation: "A router is only marked FULLY CONNECTED when registered, peer-provisioned, handshake-fresh, tunnel-reachable, and management-API-verified.",
        correctiveAction: status === "operational"
          ? "No action required."
          : "Open the Routers tab to see which of the 5 connectivity stages is failing.",
        details: {
          proxyLastPollAt: toIso(proxy?.lastPollAt),
          proxyFresh,
          proxyTrackedRouters: proxy?.trackedRouters ?? 0,
          fullyConnectedRouters: fullyConnectedCount,
          totalEnabledRouters: enabledRouters.length,
        },
      };
    }

    const routersComponent = {
      key: "mikrotik_routers",
      category: "router",
      displayName: "MikroTik Routers",
      status: enabledRouters.length === 0
        ? "not_configured"
        : fullyConnectedCount === enabledRouters.length
          ? "operational"
          : fullyConnectedCount > 0
            ? "degraded"
            : "offline",
      responseTimeMs: null,
      errorCode: enabledRouters.length === 0 ? "no_routers_registered" : fullyConnectedCount < enabledRouters.length ? "router_connectivity_issue" : null,
      message: enabledRouters.length === 0
        ? "No enabled MikroTik routers are registered."
        : `${fullyConnectedCount} of ${enabledRouters.length} router(s) fully connected.`,
      explanation: "Aggregates real registration, WireGuard peer, tunnel reachability, and RouterOS management API checks.",
      correctiveAction: enabledRouters.length === 0
        ? "Register your MikroTik router in the Routers section."
        : fullyConnectedCount < enabledRouters.length
          ? "Inspect individual router diagnostics to run a connection test or reconcile WireGuard peers."
          : "No action required.",
      details: {
        totalRouters: routerDiagnostics.length,
        enabledRouters: enabledRouters.length,
        fullyConnectedRouters: fullyConnectedCount,
      },
    };

    return {
      gatewayAgentComponent,
      vpsComponent,
      wireguardComponent,
      vpnComponent,
      routersComponent,
      routerDiagnostics,
    };
  }

  async function checkPaymentsAndTransactions() {
    const paystackKey = typeof config.paystackSecretKey === "string" ? config.paystackSecretKey.trim() : "";
    let txStats = {
      lastSuccessAt: null,
      lastFailureAt: null,
      failedLast24h: 0,
      pendingActivation: 0,
      failedActivation: 0,
    };
    const since24h = new Date(now().getTime() - 24 * 60 * 60 * 1000);
    try {
      if (hasDb()) {
        const [lastSuccess, lastFailure, failedLast24h, pendingActivation, failedActivation] = await Promise.all([
          Transaction.findOne({ status: "success" }).sort({ verifiedAt: -1, updatedAt: -1 }).select("verifiedAt updatedAt").lean(),
          Transaction.findOne({ status: "failed" }).sort({ updatedAt: -1 }).select("updatedAt errorCode").lean(),
          Transaction.countDocuments({ status: "failed", updatedAt: { $gte: since24h } }),
          Transaction.countDocuments({ status: "success", activationStatus: "pending" }),
          Transaction.countDocuments({ status: "success", activationStatus: "failed" }),
        ]);
        txStats = {
          lastSuccessAt: toIso(lastSuccess?.verifiedAt ?? lastSuccess?.updatedAt),
          lastFailureAt: toIso(lastFailure?.updatedAt),
          lastFailureCode: lastFailure?.errorCode ?? null,
          failedLast24h,
          pendingActivation,
          failedActivation,
        };
      } else if (devStorage?.healthStore?.getDataSnapshot) {
        const txs = devStorage.healthStore.getDataSnapshot().transactions ?? [];
        const successes = txs.filter((t) => t.status === "success").sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
        const failures = txs.filter((t) => t.status === "failed").sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
        txStats = {
          lastSuccessAt: toIso(successes[0]?.verifiedAt ?? successes[0]?.createdAt),
          lastFailureAt: toIso(failures[0]?.createdAt),
          lastFailureCode: failures[0]?.errorCode ?? null,
          failedLast24h: failures.filter((t) => new Date(t.createdAt) >= since24h).length,
          pendingActivation: successes.filter((t) => t.activationStatus === "pending").length,
          failedActivation: successes.filter((t) => t.activationStatus === "failed").length,
        };
      }
    } catch {
      // Keep zeroed stats if query fails.
    }

    let paystackComponent;
    if (!paystackKey) {
      paystackComponent = {
        key: "payments_paystack",
        category: "payment",
        displayName: "Paystack Payment Gateway",
        status: "not_configured",
        responseTimeMs: null,
        errorCode: "paystack_key_missing",
        message: "PAYSTACK_SECRET_KEY is not configured.",
        explanation: "Live payment verification and webhook processing require a valid server-side Paystack secret key.",
        correctiveAction: "Set PAYSTACK_SECRET_KEY in your backend environment variables.",
        details: { configured: false, ...txStats },
      };
    } else {
      const start = Date.now();
      try {
        // Non-transactional read-only endpoint to verify API reachability & auth without creating a payment.
        const response = await fetchImpl("https://api.paystack.co/bank?perPage=1", {
          method: "GET",
          headers: {
            Authorization: `Bearer ${paystackKey}`,
            Accept: "application/json",
          },
          signal: AbortSignal.timeout(DEFAULT_PROBE_TIMEOUT_MS),
        });
        const responseTimeMs = safeDurationMs(start);
        const ok = response.ok;
        const authError = response.status === 401 || response.status === 403;
        const status = authError || !ok ? "offline" : responseTimeMs > 3000 ? "degraded" : "operational";
        paystackComponent = {
          key: "payments_paystack",
          category: "payment",
          displayName: "Paystack Payment Gateway",
          status,
          responseTimeMs,
          errorCode: authError ? "invalid_credentials" : !ok ? `http_${response.status}` : responseTimeMs > 3000 ? "high_latency" : null,
          message: authError
            ? "Paystack rejected the configured API credentials."
            : !ok
              ? `Paystack API returned HTTP ${response.status}.`
              : `Paystack API verified reachable in ${responseTimeMs}ms (read-only check; no payment created).`,
          explanation: "Verified via a safe, non-transactional read-only call to Paystack's bank list endpoint.",
          correctiveAction: status === "operational"
            ? "No action required."
            : "Verify PAYSTACK_SECRET_KEY and check Paystack service status.",
          details: { configured: true, httpStatus: response.status, webhookEndpoint: "/api/payments/webhook", ...txStats },
        };
      } catch (error) {
        paystackComponent = {
          key: "payments_paystack",
          category: "payment",
          displayName: "Paystack Payment Gateway",
          status: "offline",
          responseTimeMs: safeDurationMs(start),
          errorCode: error?.name === "TimeoutError" ? "timeout" : "network_error",
          message: redactSecrets(error?.message || "Unable to reach Paystack API."),
          explanation: "Outbound HTTPS connectivity check to api.paystack.co failed.",
          correctiveAction: "Check server outbound internet access and DNS resolution.",
          details: { configured: true, ...txStats },
        };
      }
    }

    const momoComponent = {
      key: "payments_momo",
      category: "payment",
      displayName: "Mobile Money Integration",
      status: paystackComponent.status === "operational"
        ? "operational"
        : paystackComponent.status === "not_configured"
          ? "not_configured"
          : "degraded",
      responseTimeMs: paystackComponent.responseTimeMs,
      errorCode: paystackComponent.status === "operational" ? null : paystackComponent.errorCode,
      message: paystackComponent.status === "operational"
        ? "Mobile Money is routed through Paystack (no separate direct MoMo API configured)."
        : paystackComponent.status === "not_configured"
          ? "No Mobile Money provider is configured yet (configure Paystack or direct MoMo keys)."
          : "Mobile Money depends on Paystack, which is currently degraded or offline.",
      explanation: "XLINK processes Ghana Mobile Money payments via Paystack checkout and webhooks. No separate direct MoMo gateway credentials were detected.",
      correctiveAction: paystackComponent.status === "operational"
        ? "No action required."
        : "Restore Paystack connectivity or configure a direct Mobile Money API integration.",
      details: { mode: paystackKey ? "via_paystack" : "none", ...txStats },
    };

    const processingStatus = txStats.failedActivation >= 5
      ? "offline"
      : (txStats.failedActivation > 0 || txStats.pendingActivation > 3)
        ? "degraded"
        : "operational";
    const paymentProcessingComponent = {
      key: "payment_processing",
      category: "payment",
      displayName: "Payment Processing & Reconciliation",
      status: processingStatus,
      responseTimeMs: null,
      errorCode: txStats.failedActivation > 0 ? "activation_failures" : txStats.pendingActivation > 3 ? "activation_backlog" : null,
      message: processingStatus === "operational"
        ? "No stuck activations or failed reconciliations detected."
        : `${txStats.pendingActivation} pending activation(s), ${txStats.failedActivation} failed activation(s).`,
      explanation: "Computed from verified successful transactions awaiting or failing hotspot account activation.",
      correctiveAction: processingStatus === "operational"
        ? "No action required."
        : "Review Payments and Connection Queue in XLINK Admin to reconcile failed activations.",
      details: txStats,
    };

    return { paystackComponent, momoComponent, paymentProcessingComponent };
  }

  async function checkSmsAndTelegram() {
    const moolreConfigured = Boolean(process.env.MOOLRE_SMS_VAS_KEY?.trim() && process.env.MOOLRE_SMS_SENDER_ID?.trim());
    let smsStats = { lastSuccessAt: null, lastFailureAt: null, failedCount: 0, queuedCount: 0, lastError: null };
    try {
      if (hasDb()) {
        const [lastOk, lastFail, failedCount, queuedCount] = await Promise.all([
          SmsMessage.findOne({ status: { $in: ["sent", "delivered"] } }).sort({ sentAt: -1, createdAt: -1 }).select("sentAt createdAt").lean(),
          SmsMessage.findOne({ status: "failed" }).sort({ createdAt: -1 }).select("createdAt failureReason").lean(),
          SmsMessage.countDocuments({ status: "failed", createdAt: { $gte: new Date(now().getTime() - 24 * 60 * 60 * 1000) } }),
          SmsMessage.countDocuments({ status: "queued" }),
        ]);
        smsStats = {
          lastSuccessAt: toIso(lastOk?.sentAt ?? lastOk?.createdAt),
          lastFailureAt: toIso(lastFail?.createdAt),
          lastError: lastFail?.failureReason ? redactSecrets(lastFail.failureReason) : null,
          failedCount,
          queuedCount,
        };
      } else if (devStorage?.healthStore?.getDataSnapshot) {
        const msgs = devStorage.healthStore.getDataSnapshot().smsMessages ?? [];
        const ok = msgs.filter((m) => ["sent", "delivered"].includes(m.status));
        const fail = msgs.filter((m) => m.status === "failed");
        smsStats = {
          lastSuccessAt: toIso(ok[0]?.sentAt ?? ok[0]?.createdAt),
          lastFailureAt: toIso(fail[0]?.createdAt),
          lastError: fail[0]?.failureReason ? redactSecrets(fail[0].failureReason) : null,
          failedCount: fail.length,
          queuedCount: msgs.filter((m) => m.status === "queued").length,
        };
      }
    } catch {
      // Leave stats empty safely.
    }

    let smsComponent;
    if (!moolreConfigured) {
      smsComponent = {
        key: "sms_moolre",
        category: "messaging",
        displayName: "SMS Provider (Moolre)",
        status: "not_configured",
        responseTimeMs: null,
        errorCode: "moolre_not_configured",
        message: "MOOLRE_SMS_VAS_KEY or MOOLRE_SMS_SENDER_ID is not configured.",
        explanation: "SMS delivery cannot run until both Moolre API credentials are configured on the server.",
        correctiveAction: "Set MOOLRE_SMS_VAS_KEY and MOOLRE_SMS_SENDER_ID in server environment variables.",
        details: { configured: false, ...smsStats },
      };
    } else {
      const start = Date.now();
      try {
        // Non-destructive HEAD check on Moolre API host (never sends an SMS).
        const response = await fetchImpl("https://api.moolre.com/", {
          method: "HEAD",
          signal: AbortSignal.timeout(DEFAULT_PROBE_TIMEOUT_MS),
        });
        const responseTimeMs = safeDurationMs(start);
        const reachable = response.status > 0 && response.status < 500;
        const status = !reachable ? "offline" : smsStats.failedCount >= 5 ? "degraded" : "operational";
        smsComponent = {
          key: "sms_moolre",
          category: "messaging",
          displayName: "SMS Provider (Moolre)",
          status,
          responseTimeMs,
          errorCode: !reachable ? `http_${response.status}` : smsStats.failedCount >= 5 ? "recent_sms_failures" : null,
          message: !reachable
            ? `Moolre API host returned HTTP ${response.status}.`
            : smsStats.failedCount >= 5
              ? `Moolre reachable, but ${smsStats.failedCount} SMS failed in the last 24h.`
              : `Moolre API host reachable in ${responseTimeMs}ms (no SMS sent during health check).`,
          explanation: "Verified TLS/HTTPS reachability to api.moolre.com combined with recent SmsMessage delivery outcomes.",
          correctiveAction: status === "operational"
            ? "No action required."
            : "Verify Moolre account balance, sender ID approval, and API key validity.",
          details: { configured: true, senderIdSet: true, ...smsStats },
        };
      } catch (error) {
        smsComponent = {
          key: "sms_moolre",
          category: "messaging",
          displayName: "SMS Provider (Moolre)",
          status: "offline",
          responseTimeMs: safeDurationMs(start),
          errorCode: error?.name === "TimeoutError" ? "timeout" : "network_error",
          message: redactSecrets(error?.message || "Unable to reach Moolre API."),
          explanation: "Outbound HTTPS probe to api.moolre.com failed.",
          correctiveAction: "Check server internet connectivity and Moolre API status.",
          details: { configured: true, ...smsStats },
        };
      }
    }

    let telegramComponent;
    if (!effectiveTelegram.hasToken) {
      telegramComponent = {
        key: "telegram",
        category: "messaging",
        displayName: "Telegram Notifications",
        status: "not_configured",
        responseTimeMs: null,
        errorCode: "telegram_not_configured",
        message: "TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID are not configured.",
        explanation: "Telegram incident alerts require a bot token and target chat ID configured in backend environment variables.",
        correctiveAction: "Set TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID on the backend server, then run a test notification.",
        details: { configured: false, hasToken: false, hasChatId: effectiveTelegram.hasChatId, ...telegramStats },
      };
    } else {
      const check = await effectiveTelegram.verifyBot();
      const status = !check.ok ? "offline" : !effectiveTelegram.hasChatId ? "degraded" : "operational";
      telegramComponent = {
        key: "telegram",
        category: "messaging",
        displayName: "Telegram Notifications",
        status,
        responseTimeMs: check.responseTimeMs,
        errorCode: check.errorCode || (!effectiveTelegram.hasChatId ? "chat_id_missing" : null),
        message: check.message,
        explanation: "Verified with a read-only Telegram Bot API getMe call (token is never exposed).",
        correctiveAction: status === "operational"
          ? "No action required."
          : "Verify TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID values in your backend environment.",
        details: {
          configured: effectiveTelegram.configured,
          hasToken: effectiveTelegram.hasToken,
          hasChatId: effectiveTelegram.hasChatId,
          botUsername: check.botUsername,
          ...telegramStats,
        },
      };
    }

    return { smsComponent, telegramComponent };
  }

  async function checkBackgroundJobsAndCoreServices(gwData) {
    let counts = {
      credentialSmsPending: 0,
      credentialSmsFailed: 0,
      gatewayJobsPending: 0,
      gatewayJobsFailed: 0,
      gatewayJobsStuck: 0,
      routerCmdPending: 0,
      routerCmdFailed: 0,
      routerCmdStuck: 0,
      notificationsUnread: 0,
      activeSessions: 0,
      vouchersTotal: 0,
      vouchersActive: 0,
      vouchersRedeemed: 0,
      accountsActive: 0,
      accountsPendingRetry: 0,
      accountsExpired: 0,
    };
    const nowTime = now();
    if (hasDb()) {
      const [
        credPending,
        credFailed,
        notifUnread,
        activeSessions,
        vouchersTotal,
        vouchersActive,
        vouchersRedeemed,
        accountsActive,
        accountsPendingRetry,
        accountsExpired,
      ] = await Promise.all([
        CredentialSmsJob.countDocuments({ status: { $in: ["queued", "processing"] } }),
        CredentialSmsJob.countDocuments({ status: "failed" }),
        Notification.countDocuments({ read: false }),
        CustomerSession.countDocuments({ revokedAt: null, expiresAt: { $gt: nowTime } }),
        Voucher.countDocuments({}),
        Voucher.countDocuments({ status: "active" }),
        Voucher.countDocuments({ status: "redeemed" }),
        HotspotAccount.countDocuments({ status: "active" }),
        HotspotAccount.countDocuments({ routerSyncStatus: "pending_retry" }),
        HotspotAccount.countDocuments({ status: "expired" }),
      ]);
      const gwJobs = gwData.gatewayJobs ?? [];
      const rCmds = gwData.routerCommands ?? [];
      counts = {
        credentialSmsPending: credPending,
        credentialSmsFailed: credFailed,
        gatewayJobsPending: gwJobs.filter((j) => j.active && ["queued", "running"].includes(j.status)).length,
        gatewayJobsFailed: gwJobs.filter((j) => j.status === "failed").length,
        gatewayJobsStuck: gwJobs.filter((j) => j.active && j.status === "running" && j.leaseExpiresAt && new Date(j.leaseExpiresAt) < nowTime).length,
        routerCmdPending: rCmds.filter((c) => ["queued", "running"].includes(c.status)).length,
        routerCmdFailed: rCmds.filter((c) => ["failed", "expired", "uncertain"].includes(c.status)).length,
        routerCmdStuck: rCmds.filter((c) => c.status === "running" && c.leaseExpiresAt && new Date(c.leaseExpiresAt) < nowTime).length,
        notificationsUnread: notifUnread,
        activeSessions,
        vouchersTotal,
        vouchersActive,
        vouchersRedeemed,
        accountsActive,
        accountsPendingRetry,
        accountsExpired,
      };
    } else if (devStorage?.healthStore?.getDataSnapshot) {
      const snap = devStorage.healthStore.getDataSnapshot();
      counts = {
        ...counts,
        credentialSmsPending: snap.credentialSmsJobs.filter((j) => ["queued", "processing"].includes(j.status)).length,
        credentialSmsFailed: snap.credentialSmsJobs.filter((j) => j.status === "failed").length,
        notificationsUnread: snap.notifications.filter((n) => !n.read).length,
        activeSessions: snap.customerSessions.filter((s) => !s.revokedAt && new Date(s.expiresAt) > nowTime).length,
        vouchersTotal: snap.vouchers.length,
        vouchersActive: snap.vouchers.filter((v) => v.status === "active").length,
        vouchersRedeemed: snap.vouchers.filter((v) => v.status === "redeemed").length,
        accountsActive: snap.accounts.filter((a) => a.status === "active").length,
        accountsExpired: snap.accounts.filter((a) => a.status === "expired").length,
      };
    }

    const totalFailed = counts.gatewayJobsFailed + counts.routerCmdFailed + counts.credentialSmsFailed;
    const totalStuck = counts.gatewayJobsStuck + counts.routerCmdStuck;
    const usageSync = usageAccountingService?.getSyncStatus?.() ?? null;
    const jobsStatus = totalStuck > 0
      ? "degraded"
      : totalFailed >= 5
        ? "degraded"
        : "operational";

    const backgroundJobsComponent = {
      key: "background_workers",
      category: "jobs",
      displayName: "Background Workers & Queues",
      status: jobsStatus,
      responseTimeMs: null,
      errorCode: totalStuck > 0 ? "stuck_jobs" : totalFailed >= 5 ? "repeated_job_failures" : null,
      message: jobsStatus === "operational"
        ? `Queues healthy (${counts.gatewayJobsPending + counts.routerCmdPending + counts.credentialSmsPending} pending).`
        : `${totalStuck} stuck job(s), ${totalFailed} failed job(s) across queues.`,
      explanation: "Aggregates gateway job queues, router command leases, credential SMS retries, expiry worker, and usage accounting sync.",
      correctiveAction: jobsStatus === "operational"
        ? "No action required."
        : "Inspect stuck or failed jobs in Connection Queue and SMS logs.",
      details: {
        gatewayJobs: {
          pending: counts.gatewayJobsPending,
          failed: counts.gatewayJobsFailed,
          stuck: counts.gatewayJobsStuck,
        },
        routerCommands: {
          pending: counts.routerCmdPending,
          failed: counts.routerCmdFailed,
          stuck: counts.routerCmdStuck,
        },
        credentialSmsJobs: {
          pending: counts.credentialSmsPending,
          failed: counts.credentialSmsFailed,
        },
        notificationQueue: {
          unread: counts.notificationsUnread,
        },
        expiryWorker: {
          lastRunAt: expiryLastSeenAt,
        },
        usageSync,
      },
    };

    const customerAuthComponent = {
      key: "customer_auth",
      category: "core",
      displayName: "Customer Authentication",
      status: hasDb() || devStorage ? "operational" : "offline",
      responseTimeMs: null,
      errorCode: hasDb() || devStorage ? null : "storage_unavailable",
      message: `${counts.activeSessions} active customer session(s).`,
      explanation: "Tracks customer portal session persistence and storage availability.",
      correctiveAction: hasDb() || devStorage ? "No action required." : "Restore database connectivity.",
      details: { activeSessions: counts.activeSessions, mode: hasDb() ? "mongodb" : "in-memory" },
    };

    const voucherComponent = {
      key: "voucher_service",
      category: "core",
      displayName: "Voucher Generation & Activation",
      status: hasDb() || devStorage ? "operational" : "offline",
      responseTimeMs: null,
      errorCode: null,
      message: `${counts.vouchersTotal} total voucher(s) (${counts.vouchersActive} active, ${counts.vouchersRedeemed} redeemed).`,
      explanation: "Tracks voucher inventory and redemption backing store health.",
      correctiveAction: "No action required.",
      details: {
        total: counts.vouchersTotal,
        active: counts.vouchersActive,
        redeemed: counts.vouchersRedeemed,
      },
    };

    const hotspotSessionsComponent = {
      key: "hotspot_sessions",
      category: "core",
      displayName: "Hotspot Session Management",
      status: counts.accountsPendingRetry > 5 ? "degraded" : "operational",
      responseTimeMs: null,
      errorCode: counts.accountsPendingRetry > 5 ? "router_retry_backlog" : null,
      message: `${counts.accountsActive} active account(s), ${counts.accountsExpired} expired, ${counts.accountsPendingRetry} pending router retry.`,
      explanation: "Monitors hotspot entitlement lifecycle and router synchronization retries.",
      correctiveAction: counts.accountsPendingRetry > 5
        ? "Verify MikroTik router connectivity to drain pending disconnect/activation retries."
        : "No action required.",
      details: {
        activeAccounts: counts.accountsActive,
        expiredAccounts: counts.accountsExpired,
        pendingRouterRetry: counts.accountsPendingRetry,
      },
    };

    return {
      backgroundJobsComponent,
      customerAuthComponent,
      voucherComponent,
      hotspotSessionsComponent,
    };
  }

  async function checkDnsAndInternet(frontendComponent) {
    const start = Date.now();
    const targetHosts = ["api.paystack.co", "api.moolre.com"];
    const frontendUrl = normalizeUrlCandidate(process.env.PUBLIC_FRONTEND_URL);
    if (frontendUrl) {
      const hostname = new URL(frontendUrl).hostname;
      if (!["localhost", "127.0.0.1"].includes(hostname)) targetHosts.push(hostname);
    }
    const results = [];
    for (const host of [...new Set(targetHosts)]) {
      const hostStart = Date.now();
      try {
        const res = await dnsLookup(host);
        results.push({ host, ok: true, address: res?.address ?? null, responseTimeMs: safeDurationMs(hostStart) });
      } catch (error) {
        results.push({ host, ok: false, errorCode: error?.code || "dns_error", responseTimeMs: safeDurationMs(hostStart) });
      }
    }
    const okCount = results.filter((r) => r.ok).length;
    const dnsStatus = okCount === results.length ? "operational" : okCount > 0 ? "degraded" : "offline";
    const dnsComponent = {
      key: "dns_resolution",
      category: "infrastructure",
      displayName: "DNS Resolution",
      status: dnsStatus,
      responseTimeMs: safeDurationMs(start),
      errorCode: dnsStatus === "operational" ? null : "dns_lookup_failed",
      message: `${okCount}/${results.length} critical hostnames resolved.`,
      explanation: "Uses Node.js DNS lookup against configured XLINK provider hostnames.",
      correctiveAction: dnsStatus === "operational" ? "No action required." : "Check server resolver configuration and upstream DNS health.",
      details: { hosts: results },
    };

    const internetComponent = {
      key: "internet_connectivity",
      category: "infrastructure",
      displayName: "Internet Connectivity",
      status: okCount > 0 && frontendComponent.status !== "offline" ? "operational" : okCount > 0 ? "degraded" : "offline",
      responseTimeMs: dnsComponent.responseTimeMs,
      errorCode: okCount === 0 ? "outbound_unreachable" : null,
      message: okCount === results.length
        ? "Outbound DNS and HTTPS connectivity verified."
        : okCount > 0
          ? "Partial outbound connectivity detected."
          : "Outbound DNS resolution failed for all checked hosts.",
      explanation: "Composite indicator based on live outbound DNS and HTTPS probes.",
      correctiveAction: okCount === results.length ? "No action required." : "Verify VPS/backend host routing, NAT, and firewall rules.",
      details: { dnsOkCount: okCount, totalHosts: results.length },
    };

    return { dnsComponent, internetComponent };
  }

  async function checkSslCertificates() {
    const urls = [];
    const frontendUrl = normalizeUrlCandidate(process.env.PUBLIC_FRONTEND_URL);
    const apiUrl = normalizeUrlCandidate(config.publicApiUrl || process.env.PUBLIC_API_URL);
    if (frontendUrl?.startsWith("https://")) urls.push({ label: "Frontend", url: frontendUrl });
    if (apiUrl?.startsWith("https://")) urls.push({ label: "Backend API", url: apiUrl });
    if (urls.length === 0) {
      return {
        key: "ssl_certificates",
        category: "security",
        displayName: "SSL Certificates",
        status: "not_configured",
        responseTimeMs: null,
        errorCode: "https_urls_missing",
        message: "No public HTTPS URLs configured (PUBLIC_FRONTEND_URL / PUBLIC_API_URL).",
        explanation: "TLS certificate expiration checks run against configured public HTTPS URLs.",
        correctiveAction: "Set PUBLIC_FRONTEND_URL and PUBLIC_API_URL with HTTPS URLs.",
        details: { certificates: [] },
      };
    }
    const certificates = [];
    let worst = "operational";
    for (const item of urls) {
      const parsed = new URL(item.url);
      const cert = await tlsCheck(parsed.hostname, Number(parsed.port || 443));
      certificates.push({ label: item.label, hostname: parsed.hostname, ...cert });
      if (!cert.ok) worst = "offline";
      else if (cert.daysRemaining !== null && cert.daysRemaining < 21 && worst !== "offline") worst = "degraded";
    }
    const minDays = certificates.reduce((min, c) => (c.daysRemaining !== null && (min === null || c.daysRemaining < min) ? c.daysRemaining : min), null);
    return {
      key: "ssl_certificates",
      category: "security",
      displayName: "SSL Certificates",
      status: worst,
      responseTimeMs: certificates[0]?.responseTimeMs ?? null,
      errorCode: worst === "offline" ? "cert_invalid_or_expired" : worst === "degraded" ? "cert_expiring_soon" : null,
      message: worst === "operational"
        ? `All ${certificates.length} TLS certificate(s) valid${minDays !== null ? ` (earliest expiry in ${minDays} days)` : ""}.`
        : worst === "degraded"
          ? `TLS certificate expiring soon (${minDays} day(s) remaining).`
          : "One or more TLS certificates failed validation or expired.",
      explanation: "Verified live over TLS socket handshake with expiry and trust chain inspection.",
      correctiveAction: worst === "operational" ? "No action required." : "Renew affected TLS certificates before expiration.",
      details: { certificates },
    };
  }

  async function buildSystemLogsComponent(backendComponent, gwData) {
    const recentErrors = [...(backendComponent.details?.recentErrors ?? [])].map((err) => ({
      source: "backend_api",
      level: "error",
      timestamp: err.timestamp,
      code: `HTTP_${err.statusCode}`,
      message: `${err.method} ${err.path} returned ${err.statusCode} (${err.durationMs}ms).`,
    }));

    for (const cmd of (gwData.routerCommands ?? []).filter((c) => ["failed", "expired", "uncertain"].includes(c.status)).slice(0, 10)) {
      recentErrors.push({
        source: "router_command",
        level: "error",
        timestamp: toIso(cmd.completedAt ?? cmd.updatedAt ?? cmd.createdAt),
        code: cmd.errorCode || cmd.status,
        message: redactSecrets(cmd.error || `Router command ${cmd.operation} ended with status ${cmd.status}.`),
      });
    }
    for (const job of (gwData.gatewayJobs ?? []).filter((j) => j.status === "failed").slice(0, 10)) {
      recentErrors.push({
        source: "gateway_job",
        level: "error",
        timestamp: toIso(job.completedAt ?? job.updatedAt ?? job.createdAt),
        code: job.errorCode || "job_failed",
        message: `Gateway ${job.operation} job failed (${job.errorCode || "unknown"}).`,
      });
    }
    recentErrors.sort((a, b) => new Date(b.timestamp || 0).getTime() - new Date(a.timestamp || 0).getTime());
    const trimmed = recentErrors.slice(0, 30);
    return {
      key: "system_logs",
      category: "logs",
      displayName: "System Logs & Errors",
      status: trimmed.length >= 10 ? "degraded" : "operational",
      responseTimeMs: null,
      errorCode: trimmed.length >= 10 ? "recent_errors_elevated" : null,
      message: trimmed.length === 0
        ? "No recent API, router, or gateway errors recorded."
        : `${trimmed.length} recent sanitized error event(s) available for inspection.`,
      explanation: "Aggregates sanitized 5xx API responses, failed router commands, and failed gateway jobs without exposing secrets.",
      correctiveAction: trimmed.length === 0 ? "No action required." : "Review error details below and inspect server logs for root cause.",
      details: { events: trimmed },
    };
  }

  async function persistCheckHistory(components, checkedAt, prefs) {
    const retentionDays = prefs.retentionDays ?? 30;
    const expiresAt = new Date(checkedAt.getTime() + retentionDays * 24 * 60 * 60 * 1000);
    for (const comp of components) {
      const prevStatus = lastStatusByComponent.get(comp.key);
      const lastWriteAt = lastWrittenByComponent.get(comp.key) ?? 0;
      const statusChanged = prevStatus !== undefined && prevStatus !== comp.status;
      const shouldWrite = statusChanged || checkedAt.getTime() - lastWriteAt >= historyWriteIntervalMs;
      lastStatusByComponent.set(comp.key, comp.status);
      if (!shouldWrite) continue;

      const recoveredAt = statusChanged && comp.status === "operational" && ["degraded", "offline"].includes(prevStatus)
        ? checkedAt
        : null;
      const record = {
        componentKey: comp.key,
        category: comp.category,
        displayName: comp.displayName,
        status: comp.status,
        responseTimeMs: comp.responseTimeMs ?? null,
        errorCode: comp.errorCode ?? null,
        message: redactSecrets(comp.message || ""),
        details: null,
        checkedAt,
        recoveredAt,
        expiresAt,
      };
      try {
        if (hasDb()) {
          await SystemHealthCheck.create(record);
        } else if (devStorage?.healthStore?.recordCheck) {
          devStorage.healthStore.recordCheck(record);
        }
        lastWrittenByComponent.set(comp.key, checkedAt.getTime());
      } catch (error) {
        logger?.warn?.("Failed to persist system health check history.", {
          componentKey: comp.key,
          error: error?.name || "Error",
        });
      }
    }
  }

  async function notifyAlertChannels(alert, prefs, { isRecovery = false } = {}) {
    const channels = [];
    if (prefs.inAppEnabled && notificationService?.create) {
      try {
        await notificationService.create({
          type: alert.componentKey.includes("router")
            ? (isRecovery ? "router_online" : "router_offline")
            : alert.componentKey === "gateway_agent" || alert.componentKey === "vpn_tunnel"
              ? "gateway_disconnected"
              : alert.componentKey === "sms_moolre"
                ? "sms_failed"
                : "system",
          severity: isRecovery ? "low" : alert.severity === "critical" ? "high" : "medium",
          title: alert.title,
          message: alert.message,
          link: "/admin/system-health",
          metadata: { componentKey: alert.componentKey, errorCode: alert.errorCode, alertId: String(alert._id ?? alert.id ?? "") },
          recipientRoles: ["owner", "administrator"],
          dedupeKey: `health:${alert.incidentKey}:${isRecovery ? "recovered" : alert.occurrences}`,
          respectPreferences: false,
        });
        channels.push("in_app");
      } catch {
        // Never break health checks because of notification failures.
      }
    }
    if (prefs.telegramEnabled && effectiveTelegram.configured) {
      try {
        await effectiveTelegram.sendMessage(`[XLINK HEALTH ${isRecovery ? "RECOVERED" : alert.severity.toUpperCase()}]\n${alert.title}\n${alert.message}`);
        telegramStats.lastSuccessAt = now().toISOString();
        telegramStats.sentCount += 1;
        channels.push("telegram");
      } catch (error) {
        telegramStats.lastFailureAt = now().toISOString();
        telegramStats.lastError = redactSecrets(error?.message || "Telegram alert send failed.");
        telegramStats.failedCount += 1;
      }
    }
    if (prefs.smsEnabled && smsService && Array.isArray(prefs.smsRecipients) && prefs.smsRecipients.length > 0 && alert.severity === "critical") {
      for (const recipient of prefs.smsRecipients) {
        try {
          if (typeof smsService.sendSms === "function") {
            await smsService.sendSms({
              to: recipient,
              message: `XLINK ${isRecovery ? "RECOVERED" : "ALERT"}: ${alert.title}`.slice(0, 155),
              category: "system_alert",
              source: "automated",
            });
            channels.push("sms");
          }
        } catch {
          // Ignore individual SMS alert errors.
        }
      }
    }
    return [...new Set(channels)];
  }

  async function evaluateAlerts(components, checkedAt, prefs) {
    if (!prefs.enabled) return;
    const cooldownMs = (prefs.cooldownMinutes ?? 15) * 60 * 1000;
    const alertable = components.filter((c) => c.key !== "system_logs");

    for (const comp of alertable) {
      const incidentKey = `component:${comp.key}`;
      if (comp.status === "offline" || comp.status === "degraded") {
        const severity = comp.status === "offline" ? "critical" : "warning";
        const title = `${comp.displayName} is ${comp.status}`;
        const message = redactSecrets(comp.message || `${comp.displayName} reported ${comp.status}.`);
        const createDoc = {
          incidentKey,
          componentKey: comp.key,
          displayName: comp.displayName,
          severity,
          status: "open",
          title,
          message,
          errorCode: comp.errorCode ?? null,
          occurrences: 1,
          firstDetectedAt: checkedAt,
          lastDetectedAt: checkedAt,
          lastNotifiedAt: null,
          cooldownUntil: null,
          notificationChannels: [],
          autoResolved: false,
        };
        try {
          let existing = null;
          let saved = null;
          let shouldNotify = false;
          if (hasDb()) {
            existing = await SystemHealthAlert.findOne({ incidentKey, status: { $in: ["open", "acknowledged"] } });
            if (existing) {
              existing.severity = severity;
              existing.title = title;
              existing.message = message;
              existing.errorCode = comp.errorCode ?? null;
              existing.occurrences = (existing.occurrences || 1) + 1;
              existing.lastDetectedAt = checkedAt;
              shouldNotify = !existing.cooldownUntil || existing.cooldownUntil.getTime() <= checkedAt.getTime();
              if (shouldNotify) {
                existing.lastNotifiedAt = checkedAt;
                existing.cooldownUntil = new Date(checkedAt.getTime() + cooldownMs);
              }
              await existing.save();
              saved = existing.toObject();
            } else {
              shouldNotify = true;
              const created = await SystemHealthAlert.create({
                ...createDoc,
                lastNotifiedAt: checkedAt,
                cooldownUntil: new Date(checkedAt.getTime() + cooldownMs),
              });
              saved = created.toObject();
            }
          } else if (devStorage?.healthStore?.upsertOpenAlert) {
            const currentOpen = devStorage.healthStore
              .listAlerts({ status: "active", componentKey: comp.key, limit: 10 })
              .find((a) => a.incidentKey === incidentKey);
            shouldNotify = !currentOpen || !currentOpen.cooldownUntil || new Date(currentOpen.cooldownUntil).getTime() <= checkedAt.getTime();
            const result = devStorage.healthStore.upsertOpenAlert(
              incidentKey,
              {
                ...createDoc,
                lastNotifiedAt: checkedAt,
                cooldownUntil: new Date(checkedAt.getTime() + cooldownMs),
              },
              {
                severity,
                title,
                message,
                errorCode: comp.errorCode ?? null,
                occurrences: (currentOpen?.occurrences || 0) + 1,
                lastDetectedAt: checkedAt,
                ...(shouldNotify ? { lastNotifiedAt: checkedAt, cooldownUntil: new Date(checkedAt.getTime() + cooldownMs) } : {}),
              },
            );
            saved = result.alert;
          }
          if (saved && shouldNotify) {
            const channels = await notifyAlertChannels(saved, prefs, { isRecovery: false });
            if (channels.length > 0) {
              if (hasDb()) {
                await SystemHealthAlert.updateOne({ _id: saved._id }, { $set: { notificationChannels: channels } });
              } else if (devStorage?.healthStore?.updateAlertById) {
                devStorage.healthStore.updateAlertById(saved.id, { notificationChannels: channels });
              }
            }
          }
        } catch (error) {
          logger?.warn?.("Alert evaluation failed for component.", { componentKey: comp.key, error: error?.name || "Error" });
        }
      } else if (comp.status === "operational") {
        try {
          let resolved = null;
          if (hasDb()) {
            const openAlerts = await SystemHealthAlert.find({ incidentKey, status: { $in: ["open", "acknowledged"] } });
            for (const alert of openAlerts) {
              alert.status = "resolved";
              alert.resolvedAt = checkedAt;
              alert.resolvedBy = "system";
              alert.autoResolved = true;
              await alert.save();
              resolved = alert.toObject();
            }
          } else if (devStorage?.healthStore?.listAlerts) {
            const openAlerts = devStorage.healthStore
              .listAlerts({ status: "active", componentKey: comp.key, limit: 10 })
              .filter((a) => a.incidentKey === incidentKey);
            for (const alert of openAlerts) {
              resolved = devStorage.healthStore.updateAlertById(alert.id, {
                status: "resolved",
                resolvedAt: checkedAt,
                resolvedBy: "system",
                autoResolved: true,
              });
            }
          }
          if (resolved && prefs.recoveryNotifications) {
            await notifyAlertChannels(
              {
                ...resolved,
                title: `${comp.displayName} recovered`,
                message: `${comp.displayName} is operational again.`,
              },
              prefs,
              { isRecovery: true },
            );
          }
        } catch {
          // Ignore recovery update failure.
        }
      }
    }
  }

  async function runChecks({ forcePersist = false, actorRole = "owner" } = {}) {
    if (checkInFlight) {
      const snap = await checkInFlight;
      return sanitizeSnapshotForRole(snap, actorRole);
    }
    checkInFlight = (async () => {
      const checkedAt = now();
      if (forcePersist) lastWrittenByComponent.clear();
      const prefs = await loadPreferences();
      const [
        frontendComponent,
        backendComponent,
        databaseComponent,
        gwData,
        paymentChecks,
        messagingChecks,
        sslComponent,
      ] = await Promise.all([
        checkFrontend(),
        checkBackend(prefs),
        checkDatabase(),
        loadGatewayAndRouterData(),
        checkPaymentsAndTransactions(),
        checkSmsAndTelegram(),
        checkSslCertificates(),
      ]);

      const gwInfra = buildGatewayInfrastructure(gwData, prefs, { includePublicIp: true });
      const [jobServices, netServices, logsComponent] = await Promise.all([
        checkBackgroundJobsAndCoreServices(gwData),
        checkDnsAndInternet(frontendComponent),
        buildSystemLogsComponent(backendComponent, gwData),
      ]);

      const components = [
        frontendComponent,
        backendComponent,
        databaseComponent,
        gwInfra.vpsComponent,
        gwInfra.gatewayAgentComponent,
        gwInfra.wireguardComponent,
        gwInfra.vpnComponent,
        gwInfra.routersComponent,
        paymentChecks.paystackComponent,
        paymentChecks.momoComponent,
        paymentChecks.paymentProcessingComponent,
        messagingChecks.smsComponent,
        messagingChecks.telegramComponent,
        jobServices.backgroundJobsComponent,
        jobServices.customerAuthComponent,
        jobServices.voucherComponent,
        jobServices.hotspotSessionsComponent,
        netServices.internetComponent,
        netServices.dnsComponent,
        sslComponent,
        logsComponent,
      ];

      const summary = {
        overallStatus: overallStatusFromComponents(components),
        operationalCount: components.filter((c) => c.status === "operational").length,
        degradedCount: components.filter((c) => c.status === "degraded").length,
        offlineCount: components.filter((c) => c.status === "offline").length,
        unknownCount: components.filter((c) => c.status === "unknown").length,
        notConfiguredCount: components.filter((c) => c.status === "not_configured").length,
        totalComponents: components.length,
        checkedAt: checkedAt.toISOString(),
        lastSuccessfulCheckAt: checkedAt.toISOString(),
      };

      lastSuccessfulCheckAt = checkedAt.toISOString();
      lastCheckError = null;

      await persistCheckHistory(components, checkedAt, prefs);
      await evaluateAlerts(components, checkedAt, prefs);

      const snapshot = {
        summary,
        components,
        routers: gwInfra.routerDiagnostics,
        preferences: prefs,
      };
      lastSnapshot = snapshot;
      return snapshot;
    })();
    try {
      const result = await checkInFlight;
      return sanitizeSnapshotForRole(result, actorRole);
    } catch (error) {
      lastCheckError = redactSecrets(error?.message || "Health check run failed.");
      throw error;
    } finally {
      checkInFlight = null;
    }
  }

  function sanitizeSnapshotForRole(snapshot, role = "support") {
    if (!snapshot) return null;
    const isAdmin = role === "owner" || role === "administrator";
    if (isAdmin) return snapshot;
    return {
      ...snapshot,
      components: snapshot.components.map((comp) => {
        if (comp.key === "vps_server" && comp.details) {
          return { ...comp, details: { ...comp.details, publicIp: null } };
        }
        return comp;
      }),
    };
  }

  async function ensureSnapshot(actorRole = "owner") {
    if (!lastSnapshot) {
      return runChecks({ actorRole });
    }
    return sanitizeSnapshotForRole(lastSnapshot, actorRole);
  }

  async function listAlerts({ status = "all", severity = "all", componentKey = "", limit = 100 } = {}) {
    if (hasDb()) {
      const filter = {};
      if (status === "active") filter.status = { $in: ["open", "acknowledged"] };
      else if (["open", "acknowledged", "resolved"].includes(status)) filter.status = status;
      if (["info", "warning", "critical"].includes(severity)) filter.severity = severity;
      if (componentKey) filter.componentKey = componentKey;
      const docs = await SystemHealthAlert.find(filter)
        .sort({ status: 1, lastDetectedAt: -1 })
        .limit(Math.min(Math.max(Number(limit) || 100, 1), 500))
        .lean();
      return docs.map((d) => ({ ...d, id: String(d._id) }));
    }
    if (devStorage?.healthStore?.listAlerts) {
      return devStorage.healthStore.listAlerts({ status, severity, componentKey, limit });
    }
    return [];
  }

  async function countActiveAlerts() {
    if (hasDb()) {
      return SystemHealthAlert.countDocuments({ status: { $in: ["open", "acknowledged"] } });
    }
    if (devStorage?.healthStore?.listAlerts) {
      return devStorage.healthStore.listAlerts({ status: "active", limit: 500 }).length;
    }
    return 0;
  }

  async function acknowledgeAlert(id, admin) {
    const patch = {
      status: "acknowledged",
      acknowledgedBy: admin?.email || admin?.id || "admin",
      acknowledgedAt: now(),
    };
    if (hasDb()) {
      if (!mongoose.isValidObjectId(id)) return null;
      const updated = await SystemHealthAlert.findOneAndUpdate(
        { _id: id, status: "open" },
        { $set: patch },
        { returnDocument: "after" },
      ).lean();
      return updated ? { ...updated, id: String(updated._id) } : null;
    }
    if (devStorage?.healthStore?.findAlertById) {
      const existing = devStorage.healthStore.findAlertById(id);
      if (!existing || existing.status !== "open") return null;
      return devStorage.healthStore.updateAlertById(id, patch);
    }
    return null;
  }

  async function resolveAlert(id, admin) {
    const patch = {
      status: "resolved",
      resolvedBy: admin?.email || admin?.id || "admin",
      resolvedAt: now(),
      autoResolved: false,
    };
    if (hasDb()) {
      if (!mongoose.isValidObjectId(id)) return null;
      const updated = await SystemHealthAlert.findOneAndUpdate(
        { _id: id, status: { $in: ["open", "acknowledged"] } },
        { $set: patch },
        { returnDocument: "after" },
      ).lean();
      return updated ? { ...updated, id: String(updated._id) } : null;
    }
    if (devStorage?.healthStore?.findAlertById) {
      const existing = devStorage.healthStore.findAlertById(id);
      if (!existing || existing.status === "resolved") return null;
      return devStorage.healthStore.updateAlertById(id, patch);
    }
    return null;
  }

  async function getHistory({ componentKey = "", status = "", range = "24h", limit = 200 } = {}) {
    const nowMs = now().getTime();
    const rangeMs = range === "30d"
      ? 30 * 24 * 60 * 60 * 1000
      : range === "7d"
        ? 7 * 24 * 60 * 60 * 1000
        : 24 * 60 * 60 * 1000;
    const since = new Date(nowMs - rangeMs);
    let checks = [];
    if (hasDb()) {
      const filter = { checkedAt: { $gte: since } };
      if (componentKey) filter.componentKey = componentKey;
      if (["operational", "degraded", "offline", "unknown", "not_configured"].includes(status)) filter.status = status;
      checks = await SystemHealthCheck.find(filter)
        .sort({ checkedAt: -1 })
        .limit(Math.min(Math.max(Number(limit) || 200, 1), 1000))
        .lean();
      checks = checks.map((c) => ({ ...c, id: String(c._id) }));
    } else if (devStorage?.healthStore?.listChecks) {
      checks = devStorage.healthStore.listChecks({ componentKey, status, since, limit });
    }

    // Compute real uptime percentages strictly when checks exist.
    const uptimeByComponent = {};
    const grouped = new Map();
    for (const c of checks) {
      if (!grouped.has(c.componentKey)) grouped.set(c.componentKey, []);
      grouped.get(c.componentKey).push(c);
    }
    for (const [key, list] of grouped.entries()) {
      const measurable = list.filter((item) => ["operational", "degraded", "offline"].includes(item.status));
      if (measurable.length === 0) {
        uptimeByComponent[key] = { samples: 0, uptimePercent: null };
      } else {
        const up = measurable.filter((item) => item.status === "operational").length;
        uptimeByComponent[key] = {
          samples: measurable.length,
          uptimePercent: Math.round((up / measurable.length) * 1000) / 10,
        };
      }
    }

    return { range, since: since.toISOString(), checks, uptimeByComponent };
  }

  async function getRouterDetail(routerId) {
    const snap = await ensureSnapshot("owner");
    const router = (snap?.routers ?? []).find((r) => r.routerId === routerId);
    if (!router) return null;
    let logs = [];
    if (hasDb() && mongoose.isValidObjectId(routerId)) {
      const [audits, commands, gwJobs] = await Promise.all([
        AuditLog.find({ resourceType: "router", resourceId: routerId }).sort({ createdAt: -1 }).limit(30).lean(),
        RouterCommand.find({ routerId }).sort({ createdAt: -1 }).limit(30).lean(),
        RouterGatewayJob.find({ routerId }).sort({ createdAt: -1 }).limit(30).lean(),
      ]);
      logs = [
        ...audits.map((a) => ({ source: "audit", timestamp: toIso(a.createdAt), status: "info", message: `Audit event: ${a.action}` })),
        ...commands.map((c) => ({ source: "command", timestamp: toIso(c.completedAt ?? c.createdAt), status: c.status, message: redactSecrets(`${c.operation}: ${c.status}${c.error ? ` (${c.error})` : ""}`) })),
        ...gwJobs.map((j) => ({ source: "gateway_job", timestamp: toIso(j.completedAt ?? j.createdAt), status: j.status, message: `Gateway ${j.operation}: ${j.status}${j.errorCode ? ` (${j.errorCode})` : ""}` })),
      ].sort((a, b) => new Date(b.timestamp || 0).getTime() - new Date(a.timestamp || 0).getTime()).slice(0, 50);
    }
    return { router, logs };
  }

  async function performRouterAction(routerId, action, admin, ipAddress) {
    if (!["connection_test", "refresh", "reconcile_peer"].includes(action)) {
      throw new Error("Unsupported router diagnostic action.");
    }
    if (action === "refresh" || action === "connection_test") {
      const snap = await runChecks({ actorRole: admin.role });
      const router = snap.routers.find((r) => r.routerId === routerId);
      if (!router) return null;
      return { action, status: router.fullyConnected ? "verified" : router.status, router };
    }
    if (action === "reconcile_peer") {
      if (!routerGatewayService || typeof routerGatewayService.requestProvisioning !== "function") {
        throw new Error("WireGuard gateway provisioning service is not enabled.");
      }
      const outcome = await routerGatewayService.requestProvisioning({ routerId, actor: admin, ipAddress });
      const snap = await runChecks({ actorRole: admin.role });
      return { action, outcome, router: snap.routers.find((r) => r.routerId === routerId) ?? null };
    }
    return null;
  }

  async function sendTestNotification({ channel, recipient, admin }) {
    const label = `XLINK System Health test notification triggered by ${admin?.email || "admin"} at ${now().toISOString()}.`;
    if (channel === "in_app") {
      if (!notificationService?.create) throw new Error("In-app notification service is unavailable.");
      await notificationService.create({
        type: "system",
        severity: "low",
        title: "Test health notification",
        message: label,
        link: "/admin/system-health",
        recipientRoles: ["owner", "administrator"],
        respectPreferences: false,
      });
      return { sent: true, channel: "in_app", message: "In-app test notification delivered." };
    }
    if (channel === "telegram") {
      if (!effectiveTelegram.configured) {
        throw new Error("Telegram is not configured (set TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID).");
      }
      await effectiveTelegram.sendMessage(`[XLINK TEST]\n${label}`);
      telegramStats.lastSuccessAt = now().toISOString();
      telegramStats.sentCount += 1;
      return { sent: true, channel: "telegram", message: "Telegram test notification delivered." };
    }
    if (channel === "sms") {
      if (!recipient || !/^\+233\d{9}$/.test(recipient)) {
        throw new Error("Provide a valid Ghana mobile number in +233XXXXXXXXX format.");
      }
      if (!smsService || typeof smsService.sendSms !== "function") {
        throw new Error("SMS service is not configured.");
      }
      await smsService.sendSms({
        to: recipient,
        message: `XLINK Health test by ${admin?.email || "admin"}`.slice(0, 150),
        category: "system_alert",
        source: "individual",
        actor: admin,
      });
      return { sent: true, channel: "sms", message: `Test SMS queued/sent to ${recipient}.` };
    }
    throw new Error("Unsupported notification channel.");
  }

  function startBackgroundMonitor({ intervalMs = 60_000 } = {}) {
    if (workerTimer) return;
    runChecks({ actorRole: "owner" }).catch((err) => {
      logger?.warn?.("Initial system health check failed.", { error: err?.name || "Error" });
    });
    workerTimer = setInterval(() => {
      runChecks({ actorRole: "owner" }).catch((err) => {
        logger?.warn?.("Scheduled system health check failed.", { error: err?.name || "Error" });
      });
    }, Math.max(15_000, intervalMs));
    if (typeof workerTimer.unref === "function") workerTimer.unref();
  }

  function stopBackgroundMonitor() {
    if (workerTimer) {
      clearInterval(workerTimer);
      workerTimer = null;
    }
  }

  return {
    requestTelemetry,
    runChecks,
    ensureSnapshot,
    getOverview: async (role) => {
      const snap = await ensureSnapshot(role);
      const activeAlertCount = await countActiveAlerts();
      return {
        summary: {
          ...snap.summary,
          activeAlerts: activeAlertCount,
          lastCheckError,
        },
        components: snap.components,
        preferences: snap.preferences,
      };
    },
    getServices: async (role) => {
      const snap = await ensureSnapshot(role);
      return {
        checkedAt: snap.summary.checkedAt,
        components: snap.components.filter((c) => ["core", "payment", "messaging", "jobs", "security", "logs"].includes(c.category)),
      };
    },
    getInfrastructure: async (role) => {
      const snap = await ensureSnapshot(role);
      return {
        checkedAt: snap.summary.checkedAt,
        components: snap.components.filter((c) => ["infrastructure", "security"].includes(c.category)),
      };
    },
    getRouters: async (role) => {
      const snap = await ensureSnapshot(role);
      return {
        checkedAt: snap.summary.checkedAt,
        routers: snap.routers ?? [],
      };
    },
    getRouterDetail,
    performRouterAction,
    listAlerts,
    countActiveAlerts,
    acknowledgeAlert,
    resolveAlert,
    getHistory,
    loadPreferences,
    savePreferences,
    sendTestNotification,
    recordExpiryHeartbeat,
    startBackgroundMonitor,
    stopBackgroundMonitor,
    getLastSuccessfulCheckAt: () => lastSuccessfulCheckAt,
  };
}
