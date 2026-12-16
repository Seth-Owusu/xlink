import bcrypt from "bcryptjs";
import express from "express";
import { rateLimit } from "express-rate-limit";
import mongoose from "mongoose";
import { AdminUser } from "./models/AdminUser.js";
import { AuditLog } from "./models/AuditLog.js";
import { Package } from "./models/Package.js";
import { Router } from "./models/Router.js";
import { RouterGatewayRegistration } from "./models/RouterGatewayRegistration.js";
import { HttpError } from "./errors.js";
import { routerManagementStatusTtlMs } from "./routerManagement.js";
import { validateRouterProvisioningProfile } from "./routerProvisioningProfile.js";

const rolesAllowedToManagePackages = new Set(["owner", "administrator"]);
const allowedPackageFields = new Set([
  "name",
  "description",
  "pricePesewas",
  "currency",
  "durationSeconds",
  "speedLimits",
  "deviceLimit",
  "sessionPolicy",
  "enabled",
  "benefits",
]);

const loginLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 10,
  standardHeaders: "draft-8",
  legacyHeaders: false,
  message: {
    error: { status: 429, message: "Too many sign-in attempts. Try again later." },
  },
});
const dummyPasswordHash = bcrypt.hashSync("xlink-invalid-login-dummy", 10);

function safeUser(user) {
  return {
    id: String(user._id ?? user.id),
    email: user.email,
    role: user.role,
  };
}

function validateCredentials(body) {
  if (
    typeof body !== "object" ||
    body === null ||
    Array.isArray(body) ||
    typeof body.email !== "string" ||
    body.email.length > 254 ||
    typeof body.password !== "string" ||
    body.password.length < 1 ||
    body.password.length > 128 ||
    Object.keys(body).some((key) => !["email", "password"].includes(key))
  ) {
    throw new HttpError(400, "Provide a valid email address and password.");
  }
}

function sanitizePackageBody(body, { creating = false, existing = {} } = {}) {
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    throw new HttpError(400, "Package details must be an object.");
  }

  if (Object.keys(body).some((key) => !allowedPackageFields.has(key))) {
    throw new HttpError(400, "Package details contain unsupported fields.");
  }

  if (creating && ["name", "pricePesewas", "durationSeconds"].some((key) => !(key in body))) {
    throw new HttpError(400, "Package name, price in pesewas, and duration in seconds are required.");
  }

  const name = body.name ?? existing.name;
  const pricePesewas = body.pricePesewas ?? existing.pricePesewas;
  const durationSeconds = body.durationSeconds ?? existing.durationSeconds;
  if (
    typeof name !== "string" ||
    name.trim().length < 1 ||
    name.trim().length > 80 ||
    typeof pricePesewas !== "number" ||
    !Number.isSafeInteger(pricePesewas) ||
    pricePesewas < 1 ||
    typeof durationSeconds !== "number" ||
    !Number.isSafeInteger(durationSeconds) ||
    durationSeconds < 1
  ) {
    throw new HttpError(400, "Package name, price in pesewas, and duration in seconds are invalid.");
  }
  if (Object.keys(body).length === 0) {
    throw new HttpError(400, "Provide at least one package field to update.");
  }
  if (body.currency !== undefined && body.currency !== "GHS") {
    throw new HttpError(400, "Only GHS packages are supported.");
  }
  if (body.description !== undefined && (typeof body.description !== "string" || body.description.length > 500)) {
    throw new HttpError(400, "Package description must be 500 characters or fewer.");
  }
  if (body.enabled !== undefined && typeof body.enabled !== "boolean") {
    throw new HttpError(400, "Package enabled must be a boolean.");
  }
  if (
    body.deviceLimit !== undefined &&
    body.deviceLimit !== null &&
    (!Number.isSafeInteger(body.deviceLimit) || body.deviceLimit < 1)
  ) {
    throw new HttpError(400, "Device limit must be a positive whole number or null.");
  }
  if (body.sessionPolicy !== undefined && !["single", "multiple"].includes(body.sessionPolicy)) {
    throw new HttpError(400, "Unsupported session policy.");
  }
  if (
    body.benefits !== undefined &&
    (!Array.isArray(body.benefits) ||
      body.benefits.length > 10 ||
      !body.benefits.every((item) => typeof item === "string" && item.trim().length <= 120))
  ) {
    throw new HttpError(400, "Benefits must be a list of up to 10 short text items.");
  }
  if (body.speedLimits !== undefined) {
    const limits = body.speedLimits;
    if (
      typeof limits !== "object" ||
      limits === null ||
      Array.isArray(limits) ||
      Object.keys(limits).some((key) => !["uploadKbps", "downloadKbps"].includes(key)) ||
      Object.values(limits).some(
        (value) => value !== null && (!Number.isSafeInteger(value) || value < 1),
      )
    ) {
      throw new HttpError(400, "Speed limits must use positive whole-number Kbps values or null.");
    }
  }

  const result = {};
  for (const field of allowedPackageFields) {
    if (field === "currency") continue;
    if (field in body) result[field] = body[field];
  }
  if (creating || "name" in body) result.name = name.trim();
  if (creating || "pricePesewas" in body) result.pricePesewas = pricePesewas;
  if (creating || "durationSeconds" in body) result.durationSeconds = durationSeconds;
  return result;
}

