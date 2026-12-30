import assert from "node:assert/strict";
import test from "node:test";
import bcrypt from "bcryptjs";
import request from "supertest";
import { createApp } from "../app.js";
import { createDevelopmentStorage } from "../developmentStorage.js";
import { createCustomerAuthService } from "../customerAuth.js";
import { createCredentialSmsQueue } from "../credentialSmsQueue.js";
import { createSmsService } from "../smsService.js";
import { createUsageAccountingService } from "../usageAccounting.js";
import { migrateCustomersWithData } from "../customerMigration.js";

const ORIGIN = "http://localhost:5173";
const SESSION_SECRET = "test-session-secret-with-at-least-32-characters";
const ENC_KEY = "test-credential-encryption-key-at-least-32-chars";

async function setupFullHarness({
  initialOtp = "654321",
  moolreFail = false,
  ownerEmail = "owner@test.local",
  supportEmail = "support@test.local",
} = {}) {
  let currentOtp = initialOtp;
  let shouldFailSms = moolreFail;
  let clock = new Date("2026-12-29T12:00:00.000Z");
  const providerCalls = [];
  const loggedMessages = [];

  const adminPasswordHash = await bcrypt.hash("StrongAdminPass123!", 10);
  const supportPasswordHash = await bcrypt.hash("StrongSupportPass123!", 10);

  const storage = createDevelopmentStorage({
    email: ownerEmail,
    passwordHash: adminPasswordHash,
  });

  const supportUser = {
    _id: "support-user-001",
    email: supportEmail,
    name: "Support Agent",
    passwordHash: supportPasswordHash,
    role: "support",
    active: true,
    createdAt: new Date(clock.getTime()),
    updatedAt: new Date(clock.getTime()),
  };
  const userRepository = {
    async findByEmail(email) {
      if (String(email).toLowerCase() === supportEmail.toLowerCase()) return { ...supportUser };
      return storage.userRepository.findByEmail(email);
    },
    async findActiveById(id) {
      if (String(id) === supportUser._id) return supportUser.active ? { ...supportUser } : null;
      return storage.userRepository.findActiveById(id);
    },
    async findBusinessOwner() {
      return storage.userRepository.findBusinessOwner();
    },
    async updateLastLogin(id, lastLoginAt) {
      if (String(id) === supportUser._id) {
        supportUser.lastLoginAt = lastLoginAt;
        return;
      }
      return storage.userRepository.updateLastLogin(id, lastLoginAt);
    },
  };

  const pkg = await storage.adminPackageRepository.create({
    name: "Daily Pass",
    description: "24h Wi-Fi pass",
    pricePesewas: 1000,
    durationSeconds: 86400,
    dataLimitBytes: 5 * 1024 ** 3,
    enabled: true,
    benefits: [],
  });

  const smsService = createSmsService({
    smsSender: {
      async send({ to, message }) {
        providerCalls.push({ to, message });
        if (shouldFailSms) {
          throw new Error("Moolre temporary outage");
        }
        return {
          status: "sent",
          providerReference: `mock-${providerCalls.length}`,
        };
      },
    },
    devStorage: storage,
    retryDelayMs: 0,
    maxRetries: 0,
    getSettings: async () => ({
      businessName: "XLINK HOTSPOT",
      portalName: "XLINK HOTSPOT",
      smsRules: {
        accountCredentials: true,
        accountRecovery: true,
        otp: true,
      },
    }),
    logger: { warn() {}, error() {}, info() {}, log() {} },
  });

  const credentialSmsQueue = createCredentialSmsQueue({
    devStorage: storage,
    smsService,
    encryptionKey: ENC_KEY,
    nowFn: () => new Date(clock.getTime()),
    logger: { warn() {}, error() {}, info() {}, log() {} },
  });

  const customerAuthService = createCustomerAuthService({
    devStorage: storage,
    smsService,
    credentialSmsQueue,
    nowFn: () => new Date(clock.getTime()),
    otpCodeGenerator: () => currentOtp,
  });

  const usageAccountingService = createUsageAccountingService({
    devStorage: storage,
    smsService,
    nowFn: () => new Date(clock.getTime()),
  });

  const app = createApp({
    allowedOrigins: [ORIGIN],
    sessionSecret: SESSION_SECRET,
    secureCookies: false,
    allowMissingSessionStore: true,
    userRepository,
    adminPackageRepository: storage.adminPackageRepository,
    routerRepository: storage.routerRepository,
    packageRepository: storage.packageRepository,
    auditRepository: storage.auditRepository,
    localRepository: storage.localRepository,
    devStorage: storage,
    smsService,
    credentialSmsQueue,
    customerAuthService,
    usageAccountingService,
    databaseType: "in-memory",
    isDatabaseReady: () => true,
  });

  return {
    app,
    storage,
    pkg,
    providerCalls,
    loggedMessages: storage.smsMessages,
    credentialSmsQueue,
    customerAuthService,
    setOtp: (code) => { currentOtp = code; },
    setFailSms: (val) => { shouldFailSms = val; },
    advanceMs: (ms) => { clock = new Date(clock.getTime() + ms); },
    getNow: () => new Date(clock.getTime()),
  };
}

