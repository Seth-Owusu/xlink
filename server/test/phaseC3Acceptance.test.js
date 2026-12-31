import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { test } from "node:test";
import express from "express";
import session from "express-session";
import request from "supertest";
import { createAdminRouter } from "../admin.js";
import { createAdminDataRouter } from "../adminData.js";
import { createApp } from "../app.js";
import { errorHandler } from "../errors.js";
import { runAccountExpiry } from "../expiryService.js";
import {
  createGatewayManagementProxy,
  createGatewayProxyRouterConnector,
  createSimulatedGatewayProxyConnector,
} from "../gatewayManagementProxy.js";
import { createMikroTikService } from "../mikrotikService.js";
import { createPaymentRouter } from "../payments.js";
import {
  createMemoryRouterCommandRepository,
  createOnsiteRouterAgent,
  createRemoteMikroTikService,
  createRouterConnectorRouter,
} from "../remoteRouter.js";
import { createSingleRouterManager } from "../routerManagement.js";
import { createSimulatedRouterConnector } from "../simulatedRouterConnector.js";

const ORIGIN = "http://localhost:5173";
const OWNER_ID = "507f1f77bcf86cd799439001";
const SUPPORT_ID = "507f1f77bcf86cd799439002";
const CUSTOMER_ID = "507f1f77bcf86cd799439011";
const ROUTER_ID = "607f1f77bcf86cd799439012";
const OTHER_ROUTER_ID = "607f1f77bcf86cd799439099";
const PACKAGE_ID = "607f1f77bcf86cd799439013";
const ROUTER_IDENTITY = "11111111-2222-4333-8444-555555555555";
const OTHER_IDENTITY = "99999999-2222-4333-8444-555555555555";
const TUNNEL_ADDRESS = "10.89.0.10";
const GATEWAY_ID = "gw-vps-c3-01";
const SITE_ID = "site-c3-fallback-01";
const CONNECTOR_SECRET = "c3-connector-shared-secret-32-chars-min";
const PAYSTACK_SECRET = "c3-test-paystack-secret-key";
const ENCRYPTION_KEY = "c3-test-credential-encryption-key-32";
const SESSION_SECRET = "c3-session-secret-that-is-long-enough-32";