function serializePackage(plan) {
  return {
    id: String(plan._id ?? plan.id),
    name: plan.name,
    description: plan.description ?? "",
    pricePesewas: plan.pricePesewas,
    currency: plan.currency,
    validityHours: plan.durationSeconds / 3600,
    durationSeconds: plan.durationSeconds,
    speedLimits: plan.speedLimits,
    deviceLimit: plan.deviceLimit,
    sessionPolicy: plan.sessionPolicy,
    benefits: plan.benefits ?? [],
    enabled: plan.enabled,
    createdAt: plan.createdAt,
    updatedAt: plan.updatedAt,
  };
}

function normalizeRouterDisplayName(value) {
  return value.normalize("NFKC").trim().toLowerCase();
}

const duplicateRouterDisplayNameMessage =
  "A router profile with this name already exists. Refresh the router list, then connect or edit the saved profile; no duplicate was created.";

async function assertRouterDisplayNameAvailable(routerRepository, displayName, excludedId) {
  const normalizedName = normalizeRouterDisplayName(displayName);
  const matches = (await routerRepository.list()).filter((routerRecord) =>
    String(routerRecord._id ?? routerRecord.id) !== String(excludedId ?? "") &&
    typeof routerRecord.displayName === "string" &&
    normalizeRouterDisplayName(routerRecord.displayName) === normalizedName
  );
  if (matches.length > 0) {
    throw new HttpError(409, duplicateRouterDisplayNameMessage);
  }
}

function isDuplicateRouterDisplayNameError(error) {
  return error?.code === 11000 && (
    error.keyPattern?.normalizedDisplayName === 1 ||
    error.keyValue?.normalizedDisplayName !== undefined ||
    error.keyPattern?.displayName === 1 ||
    error.keyValue?.displayName !== undefined ||
    /(?:displayName_1|router_normalized_display_name_unique)/.test(error.message ?? "")
  );
}

const allowedRouterFields = new Set([
  "displayName",
  "location",
  "vendor",
  "managementMode",
  "managementAddress",
  "deviceModel",
  "firmwareVersion",
  "hotspotSettings",
  "setupProfile",
  "enabled",
]);

