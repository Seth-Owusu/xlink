import fs from "node:fs";
import path from "node:path";
import cors from "cors";
import express from "express";
import session from "express-session";
import helmet from "helmet";
import mongoose from "mongoose";
import MongoStore from "connect-mongo";
import { rateLimit } from "express-rate-limit";
import { createAdminRouter } from "./admin.js";
import { createLocalRouter } from "./local.js";
import { createPaymentRouter } from "./payments.js";
import { createAdminDataRouter } from "./adminData.js";
import { createCustomerPortalRouter } from "./customerPortalRoutes.js";
import { createCustomerAuthService } from "./customerAuth.js";
import { createCredentialSmsQueue } from "./credentialSmsQueue.js";
import { createUsageAccountingService } from "./usageAccounting.js";
import { createVoucherRouter } from "./voucherRoutes.js";
import { createSystemHealthRouter } from "./systemHealthRoutes.js";
import {
  createMongoRouterEnrollmentRepository,
  createRouterEnrollmentRouter,
  createRouterInstallationRouter,
  createRouterEnrollmentService,
} from "./routerEnrollment.js";
import { createRawBodyJsonParser } from "./gatewayProxyTransport.js";
import { Package } from "./models/Package.js";
import { CustomerMessage } from "./models/CustomerMessage.js";
import { errorHandler, HttpError, notFoundHandler } from "./errors.js";

const publicApiLimiter = rateLimit({
  windowMs: 60 * 1000,
  limit: 120,
  standardHeaders: "draft-8",
  legacyHeaders: false,
  skip: (request) => request.path.startsWith("/connector/"),
  message: {
    error: {
      status: 429,
      message: "Too many requests. Please try again shortly.",
    },
  },
});

const customerMessageLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 5,
  standardHeaders: "draft-8",
  legacyHeaders: false,
  message: {
    error: {
      status: 429,
      message: "Too many messages sent. Please wait before trying again.",
    },
  },
});

