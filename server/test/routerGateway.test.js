import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import mongoose from "mongoose";
import request from "supertest";
import { createApp } from "../app.js";
import { assertRouterGatewayConfig } from "../config.js";
import { createMemoryRouterCommandRepository, createRouterConnectorRouter, signConnectorRequest } from "../remoteRouter.js";
import { RouterGatewayRegistration } from "../models/RouterGatewayRegistration.js";
import {
  createRouterGatewayRouter,
  createRouterGatewayService,
  signRouterGatewayRequest,
} from "../routerGateway.js";

afterEach(async () => {
  await mongoose.disconnect();
});

const ownerId = "507f1f77bcf86cd799439011";
const firstRouterId = "607f1f77bcf86cd799439011";
const secondRouterId = "607f1f77bcf86cd799439022";
const gatewayId = "edge-gateway-1";
const gatewaySecret = "gateway-test-secret-with-at-least-32-characters";
const sessionSecret = "test-session-secret-with-at-least-32-characters";
const firstPublicKey = Buffer.alloc(32, 1).toString("base64");
const secondPublicKey = Buffer.alloc(32, 2).toString("base64");

function duplicateKeyError() {
  const error = new Error("Duplicate key.");
  error.code = 11000;
  return error;
}

function createGatewayFixture({ now = () => new Date("2026-12-12T14:00:00.000Z") } = {}) {
  const routers = new Map([
    [firstRouterId, {
      _id: firstRouterId,
      vendor: "mikrotik",
      enabled: true,
      registrationStatus: "registered",
    }],
    [secondRouterId, {
      _id: secondRouterId,
      vendor: "mikrotik",
      enabled: true,
      registrationStatus: "registered",
    }],
    ["607f1f77bcf86cd799439033", {
      _id: "607f1f77bcf86cd799439033",
      vendor: "mikrotik",
      enabled: true,
      registrationStatus: "registered",
    }],
  ]);
  const registrations = new Map();
  const audits = [];
  let identitySequence = 0;
  const repository = {
    registrations,
    async create(registration) {
      if ([...registrations.values()].some((existing) =>
        existing.routerIdentity === registration.routerIdentity ||
        existing.wireGuardPublicKey === registration.wireGuardPublicKey ||
        existing.tunnelAddress === registration.tunnelAddress ||
        (existing.routerId === registration.routerId && existing.active)
      )) {
        throw duplicateKeyError();
      }
      const saved = {
        ...structuredClone(registration),
        _id: `gateway-registration-${registrations.size + 1}`,
        id: `gateway-registration-${registrations.size + 1}`,
        connectedAt: null,
        lastSeenAt: null,
        lastHandshakeAt: null,
        revokedAt: null,
        revocationReason: null,
      };
      registrations.set(saved.routerIdentity, saved);
      return structuredClone(saved);
    },
    async findLatestByRouterId(routerId) {
      const matching = [...registrations.values()]
        .filter((item) => item.routerId === routerId)
        .sort((left, right) => right.registeredAt - left.registeredAt);
      return matching[0] ? structuredClone(matching[0]) : null;
    },
    async findActiveByRouterId(routerId) {
      const found = [...registrations.values()].find((item) =>
        item.routerId === routerId && item.active
      );
      return found ? structuredClone(found) : null;
    },
    async findActiveByIdentity(identity, selectedGatewayId) {
      const found = registrations.get(identity);
      return found?.active && found.gatewayId === selectedGatewayId
        ? structuredClone(found)
        : null;
    },
    async recordHeartbeat(update) {
      const found = registrations.get(update.routerIdentity);
      if (
        !found ||
        !found.active ||
        found.gatewayId !== update.gatewayId ||
        found.status === "revoked"
      ) return null;
      Object.assign(found, update);
      return structuredClone(found);
    },
    async revokeByRouterId(routerId, { revokedAt, reason }) {
      const found = [...registrations.values()].find((item) =>
        item.routerId === routerId && item.active
      );
      if (!found) return null;
      Object.assign(found, {
        active: false,
        status: "revoked",
        revokedAt,
        revocationReason: reason,
      });
      return structuredClone(found);
    },
    async revokeByIdentity(identity, { revokedAt, reason }) {
      const found = registrations.get(identity);
      if (!found?.active) return null;
      Object.assign(found, {
        active: false,
        status: "revoked",
        revokedAt,
        revocationReason: reason,
      });
      return structuredClone(found);
    },
  };
  const service = createRouterGatewayService({
    gatewayId,
    tunnelCidr: "10.89.0.0/24",
    gatewayTunnelAddress: "10.89.0.1",
    repository,
    routerRepository: {
      async findById(id) {
        return routers.get(id) ? structuredClone(routers.get(id)) : null;
      },
    },
    auditRepository: {
      async create(entry) {
        audits.push(structuredClone(entry));
      },
    },
    now,
    generateRouterIdentity: () => `00000000-0000-4000-8000-${String(++identitySequence).padStart(12, "0")}`,
  });
  return { service, repository, routers, audits };
}

