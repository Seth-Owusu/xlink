import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import mongoose from "mongoose";
import request from "supertest";
import tls from "node:tls";
import { createApp } from "../app.js";
import { RouterGatewayRegistration } from "../models/RouterGatewayRegistration.js";
import { signRouterGatewayRequest } from "../routerGateway.js";
import { encryptRouterManagementCredentials } from "../routerManagement.js";
import {
  createRouterGatewayAgentRouter,
  createRouterGatewayRuntimeService as createRuntimeService,
} from "../routerGatewayRuntime.js";
import {
  routerGatewayProtocolCapabilities,
  routerGatewayProtocolVersion,
} from "../routerGatewayProtocol.js";

afterEach(async () => {
  await mongoose.disconnect();
});

const ownerId = "507f1f77bcf86cd799439011";
const firstRouterId = "607f1f77bcf86cd799439011";
const secondRouterId = "607f1f77bcf86cd799439022";
const thirdRouterId = "607f1f77bcf86cd799439033";
const gatewayId = "edge-gateway-1";
const gatewaySecret = "gateway-test-secret-with-at-least-32-characters";
const managementCredentialKey = "router-management-storage-key-test-only-32-chars";
const sessionSecret = "test-session-secret-with-at-least-32-characters";
const gatewayPublicKey = Buffer.alloc(32, 9).toString("base64");
const firstPublicKey = Buffer.alloc(32, 1).toString("base64");
const secondPublicKey = Buffer.alloc(32, 2).toString("base64");
const routerManagementCredentials = {
  username: "xlink-readonly",
  password: "dummy-router-password",
  caCertificate: tls.rootCertificates[0],
};

function duplicateKeyError() {
  return Object.assign(new Error("Duplicate key."), { code: 11000 });
}

