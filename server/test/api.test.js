import assert from "node:assert/strict";
import { createHash, createHmac } from "node:crypto";
import { afterEach, test } from "node:test";
import mongoose from "mongoose";
import request from "supertest";
import express from "express";
import { createApp } from "../app.js";
import { buildAllowedOrigins } from "../config.js";
import { initialPackages, seedInitialPackages } from "../initialPackageSeed.js";
import { Package } from "../models/Package.js";
import { SiteSettings } from "../models/SiteSettings.js";
import { CustomerMessage } from "../models/CustomerMessage.js";
import { createAdminDataRouter } from "../adminData.js";
import { encryptAccessCredentials } from "../accessCredentials.js";

afterEach(async () => {
  await mongoose.disconnect();
});

test("health reports disconnected database as unavailable", async () => {
  const app = createApp({ isDatabaseReady: () => false });
  const response = await request(app).get("/api/health");

  assert.equal(response.status, 503);
  assert.deepEqual(response.body, {
    status: "unavailable",
    database: "disconnected",
  });
});

test("health reports a ready database", async () => {
  const app = createApp({ isDatabaseReady: () => true });
  const response = await request(app).get("/api/health");

  assert.equal(response.status, 200);
  assert.deepEqual(response.body, { status: "ok", database: "connected" });
});

test("package endpoint returns public fields and converts duration seconds to hours", async () => {
  const app = createApp({
    packageRepository: {
      async listEnabled() {
        return [
          {
            _id: "package-id",
            name: "Daily Pass",
            description: "A day of access",
            pricePesewas: 700,
            currency: "GHS",
            durationSeconds: 86400,
            benefits: [],
          },
        ];
      },
    },
  });
  const response = await request(app).get("/api/packages");

  assert.equal(response.status, 200);
  assert.deepEqual(response.body, [
    {
      id: "package-id",
      name: "Daily Pass",
      description: "A day of access",
      pricePesewas: 700,
      currency: "GHS",
      validityHours: 24,
      benefits: [],
    },
  ]);
});

test("package endpoint returns safe service-unavailable error when database is disconnected", async () => {
  const app = createApp({
    isDatabaseReady: () => false,
  });
  const response = await request(app).get("/api/packages");

  assert.equal(response.status, 503);
  assert.deepEqual(response.body, {
    error: {
      status: 503,
      message: "Package service is temporarily unavailable.",
    },
  });
});

test("unknown routes return structured 404 errors", async () => {
  const app = createApp();
  const response = await request(app).get("/api/not-configured");

  assert.equal(response.status, 404);
  assert.deepEqual(response.body.error, {
    status: 404,
    message: "Route not found.",
  });
});

test("package writes are not exposed before admin authentication exists", async () => {
  const app = createApp();
  const response = await request(app)
    .post("/api/packages")
    .send({ name: "Unexpected public write" });

  assert.equal(response.status, 404);
});

test("malformed JSON receives a safe client error", async () => {
  const app = createApp();
  const response = await request(app)
    .post("/api/packages")
    .set("Content-Type", "application/json")
    .send("{malformed");

  assert.equal(response.status, 400);
  assert.equal(response.body.error.message, "Request body must be valid JSON.");
});

test("CORS rejects origins outside the configured allowlist", async () => {
  const app = createApp({ allowedOrigins: ["https://portal.example"] });
  const response = await request(app)
    .get("/api/health")
    .set("Origin", "https://untrusted.example");

  assert.equal(response.status, 403);
  assert.equal(response.body.error.message, "Origin is not allowed.");
});

test("CORS allows an explicitly listed local origin", async () => {
  const app = createApp({
    allowedOrigins: ["http://localhost:5173", "http://localhost:4173"],
    isDatabaseReady: () => true,
  });
  const response = await request(app)
    .get("/api/health")
    .set("Origin", "http://localhost:4173");

  assert.equal(response.status, 200);
});

test("CORS rejects a hostname that only resembles a private-network address", async () => {
  const app = createApp({
    allowedOrigins: ["http://localhost:5173"],
    isDatabaseReady: () => true,
  });
  const response = await request(app)
    .get("/api/health")
    .set("Origin", "http://10.attacker.example:5173");

  assert.equal(response.status, 403);
});

test("development origins include localhost and local network addresses", () => {
  const origins = buildAllowedOrigins({
    nodeEnv: "development",
    interfaces: {
      Ethernet: [{ address: "192.168.74.1", family: "IPv4" }],
      Loopback: [{ address: "127.0.0.1", family: "IPv4" }],
    },
  });

  assert.ok(origins.includes("http://localhost:5173"));
  assert.ok(origins.includes("http://127.0.0.1:5173"));
  assert.ok(origins.includes("http://192.168.74.1:5173"));
});

test("production origins require explicit exact HTTPS origins", () => {
  assert.throws(
    () => buildAllowedOrigins({ nodeEnv: "production", explicit: "" }),
    /FRONTEND_ORIGINS must be configured/,
  );
  assert.deepEqual(
    buildAllowedOrigins({
      nodeEnv: "production",
      explicit: "https://admin.example.test/,https://portal.example.test",
    }),
    ["https://admin.example.test", "https://portal.example.test"],
  );
  assert.throws(
    () => buildAllowedOrigins({ nodeEnv: "production", explicit: "http://localhost:5173" }),
    /production origins must use HTTPS/,
  );
  assert.throws(
    () => buildAllowedOrigins({ nodeEnv: "production", explicit: "https://example.test/admin" }),
    /exact origins/,
  );
});

test("admin data mutations reject missing sessions and support users", async () => {
  const app = express();
  app.use(express.json());
  app.use((requestContext, _response, next) => {
    requestContext.session = {
      adminId: requestContext.headers["x-test-admin"] === "support" ? "support-id" : "owner-id",
    };
    next();
  });
  app.use(
    "/api/admin/data",
    createAdminDataRouter({
      userRepository: {
        findActiveById: async (id) => ({
          _id: id,
          id,
          email: id === "support-id" ? "support@localhost.test" : "owner@localhost.test",
          role: id === "support-id" ? "support" : "owner",
          active: true,
        }),
      },
      accessProvisioning: null,
    }),
  );

  const supportResponse = await request(app)
    .post("/api/admin/data/staff")
    .set("x-test-admin", "support")
    .send({ email: "new@localhost.test", password: "LongSecurePassword123", role: "support" });
  assert.equal(supportResponse.status, 403);

  const missingSessionApp = express();
  missingSessionApp.use(express.json());
  missingSessionApp.use(
    "/api/admin/data",
    createAdminDataRouter({
      userRepository: {
        findActiveById: async () => null,
      },
    }),
  );
  const missingResponse = await request(missingSessionApp)
    .get("/api/admin/data/dashboard");
  assert.equal(missingResponse.status, 401);
});