function createNonceRepository() {
  const consumed = new Set();
  return {
    async consume(id, nonce) {
      const key = `${id}:${nonce}`;
      if (consumed.has(key)) throw duplicateKeyError();
      consumed.add(key);
    },
  };
}

function signedGatewayRequest(app, {
  path,
  body,
  timestamp = Date.now(),
  nonce = Buffer.alloc(18, 3).toString("base64url"),
}) {
  const signed = signRouterGatewayRequest({
    secret: gatewaySecret,
    gatewayId,
    method: "POST",
    path,
    body,
    timestamp,
    nonce,
  });
  return request(app).post(path).set(signed.headers).send(JSON.parse(signed.body));
}

test("gateway registration assigns unique router identities and rejects duplicate peer material", async () => {
  const { service, audits } = createGatewayFixture();
  const first = await service.registerRouter({
    routerId: firstRouterId,
    wireGuardPublicKey: firstPublicKey,
    tunnelAddress: "10.89.0.2",
    actor: { id: ownerId },
  });
  const second = await service.registerRouter({
    routerId: secondRouterId,
    wireGuardPublicKey: secondPublicKey,
    tunnelAddress: "10.89.0.3",
    actor: { id: ownerId },
  });

  assert.notEqual(first.registration.routerIdentity, second.registration.routerIdentity);
  assert.equal(first.registration.status, "pending");
  assert.equal("wireGuardPublicKey" in first.registration, false);
  await assert.rejects(
    service.registerRouter({
      routerId: "607f1f77bcf86cd799439033",
      wireGuardPublicKey: firstPublicKey,
      tunnelAddress: "10.89.0.4",
      actor: { id: ownerId },
    }),
    (error) => error.status === 409,
  );
  assert.equal(JSON.stringify(audits).includes(firstPublicKey), false);
});

test("gateway configuration is validated only when the integration is enabled", () => {
  assert.doesNotThrow(() => assertRouterGatewayConfig({ routerGatewayEnabled: false }));
  const validConfig = {
    routerGatewayEnabled: true,
    routerGatewayId: gatewayId,
    routerGatewaySharedSecret: gatewaySecret,
    routerGatewayPublicKey: firstPublicKey,
    routerGatewayInterface: "wg0",
    routerGatewayTunnelCidr: "10.89.0.0/24",
    routerGatewayTunnelAddress: "10.89.0.1",
  };
  assert.doesNotThrow(() => assertRouterGatewayConfig(validConfig));
  assert.doesNotThrow(() => assertRouterGatewayConfig({
    ...validConfig,
    routerManagementEnabled: true,
    routerManagementCredentialKey: "router-management-key-test-only-32-characters",
  }));
  assert.throws(
    () => assertRouterGatewayConfig({
      ...validConfig,
      routerManagementEnabled: true,
      routerManagementCredentialKey: gatewaySecret,
    }),
    /must be separate from ROUTER_GATEWAY_SHARED_SECRET/,
  );
  assert.throws(
    () => assertRouterGatewayConfig({
      ...validConfig,
      routerManagementEnabled: true,
      routerManagementCredentialKey: undefined,
    }),
    /ROUTER_MANAGEMENT_CREDENTIAL_KEY/,
  );
  assert.throws(
    () => assertRouterGatewayConfig({
      ...validConfig,
      routerGatewayEnabled: false,
      routerManagementEnabled: true,
      routerManagementCredentialKey: "router-management-key-test-only-32-characters",
    }),
    /ROUTER_GATEWAY_ENABLED/,
  );
  assert.throws(
    () => assertRouterGatewayConfig({
      ...validConfig,
      routerManagementCredentialKey: "too-short",
    }),
    /ROUTER_MANAGEMENT_CREDENTIAL_KEY/,
  );
  assert.throws(
    () => assertRouterGatewayConfig({
      ...validConfig,
      routerGatewayTunnelAddress: "10.89.0.0",
    }),
    /valid IPv4 gateway subnet/,
  );
});

