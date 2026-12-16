import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  randomBytes,
  randomUUID,
  timingSafeEqual,
} from "node:crypto";
import express from "express";
import { rateLimit } from "express-rate-limit";
import { HttpError } from "./errors.js";
import { executeRouterCommand, sanitizeRouterCommandResult, validateRouterCommand } from "./routerCommands.js";

const commandTimeoutMs = 30000;
const heartbeatExpiryMs = 45000;
const authWindowMs = 30000;
const payloadKeyContext = "xlink-router-command-payload-v1";
const operations = [
  "isReady",
  "getRouterStatus",
  "getActiveHotspotUsers",
  "getHotspotUsers",
  "createHotspotUser",
  "findHotspotUser",
  "activateHotspotUser",
  "disconnectHotspotUser",
  "disableHotspotUser",
  "removeHotspotUser",
  "getInterfaceTraffic",
  "detectNetworkConfiguration",
];

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function derivePayloadKey(secret) {
  return createHmac("sha256", secret).update(payloadKeyContext).digest();
}

function commandContext({ siteId, commandId, operation }) {
  return Buffer.from(`${siteId}\n${commandId}\n${operation}`);
}

function encryptPayload(payload, secret, context) {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", derivePayloadKey(secret), iv);
  cipher.setAAD(commandContext(context));
  const ciphertext = Buffer.concat([cipher.update(JSON.stringify(payload), "utf8"), cipher.final()]);
  return {
    iv: iv.toString("base64url"),
    authTag: cipher.getAuthTag().toString("base64url"),
    ciphertext: ciphertext.toString("base64url"),
  };
}

function decryptPayload(encrypted, secret, context) {
  const decipher = createDecipheriv(
    "aes-256-gcm",
    derivePayloadKey(secret),
    Buffer.from(encrypted.iv, "base64url"),
  );
  decipher.setAAD(commandContext(context));
  decipher.setAuthTag(Buffer.from(encrypted.authTag, "base64url"));
  return JSON.parse(Buffer.concat([
    decipher.update(Buffer.from(encrypted.ciphertext, "base64url")),
    decipher.final(),
  ]).toString("utf8"));
}

function safeErrorMessage(error) {
  if (error instanceof HttpError) return error.message.slice(0, 300);
  return "The router command failed.";
}

function signRequest(secret, { timestamp, nonce, method, path, body }) {
  const bodyHash = createHash("sha256").update(body).digest("hex");
  return createHmac("sha256", secret)
    .update(`${timestamp}\n${nonce}\n${method.toUpperCase()}\n${path}\n${bodyHash}`)
    .digest("hex");
}

function isValidSignature(expected, supplied) {
  if (typeof supplied !== "string" || !/^[a-f0-9]{64}$/i.test(supplied)) return false;
  const expectedBuffer = Buffer.from(expected, "hex");
  const suppliedBuffer = Buffer.from(supplied, "hex");
  return expectedBuffer.length === suppliedBuffer.length && timingSafeEqual(expectedBuffer, suppliedBuffer);
}

export function createRouterConnectorAuth({
  siteId,
  sharedSecret,
  nonceRepository,
  now = () => Date.now(),
} = {}) {
  if (
    typeof siteId !== "string" ||
    !/^[A-Za-z0-9_-]{1,100}$/.test(siteId) ||
    typeof sharedSecret !== "string" ||
    sharedSecret.length < 32
  ) {
    throw new Error("ROUTER_CONNECTOR_SITE_ID and a ROUTER_CONNECTOR_SHARED_SECRET of at least 32 characters are required.");
  }

  return async (request, _response, next) => {
    try {
      const timestamp = request.get("x-xlink-timestamp");
      const nonce = request.get("x-xlink-nonce");
      const suppliedSiteId = request.get("x-xlink-site");
      const suppliedSignature = request.get("x-xlink-signature");
      const timestampNumber = Number(timestamp);
      if (
        suppliedSiteId !== siteId ||
        !Number.isSafeInteger(timestampNumber) ||
        Math.abs(now() - timestampNumber) > authWindowMs ||
        typeof nonce !== "string" ||
        !/^[A-Za-z0-9_-]{20,64}$/.test(nonce)
      ) {
        throw new HttpError(401, "Connector authentication failed.");
      }

      const body = JSON.stringify(request.body ?? {});
      const expected = signRequest(sharedSecret, {
        timestamp,
        nonce,
        method: request.method,
        path: request.originalUrl,
        body,
      });
      if (!isValidSignature(expected, suppliedSignature)) {
        throw new HttpError(401, "Connector authentication failed.");
      }

      await nonceRepository.consume(siteId, nonce, new Date(now() + authWindowMs * 2));
      next();
    } catch (error) {
      if (error instanceof HttpError) {
        next(error);
      } else if (error?.code === 11000) {
        next(new HttpError(401, "Connector authentication failed."));
      } else {
        next(error);
      }
    }
  };
}