test("internal errors do not expose implementation details", async () => {
  const app = createApp({
    packageRepository: {
      async listEnabled() {
        throw new Error("private database connection detail");
      },
    },
  });
  const response = await request(app).get("/api/packages");

  assert.equal(response.status, 500);
  assert.equal(response.body.error.message, "An unexpected server error occurred.");
  assert.equal(JSON.stringify(response.body).includes("private database"), false);
});

test("package schema accepts valid persisted catalog entries", async () => {
  const plan = new Package({
    name: "Daily Pass",
    pricePesewas: 700,
    currency: "GHS",
    durationSeconds: 86400,
  });

  await assert.doesNotReject(plan.validate());
});

test("package schema rejects fractional pesewa and unsupported currency", async () => {
  const plan = new Package({
    name: "Invalid Pass",
    pricePesewas: 700.5,
    currency: "USD",
    durationSeconds: 86400,
  });
  await assert.rejects(plan.validate(), mongoose.Error.ValidationError);
});

test("site settings validate advert content and enforce the advert limit", async () => {
  const advert = {
    id: "summer-promo",
    title: "Summer offer",
    description: "Save on weekly access.",
    imageUrl: "https://example.com/ad.jpg",
    linkUrl: "https://example.com/offer",
    enabled: true,
  };
  const validSettings = new SiteSettings({ advertisements: [advert] });
  await validSettings.validate();
  assert.equal(validSettings.advertScrollDurationSeconds, 5);
  await assert.rejects(
    new SiteSettings({
      advertisements: Array.from({ length: 51 }, (_, index) => ({
        ...advert,
        id: `advert-${index}`,
      })),
    }).validate(),
  );
  await assert.rejects(
    new SiteSettings({ advertScrollDurationSeconds: 2 }).validate(),
    mongoose.Error.ValidationError,
  );
  await assert.rejects(
    new SiteSettings({ layout: { packageColumns: 5 } }).validate(),
    mongoose.Error.ValidationError,
  );
});

test("customer messages validate contact details and message length", async () => {
  const message = new CustomerMessage({
    name: "Alex Customer",
    phone: "+233 24 123 4567",
    message: "I need help connecting to Wi-Fi.",
  });
  await message.validate();
  assert.equal(message.read, false);
  assert.equal(message.readAt, null);

  await assert.rejects(
    new CustomerMessage({ name: "A", phone: "123", message: "Help" }).validate(),
    mongoose.Error.ValidationError,
  );
});

test("admin login requires an allowed origin and creates a protected session", async () => {
  const identity = {
    _id: "507f1f77bcf86cd799439011",
    email: "owner@example.com",
    passwordHash: "stored-hash",
    role: "owner",
    active: true,
  };
  const app = createApp({
    userRepository: {
      async findByEmail(email) {
        return email === identity.email ? identity : null;
      },
      async findActiveById(id) {
        return id === identity._id ? identity : null;
      },
      async updateLastLogin() {},
    },
    comparePassword: async (password, hash) => password === "test-password" && hash === "stored-hash",
  });
  const agent = request.agent(app);

  const login = await agent
    .post("/api/admin/auth/login")
    .set("Origin", "http://localhost:5173")
    .send({ email: "OWNER@example.com", password: "test-password" });
  assert.equal(login.status, 200);
  assert.deepEqual(login.body.admin, {
    id: identity._id,
    email: identity.email,
    role: "owner",
  });
  assert.match(login.headers["set-cookie"][0], /HttpOnly/i);

  const currentUser = await agent.get("/api/admin/auth/me");
  assert.equal(currentUser.status, 200);
  assert.deepEqual(currentUser.body.admin, login.body.admin);

  const logout = await agent
    .post("/api/admin/auth/logout")
    .set("Origin", "http://localhost:5173");
  assert.equal(logout.status, 204);
  assert.equal((await agent.get("/api/admin/auth/me")).status, 401);
});

test("admin routes deny missing sessions, bad passwords, and unauthorized writes", async () => {
  const identity = {
    _id: "507f1f77bcf86cd799439011",
    email: "support@example.com",
    passwordHash: "stored-hash",
    role: "support",
    active: true,
  };
  const app = createApp({
    userRepository: {
      async findByEmail() { return identity; },
      async findActiveById(id) { return id === identity._id ? identity : null; },
      async updateLastLogin() {},
    },
    comparePassword: async (password) => password === "test-password",
  });

  assert.equal((await request(app).get("/api/admin/packages")).status, 401);
  const agent = request.agent(app);
  const badLogin = await agent
    .post("/api/admin/auth/login")
    .set("Origin", "http://localhost:5173")
    .send({ email: identity.email, password: "wrong-password" });
  assert.equal(badLogin.status, 401);

  const login = await agent
    .post("/api/admin/auth/login")
    .set("Origin", "http://localhost:5173")
    .send({ email: identity.email, password: "test-password" });
  assert.equal(login.status, 200);
  const create = await agent
    .post("/api/admin/packages")
    .set("Origin", "http://localhost:5173")
    .send({ name: "Restricted", pricePesewas: 700, durationSeconds: 86400 });
  assert.equal(create.status, 403);
});