test("gateway heartbeat rejects missing, bad-signature, and replayed authentication", async () => {
  const { service } = createGatewayFixture();
  const router = createRouterGatewayRouter({
    gatewayId,
    sharedSecret: gatewaySecret,
    service,
    nonceRepository: createNonceRepository(),
  });
  const app = createApp({ routerGatewayRouter: router });
  const path = "/api/router-gateway/routers/00000000-0000-4000-8000-000000000001/heartbeat";
  const body = { connected: true };

  assert.equal((await request(app).post(path).send(body)).status, 401);

  const signed = signRouterGatewayRequest({
    secret: gatewaySecret,
    gatewayId,
    method: "POST",
    path,
    body,
    timestamp: Date.now(),
    nonce: Buffer.alloc(18, 4).toString("base64url"),
  });
  const tampered = await request(app)
    .post(path)
    .set(signed.headers)
    .send({ connected: false });
  assert.equal(tampered.status, 401);

  const accepted = await request(app).post(path).set(signed.headers).send(body);
  assert.equal(accepted.status, 410);
  const replay = await request(app).post(path).set(signed.headers).send(body);
  assert.equal(replay.status, 401);
});

test("legacy gateway heartbeat cannot claim a WireGuard connection", async () => {
  let currentTime = new Date("2026-12-12T14:00:00.000Z");
  const { service, repository } = createGatewayFixture({ now: () => currentTime });
  const { registration } = await service.registerRouter({
    routerId: firstRouterId,
    wireGuardPublicKey: firstPublicKey,
    tunnelAddress: "10.89.0.2",
    actor: { id: ownerId },
  });
  const app = createApp({
    routerGatewayRouter: createRouterGatewayRouter({
      gatewayId,
      sharedSecret: gatewaySecret,
      service,
      nonceRepository: createNonceRepository(),
      now: () => currentTime.getTime(),
    }),
  });
  const path = `/api/router-gateway/routers/${registration.routerIdentity}/heartbeat`;
  const handshake = currentTime.toISOString();
  const untrustedHeartbeat = await signedGatewayRequest(app, {
    path,
    body: { connected: true, lastHandshakeAt: handshake },
    timestamp: currentTime.getTime(),
    nonce: Buffer.alloc(18, 5).toString("base64url"),
  });
  assert.equal(untrustedHeartbeat.status, 410);
  assert.equal(repository.registrations.get(registration.routerIdentity).status, "pending");
});

test("revoked peers remain recorded but can no longer report as authorized", async () => {
  const { service, repository } = createGatewayFixture();
  const { registration } = await service.registerRouter({
    routerId: firstRouterId,
    wireGuardPublicKey: firstPublicKey,
    tunnelAddress: "10.89.0.2",
    actor: { id: ownerId },
  });
  const revoked = await service.revokeRouter({
    routerId: firstRouterId,
    actor: { id: ownerId },
  });

  assert.equal(revoked.registration.status, "revoked");
  assert.equal(revoked.registration.active, false);
  assert.equal(repository.registrations.get(registration.routerIdentity).revocationReason, "admin");
  await assert.rejects(
    service.recordHeartbeat({
      routerIdentity: registration.routerIdentity,
      connected: true,
    }),
    (error) => error.status === 404,
  );
});

