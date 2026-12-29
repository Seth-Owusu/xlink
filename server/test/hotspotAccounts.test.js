import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { test } from "node:test";
import express from "express";
import session from "express-session";
import request from "supertest";
import { encryptAccessCredentials } from "../accessCredentials.js";
import { createAdminDataRouter } from "../adminData.js";
import { createApp } from "../app.js";
import { errorHandler } from "../errors.js";
import { runAccountExpiry } from "../expiryService.js";
import { syncPaidHotspotAccount } from "../hotspotAccounts.js";
import { HotspotAccount } from "../models/HotspotAccount.js";

const ENCRYPTION_KEY = "test-credential-encryption-key-at-least-32";
const PAYSTACK_SECRET = "test-paystack-secret";
const ORIGIN = "http://localhost:5173";

const ADMIN_ID = "507f1f77bcf86cd799439001";
const CUSTOMER_ID = "507f1f77bcf86cd799439011";
const ROUTER_A_ID = "607f1f77bcf86cd799439012";
const ROUTER_B_ID = "607f1f77bcf86cd799439099";
const PACKAGE_ID = "607f1f77bcf86cd799439013";
const TRANSACTION_ID = "607f191e810c19729de860ea";

function createInMemoryHotspotAccountRepository() {
  const accounts = [];
  let seq = 0;

  return {
    accounts,
    async findForTransaction({ transactionId, routerId, usernameReference }) {
      return (
        accounts.find(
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
      const duplicate = accounts.find(
        (account) =>
          (input.transactionId &&
            account.transactionId &&
            String(account.transactionId) === String(input.transactionId)) ||
          (String(account.routerId) === String(input.routerId) &&
            account.usernameReference === input.usernameReference),
      );
      if (duplicate) {
        const error = new Error("Duplicate key");
        error.code = 11000;
        throw error;
      }
      seq += 1;
      const record = {
        _id: `707f191e810c19729de860${String(seq).padStart(2, "0")}`,
        sessionReference: null,
        ...input,
      };
      accounts.push(record);
      return { ...record };
    },
    async updateIfStatusIn(id, allowedStatuses, update) {
      const index = accounts.findIndex(
        (account) =>
          String(account._id) === String(id) &&
          allowedStatuses.includes(account.accessStatus),
      );
      if (index === -1) return null;
      accounts[index] = { ...accounts[index], ...update };
      return { ...accounts[index] };
    },
    async backfillTransactionId(id, transactionId) {
      const index = accounts.findIndex(
        (account) => String(account._id) === String(id) && !account.transactionId,
      );
      if (index === -1) return null;
      accounts[index] = { ...accounts[index], transactionId };
      return { ...accounts[index] };
    },
  };
}

function createSignedWebhookRequest(app, reference) {
  const body = JSON.stringify({
    event: "charge.success",
    data: { reference },
  });
  const signature = createHmac("sha512", PAYSTACK_SECRET).update(body).digest("hex");
  return request(app)
    .post("/api/payments/webhook")
    .set("Content-Type", "application/json")
    .set("x-paystack-signature", signature)
    .send(body);
}

function createPaystackVerifyFetch(reference, amount = 700) {
  return async () =>
    new Response(
      JSON.stringify({
        status: true,
        data: {
          status: "success",
          amount,
          currency: "GHS",
          reference,
        },
      }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    );
}

function createAuthenticatedAdminDataApp({
  transaction,
  hotspotAccountRepository,
  accessProvisioning,
  auditLogs = [],
}) {
  const app = express();
  app.use(express.json());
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
  app.use(
    "/api/admin/data",
    createAdminDataRouter({
      userRepository: {
        async findActiveById(id) {
          return id === ADMIN_ID
            ? { _id: ADMIN_ID, email: "owner@example.com", role: "owner", active: true }
            : null;
        },
      },
      hotspotAccountRepository,
      transactionRepository: {
        async findByIdWithCredentials(id) {
          return transaction && String(transaction._id) === String(id) ? transaction : null;
        },
        async save(doc) {
          return doc;
        },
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
  return app;
}

test("HotspotAccount schema defines additive optional transactionId with partial unique index", () => {
  const txField = HotspotAccount.schema.path("transactionId");
  assert.ok(txField, "transactionId field should exist on HotspotAccount schema");
  assert.equal(txField.options.ref, "Transaction");
  assert.equal(txField.options.default, null);

  const indexes = HotspotAccount.schema.indexes();
  const txIndex = indexes.find(([fields]) => fields.transactionId === 1);
  assert.ok(txIndex, "transactionId unique index should exist");
  assert.equal(txIndex[1].unique, true);
  assert.deepEqual(txIndex[1].partialFilterExpression, {
    transactionId: { $type: "objectId" },
  });
});

test("successful payment webhook records HotspotAccount and duplicate webhooks do not duplicate or extend access", async () => {
  const reference = "XL-1700000000000-0123456789abcdef";
  const transaction = {
    _id: TRANSACTION_ID,
    reference,
    providerReference: reference,
    customerId: CUSTOMER_ID,
    routerId: ROUTER_A_ID,
    packageId: PACKAGE_ID,
    packageSnapshot: { name: "Daily Pass", durationSeconds: 86400 },
    amountPesewas: 700,
    compensationRatePercent: 0,
    recipientPhone: "+233209876543",
    status: "pending",
    activationStatus: "pending",
    smsStatus: "pending",
    activationAttempts: 0,
    errorCode: null,
  };
  const hotspotAccountRepository = createInMemoryHotspotAccountRepository();
  let routerActivations = 0;

  const app = createApp({
    paymentRepository: {
      async findByReference(ref) { return ref === reference ? transaction : null; },
      async markPaid(_ref, verifiedAt, credentialData) {
        Object.assign(transaction, { status: "success", verifiedAt, ...credentialData });
        return transaction;
      },
      async markActivation(_id, status, errorCode = null) {
        transaction.activationStatus = status;
        transaction.errorCode = errorCode;
        transaction.activationAttempts += 1;
      },
      async markSms(_id, status, errorCode = null) {
        transaction.smsStatus = status;
        transaction.smsErrorCode = errorCode;
      },
    },
    hotspotAccountRepository,
    accessProvisioning: {
      async activate() {
        routerActivations += 1;
        return { active: true };
      },
    },
    smsSender: {
      async send() { return { sent: true }; },
    },
    paystackSecretKey: PAYSTACK_SECRET,
    credentialEncryptionKey: ENCRYPTION_KEY,
    paymentFetch: createPaystackVerifyFetch(reference),
  });

  const first = await createSignedWebhookRequest(app, reference);
  assert.equal(first.status, 200);
  assert.equal(first.body.activated, true);
  assert.equal(routerActivations, 1);
  assert.equal(hotspotAccountRepository.accounts.length, 1);

  const account = hotspotAccountRepository.accounts[0];
  assert.equal(String(account.transactionId), TRANSACTION_ID);
  assert.equal(String(account.customerId), CUSTOMER_ID);
  assert.equal(String(account.packageId), PACKAGE_ID);
  assert.equal(String(account.routerId), ROUTER_A_ID);
  assert.equal(account.usernameReference, transaction.accessUsername);
  assert.equal(account.accessStatus, "active");
  assert.equal(
    account.expiresAt.getTime() - account.activatedAt.getTime(),
    86400 * 1000,
  );
  const originalActivatedAt = account.activatedAt.getTime();
  const originalExpiresAt = account.expiresAt.getTime();

  // Wait briefly so any accidental recomputation from Date.now() would change timestamps.
  await new Promise((resolve) => setTimeout(resolve, 20));

  const duplicate = await createSignedWebhookRequest(app, reference);
  assert.equal(duplicate.status, 200);
  assert.equal(routerActivations, 1);
  assert.equal(hotspotAccountRepository.accounts.length, 1);
  assert.equal(hotspotAccountRepository.accounts[0].activatedAt.getTime(), originalActivatedAt);
  assert.equal(hotspotAccountRepository.accounts[0].expiresAt.getTime(), originalExpiresAt);
});

test("failed payment activation records failed HotspotAccount and admin retry promotes the same account without extending on repeat", async () => {
  const reference = "XL-1700000000001-0123456789abcdef";
  const transaction = {
    _id: TRANSACTION_ID,
    reference,
    providerReference: reference,
    customerId: CUSTOMER_ID,
    routerId: ROUTER_A_ID,
    packageId: PACKAGE_ID,
    packageSnapshot: { name: "Daily Pass", durationSeconds: 86400 },
    amountPesewas: 700,
    compensationRatePercent: 0,
    recipientPhone: "+233209876543",
    status: "pending",
    activationStatus: "pending",
    smsStatus: "pending",
    activationAttempts: 0,
    errorCode: null,
  };
  const hotspotAccountRepository = createInMemoryHotspotAccountRepository();
  const auditLogs = [];
  let shouldFailRouter = true;
  let routerCalls = 0;

  const paymentApp = createApp({
    paymentRepository: {
      async findByReference(ref) { return ref === reference ? transaction : null; },
      async markPaid(_ref, verifiedAt, credentialData) {
        Object.assign(transaction, { status: "success", verifiedAt, ...credentialData });
        return transaction;
      },
      async markActivation(_id, status, errorCode = null) {
        transaction.activationStatus = status;
        transaction.errorCode = errorCode;
        transaction.activationAttempts += 1;
      },
      async markSms(_id, status, errorCode = null) {
        transaction.smsStatus = status;
        transaction.smsErrorCode = errorCode;
      },
    },
    hotspotAccountRepository,
    accessProvisioning: {
      async activate() {
        routerCalls += 1;
        if (shouldFailRouter) throw new Error("Simulated router outage");
        return { active: true };
      },
    },
    smsSender: { async send() { return { sent: true }; } },
    paystackSecretKey: PAYSTACK_SECRET,
    credentialEncryptionKey: ENCRYPTION_KEY,
    paymentFetch: createPaystackVerifyFetch(reference),
  });

  const webhook = await createSignedWebhookRequest(paymentApp, reference);
  assert.equal(webhook.status, 200);
  assert.equal(webhook.body.activated, false);
  assert.equal(transaction.activationStatus, "failed");
  assert.equal(transaction.errorCode, "activation_failed");
  assert.equal(hotspotAccountRepository.accounts.length, 1);
  assert.equal(hotspotAccountRepository.accounts[0].accessStatus, "failed");
  assert.equal(hotspotAccountRepository.accounts[0].activatedAt, null);
  assert.equal(hotspotAccountRepository.accounts[0].expiresAt, null);
  const failedAccountId = hotspotAccountRepository.accounts[0]._id;

  const adminApp = createAuthenticatedAdminDataApp({
    transaction,
    hotspotAccountRepository,
    accessProvisioning: {
      async activate() {
        routerCalls += 1;
        if (shouldFailRouter) throw new Error("Router still unreachable");
        return { active: true };
      },
    },
    auditLogs,
  });

  // First admin retry while router is still down keeps account failed and increments attempts.
  const failedRetry = await request(adminApp)
    .post(`/api/admin/data/transactions/${TRANSACTION_ID}/activation-retry`)
    .set("Origin", ORIGIN);
  assert.equal(failedRetry.status, 502);
  assert.equal(transaction.activationStatus, "failed");
  assert.equal(transaction.activationAttempts, 2);
  assert.equal(hotspotAccountRepository.accounts.length, 1);
  assert.equal(hotspotAccountRepository.accounts[0]._id, failedAccountId);
  assert.equal(hotspotAccountRepository.accounts[0].accessStatus, "failed");
  assert.equal(hotspotAccountRepository.accounts[0].expiresAt, null);

  // Router recovers; retry updates the exact same HotspotAccount to active.
  shouldFailRouter = false;
  const succeededRetry = await request(adminApp)
    .post(`/api/admin/data/transactions/${TRANSACTION_ID}/activation-retry`)
    .set("Origin", ORIGIN);
  assert.equal(succeededRetry.status, 200);
  assert.equal(succeededRetry.body.activationStatus, "active");
  assert.equal(succeededRetry.body.hotspotAccountId, failedAccountId);
  assert.equal(transaction.activationStatus, "active");
  assert.equal(transaction.errorCode, null);
  assert.equal(transaction.activationAttempts, 3);
  assert.equal(hotspotAccountRepository.accounts.length, 1);

  const activeAccount = hotspotAccountRepository.accounts[0];
  assert.equal(activeAccount._id, failedAccountId);
  assert.equal(activeAccount.accessStatus, "active");
  assert.equal(String(activeAccount.transactionId), TRANSACTION_ID);
  assert.equal(String(activeAccount.customerId), CUSTOMER_ID);
  assert.equal(String(activeAccount.packageId), PACKAGE_ID);
  assert.equal(String(activeAccount.routerId), ROUTER_A_ID);
  assert.equal(activeAccount.usernameReference, transaction.accessUsername);
  assert.equal(
    activeAccount.expiresAt.getTime() - activeAccount.activatedAt.getTime(),
    86400 * 1000,
  );
  assert.equal(auditLogs.length, 1);
  assert.equal(auditLogs[0].action, "payment.activation-retry");
  assert.equal(auditLogs[0].metadata.hotspotAccountId, failedAccountId);
  assert.equal(auditLogs[0].metadata.routerId, ROUTER_A_ID);

  const originalActivatedAt = activeAccount.activatedAt.getTime();
  const originalExpiresAt = activeAccount.expiresAt.getTime();
  const callsBeforeRepeat = routerCalls;

  await new Promise((resolve) => setTimeout(resolve, 20));

  // Repeating retry must not call the router again or extend expiry.
  const repeatRetry = await request(adminApp)
    .post(`/api/admin/data/transactions/${TRANSACTION_ID}/activation-retry`)
    .set("Origin", ORIGIN);
  assert.equal(repeatRetry.status, 200);
  assert.equal(repeatRetry.body.alreadyActive, true);
  assert.equal(routerCalls, callsBeforeRepeat);
  assert.equal(hotspotAccountRepository.accounts.length, 1);
  assert.equal(hotspotAccountRepository.accounts[0].activatedAt.getTime(), originalActivatedAt);
  assert.equal(hotspotAccountRepository.accounts[0].expiresAt.getTime(), originalExpiresAt);

  // Once expired, retry must refuse reactivation with 409.
  hotspotAccountRepository.accounts[0].accessStatus = "expired";
  const expiredRetry = await request(adminApp)
    .post(`/api/admin/data/transactions/${TRANSACTION_ID}/activation-retry`)
    .set("Origin", ORIGIN);
  assert.equal(expiredRetry.status, 409);
  assert.equal(routerCalls, callsBeforeRepeat);
  assert.equal(hotspotAccountRepository.accounts[0].accessStatus, "expired");
});

test("webhook marks activation failed with account_record_failed if HotspotAccount write fails after router activation, and retry reconciles without extending", async () => {
  const reference = "XL-1700000000002-0123456789abcdef";
  const transaction = {
    _id: TRANSACTION_ID,
    reference,
    providerReference: reference,
    customerId: CUSTOMER_ID,
    routerId: ROUTER_A_ID,
    packageId: PACKAGE_ID,
    packageSnapshot: { name: "3-Day Pass", durationSeconds: 259200 },
    amountPesewas: 2000,
    compensationRatePercent: 0,
    recipientPhone: "+233209876543",
    status: "pending",
    activationStatus: "pending",
    smsStatus: "pending",
    activationAttempts: 0,
    errorCode: null,
  };
  const backingRepo = createInMemoryHotspotAccountRepository();
  let failCreate = true;
  let routerCalls = 0;

  const app = createApp({
    paymentRepository: {
      async findByReference(ref) { return ref === reference ? transaction : null; },
      async markPaid(_ref, verifiedAt, credentialData) {
        Object.assign(transaction, { status: "success", verifiedAt, ...credentialData });
        return transaction;
      },
      async markActivation(_id, status, errorCode = null) {
        transaction.activationStatus = status;
        transaction.errorCode = errorCode;
        transaction.activationAttempts += 1;
      },
      async markSms(_id, status, errorCode = null) {
        transaction.smsStatus = status;
        transaction.smsErrorCode = errorCode;
      },
    },
    hotspotAccountRepository: {
      findForTransaction: (args) => backingRepo.findForTransaction(args),
      async create(input) {
        if (failCreate) throw new Error("Simulated transient DB write failure");
        return backingRepo.create(input);
      },
      updateIfStatusIn: (...args) => backingRepo.updateIfStatusIn(...args),
      backfillTransactionId: (...args) => backingRepo.backfillTransactionId(...args),
    },
    accessProvisioning: {
      async activate() {
        routerCalls += 1;
        return { active: true };
      },
    },
    smsSender: { async send() { return { sent: true }; } },
    paystackSecretKey: PAYSTACK_SECRET,
    credentialEncryptionKey: ENCRYPTION_KEY,
    paymentFetch: createPaystackVerifyFetch(reference, 2000),
  });

  const first = await createSignedWebhookRequest(app, reference);
  assert.equal(first.status, 200);
  assert.equal(first.body.activated, false);
  assert.equal(transaction.activationStatus, "failed");
  assert.equal(transaction.errorCode, "account_record_failed");
  assert.equal(backingRepo.accounts.length, 0);

  failCreate = false;
  const second = await createSignedWebhookRequest(app, reference);
  assert.equal(second.status, 200);
  assert.equal(transaction.activationStatus, "active");
  assert.equal(backingRepo.accounts.length, 1);
  assert.equal(backingRepo.accounts[0].accessStatus, "active");

  const originalExpiresAt = backingRepo.accounts[0].expiresAt.getTime();
  const third = await createSignedWebhookRequest(app, reference);
  assert.equal(third.status, 200);
  assert.equal(routerCalls, 2);
  assert.equal(backingRepo.accounts.length, 1);
  assert.equal(backingRepo.accounts[0].expiresAt.getTime(), originalExpiresAt);
});

test("duplicate webhook for failed transaction with already-active or expired HotspotAccount does not re-activate router", async () => {
  const reference = "XL-1700000000003-0123456789abcdef";
  const encrypted = encryptAccessCredentials(
    { username: "AB12CD34", password: "EF56GH78IJ90KL12" },
    ENCRYPTION_KEY,
    reference,
  );
  const activatedAt = new Date("2026-12-20T10:00:00.000Z");
  const expiresAt = new Date("2026-12-21T10:00:00.000Z");

  // Case 1: HotspotAccount already active (e.g., crash before markActivation)
  const activeTx = {
    _id: TRANSACTION_ID,
    reference,
    customerId: CUSTOMER_ID,
    routerId: ROUTER_A_ID,
    packageId: PACKAGE_ID,
    packageSnapshot: { name: "Daily Pass", durationSeconds: 86400 },
    accessUsername: "AB12CD34",
    accessCredentialsEncrypted: encrypted,
    status: "success",
    activationStatus: "failed",
    smsStatus: "sent",
  };
  const activeRepo = createInMemoryHotspotAccountRepository();
  await activeRepo.create({
    transactionId: TRANSACTION_ID,
    customerId: CUSTOMER_ID,
    routerId: ROUTER_A_ID,
    packageId: PACKAGE_ID,
    usernameReference: "AB12CD34",
    activatedAt,
    expiresAt,
    accessStatus: "active",
  });
  let activeRouterCalls = 0;
  const activeApp = createApp({
    paymentRepository: {
      async findByReference() { return activeTx; },
      async markActivation(_id, status) { activeTx.activationStatus = status; },
      async markSms() {},
    },
    hotspotAccountRepository: activeRepo,
    accessProvisioning: {
      async activate() { activeRouterCalls += 1; return { active: true }; },
    },
    smsSender: { async send() { return { sent: true }; } },
    paystackSecretKey: PAYSTACK_SECRET,
    credentialEncryptionKey: ENCRYPTION_KEY,
  });

  const activeRes = await createSignedWebhookRequest(activeApp, reference);
  assert.equal(activeRes.status, 200);
  assert.equal(activeRouterCalls, 0);
  assert.equal(activeTx.activationStatus, "active");
  assert.equal(activeRepo.accounts[0].expiresAt.getTime(), expiresAt.getTime());

  // Case 2: HotspotAccount already expired
  const expiredTx = { ...activeTx, activationStatus: "failed" };
  const expiredRepo = createInMemoryHotspotAccountRepository();
  await expiredRepo.create({
    transactionId: TRANSACTION_ID,
    customerId: CUSTOMER_ID,
    routerId: ROUTER_A_ID,
    packageId: PACKAGE_ID,
    usernameReference: "AB12CD34",
    activatedAt,
    expiresAt,
    accessStatus: "expired",
  });
  let expiredRouterCalls = 0;
  const expiredApp = createApp({
    paymentRepository: {
      async findByReference() { return expiredTx; },
      async markActivation(_id, status) { expiredTx.activationStatus = status; },
      async markSms() {},
    },
    hotspotAccountRepository: expiredRepo,
    accessProvisioning: {
      async activate() { expiredRouterCalls += 1; return { active: true }; },
    },
    smsSender: { async send() { return { sent: true }; } },
    paystackSecretKey: PAYSTACK_SECRET,
    credentialEncryptionKey: ENCRYPTION_KEY,
  });

  const expiredRes = await createSignedWebhookRequest(expiredApp, reference);
  assert.equal(expiredRes.status, 200);
  assert.equal(expiredRouterCalls, 0);
  assert.equal(expiredTx.activationStatus, "failed");
  assert.equal(expiredRepo.accounts[0].accessStatus, "expired");
});

test("syncPaidHotspotAccount converges cleanly on duplicate key races without extending access", async () => {
  const backingRepo = createInMemoryHotspotAccountRepository();
  const winnerActivatedAt = new Date("2026-12-23T08:00:00.000Z");
  const winnerExpiresAt = new Date("2026-12-24T08:00:00.000Z");
  const transaction = {
    _id: TRANSACTION_ID,
    customerId: CUSTOMER_ID,
    routerId: ROUTER_A_ID,
    packageId: PACKAGE_ID,
    accessUsername: "RACE1234",
    packageSnapshot: { name: "Daily Pass", durationSeconds: 86400 },
  };
  let findCalls = 0;
  const racingRepo = {
    async findForTransaction(identity) {
      findCalls += 1;
      if (findCalls === 1) return null;
      return backingRepo.findForTransaction(identity);
    },
    async create() {
      await backingRepo.create({
        transactionId: TRANSACTION_ID,
        customerId: CUSTOMER_ID,
        routerId: ROUTER_A_ID,
        packageId: PACKAGE_ID,
        usernameReference: "RACE1234",
        activatedAt: winnerActivatedAt,
        expiresAt: winnerExpiresAt,
        accessStatus: "active",
      });
      const duplicateError = new Error("Duplicate key");
      duplicateError.code = 11000;
      throw duplicateError;
    },
    updateIfStatusIn: (...args) => backingRepo.updateIfStatusIn(...args),
    backfillTransactionId: (...args) => backingRepo.backfillTransactionId(...args),
  };

  const result = await syncPaidHotspotAccount({
    transaction,
    status: "active",
    activatedAt: new Date("2026-12-23T12:00:00.000Z"),
    hotspotAccountRepository: racingRepo,
  });

  assert.equal(result.created, false);
  assert.equal(result.preserved, true);
  assert.equal(backingRepo.accounts.length, 1);
  assert.equal(result.account.activatedAt.getTime(), winnerActivatedAt.getTime());
  assert.equal(result.account.expiresAt.getTime(), winnerExpiresAt.getTime());
});

test("runAccountExpiry acts on each account's assigned router and refuses wrong-router or missing-router accounts", async () => {
  const now = new Date("2026-12-23T12:00:00.000Z");
  const past = new Date("2026-12-23T11:00:00.000Z");
  const future = new Date("2026-12-24T12:00:00.000Z");

  const accounts = [
    {
      _id: "707f191e810c19729de86001",
      routerId: ROUTER_A_ID,
      usernameReference: "USERONRA",
      accessStatus: "active",
      expiresAt: past,
    },
    {
      _id: "707f191e810c19729de86002",
      routerId: ROUTER_B_ID,
      usernameReference: "USERONRB",
      accessStatus: "active",
      expiresAt: past,
    },
    {
      _id: "707f191e810c19729de86003",
      routerId: null,
      usernameReference: "NO_RTR_1",
      accessStatus: "active",
      expiresAt: past,
    },
    {
      _id: "707f191e810c19729de86004",
      routerId: ROUTER_A_ID,
      usernameReference: "EXTENDED",
      accessStatus: "active",
      expiresAt: past,
    },
    {
      _id: "707f191e810c19729de86005",
      routerId: ROUTER_A_ID,
      usernameReference: "NOTDUE01",
      accessStatus: "active",
      expiresAt: future,
    },
  ];
  const disconnectCalls = [];
  const auditLogs = [];

  const summary = await runAccountExpiry({
    now,
    accessProvisioning: {
      async disconnect(username, options) {
        disconnectCalls.push({ username, routerId: options?.routerId ? String(options.routerId) : null });
        if (String(options?.routerId) !== ROUTER_A_ID) {
          throw new Error("The hotspot account is not bound to this connector's configured router.");
        }
        // Simulate admin extending EXTENDED while router disconnect is in flight.
        if (username === "EXTENDED") {
          accounts[3].expiresAt = future;
        }
        return { disabled: true };
      },
    },
    hotspotAccountRepository: {
      async findDueAccounts(cutoff) {
        return accounts.filter(
          (account) => account.accessStatus === "active" && account.expiresAt <= cutoff,
        );
      },
      async markExpired(id, cutoff) {
        const account = accounts.find(
          (candidate) =>
            String(candidate._id) === String(id) &&
            candidate.accessStatus === "active" &&
            candidate.expiresAt <= cutoff,
        );
        if (!account) return { modifiedCount: 0 };
        account.accessStatus = "expired";
        return { modifiedCount: 1 };
      },
    },
    adminUserRepository: {
      async findActiveOwner() {
        return { _id: ADMIN_ID };
      },
    },
    auditRepository: {
      async create(entry) {
        auditLogs.push(entry);
        return entry;
      },
    },
  });

  assert.deepEqual(summary, { expired: 1, pendingRouterRetry: 2 });
  assert.deepEqual(disconnectCalls, [
    { username: "USERONRA", routerId: ROUTER_A_ID },
    { username: "USERONRB", routerId: ROUTER_B_ID },
    { username: "EXTENDED", routerId: ROUTER_A_ID },
  ]);
  assert.equal(accounts[0].accessStatus, "expired");
  assert.equal(accounts[1].accessStatus, "active");
  assert.equal(accounts[2].accessStatus, "active");
  assert.equal(accounts[3].accessStatus, "active");
  assert.equal(accounts[4].accessStatus, "active");
  assert.equal(auditLogs.length, 1);
  assert.equal(auditLogs[0].action, "hotspot.expired");
  assert.equal(auditLogs[0].resourceId, "707f191e810c19729de86001");
  assert.equal(auditLogs[0].metadata.routerId, ROUTER_A_ID);
});