test("admin package creation validates data, persists, and records an audit event", async () => {
  const identity = {
    _id: "507f1f77bcf86cd799439011",
    email: "owner@example.com",
    passwordHash: "stored-hash",
    role: "owner",
    active: true,
  };
  const audits = [];
  const created = [];
  const app = createApp({
    userRepository: {
      async findByEmail() { return identity; },
      async findActiveById(id) { return id === identity._id ? identity : null; },
      async updateLastLogin() {},
    },
    adminPackageRepository: {
      async list() { return created; },
      async findById() { return null; },
      async create(input) {
        const plan = {
          ...input,
          _id: "607f1f77bcf86cd799439011",
          currency: "GHS",
          durationSeconds: input.durationSeconds,
          enabled: input.enabled ?? true,
          createdAt: new Date("2026-01-01T00:00:00Z"),
        };
        created.push(plan);
        return plan;
      },
      async update() { return null; },
      async disable() { return null; },
    },
    auditRepository: {
      async create(entry) { audits.push(entry); },
    },
    comparePassword: async (password) => password === "test-password",
  });
  const agent = request.agent(app);
  await agent.post("/api/admin/auth/login")
    .set("Origin", "http://localhost:5173")
    .send({ email: identity.email, password: "test-password" });

  const invalid = await agent.post("/api/admin/packages")
    .set("Origin", "http://localhost:5173")
    .send({ name: "Invalid", pricePesewas: 70.5, durationSeconds: 86400 });
  assert.equal(invalid.status, 400);

  const response = await agent.post("/api/admin/packages")
    .set("Origin", "http://localhost:5173")
    .send({
      name: "Daily Pass",
      description: "24-hour access",
      pricePesewas: 700,
      currency: "GHS",
      durationSeconds: 86400,
    });
  assert.equal(response.status, 201);
  assert.equal(response.body.package.pricePesewas, 700);
  assert.equal(response.body.package.validityHours, 24);
  assert.equal(audits.length, 1);
  assert.equal(audits[0].action, "package.create");
});

test("admin router setup validates and persists onboarding options", async () => {
  const identity = {
    _id: "507f1f77bcf86cd799439011",
    email: "owner@example.com",
    passwordHash: "stored-hash",
    role: "owner",
    active: true,
  };
  const created = [];
  let installationAuthorizationInvalidations = 0;
  const app = createApp({
    userRepository: {
      async findByEmail() { return identity; },
      async findActiveById(id) { return id === identity._id ? identity : null; },
      async updateLastLogin() {},
    },
    routerRepository: {
      async list() { return created; },
      async findById(id) {
        return created.find((router) => String(router._id) === id) ?? null;
      },
      async create(input) {
        const router = {
          ...input,
          _id: `607f1f77bcf86cd7994390${String(created.length + 1).padStart(2, "0")}`,
        };
        created.push(router);
        return router;
      },
      async update(id, input) {
        const index = created.findIndex((router) => String(router._id) === id);
        if (index < 0) return null;
        created[index] = { ...created[index], ...input };
        return created[index];
      },
      async disable() { return null; },
    },
    routerEnrollmentService: {
      async getBusinessOwnerId(actor) { return actor.id; },
      async invalidateInstallationAuthorization() {
        installationAuthorizationInvalidations += 1;
      },
    },
    auditRepository: { async create() {} },
    comparePassword: async (password) => password === "test-password",
  });
  const agent = request.agent(app);
  await agent.post("/api/admin/auth/login")
    .set("Origin", "http://localhost:5173")
    .send({ email: identity.email, password: "test-password" });

  const router = {
    displayName: "Office router",
    vendor: "mikrotik",
    managementMode: "private-network",
    managementAddress: "192.168.88.1",
    setupProfile: {
      routerState: "blank",
      wifiVouchers: true,
      pppoeLines: true,
      brandedPortal: true,
      blockHotspotSharing: true,
      capacity: "M",
      loginPageAddress: "login.example.com",
      officeNetwork: true,
      internetPort: "lte1",
    },
  };

  const valid = await agent.post("/api/admin/routers")
    .set("Origin", "http://localhost:5173")
    .send(router);
  assert.equal(valid.status, 201);
  assert.deepEqual(valid.body.router.setupProfile, {
    ...router.setupProfile,
    installationMode: "connect-only",
    fullProvisioningConfirmed: false,
    lanInterfaces: [],
    lanCidr: "192.168.88.1/24",
  });
  assert.equal(valid.body.router.managementAddress, "192.168.88.1");
  created[0].managementApiStatus = "reachable";
  created[0].managementApiLastCheckedAt = new Date(0);
  created[0].managementApiLastSuccessAt = new Date(0);
  const staleManagementStatus = await agent.get("/api/admin/routers");
  assert.equal(staleManagementStatus.status, 200);
  assert.equal(staleManagementStatus.body.routers[0].managementApiStatus, "not_configured");
  assert.equal(
    staleManagementStatus.body.routers[0].managementApiLastSuccessAt,
    new Date(0).toISOString(),
  );

  const workingRouter = await agent.post("/api/admin/routers")
    .set("Origin", "http://localhost:5173")
    .send({
      ...router,
      displayName: "Existing router",
      setupProfile: {
        ...router.setupProfile,
        routerState: "working",
        blockHotspotSharing: false,
        officeNetwork: false,
      },
    });
  assert.equal(workingRouter.status, 201);

  const duplicateName = await agent.post("/api/admin/routers")
    .set("Origin", "http://localhost:5173")
    .send({ ...router, displayName: " office ROUTER " });
  assert.equal(duplicateName.status, 409);
  assert.match(duplicateName.body.error.message, /Refresh the router list/);

  const noManagementAddress = await agent.post("/api/admin/routers")
    .set("Origin", "http://localhost:5173")
    .send({
      displayName: "Router without connector",
      vendor: "mikrotik",
      managementMode: "private-network",
      setupProfile: { ...router.setupProfile, internetPort: "sfp-sfpplus1" },
    });
  assert.equal(noManagementAddress.status, 201);
  assert.equal(noManagementAddress.body.router.managementAddress, "");
  assert.equal(noManagementAddress.body.router.setupProfile.internetPort, "sfp-sfpplus1");

  const fullProvisioning = await agent.post("/api/admin/routers")
    .set("Origin", "http://localhost:5173")
    .send({
      displayName: "Blank provisioned router",
      vendor: "mikrotik",
      managementMode: "private-network",
      setupProfile: {
        routerState: "blank",
        installationMode: "full-provisioning",
        fullProvisioningConfirmed: true,
        wifiVouchers: false,
        pppoeLines: false,
        brandedPortal: false,
        blockHotspotSharing: false,
        officeNetwork: false,
        capacity: "S",
        loginPageAddress: "",
        internetPort: "ether1",
        lanInterfaces: ["ether2", "ether3"],
        lanCidr: "192.168.88.1/24",
      },
    });
  assert.equal(fullProvisioning.status, 201);
  assert.equal(fullProvisioning.body.router.setupProfile.installationMode, "full-provisioning");
  assert.equal(fullProvisioning.body.router.setupProfile.fullProvisioningConfirmed, true);

  const changedPlanWithoutConfirmation = await agent.patch(
    `/api/admin/routers/${fullProvisioning.body.router.id}`,
  )
    .set("Origin", "http://localhost:5173")
    .send({
      setupProfile: {
        installationMode: "full-provisioning",
        lanCidr: "192.168.90.1/24",
      },
    });
  assert.equal(changedPlanWithoutConfirmation.status, 400);
  assert.equal(created[3].setupProfile.lanCidr, "192.168.88.1/24");
  assert.equal(installationAuthorizationInvalidations, 0);

  const confirmedChangedPlan = await agent.patch(
    `/api/admin/routers/${fullProvisioning.body.router.id}`,
  )
    .set("Origin", "http://localhost:5173")
    .send({
      setupProfile: {
        installationMode: "full-provisioning",
        lanCidr: "192.168.90.1/24",
        fullProvisioningConfirmed: true,
      },
    });
  assert.equal(confirmedChangedPlan.status, 200);
  assert.equal(confirmedChangedPlan.body.router.setupProfile.fullProvisioningConfirmed, true);
  assert.equal(confirmedChangedPlan.body.router.setupProfile.lanCidr, "192.168.90.1/24");
  assert.equal(installationAuthorizationInvalidations, 1);

  const switchedToConnectOnly = await agent.patch(
    `/api/admin/routers/${fullProvisioning.body.router.id}`,
  )
    .set("Origin", "http://localhost:5173")
    .send({ setupProfile: { installationMode: "connect-only" } });
  assert.equal(switchedToConnectOnly.status, 200);
  assert.equal(switchedToConnectOnly.body.router.setupProfile.fullProvisioningConfirmed, false);
  assert.equal(installationAuthorizationInvalidations, 2);

  const unconfirmedFullProvisioning = await agent.post("/api/admin/routers")
    .set("Origin", "http://localhost:5173")
    .send({
      displayName: "Unconfirmed blank router",
      vendor: "mikrotik",
      managementMode: "private-network",
      setupProfile: {
        routerState: "blank",
        installationMode: "full-provisioning",
        fullProvisioningConfirmed: false,
        internetPort: "ether1",
        lanInterfaces: ["ether2"],
        lanCidr: "192.168.88.1/24",
        pppoeLines: false,
        brandedPortal: false,
        officeNetwork: false,
      },
    });
  assert.equal(unconfirmedFullProvisioning.status, 400);

  for (const setupProfile of [
    { ...router.setupProfile, routerState: "working", officeNetwork: false },
    { ...router.setupProfile, routerState: "working", blockHotspotSharing: false },
    { ...router.setupProfile, capacity: "XXL" },
    { ...router.setupProfile, loginPageAddress: "https://login.example.com/path" },
    { ...router.setupProfile, internetPort: "ether 1" },
  ]) {
    const invalid = await agent.post("/api/admin/routers")
      .set("Origin", "http://localhost:5173")
      .send({ ...router, setupProfile });
    assert.equal(invalid.status, 400);
  }
  assert.equal(created.length, 4);
});

