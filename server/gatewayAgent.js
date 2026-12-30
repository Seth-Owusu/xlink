import { randomUUID } from "node:crypto";
import { execFile as execFileCallback } from "node:child_process";
import { chmod, lstat, mkdir, open, readFile, rename, statfs, unlink } from "node:fs/promises";
import os from "node:os";
import { dirname, resolve } from "node:path";
import { promisify } from "node:util";
import { isIP } from "node:net";
import { pathToFileURL } from "node:url";
import { signRouterGatewayRequest } from "./routerGateway.js";

const execFile = promisify(execFileCallback);
const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const publicKeyPattern = /^[A-Za-z0-9+/]{43}=$/;
const errorCodes = new Set([
  "wg_command_failed",
  "verification_failed",
  "interface_mismatch",
  "peer_configuration_mismatch",
  "peer_ownership_unverified",
]);

function isValidPublicKey(value) {
  return typeof value === "string" &&
    publicKeyPattern.test(value) &&
    Buffer.from(value, "base64").toString("base64") === value;
}

function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function ownershipError(message = "WireGuard peer ownership could not be verified.") {
  const error = new Error(message);
  error.code = "peer_ownership_unverified";
  return error;
}

function sameManagedPeer(left, right) {
  return left.routerIdentity === right.routerIdentity &&
    left.publicKey === right.publicKey &&
    left.tunnelAddress === right.tunnelAddress &&
    left.allowedIps.length === right.allowedIps.length &&
    left.allowedIps.every((allowedIp, index) => allowedIp === right.allowedIps[index]);
}

function validateManagedPeer(peer) {
  if (
    !isRecord(peer) ||
    Object.keys(peer).some((key) =>
      !["routerIdentity", "publicKey", "tunnelAddress", "allowedIps"].includes(key)
    ) ||
    !uuidPattern.test(peer.routerIdentity ?? "") ||
    !isValidPublicKey(peer.publicKey) ||
    typeof peer.tunnelAddress !== "string" ||
    isIP(peer.tunnelAddress) !== 4 ||
    !Array.isArray(peer.allowedIps) ||
    peer.allowedIps.length !== 1 ||
    peer.allowedIps[0] !== `${peer.tunnelAddress}/32`
  ) {
    throw new Error("Gateway backend returned an invalid managed peer.");
  }
  return {
    routerIdentity: peer.routerIdentity,
    publicKey: peer.publicKey,
    tunnelAddress: peer.tunnelAddress,
    allowedIps: peer.allowedIps,
  };
}

