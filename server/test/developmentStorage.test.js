import assert from "node:assert/strict";
import bcrypt from "bcryptjs";
import { test } from "node:test";
import request from "supertest";
import { createApp } from "../app.js";
import { createDevelopmentStorage } from "../developmentStorage.js";

test("in-memory development mode supports local admin and package management", async () => {
  const storage = createDevelopmentStorage({
    email: "owner@localhost.test",
    passwordHash: await bcrypt.hash("development-password", 4),
  });
  const app = createApp({
    ...storage,
    allowedOrigins: ["http://localhost:5173"],
    sessionSecret: "test-session-secret-with-at-least-32-characters",
    databaseType: "in-memory",
    isDatabaseReady: () => true,
  });

  const health = await request(app).get("/api/health");
  assert.equal(health.status, 200);
  assert.equal(health.body.database, "in-memory");

  const publicPackages = await request(app).get("/api/packages");
  assert.equal(publicPackages.status, 200);
  assert.equal(publicPackages.body.length, 3);
  assert.equal((await request(app).get("/api/public/runtime")).body.localSimulation, true);

  const agent = request.agent(app);
  const login = await agent
    .post("/api/admin/auth/login")
    .set("Origin", "http://localhost:5173")
    .send({ email: "owner@localhost.test", password: "development-password" });
  assert.equal(login.status, 200);

  const create = await agent
    .post("/api/admin/packages")
    .set("Origin", "http://localhost:5173")
    .send({ name: "Test Pass", pricePesewas: 900, durationSeconds: 86400 });
  assert.equal(create.status, 201);

  const packageId = create.body.package.id;
  const update = await agent
    .patch(`/api/admin/packages/${packageId}`)
    .set("Origin", "http://localhost:5173")
    .send({ name: "Updated Test Pass" });
  assert.equal(update.status, 200);
  assert.equal(update.body.package.name, "Updated Test Pass");

  const disable = await agent
    .delete(`/api/admin/packages/${packageId}`)
    .set("Origin", "http://localhost:5173");
  assert.equal(disable.status, 200);
  assert.equal(disable.body.package.enabled, false);
  assert.deepEqual(
    storage.auditEvents.map((entry) => entry.action),
    ["package.create", "package.update", "package.disable"],
  );
});

test("customers can send support messages for admins to read and mark read", async () => {
  const storage = createDevelopmentStorage({
    email: "owner@localhost.test",
    passwordHash: await bcrypt.hash("development-password", 4),
  });
  const app = createApp({
    ...storage,
    allowedOrigins: ["http://localhost:5173"],
    sessionSecret: "test-session-secret-with-at-least-32-characters",
    databaseType: "in-memory",
  });

  const customerResponse = await request(app)
    .post("/api/customer-messages")
    .set("Origin", "http://localhost:5173")
    .send({
      name: "Alex Customer",
      phone: "+233 24 123 4567",
      message: "I need help connecting to Wi-Fi.",
    });
  assert.equal(customerResponse.status, 201);

  const invalidMessage = await request(app)
    .post("/api/customer-messages")
    .set("Origin", "http://localhost:5173")
    .send({ name: "A", phone: "123", message: "Help" });
  assert.equal(invalidMessage.status, 400);

  const admin = request.agent(app);
  await admin
    .post("/api/admin/auth/login")
    .set("Origin", "http://localhost:5173")
    .send({ email: "owner@localhost.test", password: "development-password" });
  const inbox = await admin.get("/api/admin/data/customer-messages");
  assert.equal(inbox.status, 200);
  assert.equal(inbox.body.messages.length, 1);
  assert.equal(inbox.body.messages[0].name, "Alex Customer");
  assert.equal(inbox.body.messages[0].read, false);

  const marked = await admin
    .patch(`/api/admin/data/customer-messages/${inbox.body.messages[0].id}/read`)
    .set("Origin", "http://localhost:5173")
    .send({ read: true });
  assert.equal(marked.status, 200);
  assert.equal(marked.body.message.read, true);
  assert.equal((await admin.get("/api/admin/data/customer-messages")).body.messages[0].read, true);
});