function sanitizeRouterBody(body, { creating = false, existing = {} } = {}) {
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    throw new HttpError(400, "Router details must be an object.");
  }
  if (Object.keys(body).some((key) => !allowedRouterFields.has(key))) {
    throw new HttpError(400, "Router details contain unsupported fields.");
  }
  if (creating && ["displayName", "vendor", "managementMode"].some((key) => !(key in body))) {
    throw new HttpError(400, "Router name, vendor, and management mode are required.");
  }
  if (Object.keys(body).length === 0) {
    throw new HttpError(400, "Provide at least one router field to update.");
  }

  const result = {};
  const displayName = body.displayName ?? existing.displayName;
  if (
    typeof displayName !== "string" ||
    displayName.trim().length < 1 ||
    displayName.trim().length > 100
  ) {
    throw new HttpError(400, "Router name must contain 1 to 100 characters.");
  }
  if ("displayName" in body || creating) result.displayName = displayName.trim();

  if (body.location !== undefined || creating) {
    const location = body.location ?? "";
    if (typeof location !== "string" || location.trim().length > 120) {
      throw new HttpError(400, "Router location must be 120 characters or fewer.");
    }
    result.location = location.trim();
  }

  const vendor = body.vendor ?? existing.vendor;
  if (!["mikrotik", "ruijie"].includes(vendor)) {
    throw new HttpError(400, "Select a supported router vendor.");
  }
  if ("vendor" in body || creating) result.vendor = vendor;

  const managementMode = body.managementMode ?? existing.managementMode;
  if (!["private-network", "cloud"].includes(managementMode)) {
    throw new HttpError(400, "Select a supported router management mode.");
  }
  if ("managementMode" in body || creating) result.managementMode = managementMode;

  const managementAddress = body.managementAddress ?? existing.managementAddress ?? "";
  if (
    typeof managementAddress !== "string" ||
    managementAddress.trim().length > 255 ||
    (managementAddress.trim() !== "" && /\s|@/.test(managementAddress))
  ) {
    throw new HttpError(400, "Enter a valid router hostname, IP address, or management URL, or leave it blank.");
  }
  if (managementMode === "cloud" && managementAddress.trim() !== "") {
    let url;
    try {
      url = new URL(managementAddress);
    } catch {
      throw new HttpError(400, "Cloud management requires a valid HTTPS URL.");
    }
    if (url.protocol !== "https:" || url.username || url.password) {
      throw new HttpError(400, "Cloud management requires an HTTPS URL without embedded credentials.");
    }
  } else if (managementMode === "private-network" && managementAddress.trim() !== "" && (
    !/^(?:https?:\/\/)?[A-Za-z0-9._:[\]-]+(?::\d{1,5})?$/.test(managementAddress)
  )) {
    throw new HttpError(400, "Enter a valid private-network hostname, IP address, or management URL.");
  }
  if ("managementAddress" in body || creating) {
    result.managementAddress = managementAddress.trim();
  }

  for (const [field, maximum] of [["deviceModel", 100], ["firmwareVersion", 80]]) {
    if (body[field] !== undefined) {
      if (typeof body[field] !== "string" || body[field].trim().length > maximum) {
        throw new HttpError(400, `Router ${field === "deviceModel" ? "model" : "firmware version"} is too long.`);
      }
      result[field] = body[field].trim();
    }
  }

  if (body.enabled !== undefined) {
    if (typeof body.enabled !== "boolean") {
      throw new HttpError(400, "Router enabled must be a boolean.");
    }
    result.enabled = body.enabled;
  }

  if (body.hotspotSettings !== undefined) {
    const settings = body.hotspotSettings;
    if (
      typeof settings !== "object" ||
      settings === null ||
      Array.isArray(settings) ||
      Object.keys(settings).some((key) => !["ssid", "portalProfile", "packageMappings"].includes(key))
    ) {
      throw new HttpError(400, "Hotspot settings contain unsupported fields.");
    }
    const ssid = settings.ssid ?? existing.hotspotSettings?.ssid ?? "";
    const portalProfile = settings.portalProfile ?? existing.hotspotSettings?.portalProfile ?? "";
    const packageMappings = settings.packageMappings ?? existing.hotspotSettings?.packageMappings ?? [];
    if (typeof ssid !== "string" || ssid.trim().length > 32) {
      throw new HttpError(400, "SSID must be 32 characters or fewer.");
    }
    if (typeof portalProfile !== "string" || portalProfile.trim().length > 80) {
      throw new HttpError(400, "Hotspot profile must be 80 characters or fewer.");
    }
    if (
      !Array.isArray(packageMappings) ||
      packageMappings.length > 100 ||
      !packageMappings.every(
        (mapping) =>
          typeof mapping === "object" &&
          mapping !== null &&
          !Array.isArray(mapping) &&
          Object.keys(mapping).every((key) => ["packageId", "profileName"].includes(key)) &&
          typeof mapping.packageId === "string" &&
          mapping.packageId.trim().length > 0 &&
          mapping.packageId.trim().length <= 64 &&
          typeof mapping.profileName === "string" &&
          mapping.profileName.trim().length > 0 &&
          mapping.profileName.trim().length <= 80,
      ) ||
      new Set(packageMappings.map((mapping) => mapping.packageId.trim())).size !== packageMappings.length
    ) {
      throw new HttpError(400, "Provide unique package-to-router profile mappings with valid names.");
    }
    result.hotspotSettings = {
      ssid: ssid.trim(),
      portalProfile: portalProfile.trim(),
      packageMappings: packageMappings.map((mapping) => ({
        packageId: mapping.packageId.trim(),
        profileName: mapping.profileName.trim(),
      })),
    };
  }

  if (body.setupProfile !== undefined) {
    const setup = body.setupProfile;
    const allowedSetupFields = new Set([
      "routerState",
      "installationMode",
      "fullProvisioningConfirmed",
      "wifiVouchers",
      "pppoeLines",
      "brandedPortal",
      "blockHotspotSharing",
      "capacity",
      "loginPageAddress",
      "officeNetwork",
      "internetPort",
      "lanInterfaces",
      "lanCidr",
    ]);
    if (
      typeof setup !== "object" ||
      setup === null ||
      Array.isArray(setup) ||
      Object.keys(setup).some((key) => !allowedSetupFields.has(key))
    ) {
      throw new HttpError(400, "Router setup details contain unsupported fields.");
    }
    if (
      (setup.fullProvisioningConfirmed !== undefined &&
        typeof setup.fullProvisioningConfirmed !== "boolean") ||
      (setup.lanInterfaces !== undefined && !Array.isArray(setup.lanInterfaces)) ||
      (setup.lanCidr !== undefined && typeof setup.lanCidr !== "string")
    ) {
      throw new HttpError(400, "Full-provisioning confirmation and LAN settings have invalid types.");
    }

    const current = existing.setupProfile ?? {};
    const routerState = setup.routerState ?? current.routerState ?? "blank";
    const installationMode = setup.installationMode ?? current.installationMode ?? "connect-only";
    const capacity = setup.capacity ?? current.capacity ?? "S";
    const internetPort = setup.internetPort ?? current.internetPort ?? "ether1";
    const loginPageAddress = setup.loginPageAddress ?? current.loginPageAddress ?? "";
    if (!["blank", "working"].includes(routerState)) {
      throw new HttpError(400, "Choose whether the router is blank or already working.");
    }
    if (!["S", "M", "L", "XL"].includes(capacity)) {
      throw new HttpError(400, "Choose a valid expected device capacity.");
    }
    if (typeof internetPort !== "string" || !/^[A-Za-z0-9_.-]{1,15}$/.test(internetPort)) {
      throw new HttpError(400, "Choose a valid RouterOS internet interface name.");
    }
    if (
      typeof loginPageAddress !== "string" ||
      loginPageAddress.length > 253 ||
      (loginPageAddress !== "" &&
        (!/^(?=.{1,253}$)(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)(?:\.(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?))*$/.test(loginPageAddress)))
    ) {
      throw new HttpError(400, "Enter a valid login page hostname without a URL path.");
    }
    const booleanFields = [
      "wifiVouchers",
      "pppoeLines",
      "brandedPortal",
      "blockHotspotSharing",
      "officeNetwork",
    ];
    for (const field of booleanFields) {
      const value = setup[field] ?? current[field] ?? false;
      if (typeof value !== "boolean") {
        throw new HttpError(400, `Router setup option ${field} must be enabled or disabled.`);
      }
    }
    const blockHotspotSharing = setup.blockHotspotSharing ?? current.blockHotspotSharing ?? false;
    const officeNetwork = setup.officeNetwork ?? current.officeNetwork ?? false;
    if (routerState === "working" && (blockHotspotSharing || officeNetwork)) {
      throw new HttpError(400, "Hotspot sharing controls and an office network are available only for blank routers.");
    }
    result.setupProfile = {
      routerState,
      installationMode,
      fullProvisioningConfirmed:
        routerState === "blank" &&
        installationMode === "full-provisioning" &&
        setup.fullProvisioningConfirmed === true,
      wifiVouchers: setup.wifiVouchers ?? current.wifiVouchers ?? true,
      pppoeLines: setup.pppoeLines ?? current.pppoeLines ?? false,
      brandedPortal: setup.brandedPortal ?? current.brandedPortal ?? true,
      blockHotspotSharing,
      capacity,
      loginPageAddress,
      officeNetwork,
      internetPort,
      lanInterfaces: setup.lanInterfaces ?? current.lanInterfaces ?? [],
      lanCidr: setup.lanCidr ?? current.lanCidr ?? "192.168.88.1/24",
    };
    validateRouterProvisioningProfile(result.setupProfile);
  }

  return result;
}

