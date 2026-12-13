import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import bcrypt from "bcryptjs";
import request from "supertest";
import { createApp } from "../app.js";
import { createDevelopmentStorage } from "../developmentStorage.js";
import { HttpError } from "../errors.js";
import { createRouterEnrollmentService } from "../routerEnrollment.js";

const ownerId = "507f1f77bcf86cd799439011";
const otherOwnerId = "507f1f77bcf86cd799439022";
const firstRouterId = "607f1f77bcf86cd799439011";
const secondRouterId = "607f1f77bcf86cd799439022";
const sessionSecret = "test-session-secret-with-at-least-32-characters";
const deviceKey = Buffer.alloc(32, 1).toString("base64");
const otherDeviceKey = Buffer.alloc(32, 2).toString("base64");

function createMemoryEnrollmentRepository(records = []) {
  const routers = new Map(records.map((record) => [record._id, structuredClone(record)]));
  return {
    routers,
    async findRouterById(id) {
      const record = routers.get(id);
      return record ? structuredClone(record) : null;
    },
    async assignOwnerIfMissing({ routerId, ownerId: businessOwnerId }) {
      const record = routers.get(routerId);
      if (!record || record.ownerId != null) return null;
      record.ownerId = businessOwnerId;
      return structuredClone(record);
    },
    async issueToken({ routerId, ownerId: businessOwnerId, tokenHash, createdAt, expiresAt }) {
      const record = routers.get(routerId);
      if (
        !record ||
        String(record.ownerId) !== String(businessOwnerId) ||
        !record.enabled ||
        record.registrationStatus === "registered" ||
        (
          record.registrationStatus === "pending" &&
          record.enrollmentExpiresAt &&
          new Date(record.enrollmentExpiresAt) > createdAt
        )
      ) {
        return null;
      }
      record.registrationStatus = "pending";
      record.enrollmentTokenHash = tokenHash;
      record.enrollmentCreatedAt = createdAt;
      record.enrollmentExpiresAt = expiresAt;
      record.registeredAt = null;
      delete record.devicePublicKey;
      return structuredClone(record);
    },
    async revokeToken({ routerId, ownerId: businessOwnerId }) {
      const record = routers.get(routerId);
      if (
        !record ||
        String(record.ownerId) !== String(businessOwnerId) ||
        record.registrationStatus !== "pending" ||
        !record.enrollmentTokenHash
      ) {
        return null;
      }
      record.registrationStatus = "unregistered";
      delete record.enrollmentTokenHash;
      delete record.enrollmentExpiresAt;
      return structuredClone(record);
    },
    async findByEnrollmentTokenHash(tokenHash) {
      const record = [...routers.values()].find((router) => router.enrollmentTokenHash === tokenHash);
      return record ? structuredClone(record) : null;
    },
    async redeem({ tokenHash, devicePublicKey, registeredAt }) {
      const record = [...routers.values()].find((router) => router.enrollmentTokenHash === tokenHash);
      if (
        !record ||
        record.registrationStatus !== "pending" ||
        !record.enrollmentExpiresAt ||
        new Date(record.enrollmentExpiresAt) <= registeredAt ||
        !record.enabled ||
        record.ownerId == null
      ) {
        return null;
      }
      if ([...routers.values()].some((router) =>
        router._id !== record._id && router.devicePublicKey === devicePublicKey
      )) {
        const error = new Error("Duplicate device public key.");
        error.code = 11000;
        throw error;
      }
      record.registrationStatus = "registered";
      record.registeredAt = registeredAt;
      record.devicePublicKey = devicePublicKey;
      return structuredClone(record);
    },
    async findByDevicePublicKey(publicKey) {
      const record = [...routers.values()].find((router) => router.devicePublicKey === publicKey);
      return record ? { _id: record._id } : null;
    },
    async revokePendingForDisabledRouter(routerId) {
      const record = routers.get(routerId);
      if (record?.registrationStatus === "pending") {
        record.registrationStatus = "unregistered";
        delete record.enrollmentTokenHash;
        delete record.enrollmentExpiresAt;
      }
    },
  };
}

