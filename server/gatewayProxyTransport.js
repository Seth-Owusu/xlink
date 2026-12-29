import {
  createHash,
  createHmac,
  randomBytes,
  timingSafeEqual,
} from "node:crypto";
import express from "express";
import { rateLimit } from "express-rate-limit";
import { HttpError } from "./errors.js";
import { scrubOperationData } from "./durableRouterOperations.js";
import { RouterGatewayNonce } from "./models/RouterGatewayNonce.js";
import {
  RouterProxyRouterHealth,
  RouterProxyStatus,
} from "./models/RouterProxyHealth.js";

const AUTH_WINDOW_MS = 60_000;
export const DEFAULT_PROXY_LEASE_DURATION_MS = 75_000;
export const DEFAULT_PROXY_COMMAND_TTL_MS = 90_000;
export const DEFAULT_PROXY_WAIT_TIMEOUT_MS = 90_000;
export const DEFAULT_PROXY_BATCH_LIMIT = 2;
const DEFAULT_POLL_INTERVAL_MS = 15_000;
const COMMAND_ID_PATTERN = /^[A-Za-z0-9._:-]{1,64}$/;
const ROUTER_ID_PATTERN = /^[a-f\d]{24}$/i;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const ALLOWED_RESULT_STATUSES = new Set(["succeeded", "failed", "uncertain"]);
const ALLOWED_HEALTH_STATES = new Set([
  "authenticated",
  "connected",
  "disconnected",
  "online",
  "offline",
  "authentication_failed",
  "certificate_error",
  "timeout",
  "unavailable",
  "unknown",
]);

function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function computeSignature(secret, { timestamp, nonce, method, path, body }) {
  const bodyHash = createHash("sha256").update(body).digest("hex");
  return createHmac("sha256", secret)
    .update(`${timestamp}\n${nonce}\n${method.toUpperCase()}\n${path}\n${bodyHash}`)
    .digest("hex");
}

function verifySignature(expectedHex, suppliedHex) {
  if (typeof suppliedHex !== "string" || !/^[a-f0-9]{64}$/i.test(suppliedHex)) {
    return false;
  }
  const expected = Buffer.from(expectedHex, "hex");
  const supplied = Buffer.from(suppliedHex, "hex");
  return expected.length === supplied.length && timingSafeEqual(expected, supplied);
}

/**
 * Signs an outbound HTTPS request from the VPS management proxy to Render
 * using the dedicated ROUTER_GATEWAY_PROXY_SHARED_SECRET (Decision D).
 */
export function signGatewayProxyRequest({
  secret,
  gatewayId,
  method,
  path,
  body = {},
  timestamp = Date.now(),
  nonce = randomBytes(18).toString("base64url"),
}) {
  if (typeof secret !== "string" || secret.length < 32) {
    throw new Error("ROUTER_GATEWAY_PROXY_SHARED_SECRET must be at least 32 characters.");
  }
  const serializedBody = typeof body === "string" ? body : JSON.stringify(body);
  const signature = computeSignature(secret, {
    timestamp: String(timestamp),
    nonce,
    method,
    path,
    body: serializedBody,
  });
  return {
    body: serializedBody,
    headers: {
      "Content-Type": "application/json",
      "X-XLink-Proxy-Gateway-Id": gatewayId,
      "X-XLink-Proxy-Timestamp": String(timestamp),
      "X-XLink-Proxy-Nonce": nonce,
      "X-XLink-Proxy-Signature": signature,
    },
  };
}

/**
 * Express JSON parser that preserves the exact raw HTTP request bytes on
 * request.rawBody so HMAC signatures verify wire bytes rather than re-serialized JSON.
 */
export function createRawBodyJsonParser({ limit = "256kb" } = {}) {
  return express.json({
    limit,
    strict: true,
    verify: (request, _response, buffer) => {
      request.rawBody = Buffer.from(buffer);
    },
  });
}

function resolveRawBody(request, requireRawBody) {
  if (Buffer.isBuffer(request.rawBody)) {
    return request.rawBody;
  }
  if (requireRawBody) {
    throw new HttpError(401, "Management proxy authentication failed.");
  }
  return Buffer.from(JSON.stringify(request.body ?? {}), "utf8");
}

/**
 * Dedicated HMAC authentication middleware for the VPS management proxy.
 * Uses a distinct secret, namespace, and raw HTTP wire-body verification.
 */