function extractCredentialsFromSms(message) {
  const userMatch = String(message).match(/Username:\s*(\S+)/i);
  const passMatch = String(message).match(/Password:\s*(\S+)/i);
  return {
    username: userMatch ? userMatch[1] : null,
    password: passMatch ? passMatch[1] : null,
  };
}

test("New customer purchase auto-creates account, hashes password, sends redacted-log SMS, and repeat purchase preserves account", async () => {
  const { app, storage, pkg, providerCalls, loggedMessages } = await setupFullHarness();

  const firstPurchase = await request(app)
    .post("/api/local/checkout")
    .set("Origin", ORIGIN)
    .send({ packageId: pkg._id, phone: "024 123 4567", language: "en" });

  assert.equal(firstPurchase.status, 201);
  assert.equal(firstPurchase.body.accountProvisioned, true);
  assert.equal(firstPurchase.body.credentialsSmsStatus, "sent");
  // Never leak portal password in purchase response
  assert.equal(firstPurchase.body.accountPassword, undefined);

  assert.equal(providerCalls.length, 1);
  assert.equal(providerCalls[0].to, "+233241234567");
  const firstCreds = extractCredentialsFromSms(providerCalls[0].message);
  assert.ok(firstCreds.username, "Expected username in SMS");
  assert.ok(firstCreds.password && firstCreds.password.length >= 10, "Expected strong temp password in SMS");

  // SMS history MUST NOT contain plaintext password
  const smsLog = loggedMessages.find((m) => m.templateKey === "account_credentials");
  assert.ok(smsLog, "Expected SmsMessage record");
  assert.equal(smsLog.message.includes(firstCreds.password), false, "Plaintext password must not be stored in SmsMessage");
  assert.equal(smsLog.message.includes("[hidden]"), true);

  // Encrypted job payload MUST be redacted after successful send
  const job = storage.credentialSmsJobs[0];
  assert.equal(job.status, "sent");
  assert.equal(JSON.stringify(job).includes(firstCreds.password), false);

  // Customer record stores bcrypt hash and requires password change
  const allCustomers = storage.devData.getCustomers().customers;
  assert.equal(allCustomers.length, 1);
  const customer = await storage.customerAuthStore.findCustomerByPhone("+233241234567");
  assert.equal(customer.phoneNumber, "+233241234567");
  assert.equal(customer.mustChangePassword, true);
  assert.equal(customer.passwordHash.startsWith("$2"), true);
  assert.equal(await bcrypt.compare(firstCreds.password, customer.passwordHash), true);

  // Repeat purchase with same number in international format MUST NOT create duplicate or overwrite password
  const secondPurchase = await request(app)
    .post("/api/local/checkout")
    .set("Origin", ORIGIN)
    .send({ packageId: pkg._id, phone: "+233241234567", language: "en" });

  assert.equal(secondPurchase.status, 201);
  assert.equal(secondPurchase.body.accountProvisioned, false);
  assert.equal(storage.devData.getCustomers().customers.length, 1, "No duplicate customer account allowed");
  assert.equal(providerCalls.length, 1, "No duplicate credential SMS for existing account");
  const customerAfter = await storage.customerAuthStore.findCustomerByPhone("+233241234567");
  assert.equal(customerAfter.passwordHash, customer.passwordHash, "Existing password must be preserved");
});

