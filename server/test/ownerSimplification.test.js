import assert from "node:assert/strict";
import { test } from "node:test";
import request from "supertest";
import { createApp } from "../app.js";
import { createRouterEnrollmentService } from "../routerEnrollment.js";

test("Paystack checkout works without customer email and derives a server-side email from phone", async () => {
  const packageId = "607f1f77bcf86cd799439011";
  const routerId = "607f1f77bcf86cd799439012";
  const plan = {
    _id: packageId,
    name: "Daily Pass",
    pricePesewas: 700,
    durationSeconds: 86400,
  };
  const pendingTransactions = new Map();
  let providerBody;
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
      async getCustomerCompensationRatePercent() { return 0; },
    },
    paymentRepository: {
      async create(input) {
        const tx = { ...input, _id: "607f191e810c19729de860ea" };
        pendingTransactions.set(input.reference, tx);
        return tx;
      },
      async updatePending(reference, update) {
        Object.assign(pendingTransactions.get(reference), update);
      },
    },
    accessProvisioning: {
      async isReady() { return true; },
      async activate() { throw new Error("Must not activate during initialize"); },
    },
    smsSender: { async send() {} },
    paystackSecretKey: "sk_test_no_email_checkout",
    paystackCallbackUrl: "https://xlink.example.com/",
    credentialEncryptionKey: "c".repeat(40),
    paymentFetch: async (_url, options) => {
      providerBody = JSON.parse(options.body);
      return {
        ok: true,
        headers: new Headers({ "content-type": "application/json" }),
        async json() {
          return {
            status: true,
            data: {
              authorization_url: "https://checkout.paystack.com/noemail123",
              reference: providerBody.reference,
            },
          };
        },
        async text() {
          return JSON.stringify({
            status: true,
            data: {
              authorization_url: "https://checkout.paystack.com/noemail123",
              reference: providerBody.reference,
            },
          });
        },
      };
    },
  });

  const okRes = await request(app)
    .post("/api/payments/initialize")
    .send({
      packageId,
      phone: "0241234567",
      buyingForSomeoneElse: false,
    });

  assert.equal(okRes.status, 201);
  assert.equal(okRes.body.authorizationUrl, "https://checkout.paystack.com/noemail123");
  assert.equal(providerBody.email, "233241234567@customers.xlinkhotspot.com");

  const badEmailRes = await request(app)
    .post("/api/payments/initialize")
    .send({
      packageId,
      phone: "0241234567",
      buyingForSomeoneElse: false,
      email: "not-an-email",
    });
  assert.equal(badEmailRes.status, 400);
});

test("getOnboardingStatus returns plain-English connectionSummary and never fakes Connected from gateway-only availability", async () => {
  const routerId = "607f1f77bcf86cd799439011";
  const ownerId = "507f1f77bcf86cd799439011";
  const actor = { id: ownerId, role: "owner" };
  let routerDoc = {
    _id: routerId,
    ownerId,
    displayName: "Main Shop",
    location: "Accra",
    vendor: "mikrotik",
    enabled: true,
    registrationStatus: "unregistered",
    onboardingMode: "fresh-xlink",
  };
  let gatewayRegistration = null;
  let gatewayStatus = { status: "available", reason: "OK", lastAgentHeartbeatAt: new Date().toISOString() };
  let proxyStatus = { online: true, lastPollAt: new Date().toISOString() };
  let proxyHealth = null;

  const service = createRouterEnrollmentService({
    repository: {
      async findRouterById(id) {
        return id === routerId ? { ...routerDoc } : null;
      },
    },
    userRepository: {
      async findById(id) {
        return id === ownerId ? { _id: ownerId, role: "owner", active: true } : null;
      },
      async findPrimaryOwner() {
        return { _id: ownerId, role: "owner", active: true };
      },
      async findOwner() {
        return { _id: ownerId, role: "owner", active: true };
      },
    },
    routerGatewayService: {
      async getProvisioningStatus() { return gatewayStatus; },
      async getRouterRegistration() { return { registration: gatewayRegistration }; },
      async getInstallationConfiguration() {
        return {
          gatewayId: "xlink-london-01",
          tunnelCidr: "10.89.0.0/24",
          gatewayTunnelAddress: "10.89.0.1",
          endpointAddress: "203.0.113.10",
          endpointPort: 51820,
          publicKey: Buffer.alloc(32, 3).toString("base64"),
        };
      },
    },
    proxyHealthStore: {
      async getProxyStatus() { return proxyStatus; },
      async getRouterHealth() { return proxyHealth; },
    },
    installationApiUrl: "https://api.xlink.example.com",
    audit: async () => {},
  });

  // 1. Gateway online alone must NOT show Connected
  const ready = await service.getOnboardingStatus({ routerId, actor });
  assert.equal(ready.connectionSummary.connected, false);
  assert.equal(ready.connectionSummary.stage, "ready");
  assert.equal(ready.manageable, false);

  // 2. Command issued -> Setting up router
  routerDoc = {
    ...routerDoc,
    registrationStatus: "pending",
    enrollmentExpiresAt: new Date(Date.now() + 600_000).toISOString(),
  };
  const settingUp = await service.getOnboardingStatus({ routerId, actor });
  assert.equal(settingUp.connectionSummary.stage, "setting_up");
  assert.equal(settingUp.connectionSummary.headline, "Setting up router");
  assert.equal(settingUp.connectionSummary.connected, false);

  // 3. Registered -> Connecting securely
  routerDoc = { ...routerDoc, registrationStatus: "registered" };
  const connecting = await service.getOnboardingStatus({ routerId, actor });
  assert.equal(connecting.connectionSummary.stage, "connecting_securely");
  assert.equal(connecting.connectionSummary.headline, "Connecting securely");
  assert.equal(connecting.connectionSummary.connected, false);

  // 4. Tunnel connected, management auth pending -> Finishing setup
  gatewayRegistration = {
    active: true,
    provisioningStatus: "provisioned",
    status: "connected",
    tunnelAddress: "10.89.0.2",
    connectedAt: new Date().toISOString(),
  };
  const finishing = await service.getOnboardingStatus({ routerId, actor });
  assert.equal(finishing.connectionSummary.stage, "finishing_setup");
  assert.equal(finishing.connectionSummary.headline, "Finishing setup");
  assert.equal(finishing.connectionSummary.connected, false);

  // 5. Tunnel connected AND management authenticated -> Connected!
  proxyHealth = {
    managementConnectionStatus: "connected",
    routerOsStatus: "authenticated",
    reportedAt: new Date().toISOString(),
  };
  const connected = await service.getOnboardingStatus({ routerId, actor });
  assert.equal(connected.connectionSummary.stage, "connected");
  assert.equal(connected.connectionSummary.headline, "Your router is connected and ready!");
  assert.equal(connected.connectionSummary.connected, true);
  assert.ok(connected.connectionSummary.connectedSince);

  // 6. Auth error -> Connection needs attention
  proxyHealth = {
    managementConnectionStatus: "connected",
    routerOsStatus: "certificate_error",
    reportedAt: new Date().toISOString(),
  };
  const attention = await service.getOnboardingStatus({ routerId, actor });
  assert.equal(attention.connectionSummary.stage, "needs_attention");
  assert.equal(attention.connectionSummary.headline, "Connection needs attention");
  assert.equal(attention.connectionSummary.connected, false);
  assert.equal(attention.connectionSummary.canRetry, true);
});

