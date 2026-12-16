import {
  createHash,
  createHmac,
  randomBytes,
  randomUUID,
  timingSafeEqual,
} from "node:crypto";
import express from "express";
import { rateLimit } from "express-rate-limit";
import { HttpError } from "./errors.js";
import { isUsableGatewayPeerAddress, assertGatewayTunnelNetwork } from "./gatewayNetwork.js";
import { AuditLog } from "./models/AuditLog.js";
import { Router } from "./models/Router.js";
import { RouterGatewayNonce } from "./models/RouterGatewayNonce.js";
import { RouterGatewayRegistration } from "./models/RouterGatewayRegistration.js";
import { routerGatewayProtocolVersion } from "./routerGatewayProtocol.js";

const authWindowMs = 30_000;
const heartbeatExpiryMs = 45_000;
const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const publicKeyPattern = /^[A-Za-z0-9+/]{43}=$/;

function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function signRequest(secret, { timestamp, nonce, method, path, body }) {
  const bodyHash = createHash("sha256").update(body).digest("hex");
  return createHmac("sha256", secret)
    .update(`${timestamp}\n${nonce}\n${method.toUpperCase()}\n${path}\n${bodyHash}`)
    .digest("hex");
}

function signProtocolAnnouncement(secret, signature, protocolVersion) {
  return createHmac("sha256", secret)
    .update(`xlink-gateway-protocol\n${protocolVersion}\n${signature}`)
    .digest("hex");
}

function isValidSignature(expected, supplied) {
  if (typeof supplied !== "string" || !/^[a-f0-9]{64}$/i.test(supplied)) return false;
  const expectedBuffer = Buffer.from(expected, "hex");
  const suppliedBuffer = Buffer.from(supplied, "hex");
  return expectedBuffer.length === suppliedBuffer.length &&
    timingSafeEqual(expectedBuffer, suppliedBuffer);
}

function validatePublicKey(value) {
  return typeof value === "string" &&
    publicKeyPattern.test(value) &&
    Buffer.from(value, "base64").toString("base64") === value;
}

function publicRegistration(registration) {
  if (!registration) return null;
  return {
    id: String(registration._id ?? registration.id),
    routerId: String(registration.routerId),
    gatewayId: registration.gatewayId,
    routerIdentity: registration.routerIdentity,
    tunnelAddress: registration.tunnelAddress,
    status: registration.status,
    active: registration.active,
    registeredAt: registration.registeredAt,
    connectedAt: registration.connectedAt ?? null,
    lastSeenAt: registration.lastSeenAt ?? null,
    lastHandshakeAt: registration.lastHandshakeAt ?? null,
    revokedAt: registration.revokedAt ?? null,
  };
}

export function createMongoRouterGatewayRepository({
  registrationModel = RouterGatewayRegistration,
} = {}) {
  const safeQuery = (query) => query.select("-wireGuardPublicKey").lean();

  return {
    create(registration) {
      return registrationModel.create(registration);
    },
    findLatestByRouterId(routerId) {
      return safeQuery(
        registrationModel.findOne({ routerId }).sort({ registeredAt: -1 }),
      );
    },
    findActiveByRouterId(routerId) {
      return safeQuery(registrationModel.findOne({ routerId, active: true }));
    },
    findActiveByIdentity(routerIdentity, gatewayId) {
      return safeQuery(registrationModel.findOne({
        routerIdentity,
        gatewayId,
        active: true,
        status: { $ne: "revoked" },
      }));
    },
    recordHeartbeat({ routerIdentity, gatewayId, status, lastSeenAt, connectedAt, lastHandshakeAt }) {
      const update = {
        status,
        lastSeenAt,
        connectedAt,
      };
      if (lastHandshakeAt !== undefined) update.lastHandshakeAt = lastHandshakeAt;
      return safeQuery(registrationModel.findOneAndUpdate(
        {
          routerIdentity,
          gatewayId,
          active: true,
          status: { $ne: "revoked" },
        },
        { $set: update },
        { new: true, runValidators: true },
      ));
    },
    revokeByRouterId(routerId, { revokedAt, reason }) {
      return safeQuery(registrationModel.findOneAndUpdate(
        { routerId, active: true },
        {
          $set: {
            active: false,
            status: "revoked",
            revokedAt,
            revocationReason: reason,
          },
        },
        { new: true, runValidators: true },
      ));
    },
    revokeByIdentity(routerIdentity, { revokedAt, reason }) {
      return safeQuery(registrationModel.findOneAndUpdate(
        { routerIdentity, active: true },
        {
          $set: {
            active: false,
            status: "revoked",
            revokedAt,
            revocationReason: reason,
          },
        },
        { new: true, runValidators: true },
      ));
    },
  };
}