test("admin router profiles are validated, persisted, audited, and disabled without contacting devices", async () => {
  const storage = createDevelopmentStorage({
    email: "owner@localhost.test",
    passwordHash: await bcrypt.hash("development-password", 4),
  });
  const app = createApp({
    ...storage,
    allowedOrigins: ["http://localhost:5173"],
    sessionSecret: "test-session-secret-with-at-least-32-characters",
    databaseType: "in-memory",
    isDatabaseReady: () => true,
  });
  const admin = request.agent(app);
  await admin
    .post("/api/admin/auth/login")
    .set("Origin", "http://localhost:5173")
    .send({ email: "owner@localhost.test", password: "development-password" });
  const packageRecord = (await storage.adminPackageRepository.list())[0];

  const created = await admin
    .post("/api/admin/routers")
    .set("Origin", "http://localhost:5173")
    .send({
      displayName: "Office hotspot",
      vendor: "mikrotik",
      managementMode: "private-network",
      managementAddress: "192.168.88.1",
      deviceModel: "hAP ax3",
      firmwareVersion: "7.16",
      hotspotSettings: {
        ssid: "XLINK-OFFICE",
        portalProfile: "guest",
        packageMappings: [{ packageId: String(packageRecord._id), profileName: "daily" }],
      },
      enabled: true,
    });

  assert.equal(created.status, 201);
  assert.equal(created.body.router.vendor, "mikrotik");
  assert.equal(created.body.router.connectionStatus, "unknown");
  assert.equal(created.body.router.hotspotSettings.packageMappings[0].profileName, "daily");
  assert.equal("credentialReference" in created.body.router, false);

  const duplicateName = await admin
    .post("/api/admin/routers")
    .set("Origin", "http://localhost:5173")
    .send({
      displayName: "  OFFICE HOTSPOT ",
      vendor: "mikrotik",
      managementMode: "private-network",
    });
  assert.equal(duplicateName.status, 409);
  assert.match(duplicateName.body.error.message, /Refresh the router list/);

  const duplicateMapping = await admin
    .patch(`/api/admin/routers/${created.body.router.id}`)
    .set("Origin", "http://localhost:5173")
    .send({
      hotspotSettings: {
        packageMappings: [
          { packageId: String(packageRecord._id), profileName: "daily" },
          { packageId: String(packageRecord._id), profileName: "daily-other" },
        ],
      },
    });
  assert.equal(duplicateMapping.status, 400);

  const cloudWithoutHttps = await admin
    .post("/api/admin/routers")
    .set("Origin", "http://localhost:5173")
    .send({
      displayName: "Cloud router",
      vendor: "ruijie",
      managementMode: "cloud",
      managementAddress: "http://cloud.example",
    });
  assert.equal(cloudWithoutHttps.status, 400);

  const disabled = await admin
    .delete(`/api/admin/routers/${created.body.router.id}`)
    .set("Origin", "http://localhost:5173");
  assert.equal(disabled.status, 200);
  assert.equal(disabled.body.router.enabled, false);
  assert.deepEqual(
    storage.auditEvents.map((entry) => entry.action),
    ["router.create", "router.disable"],
  );
});