test("concurrent router creation is protected by normalized-name uniqueness and returns an actionable conflict", async () => {
  const identity = {
    _id: "507f1f77bcf86cd799439011",
    email: "owner@example.com",
    passwordHash: "stored-hash",
    role: "owner",
    active: true,
  };
  const created = [];
  let listCalls = 0;
  let releaseListBarrier;
  const bothListCalls = new Promise((resolve) => {
    releaseListBarrier = resolve;
  });
  const app = createApp({
    userRepository: {
      async findByEmail() { return identity; },
      async findActiveById(id) { return id === identity._id ? identity : null; },
      async updateLastLogin() {},
    },
    routerRepository: {
      async list() {
        const snapshot = created.map((router) => ({ ...router }));
        listCalls += 1;
        if (listCalls === 2) releaseListBarrier();
        await bothListCalls;
        return snapshot;
      },
      async findById() { return null; },
      async create(input) {
        if (created.some((router) =>
          router.normalizedDisplayName === input.normalizedDisplayName
        )) {
          const error = new Error(
            "E11000 duplicate key error collection: xlink.routers index: router_normalized_display_name_unique",
          );
          error.code = 11000;
          error.keyPattern = { normalizedDisplayName: 1 };
          throw error;
        }
        const router = {
          ...input,
          _id: `607f1f77bcf86cd79943901${created.length + 1}`,
        };
        created.push(router);
        return router;
      },
      async update() { return null; },
      async disable() { return null; },
    },
    auditRepository: { async create() {} },
    comparePassword: async (password) => password === "test-password",
  });
  const agent = request.agent(app);
  await agent.post("/api/admin/auth/login")
    .set("Origin", "http://localhost:5173")
    .send({ email: identity.email, password: "test-password" });

  const responses = await Promise.all([
    agent.post("/api/admin/routers")
      .set("Origin", "http://localhost:5173")
      .send({
        displayName: "Concurrent Router",
        vendor: "mikrotik",
        managementMode: "private-network",
      }),
    agent.post("/api/admin/routers")
      .set("Origin", "http://localhost:5173")
      .send({
        displayName: "  concurrent router ",
        vendor: "mikrotik",
        managementMode: "private-network",
      }),
  ]);
  const createdResponse = responses.find((response) => response.status === 201);
  const conflictResponse = responses.find((response) => response.status === 409);

  assert.ok(createdResponse);
  assert.ok(conflictResponse);
  assert.equal(created.length, 1);
  assert.equal(created[0].normalizedDisplayName, "concurrent router");
  assert.match(conflictResponse.body.error.message, /Refresh the router list/);
  assert.doesNotMatch(JSON.stringify(conflictResponse.body), /E11000|collection:|index:/i);
});