export function createMongoRouterGatewayNonceRepository(
  nonceModel = RouterGatewayNonce,
) {
  return {
    async consume(gatewayId, nonce, expiresAt) {
      await nonceModel.create({ gatewayId, nonce, expiresAt });
    },
  };
}

export function createRouterGatewayAuth({
  gatewayId,
  sharedSecret,
  nonceRepository,
  now = () => Date.now(),
} = {}) {
  if (
    typeof gatewayId !== "string" ||
    !/^[A-Za-z0-9_-]{1,100}$/.test(gatewayId) ||
    typeof sharedSecret !== "string" ||
    sharedSecret.length < 32 ||
    !nonceRepository?.consume
  ) {
    throw new Error("A valid gateway ID, gateway shared secret, and nonce repository are required.");
  }

  return async (request, _response, next) => {
    try {
      const timestamp = request.get("x-xlink-gateway-timestamp");
      const nonce = request.get("x-xlink-gateway-nonce");
      const suppliedGatewayId = request.get("x-xlink-gateway-id");
      const suppliedSignature = request.get("x-xlink-gateway-signature");
      const timestampNumber = Number(timestamp);
      if (
        suppliedGatewayId !== gatewayId ||
        !Number.isSafeInteger(timestampNumber) ||
        Math.abs(now() - timestampNumber) > authWindowMs ||
        typeof nonce !== "string" ||
        !/^[A-Za-z0-9_-]{20,64}$/.test(nonce)
      ) {
        throw new HttpError(401, "Gateway authentication failed.");
      }

      const expected = signRequest(sharedSecret, {
        timestamp,
        nonce,
        method: request.method,
        path: request.originalUrl,
        body: JSON.stringify(request.body ?? {}),
      });
      if (!isValidSignature(expected, suppliedSignature)) {
        throw new HttpError(401, "Gateway authentication failed.");
      }

      const protocolVersion = request.get("x-xlink-gateway-protocol-version");
      const protocolSignature = request.get("x-xlink-gateway-protocol-signature");
      if ((protocolVersion === undefined) !== (protocolSignature === undefined)) {
        throw new HttpError(401, "Gateway authentication failed.");
      }
      if (protocolVersion === undefined) {
        request.gatewayProtocolVersion = 1;
      } else {
        if (protocolVersion !== String(routerGatewayProtocolVersion)) {
          throw new HttpError(409, "Gateway protocol version is unsupported.");
        }
        const expectedProtocolSignature = signProtocolAnnouncement(
          sharedSecret,
          suppliedSignature,
          protocolVersion,
        );
        if (!isValidSignature(expectedProtocolSignature, protocolSignature)) {
          throw new HttpError(401, "Gateway authentication failed.");
        }
        request.gatewayProtocolVersion = routerGatewayProtocolVersion;
      }

      await nonceRepository.consume(
        gatewayId,
        nonce,
        new Date(now() + authWindowMs * 3),
      );
      next();
    } catch (error) {
      if (error instanceof HttpError) {
        next(error);
      } else if (error?.code === 11000) {
        next(new HttpError(401, "Gateway authentication failed."));
      } else {
        next(error);
      }
    }
  };
}

