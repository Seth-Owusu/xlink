import assert from "node:assert/strict";
import test from "node:test";
import bcrypt from "bcryptjs";
import request from "supertest";
import { createApp } from "../app.js";
import { createDevelopmentStorage } from "../developmentStorage.js";
import { createCustomerAuthService } from "../customerAuth.js";
import { createUsageAccountingService } from "../usageAccounting.js";

const ORIGIN = "http://localhost:5173";
const SESSION_SECRET = "test-session-secret-with-at-least-32-characters";

async function setupHarness({ initialOtp = "123456" } = {}) {
  let currentOtp = initialOtp;
  let clock = new Date("2026-12-29T12:00:00.000Z");
  const sentSms = [];

  const adminPasswordHash = await bcrypt.hash("StrongAdminPass123!", 10);
  const storage = createDevelopmentStorage({
    email: "owner@test.local",
    passwordHash: adminPasswordHash,
  });

  // Add a data-capped package (100 MB) for exhaustion tests
  const cappedPkg = await storage.adminPackageRepository.create({
    name: "100MB Test Pass",
    description: "Test data-capped package",
    pricePesewas: 500,
    durationSeconds: 86400,
    dataLimitBytes: 100 * 1024 * 1024,
    enabled: true,
    benefits: [],
  });

  const smsService = {
    async sendAutomated(payload) {
      sentSms.push(payload);
      return { record: { status: "sent" } };
    },
  };

  const customerAuthService = createCustomerAuthService({
    devStorage: storage,
    smsService,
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
    userRepository: storage.userRepository,
    adminPackageRepository: storage.adminPackageRepository,
    routerRepository: storage.routerRepository,
    packageRepository: storage.packageRepository,
    auditRepository: storage.auditRepository,
    localRepository: storage.localRepository,
    devStorage: storage,
    smsService,
    customerAuthService,
    usageAccountingService,
    databaseType: "in-memory",
    isDatabaseReady: () => true,
  });

  return {
    app,
    storage,
    cappedPkg,
    sentSms,
    customerAuthService,
    usageAccountingService,
    setOtp: (code) => { currentOtp = code; },
    advanceMs: (ms) => { clock = new Date(clock.getTime() + ms); },
    getNow: () => new Date(clock.getTime()),
  };
}

test("Customer login with voucher credentials, profile username/password setup, and re-login", async () => {
  const { app, storage, cappedPkg } = await setupHarness();
  const purchase = await storage.localRepository.createPurchase({
    packageId: cappedPkg._id,
    phone: "024 111 2222",
    language: "en",
  });

  const agent = request.agent(app);
  const loginRes = await agent
    .post("/api/customer/auth/login")
    .set("Origin", ORIGIN)
    .send({ identifier: purchase.username, password: purchase.password });
  assert.equal(loginRes.status, 200);
  assert.equal(loginRes.body.session.authMethod, "voucher");
  assert.equal(loginRes.body.customer.maskedPhone, "+233241***222");

  // Update profile with portal username and name
  const profRes = await agent
    .patch("/api/customer/profile")
    .set("Origin", ORIGIN)
    .send({ name: "Ama Mensah", username: "ama.mensah", preferredLanguage: "fr" });
  assert.equal(profRes.status, 200);
  assert.equal(profRes.body.customer.username, "ama.mensah");
  assert.equal(profRes.body.customer.preferredLanguage, "fr");

  // Set portal password (no currentPassword required since none existed yet)
  const pwRes = await agent
    .post("/api/customer/password")
    .set("Origin", ORIGIN)
    .send({ newPassword: "MySecurePassword99" });
  assert.equal(pwRes.status, 200);
  assert.equal(pwRes.body.customer.hasPassword, true);

  // Sign out and sign back in with portal username + password
  await agent.post("/api/customer/auth/logout").set("Origin", ORIGIN);
  const reloginRes = await agent
    .post("/api/customer/auth/login")
    .set("Origin", ORIGIN)
    .send({ identifier: "ama.mensah", password: "MySecurePassword99" });
  assert.equal(reloginRes.status, 200);
  assert.equal(reloginRes.body.session.authMethod, "password");
});

