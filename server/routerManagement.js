import {
  createCipheriv,
  createDecipheriv,
  createHmac,
  randomBytes,
} from "node:crypto";
import https from "node:https";
import { isIP } from "node:net";
import tls from "node:tls";

export const routerManagementOperations = Object.freeze([
  "overview",
  "interfaces",
  "active_hotspot_users",
  "active_pppoe_sessions",
  "uptime",
]);
export const routerManagementStatusTtlMs = 5 * 60 * 1000;

const operationPaths = Object.freeze({
  identity: "/rest/system/identity",
  resource: "/rest/system/resource",
  interfaces: "/rest/interface",
  active_hotspot_users: "/rest/ip/hotspot/active",
  active_pppoe_sessions: "/rest/ppp/active",
});
const maximumCertificateBytes = 32 * 1024;
const maximumResponseBytes = 64 * 1024;
const maximumResultBytes = 32 * 1024;
const maximumSessionRows = 100;
const defaultTimeoutMs = 8_000;

const credentialFields = new Set(["username", "password", "caCertificate"]);
const credentialErrorCodes = new Set([
  "router_api_unavailable",
  "router_authentication_failed",
  "router_offline",
  "router_timeout",
  "router_tls_error",
  "router_response_too_large",
  "router_invalid_response",
]);

function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function deriveKey(secret, purpose) {
  return createHmac("sha256", secret)
    .update(`xlink-router-management:${purpose}:v1`)
    .digest();
}

function associatedData(context) {
  return Buffer.from([
    context.routerId,
    context.gatewayId,
    context.requestId ?? "",
    context.routerIdentity ?? "",
    context.operation ?? "",
  ].join("\n"));
}

function seal(value, secret, purpose, context) {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", deriveKey(secret, purpose), iv);
  cipher.setAAD(associatedData(context));
  const ciphertext = Buffer.concat([
    cipher.update(JSON.stringify(value), "utf8"),
    cipher.final(),
  ]);
  return {
    version: 1,
    iv: iv.toString("base64url"),
    authTag: cipher.getAuthTag().toString("base64url"),
    ciphertext: ciphertext.toString("base64url"),
  };
}

function open(encrypted, secret, purpose, context) {
  if (
    !isRecord(encrypted) ||
    encrypted.version !== 1 ||
    !/^[A-Za-z0-9_-]{16}$/.test(encrypted.iv ?? "") ||
    !/^[A-Za-z0-9_-]{22}$/.test(encrypted.authTag ?? "") ||
    typeof encrypted.ciphertext !== "string" ||
    !/^[A-Za-z0-9_-]+$/.test(encrypted.ciphertext) ||
    encrypted.ciphertext.length > 100_000
  ) {
    throw new Error("Encrypted router management credentials are invalid.");
  }
  const decipher = createDecipheriv(
    "aes-256-gcm",
    deriveKey(secret, purpose),
    Buffer.from(encrypted.iv, "base64url"),
  );
  decipher.setAAD(associatedData(context));
  decipher.setAuthTag(Buffer.from(encrypted.authTag, "base64url"));
  const plaintext = Buffer.concat([
    decipher.update(Buffer.from(encrypted.ciphertext, "base64url")),
    decipher.final(),
  ]).toString("utf8");
  return JSON.parse(plaintext);
}

export function validateRouterManagementCredentials(value) {
  if (
    !isRecord(value) ||
    Object.keys(value).some((key) => !credentialFields.has(key)) ||
    typeof value.username !== "string" ||
    value.username.length < 1 ||
    value.username.length > 64 ||
    /[:\r\n]/.test(value.username) ||
    typeof value.password !== "string" ||
    value.password.length < 1 ||
    value.password.length > 128 ||
    typeof value.caCertificate !== "string" ||
    Buffer.byteLength(value.caCertificate, "utf8") > maximumCertificateBytes ||
    !/-----BEGIN CERTIFICATE-----[\s\S]+-----END CERTIFICATE-----/.test(value.caCertificate)
  ) {
    throw new Error("RouterOS credentials must include a valid username, password, and trusted CA certificate.");
  }
  tls.createSecureContext({ ca: value.caCertificate });
  return {
    username: value.username,
    password: value.password,
    caCertificate: value.caCertificate,
  };
}

export function encryptRouterManagementCredentials(credentials, secret, context) {
  if (typeof secret !== "string" || secret.length < 32) {
    throw new Error("The gateway shared secret is required to encrypt router credentials.");
  }
  const validated = validateRouterManagementCredentials(credentials);
  return seal(validated, secret, "credentials", context);
}