export function createJsonPeerStateStore({
  filePath = "/var/lib/xlink-gateway/peers.json",
} = {}) {
  const resolvedPath = resolve(filePath);

  async function readPeers() {
    const directory = dirname(resolvedPath);
    let fileInfo;
    try {
      fileInfo = await lstat(resolvedPath);
    } catch (error) {
      if (error?.code === "ENOENT") {
        try {
          await mkdir(directory, { recursive: true, mode: 0o700 });
          await chmod(directory, 0o700);
        } catch {
          throw ownershipError("Unable to secure the gateway peer ownership state directory.");
        }
        return [];
      }
      throw ownershipError("Unable to inspect the gateway peer ownership state.");
    }
    if (!fileInfo.isFile()) {
      throw ownershipError("The gateway peer ownership state must be a regular file.");
    }
    try {
      await chmod(directory, 0o700);
      await chmod(resolvedPath, 0o600);
    } catch {
      throw ownershipError("Unable to secure the gateway peer ownership state.");
    }

    let text;
    try {
      text = await readFile(resolvedPath, "utf8");
    } catch (error) {
      throw ownershipError("Unable to read the gateway peer ownership state.");
    }
    let value;
    try {
      value = JSON.parse(text);
    } catch {
      throw ownershipError("The gateway peer ownership state is invalid.");
    }
    if (
      !isRecord(value) ||
      value.version !== 1 ||
      !Array.isArray(value.peers) ||
      value.peers.length > 512
    ) {
      throw ownershipError("The gateway peer ownership state has an unsupported format.");
    }
    let peers;
    try {
      peers = value.peers.map(validateManagedPeer);
    } catch {
      throw ownershipError("The gateway peer ownership state contains an invalid peer.");
    }
    if (
      new Set(peers.map((peer) => peer.routerIdentity)).size !== peers.length ||
      new Set(peers.map((peer) => peer.publicKey)).size !== peers.length ||
      new Set(peers.map((peer) => peer.tunnelAddress)).size !== peers.length
    ) {
      throw ownershipError("The gateway peer ownership state contains duplicate assignments.");
    }
    return peers;
  }

  async function writePeers(peers) {
    const directory = dirname(resolvedPath);
    await mkdir(directory, { recursive: true, mode: 0o700 });
    await chmod(directory, 0o700);
    const temporaryPath = `${resolvedPath}.${process.pid}.${randomUUID()}.tmp`;
    try {
      const handle = await open(temporaryPath, "wx", 0o600);
      try {
        await handle.writeFile(JSON.stringify({ version: 1, peers }), "utf8");
        await handle.sync();
      } finally {
        await handle.close();
      }
      await rename(temporaryPath, resolvedPath);
      await chmod(resolvedPath, 0o600);
    } catch (error) {
      try {
        await unlink(temporaryPath);
      } catch (cleanupError) {
        if (cleanupError?.code !== "ENOENT") throw cleanupError;
      }
      throw ownershipError("Unable to persist the gateway peer ownership state.");
    }
  }

  return {
    list: readPeers,
    async upsert(peer) {
      const value = validateManagedPeer(peer);
      const peers = await readPeers();
      const conflictingAssignments = peers.filter((item) =>
        item.routerIdentity === value.routerIdentity ||
        item.publicKey === value.publicKey ||
        item.tunnelAddress === value.tunnelAddress
      );
      if (conflictingAssignments.length > 0) {
        if (
          conflictingAssignments.length === 1 &&
          sameManagedPeer(conflictingAssignments[0], value)
        ) {
          return;
        }
        throw ownershipError("The requested peer conflicts with existing XLINK ownership state.");
      }
      await writePeers([...peers, value]);
    },
    async remove(peer) {
      const value = validateManagedPeer(peer);
      const peers = await readPeers();
      const index = peers.findIndex((item) => sameManagedPeer(item, value));
      if (index < 0) {
        throw ownershipError("The peer is not present in XLINK ownership state.");
      }
      await writePeers(peers.filter((_item, itemIndex) => itemIndex !== index));
    },
  };
}

/**
 * Decision B: Atomically writes a sanitized, read-only peer-state snapshot
 * containing only ownership/routing metadata (zero WireGuard public/private keys)
 * so the separate unprivileged VPS management proxy can verify peers fail-closed.
 */
export const DEFAULT_PRIVATE_PEER_STATE_PATH = "/var/lib/xlink-gateway/peers.json";
export const DEFAULT_SANITIZED_PEER_SNAPSHOT_PATH = "/var/lib/xlink-gateway-public/peers-snapshot.json";