test("router disable queues gateway revocation before changing the profile", async () => {
  const identity = {
    _id: "507f1f77bcf86cd799439011",
    email: "owner@example.com",
    passwordHash: "stored-hash",
    role: "owner",
    active: true,
  };
  const routerId = "607f1f77bcf86cd799439011";
  const events = [];
  const existingRouter = {
    _id: routerId,
    displayName: "Office router",
    vendor: "mikrotik",
    managementMode: "private-network",
    managementAddress: "192.168.88.1",
    enabled: true,
  };
  const app = createApp({
    userRepository: {
      async findByEmail() { return identity; },
      async findActiveById(id) { return id === identity._id ? identity : null; },
      async updateLastLogin() {},
    },
    routerRepository: {
      async findById() { return existingRouter; },
      async update(_id, input) {
        events.push("update");
        return { ...existingRouter, ...input };
      },
    },
    routerEnrollmentService: {
      async revokePendingForDisabledRouter() { events.push("revoke-enrollment"); },
    },
    routerGatewayService: {
      async revokeForDisabledRouter() {
        events.push("queue-gateway-revocation");
        return { jobId: "job-123" };
      },
    },
    auditRepository: { async create() {} },
    comparePassword: async (password) => password === "test-password",
  });
  const agent = request.agent(app);
  await agent.post("/api/admin/auth/login")
    .set("Origin", "http://localhost:5173")
    .send({ email: identity.email, password: "test-password" });

  const response = await agent.patch(`/api/admin/routers/${routerId}`)
    .set("Origin", "http://localhost:5173")
    .send({ enabled: false });

  assert.equal(response.status, 200);
  assert.deepEqual(response.body.gatewayRevocation, {
    status: "pending",
    jobId: "job-123",
  });
  assert.equal(response.body.router.enabled, false);
  assert.deepEqual(events, ["queue-gateway-revocation", "revoke-enrollment", "update"]);
});

test("router disable fails closed when gateway revocation cannot be queued", async () => {
  const identity = {
    _id: "507f1f77bcf86cd799439011",
    email: "owner@example.com",
    passwordHash: "stored-hash",
    role: "owner",
    active: true,
  };
  const routerId = "607f1f77bcf86cd799439011";
  let disabled = false;
  const app = createApp({
    userRepository: {
      async findByEmail() { return identity; },
      async findActiveById(id) { return id === identity._id ? identity : null; },
      async updateLastLogin() {},
    },
    routerRepository: {
      async findById() {
        return {
          _id: routerId,
          displayName: "Office router",
          vendor: "mikrotik",
          managementMode: "private-network",
          managementAddress: "192.168.88.1",
          enabled: true,
        };
      },
      async disable() {
        disabled = true;
        return { _id: routerId, enabled: false };
      },
    },
    routerEnrollmentService: {
      async revokePendingForDisabledRouter() {},
    },
    routerGatewayService: {
      async revokeForDisabledRouter() {
        throw new Error("Gateway queue unavailable.");
      },
    },
    auditRepository: { async create() {} },
    comparePassword: async (password) => password === "test-password",
  });
  const agent = request.agent(app);
  await agent.post("/api/admin/auth/login")
    .set("Origin", "http://localhost:5173")
    .send({ email: identity.email, password: "test-password" });

  const response = await agent.delete(`/api/admin/routers/${routerId}`)
    .set("Origin", "http://localhost:5173");

  assert.equal(response.status, 503);
  assert.match(response.body.error.message, /router was not disabled/i);
  assert.equal(disabled, false);
});

test("router disable fails closed when gateway is unavailable and revocation is outstanding", async () => {
  const identity = {
    _id: "507f1f77bcf86cd799439011",
    email: "owner@example.com",
    passwordHash: "stored-hash",
    role: "owner",
    active: true,
  };
  const routerId = "607f1f77bcf86cd799439011";
  let updated = false;
  const app = createApp({
    userRepository: {
      async findByEmail() { return identity; },
      async findActiveById(id) { return id === identity._id ? identity : null; },
      async updateLastLogin() {},
    },
    routerRepository: {
      async findById() {
        return {
          _id: routerId,
          displayName: "Office router",
          vendor: "mikrotik",
          managementMode: "private-network",
          managementAddress: "192.168.88.1",
          enabled: true,
        };
      },
      async update() {
        updated = true;
        return { _id: routerId, enabled: false };
      },
    },
    routerEnrollmentService: {
      async revokePendingForDisabledRouter() {},
    },
    routerGatewayRegistrationRepository: {
      async findOutstandingByRouterId() {
        return { provisioningStatus: "revocation_failed" };
      },
    },
    auditRepository: { async create() {} },
    comparePassword: async (password) => password === "test-password",
  });
  const agent = request.agent(app);
  await agent.post("/api/admin/auth/login")
    .set("Origin", "http://localhost:5173")
    .send({ email: identity.email, password: "test-password" });

  const response = await agent.patch(`/api/admin/routers/${routerId}`)
    .set("Origin", "http://localhost:5173")
    .send({ enabled: false });

  assert.equal(response.status, 503);
  assert.match(response.body.error.message, /gateway service is unavailable/i);
  assert.equal(updated, false);
});

test("router disable reports no gateway revocation when no registration exists", async () => {
  const identity = {
    _id: "507f1f77bcf86cd799439011",
    email: "owner@example.com",
    passwordHash: "stored-hash",
    role: "owner",
    active: true,
  };
  const routerId = "607f1f77bcf86cd799439011";
  const app = createApp({
    userRepository: {
      async findByEmail() { return identity; },
      async findActiveById(id) { return id === identity._id ? identity : null; },
      async updateLastLogin() {},
    },
    routerRepository: {
      async findById() {
        return {
          _id: routerId,
          displayName: "Office router",
          vendor: "mikrotik",
          managementMode: "private-network",
          managementAddress: "192.168.88.1",
          enabled: true,
        };
      },
      async disable() {
        return { _id: routerId, enabled: false };
      },
    },
    routerEnrollmentService: {
      async revokePendingForDisabledRouter() {},
    },
    routerGatewayRegistrationRepository: {
      async findOutstandingByRouterId() { return null; },
    },
    auditRepository: { async create() {} },
    comparePassword: async (password) => password === "test-password",
  });
  const agent = request.agent(app);
  await agent.post("/api/admin/auth/login")
    .set("Origin", "http://localhost:5173")
    .send({ email: identity.email, password: "test-password" });

  const response = await agent.delete(`/api/admin/routers/${routerId}`)
    .set("Origin", "http://localhost:5173");

  assert.equal(response.status, 200);
  assert.deepEqual(response.body.gatewayRevocation, { status: "not_required" });
  assert.equal(response.body.router.enabled, false);
});

test("online checkout stays disabled until live hotspot provisioning is configured", async () => {
  let providerCalled = false;
  const app = createApp({
    paymentFetch: async () => {
      providerCalled = true;
      throw new Error("Payment provider must not be called.");
    },
  });
  const response = await request(app)
    .post("/api/payments/initialize")
    .send({
      packageId: "607f1f77bcf86cd799439011",
      phone: "0241234567",
      buyingForSomeoneElse: false,
      email: "customer@example.com",
    });

  assert.equal(response.status, 503);
  assert.equal(response.body.error.message, "Online checkout is disabled until a live hotspot router is configured.");
  assert.equal(providerCalled, false);
});

