import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { test } from "node:test";
import express from "express";
import session from "express-session";
import request from "supertest";
import { createAdminDataRouter } from "../adminData.js";
import {
  createDurableOperationCoordinator,
  createMemoryDurableCommandRepository,
} from "../durableRouterOperations.js";
import { errorHandler } from "../errors.js";
import { runAccountExpiry } from "../expiryService.js";
import {
  createGatewayManagementProxy,
  createGatewayProxyRouterConnector,
  createSimulatedGatewayProxyConnector,
} from "../gatewayManagementProxy.js";
import { createPaymentRouter } from "../payments.js";
import { createSingleRouterManager } from "../routerManagement.js";
import { createSimulatedRouterConnector } from "../simulatedRouterConnector.js";

const ORIGIN = "http://localhost:5173";
const OWNER_ID = "507f1f77bcf86cd799439001";
const SUPPORT_ID = "507f1f77bcf86cd799439002";
const CUSTOMER_ID = "507f1f77bcf86cd799439011";
const ROUTER_ID = "607f1f77bcf86cd799439012";
const PACKAGE_ID = "607f1f77bcf86cd799439013";
const ROUTER_IDENTITY = "11111111-2222-4333-8444-555555555555";
const TUNNEL_ADDRESS = "10.89.0.10";
const GATEWAY_ID = "gw-vps-c6-01";
const SITE_ID = "site-c6-test-01";
const PAYLOAD_SECRET = "c6-dedicated-proxy-payload-secret-32chars-min";
const PAYSTACK_SECRET = "c6-test-paystack-secret-key";
const ENCRYPTION_KEY = "c6-test-credential-encryption-key-32";
const SESSION_SECRET = "c6-session-secret-that-is-long-enough-32";

function createDeterministicClock(startIso = "2026-12-23T18:00:00.000Z") {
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
            authorization_url: "https://checkout.paystack.com/c6-sim",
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
        data: { status: "success", amount: 700, currency: "GHS", reference },
      }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    );
  };
}