function createRouterRecord(id = firstRouterId, routerOwnerId = ownerId) {
  return {
    _id: id,
    ownerId: routerOwnerId,
    displayName: "Test router",
    enabled: true,
    registrationStatus: "unregistered",
    connectionStatus: "unknown",
  };
}

function createService({
  records = [createRouterRecord()],
  now = () => new Date("2026-01-01T00:00:00.000Z"),
  generateToken,
  tokenTtlMs = 60_000,
} = {}) {
  const repository = createMemoryEnrollmentRepository(records);
  const auditEvents = [];
  let tokenSequence = 0;
  const service = createRouterEnrollmentService({
    repository,
    userRepository: {
      async findBusinessOwner() {
        return { _id: ownerId, role: "owner", active: true };
      },
    },
    auditRepository: {
      async create(entry) {
        auditEvents.push(structuredClone(entry));
      },
    },
    now,
    generateToken: generateToken ?? (() => Buffer.alloc(32, ++tokenSequence).toString("base64url")),
    tokenTtlMs,
  });
  return { service, repository, auditEvents };
}

test("enrollment token generation stores only its SHA-256 hash and returns the raw token once", async () => {
  const token = Buffer.alloc(32, 7).toString("base64url");
  const { service, repository, auditEvents } = createService({ generateToken: () => token });

  const created = await service.createEnrollment({
    routerId: firstRouterId,
    actor: { id: ownerId, role: "owner" },
    ipAddress: "127.0.0.1",
  });
  const router = repository.routers.get(firstRouterId);

  assert.equal(created.enrollment.token, token);
  assert.equal(created.enrollment.status, "pending");
  assert.equal(router.enrollmentTokenHash, createHash("sha256").update(token).digest("hex"));
  assert.equal(Object.values(router).includes(token), false);
  assert.equal(JSON.stringify(auditEvents).includes(token), false);
  assert.equal(JSON.stringify(auditEvents).includes(router.enrollmentTokenHash), false);
});

test("successful redemption records registration without claiming a live connection", async () => {
  const { service, repository, auditEvents } = createService();
  const { enrollment } = await service.createEnrollment({
    routerId: firstRouterId,
    actor: { id: ownerId, role: "owner" },
  });

  const registration = await service.redeem({
    token: enrollment.token,
    devicePublicKey: deviceKey,
    ipAddress: "127.0.0.1",
  });
  const router = repository.routers.get(firstRouterId);

  assert.equal(registration.routerId, firstRouterId);
  assert.equal(registration.registrationStatus, "registered");
  assert.equal(router.registrationStatus, "registered");
  assert.equal(router.devicePublicKey, deviceKey);
  assert.equal(router.connectionStatus, "unknown");
  assert.equal(auditEvents.at(-1).action, "router.enrollment.redeem");
  assert.equal(JSON.stringify(auditEvents).includes(deviceKey), false);
});

test("expired and invalid enrollment tokens are rejected", async () => {
  let currentTime = new Date("2026-01-01T00:00:00.000Z");
  const { service } = createService({ now: () => currentTime });
  const { enrollment } = await service.createEnrollment({
    routerId: firstRouterId,
    actor: { id: ownerId, role: "owner" },
  });

  currentTime = new Date(currentTime.getTime() + 60_001);
  await assert.rejects(
    service.redeem({ token: enrollment.token, devicePublicKey: deviceKey }),
    (error) => error instanceof HttpError && error.status === 401,
  );
  await assert.rejects(
    service.redeem({ token: "invalid-token", devicePublicKey: deviceKey }),
    (error) => error instanceof HttpError && error.status === 401,
  );
});

