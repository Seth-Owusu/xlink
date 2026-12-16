import { createHash, randomUUID } from "node:crypto";
import { isIP } from "node:net";
import express from "express";
import { rateLimit } from "express-rate-limit";
import { HttpError } from "./errors.js";
import { isUsableGatewayPeerAddress, usableGatewayPeerAddresses } from "./gatewayNetwork.js";
import { AuditLog } from "./models/AuditLog.js";
import { Router } from "./models/Router.js";
import { RouterGatewayAgentStatus } from "./models/RouterGatewayAgentStatus.js";
import { RouterGatewayJob } from "./models/RouterGatewayJob.js";
import { RouterGatewayRegistration } from "./models/RouterGatewayRegistration.js";
import { RouterManagementCredential } from "./models/RouterManagementCredential.js";
import { RouterManagementRequest } from "./models/RouterManagementRequest.js";
import { createRouterGatewayAuth } from "./routerGateway.js";
import {
  routerGatewayProtocolCapabilities,
  routerGatewayProtocolVersion,
} from "./routerGatewayProtocol.js";
import {
  decryptRouterManagementCredentials,
  encryptRouterManagementJobCredentials,
  routerManagementErrorCodes,
  routerManagementOperations,
  routerManagementStatusTtlMs,
  validateRouterManagementResult,
} from "./routerManagement.js";

const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const publicKeyPattern = /^[A-Za-z0-9+/]{43}=$/;
const agentHeartbeatExpiryMs = 45_000;
const jobLeaseMs = 60_000;
const maximumJobsPerPoll = 5;
const maximumRevocationAttempts = 5;
const revocationRetryBaseMs = 5_000;
const revocationRetryMaxMs = 60_000;
const retryableRevocationErrors = new Set(["wg_command_failed", "verification_failed"]);
const managementRequestLeaseMs = 30_000;
const managementRequestTimeoutMs = 20_000;
const managementRequestPollMs = 200;
const maximumManagementRequestsPerPoll = 2;
const managementErrorMessages = {
  gateway_offline: "The authenticated WireGuard gateway is unavailable.",
  router_offline: "The router has no fresh verified WireGuard handshake.",
  router_peer_unverified: "The router gateway peer no longer matches its enrolled identity.",
  router_credentials_not_configured: "RouterOS read-only credentials have not been provisioned on the server.",
  router_credentials_invalid: "Stored RouterOS credentials could not be decrypted; re-provision them with the server CLI.",
  router_api_unavailable: "RouterOS REST is unavailable; confirm the HTTPS management service is enabled.",
  router_authentication_failed: "RouterOS rejected the server-provisioned read-only API credentials.",
  router_timeout: "The RouterOS API request timed out.",
  router_tls_error: "RouterOS HTTPS certificate validation failed.",
  router_response_too_large: "RouterOS returned data larger than the configured safety limit.",
  router_invalid_response: "RouterOS returned an invalid read-only response.",
};

function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function validPublicKey(value) {
  return typeof value === "string" &&
    publicKeyPattern.test(value) &&
    Buffer.from(value, "base64").toString("base64") === value;
}

function safeRegistration(registration, agentStatus, handshakeTtlMs, now) {
  if (!registration) return null;
  const provisioningStatus = registration.provisioningStatus ?? "not_requested";
  const lastHandshakeAt = registration.lastHandshakeAt
    ? new Date(registration.lastHandshakeAt)
    : null;
  const agentLastSeenAt = agentStatus?.lastSeenAt
    ? new Date(agentStatus.lastSeenAt)
    : null;
  const agentFresh = Boolean(
    agentStatus?.lastSeenAt &&
    now.getTime() - new Date(agentStatus.lastSeenAt).getTime() <= agentHeartbeatExpiryMs,
  );
  const handshakeFresh = Boolean(
    lastHandshakeAt &&
    lastHandshakeAt.getTime() > 0 &&
    now.getTime() - lastHandshakeAt.getTime() <= handshakeTtlMs &&
    lastHandshakeAt.getTime() <= now.getTime(),
  );
  const connected = registration.active === true &&
    provisioningStatus === "provisioned" &&
    registration.status === "connected" &&
    agentFresh &&
    handshakeFresh;
  const status = registration.status === "revoked"
    ? "revoked"
    : connected
      ? "connected"
      : "offline";

  return {
    id: String(registration._id ?? registration.id),
    routerId: String(registration.routerId),
    gatewayId: registration.gatewayId,
    routerIdentity: registration.routerIdentity,
    tunnelAddress: registration.tunnelAddress,
    status,
    active: registration.active,
    provisioningStatus,
    provisioningJobId: registration.provisioningJobId ?? null,
    publicKeyFingerprint: registration.wireGuardPublicKey
      ? createHash("sha256").update(registration.wireGuardPublicKey).digest("hex").slice(0, 16).toUpperCase()
      : null,
    registeredAt: registration.registeredAt,
    connectedAt: connected ? registration.connectedAt ?? null : null,
    lastHandshakeAt: lastHandshakeAt?.toISOString() ?? null,
    lastAgentHeartbeatAt: agentLastSeenAt?.toISOString() ?? null,
    transferRxBytes: registration.transferRxBytes ?? null,
    transferTxBytes: registration.transferTxBytes ?? null,
    allowedIps: registration.allowedIps ?? [],
    statusReason: connected
      ? null
      : registration.statusReason ??
        (agentFresh ? "handshake_missing" : "agent_unavailable"),
    revokedAt: registration.revokedAt ?? null,
  };
}

