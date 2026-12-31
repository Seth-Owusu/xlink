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
import { createRouterGatewayAuth } from "./routerGateway.js";

const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const publicKeyPattern = /^[A-Za-z0-9+/]{43}=$/;
const agentHeartbeatExpiryMs = 45_000;
const jobLeaseMs = 60_000;
const maximumJobsPerPoll = 5;
const maximumRevocationAttempts = 5;
const revocationRetryBaseMs = 5_000;
const revocationRetryMaxMs = 60_000;
const retryableRevocationErrors = new Set(["wg_command_failed", "verification_failed"]);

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
        { returnDocument: "after", runValidators: true },
      ));
    },
    async ensureJob(value) {
      try {
        return await jobQuery(jobModel.findOneAndUpdate(
          { jobId: value.jobId },
          { $setOnInsert: value },
          { upsert: true, returnDocument: "after", setDefaultsOnInsert: true, runValidators: true },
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
          { sort: { createdAt: 1 }, returnDocument: "after" },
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
          { returnDocument: "after", runValidators: true },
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
        { returnDocument: "after", runValidators: true },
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
        { returnDocument: "after", runValidators: true },
      ));
    },
    async recordAgentStatus({ gatewayId, interfaceName, gatewayPublicKey, lastSeenAt, peerCount, hostMetrics = null }) {
      const existing = await agentStatusModel.findOne({ gatewayId }).lean();
      const connectedAt = existing?.status === "online" &&
        lastSeenAt.getTime() - new Date(existing.lastSeenAt).getTime() <= agentHeartbeatExpiryMs
        ? existing.connectedAt
        : lastSeenAt;
      const updateSet = {
        interfaceName,
        gatewayPublicKey,
        status: "online",
        connectedAt,
        lastSeenAt,
        peerCount,
      };
      if (hostMetrics) {
        updateSet.hostMetrics = { ...hostMetrics, reportedAt: lastSeenAt };
      }
      return agentStatusModel.findOneAndUpdate(
        { gatewayId },
        { $set: updateSet },
        { upsert: true, returnDocument: "after", runValidators: true, setDefaultsOnInsert: true },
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
        { returnDocument: "after", runValidators: true },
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
  tunnelCidr,
  gatewayTunnelAddress,
  gatewayPublicKey,
  interfaceName,
  endpointAddress,
  endpointPort,
  handshakeTtlSeconds = 120,
  repository = createMongoRouterGatewayRuntimeRepository(),
  routerRepository = { findById: (id) => Router.findById(id).lean() },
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
      handshakeTtlSeconds,
    };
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

  async function pollAgent() {
    const [jobs, managedPeers, pendingRevocations, registrations] = await Promise.all([
      repository.claimJobs(gatewayId, now()),
      repository.listManagedPeers(gatewayId),
      typeof repository.listPendingRevocations === "function"
        ? repository.listPendingRevocations(gatewayId)
        : [],
      typeof repository.findActiveRegistrations === "function"
        ? repository.findActiveRegistrations(gatewayId)
        : [],
    ]);
    const peerDirectory = (registrations ?? [])
      .filter((record) => record && record.active === true && record.provisioningStatus === "provisioned")
      .map((record) => ({
        routerId: String(record.routerId),
        routerIdentity: record.routerIdentity,
        tunnelAddress: record.tunnelAddress,
        status: record.status ?? "offline",
      }));
    return {
      gatewayId,
      interfaceName,
      gatewayPublicKey,
      handshakeTtlSeconds,
      jobs,
      managedPeers,
      pendingRevocations,
      peerDirectory,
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
      ...(payload.hostMetrics ? { hostMetrics: payload.hostMetrics } : {}),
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
    getHandshakeTtlSeconds: () => handshakeTtlSeconds,
    getNow: () => now(),
    getInstallationConfiguration,
    pollAgent,
    completeJob,
    recordAgentSnapshot,
    readAgentStatus,
  };
}

function validateOptionalHostMetrics(value) {
  if (value === undefined || value === null) return null;
  if (!isRecord(value)) {
    throw new HttpError(400, "Invalid gateway host metrics.");
  }
  const allowed = new Set([
    "hostname",
    "osPlatform",
    "osRelease",
    "arch",
    "uptimeSeconds",
    "cpuCores",
    "loadAverage1m",
    "cpuUsagePercent",
    "memoryTotalBytes",
    "memoryUsedBytes",
    "memoryUsagePercent",
    "diskTotalBytes",
    "diskUsedBytes",
    "diskAvailableBytes",
    "diskUsagePercent",
    "listenPort",
    "interfaceAddress",
    "publicIp",
    "activePeers",
    "stalePeers",
  ]);
  if (Object.keys(value).some((key) => !allowed.has(key))) {
    throw new HttpError(400, "Gateway host metrics contain unsupported fields.");
  }
  const cleanStr = (v, max) => (typeof v === "string" && v.trim().length > 0 && v.trim().length <= max ? v.trim() : null);
  const cleanNum = (v, min = 0, max = Number.MAX_SAFE_INTEGER) =>
    typeof v === "number" && Number.isFinite(v) && v >= min && v <= max ? v : null;
  const publicIp = cleanStr(value.publicIp, 64);
  const interfaceAddress = cleanStr(value.interfaceAddress, 64);
  return {
    hostname: cleanStr(value.hostname, 128),
    osPlatform: cleanStr(value.osPlatform, 40),
    osRelease: cleanStr(value.osRelease, 80),
    arch: cleanStr(value.arch, 40),
    uptimeSeconds: cleanNum(value.uptimeSeconds, 0),
    cpuCores: cleanNum(value.cpuCores, 1, 512),
    loadAverage1m: cleanNum(value.loadAverage1m, 0, 10000),
    cpuUsagePercent: cleanNum(value.cpuUsagePercent, 0, 100),
    memoryTotalBytes: cleanNum(value.memoryTotalBytes, 0),
    memoryUsedBytes: cleanNum(value.memoryUsedBytes, 0),
    memoryUsagePercent: cleanNum(value.memoryUsagePercent, 0, 100),
    diskTotalBytes: cleanNum(value.diskTotalBytes, 0),
    diskUsedBytes: cleanNum(value.diskUsedBytes, 0),
    diskAvailableBytes: cleanNum(value.diskAvailableBytes, 0),
    diskUsagePercent: cleanNum(value.diskUsagePercent, 0, 100),
    listenPort: cleanNum(value.listenPort, 1, 65535),
    interfaceAddress: interfaceAddress && isIP(interfaceAddress.split("/")[0]) ? interfaceAddress : null,
    publicIp: publicIp && isIP(publicIp) ? publicIp : null,
    activePeers: cleanNum(value.activePeers, 0, 10000),
    stalePeers: cleanNum(value.stalePeers, 0, 10000),
  };
}

function validateAgentSnapshot(body) {
  if (
    !isRecord(body) ||
    Object.keys(body).some((key) =>
      !["interfaceName", "gatewayPublicKey", "peers", "hostMetrics"].includes(key)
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
  const hostMetrics = validateOptionalHostMetrics(body.hostMetrics);
  return {
    interfaceName: body.interfaceName,
    gatewayPublicKey: body.gatewayPublicKey,
    peers,
    ...(hostMetrics ? { hostMetrics } : {}),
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
      response.json(await service.pollAgent());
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