test("redeemed tokens cannot register another identity and exact retries are idempotent", async () => {
  const { service, auditEvents } = createService();
  const { enrollment } = await service.createEnrollment({
    routerId: firstRouterId,
    actor: { id: ownerId, role: "owner" },
  });
  await service.redeem({ token: enrollment.token, devicePublicKey: deviceKey });
  const auditCount = auditEvents.length;

  const retry = await service.redeem({ token: enrollment.token, devicePublicKey: deviceKey });
  assert.equal(retry.idempotent, true);
  assert.equal(auditEvents.length, auditCount);
  await assert.rejects(
    service.redeem({ token: enrollment.token, devicePublicKey: otherDeviceKey }),
    (error) => error instanceof HttpError && error.status === 409,
  );
});

test("concurrent claims produce one registration and reject the competing identity", async () => {
  const { service, repository } = createService();
  const { enrollment } = await service.createEnrollment({
    routerId: firstRouterId,
    actor: { id: ownerId, role: "owner" },
  });

  const attempts = await Promise.allSettled([
    service.redeem({ token: enrollment.token, devicePublicKey: deviceKey }),
    service.redeem({ token: enrollment.token, devicePublicKey: otherDeviceKey }),
  ]);
  assert.equal(attempts.filter((attempt) => attempt.status === "fulfilled").length, 1);
  assert.equal(attempts.filter((attempt) => attempt.status === "rejected").length, 1);
  assert.equal(repository.routers.get(firstRouterId).registrationStatus, "registered");
});

test("routers owned by another business owner cannot receive enrollment requests", async () => {
  const { service, repository } = createService({
    records: [createRouterRecord(firstRouterId, otherOwnerId)],
  });
  await assert.rejects(
    service.createEnrollment({
      routerId: firstRouterId,
      actor: { id: ownerId, role: "owner" },
    }),
    (error) => error instanceof HttpError && error.status === 404,
  );
  assert.equal(repository.routers.get(firstRouterId).registrationStatus, "unregistered");
});

test("a device public key cannot be registered to two routers", async () => {
  const { service, repository } = createService({
    records: [createRouterRecord(), createRouterRecord(secondRouterId)],
  });
  const first = await service.createEnrollment({
    routerId: firstRouterId,
    actor: { id: ownerId, role: "owner" },
  });
  const second = await service.createEnrollment({
    routerId: secondRouterId,
    actor: { id: ownerId, role: "owner" },
  });
  await service.redeem({ token: first.enrollment.token, devicePublicKey: deviceKey });

  await assert.rejects(
    service.redeem({ token: second.enrollment.token, devicePublicKey: deviceKey }),
    (error) => error instanceof HttpError && error.status === 409,
  );
  assert.equal(repository.routers.get(secondRouterId).registrationStatus, "pending");
});

test("admin enrollment endpoints reject unauthenticated requests", async () => {
  const app = createApp({
    sessionSecret,
    secureCookies: false,
    allowedOrigins: ["http://localhost:5173"],
    isDatabaseReady: () => true,
  });
  const response = await request(app)
    .post(`/api/admin/routers/${firstRouterId}/enrollment`)
    .set("Origin", "http://localhost:5173");

  assert.equal(response.status, 401);
});

test("gateway readiness is authenticated and unavailable until a real gateway check exists", async () => {
  const app = createApp({
    sessionSecret,
    secureCookies: false,
    allowedOrigins: ["http://localhost:5173"],
    isDatabaseReady: () => true,
  });
  const unauthenticated = await request(app).get("/api/admin/provisioning/gateway");
  assert.equal(unauthenticated.status, 401);

  const storage = createDevelopmentStorage({
    email: "owner@localhost.test",
    passwordHash: await bcrypt.hash("development-password", 4),
  });
  const authenticatedApp = createApp({
    ...storage,
    allowedOrigins: ["http://localhost:5173"],
    sessionSecret,
    isDatabaseReady: () => true,
  });
  const admin = request.agent(authenticatedApp);
  await admin
    .post("/api/admin/auth/login")
    .set("Origin", "http://localhost:5173")
    .send({ email: "owner@localhost.test", password: "development-password" });

  const readiness = await admin.get("/api/admin/provisioning/gateway");
  assert.equal(readiness.status, 200);
  assert.equal(readiness.body.gateway.status, "unavailable");
  assert.match(readiness.body.gateway.reason, /WireGuard gateway is not available/);
});