function serializeRouter(router, { managementEnabled = false } = {}) {
  const managementApiLastCheckedAt = router.managementApiLastCheckedAt ?? null;
  const managementApiCheckTime = managementApiLastCheckedAt
    ? new Date(managementApiLastCheckedAt).getTime()
    : Number.NaN;
  const now = Date.now();
  const managementApiCheckIsFresh = Number.isFinite(managementApiCheckTime) &&
    managementApiCheckTime <= now &&
    now - managementApiCheckTime <= routerManagementStatusTtlMs;
  const managementApiStatus = !managementEnabled
    ? "not_configured"
    : managementApiCheckIsFresh
      ? router.managementApiStatus ?? "unknown"
      : router.managementApiStatus === "not_configured"
        ? "not_configured"
        : "unknown";
  return {
    id: String(router._id ?? router.id),
    displayName: router.displayName,
    location: router.location ?? "",
    vendor: router.vendor ?? "unknown",
    managementMode: router.managementMode ?? "private-network",
    managementAddress: router.managementAddress ?? "",
    deviceModel: router.deviceModel ?? "",
    firmwareVersion: router.firmwareVersion ?? "",
    hotspotSettings: {
      ssid: router.hotspotSettings?.ssid ?? "",
      portalProfile: router.hotspotSettings?.portalProfile ?? "",
      packageMappings: router.hotspotSettings?.packageMappings ?? [],
    },
    setupProfile: {
      routerState: router.setupProfile?.routerState ?? "blank",
      installationMode: router.setupProfile?.installationMode ?? "connect-only",
      fullProvisioningConfirmed: router.setupProfile?.fullProvisioningConfirmed ?? false,
      wifiVouchers: router.setupProfile?.wifiVouchers ?? true,
      pppoeLines: router.setupProfile?.pppoeLines ?? false,
      brandedPortal: router.setupProfile?.brandedPortal ?? true,
      blockHotspotSharing: router.setupProfile?.blockHotspotSharing ?? false,
      capacity: router.setupProfile?.capacity ?? "S",
      loginPageAddress: router.setupProfile?.loginPageAddress ?? "",
      officeNetwork: router.setupProfile?.officeNetwork ?? false,
      internetPort: router.setupProfile?.internetPort ?? "ether1",
      lanInterfaces: router.setupProfile?.lanInterfaces ?? [],
      lanCidr: router.setupProfile?.lanCidr ?? "192.168.88.1/24",
    },
    enabled: router.enabled ?? true,
    connectionStatus: router.connectionStatus ?? "unknown",
    registrationStatus: router.registrationStatus ?? "unregistered",
    registeredAt: router.registeredAt ?? null,
    gatewayHandshakeAt: router.gatewayHandshakeAt ?? null,
    routerAuthenticatedAt: router.routerAuthenticatedAt ?? null,
    managementApiStatus,
    managementApiLastCheckedAt,
    managementApiLastSuccessAt: router.managementApiLastSuccessAt ?? null,
    managementApiErrorCode: managementApiCheckIsFresh
      ? router.managementApiErrorCode ?? null
      : null,
    createdAt: router.createdAt,
    updatedAt: router.updatedAt,
  };
}