export function createMongoRouterGatewayRuntimeRepository({
  registrationModel = RouterGatewayRegistration,
  jobModel = RouterGatewayJob,
  agentStatusModel = RouterGatewayAgentStatus,
  managementCredentialModel = RouterManagementCredential,
  managementRequestModel = RouterManagementRequest,
  routerModel = Router,
} = {}) {
  const registrationQuery = (query) => query.select("+wireGuardPublicKey").lean();
  const jobQuery = (query) => query.lean();

  return {
    createRegistration(value) {
      return registrationModel.create(value);
    },
    findLatestByRouterId(routerId) {
      return registrationQuery(
        registrationModel.findOne({ routerId }).sort({ registeredAt: -1 }),
      );
    },
    findActiveByRouterId(routerId) {
      return registrationQuery(registrationModel.findOne({ routerId, active: true }));
    },
    findOutstandingByRouterId(routerId) {
      return registrationModel.find({
        routerId,
        $or: [
          { active: true },
          { provisioningStatus: { $in: ["revocation_pending", "revocation_failed"] } },
        ],
      }).sort({ registeredAt: 1 }).select("+wireGuardPublicKey").lean();
    },
    findLatestByIdentity(routerIdentity) {
      return registrationQuery(registrationModel.findOne({ routerIdentity }));
    },
    findRegistrationByIdentityAndGateway(routerIdentity, gatewayId) {
      return registrationQuery(registrationModel.findOne({ routerIdentity, gatewayId }));
    },
    findByPublicKey(wireGuardPublicKey) {
      return registrationQuery(registrationModel.findOne({ wireGuardPublicKey }));
    },
    deleteRegistration(routerIdentity) {
      return registrationModel.deleteOne({ routerIdentity, active: true });
    },
    listUsedTunnelAddresses() {
      return registrationModel.find({
        $or: [
          { tunnelAddressReserved: true },
          { tunnelAddressReserved: { $exists: false } },
        ],
      }, { tunnelAddress: 1, _id: 0 }).lean()
        .then((records) => records.map((record) => record.tunnelAddress));
    },
    findActiveJob(routerIdentity, operation) {
      return jobQuery(jobModel.findOne({ routerIdentity, operation, active: true }));
    },
    findJob(jobId) {
      return jobQuery(jobModel.findOne({ jobId }));
    },
    findManagementCredential(routerId) {
      return managementCredentialModel.findOne({ routerId })
        .select("+encryptedCredentials")
        .lean();
    },
    createManagementRequest(value) {
      return managementRequestModel.create(value);
    },
    findManagementRequest(requestId) {
      return managementRequestModel.findOne({ requestId }).lean();
    },
    async claimManagementRequests(gatewayId, now, limit = maximumManagementRequestsPerPoll) {
      await managementRequestModel.updateMany(
        { gatewayId, active: true, expiresAt: { $lte: now }, status: "queued" },
        { $set: { status: "expired", active: false, completedAt: now, errorCode: "router_timeout" } },
      );
      const requests = [];
      for (let count = 0; count < limit; count += 1) {
        const request = await managementRequestModel.findOneAndUpdate(
          {
            gatewayId,
            active: true,
            expiresAt: { $gt: now },
            $or: [
              { status: "queued" },
              { status: "running", leaseExpiresAt: { $lte: now } },
            ],
          },
          {
            $set: {
              status: "running",
              leaseExpiresAt: new Date(now.getTime() + managementRequestLeaseMs),
            },
            $inc: { attempts: 1 },
          },
          { sort: { createdAt: 1 }, new: true },
        ).select("+encryptedCredentials").lean();
        if (!request) break;
        requests.push(request);
      }
      return requests;
    },
    completeManagementRequest({
      requestId,
      success,
      result,
      errorCode,
      completedAt,
    }) {
      return managementRequestModel.findOneAndUpdate(
        { requestId, active: true, status: "running" },
        {
          $set: {
            status: success ? "succeeded" : "failed",
            active: false,
            result: success ? result : null,
            errorCode: success ? null : errorCode,
            completedAt,
            leaseExpiresAt: null,
          },
        },
        { new: true, runValidators: true },
      ).lean();
    },
    expireManagementRequest(requestId, completedAt) {
      return managementRequestModel.findOneAndUpdate(
        { requestId, active: true, status: { $in: ["queued", "running"] } },
        {
          $set: {
            status: "expired",
            active: false,
            errorCode: "router_timeout",
            completedAt,
            leaseExpiresAt: null,
          },
        },
        { new: true, runValidators: true },
      ).lean();
    },
    updateRouterManagementStatus(routerId, { status, errorCode, checkedAt }) {
      return routerModel.updateOne(
        { _id: routerId },
        {
          $set: {
            managementApiStatus: status,
            managementApiLastCheckedAt: checkedAt,
            managementApiErrorCode: errorCode ?? null,
            ...(status === "reachable"
              ? {
                  managementApiLastSuccessAt: checkedAt,
                  routerAuthenticatedAt: checkedAt,
                }
              : {}),
          },
        },
        { runValidators: true },
      );
    },
    async setOperationState({
      routerIdentity,
      expectedStatuses,
      provisioningStatus,
      provisioningJobId,
      active,
    }) {
      const filter = {
        routerIdentity,
        $or: [
          { provisioningStatus: { $in: expectedStatuses } },
          ...(expectedStatuses.includes("not_requested")
            ? [{ provisioningStatus: { $exists: false } }]
            : []),
        ],
      };
      if (active !== undefined) filter.active = active;
      return registrationQuery(registrationModel.findOneAndUpdate(
        filter,
        {
          $set: {
            provisioningStatus,
            provisioningJobId,
            ...(provisioningStatus === "revocation_pending"
              ? { active: false, status: "offline", statusReason: "peer_missing" }
              : {}),
          },
        },
        { new: true, runValidators: true },
      ));
    },
    async ensureJob(value) {
      try {
        return await jobQuery(jobModel.findOneAndUpdate(
          { jobId: value.jobId },
          { $setOnInsert: value },
          { upsert: true, new: true, setDefaultsOnInsert: true, runValidators: true },
        ));
      } catch (error) {
        if (error?.code !== 11000) throw error;
        const existing = await jobModel.findOne({
          routerIdentity: value.routerIdentity,
          operation: value.operation,
          active: true,
        }).lean();
        if (existing) return existing;
        throw error;
      }
    },
    async cancelProvisionJobs(routerIdentity, completedAt) {
      await jobModel.updateMany(
        { routerIdentity, operation: "provision", active: true },
        {
          $set: {
            status: "cancelled",
            active: false,
            completedAt,
          },
        },
      );
    },
    async claimJobs(gatewayId, now, limit = maximumJobsPerPoll) {
      const jobs = [];
      for (let count = 0; count < limit; count += 1) {
        const job = await jobModel.findOneAndUpdate(
          {
            gatewayId,
            active: true,
            $or: [
              {
                status: "queued",
                $or: [
                  { nextAttemptAt: { $lte: now } },
                  { nextAttemptAt: null },
                ],
              },
              { status: "running", leaseExpiresAt: { $lte: now } },
            ],
          },
          {
            $set: {
              status: "running",
              leaseExpiresAt: new Date(now.getTime() + jobLeaseMs),
              nextAttemptAt: null,
            },
            $inc: { attempts: 1 },
          },
          { sort: { createdAt: 1 }, new: true },
        ).lean();
        if (!job) break;

        const registration = await registrationQuery(
          registrationModel.findOne({ routerIdentity: job.routerIdentity }),
        );
        const isCurrent =
          registration &&
          registration.provisioningJobId === job.jobId &&
          (
            (job.operation === "provision" &&
              registration.active &&
              ["queued", "provisioning"].includes(registration.provisioningStatus)) ||
            (job.operation === "revoke" &&
              !registration.active &&
              registration.provisioningStatus === "revocation_pending")
          );
        if (!isCurrent) {
          await jobModel.updateOne(
            { jobId: job.jobId, active: true },
            { $set: { status: "cancelled", active: false, completedAt: now } },
          );
          continue;
        }

        if (job.operation === "provision") {
          await registrationModel.updateOne(
            { routerIdentity: job.routerIdentity, provisioningJobId: job.jobId, active: true },
            { $set: { provisioningStatus: "provisioning" } },
          );
        }
        jobs.push({
          jobId: job.jobId,
          routerId: String(registration.routerId),
          routerIdentity: registration.routerIdentity,
          operation: job.operation,
          publicKey: registration.wireGuardPublicKey,
          tunnelAddress: registration.tunnelAddress,
          allowedIps: [`${registration.tunnelAddress}/32`],
        });
      }
      return jobs;
    },
    findRegistrationsByPublicKeys(gatewayId, publicKeys) {
      if (publicKeys.length === 0) return [];
      return registrationModel.find({
        gatewayId,
        wireGuardPublicKey: { $in: publicKeys },
        active: true,
      }).select("+wireGuardPublicKey").lean();
    },
    findActiveRegistrations(gatewayId) {
      return registrationQuery(registrationModel.find({ gatewayId, active: true }));
    },
    listManagedPeers(gatewayId) {
      return registrationModel.find({
        gatewayId,
        active: true,
        provisioningStatus: "provisioned",
      }).select("+wireGuardPublicKey").lean().then((records) =>
        records.map((record) => ({
          routerIdentity: record.routerIdentity,
          publicKey: record.wireGuardPublicKey,
          tunnelAddress: record.tunnelAddress,
          allowedIps: [`${record.tunnelAddress}/32`],
        })),
      );
    },
    listPendingRevocations(gatewayId) {
      return registrationModel.find({
        gatewayId,
        active: false,
        provisioningStatus: { $in: ["revocation_pending", "revocation_failed"] },
      }).select("routerIdentity").lean()
        .then((records) => records.map((record) => record.routerIdentity));
    },
    listRegistrations(gatewayId) {
      return registrationQuery(registrationModel.find({ gatewayId }).sort({ registeredAt: -1 }));
    },
    async completeJob({
      jobId,
      gatewayId,
      success,
      errorCode,
      completedAt,
      retryAt,
      expectedAttempts,
    }) {
      if (retryAt) {
        return jobModel.findOneAndUpdate(
          {
            jobId,
            gatewayId,
            active: true,
            status: "running",
            operation: "revoke",
            attempts: expectedAttempts,
          },
          {
            $set: {
              status: "queued",
              active: true,
              errorCode,
              completedAt: null,
              leaseExpiresAt: null,
              nextAttemptAt: retryAt,
            },
          },
          { new: true, runValidators: true },
        ).lean();
      }
      const job = await jobModel.findOneAndUpdate(
        { jobId, gatewayId, active: true, status: "running" },
        {
          $set: {
            status: success ? "succeeded" : "failed",
            active: false,
            errorCode: success ? null : errorCode,
            completedAt,
            leaseExpiresAt: null,
            nextAttemptAt: null,
          },
        },
        { new: true, runValidators: true },
      ).lean();
      return job;
    },
    async completeRegistrationOperation({ job, success, completedAt }) {
      const isProvision = job.operation === "provision";
      const update = isProvision
        ? {
            provisioningStatus: success ? "provisioned" : "failed",
            status: "offline",
            statusReason: success ? "peer_missing" : "peer_missing",
          }
        : {
            provisioningStatus: success ? "revoked" : "revocation_failed",
            status: success ? "revoked" : "offline",
            active: false,
            tunnelAddressReserved: !success,
            ...(success ? { revokedAt: completedAt } : {}),
          };
      return registrationQuery(registrationModel.findOneAndUpdate(
        {
          routerIdentity: job.routerIdentity,
          provisioningJobId: job.jobId,
        },
        { $set: update },
        { new: true, runValidators: true },
      ));
    },
    async recordAgentStatus({ gatewayId, interfaceName, gatewayPublicKey, lastSeenAt, peerCount }) {
      const existing = await agentStatusModel.findOne({ gatewayId }).lean();
      const connectedAt = existing?.status === "online" &&
        lastSeenAt.getTime() - new Date(existing.lastSeenAt).getTime() <= agentHeartbeatExpiryMs
        ? existing.connectedAt
        : lastSeenAt;
      return agentStatusModel.findOneAndUpdate(
        { gatewayId },
        {
          $set: {
            interfaceName,
            gatewayPublicKey,
            status: "online",
            connectedAt,
            lastSeenAt,
            peerCount,
          },
        },
        { upsert: true, new: true, runValidators: true, setDefaultsOnInsert: true },
      ).select("+gatewayPublicKey").lean();
    },
    findAgentStatus(gatewayId) {
      return agentStatusModel.findOne({ gatewayId }).select("+gatewayPublicKey").lean();
    },
    async recordPeerSnapshot(registration, values) {
      return registrationModel.findOneAndUpdate(
        {
          routerIdentity: registration.routerIdentity,
          gatewayId: registration.gatewayId,
          active: true,
          provisioningStatus: "provisioned",
        },
        { $set: values },
        { new: true, runValidators: true },
      ).select("-wireGuardPublicKey").lean();
    },
    async markMissingPeersOffline(gatewayId, at, reportedIdentities) {
      await registrationModel.updateMany(
        {
          gatewayId,
          active: true,
          provisioningStatus: "provisioned",
          routerIdentity: { $nin: reportedIdentities },
        },
        {
          $set: {
            status: "offline",
            statusReason: "peer_missing",
            lastSeenAt: at,
            allowedIps: [],
          },
        },
      );
    },
    async findRouter(routerId) {
      return Router.findById(routerId).lean();
    },
  };
}

