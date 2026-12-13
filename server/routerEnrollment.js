import { createHash, randomBytes } from "node:crypto";
import express from "express";
import { rateLimit } from "express-rate-limit";
import { AdminUser } from "./models/AdminUser.js";
import { AuditLog } from "./models/AuditLog.js";
import { Router } from "./models/Router.js";
import { HttpError } from "./errors.js";

const defaultTokenTtlMs = 15 * 60 * 1000;
const minimumTokenTtlMs = 60 * 1000;
const maximumTokenTtlMs = 24 * 60 * 60 * 1000;
const tokenPattern = /^[A-Za-z0-9_-]{43}$/;
const publicKeyPattern = /^[A-Za-z0-9+/]{43}=$/;

export function createMongoRouterEnrollmentRepository({
  routerModel = Router,
} = {}) {
  const withPrivateFields = (query) => query
    .select("+enrollmentTokenHash +devicePublicKey")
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
    issueToken({ routerId, ownerId, tokenHash, createdAt, expiresAt }) {
      return withPrivateFields(routerModel.findOneAndUpdate(
        {
          _id: routerId,
          ownerId,
          enabled: true,
          registrationStatus: { $ne: "registered" },
          $or: [
            { registrationStatus: { $in: ["unregistered", null] } },
            { registrationStatus: "pending", enrollmentExpiresAt: { $lte: createdAt } },
          ],
        },
        {
          $set: {
            registrationStatus: "pending",
            enrollmentTokenHash: tokenHash,
            enrollmentCreatedAt: createdAt,
            enrollmentExpiresAt: expiresAt,
          },
          $unset: { registeredAt: 1, devicePublicKey: 1 },
        },
        { new: true, runValidators: true },
      ));
    },
    revokeToken({ routerId, ownerId }) {
      return withPrivateFields(routerModel.findOneAndUpdate(
        {
          _id: routerId,
          ownerId,
          registrationStatus: "pending",
          enrollmentTokenHash: { $exists: true },
        },
        {
          $set: { registrationStatus: "unregistered" },
          $unset: { enrollmentTokenHash: 1, enrollmentExpiresAt: 1 },
        },
        { new: true, runValidators: true },
      ));
    },
    findByEnrollmentTokenHash(tokenHash) {
      return withPrivateFields(routerModel.findOne({ enrollmentTokenHash: tokenHash }));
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
        { new: true, runValidators: true },
      ));
    },
    findByDevicePublicKey(devicePublicKey) {
      return routerModel.findOne({ devicePublicKey }).select("_id").lean();
    },
    revokePendingForDisabledRouter(routerId) {
      return routerModel.updateOne(
        { _id: routerId, registrationStatus: "pending" },
        {
          $set: { registrationStatus: "unregistered" },
          $unset: { enrollmentTokenHash: 1, enrollmentExpiresAt: 1 },
        },
      );
    },
  };
}

export function createRouterEnrollmentService({
  repository = createMongoRouterEnrollmentRepository(),
  userRepository,
  auditRepository = { create: (entry) => AuditLog.create(entry) },
  tokenTtlMs = defaultTokenTtlMs,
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

  function enrollmentStatus(routerRecord, at = now()) {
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

  return {
    getBusinessOwnerId,

    async createEnrollment({ routerId, actor, ipAddress }) {
      const { routerRecord, ownerId } = await findOwnedRouter(routerId, actor, { adoptLegacy: true });
      if (!routerRecord.enabled) throw new HttpError(409, "Disabled routers cannot be enrolled.");
      if (routerRecord.registrationStatus === "registered") {
        throw new HttpError(409, "This router is already registered.");
      }
      if (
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
      const expiresAt = new Date(createdAt.getTime() + tokenTtlMs);
      let updatedRouter;
      try {
        updatedRouter = await repository.issueToken({
          routerId,
          ownerId,
          tokenHash,
          createdAt,
          expiresAt,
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
          action: "router.enrollment.create",
          resourceType: "router",
          resourceId: routerId,
          ipAddress,
          metadata: { expiresAt },
        });
      } catch (error) {
        await repository.revokeToken({ routerId, ownerId });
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
      if (existing.registrationStatus === "registered") {
        if (existing.devicePublicKey === devicePublicKey) {
          return publicRegistration(existing, true);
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
          return publicRegistration(latest, true);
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
      return publicRegistration(claimed);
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

  return router;
}
