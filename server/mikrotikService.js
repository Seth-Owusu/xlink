import fs from "node:fs";
import https from "node:https";
import { HttpError } from "./errors.js";

function routerOsEnabled(value) {
  return value === true || String(value).toLowerCase() === "true";
}

function getInterfaceStatus(interfaces, name) {
  const iface = interfaces.find((item) => item?.name === name);
  if (!iface) return "unknown";
  return routerOsEnabled(iface.disabled) || !routerOsEnabled(iface.running) ? "down" : "up";
}

export function createMikroTikService({
  host = process.env.MIKROTIK_HOST,
  port = process.env.MIKROTIK_PORT ?? "8443",
  username = process.env.MIKROTIK_USERNAME,
  password = process.env.MIKROTIK_PASSWORD,
  useTls = process.env.MIKROTIK_USE_TLS !== "false",
  caFile = process.env.MIKROTIK_CA_FILE,
  wanInterface = process.env.MIKROTIK_WAN_INTERFACE ?? "lte1",
  lanInterface = process.env.MIKROTIK_LAN_INTERFACE ?? "bridgeLocal",
  hotspotServer = process.env.MIKROTIK_HOTSPOT_SERVER ?? "hotspot1",
  fetchImpl = null,
} = {}) {
  const configReady = Boolean(host && username && password);

  function createRouterError(status, message, routerState, diagnosticCode) {
    const error = new HttpError(status, message);
    error.routerState = routerState;
    error.diagnosticCode = diagnosticCode;
    return error;
  }

  function baseUrl() {
    if (!configReady) throw new HttpError(503, "The MikroTik connector is not configured.");
    if (process.env.NODE_ENV === "production" && !useTls) {
      throw new HttpError(503, "MikroTik TLS is required in production.");
    }
    if (typeof host !== "string" || !host.trim() || /[/?#]/.test(host)) {
      throw new HttpError(503, "The MikroTik host is invalid.");
    }
    if (!Number.isInteger(Number(port)) || Number(port) < 1 || Number(port) > 65535) {
      throw new HttpError(503, "The MikroTik port is invalid.");
    }
    const protocol = useTls ? "https" : "http";
    const address = host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
    return `${protocol}://${address}:${port}`;
  }

  function headers() {
    return {
      Accept: "application/json",
      Authorization: `Basic ${Buffer.from(`${username}:${password}`, "utf8").toString("base64")}`,
    };
  }

  function nativeHttpsRequest(url, options = {}) {
    return new Promise((resolve, reject) => {
      let ca;
      try {
        if (caFile) ca = fs.readFileSync(caFile);
      } catch (error) {
        error.diagnosticCode = "CA_FILE_UNREADABLE";
        reject(error);
        return;
      }

      const parsed = new URL(url);
      const request = https.request(parsed, {
        method: options.method ?? "GET",
        headers: options.headers,
        ca,
        rejectUnauthorized: true,
        timeout: 10000,
      }, (response) => {
        const chunks = [];
        response.on("data", (chunk) => chunks.push(chunk));
        response.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          resolve(new Response(text, {
            status: response.statusCode ?? 500,
            statusText: response.statusMessage,
          }));
        });
      });
      request.setTimeout(10000, () => request.destroy(new Error("MikroTik REST request timed out.")));
      request.on("error", reject);
      if (options.body) request.write(options.body);
      request.end();
    });
  }

  async function request(path, options = {}) {
    let response;
    try {
      const url = `${baseUrl()}${path}`;
      const requestOptions = {
        ...options,
        headers: {
          ...headers(),
          ...(options.headers ?? {}),
          ...(options.method && options.method !== "GET" ? { "Content-Type": "application/json" } : {}),
        },
        signal: options.signal ?? AbortSignal.timeout(10000),
      };
      response = fetchImpl
        ? await fetchImpl(url, requestOptions)
        : useTls
          ? await nativeHttpsRequest(url, requestOptions)
          : await globalThis.fetch(url, requestOptions);
    } catch (error) {
      if (error?.diagnosticCode === "CA_FILE_UNREADABLE") {
        throw createRouterError(503, "The configured MikroTik CA certificate file could not be read.", "certificate_error", "CA_FILE_UNREADABLE");
      }
      const code = error?.cause?.code ?? error?.code;
      if (code === "ECONNREFUSED") {
        throw createRouterError(503, "MikroTik connection refused; check the RouterOS HTTPS service and port.", "disconnected", "CONNECTION_REFUSED");
      }
      if (code === "ETIMEDOUT" || error?.name === "TimeoutError" || error?.name === "AbortError") {
        throw createRouterError(503, "MikroTik REST request timed out.", "disconnected", "CONNECTION_TIMEOUT");
      }
      if (typeof error?.message === "string" && /timed out/i.test(error.message)) {
        throw createRouterError(503, "MikroTik REST request timed out.", "disconnected", "CONNECTION_TIMEOUT");
      }
      if (code === "ENOTFOUND" || code === "EHOSTUNREACH" || code === "ENETUNREACH") {
        throw createRouterError(503, "MikroTik host is unreachable; check the address and LAN route.", "disconnected", "HOST_UNREACHABLE");
      }
      if (code === "CERT_HAS_EXPIRED" || code === "ERR_TLS_CERT_ALTNAME_INVALID" ||
          code === "UNABLE_TO_VERIFY_LEAF_SIGNATURE" || code === "DEPTH_ZERO_SELF_SIGNED_CERT") {
        throw createRouterError(503, "MikroTik TLS certificate validation failed.", "certificate_error", code);
      }
      throw createRouterError(503, "The MikroTik router is unavailable; RouterOS REST connection failed.", "disconnected", code ?? "CONNECTION_FAILED");
    }
    if (!response.ok) {
      if (response.status === 401 || response.status === 403) {
        throw createRouterError(502, "The MikroTik API account credentials were rejected.", "authentication_failed", "AUTHENTICATION_FAILED");
      }
      if (response.status === 404) {
        throw createRouterError(502, "MikroTik returned HTTP 404; confirm RouterOS REST is enabled at /rest on this HTTPS service.", "disconnected", "REST_NOT_FOUND");
      }
      throw createRouterError(502, `MikroTik REST request failed with HTTP ${response.status}.`, "disconnected", `HTTP_${response.status}`);
    }
    if (response.status === 204) return null;
    const text = await response.text();
    if (!text) return null;
    try {
      return JSON.parse(text);
    } catch {
      throw new HttpError(502, "The MikroTik RouterOS API returned an invalid response.");
    }
  }

  return {
    isConfigured: () => configReady,
    getManagementAddress: () => host ?? null,
    async testConnection() {
      if (!configReady) {
        return {
          connected: false,
          routerState: "not_configured",
          diagnosticCode: "NOT_CONFIGURED",
          message: "MikroTik credentials are not configured.",
        };
      }
      try {
        const status = await this.getRouterStatus();
        return {
          connected: true,
          routerState: "connected",
          diagnosticCode: "AUTHENTICATED",
          message: "RouterOS REST authentication succeeded.",
          status,
        };
      } catch (error) {
        return {
          connected: false,
          routerState: error?.routerState ?? "disconnected",
          diagnosticCode: error?.diagnosticCode ?? "CONNECTION_FAILED",
          message: error instanceof Error ? error.message : "RouterOS connection failed.",
        };
      }
    },
    async isReady() {
      if (!configReady) return false;
      try {
        await request("/rest/system/resource");
        return true;
      } catch {
        return false;
      }
    },
    async probeHealth() {
      const [resource, identity] = await Promise.all([
        request("/rest/system/resource"),
        request("/rest/system/identity"),
      ]);
      return {
        connected: true,
        identity: identity?.name ?? null,
        managementAddress: host,
        routerOsVersion: resource?.version ?? null,
        uptime: resource?.uptime ?? null,
        boardName: resource?.["board-name"] ?? null,
      };
    },
    async getRouterStatus() {
      const [resource, identity, interfacesResult, hotspotServersResult] = await Promise.all([
        request("/rest/system/resource"),
        request("/rest/system/identity"),
        request("/rest/interface"),
        request("/rest/ip/hotspot").catch((error) => {
          if (error?.diagnosticCode === "REST_NOT_FOUND") {
            return { __notConfigured: true };
          }
          throw error;
        }),
      ]);
      const interfaces = Array.isArray(interfacesResult) ? interfacesResult : [];
      const hotspotNotConfigured = Boolean(hotspotServersResult?.__notConfigured);
      const hotspotServers = Array.isArray(hotspotServersResult) ? hotspotServersResult : [];
      const server = hotspotServers.find((item) => item?.name === hotspotServer);
      const hotspotServerStatus = hotspotNotConfigured
        ? "not-configured"
        : !server
          ? "not-found"
          : routerOsEnabled(server.disabled) || routerOsEnabled(server.invalid)
            ? "disabled"
            : "enabled";
      return {
        connected: true,
        identity: identity?.name ?? null,
        managementAddress: host,
        routerOsVersion: resource?.version ?? null,
        uptime: resource?.uptime ?? null,
        cpuLoad: resource?.["cpu-load"] ?? null,
        totalMemory: resource?.["total-memory"] ?? null,
        freeMemory: resource?.["free-memory"] ?? null,
        totalStorage: resource?.["total-hdd-space"] ?? resource?.["total-disk"] ?? null,
        freeStorage: resource?.["free-hdd-space"] ?? resource?.["free-disk"] ?? null,
        boardName: resource?.["board-name"] ?? null,
        interfaces,
        wanInterface,
        wanStatus: getInterfaceStatus(interfaces, wanInterface),
        lanInterface,
        lanStatus: getInterfaceStatus(interfaces, lanInterface),
        hotspotServer,
        hotspotServerStatus,
      };
    },
    getActiveHotspotUsers: () => request("/rest/ip/hotspot/active"),
    getHotspotUsers: () => request("/rest/ip/hotspot/user"),
    getActivePppoeSessions: () =>
      request("/rest/ppp/active").catch((error) => {
        if (error?.diagnosticCode === "REST_NOT_FOUND") return [];
        throw error;
      }),
    async createHotspotUser({ username, password: accountPassword, profile, limitUptime }) {
      const body = {
        name: username,
        password: accountPassword,
        profile,
        ...(limitUptime ? { "limit-uptime": limitUptime } : {}),
      };
      const created = await request("/rest/ip/hotspot/user", { method: "PUT", body: JSON.stringify(body) });
      const saved = await this.findHotspotUser(username);
      if (!saved) {
        throw new HttpError(502, "MikroTik did not confirm the Hotspot user was created.");
      }
      return { ...(created ?? {}), ".id": saved[".id"] ?? created?.[".id"] ?? null };
    },
    async findHotspotUser(username) {
      const users = await request("/rest/ip/hotspot/user");
      return Array.isArray(users)
        ? users.find((user) => user.name === username) ?? null
        : null;
    },
    async activateHotspotUser({ username, password: accountPassword, profile, limitUptime }) {
      const existing = await this.findHotspotUser(username);
      if (existing?.[".id"]) {
        await request(`/rest/ip/hotspot/user/${encodeURIComponent(existing[".id"])}`, {
          method: "PATCH",
          body: JSON.stringify({
            password: accountPassword,
            profile,
            disabled: "false",
            ...(limitUptime ? { "limit-uptime": limitUptime } : {}),
          }),
        });
        const updated = await this.findHotspotUser(username);
        if (!updated || routerOsEnabled(updated.disabled)) {
          throw new HttpError(502, "MikroTik did not confirm the Hotspot user was enabled.");
        }
        return { id: existing[".id"], username, reused: true };
      }
      const created = await this.createHotspotUser({ username, password: accountPassword, profile, limitUptime });
      return { id: created?.[".id"] ?? null, username, reused: false };
    },
    async disconnectHotspotUser(username) {
      const active = await this.getActiveHotspotUsers();
      const sessions = Array.isArray(active)
        ? active.filter((session) => session.user === username)
        : [];
      for (const session of sessions) {
        if (!session[".id"]) continue;
        await request(`/rest/ip/hotspot/active/${encodeURIComponent(session[".id"])}`, {
          method: "DELETE",
        });
      }
      const remaining = await this.getActiveHotspotUsers();
      const stillActive = Array.isArray(remaining)
        ? remaining.some((session) => session.user === username)
        : false;
      if (stillActive) {
        throw new HttpError(502, "MikroTik did not confirm the Hotspot session was disconnected.");
      }
      return { disconnected: sessions.length };
    },
    async disableHotspotUser(username) {
      const existing = await this.findHotspotUser(username);
      if (!existing?.[".id"]) return { disabled: false };
      await request(`/rest/ip/hotspot/user/${encodeURIComponent(existing[".id"])}`, {
        method: "PATCH",
        body: JSON.stringify({ disabled: "true" }),
      });
      const updated = await this.findHotspotUser(username);
      if (!updated || !routerOsEnabled(updated.disabled)) {
        throw new HttpError(502, "MikroTik did not confirm the Hotspot user was disabled.");
      }
      await this.disconnectHotspotUser(username);
      return { disabled: true };
    },
    async removeHotspotUser(username) {
      await this.disconnectHotspotUser(username);
      const existing = await this.findHotspotUser(username);
      if (!existing?.[".id"]) return { removed: false };
      await request(`/rest/ip/hotspot/user/${encodeURIComponent(existing[".id"])}`, {
        method: "DELETE",
      });
      return { removed: true };
    },
    async getInterfaceTraffic() {
      const interfaces = await request("/rest/interface");
      return Array.isArray(interfaces)
        ? interfaces.map((item) => ({
            name: item.name,
            running: item.running,
            receiveBytes: item["rx-byte"] ?? null,
            transmitBytes: item["tx-byte"] ?? null,
          }))
        : [];
    },
    async detectNetworkConfiguration() {
      const [resource, identity, interfaces, addresses, dhcpServers, dhcpNetworks, firewall, nat, hotspotServers] =
        await Promise.all([
          request("/rest/system/resource"),
          request("/rest/system/identity"),
          request("/rest/interface"),
          request("/rest/ip/address"),
          request("/rest/ip/dhcp-server"),
          request("/rest/ip/dhcp-server/network"),
          request("/rest/ip/firewall/filter"),
          request("/rest/ip/firewall/nat"),
          request("/rest/ip/hotspot"),
        ]);
      return {
        connected: true,
        routerOsVersion: resource?.version ?? null,
        identity: identity?.name ?? null,
        interfaces: interfaces ?? [],
        addresses: addresses ?? [],
        dhcpServers: dhcpServers ?? [],
        dhcpNetworks: dhcpNetworks ?? [],
        firewallRules: firewall ?? [],
        natRules: nat ?? [],
        hotspotServers: hotspotServers ?? [],
      };
    },
  };
}
