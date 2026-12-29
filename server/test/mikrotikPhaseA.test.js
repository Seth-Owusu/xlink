import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { test } from "node:test";
import express from "express";
import session from "express-session";
import request from "supertest";
import { createAdminRouter } from "../admin.js";
import { createAdminDataRouter } from "../adminData.js";
import { errorHandler, HttpError } from "../errors.js";
import { runAccountExpiry } from "../expiryService.js";
import { createPaymentRouter } from "../payments.js";
import {
  createMemoryRouterCommandRepository,
  createOnsiteRouterAgent,
  createRemoteMikroTikService,
  createRouterConnectorRouter,
} from "../remoteRouter.js";

const ORIGIN = "http://localhost:5173";
const ADMIN_ID = "507f1f77bcf86cd799439001";
const CUSTOMER_ID = "507f1f77bcf86cd799439011";
const ROUTER_ID = "607f1f77bcf86cd799439012";
const OTHER_ROUTER_ID = "607f1f77bcf86cd799439099";
const PACKAGE_ID = "607f1f77bcf86cd799439013";
const SITE_ID = "site-accra-lab-01";
const CONNECTOR_SECRET = "test-connector-shared-secret-at-least-32-chars";
const PAYSTACK_SECRET = "test-paystack-secret-key";
const ENCRYPTION_KEY = "test-credential-encryption-key-at-least-32";