export function createSanitizedPeerSnapshotWriter({
  filePath = DEFAULT_SANITIZED_PEER_SNAPSHOT_PATH,
  privateStatePath = DEFAULT_PRIVATE_PEER_STATE_PATH,
  mode = 0o640,
  directoryMode = 0o750,
} = {}) {
  const resolvedPath = resolve(filePath);
  const resolvedSnapshotDir = dirname(resolvedPath);
  if (privateStatePath) {
    const resolvedPrivateDir = dirname(resolve(privateStatePath));
    if (resolvedSnapshotDir === resolvedPrivateDir) {
      throw new Error(
        "Sanitized peer snapshot must NOT share a directory with the private 0700 peers.json state file. Use /var/lib/xlink-gateway-public/peers-snapshot.json.",
      );
    }
  }
  return {
    async write({ gatewayId, interfaceName, peers, peerDirectory = [] }) {
      const directoryMap = new Map();
      if (Array.isArray(peerDirectory)) {
        for (const entry of peerDirectory) {
          if (isRecord(entry) && typeof entry.routerIdentity === "string") {
            directoryMap.set(entry.routerIdentity, {
              routerId: typeof entry.routerId === "string" ? entry.routerId : null,
              status: typeof entry.status === "string" ? entry.status : "unknown",
            });
          }
        }
      }
      const sanitizedPeers = [];
      for (const peer of peers) {
        const meta = directoryMap.get(peer.routerIdentity);
        sanitizedPeers.push({
          routerId: meta?.routerId ?? null,
          routerIdentity: peer.routerIdentity,
          tunnelAddress: peer.tunnelAddress,
          status: meta?.status ?? "provisioned",
          lastHandshakeSeconds: Number.isSafeInteger(peer.latestHandshakeSeconds)
            ? peer.latestHandshakeSeconds
            : 0,
        });
      }
      const directory = dirname(resolvedPath);
      await mkdir(directory, { recursive: true, mode: directoryMode });
      await chmod(directory, directoryMode);
      const temporaryPath = `${resolvedPath}.${process.pid}.${randomUUID()}.tmp`;
      const payload = JSON.stringify({
        version: 1,
        gatewayId,
        interfaceName,
        updatedAt: new Date().toISOString(),
        peers: sanitizedPeers,
      });
      try {
        const handle = await open(temporaryPath, "wx", mode);
        try {
          await handle.writeFile(payload, "utf8");
          await handle.sync();
        } finally {
          await handle.close();
        }
        await rename(temporaryPath, resolvedPath);
        await chmod(resolvedPath, mode);
      } catch (error) {
        try {
          await unlink(temporaryPath);
        } catch (cleanupError) {
          if (cleanupError?.code !== "ENOENT") throw cleanupError;
        }
        throw error;
      }
      return { peerCount: sanitizedPeers.length, filePath: resolvedPath };
    },
  };
}

function parseTabularOutput(output, expectedColumns) {
  const rows = new Map();
  for (const line of output.trim().split(/\r?\n/).filter(Boolean)) {
    const columns = line.split("\t");
    if (columns.length !== expectedColumns || !isValidPublicKey(columns[0])) {
      throw new Error("WireGuard returned an invalid peer status row.");
    }
    rows.set(columns[0], columns.slice(1));
  }
  return rows;
}

function parseAllowedIps(output) {
  const entries = parseTabularOutput(output, 2);
  return new Map([...entries].map(([key, [value]]) => [
    key,
    value === "(none)" || value === "" ? [] : value.split(","),
  ]));
}

export async function executeWireGuard(binary, args, execFileImpl = execFile) {
  try {
    const { stdout } = await execFileImpl(binary, args, {
      encoding: "utf8",
      timeout: 10_000,
      maxBuffer: 128 * 1024,
      windowsHide: true,
    });
    return String(stdout ?? "").trim();
  } catch (error) {
    const failure = new Error("WireGuard command failed.");
    failure.code = "wg_command_failed";
    throw failure;
  }
}

