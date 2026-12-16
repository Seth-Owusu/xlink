import { createHash, randomBytes } from "node:crypto";
import express from "express";
import { rateLimit } from "express-rate-limit";
import { AdminUser } from "./models/AdminUser.js";
import { AuditLog } from "./models/AuditLog.js";
import { Router } from "./models/Router.js";
import { HttpError } from "./errors.js";
import {
  createRouterEnrollmentConfiguration,
  createRouterInstallationScript,
  validateRouterInstallationGatewaySettings,
} from "./routerInstallationScript.js";
import { validateRouterProvisioningProfile } from "./routerProvisioningProfile.js";

const defaultTokenTtlMs = 15 * 60 * 1000;
const minimumTokenTtlMs = 60 * 1000;
const maximumTokenTtlMs = 24 * 60 * 60 * 1000;
const maximumInstallationTokenTtlMs = 15 * 60 * 1000;
const tokenPattern = /^[A-Za-z0-9_-]{43}$/;
const publicKeyPattern = /^[A-Za-z0-9+/]{43}=$/;

function installationProfileSnapshot(routerRecord) {
  const setup = routerRecord?.setupProfile ?? {};
  return {
    routerState: setup.routerState ?? "blank",
    installationMode: setup.installationMode ?? "connect-only",
    fullProvisioningConfirmed: setup.fullProvisioningConfirmed ?? false,
    capacity: setup.capacity ?? "S",
    loginPageAddress: setup.loginPageAddress ?? "",
    wifiVouchers: setup.wifiVouchers ?? true,
    pppoeLines: setup.pppoeLines ?? false,
    brandedPortal: setup.brandedPortal ?? true,
    blockHotspotSharing: setup.blockHotspotSharing ?? false,
    officeNetwork: setup.officeNetwork ?? false,
    internetPort: setup.internetPort ?? "ether1",
    lanInterfaces: Array.isArray(setup.lanInterfaces) ? setup.lanInterfaces : [],
    lanCidr: setup.lanCidr ?? "192.168.88.1/24",
  };
}

function hashInstallationProfile(routerRecord) {
  return createHash("sha256")
    .update(JSON.stringify(installationProfileSnapshot(routerRecord)))
    .digest("hex");
}

function installationProfileMongoFilter(routerRecord) {
  const setupProfile = routerRecord?.setupProfile ?? {};
  const fields = [
    "routerState",
    "installationMode",
    "fullProvisioningConfirmed",
    "capacity",
    "loginPageAddress",
    "wifiVouchers",
    "pppoeLines",
    "brandedPortal",
    "blockHotspotSharing",
    "officeNetwork",
    "internetPort",
    "lanInterfaces",
    "lanCidr",
  ];
  return Object.fromEntries(fields.map((field) => [
    `setupProfile.${field}`,
    Object.prototype.hasOwnProperty.call(setupProfile, field)
      ? setupProfile[field]
      : { $exists: false },
  ]));
}

