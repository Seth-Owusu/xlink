import assert from "node:assert/strict";
import test from "node:test";
import bcrypt from "bcryptjs";
import request from "supertest";
import { createApp } from "../app.js";
import { createDevelopmentStorage } from "../developmentStorage.js";
import { createNotificationService } from "../notificationService.js";
import { createSystemHealthService, createTelegramClient, redactSecrets } from "../systemHealthService.js";
import { collectGatewayHostMetrics } from "../gatewayAgent.js";

test("redactSecrets strips MongoDB URIs, bot tokens, bearer tokens, and passwords", () => {
  const raw =
    "Failed mongodb+srv://admin:supersecret@cluster0.mongodb.net/xlink " +
    "https://api.telegram.org/bot123456:ABCDEFGHijklmnopqrstuvwxyz1234/getMe " +
    "Bearer sk_live_1234567890abcdef password=MyRealPassword";
  const clean = redactSecrets(raw);
  assert.ok(!clean.includes("supersecret"));
  assert.ok(!clean.includes("ABCDEFGH"));
  assert.ok(!clean.includes("sk_live_1234567890abcdef"));
  assert.ok(!clean.includes("MyRealPassword"));
  assert.ok(clean.includes("[REDACTED]"));
});

test("collectGatewayHostMetrics returns real host stats without throwing", async () => {
  const metrics = await collectGatewayHostMetrics([
    { latestHandshakeSeconds: Math.floor(Date.now() / 1000) - 10 },
    { latestHandshakeSeconds: Math.floor(Date.now() / 1000) - 600 },
  ]);
  assert.ok(metrics);
  assert.ok(typeof metrics.hostname === "string" && metrics.hostname.length > 0);
  assert.ok(metrics.memoryTotalBytes > 0);
  assert.ok(metrics.cpuCores >= 1);
  assert.equal(metrics.activePeers, 1);
  assert.equal(metrics.stalePeers, 1);
});