export function createMemoryRouterCommandRepository({ now = () => new Date() } = {}) {
  const commands = new Map();
  const statuses = new Map();
  const nonces = new Set();
  return {
    async enqueue(command) {
      commands.set(command.commandId, { ...command, status: "queued", result: null, error: null });
      return commands.get(command.commandId);
    },
    async get(commandId) {
      return commands.get(commandId) ?? null;
    },
    async claimNext(siteId) {
      const command = [...commands.values()]
        .filter((entry) => entry.siteId === siteId && entry.status === "queued")
        .sort((left, right) => left.createdAt - right.createdAt)[0];
      if (!command) return null;
      command.status = "running";
      command.claimedAt = now();
      return command;
    },
    async complete(commandId, commandSiteId, { ok, result = null, error = null }) {
      const command = commands.get(commandId);
      if (!command || command.siteId !== commandSiteId || command.status !== "running") return false;
      command.status = ok ? "succeeded" : "failed";
      command.result = result;
      command.error = error;
      command.completedAt = now();
      return true;
    },
    async failQueued(commandId, commandSiteId, error) {
      const command = commands.get(commandId);
      if (!command || command.siteId !== commandSiteId || command.status !== "queued") return false;
      command.status = "failed";
      command.error = error;
      command.completedAt = now();
      return true;
    },
    async expire(commandId, commandSiteId) {
      const command = commands.get(commandId);
      if (command && command.siteId === commandSiteId && ["queued", "running"].includes(command.status)) {
        command.status = "expired";
        command.completedAt = now();
      }
    },
    async recordHeartbeat(siteId, timestamp = now()) {
      const current = statuses.get(siteId);
      const reconnect = !current || new Date(timestamp) - new Date(current.lastSeenAt) > heartbeatExpiryMs;
      const next = {
        siteId,
        connectedAt: reconnect ? timestamp : current.connectedAt,
        lastSeenAt: timestamp,
        lastSuccessfulCommunicationAt: current?.lastSuccessfulCommunicationAt ?? null,
        lastError: current?.lastError ?? null,
      };
      statuses.set(siteId, next);
      return next;
    },
    async recordCommandOutcome(siteId, ok, error = null, timestamp = now()) {
      const status = statuses.get(siteId) ?? {
        siteId,
        connectedAt: timestamp,
        lastSeenAt: timestamp,
        lastSuccessfulCommunicationAt: null,
      };
      status.lastSeenAt = timestamp;
      if (ok) {
        status.lastSuccessfulCommunicationAt = timestamp;
        status.lastError = null;
      } else {
        status.lastError = error;
      }
      statuses.set(siteId, status);
    },
    async getConnectionStatus(siteId) {
      return statuses.get(siteId) ?? null;
    },
    async consume(siteId, nonce) {
      const key = `${siteId}:${nonce}`;
      if (nonces.has(key)) {
        const error = new Error("Duplicate connector nonce.");
        error.code = 11000;
        throw error;
      }
      nonces.add(key);
    },
  };
}

