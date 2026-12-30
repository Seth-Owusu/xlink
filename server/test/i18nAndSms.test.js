import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import request from "supertest";
import { createApp } from "../app.js";
import { createDevelopmentStorage } from "../developmentStorage.js";
import { createNotificationService } from "../notificationService.js";
import { createSmsService } from "../smsService.js";
import { validateSmsAndLanguageSettings } from "../adminSmsRoutes.js";
import {
  buildAutomatedSms,
  buildPurchaseSmsMessage,
  DEFAULT_SMS_TEMPLATES,
  estimateSmsSegments,
  mergeSmsTemplates,
  normalizeGhanaPhone,
  normalizeLanguage,
  renderSmsTemplate,
} from "../smsTemplates.js";

test("normalizeLanguage and normalizeGhanaPhone handle valid and invalid inputs", () => {
  assert.equal(normalizeLanguage("en"), "en");
  assert.equal(normalizeLanguage("en-GB"), "en");
  assert.equal(normalizeLanguage("fr"), "fr");
  assert.equal(normalizeLanguage("fr-FR"), "fr");
  assert.equal(normalizeLanguage("es", "en"), "en");
  assert.equal(normalizeLanguage(null, "fr"), "fr");

  assert.equal(normalizeGhanaPhone("0241234567"), "+233241234567");
  assert.equal(normalizeGhanaPhone("+233 24 123 4567"), "+233241234567");
  assert.equal(normalizeGhanaPhone("233551234567"), "+233551234567");
  assert.equal(normalizeGhanaPhone("12345"), null);
  assert.equal(normalizeGhanaPhone("+14155551234"), null);
  assert.equal(normalizeGhanaPhone(""), null);
});

test("all 9 automated and 6 admin EN/FR SMS templates render without translating dynamic values", () => {
  const automatedKeys = [
    "payment_success",
    "voucher_purchase",
    "login_credentials",
    "subscription_activation",
    "expiry_reminder",
    "subscription_expired",
    "payment_failure",
    "account_suspension",
    "account_reactivation",
  ];
  const adminKeys = [
    "admin_payment_confirmation",
    "admin_subscription_expiry",
    "admin_special_announcement",
    "admin_service_interruption",
    "admin_maintenance",
    "admin_promotion",
  ];

  assert.equal(DEFAULT_SMS_TEMPLATES.length, 21);
  for (const key of [...automatedKeys, ...adminKeys]) {
    const tpl = DEFAULT_SMS_TEMPLATES.find((t) => t.key === key);
    assert.ok(tpl, `Missing template ${key}`);
    assert.ok(tpl.en.trim().length > 10, `English template ${key} is empty`);
    assert.ok(tpl.fr.trim().length > 10, `French template ${key} is empty`);
  }

  const vars = {
    brand: "XLINK HOTSPOT",
    name: "Kwame Mensah",
    packageName: "Daily Pass",
    amount: "GHS 5.00",
    reference: "XLK-2026-9999",
    voucherCode: "VCH-AB12-CD34",
    username: "user_8811",
    password: "pw_7722",
    expiresAt: "29/12/2026 18:00",
    date: "30/12/2026",
    details: "Maintenance 01:00-02:00",
  };

  const frPurchase = buildPurchaseSmsMessage({
    templates: DEFAULT_SMS_TEMPLATES,
    language: "fr",
    ...vars,
    amountPesewas: 500,
  });
  assert.match(frPurchase, /user_8811/);
  assert.match(frPurchase, /pw_7722/);
  assert.match(frPurchase, /XLK-2026-9999/);
  assert.match(frPurchase, /Identifiant/);

  const frVoucher = buildAutomatedSms({
    templates: DEFAULT_SMS_TEMPLATES,
    key: "voucher_purchase",
    language: "fr",
    variables: vars,
  });
  assert.match(frVoucher, /VCH-AB12-CD34/);
  assert.match(frVoucher, /XLK-2026-9999/);

  const merged = mergeSmsTemplates([{ key: "admin_promotion", en: "Custom EN {{details}}", fr: "Perso FR {{details}}" }]);
  const custom = merged.find((t) => t.key === "admin_promotion");
  assert.equal(renderSmsTemplate(custom.fr, { details: "50% off" }), "Perso FR 50% off");

  assert.equal(estimateSmsSegments("Hello").encoding, "GSM-7");
  assert.equal(estimateSmsSegments("Hello").segments, 1);
  assert.equal(estimateSmsSegments("Café").encoding, "UCS-2");
});