function createSimulatedRouterOs({
  identity = "XLINK-LAB-HEX",
  managementAddress = "10.89.0.10",
  boardName = "RB760iGS",
  routerOsVersion = "7.25.2",
} = {}) {
  const users = new Map();
  let activeSessions = [];
  let failureMode = null; // null | "auth" | "tls" | "timeout" | "offline"
  let userSeq = 0;

  function maybeFail() {
    if (failureMode === "auth") {
      const error = new HttpError(502, "The MikroTik API account credentials were rejected.");
      error.routerState = "authentication_failed";
      error.diagnosticCode = "AUTHENTICATION_FAILED";
      throw error;
    }
    if (failureMode === "tls") {
      const error = new HttpError(503, "MikroTik TLS certificate validation failed.");
      error.routerState = "certificate_error";
      error.diagnosticCode = "DEPTH_ZERO_SELF_SIGNED_CERT";
      throw error;
    }
    if (failureMode === "timeout") {
      const error = new HttpError(503, "MikroTik REST request timed out.");
      error.routerState = "disconnected";
      error.diagnosticCode = "CONNECTION_TIMEOUT";
      throw error;
    }
    if (failureMode === "offline") {
      const error = new HttpError(503, "MikroTik connection refused; check the RouterOS HTTPS service and port.");
      error.routerState = "disconnected";
      error.diagnosticCode = "CONNECTION_REFUSED";
      throw error;
    }
  }

  return {
    users,
    setFailureMode(mode) {
      failureMode = mode;
    },
    setActiveSessions(sessions) {
      activeSessions = [...sessions];
    },
    getActiveSessionsSnapshot() {
      return [...activeSessions];
    },
    async isReady() {
      maybeFail();
      return true;
    },
    async getRouterStatus() {
      maybeFail();
      return {
        connected: true,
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
      maybeFail();
      return [...activeSessions];
    },
    async getHotspotUsers() {
      maybeFail();
      return [...users.values()].map((user) => ({ ...user }));
    },
    async findHotspotUser(username) {
      maybeFail();
      return users.has(username) ? { ...users.get(username) } : null;
    },
    async createHotspotUser({ username, password, profile, limitUptime }) {
      maybeFail();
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
      return { ...record };
    },
    async activateHotspotUser({ username, password, profile, limitUptime }) {
      maybeFail();
      if (users.has(username)) {
        const existing = users.get(username);
        users.set(username, {
          ...existing,
          password,
          profile,
          "limit-uptime": limitUptime ?? existing["limit-uptime"],
          disabled: "false",
        });
        return { id: existing[".id"], username, reused: true };
      }
      const created = await this.createHotspotUser({ username, password, profile, limitUptime });
      return { id: created[".id"], username, reused: false };
    },
    async disconnectHotspotUser(username) {
      maybeFail();
      const before = activeSessions.length;
      activeSessions = activeSessions.filter((session) => session.user !== username);
      return { disconnected: before - activeSessions.length };
    },
    async disableHotspotUser(username) {
      maybeFail();
      if (!users.has(username)) return { disabled: false };
      const existing = users.get(username);
      users.set(username, { ...existing, disabled: "true" });
      await this.disconnectHotspotUser(username);
      return { disabled: true };
    },
    async removeHotspotUser(username) {
      maybeFail();
      await this.disconnectHotspotUser(username);
      const existed = users.delete(username);
      return { removed: existed };
    },
    async getInterfaceTraffic() {
      maybeFail();
      return [
        { name: "ether1", running: "true", receiveBytes: "123456", transmitBytes: "654321" },
        { name: "bridgeLocal", running: "true", receiveBytes: "55555", transmitBytes: "77777" },
      ];
    },
    async detectNetworkConfiguration() {
      maybeFail();
      return {
        connected: true,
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
}

function createSignedWebhookBody(reference) {
  const body = JSON.stringify({ event: "charge.success", data: { reference } });
  const signature = createHmac("sha512", PAYSTACK_SECRET).update(body).digest("hex");
  return { body, signature };
}

function createPaystackFetch() {
  return async (url, options = {}) => {
    if (String(url).includes("/transaction/initialize")) {
      const payload = JSON.parse(options.body);
      return new Response(
        JSON.stringify({
          status: true,
          data: {
            authorization_url: "https://checkout.paystack.com/phase-a-sim",
            reference: payload.reference,
          },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    const reference = decodeURIComponent(String(url).split("/").pop());
    return new Response(
      JSON.stringify({
        status: true,
        data: {
          status: "success",
          amount: 700,
          currency: "GHS",
          reference,
        },
      }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    );
  };
}

function createPhaseAHarness({
  commandTimeoutMs = 1500,
  initialClock = () => new Date(),
} = {}) {
  const initialOffsetMs = initialClock().getTime() - Date.now();
  let clockOffsetMs = initialOffsetMs;
  const nowDate = () => new Date(Date.now() + clockOffsetMs);
  const nowMs = () => nowDate().getTime();
  const advanceMs = (ms) => {
    clockOffsetMs += ms;
  };

  const routers = [];
  const gatewayRegistrations = new Map();
  const transactions = new Map();
  const hotspotAccounts = [];
  const auditLogs = [];
  const packages = new Map([
    [
      PACKAGE_ID,
      {
        _id: PACKAGE_ID,
        name: "Daily Pass",
        pricePesewas: 700,
        currency: "GHS",
        durationSeconds: 86400,
        enabled: true,
      },
    ],
  ]);

  const commandRepo = createMemoryRouterCommandRepository({ now: nowDate });
  const simulatedRouterOs = createSimulatedRouterOs();
  const remoteMikroTik = createRemoteMikroTikService({
    siteId: SITE_ID,
    sharedSecret: CONNECTOR_SECRET,
    repository: commandRepo,
    timeoutMs: commandTimeoutMs,
    pollIntervalMs: 15,
    now: nowDate,
  });

  const routerRecordMatchesBound = (routerId) => {
    if (!routerId) return false;
    return routers.find(
      (router) => String(router._id) === String(routerId) && router.enabled && router.vendor === "mikrotik",
    ) ?? null;
  };

  const accessProvisioning = {
    isConfigured: () => remoteMikroTik.isConfigured(),
    isReady: async () => remoteMikroTik.isReady(),
    getConfiguredRouterId: () => ROUTER_ID,
    getConfiguredManagementAddress: () => "10.89.0.10",
    getConnectionInfo: () => remoteMikroTik.getConnectionInfo(),
    status: () => remoteMikroTik.getRouterStatus(),
    activeSessions: () => remoteMikroTik.getActiveHotspotUsers(),
    interfaceTraffic: () => remoteMikroTik.getInterfaceTraffic(),
    detectNetworkConfiguration: () => remoteMikroTik.detectNetworkConfiguration(),
    disconnectSession: (username) => remoteMikroTik.disconnectHotspotUser(username),
    testConnection: async () => {
      try {
        const status = await remoteMikroTik.getRouterStatus();
        return {
          connected: true,
          routerState: "connected",
          diagnosticCode: "AUTHENTICATED",
          message: "RouterOS REST authentication succeeded.",
          status,
        };
      } catch (error) {
        return {
          connected: false,
          routerState: error?.routerState ?? "disconnected",
          diagnosticCode: error?.diagnosticCode ?? "CONNECTION_FAILED",
          message: error instanceof Error ? error.message : "RouterOS connection failed.",
        };
      }
    },
    activate: async (transaction, credentials) => {
      if (String(transaction?.routerId) !== ROUTER_ID) {
        throw new Error("The transaction is not bound to this connector's configured router.");
      }
      const routerRecord = routerRecordMatchesBound(transaction.routerId);
      if (!routerRecord) throw new Error("Router unavailable or disabled.");
      const durationHours = Math.max(1, Math.ceil((transaction.packageSnapshot?.durationSeconds ?? 86400) / 3600));
      const mapping = routerRecord.hotspotSettings?.packageMappings?.find(
        (item) => item.packageId === String(transaction.packageId ?? ""),
      );
      const profile = mapping?.profileName ?? routerRecord.hotspotSettings?.portalProfile ?? "default";
      const result = await remoteMikroTik.activateHotspotUser({
        username: credentials.username,
        password: credentials.password,
        profile,
        limitUptime: `${durationHours}h`,
      });
      return { active: true, ...result };
    },
    disconnect: async (username, options = {}) => {
      if (options?.routerId !== undefined && String(options.routerId) !== ROUTER_ID) {
        throw new Error("The hotspot account is not bound to this connector's configured router.");
      }
      return remoteMikroTik.disableHotspotUser(username);
    },
  };

  const hotspotAccountRepository = {
    async findForTransaction({ transactionId, routerId, usernameReference }) {
      return hotspotAccounts.find(
        (account) =>
          (transactionId && account.transactionId && String(account.transactionId) === String(transactionId)) ||
          (routerId && usernameReference && String(account.routerId) === String(routerId) && account.usernameReference === usernameReference),
      ) ?? null;
    },
    async create(input) {
      const record = {
        _id: `707f191e810c19729de860${String(hotspotAccounts.length + 1).padStart(2, "0")}`,
        sessionReference: null,
        ...input,
      };
      hotspotAccounts.push(record);
      return { ...record };
    },
    async updateIfStatusIn(id, allowedStatuses, update) {
      const index = hotspotAccounts.findIndex(
        (account) => String(account._id) === String(id) && allowedStatuses.includes(account.accessStatus),
      );
      if (index === -1) return null;
      hotspotAccounts[index] = { ...hotspotAccounts[index], ...update };
      return { ...hotspotAccounts[index] };
    },
    async backfillTransactionId(id, transactionId) {
      const index = hotspotAccounts.findIndex(
        (account) => String(account._id) === String(id) && !account.transactionId,
      );
      if (index === -1) return null;
      hotspotAccounts[index] = { ...hotspotAccounts[index], transactionId };
      return { ...hotspotAccounts[index] };
    },
  };

  const app = express();
  const jsonParser = express.json();
  app.use((req, res, next) => {
    if (req.path === "/api/payments/webhook") {
      next();
      return;
    }
    jsonParser(req, res, next);
  });
  app.use(
    "/api/connector",
    createRouterConnectorRouter({
      siteId: SITE_ID,
      sharedSecret: CONNECTOR_SECRET,
      repository: commandRepo,
      nonceRepository: commandRepo,
    }),
  );
  app.use(
    "/api/payments",
    createPaymentRouter({
      paymentRepository: {
        async create(input) {
          const tx = {
            _id: `607f191e810c19729de860${String(transactions.size + 1).padStart(2, "0")}`,
            activationAttempts: 0,
            errorCode: null,
            ...input,
          };
          transactions.set(tx.reference, tx);
          return tx;
        },
        async findByReference(reference) {
          return transactions.get(reference) ?? null;
        },
        async updatePending(reference, update) {
          const tx = transactions.get(reference);
          if (!tx || tx.status !== "pending") return null;
          Object.assign(tx, update);
          return tx;
        },
        async markPaid(reference, verifiedAt, credentialData) {
          const tx = transactions.get(reference);
          if (!tx || tx.status !== "pending") return null;
          Object.assign(tx, { status: "success", verifiedAt, ...credentialData });
          return tx;
        },
        async markActivation(id, status, errorCode = null) {
          const tx = [...transactions.values()].find((item) => String(item._id) === String(id));
          if (tx) {
            tx.activationStatus = status;
            tx.errorCode = errorCode;
            tx.activationAttempts += 1;
          }
          return tx;
        },
        async markSms(id, status, errorCode = null) {
          const tx = [...transactions.values()].find((item) => String(item._id) === String(id));
          if (tx) {
            tx.smsStatus = status;
            tx.smsErrorCode = errorCode;
          }
          return tx;
        },
      },
      packageRepository: {
        async findEnabledById(id) {
          return packages.get(id) ?? null;
        },
      },
      paymentRouterId: ROUTER_ID,
      paymentRouterRepository: {
        async findEnabledMikroTikById(id) {
          return routerRecordMatchesBound(id);
        },
      },
      customerRepository: {
        async findOrCreate(phoneNumber) {
          return { _id: CUSTOMER_ID, phoneNumber, status: "active" };
        },
      },
      hotspotAccountRepository,
      compensationSettingsRepository: {
        async getCustomerCompensationRatePercent() { return 0; },
      },
      accessProvisioning,
      smsSender: { async send() { return { sent: true }; } },
      paystackSecretKey: PAYSTACK_SECRET,
      credentialEncryptionKey: ENCRYPTION_KEY,
      callbackUrl: "https://portal.example/payment/return",
      fetchImpl: createPaystackFetch(),
    }),
  );
  app.use(
    session({
      secret: "test-session-secret-that-is-long-enough-32",
      resave: false,
      saveUninitialized: false,
    }),
  );
  app.use((req, _res, next) => {
    req.session.adminId = ADMIN_ID;
    next();
  });
  const userRepository = {
    async findActiveById(id) {
      return id === ADMIN_ID
        ? { _id: ADMIN_ID, email: "owner@example.com", role: "owner", active: true }
        : null;
    },
    async findBusinessOwner() {
      return { _id: ADMIN_ID };
    },
  };
  app.use(
    "/api/admin",
    createAdminRouter({
      userRepository,
      packageRepository: {
        async findById(id) { return packages.get(id) ?? null; },
        async list() { return [...packages.values()]; },
      },
      routerRepository: {
        async list() { return routers; },
        async findById(id) { return routers.find((router) => String(router._id) === String(id)) ?? null; },
        async create(input) {
          const router = {
            _id: ROUTER_ID,
            enabled: true,
            connectionStatus: "unknown",
            registrationStatus: "unregistered",
            lastHealthCheckAt: null,
            ...input,
          };
          routers.push(router);
          return router;
        },
      },
      routerEnrollmentService: {
        async getBusinessOwnerId(admin) { return admin.id; },
      },
      routerGatewayService: {
        async listRouterRegistrations() { return [...gatewayRegistrations.values()]; },
        async getRouterRegistration(id) {
          return { registration: gatewayRegistrations.get(String(id)) ?? null };
        },
      },
      auditRepository: {
        async create(entry) { auditLogs.push(entry); return entry; },
      },
    }),
  );
  app.use(
    "/api/admin/data",
    createAdminDataRouter({
      userRepository,
      hotspotAccountRepository,
      routerRepository: {
        async listEnabled() { return routers.filter((router) => router.enabled); },
      },
      routerGatewayService: {
        async listRouterRegistrations() { return [...gatewayRegistrations.values()]; },
      },
      transactionRepository: {
        async findByIdWithCredentials(id) {
          return [...transactions.values()].find((item) => String(item._id) === String(id)) ?? null;
        },
        async save(doc) { return doc; },
      },
      auditRepository: {
        async create(entry) { auditLogs.push(entry); return entry; },
      },
      accessProvisioning,
      credentialEncryptionKey: ENCRYPTION_KEY,
    }),
  );
  app.use(errorHandler);

  // Drive the real createOnsiteRouterAgent protocol via supertest in-process.
  let connectorRunning = false;
  let connectorStop = async () => {};
  const connectorFetch = async (url, options = {}) => {
    const parsed = new URL(url);
    const req = request(app).post(parsed.pathname);
    for (const [key, value] of Object.entries(options.headers ?? {})) {
      req.set(key, value);
    }
    const res = await req.send(options.body);
    return new Response(res.status === 204 ? null : JSON.stringify(res.body), {
      status: res.status,
      headers: { "Content-Type": "application/json" },
    });
  };

  function startSimulatedConnector() {
    if (connectorRunning) return;
    connectorRunning = true;
    const localAgent = createOnsiteRouterAgent({
      backendUrl: "https://api.xlink.test",
      siteId: SITE_ID,
      sharedSecret: CONNECTOR_SECRET,
      mikroTikService: simulatedRouterOs,
      fetchImpl: connectorFetch,
      sleepImpl: (ms) => new Promise((resolve) => setTimeout(resolve, Math.min(ms, 20))),
      logger: { warn() {} },
    });
    const runPromise = localAgent.run().catch(() => {});
    connectorStop = async () => {
      localAgent.stop();
      connectorRunning = false;
      await runPromise;
    };
  }

  async function sendSignedHeartbeat() {
    const { signConnectorRequest } = await import("../remoteRouter.js");
    const signed = signConnectorRequest({
      secret: CONNECTOR_SECRET,
      siteId: SITE_ID,
      method: "POST",
      path: "/api/connector/poll",
      body: {},
      timestamp: Date.now(),
    });
    const res = await request(app)
      .post("/api/connector/poll")
      .set(signed.headers)
      .send(signed.body);
    return res;
  }

  return {
    app,
    routers,
    gatewayRegistrations,
    transactions,
    hotspotAccounts,
    auditLogs,
    commandRepo,
    simulatedRouterOs,
    accessProvisioning,
    nowDate,
    nowMs,
    advanceMs,
    startSimulatedConnector,
    stopSimulatedConnector: () => connectorStop(),
    sendSignedHeartbeat,
    runExpiry: () =>
      runAccountExpiry({
        accessProvisioning,
        now: nowDate(),
        hotspotAccountRepository: {
          async findDueAccounts(cutoff) {
            return hotspotAccounts.filter(
              (account) => account.accessStatus === "active" && account.expiresAt <= cutoff,
            );
          },
          async markExpired(id, cutoff) {
            const account = hotspotAccounts.find(
              (item) =>
                String(item._id) === String(id) &&
                item.accessStatus === "active" &&
                item.expiresAt <= cutoff,
            );
            if (!account) return { modifiedCount: 0 };
            account.accessStatus = "expired";
            return { modifiedCount: 1 };
          },
        },
        adminUserRepository: {
          async findActiveOwner() { return { _id: ADMIN_ID }; },
        },
        auditRepository: {
          async create(entry) { auditLogs.push(entry); return entry; },
        },
      }),
  };
}

test("Phase A acceptance: distinguishes saved profile, tunnel handshake, management connection, and RouterOS response", async () => {
  const h = createPhaseAHarness();
  try {
    // 1. Admin saves a MikroTik router profile (no tunnel, no connector yet).
    const createRes = await request(h.app)
      .post("/api/admin/routers")
      .set("Origin", ORIGIN)
      .send({
        displayName: "Accra Lab hEX S",
        location: "Accra HQ",
        vendor: "mikrotik",
        managementMode: "private-network",
        managementAddress: "10.89.0.10",
        deviceModel: "RB760iGS",
        firmwareVersion: "7.25.2",
        hotspotSettings: {
          ssid: "XLINK-LAB",
          portalProfile: "default",
          packageMappings: [{ packageId: PACKAGE_ID, profileName: "xlink-daily" }],
        },
      });
    assert.equal(createRes.status, 201);

    const savedOnly = await request(h.app).get("/api/admin/data/network");
    assert.equal(savedOnly.status, 200);
    assert.equal(savedOnly.body.routers[0].profileSaved, true);
    assert.equal(savedOnly.body.routers[0].tunnelStatus, "not_configured");
    assert.equal(savedOnly.body.routers[0].managementConnectionStatus, "disconnected");
    assert.equal(savedOnly.body.routers[0].routerOsStatus, "unavailable");
    assert.equal(savedOnly.body.routers[0].manageable, false);
    assert.equal(savedOnly.body.routers[0].status, "offline");

    // 2. WireGuard tunnel handshake connects ALONE — router MUST NOT be shown as manageable.
    h.gatewayRegistrations.set(ROUTER_ID, {
      routerId: ROUTER_ID,
      gatewayId: "gw-vps-01",
      tunnelAddress: "10.89.0.10",
      active: true,
      provisioningStatus: "provisioned",
      status: "connected",
      lastHandshakeAt: new Date().toISOString(),
    });
    const tunnelOnly = await request(h.app).get("/api/admin/data/network");
    assert.equal(tunnelOnly.status, 200);
    assert.equal(tunnelOnly.body.routers[0].profileSaved, true);
    assert.equal(tunnelOnly.body.routers[0].tunnelStatus, "connected");
    assert.equal(tunnelOnly.body.routers[0].managementConnectionStatus, "disconnected");
    assert.equal(tunnelOnly.body.routers[0].routerOsStatus, "unavailable");
    assert.equal(tunnelOnly.body.routers[0].manageable, false);
    assert.equal(tunnelOnly.body.routers[0].status, "offline");
    assert.equal(tunnelOnly.body.routers[0].liveStatus, null);

    // 3. Management connector comes online, but RouterOS rejects credentials (401).
    h.simulatedRouterOs.setFailureMode("auth");
    h.startSimulatedConnector();
    await new Promise((resolve) => setTimeout(resolve, 60));

    const authFailed = await request(h.app).get("/api/admin/data/network");
    assert.equal(authFailed.status, 200);
    assert.equal(authFailed.body.routers[0].tunnelStatus, "connected");
    assert.equal(authFailed.body.routers[0].managementConnectionStatus, "connected");
    assert.equal(authFailed.body.routers[0].routerOsStatus, "authentication_failed");
    assert.equal(authFailed.body.routers[0].manageable, false);
    assert.equal(authFailed.body.routers[0].status, "offline");

    // 4. RouterOS TLS certificate error also keeps manageable=false and reports clearly.
    h.simulatedRouterOs.setFailureMode("tls");
    const tlsFailed = await request(h.app).get("/api/admin/data/network");
    assert.equal(tlsFailed.body.routers[0].managementConnectionStatus, "connected");
    assert.equal(tlsFailed.body.routers[0].routerOsStatus, "certificate_error");
    assert.equal(tlsFailed.body.routers[0].manageable, false);

    // 5. RouterOS authenticates and responds — NOW the router is online and manageable.
    h.simulatedRouterOs.setFailureMode(null);
    const healthy = await request(h.app).get("/api/admin/data/network");
    assert.equal(healthy.status, 200);
    assert.equal(healthy.body.routers[0].profileSaved, true);
    assert.equal(healthy.body.routers[0].tunnelStatus, "connected");
    assert.equal(healthy.body.routers[0].managementConnectionStatus, "connected");
    assert.equal(healthy.body.routers[0].routerOsStatus, "authenticated");
    assert.equal(healthy.body.routers[0].manageable, true);
    assert.equal(healthy.body.routers[0].status, "online");
    assert.equal(healthy.body.routers[0].liveStatus.boardName, "RB760iGS");
    assert.equal(healthy.body.routers[0].liveStatus.routerOsVersion, "7.25.2");
    assert.equal(healthy.body.routers[0].liveStatus.wanStatus, "up");
    assert.equal(healthy.body.routers[0].liveStatus.hotspotServerStatus, "enabled");

    const testRes = await request(h.app).get("/api/admin/data/network/test");
    assert.equal(testRes.status, 200);
    assert.equal(testRes.body.connected, true);
    assert.equal(testRes.body.diagnosticCode, "AUTHENTICATED");
  } finally {
    await h.stopSimulatedConnector();
  }
});

test("Phase A acceptance: full payment -> router user -> HotspotAccount -> expiry disconnect -> offline/retry/reconnect", async () => {
  const h = createPhaseAHarness({ commandTimeoutMs: 1200 });
  try {
    h.routers.push({
      _id: ROUTER_ID,
      displayName: "Accra Lab hEX S",
      vendor: "mikrotik",
      managementMode: "private-network",
      managementAddress: "10.89.0.10",
      deviceModel: "RB760iGS",
      firmwareVersion: "7.25.2",
      enabled: true,
      hotspotSettings: {
        ssid: "XLINK-LAB",
        portalProfile: "default",
        packageMappings: [{ packageId: PACKAGE_ID, profileName: "xlink-daily" }],
      },
    });
    h.startSimulatedConnector();
    await new Promise((resolve) => setTimeout(resolve, 60));

    // Step 1: Customer purchases Daily Pass (simulated Paystack init + signed webhook).
    const initRes = await request(h.app)
      .post("/api/payments/initialize")
      .send({
        packageId: PACKAGE_ID,
        phone: "0241234567",
        buyingForSomeoneElse: false,
        email: "customer@example.com",
      });
    assert.equal(initRes.status, 201);
    const ref1 = initRes.body.reference;

    const hook1 = createSignedWebhookBody(ref1);
    const webhookRes1 = await request(h.app)
      .post("/api/payments/webhook")
      .set("Content-Type", "application/json")
      .set("x-paystack-signature", hook1.signature)
      .send(hook1.body);
    assert.equal(webhookRes1.status, 200);
    assert.equal(webhookRes1.body.activated, true);

    const tx1 = h.transactions.get(ref1);
    assert.equal(tx1.activationStatus, "active");
    assert.equal(h.hotspotAccounts.length, 1);
    assert.equal(h.hotspotAccounts[0].accessStatus, "active");
    assert.equal(String(h.hotspotAccounts[0].routerId), ROUTER_ID);
    assert.equal(String(h.hotspotAccounts[0].transactionId), String(tx1._id));

    const routerUser1 = h.simulatedRouterOs.users.get(tx1.accessUsername);
    assert.ok(routerUser1, "Simulated RouterOS must contain the provisioned hotspot user");
    assert.equal(routerUser1.profile, "xlink-daily");
    assert.equal(routerUser1["limit-uptime"], "24h");
    assert.equal(routerUser1.disabled, "false");

    // Simulate active customer session on the router.
    h.simulatedRouterOs.setActiveSessions([
      { ".id": "*A1", user: tx1.accessUsername, address: "10.5.50.25", "mac-address": "AA:BB:CC:DD:EE:01" },
    ]);

    // Step 2: Simulate Account 1 reaching expiry (matching Step 5's clock alignment with adminData's Date.now()).
    h.hotspotAccounts[0].activatedAt = new Date(h.nowMs() - 86400 * 1000 - 2000);
    h.hotspotAccounts[0].expiresAt = new Date(h.nowMs() - 1000);
    const expiry1 = await h.runExpiry();
    assert.deepEqual(expiry1, { expired: 1, pendingRouterRetry: 0 });
    assert.equal(h.hotspotAccounts[0].accessStatus, "expired");
    assert.equal(h.simulatedRouterOs.users.get(tx1.accessUsername).disabled, "true");
    assert.equal(h.simulatedRouterOs.getActiveSessionsSnapshot().length, 0);

    // Step 3: Offline case — stop connector, expire heartbeat, simulate paid webhook.
    await h.stopSimulatedConnector();
    h.advanceMs(60_000);

    const offlineStatus = await request(h.app).get("/api/admin/data/network");
    assert.equal(offlineStatus.body.routers[0].managementConnectionStatus, "disconnected");
    assert.equal(offlineStatus.body.routers[0].manageable, false);

    // Seed a pending transaction directly (initialize correctly refuses offline router with 503).
    const ref2 = "XL-1700000000002-0123456789abcdef";
    h.transactions.set(ref2, {
      _id: "607f191e810c19729de86002",
      reference: ref2,
      providerReference: ref2,
      customerId: CUSTOMER_ID,
      routerId: ROUTER_ID,
      packageId: PACKAGE_ID,
      packageSnapshot: { name: "Daily Pass", durationSeconds: 86400 },
      amountPesewas: 700,
      compensationRatePercent: 0,
      recipientPhone: "+233241234567",
      status: "pending",
      activationStatus: "pending",
      smsStatus: "pending",
      activationAttempts: 0,
      errorCode: null,
    });
    const hook2 = createSignedWebhookBody(ref2);
    const webhookRes2 = await request(h.app)
      .post("/api/payments/webhook")
      .set("Content-Type", "application/json")
      .set("x-paystack-signature", hook2.signature)
      .send(hook2.body);
    assert.equal(webhookRes2.status, 200);
    assert.equal(webhookRes2.body.activated, false);
    const tx2 = h.transactions.get(ref2);
    assert.equal(tx2.activationStatus, "failed");
    assert.equal(h.hotspotAccounts.length, 2);
    assert.equal(h.hotspotAccounts[1].accessStatus, "failed");
    assert.equal(h.hotspotAccounts[1].expiresAt, null);

    // Step 4: Reconnect connector and retry failed activation -> same HotspotAccount promoted to active.
    h.startSimulatedConnector();
    await new Promise((resolve) => setTimeout(resolve, 60));

    const reconnected = await request(h.app).get("/api/admin/data/network");
    assert.equal(reconnected.body.routers[0].managementConnectionStatus, "connected");
    assert.equal(reconnected.body.routers[0].routerOsStatus, "authenticated");
    assert.equal(reconnected.body.routers[0].manageable, true);

    const retryRes = await request(h.app)
      .post(`/api/admin/data/transactions/${tx2._id}/activation-retry`)
      .set("Origin", ORIGIN);
    assert.equal(retryRes.status, 200);
    assert.equal(retryRes.body.activationStatus, "active");
    assert.equal(h.hotspotAccounts.length, 2);
    assert.equal(h.hotspotAccounts[1].accessStatus, "active");
    assert.ok(h.simulatedRouterOs.users.get(tx2.accessUsername));

    // Step 5: Wrong-router account is never expired by Router A's connector.
    h.hotspotAccounts.push({
      _id: "707f191e810c19729de86099",
      transactionId: "607f191e810c19729de86099",
      customerId: CUSTOMER_ID,
      routerId: OTHER_ROUTER_ID,
      packageId: PACKAGE_ID,
      usernameReference: "OTHERRTR",
      activatedAt: new Date(h.nowDate().getTime() - 100_000),
      expiresAt: new Date(h.nowDate().getTime() - 10_000),
      accessStatus: "active",
    });
    const expiry2 = await h.runExpiry();
    assert.deepEqual(expiry2, { expired: 0, pendingRouterRetry: 1 });
    assert.equal(h.hotspotAccounts[2].accessStatus, "active");
  } finally {
    await h.stopSimulatedConnector();
  }
});

test("Phase A acceptance: command timeout marks queued/running command expired without hanging", async () => {
  const h = createPhaseAHarness({ commandTimeoutMs: 120 });
  h.routers.push({
    _id: ROUTER_ID,
    displayName: "Timeout Lab hEX S",
    vendor: "mikrotik",
    managementMode: "private-network",
    managementAddress: "10.89.0.10",
    enabled: true,
    hotspotSettings: { ssid: "XLINK-LAB", portalProfile: "default", packageMappings: [] },
  });

  // Record a fresh heartbeat without processing the command (simulates mid-flight hang).
  await h.sendSignedHeartbeat();
  const statusPromise = h.accessProvisioning.status();
  await assert.rejects(statusPromise, (error) => {
    assert.equal(error.status, 504);
    assert.match(error.message, /timed out/i);
    return true;
  });

  const networkAfterTimeout = await request(h.app).get("/api/admin/data/network");
  assert.equal(networkAfterTimeout.body.routers[0].manageable, false);
  assert.equal(networkAfterTimeout.body.routers[0].routerOsStatus, "timeout");
});