function createC6Harness({
  initialScenario = "success",
  timeoutMs = 45,
  connectorWrapper = null,
} = {}) {
  const clock = createDeterministicClock();
  const commandRepo = createMemoryDurableCommandRepository({ now: clock.now });
  const transactions = new Map();
  const hotspotAccounts = [];
  const auditLogs = [];
  const smsMessages = [];
  let activeAdminId = OWNER_ID;
  let activeRole = "owner";
  let opSeq = 0;

  const routerRecord = {
    _id: ROUTER_ID,
    displayName: "Accra C6 Integration hEX",
    vendor: "mikrotik",
    enabled: true,
    managementAddress: TUNNEL_ADDRESS,
    hotspotSettings: {
      portalProfile: "default",
      packageMappings: [{ packageId: PACKAGE_ID, profileName: "xlink-c6-daily" }],
    },
  };

  const { connector: baseConnector, controls } = createSimulatedGatewayProxyConnector({
    identity: "XLINK-C6-HEX",
    managementAddress: TUNNEL_ADDRESS,
    boardName: "RB760iGS",
    routerOsVersion: "7.25.2",
    initialScenario,
    now: clock.now,
  });
  const activeConnector = connectorWrapper
    ? connectorWrapper(baseConnector, controls)
    : baseConnector;

  const hotspotAccountRepository = {
    async findForTransaction({ transactionId, routerId, usernameReference }) {
      return (
        hotspotAccounts.find(
          (account) =>
            (transactionId &&
              account.transactionId &&
              String(account.transactionId) === String(transactionId)) ||
            (routerId &&
              usernameReference &&
              String(account.routerId) === String(routerId) &&
              account.usernameReference === usernameReference),
        ) ?? null
      );
    },
    async create(input) {
      const record = {
        _id: `707f191e810c19729de866${String(hotspotAccounts.length + 1).padStart(2, "0")}`,
        sessionReference: null,
        ...input,
      };
      hotspotAccounts.push(record);
      return { ...record };
    },
    async updateIfStatusIn(id, allowedStatuses, update) {
      const idx = hotspotAccounts.findIndex(
        (account) =>
          String(account._id) === String(id) &&
          allowedStatuses.includes(account.accessStatus),
      );
      if (idx === -1) return null;
      hotspotAccounts[idx] = { ...hotspotAccounts[idx], ...update };
      return { ...hotspotAccounts[idx] };
    },
    async backfillTransactionId(id, transactionId) {
      const idx = hotspotAccounts.findIndex(
        (account) => String(account._id) === String(id) && !account.transactionId,
      );
      if (idx === -1) return null;
      hotspotAccounts[idx] = { ...hotspotAccounts[idx], transactionId };
      return { ...hotspotAccounts[idx] };
    },
  };

  function buildStack() {
    const proxy = createGatewayManagementProxy({
      connector: activeConnector,
      routerId: ROUTER_ID,
      routerIdentity: ROUTER_IDENTITY,
      tunnelAddress: TUNNEL_ADDRESS,
      gatewayId: GATEWAY_ID,
      timeoutMs,
      now: clock.now,
    });
    const coordinator = createDurableOperationCoordinator({
      repository: commandRepo,
      proxy,
      hotspotAccountRepository,
      payloadSecret: PAYLOAD_SECRET,
      siteId: SITE_ID,
      gatewayId: GATEWAY_ID,
      now: clock.now,
      generateCommandId: () => `c6-op-${++opSeq}`,
    });
    const adapter = createGatewayProxyRouterConnector({
      proxy,
      routerId: ROUTER_ID,
      routerIdentity: ROUTER_IDENTITY,
      tunnelAddress: TUNNEL_ADDRESS,
      gatewayId: GATEWAY_ID,
    });
    const manager = createSingleRouterManager({
      connector: adapter,
      routerId: ROUTER_ID,
      mode: "vps-proxy",
      operationCoordinator: coordinator,
      resolveRouter: async (id) => (String(id) === ROUTER_ID ? routerRecord : null),
    });
    return { proxy, coordinator, manager };
  }

  let stack = buildStack();
  const accessProvisioning = new Proxy(
    {},
    {
      get(_target, prop) {
        const value = stack.manager[prop];
        return typeof value === "function" ? value.bind(stack.manager) : value;
      },
      has(_target, prop) {
        return prop in stack.manager;
      },
    },
  );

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
            _id: `607f191e810c19729de866${String(transactions.size + 1).padStart(2, "0")}`,
            activationAttempts: 0,
            errorCode: null,
            lastCommandId: null,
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
        async markActivation(id, status, errorCode = null, lastCommandId = undefined) {
          const tx = [...transactions.values()].find((item) => String(item._id) === String(id));
          if (tx) {
            tx.activationStatus = status;
            tx.errorCode = errorCode;
            if (lastCommandId !== undefined) tx.lastCommandId = lastCommandId;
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
          if (id !== PACKAGE_ID) return null;
          return {
            _id: PACKAGE_ID,
            name: "Daily Pass",
            pricePesewas: 700,
            currency: "GHS",
            durationSeconds: 86400,
            enabled: true,
          };
        },
      },
      paymentRouterId: ROUTER_ID,
      paymentRouterRepository: {
        async findEnabledMikroTikById(id) {
          return String(id) === ROUTER_ID ? routerRecord : null;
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
    "/api/admin/data",
    createAdminDataRouter({
      userRepository: {
        async findActiveById(id) {
          if (id === OWNER_ID) return { _id: OWNER_ID, email: "owner@example.com", role: "owner", active: true };
          if (id === SUPPORT_ID) return { _id: SUPPORT_ID, email: "support@example.com", role: "support", active: true };
          return null;
        },
      },
      hotspotAccountRepository,
      routerRepository: {
        async listEnabled() { return [routerRecord]; },
      },
      transactionRepository: {
        async findByIdWithCredentials(id) {
          return [...transactions.values()].find((item) => String(item._id) === String(id)) ?? null;
        },
        async save(doc) { return doc; },
      },
      auditRepository: {
        async create(entry) {
          auditLogs.push(entry);
          return entry;
        },
      },
      accessProvisioning,
      credentialEncryptionKey: ENCRYPTION_KEY,
    }),
  );
  app.use(errorHandler);

  return {
    app,
    clock,
    commandRepo,
    transactions,
    hotspotAccounts,
    auditLogs,
    smsMessages,
    controls,
    getStack: () => stack,
    restartRuntime() {
      // Simulates process restart: wipes proxy/coordinator/manager memory while preserving durable commandRepo
      stack = buildStack();
      return stack;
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
          async create(entry) {
            auditLogs.push(entry);
            return entry;
          },
        },
      }),
  };
}