function createDeterministicClock(startIso = "2026-12-23T12:00:00.000Z") {
  let currentMs = new Date(startIso).getTime();
  return {
    now: () => new Date(currentMs),
    advanceMs(ms) {
      currentMs += ms;
      return new Date(currentMs);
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
            authorization_url: "https://checkout.paystack.com/c3-sim",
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

function createC3Harness({
  initialScenario = "gateway_unavailable",
  timeoutMs = 150,
  startIso = "2026-12-23T12:00:00.000Z",
} = {}) {
  const clock = createDeterministicClock(startIso);
  let activeAdminId = OWNER_ID;
  let activeRole = "owner";
  let opSeq = 0;

  const routers = [];
  const gatewayRegistrations = new Map();
  const transactions = new Map();
  const hotspotAccounts = [];
  const auditLogs = [];
  const smsMessages = [];
  const loggerEntries = [];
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

  const { connector: simProxyConnector, controls } = createSimulatedGatewayProxyConnector({
    identity: "XLINK-C3-HEX",
    managementAddress: TUNNEL_ADDRESS,
    boardName: "RB760iGS",
    routerOsVersion: "7.25.2",
    initialScenario,
    now: clock.now,
  });

  const logger = {
    info: (entry) => loggerEntries.push(entry),
    warn: (entry) => loggerEntries.push(entry),
  };

  let activeProxy = createGatewayManagementProxy({
    connector: simProxyConnector,
    routerId: ROUTER_ID,
    routerIdentity: ROUTER_IDENTITY,
    tunnelAddress: TUNNEL_ADDRESS,
    gatewayId: GATEWAY_ID,
    timeoutMs,
    now: clock.now,
    logger,
  });

  function buildManager(proxyInstance) {
    const adapter = createGatewayProxyRouterConnector({
      proxy: proxyInstance,
      routerId: ROUTER_ID,
      routerIdentity: ROUTER_IDENTITY,
      tunnelAddress: TUNNEL_ADDRESS,
      gatewayId: GATEWAY_ID,
      generateOperationId: () => `c3-op-${++opSeq}`,
    });
    return createSingleRouterManager({
      connector: adapter,
      routerId: ROUTER_ID,
      mode: "vps-proxy",
      resolveRouter: async (id) =>
        routers.find(
          (router) =>
            String(router._id) === String(id) &&
            router.enabled !== false &&
            router.vendor === "mikrotik",
        ) ?? null,
    });
  }

  let currentManager = buildManager(activeProxy);
  const accessProvisioning = new Proxy(
    {},
    {
      get(_target, prop) {
        const value = currentManager[prop];
        return typeof value === "function" ? value.bind(currentManager) : value;
      },
      has(_target, prop) {
        return prop in currentManager;
      },
    },
  );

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
        _id: `707f191e810c19729de862${String(hotspotAccounts.length + 1).padStart(2, "0")}`,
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
            _id: `607f191e810c19729de862${String(transactions.size + 1).padStart(2, "0")}`,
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
      smsSender: {
        async send(payload) {
          smsMessages.push(payload);
          return { sent: true };
        },
      },
      paystackSecretKey: PAYSTACK_SECRET,
      credentialEncryptionKey: ENCRYPTION_KEY,
      callbackUrl: "https://portal.example/payment/return",
      fetchImpl: createPaystackFetch(),
    }),
  );
  app.use(
    session({
      secret: SESSION_SECRET,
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
        getNow: clock.now,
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
        getNow: clock.now,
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
    clock,
    routers,
    gatewayRegistrations,
    transactions,
    hotspotAccounts,
    auditLogs,
    smsMessages,
    loggerEntries,
    controls,
    getProxy: () => activeProxy,
    getManager: () => currentManager,
    restartProxy() {
      // Simulate a fresh VPS management proxy process with empty in-memory op history
      // connected to the same underlying router state.
      activeProxy = createGatewayManagementProxy({
        connector: simProxyConnector,
        routerId: ROUTER_ID,
        routerIdentity: ROUTER_IDENTITY,
        tunnelAddress: TUNNEL_ADDRESS,
        gatewayId: GATEWAY_ID,
        timeoutMs,
        now: clock.now,
        logger,
      });
      currentManager = buildManager(activeProxy);
      return activeProxy;
    },
    asOwner() {
      activeAdminId = OWNER_ID;
      activeRole = "owner";
    },
    asSupport() {
      activeAdminId = SUPPORT_ID;
      activeRole = "support";
    },
    runExpiry: (now = clock.now()) =>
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

async function registerLabRouter(h) {
  const res = await request(h.app)
    .post("/api/admin/routers")
    .set("Origin", ORIGIN)
    .send({
      displayName: "Accra C3 Lab hEX S",
      location: "Accra Lab",
      vendor: "mikrotik",
      managementMode: "private-network",
      managementAddress: TUNNEL_ADDRESS,
      deviceModel: "RB760iGS",
      firmwareVersion: "7.25.2",
      hotspotSettings: {
        ssid: "XLINK-C3",
        portalProfile: "default",
        packageMappings: [{ packageId: PACKAGE_ID, profileName: "xlink-daily-c3" }],
      },
    });
  assert.equal(res.status, 201);
  return res;
}

function connectTunnel(h) {
  h.gatewayRegistrations.set(ROUTER_ID, {
    routerId: ROUTER_ID,
    routerIdentity: ROUTER_IDENTITY,
    gatewayId: GATEWAY_ID,
    tunnelAddress: TUNNEL_ADDRESS,
    active: true,
    provisioningStatus: "provisioned",
    status: "connected",
    lastHandshakeAt: h.clock.now().toISOString(),
  });
}

test("C3 integration: full lifecycle via createSingleRouterManager + simulated VPS proxy", async () => {
  const h = createC3Harness({ initialScenario: "gateway_unavailable" });

  // 1. Router profile registration
  await registerLabRouter(h);
  const initialNet = await request(h.app).get("/api/admin/data/network");
  assert.equal(initialNet.status, 200);
  assert.equal(initialNet.body.routers[0].profileSaved, true);
  assert.equal(initialNet.body.routers[0].tunnelStatus, "not_configured");
  assert.equal(initialNet.body.routers[0].managementConnectionStatus, "disconnected");
  assert.equal(initialNet.body.routers[0].manageable, false);
  assert.equal(initialNet.body.routers[0].simulated, true);

  // 2. Tunnel connects alone -> MUST remain unmanageable
  connectTunnel(h);
  const tunnelOnly = await request(h.app).get("/api/admin/data/network");
  assert.equal(tunnelOnly.body.routers[0].tunnelStatus, "connected");
  assert.equal(tunnelOnly.body.routers[0].managementConnectionStatus, "disconnected");
  assert.equal(tunnelOnly.body.routers[0].routerOsStatus, "unavailable");
  assert.equal(tunnelOnly.body.routers[0].manageable, false);

  // 3. Management proxy becomes available -> router is manageable (simulated=true)
  h.controls.setScenario("success");
  const online = await request(h.app).get("/api/admin/data/network");
  assert.equal(online.body.routers[0].managementConnectionStatus, "connected");
  assert.equal(online.body.routers[0].routerOsStatus, "authenticated");
  assert.equal(online.body.routers[0].manageable, true);
  assert.equal(online.body.routers[0].simulated, true);
  assert.equal(online.body.routers[0].status, "online");

  // 4. Payment initialization
  const initRes = await request(h.app)
    .post("/api/payments/initialize")
    .send({
      packageId: PACKAGE_ID,
      phone: "0245559001",
      buyingForSomeoneElse: false,
      email: "c3@example.com",
    });
  assert.equal(initRes.status, 201);
  const ref = initRes.body.reference;

  // 5. Successful simulated payment webhook -> hotspot user + account created
  const hook = createSignedWebhookBody(ref);
  const webhookRes = await request(h.app)
    .post("/api/payments/webhook")
    .set("Content-Type", "application/json")
    .set("x-paystack-signature", hook.signature)
    .send(hook.body);
  assert.equal(webhookRes.status, 200);
  assert.equal(webhookRes.body.activated, true);

  const tx = h.transactions.get(ref);
  assert.equal(tx.activationStatus, "active");
  assert.equal(h.hotspotAccounts.length, 1);
  assert.equal(String(h.hotspotAccounts[0].routerId), ROUTER_ID);
  assert.equal(String(h.hotspotAccounts[0].transactionId), String(tx._id));
  assert.equal(h.hotspotAccounts[0].accessStatus, "active");
  const firstExpiryMs = h.hotspotAccounts[0].expiresAt.getTime();
  const routerUser = h.controls.getUser(tx.accessUsername);
  assert.ok(routerUser);
  assert.equal(routerUser.profile, "xlink-daily-c3");
  assert.equal(routerUser["limit-uptime"], "24h");
  assert.equal(routerUser.disabled, "false");

  // 6. Proxy operation log agrees with billing and never leaks customer password
  const activateLog = h.getProxy().getOperationLog().find((entry) => entry.operation === "activateHotspotUser");
  assert.ok(activateLog);
  assert.equal(activateLog.ok, true);
  assert.equal(activateLog.status, "succeeded");
  assert.equal(activateLog.payload.password, "[REDACTED]");
  assert.ok(!JSON.stringify(h.loggerEntries).includes(routerUser.password));

  // 7. Duplicate payment webhook does NOT duplicate account, extend expiry, or re-run activate
  const callsBeforeDup = h.controls.getExecuteCount();
  const dupRes = await request(h.app)
    .post("/api/payments/webhook")
    .set("Content-Type", "application/json")
    .set("x-paystack-signature", hook.signature)
    .send(hook.body);
  assert.equal(dupRes.status, 200);
  assert.equal(h.hotspotAccounts.length, 1);
  assert.equal(h.hotspotAccounts[0].expiresAt.getTime(), firstExpiryMs);
  assert.equal(h.controls.getExecuteCount(), callsBeforeDup);

  // 8. User session disconnection (keeps user enabled until disabled/expired)
  h.controls.setActiveSessions([
    { ".id": "*C3A", user: tx.accessUsername, address: "10.5.50.12", "mac-address": "AA:BB:CC:DD:EE:01" },
  ]);
  const discRes = await h.getManager().disconnectSession(tx.accessUsername, { routerId: ROUTER_ID });
  assert.equal(discRes.disconnected, 1);
  assert.equal(h.controls.getUser(tx.accessUsername).disabled, "false");

  // 9. Account expiry via deterministic clock
  h.controls.setActiveSessions([
    { ".id": "*C3B", user: tx.accessUsername, address: "10.5.50.12", "mac-address": "AA:BB:CC:DD:EE:01" },
  ]);
  const expiredNow = new Date(firstExpiryMs + 1000);
  const expiryResult = await h.runExpiry(expiredNow);
  assert.deepEqual(expiryResult, { expired: 1, pendingRouterRetry: 0 });
  assert.equal(h.hotspotAccounts[0].accessStatus, "expired");
  assert.equal(h.controls.getUser(tx.accessUsername).disabled, "true");
  assert.ok(h.auditLogs.some((entry) => entry.action === "hotspot.expired"));
});

test("C3 failure matrix: honest dashboard states across all injected failures and recovery", async () => {
  const h = createC3Harness({ initialScenario: "success", timeoutMs: 40 });
  await registerLabRouter(h);
  connectTunnel(h);

  const expectations = [
    { scenario: "gateway_unavailable", mgmt: "disconnected", ros: "unavailable" },
    { scenario: "router_unavailable", mgmt: "connected", ros: "disconnected" },
    { scenario: "authentication_failed", mgmt: "connected", ros: "authentication_failed" },
    { scenario: "certificate_error", mgmt: "connected", ros: "certificate_error" },
    { scenario: "timeout", mgmt: "connected", ros: "timeout" },
    { scenario: "invalid_response", mgmt: "connected", ros: "disconnected" },
  ];

  for (const exp of expectations) {
    h.controls.setScenario(exp.scenario);
    const res = await request(h.app).get("/api/admin/data/network");
    assert.equal(res.status, 200);
    const router = res.body.routers[0];
    assert.equal(router.tunnelStatus, "connected", `scenario ${exp.scenario}: tunnelStatus`);
    assert.equal(router.managementConnectionStatus, exp.mgmt, `scenario ${exp.scenario}: mgmt`);
    assert.equal(router.routerOsStatus, exp.ros, `scenario ${exp.scenario}: routerOsStatus`);
    assert.equal(router.manageable, false, `scenario ${exp.scenario}: manageable must be false`);
    assert.equal(router.status, "offline", `scenario ${exp.scenario}: status must be offline`);
    assert.equal(router.simulated, true, `scenario ${exp.scenario}: simulated must be true`);
  }

  // Checkout refused while gateway is unavailable
  h.controls.setScenario("gateway_unavailable");
  const blockedCheckout = await request(h.app)
    .post("/api/payments/initialize")
    .send({
      packageId: PACKAGE_ID,
      phone: "0245559002",
      buyingForSomeoneElse: false,
      email: "c3-fail@example.com",
    });
  assert.equal(blockedCheckout.status, 503);

  // Paid webhook arriving while router is unavailable records failure honestly
  const ref = "XL-1700000000101-abcdef0123456789";
  h.transactions.set(ref, {
    _id: "607f191e810c19729de86250",
    reference: ref,
    providerReference: ref,
    customerId: CUSTOMER_ID,
    routerId: ROUTER_ID,
    packageId: PACKAGE_ID,
    packageSnapshot: { name: "Daily Pass", durationSeconds: 86400 },
    amountPesewas: 700,
    compensationRatePercent: 0,
    recipientPhone: "+233245559002",
    status: "pending",
    activationStatus: "pending",
    smsStatus: "pending",
    activationAttempts: 0,
    errorCode: null,
  });
  h.controls.setScenario("router_unavailable");
  const hook = createSignedWebhookBody(ref);
  const webhookFail = await request(h.app)
    .post("/api/payments/webhook")
    .set("Content-Type", "application/json")
    .set("x-paystack-signature", hook.signature)
    .send(hook.body);
  assert.equal(webhookFail.status, 200);
  assert.equal(webhookFail.body.activated, false);
  const tx = h.transactions.get(ref);
  assert.equal(tx.activationStatus, "failed");
  assert.equal(h.hotspotAccounts.length, 1);
  assert.equal(h.hotspotAccounts[0].accessStatus, "failed");
  assert.equal(h.hotspotAccounts[0].expiresAt, null);
  assert.equal(h.controls.getUser(tx.accessUsername), null);

  // Admin retry while auth fails -> returns 502, remains failed
  h.controls.setScenario("authentication_failed");
  const authRetry = await request(h.app)
    .post(`/api/admin/data/transactions/${tx._id}/activation-retry`)
    .set("Origin", ORIGIN);
  assert.equal(authRetry.status, 502);
  assert.equal(tx.activationStatus, "failed");
  assert.equal(h.hotspotAccounts[0].accessStatus, "failed");

  // Recovery -> owner retry succeeds once without duplicating accounts
  h.controls.setScenario("success");
  const recovered = await request(h.app)
    .post(`/api/admin/data/transactions/${tx._id}/activation-retry`)
    .set("Origin", ORIGIN);
  assert.equal(recovered.status, 200);
  assert.equal(recovered.body.activationStatus, "active");
  assert.equal(h.hotspotAccounts.length, 1);
  assert.equal(h.hotspotAccounts[0].accessStatus, "active");
  assert.ok(h.controls.getUser(tx.accessUsername));

  const savedExpiry = h.hotspotAccounts[0].expiresAt.getTime();
  const callsAfterRecovery = h.controls.getExecuteCount();
  const dupRetry = await request(h.app)
    .post(`/api/admin/data/transactions/${tx._id}/activation-retry`)
    .set("Origin", ORIGIN);
  assert.equal(dupRetry.status, 200);
  assert.equal(dupRetry.body.alreadyActive, true);
  assert.equal(h.hotspotAccounts.length, 1);
  assert.equal(h.hotspotAccounts[0].expiresAt.getTime(), savedExpiry);
  assert.equal(h.controls.getExecuteCount(), callsAfterRecovery);
});

test("C3 timeout uncertainty, proxy restart, and expiry retry safety", async () => {
  const h = createC3Harness({ initialScenario: "success", timeoutMs: 40 });
  await registerLabRouter(h);
  connectTunnel(h);

  // 1. Proxy-level timeout leaves non-idempotent command uncertain and blocks blind retry
  h.controls.setScenario("timeout");
  const timeoutRes = await h.getProxy().handleRequest({
    operationId: "c3-timeout-op-1",
    routerId: ROUTER_ID,
    operation: "activateHotspotUser",
    payload: { username: "C3TIMEOUT1", password: "pw-timeout-01", profile: "default" },
  });
  assert.equal(timeoutRes.ok, false);
  assert.equal(timeoutRes.status, "timed_out");
  assert.equal(timeoutRes.uncertain, true);
  assert.equal(timeoutRes.retriable, false);

  h.controls.setScenario("success");
  const blindRetry = await h.getProxy().handleRequest({
    operationId: "c3-timeout-op-2",
    routerId: ROUTER_ID,
    operation: "activateHotspotUser",
    payload: { username: "C3TIMEOUT1", password: "pw-timeout-01", profile: "default" },
    retry: { isRetry: true, previousOperationId: "c3-timeout-op-1" },
  });
  assert.equal(blindRetry.ok, false);
  assert.equal(blindRetry.errorCode, "unsafe_retry_blocked");

  // 2. Activate a real billing transaction, then restart proxy (clears in-memory op history)
  const initRes = await request(h.app)
    .post("/api/payments/initialize")
    .send({
      packageId: PACKAGE_ID,
      phone: "0245559003",
      buyingForSomeoneElse: false,
      email: "c3-restart@example.com",
    });
  assert.equal(initRes.status, 201);
  const ref = initRes.body.reference;
  const hook = createSignedWebhookBody(ref);
  const paidRes = await request(h.app)
    .post("/api/payments/webhook")
    .set("Content-Type", "application/json")
    .set("x-paystack-signature", hook.signature)
    .send(hook.body);
  assert.equal(paidRes.status, 200);
  assert.equal(paidRes.body.activated, true);

  const tx = h.transactions.get(ref);
  const expiryBeforeRestart = h.hotspotAccounts[0].expiresAt.getTime();
  const restartedProxy = h.restartProxy();
  assert.equal(restartedProxy.getOperationLog().length, 0);

  // Duplicate webhook & retry after proxy restart remain idempotent at billing layer
  const callsAfterRestart = h.controls.getExecuteCount();
  const dupAfterRestart = await request(h.app)
    .post("/api/payments/webhook")
    .set("Content-Type", "application/json")
    .set("x-paystack-signature", hook.signature)
    .send(hook.body);
  assert.equal(dupAfterRestart.status, 200);
  const retryAfterRestart = await request(h.app)
    .post(`/api/admin/data/transactions/${tx._id}/activation-retry`)
    .set("Origin", ORIGIN);
  assert.equal(retryAfterRestart.status, 200);
  assert.equal(retryAfterRestart.body.alreadyActive, true);
  assert.equal(h.hotspotAccounts.length, 1);
  assert.equal(h.hotspotAccounts[0].expiresAt.getTime(), expiryBeforeRestart);
  assert.equal(h.controls.getExecuteCount(), callsAfterRestart);

  // 3. Expiry during temporary router outage keeps account pending, then succeeds after recovery
  const dueAt = new Date(expiryBeforeRestart + 5000);
  h.controls.setScenario("router_unavailable");
  const failedExpiry = await h.runExpiry(dueAt);
  assert.deepEqual(failedExpiry, { expired: 0, pendingRouterRetry: 1 });
  assert.equal(h.hotspotAccounts[0].accessStatus, "active");

  h.controls.setScenario("success");
  const recoveredExpiry = await h.runExpiry(dueAt);
  assert.deepEqual(recoveredExpiry, { expired: 1, pendingRouterRetry: 0 });
  assert.equal(h.hotspotAccounts[0].accessStatus, "expired");
  assert.equal(h.controls.getUser(tx.accessUsername).disabled, "true");
});

test("C3 isolation, authorization, and production safety guards", async () => {
  const h = createC3Harness({ initialScenario: "success" });
  await registerLabRouter(h);
  connectTunnel(h);

  const callsBefore = h.controls.getExecuteCount();

  // Wrong routerId / routerIdentity / tunnelAddress / gatewayId
  for (const badReq of [
    { operationId: "iso-1", routerId: OTHER_ROUTER_ID, operation: "getRouterStatus" },
    { operationId: "iso-2", routerId: ROUTER_ID, routerIdentity: OTHER_IDENTITY, operation: "getRouterStatus" },
    { operationId: "iso-3", routerId: ROUTER_ID, tunnelAddress: "10.89.0.55", operation: "getRouterStatus" },
    { operationId: "iso-4", routerId: ROUTER_ID, gatewayId: "gw-wrong", operation: "getRouterStatus" },
    { routerId: ROUTER_ID, operation: "getRouterStatus" }, // missing operationId
    { operationId: "iso-5", routerId: ROUTER_ID, operation: "systemReboot" }, // invalid command
    { operationId: "iso-6", routerId: ROUTER_ID, operation: "createHotspotUser", payload: { username: "BAD USER" } },
  ]) {
    const res = await h.getProxy().handleRequest(badReq);
    assert.equal(res.ok, false);
    assert.equal(res.status, "rejected");
  }
  assert.equal(h.controls.getExecuteCount(), callsBefore);

  // Duplicate operationId does not re-execute
  const first = await h.getProxy().handleRequest({
    operationId: "iso-dup-1",
    routerId: ROUTER_ID,
    operation: "getRouterStatus",
  });
  const second = await h.getProxy().handleRequest({
    operationId: "iso-dup-1",
    routerId: ROUTER_ID,
    operation: "getRouterStatus",
  });
  assert.equal(first.ok, true);
  assert.equal(second.ok, false);
  assert.equal(second.duplicate, true);
  assert.equal(h.controls.getExecuteCount(), callsBefore + 1);

  // Cross-router attempts through createSingleRouterManager
  await assert.rejects(
    () => h.getManager().activate(
      { routerId: OTHER_ROUTER_ID, packageId: PACKAGE_ID, packageSnapshot: { durationSeconds: 3600 } },
      { username: "CROSSRTR", password: "pw-cross-router" },
    ),
    /not bound/i,
  );
  await assert.rejects(
    () => h.getManager().disconnect("CROSSRTR", { routerId: OTHER_ROUTER_ID }),
    /not bound/i,
  );
  await assert.rejects(
    () => h.getManager().disconnectSession("CROSSRTR", { routerId: OTHER_ROUTER_ID }),
    /not bound/i,
  );

  // Unauthorized admin role (support) blocked on activation retry
  const txId = "607f191e810c19729de86299";
  h.transactions.set("XL-1700000000999-abcdef0123456789", {
    _id: txId,
    reference: "XL-1700000000999-abcdef0123456789",
    status: "success",
    activationStatus: "failed",
  });
  h.asSupport();
  const supportRetry = await request(h.app)
    .post(`/api/admin/data/transactions/${txId}/activation-retry`)
    .set("Origin", ORIGIN);
  assert.equal(supportRetry.status, 403);
  assert.equal(h.controls.getExecuteCount(), callsBefore + 1);

  // Production-mode guards block simulated & proxy activation
  const { connector: devSimConnector } = createSimulatedGatewayProxyConnector();
  const prevNodeEnv = process.env.NODE_ENV;
  try {
    process.env.NODE_ENV = "production";
    assert.throws(() => createSimulatedGatewayProxyConnector(), /disabled in production/i);
    assert.throws(() => createSimulatedRouterConnector(), /disabled in production/i);
    assert.throws(
      () => createGatewayManagementProxy({ connector: devSimConnector, routerId: ROUTER_ID }),
      /disabled in production/i,
    );
    assert.throws(
      () =>
        createGatewayManagementProxy({
          connector: devSimConnector,
          routerId: ROUTER_ID,
          allowInProduction: true,
        }),
      /simulated proxy connectors cannot run in production/i,
    );
    assert.throws(
      () =>
        createSingleRouterManager({
          connector: {
            isConfigured: () => true,
            isReady: async () => true,
            getRouterStatus: async () => ({ connected: true }),
            getActiveHotspotUsers: async () => [],
            getInterfaceTraffic: async () => [],
            detectNetworkConfiguration: async () => ({ connected: true }),
            activateHotspotUser: async () => ({ active: true }),
            disableHotspotUser: async () => ({ disabled: true }),
            disconnectHotspotUser: async () => ({ disconnected: 0 }),
          },
          routerId: ROUTER_ID,
          mode: "vps-proxy",
          resolveRouter: async () => null,
        }),
      /not enabled in production/i,
    );
  } finally {
    process.env.NODE_ENV = prevNodeEnv;
  }
});

test("C3 regression: remote, direct, and simulated connectors work and no public simulator endpoint is exposed", async () => {
  const routerRecord = {
    _id: ROUTER_ID,
    enabled: true,
    vendor: "mikrotik",
    hotspotSettings: {
      portalProfile: "reg-default",
      packageMappings: [],
    },
  };
  const resolveRouter = async (id) => (String(id) === ROUTER_ID ? routerRecord : null);

  // 1. Existing direct connector (with mocked fetchImpl — zero live network I/O)
  const directUsers = new Map();
  const directService = createMikroTikService({
    host: "192.168.10.1",
    port: "8443",
    username: "xlink-agent",
    password: "mock-direct-password",
    useTls: false,
    fetchImpl: async (url, options = {}) => {
      const parsed = new URL(url);
      const method = options.method ?? "GET";
      if (parsed.pathname === "/rest/system/resource") {
        return new Response(JSON.stringify({ version: "7.25.2", "board-name": "RB760iGS", uptime: "1d" }), { status: 200 });
      }
      if (parsed.pathname === "/rest/system/identity") {
        return new Response(JSON.stringify({ name: "DIRECT-HEX" }), { status: 200 });
      }
      if (parsed.pathname === "/rest/interface") {
        return new Response(JSON.stringify([{ name: "lte1", running: "true", disabled: "false" }]), { status: 200 });
      }
      if (parsed.pathname === "/rest/ip/hotspot") {
        return new Response(JSON.stringify([{ name: "hotspot1", disabled: "false" }]), { status: 200 });
      }
      if (parsed.pathname === "/rest/ip/hotspot/active") {
        return new Response(JSON.stringify([]), { status: 200 });
      }
      if (parsed.pathname === "/rest/ip/hotspot/user" && method === "GET") {
        return new Response(JSON.stringify([...directUsers.values()]), { status: 200 });
      }
      if (parsed.pathname === "/rest/ip/hotspot/user" && method === "PUT") {
        const body = JSON.parse(options.body);
        const rec = { ".id": "*1", ...body, disabled: "false" };
        directUsers.set(body.name, rec);
        return new Response(JSON.stringify(rec), { status: 201 });
      }
      if (parsed.pathname.startsWith("/rest/ip/hotspot/user/") && method === "PATCH") {
        const body = JSON.parse(options.body);
        const target = [...directUsers.values()].find((item) => item[".id"] === "*1");
        if (target) Object.assign(target, body);
        return new Response(JSON.stringify(target ?? {}), { status: 200 });
      }
      return new Response(JSON.stringify({}), { status: 200 });
    },
  });
  const directManager = createSingleRouterManager({
    connector: directService,
    routerId: ROUTER_ID,
    mode: "direct",
    resolveRouter,
  });
  assert.equal(directManager.getTransportMode(), "direct");
  assert.equal(directManager.isSimulated(), false);
  const directStatus = await directManager.status();
  assert.equal(directStatus.connected, true);
  assert.equal(directStatus.identity, "DIRECT-HEX");
  const directAct = await directManager.activate(
    { routerId: ROUTER_ID, packageId: PACKAGE_ID, packageSnapshot: { durationSeconds: 3600 } },
    { username: "DIRECT01", password: "pw-direct-01" },
  );
  assert.equal(directAct.active, true);
  const directDisc = await directManager.disconnect("DIRECT01", { routerId: ROUTER_ID });
  assert.equal(directDisc.disabled, true);

  // 2. Existing simulatedRouterConnector compatibility
  const { connector: phaseBConn } = createSimulatedRouterConnector();
  const phaseBManager = createSingleRouterManager({
    connector: phaseBConn,
    routerId: ROUTER_ID,
    mode: "simulated",
    resolveRouter,
  });
  assert.equal(phaseBManager.getTransportMode(), "simulated");
  assert.equal(phaseBManager.isSimulated(), true);
  assert.equal((await phaseBManager.status()).connected, true);

  // 3. Existing remote/on-site connector compatibility (with clean stop/teardown)
  const commandRepo = createMemoryRouterCommandRepository();
  const remoteService = createRemoteMikroTikService({
    siteId: SITE_ID,
    sharedSecret: CONNECTOR_SECRET,
    repository: commandRepo,
    timeoutMs: 1000,
    pollIntervalMs: 15,
  });
  const remoteManager = createSingleRouterManager({
    connector: remoteService,
    routerId: ROUTER_ID,
    mode: "remote",
    resolveRouter,
  });
  const connectorApp = express();
  connectorApp.use(express.json());
  connectorApp.use(
    "/api/connector",
    createRouterConnectorRouter({
      siteId: SITE_ID,
      sharedSecret: CONNECTOR_SECRET,
      repository: commandRepo,
      nonceRepository: commandRepo,
    }),
  );
  connectorApp.use(errorHandler);
  const agent = createOnsiteRouterAgent({
    backendUrl: "https://api.xlink.test",
    siteId: SITE_ID,
    sharedSecret: CONNECTOR_SECRET,
    mikroTikService: phaseBConn,
    fetchImpl: async (url, options = {}) => {
      const parsed = new URL(url);
      const req = request(connectorApp).post(parsed.pathname);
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
  const agentTask = agent.run().catch(() => {});
  try {
    await new Promise((resolve) => setTimeout(resolve, 60));
    assert.equal(remoteManager.getTransportMode(), "remote");
    assert.equal(remoteManager.isSimulated(), false);
    const remoteStatus = await remoteManager.status();
    assert.equal(remoteStatus.connected, true);
  } finally {
    agent.stop();
    await agentTask;
  }

  // 4. createApp() retains existing routes and exposes NO public simulator endpoint
  const publicApp = createApp({
    sessionSecret: SESSION_SECRET,
    allowMissingSessionStore: true,
    isDatabaseReady: () => true,
    packageRepository: { listEnabled: async () => [] },
    publicSettingsRepository: async () => ({ portalName: "XLINK" }),
    userRepository: {
      findActiveById: async () => null,
      findByEmail: async () => null,
    },
  });
  assert.equal((await request(publicApp).get("/api/health")).status, 200);
  assert.equal((await request(publicApp).get("/api/packages")).status, 200);
  assert.equal((await request(publicApp).get("/api/public/runtime")).body.localSimulation, false);
  assert.equal((await request(publicApp).get("/api/admin/simulation/status")).status, 404);
  assert.equal((await request(publicApp).get("/api/simulator")).status, 404);
  assert.equal((await request(publicApp).get("/api/vps-proxy")).status, 404);
  assert.equal((await request(publicApp).post("/api/router-gateway/management/poll")).status, 404);
});