export function createGatewayProxyAuth({
  gatewayId,
  sharedSecret,
  nonceRepository,
  requireRawBody = true,
  now = () => Date.now(),
} = {}) {
  if (
    typeof gatewayId !== "string" ||
    !/^[A-Za-z0-9_-]{1,100}$/.test(gatewayId) ||
    typeof sharedSecret !== "string" ||
    sharedSecret.length < 32 ||
    !nonceRepository?.consume
  ) {
    throw new Error("A valid gatewayId, ROUTER_GATEWAY_PROXY_SHARED_SECRET (32+ chars), and nonce repository are required.");
  }

  return async (request, _response, next) => {
    try {
      const contentType = String(request.get("content-type") ?? "").toLowerCase();
      if (!contentType.startsWith("application/json")) {
        throw new HttpError(401, "Management proxy authentication failed.");
      }
      const timestamp = request.get("x-xlink-proxy-timestamp");
      const nonce = request.get("x-xlink-proxy-nonce");
      const suppliedGatewayId = request.get("x-xlink-proxy-gateway-id");
      const suppliedSignature = request.get("x-xlink-proxy-signature");
      const timestampMs = Number(timestamp);
      if (
        suppliedGatewayId !== gatewayId ||
        !Number.isSafeInteger(timestampMs) ||
        Math.abs(now() - timestampMs) > AUTH_WINDOW_MS ||
        typeof nonce !== "string" ||
        !/^[A-Za-z0-9_-]{20,64}$/.test(nonce)
      ) {
        throw new HttpError(401, "Management proxy authentication failed.");
      }

      const rawBody = resolveRawBody(request, requireRawBody);
      const expected = computeSignature(sharedSecret, {
        timestamp,
        nonce,
        method: request.method,
        path: request.originalUrl,
        body: rawBody,
      });
      if (!verifySignature(expected, suppliedSignature)) {
        throw new HttpError(401, "Management proxy authentication failed.");
      }

      await nonceRepository.consume(
        `proxy:${gatewayId}`,
        nonce,
        new Date(now() + AUTH_WINDOW_MS * 3),
      );
      next();
    } catch (error) {
      if (error instanceof HttpError) {
        next(error);
      } else if (error?.code === 11000) {
        next(new HttpError(401, "Management proxy authentication failed."));
      } else {
        next(error);
      }
    }
  };
}

function sanitizeHealthReport(entry) {
  if (!isRecord(entry)) return null;
  const routerId = typeof entry.routerId === "string" && ROUTER_ID_PATTERN.test(entry.routerId)
    ? entry.routerId.toLowerCase()
    : null;
  if (!routerId) return null;
  const managementConnectionStatus = ALLOWED_HEALTH_STATES.has(entry.managementConnectionStatus)
    ? entry.managementConnectionStatus
    : "unknown";
  const routerOsStatus = ALLOWED_HEALTH_STATES.has(entry.routerOsStatus)
    ? entry.routerOsStatus
    : "unknown";
  const lastCheckedAt =
    typeof entry.lastCheckedAt === "string" && Number.isFinite(Date.parse(entry.lastCheckedAt))
      ? new Date(entry.lastCheckedAt).toISOString()
      : null;
  return {
    routerId,
    tunnelAddress: typeof entry.tunnelAddress === "string" ? entry.tunnelAddress.slice(0, 64) : null,
    managementConnectionStatus,
    routerOsStatus,
    lastCheckedAt,
  };
}

export const PROXY_ONLINE_WINDOW_MS = 90_000;

/**
 * In-memory proxy transport status tracker (for unit tests and non-Mongo runtimes).
 * Never alters WireGuard tunnel status.
 */
export function createProxyHealthStore({ now = () => new Date() } = {}) {
  const byRouter = new Map();
  let lastProxyPollAt = null;
  let lastGatewayId = null;

  return {
    recordPoll({ gatewayId, routerHealth = [] }) {
      lastProxyPollAt = now();
      lastGatewayId = gatewayId;
      for (const raw of routerHealth) {
        const clean = sanitizeHealthReport(raw);
        if (!clean) continue;
        byRouter.set(clean.routerId, {
          ...clean,
          reportedAt: lastProxyPollAt.toISOString(),
          gatewayId,
        });
      }
    },
    getRouterHealth(routerId) {
      if (!routerId) return null;
      return byRouter.get(String(routerId).toLowerCase()) ?? null;
    },
    getProxyStatus() {
      return {
        gatewayId: lastGatewayId,
        lastPollAt: lastProxyPollAt ? lastProxyPollAt.toISOString() : null,
        online: Boolean(lastProxyPollAt && now().getTime() - lastProxyPollAt.getTime() <= PROXY_ONLINE_WINDOW_MS),
        trackedRouters: byRouter.size,
      };
    },
  };
}