test("Mobile OTP login enforces non-enumeration, cooldown, attempt limits, expiry, and shows multiple vouchers", async () => {
  const { app, storage, cappedPkg, sentSms, advanceMs } = await setupHarness({ initialOtp: "654321" });

  // Two purchases linked to one Ghanaian number using different formats
  await storage.localRepository.createPurchase({ packageId: cappedPkg._id, phone: "024 555 6666", language: "en" });
  await storage.localRepository.createPurchase({ packageId: cappedPkg._id, phone: "+233245556666", language: "en" });

  // Unknown number returns identical neutral response and sends NO SMS
  const unknownReq = await request(app)
    .post("/api/customer/auth/otp/request")
    .set("Origin", ORIGIN)
    .send({ phone: "020 999 8888", purpose: "login" });
  assert.equal(unknownReq.status, 200);
  assert.equal(sentSms.length, 0);

  // Known number returns neutral response and sends OTP via SMS service
  const knownReq = await request(app)
    .post("/api/customer/auth/otp/request")
    .set("Origin", ORIGIN)
    .send({ phone: "0245556666", purpose: "login" });
  assert.equal(knownReq.status, 200);
  assert.equal(knownReq.body.message, unknownReq.body.message);
  assert.equal(sentSms.length, 1);
  assert.equal(sentSms[0].variables.code, "654321");

  // Immediate resend hits cooldown (429)
  const cooldownRes = await request(app)
    .post("/api/customer/auth/otp/request")
    .set("Origin", ORIGIN)
    .send({ phone: "0245556666", purpose: "login" });
  assert.equal(cooldownRes.status, 429);

  // Wrong OTP increments attempts
  const badRes = await request(app)
    .post("/api/customer/auth/otp/verify")
    .set("Origin", ORIGIN)
    .send({ phone: "0245556666", code: "000000" });
  assert.equal(badRes.status, 401);

  // Valid OTP signs in and returns BOTH linked packages
  const agent = request.agent(app);
  const verifyRes = await agent
    .post("/api/customer/auth/otp/verify")
    .set("Origin", ORIGIN)
    .send({ phone: "0245556666", code: "654321" });
  assert.equal(verifyRes.status, 200);
  assert.equal(verifyRes.body.session.authMethod, "otp");

  const pkgsRes = await agent.get("/api/customer/packages");
  assert.equal(pkgsRes.status, 200);
  assert.equal(pkgsRes.body.packages.length, 2);

  // Request another OTP after cooldown and let it expire
  advanceMs(65_000);
  await request(app)
    .post("/api/customer/auth/otp/request")
    .set("Origin", ORIGIN)
    .send({ phone: "0245556666", purpose: "login" });
  advanceMs(11 * 60_000);
  const expiredVerify = await request(app)
    .post("/api/customer/auth/otp/verify")
    .set("Origin", ORIGIN)
    .send({ phone: "0245556666", code: "654321" });
  assert.equal(expiredVerify.status, 401);
});

test("Password reset via OTP revokes other active sessions", async () => {
  const { app, storage, cappedPkg, setOtp, advanceMs } = await setupHarness({ initialOtp: "112233" });
  const purchase = await storage.localRepository.createPurchase({
    packageId: cappedPkg._id,
    phone: "024 333 4444",
    language: "en",
  });

  const oldAgent = request.agent(app);
  const loginRes = await oldAgent
    .post("/api/customer/auth/login")
    .set("Origin", ORIGIN)
    .send({ identifier: purchase.username, password: purchase.password });
  assert.equal(loginRes.status, 200);

  // Verify old session works
  assert.equal((await oldAgent.get("/api/customer/me")).status, 200);

  // Request password reset OTP & confirm
  setOtp("445566");
  advanceMs(61_000);
  const reqReset = await request(app)
    .post("/api/customer/auth/otp/request")
    .set("Origin", ORIGIN)
    .send({ phone: "0243334444", purpose: "password_reset" });
  assert.equal(reqReset.status, 200);

  const confirmRes = await request(app)
    .post("/api/customer/auth/password-reset/confirm")
    .set("Origin", ORIGIN)
    .send({
      phone: "0243334444",
      code: "445566",
      newPassword: "NewResetPassword42",
      username: "kofi.mensah",
    });
  assert.equal(confirmRes.status, 200);

  // Previous session must now be revoked (401)
  assert.equal((await oldAgent.get("/api/customer/me")).status, 401);

  // Can sign in with new username and password
  const newLogin = await request(app)
    .post("/api/customer/auth/login")
    .set("Origin", ORIGIN)
    .send({ identifier: "kofi.mensah", password: "NewResetPassword42" });
  assert.equal(newLogin.status, 200);
});

