import { createHash, randomBytes } from "node:crypto";
import express from "express";
import { rateLimit } from "express-rate-limit";
import { AdminUser } from "./models/AdminUser.js";
import { AuditLog } from "./models/AuditLog.js";
import { Router } from "./models/Router.js";
import { HttpError } from "./errors.js";
import {
  decryptOperationPayload,
  encryptOperationPayload,
} from "./durableRouterOperations.js";
import {
  createFreshXlinkRouterConfiguration,
  createRouterEnrollmentConfiguration,
  createRouterInstallationScript,
  formatRouterTlsActivationInstructions,
  validateRouterInstallationGatewaySettings,
} from "./routerInstallationScript.js";
import { deriveTunnelStatus } from "./routerConnectivity.js";

const defaultTokenTtlMs = 15 * 60 * 1000;
const minimumTokenTtlMs = 60 * 1000;
const maximumTokenTtlMs = 24 * 60 * 60 * 1000;
const maximumInstallationTokenTtlMs = 15 * 60 * 1000;
const defaultHandoffTtlMs = 60 * 60 * 1000;
const proxyHealthFreshnessMs = 90 * 1000;
const tokenPattern = /^[A-Za-z0-9_-]{43}$/;
const publicKeyPattern = /^[A-Za-z0-9+/]{43}=$/;

function isProxyHealthFresh(proxyHealth, currentTime, freshnessMs = proxyHealthFreshnessMs) {
  const timestamp = proxyHealth?.reportedAt ?? proxyHealth?.lastCheckedAt ?? null;
  if (!timestamp) return false;
  const parsed = Date.parse(timestamp);
  if (!Number.isFinite(parsed)) return false;
  return currentTime.getTime() - parsed <= freshnessMs;
}

export function createMongoRouterEnrollmentRepository({
  routerModel = Router,
} = {}) {
  const withPrivateFields = (query) => query
    .select(
      "+enrollmentTokenHash +devicePublicKey +enrollmentCreatedBy " +
      "+installationAuthorizationHash +installationAuthorizationCreatedBy " +
      "+verificationTokenHash +pendingApiCredentialHandoff.encryptedPayload",
    )
    .lean();

  return {
    findRouterById(id) {
      return withPrivateFields(routerModel.findById(id));
    },
    assignOwnerIfMissing({ routerId, ownerId }) {
      return withPrivateFields(routerModel.findOneAndUpdate(
        {
          _id: routerId,
          $or: [{ ownerId: null }, { ownerId: { $exists: false } }],
        },
        { $set: { ownerId } },
        { returnDocument: "after", runValidators: true },
      ));
    },
    issueToken({
      routerId,
      ownerId,
      actorId,
      tokenHash,
      createdAt,
      expiresAt,
      purpose,
      gatewayId,
      replacePending,
      allowRegistered,
    }) {
      const eligibleStates = [
        { registrationStatus: { $in: ["unregistered", null] } },
        { registrationStatus: "pending", enrollmentExpiresAt: { $lte: createdAt } },
        ...(replacePending
          ? [{ registrationStatus: "pending", enrollmentExpiresAt: { $gt: createdAt } }]
          : []),
        ...(allowRegistered
          ? [{ registrationStatus: "registered", devicePublicKey: { $exists: true } }]
          : []),
      ];
      const update = {
        $set: {
          registrationStatus: allowRegistered ? "registered" : "pending",
          enrollmentTokenHash: tokenHash,
          enrollmentCreatedAt: createdAt,
          enrollmentExpiresAt: expiresAt,
          enrollmentPurpose: purpose,
          enrollmentCreatedBy: actorId,
          enrollmentGatewayId: gatewayId ?? null,
        },
      };
      if (!allowRegistered) update.$unset = { registeredAt: 1, devicePublicKey: 1 };
      return withPrivateFields(routerModel.findOneAndUpdate(
        {
          _id: routerId,
          ownerId,
          enabled: true,
          $or: eligibleStates,
        },
        update,
        { returnDocument: "after", runValidators: true },
      ));
    },
    revokeToken({ routerId, ownerId, allowRegistered = false }) {
      const filter = {
        _id: routerId,
        ownerId,
        registrationStatus: allowRegistered
          ? { $in: ["pending", "registered", "unregistered"] }
          : { $in: ["pending", "unregistered"] },
        $or: [
          { enrollmentTokenHash: { $exists: true } },
          { installationAuthorizationHash: { $exists: true } },
        ],
      };
      const update = {
        $unset: {
          enrollmentTokenHash: 1,
          enrollmentExpiresAt: 1,
          enrollmentPurpose: 1,
          enrollmentCreatedBy: 1,
          enrollmentGatewayId: 1,
          installationAuthorizationHash: 1,
          installationAuthorizationExpiresAt: 1,
          installationAuthorizationCreatedBy: 1,
          installationAuthorizationGatewayId: 1,
        },
      };
      if (!allowRegistered) update.$set = { registrationStatus: "unregistered" };
      return withPrivateFields(routerModel.findOneAndUpdate(
        filter,
        update,
        { returnDocument: "after", runValidators: true },
      ));
    },
    findByEnrollmentTokenHash(tokenHash) {
      return withPrivateFields(routerModel.findOne({ enrollmentTokenHash: tokenHash }));
    },
    issueInstallationAuthorization({
      routerId,
      ownerId,
      tokenHash,
      expiresAt,
      actorId,
      gatewayId,
      registrationStatus,
      onboardingMode = "preserve-existing",
    }) {
      const enrollmentFieldsToClear = registrationStatus === "registered"
        ? { enrollmentTokenHash: 1, enrollmentExpiresAt: 1 }
        : {
            enrollmentTokenHash: 1,
            enrollmentExpiresAt: 1,
            enrollmentPurpose: 1,
            enrollmentCreatedBy: 1,
            enrollmentGatewayId: 1,
          };
      return withPrivateFields(routerModel.findOneAndUpdate(
        {
          _id: routerId,
          ownerId,
          enabled: true,
          vendor: "mikrotik",
          registrationStatus,
        },
        {
          $set: {
            installationAuthorizationHash: tokenHash,
            installationAuthorizationExpiresAt: expiresAt,
            installationAuthorizationCreatedBy: actorId,
            installationAuthorizationGatewayId: gatewayId,
            onboardingMode,
            ...(registrationStatus === "pending"
              ? { registrationStatus: "unregistered" }
              : {}),
          },
          $unset: enrollmentFieldsToClear,
        },
        { returnDocument: "after", runValidators: true },
      ));
    },
    issueVerificationToken({ routerId, tokenHash, expiresAt }) {
      return withPrivateFields(routerModel.findOneAndUpdate(
        { _id: routerId, enabled: true, vendor: "mikrotik" },
        {
          $set: {
            verificationTokenHash: tokenHash,
            verificationTokenExpiresAt: expiresAt,
          },
        },
        { returnDocument: "after", runValidators: true },
      ));
    },
    consumeVerificationToken({ routerId, tokenHash, verifiedAt, report }) {
      return withPrivateFields(routerModel.findOneAndUpdate(
        {
          _id: routerId,
          verificationTokenHash: tokenHash,
          verificationTokenExpiresAt: { $gt: verifiedAt },
          enabled: true,
          vendor: "mikrotik",
        },
        {
          $set: {
            bootstrapVerifiedAt: verifiedAt,
            bootstrapReport: report,
          },
          $unset: {
            verificationTokenHash: 1,
            verificationTokenExpiresAt: 1,
          },
        },
        { returnDocument: "after", runValidators: true },
      ));
    },
    storeApiCredentialHandoff({ routerId, handoff }) {
      return withPrivateFields(routerModel.findOneAndUpdate(
        { _id: routerId, enabled: true, vendor: "mikrotik" },
        { $set: { pendingApiCredentialHandoff: handoff } },
        { returnDocument: "after", runValidators: true },
      ));
    },
    consumeApiCredentialHandoff({ routerId, ownerId, nowDate }) {
      return withPrivateFields(routerModel.findOneAndUpdate(
        {
          _id: routerId,
          ownerId,
          enabled: true,
          vendor: "mikrotik",
          "pendingApiCredentialHandoff.handoffId": { $exists: true, $ne: null },
          "pendingApiCredentialHandoff.expiresAt": { $gt: nowDate },
        },
        { $unset: { pendingApiCredentialHandoff: 1 } },
        { new: false, runValidators: true },
      ));
    },
    clearExpiredApiCredentialHandoff({ routerId, nowDate }) {
      return routerModel.updateOne(
        {
          _id: routerId,
          "pendingApiCredentialHandoff.expiresAt": { $lte: nowDate },
        },
        { $unset: { pendingApiCredentialHandoff: 1 } },
      );
    },
    findByInstallationAuthorizationHash(tokenHash) {
      return withPrivateFields(
        routerModel.findOne({ installationAuthorizationHash: tokenHash }),
      );
    },
    revokeInstallationAuthorization({ routerId, ownerId, tokenHash }) {
      return withPrivateFields(routerModel.findOneAndUpdate(
        { _id: routerId, ownerId, installationAuthorizationHash: tokenHash },
        {
          $unset: {
            installationAuthorizationHash: 1,
            installationAuthorizationExpiresAt: 1,
            installationAuthorizationCreatedBy: 1,
            installationAuthorizationGatewayId: 1,
          },
        },
        { returnDocument: "after", runValidators: true },
      ));
    },
    redeem({ tokenHash, devicePublicKey, registeredAt }) {
      return withPrivateFields(routerModel.findOneAndUpdate(
        {
          enrollmentTokenHash: tokenHash,
          registrationStatus: "pending",
          enrollmentExpiresAt: { $gt: registeredAt },
          enabled: true,
          ownerId: { $exists: true, $ne: null },
        },
        {
          $set: {
            registrationStatus: "registered",
            registeredAt,
            devicePublicKey,
          },
        },
        { returnDocument: "after", runValidators: true },
      ));
    },
    findByDevicePublicKey(devicePublicKey) {
      return routerModel.findOne({ devicePublicKey }).select("_id").lean();
    },
    revokePendingForDisabledRouter(routerId) {
      return Promise.all([
        routerModel.updateOne(
          { _id: routerId, registrationStatus: "pending" },
          {
            $set: { registrationStatus: "unregistered" },
            $unset: {
              enrollmentTokenHash: 1,
              enrollmentExpiresAt: 1,
              enrollmentPurpose: 1,
              enrollmentCreatedBy: 1,
              enrollmentGatewayId: 1,
            },
          },
        ),
        routerModel.updateOne(
          { _id: routerId },
          {
            $unset: {
              installationAuthorizationHash: 1,
              installationAuthorizationExpiresAt: 1,
              installationAuthorizationCreatedBy: 1,
              installationAuthorizationGatewayId: 1,
              verificationTokenHash: 1,
              verificationTokenExpiresAt: 1,
              pendingApiCredentialHandoff: 1,
            },
          },
        ),
      ]);
    },
  };
}