test("admin gateway APIs are role-protected and never return the router public key", async () => {
  let registration = null;
  const service = {
    async registerRouter({ routerId, wireGuardPublicKey }) {
      registration = {
        id: "gateway-registration-1",
        routerId,
        gatewayId,
        routerIdentity: "00000000-0000-4000-8000-000000000001",
        tunnelAddress: "10.89.0.2",
        status: "pending",
        active: true,
        provisioningStatus: "not_requested",
        provisioningJobId: null,
        publicKeyFingerprint: "1234567890ABCDEF",
        registeredAt: new Date().toISOString(),
        connectedAt: null,
        lastHandshakeAt: null,
        lastAgentHeartbeatAt: null,
        transferRxBytes: null,
        transferTxBytes: null,
        allowedIps: [],
        statusReason: "awaiting_provisioning",
        revokedAt: null,
      };
      return { registration };
    },
    async getRouterRegistration() { return { registration }; },
    async revokeRouter() {
      registration = { ...registration, active: false, status: "revoked", provisioningStatus: "revoked" };
      return { registration };
    },
    async getProvisioningStatus() {
      return { status: "unavailable", reason: "Agent unavailable." };
    },
    async listRouterRegistrations() { return registration ? [registration] : []; },
  };
  const owner = {
    _id: ownerId,
    email: "owner@example.test",
    passwordHash: "stored-hash",
    role: "owner",
    active: true,
  };
  const app = createApp({
    sessionSecret,
    userRepository: {
      async findByEmail() { return owner; },
      async findActiveById(id) { return id === ownerId ? owner : null; },
      async updateLastLogin() {},
    },
    routerGatewayService: service,
    comparePassword: async (password) => password === "test-password",
  });
  const agent = request.agent(app);
  const login = await agent.post("/api/admin/auth/login")
    .set("Origin", "http://localhost:5173")
    .send({ email: owner.email, password: "test-password" });
  assert.equal(login.status, 200);

  const privateKeyField = await agent.post(`/api/admin/routers/${firstRouterId}/gateway-registration`)
    .set("Origin", "http://localhost:5173")
    .send({
      privateKey: firstPublicKey,
      wireGuardPublicKey: secondPublicKey,
    });
  assert.equal(privateKeyField.status, 400);

  const registrationResponse = await agent.post(`/api/admin/routers/${firstRouterId}/gateway-registration`)
    .set("Origin", "http://localhost:5173")
  .send({ wireGuardPublicKey: firstPublicKey });
  assert.equal(registrationResponse.status, 201);
  assert.equal(JSON.stringify(registrationResponse.body).includes(firstPublicKey), false);

  const status = await agent.get(`/api/admin/routers/${firstRouterId}/gateway-registration`);
  assert.equal(status.status, 200);
  assert.equal(JSON.stringify(status.body).includes(firstPublicKey), false);

  const revoked = await agent.delete(`/api/admin/routers/${firstRouterId}/gateway-registration`)
    .set("Origin", "http://localhost:5173");
  assert.equal(revoked.status, 200);
  assert.equal(revoked.body.registration.status, "revoked");
});

test("existing on-site connector authentication remains independent of gateway routes", async () => {
  const connectorId = "onsite-connector-1";
  const connectorSecret = "connector-test-secret-with-at-least-32-characters";
  const connectorRepository = createMemoryRouterCommandRepository();
  const nonceRepository = createNonceRepository();
  const gateway = createGatewayFixture();
  const app = createApp({
    routerConnectorRouter: createRouterConnectorRouter({
      siteId: connectorId,
      sharedSecret: connectorSecret,
      repository: connectorRepository,
      nonceRepository,
    }),
    routerGatewayRouter: createRouterGatewayRouter({
      gatewayId,
      sharedSecret: gatewaySecret,
      service: gateway.service,
      nonceRepository: createNonceRepository(),
    }),
  });
  const path = "/api/connector/poll";
  const signed = signConnectorRequest({
    secret: connectorSecret,
    siteId: connectorId,
    method: "POST",
    path,
    body: {},
    nonce: Buffer.alloc(18, 8).toString("base64url"),
  });
  const response = await request(app)
    .post(path)
    .set(signed.headers)
    .send(JSON.parse(signed.body));
  assert.equal(response.status, 200);
  assert.deepEqual(response.body, { command: null });
});

test("gateway registration schema declares unique peer and active-router indexes", () => {
  const indexes = RouterGatewayRegistration.schema.indexes();
  assert.ok(indexes.some(([keys, options]) =>
    keys.routerIdentity === 1 && options.unique === true
  ));
  assert.ok(indexes.some(([keys, options]) =>
    keys.wireGuardPublicKey === 1 && options.unique === true
  ));
  assert.ok(indexes.some(([keys, options]) =>
    keys.tunnelAddress === 1 &&
    options.unique === true &&
    options.partialFilterExpression?.tunnelAddressReserved === true
  ));
  assert.ok(indexes.some(([keys, options]) =>
    keys.routerId === 1 &&
    options.unique === true &&
    options.partialFilterExpression?.active === true
  ));
});