export function decryptRouterManagementCredentials(encrypted, secret, context) {
  if (typeof secret !== "string" || secret.length < 32) {
    throw new Error("The gateway shared secret is required to decrypt router credentials.");
  }
  return validateRouterManagementCredentials(
    open(encrypted, secret, "credentials", context),
  );
}

export function encryptRouterManagementJobCredentials(credentials, secret, context) {
  if (typeof secret !== "string" || secret.length < 32) {
    throw new Error("The gateway shared secret is required to encrypt a management request.");
  }
  return seal(
    validateRouterManagementCredentials(credentials),
    secret,
    "job-credentials",
    context,
  );
}

export function decryptRouterManagementJobCredentials(encrypted, secret, context) {
  if (typeof secret !== "string" || secret.length < 32) {
    throw new Error("The gateway shared secret is required to decrypt a management request.");
  }
  return validateRouterManagementCredentials(
    open(encrypted, secret, "job-credentials", context),
  );
}

export function isPrivateRouterTunnelAddress(address) {
  if (typeof address !== "string" || isIP(address) !== 4) return false;
  const octets = address.split(".").map(Number);
  return octets[0] === 10 ||
    (octets[0] === 172 && octets[1] >= 16 && octets[1] <= 31) ||
    (octets[0] === 192 && octets[1] === 168);
}

function requestHttpsJson({
  address,
  path,
  credentials,
  timeoutMs = defaultTimeoutMs,
  maximumBytes = maximumResponseBytes,
}) {
  return new Promise((resolve, reject) => {
    const request = https.request({
      host: address,
      port: 443,
      path,
      method: "GET",
      ca: credentials.caCertificate,
      rejectUnauthorized: true,
      signal: AbortSignal.timeout(timeoutMs),
      headers: {
        Accept: "application/json",
        Authorization: `Basic ${Buffer.from(
          `${credentials.username}:${credentials.password}`,
          "utf8",
        ).toString("base64")}`,
      },
    }, (response) => {
      const chunks = [];
      let totalBytes = 0;
      const declaredLength = Number(response.headers["content-length"]);
      if (Number.isFinite(declaredLength) && declaredLength > maximumBytes) {
        const error = new Error("RouterOS response exceeded the size limit.");
        error.code = "router_response_too_large";
        response.destroy(error);
        reject(error);
        return;
      }
      response.on("data", (chunk) => {
        totalBytes += chunk.length;
        if (totalBytes > maximumBytes) {
          const error = new Error("RouterOS response exceeded the size limit.");
          error.code = "router_response_too_large";
          response.destroy(error);
          reject(error);
          return;
        }
        chunks.push(chunk);
      });
      response.on("error", reject);
      response.on("end", () => {
        if (response.statusCode === 401 || response.statusCode === 403) {
          const error = new Error("RouterOS rejected the API credentials.");
          error.code = "router_authentication_failed";
          reject(error);
          return;
        }
        if (response.statusCode === 404 || response.statusCode === 405) {
          const error = new Error("RouterOS REST API is not enabled or available.");
          error.code = "router_api_unavailable";
          reject(error);
          return;
        }
        if (!response.statusCode || response.statusCode < 200 || response.statusCode >= 300) {
          const error = new Error("RouterOS REST API returned an unsuccessful status.");
          error.code = "router_api_unavailable";
          reject(error);
          return;
        }
        const text = Buffer.concat(chunks).toString("utf8");
        try {
          resolve(text ? JSON.parse(text) : null);
        } catch {
          const error = new Error("RouterOS REST API returned invalid JSON.");
          error.code = "router_invalid_response";
          reject(error);
        }
      });
    });
    request.setTimeout(timeoutMs, () => {
      const error = new Error("RouterOS REST API request timed out.");
      error.code = "router_timeout";
      request.destroy(error);
    });
    request.on("error", (error) => {
      if (error?.code === "router_response_too_large") {
        reject(error);
      } else if (error?.code === "router_timeout" || error?.code === "ETIMEDOUT") {
        reject(Object.assign(new Error("RouterOS REST API request timed out."), {
          code: "router_timeout",
        }));
      } else if (["EHOSTUNREACH", "ENETUNREACH", "EHOSTDOWN"].includes(error?.code)) {
        reject(Object.assign(new Error("Router is not reachable over its WireGuard tunnel."), {
          code: "router_offline",
        }));
      } else if (
        typeof error?.code === "string" &&
        /^(CERT_|ERR_TLS_|DEPTH_ZERO_SELF_SIGNED_CERT|UNABLE_TO_VERIFY_LEAF_SIGNATURE)/.test(error.code)
      ) {
        reject(Object.assign(new Error("RouterOS HTTPS certificate validation failed."), {
          code: "router_tls_error",
        }));
      } else if (error?.code === "ECONNREFUSED") {
        reject(Object.assign(new Error("RouterOS REST API is unavailable on the management service."), {
          code: "router_api_unavailable",
        }));
      } else {
        reject(Object.assign(new Error("RouterOS REST API connection failed."), {
          code: "router_api_unavailable",
        }));
      }
    });
    request.end();
  });
}