export function createRemoteMikroTikService({
  siteId = process.env.ROUTER_CONNECTOR_SITE_ID,
  sharedSecret = process.env.ROUTER_CONNECTOR_SHARED_SECRET,
  repository,
  timeoutMs = commandTimeoutMs,
  pollIntervalMs = 200,
  now = () => new Date(),
} = {}) {
  if (
    typeof siteId !== "string" ||
    !/^[A-Za-z0-9_-]{1,100}$/.test(siteId) ||
    typeof sharedSecret !== "string" ||
    sharedSecret.length < 32 ||
    !repository
  ) {
    throw new Error("The remote MikroTik connector requires a site ID, shared secret, and command repository.");
  }

  async function invoke(operation, payload = {}) {
    validateRouterCommand(operation, payload);
    const commandId = randomUUID();
    const issuedAt = now();
    const context = { siteId, commandId, operation };
    await repository.enqueue({
      commandId,
      siteId,
      operation,
      encryptedPayload: encryptPayload(payload, sharedSecret, context),
      createdAt: issuedAt,
      expiresAt: new Date(issuedAt.getTime() + timeoutMs * 2),
      purgeAt: new Date(issuedAt.getTime() + 90 * 24 * 60 * 60 * 1000),
    });
    const connection = await repository.getConnectionStatus(siteId);
    if (!connection || now().getTime() - new Date(connection.lastSeenAt).getTime() > heartbeatExpiryMs) {
      await repository.failQueued(commandId, siteId, "The on-site router connector is unavailable.");
      throw new HttpError(503, "The on-site router connector is unavailable.");
    }

    const deadline = now().getTime() + timeoutMs;
    while (now().getTime() < deadline) {
      const command = await repository.get(commandId);
      if (command?.status === "succeeded") return command.result;
      if (command?.status === "failed") throw new HttpError(502, command.error || "The router command failed.");
      if (command?.status === "expired") throw new HttpError(504, "The router command timed out.");
      await sleep(pollIntervalMs);
    }
    await repository.expire(commandId, siteId);
    throw new HttpError(504, "The router command timed out.");
  }

  return {
    isConfigured: () => true,
    async isReady() {
      try {
        return Boolean(await invoke("isReady"));
      } catch {
        return false;
      }
    },
    getRouterStatus: () => invoke("getRouterStatus"),
    getActiveHotspotUsers: () => invoke("getActiveHotspotUsers"),
    getHotspotUsers: () => invoke("getHotspotUsers"),
    createHotspotUser: (args) => invoke("createHotspotUser", args),
    findHotspotUser: (username) => invoke("findHotspotUser", { username }),
    activateHotspotUser: (args) => invoke("activateHotspotUser", args),
    disconnectHotspotUser: (username) => invoke("disconnectHotspotUser", { username }),
    disableHotspotUser: (username) => invoke("disableHotspotUser", { username }),
    removeHotspotUser: (username) => invoke("removeHotspotUser", { username }),
    getInterfaceTraffic: () => invoke("getInterfaceTraffic"),
    detectNetworkConfiguration: () => invoke("detectNetworkConfiguration"),
    async getConnectionInfo() {
      const status = await repository.getConnectionStatus(siteId);
      const currentTime = now().getTime();
      const connected = Boolean(status && currentTime - new Date(status.lastSeenAt).getTime() <= heartbeatExpiryMs);
      return {
        transport: "outbound-agent",
        connectorStatus: connected ? "connected" : "disconnected",
        reconnectionStatus: connected ? "connected" : status ? "reconnecting" : "disconnected",
        connectedAt: connected ? status.connectedAt : null,
        lastSeenAt: status?.lastSeenAt ?? null,
        lastSuccessfulCommunicationAt: status?.lastSuccessfulCommunicationAt ?? null,
        lastError: status?.lastError ?? null,
        uptimeSeconds: connected
          ? Math.max(0, Math.floor((currentTime - new Date(status.connectedAt).getTime()) / 1000))
          : null,
        vpnStatus: "not-used",
      };
    },
  };
}

