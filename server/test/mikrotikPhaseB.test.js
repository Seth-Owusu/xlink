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
import { classifyRouterConnectivity } from "../routerConnectivity.js";
import {
  assertSingleRouterConnector,
  createSingleRouterManager,
} from "../routerManagement.js";
import { createSimulatedRouterConnector } from "../simulatedRouterConnector.js";

const ORIGIN = "http://localhost:5173";
const OWNER_ID = "507f1f77bcf86cd799439001";
const SUPPORT_ID = "507f1f77bcf86cd799439002";
const CUSTOMER_ID = "507f1f77bcf86cd799439011";
const ROUTER_ID = "607f1f77bcf86cd799439012";
const OTHER_ROUTER_ID = "607f1f77bcf86cd799439099";
const PACKAGE_ID = "607f1f77bcf86cd799439013";
const SITE_ID = "site-phase-b-sim-01";
const CONNECTOR_SECRET = "phase-b-connector-shared-secret-32-chars-min";
const PAYSTACK_SECRET = "phase-b-test-paystack-secret-key";
const ENCRYPTION_KEY = "phase-b-test-credential-encryption-key-32";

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
            authorization_url: "https://checkout.paystack.com/phase-b-sim",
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

function createPhaseBHarness({ initiallyConnected = false } = {}) {
  let activeAdminId = OWNER_ID;
  let activeRole = "owner";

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

  const { connector, controls } = createSimulatedRouterConnector({
    identity: "XLINK-PHASEB-HEX",
    managementAddress: "10.89.0.10",
    boardName: "RB760iGS",
    routerOsVersion: "7.25.2",
    initiallyConnected,
  });

  const accessProvisioning = createSingleRouterManager({
    connector,
    routerId: ROUTER_ID,
    mode: "simulated",
    resolveRouter: async (id) =>
      routers.find(
        (router) =>
          String(router._id) === String(id) &&
          router.enabled !== false &&
          router.vendor === "mikrotik",
      ) ?? null,
  });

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
        _id: `707f191e810c19729de861${String(hotspotAccounts.length + 1).padStart(2, "0")}`,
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

  const userRepository = {
    async findActiveById(id) {
      if (id === OWNER_ID) return { _id: OWNER_ID, email: "owner@example.com", role: "owner", active: true };
      if (id === SUPPORT_ID) return { _id: SUPPORT_ID, email: "support@example.com", role: "support", active: true };
      return null;
    },
    async findBusinessOwner() {
      return { _id: OWNER_ID };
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
    "/api/payments",
    createPaymentRouter({
      paymentRepository: {
        async create(input) {
          const tx = {
            _id: `607f191e810c19729de861${String(transactions.size + 1).padStart(2, "0")}`,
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
          return routers.find(
            (router) =>
              String(router._id) === String(id) &&
              router.enabled !== false &&
              router.vendor === "mikrotik",
          ) ?? null;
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
      secret: "phase-b-session-secret-that-is-long-enough-32",
      resave: false,
      saveUninitialized: false,
    }),
  );
  app.use((req, _res, next) => {
    req.session.adminId = activeAdminId;
    req.session.adminRole = activeRole;
    next();
  });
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
        async listEnabled() { return routers.filter((router) => router.enabled !== false); },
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

  return {
    app,
    routers,
    gatewayRegistrations,
    transactions,
    hotspotAccounts,
    auditLogs,
    controls,
    accessProvisioning,
    asOwner() {
      activeAdminId = OWNER_ID;
      activeRole = "owner";
    },
    asSupport() {
      activeAdminId = SUPPORT_ID;
      activeRole = "support";
    },
    runExpiry: (now = new Date()) =>
      runAccountExpiry({
        accessProvisioning,
        now,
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
          async findActiveOwner() { return { _id: OWNER_ID }; },
        },
        auditRepository: {
          async create(entry) { auditLogs.push(entry); return entry; },
        },
      }),
  };
}

test("Phase B: connector contract validation and production safety guard", () => {
  assert.throws(
    () => assertSingleRouterConnector({ isConfigured: () => true }),
    /missing required methods/i,
  );

  const { connector, controls } = createSimulatedRouterConnector();
  assert.equal(assertSingleRouterConnector(connector), connector);
  assert.equal(controls.getOperationLog().length, 0);

  const prevNodeEnv = process.env.NODE_ENV;
  try {
    process.env.NODE_ENV = "production";
    assert.throws(
      () => createSimulatedRouterConnector(),
      /disabled in production/i,
    );
  } finally {
    process.env.NODE_ENV = prevNodeEnv;
  }
});

test("Phase B regression: unknown connector info never falsely reports managementConnectionStatus as connected", () => {
  const genericError = new HttpError(503, "connect ECONNREFUSED 10.89.0.10:8443");
  const classification = classifyRouterConnectivity({
    routerRecord: { _id: ROUTER_ID, enabled: true, vendor: "mikrotik" },
    configuredTargetMatches: true,
    connectorConfigured: true,
    gatewayRegistration: {
      routerId: ROUTER_ID,
      active: true,
      provisioningStatus: "provisioned",
      status: "connected",
    },
    connectionInfo: null,
    liveStatus: null,
    statusError: genericError,
  });

  assert.equal(classification.profileSaved, true);
  assert.equal(classification.tunnelStatus, "connected");
  assert.equal(classification.managementConnectionStatus, "unknown");
  assert.equal(classification.routerOsStatus, "disconnected");
  assert.equal(classification.manageable, false);
  assert.equal(classification.status, "offline");
  assert.equal(classification.simulated, false);
});

test("Phase B acceptance: full simulated lifecycle with 5-state separation, duplicate protection, failure honesty, and authorized retry", async () => {
  const h = createPhaseBHarness({ initiallyConnected: false });

  // 1. Save router profile while tunnel and management are both offline.
  const createRes = await request(h.app)
    .post("/api/admin/routers")
    .set("Origin", ORIGIN)
    .send({
      displayName: "Accra Phase B Lab hEX S",
      location: "Accra Lab",
      vendor: "mikrotik",
      managementMode: "private-network",
      managementAddress: "10.89.0.10",
      deviceModel: "RB760iGS",
      firmwareVersion: "7.25.2",
      hotspotSettings: {
        ssid: "XLINK-LAB-B",
        portalProfile: "default",
        packageMappings: [{ packageId: PACKAGE_ID, profileName: "xlink-daily-b" }],
      },
    });
  assert.equal(createRes.status, 201);

  // Tunnel connects alone — router MUST NOT be manageable.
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
  assert.equal(tunnelOnly.body.routers[0].profileSaved, true);
  assert.equal(tunnelOnly.body.routers[0].tunnelStatus, "connected");
  assert.equal(tunnelOnly.body.routers[0].managementConnectionStatus, "disconnected");
  assert.equal(tunnelOnly.body.routers[0].routerOsStatus, "unavailable");
  assert.equal(tunnelOnly.body.routers[0].manageable, false);
  assert.equal(tunnelOnly.body.routers[0].simulated, true);
  assert.equal(tunnelOnly.body.routers[0].status, "offline");

  // 2. Router management becomes available with RouterOS authentication failure -> still NOT manageable.
  h.controls.setManagementConnected(true);
  h.controls.setRouterOsFailureMode("auth");
  const authFail = await request(h.app).get("/api/admin/data/network");
  assert.equal(authFail.body.routers[0].managementConnectionStatus, "connected");
  assert.equal(authFail.body.routers[0].routerOsStatus, "authentication_failed");
  assert.equal(authFail.body.routers[0].manageable, false);

  // 3. RouterOS responds cleanly -> NOW manageable (explicitly flagged simulated=true).
  h.controls.setRouterOsFailureMode(null);
  const available = await request(h.app).get("/api/admin/data/network");
  assert.equal(available.body.routers[0].profileSaved, true);
  assert.equal(available.body.routers[0].tunnelStatus, "connected");
  assert.equal(available.body.routers[0].managementConnectionStatus, "connected");
  assert.equal(available.body.routers[0].routerOsStatus, "authenticated");
  assert.equal(available.body.routers[0].manageable, true);
  assert.equal(available.body.routers[0].simulated, true);
  assert.equal(available.body.routers[0].status, "online");

  // 4. Customer payment is confirmed and access is provisioned.
  const init1 = await request(h.app)
    .post("/api/payments/initialize")
    .send({
      packageId: PACKAGE_ID,
      phone: "0245551234",
      buyingForSomeoneElse: false,
      email: "phaseb@example.com",
    });
  assert.equal(init1.status, 201);
  const ref1 = init1.body.reference;

  const hook1 = createSignedWebhookBody(ref1);
  const webhook1 = await request(h.app)
    .post("/api/payments/webhook")
    .set("Content-Type", "application/json")
    .set("x-paystack-signature", hook1.signature)
    .send(hook1.body);
  assert.equal(webhook1.status, 200);
  assert.equal(webhook1.body.activated, true);

  const tx1 = h.transactions.get(ref1);
  assert.equal(tx1.activationStatus, "active");
  assert.equal(h.hotspotAccounts.length, 1);
  const firstExpiry = h.hotspotAccounts[0].expiresAt;
  const user1 = h.controls.getUser(tx1.accessUsername);
  assert.ok(user1);
  assert.equal(user1.profile, "xlink-daily-b");
  assert.equal(user1["limit-uptime"], "24h");
  assert.equal(user1.disabled, "false");

  // Verify operation log never leaks plaintext passwords.
  const loggedActivate = h.controls.getOperationLog().find((entry) => entry.operation === "activateHotspotUser");
  assert.ok(loggedActivate);
  assert.notEqual(loggedActivate.payload?.password, user1.password);

  // 5. Duplicate webhook notification does NOT duplicate accounts or extend expiry or re-write router.
  const activateCountBeforeDup = h.controls
    .getOperationLog()
    .filter((entry) => entry.operation === "activateHotspotUser").length;
  const dupHook1 = await request(h.app)
    .post("/api/payments/webhook")
    .set("Content-Type", "application/json")
    .set("x-paystack-signature", hook1.signature)
    .send(hook1.body);
  assert.equal(dupHook1.status, 200);
  assert.equal(h.hotspotAccounts.length, 1);
  assert.equal(h.hotspotAccounts[0].expiresAt.getTime(), firstExpiry.getTime());
  assert.equal(
    h.controls.getOperationLog().filter((entry) => entry.operation === "activateHotspotUser").length,
    activateCountBeforeDup,
  );

  // 6. Customer access expires and router disables the user + drops active session.
  h.controls.setActiveSessions([
    { ".id": "*B1", user: tx1.accessUsername, address: "10.5.50.33", "mac-address": "AA:BB:CC:DD:EE:11" },
  ]);
  h.hotspotAccounts[0].expiresAt = new Date(Date.now() - 1000);
  const expiryResult = await h.runExpiry(new Date());
  assert.deepEqual(expiryResult, { expired: 1, pendingRouterRetry: 0 });
  assert.equal(h.hotspotAccounts[0].accessStatus, "expired");
  assert.equal(h.controls.getUser(tx1.accessUsername).disabled, "true");
  assert.equal(h.controls.getActiveSessionsSnapshot().length, 0);

  // 7. Management connection becomes unavailable while WireGuard tunnel stays connected.
  h.controls.setManagementConnected(false);
  const offlineWhileTunnelUp = await request(h.app).get("/api/admin/data/network");
  assert.equal(offlineWhileTunnelUp.body.routers[0].tunnelStatus, "connected");
  assert.equal(offlineWhileTunnelUp.body.routers[0].managementConnectionStatus, "disconnected");
  assert.equal(offlineWhileTunnelUp.body.routers[0].manageable, false);
  assert.equal(offlineWhileTunnelUp.body.routers[0].status, "offline");

  // New checkout is refused while management connection is down.
  const initBlocked = await request(h.app)
    .post("/api/payments/initialize")
    .send({
      packageId: PACKAGE_ID,
      phone: "0245551234",
      buyingForSomeoneElse: false,
      email: "phaseb@example.com",
    });
  assert.equal(initBlocked.status, 503);

  // Already-paid webhook arriving while offline records failure honestly (never reports success).
  const ref2 = "XL-1700000000009-abcdef0123456789";
  h.transactions.set(ref2, {
    _id: "607f191e810c19729de86199",
    reference: ref2,
    providerReference: ref2,
    customerId: CUSTOMER_ID,
    routerId: ROUTER_ID,
    packageId: PACKAGE_ID,
    packageSnapshot: { name: "Daily Pass", durationSeconds: 86400 },
    amountPesewas: 700,
    compensationRatePercent: 0,
    recipientPhone: "+233245551234",
    status: "pending",
    activationStatus: "pending",
    smsStatus: "pending",
    activationAttempts: 0,
    errorCode: null,
  });
  const hook2 = createSignedWebhookBody(ref2);
  const webhook2 = await request(h.app)
    .post("/api/payments/webhook")
    .set("Content-Type", "application/json")
    .set("x-paystack-signature", hook2.signature)
    .send(hook2.body);
  assert.equal(webhook2.status, 200);
  assert.equal(webhook2.body.activated, false);
  const tx2 = h.transactions.get(ref2);
  assert.equal(tx2.activationStatus, "failed");
  assert.equal(tx2.errorCode, "activation_failed");
  assert.equal(h.hotspotAccounts.length, 2);
  assert.equal(h.hotspotAccounts[1].accessStatus, "failed");
  assert.equal(h.hotspotAccounts[1].expiresAt, null);
  assert.equal(h.controls.getUser(tx2.accessUsername), null);

  // Admin retry while offline fails with 502 and increments activationAttempts.
  const offlineRetry = await request(h.app)
    .post(`/api/admin/data/transactions/${tx2._id}/activation-retry`)
    .set("Origin", ORIGIN);
  assert.equal(offlineRetry.status, 502);
  assert.equal(tx2.activationStatus, "failed");
  assert.equal(tx2.activationAttempts, 2);
  assert.equal(h.hotspotAccounts[1].accessStatus, "failed");

  // 8. Connection returns; support role is rejected (403); owner retry succeeds once and stays idempotent.
  h.controls.setManagementConnected(true);
  h.asSupport();
  const unauthorizedRetry = await request(h.app)
    .post(`/api/admin/data/transactions/${tx2._id}/activation-retry`)
    .set("Origin", ORIGIN);
  assert.equal(unauthorizedRetry.status, 403);
  assert.equal(h.hotspotAccounts[1].accessStatus, "failed");

  h.asOwner();
  const authorizedRetry = await request(h.app)
    .post(`/api/admin/data/transactions/${tx2._id}/activation-retry`)
    .set("Origin", ORIGIN);
  assert.equal(authorizedRetry.status, 200);
  assert.equal(authorizedRetry.body.activationStatus, "active");
  assert.equal(h.hotspotAccounts.length, 2);
  assert.equal(h.hotspotAccounts[1].accessStatus, "active");
  assert.ok(h.controls.getUser(tx2.accessUsername));

  const retryExpiry = h.hotspotAccounts[1].expiresAt;
  const activatesAfterFirstRetry = h.controls
    .getOperationLog()
    .filter((entry) => entry.operation === "activateHotspotUser").length;

  const duplicateRetry = await request(h.app)
    .post(`/api/admin/data/transactions/${tx2._id}/activation-retry`)
    .set("Origin", ORIGIN);
  assert.equal(duplicateRetry.status, 200);
  assert.equal(duplicateRetry.body.alreadyActive, true);
  assert.equal(h.hotspotAccounts.length, 2);
  assert.equal(h.hotspotAccounts[1].expiresAt.getTime(), retryExpiry.getTime());
  assert.equal(
    h.controls.getOperationLog().filter((entry) => entry.operation === "activateHotspotUser").length,
    activatesAfterFirstRetry,
  );

  // Wrong-router guards reject activate, disconnect, and disconnectSession.
  await assert.rejects(
    () => h.accessProvisioning.activate(
      { routerId: OTHER_ROUTER_ID, packageId: PACKAGE_ID, packageSnapshot: { durationSeconds: 3600 } },
      { username: "WRONGRTR", password: "secret" },
    ),
    /not bound/i,
  );
  await assert.rejects(
    () => h.accessProvisioning.disconnect("WRONGRTR", { routerId: OTHER_ROUTER_ID }),
    /not bound/i,
  );
  await assert.rejects(
    () => h.accessProvisioning.disconnectSession("WRONGRTR", { routerId: OTHER_ROUTER_ID }),
    /not bound/i,
  );
});

test("Phase B fallback compatibility: existing remote outbound connector works through createSingleRouterManager", async () => {
  const { connector: simulatedHardware } = createSimulatedRouterConnector({
    identity: "XLINK-FALLBACK-HEX",
    boardName: "RB760iGS",
    routerOsVersion: "7.25.2",
  });
  const commandRepo = createMemoryRouterCommandRepository();
  const remoteService = createRemoteMikroTikService({
    siteId: SITE_ID,
    sharedSecret: CONNECTOR_SECRET,
    repository: commandRepo,
    timeoutMs: 1200,
    pollIntervalMs: 15,
  });

  const routerRecord = {
    _id: ROUTER_ID,
    enabled: true,
    vendor: "mikrotik",
    hotspotSettings: {
      portalProfile: "fallback-profile",
      packageMappings: [],
    },
  };
  const manager = createSingleRouterManager({
    connector: remoteService,
    routerId: ROUTER_ID,
    mode: "remote",
    resolveRouter: async (id) => (String(id) === ROUTER_ID ? routerRecord : null),
  });

  const app = express();
  app.use(express.json());
  app.use(
    "/api/connector",
    createRouterConnectorRouter({
      siteId: SITE_ID,
      sharedSecret: CONNECTOR_SECRET,
      repository: commandRepo,
      nonceRepository: commandRepo,
    }),
  );
  app.use(errorHandler);

  const agent = createOnsiteRouterAgent({
    backendUrl: "https://api.xlink.test",
    siteId: SITE_ID,
    sharedSecret: CONNECTOR_SECRET,
    mikroTikService: simulatedHardware,
    fetchImpl: async (url, options = {}) => {
      const parsed = new URL(url);
      const req = request(app).post(parsed.pathname);
      for (const [key, value] of Object.entries(options.headers ?? {})) req.set(key, value);
      const res = await req.send(options.body);
      return new Response(res.status === 204 ? null : JSON.stringify(res.body), {
        status: res.status,
        headers: { "Content-Type": "application/json" },
      });
    },
    sleepImpl: (ms) => new Promise((resolve) => setTimeout(resolve, Math.min(ms, 20))),
    logger: { warn() {} },
  });

  const runPromise = agent.run().catch(() => {});
  try {
    await new Promise((resolve) => setTimeout(resolve, 60));
    assert.equal(manager.getTransportMode(), "remote");
    assert.equal(manager.isSimulated(), false);
    const status = await manager.status();
    assert.equal(status.connected, true);
    assert.equal(status.identity, "XLINK-FALLBACK-HEX");

    const activation = await manager.activate(
      { routerId: ROUTER_ID, packageId: PACKAGE_ID, packageSnapshot: { durationSeconds: 7200 } },
      { username: "FALLBACK01", password: "pw-fallback-01" },
    );
    assert.equal(activation.active, true);

    const disabled = await manager.disconnect("FALLBACK01", { routerId: ROUTER_ID });
    assert.equal(disabled.disabled, true);
  } finally {
    agent.stop();
    await runPromise;
  }
});