function createRuntimeFixture({
  now = () => new Date("2026-12-12T14:00:00.000Z"),
  managementEnabled = true,
} = {}) {
  const registrations = new Map();
  const jobs = new Map();
  const managementCredentials = new Map();
  const managementRequests = new Map();
  const routers = new Map([
    [firstRouterId, { _id: firstRouterId, vendor: "mikrotik", enabled: true, registrationStatus: "registered" }],
    [secondRouterId, { _id: secondRouterId, vendor: "mikrotik", enabled: true, registrationStatus: "registered" }],
    [thirdRouterId, { _id: thirdRouterId, vendor: "mikrotik", enabled: true, registrationStatus: "registered" }],
  ]);
  const audits = [];
  let sequence = 0;
  const clone = (value) => value ? structuredClone(value) : null;
  const repository = {
    registrations,
    jobs,
    async createRegistration(input) {
      if ([...registrations.values()].some((value) =>
        value.routerIdentity === input.routerIdentity ||
        value.wireGuardPublicKey === input.wireGuardPublicKey ||
        (value.tunnelAddress === input.tunnelAddress && value.tunnelAddressReserved !== false) ||
        (value.routerId === input.routerId && value.active)
      )) throw duplicateKeyError();
      const registration = {
        ...structuredClone(input),
        tunnelAddressReserved: input.tunnelAddressReserved ?? true,
        _id: `registration-${registrations.size + 1}`,
        id: `registration-${registrations.size + 1}`,
        connectedAt: null,
        lastSeenAt: null,
        lastHandshakeAt: null,
        transferRxBytes: null,
        transferTxBytes: null,
        allowedIps: [],
        statusReason: "awaiting_provisioning",
        revokedAt: null,
      };
      registrations.set(registration.routerIdentity, registration);
      return clone(registration);
    },
    async deleteRegistration(identity) {
      registrations.delete(identity);
    },
    async findLatestByRouterId(routerId) {
      return clone([...registrations.values()]
        .filter((record) => record.routerId === routerId)
        .sort((a, b) => b.registeredAt - a.registeredAt)[0]);
    },
    async findActiveByRouterId(routerId) {
      return clone([...registrations.values()].find((record) =>
        record.routerId === routerId && record.active
      ));
    },
    async findOutstandingByRouterId(routerId) {
      return [...registrations.values()]
        .filter((record) =>
          record.routerId === routerId &&
          (record.active || ["revocation_pending", "revocation_failed"].includes(record.provisioningStatus))
        )
        .sort((a, b) => a.registeredAt - b.registeredAt)
        .map(clone);
    },
    async findLatestByIdentity(identity) {
      return clone(registrations.get(identity));
    },
    async findRegistrationByIdentityAndGateway(identity, selectedGatewayId) {
      const record = registrations.get(identity);
      return record?.gatewayId === selectedGatewayId ? clone(record) : null;
    },
    async findByPublicKey(key) {
      return clone([...registrations.values()].find((record) => record.wireGuardPublicKey === key));
    },
    async listUsedTunnelAddresses() {
      return [...registrations.values()]
        .filter((record) => record.tunnelAddressReserved !== false)
        .map((record) => record.tunnelAddress);
    },
    async listRegistrations(selectedGatewayId) {
      return [...registrations.values()]
        .filter((record) => record.gatewayId === selectedGatewayId)
        .sort((a, b) => b.registeredAt - a.registeredAt)
        .map(clone);
    },
    async findActiveJob(identity, operation) {
      return clone([...jobs.values()].find((job) =>
        job.routerIdentity === identity && job.operation === operation && job.active
      ));
    },
    async findJob(jobId) {
      return clone(jobs.get(jobId));
    },
    async findManagementCredential(routerId) {
      return clone(managementCredentials.get(routerId));
    },
    async createManagementRequest(input) {
      if ([...managementRequests.values()].some((value) =>
        value.routerId === input.routerId && value.active
      )) throw duplicateKeyError();
      managementRequests.set(input.requestId, structuredClone(input));
      return clone(managementRequests.get(input.requestId));
    },
    async findManagementRequest(requestId) {
      return clone(managementRequests.get(requestId));
    },
    async claimManagementRequests(selectedGatewayId, at) {
      const claimed = [];
      for (const value of managementRequests.values()) {
        if (
          claimed.length >= 2 ||
          value.gatewayId !== selectedGatewayId ||
          !value.active ||
          value.expiresAt <= at ||
          !["queued", "running"].includes(value.status)
        ) continue;
        value.status = "running";
        value.attempts += 1;
        value.leaseExpiresAt = new Date(at.getTime() + 30_000);
        claimed.push(clone(value));
      }
      return claimed;
    },
    async completeManagementRequest({ requestId, success, result, errorCode, completedAt }) {
      const value = managementRequests.get(requestId);
      if (!value?.active) return null;
      Object.assign(value, {
        status: success ? "succeeded" : "failed",
        active: false,
        result: success ? structuredClone(result) : null,
        errorCode: success ? null : errorCode,
        completedAt,
        leaseExpiresAt: null,
      });
      return clone(value);
    },
    async expireManagementRequest(requestId, completedAt) {
      const value = managementRequests.get(requestId);
      if (!value?.active) return null;
      Object.assign(value, {
        status: "expired",
        active: false,
        errorCode: "router_timeout",
        completedAt,
        leaseExpiresAt: null,
      });
      return clone(value);
    },
    async updateRouterManagementStatus(routerId, values) {
      const router = routers.get(routerId);
      if (!router) return null;
      Object.assign(router, {
        managementApiStatus: values.status,
        managementApiErrorCode: values.errorCode ?? null,
        managementApiLastCheckedAt: values.checkedAt,
        ...(values.status === "reachable"
          ? { managementApiLastSuccessAt: values.checkedAt }
          : {}),
      });
      return clone(router);
    },
    async setOperationState({
      routerIdentity,
      expectedStatuses,
      provisioningStatus,
      provisioningJobId,
      active,
    }) {
      const registration = registrations.get(routerIdentity);
      if (
        !registration ||
        !expectedStatuses.includes(registration.provisioningStatus ?? "not_requested") ||
        (active !== undefined && registration.active !== active)
      ) return null;
      registration.provisioningStatus = provisioningStatus;
      registration.provisioningJobId = provisioningJobId;
      if (provisioningStatus === "revocation_pending") {
        registration.active = false;
        registration.status = "offline";
        registration.statusReason = "peer_missing";
      }
      return clone(registration);
    },
    async ensureJob(input) {
      const existing = jobs.get(input.jobId);
      if (existing) return clone(existing);
      const active = [...jobs.values()].find((job) =>
        job.routerIdentity === input.routerIdentity && job.operation === input.operation && job.active
      );
      if (active) throw duplicateKeyError();
      jobs.set(input.jobId, {
        ...structuredClone(input),
        leaseExpiresAt: null,
        nextAttemptAt: input.nextAttemptAt ?? now(),
        errorCode: null,
      });
      return clone(jobs.get(input.jobId));
    },
    async cancelProvisionJobs(identity, at) {
      for (const job of jobs.values()) {
        if (job.routerIdentity === identity && job.operation === "provision" && job.active) {
          Object.assign(job, { active: false, status: "cancelled", completedAt: at });
        }
      }
    },
    async claimJobs(selectedGatewayId, at, limit = 20) {
      const claimed = [];
      for (const job of jobs.values()) {
        if (claimed.length >= limit) break;
        if (
          job.gatewayId !== selectedGatewayId ||
          !job.active ||
          !(
            (job.status === "queued" && (!job.nextAttemptAt || job.nextAttemptAt <= at)) ||
            (job.status === "running" && job.leaseExpiresAt <= at)
          )
        ) continue;
        const registration = registrations.get(job.routerIdentity);
        const isCurrent = registration &&
          registration.provisioningJobId === job.jobId &&
          ((job.operation === "provision" && registration.active &&
            ["queued", "provisioning"].includes(registration.provisioningStatus)) ||
           (job.operation === "revoke" && !registration.active &&
            registration.provisioningStatus === "revocation_pending"));
        if (!isCurrent) {
          Object.assign(job, { status: "cancelled", active: false, completedAt: at });
          continue;
        }
        Object.assign(job, {
          status: "running",
          leaseExpiresAt: new Date(at.getTime() + 60_000),
          attempts: (job.attempts ?? 0) + 1,
        });
        if (job.operation === "provision") registration.provisioningStatus = "provisioning";
        claimed.push({
          jobId: job.jobId,
          routerId: registration.routerId,
          routerIdentity: registration.routerIdentity,
          operation: job.operation,
          publicKey: registration.wireGuardPublicKey,
          tunnelAddress: registration.tunnelAddress,
          allowedIps: [`${registration.tunnelAddress}/32`],
        });
      }
      return claimed;
    },
    async listManagedPeers(selectedGatewayId) {
      return [...registrations.values()]
        .filter((record) =>
          record.gatewayId === selectedGatewayId &&
          record.active &&
          record.provisioningStatus === "provisioned"
        )
        .map((record) => ({
          routerIdentity: record.routerIdentity,
          publicKey: record.wireGuardPublicKey,
          tunnelAddress: record.tunnelAddress,
          allowedIps: [`${record.tunnelAddress}/32`],
        }));
    },
    async listPendingRevocations(selectedGatewayId) {
      return [...registrations.values()]
        .filter((record) =>
          record.gatewayId === selectedGatewayId &&
          !record.active &&
          ["revocation_pending", "revocation_failed"].includes(record.provisioningStatus)
        )
        .map((record) => record.routerIdentity);
    },
    async findRegistrationsByPublicKeys(selectedGatewayId, keys) {
      return [...registrations.values()].filter((record) =>
        record.gatewayId === selectedGatewayId &&
        record.active &&
        keys.includes(record.wireGuardPublicKey)
      ).map(clone);
    },
    async findActiveRegistrations(selectedGatewayId) {
      return [...registrations.values()].filter((record) =>
        record.gatewayId === selectedGatewayId && record.active
      ).map(clone);
    },
    async completeJob({
      jobId,
      gatewayId: selectedGatewayId,
      success,
      errorCode,
      completedAt,
      retryAt,
      expectedAttempts,
    }) {
      const job = jobs.get(jobId);
      if (!job || !job.active || job.status !== "running" || job.gatewayId !== selectedGatewayId) return null;
      if (retryAt) {
        if (job.operation !== "revoke" || job.attempts !== expectedAttempts) return null;
        Object.assign(job, {
          status: "queued",
          active: true,
          errorCode,
          completedAt: null,
          leaseExpiresAt: null,
          nextAttemptAt: retryAt,
        });
        return clone(job);
      }
      Object.assign(job, {
        status: success ? "succeeded" : "failed",
        active: false,
        errorCode: success ? null : errorCode,
        completedAt,
        leaseExpiresAt: null,
        nextAttemptAt: null,
      });
      return clone(job);
    },
    async completeRegistrationOperation({ job, success, completedAt }) {
      const record = registrations.get(job.routerIdentity);
      if (!record || record.provisioningJobId !== job.jobId) return null;
      if (job.operation === "provision") {
        record.provisioningStatus = success ? "provisioned" : "failed";
        record.status = "offline";
        record.statusReason = "peer_missing";
      } else {
        record.provisioningStatus = success ? "revoked" : "revocation_failed";
        record.status = success ? "revoked" : "offline";
        record.active = false;
        record.tunnelAddressReserved = !success;
        if (success) record.revokedAt = completedAt;
      }
      return clone(record);
    },
    async recordAgentStatus(input) {
      this.agentStatus = {
        ...input,
        status: "online",
        connectedAt: input.lastSeenAt,
      };
      return clone(this.agentStatus);
    },
    async findAgentStatus() {
      return clone(this.agentStatus);
    },
    async recordPeerSnapshot(registration, values) {
      const record = registrations.get(registration.routerIdentity);
      if (!record?.active || record.provisioningStatus !== "provisioned") return null;
      Object.assign(record, structuredClone(values));
      return clone(record);
    },
    async markMissingPeersOffline(selectedGatewayId, at, identities) {
      for (const record of registrations.values()) {
        if (
          record.gatewayId === selectedGatewayId &&
          record.active &&
          record.provisioningStatus === "provisioned" &&
          !identities.includes(record.routerIdentity)
        ) {
          Object.assign(record, {
            status: "offline",
            statusReason: "peer_missing",
            lastSeenAt: at,
            allowedIps: [],
          });
        }
      }
    },
  };
  const service = createRuntimeService({
    gatewayId,
    sharedSecret: gatewaySecret,
    managementEnabled,
    managementCredentialKey,
    tunnelCidr: "10.89.0.0/24",
    gatewayTunnelAddress: "10.89.0.1",
    gatewayPublicKey,
    interfaceName: "wg0",
    endpointAddress: "203.0.113.8",
    endpointPort: 51820,
    handshakeTtlSeconds: 120,
    repository,
    routerRepository: {
      async findById(id) {
        return routers.has(id) ? structuredClone(routers.get(id)) : null;
      },
      async updateManagementStatus(id, values) {
        return repository.updateRouterManagementStatus(id, values);
      },
    },
    auditRepository: {
      async create(entry) {
        audits.push(structuredClone(entry));
      },
    },
    now,
    generateId: () => `00000000-0000-4000-8000-${String(++sequence).padStart(12, "0")}`,
  });
  return {
    service,
    repository,
    routers,
    audits,
    managementCredentials,
    managementRequests,
  };
}

