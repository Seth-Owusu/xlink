import "dotenv/config";
import { isIP } from "node:net";
import os from "node:os";
import { assertGatewayTunnelNetwork } from "./gatewayNetwork.js";

export function buildAllowedOrigins({ nodeEnv = process.env.NODE_ENV ?? "development", interfaces = os.networkInterfaces(), explicit = process.env.FRONTEND_ORIGINS } = {}) {
  const explicitOrigins = (explicit ?? "").split(",").map((value) => {
    const origin = value.trim().replace(/\/+$/, "");
    if (!origin) return null;

    let url;
    try {
      url = new URL(origin);
    } catch {
      throw new Error("FRONTEND_ORIGINS must contain exact HTTP or HTTPS origins.");
    }

    if (
      !["http:", "https:"].includes(url.protocol) ||
      url.username ||
      url.password ||
      url.pathname !== "/" ||
      url.search ||
      url.hash ||
      (nodeEnv === "production" && url.protocol !== "https:")
    ) {
      throw new Error("FRONTEND_ORIGINS must contain exact origins; production origins must use HTTPS.");
    }

    return url.origin;
  }).filter(Boolean);

  if (explicitOrigins.length > 0) {
    return [...new Set(explicitOrigins)];
  }

  if (nodeEnv === "production") {
    throw new Error("FRONTEND_ORIGINS must be configured with exact HTTPS origins in production.");
  }

  const defaults = [
    "http://localhost:5173",
    "http://127.0.0.1:5173",
    "http://[::1]:5173",
  ];

  const localHosts = new Set(["localhost", "127.0.0.1", "::1"]);
  for (const entries of Object.values(interfaces ?? {})) {
    for (const entry of entries ?? []) {
      if (!entry || typeof entry.address !== "string") continue;
      const address = entry.address;
      if (address === "127.0.0.1" || address === "::1") {
        localHosts.add(address);
        continue;
      }
      if (address.includes(":")) {
        const normalized = address.replace(/^::ffff:/, "");
        if (normalized.startsWith("fe80:") || normalized.startsWith("fd") || normalized.startsWith("fc")) {
          localHosts.add(normalized);
        }
      } else if (address.startsWith("10.") || address.startsWith("192.168.") || address.startsWith("172.")) {
        localHosts.add(address);
      }
    }
  }

  const origins = new Set(defaults);
  for (const host of localHosts) {
    if (host.includes(":")) {
      origins.add(`http://[${host}]:5173`);
      origins.add(`http://[${host}]:4173`);
      origins.add(`http://[${host}]:3000`);
    } else {
      origins.add(`http://${host}:5173`);
      origins.add(`http://${host}:4173`);
      origins.add(`http://${host}:3000`);
    }
  }

  return [...origins];
}

const port = Number(process.env.PORT ?? 5000);
if (!Number.isInteger(port) || port < 1 || port > 65535) {
  throw new Error("PORT must be an integer between 1 and 65535.");
}