export function createRouterConnectorRouter({
  siteId,
  sharedSecret,
  repository,
  nonceRepository,
} = {}) {
  const router = express.Router();
  const authenticate = createRouterConnectorAuth({ siteId, sharedSecret, nonceRepository });
  const connectorLimiter = rateLimit({
    windowMs: 60 * 1000,
    limit: 120,
    standardHeaders: "draft-8",
    legacyHeaders: false,
  });
  router.use(connectorLimiter, authenticate);

  router.post("/poll", async (request, response, next) => {
    try {
      if (!isRecord(request.body) || Object.keys(request.body).length !== 0) {
        throw new HttpError(400, "Invalid connector poll request.");
      }
      await repository.recordHeartbeat(siteId);
      const command = await repository.claimNext(siteId);
      if (!command) {
        response.json({ command: null });
        return;
      }
      let payload;
      try {
        payload = validateRouterCommand(
          command.operation,
          decryptPayload(command.encryptedPayload, sharedSecret, command),
        );
      } catch {
        const error = "Stored router command failed integrity validation.";
        await repository.complete(command.commandId, siteId, { ok: false, error });
        await repository.recordCommandOutcome(siteId, false, error);
        throw new HttpError(500, error);
      }
      response.json({
        command: {
          commandId: command.commandId,
          operation: command.operation,
          payload,
        },
      });
    } catch (error) {
      next(error);
    }
  });

  router.post("/commands/:commandId/result", async (request, response, next) => {
    try {
      const { commandId } = request.params;
      const body = request.body;
      if (
        typeof commandId !== "string" ||
        !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(commandId) ||
        !isRecord(body) ||
        Object.keys(body).some((key) => !["ok", "result", "error"].includes(key)) ||
        typeof body.ok !== "boolean" ||
        (body.ok && "error" in body) ||
        (!body.ok && (typeof body.error !== "string" || body.error.length > 300 || "result" in body))
      ) {
        throw new HttpError(400, "Invalid router command result.");
      }
      const resultJson = JSON.stringify(body.result ?? null);
      if (resultJson.length > 65536) throw new HttpError(413, "Router command result is too large.");
      const completed = await repository.complete(commandId, siteId, {
        ok: body.ok,
        result: body.ok ? sanitizeRouterCommandResult(body.result ?? null) : null,
        error: body.ok ? null : body.error,
      });
      if (!completed) throw new HttpError(409, "Router command is no longer active.");
      await repository.recordCommandOutcome(siteId, body.ok, body.ok ? null : body.error);
      response.status(204).end();
    } catch (error) {
      next(error);
    }
  });
  return router;
}

export function createMongoRouterCommandRepository({
  commandModel,
  statusModel,
} = {}) {
  return {
    async enqueue(command) {
      return commandModel.create(command);
    },
    async get(commandId) {
      return commandModel.findOne({ commandId }).lean();
    },
    async claimNext(siteId) {
      return commandModel.findOneAndUpdate(
        { siteId, status: "queued", expiresAt: { $gt: new Date() } },
        { $set: { status: "running", claimedAt: new Date() } },
        { sort: { createdAt: 1 }, returnDocument: "after" },
      ).lean();
    },
    async complete(commandId, commandSiteId, { ok, result, error }) {
      const update = {
        status: ok ? "succeeded" : "failed",
        result,
        error,
        completedAt: new Date(),
      };
      const command = await commandModel.findOneAndUpdate(
        { commandId, siteId: commandSiteId, status: "running" },
        { $set: update },
        { returnDocument: "after" },
      ).lean();
      return Boolean(command);
    },
    async failQueued(commandId, commandSiteId, error) {
      const result = await commandModel.updateOne(
        { commandId, siteId: commandSiteId, status: "queued" },
        { $set: { status: "failed", error, completedAt: new Date() } },
      );
      return result.modifiedCount === 1;
    },
    async expire(commandId, commandSiteId) {
      await commandModel.updateOne(
        { commandId, siteId: commandSiteId, status: { $in: ["queued", "running"] } },
        { $set: { status: "expired", error: "The router command timed out.", completedAt: new Date() } },
      );
    },
    async recordHeartbeat(siteId, timestamp = new Date()) {
      const staleAt = new Date(timestamp.getTime() - heartbeatExpiryMs);
      return statusModel.findOneAndUpdate(
        { siteId },
        [
          {
            $set: {
              siteId,
              connectedAt: {
                $cond: [
                  { $or: [{ $eq: ["$lastSeenAt", null] }, { $lt: ["$lastSeenAt", staleAt] }] },
                  timestamp,
                  "$connectedAt",
                ],
              },
              lastSeenAt: timestamp,
            },
          },
        ],
        { upsert: true, returnDocument: "after", setDefaultsOnInsert: true },
      ).lean();
    },
    async recordCommandOutcome(siteId, ok, error = null, timestamp = new Date()) {
      const update = ok
        ? { lastSuccessfulCommunicationAt: timestamp, lastError: null, lastSeenAt: timestamp }
        : { lastError: error, lastSeenAt: timestamp };
      await statusModel.updateOne(
        { siteId },
        { $set: update, $setOnInsert: { connectedAt: timestamp, siteId } },
        { upsert: true },
      );
    },
    async getConnectionStatus(siteId) {
      return statusModel.findOne({ siteId }).lean();
    },
  };
}

