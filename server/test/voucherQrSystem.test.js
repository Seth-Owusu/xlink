import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { test } from "node:test";
import bcrypt from "bcryptjs";
import request from "supertest";
import { createApp } from "../app.js";
import { createDevelopmentStorage } from "../developmentStorage.js";
import { createCustomerAuthService } from "../customerAuth.js";
import { createUsageAccountingService } from "../usageAccounting.js";
import { createVoucherService } from "../voucherService.js";

const TEST_ORIGIN = "http://localhost:5173";
const TEST_ADMIN_EMAIL = "owner@xlink.test";
const TEST_ADMIN_PASS = "StrongOwnerPass1234!";
const TEST_SECRET = "test-signing-secret-with-at-least-32-chars!!";

async function buildTestServer() {
  const passwordHash = await bcrypt.hash(TEST_ADMIN_PASS, 4);
  const devStorage = createDevelopmentStorage({
    email: TEST_ADMIN_EMAIL,
    passwordHash,
  });
  const customerAuthService = createCustomerAuthService({
    devStorage,
    credentialEncryptionKey: TEST_SECRET,
  });
  const usageAccountingService = createUsageAccountingService({
    devStorage,
  });
  const voucherService = createVoucherService({
    signingSecret: TEST_SECRET,
    portalBaseUrl: TEST_ORIGIN,
    devStorage,
    isDbReady: () => false,
    customerAuthService,
  });

  const app = createApp({
    allowedOrigins: [TEST_ORIGIN],
    sessionSecret: TEST_SECRET,
    secureCookies: false,
    devStorage,
    localRepository: devStorage.localRepository,
    userRepository: devStorage.userRepository,
    adminPackageRepository: devStorage.adminPackageRepository,
    packageRepository: devStorage.packageRepository,
    routerRepository: devStorage.routerRepository,
    auditRepository: devStorage.auditRepository,
    customerAuthService,
    usageAccountingService,
    voucherService,
    isDatabaseReady: () => true,
    databaseType: "in-memory",
    allowMissingSessionStore: true,
  });

  const adminAgent = request.agent(app);
  const loginRes = await adminAgent
    .post("/api/admin/auth/login")
    .set("Origin", TEST_ORIGIN)
    .send({ email: TEST_ADMIN_EMAIL, password: TEST_ADMIN_PASS });
  assert.equal(loginRes.status, 200, "Admin login should succeed");

  const pkgRes = await adminAgent.get("/api/packages");
  assert.equal(pkgRes.status, 200);
  assert.ok(pkgRes.body.length > 0, "Should have seeded packages");

  return { app, adminAgent, devStorage, voucherService, packageId: pkgRes.body[0].id };
}

function extractTokenFromUrl(qrLoginUrl) {
  const u = new URL(qrLoginUrl, TEST_ORIGIN);
  return u.searchParams.get("qr");
}

function decodeQrPayload(token) {
  const [encoded] = token.split(".");
  return JSON.parse(Buffer.from(encoded, "base64url").toString("utf8"));
}