test("installation configuration exposes the gateway tunnel CIDR and endpoint", async () => {
  const { service } = createRuntimeFixture();

  assert.deepEqual(await service.getInstallationConfiguration(), {
    gatewayId,
    tunnelCidr: "10.89.0.0/24",
    publicKey: gatewayPublicKey,
    gatewayTunnelAddress: "10.89.0.1",
    endpointAddress: "203.0.113.8",
    endpointPort: 51820,
  });
});

async function register(service, routerId = firstRouterId, key = firstPublicKey) {
  return service.registerRouter({
    routerId,
    wireGuardPublicKey: key,
    actor: { id: ownerId },
  });
}

async function provision(service, routerId = firstRouterId) {
  const queued = await service.requestProvisioning({ routerId, actor: { id: ownerId } });
  const claimed = await service.pollAgent();
  assert.equal(claimed.jobs.length, 1);
  const completion = await service.completeJob({
    jobId: claimed.jobs[0].jobId,
    success: true,
  });
  assert.equal(completion.status, "succeeded");
  return { queued, job: claimed.jobs[0] };
}

async function reportConnectedPeer(service, repository, routerId = firstRouterId) {
  const registration = [...repository.registrations.values()].find((value) =>
    value.routerId === routerId && value.active
  );
  const reportedAt = new Date("2026-12-12T14:00:00.000Z");
  await service.recordAgentSnapshot({
    interfaceName: "wg0",
    gatewayPublicKey,
    reportedAt,
    peers: [{
      publicKey: registration.wireGuardPublicKey,
      allowedIps: [`${registration.tunnelAddress}/32`],
      latestHandshakeSeconds: Math.floor(reportedAt.getTime() / 1000),
      rxBytes: 128,
      txBytes: 256,
    }],
  });
  return registration;
}