export function createMongoRouterEnrollmentRepository({
  routerModel = Router,
} = {}) {
  const withPrivateFields = (query) => query
    .select(
      "+enrollmentTokenHash +devicePublicKey +enrollmentCreatedBy " +
      "+enrollmentProfileHash " +
      "+installationAuthorizationHash +installationAuthorizationCreatedBy " +
      "+installationAuthorizationProfileHash",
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
        { new: true, runValidators: true },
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
      enrollmentProfileHash,
      setupProfileSnapshot,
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
          enrollmentProfileHash: enrollmentProfileHash ?? null,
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
          ...(enrollmentProfileHash
            ? installationProfileMongoFilter({ setupProfile: setupProfileSnapshot })
            : {}),
          $or: eligibleStates,
        },
        update,
        { new: true, runValidators: true },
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
          enrollmentProfileHash: 1,
          enrollmentCreatedBy: 1,
          enrollmentGatewayId: 1,
          installationAuthorizationHash: 1,
          installationAuthorizationExpiresAt: 1,
          installationAuthorizationConsumedAt: 1,
          installationAuthorizationCreatedBy: 1,
          installationAuthorizationGatewayId: 1,
          installationAuthorizationProfileHash: 1,
        },
      };
      if (!allowRegistered) update.$set = { registrationStatus: "unregistered" };
      return withPrivateFields(routerModel.findOneAndUpdate(
        filter,
        update,
        { new: true, runValidators: true },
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
      profileHash,
      setupProfileSnapshot,
    }) {
      const enrollmentFieldsToClear = registrationStatus === "registered"
        ? { enrollmentTokenHash: 1, enrollmentExpiresAt: 1, enrollmentProfileHash: 1 }
        : {
            enrollmentTokenHash: 1,
            enrollmentExpiresAt: 1,
            enrollmentPurpose: 1,
            enrollmentProfileHash: 1,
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
          ...installationProfileMongoFilter({ setupProfile: setupProfileSnapshot }),
        },
        {
          $set: {
            installationAuthorizationHash: tokenHash,
            installationAuthorizationExpiresAt: expiresAt,
            installationAuthorizationConsumedAt: null,
            installationAuthorizationCreatedBy: actorId,
            installationAuthorizationGatewayId: gatewayId,
            installationAuthorizationProfileHash: profileHash,
            ...(registrationStatus === "pending"
              ? { registrationStatus: "unregistered" }
              : {}),
          },
          $unset: enrollmentFieldsToClear,
        },
        { new: true, runValidators: true },
      ));
    },
    findByInstallationAuthorizationHash(tokenHash) {
      return withPrivateFields(
        routerModel.findOne({ installationAuthorizationHash: tokenHash }),
      );
    },
    claimInstallationAuthorization({
      routerId,
      tokenHash,
      gatewayId,
      profileHash,
      setupProfileSnapshot,
      registrationStatus,
      claimedAt,
    }) {
      return withPrivateFields(routerModel.findOneAndUpdate(
        {
          _id: routerId,
          installationAuthorizationHash: tokenHash,
          installationAuthorizationExpiresAt: { $gt: claimedAt },
          $or: [
            { installationAuthorizationConsumedAt: null },
            { installationAuthorizationConsumedAt: { $exists: false } },
          ],
          installationAuthorizationGatewayId: gatewayId,
          installationAuthorizationProfileHash: profileHash,
          ...installationProfileMongoFilter({ setupProfile: setupProfileSnapshot }),
          registrationStatus,
          enabled: true,
          vendor: "mikrotik",
        },
        { $set: { installationAuthorizationConsumedAt: claimedAt } },
        { new: true, runValidators: true },
      ));
    },
    revokeInstallationAuthorization({ routerId, ownerId, tokenHash }) {
      return withPrivateFields(routerModel.findOneAndUpdate(
        { _id: routerId, ownerId, installationAuthorizationHash: tokenHash },
        {
          $unset: {
            installationAuthorizationHash: 1,
            installationAuthorizationExpiresAt: 1,
            installationAuthorizationConsumedAt: 1,
            installationAuthorizationCreatedBy: 1,
            installationAuthorizationGatewayId: 1,
            installationAuthorizationProfileHash: 1,
          },
        },
        { new: true, runValidators: true },
      ));
    },
    invalidateInstallationAuthorization(routerId) {
      const unsetEnrollmentFields = {
        enrollmentTokenHash: 1,
        enrollmentExpiresAt: 1,
        enrollmentPurpose: 1,
        enrollmentProfileHash: 1,
        enrollmentCreatedBy: 1,
        enrollmentGatewayId: 1,
      };
      return Promise.all([
        routerModel.updateOne(
          { _id: routerId },
          {
            $unset: {
              installationAuthorizationHash: 1,
              installationAuthorizationExpiresAt: 1,
              installationAuthorizationConsumedAt: 1,
              installationAuthorizationCreatedBy: 1,
              installationAuthorizationGatewayId: 1,
              installationAuthorizationProfileHash: 1,
            },
          },
        ),
        routerModel.updateOne(
          { _id: routerId, enrollmentPurpose: "routeros-installation", registrationStatus: "pending" },
          { $set: { registrationStatus: "unregistered" }, $unset: unsetEnrollmentFields },
        ),
        routerModel.updateOne(
          { _id: routerId, enrollmentPurpose: "routeros-installation" },
          { $unset: unsetEnrollmentFields },
        ),
      ]);
    },
    redeem({
      tokenHash,
      devicePublicKey,
      registeredAt,
      enrollmentProfileHash,
      setupProfileSnapshot,
    }) {
      return withPrivateFields(routerModel.findOneAndUpdate(
        {
          enrollmentTokenHash: tokenHash,
          ...(enrollmentProfileHash
            ? {
                enrollmentProfileHash,
                ...installationProfileMongoFilter({ setupProfile: setupProfileSnapshot }),
              }
            : {}),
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
        { new: true, runValidators: true },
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
              enrollmentProfileHash: 1,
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
              installationAuthorizationConsumedAt: 1,
              installationAuthorizationCreatedBy: 1,
              installationAuthorizationGatewayId: 1,
              installationAuthorizationProfileHash: 1,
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
  routerGatewayService,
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
    expectedInstallationProfileHash,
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
    const enrollmentProfileHash = purpose === "routeros-installation"
      ? hashInstallationProfile(routerRecord)
      : null;
    if (
      purpose === "routeros-installation" &&
      expectedInstallationProfileHash &&
      enrollmentProfileHash !== expectedInstallationProfileHash
    ) {
      throw new HttpError(409, "The router setup plan changed while installation was being prepared. Generate a fresh command.");
    }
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
        enrollmentProfileHash,
        setupProfileSnapshot: routerRecord.setupProfile,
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

    async createInstallationScript({ routerId, actor, ipAddress }) {
      const { routerRecord } = await findOwnedRouter(routerId, actor, { adoptLegacy: true });
      if (!routerRecord.enabled) throw new HttpError(409, "Disabled routers cannot use router installation.");
      if (routerRecord.vendor !== "mikrotik") {
        throw new HttpError(409, "Router installation scripts are available for enabled MikroTik profiles only.");
      }
      const setupProfile = installationProfileSnapshot(routerRecord);
      validateRouterProvisioningProfile(setupProfile);
      if (!routerGatewayService) {
        throw new HttpError(503, "WireGuard gateway registration is not enabled.");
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
        setupProfile,
      });

      const authorization = generateToken();
      if (!tokenPattern.test(authorization)) {
        throw new Error("Installation authorization generator returned an invalid token.");
      }
      const authorizationHash = createHash("sha256").update(authorization).digest("hex");
      const profileHash = hashInstallationProfile({ setupProfile });
      const expiresAt = new Date(now().getTime() + maximumInstallationTokenTtlMs);
      const authorizedRouter = await repository.issueInstallationAuthorization({
        routerId,
        ownerId: routerRecord.ownerId ?? (await getBusinessOwnerId(actor)),
        tokenHash: authorizationHash,
        expiresAt,
        actorId: actor.id,
        gatewayId: gatewaySettings.gatewayId,
        registrationStatus: routerRecord.registrationStatus ?? "unregistered",
        profileHash,
        setupProfileSnapshot: routerRecord.setupProfile,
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
          metadata: { expiresAt, purpose: "routeros-installation" },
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
          setupProfile,
        }),
        expiresAt,
        gatewayId: gatewaySettings.gatewayId,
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
      const profileHash = hashInstallationProfile(routerRecord);
      if (
        typeof routerRecord.installationAuthorizationProfileHash !== "string" ||
        routerRecord.installationAuthorizationProfileHash !== profileHash
      ) {
        throw new HttpError(409, "The router setup plan changed after this command was generated. Generate a fresh command.");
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
      const claimedRouter = await repository.claimInstallationAuthorization({
        routerId: routerRecordId,
        tokenHash,
        gatewayId: gatewaySettings.gatewayId,
        profileHash,
        setupProfileSnapshot: routerRecord.setupProfile,
        registrationStatus: routerRecord.registrationStatus,
        claimedAt: now(),
      });
      if (!claimedRouter) {
        throw new HttpError(401, "Installation authorization is invalid, expired, or already used.");
      }
      const claimedProfileHash = hashInstallationProfile(claimedRouter);
      if (claimedProfileHash !== profileHash) {
        throw new HttpError(409, "The router setup plan changed while installation was being prepared. Generate a fresh command.");
      }
      const { enrollment } = await createEnrollment({
        routerId: routerRecordId,
        actor: { id: actorId, role: "administrator" },
        ipAddress,
        purpose: "routeros-installation",
        gatewayId: gatewaySettings.gatewayId,
        expectedInstallationProfileHash: profileHash,
        replacePending: true,
        allowRegistered: routerRecord.registrationStatus === "registered",
        ttlMs: Math.min(tokenTtlMs, maximumInstallationTokenTtlMs),
      });
      return createRouterEnrollmentConfiguration({
        apiUrl: installationApiUrl,
        routerId: routerRecordId,
        token: enrollment.token,
        gatewaySettings,
        setupProfile: installationProfileSnapshot(claimedRouter),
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
      const enrollmentProfileHash = existing.enrollmentPurpose === "routeros-installation"
        ? hashInstallationProfile(existing)
        : null;
      if (
        enrollmentProfileHash &&
        (
          typeof existing.enrollmentProfileHash !== "string" ||
          existing.enrollmentProfileHash !== enrollmentProfileHash
        )
      ) {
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
        claimed = await repository.redeem({
          tokenHash,
          devicePublicKey,
          registeredAt,
          enrollmentProfileHash,
          setupProfileSnapshot: existing.setupProfile,
        });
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

    async revokePendingForDisabledRouter(routerId) {
      return repository.revokePendingForDisabledRouter(routerId);
    },

    async invalidateInstallationAuthorization(routerId) {
      return repository.invalidateInstallationAuthorization?.(routerId);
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