export function createRouterEnrollmentService({
  repository = createMongoRouterEnrollmentRepository(),
  userRepository,
  auditRepository = { create: (entry) => AuditLog.create(entry) },
  tokenTtlMs = defaultTokenTtlMs,
  handoffTtlMs = defaultHandoffTtlMs,
  routerGatewayService,
  proxyHealthStore = null,
  credentialEncryptionKey = null,
  installationApiUrl,
  now = () => new Date(),
  generateToken = () => randomBytes(32).toString("base64url"),
} = {}) {
  if (!Number.isSafeInteger(tokenTtlMs) || tokenTtlMs < minimumTokenTtlMs || tokenTtlMs > maximumTokenTtlMs) {
    throw new Error("Router enrollment token lifetime must be between one minute and 24 hours.");
  }

  async function getBusinessOwnerId(actor) {
    if (!actor?.id) throw new HttpError(401, "Sign in is required.");
    if (userRepository && !userRepository.findBusinessOwner && actor.role === "owner") {
      return String(actor.id);
    }

    const owner = userRepository?.findBusinessOwner
      ? await userRepository.findBusinessOwner()
      : await AdminUser.findOne({
          role: "owner",
          active: true,
          "audit.createdBy": null,
        }).select("_id").lean();
    if (!owner) throw new HttpError(503, "The business owner account is unavailable.");
    return String(owner._id ?? owner.id);
  }

  async function findOwnedRouter(routerId, actor, { adoptLegacy = false } = {}) {
    if (typeof routerId !== "string" || !/^[a-f\d]{24}$/i.test(routerId)) {
      throw new HttpError(400, "Invalid router identifier.");
    }

    const ownerId = await getBusinessOwnerId(actor);
    let routerRecord = await repository.findRouterById(routerId);
    if (!routerRecord) throw new HttpError(404, "Router not found.");

    if (routerRecord.ownerId == null && adoptLegacy) {
      routerRecord = await repository.assignOwnerIfMissing({ routerId, ownerId }) ??
        await repository.findRouterById(routerId);
    }

    if (
      routerRecord.ownerId != null
        ? String(routerRecord.ownerId) !== ownerId
        : actor.role !== "owner"
    ) {
      throw new HttpError(404, "Router not found.");
    }

    return { routerRecord, ownerId };
  }

  async function audit(entry) {
    await auditRepository.create(entry);
  }

  async function createEnrollment({
    routerId,
    actor,
    ipAddress,
    purpose = "device",
    gatewayId,
    replacePending = false,
    allowRegistered = false,
    ttlMs = tokenTtlMs,
  }) {
    if (!["device", "routeros-installation"].includes(purpose)) {
      throw new HttpError(400, "Invalid router enrollment purpose.");
    }
    if (!Number.isSafeInteger(ttlMs) || ttlMs < minimumTokenTtlMs || ttlMs > maximumTokenTtlMs) {
      throw new HttpError(400, "Router enrollment token lifetime is invalid.");
    }
    const { routerRecord, ownerId } = await findOwnedRouter(routerId, actor, { adoptLegacy: true });
    if (!routerRecord.enabled) throw new HttpError(409, "Disabled routers cannot be enrolled.");
    if (routerRecord.registrationStatus === "registered" && !allowRegistered) {
      throw new HttpError(409, "This router is already registered.");
    }
    if (
      !replacePending &&
      routerRecord.registrationStatus === "pending" &&
      routerRecord.enrollmentExpiresAt &&
      new Date(routerRecord.enrollmentExpiresAt) > now()
    ) {
      throw new HttpError(409, "An enrollment request is already active. Revoke it before creating another.");
    }

    const token = generateToken();
    if (!tokenPattern.test(token)) {
      throw new Error("Enrollment token generator returned an invalid token.");
    }
    const tokenHash = createHash("sha256").update(token).digest("hex");
    const createdAt = now();
    const expiresAt = new Date(createdAt.getTime() + ttlMs);
    let updatedRouter;
    try {
      updatedRouter = await repository.issueToken({
        routerId,
        ownerId,
        actorId: actor.id,
        tokenHash,
        createdAt,
        expiresAt,
        purpose,
        gatewayId,
        replacePending,
        allowRegistered,
      });
    } catch (error) {
      if (error?.code === 11000) throw new HttpError(409, "An enrollment request could not be created.");
      throw error;
    }
    if (!updatedRouter) {
      throw new HttpError(409, "The router registration state changed. Refresh and try again.");
    }

    try {
      await audit({
        actorId: actor.id,
        action: purpose === "routeros-installation"
          ? "router.installation-script.create"
          : "router.enrollment.create",
        resourceType: "router",
        resourceId: routerId,
        ipAddress,
        metadata: { expiresAt, purpose },
      });
    } catch (error) {
      await repository.revokeToken({ routerId, ownerId, allowRegistered });
      throw error;
    }

    return {
      enrollment: {
        routerId,
        status: "pending",
        createdAt,
        expiresAt,
        token,
      },
    };
  }

  function enrollmentStatus(routerRecord, at = now()) {
    if (
      routerRecord.registrationStatus === "unregistered" &&
      routerRecord.installationAuthorizationExpiresAt
    ) {
      return new Date(routerRecord.installationAuthorizationExpiresAt) > at
        ? "pending"
        : "expired";
    }
    if (
      routerRecord.registrationStatus === "pending" &&
      routerRecord.enrollmentExpiresAt &&
      new Date(routerRecord.enrollmentExpiresAt) <= at
    ) {
      return "expired";
    }
    return routerRecord.registrationStatus ?? "unregistered";
  }

  function publicRegistration(routerRecord, idempotent = false) {
    return {
      routerId: String(routerRecord._id ?? routerRecord.id),
      registrationStatus: "registered",
      registeredAt: routerRecord.registeredAt,
      ...(idempotent ? { idempotent: true } : {}),
    };
  }

  async function completeRegistration(routerRecord, devicePublicKey, ipAddress, idempotent) {
    const result = publicRegistration(routerRecord, idempotent);
    if (routerRecord.enrollmentPurpose !== "routeros-installation") return result;
    if (!routerGatewayService) {
      throw new HttpError(503, "WireGuard gateway registration is not enabled.");
    }

    const gatewaySettings = validateRouterInstallationGatewaySettings(
      await routerGatewayService.getInstallationConfiguration(),
    );
    if (routerRecord.enrollmentGatewayId !== gatewaySettings.gatewayId) {
      throw new HttpError(409, "This installation authorization belongs to a different gateway.");
    }
    const routerId = String(routerRecord._id ?? routerRecord.id);
    const existing = (await routerGatewayService.getRouterRegistration(routerId)).registration;
    if (
      existing &&
      (
        existing.active !== true ||
        existing.status === "revoked" ||
        ["revocation_pending", "revocation_failed", "revoked"].includes(existing.provisioningStatus)
      )
    ) {
      throw new HttpError(409, "This router registration has been revoked and cannot be restored with its previous installation authorization.");
    }

    const actor = {
      id: String(routerRecord.enrollmentCreatedBy ?? routerRecord.ownerId),
      role: "administrator",
    };
    await routerGatewayService.registerRouter({
      routerId,
      wireGuardPublicKey: devicePublicKey,
      actor,
      ipAddress,
    });
    const provisioned = await routerGatewayService.requestProvisioning({
      routerId,
      actor,
      ipAddress,
    });
    const registration = provisioned.registration;
    if (!registration?.active || registration.status === "revoked") {
      throw new HttpError(409, "The router WireGuard registration is not active.");
    }

    return {
      ...result,
      gateway: {
        gatewayId: gatewaySettings.gatewayId,
        tunnelCidr: gatewaySettings.tunnelCidr,
        tunnelAddress: registration.tunnelAddress,
        publicKey: gatewaySettings.publicKey,
        gatewayTunnelAddress: gatewaySettings.gatewayTunnelAddress,
        endpointAddress: gatewaySettings.endpointAddress,
        endpointPort: gatewaySettings.endpointPort,
        provisioningStatus: registration.provisioningStatus,
        status: registration.status,
      },
    };
  }

  return {
    getBusinessOwnerId,

    createEnrollment,

    async createInstallationScript({ routerId, actor, ipAddress, mode = "preserve-existing" }) {
      if (!["preserve-existing", "fresh-xlink"].includes(mode)) {
        throw new HttpError(400, "Invalid router onboarding mode.");
      }
      const { routerRecord } = await findOwnedRouter(routerId, actor, { adoptLegacy: true });
      if (!routerRecord.enabled) throw new HttpError(409, "Disabled routers cannot use router installation.");
      if (routerRecord.vendor !== "mikrotik") {
        throw new HttpError(409, "Router installation scripts are available for enabled MikroTik profiles only.");
      }
      if (!routerGatewayService) {
        throw new HttpError(503, "WireGuard gateway registration is not enabled.");
      }
      if (mode === "fresh-xlink") {
        if (typeof credentialEncryptionKey !== "string" || credentialEncryptionKey.length < 32) {
          throw new HttpError(
            503,
            "ACCESS_CREDENTIAL_ENCRYPTION_KEY (32+ characters) must be configured before generating a fresh-xlink onboarding script.",
          );
        }
        if (typeof repository.storeApiCredentialHandoff !== "function") {
          throw new HttpError(
            503,
            "One-time API credential handoff storage is unavailable; refusing to generate a fresh-xlink onboarding script.",
          );
        }
      }
      const readiness = await routerGatewayService.getProvisioningStatus();
      if (readiness.status !== "available") {
        throw new HttpError(503, "The authenticated WireGuard gateway agent is unavailable.");
      }
      const gatewaySettings = validateRouterInstallationGatewaySettings(
        await routerGatewayService.getInstallationConfiguration(),
      );
      const allowRegistered = routerRecord.registrationStatus === "registered";
      if (allowRegistered) {
        if (routerRecord.enrollmentPurpose !== "routeros-installation") {
          throw new HttpError(409, "This router was enrolled outside the RouterOS installation flow.");
        }
        const existing = (await routerGatewayService.getRouterRegistration(routerId)).registration;
        if (
          existing &&
          (
            !existing.active ||
            existing.status === "revoked" ||
            ["revocation_pending", "revocation_failed", "revoked"].includes(existing.provisioningStatus)
          )
        ) {
          throw new HttpError(409, "A revoked WireGuard registration cannot be restored with an installation script.");
        }
      }
      createRouterInstallationScript({
        apiUrl: installationApiUrl,
        routerId,
        authorization: "A".repeat(43),
        temporaryFileName: "xlink-install-0123456789abcdef.rsc",
      });

      const authorization = generateToken();
      if (!tokenPattern.test(authorization)) {
        throw new Error("Installation authorization generator returned an invalid token.");
      }
      const authorizationHash = createHash("sha256").update(authorization).digest("hex");
      const expiresAt = new Date(now().getTime() + maximumInstallationTokenTtlMs);
      const authorizedRouter = await repository.issueInstallationAuthorization({
        routerId,
        ownerId: routerRecord.ownerId ?? (await getBusinessOwnerId(actor)),
        tokenHash: authorizationHash,
        expiresAt,
        actorId: actor.id,
        gatewayId: gatewaySettings.gatewayId,
        registrationStatus: routerRecord.registrationStatus ?? "unregistered",
        onboardingMode: mode,
      });
      if (!authorizedRouter) {
        throw new HttpError(409, "The router installation state changed. Refresh and try again.");
      }
      try {
        await audit({
          actorId: actor.id,
          action: "router.installation-script.create",
          resourceType: "router",
          resourceId: routerId,
          ipAddress,
          metadata: { expiresAt, purpose: "routeros-installation", mode },
        });
      } catch (error) {
        await repository.revokeInstallationAuthorization({
          routerId,
          ownerId: authorizedRouter.ownerId,
          tokenHash: authorizationHash,
        });
        throw error;
      }
      return {
        script: createRouterInstallationScript({
          apiUrl: installationApiUrl,
          routerId,
          authorization,
          temporaryFileName: `xlink-install-${randomBytes(8).toString("hex")}.rsc`,
        }),
        expiresAt,
        gatewayId: gatewaySettings.gatewayId,
        mode,
      };
    },

    async createInstallationConfiguration({ routerId, authorization, ipAddress }) {
      if (
        typeof authorization !== "string" ||
        !tokenPattern.test(authorization) ||
        typeof routerId !== "string" ||
        !/^[a-f\d]{24}$/i.test(routerId)
      ) {
        throw new HttpError(401, "Installation authorization is invalid or expired.");
      }
      const tokenHash = createHash("sha256").update(authorization).digest("hex");
      const routerRecord = await repository.findByInstallationAuthorizationHash(tokenHash);
      const routerRecordId = String(routerRecord?._id ?? routerRecord?.id ?? "");
      if (
        !routerRecord ||
        routerRecordId.toLowerCase() !== routerId.toLowerCase() ||
        !routerRecord.enabled ||
        routerRecord.vendor !== "mikrotik" ||
        !routerRecord.installationAuthorizationExpiresAt ||
        new Date(routerRecord.installationAuthorizationExpiresAt) <= now()
      ) {
        throw new HttpError(401, "Installation authorization is invalid or expired.");
      }
      if (
        routerRecord.registrationStatus === "registered" &&
        routerRecord.enrollmentPurpose !== "routeros-installation"
      ) {
        throw new HttpError(409, "This router was enrolled outside the RouterOS installation flow.");
      }
      if (!routerGatewayService) {
        throw new HttpError(503, "WireGuard gateway registration is not enabled.");
      }
      const gatewaySettings = validateRouterInstallationGatewaySettings(
        await routerGatewayService.getInstallationConfiguration(),
      );
      if (routerRecord.installationAuthorizationGatewayId !== gatewaySettings.gatewayId) {
        throw new HttpError(409, "The gateway changed after this installation command was generated. Generate a fresh command.");
      }
      const actorId = String(
        routerRecord.installationAuthorizationCreatedBy ?? routerRecord.ownerId ?? "",
      );
      if (!actorId) throw new HttpError(401, "Installation authorization is invalid or expired.");
      const { enrollment } = await createEnrollment({
        routerId: routerRecordId,
        actor: { id: actorId, role: "administrator" },
        ipAddress,
        purpose: "routeros-installation",
        gatewayId: gatewaySettings.gatewayId,
        replacePending: true,
        allowRegistered: routerRecord.registrationStatus === "registered",
        ttlMs: Math.min(tokenTtlMs, maximumInstallationTokenTtlMs),
      });
      if (routerRecord.onboardingMode === "fresh-xlink") {
        if (typeof credentialEncryptionKey !== "string" || credentialEncryptionKey.length < 32) {
          throw new HttpError(
            503,
            "ACCESS_CREDENTIAL_ENCRYPTION_KEY (32+ characters) must be configured before issuing fresh-xlink router credentials.",
          );
        }
        if (typeof repository.storeApiCredentialHandoff !== "function") {
          throw new HttpError(
            503,
            "One-time API credential handoff storage is unavailable; refusing to issue fresh-xlink router credentials.",
          );
        }
        const verificationToken = generateToken();
        if (!tokenPattern.test(verificationToken)) {
          throw new Error("Verification token generator returned an invalid token.");
        }
        const verificationTokenHash = createHash("sha256").update(verificationToken).digest("hex");
        const verifyExpiresAt = new Date(now().getTime() + maximumInstallationTokenTtlMs);
        const handoffExpiresAt = new Date(now().getTime() + handoffTtlMs);
        if (typeof repository.issueVerificationToken === "function") {
          await repository.issueVerificationToken({
            routerId: routerRecordId,
            tokenHash: verificationTokenHash,
            expiresAt: verifyExpiresAt,
          });
        }
        // Generated once per download; NEVER persisted in plaintext in MongoDB or logged.
        const ephemeralApiPassword = randomBytes(18).toString("base64url");
        const handoffId = `handoff-${randomBytes(8).toString("hex")}`;
        const encryptedPayload = encryptOperationPayload(
          { username: "xlink-api", password: ephemeralApiPassword, port: 8443 },
          credentialEncryptionKey,
          {
            siteId: "credential-handoff",
            routerId: routerRecordId,
            commandId: handoffId,
            operation: "credentialHandoff",
          },
        );
        let savedHandoff;
        try {
          savedHandoff = await repository.storeApiCredentialHandoff({
            routerId: routerRecordId,
            handoff: {
              handoffId,
              apiUsername: "xlink-api",
              apiPort: 8443,
              expiresAt: handoffExpiresAt,
              encryptedPayload,
            },
          });
        } catch {
          throw new HttpError(
            503,
            "Unable to store one-time API credentials securely. Refusing to return the installation script.",
          );
        }
        if (!savedHandoff) {
          throw new HttpError(
            409,
            "Unable to store one-time API credentials because the router state changed. Refresh and try again.",
          );
        }
        return createFreshXlinkRouterConfiguration({
          apiUrl: installationApiUrl,
          routerId: routerRecordId,
          token: enrollment.token,
          verificationToken,
          gatewaySettings,
          apiPassword: ephemeralApiPassword,
          setupProfile: routerRecord.setupProfile ?? null,
        });
      }
      return createRouterEnrollmentConfiguration({
        apiUrl: installationApiUrl,
        routerId: routerRecordId,
        token: enrollment.token,
        gatewaySettings,
      });
    },

    async getEnrollmentStatus({ routerId, actor }) {
      const { routerRecord } = await findOwnedRouter(routerId, actor);
      return {
        enrollment: {
          routerId: String(routerRecord._id ?? routerRecord.id),
          status: enrollmentStatus(routerRecord),
          createdAt: routerRecord.enrollmentCreatedAt ?? null,
          expiresAt: routerRecord.enrollmentExpiresAt ?? null,
          registeredAt: routerRecord.registeredAt ?? null,
        },
      };
    },

    async revokeEnrollment({ routerId, actor, ipAddress }) {
      const { ownerId } = await findOwnedRouter(routerId, actor, { adoptLegacy: true });
      const updatedRouter = await repository.revokeToken({ routerId, ownerId });
      if (!updatedRouter) throw new HttpError(409, "There is no pending enrollment request to revoke.");
      await audit({
        actorId: actor.id,
        action: "router.enrollment.revoke",
        resourceType: "router",
        resourceId: routerId,
        ipAddress,
      });
      return {
        enrollment: {
          routerId,
          status: "unregistered",
          createdAt: updatedRouter.enrollmentCreatedAt ?? null,
          expiresAt: null,
          registeredAt: null,
        },
      };
    },

    async redeem({ token, devicePublicKey, ipAddress }) {
      if (typeof token !== "string" || !tokenPattern.test(token)) {
        throw new HttpError(401, "Enrollment token is invalid or expired.");
      }
      if (
        typeof devicePublicKey !== "string" ||
        !publicKeyPattern.test(devicePublicKey) ||
        Buffer.from(devicePublicKey, "base64").toString("base64") !== devicePublicKey
      ) {
        throw new HttpError(400, "Provide a valid 32-byte device public key.");
      }

      const tokenHash = createHash("sha256").update(token).digest("hex");
      const registeredAt = now();
      const existing = await repository.findByEnrollmentTokenHash(tokenHash);
      if (!existing || existing.ownerId == null) {
        throw new HttpError(401, "Enrollment token is invalid or expired.");
      }
      if (
        !existing.enrollmentExpiresAt ||
        new Date(existing.enrollmentExpiresAt) <= registeredAt ||
        !existing.enabled
      ) {
        throw new HttpError(401, "Enrollment token is invalid or expired.");
      }
      if (existing.registrationStatus === "registered") {
        if (existing.devicePublicKey === devicePublicKey) {
          return completeRegistration(existing, devicePublicKey, ipAddress, true);
        }
        throw new HttpError(409, "This enrollment token has already been used.");
      }
      if (
        existing.registrationStatus !== "pending" ||
        !existing.enrollmentExpiresAt ||
        new Date(existing.enrollmentExpiresAt) <= registeredAt
      ) {
        throw new HttpError(401, "Enrollment token is invalid or expired.");
      }
      if (!existing.enabled) throw new HttpError(401, "Enrollment token is invalid or expired.");

      let claimed;
      try {
        claimed = await repository.redeem({ tokenHash, devicePublicKey, registeredAt });
      } catch (error) {
        if (error?.code === 11000) throw new HttpError(409, "This device identity is already registered.");
        throw error;
      }
      if (!claimed) {
        const latest = await repository.findByEnrollmentTokenHash(tokenHash);
        if (
          latest?.registrationStatus === "registered" &&
          latest.devicePublicKey === devicePublicKey
        ) {
          return completeRegistration(latest, devicePublicKey, ipAddress, true);
        }
        if (await repository.findByDevicePublicKey(devicePublicKey)) {
          throw new HttpError(409, "This device identity is already registered.");
        }
        throw new HttpError(409, "This enrollment token has already been used or expired.");
      }

      const identityFingerprint = createHash("sha256")
        .update(devicePublicKey)
        .digest("hex")
        .slice(0, 16);
      await audit({
        actorId: String(claimed.ownerId),
        action: "router.enrollment.redeem",
        resourceType: "router",
        resourceId: String(claimed._id ?? claimed.id),
        ipAddress,
        metadata: { source: "router-enrollment-token", identityFingerprint },
      });
      return completeRegistration(claimed, devicePublicKey, ipAddress, false);
    },

    async verifyBootstrap({
      routerId,
      token,
      boardName,
      architecture,
      routerOsVersion,
      tunnelAddress,
      apiPort,
      apiServiceEnabled,
      tlsCertificatePresent,
      firewallRuleInstalled,
      ipAddress,
    }) {
      if (
        typeof routerId !== "string" ||
        !/^[a-f\d]{24}$/i.test(routerId) ||
        typeof token !== "string" ||
        !tokenPattern.test(token)
      ) {
        throw new HttpError(401, "Verification token is invalid or expired.");
      }
      if (typeof repository.consumeVerificationToken !== "function") {
        throw new HttpError(503, "Bootstrap verification is not configured.");
      }
      const tokenHash = createHash("sha256").update(token).digest("hex");
      const verifiedAt = now();
      const report = {
        boardName: typeof boardName === "string" ? boardName.trim().slice(0, 100) : "",
        architecture: typeof architecture === "string" ? architecture.trim().slice(0, 60) : "",
        routerOsVersion: typeof routerOsVersion === "string" ? routerOsVersion.trim().slice(0, 80) : "",
        tunnelAddress: typeof tunnelAddress === "string" ? tunnelAddress.trim().slice(0, 64) : "",
        apiPort: Number.isSafeInteger(apiPort) && apiPort >= 1 && apiPort <= 65535 ? apiPort : 8443,
        apiServiceEnabled: Boolean(apiServiceEnabled),
        tlsCertificatePresent: Boolean(tlsCertificatePresent),
        firewallRuleInstalled: Boolean(firewallRuleInstalled),
      };
      const updated = await repository.consumeVerificationToken({
        routerId,
        tokenHash,
        verifiedAt,
        report,
      });
      if (!updated) {
        throw new HttpError(401, "Verification token is invalid, expired, or already used.");
      }
      await audit({
        actorId: String(updated.ownerId ?? updated._id ?? routerId),
        action: "router.bootstrap.verify",
        resourceType: "router",
        resourceId: String(updated._id ?? updated.id),
        ipAddress,
        metadata: {
          boardName: report.boardName,
          routerOsVersion: report.routerOsVersion,
          apiPort: report.apiPort,
          apiServiceEnabled: report.apiServiceEnabled,
          tlsCertificatePresent: report.tlsCertificatePresent,
          firewallRuleInstalled: report.firewallRuleInstalled,
        },
      });
      return {
        ok: true,
        routerId: String(updated._id ?? updated.id),
        bootstrapVerifiedAt: verifiedAt.toISOString(),
        manageable: false,
        statusNote: "Bootstrap self-report accepted. Router stays unverified until WireGuard handshake AND VPS management proxy REST authentication succeed.",
      };
    },

    async claimApiCredentialHandoff({ routerId, actor, ipAddress }) {
      const { routerRecord, ownerId } = await findOwnedRouter(routerId, actor);
      if (
        typeof credentialEncryptionKey !== "string" ||
        credentialEncryptionKey.length < 32
      ) {
        throw new HttpError(503, "ACCESS_CREDENTIAL_ENCRYPTION_KEY must be configured (32+ chars) for one-time credential handoff.");
      }
      if (typeof repository.consumeApiCredentialHandoff !== "function") {
        throw new HttpError(503, "Credential handoff is not configured.");
      }
      const normalizedRouterId = String(routerRecord._id ?? routerRecord.id);
      const consumed = await repository.consumeApiCredentialHandoff({
        routerId: normalizedRouterId,
        ownerId,
        nowDate: now(),
      });
      const handoff = consumed?.pendingApiCredentialHandoff;
      if (!handoff?.handoffId || !handoff?.encryptedPayload) {
        throw new HttpError(404, "No active one-time API credential handoff is available. Regenerate the fresh-xlink installation command to issue a new one.");
      }
      let decrypted;
      try {
        decrypted = decryptOperationPayload(
          handoff.encryptedPayload,
          credentialEncryptionKey,
          {
            siteId: "credential-handoff",
            routerId: normalizedRouterId,
            commandId: handoff.handoffId,
            operation: "credentialHandoff",
          },
        );
        if (
          typeof decrypted?.username !== "string" ||
          !decrypted.username ||
          typeof decrypted?.password !== "string" ||
          !decrypted.password
        ) {
          throw new Error("Invalid decrypted credential payload.");
        }
      } catch {
        await audit({
          actorId: actor.id,
          action: "router.api-credential-handoff.claim-failed",
          resourceType: "router",
          resourceId: normalizedRouterId,
          ipAddress,
          metadata: { handoffId: handoff.handoffId, errorCode: "payload_decryption_failed" },
        }).catch(() => {});
        const error = new HttpError(
          500,
          "Stored one-time API credentials could not be decrypted. Verify ACCESS_CREDENTIAL_ENCRYPTION_KEY and regenerate the fresh-xlink installation command.",
        );
        error.errorCode = "payload_decryption_failed";
        throw error;
      }
      await audit({
        actorId: actor.id,
        action: "router.api-credential-handoff.claim",
        resourceType: "router",
        resourceId: normalizedRouterId,
        ipAddress,
        metadata: { handoffId: handoff.handoffId, apiUsername: handoff.apiUsername ?? "xlink-api" },
      });
      return {
        routerId: normalizedRouterId,
        username: decrypted.username,
        password: decrypted.password,
        port: Number.isSafeInteger(decrypted.port) ? decrypted.port : 8443,
        credentialsFilePath: "/var/lib/xlink-proxy/router-credentials.json",
        requiredMode: "0600",
        oneTimeConsumed: true,
      };
    },

    async getOnboardingStatus({ routerId, actor }) {
      const { routerRecord } = await findOwnedRouter(routerId, actor);
      const normalizedRouterId = String(routerRecord._id ?? routerRecord.id);
      const gatewayReadiness = routerGatewayService
        ? await routerGatewayService.getProvisioningStatus()
        : { status: "unavailable", reason: "WireGuard gateway service is not enabled.", lastAgentHeartbeatAt: null };
      const gatewayRegistration = routerGatewayService
        ? (await routerGatewayService.getRouterRegistration(normalizedRouterId)).registration
        : null;
      const gatewaySettings = routerGatewayService?.getInstallationConfiguration
        ? await routerGatewayService.getInstallationConfiguration().catch(() => null)
        : null;
      const proxyHealth = proxyHealthStore?.getRouterHealth
        ? await proxyHealthStore.getRouterHealth(normalizedRouterId)
        : null;
      const proxyStatus = proxyHealthStore?.getProxyStatus
        ? await proxyHealthStore.getProxyStatus()
        : { online: false, lastPollAt: null };
      const enrollState = enrollmentStatus(routerRecord);
      const currentTime = now();
      const tunnelStatus = deriveTunnelStatus(gatewayRegistration, {
        now: currentTime,
        handshakeTtlSeconds: gatewayReadiness?.handshakeTtlSeconds ?? 120,
      });
      const tunnelConnected = tunnelStatus === "connected";
      const proxyHealthFresh = isProxyHealthFresh(proxyHealth, currentTime);
      const proxyAuthenticated =
        Boolean(proxyStatus.online) &&
        proxyHealthFresh &&
        proxyHealth?.managementConnectionStatus === "connected" &&
        proxyHealth?.routerOsStatus === "authenticated";
      const handoff = routerRecord.pendingApiCredentialHandoff;
      const handoffExpired = Boolean(
        handoff?.handoffId &&
        handoff?.expiresAt &&
        new Date(handoff.expiresAt) <= currentTime,
      );
      if (handoffExpired && typeof repository.clearExpiredApiCredentialHandoff === "function") {
        await repository.clearExpiredApiCredentialHandoff({
          routerId: normalizedRouterId,
          nowDate: currentTime,
        }).catch(() => {});
      }
      const handoffAvailable = Boolean(
        handoff?.handoffId &&
        handoff?.expiresAt &&
        new Date(handoff.expiresAt) > currentTime,
      );
      const assignedTunnelAddress =
        gatewayRegistration?.tunnelAddress ??
        routerRecord.bootstrapReport?.tunnelAddress ??
        null;
      const tlsPending =
        routerRecord.onboardingMode === "fresh-xlink" &&
        Boolean(assignedTunnelAddress) &&
        !proxyAuthenticated &&
        (routerRecord.bootstrapReport?.apiServiceEnabled !== true ||
          proxyHealth?.routerOsStatus === "certificate_error");
      const tlsActivation = tlsPending
        ? formatRouterTlsActivationInstructions({
            routerId: normalizedRouterId,
            tunnelAddress: assignedTunnelAddress,
            gatewayTunnelAddress: gatewaySettings?.gatewayTunnelAddress ?? "10.89.0.1",
            apiPort: routerRecord.bootstrapReport?.apiPort ?? 8443,
          })
        : null;

      const missingPrerequisites = [];
      if (!routerRecord.enabled || routerRecord.vendor !== "mikrotik") {
        missingPrerequisites.push("Enable a MikroTik router profile.");
      }
      if (gatewayReadiness.status !== "available") {
        missingPrerequisites.push("Start the VPS WireGuard gateway agent and confirm a fresh authenticated heartbeat.");
      }
      if (!installationApiUrl) {
        missingPrerequisites.push("Configure PUBLIC_API_URL with an HTTPS origin.");
      }
      if (enrollState !== "registered") {
        missingPrerequisites.push("Run the generated onboarding script on the MikroTik router to redeem enrollment.");
      }
      if (routerRecord.onboardingMode === "fresh-xlink" && !routerRecord.bootstrapVerifiedAt) {
        missingPrerequisites.push("Confirm RouterOS bootstrap self-verification callback (Stage 6).");
      }
      if (!tunnelConnected) {
        missingPrerequisites.push("Establish a fresh WireGuard handshake from the router to the VPS gateway.");
      }
      if (handoffAvailable) {
        missingPrerequisites.push("Claim the one-time API credentials and save them in /var/lib/xlink-proxy/router-credentials.json (0600) on the VPS.");
      }
      if (tlsActivation) {
        missingPrerequisites.push(`Import the internal-CA leaf certificate (SAN IP:${assignedTunnelAddress}) as xlink-router-tls and enable www-ssl:${tlsActivation.apiPort}.`);
      }
      if (!proxyStatus.online) {
        missingPrerequisites.push("Install and start the VPS management proxy daemon with ROUTER_GATEWAY_PROXY_SHARED_SECRET.");
      }
      if (proxyStatus.online && !proxyAuthenticated) {
        missingPrerequisites.push("Import the internal-CA leaf cert on RouterOS www-ssl:8443 and save API credentials in the VPS 0600 store.");
      }

      let overallState = "ready_for_script";
      if (!routerRecord.enabled) overallState = "disabled";
      else if (gatewayRegistration?.status === "revoked") overallState = "revoked";
      else if (proxyAuthenticated && tunnelConnected) overallState = "manageable";
      else if (tunnelConnected && !proxyStatus.online) overallState = "awaiting_management_proxy";
      else if (tunnelConnected && !proxyAuthenticated) overallState = "awaiting_router_auth";
      else if (enrollState === "registered") overallState = "awaiting_handshake";
      else if (gatewayReadiness.status !== "available") overallState = "awaiting_gateway_agent";
      else if (enrollState === "pending") overallState = "awaiting_router_install";

      const isConnectedAndVerified = Boolean(
        proxyAuthenticated && tunnelConnected && routerRecord.enabled,
      );
      const authError =
        proxyHealth?.routerOsStatus === "certificate_error" ||
        proxyHealth?.routerOsStatus === "authentication_failed" ||
        gatewayRegistration?.provisioningStatus === "failed";
      let connectionSummary;
      if (!routerRecord.enabled) {
        connectionSummary = {
          stage: "needs_attention",
          headline: "Router is turned off",
          message: "Enable this router profile before connecting it to XLINK.",
          connected: false,
          connectedSince: null,
          canRetry: false,
        };
      } else if (gatewayRegistration?.status === "revoked") {
        connectionSummary = {
          stage: "needs_attention",
          headline: "Connection needs attention",
          message: "This router was previously disconnected. Add a new router profile to reconnect it.",
          connected: false,
          connectedSince: null,
          canRetry: false,
        };
      } else if (isConnectedAndVerified) {
        connectionSummary = {
          stage: "connected",
          headline: "Your router is connected and ready!",
          message: "Customers can now buy packages, redeem vouchers, and access Wi-Fi through this router.",
          connected: true,
          connectedSince:
            gatewayRegistration?.connectedAt ??
            routerRecord.routerAuthenticatedAt ??
            proxyHealth?.reportedAt ??
            null,
          canRetry: false,
        };
      } else if (authError) {
        connectionSummary = {
          stage: "needs_attention",
          headline: "Connection needs attention",
          message: "We could not finish securing this router automatically. Check that it has internet and try again.",
          connected: false,
          connectedSince: null,
          canRetry: true,
        };
      } else if (tunnelConnected) {
        connectionSummary = {
          stage: "finishing_setup",
          headline: "Finishing setup",
          message: "Your router reached XLINK securely. We are confirming your hotspot controls automatically.",
          connected: false,
          connectedSince: null,
          canRetry: true,
        };
      } else if (enrollState === "registered") {
        connectionSummary = {
          stage: "connecting_securely",
          headline: "Connecting securely",
          message: "Your router received its setup command. Waiting for its secure connection to come online.",
          connected: false,
          connectedSince: null,
          canRetry: true,
        };
      } else if (gatewayReadiness.status !== "available") {
        connectionSummary = {
          stage: "needs_attention",
          headline: "Connection service is temporarily unavailable",
          message: "Please wait a moment and try again. Your router profile is saved safely.",
          connected: false,
          connectedSince: null,
          canRetry: true,
        };
      } else if (routerRecord.vendor !== "mikrotik") {
        connectionSummary = {
          stage: "needs_attention",
          headline: "Automatic setup requires a MikroTik router",
          message: "WinBox setup commands are only available for MikroTik RouterOS 7.x routers.",
          connected: false,
          connectedSince: null,
          canRetry: false,
        };
      } else if (enrollState === "pending") {
        connectionSummary = {
          stage: "setting_up",
          headline: "Setting up router",
          message: "Paste the command into WinBox Terminal and press Enter. XLINK will connect automatically.",
          connected: false,
          connectedSince: null,
          canRetry: true,
        };
      } else {
        connectionSummary = {
          stage: "ready",
          headline: "Ready to connect",
          message: "Generate your setup command below, then paste it into WinBox Terminal to connect this router.",
          connected: false,
          connectedSince: null,
          canRetry: true,
        };
      }

      return {
        routerId: normalizedRouterId,
        onboardingMode: routerRecord.onboardingMode ?? "preserve-existing",
        overallState,
        manageable: isConnectedAndVerified,
        hardwareVerified: Boolean(proxyAuthenticated && tunnelConnected),
        connectionSummary,
        apiCredentialHandoff: {
          available: handoffAvailable,
          expiresAt: handoffAvailable ? new Date(handoff.expiresAt).toISOString() : null,
        },
        stages: {
          profile: {
            ready: Boolean(routerRecord.enabled && routerRecord.vendor === "mikrotik"),
            vendor: routerRecord.vendor ?? null,
            deviceModel: routerRecord.deviceModel ?? "",
            firmwareVersion: routerRecord.firmwareVersion ?? "",
          },
          gatewayAgent: {
            status: gatewayReadiness.status,
            reason: gatewayReadiness.reason ?? null,
            lastAgentHeartbeatAt: gatewayReadiness.lastAgentHeartbeatAt ?? null,
          },
          enrollment: {
            status: enrollState,
            registeredAt: routerRecord.registeredAt ?? null,
            expiresAt: routerRecord.enrollmentExpiresAt ?? null,
          },
          wireguardTunnel: {
            status: gatewayRegistration?.status ?? "not_configured",
            provisioningStatus: gatewayRegistration?.provisioningStatus ?? "not_requested",
            routerIdentity: gatewayRegistration?.routerIdentity ?? null,
            tunnelAddress: gatewayRegistration?.tunnelAddress ?? null,
            lastHandshakeAt: gatewayRegistration?.lastHandshakeAt ?? null,
            transferRxBytes: gatewayRegistration?.transferRxBytes ?? null,
            transferTxBytes: gatewayRegistration?.transferTxBytes ?? null,
          },
          routerBootstrap: {
            reported: Boolean(routerRecord.bootstrapVerifiedAt),
            verifiedAt: routerRecord.bootstrapVerifiedAt ?? null,
            report: routerRecord.bootstrapReport ?? null,
            tlsActivation,
          },
          managementProxy: {
            proxyOnline: Boolean(proxyStatus.online),
            routerHealthFresh: proxyHealthFresh,
            lastPollAt: proxyStatus.lastPollAt ?? null,
            lastReportedAt: proxyHealth?.reportedAt ?? null,
            managementConnectionStatus: proxyHealth?.managementConnectionStatus ?? "not_configured",
            routerOsStatus: proxyHealth?.routerOsStatus ?? "unavailable",
          },
        },
        missingPrerequisites,
      };
    },

    async revokePendingForDisabledRouter(routerId) {
      return repository.revokePendingForDisabledRouter(routerId);
    },
  };
}

