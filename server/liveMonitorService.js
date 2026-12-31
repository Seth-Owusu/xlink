import { AuditLog } from "./models/AuditLog.js";
import { HotspotAccount } from "./models/HotspotAccount.js";
import { Customer } from "./models/Customer.js";
import { Package } from "./models/Package.js";
import { SiteSettings } from "./models/SiteSettings.js";
import { SystemHealthCheck } from "./models/SystemHealthCheck.js";
import { HttpError } from "./errors.js";
import mongoose from "mongoose";

const DEFAULT_MONITOR_THRESHOLDS = Object.freeze({
  capacityTarget: 50,
  capacityWarningPercent: 80,
  cpuWarningPercent: 85,
  memoryWarningPercent: 90,
});

function sanitizeMonitorThresholds(input, existing = DEFAULT_MONITOR_THRESHOLDS) {
  if (typeof input !== "object" || input === null || Array.isArray(input)) {
    throw new HttpError(400, "Invalid thresholds configuration.");
  }
  const next = { ...DEFAULT_MONITOR_THRESHOLDS, ...existing };
  if (input.capacityTarget !== undefined) {
    const val = Number(input.capacityTarget);
    if (!Number.isInteger(val) || val < 1 || val > 10000) {
      throw new HttpError(400, "Capacity target must be an integer between 1 and 10000.");
    }
    next.capacityTarget = val;
  }
  if (input.capacityWarningPercent !== undefined) {
    const val = Number(input.capacityWarningPercent);
    if (!Number.isInteger(val) || val < 10 || val > 100) {
      throw new HttpError(400, "Capacity warning must be between 10% and 100%.");
    }
    next.capacityWarningPercent = val;
  }
  if (input.cpuWarningPercent !== undefined) {
    const val = Number(input.cpuWarningPercent);
    if (!Number.isInteger(val) || val < 10 || val > 100) {
      throw new HttpError(400, "CPU warning must be between 10% and 100%.");
    }
    next.cpuWarningPercent = val;
  }
  if (input.memoryWarningPercent !== undefined) {
    const val = Number(input.memoryWarningPercent);
    if (!Number.isInteger(val) || val < 10 || val > 100) {
      throw new HttpError(400, "Memory warning must be between 10% and 100%.");
    }
    next.memoryWarningPercent = val;
  }
  return next;
}

export function parseMikrotikUptime(uptime) {
  if (!uptime) return 0;
  if (typeof uptime === "number") return Math.max(0, Math.floor(uptime));
  const str = String(uptime).trim();
  if (/^\d+$/.test(str)) return parseInt(str, 10);
  let totalSeconds = 0;
  const w = /(\d+)\s*w/i.exec(str);
  const d = /(\d+)\s*d/i.exec(str);
  const h = /(\d+)\s*h/i.exec(str);
  const m = /(\d+)\s*m/i.exec(str);
  const s = /(\d+)\s*s/i.exec(str);
  if (w) totalSeconds += parseInt(w[1], 10) * 7 * 86400;
  if (d) totalSeconds += parseInt(d[1], 10) * 86400;
  if (h) totalSeconds += parseInt(h[1], 10) * 3600;
  if (m) totalSeconds += parseInt(m[1], 10) * 60;
  if (s) totalSeconds += parseInt(s[1], 10);
  return totalSeconds;
}

export function formatDuration(seconds) {
  if (!seconds || seconds < 0) return "0s";
  const sec = Math.floor(seconds);
  if (sec < 60) return `${sec}s`;
  const mins = Math.floor(sec / 60);
  const remSec = sec % 60;
  if (mins < 60) return `${mins}m ${remSec}s`;
  const hours = Math.floor(mins / 60);
  const remMins = mins % 60;
  if (hours < 24) return `${hours}h ${remMins}m`;
  const days = Math.floor(hours / 24);
  const remHours = hours % 24;
  return `${days}d ${remHours}h`;
}

