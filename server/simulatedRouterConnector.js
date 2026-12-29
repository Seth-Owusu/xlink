import { HttpError } from "./errors.js";

/**
 * Development and automated-testing simulator for a single MikroTik router
 * management connector. Never connects to a real router, VPS, or network.
 *
 * Refuses to instantiate when NODE_ENV=production unless allowInProduction is
 * explicitly passed by an isolated unit test runner.
 */
export function createSimulatedRouterConnector({
  identity = "XLINK-LAB-HEX",
  managementAddress = "10.89.0.10",
  boardName = "RB760iGS",
  routerOsVersion = "7.25.2",
  initiallyConnected = true,
  initialFailureMode = null,
  now = () => new Date(),
  allowInProduction = false,
} = {}) {
  if (process.env.NODE_ENV === "production" && !allowInProduction) {
    throw new Error("The simulated router connector is disabled in production.");
  }

  const users = new Map();
  let activeSessions = [];
  let managementConnected = Boolean(initiallyConnected);
  let failureMode = initialFailureMode; // null | "auth" | "tls" | "timeout" | "offline"
  let userSeq = 0;
  let connectedAt = managementConnected ? now().toISOString() : null;
  let lastSeenAt = managementConnected ? now().toISOString() : null;
  let lastSuccessfulCommunicationAt = null;
  let lastError = null;
  const operationLog = [];

  function redactPayload(payload) {
    if (!payload || typeof payload !== "object") return payload ?? null;
    const copy = { ...payload };
    if ("password" in copy) copy.password = "[REDACTED]";
    return copy;
  }

  function recordOp(operation, payload, ok, errorMessage = null) {
    operationLog.push({
      operation,
      payload: redactPayload(payload),
      ok,
      error: errorMessage,
      timestamp: now().toISOString(),
    });
  }

  function assertReachable(operation, payload = null) {
    if (!managementConnected) {
      const error = new HttpError(503, "The simulated router management connector is unavailable.");
      error.routerState = "disconnected";
      error.diagnosticCode = "CONNECTOR_UNAVAILABLE";
      lastError = error.message;
      recordOp(operation, payload, false, error.message);
      throw error;
    }

    lastSeenAt = now().toISOString();

    if (failureMode === "auth") {
      const error = new HttpError(502, "The MikroTik API account credentials were rejected.");
      error.routerState = "authentication_failed";
      error.diagnosticCode = "AUTHENTICATION_FAILED";
      lastError = error.message;
      recordOp(operation, payload, false, error.message);
      throw error;
    }
    if (failureMode === "tls") {
      const error = new HttpError(503, "MikroTik TLS certificate validation failed.");
      error.routerState = "certificate_error";
      error.diagnosticCode = "DEPTH_ZERO_SELF_SIGNED_CERT";
      lastError = error.message;
      recordOp(operation, payload, false, error.message);
      throw error;
    }
    if (failureMode === "timeout") {
      const error = new HttpError(504, "The router command timed out.");
      error.routerState = "disconnected";
      error.diagnosticCode = "CONNECTION_TIMEOUT";
      lastError = error.message;
      recordOp(operation, payload, false, error.message);
      throw error;
    }
    if (failureMode === "offline") {
      const error = new HttpError(503, "MikroTik connection refused; check the RouterOS HTTPS service and port.");
      error.routerState = "disconnected";
      error.diagnosticCode = "CONNECTION_REFUSED";
      lastError = error.message;
      recordOp(operation, payload, false, error.message);
      throw error;
    }

    lastSuccessfulCommunicationAt = now().toISOString();
    lastError = null;
  }

  const connector = {
    isConfigured: () => true,
    getManagementAddress: () => managementAddress,
    async getConnectionInfo() {
      const currentMs = now().getTime();
      const connectedAtMs = connectedAt ? new Date(connectedAt).getTime() : null;
      return {
        transport: "simulated",
        simulated: true,
        connectorStatus: managementConnected ? "connected" : "disconnected",
        reconnectionStatus: managementConnected
          ? "connected"
          : lastSeenAt
            ? "reconnecting"
            : "disconnected",
        connectedAt: managementConnected ? connectedAt : null,
        lastSeenAt,
        lastSuccessfulCommunicationAt,
        lastError,
        uptimeSeconds:
          managementConnected && connectedAtMs !== null
            ? Math.max(0, Math.floor((currentMs - connectedAtMs) / 1000))
            : null,
        vpnStatus: "not-used",
      };
    },
    async isReady() {
      try {
        assertReachable("isReady");
        recordOp("isReady", null, true);
        return true;
      } catch {
        return false;
      }
    },
    async testConnection() {
      try {
        const status = await connector.getRouterStatus();
        return {
          connected: true,
          routerState: "connected",
          diagnosticCode: "AUTHENTICATED",
          message: "Simulated RouterOS REST authentication succeeded.",
          status,
        };
      } catch (error) {
        return {
          connected: false,
          routerState: error?.routerState ?? "disconnected",
          diagnosticCode: error?.diagnosticCode ?? "CONNECTION_FAILED",
          message: error instanceof Error ? error.message : "Simulated RouterOS connection failed.",
        };
      }
    },
    async getRouterStatus() {
      assertReachable("getRouterStatus");
      recordOp("getRouterStatus", null, true);
      return {
        connected: true,
        simulated: true,
        identity,
        managementAddress,
        routerOsVersion,
        uptime: "3d4h12m",
        cpuLoad: "8",
        totalMemory: "268435456",
        freeMemory: "198435456",
        totalStorage: "16777216",
        freeStorage: "11200000",
        boardName,
        interfaces: [
          { name: "ether1", running: "true", disabled: "false" },
          { name: "bridgeLocal", running: "true", disabled: "false" },
          { name: "xlink-wg", running: "true", disabled: "false" },
        ],
        wanInterface: "ether1",
        wanStatus: "up",
        lanInterface: "bridgeLocal",
        lanStatus: "up",
        hotspotServer: "hotspot1",
        hotspotServerStatus: "enabled",
      };
    },
    async getActiveHotspotUsers() {
      assertReachable("getActiveHotspotUsers");
      recordOp("getActiveHotspotUsers", null, true);
      return activeSessions.map((session) => ({ ...session }));
    },
    async getHotspotUsers() {
      assertReachable("getHotspotUsers");
      recordOp("getHotspotUsers", null, true);
      return [...users.values()].map((user) => ({ ...user }));
    },
    async findHotspotUser(username) {
      assertReachable("findHotspotUser", { username });
      recordOp("findHotspotUser", { username }, true);
      return users.has(username) ? { ...users.get(username) } : null;
    },
    async createHotspotUser({ username, password, profile, limitUptime }) {
      assertReachable("createHotspotUser", { username, password, profile, limitUptime });
      if (users.has(username)) {
        const error = new HttpError(409, `Hotspot user ${username} already exists.`);
        recordOp("createHotspotUser", { username, profile, limitUptime }, false, error.message);
        throw error;
      }
      userSeq += 1;
      const record = {
        ".id": `*${userSeq}`,
        name: username,
        password,
        profile,
        "limit-uptime": limitUptime ?? null,
        disabled: "false",
      };
      users.set(username, record);
      recordOp("createHotspotUser", { username, profile, limitUptime }, true);
      return { ...record };
    },
    async activateHotspotUser({ username, password, profile, limitUptime }) {
      assertReachable("activateHotspotUser", { username, password, profile, limitUptime });
      if (users.has(username)) {
        const existing = users.get(username);
        users.set(username, {
          ...existing,
          password,
          profile,
          "limit-uptime": limitUptime ?? existing["limit-uptime"],
          disabled: "false",
        });
        recordOp("activateHotspotUser", { username, profile, limitUptime, reused: true }, true);
        return { id: existing[".id"], username, reused: true };
      }
      userSeq += 1;
      const created = {
        ".id": `*${userSeq}`,
        name: username,
        password,
        profile,
        "limit-uptime": limitUptime ?? null,
        disabled: "false",
      };
      users.set(username, created);
      recordOp("activateHotspotUser", { username, profile, limitUptime, reused: false }, true);
      return { id: created[".id"], username, reused: false };
    },
    async disconnectHotspotUser(username) {
      assertReachable("disconnectHotspotUser", { username });
      const before = activeSessions.length;
      activeSessions = activeSessions.filter((session) => session.user !== username);
      recordOp("disconnectHotspotUser", { username }, true);
      return { disconnected: before - activeSessions.length };
    },
    async disableHotspotUser(username) {
      assertReachable("disableHotspotUser", { username });
      if (!users.has(username)) {
        recordOp("disableHotspotUser", { username, disabled: false }, true);
        return { disabled: false };
      }
      const existing = users.get(username);
      users.set(username, { ...existing, disabled: "true" });
      activeSessions = activeSessions.filter((session) => session.user !== username);
      recordOp("disableHotspotUser", { username, disabled: true }, true);
      return { disabled: true };
    },
    async removeHotspotUser(username) {
      assertReachable("removeHotspotUser", { username });
      activeSessions = activeSessions.filter((session) => session.user !== username);
      const existed = users.delete(username);
      recordOp("removeHotspotUser", { username, removed: existed }, true);
      return { removed: existed };
    },
    async getInterfaceTraffic() {
      assertReachable("getInterfaceTraffic");
      recordOp("getInterfaceTraffic", null, true);
      return [
        { name: "ether1", running: "true", receiveBytes: "123456", transmitBytes: "654321" },
        { name: "bridgeLocal", running: "true", receiveBytes: "55555", transmitBytes: "77777" },
      ];
    },
    async detectNetworkConfiguration() {
      assertReachable("detectNetworkConfiguration");
      recordOp("detectNetworkConfiguration", null, true);
      return {
        connected: true,
        simulated: true,
        routerOsVersion,
        identity,
        interfaces: [],
        addresses: [],
        dhcpServers: [],
        dhcpNetworks: [],
        firewallRules: [],
        natRules: [],
        hotspotServers: [{ name: "hotspot1", disabled: "false" }],
      };
    },
  };

  const controls = {
    setManagementConnected(connected) {
      const next = Boolean(connected);
      if (next && !managementConnected) {
        connectedAt = now().toISOString();
        lastSeenAt = connectedAt;
      } else if (!next) {
        lastError = "The simulated router management connector is unavailable.";
      }
      managementConnected = next;
    },
    setRouterOsFailureMode(mode) {
      const allowed = [null, "auth", "tls", "timeout", "offline"];
      if (!allowed.includes(mode)) {
        throw new Error(`Unsupported simulated RouterOS failure mode: ${String(mode)}.`);
      }
      failureMode = mode;
    },
    setActiveSessions(sessions) {
      activeSessions = sessions.map((session) => ({ ...session }));
    },
    getActiveSessionsSnapshot() {
      return activeSessions.map((session) => ({ ...session }));
    },
    getUsersSnapshot() {
      return [...users.values()].map((user) => ({ ...user }));
    },
    getUser(username) {
      return users.has(username) ? { ...users.get(username) } : null;
    },
    getOperationLog() {
      return operationLog.map((entry) => ({ ...entry }));
    },
    reset() {
      users.clear();
      activeSessions = [];
      operationLog.length = 0;
      userSeq = 0;
      failureMode = null;
      managementConnected = Boolean(initiallyConnected);
      connectedAt = managementConnected ? now().toISOString() : null;
      lastSeenAt = managementConnected ? now().toISOString() : null;
      lastSuccessfulCommunicationAt = null;
      lastError = null;
    },
  };

  return { connector, controls };
}