test("Cross-customer isolation prevents viewing another customer's package usage or notifications", async () => {
  const { app, storage, cappedPkg } = await setupHarness();
  const pA = await storage.localRepository.createPurchase({ packageId: cappedPkg._id, phone: "024 100 0001", language: "en" });
  const pB = await storage.localRepository.createPurchase({ packageId: cappedPkg._id, phone: "024 100 0002", language: "en" });

  const agentA = request.agent(app);
  const agentB = request.agent(app);
  await agentA.post("/api/customer/auth/login").set("Origin", ORIGIN).send({ identifier: pA.username, password: pA.password });
  await agentB.post("/api/customer/auth/login").set("Origin", ORIGIN).send({ identifier: pB.username, password: pB.password });

  const pkgsA = await agentA.get("/api/customer/packages");
  const notifsA = await agentA.get("/api/customer/notifications");
  const pkgAId = pkgsA.body.packages[0].id;
  const notifAId = notifsA.body.notifications[0].id;

  // Customer B cannot filter usage by Customer A's accountId
  const hijackUsage = await agentB.get(`/api/customer/usage?granularity=daily&accountId=${pkgAId}`);
  assert.equal(hijackUsage.status, 403);

  // Customer B cannot mark Customer A's notification read
  const hijackNotif = await agentB
    .patch(`/api/customer/notifications/${notifAId}/read`)
    .set("Origin", ORIGIN);
  assert.equal(hijackNotif.status, 404);
});