export function createRouterGatewayRuntimeService({
  gatewayId,
  sharedSecret = process.env.ROUTER_GATEWAY_SHARED_SECRET,
  managementEnabled = false,
  managementCredentialKey = process.env.ROUTER_MANAGEMENT_CREDENTIAL_KEY,
  tunnelCidr,
  gatewayTunnelAddress,
  gatewayPublicKey,
  interfaceName,
  endpointAddress,
  endpointPort,
  handshakeTtlSeconds = 120,
  repository = createMongoRouterGatewayRuntimeRepository(),
  routerRepository = {
    findById: (id) => Router.findById(id).lean(),
    updateManagementStatus: (id, values) => repository.updateRouterManagementStatus(id, values),
  },
  auditRepository = { create: (entry) => AuditLog.create(entry) },
  now = () => new Date(),
  generateId = randomUUID,
} = {}) {
  if (
    typeof gatewayId !== "string" ||
    !/^[A-Za-z0-9_-]{1,100}$/.test(gatewayId) ||
    !validPublicKey(gatewayPublicKey) ||
    typeof interfaceName !== "string" ||
    !/^[A-Za-z0-9_.-]{1,15}$/.test(interfaceName) ||
    !Number.isSafeInteger(handshakeTtlSeconds) ||
    handshakeTtlSeconds < 15 ||
    handshakeTtlSeconds > 3600
  ) {
    throw new Error("Gateway identity, public key, interface, and handshake lifetime must be configured.");
  }
  const firstPeerAddress = usableGatewayPeerAddresses(tunnelCidr, gatewayTunnelAddress).next().value;
  if (!isUsableGatewayPeerAddress(firstPeerAddress, tunnelCidr, gatewayTunnelAddress)) {
    throw new Error("Gateway tunnel configuration has no usable peer addresses.");
  }
  const handshakeTtlMs = handshakeTtlSeconds * 1000;

  async function findEligibleRouter(routerId) {
    if (typeof routerId !== "string" || !/^[a-f\d]{24}$/i.test(routerId)) {
      throw new HttpError(400, "Invalid router identifier.");
    }
    const router = await routerRepository.findById(routerId);
    if (!router) throw new HttpError(404, "Router not found.");
    if (!router.enabled || router.vendor !== "mikrotik" || router.registrationStatus !== "registered") {
      throw new HttpError(409, "Only enabled, registered MikroTik routers can join the gateway.");
    }
    return router;
  }

  async function allocateTunnelAddress() {
    const used = new Set(await repository.listUsedTunnelAddresses());
    for (const address of usableGatewayPeerAddresses(tunnelCidr, gatewayTunnelAddress)) {
      if (!used.has(address)) return address;
    }
    throw new HttpError(503, "The configured WireGuard tunnel address pool is exhausted.");
  }

  async function registerRouter({ routerId, wireGuardPublicKey, actor, ipAddress }) {
    if (!actor?.id) throw new HttpError(401, "Sign in is required.");
    await findEligibleRouter(routerId);
    if (!validPublicKey(wireGuardPublicKey)) {
      throw new HttpError(400, "Provide a valid router-generated WireGuard public key.");
    }
    if (wireGuardPublicKey === gatewayPublicKey) {
      throw new HttpError(400, "A router peer must not use the gateway interface public key.");
    }
    const current = await repository.findActiveByRouterId(routerId);
    if (current) {
      if (current.wireGuardPublicKey === wireGuardPublicKey) {
        return {
          registration: (await getRouterRegistration(routerId)).registration,
          idempotent: true,
        };
      }
      throw new HttpError(409, "This router already has an active gateway registration.");
    }

    let registration;
    let tunnelAddress;
    for (let attempt = 0; attempt < 4; attempt += 1) {
      tunnelAddress = await allocateTunnelAddress();
      const routerIdentity = generateId();
      if (typeof routerIdentity !== "string" || !uuidPattern.test(routerIdentity)) {
        throw new Error("Router identity generator returned an invalid UUID.");
      }
      try {
        registration = await repository.createRegistration({
          routerId,
          gatewayId,
          routerIdentity,
          wireGuardPublicKey,
          tunnelAddress,
          status: "pending",
          provisioningStatus: "not_requested",
          active: true,
          tunnelAddressReserved: true,
          registeredAt: now(),
        });
        break;
      } catch (error) {
        if (error?.code !== 11000) throw error;
        if (await repository.findByPublicKey(wireGuardPublicKey)) {
          throw new HttpError(409, "This WireGuard public key is already registered.");
        }
        if (await repository.findActiveByRouterId(routerId)) {
          throw new HttpError(409, "This router already has an active gateway registration.");
        }
        if (attempt === 3) {
          throw new HttpError(409, "A unique gateway identity or tunnel address could not be allocated.");
        }
      }
    }
    if (!registration) throw new HttpError(503, "A gateway registration could not be created.");

    const fingerprint = createHash("sha256")
      .update(wireGuardPublicKey)
      .digest("hex")
      .slice(0, 16)
      .toUpperCase();
    try {
      await auditRepository.create({
        actorId: actor.id,
        action: "router.gateway.register",
        resourceType: "router",
        resourceId: routerId,
        ipAddress,
        metadata: { gatewayId, routerIdentity: registration.routerIdentity, tunnelAddress, fingerprint },
      });
    } catch (error) {
      await repository.deleteRegistration(registration.routerIdentity);
      throw error;
    }
    return { registration: (await getRouterRegistration(routerId)).registration };
  }

  async function enqueueOperation(registration, operation, actor, ipAddress) {
    const isRevoke = operation === "revoke";
    const inProgressStates = isRevoke
      ? ["revocation_pending"]
      : ["queued", "provisioning"];
    if (inProgressStates.includes(registration.provisioningStatus)) {
      const existingJob = registration.provisioningJobId
        ? await repository.findJob(registration.provisioningJobId)
        : await repository.findActiveJob(registration.routerIdentity, operation);
      if (existingJob?.active) {
        if (
          existingJob.routerIdentity !== registration.routerIdentity ||
          existingJob.operation !== operation ||
          existingJob.gatewayId !== gatewayId
        ) {
          throw new HttpError(409, "Gateway operation state is inconsistent; inspect the registration before retrying.");
        }
        return { job: existingJob, idempotent: true };
      }

      if (isRevoke && registration.provisioningStatus === "revocation_pending") {
        if (!existingJob && registration.provisioningJobId) {
          const recoveredJob = await repository.ensureJob({
            jobId: registration.provisioningJobId,
            gatewayId,
            routerId: registration.routerId,
            routerIdentity: registration.routerIdentity,
            operation,
            status: "queued",
            active: true,
            attempts: 0,
            nextAttemptAt: now(),
          });
          if (recoveredJob?.active && recoveredJob.jobId === registration.provisioningJobId) {
            return { job: recoveredJob, idempotent: true };
          }
          throw new HttpError(409, "The pending gateway revocation could not be recovered safely.");
        }

        if (existingJob && ["succeeded", "failed", "cancelled"].includes(existingJob.status)) {
          const succeeded = existingJob.status === "succeeded";
          await repository.completeRegistrationOperation({
            job: existingJob,
            success: succeeded,
            completedAt: existingJob.completedAt ?? now(),
          });
          if (succeeded) return { job: null, idempotent: true };
          registration = await repository.findLatestByIdentity(registration.routerIdentity);
          if (!registration) {
            throw new HttpError(409, "Gateway registration disappeared during revocation recovery.");
          }
        } else {
          throw new HttpError(409, "The pending gateway revocation has no recoverable job.");
        }
      }
    }
    if (!isRevoke && registration.provisioningStatus === "provisioned") {
      return { job: null, idempotent: true };
    }

    const jobId = generateId();
    if (typeof jobId !== "string" || !uuidPattern.test(jobId)) {
      throw new Error("Gateway job ID generator returned an invalid UUID.");
    }
    const allowedPriorStates = isRevoke
      ? ["not_requested", "queued", "provisioning", "provisioned", "failed", "revocation_failed"]
      : ["not_requested", "failed"];
    const nextState = isRevoke ? "revocation_pending" : "queued";
    const updatedRegistration = await repository.setOperationState({
      routerIdentity: registration.routerIdentity,
      expectedStatuses: allowedPriorStates,
      provisioningStatus: nextState,
      provisioningJobId: jobId,
      active: isRevoke ? registration.active : true,
    });
    if (!updatedRegistration) {
      const latest = await repository.findLatestByIdentity(registration.routerIdentity);
      if (latest) {
        const existing = latest.provisioningJobId
          ? await repository.findJob(latest.provisioningJobId)
          : null;
        if (existing?.active) return { job: existing, idempotent: true };
      }
      throw new HttpError(409, "Gateway registration changed; refresh and try again.");
    }

    let job;
    try {
      job = await repository.ensureJob({
        jobId,
        gatewayId,
        routerId: registration.routerId,
        routerIdentity: registration.routerIdentity,
        operation,
        status: "queued",
        active: true,
        attempts: 0,
        nextAttemptAt: now(),
      });
    } catch (error) {
      await repository.setOperationState({
        routerIdentity: registration.routerIdentity,
        expectedStatuses: [nextState],
        provisioningStatus: isRevoke ? "revocation_failed" : "failed",
        provisioningJobId: jobId,
        active: !isRevoke,
      });
      throw error;
    }

    try {
      if (actor?.id) await auditRepository.create({
        actorId: actor.id,
        action: `router.gateway.${operation}`,
        resourceType: "router",
        resourceId: String(registration.routerId),
        ipAddress,
        metadata: { gatewayId, routerIdentity: registration.routerIdentity, jobId },
      });
    } catch (error) {
      if (!isRevoke) {
        await repository.cancelProvisionJobs(registration.routerIdentity, now());
        await repository.setOperationState({
          routerIdentity: registration.routerIdentity,
          expectedStatuses: ["queued"],
          provisioningStatus: "failed",
          provisioningJobId: jobId,
          active: true,
        });
      }
      throw error;
    }
    return { job, idempotent: false };
  }

  async function requestProvisioning({ routerId, actor, ipAddress }) {
    if (!actor?.id) throw new HttpError(401, "Sign in is required.");
    await findEligibleRouter(routerId);
    const registration = await repository.findActiveByRouterId(routerId);
    if (!registration) throw new HttpError(404, "Gateway registration not found.");
    if ((registration.provisioningStatus ?? "not_requested").startsWith("revocation")) {
      throw new HttpError(409, "A revoked peer cannot be provisioned again; register a fresh router key.");
    }
    const outcome = await enqueueOperation(registration, "provision", actor, ipAddress);
    return {
      job: outcome.job ? {
        jobId: outcome.job.jobId,
        operation: outcome.job.operation,
        status: outcome.job.status,
        idempotent: outcome.idempotent,
      } : null,
      registration: (await getRouterRegistration(routerId)).registration,
    };
  }

  async function revokeRouter({ routerId, actor, ipAddress }) {
    if (!actor?.id) throw new HttpError(401, "Sign in is required.");
    if (typeof routerId !== "string" || !/^[a-f\d]{24}$/i.test(routerId)) {
      throw new HttpError(400, "Invalid router identifier.");
    }
    let registration = await repository.findActiveByRouterId(routerId);
    if (!registration) registration = await repository.findLatestByRouterId(routerId);
    if (!registration) throw new HttpError(404, "Gateway registration not found.");
    if (registration.provisioningStatus === "revoked") {
      return {
        registration: (await getRouterRegistration(routerId)).registration,
        idempotent: true,
      };
    }
    const outcome = await enqueueOperation(registration, "revoke", actor, ipAddress);
    return {
      job: outcome.job ? {
        jobId: outcome.job.jobId,
        operation: outcome.job.operation,
        status: outcome.job.status,
        idempotent: outcome.idempotent,
      } : null,
      registration: (await getRouterRegistration(routerId)).registration,
    };
  }

  async function revokeForDisabledRouter(routerId) {
    let registrations;
    if (typeof repository.findOutstandingByRouterId === "function") {
      registrations = await repository.findOutstandingByRouterId(routerId);
    } else {
      let registration = await repository.findActiveByRouterId(routerId);
      if (!registration) registration = await repository.findLatestByRouterId(routerId);
      registrations = registration ? [registration] : [];
    }

    let firstJob = null;
    for (const registration of registrations) {
      if (registration.provisioningStatus === "revoked") continue;
      const outcome = await enqueueOperation(registration, "revoke", null, undefined);
      firstJob ??= outcome.job ?? null;
    }
    return firstJob;
  }

  async function getRouterRegistration(routerId) {
    if (typeof routerId !== "string" || !/^[a-f\d]{24}$/i.test(routerId)) {
      throw new HttpError(400, "Invalid router identifier.");
    }
    const registration = await repository.findLatestByRouterId(routerId);
    if (!registration) return { registration: null };
    const agentStatus = await repository.findAgentStatus(gatewayId);
    return {
      registration: safeRegistration(
        registration,
        agentStatus,
        handshakeTtlMs,
        now(),
      ),
    };
  }

  async function listRouterRegistrations() {
    const [records, agentStatus] = await Promise.all([
      repository.listRegistrations(gatewayId),
      repository.findAgentStatus(gatewayId),
    ]);
    const latestByRouter = new Map();
    for (const record of records) {
      const key = String(record.routerId);
      if (!latestByRouter.has(key)) latestByRouter.set(key, record);
    }
    return [...latestByRouter.values()].map((record) =>
      safeRegistration(record, agentStatus, handshakeTtlMs, now()),
    );
  }

  async function getProvisioningStatus() {
    const agent = await repository.findAgentStatus(gatewayId);
    const isFresh = Boolean(
      agent?.lastSeenAt &&
      now().getTime() - new Date(agent.lastSeenAt).getTime() <= agentHeartbeatExpiryMs &&
      agent.interfaceName === interfaceName &&
      agent.gatewayPublicKey === gatewayPublicKey,
    );
    return {
      status: isFresh ? "available" : "unavailable",
      reason: isFresh
        ? "The gateway agent and WireGuard interface are reporting normally."
        : "No fresh authenticated report from the configured WireGuard gateway agent.",
      lastAgentHeartbeatAt: agent?.lastSeenAt ?? null,
      interfaceName: agent?.interfaceName ?? null,
    };
  }

  async function updateManagementStatus(routerId, status, errorCode = null) {
    const checkedAt = now();
    if (typeof routerRepository.updateManagementStatus === "function") {
      await routerRepository.updateManagementStatus(routerId, {
        status,
        errorCode,
        checkedAt,
      });
    } else if (typeof repository.updateRouterManagementStatus === "function") {
      await repository.updateRouterManagementStatus(routerId, {
        status,
        errorCode,
        checkedAt,
      });
    }
    return checkedAt;
  }

  function managementStatusForError(errorCode) {
    return ({
      gateway_offline: "gateway_offline",
      router_offline: "router_offline",
      router_peer_unverified: "router_offline",
      router_credentials_not_configured: "not_configured",
      router_credentials_invalid: "not_configured",
      router_api_unavailable: "api_unavailable",
      router_authentication_failed: "authentication_failed",
      router_timeout: "timeout",
      router_tls_error: "tls_error",
      router_response_too_large: "response_too_large",
      router_invalid_response: "invalid_response",
    })[errorCode] ?? "invalid_response";
  }

  async function getRouterManagementStatus(routerId) {
    if (typeof routerId !== "string" || !/^[a-f\d]{24}$/i.test(routerId)) {
      throw new HttpError(400, "Invalid router identifier.");
    }
    const router = await routerRepository.findById(routerId);
    if (!router) throw new HttpError(404, "Router not found.");
    const [gateway, registrationResult, credential] = await Promise.all([
      getProvisioningStatus(),
      getRouterRegistration(routerId),
      repository.findManagementCredential?.(routerId) ?? null,
    ]);
    const registration = registrationResult.registration;
    const checkedAt = router.managementApiLastCheckedAt
      ? new Date(router.managementApiLastCheckedAt)
      : null;
    const nowTime = now().getTime();
    const apiCheckIsFresh = Boolean(
      checkedAt &&
      checkedAt.getTime() <= nowTime &&
      nowTime - checkedAt.getTime() <= routerManagementStatusTtlMs,
    );
    const credentialsConfigured = Boolean(
      managementEnabled &&
      credential &&
      typeof managementCredentialKey === "string" &&
      managementCredentialKey.length >= 32,
    );
    const apiStatus = credentialsConfigured
      ? apiCheckIsFresh ? router.managementApiStatus ?? "unknown" : "unknown"
      : "not_configured";
    const wireGuardStatus = registration?.status ?? "not_registered";
    return {
      gateway: {
        status: gateway.status,
        reason: gateway.reason,
        lastAgentHeartbeatAt: gateway.lastAgentHeartbeatAt,
      },
      enrollment: router.registrationStatus ?? "unregistered",
      wireGuard: {
        status: wireGuardStatus,
        lastHandshakeAt: registration?.lastHandshakeAt ?? null,
      },
      routerApi: {
        status: apiStatus,
        reachable: apiStatus === "reachable",
        lastCheckedAt: checkedAt,
        lastSuccessfulAt: router.managementApiLastSuccessAt ?? null,
        errorCode: apiCheckIsFresh ? router.managementApiErrorCode ?? null : null,
      },
      remoteManagement: {
        manageable: Boolean(
          managementEnabled &&
          router.enabled &&
          router.vendor === "mikrotik" &&
          router.registrationStatus === "registered" &&
          gateway.status === "available" &&
          registration?.active === true &&
          registration.status === "connected" &&
          apiStatus === "reachable",
        ),
        credentialsConfigured,
        enabled: managementEnabled,
        routerEnabled: router.enabled === true,
      },
    };
  }

  async function readRouterManagement({
    routerId,
    operation,
    actor,
    ipAddress,
  }) {
    if (!actor?.id) throw new HttpError(401, "Sign in is required.");
    if (!managementEnabled) {
      throw new HttpError(503, "Gateway-mediated RouterOS management is disabled by server configuration.");
    }
    if (!routerManagementOperations.includes(operation)) {
      throw new HttpError(400, "Select a supported read-only RouterOS operation.");
    }
    if (typeof routerId !== "string" || !/^[a-f\d]{24}$/i.test(routerId)) {
      throw new HttpError(400, "Invalid router identifier.");
    }
    const router = await routerRepository.findById(routerId);
    if (!router) throw new HttpError(404, "Router not found.");

    const requestId = generateId();
    if (typeof requestId !== "string" || !uuidPattern.test(requestId)) {
      throw new Error("Management request ID generator returned an invalid UUID.");
    }
    await auditRepository.create({
      actorId: actor.id,
      action: "router.management.read.request",
      resourceType: "router",
      resourceId: routerId,
      ipAddress,
      metadata: { gatewayId, requestId, operation, status: "requested" },
    });

    async function fail(code) {
      const status = managementStatusForError(code);
      const checkedAt = await updateManagementStatus(routerId, status, code);
      const message = managementErrorMessages[code] ??
        "RouterOS read-only management could not be verified.";
      await auditRepository.create({
        actorId: actor.id,
        action: "router.management.read.result",
        resourceType: "router",
        resourceId: routerId,
        ipAddress,
        metadata: { gatewayId, requestId, operation, status, errorCode: code },
      });
      return {
        requestId,
        operation,
        status,
        errorCode: code,
        message,
        lastCheckedAt: checkedAt,
        lastSuccessfulAt: router.managementApiLastSuccessAt ?? null,
      };
    }

    if (!router.enabled || router.vendor !== "mikrotik" ||
        router.registrationStatus !== "registered") {
      return fail("router_peer_unverified");
    }
    const gateway = await getProvisioningStatus();
    if (gateway.status !== "available") return fail("gateway_offline");
    const registration = (await getRouterRegistration(routerId)).registration;
    if (
      !registration ||
      registration.active !== true ||
      registration.provisioningStatus !== "provisioned" ||
      registration.status !== "connected"
    ) {
      return fail("router_offline");
    }
    if (typeof managementCredentialKey !== "string" || managementCredentialKey.length < 32) {
      return fail("router_credentials_not_configured");
    }
    if (typeof sharedSecret !== "string" || sharedSecret.length < 32) {
      return fail("gateway_offline");
    }
    const credential = await repository.findManagementCredential?.(routerId);
    if (!credential || credential.gatewayId !== gatewayId) {
      return fail("router_credentials_not_configured");
    }

    let decryptedCredentials;
    try {
      decryptedCredentials = decryptRouterManagementCredentials(
        credential.encryptedCredentials,
        managementCredentialKey,
        { routerId, gatewayId },
      );
    } catch {
      return fail("router_credentials_invalid");
    }
    const issuedAt = now();
    const expiresAt = new Date(issuedAt.getTime() + managementRequestTimeoutMs);
    const jobContext = {
      routerId,
      gatewayId,
      requestId,
      routerIdentity: registration.routerIdentity,
      operation,
    };
    const encryptedCredentials = encryptRouterManagementJobCredentials(
      decryptedCredentials,
      sharedSecret,
      jobContext,
    );
    try {
      await repository.createManagementRequest({
        requestId,
        gatewayId,
        routerId,
        routerIdentity: registration.routerIdentity,
        tunnelAddress: registration.tunnelAddress,
        operation,
        encryptedCredentials,
        requestedBy: actor.id,
        status: "queued",
        active: true,
        attempts: 0,
        leaseExpiresAt: null,
        expiresAt,
        result: null,
        errorCode: null,
        completedAt: null,
        purgeAt: new Date(expiresAt.getTime() + 24 * 60 * 60 * 1000),
      });
    } catch (error) {
      if (error?.code === 11000) {
        throw new HttpError(409, "A RouterOS management request is already in progress for this router.");
      }
      throw error;
    }

    const deadline = Date.now() + managementRequestTimeoutMs;
    while (Date.now() < deadline) {
      const current = await repository.findManagementRequest(requestId);
      if (current && !current.active) {
        if (current.status === "succeeded") {
          const checkedAt = await updateManagementStatus(routerId, "reachable");
          await auditRepository.create({
            actorId: actor.id,
            action: "router.management.read.result",
            resourceType: "router",
            resourceId: routerId,
            ipAddress,
            metadata: { gatewayId, requestId, operation, status: "reachable" },
          });
          return {
            requestId,
            operation,
            status: "reachable",
            result: current.result,
            message: "RouterOS accepted the read-only API request over verified HTTPS.",
            lastCheckedAt: checkedAt,
            lastSuccessfulAt: checkedAt,
          };
        }
        const code = current.errorCode ?? "router_api_unavailable";
        const status = managementStatusForError(code);
        const checkedAt = await updateManagementStatus(routerId, status, code);
        await auditRepository.create({
          actorId: actor.id,
          action: "router.management.read.result",
          resourceType: "router",
          resourceId: routerId,
          ipAddress,
          metadata: { gatewayId, requestId, operation, status, errorCode: code },
        });
        return {
          requestId,
          operation,
          status,
          errorCode: code,
          message: managementErrorMessages[code] ??
            "RouterOS read-only management could not be verified.",
          lastCheckedAt: checkedAt,
          lastSuccessfulAt: router.managementApiLastSuccessAt ?? null,
        };
      }
      await new Promise((resolve) => setTimeout(resolve, managementRequestPollMs));
    }

    await repository.expireManagementRequest(requestId, now());
    const timeoutResult = await fail("router_timeout");
    return timeoutResult;
  }

  async function getInstallationConfiguration() {
    if (
      isIP(endpointAddress) !== 4 ||
      !Number.isSafeInteger(endpointPort) ||
      endpointPort < 1 ||
      endpointPort > 65535
    ) {
      throw new HttpError(503, "Router installation endpoint settings are not configured.");
    }
    return {
      gatewayId,
      tunnelCidr,
      publicKey: gatewayPublicKey,
      gatewayTunnelAddress,
      endpointAddress,
      endpointPort,
    };
  }

  async function claimManagementRequests() {
    if (typeof repository.claimManagementRequests !== "function") return [];
    const claimed = await repository.claimManagementRequests(gatewayId, now());
    const requests = [];
    for (const request of claimed) {
      const [registration, agentStatus, router] = await Promise.all([
        repository.findRegistrationByIdentityAndGateway(request.routerIdentity, gatewayId),
        repository.findAgentStatus(gatewayId),
        routerRepository.findById(String(request.routerId)),
      ]);
      const verifiedRegistration = safeRegistration(
        registration,
        agentStatus,
        handshakeTtlMs,
        now(),
      );
      if (
        !router?.enabled ||
        router.vendor !== "mikrotik" ||
        router.registrationStatus !== "registered" ||
        String(registration?.routerId ?? "") !== String(request.routerId) ||
        registration?.gatewayId !== gatewayId ||
        registration?.active !== true ||
        registration?.provisioningStatus !== "provisioned" ||
        registration?.tunnelAddress !== request.tunnelAddress ||
        verifiedRegistration?.status !== "connected"
      ) {
        await repository.completeManagementRequest({
          requestId: request.requestId,
          success: false,
          errorCode: "router_peer_unverified",
          completedAt: now(),
        });
        continue;
      }
      requests.push({
        requestId: request.requestId,
        routerId: String(request.routerId),
        routerIdentity: request.routerIdentity,
        gatewayId,
        tunnelAddress: request.tunnelAddress,
        operation: request.operation,
        encryptedCredentials: request.encryptedCredentials,
      });
    }
    return requests;
  }

  async function completeManagementRead({
    requestId,
    success,
    result,
    errorCode,
  }) {
    if (typeof requestId !== "string" || !uuidPattern.test(requestId)) {
      throw new HttpError(400, "Invalid RouterOS management request identifier.");
    }
    if (typeof success !== "boolean") {
      throw new HttpError(400, "RouterOS management result must include a success boolean.");
    }
    const request = await repository.findManagementRequest(requestId);
    if (!request || request.gatewayId !== gatewayId) {
      throw new HttpError(404, "RouterOS management request was not found.");
    }
    if (!request.active) {
      const expectedStatus = success ? "succeeded" : "failed";
      if (request.status === expectedStatus) {
        return { requestId, status: request.status, idempotent: true };
      }
      throw new HttpError(409, "RouterOS management request is no longer active.");
    }

    let sanitizedResult = null;
    if (success) {
      try {
        sanitizedResult = validateRouterManagementResult(request.operation, result);
      } catch {
        throw new HttpError(400, "RouterOS management result did not match its read-only operation.");
      }
    } else if (
      !routerManagementErrorCodes.includes(errorCode) &&
      errorCode !== "router_peer_unverified"
    ) {
      throw new HttpError(400, "Provide a supported RouterOS management error code.");
    }

    const completedAt = now();
    const updated = await repository.completeManagementRequest({
      requestId,
      success,
      result: sanitizedResult,
      errorCode: success ? null : errorCode,
      completedAt,
    });
    if (!updated) throw new HttpError(409, "RouterOS management request is no longer active.");
    return {
      requestId,
      status: updated.status,
      idempotent: false,
    };
  }

  async function pollAgent({ protocolVersion = routerGatewayProtocolVersion } = {}) {
    if (![1, routerGatewayProtocolVersion].includes(protocolVersion)) {
      throw new HttpError(409, "Gateway protocol version is unsupported.");
    }
    const [jobs, managedPeers, pendingRevocations, managementRequests] = await Promise.all([
      repository.claimJobs(gatewayId, now()),
      repository.listManagedPeers(gatewayId),
      typeof repository.listPendingRevocations === "function"
        ? repository.listPendingRevocations(gatewayId)
        : [],
      protocolVersion === routerGatewayProtocolVersion && managementEnabled
        ? claimManagementRequests()
        : Promise.resolve([]),
    ]);
    const response = {
      gatewayId,
      interfaceName,
      gatewayPublicKey,
      handshakeTtlSeconds,
      jobs,
      managedPeers,
    };
    if (protocolVersion !== routerGatewayProtocolVersion) return response;
    return {
      ...response,
      protocolVersion: routerGatewayProtocolVersion,
      capabilities: routerGatewayProtocolCapabilities,
      pendingRevocations,
      managementRequests,
    };
  }

  async function completeJob({ jobId, success, errorCode }) {
    if (typeof jobId !== "string" || !uuidPattern.test(jobId)) {
      throw new HttpError(400, "Invalid gateway job identifier.");
    }
    if (typeof success !== "boolean") {
      throw new HttpError(400, "Gateway job result must include a success boolean.");
    }
    const allowedErrorCodes = [
      "wg_command_failed",
      "verification_failed",
      "interface_mismatch",
      "peer_configuration_mismatch",
      "peer_ownership_unverified",
    ];
    if (!success && !allowedErrorCodes.includes(errorCode)) {
      throw new HttpError(400, "Provide a supported gateway job error code.");
    }

    const completedAt = now();
    let retryAt;
    let expectedAttempts;
    if (!success && retryableRevocationErrors.has(errorCode)) {
      const current = await repository.findJob(jobId);
      if (
        current?.gatewayId === gatewayId &&
        current.active === true &&
        current.status === "running" &&
        current.operation === "revoke" &&
        Number.isSafeInteger(current.attempts) &&
        current.attempts < maximumRevocationAttempts
      ) {
        expectedAttempts = current.attempts;
        const delay = Math.min(
          revocationRetryMaxMs,
          revocationRetryBaseMs * (2 ** Math.max(0, current.attempts - 1)),
        );
        retryAt = new Date(completedAt.getTime() + delay);
      }
    }
    const job = await repository.completeJob({
      jobId,
      gatewayId,
      success,
      errorCode: success ? null : errorCode,
      completedAt,
      retryAt,
      expectedAttempts,
    });
    if (!job) {
      const previous = await repository.findJob(jobId);
      if (
        previous?.gatewayId === gatewayId &&
        !previous.active &&
        previous.status === (success ? "succeeded" : "failed")
      ) {
        await repository.completeRegistrationOperation({
          job: previous,
          success,
          completedAt: previous.completedAt ?? completedAt,
        });
        return { jobId, status: previous.status, idempotent: true };
      }
      if (
        !success &&
        previous?.gatewayId === gatewayId &&
        previous.operation === "revoke" &&
        previous.active === true &&
        previous.status === "queued" &&
        previous.errorCode === errorCode
      ) {
        return { jobId, status: previous.status, idempotent: true, retryScheduled: true };
      }
      throw new HttpError(409, "Gateway job is no longer active.");
    }
    if (job.status === "queued" && retryAt) {
      return {
        jobId,
        status: job.status,
        idempotent: false,
        retryScheduled: true,
        nextAttemptAt: job.nextAttemptAt ?? retryAt,
      };
    }
    await repository.completeRegistrationOperation({ job, success, completedAt });
    return { jobId, status: job.status, idempotent: false };
  }

  async function recordAgentSnapshot(snapshot) {
    const { reportedAt = now(), ...payload } = snapshot;
    if (
      payload.interfaceName !== interfaceName ||
      payload.gatewayPublicKey !== gatewayPublicKey
    ) {
      throw new HttpError(409, "Gateway interface identity does not match the configured VPS.");
    }
    const lastSeenAt = reportedAt;
    if (payload.peers.some((peer) =>
      peer.latestHandshakeSeconds > 0 &&
      peer.latestHandshakeSeconds * 1000 > lastSeenAt.getTime() + 30_000
    )) {
      throw new HttpError(400, "Gateway reported a future WireGuard handshake.");
    }
    await repository.recordAgentStatus({
      gatewayId,
      interfaceName,
      gatewayPublicKey,
      lastSeenAt,
      peerCount: payload.peers.length,
    });

    const publicKeys = payload.peers.map((peer) => peer.publicKey);
    const registrations = await repository.findRegistrationsByPublicKeys(gatewayId, publicKeys);
    const byKey = new Map(registrations.map((registration) =>
      [registration.wireGuardPublicKey, registration],
    ));
    const seenIdentities = [];
    for (const peer of payload.peers) {
      const registration = byKey.get(peer.publicKey);
      if (!registration || !registration.active || registration.provisioningStatus !== "provisioned") {
        continue;
      }
      seenIdentities.push(registration.routerIdentity);
      const router = await routerRepository.findById(String(registration.routerId));
      if (!router?.enabled || router.vendor !== "mikrotik") {
        await revokeForDisabledRouter(String(registration.routerId));
        continue;
      }
      const expectedAllowedIp = `${registration.tunnelAddress}/32`;
      const allowedIpsMatch =
        peer.allowedIps.length === 1 &&
        peer.allowedIps[0] === expectedAllowedIp;
      const hasHandshake = peer.latestHandshakeSeconds > 0;
      const handshakeAt = hasHandshake
        ? new Date(peer.latestHandshakeSeconds * 1000)
        : null;
      const handshakeFresh = Boolean(
        handshakeAt &&
        handshakeAt.getTime() <= lastSeenAt.getTime() &&
        lastSeenAt.getTime() - handshakeAt.getTime() <= handshakeTtlMs,
      );
      const connected = allowedIpsMatch && handshakeFresh;
      const statusReason = connected
        ? "verified"
        : !allowedIpsMatch
          ? "allowed_ips_mismatch"
          : !hasHandshake
            ? "handshake_missing"
            : "handshake_stale";
      await repository.recordPeerSnapshot(registration, {
        status: connected ? "connected" : "offline",
        statusReason,
        lastSeenAt,
        lastHandshakeAt: handshakeAt,
        allowedIps: peer.allowedIps,
        transferRxBytes: peer.rxBytes,
        transferTxBytes: peer.txBytes,
        ...(connected && registration.status !== "connected" ? { connectedAt: lastSeenAt } : {}),
        ...(!connected ? { connectedAt: null } : {}),
      });
    }
    await repository.markMissingPeersOffline(gatewayId, lastSeenAt, seenIdentities);
    return {
      gatewayId,
      interfaceName,
      status: "online",
      lastSeenAt,
      peerCount: payload.peers.length,
    };
  }

  async function readAgentStatus() {
    const agent = await repository.findAgentStatus(gatewayId);
    if (
      !agent ||
      now().getTime() - new Date(agent.lastSeenAt).getTime() > agentHeartbeatExpiryMs ||
      agent.interfaceName !== interfaceName ||
      agent.gatewayPublicKey !== gatewayPublicKey
    ) {
      return { status: "offline", lastSeenAt: agent?.lastSeenAt ?? null, peerCount: agent?.peerCount ?? 0 };
    }
    return { status: "online", lastSeenAt: agent.lastSeenAt, peerCount: agent.peerCount };
  }

  return {
    registerRouter,
    requestProvisioning,
    revokeRouter,
    revokeForDisabledRouter,
    getRouterRegistration,
    listRouterRegistrations,
    getProvisioningStatus,
    getRouterManagementStatus,
    readRouterManagement,
    getInstallationConfiguration,
    pollAgent,
    completeJob,
    completeManagementRead,
    recordAgentSnapshot,
    readAgentStatus,
  };
}