export function createApp({
  allowedOrigins = ["http://localhost:5173"],
  sessionSecret =
    process.env.SESSION_SECRET ??
    (process.env.NODE_ENV === "production"
      ? undefined
      : "development-only-session-secret-change-me"),
  sessionStore,
  secureCookies = process.env.NODE_ENV === "production",
  userRepository,
  adminPackageRepository,
  routerRepository,
  routerEnrollmentRepository,
  routerEnrollmentService,
  routerEnrollmentTokenTtlMs = 15 * 60 * 1000,
  routerInstallationApiUrl = process.env.PUBLIC_API_URL,
  paymentRepository,
  paymentPackageRepository = {
    findEnabledById(id) {
      if (mongoose.connection.readyState !== 1) {
        throw new HttpError(503, "Payment service is temporarily unavailable.");
      }
      return Package.findOne({ _id: id, enabled: true }).lean();
    },
  },
  customerRepository,
  hotspotAccountRepository,
  customerMessageRepository,
  compensationSettingsRepository,
  accessProvisioning,
  smsSender,
  smsService = null,
  notificationService = null,
  customerAuthService = null,
  credentialSmsQueue = null,
  usageAccountingService = null,
  voucherService = null,
  systemHealthService = null,
  paystackSecretKey = process.env.PAYSTACK_SECRET_KEY,
  credentialEncryptionKey = process.env.ACCESS_CREDENTIAL_ENCRYPTION_KEY,
  paystackCallbackUrl = process.env.PAYSTACK_CALLBACK_URL,
  paymentFetch,
  auditRepository,
  comparePassword,
  databaseType = "connected",
  localRepository,
  routerGatewayRegistrationRepository = localRepository
    ? { findOutstandingByRouterId: async () => null }
    : undefined,
  publicSettingsRepository,
  liveMonitorService,
  routerConnectorRouter,
  routerGatewayRouter,
  routerGatewayAgentRouter,
  routerGatewayService,
  gatewayProxyTransportRouter,
  proxyHealthStore,
  devStorage,
  devData,
  packageRepository = {
    async listEnabled() {
      if (mongoose.connection.readyState !== 1) {
        throw new HttpError(503, "Package service is temporarily unavailable.");
      }

      return Package.find({ enabled: true })
        .sort({ pricePesewas: 1 })
        .lean();
    },
  },
  paymentRouterId = process.env.ROUTER_CONNECTOR_ROUTER_ID,
  paymentRouterRepository,
  isDatabaseReady = () => mongoose.connection.readyState === 1,
  staticDir,
  allowMissingSessionStore = false,
} = {}) {
  if (!sessionSecret || sessionSecret.length < 32) {
    throw new Error("SESSION_SECRET must contain at least 32 characters.");
  }
  if (process.env.NODE_ENV === "production" && !sessionStore && !allowMissingSessionStore) {
    throw new Error("A persistent MongoDB session store is required in production.");
  }
  const developmentData = devStorage?.devData ?? devData ?? localRepository?.devData;
  const effectiveCredentialSmsQueue = credentialSmsQueue ?? createCredentialSmsQueue({
    devStorage: devStorage ?? null,
    smsService,
    smsSender,
    getSettings: publicSettingsRepository,
    encryptionKey: credentialEncryptionKey,
  });
  const effectiveCustomerAuthService = customerAuthService ?? createCustomerAuthService({
    devStorage: devStorage ?? null,
    smsService,
    credentialSmsQueue: effectiveCredentialSmsQueue,
    credentialEncryptionKey,
    getSettings: publicSettingsRepository,
  });
  const effectiveUsageAccountingService = usageAccountingService ?? createUsageAccountingService({
    devStorage: devStorage ?? null,
    accessProvisioning,
    smsService,
    getSettings: publicSettingsRepository,
  });

  const app = express();
  const enrollmentService = routerEnrollmentService ?? createRouterEnrollmentService({
    repository: routerEnrollmentRepository ?? createMongoRouterEnrollmentRepository(),
    userRepository,
    auditRepository,
    tokenTtlMs: routerEnrollmentTokenTtlMs,
    routerGatewayService,
    proxyHealthStore,
    credentialEncryptionKey,
    installationApiUrl: routerInstallationApiUrl,
  });
  app.disable("x-powered-by");
  app.set("trust proxy", 1);
  app.use(
    helmet({
      contentSecurityPolicy: false,
      frameguard: false,
      crossOriginEmbedderPolicy: false,
    }),
  );
  app.use(
    cors((request, callback) => {
      const origin = request.get("origin");
      if (
        !origin ||
        isAllowedOrigin(origin, allowedOrigins) ||
        isSameOriginRequest(request, origin)
      ) {
        callback(null, {
          origin: true,
          credentials: true,
          methods: ["GET", "POST", "PATCH", "PUT", "DELETE", "OPTIONS"],
          allowedHeaders: ["Accept", "Content-Type"],
        });
        return;
      }

      callback(new HttpError(403, "Origin is not allowed."));
    }),
  );
  if (systemHealthService?.requestTelemetry?.middleware) {
    app.use(systemHealthService.requestTelemetry.middleware);
  }
  app.use("/api", publicApiLimiter);
  app.use(
    "/api/payments",
    createPaymentRouter({
      paymentRepository,
      packageRepository: paymentPackageRepository,
      paymentRouterId,
      paymentRouterRepository,
      customerRepository,
      hotspotAccountRepository,
      compensationSettingsRepository,
      accessProvisioning,
      smsSender,
      smsService,
      notificationService,
      usageAccountingService: effectiveUsageAccountingService,
      customerAuthService: effectiveCustomerAuthService,
      credentialSmsQueue: effectiveCredentialSmsQueue,
      voucherService,
      getSettings: publicSettingsRepository,
      paystackSecretKey,
      credentialEncryptionKey,
      callbackUrl: paystackCallbackUrl,
      ...(paymentFetch ? { fetchImpl: paymentFetch } : {}),
    }),
  );
  if (routerConnectorRouter) {
    app.use("/api/connector", express.json({ limit: "256kb", strict: true }), routerConnectorRouter);
  }
  // Mount the more-specific management proxy path BEFORE broader /api/router-gateway
  // routers so createRawBodyJsonParser preserves exact HTTP wire bytes for HMAC verification.
  if (gatewayProxyTransportRouter) {
    app.use("/api/router-gateway/management", createRawBodyJsonParser({ limit: "256kb" }), gatewayProxyTransportRouter);
  }
  if (routerGatewayRouter) {
    app.use("/api/router-gateway", express.json({ limit: "16kb", strict: true }), routerGatewayRouter);
  }
  if (routerGatewayAgentRouter) {
    app.use("/api/router-gateway", express.json({ limit: "256kb", strict: true }), routerGatewayAgentRouter);
  }
  app.use(express.json({ limit: "16kb", strict: true }));
  const sessionCookieOptions = {
    httpOnly: true,
    secure: secureCookies,
    sameSite: secureCookies ? "none" : "lax",
    path: "/",
    maxAge: 8 * 60 * 60 * 1000,
    ...(secureCookies ? { partitioned: true } : {}),
  };
  const { maxAge: _sessionCookieMaxAge, ...sessionClearCookieOptions } = sessionCookieOptions;
  app.use(
    session({
      name: "xlink.sid",
      secret: sessionSecret,
      store: sessionStore,
      resave: false,
      saveUninitialized: false,
      cookie: sessionCookieOptions,
    }),
  );
  app.use(
    "/api/router-enrollment",
    createRouterEnrollmentRouter({ service: enrollmentService }),
  );
  app.use(
    "/api/router-installation",
    createRouterInstallationRouter({ service: enrollmentService }),
  );
  app.get("/api/health", (_request, response) => {
    const databaseConnected = isDatabaseReady();
    response.status(databaseConnected ? 200 : 503).json({
      status: databaseConnected ? "ok" : "unavailable",
      database: databaseConnected ? databaseType : "disconnected",
    });
  });

  app.get("/api/packages", async (_request, response, next) => {
    try {
      const packages = await packageRepository.listEnabled();
      response.json(
        packages.map((plan) => ({
          id: String(plan._id ?? plan.id),
          name: plan.name,
          description: plan.description ?? "",
          pricePesewas: plan.pricePesewas,
          currency: plan.currency,
          validityHours: plan.durationSeconds / 3600,
          ...(plan.dataLimitBytes != null ? { dataLimitBytes: plan.dataLimitBytes } : {}),
          benefits: plan.benefits ?? [],
        })),
      );
    } catch (error) {
      next(error);
    }
  });

  app.get("/api/public/site-settings", async (_request, response, next) => {
    try {
      const source = publicSettingsRepository
        ? await publicSettingsRepository()
        : localRepository
          ? (await localRepository.getWorkspace()).settings
          : {};
      const settings = source && typeof source === "object" ? source : {};
      const images = settings.images && typeof settings.images === "object"
        ? settings.images
        : {};
      response.json({
        portalName: settings.portalName ?? settings.businessName ?? "XLINK HOTSPOT",
        heroTitle: settings.heroTitle ?? "Stay Connected for Less.",
        portalMessage: settings.portalMessage ?? "",
        logoUrl: settings.logoUrl ?? images.logoUrl ?? "",
        images: {
          heroUrl: images.heroUrl ?? "",
          packagesUrl: images.packagesUrl ?? "",
        },
        packageDisplayEnabled: settings.packageDisplayEnabled !== false,
        layout: settings.layout ?? {
          sectionOrder: "hero-advertisements-packages",
          heroAlignment: "left",
          heroHeight: "standard",
          advertPosition: "center",
          advertSize: "medium",
          packageColumns: 3,
          theme: "original",
          typography: "system",
        },
        advertScrollDurationSeconds: settings.advertScrollDurationSeconds ?? 5,
        advertisements: Array.isArray(settings.advertisements)
          ? settings.advertisements
              .filter((advert) => advert && advert.enabled === true)
              .map((advert, index) => ({
                id: String(advert.id ?? `advert-${index + 1}`),
                title: advert.title,
                description: advert.description ?? "",
                imageUrl: advert.imageUrl ?? "",
                linkUrl: advert.linkUrl ?? "",
              }))
          : [],
        support: {
          phone: settings.supportPhone ?? settings.support?.phone ?? "",
          hours: settings.supportHours ?? settings.support?.hours ?? "",
        },
        defaultLanguage: settings.defaultLanguage === "fr" ? "fr" : "en",
        supportedLanguages: Array.isArray(settings.supportedLanguages) && settings.supportedLanguages.length > 0
          ? settings.supportedLanguages.filter((lang) => lang === "en" || lang === "fr")
          : ["en", "fr"],
        ...(Array.isArray(settings.paymentMethods)
          ? { paymentMethods: settings.paymentMethods }
          : {}),
      });
    } catch (error) {
      next(error);
    }
  });

  app.post("/api/customer-messages", customerMessageLimiter, async (request, response, next) => {
    try {
      const input = request.body;
      if (
        typeof input !== "object" ||
        input === null ||
        Array.isArray(input) ||
        Object.keys(input).some((key) => !["name", "phone", "message"].includes(key)) ||
        typeof input.name !== "string" ||
        input.name.trim().length < 2 ||
        input.name.trim().length > 80 ||
        typeof input.phone !== "string" ||
        input.phone.trim().length < 7 ||
        input.phone.trim().length > 32 ||
        !/^[+()\d\s.-]+$/.test(input.phone.trim()) ||
        typeof input.message !== "string" ||
        input.message.trim().length < 5 ||
        input.message.trim().length > 1500
      ) {
        throw new HttpError(400, "Provide your name, a valid phone number, and a message of 5 to 1500 characters.");
      }

      const messageInput = {
        name: input.name.trim(),
        phone: input.phone.trim(),
        message: input.message.trim(),
      };
      let savedMessage;
      if (customerMessageRepository?.create) {
        savedMessage = await customerMessageRepository.create(messageInput);
      } else if (developmentData?.createCustomerMessage) {
        savedMessage = developmentData.createCustomerMessage(messageInput);
      } else {
        if (mongoose.connection.readyState !== 1) {
          throw new HttpError(503, "Customer messaging is temporarily unavailable.");
        }
        savedMessage = await CustomerMessage.create(messageInput);
      }

      response.status(201).json({
        message: "Your message has been sent to the support team.",
        id: String(savedMessage._id ?? savedMessage.id),
        createdAt: savedMessage.createdAt,
      });
    } catch (error) {
      next(error);
    }
  });

  app.get("/api/public/runtime", (_request, response) => {
    response.json({ localSimulation: Boolean(localRepository) });
  });

  app.use(
    "/api/admin",
    requireAllowedMutationOrigin(allowedOrigins),
    createAdminRouter({
      userRepository,
      packageRepository: adminPackageRepository,
      routerRepository,
      routerEnrollmentService: enrollmentService,
      routerGatewayService,
      routerGatewayRegistrationRepository,
      auditRepository,
      comparePassword,
      sessionCookieOptions: sessionClearCookieOptions,
    }),
  );
  app.use(
    "/api/admin/data",
    requireAllowedMutationOrigin(allowedOrigins),
    createAdminDataRouter({
      userRepository: userRepository ?? {
        findActiveById: (id) =>
          import("./models/AdminUser.js").then(({ AdminUser }) =>
            AdminUser.findOne({ _id: id, active: true }),
          ),
      },
      hotspotAccountRepository,
      accessProvisioning,
      credentialEncryptionKey,
      liveMonitorService,
      routerGatewayService,
      smsService,
      notificationService,
      usageAccountingService: effectiveUsageAccountingService,
      customerAuthService: effectiveCustomerAuthService,
      credentialSmsQueue: effectiveCredentialSmsQueue,
      voucherService,
      devStorage: devStorage ?? (developmentData ? { devData: developmentData } : null),
    }),
  );
  if (systemHealthService) {
    app.use(
      "/api/admin/system-health",
      requireAllowedMutationOrigin(allowedOrigins),
      createSystemHealthRouter({
        userRepository: userRepository ?? {
          findActiveById: (id) =>
            import("./models/AdminUser.js").then(({ AdminUser }) =>
              AdminUser.findOne({ _id: id, active: true }),
            ),
        },
        systemHealthService,
      }),
    );
  }
  app.use(
    "/api/customer",
    requireAllowedMutationOrigin(allowedOrigins),
    createCustomerPortalRouter({
      customerAuthService: effectiveCustomerAuthService,
      usageAccountingService: effectiveUsageAccountingService,
      packageRepository,
      localRepository,
      voucherService,
      secureCookies,
    }),
  );
  if (voucherService) {
    app.use(
      "/api/vouchers",
      requireAllowedMutationOrigin(allowedOrigins),
      createVoucherRouter({
        voucherService,
        secureCookies,
      }),
    );
  }

  if (localRepository) {
    app.use(
      "/api/local",
      requireAllowedMutationOrigin(allowedOrigins),
      createLocalRouter({
        localRepository,
        userRepository,
        customerAuthService: effectiveCustomerAuthService,
        credentialSmsQueue: effectiveCredentialSmsQueue,
        voucherService,
      }),
    );
  }

  if (staticDir && fs.existsSync(staticDir)) {
    const indexHtmlPath = path.join(staticDir, "index.html");
    app.use(express.static(staticDir));
    app.use((request, response, next) => {
      if (
        (request.method === "GET" || request.method === "HEAD") &&
        !request.path.startsWith("/api/") &&
        request.path !== "/api" &&
        fs.existsSync(indexHtmlPath)
      ) {
        response.sendFile(indexHtmlPath);
        return;
      }
      next();
    });
  }

  app.use(notFoundHandler);
  app.use((error, request, response, next) => {
    if (isDatabaseUnavailableError(error)) {
      console.error("Database unavailable during API request", {
        method: request.method,
        path: request.path,
        error: error.name ?? "Error",
      });
      response.status(503).json({
        error: {
          status: 503,
          code: "DATABASE_UNAVAILABLE",
          message: "Service is temporarily unavailable because the database is offline.",
        },
      });
      return;
    }
    next(error);
  });
  app.use(errorHandler);
  return app;
}