test("Paystack checkout initialization verifies and records provider-backed purchase details", async () => {
  const packageId = "607f1f77bcf86cd799439011";
  const routerId = "607f1f77bcf86cd799439012";
  const plan = {
    _id: packageId,
    name: "Daily Pass",
    pricePesewas: 700,
    durationSeconds: 86400,
  };
  const pendingTransactions = new Map();
  let providerRequest;
  const autoConnectToken = "a".repeat(64);
  const app = createApp({
    paymentPackageRepository: {
      async findEnabledById(id) { return id === packageId ? plan : null; },
    },
    paymentRouterId: routerId,
    paymentRouterRepository: {
      async findEnabledMikroTikById(id) {
        return id === routerId ? { _id: routerId, vendor: "mikrotik", enabled: true } : null;
      },
    },
    customerRepository: {
      async findOrCreate(phoneNumber) { return { _id: "507f1f77bcf86cd799439011", phoneNumber }; },
    },
    compensationSettingsRepository: {
      async getCustomerCompensationRatePercent() { return 5; },
    },
    paymentRepository: {
      async create(input) {
        const transaction = { ...input, _id: "607f191e810c19729de860ea" };
        pendingTransactions.set(input.reference, transaction);
        return transaction;
      },
      async updatePending(reference, update) {
        const transaction = pendingTransactions.get(reference);
        Object.assign(transaction, update);
        return transaction;
      },
    },
    accessProvisioning: {
      async isReady() { return true; },
      async activate() { return { active: true }; },
    },
    smsSender: {
      async send() { return { sent: true }; },
    },
    paystackSecretKey: "test-secret",
    credentialEncryptionKey: "test-credential-encryption-key-at-least-32",
    paystackCallbackUrl: "https://portal.example/payment/return",
    paymentFetch: async (url, options) => {
      providerRequest = { url, options };
      return new Response(JSON.stringify({
        status: true,
        data: {
          authorization_url: "https://checkout.paystack.com/test",
          reference: JSON.parse(options.body).reference,
        },
      }), { status: 200, headers: { "Content-Type": "application/json" } });
    },
  });

  const response = await request(app)
    .post("/api/payments/initialize")
    .send({
      packageId,
      phone: "024 123 4567",
      recipientPhone: "020 987 6543",
      buyingForSomeoneElse: true,
      email: "customer@example.com",
      autoConnectToken,
    });

  assert.equal(response.status, 201);
  assert.equal(response.body.authorizationUrl, "https://checkout.paystack.com/test");
  assert.equal(providerRequest.url, "https://api.paystack.co/transaction/initialize");
  assert.equal(providerRequest.options.headers.Authorization, "Bearer test-secret");
  const payload = JSON.parse(providerRequest.options.body);
  assert.equal(payload.amount, 700);
  assert.equal(payload.currency, "GHS");
  assert.equal(payload.metadata.buyerPhone, "+233241234567");
  assert.equal(payload.metadata.recipientPhone, "+233209876543");
  assert.equal(payload.metadata.buyingForSomeoneElse, true);
  assert.equal(pendingTransactions.get(response.body.reference).buyerPhone, "+233241234567");
  assert.equal(pendingTransactions.get(response.body.reference).recipientPhone, "+233209876543");
  assert.equal(String(pendingTransactions.get(response.body.reference).routerId), routerId);
  assert.equal(pendingTransactions.get(response.body.reference).status, "pending");
  assert.equal(pendingTransactions.get(response.body.reference).compensationRatePercent, 5);
  assert.equal(pendingTransactions.get(response.body.reference).compensationPesewas, 0);
  assert.equal(
    pendingTransactions.get(response.body.reference).autoConnectTokenHash,
    createHash("sha256").update(autoConnectToken, "utf8").digest("hex"),
  );
  assert.equal(
    JSON.stringify(pendingTransactions.get(response.body.reference)).includes(autoConnectToken),
    false,
  );
});

test("Paystack checkout fails closed without an explicit enabled router target", async () => {
  let providerCalled = false;
  const app = createApp({
    paymentRouterId: "",
    paymentPackageRepository: {
      async findEnabledById(id) {
        return { _id: id, name: "Daily Pass", pricePesewas: 700, durationSeconds: 86400 };
      },
    },
    accessProvisioning: {
      async isReady() { return true; },
      async activate() { return { active: true }; },
    },
    smsSender: { async send() { return { sent: true }; } },
    paystackSecretKey: "test-secret",
    credentialEncryptionKey: "test-credential-encryption-key-at-least-32",
    paystackCallbackUrl: "https://portal.example/payment/return",
    paymentFetch: async () => {
      providerCalled = true;
      throw new Error("Paystack must not be called.");
    },
  });

  const missingTarget = await request(app)
    .post("/api/payments/initialize")
    .send({
      packageId: "607f1f77bcf86cd799439011",
      phone: "0241234567",
      buyingForSomeoneElse: false,
      email: "customer@example.com",
    });
  assert.equal(missingTarget.status, 503);
  assert.equal(missingTarget.body.error.message, "Online checkout is disabled until its RouterOS target is configured.");

  const disabledRouterApp = createApp({
    paymentRouterId: "607f1f77bcf86cd799439012",
    paymentRouterRepository: {
      async findEnabledMikroTikById() { return null; },
    },
    paymentPackageRepository: {
      async findEnabledById(id) {
        return { _id: id, name: "Daily Pass", pricePesewas: 700, durationSeconds: 86400 };
      },
    },
    accessProvisioning: {
      async isReady() { return true; },
      async activate() { return { active: true }; },
    },
    smsSender: { async send() { return { sent: true }; } },
    paystackSecretKey: "test-secret",
    credentialEncryptionKey: "test-credential-encryption-key-at-least-32",
    paystackCallbackUrl: "https://portal.example/payment/return",
    paymentFetch: async () => {
      providerCalled = true;
      throw new Error("Paystack must not be called.");
    },
  });
  const disabledTarget = await request(disabledRouterApp)
    .post("/api/payments/initialize")
    .send({
      packageId: "607f1f77bcf86cd799439011",
      phone: "0241234567",
      buyingForSomeoneElse: false,
      email: "customer@example.com",
    });
  assert.equal(disabledTarget.status, 503);
  assert.equal(disabledTarget.body.error.message, "The configured payment router is unavailable or disabled.");
  assert.equal(providerCalled, false);

  const browserSelectedRouter = await request(disabledRouterApp)
    .post("/api/payments/initialize")
    .send({
      packageId: "607f1f77bcf86cd799439011",
      phone: "0241234567",
      buyingForSomeoneElse: false,
      email: "customer@example.com",
      routerId: "607f1f77bcf86cd799439013",
    });
  assert.equal(browserSelectedRouter.status, 400);
  assert.equal(providerCalled, false);
});