export function createWireGuardController({
  interfaceName,
  expectedGatewayPublicKey,
  peerStateStore = createJsonPeerStateStore(),
  execFileImpl = execFile,
  binary = "wg",
} = {}) {
  if (
    typeof interfaceName !== "string" ||
    !/^[A-Za-z0-9_.-]{1,15}$/.test(interfaceName) ||
    !isValidPublicKey(expectedGatewayPublicKey) ||
    typeof peerStateStore?.list !== "function" ||
    typeof peerStateStore?.upsert !== "function" ||
    typeof peerStateStore?.remove !== "function"
  ) {
    throw new Error("A valid WireGuard interface, gateway public key, and peer ownership store are required.");
  }

  async function run(args) {
    return executeWireGuard(binary, args, execFileImpl);
  }

  async function verifyInterface() {
    const actualKey = await run(["show", interfaceName, "public-key"]);
    if (actualKey !== expectedGatewayPublicKey) {
      const error = new Error("WireGuard interface identity mismatch.");
      error.code = "interface_mismatch";
      throw error;
    }
    return actualKey;
  }

  async function readSnapshot() {
    const gatewayPublicKey = await verifyInterface();
    const [peerOutput, allowedOutput, handshakeOutput, transferOutput] = await Promise.all([
      run(["show", interfaceName, "peers"]),
      run(["show", interfaceName, "allowed-ips"]),
      run(["show", interfaceName, "latest-handshakes"]),
      run(["show", interfaceName, "transfer"]),
    ]);
    const allowed = parseAllowedIps(allowedOutput);
    const handshakes = parseTabularOutput(handshakeOutput, 2);
    const transfers = parseTabularOutput(transferOutput, 3);
    const peers = peerOutput.split(/\r?\n/).filter(Boolean);
    const peerRows = [];
    for (const publicKey of peers) {
      if (!isValidPublicKey(publicKey)) {
        throw new Error("WireGuard returned an invalid peer public key.");
      }
      const latestHandshakeSeconds = Number(handshakes.get(publicKey)?.[0] ?? 0);
      const rxBytes = Number(transfers.get(publicKey)?.[0] ?? 0);
      const txBytes = Number(transfers.get(publicKey)?.[1] ?? 0);
      if (
        !Number.isSafeInteger(latestHandshakeSeconds) ||
        latestHandshakeSeconds < 0 ||
        !Number.isSafeInteger(rxBytes) ||
        rxBytes < 0 ||
        !Number.isSafeInteger(txBytes) ||
        txBytes < 0
      ) {
        throw new Error("WireGuard returned invalid handshake or transfer counters.");
      }
      peerRows.push({
        publicKey,
        allowedIps: allowed.get(publicKey) ?? [],
        latestHandshakeSeconds,
        rxBytes,
        txBytes,
      });
    }
    return {
      interfaceName,
      gatewayPublicKey,
      peers: peerRows,
    };
  }

  async function provision(job) {
    const { publicKey, tunnelAddress, allowedIps } = validateJob(job, "provision");
    const expectedAllowedIp = `${tunnelAddress}/32`;
    if (allowedIps.length !== 1 || allowedIps[0] !== expectedAllowedIp) {
      const error = new Error("Provision job contains an unexpected route.");
      error.code = "peer_configuration_mismatch";
      throw error;
    }
    const managedPeer = {
      routerIdentity: job.routerIdentity,
      publicKey,
      tunnelAddress,
      allowedIps: [expectedAllowedIp],
    };
    const savedPeers = await peerStateStore.list();
    const ownership = savedPeers.find((peer) => sameManagedPeer(peer, managedPeer));
    const conflictingOwnership = savedPeers.some((peer) =>
      peer.routerIdentity === managedPeer.routerIdentity ||
      peer.publicKey === managedPeer.publicKey ||
      peer.tunnelAddress === managedPeer.tunnelAddress
    );
    if (conflictingOwnership && !ownership) {
      throw ownershipError("The job conflicts with existing XLINK peer ownership state.");
    }
    const before = await readSnapshot();
    const actualPeer = before.peers.find((peer) => peer.publicKey === publicKey);
    if (actualPeer && !ownership) {
      throw ownershipError("An existing WireGuard peer is not owned by XLINK.");
    }
    if (before.peers.some((peer) =>
      peer.publicKey !== publicKey && peer.allowedIps.includes(expectedAllowedIp)
    )) {
      const error = new Error("Gateway peer conflicts with an existing WireGuard route.");
      error.code = "peer_configuration_mismatch";
      throw error;
    }
    if (!ownership) await peerStateStore.upsert(managedPeer);
    await run(["set", interfaceName, "peer", publicKey, "allowed-ips", expectedAllowedIp]);
    const snapshot = await readSnapshot();
    const actual = snapshot.peers.find((peer) => peer.publicKey === publicKey);
    if (!actual || actual.allowedIps.length !== 1 || actual.allowedIps[0] !== expectedAllowedIp) {
      const error = new Error("Provisioned WireGuard peer did not match its assigned address.");
      error.code = "verification_failed";
      throw error;
    }
  }

  async function revoke(job) {
    const { publicKey, tunnelAddress, allowedIps } = validateJob(job, "revoke");
    const managedPeer = {
      routerIdentity: job.routerIdentity,
      publicKey,
      tunnelAddress,
      allowedIps,
    };
    const savedPeers = await peerStateStore.list();
    if (!savedPeers.some((peer) => sameManagedPeer(peer, managedPeer))) {
      throw ownershipError("The peer is not present in XLINK ownership state.");
    }
    const before = await readSnapshot();
    const actualPeer = before.peers.find((peer) => peer.publicKey === publicKey);
    if (
      actualPeer &&
      (
        actualPeer.allowedIps.length !== allowedIps.length ||
        !actualPeer.allowedIps.every((allowedIp, index) => allowedIp === allowedIps[index])
      )
    ) {
      throw ownershipError("The live WireGuard peer no longer matches XLINK's recorded allowed IPs.");
    }
    if (actualPeer) {
      await run(["set", interfaceName, "peer", publicKey, "remove"]);
    }
    const after = await readSnapshot();
    if (after.peers.some((peer) => peer.publicKey === publicKey)) {
      const error = new Error("Revoked WireGuard peer is still present.");
      error.code = "verification_failed";
      throw error;
    }
  }

  return {
    verifyInterface,
    readSnapshot,
    provision,
    revoke,
  };
}