test("XLINK Voucher & QR System: full lifecycle and security guarantees", async () => {
  const { app, adminAgent, devStorage, voucherService, packageId } = await buildTestServer();

  // 1. Admin generates bulk vouchers with QR login codes (no plaintext password inside QR payload)
  const genRes = await adminAgent
    .post("/api/admin/data/vouchers/generate")
    .set("Origin", TEST_ORIGIN)
    .send({ packageId, quantity: 3, usageLimit: 1 });
  assert.equal(genRes.status, 201);
  assert.equal(genRes.body.vouchers.length, 3);

  const [v1, v2, v3] = genRes.body.vouchers;
  assert.match(v1.voucherCode, /^XL-[A-Z0-9]{4}-[A-Z0-9]{4}$/);
  assert.equal(v1.username, v1.voucherCode, "Username must act as the voucher code");
  assert.ok(v1.username && v1.password);
  assert.ok(v1.qrDataUrl.startsWith("data:image/png;base64,"));
  const v1QrToken = extractTokenFromUrl(v1.qrLoginUrl);
  assert.ok(v1QrToken);
  const v1QrPayload = decodeQrPayload(v1QrToken);
  assert.equal(v1QrPayload.password, undefined, "QR token must NOT contain plaintext password");
  assert.ok(!v1QrToken.includes(v1.password), "QR token string must NOT include password");

  // 2. Wrong password rejected (401)
  const badPassRes = await request(app)
    .post("/api/vouchers/auth/voucher")
    .set("Origin", TEST_ORIGIN)
    .send({ voucherCode: v1.voucherCode, password: "WRONGPASSWORD1" });
  assert.equal(badPassRes.status, 401);

  // 3. Option A: Voucher code + password login succeeds, reports routerConfirmed=false in local simulation
  const voucherLoginRes = await request(app)
    .post("/api/vouchers/auth/voucher")
    .set("Origin", TEST_ORIGIN)
    .send({ voucherCode: v1.voucherCode, password: v1.password });
  assert.equal(voucherLoginRes.status, 200);
  assert.equal(voucherLoginRes.body.authenticated, true);
  assert.equal(voucherLoginRes.body.mode, "local-simulation");
  assert.equal(voucherLoginRes.body.routerConfirmed, false);
  assert.ok(voucherLoginRes.body.account?.id);

  // 4. Replay/reuse of already redeemed single-use voucher rejected (409)
  const reuseVoucherRes = await request(app)
    .post("/api/vouchers/auth/voucher")
    .set("Origin", TEST_ORIGIN)
    .send({ voucherCode: v1.voucherCode, password: v1.password });
  assert.equal(reuseVoucherRes.status, 409);

  // 5. Option B: Username + password login on unused voucher succeeds
  const credLoginRes = await request(app)
    .post("/api/vouchers/auth/credentials")
    .set("Origin", TEST_ORIGIN)
    .send({ username: v2.username, password: v2.password });
  assert.equal(credLoginRes.status, 200);
  assert.equal(credLoginRes.body.authenticated, true);
  assert.equal(credLoginRes.body.account?.username, v2.username);

  // 6. Customer purchase creates linked voucher sharing the same customer identity across repeat purchases
  const buy1 = await request(app)
    .post("/api/local/checkout")
    .set("Origin", TEST_ORIGIN)
    .send({ packageId, phone: "0241234567", language: "en" });
  assert.equal(buy1.status, 201);
  assert.ok(buy1.body.voucher?.voucherCode);
  assert.ok(buy1.body.voucher?.qrDataUrl?.startsWith("data:image/png;base64,"));

  const buy2 = await request(app)
    .post("/api/local/checkout")
    .set("Origin", TEST_ORIGIN)
    .send({ packageId, phone: "0241234567", language: "en" });
  assert.equal(buy2.status, 201);
  assert.equal(buy1.body.customerId, buy2.body.customerId, "Repeat purchase must reuse same customer identity");

  // 7. Option C: Signed QR login token authenticates successfully on purchased voucher
  const pQrToken = extractTokenFromUrl(buy1.body.voucher.qrLoginUrl);
  const qrRes = await request(app)
    .post("/api/vouchers/auth/qr")
    .set("Origin", TEST_ORIGIN)
    .send({ token: pQrToken });
  assert.equal(qrRes.status, 200);
  assert.equal(qrRes.body.authenticated, true);
  assert.equal(qrRes.body.authMethod, "qr");
  assert.equal(qrRes.body.routerConfirmed, false);

  // 8. Replay/reuse of single-use QR login token rejected (409)
  const qrReplayRes = await request(app)
    .post("/api/vouchers/auth/qr")
    .set("Origin", TEST_ORIGIN)
    .send({ token: pQrToken });
  assert.equal(qrReplayRes.status, 409);

  // 9. Tampered QR token rejected (401)
  const tampered = `${pQrToken.slice(0, -2)}ZZ`;
  const tamperRes = await request(app)
    .post("/api/vouchers/auth/qr")
    .set("Origin", TEST_ORIGIN)
    .send({ token: tampered });
  assert.equal(tamperRes.status, 401);

  // 10. Expired signed QR token rejected (403)
  const expiredPayload = Buffer.from(JSON.stringify({
    v: 1,
    vid: v3.id,
    jti: "expired-test-jti",
    ver: 1,
    exp: Math.floor(Date.now() / 1000) - 60,
  })).toString("base64url");
  const expiredSig = createHmac("sha256", TEST_SECRET).update(expiredPayload).digest("base64url");
  const expQrRes = await request(app)
    .post("/api/vouchers/auth/qr")
    .set("Origin", TEST_ORIGIN)
    .send({ token: `${expiredPayload}.${expiredSig}` });
  assert.equal(expQrRes.status, 403);

  // 11. Regenerating QR invalidates old QR token while new QR token works via /api/customer/auth/qr
  const v3OldToken = extractTokenFromUrl(v3.qrLoginUrl);
  const regenRes = await adminAgent
    .post(`/api/admin/data/vouchers/${v3.id}/qr/regenerate`)
    .set("Origin", TEST_ORIGIN);
  assert.equal(regenRes.status, 200);
  const v3NewToken = extractTokenFromUrl(regenRes.body.qrLoginUrl);

  const oldQrAfterRegen = await request(app)
    .post("/api/vouchers/auth/qr")
    .set("Origin", TEST_ORIGIN)
    .send({ token: v3OldToken });
  assert.equal(oldQrAfterRegen.status, 403);

  const newQrCustomerAuth = await request(app)
    .post("/api/customer/auth/qr")
    .set("Origin", TEST_ORIGIN)
    .send({ token: v3NewToken });
  assert.equal(newQrCustomerAuth.status, 200);
  assert.equal(newQrCustomerAuth.body.authenticated, true);

  // 12. Revoking QR token and revoking voucher block future auth
  const revBatch = await adminAgent
    .post("/api/admin/data/vouchers/generate")
    .set("Origin", TEST_ORIGIN)
    .send({ packageId, quantity: 1 });
  const vRev = revBatch.body.vouchers[0];
  const vRevToken = extractTokenFromUrl(vRev.qrLoginUrl);

  const revokeQrRes = await adminAgent
    .post(`/api/admin/data/vouchers/${vRev.id}/qr/revoke`)
    .set("Origin", TEST_ORIGIN);
  assert.equal(revokeQrRes.status, 200);

  const revokedQrAttempt = await request(app)
    .post("/api/vouchers/auth/qr")
    .set("Origin", TEST_ORIGIN)
    .send({ token: vRevToken });
  assert.equal(revokedQrAttempt.status, 403);

  const revokeVoucherRes = await adminAgent
    .post(`/api/admin/data/vouchers/${vRev.id}/revoke`)
    .set("Origin", TEST_ORIGIN);
  assert.equal(revokeVoucherRes.status, 200);

  const revokedVoucherAttempt = await request(app)
    .post("/api/vouchers/auth/voucher")
    .set("Origin", TEST_ORIGIN)
    .send({ voucherCode: vRev.voucherCode, password: vRev.password });
  assert.equal(revokedVoucherAttempt.status, 403);

  // 13. Expired voucher denial (real expiry clock)
  const expBatch = await voucherService.generateVoucherBatch({
    packageId,
    quantity: 1,
    expiresAt: new Date(Date.now() + 200).toISOString(),
    actorId: "test-admin",
    origin: TEST_ORIGIN,
  });
  const vExp = expBatch.vouchers[0];
  await new Promise((resolve) => setTimeout(resolve, 260));
  const expiredVoucherAttempt = await request(app)
    .post("/api/vouchers/auth/voucher")
    .set("Origin", TEST_ORIGIN)
    .send({ voucherCode: vExp.voucherCode, password: vExp.password });
  assert.equal(expiredVoucherAttempt.status, 403);

  // 14. Admin list, detail, and audit endpoints NEVER leak passwordHash, tokenHash, qrTokenHash, or passwords
  const listRes = await adminAgent.get("/api/admin/data/vouchers");
  assert.equal(listRes.status, 200);
  const listJson = JSON.stringify(listRes.body);
  assert.ok(!listJson.includes("passwordHash"));
  assert.ok(!listJson.includes("qrTokenHash"));
  assert.ok(!listJson.includes("tokenHash"));
  assert.ok(!listJson.includes(v1.password));

  const detailRes = await adminAgent.get(`/api/admin/data/vouchers/${v1.id}`);
  assert.equal(detailRes.status, 200);
  const detailJson = JSON.stringify(detailRes.body);
  assert.ok(!detailJson.includes("passwordHash"));
  assert.ok(!detailJson.includes("qrTokenHash"));
  assert.ok(!detailJson.includes("tokenHash"));
  assert.ok(!detailJson.includes(v1.password));
  assert.ok(Array.isArray(detailRes.body.voucher.redemptionAttempts));
  assert.ok(detailRes.body.voucher.redemptionAttempts.length >= 2, "Should record denied and successful attempts");
});