async function waitForManagementRequest(requests) {
  for (let attempt = 0; attempt < 20; attempt += 1) {
    const request = [...requests.values()][0];
    if (request) return request;
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
  throw new Error("Management request was not queued.");
}

test("read-only RouterOS management requests are bound to an enrolled router and audited", async () => {
  const {
    service,
    repository,
    audits,
    managementCredentials,
    managementRequests,
  } = createRuntimeFixture();
  await register(service);
  await provision(service);
  const registration = await reportConnectedPeer(service, repository);
  managementCredentials.set(firstRouterId, {
    routerId: firstRouterId,
    gatewayId,
    encryptedCredentials: encryptRouterManagementCredentials(
      routerManagementCredentials,
      managementCredentialKey,
      { routerId: firstRouterId, gatewayId },
    ),
  });

  const pendingRead = service.readRouterManagement({
    routerId: firstRouterId,
    operation: "interfaces",
    actor: { id: ownerId },
    ipAddress: "192.0.2.10",
  });
  const queued = await waitForManagementRequest(managementRequests);
  assert.equal(queued.tunnelAddress, registration.tunnelAddress);
  assert.equal(queued.tunnelAddress, "10.89.0.2");
  assert.equal(JSON.stringify(queued).includes(routerManagementCredentials.password), false);

  const poll = await service.pollAgent();
  assert.equal(poll.managementRequests.length, 1);
  assert.equal(poll.managementRequests[0].routerIdentity, registration.routerIdentity);
  assert.equal(poll.managementRequests[0].tunnelAddress, registration.tunnelAddress);
  assert.equal(poll.managementRequests[0].operation, "interfaces");

  const operationResult = {
    interfaces: [{
      name: "ether1",
      type: "ether",
      running: true,
      disabled: false,
    }],
  };
  await service.completeManagementRead({
    requestId: queued.requestId,
    success: true,
    result: operationResult,
  });
  const readResult = await pendingRead;

  assert.equal(readResult.status, "reachable");
  assert.deepEqual(readResult.result, operationResult);
  assert.equal(readResult.lastSuccessfulAt.toISOString(), "2026-12-12T14:00:00.000Z");
  assert.equal(managementRequests.get(queued.requestId).status, "succeeded");
  assert.ok(audits.some((entry) =>
    entry.action === "router.management.read.request" &&
    entry.resourceId === firstRouterId
  ));
  assert.ok(audits.some((entry) =>
    entry.action === "router.management.read.result" &&
    entry.metadata.status === "reachable"
  ));
});

test("remote management remains explicitly disabled unless server configuration enables it", async () => {
  const { service } = createRuntimeFixture({ managementEnabled: false });
  const status = await service.getRouterManagementStatus(firstRouterId);

  assert.equal(status.remoteManagement.enabled, false);
  assert.equal(status.remoteManagement.credentialsConfigured, false);
  assert.equal(status.remoteManagement.manageable, false);
  assert.equal(status.routerApi.status, "not_configured");
  await assert.rejects(service.readRouterManagement({
    routerId: firstRouterId,
    operation: "interfaces",
    actor: { id: ownerId },
  }), (error) => error.status === 503);
});

test("RouterOS authentication failures are surfaced and not reported as manageable", async () => {
  const { service, repository, managementCredentials, managementRequests } = createRuntimeFixture();
  await register(service);
  await provision(service);
  await reportConnectedPeer(service, repository);
  managementCredentials.set(firstRouterId, {
    routerId: firstRouterId,
    gatewayId,
    encryptedCredentials: encryptRouterManagementCredentials(
      routerManagementCredentials,
      managementCredentialKey,
      { routerId: firstRouterId, gatewayId },
    ),
  });
  const pendingRead = service.readRouterManagement({
    routerId: firstRouterId,
    operation: "overview",
    actor: { id: ownerId },
  });
  const queued = await waitForManagementRequest(managementRequests);
  await service.pollAgent();
  await service.completeManagementRead({
    requestId: queued.requestId,
    success: false,
    errorCode: "router_authentication_failed",
  });

  const result = await pendingRead;
  const status = await service.getRouterManagementStatus(firstRouterId);

  assert.equal(result.status, "authentication_failed");
  assert.equal(result.errorCode, "router_authentication_failed");
  assert.equal(status.routerApi.reachable, false);
  assert.equal(status.remoteManagement.manageable, false);
});

test("read-only management distinguishes gateway offline, router offline, disabled routers and unauthenticated callers", async () => {
  const { service, routers } = createRuntimeFixture();
  await assert.rejects(service.readRouterManagement({
    routerId: firstRouterId,
    operation: "overview",
    actor: null,
  }), (error) => error.status === 401);

  const gatewayUnavailable = await service.readRouterManagement({
    routerId: firstRouterId,
    operation: "overview",
    actor: { id: ownerId },
  });
  assert.equal(gatewayUnavailable.status, "gateway_offline");

  await register(service);
  await provision(service);
  await service.recordAgentSnapshot({
    interfaceName: "wg0",
    gatewayPublicKey,
    peers: [],
  });
  const routerUnavailable = await service.readRouterManagement({
    routerId: firstRouterId,
    operation: "overview",
    actor: { id: ownerId },
  });
  assert.equal(routerUnavailable.status, "router_offline");

  routers.get(firstRouterId).enabled = false;
  const disabled = await service.readRouterManagement({
    routerId: firstRouterId,
    operation: "overview",
    actor: { id: ownerId },
  });
  assert.equal(disabled.status, "router_offline");
  assert.equal(disabled.errorCode, "router_peer_unverified");
});

test("read-only management never treats an old API success as a current connection", async () => {
  const { service, repository, routers, managementCredentials } = createRuntimeFixture();
  await register(service);
  await provision(service);
  await reportConnectedPeer(service, repository);
  managementCredentials.set(firstRouterId, {
    routerId: firstRouterId,
    gatewayId,
    encryptedCredentials: encryptRouterManagementCredentials(
      routerManagementCredentials,
      managementCredentialKey,
      { routerId: firstRouterId, gatewayId },
    ),
  });
  const router = routers.get(firstRouterId);
  router.managementApiStatus = "reachable";
  router.managementApiLastCheckedAt = new Date("2026-12-12T13:54:59.999Z");
  router.managementApiLastSuccessAt = router.managementApiLastCheckedAt;

  const stale = await service.getRouterManagementStatus(firstRouterId);
  assert.equal(stale.gateway.status, "available");
  assert.equal(stale.wireGuard.status, "connected");
  assert.equal(stale.routerApi.status, "unknown");
  assert.equal(stale.routerApi.reachable, false);
  assert.equal(stale.remoteManagement.manageable, false);
  assert.equal(stale.routerApi.lastSuccessfulAt.toISOString(), "2026-12-12T13:54:59.999Z");

  router.managementApiLastCheckedAt = new Date("2026-12-12T13:56:00.000Z");
  const fresh = await service.getRouterManagementStatus(firstRouterId);
  assert.equal(fresh.routerApi.status, "reachable");
  assert.equal(fresh.remoteManagement.manageable, true);
});

test("gateway claim rechecks current router enrollment before releasing credentials", async () => {
  const { service, repository, routers, managementCredentials, managementRequests } =
    createRuntimeFixture();
  await register(service);
  await provision(service);
  await reportConnectedPeer(service, repository);
  managementCredentials.set(firstRouterId, {
    routerId: firstRouterId,
    gatewayId,
    encryptedCredentials: encryptRouterManagementCredentials(
      routerManagementCredentials,
      managementCredentialKey,
      { routerId: firstRouterId, gatewayId },
    ),
  });
  const pendingRead = service.readRouterManagement({
    routerId: firstRouterId,
    operation: "interfaces",
    actor: { id: ownerId },
  });
  const queued = await waitForManagementRequest(managementRequests);
  routers.get(firstRouterId).registrationStatus = "unregistered";

  const poll = await service.pollAgent();
  const readResult = await pendingRead;

  assert.equal(poll.managementRequests.length, 0);
  assert.equal(readResult.status, "router_offline");
  assert.equal(readResult.errorCode, "router_peer_unverified");
});

test("gateway registration assigns distinct tunnel addresses and rejects reused public keys", async () => {
  const { service, repository } = createRuntimeFixture();
  const first = await register(service);
  const second = await register(service, secondRouterId, secondPublicKey);

  assert.equal(first.registration.tunnelAddress, "10.89.0.2");
  assert.equal(second.registration.tunnelAddress, "10.89.0.3");
  assert.notEqual(first.registration.routerIdentity, second.registration.routerIdentity);
  assert.equal(first.registration.publicKeyFingerprint.length, 16);
  assert.equal("wireGuardPublicKey" in first.registration, false);
  await assert.rejects(register(service, thirdRouterId, firstPublicKey), (error) =>
    error.status === 409
  );
  assert.equal(repository.registrations.size, 2);
});

test("revoked addresses stay reserved until peer removal succeeds, then can be reused", async () => {
  const { service, repository } = createRuntimeFixture();
  const first = await register(service);
  const revoked = await service.revokeRouter({ routerId: firstRouterId, actor: { id: ownerId } });

  const whilePending = await register(service, secondRouterId, secondPublicKey);
  assert.equal(whilePending.registration.tunnelAddress, "10.89.0.3");
  assert.equal(repository.registrations.get(first.registration.routerIdentity).tunnelAddressReserved, true);

  const claimed = await service.pollAgent();
  assert.equal(claimed.jobs.length, 1);
  assert.equal(claimed.jobs[0].jobId, revoked.job.jobId);
  await service.completeJob({ jobId: claimed.jobs[0].jobId, success: true });
  assert.equal(repository.registrations.get(first.registration.routerIdentity).tunnelAddressReserved, false);

  const afterRevocation = await register(service, thirdRouterId, Buffer.alloc(32, 3).toString("base64"));
  assert.equal(afterRevocation.registration.tunnelAddress, "10.89.0.2");
});

test("ownership-verification failures preserve revocation failure state and address reservation", async () => {
  const { service, repository } = createRuntimeFixture();
  await register(service);
  const request = await service.revokeRouter({ routerId: firstRouterId, actor: { id: ownerId } });
  const claimed = await service.pollAgent();

  assert.equal(claimed.jobs[0].jobId, request.job.jobId);
  const result = await service.completeJob({
    jobId: request.job.jobId,
    success: false,
    errorCode: "peer_ownership_unverified",
  });
  const registration = repository.registrations.get(claimed.jobs[0].routerIdentity);

  assert.equal(result.status, "failed");
  assert.equal(registration.provisioningStatus, "revocation_failed");
  assert.equal(registration.active, false);
  assert.equal(registration.tunnelAddressReserved, true);
});

test("transient revocation failures are retried with backoff and can complete successfully", async () => {
  let currentTime = new Date("2026-12-12T14:00:00.000Z");
  const { service, repository } = createRuntimeFixture({
    now: () => new Date(currentTime),
  });
  const { registration } = await register(service);
  const queued = await service.revokeRouter({
    routerId: firstRouterId,
    actor: { id: ownerId },
  });
  const initialClaim = await service.pollAgent();
  const failure = await service.completeJob({
    jobId: queued.job.jobId,
    success: false,
    errorCode: "wg_command_failed",
  });
  const retryJob = repository.jobs.get(queued.job.jobId);
  const registrationWhileRetrying = repository.registrations.get(registration.routerIdentity);

  assert.equal(initialClaim.jobs[0].jobId, queued.job.jobId);
  assert.equal(failure.status, "queued");
  assert.equal(failure.retryScheduled, true);
  assert.equal(retryJob.active, true);
  assert.equal(retryJob.attempts, 1);
  assert.equal(retryJob.nextAttemptAt.getTime(), currentTime.getTime() + 5_000);
  assert.equal(registrationWhileRetrying.provisioningStatus, "revocation_pending");
  assert.equal((await service.pollAgent()).jobs.length, 0);

  const duplicateFailure = await service.completeJob({
    jobId: queued.job.jobId,
    success: false,
    errorCode: "wg_command_failed",
  });
  assert.equal(duplicateFailure.idempotent, true);

  currentTime = new Date(retryJob.nextAttemptAt);
  const retryClaim = await service.pollAgent();
  assert.equal(retryClaim.jobs.length, 1);
  assert.equal(repository.jobs.get(queued.job.jobId).attempts, 2);

  const success = await service.completeJob({
    jobId: queued.job.jobId,
    success: true,
  });
  const revoked = repository.registrations.get(registration.routerIdentity);
  assert.equal(success.status, "succeeded");
  assert.equal(revoked.provisioningStatus, "revoked");
  assert.equal(revoked.tunnelAddressReserved, false);
});

test("transient revocation retries stop after five attempts", async () => {
  let currentTime = new Date("2026-12-12T14:00:00.000Z");
  const { service, repository } = createRuntimeFixture({
    now: () => new Date(currentTime),
  });
  const { registration } = await register(service);
  const queued = await service.revokeRouter({
    routerId: firstRouterId,
    actor: { id: ownerId },
  });

  for (let attempt = 1; attempt <= 5; attempt += 1) {
    const claimed = await service.pollAgent();
    assert.equal(claimed.jobs.length, 1);
    assert.equal(repository.jobs.get(queued.job.jobId).attempts, attempt);
    const result = await service.completeJob({
      jobId: queued.job.jobId,
      success: false,
      errorCode: "verification_failed",
    });

    if (attempt < 5) {
      const delay = 5_000 * (2 ** (attempt - 1));
      const job = repository.jobs.get(queued.job.jobId);
      assert.equal(result.status, "queued");
      assert.equal(job.nextAttemptAt.getTime(), currentTime.getTime() + delay);
      assert.equal(
        repository.registrations.get(registration.routerIdentity).provisioningStatus,
        "revocation_pending",
      );
      currentTime = new Date(job.nextAttemptAt);
    } else {
      assert.equal(result.status, "failed");
      assert.equal(repository.jobs.get(queued.job.jobId).active, false);
      assert.equal(
        repository.registrations.get(registration.routerIdentity).provisioningStatus,
        "revocation_failed",
      );
    }
  }
});

test("disabling a router retries failed revocation and queues all outstanding peers", async () => {
  const { service, repository } = createRuntimeFixture();
  await register(service);
  const firstRevocation = await service.revokeForDisabledRouter(firstRouterId);
  const firstClaim = await service.pollAgent();
  await service.completeJob({
    jobId: firstClaim.jobs[0].jobId,
    success: false,
    errorCode: "peer_ownership_unverified",
  });

  await register(service, firstRouterId, secondPublicKey);
  const retry = await service.revokeForDisabledRouter(firstRouterId);
  const registrations = [...repository.registrations.values()]
    .filter((registration) => registration.routerId === firstRouterId);
  const jobs = await service.pollAgent();

  assert.ok(retry);
  assert.notEqual(retry.jobId, firstRevocation.jobId);
  assert.equal(jobs.jobs.length, 2);
  assert.ok(jobs.jobs.every((job) => job.operation === "revoke"));
  assert.ok(registrations.every((registration) => registration.provisioningStatus === "revocation_pending"));
  assert.ok(registrations.every((registration) => registration.active === false));
});

test("disabling a router recreates a revocation job lost after the pending state was saved", async () => {
  const { service, repository } = createRuntimeFixture();
  const { registration } = await register(service);
  const recoveredJobId = "00000000-0000-4000-8000-000000000001";
  await repository.setOperationState({
    routerIdentity: registration.routerIdentity,
    expectedStatuses: ["not_requested"],
    provisioningStatus: "revocation_pending",
    provisioningJobId: recoveredJobId,
    active: true,
  });

  const recovery = await service.revokeForDisabledRouter(firstRouterId);
  const claimed = await service.pollAgent();

  assert.equal(recovery.jobId, recoveredJobId);
  assert.equal(claimed.jobs.length, 1);
  assert.equal(claimed.jobs[0].jobId, recoveredJobId);
  assert.equal(claimed.jobs[0].operation, "revoke");
});

test("gateway result retries reconcile a job completed before registration state was saved", async () => {
  const { service, repository } = createRuntimeFixture();
  const { registration } = await register(service);
  const queued = await service.revokeRouter({
    routerId: firstRouterId,
    actor: { id: ownerId },
  });
  const claimed = await service.pollAgent();
  const completedAt = new Date("2026-12-12T14:01:00.000Z");
  await repository.completeJob({
    jobId: queued.job.jobId,
    gatewayId,
    success: true,
    errorCode: null,
    completedAt,
  });

  const retryResult = await service.completeJob({
    jobId: queued.job.jobId,
    success: true,
  });
  const recovered = repository.registrations.get(registration.routerIdentity);

  assert.equal(claimed.jobs[0].jobId, queued.job.jobId);
  assert.equal(retryResult.idempotent, true);
  assert.equal(recovered.provisioningStatus, "revoked");
  assert.equal(recovered.status, "revoked");
  assert.equal(recovered.tunnelAddressReserved, false);
});

test("retrying a pending router revocation processes a persisted failed job and requeues it", async () => {
  const { service, repository } = createRuntimeFixture();
  const { registration } = await register(service);
  const queued = await service.revokeRouter({
    routerId: firstRouterId,
    actor: { id: ownerId },
  });
  const claimed = await service.pollAgent();
  await repository.completeJob({
    jobId: queued.job.jobId,
    gatewayId,
    success: false,
    errorCode: "peer_ownership_unverified",
    completedAt: new Date("2026-12-12T14:01:00.000Z"),
  });

  const retry = await service.revokeForDisabledRouter(firstRouterId);
  const recovered = repository.registrations.get(registration.routerIdentity);

  assert.equal(claimed.jobs[0].jobId, queued.job.jobId);
  assert.notEqual(retry.jobId, queued.job.jobId);
  assert.equal(recovered.provisioningStatus, "revocation_pending");
  assert.equal((await service.pollAgent()).jobs[0].jobId, retry.jobId);
});

test("gateway registration rejects the gateway interface key and malformed router keys", async () => {
  const { service } = createRuntimeFixture();
  await assert.rejects(register(service, firstRouterId, gatewayPublicKey), (error) =>
    error.status === 400
  );
  await assert.rejects(register(service, firstRouterId, "not-a-public-key"), (error) =>
    error.status === 400
  );
});

test("peer provisioning is idempotent and does not imply a WireGuard connection", async () => {
  const { service, repository } = createRuntimeFixture();
  await register(service);
  const first = await service.requestProvisioning({ routerId: firstRouterId, actor: { id: ownerId } });
  const retry = await service.requestProvisioning({ routerId: firstRouterId, actor: { id: ownerId } });
  assert.equal(first.job.jobId, retry.job.jobId);
  assert.equal(retry.job.idempotent, true);

  const claimed = await service.pollAgent();
  assert.equal(claimed.jobs.length, 1);
  assert.deepEqual(claimed.jobs[0].allowedIps, ["10.89.0.2/32"]);
  await service.completeJob({ jobId: claimed.jobs[0].jobId, success: true });

  const status = await service.getRouterRegistration(firstRouterId);
  assert.equal(status.registration.provisioningStatus, "provisioned");
  assert.equal(status.registration.status, "offline");
});

test("legacy gateway registrations without provisioning fields remain manageable", async () => {
  const { service, repository } = createRuntimeFixture();
  const { registration } = await register(service);
  delete repository.registrations.get(registration.routerIdentity).provisioningStatus;

  const visible = await service.getRouterRegistration(firstRouterId);
  assert.equal(visible.registration.provisioningStatus, "not_requested");
  const queued = await service.requestProvisioning({ routerId: firstRouterId, actor: { id: ownerId } });
  assert.equal(queued.job.operation, "provision");
  assert.equal(repository.registrations.get(registration.routerIdentity).provisioningStatus, "queued");
});

test("only a fresh, correctly routed WireGuard handshake marks a provisioned router connected", async () => {
  let currentTime = new Date("2026-12-12T14:00:00.000Z");
  const { service } = createRuntimeFixture({ now: () => currentTime });
  await register(service);
  await provision(service);
  const report = (allowedIps, handshakeTime) => service.recordAgentSnapshot({
    interfaceName: "wg0",
    gatewayPublicKey,
    peers: [{
      publicKey: firstPublicKey,
      allowedIps,
      latestHandshakeSeconds: Math.floor(handshakeTime / 1000),
      rxBytes: 1200,
      txBytes: 2300,
    }],
  });

  await report(["10.89.0.2/32"], currentTime.getTime() - 10_000);
  let status = await service.getRouterRegistration(firstRouterId);
  assert.equal(status.registration.status, "connected");
  assert.equal(status.registration.transferRxBytes, 1200);
  assert.ok(status.registration.lastHandshakeAt);

  currentTime = new Date(currentTime.getTime() + 130_000);
  await report(["10.89.0.2/32"], currentTime.getTime() - 130_000);
  status = await service.getRouterRegistration(firstRouterId);
  assert.equal(status.registration.status, "offline");
  assert.equal(status.registration.statusReason, "handshake_stale");

  await report(["0.0.0.0/0"], currentTime.getTime() - 1000);
  status = await service.getRouterRegistration(firstRouterId);
  assert.equal(status.registration.status, "offline");
  assert.equal(status.registration.statusReason, "allowed_ips_mismatch");
});

test("future handshake evidence is rejected before the gateway heartbeat is updated", async () => {
  const { service, repository } = createRuntimeFixture();
  await register(service);
  await provision(service);
  const now = new Date("2026-12-12T14:00:00.000Z");
  await assert.rejects(service.recordAgentSnapshot({
    interfaceName: "wg0",
    gatewayPublicKey,
    peers: [{
      publicKey: firstPublicKey,
      allowedIps: ["10.89.0.2/32"],
      latestHandshakeSeconds: Math.floor((now.getTime() + 60_000) / 1000),
      rxBytes: 0,
      txBytes: 0,
    }],
  }), (error) => error.status === 400);
  assert.equal(repository.agentStatus, undefined);
});

test("router status reports the authenticated agent heartbeat, not the peer snapshot time", async () => {
  const { service, repository } = createRuntimeFixture();
  const { registration } = await register(service);
  const peerSnapshotAt = new Date("2026-12-12T13:30:00.000Z");
  const agentHeartbeatAt = new Date("2026-12-12T13:59:00.000Z");
  repository.registrations.get(registration.routerIdentity).lastSeenAt = peerSnapshotAt;
  repository.agentStatus = {
    lastSeenAt: agentHeartbeatAt,
    interfaceName: "wg0",
    gatewayPublicKey,
  };

  const status = await service.getRouterRegistration(firstRouterId);
  assert.equal(status.registration.lastAgentHeartbeatAt, agentHeartbeatAt.toISOString());
});

test("revocation removes one registration from service control and prohibits re-provisioning", async () => {
  const { service, repository } = createRuntimeFixture();
  const first = await register(service);
  await register(service, secondRouterId, secondPublicKey);
  const revoked = await service.revokeRouter({ routerId: firstRouterId, actor: { id: ownerId } });
  assert.equal(revoked.registration.active, false);
  assert.equal(revoked.registration.provisioningStatus, "revocation_pending");

  const claimed = await service.pollAgent();
  assert.equal(claimed.jobs.length, 1);
  assert.equal(claimed.jobs[0].operation, "revoke");
  await service.completeJob({ jobId: claimed.jobs[0].jobId, success: true });
  assert.equal(repository.registrations.get(first.registration.routerIdentity).provisioningStatus, "revoked");
  assert.equal((await service.getRouterRegistration(secondRouterId)).registration.active, true);
  await assert.rejects(
    service.requestProvisioning({ routerId: firstRouterId, actor: { id: ownerId } }),
    (error) => error.status === 404,
  );
});

test("agent API requires HMAC authentication, consumes nonces once, and exposes no secret key", async () => {
  let polls = 0;
  const consumed = new Set();
  const router = createRouterGatewayAgentRouter({
    gatewayId,
    sharedSecret: gatewaySecret,
    service: {
      async pollAgent() {
        polls += 1;
        return { gatewayId, interfaceName: "wg0", gatewayPublicKey, jobs: [], managedPeers: [] };
      },
      async recordAgentSnapshot(snapshot) {
        return { gatewayId, status: "online", peerCount: snapshot.peers.length };
      },
    },
    nonceRepository: {
      async consume(id, nonce) {
        const token = `${id}:${nonce}`;
        if (consumed.has(token)) throw duplicateKeyError();
        consumed.add(token);
      },
    },
  });
  const app = createApp({ routerGatewayAgentRouter: router });
  const path = "/api/router-gateway/agent/poll";
  const signed = signRouterGatewayRequest({
    secret: gatewaySecret,
    gatewayId,
    method: "POST",
    path,
    body: {},
    timestamp: Date.now(),
    nonce: Buffer.alloc(18, 5).toString("base64url"),
  });
  assert.equal((await request(app).post(path).send({})).status, 401);
  const first = await request(app).post(path).set(signed.headers).send({});
  assert.equal(first.status, 200);
  assert.equal(JSON.stringify(first.body).includes(gatewaySecret), false);
  const replay = await request(app).post(path).set(signed.headers).send({});
  assert.equal(replay.status, 401);
  assert.equal(polls, 1);
});

test("gateway protocol negotiation preserves legacy poll responses and authenticates v2 capabilities", async () => {
  const consumed = new Set();
  const router = createRouterGatewayAgentRouter({
    gatewayId,
    sharedSecret: gatewaySecret,
    service: {
      async pollAgent({ protocolVersion }) {
        const base = {
          gatewayId,
          interfaceName: "wg0",
          gatewayPublicKey,
          jobs: [],
          managedPeers: [],
        };
        return protocolVersion === routerGatewayProtocolVersion
          ? {
              ...base,
              protocolVersion,
              capabilities: routerGatewayProtocolCapabilities,
              pendingRevocations: [],
              managementRequests: [],
            }
          : base;
      },
    },
    nonceRepository: {
      async consume(id, nonce) {
        const token = `${id}:${nonce}`;
        if (consumed.has(token)) throw duplicateKeyError();
        consumed.add(token);
      },
    },
  });
  const app = createApp({ routerGatewayAgentRouter: router });
  const path = "/api/router-gateway/agent/poll";
  const legacySigned = signRouterGatewayRequest({
    secret: gatewaySecret,
    gatewayId,
    method: "POST",
    path,
    body: {},
    timestamp: Date.now(),
    nonce: Buffer.alloc(18, 12).toString("base64url"),
  });
  const legacy = await request(app).post(path).set(legacySigned.headers).send({});
  assert.equal(legacy.status, 200);
  assert.equal(legacy.body.protocolVersion, undefined);
  assert.equal(legacy.body.managementRequests, undefined);
  assert.equal(legacy.body.pendingRevocations, undefined);

  const versionedSigned = signRouterGatewayRequest({
    secret: gatewaySecret,
    gatewayId,
    method: "POST",
    path,
    body: {},
    protocolVersion: routerGatewayProtocolVersion,
    timestamp: Date.now(),
    nonce: Buffer.alloc(18, 13).toString("base64url"),
  });
  const versioned = await request(app).post(path).set(versionedSigned.headers).send({});
  assert.equal(versioned.status, 200);
  assert.equal(versioned.body.protocolVersion, routerGatewayProtocolVersion);
  assert.deepEqual(versioned.body.capabilities, routerGatewayProtocolCapabilities);

  const tamperedHeaders = {
    ...versionedSigned.headers,
    "X-XLINK-Gateway-Protocol-Signature": "0".repeat(64),
  };
  const tampered = await request(app).post(path).set(tamperedHeaders).send({});
  assert.equal(tampered.status, 401);
});

test("management result submission requires the same authenticated gateway channel", async () => {
  let submissions = 0;
  const consumed = new Set();
  const router = createRouterGatewayAgentRouter({
    gatewayId,
    sharedSecret: gatewaySecret,
    service: {
      async completeManagementRead(input) {
        submissions += 1;
        return { requestId: input.requestId, status: "failed" };
      },
    },
    nonceRepository: {
      async consume(id, nonce) {
        const token = `${id}:${nonce}`;
        if (consumed.has(token)) throw duplicateKeyError();
        consumed.add(token);
      },
    },
  });
  const app = createApp({ routerGatewayAgentRouter: router });
  const requestId = "00000000-0000-4000-8000-000000000001";
  const path = `/api/router-gateway/agent/management-requests/${requestId}/result`;
  const body = { success: false, errorCode: "router_offline" };
  const signed = signRouterGatewayRequest({
    secret: gatewaySecret,
    gatewayId,
    method: "POST",
    path,
    body,
    timestamp: Date.now(),
    nonce: Buffer.alloc(18, 8).toString("base64url"),
  });

  assert.equal((await request(app).post(path).send(body)).status, 401);
  assert.equal((await request(app).post(path)
    .set(signed.headers)
    .send({ success: false, errorCode: "router_authentication_failed" })).status, 401);
  assert.equal((await request(app).post(path).set(signed.headers).send(body)).status, 200);
  assert.equal((await request(app).post(path).set(signed.headers).send(body)).status, 401);
  assert.equal(submissions, 1);
});

test("support cannot provision gateway peers through admin APIs", async () => {
  const { service } = createRuntimeFixture();
  const support = {
    _id: ownerId,
    email: "support@example.test",
    passwordHash: "stored-hash",
    role: "support",
    active: true,
  };
  const app = createApp({
    sessionSecret,
    userRepository: {
      async findByEmail() { return support; },
      async findActiveById(id) { return id === ownerId ? support : null; },
      async updateLastLogin() {},
    },
    routerGatewayService: service,
    comparePassword: async (password) => password === "test-password",
  });
  const agent = request.agent(app);
  const login = await agent.post("/api/admin/auth/login")
    .set("Origin", "http://localhost:5173")
    .send({ email: support.email, password: "test-password" });
  assert.equal(login.status, 200);
  const denied = await agent.post(`/api/admin/routers/${firstRouterId}/gateway-provisioning`)
    .set("Origin", "http://localhost:5173");
  assert.equal(denied.status, 403);
  const managementDenied = await agent.post(`/api/admin/routers/${firstRouterId}/management-read`)
    .set("Origin", "http://localhost:5173")
    .send({ operation: "interfaces" });
  assert.equal(managementDenied.status, 403);
});

test("gateway registration schema keeps public keys private from default model queries", () => {
  assert.equal(RouterGatewayRegistration.schema.path("wireGuardPublicKey").options.select, false);
});