export function createRouterGatewayService({
  gatewayId,
  tunnelCidr,
  gatewayTunnelAddress,
  repository = createMongoRouterGatewayRepository(),
  routerRepository = {
    findById: (id) => Router.findById(id).lean(),
  },
  auditRepository = { create: (entry) => AuditLog.create(entry) },
  now = () => new Date(),
  generateRouterIdentity = randomUUID,
} = {}) {
  if (typeof gatewayId !== "string" || !/^[A-Za-z0-9_-]{1,100}$/.test(gatewayId)) {
    throw new Error("ROUTER_GATEWAY_ID must contain 1 to 100 letters, numbers, underscores, or hyphens.");
  }
  assertGatewayTunnelNetwork(tunnelCidr, gatewayTunnelAddress);

  async function findEligibleRouter(routerId) {
    if (typeof routerId !== "string" || !/^[a-f\d]{24}$/i.test(routerId)) {
      throw new HttpError(400, "Invalid router identifier.");
    }
    const routerRecord = await routerRepository.findById(routerId);
    if (!routerRecord) throw new HttpError(404, "Router not found.");
    if (
      !routerRecord.enabled ||
      routerRecord.vendor !== "mikrotik" ||
      routerRecord.registrationStatus !== "registered"
    ) {
      throw new HttpError(409, "Only enabled, registered MikroTik routers can join the gateway.");
    }
    return routerRecord;
  }

  async function registerRouter({
    routerId,
    wireGuardPublicKey,
    tunnelAddress,
    actor,
    ipAddress,
  }) {
    if (!actor?.id) throw new HttpError(401, "Sign in is required.");
    await findEligibleRouter(routerId);
    if (!validatePublicKey(wireGuardPublicKey)) {
      throw new HttpError(400, "Provide a valid WireGuard public key; private-key fields are not accepted.");
    }
    if (!isUsableGatewayPeerAddress(tunnelAddress, tunnelCidr, gatewayTunnelAddress)) {
      throw new HttpError(400, "The router tunnel address must be an unused host address in the configured gateway subnet.");
    }
    if (await repository.findActiveByRouterId(routerId)) {
      throw new HttpError(409, "This router already has an active gateway registration.");
    }

    const routerIdentity = generateRouterIdentity();
    if (typeof routerIdentity !== "string" || !uuidPattern.test(routerIdentity)) {
      throw new Error("Router identity generator returned an invalid UUID.");
    }
    const registeredAt = now();
    let registration;
    try {
      registration = await repository.create({
        routerId,
        gatewayId,
        routerIdentity,
        wireGuardPublicKey,
        tunnelAddress,
        status: "pending",
        active: true,
        registeredAt,
      });
    } catch (error) {
      if (error?.code === 11000) {
        throw new HttpError(409, "The router identity, public key, or tunnel address is already registered.");
      }
      throw error;
    }

    try {
      const keyFingerprint = createHash("sha256")
        .update(wireGuardPublicKey)
        .digest("hex")
        .slice(0, 16);
      await auditRepository.create({
        actorId: actor.id,
        action: "router.gateway.register",
        resourceType: "router",
        resourceId: routerId,
        ipAddress,
        metadata: { gatewayId, routerIdentity, tunnelAddress, keyFingerprint },
      });
    } catch (error) {
      await repository.revokeByIdentity(routerIdentity, {
        revokedAt: now(),
        reason: "admin",
      });
      throw error;
    }

    return { registration: publicRegistration(registration) };
  }

  async function revokeRouter({ routerId, actor, ipAddress }) {
    if (!actor?.id) throw new HttpError(401, "Sign in is required.");
    if (typeof routerId !== "string" || !/^[a-f\d]{24}$/i.test(routerId)) {
      throw new HttpError(400, "Invalid router identifier.");
    }
    const existing = await repository.findActiveByRouterId(routerId);
    if (!existing) {
      const latest = await repository.findLatestByRouterId(routerId);
      if (!latest) throw new HttpError(404, "Gateway registration not found.");
      return { registration: publicRegistration(latest) };
    }
    const revokedAt = now();
    const registration = await repository.revokeByRouterId(routerId, {
      revokedAt,
      reason: "admin",
    });
    if (!registration) throw new HttpError(409, "Gateway registration changed; refresh and try again.");
    await auditRepository.create({
      actorId: actor.id,
      action: "router.gateway.revoke",
      resourceType: "router",
      resourceId: routerId,
      ipAddress,
      metadata: {
        gatewayId,
        routerIdentity: registration.routerIdentity,
        tunnelAddress: registration.tunnelAddress,
      },
    });
    return { registration: publicRegistration(registration) };
  }

  async function revokeForDisabledRouter(routerId) {
    return repository.revokeByRouterId(routerId, {
      revokedAt: now(),
      reason: "router-disabled",
    });
  }

  async function getRouterRegistration(routerId) {
    if (typeof routerId !== "string" || !/^[a-f\d]{24}$/i.test(routerId)) {
      throw new HttpError(400, "Invalid router identifier.");
    }
    const registration = await repository.findLatestByRouterId(routerId);
    const lastSeenAt = registration?.lastSeenAt
      ? new Date(registration.lastSeenAt).getTime()
      : null;
    const staleConnection = registration?.active &&
      registration.status === "connected" &&
      lastSeenAt !== null &&
      now().getTime() - lastSeenAt > heartbeatExpiryMs;
    return {
      registration: publicRegistration(
        staleConnection ? { ...registration, status: "offline" } : registration,
      ),
    };
  }

  async function recordHeartbeat({
    routerIdentity,
    connected,
    lastHandshakeAt,
  }) {
    if (typeof routerIdentity !== "string" || !uuidPattern.test(routerIdentity)) {
      throw new HttpError(404, "Router gateway registration not found.");
    }
    if (typeof connected !== "boolean") {
      throw new HttpError(400, "Gateway status must include a connected boolean.");
    }
    let handshakeAt;
    if (lastHandshakeAt !== undefined) {
      if (typeof lastHandshakeAt !== "string" || !Number.isFinite(Date.parse(lastHandshakeAt))) {
        throw new HttpError(400, "Provide a valid last handshake timestamp.");
      }
      handshakeAt = new Date(lastHandshakeAt);
      if (handshakeAt.getTime() > now().getTime() + 30_000) {
        throw new HttpError(400, "The last handshake timestamp cannot be in the future.");
      }
    }

    const existing = await repository.findActiveByIdentity(routerIdentity, gatewayId);
    if (!existing) throw new HttpError(404, "Router gateway registration not found.");
    const routerRecord = await routerRepository.findById(String(existing.routerId));
    if (!routerRecord?.enabled || routerRecord.vendor !== "mikrotik") {
      await repository.revokeByIdentity(routerIdentity, {
        revokedAt: now(),
        reason: "router-unavailable",
      });
      throw new HttpError(404, "Router gateway registration not found.");
    }

    const timestamp = now();
    const lastSeenAt = existing.lastSeenAt
      ? new Date(existing.lastSeenAt).getTime()
      : null;
    const connectionExpired = lastSeenAt === null ||
      timestamp.getTime() - lastSeenAt > heartbeatExpiryMs;
    const registration = await repository.recordHeartbeat({
      routerIdentity,
      gatewayId,
      status: connected ? "connected" : "offline",
      lastSeenAt: timestamp,
      connectedAt: connected
        ? (
            existing.status === "connected" && !connectionExpired
              ? existing.connectedAt ?? timestamp
              : timestamp
          )
        : null,
      ...(handshakeAt ? { lastHandshakeAt: handshakeAt } : {}),
    });
    if (!registration) throw new HttpError(404, "Router gateway registration not found.");
    return { registration: publicRegistration(registration) };
  }

  return {
    registerRouter,
    revokeRouter,
    revokeForDisabledRouter,
    getRouterRegistration,
    recordHeartbeat,
    getProvisioningStatus() {
      return {
        status: "registration-only",
        reason: "Gateway registration and authenticated status reporting are available; VPS peer provisioning is not implemented.",
      };
    },
  };
}