function isDatabaseUnavailableError(error) {
  if (!error || typeof error !== "object") return false;
  if (error.name === "ValidationError" || error.name === "CastError") return false;
  if (
    error.name === "MongooseError" ||
    error.name === "MongoNetworkError" ||
    error.name === "MongoNetworkTimeoutError" ||
    error.name === "MongoServerSelectionError" ||
    error.name === "MongoNotConnectedError"
  ) {
    return true;
  }
  return typeof error.message === "string" && error.message.includes("buffering timed out");
}

function isAllowedOrigin(origin, allowedOrigins) {
  return allowedOrigins.includes(origin);
}

function isSameOriginRequest(request, origin) {
  if (!origin || !request) return false;
  let originUrl;
  try {
    originUrl = new URL(origin);
  } catch {
    return false;
  }
  const forwardedHost = request.get?.("x-forwarded-host")?.split(",")[0]?.trim();
  const host = forwardedHost || request.get?.("host");
  if (!host) return false;
  return originUrl.host.toLowerCase() === host.toLowerCase();
}

function requireAllowedMutationOrigin(allowedOrigins) {
  return (request, _response, next) => {
    if (!["POST", "PATCH", "PUT", "DELETE"].includes(request.method)) {
      next();
      return;
    }

    const origin = request.get("origin");
    if (
      !origin ||
      (!isAllowedOrigin(origin, allowedOrigins) && !isSameOriginRequest(request, origin))
    ) {
      next(new HttpError(403, "Request origin is not allowed."));
      return;
    }

    next();
  };
}