export function inferDeviceFromMac(mac, explicitHostName = null) {
  if (!mac || typeof mac !== "string") {
    return { deviceType: "other", deviceName: explicitHostName || "Unknown Client" };
  }
  const cleanMac = mac.replace(/[:-]/g, "").toUpperCase();
  if (explicitHostName && typeof explicitHostName === "string" && explicitHostName.trim()) {
    const hostLower = explicitHostName.toLowerCase();
    if (hostLower.includes("iphone") || hostLower.includes("galaxy") || hostLower.includes("redmi") || hostLower.includes("tecno") || hostLower.includes("infinix")) {
      return { deviceType: "smartphone", deviceName: explicitHostName };
    }
    if (hostLower.includes("ipad") || hostLower.includes("tab")) {
      return { deviceType: "tablet", deviceName: explicitHostName };
    }
    if (hostLower.includes("macbook") || hostLower.includes("laptop") || hostLower.includes("thinkpad") || hostLower.includes("dell")) {
      return { deviceType: "laptop", deviceName: explicitHostName };
    }
  }

  // Check locally administered address flag (2nd hex char is 2, 6, A, or E)
  const secondChar = cleanMac.charAt(1);
  const isRandomized = ["2", "6", "A", "E"].includes(secondChar);

  const prefix3 = cleanMac.slice(0, 6);
  // Apple prefixes
  const applePrefixes = [
    "000393", "000502", "000A27", "000A95", "000D93", "0010FA", "001124", "001451",
    "0016CB", "0017F2", "0019E3", "001B63", "001CB3", "001D4F", "001E52", "001EC2",
    "0021E9", "002241", "002312", "002332", "00236C", "002436", "002500", "00254B",
    "0025BC", "002608", "00264A", "0026B0", "3C0754", "406C8F", "70EE50", "74D02B",
    "784F43", "7CD1C3", "80EA96", "A483E7", "ACDE48", "B8782E", "BC52B7", "C82A14",
    "D0034B", "F01898", "F4F15A", "FCFC48",
  ];
  if (applePrefixes.includes(prefix3)) {
    return { deviceType: "smartphone", deviceName: explicitHostName || "Apple Device" };
  }

  // Samsung prefixes
  const samsungPrefixes = [
    "0000F0", "000278", "0007AB", "000918", "000DAE", "001247", "0012FB", "001599",
    "001632", "0017C9", "0018AF", "001A8A", "001C43", "001D25", "001E7D", "002119",
    "0021D1", "002339", "002454", "002637", "5001D9", "58C38B", "8425DB", "94652D",
    "A87B39", "CC07AB",
  ];
  if (samsungPrefixes.includes(prefix3)) {
    return { deviceType: "smartphone", deviceName: explicitHostName || "Samsung Galaxy" };
  }

  // Transsion (Tecno / Infinix / Itel)
  const transsionPrefixes = [
    "002675", "08318B", "2C4D54", "380025", "48746E", "50EC50", "707781", "888322",
    "B0A737", "BC5451",
  ];
  if (transsionPrefixes.includes(prefix3)) {
    return { deviceType: "smartphone", deviceName: explicitHostName || "Tecno / Infinix Mobile" };
  }

  // Xiaomi
  const xiaomiPrefixes = [
    "009EC8", "14F65A", "185936", "2034FB", "286C07", "348062", "38A4ED", "50642B",
    "640980", "7811DC", "7C49EB", "8CBEBE", "A4C494", "ACC1EE", "C40BCB", "D86375",
    "F0B429",
  ];
  if (xiaomiPrefixes.includes(prefix3)) {
    return { deviceType: "smartphone", deviceName: explicitHostName || "Xiaomi Smartphone" };
  }

  // Intel (Laptop/PC)
  const intelPrefixes = [
    "0002B3", "000347", "000423", "000E0C", "001302", "0013E8", "001500", "00166F",
    "0016EA", "0018DE", "0019D1", "001B21", "001CC0", "001DE0", "001E67", "00216A",
    "0022FB", "0024D7", "00270E", "3413E8", "3C5282", "4851B7", "4C796E", "5891CF",
    "6805CA", "7C70DB", "8086F2", "843A4B", "8CEC4B", "984FEE", "A44CC8", "B49691",
    "C85B76", "D0C637", "E470B8", "F8633F",
  ];
  if (intelPrefixes.includes(prefix3)) {
    return { deviceType: "laptop", deviceName: explicitHostName || "Intel Laptop" };
  }

  if (isRandomized) {
    return {
      deviceType: "smartphone",
      deviceName: explicitHostName || "Private Wi-Fi Device",
    };
  }

  return {
    deviceType: "other",
    deviceName: explicitHostName || `Device (${mac.slice(-5)})`,
  };
}

export function maskPhoneNumber(phone) {
  if (!phone || typeof phone !== "string") return "—";
  if (phone.length <= 6) return phone;
  return `${phone.slice(0, 6)} *** ${phone.slice(-3)}`;
}