const mongoUri = process.env.MONGODB_URI;
const sessionSecret = process.env.SESSION_SECRET;
const routerEnrollmentTokenTtlMinutes = Number(process.env.ROUTER_ENROLLMENT_TOKEN_TTL_MINUTES ?? 15);
if (
  !Number.isSafeInteger(routerEnrollmentTokenTtlMinutes) ||
  routerEnrollmentTokenTtlMinutes < 1 ||
  routerEnrollmentTokenTtlMinutes > 1440
) {
  throw new Error("ROUTER_ENROLLMENT_TOKEN_TTL_MINUTES must be a whole number between 1 and 1440.");
}
const routerGatewayEnabledValue = process.env.ROUTER_GATEWAY_ENABLED ?? "false";
if (!["true", "false"].includes(routerGatewayEnabledValue.toLowerCase())) {
  throw new Error("ROUTER_GATEWAY_ENABLED must be either true or false.");
}
const routerManagementEnabledValue = process.env.ROUTER_MANAGEMENT_ENABLED ?? "false";
if (!["true", "false"].includes(routerManagementEnabledValue.toLowerCase())) {
  throw new Error("ROUTER_MANAGEMENT_ENABLED must be either true or false.");
}
const routerGatewayHandshakeTtlSeconds = Number(
  process.env.ROUTER_GATEWAY_HANDSHAKE_TTL_SECONDS ?? 120,
);
if (
  !Number.isSafeInteger(routerGatewayHandshakeTtlSeconds) ||
  routerGatewayHandshakeTtlSeconds < 15 ||
  routerGatewayHandshakeTtlSeconds > 3600
) {
  throw new Error("ROUTER_GATEWAY_HANDSHAKE_TTL_SECONDS must be a whole number between 15 and 3600.");
}
const routerGatewayEndpointAddress = process.env.ROUTER_GATEWAY_ENDPOINT_ADDRESS?.trim() || null;
const routerGatewayEndpointPortValue = process.env.ROUTER_GATEWAY_ENDPOINT_PORT;
const routerGatewayEndpointPort = routerGatewayEndpointPortValue
  ? Number(routerGatewayEndpointPortValue)
  : null;
if (
  (routerGatewayEndpointAddress === null) !== (routerGatewayEndpointPort === null) ||
  (routerGatewayEndpointAddress !== null && isIP(routerGatewayEndpointAddress) !== 4) ||
  (routerGatewayEndpointPort !== null &&
    (!Number.isSafeInteger(routerGatewayEndpointPort) ||
      routerGatewayEndpointPort < 1 ||
      routerGatewayEndpointPort > 65535))
) {
  throw new Error("ROUTER_GATEWAY_ENDPOINT_ADDRESS and ROUTER_GATEWAY_ENDPOINT_PORT must be configured together with a valid IPv4 address and UDP port.");
}

export const config = {
  port,
  mongoUri,
  sessionSecret,
  paystackSecretKey: process.env.PAYSTACK_SECRET_KEY,
  paystackCallbackUrl: process.env.PAYSTACK_CALLBACK_URL,
  mikroTikHost: process.env.MIKROTIK_HOST,
  mikroTikPort: process.env.MIKROTIK_PORT ?? "8443",
  mikroTikUsername: process.env.MIKROTIK_USERNAME,
  mikroTikPassword: process.env.MIKROTIK_PASSWORD,
  mikroTikUseTls: process.env.MIKROTIK_USE_TLS !== "false",
  mikroTikCaFile: process.env.MIKROTIK_CA_FILE,
  mikroTikWanInterface: process.env.MIKROTIK_WAN_INTERFACE ?? "lte1",
  mikroTikLanInterface: process.env.MIKROTIK_LAN_INTERFACE ?? "bridgeLocal",
  mikroTikHotspotServer: process.env.MIKROTIK_HOTSPOT_SERVER ?? "hotspot1",
  routerConnectorMode: process.env.ROUTER_CONNECTOR_MODE ?? (process.env.NODE_ENV === "production" ? "remote" : "direct"),
  routerConnectorSiteId: process.env.ROUTER_CONNECTOR_SITE_ID,
  routerConnectorSharedSecret: process.env.ROUTER_CONNECTOR_SHARED_SECRET,
  routerConnectorRouterId: process.env.ROUTER_CONNECTOR_ROUTER_ID,
  routerEnrollmentTokenTtlMinutes,
  routerGatewayEnabled: routerGatewayEnabledValue.toLowerCase() === "true",
  routerManagementEnabled: routerManagementEnabledValue.toLowerCase() === "true",
  routerGatewayId: process.env.ROUTER_GATEWAY_ID,
  routerGatewaySharedSecret: process.env.ROUTER_GATEWAY_SHARED_SECRET,
  routerManagementCredentialKey: process.env.ROUTER_MANAGEMENT_CREDENTIAL_KEY,
  routerGatewayTunnelCidr: process.env.ROUTER_GATEWAY_TUNNEL_CIDR,
  routerGatewayTunnelAddress: process.env.ROUTER_GATEWAY_TUNNEL_ADDRESS,
  routerGatewayPublicKey: process.env.ROUTER_GATEWAY_PUBLIC_KEY,
  routerGatewayEndpointAddress,
  routerGatewayEndpointPort,
  routerGatewayInterface: process.env.ROUTER_GATEWAY_INTERFACE ?? "wg0",
  publicApiUrl: process.env.PUBLIC_API_URL,
  routerGatewayHandshakeTtlSeconds,
  allowedOrigins: buildAllowedOrigins(),
  nodeEnv: process.env.NODE_ENV ?? "development",
};