test("automatic hotspot sign-in returns a one-time MikroTik CHAP response", async () => {
  const reference = "XL-1700000000000-0123456789abcdef";
  const token = "b".repeat(64);
  const encryptionKey = "test-credential-encryption-key-at-least-32";
  const username = "AB12CD34";
  const password = "EF56GH78";
  const chapId = "7";
  const chapChallenge = "0123456789abcdef0123456789abcdef";
  const storedTransaction = {
    reference,
    accessCredentialsEncrypted: encryptAccessCredentials(
      { username, password },
      encryptionKey,
      reference,
    ),
  };
  let tokenConsumed = false;
  const app = createApp({
    paymentRepository: {
      async consumeAutoConnect(candidateReference, tokenHash) {
        if (
          tokenConsumed ||
          candidateReference !== reference ||
          tokenHash !== createHash("sha256").update(token, "utf8").digest("hex")
        ) {
          return null;
        }
        tokenConsumed = true;
        return storedTransaction;
      },
    },
    credentialEncryptionKey: encryptionKey,
  });

  const response = await request(app)
    .post(`/api/payments/auto-connect/${reference}`)
    .send({ token, chapId, chapChallenge });

  assert.equal(response.status, 200);
  assert.deepEqual(response.body, {
    username,
    chapResponse: createHash("md5")
      .update(`${chapId}${password}${chapChallenge}`, "utf8")
      .digest("hex"),
  });
  assert.equal(Object.hasOwn(response.body, "password"), false);

  const reuse = await request(app)
    .post(`/api/payments/auto-connect/${reference}`)
    .send({ token, chapId, chapChallenge });
  assert.equal(reuse.status, 404);
});

test("Paystack checkout stays disabled when SMS delivery is not configured", async () => {
  let providerCalled = false;
  const app = createApp({
    paymentRouterId: "607f1f77bcf86cd799439012",
    paymentRouterRepository: {
      async findEnabledMikroTikById(id) {
        return { _id: id, vendor: "mikrotik", enabled: true };
      },
    },
    paymentPackageRepository: {
      async findEnabledById(id) {
        return {
          _id: id,
          name: "Daily Pass",
          pricePesewas: 700,
          durationSeconds: 86400,
        };
      },
    },
    accessProvisioning: {
      async isReady() { return true; },
      async activate() { return { active: true }; },
    },
    paystackSecretKey: "test-secret",
    paystackCallbackUrl: "https://portal.example/payment/return",
    paymentFetch: async () => {
      providerCalled = true;
      throw new Error("Paystack must not be called.");
    },
  });
  const response = await request(app)
    .post("/api/payments/initialize")
    .send({
      packageId: "607f1f77bcf86cd799439011",
      phone: "0241234567",
      buyingForSomeoneElse: false,
      email: "customer@example.com",
    });

  assert.equal(response.status, 503);
  assert.equal(response.body.error.message, "Online checkout is disabled until purchase SMS delivery is configured.");
  assert.equal(providerCalled, false);
});

test("Paystack checkout stays disabled until access credentials can be encrypted", async () => {
  let providerCalled = false;
  const app = createApp({
    paymentRouterId: "607f1f77bcf86cd799439012",
    paymentRouterRepository: {
      async findEnabledMikroTikById(id) {
        return { _id: id, vendor: "mikrotik", enabled: true };
      },
    },
    paymentPackageRepository: {
      async findEnabledById(id) {
        return { _id: id, name: "Daily Pass", pricePesewas: 700, durationSeconds: 86400 };
      },
    },
    accessProvisioning: {
      async isReady() { return true; },
      async activate() { return { active: true }; },
    },
    smsSender: { async send() { return { sent: true }; } },
    paystackSecretKey: "test-secret",
    paystackCallbackUrl: "https://portal.example/payment/return",
    paymentFetch: async () => {
      providerCalled = true;
      throw new Error("Paystack must not be called.");
    },
  });
  const response = await request(app)
    .post("/api/payments/initialize")
    .send({
      packageId: "607f1f77bcf86cd799439011",
      phone: "0241234567",
      buyingForSomeoneElse: false,
      email: "customer@example.com",
    });

  assert.equal(response.status, 503);
  assert.equal(response.body.error.message, "Online checkout is disabled until access credential encryption is configured.");
  assert.equal(providerCalled, false);
});