test("Router usage accounting handles hotspot/PPPoE deltas, reboot counter resets, downtime, exhaustion, and alert dedupe", async () => {
  const { app, storage, cappedPkg, usageAccountingService, advanceMs } = await setupHarness();
  const purchase = await storage.localRepository.createPurchase({
    packageId: cappedPkg._id,
    phone: "024 777 8888",
    language: "en",
  });

  const MB = 1024 * 1024;
  // Poll 1: Hotspot 40 MB down / 10 MB up (50 MB total)
  await usageAccountingService.reconcileRouterSessions({
    sessions: [
      { sessionId: "hs-1", username: purchase.username, bytesOut: 40 * MB, bytesIn: 10 * MB, uptimeSeconds: 120 },
    ],
    pppoeSessions: [],
  });

  // Poll 2 (same counters): Must NOT double-count
  await usageAccountingService.reconcileRouterSessions({
    sessions: [
      { sessionId: "hs-1", username: purchase.username, bytesOut: 40 * MB, bytesIn: 10 * MB, uptimeSeconds: 180 },
    ],
    pppoeSessions: [],
  });

  const agent = request.agent(app);
  await agent.post("/api/customer/auth/login").set("Origin", ORIGIN).send({ identifier: purchase.username, password: purchase.password });
  let ov = await agent.get("/api/customer/overview");
  assert.equal(ov.body.totals.downloadBytes, 40 * MB);
  assert.equal(ov.body.totals.uploadBytes, 10 * MB);
  assert.equal(ov.body.totals.totalBytes, 50 * MB);
  assert.equal(ov.body.accounting.status, "live");

  // Poll 3: Counter reset after reboot (20 MB down / 5 MB up) + concurrent PPPoE (15 MB down / 5 MB up) => +45 MB => 95 MB total
  const res3 = await usageAccountingService.reconcileRouterSessions({
    sessions: [
      { sessionId: "hs-1", username: purchase.username, bytesOut: 20 * MB, bytesIn: 5 * MB, uptimeSeconds: 30 },
    ],
    pppoeSessions: [
      { sessionId: "ppp-1", username: purchase.username, bytesOut: 15 * MB, bytesIn: 5 * MB, uptimeSeconds: 60 },
    ],
  });
  assert.ok(res3.discrepancies >= 1);

  ov = await agent.get("/api/customer/overview");
  assert.equal(ov.body.totals.totalBytes, 95 * MB);
  assert.equal(ov.body.activePackage.status, "active");

  // Alerts should include data_90 (deduplicated)
  let notifs = await agent.get("/api/customer/notifications?lang=fr");
  assert.ok(notifs.body.notifications.some((n) => n.type === "data_90"));
  assert.ok(notifs.body.notifications.find((n) => n.type === "data_90").title.includes("90%"));

  // Poll 4: Router unavailable — MUST preserve 95 MB (no false zero)
  await usageAccountingService.markAccountingUnavailable("Router timeout");
  ov = await agent.get("/api/customer/overview");
  assert.equal(ov.body.totals.totalBytes, 95 * MB);
  assert.equal(ov.body.accounting.status, "unavailable");

  // Poll 5: Router returns and pushes 10 MB more => 105 MB >= 100 MB => exhausted
  advanceMs(60_000);
  const res5 = await usageAccountingService.reconcileRouterSessions({
    sessions: [
      { sessionId: "hs-1", username: purchase.username, bytesOut: 30 * MB, bytesIn: 5 * MB, uptimeSeconds: 90 },
    ],
    pppoeSessions: [
      { sessionId: "ppp-1", username: purchase.username, bytesOut: 15 * MB, bytesIn: 5 * MB, uptimeSeconds: 120 },
    ],
  });
  assert.equal(res5.exhaustedAccounts.length, 1);

  ov = await agent.get("/api/customer/overview");
  assert.equal(ov.body.activePackage.status, "exhausted");
  assert.equal(ov.body.totals.remainingBytes, 0);

  // Deduplication check: data_exhausted emitted only once
  notifs = await agent.get("/api/customer/notifications?lang=en");
  assert.equal(notifs.body.notifications.filter((n) => n.type === "data_exhausted").length, 1);
});

test("Admin usage endpoints enforce RBAC and expose customer usage and discrepancy status", async () => {
  const { app, storage, cappedPkg, usageAccountingService } = await setupHarness();
  const purchase = await storage.localRepository.createPurchase({
    packageId: cappedPkg._id,
    phone: "024 888 9999",
    language: "en",
  });

  await usageAccountingService.reconcileRouterSessions({
    sessions: [
      { sessionId: "hs-adm", username: purchase.username, bytesOut: 10 * 1024 * 1024, bytesIn: 2 * 1024 * 1024, uptimeSeconds: 60 },
    ],
  });

  // Unauthenticated must be 401
  assert.equal((await request(app).get("/api/admin/data/accounting/status")).status, 401);

  const adminAgent = request.agent(app);
  const adminLogin = await adminAgent
    .post("/api/admin/auth/login")
    .set("Origin", ORIGIN)
    .send({ email: "owner@test.local", password: "StrongAdminPass123!" });
  assert.equal(adminLogin.status, 200);

  const listRes = await adminAgent.get("/api/admin/data/customers?search=888");
  assert.equal(listRes.status, 200);
  assert.equal(listRes.body.customers.length, 1);
  const customerId = listRes.body.customers[0].id;
  assert.equal(listRes.body.customers[0].totalBytesUsed, 12 * 1024 * 1024);

  const usageRes = await adminAgent.get(`/api/admin/data/customers/${customerId}/usage`);
  assert.equal(usageRes.status, 200);
  assert.equal(usageRes.body.overview.totals.totalBytes, 12 * 1024 * 1024);

  const statusRes = await adminAgent.get("/api/admin/data/accounting/status");
  assert.equal(statusRes.status, 200);
  assert.equal(statusRes.body.health.liveCount, 1);
});