export function createRouterEnrollmentRouter({ service }) {
  if (!service) throw new Error("A router enrollment service is required.");
  const router = express.Router();
  const enrollmentLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: 10,
    standardHeaders: "draft-8",
    legacyHeaders: false,
    message: {
      error: { status: 429, message: "Too many enrollment attempts. Try again later." },
    },
  });

  router.post("/redeem", enrollmentLimiter, async (request, response, next) => {
    try {
      if (
        typeof request.body !== "object" ||
        request.body === null ||
        Array.isArray(request.body) ||
        Object.keys(request.body).some((key) => !["token", "devicePublicKey"].includes(key)) ||
        typeof request.body.token !== "string" ||
        typeof request.body.devicePublicKey !== "string"
      ) {
        throw new HttpError(400, "Provide an enrollment token and device public key.");
      }
      response.json(await service.redeem({
        token: request.body.token,
        devicePublicKey: request.body.devicePublicKey,
        ipAddress: request.ip,
      }));
    } catch (error) {
      next(error);
    }
  });

  router.post("/verify", enrollmentLimiter, async (request, response, next) => {
    try {
      const allowedKeys = [
        "routerId",
        "token",
        "boardName",
        "architecture",
        "routerOsVersion",
        "tunnelAddress",
        "apiPort",
        "apiServiceEnabled",
        "tlsCertificatePresent",
        "firewallRuleInstalled",
      ];
      if (
        typeof request.body !== "object" ||
        request.body === null ||
        Array.isArray(request.body) ||
        Object.keys(request.body).some((key) => !allowedKeys.includes(key))
      ) {
        throw new HttpError(400, "Invalid bootstrap verification payload.");
      }
      response.json(await service.verifyBootstrap({
        routerId: request.body.routerId,
        token: request.body.token,
        boardName: request.body.boardName,
        architecture: request.body.architecture,
        routerOsVersion: request.body.routerOsVersion,
        tunnelAddress: request.body.tunnelAddress,
        apiPort: request.body.apiPort,
        apiServiceEnabled: request.body.apiServiceEnabled,
        tlsCertificatePresent: request.body.tlsCertificatePresent,
        firewallRuleInstalled: request.body.firewallRuleInstalled,
        ipAddress: request.ip,
      }));
    } catch (error) {
      next(error);
    }
  });

  return router;
}

export function createRouterInstallationRouter({ service }) {
  if (!service) throw new Error("A router installation service is required.");
  const router = express.Router();
  const downloadLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: 30,
    standardHeaders: "draft-8",
    legacyHeaders: false,
    message: {
      error: { status: 429, message: "Too many router installation downloads. Try again shortly." },
    },
  });

  router.get("/:routerId/config", downloadLimiter, async (request, response, next) => {
    try {
      const authorization = request.get("authorization") ?? "";
      const match = /^Bearer ([A-Za-z0-9_-]{43})$/.exec(authorization);
      if (!match) {
        throw new HttpError(401, "Installation authorization is invalid or expired.");
      }
      const configuration = await service.createInstallationConfiguration({
        routerId: request.params.routerId,
        authorization: match[1],
        ipAddress: request.ip,
      });
      response
        .set("Cache-Control", "no-store")
        .set("Content-Disposition", `attachment; filename="xlink-${request.params.routerId}.rsc"`)
        .type("text/plain")
        .send(configuration);
    } catch (error) {
      next(error);
    }
  });

  return router;
}