export function assertLiveConfig(values = config) {
  if (!values.mongoUri) {
    throw new Error("MONGODB_URI is required. The API does not start with simulated in-memory data.");
  }
  if (!values.sessionSecret || values.sessionSecret.length < 32) {
    throw new Error("SESSION_SECRET must contain at least 32 characters.");
  }
}

export function assertRouterGatewayConfig(values = config) {
  if (values.routerManagementEnabled && !values.routerGatewayEnabled) {
    throw new Error("ROUTER_MANAGEMENT_ENABLED requires ROUTER_GATEWAY_ENABLED=true.");
  }
  if (
    values.routerManagementEnabled &&
    (typeof values.routerManagementCredentialKey !== "string" ||
      values.routerManagementCredentialKey.length < 32)
  ) {
    throw new Error("ROUTER_MANAGEMENT_CREDENTIAL_KEY must contain at least 32 characters when router management is enabled.");
  }
  if (
    values.routerManagementCredentialKey !== undefined &&
    (typeof values.routerManagementCredentialKey !== "string" ||
      values.routerManagementCredentialKey.length < 32)
  ) {
    throw new Error("ROUTER_MANAGEMENT_CREDENTIAL_KEY must contain at least 32 characters when configured.");
  }
  if (
    typeof values.routerManagementCredentialKey === "string" &&
    typeof values.routerGatewaySharedSecret === "string" &&
    values.routerManagementCredentialKey === values.routerGatewaySharedSecret
  ) {
    throw new Error("ROUTER_MANAGEMENT_CREDENTIAL_KEY must be separate from ROUTER_GATEWAY_SHARED_SECRET.");
  }
  if (!values.routerGatewayEnabled) return;
  if (
    typeof values.routerGatewayId !== "string" ||
    !/^[A-Za-z0-9_-]{1,100}$/.test(values.routerGatewayId)
  ) {
    throw new Error("ROUTER_GATEWAY_ID must contain 1 to 100 letters, numbers, underscores, or hyphens.");
  }
  if (
    typeof values.routerGatewaySharedSecret !== "string" ||
    values.routerGatewaySharedSecret.length < 32
  ) {
    throw new Error("ROUTER_GATEWAY_SHARED_SECRET must contain at least 32 characters.");
  }
  if (
    typeof values.routerGatewayPublicKey !== "string" ||
    !/^[A-Za-z0-9+/]{43}=$/.test(values.routerGatewayPublicKey) ||
    Buffer.from(values.routerGatewayPublicKey, "base64").toString("base64") !== values.routerGatewayPublicKey
  ) {
    throw new Error("ROUTER_GATEWAY_PUBLIC_KEY must be a valid 32-byte WireGuard public key.");
  }
  if (
    typeof values.routerGatewayInterface !== "string" ||
    !/^[A-Za-z0-9_.-]{1,15}$/.test(values.routerGatewayInterface)
  ) {
    throw new Error("ROUTER_GATEWAY_INTERFACE must be a valid WireGuard interface name.");
  }
  assertGatewayTunnelNetwork(
    values.routerGatewayTunnelCidr,
    values.routerGatewayTunnelAddress,
  );
}