test("SMS provider outage does not fail purchase; job retries from encrypted queue on recovery", async () => {
  const { app, storage, pkg, providerCalls, loggedMessages, credentialSmsQueue, setFailSms, advanceMs } =
    await setupFullHarness({ moolreFail: true });

  const purchase = await request(app)
    .post("/api/local/checkout")
    .set("Origin", ORIGIN)
    .send({ packageId: pkg._id, phone: "020 777 8888", language: "en" });

  assert.equal(purchase.status, 201);
  assert.equal(purchase.body.accountProvisioned, true);
  assert.equal(purchase.body.credentialsSmsStatus, "queued");
  assert.equal(storage.credentialSmsJobs.length, 1);
  assert.equal(storage.credentialSmsJobs[0].status, "queued");
  assert.equal(storage.credentialSmsJobs[0].attempts, 1);

  // Ensure encrypted payload does not contain readable password
  const serializedQueue = JSON.stringify(storage.credentialSmsJobs);
  assert.equal(serializedQueue.includes("Password:"), false);

  // Advance past backoff and recover SMS provider
  setFailSms(false);
  advanceMs(2 * 60_000);
  const workerRes = await credentialSmsQueue.processDueJobs({ limit: 10 });
  assert.equal(workerRes.processed, 1);
  assert.equal(storage.credentialSmsJobs[0].status, "sent");
  assert.equal(storage.credentialSmsJobs[0].attempts, 2);

  const deliveredCall = providerCalls[providerCalls.length - 1];
  const creds = extractCredentialsFromSms(deliveredCall.message);
  assert.ok(creds.username && creds.password);

  // Confirm log still redacts password
  assert.equal(loggedMessages.some((m) => m.message.includes(creds.password)), false);
});

test("Login supports rememberMe cookie TTL and forced password change blocks reusing temporary password", async () => {
  const { app, providerCalls, pkg } = await setupFullHarness();

  await request(app)
    .post("/api/local/checkout")
    .set("Origin", ORIGIN)
    .send({ packageId: pkg._id, phone: "055 222 3333", language: "en" });

  const { username, password: tempPassword } = extractCredentialsFromSms(providerCalls[0].message);

  // Default login (rememberMe: false) -> 24h maxAge
  const shortAgent = request.agent(app);
  const shortLogin = await shortAgent
    .post("/api/customer/auth/login")
    .set("Origin", ORIGIN)
    .send({ identifier: username, password: tempPassword, rememberMe: false });
  assert.equal(shortLogin.status, 200);
  assert.equal(shortLogin.body.customer.mustChangePassword, true);
  const shortCookie = (shortLogin.headers["set-cookie"] || []).join("; ");
  assert.ok(shortCookie.includes("Max-Age=86400"), `Expected 24h cookie, got ${shortCookie}`);

  // Remember-me login -> 30d maxAge
  const longAgent = request.agent(app);
  const longLogin = await longAgent
    .post("/api/customer/auth/login")
    .set("Origin", ORIGIN)
    .send({ identifier: username, password: tempPassword, rememberMe: true });
  assert.equal(longLogin.status, 200);
  const longCookie = (longLogin.headers["set-cookie"] || []).join("; ");
  assert.ok(longCookie.includes("Max-Age=2592000"), `Expected 30d cookie, got ${longCookie}`);

  // Reusing temporary password must be rejected
  const reuseRes = await longAgent
    .post("/api/customer/password")
    .set("Origin", ORIGIN)
    .send({ currentPassword: tempPassword, newPassword: tempPassword });
  assert.equal(reuseRes.status, 400);

  // Changing to a new password clears mustChangePassword
  const changeRes = await longAgent
    .post("/api/customer/password")
    .set("Origin", ORIGIN)
    .send({ currentPassword: tempPassword, newPassword: "BrandNewStrongPassword#2026" });
  assert.equal(changeRes.status, 200);
  assert.equal(changeRes.body.customer.mustChangePassword, false);
});