/**
 * MongoDB-backed proxy health store so proxy heartbeats and per-router
 * RouterOS REST authentication states survive Render restarts and redeploys.
 */
export function createMongoProxyHealthStore({
  statusModel = RouterProxyStatus,
  routerHealthModel = RouterProxyRouterHealth,
  gatewayId = null,
  onlineWindowMs = PROXY_ONLINE_WINDOW_MS,
  now = () => new Date(),
} = {}) {
  return {
    async recordPoll({ gatewayId: pollGatewayId, pollIntervalMs = DEFAULT_POLL_INTERVAL_MS, routerHealth = [] }) {
      const targetGatewayId = pollGatewayId ?? gatewayId;
      const reportedAt = now();
      const cleaned = [];
      for (const raw of routerHealth) {
        const item = sanitizeHealthReport(raw);
        if (item) cleaned.push(item);
      }

      const safePollMs = Number.isSafeInteger(pollIntervalMs) && pollIntervalMs >= 1000 && pollIntervalMs <= 300_000
        ? pollIntervalMs
        : DEFAULT_POLL_INTERVAL_MS;

      await statusModel.findOneAndUpdate(
        { gatewayId: targetGatewayId },
        {
          $set: {
            lastPollAt: reportedAt,
            pollIntervalMs: safePollMs,
            trackedRouters: cleaned.length,
          },
        },
        { upsert: true, returnDocument: "after", runValidators: true, setDefaultsOnInsert: true },
      );

      for (const clean of cleaned) {
        await routerHealthModel.findOneAndUpdate(
          { routerId: clean.routerId },
          {
            $set: {
              gatewayId: targetGatewayId,
              tunnelAddress: clean.tunnelAddress,
              managementConnectionStatus: clean.managementConnectionStatus,
              routerOsStatus: clean.routerOsStatus,
              lastCheckedAt: clean.lastCheckedAt ? new Date(clean.lastCheckedAt) : null,
              reportedAt,
            },
          },
          { upsert: true, returnDocument: "after", runValidators: true, setDefaultsOnInsert: true },
        );
      }
    },

    async getRouterHealth(routerId) {
      if (!routerId || !ROUTER_ID_PATTERN.test(String(routerId))) return null;
      const record = await routerHealthModel
        .findOne({ routerId: String(routerId).toLowerCase() })
        .lean();
      if (!record) return null;
      return {
        routerId: String(record.routerId).toLowerCase(),
        gatewayId: record.gatewayId ?? null,
        tunnelAddress: record.tunnelAddress ?? null,
        managementConnectionStatus: record.managementConnectionStatus ?? "unknown",
        routerOsStatus: record.routerOsStatus ?? "unknown",
        lastCheckedAt: record.lastCheckedAt ? new Date(record.lastCheckedAt).toISOString() : null,
        reportedAt: record.reportedAt ? new Date(record.reportedAt).toISOString() : null,
      };
    },

    async getProxyStatus(targetGatewayId = gatewayId) {
      const query = targetGatewayId ? { gatewayId: targetGatewayId } : {};
      const record = await statusModel.findOne(query).sort({ lastPollAt: -1 }).lean();
      if (!record?.lastPollAt) {
        return {
          gatewayId: targetGatewayId ?? null,
          lastPollAt: null,
          online: false,
          trackedRouters: 0,
        };
      }
      const lastPollMs = new Date(record.lastPollAt).getTime();
      return {
        gatewayId: record.gatewayId,
        lastPollAt: new Date(record.lastPollAt).toISOString(),
        online: now().getTime() - lastPollMs <= onlineWindowMs,
        trackedRouters: Number(record.trackedRouters ?? 0),
      };
    },
  };
}

/**
 * Render-side Express router for the VPS management proxy transport:
 * - POST /api/router-gateway/management/poll
 * - POST /api/router-gateway/management/commands/:commandId/result
 */