test("C6 integration: payment init is pending-only; confirmed webhook activates via durable coordinator", async () => {
  const h = createC6Harness({ initialScenario: "success" });

  // 1. Initialize checkout -> MUST NOT confirm payment, activate account, or touch router
  const initRes = await request(h.app)
    .post("/api/payments/initialize")
    .send({
      packageId: PACKAGE_ID,
      phone: "0245559601",
      buyingForSomeoneElse: false,
      email: "c6-init@example.com",
    });
  assert.equal(initRes.status, 201);
  const ref = initRes.body.reference;
  const pendingTx = h.transactions.get(ref);
  assert.equal(pendingTx.status, "pending");
  assert.equal(pendingTx.activationStatus, "pending");
  assert.equal(h.hotspotAccounts.length, 0);
  assert.equal((await h.commandRepo.list({ operation: "activateHotspotUser" })).length, 0);

  // 2. Confirmed webhook triggers durable activation through createSingleRouterManager
  const hook = createSignedWebhookBody(ref);
  const paidRes = await request(h.app)
    .post("/api/payments/webhook")
    .set("Content-Type", "application/json")
    .set("x-paystack-signature", hook.signature)
    .send(hook.body);
  assert.equal(paidRes.status, 200);
  assert.equal(paidRes.body.activated, true);

  const tx = h.transactions.get(ref);
  assert.equal(tx.status, "success");
  assert.equal(tx.activationStatus, "active");
  assert.equal(tx.lastCommandId, `act-${tx._id}`);
  assert.equal(h.hotspotAccounts.length, 1);
  assert.equal(h.hotspotAccounts[0].accessStatus, "active");
  const routerUser = h.controls.getUser(tx.accessUsername);
  assert.ok(routerUser);
  assert.equal(routerUser.profile, "xlink-c6-daily");
  assert.equal(routerUser["limit-uptime"], "24h");

  // 3. Admin durable operations endpoint exposes redacted command summary
  const opsRes = await request(h.app).get("/api/admin/data/router-operations?status=succeeded");
  assert.equal(opsRes.status, 200);
  const actOp = opsRes.body.operations.find((op) => op.commandId === tx.lastCommandId);
  assert.ok(actOp);
  assert.equal(actOp.status, "succeeded");
  assert.equal("encryptedPayload" in actOp, false);
  assert.ok(!JSON.stringify(opsRes.body).includes(routerUser.password));

  // 4. Duplicate webhooks (sequential & concurrent) + restart do not duplicate access or re-execute
  const callsBeforeDup = h.controls.getExecuteCount();
  h.restartRuntime();
  const [dup1, dup2] = await Promise.all([
    request(h.app)
      .post("/api/payments/webhook")
      .set("Content-Type", "application/json")
      .set("x-paystack-signature", hook.signature)
      .send(hook.body),
    request(h.app)
      .post("/api/payments/webhook")
      .set("Content-Type", "application/json")
      .set("x-paystack-signature", hook.signature)
      .send(hook.body),
  ]);
  assert.equal(dup1.status, 200);
  assert.equal(dup2.status, 200);
  assert.equal(h.hotspotAccounts.length, 1);
  assert.equal(h.controls.getExecuteCount(), callsBeforeDup);
});