function stringValue(value, maxLength = 128) {
  return typeof value === "string" ? value.slice(0, maxLength) : null;
}

function numberValue(value) {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && /^\d+(?:\.\d+)?$/.test(value)) return Number(value);
  return null;
}

function sanitizeInterfaces(value) {
  if (!Array.isArray(value)) throw new Error("RouterOS interface response was invalid.");
  return value.slice(0, 100).map((item) => ({
    name: stringValue(item?.name, 64),
    type: stringValue(item?.type, 64),
    running: item?.running === true || item?.running === "true",
    disabled: item?.disabled === true || item?.disabled === "true",
  }));
}

function sanitizeSessions(value, kind) {
  if (!Array.isArray(value)) throw new Error("RouterOS session response was invalid.");
  const fields = kind === "hotspot"
    ? ["user", "address", "mac-address", "uptime"]
    : ["name", "service", "caller-id", "address", "uptime"];
  return {
    sessions: value.slice(0, maximumSessionRows).map((item) =>
      Object.fromEntries(fields.map((field) => [
        field,
        stringValue(item?.[field], 128),
      ])),
    ),
    truncated: value.length > maximumSessionRows,
  };
}

function assertBoundedResult(result) {
  if (Buffer.byteLength(JSON.stringify(result), "utf8") > maximumResultBytes) {
    const error = new Error("RouterOS management result exceeded the size limit.");
    error.code = "router_response_too_large";
    throw error;
  }
  return result;
}

function validateOverviewResult(value) {
  const allowed = new Set([
    "identity",
    "routerOsVersion",
    "uptime",
    "cpuLoad",
    "totalMemory",
    "freeMemory",
    "interfaces",
  ]);
  if (
    !isRecord(value) ||
    Object.keys(value).some((key) => !allowed.has(key)) ||
    !Array.isArray(value.interfaces) ||
    value.interfaces.length > 100
  ) {
    throw new Error("RouterOS overview result was invalid.");
  }
  for (const key of ["identity", "routerOsVersion", "uptime"]) {
    if (value[key] !== null && (typeof value[key] !== "string" || value[key].length > 128)) {
      throw new Error("RouterOS overview result was invalid.");
    }
  }
  for (const key of ["cpuLoad", "totalMemory", "freeMemory"]) {
    if (value[key] !== null && (typeof value[key] !== "number" || !Number.isFinite(value[key]))) {
      throw new Error("RouterOS overview result was invalid.");
    }
  }
  return {
    identity: value.identity,
    routerOsVersion: value.routerOsVersion,
    uptime: value.uptime,
    cpuLoad: value.cpuLoad,
    totalMemory: value.totalMemory,
    freeMemory: value.freeMemory,
    interfaces: sanitizeInterfaces(value.interfaces),
  };
}

export function validateRouterManagementResult(operation, value) {
  if (!routerManagementOperations.includes(operation)) {
    throw new Error("Unsupported RouterOS read operation.");
  }
  let result;
  if (operation === "overview") {
    result = validateOverviewResult(value);
  } else if (operation === "interfaces") {
    if (!isRecord(value) || Object.keys(value).length !== 1) {
      throw new Error("RouterOS interface result was invalid.");
    }
    result = { interfaces: sanitizeInterfaces(value.interfaces) };
  } else if (operation === "active_hotspot_users" || operation === "active_pppoe_sessions") {
    if (
      !isRecord(value) ||
      Object.keys(value).some((key) => !["sessions", "truncated"].includes(key)) ||
      typeof value.truncated !== "boolean"
    ) {
      throw new Error("RouterOS session result was invalid.");
    }
    result = {
      ...sanitizeSessions(value.sessions, operation === "active_hotspot_users" ? "hotspot" : "pppoe"),
      truncated: value.truncated,
    };
  } else {
    const allowed = new Set(["uptime", "routerOsVersion"]);
    if (
      !isRecord(value) ||
      Object.keys(value).some((key) => !allowed.has(key)) ||
      value.uptime !== null && (typeof value.uptime !== "string" || value.uptime.length > 64) ||
      value.routerOsVersion !== null &&
        (typeof value.routerOsVersion !== "string" || value.routerOsVersion.length > 80)
    ) {
      throw new Error("RouterOS uptime result was invalid.");
    }
    result = { uptime: value.uptime, routerOsVersion: value.routerOsVersion };
  }
  return assertBoundedResult(result);
}