test("authenticated admins can create, inspect, and revoke enrollment requests", async () => {
  const storage = createDevelopmentStorage({
    email: "owner@localhost.test",
    passwordHash: await bcrypt.hash("development-password", 4),
  });
  const app = createApp({
    ...storage,
    allowedOrigins: ["http://localhost:5173"],
    sessionSecret,
    databaseType: "in-memory",
    isDatabaseReady: () => true,
  });
  const admin = request.agent(app);
  await admin
    .post("/api/admin/auth/login")
    .set("Origin", "http://localhost:5173")
    .send({ email: "owner@localhost.test", password: "development-password" });
  const createdRouter = await admin
    .post("/api/admin/routers")
    .set("Origin", "http://localhost:5173")
    .send({
      displayName: "Enrollment API router",
      vendor: "mikrotik",
      managementMode: "private-network",
      managementAddress: "192.168.88.1",
    });
  assert.equal(createdRouter.status, 201);
  assert.equal(String((await storage.routerRepository.findById(createdRouter.body.router.id)).ownerId), storage.userRepository
    ? String((await storage.userRepository.findBusinessOwner())._id)
    : "");

  const enrollmentResponse = await admin
    .post(`/api/admin/routers/${createdRouter.body.router.id}/enrollment`)
    .set("Origin", "http://localhost:5173");
  assert.equal(enrollmentResponse.status, 201);
  const token = enrollmentResponse.body.enrollment.token;
  assert.equal(typeof token, "string");

  const statusResponse = await admin
    .get(`/api/admin/routers/${createdRouter.body.router.id}/enrollment`);
  assert.equal(statusResponse.status, 200);
  assert.equal(statusResponse.body.enrollment.status, "pending");
  assert.equal("token" in statusResponse.body.enrollment, false);
  assert.equal("enrollmentTokenHash" in statusResponse.body.enrollment, false);

  const registration = await request(app)
    .post("/api/router-enrollment/redeem")
    .send({ token, devicePublicKey: deviceKey });
  assert.equal(registration.status, 200);
  assert.equal(registration.body.registrationStatus, "registered");

  const routerList = await admin.get("/api/admin/routers");
  const registeredRouter = routerList.body.routers.find((router) => router.id === createdRouter.body.router.id);
  assert.equal(registeredRouter.registrationStatus, "registered");
  assert.equal(registeredRouter.connectionStatus, "unknown");
  assert.equal(registeredRouter.gatewayHandshakeAt, null);
  assert.equal(registeredRouter.routerAuthenticatedAt, null);

  const secondRouter = await admin
    .post("/api/admin/routers")
    .set("Origin", "http://localhost:5173")
    .send({
      displayName: "Enrollment API router two",
      vendor: "mikrotik",
      managementMode: "private-network",
      managementAddress: "192.168.88.2",
    });
  assert.equal(secondRouter.status, 201);
  const secondEnrollment = await admin
    .post(`/api/admin/routers/${secondRouter.body.router.id}/enrollment`)
    .set("Origin", "http://localhost:5173");
  assert.equal(secondEnrollment.status, 201);

  const revoked = await admin
    .delete(`/api/admin/routers/${secondRouter.body.router.id}/enrollment`)
    .set("Origin", "http://localhost:5173");
  assert.equal(revoked.status, 200);
  assert.equal(revoked.body.enrollment.status, "unregistered");

  const redemption = await request(app)
    .post("/api/router-enrollment/redeem")
    .send({ token: secondEnrollment.body.enrollment.token, devicePublicKey: otherDeviceKey });
  assert.equal(redemption.status, 401);
});
