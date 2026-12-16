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
const fullProvisioningProfile = {
  routerState: "blank",
  installationMode: "full-provisioning",
  fullProvisioningConfirmed: true,
  wifiVouchers: false,
  pppoeLines: false,
  brandedPortal: false,
  blockHotspotSharing: false,
  officeNetwork: false,
  internetPort: "ether1",
  lanInterfaces: ["ether2", "ether3"],
  lanCidr: "192.168.88.1/24",
};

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
    async issueToken({
      routerId,
      ownerId: businessOwnerId,
      actorId,
      tokenHash,
      createdAt,
      expiresAt,
      purpose,
      gatewayId,
      enrollmentProfileHash,
      setupProfileSnapshot,
      replacePending,
      allowRegistered,
    }) {
      const record = routers.get(routerId);
      if (
        !record ||
        String(record.ownerId) !== String(businessOwnerId) ||
        !record.enabled ||
        (record.registrationStatus === "registered" && !allowRegistered) ||
        (
          record.registrationStatus === "pending" &&
          record.enrollmentExpiresAt &&
          new Date(record.enrollmentExpiresAt) > createdAt &&
          !replacePending
        ) ||
        (enrollmentProfileHash &&
          JSON.stringify(record.setupProfile ?? {}) !== JSON.stringify(setupProfileSnapshot ?? {}))
      ) {
        return null;
      }
      record.registrationStatus = allowRegistered ? "registered" : "pending";
      record.enrollmentTokenHash = tokenHash;
      record.enrollmentCreatedAt = createdAt;
      record.enrollmentExpiresAt = expiresAt;
      record.enrollmentPurpose = purpose;
      record.enrollmentProfileHash = enrollmentProfileHash ?? null;
      record.enrollmentCreatedBy = actorId;
      record.enrollmentGatewayId = gatewayId ?? null;
      if (!allowRegistered) {
        record.registeredAt = null;
        delete record.devicePublicKey;
      }
      return structuredClone(record);
    },
    async revokeToken({ routerId, ownerId: businessOwnerId, allowRegistered = false }) {
      const record = routers.get(routerId);
      if (
        !record ||
        String(record.ownerId) !== String(businessOwnerId) ||
        !["pending", "unregistered", ...(allowRegistered ? ["registered"] : [])]
          .includes(record.registrationStatus) ||
        (!record.enrollmentTokenHash && !record.installationAuthorizationHash)
      ) {
        return null;
      }
      if (!allowRegistered) record.registrationStatus = "unregistered";
      delete record.enrollmentTokenHash;
      delete record.enrollmentExpiresAt;
      delete record.enrollmentPurpose;
      delete record.enrollmentProfileHash;
      delete record.enrollmentCreatedBy;
      delete record.enrollmentGatewayId;
      delete record.installationAuthorizationHash;
      delete record.installationAuthorizationExpiresAt;
      delete record.installationAuthorizationConsumedAt;
      delete record.installationAuthorizationCreatedBy;
      delete record.installationAuthorizationGatewayId;
      delete record.installationAuthorizationProfileHash;
      return structuredClone(record);
    },
    async issueInstallationAuthorization({
      routerId,
      ownerId: businessOwnerId,
      tokenHash,
      expiresAt,
      actorId,
      gatewayId,
      registrationStatus,
      profileHash,
      setupProfileSnapshot,
    }) {
      const record = routers.get(routerId);
      if (
        !record ||
        String(record.ownerId) !== String(businessOwnerId) ||
        !record.enabled ||
        record.vendor !== "mikrotik" ||
        record.registrationStatus !== registrationStatus ||
        JSON.stringify(record.setupProfile ?? {}) !== JSON.stringify(setupProfileSnapshot ?? {})
      ) return null;
      if (registrationStatus === "pending") record.registrationStatus = "unregistered";
      delete record.enrollmentTokenHash;
      delete record.enrollmentExpiresAt;
      delete record.enrollmentProfileHash;
      if (registrationStatus !== "registered") {
        delete record.enrollmentPurpose;
        delete record.enrollmentCreatedBy;
        delete record.enrollmentGatewayId;
      }
      record.installationAuthorizationHash = tokenHash;
      record.installationAuthorizationExpiresAt = expiresAt;
      record.installationAuthorizationConsumedAt = null;
      record.installationAuthorizationCreatedBy = actorId;
      record.installationAuthorizationGatewayId = gatewayId;
      record.installationAuthorizationProfileHash = profileHash;
      return structuredClone(record);
    },
    async findByInstallationAuthorizationHash(tokenHash) {
      const record = [...routers.values()].find((router) =>
        router.installationAuthorizationHash === tokenHash
      );
      return record ? structuredClone(record) : null;
    },
    async claimInstallationAuthorization({
      routerId,
      tokenHash,
      gatewayId,
      profileHash,
      setupProfileSnapshot,
      registrationStatus,
      claimedAt,
    }) {
      const record = routers.get(routerId);
      if (
        !record ||
        record.installationAuthorizationHash !== tokenHash ||
        record.installationAuthorizationGatewayId !== gatewayId ||
        record.installationAuthorizationProfileHash !== profileHash ||
        JSON.stringify(record.setupProfile ?? {}) !== JSON.stringify(setupProfileSnapshot ?? {}) ||
        record.registrationStatus !== registrationStatus ||
        !record.enabled ||
        record.vendor !== "mikrotik" ||
        !record.installationAuthorizationExpiresAt ||
        new Date(record.installationAuthorizationExpiresAt) <= claimedAt ||
        record.installationAuthorizationConsumedAt != null
      ) return null;
      record.installationAuthorizationConsumedAt = claimedAt;
      return structuredClone(record);
    },
    async revokeInstallationAuthorization({ routerId, ownerId: businessOwnerId, tokenHash }) {
      const record = routers.get(routerId);
      if (
        !record ||
        String(record.ownerId) !== String(businessOwnerId) ||
        record.installationAuthorizationHash !== tokenHash
      ) return null;
      delete record.installationAuthorizationHash;
      delete record.installationAuthorizationExpiresAt;
      delete record.installationAuthorizationConsumedAt;
      delete record.installationAuthorizationCreatedBy;
      delete record.installationAuthorizationGatewayId;
      delete record.installationAuthorizationProfileHash;
      return structuredClone(record);
    },
    async invalidateInstallationAuthorization(routerId) {
      const record = routers.get(routerId);
      if (!record) return null;
      delete record.installationAuthorizationHash;
      delete record.installationAuthorizationExpiresAt;
      delete record.installationAuthorizationConsumedAt;
      delete record.installationAuthorizationCreatedBy;
      delete record.installationAuthorizationGatewayId;
      delete record.installationAuthorizationProfileHash;
      if (record.enrollmentPurpose === "routeros-installation") {
        if (record.registrationStatus === "pending") {
          record.registrationStatus = "unregistered";
        }
        delete record.enrollmentTokenHash;
        delete record.enrollmentExpiresAt;
        delete record.enrollmentPurpose;
        delete record.enrollmentProfileHash;
        delete record.enrollmentCreatedBy;
        delete record.enrollmentGatewayId;
      }
      return structuredClone(record);
    },
    async findByEnrollmentTokenHash(tokenHash) {
      const record = [...routers.values()].find((router) => router.enrollmentTokenHash === tokenHash);
      return record ? structuredClone(record) : null;
    },
    async redeem({
      tokenHash,
      devicePublicKey,
      registeredAt,
      enrollmentProfileHash,
      setupProfileSnapshot,
    }) {
      const record = [...routers.values()].find((router) => router.enrollmentTokenHash === tokenHash);
      if (
        !record ||
        record.registrationStatus !== "pending" ||
        !record.enrollmentExpiresAt ||
        new Date(record.enrollmentExpiresAt) <= registeredAt ||
        !record.enabled ||
        record.ownerId == null ||
        (enrollmentProfileHash &&
          (record.enrollmentProfileHash !== enrollmentProfileHash ||
            JSON.stringify(record.setupProfile ?? {}) !== JSON.stringify(setupProfileSnapshot ?? {})))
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
      delete record?.installationAuthorizationHash;
      delete record?.installationAuthorizationExpiresAt;
      delete record?.installationAuthorizationConsumedAt;
      delete record?.installationAuthorizationCreatedBy;
      delete record?.installationAuthorizationGatewayId;
      delete record?.installationAuthorizationProfileHash;
      if (record?.registrationStatus === "pending") {
        record.registrationStatus = "unregistered";
        delete record.enrollmentTokenHash;
        delete record.enrollmentExpiresAt;
        delete record.enrollmentPurpose;
        delete record.enrollmentProfileHash;
        delete record.enrollmentCreatedBy;
        delete record.enrollmentGatewayId;
      }
    },
  };
}