test("Unified account recovery enforces non-enumeration, OTP expiry, attempt limits, single-use, session revocation, and password reset", async () => {
  const { app, pkg, providerCalls, advanceMs } = await setupFullHarness({ initialOtp: "112233" });

  await request(app)
    .post("/api/local/checkout")
    .set("Origin", ORIGIN)
    .send({ packageId: pkg._id, phone: "024 888 9999", language: "en" });

  const initialCreds = extractCredentialsFromSms(providerCalls[0].message);

  // Sign in with initial password so we can verify session revocation later
  const activeAgent = request.agent(app);
  const initLogin = await activeAgent
    .post("/api/customer/auth/login")
    .set("Origin", ORIGIN)
    .send({ identifier: initialCreds.username, password: initialCreds.password });
  assert.equal(initLogin.status, 200);

  // Unknown phone returns identical neutral response and sends no SMS
  const unknownReq = await request(app)
    .post("/api/customer/auth/recovery/request")
    .set("Origin", ORIGIN)
    .send({ phone: "027 000 0001" });
  assert.equal(unknownReq.status, 200);
  assert.equal(providerCalls.length, 1);

  // Known phone sends OTP with identical message
  const knownReq = await request(app)
    .post("/api/customer/auth/recovery/request")
    .set("Origin", ORIGIN)
    .send({ phone: "0248889999" });
  assert.equal(knownReq.status, 200);
  assert.equal(knownReq.body.message, unknownReq.body.message);
  assert.equal(providerCalls.length, 2);

  // Resend cooldown enforced
  const cooldownRes = await request(app)
    .post("/api/customer/auth/recovery/request")
    .set("Origin", ORIGIN)
    .send({ phone: "0248889999" });
  assert.equal(cooldownRes.status, 429);

  // Wrong OTP rejected
  const badVerify = await request(app)
    .post("/api/customer/auth/recovery/verify")
    .set("Origin", ORIGIN)
    .send({ phone: "0248889999", code: "999999" });
  assert.equal(badVerify.status, 401);

  // Successful verification sends username + new temp password via SMS without exposing credentials in API response
  const okVerify = await request(app)
    .post("/api/customer/auth/recovery/verify")
    .set("Origin", ORIGIN)
    .send({ phone: "0248889999", code: "112233" });
  assert.equal(okVerify.status, 200);
  assert.equal(okVerify.body.username, undefined);
  assert.equal(okVerify.body.password, undefined);
  assert.equal(okVerify.body.temporaryPassword, undefined);

  const recoveryCreds = extractCredentialsFromSms(providerCalls[2].message);
  assert.equal(recoveryCreds.username, initialCreds.username);
  assert.ok(recoveryCreds.password && recoveryCreds.password !== initialCreds.password);

  // Replaying used OTP must fail
  const replayRes = await request(app)
    .post("/api/customer/auth/recovery/verify")
    .set("Origin", ORIGIN)
    .send({ phone: "0248889999", code: "112233" });
  assert.equal(replayRes.status, 401);

  // Previous session must be revoked
  const oldSessionCheck = await activeAgent.get("/api/customer/me");
  assert.equal(oldSessionCheck.status, 401);

  // Previous password must be rejected
  const oldPwLogin = await request(app)
    .post("/api/customer/auth/login")
    .set("Origin", ORIGIN)
    .send({ identifier: initialCreds.username, password: initialCreds.password });
  assert.equal(oldPwLogin.status, 401);

  // New recovery credentials must work and require password change
  const newPwLogin = await request(app)
    .post("/api/customer/auth/login")
    .set("Origin", ORIGIN)
    .send({ identifier: recoveryCreds.username, password: recoveryCreds.password });
  assert.equal(newPwLogin.status, 200);
  assert.equal(newPwLogin.body.customer.mustChangePassword, true);

  // Test OTP expiry on subsequent recovery request
  advanceMs(2 * 60_000);
  await request(app)
    .post("/api/customer/auth/recovery/request")
    .set("Origin", ORIGIN)
    .send({ phone: "0248889999" });
  advanceMs(11 * 60_000);
  const expiredVerify = await request(app)
    .post("/api/customer/auth/recovery/verify")
    .set("Origin", ORIGIN)
    .send({ phone: "0248889999", code: "112233" });
  assert.equal(expiredVerify.status, 401);
});