test("router wizard Save & Get Command payload matches backend contract without duplicates while unsupported fields stay rejected", async () => {
  const OWNER_ID = "507f1f77bcf86cd799439011";
  const identity = {
    _id: OWNER_ID,
    email: "owner@example.com",
    passwordHash: "stored-hash",
    role: "owner",
    active: true,
  };
  const created = new Map();
  let seq = 1;
  const userRepository = {
    async findByEmail(email) { return email === identity.email ? identity : null; },
    async findActiveById(id) { return id === OWNER_ID ? identity : null; },
    async updateLastLogin() {},
  };
  const routerRepository = {
    async list() { return [...created.values()]; },
    async findById(id) { return created.get(id) ?? null; },
    async create(data) {
      const id = `607f1f77bcf86cd7994390${String(seq++).padStart(2, "0")}`;
      const doc = { _id: id, ...data, registrationStatus: "unregistered", connectionStatus: "unknown" };
      created.set(id, doc);
      return doc;
    },
    async update(id, data) {
      const existing = created.get(id);
      if (!existing) return null;
      const updated = { ...existing, ...data };
      created.set(id, updated);
      return updated;
    },
    async disable() { return null; },
  };
  const app = createApp({
    userRepository,
    routerRepository,
    auditRepository: { async create() {} },
    comparePassword: async (password) => password === "StrongOwnerPass123!",
  });
  const agent = request.agent(app);

  const loginRes = await agent
    .post("/api/admin/auth/login")
    .set("Origin", "http://localhost:5173")
    .send({ email: "owner@example.com", password: "StrongOwnerPass123!" });
  assert.equal(loginRes.status, 200);

  const wizardPayload = {
    displayName: "Main Shop Accra",
    location: "Main Shop, Accra",
    vendor: "mikrotik",
    managementMode: "private-network",
    managementAddress: "192.168.90.1",
    deviceModel: "RB760iGS",
    firmwareVersion: "7.25.2",
    hotspotSettings: {
      ssid: "XLINK HOTSPOT",
      portalProfile: "default",
      packageMappings: [],
    },
    setupProfile: {
      routerState: "blank",
      wifiVouchers: true,
      pppoeLines: false,
      brandedPortal: true,
      blockHotspotSharing: true,
      capacity: "S",
      loginPageAddress: "192.168.90.1",
      officeNetwork: false,
      internetPort: "ether1",
    },
    enabled: true,
  };

  // Unsupported status field must STILL be rejected
  const badRes = await agent
    .post("/api/admin/routers")
    .set("Origin", "http://localhost:5173")
    .send({ ...wizardPayload, status: "active" });
  assert.equal(badRes.status, 400);
  assert.equal(badRes.body.error.message, "Router details contain unsupported fields.");
  assert.equal(created.size, 0);

  // Clean blank-router payload succeeds
  const createRes = await agent
    .post("/api/admin/routers")
    .set("Origin", "http://localhost:5173")
    .send(wizardPayload);
  assert.equal(createRes.status, 201);
  assert.equal(created.size, 1);
  const routerId = createRes.body.router.id;
  assert.equal(createRes.body.router.deviceModel, "RB760iGS");
  assert.equal(createRes.body.router.firmwareVersion, "7.25.2");

  // Switching to an already-working router updates in place (no duplicate) with safe flags
  const patchRes = await agent
    .patch(`/api/admin/routers/${routerId}`)
    .set("Origin", "http://localhost:5173")
    .send({
      ...wizardPayload,
      setupProfile: {
        ...wizardPayload.setupProfile,
        routerState: "working",
        blockHotspotSharing: false,
        officeNetwork: false,
      },
    });
  assert.equal(patchRes.status, 200);
  assert.equal(created.size, 1);
  assert.equal(patchRes.body.router.setupProfile.routerState, "working");
});