test("system health API enforces auth, RBAC, honest unconfigured states, alerts, deduplication, history, and test notification safety", async () => {
  const origin = "http://localhost:5173";
  const ownerPassword = "OwnerTestPassword123!";
  const supportPassword = "SupportTestPassword123!";
  const devStorage = createDevelopmentStorage({
    email: "owner@test.local",
    passwordHash: await bcrypt.hash(ownerPassword, 8),
  });
  const supportHash = await bcrypt.hash(supportPassword, 8);
  const supportUser = {
    _id: "support-user-1",
    id: "support-user-1",
    email: "support@test.local",
    role: "support",
    active: true,
    passwordHash: supportHash,
  };
  const wrappedUserRepo = {
    async findByEmail(email) {
      if (email === supportUser.email) return supportUser;
      return devStorage.userRepository.findByEmail(email);
    },
    async findActiveById(id) {
      if (String(id) === supportUser.id) return supportUser;
      return devStorage.userRepository.findActiveById(id);
    },
    async updateLastLogin(id, at) {
      if (String(id) === supportUser.id) return;
      return devStorage.userRepository.updateLastLogin(id, at);
    },
  };

  const notificationService = createNotificationService({ devStorage });
  let mockPaystackStatus = 200;
  let mockTelegramCalls = 0;

  const mockFetch = async (url) => {
    const target = String(url);
    if (target.includes("api.paystack.co")) {
      return new Response(JSON.stringify({ status: mockPaystackStatus === 200 }), {
        status: mockPaystackStatus,
        headers: { "Content-Type": "application/json" },
      });
    }
    if (target.includes("api.telegram.org") && target.endsWith("/getMe")) {
      return new Response(JSON.stringify({ ok: true, result: { username: "xlink_test_bot" } }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    if (target.includes("api.telegram.org") && target.endsWith("/sendMessage")) {
      mockTelegramCalls += 1;
      return new Response(JSON.stringify({ ok: true, result: { message_id: 42 } }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    if (target.includes("api.moolre.com")) {
      return new Response("", { status: 200 });
    }
    return new Response("ok", { status: 200 });
  };

  const telegramClient = createTelegramClient({
    botToken: "123456:fake-test-token-for-unit-tests-only",
    chatId: "987654321",
    fetchImpl: mockFetch,
  });

  const systemHealthService = createSystemHealthService({
    config: {
      paystackSecretKey: "sk_test_mock_key_value",
      routerGatewayEnabled: false,
      allowedOrigins: [origin],
    },
    devStorage,
    isMongoConnected: () => false,
    notificationService,
    telegramClient,
    fetchImpl: mockFetch,
    dnsLookup: async () => ({ address: "93.184.216.34" }),
    tlsCheck: async () => ({
      ok: true,
      valid: true,
      daysRemaining: 60,
      validFrom: new Date().toISOString(),
      validTo: new Date(Date.now() + 60 * 86400 * 1000).toISOString(),
      issuer: "Test CA",
      errorCode: null,
      message: "Valid TLS certificate (60 day(s) remaining).",
    }),
    historyWriteIntervalMs: 0,
  });

  const app = createApp({
    allowedOrigins: [origin],
    sessionSecret: "unit-test-session-secret-with-more-than-32-chars",
    secureCookies: false,
    userRepository: wrappedUserRepo,
    devStorage,
    localRepository: devStorage.localRepository,
    notificationService,
    systemHealthService,
    isDatabaseReady: () => true,
  });

  // 1. Unauthenticated caller must be rejected
  const unauthRes = await request(app).get("/api/admin/system-health/overview");
  assert.equal(unauthRes.status, 401);

  // 2. Sign in as support user -> can read overview, cannot mutate
  const supportAgent = request.agent(app);
  const supportLogin = await supportAgent
    .post("/api/admin/auth/login")
    .set("Origin", origin)
    .send({ email: supportUser.email, password: supportPassword });
  assert.equal(supportLogin.status, 200);

  const supportOverview = await supportAgent.get("/api/admin/system-health/overview");
  assert.equal(supportOverview.status, 200);
  const vpsForSupport = supportOverview.body.components.find((c) => c.key === "vps_server");
  assert.equal(vpsForSupport.details.publicIp, null);
  // In-memory database must NOT be falsely marked operational
  const dbComp = supportOverview.body.components.find((c) => c.key === "database");
  assert.equal(dbComp.status, "degraded");
  assert.equal(dbComp.errorCode, "in_memory_fallback");
  // Unconfigured gateway must be not_configured
  const gwComp = supportOverview.body.components.find((c) => c.key === "gateway_agent");
  assert.equal(gwComp.status, "not_configured");
  // Never leak telegram token
  const rawJson = JSON.stringify(supportOverview.body);
  assert.ok(!rawJson.includes("fake-test-token-for-unit-tests-only"));
  assert.ok(!rawJson.includes("sk_test_mock_key_value"));

  const supportCheck = await supportAgent
    .post("/api/admin/system-health/check")
    .set("Origin", origin);
  assert.equal(supportCheck.status, 403);

  // 3. Sign in as owner -> full access
  const ownerAgent = request.agent(app);
  const ownerLogin = await ownerAgent
    .post("/api/admin/auth/login")
    .set("Origin", origin)
    .send({ email: "owner@test.local", password: ownerPassword });
  assert.equal(ownerLogin.status, 200);

  // Simulate Paystack outage -> triggers critical incident & deduplicates on repeated checks
  mockPaystackStatus = 401;
  const failCheck1 = await ownerAgent
    .post("/api/admin/system-health/check")
    .set("Origin", origin);
  assert.equal(failCheck1.status, 200);
  const paystackFail = failCheck1.body.components.find((c) => c.key === "payments_paystack");
  assert.equal(paystackFail.status, "offline");
  assert.equal(paystackFail.errorCode, "invalid_credentials");

  const telegramAfterFirstFail = mockTelegramCalls;
  const failCheck2 = await ownerAgent
    .post("/api/admin/system-health/check")
    .set("Origin", origin);
  assert.equal(failCheck2.status, 200);

  const alertsRes = await ownerAgent.get("/api/admin/system-health/alerts?status=active");
  assert.equal(alertsRes.status, 200);
  const paystackAlerts = alertsRes.body.alerts.filter((a) => a.componentKey === "payments_paystack");
  assert.equal(paystackAlerts.length, 1);
  assert.equal(paystackAlerts[0].occurrences, 2);
  // Cooldown prevents repeated notification spam for same incident
  assert.equal(mockTelegramCalls, telegramAfterFirstFail);

  // Acknowledge alert
  const ackRes = await ownerAgent
    .post(`/api/admin/system-health/alerts/${paystackAlerts[0].id}/acknowledge`)
    .set("Origin", origin);
  assert.equal(ackRes.status, 200);
  assert.equal(ackRes.body.alert.status, "acknowledged");

  // Recover Paystack -> alert auto-resolves
  mockPaystackStatus = 200;
  const recoverCheck = await ownerAgent
    .post("/api/admin/system-health/check")
    .set("Origin", origin);
  assert.equal(recoverCheck.status, 200);
  assert.equal(
    recoverCheck.body.components.find((c) => c.key === "payments_paystack").status,
    "operational",
  );
  const resolvedRes = await ownerAgent.get("/api/admin/system-health/alerts?status=resolved");
  assert.equal(resolvedRes.status, 200);
  assert.ok(resolvedRes.body.alerts.some((a) => a.componentKey === "payments_paystack" && a.autoResolved));

  // History & uptime stats recorded honestly
  const historyRes = await ownerAgent.get("/api/admin/system-health/history?range=24h&componentKey=payments_paystack");
  assert.equal(historyRes.status, 200);
  assert.ok(historyRes.body.checks.length >= 3);
  assert.ok(typeof historyRes.body.uptimeByComponent.payments_paystack.uptimePercent === "number");

  // Test notification requires explicit confirmation
  const unconfirmed = await ownerAgent
    .post("/api/admin/system-health/test-notification")
    .set("Origin", origin)
    .send({ channel: "telegram" });
  assert.equal(unconfirmed.status, 400);

  const confirmedTest = await ownerAgent
    .post("/api/admin/system-health/test-notification")
    .set("Origin", origin)
    .send({ channel: "telegram", confirmed: true });
  assert.equal(confirmedTest.status, 200);
  assert.equal(confirmedTest.body.sent, true);

  // Preferences validation rejects invalid thresholds
  const badPrefs = await ownerAgent
    .patch("/api/admin/system-health/alerts/preferences")
    .set("Origin", origin)
    .send({ memoryWarningPercent: 95, memoryCriticalPercent: 80 });
  assert.equal(badPrefs.status, 400);

  const goodPrefs = await ownerAgent
    .patch("/api/admin/system-health/alerts/preferences")
    .set("Origin", origin)
    .send({ cooldownMinutes: 30, memoryWarningPercent: 75, memoryCriticalPercent: 90 });
  assert.equal(goodPrefs.status, 200);
  assert.equal(goodPrefs.body.preferences.cooldownMinutes, 30);

  // Reject unsupported router diagnostic action
  const badRouterAction = await ownerAgent
    .post("/api/admin/system-health/routers/nonexistent/actions")
    .set("Origin", origin)
    .send({ action: "exec_shell" });
  assert.equal(badRouterAction.status, 400);
});