function validateAgentSnapshot(body) {
  if (
    !isRecord(body) ||
    Object.keys(body).some((key) =>
      !["interfaceName", "gatewayPublicKey", "peers"].includes(key)
    ) ||
    typeof body.interfaceName !== "string" ||
    !/^[A-Za-z0-9_.-]{1,15}$/.test(body.interfaceName) ||
    !validPublicKey(body.gatewayPublicKey) ||
    !Array.isArray(body.peers) ||
    body.peers.length > 512
  ) {
    throw new HttpError(400, "Invalid gateway interface status.");
  }
  const seenKeys = new Set();
  const peers = body.peers.map((peer) => {
    if (
      !isRecord(peer) ||
      Object.keys(peer).some((key) =>
        !["publicKey", "allowedIps", "latestHandshakeSeconds", "rxBytes", "txBytes"].includes(key)
      ) ||
      !validPublicKey(peer.publicKey) ||
      !Array.isArray(peer.allowedIps) ||
      peer.allowedIps.length > 4 ||
      !peer.allowedIps.every((value) => typeof value === "string" && value.length <= 64) ||
      !Number.isSafeInteger(peer.latestHandshakeSeconds) ||
      peer.latestHandshakeSeconds < 0 ||
      !Number.isSafeInteger(peer.rxBytes) ||
      peer.rxBytes < 0 ||
      !Number.isSafeInteger(peer.txBytes) ||
      peer.txBytes < 0 ||
      seenKeys.has(peer.publicKey)
    ) {
      throw new HttpError(400, "Invalid gateway peer status.");
    }
    seenKeys.add(peer.publicKey);
    return {
      publicKey: peer.publicKey,
      allowedIps: peer.allowedIps,
      latestHandshakeSeconds: peer.latestHandshakeSeconds,
      rxBytes: peer.rxBytes,
      txBytes: peer.txBytes,
    };
  });
  return {
    interfaceName: body.interfaceName,
    gatewayPublicKey: body.gatewayPublicKey,
    peers,
  };
}