test("Paystack webhook verifies signature and provider transaction before recording success", async () => {
  const routerId = "607f1f77bcf86cd799439012";
  const transaction = {
    _id: "607f191e810c19729de860ea",
    reference: "XL-test-reference",
    providerReference: "XL-test-reference",
    status: "pending",
    amountPesewas: 700,
    routerId,
    compensationRatePercent: 5,
    recipientPhone: "+233209876543",
    activationStatus: "pending",
    smsStatus: "pending",
    packageSnapshot: { name: "Daily Pass" },
  };
  const activationUpdates = [];
  const smsUpdates = [];
  let activations = 0;
  let activationCredentials;
  let smsMessage;
  const app = createApp({
    paymentRepository: {
      async findByReference(reference) { return reference === transaction.reference ? transaction : null; },
      async markPaid(_reference, verifiedAt, credentialData) {
        Object.assign(transaction, { status: "success", verifiedAt, ...credentialData });
        return transaction;
      },
      async markActivation(_id, status) { activationUpdates.push(status); },
      async markSms(_id, status) { smsUpdates.push(status); transaction.smsStatus = status; },
    },
    accessProvisioning: {
      async isReady() { return true; },
      async activate(_transaction, credentials) {
        activations += 1;
        assert.equal(String(_transaction.routerId), routerId);
        activationCredentials = credentials;
        assert.match(credentials.username, /^[A-Z0-9]{8}$/);
        assert.match(credentials.password, /^[A-Z0-9]{16}$/);
        return { active: true };
      },
    },
    smsSender: {
      async send(input) { smsMessage = input; return { sent: true }; },
    },
    paystackSecretKey: "test-secret",
    credentialEncryptionKey: "test-credential-encryption-key-at-least-32",
    paymentFetch: async () => new Response(JSON.stringify({
      status: true,
      data: {
        status: "success",
        amount: 700,
        currency: "GHS",
        reference: transaction.providerReference,
      },
    }), { status: 200, headers: { "Content-Type": "application/json" } }),
  });
  const body = JSON.stringify({
    event: "charge.success",
    data: { reference: transaction.reference },
  });
  const signature = createHmac("sha512", "test-secret").update(body).digest("hex");
  const response = await request(app)
    .post("/api/payments/webhook")
    .set("Content-Type", "application/json")
    .set("x-paystack-signature", signature)
    .send(body);

  assert.equal(response.status, 200);
  assert.equal(response.body.activated, true);
  assert.equal(response.body.smsStatus, "sent");
  assert.equal(transaction.status, "success");
  assert.equal(transaction.compensationPesewas, 35);
  assert.equal(transaction.accessUsername, activationCredentials.username);
  assert.equal(activations, 1);
  assert.deepEqual(activationUpdates, ["active"]);
  assert.equal(smsMessage.to, "+233209876543");
  assert.equal(smsMessage.idempotencyKey, transaction.reference);
  assert.match(smsMessage.message, /Wi-Fi access is active/);
  assert.ok(smsMessage.message.includes(`username ${activationCredentials.username}, password ${activationCredentials.password}`));
  assert.deepEqual(smsUpdates, ["sent"]);
});

test("failed SMS delivery is reported in the webhook and payment status", async () => {
  const reference = "XL-1700000000000-0123456789abcdef";
  const transaction = {
    _id: "607f191e810c19729de860ea",
    reference,
    providerReference: reference,
    status: "pending",
    amountPesewas: 700,
    routerId: "607f1f77bcf86cd799439012",
    compensationRatePercent: 0,
    recipientPhone: "+233209876543",
    activationStatus: "pending",
    smsStatus: "pending",
    packageSnapshot: { name: "Daily Pass" },
  };
  const app = createApp({
    paymentRepository: {
      async findByReference(value) {
        return value === reference ? transaction : null;
      },
      async markPaid(_reference, verifiedAt, credentialData) {
        Object.assign(transaction, { status: "success", verifiedAt, ...credentialData });
        return transaction;
      },
      async markActivation(_id, status, errorCode) {
        Object.assign(transaction, { activationStatus: status, errorCode });
      },
      async markSms(_id, status, errorCode) {
        Object.assign(transaction, { smsStatus: status, smsErrorCode: errorCode });
      },
    },
    accessProvisioning: {
      async activate() { return { active: true }; },
    },
    smsSender: {
      async send() { throw new Error("Provider response must not be exposed."); },
    },
    paystackSecretKey: "test-secret",
    credentialEncryptionKey: "test-credential-encryption-key-at-least-32",
    paymentFetch: async () => new Response(JSON.stringify({
      status: true,
      data: {
        status: "success",
        amount: 700,
        currency: "GHS",
        reference,
      },
    }), { status: 200, headers: { "Content-Type": "application/json" } }),
  });
  const body = JSON.stringify({ event: "charge.success", data: { reference } });
  const signature = createHmac("sha512", "test-secret").update(body).digest("hex");
  const webhookResponse = await request(app)
    .post("/api/payments/webhook")
    .set("Content-Type", "application/json")
    .set("x-paystack-signature", signature)
    .send(body);

  assert.equal(webhookResponse.status, 200);
  assert.equal(webhookResponse.body.activated, true);
  assert.equal(webhookResponse.body.smsStatus, "failed");
  assert.equal(transaction.status, "success");
  assert.equal(transaction.activationStatus, "active");
  assert.equal(transaction.smsStatus, "failed");

  const statusResponse = await request(app).get(`/api/payments/status/${reference}`);
  assert.equal(statusResponse.status, 200);
  assert.equal(statusResponse.body.smsStatus, "failed");
});

test("successful purchases explicitly record SMS as unconfigured until a delivery provider is connected", async () => {
  const transaction = {
    _id: "607f191e810c19729de860ea",
    reference: "XL-test-reference",
    status: "success",
    amountPesewas: 700,
    recipientPhone: "+233209876543",
    activationStatus: "active",
    smsStatus: "pending",
    packageSnapshot: { name: "Daily Pass" },
  };
  let smsStatus;
  const app = createApp({
    paymentRepository: {
      async findByReference() { return transaction; },
      async markSms(_id, status) { smsStatus = status; },
    },
    paystackSecretKey: "test-secret",
  });
  const body = JSON.stringify({ event: "charge.success", data: { reference: transaction.reference } });
  const signature = createHmac("sha512", "test-secret").update(body).digest("hex");
  const response = await request(app)
    .post("/api/payments/webhook")
    .set("Content-Type", "application/json")
    .set("x-paystack-signature", signature)
    .send(body);

  assert.equal(response.status, 200);
  assert.equal(smsStatus, "not_configured");
});

test("initial package seed inserts configured prices and durations into an empty collection", async () => {
  let inserted;
  const model = {
    async countDocuments() {
      return 0;
    },
    async insertMany(packages) {
      inserted = packages;
    },
  };

  assert.equal(await seedInitialPackages(model), 3);
  assert.deepEqual(inserted, initialPackages);
  assert.deepEqual(
    inserted.map(({ name, pricePesewas, durationSeconds }) => ({
      name,
      pricePesewas,
      durationSeconds,
    })),
    [
      { name: "Daily Pass", pricePesewas: 700, durationSeconds: 86400 },
      { name: "3-Day Pass", pricePesewas: 2000, durationSeconds: 259200 },
      { name: "Weekly Pass", pricePesewas: 4000, durationSeconds: 604800 },
    ],
  );
});

test("initial package seed leaves an existing catalog unchanged", async () => {
  let insertAttempted = false;
  const model = {
    async countDocuments() {
      return 1;
    },
    async insertMany() {
      insertAttempted = true;
    },
  };

  assert.equal(await seedInitialPackages(model), 0);
  assert.equal(insertAttempted, false);
});
