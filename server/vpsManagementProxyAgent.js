import { lstat, readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { isIP } from "node:net";
import { pathToFileURL } from "node:url";
import { decryptOperationPayload } from "./durableRouterOperations.js";
import { signGatewayProxyRequest } from "./gatewayProxyTransport.js";
import { createMikroTikService } from "./mikrotikService.js";
import { executeRouterCommand, sanitizeRouterCommandResult } from "./routerCommands.js";

/**
 * Runnable VPS-side Management Proxy Daemon (Decisions A, B, C, D, E, F, G).
 *
 * Security invariants:
 * - Zero Linux capabilities required; no inbound public ports.
 * - Reads ONLY the sanitized peer snapshot written by gatewayAgent.js (Decision B).
 * - Loads per-router RouterOS API credentials from a VPS-local 0600 file (Decision A).
 * - Validates RouterOS www-ssl:8443 using the private internal CA public cert (Decision C).
 * - Signs Render HTTPS requests with dedicated ROUTER_GATEWAY_PROXY_SHARED_SECRET (Decision D).
 * - Adaptive 15s poll interval, 10s per-request timeout, jittered backoff to 60s (Decision E).
 */

export const DEFAULT_POLL_BASE_MS = 15_000;
export const DEFAULT_POLL_TIMEOUT_MS = 10_000;
export const DEFAULT_POLL_MAX_MS = 60_000;
export const BACKOFF_MULTIPLIER = 1.5;

const ROUTER_ID_PATTERN = /^[a-f\d]{24}$/i;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Decision E: Computes adaptive Starlink polling delay with jittered
 * exponential backoff (15s -> 22s -> 34s -> 50s -> 60s cap, +-20% jitter).
 */
export function computeAdaptivePollDelayMs({
  consecutiveFailures = 0,
  baseMs = DEFAULT_POLL_BASE_MS,
  maxMs = DEFAULT_POLL_MAX_MS,
  jitterRatio = 0.2,
  randomFn = Math.random,
} = {}) {
  if (consecutiveFailures <= 0) return baseMs;
  const raw = Math.min(maxMs, Math.round(baseMs * (BACKOFF_MULTIPLIER ** consecutiveFailures)));
  const spread = raw * jitterRatio;
  const offset = (randomFn() * 2 - 1) * spread;
  return Math.max(1_000, Math.round(raw + offset));
}

/**
 * Decision B: Reads the sanitized, read-only peer-state snapshot written by
 * gatewayAgent.js. Fails closed if malformed or missing.
 */
export async function loadSanitizedPeerSnapshot(filePath, { enforcePermissions = process.platform === "linux" } = {}) {
  const resolved = resolve(filePath);
  const info = await lstat(resolved);
  if (!info.isFile() || info.isSymbolicLink()) {
    throw new Error("Sanitized peer snapshot must be a regular file.");
  }
  if (enforcePermissions && (info.mode & 0o002) !== 0) {
    throw new Error("Sanitized peer snapshot must not be world-writable.");
  }
  const parsed = JSON.parse(await readFile(resolved, "utf8"));
  if (!isRecord(parsed) || parsed.version !== 1 || !Array.isArray(parsed.peers)) {
    throw new Error("Sanitized peer snapshot has an unsupported format.");
  }
  const peers = [];
  for (const peer of parsed.peers) {
    if (
      !isRecord(peer) ||
      !UUID_PATTERN.test(peer.routerIdentity ?? "") ||
      typeof peer.tunnelAddress !== "string" ||
      isIP(peer.tunnelAddress) !== 4
    ) {
      continue;
    }
    peers.push({
      routerId: typeof peer.routerId === "string" ? peer.routerId.toLowerCase() : null,
      routerIdentity: peer.routerIdentity,
      tunnelAddress: peer.tunnelAddress,
      status: typeof peer.status === "string" ? peer.status : "unknown",
      lastHandshakeSeconds: Number.isSafeInteger(peer.lastHandshakeSeconds) ? peer.lastHandshakeSeconds : 0,
    });
  }
  return {
    gatewayId: typeof parsed.gatewayId === "string" ? parsed.gatewayId : null,
    updatedAt: typeof parsed.updatedAt === "string" ? parsed.updatedAt : null,
    peers,
  };
}

/**
 * Decision A: Reads VPS-local per-router RouterOS API credentials keyed by routerId.
 * Enforces regular-file check and warns/refuses insecure world-readable modes on POSIX.
 */
export async function loadRouterCredentialStore(filePath, { enforcePermissions = process.platform === "linux" } = {}) {
  const resolved = resolve(filePath);
  const info = await lstat(resolved);
  if (!info.isFile()) {
    throw new Error("Router credential store must be a regular file.");
  }
  if (enforcePermissions && (info.mode & 0o077) !== 0) {
    throw new Error("Router credential store permissions must be 0600 (no group or world access).");
  }
  const parsed = JSON.parse(await readFile(resolved, "utf8"));
  if (!isRecord(parsed) || !isRecord(parsed.routers)) {
    throw new Error("Router credential store must contain a { routers: { [routerId]: ... } } object.");
  }
  const credentials = new Map();
  for (const [routerId, entry] of Object.entries(parsed.routers)) {
    if (!ROUTER_ID_PATTERN.test(routerId) || !isRecord(entry)) continue;
    if (typeof entry.username !== "string" || !entry.username.trim()) continue;
    if (typeof entry.password !== "string" || !entry.password) continue;
    const port = entry.port !== undefined ? Number(entry.port) : 8443;
    if (!Number.isInteger(port) || port < 1 || port > 65535) continue;
    credentials.set(routerId.toLowerCase(), {
      username: entry.username.trim(),
      password: entry.password,
      port,
      wanInterface: typeof entry.wanInterface === "string" ? entry.wanInterface : "ether1",
      lanInterface: typeof entry.lanInterface === "string" ? entry.lanInterface : "bridgeLocal",
      hotspotServer: typeof entry.hotspotServer === "string" ? entry.hotspotServer : "hotspot1",
    });
  }
  return credentials;
}

export function createVpsManagementProxyAgent({
  backendUrl,
  gatewayId,
  proxySharedSecret,
  payloadSecret = null,
  siteId = "vps-proxy",
  peerSnapshotPath = "/var/lib/xlink-gateway-public/peers-snapshot.json",
  credentialsFilePath = "/var/lib/xlink-proxy/router-credentials.json",
  caFile = null,
  enforceStrictTls = false,
  requirePayloadSecret = enforceStrictTls,
  pollIntervalMs = DEFAULT_POLL_BASE_MS,
  requestTimeoutMs = DEFAULT_POLL_TIMEOUT_MS,
  maxBackoffMs = DEFAULT_POLL_MAX_MS,
  fetchImpl = globalThis.fetch,
  loadSnapshotImpl = loadSanitizedPeerSnapshot,
  loadCredentialsImpl = loadRouterCredentialStore,
  createServiceImpl = createMikroTikService,
  sleepImpl = (ms) => new Promise((r) => setTimeout(r, ms)),
  randomFn = Math.random,
  logger = console,
  now = () => new Date(),
} = {}) {
  if (typeof backendUrl !== "string") {
    throw new Error("VPS management proxy requires a backendUrl.");
  }
  const baseUrl = new URL(backendUrl);
  if (
    (baseUrl.protocol !== "https:" && !["localhost", "127.0.0.1"].includes(baseUrl.hostname)) ||
    baseUrl.username ||
    baseUrl.password ||
    baseUrl.search ||
    baseUrl.hash
  ) {
    throw new Error("VPS management proxy backendUrl must be an HTTPS origin.");
  }
  if (typeof gatewayId !== "string" || !/^[A-Za-z0-9_-]{1,100}$/.test(gatewayId)) {
    throw new Error("VPS management proxy requires a valid gatewayId.");
  }
  if (typeof proxySharedSecret !== "string" || proxySharedSecret.length < 32) {
    throw new Error("VPS management proxy requires ROUTER_GATEWAY_PROXY_SHARED_SECRET (32+ chars).");
  }
  if (enforceStrictTls && (typeof caFile !== "string" || !caFile.trim())) {
    throw new Error("VPS management proxy requires ROUTER_GATEWAY_PROXY_CA_FILE for internal CA TLS verification.");
  }
  if (requirePayloadSecret && (typeof payloadSecret !== "string" || payloadSecret.length < 32)) {
    throw new Error("VPS management proxy requires ACCESS_CREDENTIAL_ENCRYPTION_KEY (32+ chars).");
  }

  let stopped = false;
  let consecutiveFailures = 0;

  async function sendSigned(path, body) {
    const signed = signGatewayProxyRequest({
      secret: proxySharedSecret,
      gatewayId,
      method: "POST",
      path,
      body,
      timestamp: now().getTime(),
    });
    const response = await fetchImpl(new URL(path, baseUrl), {
      method: "POST",
      headers: signed.headers,
      body: signed.body,
      signal: AbortSignal.timeout(requestTimeoutMs),
    });
    if (!response.ok) {
      const error = new Error(`Management proxy backend returned HTTP ${response.status}.`);
      error.status = response.status;
      throw error;
    }
    return response.json();
  }

  function findVerifiedPeer(snapshot, command) {
    return snapshot.peers.find((peer) => {
      if (peer.routerIdentity !== command.routerIdentity) return false;
      if (peer.tunnelAddress !== command.tunnelAddress) return false;
      if (peer.routerId && command.routerId && peer.routerId !== String(command.routerId).toLowerCase()) {
        return false;
      }
      if (peer.status === "revoked") return false;
      return true;
    }) ?? null;
  }

  async function executeCommand(command, snapshot, credentials) {
    const routerId = String(command.routerId ?? "").toLowerCase();
    const verifiedPeer = findVerifiedPeer(snapshot, command);
    if (!verifiedPeer) {
      return {
        gatewayId,
        routerId,
        routerIdentity: command.routerIdentity ?? null,
        status: "failed",
        uncertain: false,
        errorCode: "peer_ownership_unverified",
        error: "Target peer is missing or unverified in the sanitized gateway peer snapshot.",
        result: null,
      };
    }

    const cred = credentials.get(routerId);
    if (!cred) {
      return {
        gatewayId,
        routerId,
        routerIdentity: command.routerIdentity ?? null,
        status: "failed",
        uncertain: false,
        errorCode: "credentials_missing",
        error: "No VPS-local RouterOS API credentials configured for this routerId.",
        result: null,
      };
    }

    let payload = command.payload;
    if (payload === undefined && command.encryptedPayload) {
      if (typeof payloadSecret !== "string" || payloadSecret.length < 32) {
        return {
          gatewayId,
          routerId,
          routerIdentity: command.routerIdentity ?? null,
          status: "failed",
          uncertain: false,
          errorCode: "payload_secret_missing",
          error: "Proxy payload decryption secret is not configured.",
          result: null,
        };
      }
      try {
        payload = decryptOperationPayload(command.encryptedPayload, payloadSecret, {
          siteId,
          routerId,
          commandId: command.commandId,
          operation: command.operation,
        });
      } catch {
        return {
          gatewayId,
          routerId,
          routerIdentity: command.routerIdentity ?? null,
          status: "failed",
          uncertain: false,
          errorCode: "payload_decryption_failed",
          error: "Unable to decrypt command payload; verify ACCESS_CREDENTIAL_ENCRYPTION_KEY and ROUTER_GATEWAY_PROXY_SITE_ID.",
          result: null,
        };
      }
    }

    const service = createServiceImpl({
      host: verifiedPeer.tunnelAddress,
      port: String(cred.port),
      username: cred.username,
      password: cred.password,
      useTls: true,
      caFile: caFile || undefined,
      wanInterface: cred.wanInterface,
      lanInterface: cred.lanInterface,
      hotspotServer: cred.hotspotServer,
    });

    try {
      const rawResult = await executeRouterCommand(service, command.operation, payload ?? {});
      return {
        gatewayId,
        routerId,
        routerIdentity: command.routerIdentity ?? null,
        status: "succeeded",
        uncertain: false,
        errorCode: null,
        error: null,
        result: sanitizeRouterCommandResult(rawResult),
      };
    } catch (error) {
      const isTimeout = error?.diagnosticCode === "CONNECTION_TIMEOUT" || /timed out/i.test(error?.message ?? "");
      const errorCode =
        error?.routerState === "authentication_failed"
          ? "authentication_failed"
          : error?.routerState === "certificate_error"
            ? "certificate_error"
            : isTimeout
              ? "timeout"
              : "execution_failed";
      return {
        gatewayId,
        routerId,
        routerIdentity: command.routerIdentity ?? null,
        status: isTimeout ? "uncertain" : "failed",
        uncertain: isTimeout,
        errorCode,
        error: typeof error?.message === "string" ? error.message.slice(0, 300) : "RouterOS command failed.",
        result: null,
      };
    }
  }

  async function probeRouterHealth(snapshot, credentials) {
    const reports = [];
    for (const peer of snapshot.peers) {
      if (!peer.routerId || peer.status === "revoked") continue;
      const cred = credentials.get(peer.routerId);
      if (!cred) {
        reports.push({
          routerId: peer.routerId,
          tunnelAddress: peer.tunnelAddress,
          managementConnectionStatus: "disconnected",
          routerOsStatus: "unavailable",
          lastCheckedAt: now().toISOString(),
        });
        continue;
      }
      const service = createServiceImpl({
        host: peer.tunnelAddress,
        port: String(cred.port),
        username: cred.username,
        password: cred.password,
        useTls: true,
        caFile: caFile || undefined,
        wanInterface: cred.wanInterface,
        lanInterface: cred.lanInterface,
        hotspotServer: cred.hotspotServer,
      });
      try {
        const status = typeof service.probeHealth === "function"
          ? await service.probeHealth()
          : await service.getRouterStatus();
        reports.push({
          routerId: peer.routerId,
          tunnelAddress: peer.tunnelAddress,
          managementConnectionStatus: status?.connected ? "connected" : "disconnected",
          routerOsStatus: status?.connected ? "authenticated" : (status?.routerState ?? "disconnected"),
          lastCheckedAt: now().toISOString(),
        });
      } catch (error) {
        reports.push({
          routerId: peer.routerId,
          tunnelAddress: peer.tunnelAddress,
          managementConnectionStatus:
            error?.routerState === "authentication_failed" || error?.routerState === "certificate_error"
              ? "connected"
              : "disconnected",
          routerOsStatus:
            error?.routerState === "authentication_failed" || error?.routerState === "certificate_error"
              ? error.routerState
              : /timed out/i.test(error?.message ?? "")
                ? "timeout"
                : "disconnected",
          lastCheckedAt: now().toISOString(),
        });
      }
    }
    return reports;
  }

  async function pollOnce() {
    const [snapshot, credentials] = await Promise.all([
      loadSnapshotImpl(peerSnapshotPath),
      loadCredentialsImpl(credentialsFilePath),
    ]);
    const routerHealth = await probeRouterHealth(snapshot, credentials);
    const pollResponse = await sendSigned("/api/router-gateway/management/poll", {
      gatewayId,
      pollIntervalMs,
      routerHealth,
    });
    const commands = Array.isArray(pollResponse?.commands) ? pollResponse.commands : [];
    const results = [];
    let deliveryError = null;
    for (const command of commands) {
      let outcome;
      try {
        outcome = await executeCommand(command, snapshot, credentials);
      } catch (error) {
        logger.warn("XLINK VPS management proxy command execution threw unexpectedly.", {
          commandId: command?.commandId ?? null,
          error: error instanceof Error ? error.name : "Error",
        });
        outcome = {
          gatewayId,
          routerId: String(command?.routerId ?? "").toLowerCase(),
          routerIdentity: command?.routerIdentity ?? null,
          status: "uncertain",
          uncertain: true,
          errorCode: "proxy_internal_error",
          error: "Proxy encountered an unexpected internal error before confirming completion.",
          result: null,
        };
      }
      try {
        await sendSigned(
          `/api/router-gateway/management/commands/${encodeURIComponent(command.commandId)}/result`,
          outcome,
        );
        results.push({ commandId: command.commandId, status: outcome.status });
      } catch (error) {
        logger.warn("XLINK VPS management proxy failed to report command result.", {
          commandId: command?.commandId ?? null,
          status: error?.status ?? null,
          error: error instanceof Error ? error.name : "Error",
        });
        deliveryError = deliveryError ?? error;
      }
    }
    if (deliveryError) {
      throw deliveryError;
    }
    return {
      peersChecked: routerHealth.length,
      commandsProcessed: results.length,
      results,
    };
  }

  async function run() {
    while (!stopped) {
      try {
        await pollOnce();
        consecutiveFailures = 0;
        await sleepImpl(pollIntervalMs);
      } catch (error) {
        consecutiveFailures += 1;
        const delayMs = computeAdaptivePollDelayMs({
          consecutiveFailures,
          baseMs: pollIntervalMs,
          maxMs: maxBackoffMs,
          randomFn,
        });
        logger.warn("XLINK VPS management proxy retrying.", {
          delayMs,
          consecutiveFailures,
          error: error instanceof Error ? error.name : "Error",
        });
        await sleepImpl(delayMs);
      }
    }
  }

  return {
    pollOnce,
    run,
    stop() {
      stopped = true;
    },
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  if (process.platform !== "linux") {
    throw new Error("The VPS management proxy daemon must run on Linux.");
  }
  const agent = createVpsManagementProxyAgent({
    backendUrl: process.env.ROUTER_GATEWAY_BACKEND_URL,
    gatewayId: process.env.ROUTER_GATEWAY_ID,
    proxySharedSecret: process.env.ROUTER_GATEWAY_PROXY_SHARED_SECRET,
    payloadSecret: process.env.ACCESS_CREDENTIAL_ENCRYPTION_KEY,
    siteId: process.env.ROUTER_GATEWAY_PROXY_SITE_ID ?? process.env.ROUTER_CONNECTOR_SITE_ID ?? "vps-proxy",
    peerSnapshotPath: process.env.ROUTER_GATEWAY_PEER_SNAPSHOT_PATH ?? "/var/lib/xlink-gateway-public/peers-snapshot.json",
    credentialsFilePath: process.env.ROUTER_GATEWAY_PROXY_CREDENTIALS_FILE ?? "/var/lib/xlink-proxy/router-credentials.json",
    caFile: process.env.ROUTER_GATEWAY_PROXY_CA_FILE ?? null,
    enforceStrictTls: true,
    requirePayloadSecret: true,
  });
  for (const signal of ["SIGINT", "SIGTERM"]) {
    process.on(signal, () => agent.stop());
  }
  agent.run().catch((error) => {
    console.error("VPS management proxy stopped.", { error: error instanceof Error ? error.name : "Error" });
    process.exitCode = 1;
  });
}