test("local customer purchase, promotions, access lookup, vouchers, and admin reports work end to end", async () => {
  const storage = createDevelopmentStorage({
    email: "owner@localhost.test",
    passwordHash: await bcrypt.hash("development-password", 4),
  });
  const app = createApp({
    ...storage,
    devStorage: storage,
    allowedOrigins: ["http://localhost:5173"],
    sessionSecret: "test-session-secret-with-at-least-32-characters",
    databaseType: "in-memory",
    isDatabaseReady: () => true,
  });
  const admin = request.agent(app);
  await admin
    .post("/api/admin/auth/login")
    .set("Origin", "http://localhost:5173")
    .send({ email: "owner@localhost.test", password: "development-password" });
  const plans = (await request(app).get("/api/packages")).body;
  assert.equal((await request(app).get("/api/local/admin/workspace")).status, 401);

  const promotion = await admin
    .post("/api/local/admin/promotions")
    .set("Origin", "http://localhost:5173")
    .send({ code: "LOCAL10", percentOff: 10 });
  assert.equal(promotion.status, 201);

  const compensationSettings = await admin
    .patch("/api/admin/data/settings")
    .set("Origin", "http://localhost:5173")
    .send({ customerCompensationRatePercent: 5 });
  assert.equal(compensationSettings.status, 200);
  assert.equal(compensationSettings.body.settings.customerCompensationRatePercent, 5);
  const invalidCompensationSettings = await admin
    .patch("/api/admin/data/settings")
    .set("Origin", "http://localhost:5173")
    .send({ customerCompensationRatePercent: 101 });
  assert.equal(invalidCompensationSettings.status, 400);
  const purchase = await request(app)
    .post("/api/local/checkout")
    .set("Origin", "http://localhost:5173")
    .send({
      packageId: plans[0].id,
      phone: "024 123 4567",
      recipientPhone: "020 987 6543",
      promotionCode: "LOCAL10",
    });
  assert.equal(purchase.status, 201);
  assert.equal(purchase.body.amountPesewas, 630);
  assert.equal(purchase.body.mode, "local-simulation");
  assert.equal(purchase.body.phoneNumber, "+233209876543");

  const dashboard = await admin.get("/api/admin/data/dashboard");
  assert.equal(dashboard.status, 200);
  assert.deepEqual(dashboard.body.topBuyers, [{
    buyerPhone: "+233241234567",
    purchaseCount: 1,
    totalSpentPesewas: 630,
    compensationPesewas: 32,
  }]);
  const dashboardSummary = dashboard.body.summary;
  assert.equal(dashboardSummary.compensationTrackedPesewas, 32);
  assert.equal(dashboardSummary.customerCompensationRatePercent, 5);

  const access = await request(app)
    .post("/api/local/customer/access")
    .set("Origin", "http://localhost:5173")
    .send({ username: purchase.body.username, password: purchase.body.password });
  assert.equal(access.status, 200);
  assert.equal(access.body.accounts[0].packageName, plans[0].name);
  const invalidAccess = await request(app)
    .post("/api/local/customer/access")
    .set("Origin", "http://localhost:5173")
    .send({
      username: purchase.body.username,
      password: `${purchase.body.password.slice(0, 7)}${purchase.body.password[7] === "0" ? "1" : "0"}`,
    });
  assert.equal(invalidAccess.status, 401);
  assert.match(purchase.body.username, /^[A-Z0-9]{8}$/);
  assert.match(purchase.body.password, /^[A-Z0-9]{16}$/);

  const voucherResponse = await admin
    .post("/api/local/admin/vouchers")
    .set("Origin", "http://localhost:5173")
    .send({ packageId: plans[1].id, count: 1 });
  assert.equal(voucherResponse.status, 201);
  const voucherLogin = voucherResponse.body.vouchers[0];
  assert.match(voucherLogin.username, /^[A-Z0-9]{8}$/);
  assert.match(voucherLogin.password, /^[A-Z0-9]{16}$/);
  const workspaceBeforeUse = await admin.get("/api/local/admin/workspace");
  assert.equal(workspaceBeforeUse.body.vouchers[0].username, voucherLogin.username);
  assert.equal("password" in workspaceBeforeUse.body.vouchers[0], false);

  const voucherAccess = await request(app)
    .post("/api/local/customer/access")
    .set("Origin", "http://localhost:5173")
    .send({ username: voucherLogin.username, password: voucherLogin.password });
  assert.equal(voucherAccess.status, 200);
  assert.equal(voucherAccess.body.accounts[0].packageName, plans[1].name);

  const repeatedVoucherLogin = await request(app)
    .post("/api/local/customer/access")
    .set("Origin", "http://localhost:5173")
    .send({ username: voucherLogin.username, password: voucherLogin.password });
  assert.equal(repeatedVoucherLogin.status, 200);

  const settings = await admin
    .put("/api/local/admin/settings")
    .set("Origin", "http://localhost:5173")
    .send({ support: { phone: "+233241234567", hours: "Weekdays" } });
  assert.equal(settings.status, 200);
  assert.deepEqual((await request(app).get("/api/public/site-settings")).body.support, {
    phone: "+233241234567",
    hours: "Weekdays",
  });

  const portalUpdate = await admin
    .patch("/api/admin/data/settings")
    .set("Origin", "http://localhost:5173")
    .send({
      portalName: "Xlink Community Wi-Fi",
      heroTitle: "Welcome online",
      portalMessage: "Choose an offer to get connected.",
      logoUrl: "https://example.com/logo.png",
      advertScrollDurationSeconds: 5,
      images: {
        heroUrl: "https://example.com/hero.jpg",
        packagesUrl: "https://example.com/packages.jpg",
      },
      packageDisplayEnabled: true,
      layout: {
        sectionOrder: "advertisements-hero-packages",
        heroAlignment: "center",
        heroHeight: "tall",
        advertPosition: "left",
        advertSize: "large",
        packageColumns: 4,
        theme: "ocean",
        typography: "modern",
      },
      advertisements: [
        {
          id: "summer-promo",
          title: "Summer offer",
          description: "Save on weekly access.",
          imageUrl: "https://example.com/ad.jpg",
          linkUrl: "https://example.com/offer",
          enabled: true,
        },
        {
          id: "hidden-promo",
          title: "Hidden offer",
          description: "",
          imageUrl: "",
          linkUrl: "",
          enabled: false,
        },
      ],
    });
  assert.equal(portalUpdate.status, 200);
  const publicSettings = (await request(app).get("/api/public/site-settings")).body;
  assert.equal(publicSettings.portalName, "Xlink Community Wi-Fi");
  assert.equal(publicSettings.heroTitle, "Welcome online");
  assert.equal(publicSettings.images.heroUrl, "https://example.com/hero.jpg");
  assert.equal(publicSettings.advertScrollDurationSeconds, 5);
  assert.deepEqual(publicSettings.layout, {
    sectionOrder: "advertisements-hero-packages",
    heroAlignment: "center",
    heroHeight: "tall",
    advertPosition: "left",
    advertSize: "large",
    packageColumns: 4,
    theme: "ocean",
    typography: "modern",
  });
  assert.deepEqual(publicSettings.advertisements.map((advert) => advert.id), ["summer-promo"]);
  assert.equal("customerCompensationRatePercent" in publicSettings, false);

  const invalidLayout = await admin
    .patch("/api/admin/data/settings")
    .set("Origin", "http://localhost:5173")
    .send({ layout: { ...publicSettings.layout, packageColumns: 5 } });
  assert.equal(invalidLayout.status, 400);

  const unsafeAdvert = await admin
    .patch("/api/admin/data/settings")
    .set("Origin", "http://localhost:5173")
    .send({
      advertisements: [{
        id: "unsafe-link",
        title: "Unsafe link",
        description: "",
        imageUrl: "",
        linkUrl: "javascript:alert(1)",
        enabled: true,
      }],
    });
  assert.equal(unsafeAdvert.status, 400);

  const invalidRotationInterval = await admin
    .patch("/api/admin/data/settings")
    .set("Origin", "http://localhost:5173")
    .send({ advertScrollDurationSeconds: 2 });
  assert.equal(invalidRotationInterval.status, 400);

  const tooManyAdverts = await admin
    .patch("/api/admin/data/settings")
    .set("Origin", "http://localhost:5173")
    .send({
      advertisements: Array.from({ length: 51 }, (_, index) => ({
        id: `offer-${index}`,
        title: `Offer ${index}`,
        description: "",
        imageUrl: "",
        linkUrl: "",
        enabled: true,
      })),
    });
  assert.equal(tooManyAdverts.status, 400);

  const staff = await admin
    .post("/api/local/admin/staff")
    .set("Origin", "http://localhost:5173")
    .send({
      email: "support@localhost.test",
      password: "support-development-password",
      role: "support",
    });
  assert.equal(staff.status, 201);

  const workspace = await admin.get("/api/local/admin/workspace");
  assert.equal(workspace.status, 200);
  assert.equal(workspace.body.summary.successfulPayments, 1);
  assert.equal(workspace.body.summary.customers, 1);
  assert.equal(workspace.body.summary.vouchersUsed, 1);
  assert.equal(workspace.body.promotions[0].redemptions, 1);
  assert.equal(workspace.body.transactions.length, 2);
  assert.equal(workspace.body.transactions[1].customerPhone, "+233209876543");
  assert.equal(workspace.body.staff.length, 2);
  assert.ok(Array.isArray(workspace.body.ipBindings));
  assert.deepEqual(workspace.body.ipBindings, []);
  assert.ok(Array.isArray(workspace.body.expiredUsers));
  assert.ok(Array.isArray(workspace.body.expiredVouchers));
  assert.ok(Array.isArray(workspace.body.routers));
  assert.deepEqual(workspace.body.routers, []);
  assert.ok(Array.isArray(workspace.body.accessPoints));
  assert.deepEqual(workspace.body.accessPoints, []);
});

test("local checkout API is not mounted when development checkout is disabled", async () => {
  const app = createApp();
  const response = await request(app)
    .post("/api/local/checkout")
    .set("Origin", "http://localhost:5173")
    .send({ packageId: "local-package", phone: "0241234567" });

  assert.equal(response.status, 404);
});