test("smsService prevents duplicate sends, retries transient errors only, and logs sms_failed notifications", async () => {
  const devStorage = createDevelopmentStorage({ email: "owner@test.local", passwordHash: "hashed-pw" });
  const notificationService = createNotificationService({ devStorage });

  let calls = 0;
  const transientSender = async () => {
    calls += 1;
    if (calls === 1) throw new Error("SMS provider request failed: timeout");
    return { status: "sent", providerReference: "moolre-ok-1" };
  };

  const smsService = createSmsService({
    smsSender: { send: transientSender },
    devStorage,
    notificationService,
    maxRetries: 2,
    retryDelayMs: 1,
    batchChunkSize: 2,
    batchDelayMs: 1,
  });

  const first = await smsService.sendSingle({
    to: "0240001122",
    message: "Your code is 1234",
    language: "fr",
    idempotencyKey: "dedupe-key-1",
    source: "individual",
  });
  assert.equal(first.duplicate, false);
  assert.equal(first.record.status, "sent");
  assert.equal(first.record.attemptCount, 2);
  assert.equal(first.record.recipientPhone, "+233240001122");
  assert.equal(first.record.providerReference, "moolre-ok-1");

  // Duplicate idempotency key must NOT call provider again
  const second = await smsService.sendSingle({
    to: "0240001122",
    message: "Your code is 1234",
    language: "fr",
    idempotencyKey: "dedupe-key-1",
    source: "individual",
  });
  assert.equal(second.duplicate, true);
  assert.equal(calls, 2);

  // Permanent error should NOT retry and MUST create sms_failed notification
  let permanentCalls = 0;
  const permanentFailService = createSmsService({
    smsSender: {
      send: async () => {
        permanentCalls += 1;
        throw new Error("Invalid sender ID");
      },
    },
    devStorage,
    notificationService,
    maxRetries: 2,
    retryDelayMs: 1,
  });

  const failed = await permanentFailService.sendSingle({
    to: "+233240009988",
    message: "Permanent fail test",
    language: "en",
    idempotencyKey: "perm-fail-1",
  });
  assert.equal(failed.record.status, "failed");
  assert.equal(permanentCalls, 1);

  const ownerNotifs = await notificationService.listForAdmin({ id: "owner-1", role: "owner" });
  assert.ok(ownerNotifs.items.some((n) => n.type === "sms_failed"));

  // Bulk send batches and respects idempotency key
  let bulkCalls = 0;
  const bulkService = createSmsService({
    smsSender: {
      send: async ({ to }) => {
        bulkCalls += 1;
        return { status: "sent", providerReference: `ref-${to}` };
      },
    },
    devStorage,
    notificationService,
    batchChunkSize: 2,
    batchDelayMs: 1,
  });

  const recipients = [
    { id: "c1", phoneNumber: "+233240000001", name: "Ama", preferredLanguage: "en" },
    { id: "c2", phoneNumber: "+233240000002", name: "Kofi", preferredLanguage: "fr" },
    { id: "c3", phoneNumber: "+233240000003", name: "Yaa", preferredLanguage: "en" },
  ];
  const bulk1 = await bulkService.sendBulk({
    recipients,
    languageMode: "customer",
    messageEn: "Hello {{name}}",
    messageFr: "Bonjour {{name}}",
    idempotencyKey: "bulk-idem-1",
  });
  assert.equal(bulk1.batch.recipientCount, 3);
  assert.equal(bulk1.batch.sentCount, 3);
  assert.equal(bulkCalls, 3);

  const bulk2 = await bulkService.sendBulk({
    recipients,
    languageMode: "customer",
    messageEn: "Hello {{name}}",
    messageFr: "Bonjour {{name}}",
    idempotencyKey: "bulk-idem-1",
  });
  assert.equal(bulk2.duplicate, true);
  assert.equal(bulkCalls, 3);

  // Provider status honestly reports limitations
  const status = smsService.getProviderStatus();
  assert.equal(status.deliveryConfirmationSupported, false);
  assert.equal(status.balanceCheckSupported, false);
  assert.equal(status.costReportingSupported, false);
});

test("notificationService handles dedupe, per-admin read/archive/delete, and role scoping", async () => {
  const devStorage = createDevelopmentStorage({ email: "owner@test.local", passwordHash: "hashed-pw" });
  const service = createNotificationService({ devStorage });

  const owner = { id: "admin-owner", role: "owner" };
  const support = { id: "admin-support", role: "support" };

  const n1 = await service.create({
    type: "payment_success",
    severity: "low",
    title: "Payment received",
    message: "GHS 5.00 received.",
    link: "/admin/payments",
    dedupeKey: "pay:123",
  });
  const n1Dup = await service.create({
    type: "payment_success",
    severity: "low",
    title: "Payment received duplicate",
    message: "Should dedupe.",
    dedupeKey: "pay:123",
  });
  assert.equal(n1.id, n1Dup.id);

  await service.create({
    type: "security",
    severity: "high",
    title: "Owner security alert",
    message: "Sensitive event.",
    recipientRoles: ["owner"],
  });

  // Owner sees both, support sees only payment_success
  const ownerList = await service.listForAdmin(owner);
  const supportList = await service.listForAdmin(support);
  assert.equal(ownerList.items.length, 2);
  assert.equal(supportList.items.length, 1);

  // Marking read for owner does not mark read for support
  await service.updateReadState(n1.id, owner, true);
  assert.equal(await service.getUnreadCount(owner), 1);
  assert.equal(await service.getUnreadCount(support), 1);

  // Mark all read for owner
  await service.markAllRead(owner);
  assert.equal(await service.getUnreadCount(owner), 0);

  // Archive hides from default view and shows in archived view
  await service.archive(n1.id, owner, true);
  const afterArchive = await service.listForAdmin(owner, { filter: "all" });
  const archivedView = await service.listForAdmin(owner, { filter: "archived" });
  assert.equal(afterArchive.items.length, 1);
  assert.equal(archivedView.items.length, 1);

  // Delete hides only for owner
  await service.remove(n1.id, owner);
  assert.equal((await service.listForAdmin(owner, { filter: "archived" })).items.length, 0);
  assert.equal((await service.listForAdmin(support)).items.length, 1);
});