export async function executeRouterManagementRead({
  operation,
  tunnelAddress,
  credentials,
  requestImpl = requestHttpsJson,
  timeoutMs = defaultTimeoutMs,
} = {}) {
  if (!routerManagementOperations.includes(operation)) {
    throw Object.assign(new Error("Unsupported RouterOS read operation."), {
      code: "router_api_unavailable",
    });
  }
  if (!isPrivateRouterTunnelAddress(tunnelAddress)) {
    throw Object.assign(new Error("Router destination is not an allowed private tunnel address."), {
      code: "router_offline",
    });
  }
  const safeCredentials = validateRouterManagementCredentials(credentials);
  try {
    let result;
    if (operation === "overview") {
      const [identity, resource, interfaces] = await Promise.all([
        requestImpl({
          address: tunnelAddress,
          path: operationPaths.identity,
          credentials: safeCredentials,
          timeoutMs,
          maximumBytes: maximumResponseBytes,
        }),
        requestImpl({
          address: tunnelAddress,
          path: operationPaths.resource,
          credentials: safeCredentials,
          timeoutMs,
          maximumBytes: maximumResponseBytes,
        }),
        requestImpl({
          address: tunnelAddress,
          path: operationPaths.interfaces,
          credentials: safeCredentials,
          timeoutMs,
          maximumBytes: maximumResponseBytes,
        }),
      ]);
      if (!isRecord(identity) || !isRecord(resource)) {
        throw Object.assign(new Error("RouterOS identity or resource response was invalid."), {
          code: "router_invalid_response",
        });
      }
      result = {
        identity: stringValue(identity.name, 64),
        routerOsVersion: stringValue(resource.version, 80),
        uptime: stringValue(resource.uptime, 64),
        cpuLoad: numberValue(resource["cpu-load"]),
        totalMemory: numberValue(resource["total-memory"]),
        freeMemory: numberValue(resource["free-memory"]),
        interfaces: sanitizeInterfaces(interfaces),
      };
    } else if (operation === "interfaces") {
      result = { interfaces: sanitizeInterfaces(await requestImpl({
        address: tunnelAddress,
        path: operationPaths.interfaces,
        credentials: safeCredentials,
        timeoutMs,
        maximumBytes: maximumResponseBytes,
      })) };
    } else if (operation === "active_hotspot_users") {
      result = sanitizeSessions(await requestImpl({
        address: tunnelAddress,
        path: operationPaths.active_hotspot_users,
        credentials: safeCredentials,
        timeoutMs,
        maximumBytes: maximumResponseBytes,
      }), "hotspot");
    } else if (operation === "active_pppoe_sessions") {
      result = sanitizeSessions(await requestImpl({
        address: tunnelAddress,
        path: operationPaths.active_pppoe_sessions,
        credentials: safeCredentials,
        timeoutMs,
        maximumBytes: maximumResponseBytes,
      }), "pppoe");
    } else {
      const resource = await requestImpl({
        address: tunnelAddress,
        path: operationPaths.resource,
        credentials: safeCredentials,
        timeoutMs,
        maximumBytes: maximumResponseBytes,
      });
      if (!isRecord(resource)) {
        throw Object.assign(new Error("RouterOS resource response was invalid."), {
          code: "router_invalid_response",
        });
      }
      result = {
        uptime: stringValue(resource.uptime, 64),
        routerOsVersion: stringValue(resource.version, 80),
      };
    }
    return validateRouterManagementResult(operation, result);
  } catch (error) {
    if (credentialErrorCodes.has(error?.code)) throw error;
    if (error?.name === "TimeoutError" || error?.name === "AbortError") {
      throw Object.assign(new Error("RouterOS REST API request timed out."), {
        code: "router_timeout",
      });
    }
    throw Object.assign(new Error("RouterOS returned an invalid read-only response."), {
      code: "router_invalid_response",
    });
  }
}

export const routerManagementErrorCodes = Object.freeze([...credentialErrorCodes]);