export function createLiveNetworkMonitorService({
  accessProvisioning = null,
  pollIntervalMs = 4000,
  cacheTtlMs = 3000,
  devStorage = null,
  isDbReady = () => mongoose.connection?.readyState === 1,
  thresholdsStore = null,
  thresholdsCacheTtlMs = 5000,
} = {}) {
  let cachedSnapshot = null;
  let lastPollTime = 0;
  let isPolling = false;
  let pollTimer = null;
  let lastSuccessfulCommunicationAt = null;

  // Real readings tracking
  let prevSampleTime = null;
  let prevTotalRxBytes = 0;
  let prevTotalTxBytes = 0;
  const prevDeviceBytes = new Map(); // username/mac -> { rxBytes, txBytes, time }

  // Known active sessions tracking for connect/disconnect event detection
  const previousActiveUsers = new Set();
  const recentlyDisconnectedDevices = []; // max 50
  let disconnectsHydrated = false;
  const historicalEvents = []; // max 100
  const deviceSessionRecords = new Map(); // identifier -> Array of sessions

  // Configurable thresholds (persisted via SiteSettings / devStorage / injected store)
  let thresholds = { ...DEFAULT_MONITOR_THRESHOLDS };
  let lastThresholdsLoadAt = 0;

  function canUseMongo() {
    return !devStorage && Boolean(isDbReady?.());
  }

  async function ensureThresholdsLoaded({ force = false } = {}) {
    const nowMs = Date.now();
    if (!force && lastThresholdsLoadAt > 0 && nowMs - lastThresholdsLoadAt < thresholdsCacheTtlMs) {
      return { ...thresholds };
    }
    try {
      let stored = null;
      if (thresholdsStore?.loadThresholds) {
        stored = await thresholdsStore.loadThresholds();
      } else if (canUseMongo()) {
        const doc = await SiteSettings.findOne({ key: "default" })
          .select("liveMonitorThresholds")
          .lean();
        stored = doc?.liveMonitorThresholds ?? null;
      } else if (devStorage?.healthStore?.getMonitorThresholds) {
        stored = devStorage.healthStore.getMonitorThresholds();
      }
      if (stored && typeof stored === "object") {
        thresholds = sanitizeMonitorThresholds(stored, DEFAULT_MONITOR_THRESHOLDS);
      } else {
        thresholds = { ...DEFAULT_MONITOR_THRESHOLDS };
      }
      lastThresholdsLoadAt = nowMs;
    } catch {
      // Retain last known thresholds safely on transient read failures.
    }
    return { ...thresholds };
  }

  async function hydrateRecentDisconnects() {
    if (disconnectsHydrated || !canUseMongo()) return;
    disconnectsHydrated = true;
    try {
      const docs = await SystemHealthCheck.find({ componentKey: "live_monitor_disconnect" })
        .sort({ checkedAt: -1 })
        .limit(50)
        .lean();
      for (const doc of docs) {
        const details = doc.details && typeof doc.details === "object" ? doc.details : {};
        const recordId = details.id ? String(details.id) : String(doc._id);
        if (!recentlyDisconnectedDevices.some((item) => item.id === recordId)) {
          recentlyDisconnectedDevices.push({
            id: recordId,
            username: String(details.username || "unknown"),
            disconnectedAt: details.disconnectedAt || new Date(doc.checkedAt).toISOString(),
            totalBytes: Number(details.totalBytes) || 0,
            reason: String(details.reason || "session_ended"),
          });
        }
      }
      if (recentlyDisconnectedDevices.length > 50) {
        recentlyDisconnectedDevices.length = 50;
      }
    } catch {
      disconnectsHydrated = false;
    }
  }

  // Time-series ring buffers
  const history5m = []; // 60 samples (every 5s)
  const history30m = []; // 60 samples (every 30s)
  const history1h = []; // 60 samples (every 1m)
  const history24h = []; // 96 samples (every 15m)

  let lastHistory30mTime = 0;
  let lastHistory1hTime = 0;
  let lastHistory24hTime = 0;

  // SSE clients
  const sseClients = new Set();

  function recordActivityEvent({
    type,
    severity = "info",
    title,
    message,
    metadata = {},
    actorId = null,
    ipAddress = null,
  }) {
    const event = {
      id: `evt-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      type,
      severity,
      title,
      message,
      metadata,
      createdAt: new Date().toISOString(),
    };
    historicalEvents.unshift(event);
    if (historicalEvents.length > 100) historicalEvents.pop();

    // Persist to AuditLog if MongoDB is connected
    if (mongoose.connection?.readyState === 1 && actorId) {
      AuditLog.create({
        actorId,
        action: `network.${type}`,
        resourceType: "device",
        resourceId: String(metadata.mac || metadata.username || "network"),
        metadata: { ...metadata, title, message },
        ipAddress: ipAddress || null,
      }).catch(() => {});
    }

    // Broadcast event to connected SSE clients immediately
    broadcastSse("activity", event);
    return event;
  }

  function broadcastSse(eventName, data) {
    if (sseClients.size === 0) return;
    const payload = `event: ${eventName}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const client of sseClients) {
      try {
        client.write(payload);
      } catch {
        sseClients.delete(client);
      }
    }
  }

  function addHistoryPoint({
    now,
    downloadSpeedBps,
    uploadSpeedBps,
    totalBandwidthBytes,
    activeUsers,
    activeSessions,
  }) {
    const point = {
      timestamp: new Date(now).toISOString(),
      downloadSpeedBps: Math.round(downloadSpeedBps),
      uploadSpeedBps: Math.round(uploadSpeedBps),
      totalBandwidthBytes: Math.round(totalBandwidthBytes),
      activeUsers,
      activeSessions,
    };

    // 5m: always append
    history5m.push(point);
    if (history5m.length > 60) history5m.shift();

    // 30m: append every 30 seconds
    if (now - lastHistory30mTime >= 30000) {
      lastHistory30mTime = now;
      history30m.push(point);
      if (history30m.length > 60) history30m.shift();
    }

    // 1h: append every 60 seconds
    if (now - lastHistory1hTime >= 60000) {
      lastHistory1hTime = now;
      history1h.push(point);
      if (history1h.length > 60) history1h.shift();
    }

    // 24h: append every 15 minutes (900000 ms)
    if (now - lastHistory24hTime >= 900000) {
      lastHistory24hTime = now;
      history24h.push(point);
      if (history24h.length > 96) history24h.shift();
    }
  }

  async function pollLiveNetworkData() {
    await Promise.all([ensureThresholdsLoaded(), hydrateRecentDisconnects()]);
    const now = Date.now();
    let routerOnline = false;
    let resourceData = null;
    let activeSessionsData = [];
    let interfaceData = [];
    let latencyMs = null;
    let unavailableReason = null;
    let metricErrors = [];
    let connectionState = "unknown";
    let sessionsAvailable = false;
    let interfaceTrafficAvailable = false;
    let speedAvailable = false;
    let connection = {
      transport: "direct",
      connectorStatus: "unknown",
      reconnectionStatus: "unknown",
      connectedAt: null,
      lastSeenAt: null,
      lastSuccessfulCommunicationAt,
      lastError: null,
      uptimeSeconds: null,
      vpnStatus: "not-used",
      sessionsAvailable: false,
      trafficAvailable: false,
      speedAvailable: false,
    };

    if (accessProvisioning?.status && accessProvisioning?.activeSessions) {
      const startTime = Date.now();
      const results = await Promise.allSettled([
        accessProvisioning.status(),
        accessProvisioning.activeSessions(),
        accessProvisioning.interfaceTraffic ? accessProvisioning.interfaceTraffic() : Promise.resolve([]),
      ]);
      latencyMs = Date.now() - startTime;
      if (results[0].status === "fulfilled") {
        resourceData = results[0].value;
        routerOnline = Boolean(resourceData && resourceData.connected !== false);
        connectionState = routerOnline ? "connected" : "disconnected";
        if (routerOnline) lastSuccessfulCommunicationAt = new Date(now).toISOString();
      } else {
        metricErrors.push(results[0].reason);
        connectionState = results[0].reason?.routerState ?? "disconnected";
      }
      if (results[1].status === "fulfilled" && Array.isArray(results[1].value)) {
        activeSessionsData = results[1].value;
        sessionsAvailable = true;
      } else if (results[1].status === "rejected") {
        metricErrors.push(results[1].reason);
      }
      if (results[2].status === "fulfilled" && Array.isArray(results[2].value)) {
        interfaceData = results[2].value;
        interfaceTrafficAvailable = true;
      } else if (results[2].status === "rejected") {
        metricErrors.push(results[2].reason);
      }
      if (!routerOnline) {
        const error = results[0].status === "rejected" ? results[0].reason : null;
        unavailableReason = error instanceof Error ? error.message : "The MikroTik router is unavailable.";
      } else if (metricErrors.length > 0) {
        unavailableReason = "The router is connected, but some metrics could not be retrieved.";
      }
    } else {
      unavailableReason = "The MikroTik connector is not configured.";
    }

    if (accessProvisioning?.getConnectionInfo) {
      try {
        connection = await accessProvisioning.getConnectionInfo();
      } catch {
        connection.lastError = "Connection status could not be retrieved.";
      }
    }
    connection.lastSuccessfulCommunicationAt ??= lastSuccessfulCommunicationAt;

    // Calculate overall interface bandwidth rates
    let totalCurrentRxBytes = 0;
    let totalCurrentTxBytes = 0;
    for (const iface of interfaceData) {
      if (iface.receiveBytes != null) totalCurrentRxBytes += Number(iface.receiveBytes) || 0;
      if (iface.transmitBytes != null) totalCurrentTxBytes += Number(iface.transmitBytes) || 0;
    }

    // Also factor in active session traffic counters
    let sessionTotalInBytes = 0; // client upload
    let sessionTotalOutBytes = 0; // client download
    for (const session of activeSessionsData) {
      if (session["bytes-in"]) sessionTotalInBytes += Number(session["bytes-in"]) || 0;
      if (session["bytes-out"]) sessionTotalOutBytes += Number(session["bytes-out"]) || 0;
    }

    const effectiveRxBytes = totalCurrentRxBytes > 0 ? totalCurrentRxBytes : sessionTotalOutBytes;
    const effectiveTxBytes = totalCurrentTxBytes > 0 ? totalCurrentTxBytes : sessionTotalInBytes;

    let downloadSpeedBps = 0;
    let uploadSpeedBps = 0;
    if (prevSampleTime && now > prevSampleTime) {
      const deltaSeconds = (now - prevSampleTime) / 1000;
      if (deltaSeconds > 0 && (interfaceTrafficAvailable || sessionsAvailable)) {
        speedAvailable = true;
        if (effectiveRxBytes >= prevTotalRxBytes && prevTotalRxBytes > 0) {
          downloadSpeedBps = ((effectiveRxBytes - prevTotalRxBytes) * 8) / deltaSeconds;
        }
        if (effectiveTxBytes >= prevTotalTxBytes && prevTotalTxBytes > 0) {
          uploadSpeedBps = ((effectiveTxBytes - prevTotalTxBytes) * 8) / deltaSeconds;
        }
      }
    }
    if (interfaceTrafficAvailable || sessionsAvailable) {
      prevSampleTime = now;
      prevTotalRxBytes = effectiveRxBytes;
      prevTotalTxBytes = effectiveTxBytes;
    } else {
      prevSampleTime = null;
      prevTotalRxBytes = 0;
      prevTotalTxBytes = 0;
    }

    // Cross reference accounts in MongoDB or local dev repository
    const accountMap = new Map();
    const customerMap = new Map();
    const packageMap = new Map();

    if (mongoose.connection?.readyState === 1) {
      try {
        const usernames = activeSessionsData.map((s) => s.user).filter(Boolean);
        if (usernames.length > 0) {
          const accounts = await HotspotAccount.find({
            usernameReference: { $in: usernames },
          })
            .populate("customerId")
            .populate("packageId")
            .lean();
          for (const acc of accounts) {
            accountMap.set(acc.usernameReference, acc);
            if (acc.customerId?._id) {
              customerMap.set(String(acc.customerId._id), acc.customerId);
            }
            if (acc.packageId?._id) {
              packageMap.set(String(acc.packageId._id), acc.packageId);
            }
          }
        }
      } catch {
        // Fallback gracefully on query error
      }
    }

    // Build rich device objects
    const currentActiveUsers = new Set();
    const devices = [];

    for (const session of activeSessionsData) {
      const username = session.user || session[".id"] || "Unknown";
      const mac = session["mac-address"] || session.mac || "—";
      const ip = session.address || session.ip || "—";
      const uptimeSec = parseMikrotikUptime(session.uptime);
      const sessionBytesIn = Number(session["bytes-in"]) || 0; // Upload
      const sessionBytesOut = Number(session["bytes-out"]) || 0; // Download

      currentActiveUsers.add(username);

      // Compute per-device instantaneous rate
      let devDownloadBps = 0;
      let devUploadBps = 0;
      const prevDev = prevDeviceBytes.get(username) || prevDeviceBytes.get(mac);
      if (prevDev && now > prevDev.time) {
        const devDeltaSec = (now - prevDev.time) / 1000;
        if (devDeltaSec > 0) {
          if (sessionBytesOut >= prevDev.out) {
            devDownloadBps = ((sessionBytesOut - prevDev.out) * 8) / devDeltaSec;
          }
          if (sessionBytesIn >= prevDev.in) {
            devUploadBps = ((sessionBytesIn - prevDev.in) * 8) / devDeltaSec;
          }
        }
      }
      prevDeviceBytes.set(username, {
        in: sessionBytesIn,
        out: sessionBytesOut,
        time: now,
      });

      const matchedAccount = accountMap.get(username);
      const customer = matchedAccount?.customerId;
      const plan = matchedAccount?.packageId;

      const { deviceType, deviceName } = inferDeviceFromMac(mac, session["host-name"] || matchedAccount?.deviceName);
      const expiresAt = matchedAccount?.expiresAt ? new Date(matchedAccount.expiresAt).toISOString() : null;
      const isExpired = expiresAt ? new Date(expiresAt).getTime() < now : false;
      const highBandwidth = sessionBytesIn + sessionBytesOut > 200 * 1024 * 1024; // > 200 MB

      const connectionStatus = isExpired ? "expired" : "online";

      const deviceRecord = {
        id: session[".id"] || `${mac}-${username}`,
        macAddress: mac,
        ipAddress: ip,
        username,
        deviceName,
        deviceType,
        customerName: customer ? `Customer ${String(customer._id).slice(-4)}` : "Walk-in Guest",
        rawCustomerPhone: customer?.phoneNumber || matchedAccount?.customerPhone || null,
        customerPhone: customer?.phoneNumber || matchedAccount?.customerPhone || null,
        packageName: plan?.name || matchedAccount?.packageName || "Standard HotSpot",
        packageExpiry: expiresAt,
        connectedAt: new Date(now - uptimeSec * 1000).toISOString(),
        uptimeSeconds: uptimeSec,
        durationFormatted: formatDuration(uptimeSec),
        downloadSpeedBps: Math.round(devDownloadBps),
        uploadSpeedBps: Math.round(devUploadBps),
        totalDownloadedBytes: sessionBytesOut,
        totalUploadedBytes: sessionBytesIn,
        totalBytes: sessionBytesIn + sessionBytesOut,
        status: connectionStatus,
        isExpired,
        isHighUsage: highBandwidth,
        idleTime: session["idle-time"] || "—",
      };

      devices.push(deviceRecord);

      // Store in session record history
      const historyKey = mac !== "—" ? mac : username;
      if (!deviceSessionRecords.has(historyKey)) {
        deviceSessionRecords.set(historyKey, []);
      }
      const historyList = deviceSessionRecords.get(historyKey);
      if (historyList.length === 0 || historyList[0].sessionEnded) {
        historyList.unshift({
          sessionId: deviceRecord.id,
          username,
          mac,
          ip,
          startedAt: deviceRecord.connectedAt,
          durationSeconds: uptimeSec,
          downloadBytes: sessionBytesOut,
          uploadBytes: sessionBytesIn,
          sessionEnded: false,
        });
        if (historyList.length > 20) historyList.pop();
      } else {
        historyList[0].durationSeconds = uptimeSec;
        historyList[0].downloadBytes = sessionBytesOut;
        historyList[0].uploadBytes = sessionBytesIn;
      }
    }

    // Detect newly connected devices
    for (const user of currentActiveUsers) {
      if (!previousActiveUsers.has(user)) {
        const dev = devices.find((d) => d.username === user);
        recordActivityEvent({
          type: "device.connected",
          severity: "info",
          title: "Customer device connected",
          message: `${dev?.deviceName || "Device"} (${user}) connected to Hotspot.`,
          metadata: {
            username: user,
            mac: dev?.macAddress,
            ip: dev?.ipAddress,
            deviceType: dev?.deviceType,
          },
        });
      }
    }

    // Detect disconnected devices
    for (const prevUser of previousActiveUsers) {
      if (!currentActiveUsers.has(prevUser)) {
        const prevByteRecord = prevDeviceBytes.get(prevUser);
        const disconnectedRecord = {
          id: `disc-${Date.now()}-${prevUser}`,
          username: prevUser,
          disconnectedAt: new Date().toISOString(),
          totalBytes: (prevByteRecord?.in || 0) + (prevByteRecord?.out || 0),
          reason: "session_ended",
        };
        recentlyDisconnectedDevices.unshift(disconnectedRecord);
        if (recentlyDisconnectedDevices.length > 50) recentlyDisconnectedDevices.pop();

        // Persist disconnect history in the existing SystemHealthCheck collection
        // using status "unknown" so uptime percentage calculations stay clean.
        if (canUseMongo()) {
          SystemHealthCheck.create({
            componentKey: "live_monitor_disconnect",
            category: "router",
            displayName: "Hotspot Client Disconnect",
            status: "unknown",
            message: `User ${prevUser} disconnected from Hotspot session.`,
            details: disconnectedRecord,
            checkedAt: new Date(disconnectedRecord.disconnectedAt),
          }).catch(() => {});
        }

        // Mark session ended in history
        for (const historyList of deviceSessionRecords.values()) {
          const active = historyList.find((item) => item.username === prevUser && !item.sessionEnded);
          if (active) {
            active.sessionEnded = true;
            active.endedAt = disconnectedRecord.disconnectedAt;
          }
        }

        recordActivityEvent({
          type: "device.disconnected",
          severity: "info",
          title: "Customer device disconnected",
          message: `User ${prevUser} disconnected from Hotspot session.`,
          metadata: { username: prevUser },
        });
      }
    }

    // Update active set
    previousActiveUsers.clear();
    for (const user of currentActiveUsers) previousActiveUsers.add(user);

    // Calculate capacity & health
    const activeCount = devices.length;
    const capacityTarget = thresholds.capacityTarget;
    const capacityUtilization = Math.round((activeCount / Math.max(1, capacityTarget)) * 100);

    const cpuLoad = resourceData?.cpuLoad != null ? Number(resourceData.cpuLoad) : null;
    const totalMem = resourceData?.totalMemory != null ? Number(resourceData.totalMemory) : null;
    const freeMem = resourceData?.freeMemory != null ? Number(resourceData.freeMemory) : null;
    const memUsedPercent = totalMem && freeMem != null
      ? Math.round(((totalMem - freeMem) / totalMem) * 100)
      : null;
    const totalStorage = resourceData?.totalStorage != null ? Number(resourceData.totalStorage) : null;
    const freeStorage = resourceData?.freeStorage != null ? Number(resourceData.freeStorage) : null;
    const storageUsedPercent = totalStorage && freeStorage != null
      ? Math.round(((totalStorage - freeStorage) / totalStorage) * 100)
      : null;
    const metricsStatus = !routerOnline
      ? "unavailable"
      : metricErrors.length > 0 ||
          !resourceData?.identity ||
          !resourceData?.routerOsVersion ||
          cpuLoad == null ||
          totalMem == null ||
          freeMem == null
        ? "incomplete"
        : "complete";

    const warnings = [];
    if (!routerOnline) warnings.push("Router is currently offline or unreachable.");
    if (metricsStatus === "incomplete") warnings.push("Router connected; some live metrics are incomplete.");
    if (capacityUtilization >= thresholds.capacityWarningPercent) {
      warnings.push(`Network capacity threshold exceeded (${capacityUtilization}% of ${capacityTarget} target devices).`);
    }
    if (cpuLoad != null && cpuLoad >= thresholds.cpuWarningPercent) {
      warnings.push(`Router CPU load warning: ${cpuLoad}% load.`);
    }
    if (memUsedPercent != null && memUsedPercent >= thresholds.memoryWarningPercent) {
      warnings.push(`Router memory usage warning: ${memUsedPercent}% utilized.`);
    }

    const totalBandwidthBytes = effectiveRxBytes + effectiveTxBytes;

    // Record time-series point
    if (routerOnline && sessionsAvailable && (interfaceTrafficAvailable || sessionsAvailable)) {
      addHistoryPoint({
        now,
        downloadSpeedBps,
        uploadSpeedBps,
        totalBandwidthBytes,
        activeUsers: currentActiveUsers.size,
        activeSessions: devices.length,
      });
    }

    const snapshot = {
      isLiveAvailable: routerOnline,
      unavailableReason,
      lastSyncAt: routerOnline ? new Date(now).toISOString() : null,
      connection: {
        ...connection,
        connectionState,
        sessionsAvailable,
        trafficAvailable: interfaceTrafficAvailable || sessionsAvailable,
        speedAvailable,
        backendToRouterStatus: routerOnline ? "reachable" : "unreachable",
        routerStatus: routerOnline ? "online" : "offline",
        metricsStatus,
        lastError: connection.lastError || unavailableReason,
      },
      overview: {
        connectedCustomers: new Set(devices.map((d) => d.rawCustomerPhone || d.username)).size,
        connectedDevices: devices.length,
        activeHotspotSessions: devices.length,
        downloadSpeedBps: Math.round(downloadSpeedBps),
        uploadSpeedBps: Math.round(uploadSpeedBps),
        totalBandwidthBytes,
        routerStatus: routerOnline ? "online" : "offline",
        routerUptime: resourceData?.uptime || null,
        accessPointStatus: "unconfigured",
        accessPointLabel: "Access Point Not Configured",
      },
      health: {
        routerStatus: routerOnline ? "online" : "offline",
        latencyMs,
        packetLossPercent: routerOnline ? 0 : null,
        cpuLoad,
        memoryUsedPercent: memUsedPercent,
        totalMemory: totalMem,
        freeMemory: freeMem,
        totalStorage,
        freeStorage,
        storageUsedPercent,
        routerUptime: resourceData?.uptime || null,
        boardName: resourceData?.boardName || null,
        routerOsVersion: resourceData?.routerOsVersion || null,
        identity: resourceData?.identity || null,
        metricsStatus,
        managementAddress: resourceData?.managementAddress ?? null,
        wanInterface: resourceData?.wanInterface ?? null,
        wanStatus: resourceData?.wanStatus ?? "unknown",
        lanInterface: resourceData?.lanInterface ?? null,
        lanStatus: resourceData?.lanStatus ?? "unknown",
        hotspotServer: resourceData?.hotspotServer ?? null,
        hotspotServerStatus: resourceData?.hotspotServerStatus ?? "unknown",
        capacityTarget,
        capacityUtilization,
        isCapacityWarning: capacityUtilization >= thresholds.capacityWarningPercent,
        isCpuWarning: cpuLoad != null && cpuLoad >= thresholds.cpuWarningPercent,
        isMemoryWarning: memUsedPercent != null && memUsedPercent >= thresholds.memoryWarningPercent,
        warnings,
        thresholds: { ...thresholds },
      },
      devices,
      recentlyDisconnected: recentlyDisconnectedDevices.slice(0, 20),
      history: {
        "5m": history5m,
        "30m": history30m,
        "1h": history1h,
        "24h": history24h,
      },
      events: historicalEvents.slice(0, 50),
    };

    cachedSnapshot = snapshot;
    lastPollTime = now;
    return snapshot;
  }

  async function getSnapshot({ userRole = "support", forceRefresh = false } = {}) {
    await ensureThresholdsLoaded();
    const now = Date.now();
    if (!cachedSnapshot || forceRefresh || now - lastPollTime > cacheTtlMs) {
      if (!isPolling) {
        isPolling = true;
        try {
          await pollLiveNetworkData();
        } finally {
          isPolling = false;
        }
      }
    }

    // Apply role-based privacy masking
    const snapshot = cachedSnapshot || {
      isLiveAvailable: false,
      unavailableReason: "Router information initializing.",
      lastSyncAt: null,
      connection: {
        transport: "unknown",
        connectionState: "unknown",
        connectorStatus: "unknown",
        reconnectionStatus: "unknown",
        connectedAt: null,
        lastSeenAt: null,
        lastSuccessfulCommunicationAt: null,
        lastError: null,
        uptimeSeconds: null,
        vpnStatus: "not-used",
        sessionsAvailable: false,
        trafficAvailable: false,
        speedAvailable: false,
        backendToRouterStatus: "unreachable",
        routerStatus: "offline",
        metricsStatus: "unavailable",
      },
      overview: {
        connectedCustomers: 0,
        connectedDevices: 0,
        activeHotspotSessions: 0,
        downloadSpeedBps: 0,
        uploadSpeedBps: 0,
        totalBandwidthBytes: 0,
        routerStatus: "offline",
        routerUptime: null,
        accessPointStatus: "unconfigured",
        accessPointLabel: "Access Point Not Configured",
      },
      health: {
        routerStatus: "offline",
        latencyMs: null,
        cpuLoad: null,
        memoryUsedPercent: null,
        totalMemory: null,
        freeMemory: null,
        totalStorage: null,
        freeStorage: null,
        storageUsedPercent: null,
        metricsStatus: "unavailable",
        managementAddress: null,
        wanInterface: null,
        wanStatus: "unknown",
        lanInterface: null,
        lanStatus: "unknown",
        hotspotServer: null,
        hotspotServerStatus: "unknown",
        thresholds: { ...thresholds },
        warnings: [],
      },
      devices: [],
      recentlyDisconnected: [],
      history: { "5m": [], "30m": [], "1h": [], "24h": [] },
      events: [],
    };

    const isPrivileged = ["owner", "administrator"].includes(userRole);
    return {
      ...snapshot,
      health: {
        ...snapshot.health,
        thresholds: { ...thresholds },
      },
      devices: snapshot.devices.map((device) => ({
        ...device,
        customerPhone: isPrivileged
          ? device.rawCustomerPhone
          : maskPhoneNumber(device.rawCustomerPhone),
        rawCustomerPhone: undefined, // do not leak unmasked phone
      })),
    };
  }

  function handleSseConnection(request, response, userRole = "support") {
    response.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    });

    sseClients.add(response);

    // Send initial snapshot immediately
    getSnapshot({ userRole }).then((initialSnapshot) => {
      response.write(`event: snapshot\ndata: ${JSON.stringify(initialSnapshot)}\n\n`);
    });

    // Start background poller if not already active
    if (!pollTimer) {
      pollTimer = setInterval(async () => {
        if (sseClients.size === 0) {
          clearInterval(pollTimer);
          pollTimer = null;
          return;
        }
        try {
          const snapshot = await pollLiveNetworkData();
          for (const client of sseClients) {
            try {
              client.write(`event: update\ndata: ${JSON.stringify(snapshot)}\n\n`);
            } catch {
              sseClients.delete(client);
            }
          }
        } catch {
          // Keep SSE alive on background poll error
        }
      }, pollIntervalMs);
    }

    // Periodic heartbeat comment to keep connection alive
    const pingTimer = setInterval(() => {
      try {
        response.write(": ping\n\n");
      } catch {
        clearInterval(pingTimer);
        sseClients.delete(response);
      }
    }, 15000);

    request.on("close", () => {
      clearInterval(pingTimer);
      sseClients.delete(response);
      if (sseClients.size === 0 && pollTimer) {
        clearInterval(pollTimer);
        pollTimer = null;
      }
    });
  }

  return {
    getSnapshot,
    handleSseConnection,
    recordActivityEvent,
    async updateThresholds(newThresholds) {
      const existing = await ensureThresholdsLoaded({ force: true });
      const next = sanitizeMonitorThresholds(newThresholds, existing);
      if (thresholdsStore?.saveThresholds) {
        const saved = await thresholdsStore.saveThresholds(next);
        thresholds = sanitizeMonitorThresholds(saved ?? next, next);
      } else if (canUseMongo()) {
        await SiteSettings.findOneAndUpdate(
          { key: "default" },
          { $set: { liveMonitorThresholds: next } },
          { upsert: true, returnDocument: "after", setDefaultsOnInsert: true },
        );
        thresholds = next;
      } else if (devStorage?.healthStore?.saveMonitorThresholds) {
        devStorage.healthStore.saveMonitorThresholds(next);
        thresholds = next;
      } else {
        thresholds = next;
      }
      lastThresholdsLoadAt = Date.now();
      if (cachedSnapshot?.health) {
        cachedSnapshot.health.thresholds = { ...thresholds };
      }
      return { ...thresholds };
    },
    getThresholds() {
      return { ...thresholds };
    },
    getDeviceHistory(identifier) {
      const history = deviceSessionRecords.get(identifier) || [];
      return {
        identifier,
        sessions: history,
        totalSessions: history.length,
        totalDownloadedBytes: history.reduce((sum, s) => sum + (s.downloadBytes || 0), 0),
        totalUploadedBytes: history.reduce((sum, s) => sum + (s.uploadBytes || 0), 0),
      };
    },
    async disconnectDevice({ identifier, username, actorId, ipAddress }) {
      const targetUser = username || identifier;
      if (accessProvisioning?.disconnectSession) {
        await accessProvisioning.disconnectSession(targetUser);
      } else if (accessProvisioning?.disconnect) {
        await accessProvisioning.disconnect(targetUser);
      }
      if (mongoose.connection?.readyState === 1) {
        await HotspotAccount.updateMany(
          { usernameReference: targetUser, accessStatus: "active" },
          { $set: { accessStatus: "revoked" } },
        );
      }
      recordActivityEvent({
        type: "admin.disconnect",
        severity: "warning",
        title: "Administrator disconnected user",
        message: `Administrator disconnected user session ${targetUser}.`,
        metadata: { username: targetUser },
        actorId,
        ipAddress,
      });
      // Force refresh on next query
      lastPollTime = 0;
      return { disconnected: true, username: targetUser };
    },
    async blockDevice({ identifier, username, actorId, ipAddress }) {
      const targetUser = username || identifier;
      if (accessProvisioning?.disconnect) {
        await accessProvisioning.disconnect(targetUser);
      }
      if (mongoose.connection?.readyState === 1) {
        const accounts = await HotspotAccount.find({ usernameReference: targetUser });
        for (const account of accounts) {
          account.accessStatus = "revoked";
          await account.save();
          if (account.customerId) {
            await Customer.updateOne({ _id: account.customerId }, { $set: { status: "disabled" } });
          }
        }
      }
      recordActivityEvent({
        type: "device.blocked",
        severity: "warning",
        title: "Device / account blocked",
        message: `Hotspot user ${targetUser} has been blocked by administrator.`,
        metadata: { username: targetUser },
        actorId,
        ipAddress,
      });
      lastPollTime = 0;
      return { blocked: true, username: targetUser };
    },
    async unblockDevice({ identifier, username, actorId, ipAddress }) {
      const targetUser = username || identifier;
      if (mongoose.connection?.readyState === 1) {
        const accounts = await HotspotAccount.find({ usernameReference: targetUser });
        for (const account of accounts) {
          account.accessStatus = "active";
          await account.save();
          if (account.customerId) {
            await Customer.updateOne({ _id: account.customerId }, { $set: { status: "active" } });
          }
        }
      }
      recordActivityEvent({
        type: "device.unblocked",
        severity: "info",
        title: "Device / account unblocked",
        message: `Hotspot user ${targetUser} has been unblocked by administrator.`,
        metadata: { username: targetUser },
        actorId,
        ipAddress,
      });
      lastPollTime = 0;
      return { unblocked: true, username: targetUser };
    },
    async extendDevicePackage({ identifier, username, additionalSeconds = 86400, actorId, ipAddress }) {
      const targetUser = username || identifier;
      let newExpiresAt = null;
      if (mongoose.connection?.readyState === 1) {
        const account = await HotspotAccount.findOne({ usernameReference: targetUser });
        if (account) {
          account.expiresAt = new Date(
            Math.max(Date.now(), new Date(account.expiresAt ?? Date.now()).getTime()) + additionalSeconds * 1000,
          );
          account.accessStatus = "active";
          await account.save();
          newExpiresAt = account.expiresAt.toISOString();
        }
      }
      recordActivityEvent({
        type: "admin.extend",
        severity: "info",
        title: "Package extended",
        message: `Administrator extended package for user ${targetUser} by ${formatDuration(additionalSeconds)}.`,
        metadata: { username: targetUser, additionalSeconds, newExpiresAt },
        actorId,
        ipAddress,
      });
      lastPollTime = 0;
      return { extended: true, username: targetUser, expiresAt: newExpiresAt };
    },
  };
}