export function createRouterGatewayAgentRouter({
  gatewayId,
  sharedSecret,
  service,
  nonceRepository,
  now,
} = {}) {
  if (!service) throw new Error("A router gateway runtime service is required.");
  const router = express.Router();
  const authenticate = createRouterGatewayAuth({
    gatewayId,
    sharedSecret,
    nonceRepository,
    now: now ? () => now().getTime() : undefined,
  });
  const agentLimiter = rateLimit({
    windowMs: 60 * 1000,
    limit: 120,
    standardHeaders: "draft-8",
    legacyHeaders: false,
  });
  router.use(agentLimiter, authenticate);

  router.post("/agent/poll", async (request, response, next) => {
    try {
      if (!isRecord(request.body) || Object.keys(request.body).length !== 0) {
        throw new HttpError(400, "Invalid gateway poll request.");
      }
      response.json(await service.pollAgent({
        protocolVersion: request.gatewayProtocolVersion ?? 1,
      }));
    } catch (error) {
      next(error);
    }
  });

  router.post("/agent/jobs/:jobId/result", async (request, response, next) => {
    try {
      const body = request.body;
      if (
        !isRecord(body) ||
        Object.keys(body).some((key) => !["success", "errorCode"].includes(key))
      ) {
        throw new HttpError(400, "Invalid gateway job result.");
      }
      response.json(await service.completeJob({
        jobId: request.params.jobId,
        success: body.success,
        errorCode: body.errorCode,
      }));
    } catch (error) {
      next(error);
    }
  });

  router.post("/agent/management-requests/:requestId/result", async (request, response, next) => {
    try {
      const body = request.body;
      if (
        !isRecord(body) ||
        Object.keys(body).some((key) => !["success", "result", "errorCode"].includes(key)) ||
        Buffer.byteLength(JSON.stringify(body), "utf8") > 40 * 1024
      ) {
        throw new HttpError(400, "Invalid or oversized RouterOS management result.");
      }
      response.json(await service.completeManagementRead({
        requestId: request.params.requestId,
        success: body.success,
        result: body.result,
        errorCode: body.errorCode,
      }));
    } catch (error) {
      next(error);
    }
  });

  router.post("/agent/status", async (request, response, next) => {
    try {
      response.json(await service.recordAgentSnapshot(validateAgentSnapshot(request.body)));
    } catch (error) {
      next(error);
    }
  });

  router.post("/routers/:routerIdentity/heartbeat", (_request, _response, next) => {
    next(new HttpError(
      410,
      "Heartbeat claims cannot verify WireGuard connectivity. Use the authenticated gateway agent status endpoint.",
    ));
  });

  return router;
}