test("C6 uncertain activation (user actually applied): never marks active early; reconciles before retry", async () => {
  let dropAfterApply = true;
  const h = createC6Harness({
    timeoutMs: 40,
    connectorWrapper: (base) => ({
      ...base,
      async execute(req) {
        if (req.operation === "activateHotspotUser" && dropAfterApply) {
          dropAfterApply = false;
          // Apply user on simulated router, then hang until timeout
          await base.execute(req);
          await new Promise((resolve, reject) => {
            const timer = setTimeout(resolve, 5000);
            req.signal?.addEventListener(
              "abort",
              () => {
                clearTimeout(timer);
                const err = new Error("aborted");
                err.name = "AbortError";
                reject(err);
              },
              { once: true },
            );
          });
        }
        return base.execute(req);
      },
    }),
  });

  const initRes = await request(h.app)
    .post("/api/payments/initialize")
    .send({
      packageId: PACKAGE_ID,
      phone: "0245559602",
      buyingForSomeoneElse: false,
      email: "c6-uncertain-hit@example.com",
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
  assert.equal(paidRes.body.activated, false);
  assert.equal(paidRes.body.activationUncertain, true);

  const tx = h.transactions.get(ref);
  assert.equal(tx.activationStatus, "failed");
  assert.equal(tx.errorCode, "activation_uncertain");
  assert.equal(tx.lastCommandId, `act-${tx._id}`);
  assert.equal(h.hotspotAccounts.length, 1);
  assert.equal(h.hotspotAccounts[0].accessStatus, "failed");
  assert.equal(h.hotspotAccounts[0].expiresAt, null);
  assert.ok(h.controls.getUser(tx.accessUsername));

  // Simulate process restart before admin retry
  h.restartRuntime();
  const execBeforeRetry = h.controls.getExecuteCount();
  const retryRes = await request(h.app)
    .post(`/api/admin/data/transactions/${tx._id}/activation-retry`)
    .set("Origin", ORIGIN);
  assert.equal(retryRes.status, 200);
  assert.equal(retryRes.body.activationStatus, "active");
  assert.equal(retryRes.body.reconciled, true);
  assert.equal(tx.activationStatus, "active");
  assert.equal(tx.errorCode, null);
  assert.equal(h.hotspotAccounts[0].accessStatus, "active");
  assert.ok(h.hotspotAccounts[0].expiresAt);
  // Only findHotspotUser ran — no duplicate activateHotspotUser was sent!
  assert.equal(h.controls.getExecuteCount(), execBeforeRetry + 1);
  const actOps = await h.commandRepo.findBySource({
    routerId: ROUTER_ID,
    sourceType: "transaction",
    sourceId: String(tx._id),
    operation: "activateHotspotUser",
  });
  assert.equal(actOps.length, 1);
  assert.equal(actOps[0].status, "succeeded");
  assert.equal(actOps[0].reconciliationStatus, "found_succeeded");
});

test("C6 uncertain activation (user absent) + failed probe + controlled retry + RBAC", async () => {
  const h = createC6Harness({ initialScenario: "success", timeoutMs: 35 });
  const initRes = await request(h.app)
    .post("/api/payments/initialize")
    .send({
      packageId: PACKAGE_ID,
      phone: "0245559603",
      buyingForSomeoneElse: false,
      email: "c6-uncertain-miss@example.com",
    });
  assert.equal(initRes.status, 201);
  const ref = initRes.body.reference;
  const hook = createSignedWebhookBody(ref);

  // Router hangs during initial activation
  h.controls.setScenario("timeout");
  const firstRes = await request(h.app)
    .post("/api/payments/webhook")
    .set("Content-Type", "application/json")
    .set("x-paystack-signature", hook.signature)
    .send(hook.body);
  assert.equal(firstRes.status, 200);
  assert.equal(firstRes.body.activated, false);
  assert.equal(firstRes.body.activationUncertain, true);

  const tx = h.transactions.get(ref);
  assert.equal(tx.errorCode, "activation_uncertain");
  assert.equal(h.controls.getUser(tx.accessUsername), null);

  // Support role MUST be blocked from inspecting or reconciling durable commands
  h.asSupport();
  assert.equal((await request(h.app).get("/api/admin/data/router-operations")).status, 403);
  assert.equal(
    (
      await request(h.app)
        .post(`/api/admin/data/router-operations/${tx.lastCommandId}/reconcile`)
        .set("Origin", ORIGIN)
        .send({})
    ).status,
    403,
  );
  h.asOwner();

  // While router still times out, reconciliation endpoint AND retry return 504 without creating duplicate activate commands
  const probeFail = await request(h.app)
    .post(`/api/admin/data/router-operations/${tx.lastCommandId}/reconcile`)
    .set("Origin", ORIGIN)
    .send({});
  assert.equal(probeFail.status, 504);

  const blockedRetry = await request(h.app)
    .post(`/api/admin/data/transactions/${tx._id}/activation-retry`)
    .set("Origin", ORIGIN);
  assert.equal(blockedRetry.status, 504);
  assert.equal(tx.activationStatus, "failed");
  assert.equal(tx.errorCode, "activation_uncertain");
  assert.equal(h.hotspotAccounts[0].accessStatus, "failed");
  assert.equal(
    (
      await h.commandRepo.findBySource({
        routerId: ROUTER_ID,
        sourceType: "transaction",
        sourceId: String(tx._id),
        operation: "activateHotspotUser",
      })
    ).length,
    1,
  );

  // Router recovers -> retry reconciles absence (not_found_retryable) and performs controlled retry
  h.controls.setScenario("success");
  const recovered = await request(h.app)
    .post(`/api/admin/data/transactions/${tx._id}/activation-retry`)
    .set("Origin", ORIGIN);
  assert.equal(recovered.status, 200);
  assert.equal(recovered.body.activationStatus, "active");
  assert.equal(tx.activationStatus, "active");
  assert.equal(tx.errorCode, null);
  assert.equal(h.hotspotAccounts[0].accessStatus, "active");
  assert.ok(h.controls.getUser(tx.accessUsername));

  const actOps = await h.commandRepo.findBySource({
    routerId: ROUTER_ID,
    sourceType: "transaction",
    sourceId: String(tx._id),
    operation: "activateHotspotUser",
  });
  assert.equal(actOps.length, 2);
  assert.equal(actOps[0].status, "uncertain");
  assert.equal(actOps[0].reconciliationStatus, "not_found_retryable");
  assert.equal(actOps[1].status, "succeeded");
  assert.equal(actOps[1].retryOfCommandId, actOps[0].commandId);
  assert.equal(tx.lastCommandId, actOps[1].commandId);
});

test("C6 recoverable expiry: survives outage and timeout, retries safely, and stays idempotent", async () => {
  const h = createC6Harness({ initialScenario: "success", timeoutMs: 35 });

  // Provision an active customer
  const initRes = await request(h.app)
    .post("/api/payments/initialize")
    .send({
      packageId: PACKAGE_ID,
      phone: "0245559604",
      buyingForSomeoneElse: false,
      email: "c6-expiry@example.com",
    });
  assert.equal(initRes.status, 201);
  const hook = createSignedWebhookBody(initRes.body.reference);
  const paidRes = await request(h.app)
    .post("/api/payments/webhook")
    .set("Content-Type", "application/json")
    .set("x-paystack-signature", hook.signature)
    .send(hook.body);
  assert.equal(paidRes.body.activated, true);

  const tx = h.transactions.get(initRes.body.reference);
  const dueAt = new Date(h.hotspotAccounts[0].expiresAt.getTime() + 1000);

  // 1. Router unavailable during first expiry attempt
  h.controls.setScenario("router_unavailable");
  const fail1 = await h.runExpiry(dueAt);
  assert.deepEqual(fail1, { expired: 0, pendingRouterRetry: 1 });
  assert.equal(h.hotspotAccounts[0].accessStatus, "active");

  // 2. Router times out during second expiry attempt
  h.controls.setScenario("timeout");
  const fail2 = await h.runExpiry(dueAt);
  assert.deepEqual(fail2, { expired: 0, pendingRouterRetry: 1 });
  assert.equal(h.hotspotAccounts[0].accessStatus, "active");

  // 3. Process restarts, router recovers -> third expiry attempt succeeds with full lineage
  h.restartRuntime();
  h.controls.setScenario("success");
  const recovered = await h.runExpiry(dueAt);
  assert.deepEqual(recovered, { expired: 1, pendingRouterRetry: 0 });
  assert.equal(h.hotspotAccounts[0].accessStatus, "expired");
  assert.equal(h.controls.getUser(tx.accessUsername).disabled, "true");

  const disableOps = await h.commandRepo.findBySource({
    routerId: ROUTER_ID,
    sourceType: "hotspot-account",
    sourceId: String(h.hotspotAccounts[0]._id),
    operation: "disableHotspotUser",
  });
  assert.equal(disableOps.length, 3);
  assert.equal(disableOps[0].status, "failed");
  assert.equal(disableOps[1].status, "uncertain");
  assert.equal(disableOps[1].retryOfCommandId, disableOps[0].commandId);
  assert.equal(disableOps[2].status, "succeeded");
  assert.equal(disableOps[2].retryOfCommandId, disableOps[1].commandId);

  // 4. Duplicate direct disconnect call for same expiry window hits durable succeeded op without re-executing
  const callsBeforeDup = h.controls.getExecuteCount();
  const expiryCommandId = `exp-${String(h.hotspotAccounts[0]._id)}-${h.hotspotAccounts[0].expiresAt.getTime()}`;
  const dupDisconnect = await h.getStack().manager.disconnect(tx.accessUsername, {
    routerId: ROUTER_ID,
    sourceType: "hotspot-account",
    sourceId: String(h.hotspotAccounts[0]._id),
    commandId: expiryCommandId,
  });
  assert.equal(dupDisconnect.duplicate, true);
  assert.equal(h.controls.getExecuteCount(), callsBeforeDup);
});

test("C6 confirmed router failure: records activation_failed (not uncertain) and recovers with durable lineage", async () => {
  const h = createC6Harness({ initialScenario: "success" });

  const initRes = await request(h.app)
    .post("/api/payments/initialize")
    .send({
      packageId: PACKAGE_ID,
      phone: "0245559605",
      buyingForSomeoneElse: false,
      email: "c6-confirmed-fail@example.com",
    });
  assert.equal(initRes.status, 201);
  const ref = initRes.body.reference;
  const hook = createSignedWebhookBody(ref);

  // Router becomes unavailable right before webhook executes activation
  h.controls.setScenario("router_unavailable");
  const paidRes = await request(h.app)
    .post("/api/payments/webhook")
    .set("Content-Type", "application/json")
    .set("x-paystack-signature", hook.signature)
    .send(hook.body);
  assert.equal(paidRes.status, 200);
  assert.equal(paidRes.body.activated, false);
  assert.equal(paidRes.body.activationUncertain, undefined);

  const tx = h.transactions.get(ref);
  assert.equal(tx.activationStatus, "failed");
  assert.equal(tx.errorCode, "activation_failed");
  assert.equal(tx.lastCommandId, `act-${tx._id}`);
  assert.equal(h.hotspotAccounts.length, 1);
  assert.equal(h.hotspotAccounts[0].accessStatus, "failed");
  assert.equal(h.controls.getUser(tx.accessUsername), null);

  // Recover -> admin retry executes controlled retry with retryOfCommandId lineage
  h.controls.setScenario("success");
  const retryRes = await request(h.app)
    .post(`/api/admin/data/transactions/${tx._id}/activation-retry`)
    .set("Origin", ORIGIN);
  assert.equal(retryRes.status, 200);
  assert.equal(retryRes.body.activationStatus, "active");
  assert.equal(tx.activationStatus, "active");
  assert.equal(tx.errorCode, null);
  assert.equal(h.hotspotAccounts[0].accessStatus, "active");
  assert.ok(h.controls.getUser(tx.accessUsername));

  const actOps = await h.commandRepo.findBySource({
    routerId: ROUTER_ID,
    sourceType: "transaction",
    sourceId: String(tx._id),
    operation: "activateHotspotUser",
  });
  assert.equal(actOps.length, 2);
  assert.equal(actOps[0].status, "failed");
  assert.equal(actOps[1].status, "succeeded");
  assert.equal(actOps[1].retryOfCommandId, actOps[0].commandId);
  assert.equal(tx.lastCommandId, actOps[1].commandId);
});

test("C6 backwards compatibility: unconfigured coordinator returns 503 and legacy manager still works", async () => {
  const { connector: simConn } = createSimulatedRouterConnector();
  const legacyManager = createSingleRouterManager({
    connector: simConn,
    routerId: ROUTER_ID,
    mode: "simulated",
    resolveRouter: async () => ({
      _id: ROUTER_ID,
      enabled: true,
      vendor: "mikrotik",
      hotspotSettings: { portalProfile: "default", packageMappings: [] },
    }),
  });
  assert.equal(legacyManager.getOperationCoordinator(), null);
  const act = await legacyManager.activate(
    { routerId: ROUTER_ID, packageId: PACKAGE_ID, packageSnapshot: { durationSeconds: 3600 } },
    { username: "LEGACY01", password: "pw-legacy-01" },
  );
  assert.equal(act.active, true);

  const app = express();
  app.use(express.json());
  app.use(session({ secret: SESSION_SECRET, resave: false, saveUninitialized: false }));
  app.use((req, _res, next) => {
    req.session.adminId = OWNER_ID;
    req.session.adminRole = "owner";
    next();
  });
  app.use(
    "/api/admin/data",
    createAdminDataRouter({
      userRepository: {
        async findActiveById() {
          return { _id: OWNER_ID, email: "owner@example.com", role: "owner", active: true };
        },
      },
      accessProvisioning: legacyManager,
    }),
  );
  app.use(errorHandler);

  assert.equal((await request(app).get("/api/admin/data/router-operations")).status, 503);
  assert.equal(
    (
      await request(app)
        .post("/api/admin/data/router-operations/some-op/reconcile")
        .set("Origin", ORIGIN)
        .send({})
    ).status,
    503,
  );
});