test("validateSmsAndLanguageSettings enforces strict enums and bounds", () => {
  assert.doesNotThrow(() =>
    validateSmsAndLanguageSettings({
      defaultLanguage: "fr",
      supportedLanguages: ["en", "fr"],
      smsPermissions: { allowAdministratorSend: true, allowSupportSend: false, allowBulkSend: true },
      smsRules: { paymentSuccess: true, expiryReminder: false },
      notificationPreferences: { lowVoucherThreshold: 15, lowSmsBalanceThreshold: 50, expiryReminderHours: 4 },
      smsTemplates: [{ key: "admin_promotion", en: "Promo EN", fr: "Promo FR" }],
    }),
  );

  assert.throws(() => validateSmsAndLanguageSettings({ defaultLanguage: "de" }));
  assert.throws(() => validateSmsAndLanguageSettings({ supportedLanguages: [] }));
  assert.throws(() => validateSmsAndLanguageSettings({ smsPermissions: { badKey: true } }));
  assert.throws(() => validateSmsAndLanguageSettings({ notificationPreferences: { lowVoucherThreshold: 0 } }));
  assert.throws(() => validateSmsAndLanguageSettings({ smsTemplates: [{ key: "x", en: "", fr: "ok" }] }));
});

test("local checkout persists customer preferredLanguage without requiring email and exposes site language settings", async () => {
  const devStorage = createDevelopmentStorage({ email: "owner@test.local", passwordHash: "hashed-pw" });
  const notificationService = createNotificationService({ devStorage });
  const smsService = createSmsService({ devStorage, notificationService });
  const app = createApp({
    devStorage,
    notificationService,
    smsService,
    sessionSecret: "test-session-secret-that-is-at-least-32-chars",
    allowedOrigins: ["http://localhost:3000"],
    isDbReady: () => false,
    packageRepository: devStorage.packageRepository,
    localRepository: devStorage.localRepository,
    siteSettingsRepository: devStorage.siteSettingsRepository,
    paystackSecretKey: "",
    publicSiteUrl: "http://localhost:3000",
    localAdminEmail: "owner@test.local",
    localAdminPassword: "TestPassword123!",
  });

  const siteSettingsRes = await request(app).get("/api/public/site-settings");
  assert.equal(siteSettingsRes.status, 200);
  assert.equal(siteSettingsRes.body.defaultLanguage, "en");
  assert.deepEqual(siteSettingsRes.body.supportedLanguages, ["en", "fr"]);

  const packages = await devStorage.packageRepository.listEnabled();
  assert.ok(packages.length > 0, "Expected seeded local packages");
  const pkgId = String(packages[0]._id ?? packages[0].id);

  const checkoutRes = await request(app)
    .post("/api/local/checkout")
    .set("Origin", "http://localhost:3000")
    .send({ packageId: pkgId, phone: "0241112233", language: "fr" });
  assert.equal(checkoutRes.status, 201);
  assert.ok(checkoutRes.body.purchase?.reference || checkoutRes.body.reference);

  const customers = devStorage.devData.getCustomers().customers;
  const created = customers.find((c) => c.phoneNumber === "+233241112233");
  assert.ok(created, "Customer should be created without requiring email");
  assert.equal(created.preferredLanguage, "fr");
});

test("frontend i18n dictionary has matching non-empty EN and FR keys", () => {
  const source = fs.readFileSync(path.resolve("src/i18n.tsx"), "utf8");
  const enStart = source.indexOf("const EN_MESSAGES = {");
  const frStart = source.indexOf("const FR_MESSAGES");
  const dictEnd = source.indexOf("export const PORTAL_DICTIONARIES");
  assert.ok(enStart >= 0 && frStart > enStart && dictEnd > frStart);

  const enBlock = source.slice(enStart, frStart);
  const frBlock = source.slice(frStart, dictEnd);
  const extractKeys = (block) => {
    const keys = [];
    const regex = /^\s{2}"([a-zA-Z0-9_.]+)"\s*:/gm;
    let match;
    while ((match = regex.exec(block)) !== null) {
      keys.push(match[1]);
    }
    return keys;
  };

  const enKeys = extractKeys(enBlock);
  const frKeys = new Set(extractKeys(frBlock));
  assert.ok(enKeys.length >= 80, `Expected rich EN dictionary, found ${enKeys.length} keys`);
  for (const key of enKeys) {
    assert.ok(frKeys.has(key), `Missing French translation for key '${key}' in src/i18n.tsx`);
  }
});