export function createRouterGatewayRouter({
  gatewayId,
  sharedSecret,
  service,
  nonceRepository = createMongoRouterGatewayNonceRepository(),
  now,
} = {}) {
  if (!service) throw new Error("A router gateway service is required.");
  const router = express.Router();
  const authenticate = createRouterGatewayAuth({
    gatewayId,
    sharedSecret,
    nonceRepository,
    now,
  });
  const gatewayLimiter = rateLimit({
    windowMs: 60 * 1000,
    limit: 120,
    standardHeaders: "draft-8",
    legacyHeaders: false,
  });
  router.use(gatewayLimiter, authenticate);

  router.post("/routers/:routerIdentity/heartbeat", async (request, response, next) => {
    next(new HttpError(
      410,
      "Heartbeat claims cannot verify WireGuard connectivity. Use the authenticated gateway agent status endpoint.",
    ));
  });

  return router;
}

export function signRouterGatewayRequest({
  secret,
  gatewayId,
  method,
  path,
  body = {},
  timestamp = Date.now(),
  nonce = randomBytes(18).toString("base64url"),
  protocolVersion,
}) {
  const serializedBody = JSON.stringify(body);
  const signature = signRequest(secret, {
    timestamp: String(timestamp),
    nonce,
    method,
    path,
    body: serializedBody,
  });
  const headers = {
    "Content-Type": "application/json",
    "X-XLINK-Gateway-Id": gatewayId,
    "X-XLINK-Gateway-Timestamp": String(timestamp),
    "X-XLINK-Gateway-Nonce": nonce,
    "X-XLINK-Gateway-Signature": signature,
  };
  if (protocolVersion !== undefined) {
    if (protocolVersion !== routerGatewayProtocolVersion) {
      throw new Error("Unsupported router gateway protocol version.");
    }
    headers["X-XLINK-Gateway-Protocol-Version"] = String(protocolVersion);
    headers["X-XLINK-Gateway-Protocol-Signature"] = signProtocolAnnouncement(
      secret,
      signature,
      String(protocolVersion),
    );
  }
  return {
    body: serializedBody,
    headers,
  };
}