export function createGatewayProxyTransportRouter({
  gatewayId,
  sharedSecret,
  commandRepository,
  nonceRepository = {
    async consume(scope, nonce, expiresAt) {
      await RouterGatewayNonce.create({ gatewayId: scope, nonce, expiresAt });
    },
  },
  proxyHealthStore = createProxyHealthStore(),
  leaseDurationMs = DEFAULT_PROXY_LEASE_DURATION_MS,
  batchLimit = DEFAULT_PROXY_BATCH_LIMIT,
  pollIntervalMs = DEFAULT_POLL_INTERVAL_MS,
  onRouterAuthenticated = null,
  now = () => new Date(),
} = {}) {
  if (!commandRepository) {
    throw new Error("createGatewayProxyTransportRouter requires a command repository.");
  }
  const router = express.Router();
  const authenticate = createGatewayProxyAuth({
    gatewayId,
    sharedSecret,
    nonceRepository,
    now: () => now().getTime(),
  });
  const limiter = rateLimit({
    windowMs: 60 * 1000,
    limit: 120,
    standardHeaders: "draft-8",
    legacyHeaders: false,
  });

  router.use(limiter, authenticate);

  router.post("/poll", async (request, response, next) => {
    try {
      const body = request.body;
      if (
        !isRecord(body) ||
        body.gatewayId !== gatewayId ||
        (body.routerHealth !== undefined && !Array.isArray(body.routerHealth))
      ) {
        throw new HttpError(400, "Invalid management proxy poll request.");
      }

      const routerHealth = (body.routerHealth ?? []).slice(0, 128);
      await proxyHealthStore.recordPoll({
        gatewayId,
        pollIntervalMs: Number.isSafeInteger(body.pollIntervalMs) ? body.pollIntervalMs : pollIntervalMs,
        routerHealth,
      });

      const currentTime = now();
      if (typeof onRouterAuthenticated === "function") {
        for (const item of routerHealth) {
          const clean = sanitizeHealthReport(item);
          if (clean && clean.managementConnectionStatus === "connected" && clean.routerOsStatus === "authenticated") {
            await onRouterAuthenticated(clean.routerId, currentTime).catch(() => {});
          }
        }
      }

      const claimed = typeof commandRepository.claimForGateway === "function"
        ? await commandRepository.claimForGateway({
            gatewayId,
            nowDate: currentTime,
            leaseDurationMs,
            limit: batchLimit,
          })
        : [];

      response.json({
        nextPollMs: pollIntervalMs,
        commands: claimed.map((cmd) => ({
          commandId: cmd.commandId,
          routerId: cmd.routerId ? String(cmd.routerId) : null,
          routerIdentity: cmd.routerIdentity ?? null,
          tunnelAddress: cmd.tunnelAddress ?? null,
          gatewayId: cmd.gatewayId ?? gatewayId,
          operation: cmd.operation,
          encryptedPayload: cmd.encryptedPayload,
          leaseExpiresAt: cmd.leaseExpiresAt ? new Date(cmd.leaseExpiresAt).toISOString() : null,
          expiresAt: cmd.expiresAt ? new Date(cmd.expiresAt).toISOString() : null,
        })),
      });
    } catch (error) {
      next(error);
    }
  });

  router.post("/commands/:commandId/result", async (request, response, next) => {
    try {
      const commandId = typeof request.params.commandId === "string"
        ? request.params.commandId.trim()
        : "";
      if (!COMMAND_ID_PATTERN.test(commandId)) {
        throw new HttpError(400, "Invalid router command identifier.");
      }
      const body = request.body;
      if (
        !isRecord(body) ||
        body.gatewayId !== gatewayId ||
        !ALLOWED_RESULT_STATUSES.has(body.status) ||
        typeof body.routerId !== "string" ||
        !ROUTER_ID_PATTERN.test(body.routerId)
      ) {
        throw new HttpError(400, "Invalid management proxy command result.");
      }
      if (body.routerIdentity !== undefined && body.routerIdentity !== null && !UUID_PATTERN.test(body.routerIdentity)) {
        throw new HttpError(400, "Invalid routerIdentity in command result.");
      }

      const isUncertain = body.status === "uncertain" || Boolean(body.uncertain);
      const outcome = await commandRepository.complete(commandId, {
        routerId: body.routerId.toLowerCase(),
        routerIdentity: body.routerIdentity ?? null,
        gatewayId,
        status: isUncertain ? "uncertain" : body.status,
        result: body.result !== undefined && body.result !== null ? scrubOperationData(body.result) : null,
        error: typeof body.error === "string" ? body.error.slice(0, 300) : null,
        errorCode: typeof body.errorCode === "string" ? body.errorCode.slice(0, 80) : null,
        uncertain: isUncertain,
        reconciliationStatus: isUncertain ? "pending" : "not_needed",
        nowDate: now(),
      });

      if (!outcome.ok) {
        const statusCode =
          outcome.reason === "not_found"
            ? 404
            : outcome.reason === "router_mismatch" ||
                outcome.reason === "router_identity_mismatch" ||
                outcome.reason === "gateway_mismatch" ||
                outcome.reason === "site_mismatch"
              ? 403
              : 409;
        throw new HttpError(statusCode, `Command completion rejected: ${outcome.reason}.`);
      }

      response.json({
        ok: true,
        commandId,
        status: outcome.record.status,
      });
    } catch (error) {
      next(error);
    }
  });

  return router;
}
