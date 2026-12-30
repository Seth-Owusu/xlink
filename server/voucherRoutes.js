import express from "express";
import { rateLimit } from "express-rate-limit";
import { HttpError } from "./errors.js";
import { setCustomerSessionCookie } from "./customerAuth.js";

const voucherAuthLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 25,
  standardHeaders: "draft-8",
  legacyHeaders: false,
  message: {
    error: {
      status: 429,
      message: "Too many voucher sign-in attempts. Please wait a few minutes before trying again.",
    },
  },
});

const qrAuthLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 30,
  standardHeaders: "draft-8",
  legacyHeaders: false,
  message: {
    error: {
      status: 429,
      message: "Too many QR scan attempts. Please wait a few minutes before trying again.",
    },
  },
});

function validateChapFields(chapId, chapChallenge) {
  if (chapId === undefined && chapChallenge === undefined) {
    return { chapId: null, chapChallenge: null };
  }
  if (
    typeof chapId !== "string" ||
    !/^(?:0|[1-9]\d{0,2})$/.test(chapId) ||
    Number(chapId) > 255 ||
    typeof chapChallenge !== "string" ||
    !/^[a-f0-9]{32}$/i.test(chapChallenge)
  ) {
    throw new HttpError(400, "Hotspot challenge parameters are invalid.");
  }
  return { chapId, chapChallenge };
}

export function createVoucherRouter({ voucherService, secureCookies = false } = {}) {
  const router = express.Router();

  // Option A: Voucher code + password
  router.post("/auth/voucher", voucherAuthLimiter, async (request, response, next) => {
    try {
      const body = request.body ?? {};
      const allowed = new Set(["voucherCode", "password", "chapId", "chapChallenge"]);
      if (
        typeof body !== "object" ||
        Array.isArray(body) ||
        Object.keys(body).some((k) => !allowed.has(k)) ||
        typeof body.voucherCode !== "string" ||
        typeof body.password !== "string"
      ) {
        throw new HttpError(400, "Enter your voucher code and password.");
      }
      const { chapId, chapChallenge } = validateChapFields(body.chapId, body.chapChallenge);
      const result = await voucherService.authenticateWithVoucherCode({
        voucherCode: body.voucherCode,
        password: body.password,
        ipAddress: request.ip || "",
        userAgent: request.get("user-agent") || "",
        chapId,
        chapChallenge,
      });
      if (result.rawToken) {
        setCustomerSessionCookie(response, request, result.rawToken, { secureCookies });
      }
      const { rawToken: _omit, ...safePayload } = result;
      response.json(safePayload);
    } catch (error) {
      next(error);
    }
  });

  // Option B: Username + password (unified with Customer Account + Voucher entitlements)
  router.post("/auth/credentials", voucherAuthLimiter, async (request, response, next) => {
    try {
      const body = request.body ?? {};
      const allowed = new Set(["username", "password", "chapId", "chapChallenge"]);
      if (
        typeof body !== "object" ||
        Array.isArray(body) ||
        Object.keys(body).some((k) => !allowed.has(k)) ||
        typeof body.username !== "string" ||
        typeof body.password !== "string"
      ) {
        throw new HttpError(400, "Enter your username and password.");
      }
      const { chapId, chapChallenge } = validateChapFields(body.chapId, body.chapChallenge);
      const result = await voucherService.authenticateWithUsernamePassword({
        username: body.username,
        password: body.password,
        ipAddress: request.ip || "",
        userAgent: request.get("user-agent") || "",
        chapId,
        chapChallenge,
      });
      if (result.rawToken) {
        setCustomerSessionCookie(response, request, result.rawToken, { secureCookies });
      }
      const { rawToken: _omit, ...safePayload } = result;
      response.json(safePayload);
    } catch (error) {
      next(error);
    }
  });

  // Option C: Signed, single-use QR login token
  router.post("/auth/qr", qrAuthLimiter, async (request, response, next) => {
    try {
      const body = request.body ?? {};
      if (
        typeof body !== "object" ||
        Array.isArray(body) ||
        Object.keys(body).some((k) => k !== "token") ||
        typeof body.token !== "string" ||
        body.token.trim().length < 20 ||
        body.token.trim().length > 1024
      ) {
        throw new HttpError(400, "Provide a valid QR login code.");
      }
      const result = await voucherService.authenticateWithQrToken({
        token: body.token.trim(),
        ipAddress: request.ip || "",
        userAgent: request.get("user-agent") || "",
      });
      if (result.rawToken) {
        setCustomerSessionCookie(response, request, result.rawToken, { secureCookies });
      }
      const { rawToken: _omit, ...safePayload } = result;
      response.json(safePayload);
    } catch (error) {
      next(error);
    }
  });

  return router;
}