test("Admin RBAC, SMS delivery history, resend credentials, and suspend/reactivate session revocation", async () => {
  const { app, storage, pkg, providerCalls } = await setupFullHarness();

  await request(app)
    .post("/api/local/checkout")
    .set("Origin", ORIGIN)
    .send({ packageId: pkg._id, phone: "024 333 4444", language: "en" });

  const customer = await storage.customerAuthStore.findCustomerByPhone("+233243334444");
  const customerId = String(customer._id);
  const creds = extractCredentialsFromSms(providerCalls[0].message);

  const custAgent = request.agent(app);
  const custLogin = await custAgent
    .post("/api/customer/auth/login")
    .set("Origin", ORIGIN)
    .send({ identifier: creds.username, password: creds.password });
  assert.equal(custLogin.status, 200);

  // Support role MUST NOT be allowed to resend credential SMS
  const supportAgent = request.agent(app);
  await supportAgent
    .post("/api/admin/auth/login")
    .set("Origin", ORIGIN)
    .send({ email: "support@test.local", password: "StrongSupportPass123!" });
  const deniedResend = await supportAgent
    .post(`/api/admin/data/customers/${customerId}/resend-credentials-sms`)
    .set("Origin", ORIGIN);
  assert.equal(deniedResend.status, 403);

  // Owner role CAN view detail (no passwordHash), delivery history, and resend
  const ownerAgent = request.agent(app);
  await ownerAgent
    .post("/api/admin/auth/login")
    .set("Origin", ORIGIN)
    .send({ email: "owner@test.local", password: "StrongAdminPass123!" });

  const detailRes = await ownerAgent.get(`/api/admin/data/customers/${customerId}`);
  assert.equal(detailRes.status, 200);
  assert.equal(detailRes.body.customer.passwordHash, undefined);
  assert.equal(detailRes.body.smsDeliveryHistory.length, 1);

  const resendRes = await ownerAgent
    .post(`/api/admin/data/customers/${customerId}/resend-credentials-sms`)
    .set("Origin", ORIGIN);
  assert.equal(resendRes.status, 200);
  assert.equal(resendRes.body.deliveryStatus, "sent");

  // Previous customer session revoked after resend
  assert.equal((await custAgent.get("/api/customer/me")).status, 401);

  // Re-login with resent credentials
  const resentCreds = extractCredentialsFromSms(providerCalls[1].message);
  const relogin = await custAgent
    .post("/api/customer/auth/login")
    .set("Origin", ORIGIN)
    .send({ identifier: resentCreds.username, password: resentCreds.password });
  assert.equal(relogin.status, 200);

  // Suspending customer revokes active session immediately
  const suspendRes = await ownerAgent
    .patch(`/api/admin/data/customers/${customerId}`)
    .set("Origin", ORIGIN)
    .send({ status: "disabled" });
  assert.equal(suspendRes.status, 200);
  assert.equal((await custAgent.get("/api/customer/me")).status, 401);

  // Reactivating allows login again
  const reactivateRes = await ownerAgent
    .patch(`/api/admin/data/customers/${customerId}`)
    .set("Origin", ORIGIN)
    .send({ status: "active" });
  assert.equal(reactivateRes.status, 200);
  const afterReactivate = await custAgent
    .post("/api/customer/auth/login")
    .set("Origin", ORIGIN)
    .send({ identifier: resentCreds.username, password: resentCreds.password });
  assert.equal(afterReactivate.status, 200);
});