async function validateRouterPackageMappings(settings, packageRepository) {
  for (const mapping of settings?.packageMappings ?? []) {
    if (
      !mongoose.isValidObjectId(mapping.packageId) ||
      !(await packageRepository.findById(mapping.packageId))
    ) {
      throw new HttpError(400, "A package mapping references a package that does not exist.");
    }
  }
}

export function createAdminRouter({
  userRepository = {
    findByEmail: (email) => AdminUser.findOne({ email }).select("+passwordHash"),
    findActiveById: (id) => AdminUser.findOne({ _id: id, active: true }),
    updateLastLogin: (id, lastLoginAt) => AdminUser.updateOne({ _id: id }, { $set: { lastLoginAt } }),
  },
  packageRepository = {
    list: () => Package.find().sort({ createdAt: -1 }).lean(),
    findById: (id) => Package.findById(id),
    create: (input) => Package.create(input),
    update: (id, input) =>
      Package.findByIdAndUpdate(id, { $set: input }, { new: true, runValidators: true }),
    disable: (id) =>
      Package.findByIdAndUpdate(id, { $set: { enabled: false } }, { new: true, runValidators: true }),
  },
  routerRepository = {
    list: () => Router.find().sort({ createdAt: -1 }).lean(),
    findById: (id) => Router.findById(id),
    create: (input) => Router.create(input),
    update: (id, input) =>
      Router.findByIdAndUpdate(id, { $set: input }, { new: true, runValidators: true }),
    disable: (id) =>
      Router.findByIdAndUpdate(id, { $set: { enabled: false } }, { new: true, runValidators: true }),
  },
  routerEnrollmentService,
  routerGatewayService,
  routerGatewayRegistrationRepository = {
    findOutstandingByRouterId(routerId) {
      return RouterGatewayRegistration.findOne({
        routerId,
        $or: [
          { active: true },
          { provisioningStatus: { $in: ["revocation_pending", "revocation_failed"] } },
        ],
      }).select("_id").lean();
    },
  },
  auditRepository = {
    create: (entry) => AuditLog.create(entry),
  },
  comparePassword = (password, hash) => bcrypt.compare(password, hash),
  routerManagementEnabled = false,
} = {}) {
  const router = express.Router();

  async function queueGatewayRevocationBeforeDisable(routerId) {
    if (typeof routerGatewayService?.revokeForDisabledRouter === "function") {
      try {
        const job = await routerGatewayService.revokeForDisabledRouter(routerId);
        return job
          ? { status: "pending", jobId: job.jobId }
          : { status: "not_required" };
      } catch (error) {
        const unavailable = new HttpError(
          503,
          "Gateway peer revocation could not be queued; the router was not disabled.",
        );
        unavailable.cause = error;
        throw unavailable;
      }
    }

    if (typeof routerGatewayRegistrationRepository?.findOutstandingByRouterId !== "function") {
      throw new HttpError(
        503,
        "Gateway revocation status is unavailable; the router was not disabled.",
      );
    }

    let outstandingRegistration;
    try {
      outstandingRegistration = await routerGatewayRegistrationRepository.findOutstandingByRouterId(routerId);
    } catch (error) {
      const unavailable = new HttpError(
        503,
        "Gateway revocation status could not be verified; the router was not disabled.",
      );
      unavailable.cause = error;
      throw unavailable;
    }
    if (outstandingRegistration) {
      throw new HttpError(
        503,
        "An active or pending gateway peer requires revocation, but the gateway service is unavailable; the router was not disabled.",
      );
    }
    return { status: "not_required" };
  }

  router.post("/auth/login", loginLimiter, async (request, response, next) => {
    try {
      validateCredentials(request.body);
      const email = request.body.email.trim().toLowerCase();
      const user = await userRepository.findByEmail(email);
      const hash = user?.passwordHash ?? dummyPasswordHash;
      const passwordMatches = await comparePassword(request.body.password, hash);
      if (!user || !user.active || !passwordMatches) {
        throw new HttpError(401, "Email or password is incorrect.");
      }

      request.session.regenerate((error) => {
        if (error) {
          next(error);
          return;
        }
        request.session.adminId = String(user._id ?? user.id);
        request.session.save(async (saveError) => {
          if (saveError) {
            next(saveError);
            return;
          }
          try {
            await userRepository.updateLastLogin(user._id ?? user.id, new Date());
            response.json({ admin: safeUser(user) });
          } catch (updateError) {
            next(updateError);
          }
        });
      });
    } catch (error) {
      next(error);
    }
  });

  router.get("/auth/me", requireAdmin(userRepository), (request, response) => {
    response.json({ admin: request.admin });
  });

  router.get("/provisioning/gateway", requireAdmin(userRepository), async (_request, response, next) => {
    try {
      response.json({
        gateway: await routerGatewayService?.getProvisioningStatus?.() ?? {
        status: "unavailable",
        reason: "The WireGuard gateway is not available; router provisioning is disabled.",
      },
      });
    } catch (error) {
      next(error);
    }
  });

  router.post("/auth/logout", requireAdmin(userRepository), (request, response, next) => {
    request.session.destroy((error) => {
      if (error) {
        next(error);
        return;
      }
      response.clearCookie("xlink.sid");
      response.status(204).end();
    });
  });

  router.get("/packages", requireAdmin(userRepository), async (_request, response, next) => {
    try {
      const packages = await packageRepository.list();
      response.json({ packages: packages.map(serializePackage) });
    } catch (error) {
      next(error);
    }
  });

  router.get("/routers", requireAdmin(userRepository), async (_request, response, next) => {
    try {
      const routers = await routerRepository.list();
      response.json({
        routers: routers.map((routerRecord) =>
          serializeRouter(routerRecord, { managementEnabled: routerManagementEnabled })
        ),
      });
    } catch (error) {
      next(error);
    }
  });

  router.get(
    "/routers/:id/gateway-registration",
    requireAdmin(userRepository),
    async (request, response, next) => {
      try {
        if (!routerGatewayService) {
          response.json({ registration: null });
          return;
        }
        response.json(await routerGatewayService.getRouterRegistration(request.params.id));
      } catch (error) {
        next(error);
      }
    },
  );

  router.get(
    "/routers/:id/management-status",
    requireAdmin(userRepository),
    async (request, response, next) => {
      try {
        if (!routerGatewayService?.getRouterManagementStatus) {
          throw new HttpError(503, "Gateway-mediated router management is not enabled.");
        }
        response.json(await routerGatewayService.getRouterManagementStatus(request.params.id));
      } catch (error) {
        next(error);
      }
    },
  );

  router.post(
    "/routers/:id/management-read",
    requireAdmin(userRepository),
    requireRole(rolesAllowedToManagePackages, "You do not have permission to manage routers."),
    async (request, response, next) => {
      try {
        const body = request.body;
        if (
          !body ||
          typeof body !== "object" ||
          Array.isArray(body) ||
          Object.keys(body).some((key) => key !== "operation") ||
          typeof body.operation !== "string"
        ) {
          throw new HttpError(400, "Provide one supported read-only RouterOS operation.");
        }
        if (!routerGatewayService?.readRouterManagement) {
          throw new HttpError(503, "Gateway-mediated router management is not enabled.");
        }
        response.json(await routerGatewayService.readRouterManagement({
          routerId: request.params.id,
          operation: body.operation,
          actor: request.admin,
          ipAddress: request.ip,
        }));
      } catch (error) {
        next(error);
      }
    },
  );

  router.get(
    "/router-gateway/registrations",
    requireAdmin(userRepository),
    async (_request, response, next) => {
      try {
        response.json({
          registrations: await routerGatewayService?.listRouterRegistrations?.() ?? [],
        });
      } catch (error) {
        next(error);
      }
    },
  );

  router.post(
    "/routers/:id/gateway-registration",
    requireAdmin(userRepository),
    requireRole(rolesAllowedToManagePackages, "You do not have permission to manage router gateway registrations."),
    async (request, response, next) => {
      try {
        if (!routerGatewayService) {
          throw new HttpError(503, "WireGuard gateway registration is not enabled.");
        }
        const body = request.body;
        if (
          !body ||
          typeof body !== "object" ||
          Array.isArray(body) ||
          Object.keys(body).some((key) => key !== "wireGuardPublicKey") ||
          typeof body.wireGuardPublicKey !== "string"
        ) {
          throw new HttpError(400, "Provide only the router-generated WireGuard public key.");
        }
        const result = await routerGatewayService.registerRouter({
          routerId: request.params.id,
          wireGuardPublicKey: body.wireGuardPublicKey,
          actor: request.admin,
          ipAddress: request.ip,
        });
        response.status(result.idempotent ? 200 : 201).json(result);
      } catch (error) {
        next(error);
      }
    },
  );

  router.post(
    "/routers/:id/gateway-provisioning",
    requireAdmin(userRepository),
    requireRole(rolesAllowedToManagePackages, "You do not have permission to provision router gateway peers."),
    async (request, response, next) => {
      try {
        if (!routerGatewayService) {
          throw new HttpError(503, "WireGuard gateway provisioning is not enabled.");
        }
        if (
          request.body !== undefined &&
          (
            typeof request.body !== "object" ||
            request.body === null ||
            Array.isArray(request.body) ||
            Object.keys(request.body).length > 0
          )
        ) {
          throw new HttpError(400, "Gateway provisioning does not accept a request body.");
        }
        response.json(await routerGatewayService.requestProvisioning({
          routerId: request.params.id,
          actor: request.admin,
          ipAddress: request.ip,
        }));
      } catch (error) {
        next(error);
      }
    },
  );

  router.delete(
    "/routers/:id/gateway-registration",
    requireAdmin(userRepository),
    requireRole(rolesAllowedToManagePackages, "You do not have permission to revoke router gateway registrations."),
    async (request, response, next) => {
      try {
        if (!routerGatewayService) {
          throw new HttpError(503, "WireGuard gateway registration is not enabled.");
        }
        if (
          request.body !== undefined &&
          (
            typeof request.body !== "object" ||
            request.body === null ||
            Array.isArray(request.body) ||
            Object.keys(request.body).length > 0
          )
        ) {
          throw new HttpError(400, "Gateway revocation does not accept a request body.");
        }
        response.json(await routerGatewayService.revokeRouter({
          routerId: request.params.id,
          actor: request.admin,
          ipAddress: request.ip,
        }));
      } catch (error) {
        next(error);
      }
    },
  );

  router.get(
    "/routers/:id/enrollment",
    requireAdmin(userRepository),
    async (request, response, next) => {
      try {
        response.json(await routerEnrollmentService.getEnrollmentStatus({
          routerId: request.params.id,
          actor: request.admin,
        }));
      } catch (error) {
        next(error);
      }
    },
  );

  router.post(
    "/routers/:id/installation-script",
    requireAdmin(userRepository),
    requireRole(rolesAllowedToManagePackages, "You do not have permission to generate router installation scripts."),
    async (request, response, next) => {
      try {
        if (
          request.body !== undefined &&
          (
            typeof request.body !== "object" ||
            request.body === null ||
            Array.isArray(request.body) ||
            Object.keys(request.body).length > 0
          )
        ) {
          throw new HttpError(400, "Router installation script generation does not accept a request body.");
        }
        response.status(201).json(await routerEnrollmentService.createInstallationScript({
          routerId: request.params.id,
          actor: request.admin,
          ipAddress: request.ip,
        }));
      } catch (error) {
        next(error);
      }
    },
  );

  router.post(
    "/routers/:id/enrollment",
    requireAdmin(userRepository),
    requireRole(rolesAllowedToManagePackages, "You do not have permission to manage router enrollment."),
    async (request, response, next) => {
      try {
      if (
        request.body !== undefined &&
        (
          typeof request.body !== "object" ||
          request.body === null ||
          Array.isArray(request.body) ||
          Object.keys(request.body).length > 0
        )
      ) {
          throw new HttpError(400, "Router enrollment does not accept a request body.");
        }
        response.status(201).json(await routerEnrollmentService.createEnrollment({
          routerId: request.params.id,
          actor: request.admin,
          ipAddress: request.ip,
        }));
      } catch (error) {
        next(error);
      }
    },
  );

  router.delete(
    "/routers/:id/enrollment",
    requireAdmin(userRepository),
    requireRole(rolesAllowedToManagePackages, "You do not have permission to manage router enrollment."),
    async (request, response, next) => {
      try {
        response.json(await routerEnrollmentService.revokeEnrollment({
          routerId: request.params.id,
          actor: request.admin,
          ipAddress: request.ip,
        }));
      } catch (error) {
        next(error);
      }
    },
  );

  router.post(
    "/routers",
    requireAdmin(userRepository),
    requireRole(rolesAllowedToManagePackages, "You do not have permission to manage routers."),
    async (request, response, next) => {
      try {
        const input = sanitizeRouterBody(request.body, { creating: true });
        await validateRouterPackageMappings(input.hotspotSettings, packageRepository);
        await assertRouterDisplayNameAvailable(routerRepository, input.displayName);
        const ownerId = await routerEnrollmentService.getBusinessOwnerId(request.admin);
        let routerRecord;
        try {
          routerRecord = await routerRepository.create({
            ...input,
            normalizedDisplayName: normalizeRouterDisplayName(input.displayName),
            ownerId,
          });
        } catch (error) {
          if (isDuplicateRouterDisplayNameError(error)) {
            throw new HttpError(409, duplicateRouterDisplayNameMessage);
          }
          throw error;
        }
        await auditRepository.create({
          actorId: request.admin.id,
          action: "router.create",
          resourceType: "router",
          resourceId: String(routerRecord._id ?? routerRecord.id),
          ipAddress: request.ip,
        });
        response.status(201).json({
          router: serializeRouter(routerRecord, { managementEnabled: routerManagementEnabled }),
        });
      } catch (error) {
        next(error);
      }
    },
  );

  router.patch(
    "/routers/:id",
    requireAdmin(userRepository),
    requireRole(rolesAllowedToManagePackages, "You do not have permission to manage routers."),
    async (request, response, next) => {
      try {
        if (!mongoose.isValidObjectId(request.params.id)) {
          throw new HttpError(400, "Invalid router identifier.");
        }
        const existing = await routerRepository.findById(request.params.id);
        if (!existing) throw new HttpError(404, "Router not found.");
        const input = sanitizeRouterBody(request.body, { existing });
        if (input.displayName !== undefined) {
          if (normalizeRouterDisplayName(input.displayName) !== normalizeRouterDisplayName(existing.displayName)) {
            await assertRouterDisplayNameAvailable(routerRepository, input.displayName, request.params.id);
          }
          input.normalizedDisplayName = normalizeRouterDisplayName(input.displayName);
        }
        await validateRouterPackageMappings(input.hotspotSettings, packageRepository);
        const needsGatewayRevocation =
          input.enabled === false ||
          (input.vendor && input.vendor !== "mikrotik");
        const gatewayRevocation = needsGatewayRevocation
          ? await queueGatewayRevocationBeforeDisable(request.params.id)
          : null;
        if (input.enabled === false) {
          await routerEnrollmentService.revokePendingForDisabledRouter(request.params.id);
        }
        let routerRecord;
        try {
          routerRecord = await routerRepository.update(request.params.id, input);
        } catch (error) {
          if (isDuplicateRouterDisplayNameError(error)) {
            throw new HttpError(409, duplicateRouterDisplayNameMessage);
          }
          throw error;
        }
        if (!routerRecord) throw new HttpError(404, "Router not found.");
        if (input.setupProfile !== undefined) {
          await routerEnrollmentService.invalidateInstallationAuthorization?.(request.params.id);
        }
        await auditRepository.create({
          actorId: request.admin.id,
          action: "router.update",
          resourceType: "router",
          resourceId: String(routerRecord._id ?? routerRecord.id),
          ipAddress: request.ip,
        });
        response.json({
          router: serializeRouter(routerRecord, { managementEnabled: routerManagementEnabled }),
          ...(gatewayRevocation ? { gatewayRevocation } : {}),
        });
      } catch (error) {
        next(error);
      }
    },
  );

  router.delete(
    "/routers/:id",
    requireAdmin(userRepository),
    requireRole(rolesAllowedToManagePackages, "You do not have permission to manage routers."),
    async (request, response, next) => {
      try {
        if (!mongoose.isValidObjectId(request.params.id)) {
          throw new HttpError(400, "Invalid router identifier.");
        }
        const existing = await routerRepository.findById(request.params.id);
        if (!existing) throw new HttpError(404, "Router not found.");
        const gatewayRevocation = await queueGatewayRevocationBeforeDisable(request.params.id);
        await routerEnrollmentService.revokePendingForDisabledRouter(request.params.id);
        const routerRecord = await routerRepository.disable(request.params.id);
        if (!routerRecord) throw new HttpError(404, "Router not found.");
        await auditRepository.create({
          actorId: request.admin.id,
          action: "router.disable",
          resourceType: "router",
          resourceId: String(routerRecord._id ?? routerRecord.id),
          ipAddress: request.ip,
        });
        response.json({
          router: serializeRouter(routerRecord, { managementEnabled: routerManagementEnabled }),
          gatewayRevocation,
        });
      } catch (error) {
        next(error);
      }
    },
  );

  router.post(
    "/packages",
    requireAdmin(userRepository),
    requireRole(rolesAllowedToManagePackages),
    async (request, response, next) => {
      try {
        const input = sanitizePackageBody(request.body, { creating: true });
        const plan = await packageRepository.create(input);
        await auditRepository.create({
          actorId: request.admin.id,
          action: "package.create",
          resourceType: "package",
          resourceId: String(plan._id ?? plan.id),
          ipAddress: request.ip,
        });
        response.status(201).json({ package: serializePackage(plan) });
      } catch (error) {
        next(error);
      }
    },
  );

  router.patch(
    "/packages/:id",
    requireAdmin(userRepository),
    requireRole(rolesAllowedToManagePackages),
    async (request, response, next) => {
      try {
        if (!mongoose.isValidObjectId(request.params.id)) {
          throw new HttpError(400, "Invalid package identifier.");
        }
        const existing = await packageRepository.findById(request.params.id);
        if (!existing) throw new HttpError(404, "Package not found.");
        const input = sanitizePackageBody(request.body, { existing });
        const plan = await packageRepository.update(request.params.id, input);
        if (!plan) throw new HttpError(404, "Package not found.");
        await auditRepository.create({
          actorId: request.admin.id,
          action: "package.update",
          resourceType: "package",
          resourceId: String(plan._id ?? plan.id),
          ipAddress: request.ip,
        });
        response.json({ package: serializePackage(plan) });
      } catch (error) {
        next(error);
      }
    },
  );

  router.delete(
    "/packages/:id",
    requireAdmin(userRepository),
    requireRole(rolesAllowedToManagePackages),
    async (request, response, next) => {
      try {
        if (!mongoose.isValidObjectId(request.params.id)) {
          throw new HttpError(400, "Invalid package identifier.");
        }
        const plan = await packageRepository.disable(request.params.id);
        if (!plan) throw new HttpError(404, "Package not found.");
        await auditRepository.create({
          actorId: request.admin.id,
          action: "package.disable",
          resourceType: "package",
          resourceId: String(plan._id ?? plan.id),
          ipAddress: request.ip,
        });
        response.json({ package: serializePackage(plan) });
      } catch (error) {
        next(error);
      }
    },
  );

  return router;
}

function requireRole(allowedRoles, message = "You do not have permission to manage packages.") {
  return (request, _response, next) => {
    if (!allowedRoles.has(request.admin.role)) {
      next(new HttpError(403, message));
      return;
    }
    next();
  };
}

export function requireAdmin(userRepository) {
  return async (request, _response, next) => {
    try {
      const adminId = request.session?.adminId;
      if (!adminId) throw new HttpError(401, "Sign in is required.");
      const user = await userRepository.findActiveById(adminId);
      if (!user) throw new HttpError(401, "Sign in is required.");
      request.admin = safeUser(user);
      next();
    } catch (error) {
      next(error);
    }
  };
}
