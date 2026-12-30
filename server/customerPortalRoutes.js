import express from "express";
import { rateLimit } from "express-rate-limit";
import { HttpError } from "./errors.js";
import {
  clearCustomerSessionCookie,
  serializeCustomer,
  setCustomerSessionCookie,
} from "./customerAuth.js";
import { normalizeLanguage } from "./smsTemplates.js";

const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 20,
  standardHeaders: "draft-8",
  legacyHeaders: false,
  message: {
    error: {
      status: 429,
      message: "Too many sign-in attempts. Please wait a few minutes before trying again.",
    },
  },
});

const otpRequestLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 8,
  standardHeaders: "draft-8",
  legacyHeaders: false,
  message: {
    error: {
      status: 429,
      message: "Too many verification code requests. Please try again shortly.",
    },
  },
});

export function createCustomerPortalRouter({
  customerAuthService,
  usageAccountingService,
  packageRepository,
  localRepository = null,
  voucherService = null,
  secureCookies = false,
} = {}) {
  const router = express.Router();

  const cookieOpts = { secureCookies };

  async function requireCustomer(request, _response, next) {
    try {
      const auth = await customerAuthService.authenticateRequest(request);
      if (!auth) {
        throw new HttpError(401, "Sign in to access your customer portal.");
      }
      request.customer = auth.customer;
      request.customerSession = auth.session;
      request.customerToken = auth.rawToken;
      next();
    } catch (error) {
      next(error);
    }
  }

  // --- Public Customer Auth Routes ---
  router.post("/auth/login", authLimiter, async (request, response, next) => {
    try {
      const body = request.body ?? {};
      const identifier = body.identifier ?? body.username;
      const password = body.password;
      const rememberMe = Boolean(body.rememberMe === true);
      if (
        typeof identifier !== "string" ||
        typeof password !== "string" ||
        (body.rememberMe !== undefined && typeof body.rememberMe !== "boolean") ||
        Object.keys(body).some((key) => !["identifier", "username", "password", "rememberMe"].includes(key))
      ) {
        throw new HttpError(400, "Enter your username and password.");
      }
      const result = await customerAuthService.loginWithPassword({
        identifier,
        password,
        rememberMe,
        userAgent: request.get("user-agent") || "",
        ipAddress: request.ip || "",
      });
      setCustomerSessionCookie(response, request, result.rawToken, {
        ...cookieOpts,
        ...(result.ttlMs ? { maxAge: result.ttlMs } : {}),
      });
      response.json({
        customer: result.customer,
        session: result.session,
      });
    } catch (error) {
      next(error);
    }
  });

  router.post("/auth/qr", authLimiter, async (request, response, next) => {
    try {
      if (!voucherService?.authenticateWithQrToken) {
        throw new HttpError(503, "QR code sign-in is unavailable.");
      }
      const body = request.body ?? {};
      if (
        typeof body !== "object" ||
        Array.isArray(body) ||
        Object.keys(body).some((key) => key !== "token") ||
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
        setCustomerSessionCookie(response, request, result.rawToken, cookieOpts);
      }
      const { rawToken: _omit, ...safePayload } = result;
      response.json(safePayload);
    } catch (error) {
      next(error);
    }
  });

  router.post("/auth/otp/request", otpRequestLimiter, async (request, response, next) => {
    try {
      const body = request.body ?? {};
      const { phone, purpose = "login", language } = body;
      if (
        typeof phone !== "string" ||
        (purpose !== "login" && purpose !== "password_reset") ||
        (language !== undefined && !["en", "fr"].includes(language)) ||
        Object.keys(body).some((key) => !["phone", "purpose", "language"].includes(key))
      ) {
        throw new HttpError(400, "Enter a valid Ghanaian mobile number.");
      }
      const result = await customerAuthService.requestOtp({
        phone,
        purpose,
        language,
        ipAddress: request.ip || "",
      });
      response.json(result);
    } catch (error) {
      next(error);
    }
  });

  router.post("/auth/otp/verify", authLimiter, async (request, response, next) => {
    try {
      const body = request.body ?? {};
      const { phone, code } = body;
      if (
        typeof phone !== "string" ||
        typeof code !== "string" ||
        Object.keys(body).some((key) => !["phone", "code"].includes(key))
      ) {
        throw new HttpError(400, "Enter your mobile number and 6-digit verification code.");
      }
      const result = await customerAuthService.verifyOtpAndLogin({
        phone,
        code,
        userAgent: request.get("user-agent") || "",
        ipAddress: request.ip || "",
      });
      setCustomerSessionCookie(response, request, result.rawToken, cookieOpts);
      response.json({
        customer: result.customer,
        session: result.session,
      });
    } catch (error) {
      next(error);
    }
  });

  router.post("/auth/password-reset/confirm", authLimiter, async (request, response, next) => {
    try {
      const body = request.body ?? {};
      const { phone, code, newPassword, username } = body;
      if (
        typeof phone !== "string" ||
        typeof code !== "string" ||
        typeof newPassword !== "string" ||
        (username !== undefined && typeof username !== "string") ||
        Object.keys(body).some((key) => !["phone", "code", "newPassword", "username"].includes(key))
      ) {
        throw new HttpError(400, "Provide your mobile number, verification code, and new password.");
      }
      const result = await customerAuthService.confirmPasswordReset({
        phone,
        code,
        newPassword,
        username,
      });
      response.json(result);
    } catch (error) {
      next(error);
    }
  });

  // Single unified Forgot Username / Password recovery flow
  router.post("/auth/recovery/request", otpRequestLimiter, async (request, response, next) => {
    try {
      const body = request.body ?? {};
      const { phone, language } = body;
      if (
        typeof phone !== "string" ||
        (language !== undefined && !["en", "fr"].includes(language)) ||
        Object.keys(body).some((key) => !["phone", "language"].includes(key))
      ) {
        throw new HttpError(400, "Enter a valid Ghanaian mobile number.");
      }
      const result = await customerAuthService.requestOtp({
        phone,
        purpose: "password_reset",
        language,
        ipAddress: request.ip || "",
      });
      response.json(result);
    } catch (error) {
      next(error);
    }
  });

  router.post("/auth/recovery/verify", authLimiter, async (request, response, next) => {
    try {
      const body = request.body ?? {};
      const { phone, code, language } = body;
      if (
        typeof phone !== "string" ||
        typeof code !== "string" ||
        (language !== undefined && !["en", "fr"].includes(language)) ||
        Object.keys(body).some((key) => !["phone", "code", "language"].includes(key))
      ) {
        throw new HttpError(400, "Enter your mobile number and 6-digit verification code.");
      }
      const result = await customerAuthService.verifyRecoveryAndSendCredentials({
        phone,
        code,
        language,
      });
      response.json(result);
    } catch (error) {
      next(error);
    }
  });

  router.post("/auth/logout", async (request, response, next) => {
    try {
      const auth = await customerAuthService.authenticateRequest(request);
      if (auth?.rawToken) {
        await customerAuthService.logout(auth.rawToken);
      }
      clearCustomerSessionCookie(response, request, cookieOpts);
      response.json({ ok: true });
    } catch (error) {
      next(error);
    }
  });

  // --- Protected Customer Self-Service Routes ---
  router.get("/me", requireCustomer, async (request, response) => {
    response.json({
      customer: serializeCustomer(request.customer),
      session: request.customerSession,
    });
  });

  router.get("/overview", requireCustomer, async (request, response, next) => {
    try {
      const customerId = request.customer._id ?? request.customer.id;
      const overview = await usageAccountingService.getCustomerOverview(customerId);
      response.json({
        customer: serializeCustomer(request.customer),
        ...overview,
      });
    } catch (error) {
      next(error);
    }
  });

  router.get("/packages", requireCustomer, async (request, response, next) => {
    try {
      const customerId = request.customer._id ?? request.customer.id;
      const { packages } = await usageAccountingService.buildEnrichedPackages(customerId);
      response.json({ packages });
    } catch (error) {
      next(error);
    }
  });

  router.get("/usage", requireCustomer, async (request, response, next) => {
    try {
      const customerId = request.customer._id ?? request.customer.id;
      const rawGranularity = String(request.query.granularity || "daily");
      const granularity = ["hourly", "daily", "weekly", "monthly", "custom"].includes(rawGranularity)
        ? rawGranularity
        : "daily";
      const from = typeof request.query.from === "string" ? request.query.from : null;
      const to = typeof request.query.to === "string" ? request.query.to : null;
      const accountId = typeof request.query.accountId === "string" && request.query.accountId.trim()
        ? request.query.accountId.trim()
        : null;

      if (accountId) {
        // Strict ownership enforcement before filtering by accountId
        const { packages } = await usageAccountingService.buildEnrichedPackages(customerId);
        if (!packages.some((p) => p.id === accountId)) {
          throw new HttpError(403, "You do not have access to this package.");
        }
      }

      const series = await usageAccountingService.getCustomerUsageSeries(customerId, {
        granularity,
        from,
        to,
        accountId,
      });
      response.json(series);
    } catch (error) {
      next(error);
    }
  });

  router.get("/history", requireCustomer, async (request, response, next) => {
    try {
      const customerId = request.customer._id ?? request.customer.id;
      const history = await usageAccountingService.getCustomerHistory(customerId);
      response.json(history);
    } catch (error) {
      next(error);
    }
  });

  router.get("/notifications", requireCustomer, async (request, response, next) => {
    try {
      const customerId = request.customer._id ?? request.customer.id;
      const lang = normalizeLanguage(request.query.lang || request.customer.preferredLanguage);
      const notifications = await usageAccountingService.listNotifications(customerId, lang);
      response.json({ notifications });
    } catch (error) {
      next(error);
    }
  });

  router.patch("/notifications/:id/read", requireCustomer, async (request, response, next) => {
    try {
      const customerId = request.customer._id ?? request.customer.id;
      const updated = await usageAccountingService.markNotificationRead(customerId, request.params.id);
      if (!updated) throw new HttpError(404, "Notification not found.");
      response.json({ ok: true });
    } catch (error) {
      next(error);
    }
  });

  router.post("/notifications/mark-all-read", requireCustomer, async (request, response, next) => {
    try {
      const customerId = request.customer._id ?? request.customer.id;
      const count = await usageAccountingService.markAllNotificationsRead(customerId);
      response.json({ ok: true, count });
    } catch (error) {
      next(error);
    }
  });

  router.get("/profile", requireCustomer, async (request, response, next) => {
    try {
      const customerId = request.customer._id ?? request.customer.id;
      const customer = await customerAuthService.store.findCustomerById(customerId, {
        includePassword: true,
      });
      response.json({ customer: serializeCustomer(customer || request.customer) });
    } catch (error) {
      next(error);
    }
  });

  router.patch("/profile", requireCustomer, async (request, response, next) => {
    try {
      const body = request.body ?? {};
      if (Object.keys(body).some((key) => !["name", "username", "preferredLanguage"].includes(key))) {
        throw new HttpError(400, "Invalid profile fields.");
      }
      const customerId = request.customer._id ?? request.customer.id;
      const updated = await customerAuthService.updateProfile(customerId, body);
      response.json({ customer: updated });
    } catch (error) {
      next(error);
    }
  });

  router.post("/password", requireCustomer, async (request, response, next) => {
    try {
      const body = request.body ?? {};
      if (Object.keys(body).some((key) => !["currentPassword", "newPassword"].includes(key))) {
        throw new HttpError(400, "Invalid password change request.");
      }
      const customerId = request.customer._id ?? request.customer.id;
      const updated = await customerAuthService.changePassword(
        customerId,
        {
          currentPassword: body.currentPassword,
          newPassword: body.newPassword,
        },
        request.customerSession.id,
      );
      response.json({ ok: true, customer: updated });
    } catch (error) {
      next(error);
    }
  });

  router.get("/sessions", requireCustomer, async (request, response, next) => {
    try {
      const customerId = request.customer._id ?? request.customer.id;
      const sessions = await customerAuthService.listSessions(customerId, request.customerSession.id);
      response.json({ sessions });
    } catch (error) {
      next(error);
    }
  });

  router.delete("/sessions/:id", requireCustomer, async (request, response, next) => {
    try {
      const customerId = request.customer._id ?? request.customer.id;
      const result = await customerAuthService.revokeSession(customerId, request.params.id);
      if (request.params.id === request.customerSession.id) {
        clearCustomerSessionCookie(response, request, cookieOpts);
      }
      response.json(result);
    } catch (error) {
      next(error);
    }
  });

  router.post("/sessions/revoke-others", requireCustomer, async (request, response, next) => {
    try {
      const customerId = request.customer._id ?? request.customer.id;
      const result = await customerAuthService.revokeOtherSessions(customerId, request.customerSession.id);
      response.json(result);
    } catch (error) {
      next(error);
    }
  });

  router.get("/catalog", requireCustomer, async (_request, response, next) => {
    try {
      const packages = await packageRepository.listEnabled();
      response.json({
        localSimulation: Boolean(localRepository),
        packages: packages.map((plan) => ({
          id: String(plan._id ?? plan.id),
          name: plan.name,
          description: plan.description ?? "",
          pricePesewas: plan.pricePesewas,
          currency: plan.currency || "GHS",
          validityHours: plan.durationSeconds / 3600,
          durationSeconds: plan.durationSeconds,
          dataLimitBytes: plan.dataLimitBytes ?? null,
          benefits: plan.benefits ?? [],
        })),
      });
    } catch (error) {
      next(error);
    }
  });

  router.post("/purchase", requireCustomer, async (request, response, next) => {
    try {
      const body = request.body ?? {};
      const { packageId, phone, language } = body;
      if (
        typeof packageId !== "string" ||
        (phone !== undefined && typeof phone !== "string") ||
        (language !== undefined && !["en", "fr"].includes(language)) ||
        Object.keys(body).some((key) => !["packageId", "phone", "language"].includes(key))
      ) {
        throw new HttpError(400, "Select a valid package.");
      }

      const effectivePhone = phone || request.customer.phoneNumber;
      const effectiveLanguage = normalizeLanguage(language || request.customer.preferredLanguage);

      if (localRepository?.createPurchase) {
        if (!effectivePhone) {
          throw new HttpError(400, "Enter your Ghanaian mobile number to complete purchase.");
        }
        const purchase = await localRepository.createPurchase({
          packageId,
          phone: effectivePhone,
          recipientPhone: request.customer.phoneNumber || effectivePhone,
          language: effectiveLanguage,
        });
        let voucher = null;
        if (voucherService?.issueVoucherForPurchase) {
          try {
            const originHeader = request.get("origin");
            const forwardedHost = request.get("x-forwarded-host")?.split(",")[0]?.trim();
            const host = forwardedHost || request.get("host");
            const proto = request.get("x-forwarded-proto")?.split(",")[0]?.trim() || request.protocol || "https";
            const origin = originHeader && /^https?:\/\//i.test(originHeader)
              ? originHeader.replace(/\/+$/, "")
              : host
                ? `${proto}://${host}`
                : "";
            voucher = await voucherService.issueVoucherForPurchase({
              customerId: purchase.customerId || request.customer._id || request.customer.id,
              transactionId: purchase.transactionId,
              hotspotAccountId: purchase.hotspotAccountId,
              packageId: purchase.packageId || packageId,
              credentials: { username: purchase.username, password: purchase.password },
              amountPesewas: purchase.amountPesewas,
              expiresAt: purchase.expiresAt,
              origin,
            });
          } catch {
            // Do not fail a completed purchase if voucher issuance hits an unexpected error
          }
        }
        response.status(201).json({
          mode: "local-simulation",
          purchase: {
            ...purchase,
            ...(voucher ? { voucher: { ...voucher, password: purchase.password } } : {}),
          },
          ...(voucher ? { voucher: { ...voucher, password: purchase.password } } : {}),
        });
        return;
      }

      // When in live mode, direct the client to the existing Paystack /api/payments/initialize flow
      response.status(200).json({
        mode: "paystack",
        initializeEndpoint: "/api/payments/initialize",
        prefill: {
          packageId,
          phone: effectivePhone || "",
          buyingForSomeoneElse: false,
          language: effectiveLanguage,
        },
      });
    } catch (error) {
      next(error);
    }
  });

  return router;
}