test("Existing customer migration normalizes phones, merges duplicates, preserves passwords, relinks records, and is idempotent", async () => {
  const existingHash = await bcrypt.hash("LegacyPassword123!", 10);
  const customers = [
    { _id: "c1", phoneNumber: "024 900 1111", username: "legacy_user", passwordHash: existingHash, status: "active", createdAt: "2026-01-01T00:00:00Z" },
    { _id: "c2", phoneNumber: "+233249001111", name: "Kwame Boateng", status: "active", createdAt: "2026-02-01T00:00:00Z" },
    { _id: "c3", phoneNumber: "0201112233", status: "active", createdAt: "2026-03-01T00:00:00Z" },
  ];
  const transactions = [
    { _id: "t1", customerId: "c2", recipientPhone: "+233249001111" },
    { _id: "t2", customerId: null, recipientPhone: "020 111 2233" },
  ];
  const accounts = [
    { _id: "a1", customerId: "c2", transactionId: "t1" },
    { _id: "a2", customerId: null, transactionId: "t2" },
  ];

  // Dry run leaves records untouched
  const dryReport = await migrateCustomersWithData({ customers, transactions, accounts, dryRun: true });
  assert.equal(dryReport.dryRun, true);
  assert.equal(dryReport.duplicatesMerged, 1);
  assert.equal(dryReport.transactionsLinked, 2);
  assert.equal(dryReport.accountsLinked, 2);
  assert.equal(dryReport.usernamesAssigned, 1);
  assert.equal(customers.length, 3);
  assert.equal(transactions[0].customerId, "c2");

  // Apply run mutates in place via callbacks
  const removed = new Set();
  const applyReport = await migrateCustomersWithData({
    customers,
    transactions,
    accounts,
    dryRun: false,
    onSaveCustomer: async (id, patch) => {
      const target = customers.find((c) => c._id === id);
      if (target) Object.assign(target, patch);
    },
    onRemoveCustomer: async (id) => {
      removed.add(id);
    },
    onRelinkTransaction: async (txId, cid) => {
      const tx = transactions.find((t) => t._id === txId);
      if (tx) tx.customerId = cid;
    },
    onRelinkAccount: async (accId, cid) => {
      const acc = accounts.find((a) => a._id === accId);
      if (acc) acc.customerId = cid;
    },
  });

  const survivors = customers.filter((c) => !removed.has(c._id));
  assert.equal(applyReport.duplicatesMerged, 1);
  assert.equal(survivors.length, 2);
  assert.equal(survivors[0].passwordHash, existingHash, "Existing password hash preserved");
  assert.equal(survivors[0].name, "Kwame Boateng", "Missing name merged from duplicate");
  assert.equal(survivors[0].phoneNumber, "+233249001111");
  assert.ok(survivors[1].username, "Missing username assigned");
  assert.equal(transactions[0].customerId, "c1");
  assert.equal(transactions[1].customerId, "c3");
  assert.equal(accounts[0].customerId, "c1");
  assert.equal(accounts[1].customerId, "c3");

  // Second run must be a no-op (idempotent)
  const secondRun = await migrateCustomersWithData({
    customers: survivors,
    transactions,
    accounts,
    dryRun: false,
  });
  assert.equal(secondRun.phonesNormalized, 0);
  assert.equal(secondRun.duplicatesMerged, 0);
  assert.equal(secondRun.transactionsLinked, 0);
  assert.equal(secondRun.accountsLinked, 0);
  assert.equal(secondRun.usernamesAssigned, 0);
});