function validateJob(job, operation) {
  if (
    !isRecord(job) ||
    job.operation !== operation ||
    !uuidPattern.test(job.jobId ?? "") ||
    !uuidPattern.test(job.routerIdentity ?? "") ||
    !isValidPublicKey(job.publicKey) ||
    typeof job.tunnelAddress !== "string" ||
    isIP(job.tunnelAddress) !== 4 ||
    !Array.isArray(job.allowedIps) ||
    job.allowedIps.length !== 1 ||
    job.allowedIps[0] !== `${job.tunnelAddress}/32`
  ) {
    const error = new Error("Gateway returned an invalid peer job.");
    error.code = "peer_configuration_mismatch";
    throw error;
  }
  return job;
}

export function createRouterGatewayAgent({
  backendUrl,
  gatewayId,
  sharedSecret,
  interfaceName,
  gatewayPublicKey,
  fetchImpl = globalThis.fetch,
  execFileImpl = execFile,
  peerStateStore = createJsonPeerStateStore(),
  peerSnapshotWriter = null,
  wgBinary = "wg",
  sleepImpl = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  logger = console,
} = {}) {
  if (
    typeof backendUrl !== "string" ||
    typeof gatewayId !== "string" ||
    !/^[A-Za-z0-9_-]{1,100}$/.test(gatewayId) ||
    typeof sharedSecret !== "string" ||
    sharedSecret.length < 32 ||
    typeof fetchImpl !== "function"
  ) {
    throw new Error("Gateway backend URL, gateway identity, and protected shared secret are required.");
  }
  const baseUrl = new URL(backendUrl);
  if (
    (baseUrl.protocol !== "https:" && !["localhost", "127.0.0.1"].includes(baseUrl.hostname)) ||
    baseUrl.username ||
    baseUrl.password ||
    baseUrl.search ||
    baseUrl.hash
  ) {
    throw new Error("Gateway backend URL must use HTTPS and must not contain credentials or query parameters.");
  }

  const wireGuard = createWireGuardController({
    interfaceName,
    expectedGatewayPublicKey: gatewayPublicKey,
    peerStateStore,
    execFileImpl,
    binary: wgBinary,
  });
  let stopped = false;
  let consecutiveFailures = 0;

  async function send(path, body) {
    const signed = signRouterGatewayRequest({
      secret: sharedSecret,
      gatewayId,
      method: "POST",
      path,
      body,
    });
    const response = await fetchImpl(new URL(path, baseUrl), {
      method: "POST",
      headers: signed.headers,
      body: signed.body,
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) {
      const error = new Error(`Gateway backend rejected the request (${response.status}).`);
      error.code = response.status;
      throw error;
    }
    const text = await response.text();
    if (!text) return null;
    try {
      return JSON.parse(text);
    } catch {
      throw new Error("Gateway backend returned invalid JSON.");
    }
  }

  async function processJob(job) {
    if (!isRecord(job) || !uuidPattern.test(job.jobId ?? "")) {
      throw new Error("Gateway backend returned an invalid peer job.");
    }
    let result;
    let completedJob = null;
    try {
      if (job.operation === "provision") await wireGuard.provision(job);
      else if (job.operation === "revoke") await wireGuard.revoke(job);
      else throw Object.assign(new Error("Unsupported gateway job."), { code: "peer_configuration_mismatch" });
      result = { success: true };
      completedJob = job.operation === "provision" ? job : null;
    } catch (error) {
      const errorCode = errorCodes.has(error?.code) ? error.code : "wg_command_failed";
      result = { success: false, errorCode };
    }
    await send(`/api/router-gateway/agent/jobs/${encodeURIComponent(job.jobId)}/result`, result);
    return completedJob;
  }

  async function reconcileManagedPeers(backendPeers, provisionedJobs, pendingRevocations) {
    if (!Array.isArray(backendPeers) || !Array.isArray(pendingRevocations)) {
      throw new Error("Gateway backend returned invalid managed peer state.");
    }
    const desired = new Map();
    const desiredKeys = new Set();
    const desiredAddresses = new Set();
    const pendingRevocationIdentities = new Set();
    for (const identity of pendingRevocations) {
      if (!uuidPattern.test(identity ?? "")) {
        throw new Error("Gateway backend returned an invalid pending revocation identity.");
      }
      pendingRevocationIdentities.add(identity);
    }
    for (const rawPeer of backendPeers) {
      const peer = validateManagedPeer(rawPeer);
      if (desired.has(peer.routerIdentity) || desiredKeys.has(peer.publicKey) || desiredAddresses.has(peer.tunnelAddress)) {
        throw new Error("Gateway backend returned duplicate managed peer assignments.");
      }
      desired.set(peer.routerIdentity, peer);
      desiredKeys.add(peer.publicKey);
      desiredAddresses.add(peer.tunnelAddress);
    }
    for (const rawJob of provisionedJobs) {
      const peer = validateManagedPeer({
        routerIdentity: rawJob.routerIdentity,
        publicKey: rawJob.publicKey,
        tunnelAddress: rawJob.tunnelAddress,
        allowedIps: rawJob.allowedIps,
      });
      const existing = desired.get(peer.routerIdentity);
      if (existing) {
        if (
          existing.publicKey !== peer.publicKey ||
          existing.tunnelAddress !== peer.tunnelAddress
        ) {
          throw new Error("Gateway job conflicts with the active peer assignment.");
        }
        continue;
      }
      if (desiredKeys.has(peer.publicKey) || desiredAddresses.has(peer.tunnelAddress)) {
        throw new Error("Gateway job duplicates an active peer assignment.");
      }
      desired.set(peer.routerIdentity, peer);
      desiredKeys.add(peer.publicKey);
      desiredAddresses.add(peer.tunnelAddress);
    }

    const savedPeers = await peerStateStore.list();
    for (const savedPeer of savedPeers) {
      if (pendingRevocationIdentities.has(savedPeer.routerIdentity)) continue;
      const desiredPeer = desired.get(savedPeer.routerIdentity);
      if (
        desiredPeer &&
        desiredPeer.publicKey === savedPeer.publicKey &&
        desiredPeer.tunnelAddress === savedPeer.tunnelAddress
      ) {
        continue;
      }
      await wireGuard.revoke({
        jobId: randomUUID(),
        routerIdentity: savedPeer.routerIdentity,
        operation: "revoke",
        publicKey: savedPeer.publicKey,
        tunnelAddress: savedPeer.tunnelAddress,
        allowedIps: savedPeer.allowedIps,
      });
      await peerStateStore.remove(savedPeer);
    }

    for (const peer of desired.values()) {
      await wireGuard.provision({
        jobId: randomUUID(),
        routerIdentity: peer.routerIdentity,
        operation: "provision",
        publicKey: peer.publicKey,
        tunnelAddress: peer.tunnelAddress,
        allowedIps: peer.allowedIps,
      });
    }
  }

  async function pollOnce() {
    await wireGuard.verifyInterface();
    const result = await send("/api/router-gateway/agent/poll", {});
    if (
      !isRecord(result) ||
      result.gatewayId !== gatewayId ||
      result.interfaceName !== interfaceName ||
      result.gatewayPublicKey !== gatewayPublicKey ||
      !Array.isArray(result.jobs) ||
      !Array.isArray(result.managedPeers) ||
      (result.pendingRevocations !== undefined && !Array.isArray(result.pendingRevocations))
    ) {
      throw new Error("Gateway backend returned invalid provisioning state.");
    }

    const provisionedJobs = [];
    for (const job of result.jobs) {
      const completed = await processJob(job);
      if (completed) provisionedJobs.push(completed);
    }

    await reconcileManagedPeers(
      result.managedPeers,
      provisionedJobs,
      result.pendingRevocations ?? [],
    );
    const snapshot = await wireGuard.readSnapshot();
    const hostMetrics = await collectGatewayHostMetrics(snapshot.peers);
    await send("/api/router-gateway/agent/status", {
      ...snapshot,
      ...(hostMetrics ? { hostMetrics } : {}),
    });
    if (peerSnapshotWriter && typeof peerSnapshotWriter.write === "function") {
      const ownedPeers = await peerStateStore.list();
      const liveByKey = new Map(snapshot.peers.map((p) => [p.publicKey, p]));
      const mergedPeers = ownedPeers.map((owned) => ({
        routerIdentity: owned.routerIdentity,
        tunnelAddress: owned.tunnelAddress,
        latestHandshakeSeconds: liveByKey.get(owned.publicKey)?.latestHandshakeSeconds ?? 0,
      }));
      await peerSnapshotWriter.write({
        gatewayId,
        interfaceName,
        peers: mergedPeers,
        peerDirectory: Array.isArray(result.peerDirectory) ? result.peerDirectory : [],
      });
    }
    return { jobsProcessed: result.jobs.length, peerReports: snapshot.peers.length };
  }

  async function run() {
    while (!stopped) {
      try {
        await pollOnce();
        consecutiveFailures = 0;
        await sleepImpl(5000);
      } catch (error) {
        consecutiveFailures += 1;
        const delay = Math.min(30_000, 1000 * (2 ** Math.min(consecutiveFailures, 5)));
        logger.warn("XLINK WireGuard gateway agent retrying.", {
          delayMs: delay,
          errorCode: errorCodes.has(error?.code) ? error.code : "agent_error",
        });
        await sleepImpl(delay);
      }
    }
  }

  return {
    run,
    pollOnce,
    stop() {
      stopped = true;
    },
  };
}

export async function collectGatewayHostMetrics(peers = [], handshakeTtlSeconds = 120) {
  try {
    const totalMem = os.totalmem();
    const freeMem = os.freemem();
    const usedMem = Math.max(0, totalMem - freeMem);
    const memoryUsagePercent = totalMem > 0 ? Math.round((usedMem / totalMem) * 1000) / 10 : null;
    const cpuCores = Math.max(1, os.cpus()?.length || 1);
    const load1m = os.loadavg?.()?.[0] ?? 0;
    const cpuUsagePercent = Math.round(Math.min(100, Math.max(0, (load1m / cpuCores) * 100)) * 10) / 10;

    let diskTotalBytes = null;
    let diskUsedBytes = null;
    let diskAvailableBytes = null;
    let diskUsagePercent = null;
    if (typeof statfs === "function") {
      try {
        const fsStats = await statfs("/");
        const blockSize = Number(fsStats.bsize || 0);
        const totalBlocks = Number(fsStats.blocks || 0);
        const availBlocks = Number(fsStats.bavail ?? fsStats.bfree ?? 0);
        if (blockSize > 0 && totalBlocks > 0) {
          diskTotalBytes = blockSize * totalBlocks;
          diskAvailableBytes = blockSize * availBlocks;
          diskUsedBytes = Math.max(0, diskTotalBytes - diskAvailableBytes);
          diskUsagePercent = Math.round((diskUsedBytes / diskTotalBytes) * 1000) / 10;
        }
      } catch {
        // Leave disk fields null if statfs is unsupported in runtime.
      }
    }

    const nowSeconds = Math.floor(Date.now() / 1000);
    let activePeers = 0;
    let stalePeers = 0;
    for (const peer of peers) {
      if (peer.latestHandshakeSeconds > 0 && nowSeconds - peer.latestHandshakeSeconds <= handshakeTtlSeconds) {
        activePeers += 1;
      } else if (peer.latestHandshakeSeconds > 0) {
        stalePeers += 1;
      }
    }

    return {
      hostname: os.hostname().slice(0, 128),
      osPlatform: os.platform().slice(0, 40),
      osRelease: os.release().slice(0, 80),
      arch: os.arch().slice(0, 40),
      uptimeSeconds: Math.round(os.uptime()),
      cpuCores,
      loadAverage1m: Math.round(load1m * 100) / 100,
      cpuUsagePercent,
      memoryTotalBytes: totalMem,
      memoryUsedBytes: usedMem,
      memoryUsagePercent,
      diskTotalBytes,
      diskUsedBytes,
      diskAvailableBytes,
      diskUsagePercent,
      activePeers,
      stalePeers,
    };
  } catch {
    return null;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  if (process.platform !== "linux") {
    throw new Error("The WireGuard gateway agent must run on Linux.");
  }
  const agent = createRouterGatewayAgent({
    backendUrl: process.env.ROUTER_GATEWAY_BACKEND_URL,
    gatewayId: process.env.ROUTER_GATEWAY_ID,
    sharedSecret: process.env.ROUTER_GATEWAY_SHARED_SECRET,
    interfaceName: process.env.ROUTER_GATEWAY_INTERFACE ?? "wg0",
    gatewayPublicKey: process.env.ROUTER_GATEWAY_PUBLIC_KEY,
    wgBinary: process.env.ROUTER_GATEWAY_WG_BINARY?.trim() || "/usr/bin/wg",
    peerSnapshotWriter: createSanitizedPeerSnapshotWriter({
      filePath: process.env.ROUTER_GATEWAY_PEER_SNAPSHOT_PATH ?? DEFAULT_SANITIZED_PEER_SNAPSHOT_PATH,
      privateStatePath: DEFAULT_PRIVATE_PEER_STATE_PATH,
    }),
  });
  for (const signal of ["SIGINT", "SIGTERM"]) {
    process.on(signal, () => agent.stop());
  }
  agent.run().catch((error) => {
    console.error("WireGuard gateway agent stopped.", {
      errorCode: error?.code ?? "agent_error",
    });
    process.exitCode = 1;
  });
}
