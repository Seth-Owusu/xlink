import { HttpError } from "./errors.js";

const noArguments = new Set([
  "isReady",
  "getRouterStatus",
  "getActiveHotspotUsers",
  "getHotspotUsers",
  "getInterfaceTraffic",
  "detectNetworkConfiguration",
]);
const usernamePattern = /^[A-Za-z0-9._-]{1,64}$/;
const profilePattern = /^[^\u0000-\u001f\u007f]{1,80}$/;

function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function assertExactKeys(value, allowed, required = []) {
  if (
    !isRecord(value) ||
    Object.keys(value).some((key) => !allowed.includes(key)) ||
    required.some((key) => !(key in value))
  ) {
    throw new HttpError(400, "Router command arguments are invalid.");
  }
}

function validateUsername(value) {
  if (typeof value !== "string" || !usernamePattern.test(value)) {
    throw new HttpError(400, "Router command username is invalid.");
  }
}

function validateHotspotUser(value) {
  const keys = ["username", "password", "profile", "limitUptime"];
  assertExactKeys(value, keys, ["username", "password", "profile"]);
  validateUsername(value.username);
  if (typeof value.password !== "string" || value.password.length < 1 || value.password.length > 128) {
    throw new HttpError(400, "Router command password is invalid.");
  }
  if (typeof value.profile !== "string" || !profilePattern.test(value.profile) || !value.profile.trim()) {
    throw new HttpError(400, "Router command profile is invalid.");
  }
  if (
    value.limitUptime !== undefined &&
    (typeof value.limitUptime !== "string" || !/^\d+[smhdw](?:\d+[smhdw]){0,4}$/.test(value.limitUptime))
  ) {
    throw new HttpError(400, "Router command expiry is invalid.");
  }
}

export function validateRouterCommand(operation, payload) {
  if (noArguments.has(operation)) {
    assertExactKeys(payload, []);
    return payload;
  }

  if (operation === "createHotspotUser" || operation === "activateHotspotUser") {
    validateHotspotUser(payload);
    return payload;
  }
  if (operation === "findHotspotUser" || operation === "disconnectHotspotUser" ||
      operation === "disableHotspotUser" || operation === "removeHotspotUser") {
    assertExactKeys(payload, ["username"], ["username"]);
    validateUsername(payload.username);
    return payload;
  }

  throw new HttpError(400, "Router command is not authorized.");
}

export function executeRouterCommand(service, operation, payload) {
  const argumentsValue = validateRouterCommand(operation, payload);
  const handler = service[operation];
  if (typeof handler !== "function") {
    throw new HttpError(400, "Router command is not authorized.");
  }
  if (noArguments.has(operation)) return handler.call(service);
  if (operation === "createHotspotUser" || operation === "activateHotspotUser") {
    return handler.call(service, argumentsValue);
  }
  return handler.call(service, argumentsValue.username);
}

export function sanitizeRouterCommandResult(value) {
  if (Array.isArray(value)) return value.map(sanitizeRouterCommandResult);
  if (!isRecord(value)) return value;
  return Object.fromEntries(
    Object.entries(value)
      .filter(([key]) => !/(?:password|secret|token|private.?key|credential|authorization)/i.test(key))
      .map(([key, item]) => [key, sanitizeRouterCommandResult(item)]),
  );
}