function createRouterRecord(id = firstRouterId, routerOwnerId = ownerId) {
  return {
    _id: id,
    ownerId: routerOwnerId,
    displayName: "Test router",
    vendor: "mikrotik",
    firmwareVersion: "7.25.2",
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
  routerGatewayService,
  installationApiUrl,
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
    routerGatewayService,
    installationApiUrl,
  });
  return { service, repository, auditEvents };
}

function createInstallationGateway() {
  let registration = null;
  const calls = [];
  const gatewaySettings = {
    gatewayId: "edge-gateway-1",
    tunnelCidr: "10.89.0.0/24",
    publicKey: Buffer.alloc(32, 9).toString("base64"),
    gatewayTunnelAddress: "10.89.0.1",
    endpointAddress: "203.0.113.8",
    endpointPort: 51820,
  };
  return {
    calls,
    getRegistration() {
      return registration;
    },
    setRegistration(value) {
      registration = structuredClone(value);
    },
    async getProvisioningStatus() {
      return { status: "available" };
    },
    async getInstallationConfiguration() {
      return gatewaySettings;
    },
    async getRouterRegistration() {
      return { registration: registration && structuredClone(registration) };
    },
    async registerRouter({ routerId, wireGuardPublicKey, actor }) {
      calls.push({ operation: "register", routerId, wireGuardPublicKey, actorId: actor.id });
      registration = {
        routerId,
        tunnelAddress: "10.89.0.2",
        active: true,
        status: "offline",
        provisioningStatus: "not_requested",
      };
      return { registration: structuredClone(registration) };
    },
    async requestProvisioning({ routerId, actor }) {
      calls.push({ operation: "provision", routerId, actorId: actor.id });
      registration.provisioningStatus = "queued";
      return { registration: structuredClone(registration) };
    },
  };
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

test("installation command uses a separate hashed download authorization and returns a personalized configuration", async () => {
  const gateway = createInstallationGateway();
  const { service, repository, auditEvents } = createService({
    routerGatewayService: gateway,
    installationApiUrl: "https://api.xlink.test",
    tokenTtlMs: 24 * 60 * 60 * 1000,
  });

  test("full-provisioning plan is included in the personalized config and changing it invalidates authorization", async () => {
    const record = createRouterRecord();
    record.setupProfile = structuredClone(fullProvisioningProfile);
    const { service, repository } = createService({
      records: [record],
      routerGatewayService: createInstallationGateway(),
      installationApiUrl: "https://api.xlink.test",
    });
    const generated = await service.createInstallationScript({
      routerId: firstRouterId,
      actor: { id: ownerId, role: "owner" },
    });
    const authorization = generated.script.match(
      /http-header-field="Authorization: Bearer ([A-Za-z0-9_-]{43})"/,
    )?.[1];
    assert.ok(authorization);
    assert.ok(repository.routers.get(firstRouterId).installationAuthorizationProfileHash);

    const configuration = await service.createInstallationConfiguration({
      routerId: firstRouterId,
      authorization,
    });
    assert.match(configuration, /Full provisioning: adding only marked/);
    assert.match(configuration, /name="xlink-lan-dhcp"/);
    assert.match(configuration, /10\.89\.0\.0\/24/);

    const changedRecord = createRouterRecord();
    changedRecord.setupProfile = structuredClone(fullProvisioningProfile);
    const changedGateway = createInstallationGateway();
    const changed = createService({
      records: [changedRecord],
      routerGatewayService: changedGateway,
      installationApiUrl: "https://api.xlink.test",
    });
    const changedCommand = await changed.service.createInstallationScript({
      routerId: firstRouterId,
      actor: { id: ownerId, role: "owner" },
    });
    const changedAuthorization = changedCommand.script.match(
      /http-header-field="Authorization: Bearer ([A-Za-z0-9_-]{43})"/,
    )?.[1];
    changed.repository.routers.get(firstRouterId).setupProfile.internetPort = "ether2";
    await assert.rejects(
      changed.service.createInstallationConfiguration({
        routerId: firstRouterId,
        authorization: changedAuthorization,
      }),
      (error) => error instanceof HttpError && error.status === 409,
    );
    assert.equal(changedGateway.calls.length, 0);
  });
  const generated = await service.createInstallationScript({
    routerId: firstRouterId,
    actor: { id: ownerId, role: "owner" },
    ipAddress: "127.0.0.1",
  });
  const authorization = generated.script.match(/http-header-field="Authorization: Bearer ([A-Za-z0-9_-]{43})"/)?.[1];
  const router = repository.routers.get(firstRouterId);

  assert.ok(authorization);
  assert.match(generated.script, /\/api\/router-installation\/607f1f77bcf86cd799439011\/config/);
  assert.doesNotMatch(generated.script, /\/api\/router-installation\/[^"\r\n]*\?/);
  assert.doesNotMatch(generated.script, /\/interface\/wireguard\/add/);
  assert.doesNotMatch(generated.script, /private-key=/i);
  assert.equal(router.installationAuthorizationHash, createHash("sha256").update(authorization).digest("hex"));
  assert.equal(router.enrollmentTokenHash, undefined);
  assert.equal(JSON.stringify(auditEvents).includes(authorization), false);
  assert.ok(generated.expiresAt.getTime() <= Date.parse("2026-01-01T00:15:00.000Z"));

  const configuration = await service.createInstallationConfiguration({
    routerId: firstRouterId,
    authorization,
    ipAddress: "127.0.0.1",
  });
  const token = configuration.match(/token\\":\\"([A-Za-z0-9_-]{43})/)?.[1];
  assert.ok(token);
  assert.match(configuration, /\/interface\/wireguard\/add/);
  assert.match(configuration, /devicePublicKey/);
  assert.doesNotMatch(configuration, /private-key=/i);
  assert.equal(router.enrollmentPurpose, "routeros-installation");
  assert.equal(router.enrollmentGatewayId, "edge-gateway-1");
  assert.equal(router.enrollmentTokenHash, createHash("sha256").update(token).digest("hex"));
  assert.equal(JSON.stringify(auditEvents).includes(token), false);
  assert.equal(JSON.stringify(auditEvents).includes(configuration), false);

  const redemption = await service.redeem({
    token,
    devicePublicKey: deviceKey,
    ipAddress: "127.0.0.1",
  });
  assert.equal(redemption.gateway.tunnelAddress, "10.89.0.2");
  assert.equal(redemption.gateway.tunnelCidr, "10.89.0.0/24");
  assert.equal(redemption.gateway.publicKey, Buffer.alloc(32, 9).toString("base64"));
  assert.equal(redemption.gateway.endpointPort, 51820);
  assert.deepEqual(gateway.calls.map((call) => call.operation), ["register", "provision"]);
  assert.equal(gateway.calls[0].wireGuardPublicKey, deviceKey);
  assert.equal(gateway.calls[0].actorId, ownerId);
  assert.equal(JSON.stringify(gateway.calls).includes("privateKey"), false);
});

test("installation authorization is not issued if the saved profile changes during generation", async () => {
  const record = createRouterRecord();
  record.setupProfile = { internetPort: "ether1" };
  const gateway = createInstallationGateway();
  const { service, repository } = createService({
    records: [record],
    routerGatewayService: {
      ...gateway,
      async getInstallationConfiguration() {
        repository.routers.get(firstRouterId).setupProfile.capacity = "M";
        return gateway.getInstallationConfiguration();
      },
    },
    installationApiUrl: "https://api.xlink.test",
  });

  await assert.rejects(
    service.createInstallationScript({
      routerId: firstRouterId,
      actor: { id: ownerId, role: "owner" },
    }),
    (error) => error instanceof HttpError && error.status === 409,
  );
  assert.equal(repository.routers.get(firstRouterId).installationAuthorizationHash, undefined);
});

test("installation download authorization is router-bound and atomically single-use", async () => {
  const { service, repository } = createService({
    routerGatewayService: createInstallationGateway(),
    installationApiUrl: "https://api.xlink.test",
  });
  const generated = await service.createInstallationScript({
    routerId: firstRouterId,
    actor: { id: ownerId, role: "owner" },
  });
  const authorization = generated.script.match(
    /http-header-field="Authorization: Bearer ([A-Za-z0-9_-]{43})"/,
  )?.[1];
  assert.ok(authorization);

  await assert.rejects(
    service.createInstallationConfiguration({
      routerId: secondRouterId,
      authorization,
    }),
    (error) => error instanceof HttpError && error.status === 401,
  );
  const results = await Promise.allSettled([
    service.createInstallationConfiguration({
      routerId: firstRouterId,
      authorization,
    }),
    service.createInstallationConfiguration({
      routerId: firstRouterId,
      authorization,
    }),
  ]);
  assert.equal(results.filter((result) => result.status === "fulfilled").length, 1);
  const rejected = results.find((result) => result.status === "rejected");
  assert.ok(rejected);
  assert.ok(rejected.reason instanceof HttpError);
  assert.equal(rejected.reason.status, 401);
  assert.ok(repository.routers.get(firstRouterId).installationAuthorizationConsumedAt);
});

test("changing the saved profile invalidates a pending installation enrollment token", async () => {
  const { service, repository } = createService({
    routerGatewayService: createInstallationGateway(),
    installationApiUrl: "https://api.xlink.test",
  });
  const generated = await service.createInstallationScript({
    routerId: firstRouterId,
    actor: { id: ownerId, role: "owner" },
  });
  const authorization = generated.script.match(
    /http-header-field="Authorization: Bearer ([A-Za-z0-9_-]{43})"/,
  )?.[1];
  const configuration = await service.createInstallationConfiguration({
    routerId: firstRouterId,
    authorization,
  });
  const token = configuration.match(/token\\":\\"([A-Za-z0-9_-]{43})/)?.[1];
  assert.ok(token);
  assert.equal(repository.routers.get(firstRouterId).registrationStatus, "pending");

  repository.routers.get(firstRouterId).setupProfile = { internetPort: "ether2" };
  await repository.invalidateInstallationAuthorization(firstRouterId);

  const router = repository.routers.get(firstRouterId);
  assert.equal(router.registrationStatus, "unregistered");
  assert.equal(router.enrollmentTokenHash, undefined);
  assert.equal(router.enrollmentProfileHash, undefined);
  await assert.rejects(
    service.redeem({ token, devicePublicKey: deviceKey }),
    (error) => error instanceof HttpError && error.status === 401,
  );
});

test("an active enrolled router can regenerate its command and download retry configuration without rotating identity", async () => {
  const gateway = createInstallationGateway();
  const { service, repository } = createService({
    routerGatewayService: gateway,
    installationApiUrl: "https://api.xlink.test",
  });
  const args = { routerId: firstRouterId, actor: { id: ownerId, role: "owner" } };
  const initial = await service.createInstallationScript(args);
  const initialAuthorization = initial.script.match(/http-header-field="Authorization: Bearer ([A-Za-z0-9_-]{43})"/)?.[1];
  const initialConfiguration = await service.createInstallationConfiguration({
    routerId: firstRouterId,
    authorization: initialAuthorization,
  });
  const initialToken = initialConfiguration.match(/token\\":\\"([A-Za-z0-9_-]{43})/)?.[1];
  await service.redeem({ token: initialToken, devicePublicKey: deviceKey });

  const regenerated = await service.createInstallationScript(args);
  const regeneratedAuthorization = regenerated.script.match(/http-header-field="Authorization: Bearer ([A-Za-z0-9_-]{43})"/)?.[1];
  const regeneratedConfiguration = await service.createInstallationConfiguration({
    routerId: firstRouterId,
    authorization: regeneratedAuthorization,
  });
  const regeneratedToken = regeneratedConfiguration.match(/token\\":\\"([A-Za-z0-9_-]{43})/)?.[1];
  const router = repository.routers.get(firstRouterId);

  assert.notEqual(regeneratedAuthorization, initialAuthorization);
  assert.notEqual(regeneratedToken, initialToken);
  assert.equal(router.registrationStatus, "registered");
  assert.equal(router.devicePublicKey, deviceKey);
  assert.equal(router.enrollmentGatewayId, "edge-gateway-1");
  const retry = await service.redeem({ token: regeneratedToken, devicePublicKey: deviceKey });
  assert.equal(retry.gateway.tunnelAddress, "10.89.0.2");
});

test("personalized configuration is rejected if the configured gateway changes after command generation", async () => {
  const gateway = createInstallationGateway();
  const { service } = createService({
    routerGatewayService: gateway,
    installationApiUrl: "https://api.xlink.test",
  });
  const generated = await service.createInstallationScript({
    routerId: firstRouterId,
    actor: { id: ownerId, role: "owner" },
  });
  const authorization = generated.script.match(/http-header-field="Authorization: Bearer ([A-Za-z0-9_-]{43})"/)?.[1];
  gateway.getInstallationConfiguration = async () => ({
    gatewayId: "different-gateway",
    tunnelCidr: "10.89.0.0/24",
    publicKey: Buffer.alloc(32, 9).toString("base64"),
    gatewayTunnelAddress: "10.89.0.1",
    endpointAddress: "203.0.113.8",
    endpointPort: 51820,
  });

  await assert.rejects(
    service.createInstallationConfiguration({ routerId: firstRouterId, authorization }),
    (error) => error instanceof HttpError && error.status === 409,
  );
  assert.equal(gateway.calls.length, 0);
});

test("installation script requires an available gateway and defers OS compatibility to the device", async () => {
  const gateway = createInstallationGateway();
  gateway.getProvisioningStatus = async () => ({ status: "unavailable" });
  const { service, repository } = createService({
    routerGatewayService: gateway,
    installationApiUrl: "https://api.xlink.test",
  });

  await assert.rejects(
    service.createInstallationScript({
      routerId: firstRouterId,
      actor: { id: ownerId, role: "owner" },
    }),
    (error) => error instanceof HttpError && error.status === 503,
  );
  assert.equal(repository.routers.get(firstRouterId).registrationStatus, "unregistered");

  const unsupportedRouter = createRouterRecord(firstRouterId);
  unsupportedRouter.firmwareVersion = "6.49.17";
  const legacyProfile = createService({
    records: [unsupportedRouter],
    routerGatewayService: createInstallationGateway(),
    installationApiUrl: "https://api.xlink.test",
  });
  const legacyProfileCommand = await legacyProfile.service.createInstallationScript({
    routerId: firstRouterId,
    actor: { id: ownerId, role: "owner" },
  });
  const legacyAuthorization = legacyProfileCommand.script.match(/http-header-field="Authorization: Bearer ([A-Za-z0-9_-]{43})"/)?.[1];
  const legacyProfileScript = await legacyProfile.service.createInstallationConfiguration({
    routerId: firstRouterId,
    authorization: legacyAuthorization,
  });
  assert.match(legacyProfileScript, /RouterOS 7\.x WireGuard installation/);
  assert.match(legacyProfileScript, /Unsupported RouterOS version/);

  const disabledRouter = createRouterRecord(firstRouterId);
  disabledRouter.enabled = false;
  const disabled = createService({
    records: [disabledRouter],
    routerGatewayService: createInstallationGateway(),
    installationApiUrl: "https://api.xlink.test",
  });
  await assert.rejects(
    disabled.service.createInstallationScript({
      routerId: firstRouterId,
      actor: { id: ownerId, role: "owner" },
    }),
    (error) => error instanceof HttpError && error.status === 409,
  );
});

test("regeneration invalidates prior download authorization and revoked peers cannot be restored", async () => {
  let currentTime = new Date("2026-01-01T00:00:00.000Z");
  const gateway = createInstallationGateway();
  const { service } = createService({
    now: () => currentTime,
    routerGatewayService: gateway,
    installationApiUrl: "https://api.xlink.test",
  });
  const args = { routerId: firstRouterId, actor: { id: ownerId, role: "owner" } };
  const first = await service.createInstallationScript(args);
  const firstAuthorization = first.script.match(/http-header-field="Authorization: Bearer ([A-Za-z0-9_-]{43})"/)?.[1];
  const second = await service.createInstallationScript(args);
  const secondAuthorization = second.script.match(/http-header-field="Authorization: Bearer ([A-Za-z0-9_-]{43})"/)?.[1];

  assert.notEqual(firstAuthorization, secondAuthorization);
  await assert.rejects(
    service.createInstallationConfiguration({
      routerId: firstRouterId,
      authorization: firstAuthorization,
    }),
    (error) => error instanceof HttpError && error.status === 401,
  );
  const configuration = await service.createInstallationConfiguration({
    routerId: firstRouterId,
    authorization: secondAuthorization,
  });
  const secondToken = configuration.match(/token\\":\\"([A-Za-z0-9_-]{43})/)?.[1];
  await service.redeem({ token: secondToken, devicePublicKey: deviceKey });
  gateway.setRegistration({
    ...gateway.getRegistration(),
    active: false,
    status: "revoked",
    provisioningStatus: "revoked",
  });
  await assert.rejects(
    service.redeem({ token: secondToken, devicePublicKey: deviceKey }),
    (error) => error instanceof HttpError && error.status === 409,
  );

  currentTime = new Date(second.expiresAt.getTime() + 1);
  await assert.rejects(
    service.createInstallationConfiguration({
      routerId: firstRouterId,
      authorization: secondAuthorization,
    }),
    (error) => error instanceof HttpError && error.status === 401,
  );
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
  const installationResponse = await request(app)
    .post(`/api/admin/routers/${firstRouterId}/installation-script`)
    .set("Origin", "http://localhost:5173");
  assert.equal(installationResponse.status, 401);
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

test("authorized admin generation returns one bootstrap command and serves only its router-bound configuration", async () => {
  const storage = createDevelopmentStorage({
    email: "owner@localhost.test",
    passwordHash: await bcrypt.hash("development-password", 4),
  });
  const gateway = createInstallationGateway();
  const app = createApp({
    ...storage,
    allowedOrigins: ["http://localhost:5173"],
    sessionSecret,
    databaseType: "in-memory",
    isDatabaseReady: () => true,
    routerGatewayService: gateway,
    routerInstallationApiUrl: "https://api.xlink.test",
    routerEnrollmentTokenTtlMs: 24 * 60 * 60 * 1000,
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
      displayName: "Installation API router",
      vendor: "mikrotik",
      firmwareVersion: "7.25.2",
      managementMode: "private-network",
      managementAddress: "192.168.88.10",
    });
  assert.equal(createdRouter.status, 201);

  const generated = await admin
    .post(`/api/admin/routers/${createdRouter.body.router.id}/installation-script`)
    .set("Origin", "http://localhost:5173");
  assert.equal(generated.status, 201);
  assert.equal(generated.body.gatewayId, "edge-gateway-1");
  assert.equal("token" in generated.body, false);
  assert.ok(new Date(generated.body.expiresAt).getTime() <= Date.now() + 15 * 60 * 1000);

  const authorization = generated.body.script.match(/http-header-field="Authorization: Bearer ([A-Za-z0-9_-]{43})"/)?.[1];
  assert.ok(authorization);
  assert.doesNotMatch(generated.body.script, /\/api\/router-installation\/[^"\r\n]*\?/);
  const routerId = createdRouter.body.router.id;
  const unauthorized = await request(app)
    .get(`/api/router-installation/${routerId}/config`);
  assert.equal(unauthorized.status, 401);
  const wrongRouter = await request(app)
    .get(`/api/router-installation/${secondRouterId}/config`)
    .set("Authorization", `Bearer ${authorization}`);
  assert.equal(wrongRouter.status, 401);

  const downloaded = await request(app)
    .get(`/api/router-installation/${routerId}/config`)
    .set("Authorization", `Bearer ${authorization}`);
  assert.equal(downloaded.status, 200);
  assert.match(downloaded.headers["content-type"], /text\/plain/);
  assert.equal(downloaded.headers["cache-control"], "no-store");
  assert.match(downloaded.text, /RouterOS 7\.x WireGuard installation/);
  const firstToken = downloaded.text.match(/token\\":\\"([A-Za-z0-9_-]{43})/)?.[1];
  assert.ok(firstToken);
  const replayedDownload = await request(app)
    .get(`/api/router-installation/${routerId}/config`)
    .set("Authorization", `Bearer ${authorization}`);
  assert.equal(replayedDownload.status, 401);

  const regenerated = await admin
    .post(`/api/admin/routers/${routerId}/installation-script`)
    .set("Origin", "http://localhost:5173");
  assert.equal(regenerated.status, 201);
  const regeneratedAuthorization = regenerated.body.script.match(
    /http-header-field="Authorization: Bearer ([A-Za-z0-9_-]{43})"/,
  )?.[1];
  assert.ok(regeneratedAuthorization);
  const retriedDownload = await request(app)
    .get(`/api/router-installation/${routerId}/config`)
    .set("Authorization", `Bearer ${regeneratedAuthorization}`);
  assert.equal(retriedDownload.status, 200);
  const token = retriedDownload.text.match(/token\\":\\"([A-Za-z0-9_-]{43})/)?.[1];
  assert.ok(token);
  assert.notEqual(token, firstToken);
  const redeemed = await request(app)
    .post("/api/router-enrollment/redeem")
    .send({ token, devicePublicKey: deviceKey });
  assert.equal(redeemed.status, 200);
  assert.equal(redeemed.body.gateway.tunnelAddress, "10.89.0.2");

  const afterRegistration = await admin
    .post(`/api/admin/routers/${routerId}/installation-script`)
    .set("Origin", "http://localhost:5173");
  assert.equal(afterRegistration.status, 201);
  const afterRegistrationAuthorization = afterRegistration.body.script.match(
    /http-header-field="Authorization: Bearer ([A-Za-z0-9_-]{43})"/,
  )?.[1];
  assert.ok(afterRegistrationAuthorization);
  gateway.getInstallationConfiguration = async () => ({
    gatewayId: "different-gateway",
    tunnelCidr: "10.89.0.0/24",
    publicKey: Buffer.alloc(32, 9).toString("base64"),
    gatewayTunnelAddress: "10.89.0.1",
    endpointAddress: "203.0.113.8",
    endpointPort: 51820,
  });
  const staleGateway = await request(app)
    .get(`/api/router-installation/${routerId}/config`)
    .set("Authorization", `Bearer ${afterRegistrationAuthorization}`);
  assert.equal(staleGateway.status, 409);
});