export function createMongoConnectorNonceRepository(nonceModel) {
  return {
    async consume(siteId, nonce, expiresAt) {
      await nonceModel.create({ siteId, nonce, expiresAt });
    },
  };
}

export function signConnectorRequest({ secret, siteId, method, path, body = {}, timestamp = Date.now(), nonce = randomBytes(18).toString("base64url") }) {
  const serializedBody = JSON.stringify(body);
  const signature = signRequest(secret, {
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
      "X-XLINK-Site": siteId,
      "X-XLINK-Timestamp": String(timestamp),
      "X-XLINK-Nonce": nonce,
      "X-XLINK-Signature": signature,
    },
  };
}

export function createOnsiteRouterAgent({
  backendUrl,
  siteId,
  sharedSecret,
  mikroTikService,
  fetchImpl = globalThis.fetch,
  sleepImpl = sleep,
  logger = console,
} = {}) {
  if (!backendUrl || !siteId || !sharedSecret || sharedSecret.length < 32 || !mikroTikService) {
    throw new Error("ROUTER_CONNECTOR_BACKEND_URL, ROUTER_CONNECTOR_SITE_ID, ROUTER_CONNECTOR_SHARED_SECRET, and MikroTik settings are required.");
  }
  const baseUrl = new URL(backendUrl);
  if (baseUrl.protocol !== "https:" && !["localhost", "127.0.0.1"].includes(baseUrl.hostname)) {
    throw new Error("The router connector backend URL must use HTTPS.");
  }
  if (baseUrl.username || baseUrl.password || baseUrl.search || baseUrl.hash) {
    throw new Error("The router connector backend URL must not contain credentials or query parameters.");
  }

  let stopped = false;
  let consecutiveFailures = 0;

  async function send(path, body) {
    const request = signConnectorRequest({
      secret: sharedSecret,
      siteId,
      method: "POST",
      path,
      body,
    });
    const response = await fetchImpl(new URL(path, baseUrl), {
      method: "POST",
      headers: request.headers,
      body: request.body,
      signal: AbortSignal.timeout(10000),
    });
    if (!response.ok) throw new Error(`Connector request failed with status ${response.status}.`);
    return response.status === 204 ? null : response.json();
  }

  async function processCommand(command) {
    if (!isRecord(command) || typeof command.commandId !== "string" || !operations.includes(command.operation)) {
      throw new Error("The backend sent an invalid router command.");
    }
    const resultPath = `/api/connector/commands/${encodeURIComponent(command.commandId)}/result`;
    try {
      const result = await executeRouterCommand(mikroTikService, command.operation, command.payload);
      await send(resultPath, { ok: true, result: sanitizeRouterCommandResult(result ?? null) });
    } catch (error) {
      await send(resultPath, { ok: false, error: safeErrorMessage(error) });
    }
  }

  async function run() {
    while (!stopped) {
      try {
        const { command } = await send("/api/connector/poll", {});
        consecutiveFailures = 0;
        if (command) await processCommand(command);
        else await sleepImpl(1000);
      } catch (error) {
        consecutiveFailures += 1;
        const delay = Math.min(30000, 1000 * (2 ** Math.min(consecutiveFailures, 5)));
        logger.warn("Router connector temporarily unavailable; retrying.", {
          delayMs: delay,
          error: error instanceof Error ? error.message : "unknown",
        });
        await sleepImpl(delay);
      }
    }
  }

  return {
    run,
    stop() {
      stopped = true;
    },
    processCommand,
  };
}
