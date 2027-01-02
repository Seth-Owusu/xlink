import express from "express";
import mongoose from "mongoose";
import { createHash, randomBytes } from "node:crypto";
import bcrypt from "bcryptjs";
import { AdminUser } from "./models/AdminUser.js";
import { AuditLog } from "./models/AuditLog.js";
import { Customer } from "./models/Customer.js";
import { HotspotAccount } from "./models/HotspotAccount.js";
import { Package } from "./models/Package.js";
import { Router } from "./models/Router.js";
import { Transaction } from "./models/Transaction.js";
import { Voucher } from "./models/Voucher.js";
import { SiteSettings } from "./models/SiteSettings.js";
import { Notification } from "./models/Notification.js";
import { CustomerMessage } from "./models/CustomerMessage.js";
import { RouterGatewayJob } from "./models/RouterGatewayJob.js";
import { RouterGatewayRegistration } from "./models/RouterGatewayRegistration.js";
import { HttpError } from "./errors.js";
import { requireAdmin } from "./admin.js";
import { decryptAccessCredentials } from "./accessCredentials.js";
import { createLiveNetworkMonitorService } from "./liveMonitorService.js";
import { sanitizeRouterCommandResult } from "./routerCommands.js";
import {
  assertHotspotAccountIdentity,
  createMongoHotspotAccountRepository,
  extractHotspotAccountIdentity,
  syncPaidHotspotAccount,
} from "./hotspotAccounts.js";
import { classifyRouterConnectivity } from "./routerConnectivity.js";

function dateStart(value) {
  const date = new Date(value);
  date.setHours(0, 0, 0, 0);
  return date;
}

function safePhone(customer) {
  return customer?.phoneNumber ?? null;
}

function normalizeManagementAddress(value) {
  if (typeof value !== "string" || !value.trim()) return null;
  const address = value.trim();
  try {
    return new URL(address.includes("://") ? address : `http://${address}`).hostname.toLowerCase();
  } catch {
    return address.toLowerCase().replace(/:\d+$/, "");
  }
}

async function bcryptHash(password) {
  return bcrypt.hash(password, 12);
}

function requireManagement(request) {
  if (!["owner", "administrator"].includes(request.admin.role)) {
    throw new HttpError(403, "You do not have permission to perform this action.");
  }
}

import {
  mountAdminSmsAndNotificationRoutes,
  validateSmsAndLanguageSettings,
} from "./adminSmsRoutes.js";
import {
  DEFAULT_NOTIFICATION_PREFERENCES,
  DEFAULT_SMS_PERMISSIONS,
  DEFAULT_SMS_RULES,
  mergeSmsTemplates,
  normalizeLanguage,
} from "./smsTemplates.js";

const allowedSettingsFields = new Set([
  "businessName", "businessContact", "supportPhone", "supportHours", "wifiSsid",
  "currency", "timezone", "logoUrl", "portalName", "heroTitle", "portalMessage",
  "images", "packageDisplayEnabled", "layout", "advertScrollDurationSeconds", "advertisements", "paymentSettings",
  "customerCompensationRatePercent",
  "defaultLanguage", "supportedLanguages", "smsTemplates", "smsPermissions", "smsRules", "notificationPreferences",
]);

const portalSectionOrders = new Set([
  "hero-advertisements-packages",
  "hero-packages-advertisements",
  "advertisements-hero-packages",
  "advertisements-packages-hero",
  "packages-hero-advertisements",
  "packages-advertisements-hero",
]);
const portalLayoutValues = {
  heroAlignment: new Set(["left", "center"]),
  heroHeight: new Set(["compact", "standard", "tall"]),
  advertPosition: new Set(["left", "center", "right"]),
  advertSize: new Set(["small", "medium", "large"]),
  theme: new Set(["original", "ocean", "forest", "sunset"]),
  typography: new Set(["system", "modern", "classic"]),
};
const portalLayoutFields = new Set([
  "sectionOrder", "heroAlignment", "heroHeight", "advertPosition",
  "advertSize", "packageColumns", "theme", "typography",
]);

const gatewayJobStatuses = ["queued", "running", "succeeded", "failed", "cancelled"];
const maximumGatewayAuditPage = 10_000;
const gatewayRegistrationStateExpectations = {
  not_requested: { active: true, reserved: true, statuses: ["pending"], jobRequired: false },
  queued: { active: true, reserved: true, statuses: ["pending", "offline"], jobRequired: true },
  provisioning: { active: true, reserved: true, statuses: ["pending", "offline"], jobRequired: true },
  provisioned: { active: true, reserved: true, statuses: ["offline", "connected"], jobRequired: true },
  failed: { active: true, reserved: true, statuses: ["offline"], jobRequired: true },
  revocation_pending: { active: false, reserved: true, statuses: ["offline"], jobRequired: true },
  revocation_failed: { active: false, reserved: true, statuses: ["offline"], jobRequired: true },
  revoked: { active: false, reserved: false, statuses: ["revoked"], jobRequired: true },
};
const gatewayJobProvisioningStates = {
  provision: {
    queued: "queued",
    running: "provisioning",
    succeeded: "provisioned",
    failed: "failed",
  },
  revoke: {
    queued: "revocation_pending",
    running: "revocation_pending",
    succeeded: "revoked",
    failed: "revocation_failed",
  },
};

function createGatewayOperationsAuditRepository() {
  return {
    listJobs({ status, skip, limit }) {
      return RouterGatewayJob.find(status ? { status } : {})
        .sort({ createdAt: -1, jobId: 1 })
        .skip(skip)
        .limit(limit)
        .lean();
    },
    countJobs({ status, unrecognized } = {}) {
      return RouterGatewayJob.countDocuments(
        status
          ? { status }
          : unrecognized
            ? { status: { $nin: gatewayJobStatuses } }
            : {},
      );
    },
    findRegistrationsForJobs(jobs) {
      const identities = [...new Set(jobs.map((job) => job.routerIdentity).filter(Boolean))];
      if (identities.length === 0) return [];
      return RouterGatewayRegistration.find({ routerIdentity: { $in: identities } })
        .select("-wireGuardPublicKey")
        .lean();
    },
    listRegistrations({ skip, limit }) {
      return RouterGatewayRegistration.find({})
        .sort({ updatedAt: -1, routerIdentity: 1 })
        .skip(skip)
        .limit(limit)
        .select("-wireGuardPublicKey")
        .lean();
    },
    countRegistrations() {
      return RouterGatewayRegistration.countDocuments({});
    },
    findJobsByIds(jobIds) {
      if (jobIds.length === 0) return [];
      return RouterGatewayJob.find({ jobId: { $in: jobIds } }).lean();
    },
  };
}

function normalizeAuditId(value) {
  return value == null ? "" : String(value);
}

function auditTimestamp(value) {
  if (value == null) return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

function gatewayJobCategory(status) {
  if (status === "queued") return "pending";
  if (status === "running") return "active";
  if (status === "succeeded" || status === "cancelled") return "completed";
  if (status === "failed") return "failed";
  return "inconsistent";
}

function auditGatewayJob(job, registration) {
  const issues = [];
  const superseded =
    registration &&
    job.status !== "cancelled" &&
    job.active !== true &&
    Boolean(registration.provisioningJobId) &&
    registration.provisioningJobId !== job.jobId;
  if (!gatewayJobStatuses.includes(job.status)) {
    issues.push("unknown_job_status");
  }
  if (!["provision", "revoke"].includes(job.operation)) {
    issues.push("unknown_operation");
  }
  if (!registration) {
    issues.push("orphaned_job_missing_registration");
  } else {
    if (normalizeAuditId(job.routerId) !== normalizeAuditId(registration.routerId)) {
      issues.push("router_id_mismatch");
    }
    if (job.routerIdentity !== registration.routerIdentity) {
      issues.push("router_identity_mismatch");
    }
    if (job.gatewayId !== registration.gatewayId) {
      issues.push("gateway_id_mismatch");
    }

    if (job.status !== "cancelled" && !superseded) {
      const expectedProvisioningStatus =
        gatewayJobProvisioningStates[job.operation]?.[job.status];
      if (
        expectedProvisioningStatus &&
        registration.provisioningStatus !== expectedProvisioningStatus
      ) {
        issues.push("provisioning_status_mismatch");
      }
      const stateExpectation =
        gatewayRegistrationStateExpectations[expectedProvisioningStatus];
      if (stateExpectation) {
        if (registration.active !== stateExpectation.active) {
          issues.push("registration_active_mismatch");
        }
        if (registration.tunnelAddressReserved !== stateExpectation.reserved) {
          issues.push("address_reservation_mismatch");
        }
        if (!stateExpectation.statuses.includes(registration.status)) {
          issues.push("registration_status_mismatch");
        }
      }
    }
    if (job.status === "cancelled") {
      const supersededByRevocation =
        job.operation === "provision" &&
        registration.provisioningJobId !== job.jobId &&
        ["revocation_pending", "revocation_failed", "revoked"].includes(
          registration.provisioningStatus,
        );
      if (job.operation === "revoke" || !supersededByRevocation) {
        issues.push("unexpected_cancelled_job");
      }
    }

    if (
      job.status !== "cancelled" &&
      registration.provisioningJobId !== job.jobId &&
      !superseded
    ) {
      issues.push("job_reference_mismatch");
    }
  }

  const activeStatus = ["queued", "running"].includes(job.status);
  if (job.active !== activeStatus) {
    issues.push("job_active_mismatch");
  }

  return {
    category: issues.length ? "inconsistent" : gatewayJobCategory(job.status),
    consistency: issues.length ? "inconsistent" : "consistent",
    issues: [...new Set(issues)],
  };
}

function serializeGatewayAuditRegistration(registration) {
  if (!registration) return null;
  return {
    id: normalizeAuditId(registration._id ?? registration.id),
    routerId: normalizeAuditId(registration.routerId),
    routerIdentity: registration.routerIdentity ?? null,
    gatewayId: registration.gatewayId ?? null,
    status: registration.status ?? null,
    active: registration.active ?? null,
    provisioningStatus: registration.provisioningStatus ?? null,
    provisioningJobId: registration.provisioningJobId ?? null,
    tunnelAddress: registration.tunnelAddress ?? null,
    tunnelAddressReserved: registration.tunnelAddressReserved ?? null,
    registeredAt: auditTimestamp(registration.registeredAt),
    connectedAt: auditTimestamp(registration.connectedAt),
    lastHandshakeAt: auditTimestamp(registration.lastHandshakeAt),
    revokedAt: auditTimestamp(registration.revokedAt),
    createdAt: auditTimestamp(registration.createdAt),
    updatedAt: auditTimestamp(registration.updatedAt),
  };
}

function serializeGatewayAuditJob(job, registration) {
  const audit = auditGatewayJob(job, registration);
  return {
    id: normalizeAuditId(job._id ?? job.id),
    jobId: job.jobId,
    gatewayId: job.gatewayId,
    routerId: normalizeAuditId(job.routerId),
    routerIdentity: job.routerIdentity,
    operation: job.operation,
    status: job.status,
    category: audit.category,
    consistency: audit.consistency,
    issues: audit.issues,
    active: job.active,
    attempts: job.attempts ?? 0,
    errorCode: job.errorCode ?? null,
    leaseExpiresAt: auditTimestamp(job.leaseExpiresAt),
    completedAt: auditTimestamp(job.completedAt),
    createdAt: auditTimestamp(job.createdAt),
    updatedAt: auditTimestamp(job.updatedAt),
    registration: serializeGatewayAuditRegistration(registration),
  };
}

function serializeRegistrationAuditRecord(registration, job) {
  const issues = [];
  const provisioningStatus = registration.provisioningStatus;
  const hasJobReference = Boolean(registration.provisioningJobId);
  const stateExpectation = gatewayRegistrationStateExpectations[provisioningStatus];
  if (!stateExpectation) {
    issues.push("unknown_provisioning_status");
  }
  if (job) {
    issues.push(...auditGatewayJob(job, registration).issues);
  } else if (hasJobReference) {
    issues.push("missing_job");
  } else if (stateExpectation?.jobRequired) {
    issues.push("missing_job_reference");
  }
  if (provisioningStatus === "not_requested" && hasJobReference) {
    issues.push("unexpected_job_reference");
  }
  if (stateExpectation) {
    if (registration.active !== stateExpectation.active) {
      issues.push("registration_active_mismatch");
    }
    if (registration.tunnelAddressReserved !== stateExpectation.reserved) {
      issues.push("address_reservation_mismatch");
    }
    if (!stateExpectation.statuses.includes(registration.status)) {
      issues.push("registration_status_mismatch");
    }
  }
  const uniqueIssues = [...new Set(issues)];
  const category = uniqueIssues.length
    ? "inconsistent"
    : job
      ? gatewayJobCategory(job.status)
      : "pending";
  const audit = {
    category,
    consistency: uniqueIssues.length ? "inconsistent" : "consistent",
    issues: uniqueIssues,
  };
  return {
    registration: serializeGatewayAuditRegistration(registration),
    job: job
      ? {
          jobId: job.jobId,
          operation: job.operation,
          status: job.status,
          active: job.active,
          createdAt: auditTimestamp(job.createdAt),
          updatedAt: auditTimestamp(job.updatedAt),
          completedAt: auditTimestamp(job.completedAt),
        }
      : null,
    category: audit.category,
    consistency: audit.consistency,
    issues: audit.issues,
  };
}

function parseAuditPagination(value, fallback, maximum) {
  if (value === undefined) return fallback;
  if (typeof value !== "string" || !/^[1-9]\d*$/.test(value)) {
    throw new HttpError(400, "Gateway audit pagination values must be positive integers.");
  }
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed > maximum) {
    throw new HttpError(400, `Gateway audit pagination values cannot exceed ${maximum}.`);
  }
  return parsed;
}

function isOptionalHttpUrl(value) {
  if (typeof value !== "string" || value.length > 2048) return false;
  if (!value) return true;
  try {
    const url = new URL(value);
    return url.protocol === "http:" || url.protocol === "https:";
  } catch {
    return false;
  }
}

function validatePortalSettings(input) {
  if (
    (input.logoUrl !== undefined && !isOptionalHttpUrl(input.logoUrl)) ||
    (input.portalName !== undefined && (typeof input.portalName !== "string" || input.portalName.length > 100)) ||
    (input.heroTitle !== undefined && (typeof input.heroTitle !== "string" || input.heroTitle.length > 100)) ||
    (input.portalMessage !== undefined && (typeof input.portalMessage !== "string" || input.portalMessage.length > 500)) ||
    (input.packageDisplayEnabled !== undefined && typeof input.packageDisplayEnabled !== "boolean") ||
    (input.layout !== undefined &&
      (
        typeof input.layout !== "object" ||
        input.layout === null ||
        Array.isArray(input.layout) ||
        Object.keys(input.layout).length !== portalLayoutFields.size ||
        Object.keys(input.layout).some((key) => !portalLayoutFields.has(key)) ||
        !portalSectionOrders.has(input.layout.sectionOrder) ||
        Object.entries(portalLayoutValues).some(([key, values]) => !values.has(input.layout[key])) ||
        !Number.isInteger(input.layout.packageColumns) ||
        input.layout.packageColumns < 1 ||
        input.layout.packageColumns > 4
      )) ||
    (input.advertScrollDurationSeconds !== undefined &&
      (!Number.isInteger(input.advertScrollDurationSeconds) ||
        input.advertScrollDurationSeconds < 3 ||
        input.advertScrollDurationSeconds > 60))
  ) {
    throw new HttpError(400, "Provide valid portal settings and an advert rotation interval from 3 to 60 seconds.");
  }

  if (input.images !== undefined) {
    const images = input.images;
    if (
      typeof images !== "object" ||
      images === null ||
      Array.isArray(images) ||
      Object.keys(images).some((key) => !["heroUrl", "packagesUrl"].includes(key)) ||
      (images.heroUrl !== undefined && !isOptionalHttpUrl(images.heroUrl)) ||
      (images.packagesUrl !== undefined && !isOptionalHttpUrl(images.packagesUrl))
    ) {
      throw new HttpError(400, "Provide valid HTTP or HTTPS portal image URLs.");
    }
  }

  if (input.advertisements !== undefined) {
    const advertisements = input.advertisements;
    if (!Array.isArray(advertisements) || advertisements.length > 50) {
      throw new HttpError(400, "Add no more than 50 adverts.");
    }
    const ids = new Set();
    for (const advert of advertisements) {
      if (
        typeof advert !== "object" ||
        advert === null ||
        Array.isArray(advert) ||
        Object.keys(advert).some((key) =>
          !["id", "title", "description", "imageUrl", "linkUrl", "enabled"].includes(key),
        ) ||
        typeof advert.id !== "string" ||
        !advert.id.trim() ||
        advert.id.length > 64 ||
        ids.has(advert.id) ||
        typeof advert.title !== "string" ||
        !advert.title.trim() ||
        advert.title.length > 100 ||
        typeof advert.description !== "string" ||
        advert.description.length > 500 ||
        !isOptionalHttpUrl(advert.imageUrl) ||
        !isOptionalHttpUrl(advert.linkUrl) ||
        typeof advert.enabled !== "boolean"
      ) {
        throw new HttpError(400, "Provide valid advert titles, text, HTTP or HTTPS URLs, and visibility.");
      }
      ids.add(advert.id);
    }
  }
}

export function createAdminDataRouter({
  userRepository = {
    findActiveById: (id) => AdminUser.findOne({ _id: id, active: true }),
  },
  hotspotAccountRepository = createMongoHotspotAccountRepository(),
  transactionRepository = {
    findByIdWithCredentials: (id) =>
      Transaction.findById(id).select("+accessCredentialsEncrypted"),
    save: (transaction) => transaction.save(),
  },
  auditRepository = {
    create: (input) => AuditLog.create(input),
  },
  gatewayOperationsAuditRepository = createGatewayOperationsAuditRepository(),
  isDatabaseReady = () => mongoose.connection?.readyState === 1,
  accessProvisioning,
  routerGatewayService,
  routerRepository = {
    listEnabled: () => Router.find({ enabled: true }).sort({ createdAt: -1 }).lean(),
  },
  credentialEncryptionKey = process.env.ACCESS_CREDENTIAL_ENCRYPTION_KEY,
  liveMonitorService = createLiveNetworkMonitorService({ accessProvisioning }),
  smsService = null,
  notificationService = null,
  usageAccountingService = null,
  customerAuthService = null,
  credentialSmsQueue = null,
  voucherService = null,
  devStorage = null,
} = {}) {
  const router = express.Router();
  router.use(requireAdmin(userRepository));

  const isDbReady = () => isDatabaseReady();

  async function loadSettingsDoc() {
    if (!isDbReady() && devStorage?.devData) {
      return devStorage.devData.getSettings().settings;
    }
    const settings = await SiteSettings.findOne({ key: "default" }).lean();
    return settings || {};
  }

  mountAdminSmsAndNotificationRoutes({
    router,
    isDbReady,
    devStorage,
    smsService,
    notificationService,
    getSettings: loadSettingsDoc,
    auditRepository,
  });

  router.get("/gateway-operations", async (request, response, next) => {
    try {
      requireManagement(request);
      if (!isDbReady()) {
        throw new HttpError(
          503,
          "Gateway operations audit is temporarily unavailable because the database is disconnected.",
        );
      }
      const page = parseAuditPagination(request.query.page, 1, maximumGatewayAuditPage);
      const registrationPage = parseAuditPagination(
        request.query.registrationPage,
        1,
        maximumGatewayAuditPage,
      );
      const pageSize = parseAuditPagination(request.query.pageSize, 25, 100);
      const status = request.query.status ?? "all";
      if (
        typeof status !== "string" ||
        (status !== "all" && !gatewayJobStatuses.includes(status))
      ) {
        throw new HttpError(400, "Select a valid gateway job status filter.");
      }

      const jobFilter = status === "all" ? null : status;
      const jobSkip = (page - 1) * pageSize;
      const registrationSkip = (registrationPage - 1) * pageSize;
      if (!Number.isSafeInteger(jobSkip) || !Number.isSafeInteger(registrationSkip)) {
        throw new HttpError(400, "Gateway audit pagination offset is too large.");
      }
      const [
        jobs,
        totalJobs,
        statusCounts,
        registrations,
        totalRegistrations,
        unrecognizedJobs,
        totalQueue,
      ] = await Promise.all([
        gatewayOperationsAuditRepository.listJobs({
          status: jobFilter,
          skip: jobSkip,
          limit: pageSize,
        }),
        gatewayOperationsAuditRepository.countJobs({ status: jobFilter }),
        Promise.all(gatewayJobStatuses.map(async (jobStatus) => [
          jobStatus,
          await gatewayOperationsAuditRepository.countJobs({ status: jobStatus }),
        ])),
        gatewayOperationsAuditRepository.listRegistrations({
          skip: registrationSkip,
          limit: pageSize,
        }),
        gatewayOperationsAuditRepository.countRegistrations(),
        gatewayOperationsAuditRepository.countJobs({ unrecognized: true }),
        gatewayOperationsAuditRepository.countJobs({}),
      ]);

      const [jobRegistrations, referencedJobs] = await Promise.all([
        gatewayOperationsAuditRepository.findRegistrationsForJobs(jobs),
        gatewayOperationsAuditRepository.findJobsByIds(
          registrations
            .map((registration) => registration.provisioningJobId)
            .filter(Boolean),
        ),
      ]);
      const registrationsByIdentity = new Map(
        jobRegistrations.map((registration) => [registration.routerIdentity, registration]),
      );
      const jobsById = new Map(referencedJobs.map((job) => [job.jobId, job]));

      response.json({
        jobs: jobs.map((job) =>
          serializeGatewayAuditJob(
            job,
            registrationsByIdentity.get(job.routerIdentity) ?? null,
          ),
        ),
        pagination: {
          page,
          pageSize,
          total: totalJobs,
          totalPages: Math.ceil(totalJobs / pageSize),
        },
        statusCounts: {
          ...Object.fromEntries(statusCounts),
          unrecognized: unrecognizedJobs,
          total: totalQueue,
        },
        registrationAudit: {
          records: registrations.map((registration) =>
            serializeRegistrationAuditRecord(
              registration,
              registration.provisioningJobId
                ? jobsById.get(registration.provisioningJobId) ?? null
                : null,
            ),
          ),
          pagination: {
            page: registrationPage,
            pageSize,
            total: totalRegistrations,
            totalPages: Math.ceil(totalRegistrations / pageSize),
          },
        },
      });
    } catch (error) {
      next(error);
    }
  });

  router.get("/dashboard", async (_request, response, next) => {
    try {
      if (!isDbReady() && devStorage?.devData) {
        response.json(devStorage.devData.getDashboardSummary());
        return;
      }
      const now = new Date();
      const today = dateStart(now);
      const month = new Date(now.getFullYear(), now.getMonth(), 1);
      const [
        successfulToday,
        successfulMonth,
        successfulAll,
        failedAll,
        customers,
        activeAccounts,
        routers,
        recentTransactions,
        topBuyers,
        compensationTotal,
        siteSettings,
      ] = await Promise.all([
        Transaction.aggregate([
          { $match: { status: "success", verifiedAt: { $gte: today } } },
          { $group: { _id: null, revenue: { $sum: "$amountPesewas" }, count: { $sum: 1 } } },
        ]),
        Transaction.aggregate([
          { $match: { status: "success", verifiedAt: { $gte: month } } },
          { $group: { _id: null, revenue: { $sum: "$amountPesewas" }, count: { $sum: 1 } } },
        ]),
        Transaction.countDocuments({ status: "success" }),
        Transaction.countDocuments({ status: "failed" }),
        Customer.countDocuments({ status: "active" }),
        HotspotAccount.countDocuments({ accessStatus: "active", expiresAt: { $gt: now } }),
        Router.countDocuments({ enabled: true }),
        Transaction.find()
          .sort({ createdAt: -1 })
          .limit(10)
          .populate("customerId", "phoneNumber")
          .populate("packageId", "name")
          .lean(),
        Transaction.aggregate([
          { $match: { status: "success", buyerPhone: { $type: "string", $ne: "" } } },
          {
            $group: {
              _id: "$buyerPhone",
              purchaseCount: { $sum: 1 },
              totalSpentPesewas: { $sum: "$amountPesewas" },
              compensationPesewas: { $sum: { $ifNull: ["$compensationPesewas", 0] } },
            },
          },
          { $sort: { totalSpentPesewas: -1, purchaseCount: -1, _id: 1 } },
          { $limit: 5 },
        ]),
        Transaction.aggregate([
          { $match: { status: "success" } },
          {
            $group: {
              _id: null,
              compensationPesewas: { $sum: { $ifNull: ["$compensationPesewas", 0] } },
            },
          },
        ]),
        SiteSettings.findOne({ key: "default" })
          .select("customerCompensationRatePercent")
          .lean(),
      ]);

      response.json({
        summary: {
          revenueTodayPesewas: successfulToday[0]?.revenue ?? 0,
          revenueMonthPesewas: successfulMonth[0]?.revenue ?? 0,
          successfulTransactions: successfulAll,
          failedTransactions: failedAll,
          totalCustomers: customers,
          activeSessions: activeAccounts,
          totalRouters: routers,
          paymentsToday: successfulToday[0]?.count ?? 0,
          paymentsMonth: successfulMonth[0]?.count ?? 0,
          compensationTrackedPesewas: compensationTotal[0]?.compensationPesewas ?? 0,
          customerCompensationRatePercent: siteSettings?.customerCompensationRatePercent ?? 0,
        },
        recentTransactions: recentTransactions.map((transaction) => ({
          id: String(transaction._id),
          reference: transaction.reference,
          customerPhone: safePhone(transaction.customerId),
          packageName: transaction.packageSnapshot?.name ?? transaction.packageId?.name ?? null,
          amountPesewas: transaction.amountPesewas,
          status: transaction.status,
          activationStatus: transaction.activationStatus,
          smsStatus: transaction.smsStatus,
          createdAt: transaction.createdAt,
        })),
        topBuyers: topBuyers.map((buyer) => ({
          buyerPhone: buyer._id,
          purchaseCount: buyer.purchaseCount,
          totalSpentPesewas: buyer.totalSpentPesewas,
          compensationPesewas: buyer.compensationPesewas,
        })),
      });
    } catch (error) {
      next(error);
    }
  });

  router.get("/customers", async (request, response, next) => {
    try {
      const search = String(request.query.search ?? "").trim().toLowerCase();
      if (!isDbReady() && devStorage?.devData) {
        const result = devStorage.devData.getCustomers();
        const filtered = search
          ? result.customers.filter((c) =>
              String(c.phoneNumber ?? "").toLowerCase().includes(search) ||
              String(c.username ?? "").toLowerCase().includes(search) ||
              String(c.name ?? "").toLowerCase().includes(search),
            )
          : result.customers;
        response.json({ customers: filtered });
        return;
      }
      const now = new Date();
      const customers = await Customer.find().select("+passwordHash").sort({ createdAt: -1 }).lean();
      const customerIds = customers.map((customer) => customer._id);
      const [purchases, accounts, usageTotals] = await Promise.all([
        Transaction.aggregate([
          { $match: { customerId: { $in: customerIds } } },
          { $group: { _id: "$customerId", purchaseCount: { $sum: 1 }, totalPesewas: { $sum: "$amountPesewas" } } },
        ]),
        HotspotAccount.aggregate([
          { $match: { customerId: { $in: customerIds }, accessStatus: "active", expiresAt: { $gt: now } } },
          { $group: { _id: "$customerId", activeSessions: { $sum: 1 } } },
        ]),
        HotspotAccount.aggregate([
          { $match: { customerId: { $in: customerIds } } },
          { $group: { _id: "$customerId", totalBytesUsed: { $sum: { $ifNull: ["$totalBytes", 0] } } } },
        ]),
      ]);
      const purchaseMap = new Map(purchases.map((row) => [String(row._id), row]));
      const accountMap = new Map(accounts.map((row) => [String(row._id), row]));
      const usageMap = new Map(usageTotals.map((row) => [String(row._id), row]));
      const rows = customers.map((customer) => ({
        id: String(customer._id),
        phoneNumber: customer.phoneNumber,
        username: customer.username || null,
        name: customer.name || "",
        preferredLanguage: normalizeLanguage(customer.preferredLanguage),
        status: customer.status,
        hasPassword: Boolean(customer.passwordHash),
        mustChangePassword: Boolean(customer.mustChangePassword),
        credentialsSmsStatus: customer.credentialsSmsStatus || "not_sent",
        credentialsSmsSentAt: customer.credentialsSmsSentAt || null,
        credentialsSmsError: customer.credentialsSmsError || "",
        credentialsSmsAttempts: customer.credentialsSmsAttempts || 0,
        lastLoginAt: customer.lastLoginAt || null,
        createdAt: customer.createdAt,
        purchaseCount: purchaseMap.get(String(customer._id))?.purchaseCount ?? 0,
        totalPesewas: purchaseMap.get(String(customer._id))?.totalPesewas ?? 0,
        activeSessions: accountMap.get(String(customer._id))?.activeSessions ?? 0,
        totalBytesUsed: usageMap.get(String(customer._id))?.totalBytesUsed ?? 0,
      }));
      const filtered = search
        ? rows.filter((c) =>
            String(c.phoneNumber ?? "").toLowerCase().includes(search) ||
            String(c.username ?? "").toLowerCase().includes(search) ||
            String(c.name ?? "").toLowerCase().includes(search),
          )
        : rows;
      response.json({ customers: filtered });
    } catch (error) {
      next(error);
    }
  });

  router.get("/accounting/status", async (_request, response, next) => {
    try {
      if (!usageAccountingService) {
        response.json({
          sync: { lastRunAt: null, lastSuccessAt: null, lastError: "Accounting service unavailable.", available: false },
          health: { totalActive: 0, liveCount: 0, unavailableCount: 0, discrepantCount: 0 },
          discrepancies: [],
        });
        return;
      }
      response.json(await usageAccountingService.getAdminAccountingStatus());
    } catch (error) {
      next(error);
    }
  });

  router.get("/customers/:id/usage", async (request, response, next) => {
    try {
      if (!usageAccountingService) {
        throw new HttpError(503, "Usage accounting service is unavailable.");
      }
      if (isDbReady() && !mongoose.isValidObjectId(request.params.id)) {
        throw new HttpError(400, "Invalid customer identifier.");
      }
      const usage = await usageAccountingService.getAdminCustomerUsage(request.params.id);
      response.json(usage);
    } catch (error) {
      next(error);
    }
  });

  router.get("/customers/:id", async (request, response, next) => {
    try {
      const smsDeliveryHistory = credentialSmsQueue?.listDeliveryHistory
        ? await credentialSmsQueue.listDeliveryHistory(request.params.id, 15).catch(() => [])
        : [];
      if (!isDbReady() && devStorage?.devData) {
        const detail = devStorage.devData.getCustomerDetail(request.params.id);
        if (!detail) throw new HttpError(404, "Customer not found.");
        response.json({ ...detail, smsDeliveryHistory });
        return;
      }
      if (!mongoose.isValidObjectId(request.params.id)) throw new HttpError(400, "Invalid customer identifier.");
      const customer = await Customer.findById(request.params.id).select("+passwordHash").lean();
      if (!customer) throw new HttpError(404, "Customer not found.");
      const [transactions, accounts] = await Promise.all([
        Transaction.find({ customerId: customer._id }).sort({ createdAt: -1 }).lean(),
        HotspotAccount.find({ customerId: customer._id }).sort({ createdAt: -1 }).lean(),
      ]);
      response.json({
        customer: {
          id: String(customer._id),
          phoneNumber: customer.phoneNumber,
          username: customer.username || null,
          name: customer.name || "",
          preferredLanguage: normalizeLanguage(customer.preferredLanguage),
          status: customer.status,
          hasPassword: Boolean(customer.passwordHash),
          mustChangePassword: Boolean(customer.mustChangePassword),
          credentialsSmsStatus: customer.credentialsSmsStatus || "not_sent",
          credentialsSmsSentAt: customer.credentialsSmsSentAt || null,
          credentialsSmsError: customer.credentialsSmsError || "",
          credentialsSmsAttempts: customer.credentialsSmsAttempts || 0,
          lastLoginAt: customer.lastLoginAt || null,
          createdAt: customer.createdAt,
        },
        transactions,
        accounts,
        smsDeliveryHistory,
      });
    } catch (error) {
      next(error);
    }
  });

  router.post("/customers/:id/resend-credentials-sms", async (request, response, next) => {
    try {
      requireManagement(request);
      if (!customerAuthService?.adminResendCredentials) {
        throw new HttpError(503, "Customer credential SMS service is unavailable.");
      }
      if (isDbReady() && !mongoose.isValidObjectId(request.params.id)) {
        throw new HttpError(400, "Invalid customer identifier.");
      }
      const result = await customerAuthService.adminResendCredentials(request.params.id);
      if (auditRepository?.create && mongoose.isValidObjectId(request.admin.id)) {
        await auditRepository.create({
          actorId: request.admin.id,
          action: "customer.credentials_sms.resend",
          resourceType: "customer",
          resourceId: String(request.params.id),
          metadata: { deliveryStatus: result.deliveryStatus, queued: result.queued },
          ipAddress: request.ip,
        }).catch(() => {});
      }
      response.json(result);
    } catch (error) {
      next(error);
    }
  });

  router.patch("/customers/:id", async (request, response, next) => {
    try {
      requireManagement(request);
      if (!isDbReady() && devStorage?.devData) {
        const customer = devStorage.devData.updateCustomer(request.params.id, request.body);
        if (!customer) throw new HttpError(404, "Customer not found.");
        if (request.body?.status === "disabled" && customerAuthService?.revokeAllSessionsForCustomer) {
          await customerAuthService.revokeAllSessionsForCustomer(request.params.id).catch(() => {});
        }
        const { passwordHash: _pwHash, ...safeCustomer } = customer;
        response.json({ customer: { ...safeCustomer, id: String(customer._id ?? customer.id) } });
        return;
      }
      if (!mongoose.isValidObjectId(request.params.id)) throw new HttpError(400, "Invalid customer identifier.");
      if (Object.keys(request.body ?? {}).some((key) => !["status", "phoneNumber", "name", "preferredLanguage"].includes(key))) {
        throw new HttpError(400, "Unsupported customer fields.");
      }
      const update = {};
      if (request.body.status !== undefined) {
        if (!["active", "disabled"].includes(request.body.status)) throw new HttpError(400, "Invalid customer status.");
        update.status = request.body.status;
      }
      if (request.body.phoneNumber !== undefined) {
        if (typeof request.body.phoneNumber !== "string" || !/^\+233\d{9}$/.test(request.body.phoneNumber)) {
          throw new HttpError(400, "Enter a valid Ghanaian phone number.");
        }
        update.phoneNumber = request.body.phoneNumber;
      }
      if (request.body.name !== undefined) {
        if (typeof request.body.name !== "string" || request.body.name.trim().length > 120) {
          throw new HttpError(400, "Customer name must be 120 characters or fewer.");
        }
        update.name = request.body.name.trim();
      }
      if (request.body.preferredLanguage !== undefined) {
        if (!["en", "fr"].includes(request.body.preferredLanguage)) {
          throw new HttpError(400, "Preferred language must be 'en' or 'fr'.");
        }
        update.preferredLanguage = request.body.preferredLanguage;
      }
      const customer = await Customer.findByIdAndUpdate(
        request.params.id,
        { $set: update },
        { returnDocument: "after", runValidators: true },
      );
      if (!customer) throw new HttpError(404, "Customer not found.");
      if (update.status === "disabled" && customerAuthService?.revokeAllSessionsForCustomer) {
        await customerAuthService.revokeAllSessionsForCustomer(String(customer._id)).catch(() => {});
      }
      await AuditLog.create({
        actorId: request.admin.id,
        action: update.status === "disabled" ? "customer.suspend" : update.status === "active" ? "customer.reactivate" : "customer.update",
        resourceType: "customer",
        resourceId: String(customer._id),
        ipAddress: request.ip,
      });
      response.json({ customer });
    } catch (error) {
      next(error);
    }
  });

  router.get("/connections", async (_request, response, next) => {
    try {
      if (!isDbReady() && devStorage?.devData) {
        let liveConnections = null;
        if (accessProvisioning?.activeSessions) {
          try {
            const active = await accessProvisioning.activeSessions();
            liveConnections = Array.isArray(active) ? active : null;
          } catch {
            liveConnections = null;
          }
        }
        response.json(devStorage.devData.getConnections(liveConnections));
        return;
      }
      const accounts = await HotspotAccount.find()
        .sort({ activatedAt: -1 })
        .populate("customerId", "phoneNumber")
        .populate("packageId", "name")
        .lean();
      let liveConnections = null;
      if (accessProvisioning?.activeSessions) {
        try {
          const active = await accessProvisioning.activeSessions();
          liveConnections = Array.isArray(active) ? active : null;
        } catch {
          liveConnections = null;
        }
      }
      response.json({
        connections: accounts.map((account) => ({
          id: String(account._id),
          username: account.usernameReference,
          customerPhone: safePhone(account.customerId),
          packageName: account.packageId?.name ?? null,
          status: account.accessStatus,
          ipAddress: null,
          macAddress: null,
          connectionStart: account.activatedAt,
          expiresAt: account.expiresAt,
          sessionReference: account.sessionReference ?? null,
        })),
        liveConnections: liveConnections ?? [],
        liveDataAvailable: liveConnections !== null,
        unavailableReason: liveConnections === null
          ? "Live MikroTik active-session data is unavailable."
          : null,
      });
    } catch (error) {
      next(error);
    }
  });

  router.get("/transactions", async (_request, response, next) => {
    try {
      if (!isDbReady() && devStorage?.devData) {
        response.json(devStorage.devData.getTransactions());
        return;
      }
      const transactions = await Transaction.find()
        .sort({ createdAt: -1 })
        .populate("customerId", "phoneNumber")
        .populate("routerId", "displayName")
        .lean();
      response.json({
        transactions: transactions.map((transaction) => ({
          id: String(transaction._id),
          reference: transaction.reference,
          routerId: transaction.routerId?._id
            ? String(transaction.routerId._id)
            : transaction.routerId
              ? String(transaction.routerId)
              : null,
          routerName: transaction.routerId?.displayName ?? null,
          customerPhone: safePhone(transaction.customerId),
          buyerPhone: transaction.buyerPhone,
          recipientPhone: transaction.recipientPhone,
          packageName: transaction.packageSnapshot?.name,
          amountPesewas: transaction.amountPesewas,
          currency: transaction.currency,
          provider: transaction.provider,
          status: transaction.status,
          activationStatus: transaction.activationStatus,
          errorCode: transaction.errorCode ?? null,
          lastCommandId: transaction.lastCommandId ?? null,
          smsStatus: transaction.smsStatus,
          createdAt: transaction.createdAt,
          verifiedAt: transaction.verifiedAt,
        })),
      });
    } catch (error) {
      next(error);
    }
  });

  router.post("/transactions/:id/activation-retry", async (request, response, next) => {
    try {
      requireManagement(request);
      if (!mongoose.isValidObjectId(request.params.id)) throw new HttpError(400, "Invalid transaction identifier.");
      if (!accessProvisioning?.activate) throw new HttpError(503, "Hotspot provisioning is not configured.");
      const transaction = await transactionRepository.findByIdWithCredentials(request.params.id);
      if (!transaction) throw new HttpError(404, "Transaction not found.");
      if (transaction.status !== "success") throw new HttpError(409, "Only successful payments can be retried.");
      const credentials = transaction.accessCredentialsEncrypted
        ? decryptAccessCredentials(transaction.accessCredentialsEncrypted, credentialEncryptionKey, transaction.reference)
        : null;
      if (!credentials) throw new HttpError(409, "This transaction has no reusable access credentials.");

      const identity = extractHotspotAccountIdentity(transaction, credentials);
      assertHotspotAccountIdentity(identity, { requireDuration: true });

      const existingAccount = await hotspotAccountRepository.findForTransaction(identity);
      if (
        existingAccount?.transactionId &&
        String(existingAccount.transactionId) !== String(identity.transactionId)
      ) {
        throw new HttpError(
          409,
          "A hotspot account for this router and username is already linked to another transaction.",
        );
      }
      if (existingAccount && ["expired", "revoked"].includes(existingAccount.accessStatus)) {
        throw new HttpError(
          409,
          "This hotspot account is already expired or revoked and cannot be reactivated by retry.",
        );
      }
      if (existingAccount?.accessStatus === "active") {
        const reconciled = await syncPaidHotspotAccount({
          transaction,
          credentials,
          status: "active",
          hotspotAccountRepository,
        });
        if (transaction.activationStatus !== "active" || transaction.errorCode) {
          transaction.activationStatus = "active";
          transaction.errorCode = null;
          await transactionRepository.save(transaction);
        }
        response.json({
          activationStatus: "active",
          alreadyActive: true,
          hotspotAccountId: String(reconciled.account._id ?? reconciled.account.id),
          expiresAt: reconciled.account.expiresAt,
        });
        return;
      }
      if (transaction.activationStatus === "active") {
        const reconciled = await syncPaidHotspotAccount({
          transaction,
          credentials,
          status: "active",
          activatedAt: transaction.verifiedAt ? new Date(transaction.verifiedAt) : new Date(),
          hotspotAccountRepository,
        });
        await auditRepository.create({
          actorId: request.admin.id,
          action: "payment.activation-retry",
          resourceType: "transaction",
          resourceId: String(transaction._id ?? transaction.id),
          metadata: {
            hotspotAccountId: String(reconciled.account._id ?? reconciled.account.id),
            routerId: String(reconciled.account.routerId),
            reconciledWithoutRouterCall: true,
          },
          ipAddress: request.ip,
        });
        response.json({
          activationStatus: "active",
          alreadyActive: true,
          hotspotAccountId: String(reconciled.account._id ?? reconciled.account.id),
          expiresAt: reconciled.account.expiresAt,
        });
        return;
      }

      let activation;
      let activationError = null;
      try {
        activation = await accessProvisioning.activate(transaction, credentials);
      } catch (error) {
        activation = null;
        activationError = error;
      }
      if (activation !== true && (typeof activation !== "object" || activation === null || activation.active !== true)) {
        const isUncertain =
          activationError?.uncertain === true ||
          activationError?.errorCode === "activation_uncertain";
        try {
          await syncPaidHotspotAccount({
            transaction,
            credentials,
            status: "failed",
            hotspotAccountRepository,
          });
        } catch (accountError) {
          console.error("Failed hotspot account record could not be saved during retry.", {
            transactionId: String(transaction._id ?? transaction.id),
            error: accountError instanceof Error ? accountError.name : "Error",
          });
        }
        transaction.activationStatus = "failed";
        transaction.errorCode = isUncertain ? "activation_uncertain" : "activation_failed";
        if (activationError?.commandId) {
          transaction.lastCommandId = activationError.commandId;
        }
        transaction.activationAttempts = (transaction.activationAttempts ?? 0) + 1;
        await transactionRepository.save(transaction);
        throw new HttpError(
          isUncertain ? 504 : 502,
          isUncertain
            ? "Hotspot activation outcome is uncertain and requires reconciliation before retrying."
            : "Hotspot activation failed.",
        );
      }

      let synced;
      try {
        synced = await syncPaidHotspotAccount({
          transaction,
          credentials,
          status: "active",
          activatedAt: new Date(),
          hotspotAccountRepository,
        });
      } catch (accountError) {
        transaction.activationStatus = "failed";
        transaction.errorCode = "account_record_failed";
        if (typeof activation === "object" && activation?.commandId) {
          transaction.lastCommandId = activation.commandId;
        }
        transaction.activationAttempts = (transaction.activationAttempts ?? 0) + 1;
        await transactionRepository.save(transaction);
        throw accountError;
      }

      if (["expired", "revoked"].includes(synced.account.accessStatus)) {
        throw new HttpError(
          409,
          "This hotspot account is already expired or revoked and cannot be reactivated by retry.",
        );
      }

      transaction.activationStatus = "active";
      transaction.errorCode = null;
      if (typeof activation === "object" && activation?.commandId) {
        transaction.lastCommandId = activation.commandId;
      }
      transaction.activationAttempts = (transaction.activationAttempts ?? 0) + 1;
      await transactionRepository.save(transaction);
      await auditRepository.create({
        actorId: request.admin.id,
        action: "payment.activation-retry",
        resourceType: "transaction",
        resourceId: String(transaction._id ?? transaction.id),
        metadata: {
          hotspotAccountId: String(synced.account._id ?? synced.account.id),
          routerId: String(synced.account.routerId),
          ...(typeof activation === "object" && activation?.commandId ? { commandId: activation.commandId } : {}),
          ...(typeof activation === "object" && activation?.reconciled ? { reconciledByCoordinator: true } : {}),
        },
        ipAddress: request.ip,
      });
      response.json({
        activationStatus: "active",
        hotspotAccountId: String(synced.account._id ?? synced.account.id),
        expiresAt: synced.account.expiresAt,
        ...(typeof activation === "object" && activation?.commandId ? { commandId: activation.commandId } : {}),
        ...(typeof activation === "object" && activation?.reconciled ? { reconciled: true } : {}),
      });
    } catch (error) {
      next(error);
    }
  });

  function deriveRequestOrigin(request) {
    const originHeader = request.get("origin");
    if (originHeader && /^https?:\/\//i.test(originHeader)) {
      return originHeader.replace(/\/+$/, "");
    }
    const forwardedHost = request.get("x-forwarded-host")?.split(",")[0]?.trim();
    const host = forwardedHost || request.get("host");
    if (!host) return "";
    const proto = request.get("x-forwarded-proto")?.split(",")[0]?.trim() || request.protocol || "https";
    return `${proto}://${host}`;
  }

  router.get("/vouchers", async (request, response, next) => {
    try {
      if (voucherService) {
        const result = await voucherService.listVouchers({
          search: typeof request.query.search === "string" ? request.query.search : "",
          status: typeof request.query.status === "string" ? request.query.status : "all",
          packageId: typeof request.query.packageId === "string" ? request.query.packageId : "all",
        });
        response.json(result);
        return;
      }
      if (!isDbReady() && devStorage?.devData) {
        response.json(devStorage.devData.getVouchers());
        return;
      }
      const vouchers = await Voucher.find().sort({ createdAt: -1 }).populate("packageId", "name").lean();
      response.json({
        vouchers: vouchers.map((voucher) => ({
          id: String(voucher._id),
          packageName: voucher.packageId?.name ?? null,
          status: voucher.disabled ? "disabled" : voucher.usageCount >= voucher.usageLimit ? "used" : voucher.expiresAt && voucher.expiresAt < new Date() ? "expired" : "unused",
          usageCount: voucher.usageCount,
          usageLimit: voucher.usageLimit,
          expiresAt: voucher.expiresAt,
          createdAt: voucher.createdAt,
        })),
      });
    } catch (error) {
      next(error);
    }
  });

  router.get("/vouchers/:id", async (request, response, next) => {
    try {
      if (!voucherService) {
        throw new HttpError(501, "Voucher details are unavailable.");
      }
      response.json(await voucherService.getVoucherDetail(request.params.id));
    } catch (error) {
      next(error);
    }
  });

  router.post("/vouchers/generate", async (request, response, next) => {
    try {
      requireManagement(request);
      if (request.admin.role === "support") throw new HttpError(403, "Support accounts cannot generate vouchers.");
      if (voucherService) {
        const {
          packageId,
          quantity = 1,
          expiresAt = null,
          usageLimit = 1,
          codePrefix = "XL",
          codeFormat = "alphanumeric",
          codeLength = 8,
          codeSeparator = "-",
          passwordFormat = null,
          passwordLength = null,
        } = request.body ?? {};
        const result = await voucherService.generateVoucherBatch({
          packageId,
          quantity,
          expiresAt,
          usageLimit,
          codePrefix,
          codeFormat,
          codeLength,
          codeSeparator,
          passwordFormat,
          passwordLength,
          actorId: request.admin.id,
          origin: deriveRequestOrigin(request),
          ipAddress: request.ip || "",
        });
        response.status(201).json(result);
        return;
      }
      if (!isDbReady() && devStorage?.devData) {
        const { packageId, quantity = 1, expiresAt = null } = request.body ?? {};
        const result = devStorage.devData.generateVouchers({ packageId, quantity, expiresAt, actorId: request.admin.id });
        response.status(201).json(result);
        return;
      }
      const { packageId, quantity = 1, expiresAt = null } = request.body ?? {};
      if (
        !mongoose.isValidObjectId(packageId) ||
        !Number.isSafeInteger(quantity) ||
        quantity < 1 ||
        quantity > 100 ||
        (expiresAt !== null && typeof expiresAt !== "string")
      ) {
        throw new HttpError(400, "Provide a valid package, quantity from 1 to 100, and optional expiry.");
      }
      const plan = await Package.findById(packageId);
      if (!plan || !plan.enabled) throw new HttpError(404, "Package not found or disabled.");
      const expiryDate = expiresAt ? new Date(expiresAt) : null;
      if (expiryDate && (Number.isNaN(expiryDate.getTime()) || expiryDate <= new Date())) {
        throw new HttpError(400, "Voucher expiry must be in the future.");
      }
      const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
      const vouchers = [];
      for (let index = 0; index < quantity; index += 1) {
        let code;
        let tokenHash;
        do {
          code = Array.from(randomBytes(8), (byte) => alphabet[byte % alphabet.length]).join("");
          tokenHash = createHash("sha256").update(code).digest("hex");
        } while (await Voucher.exists({ tokenHash }));
        const voucher = await Voucher.create({
          tokenHash,
          packageId: plan._id,
          expiresAt: expiryDate,
          usageLimit: 1,
          usageCount: 0,
          disabled: false,
        });
        vouchers.push({ id: String(voucher._id), code, packageName: plan.name, expiresAt: expiryDate });
      }
      await AuditLog.create({
        actorId: request.admin.id,
        action: "voucher.generate",
        resourceType: "voucher",
        resourceId: `${quantity}-vouchers`,
        metadata: { packageId: String(plan._id), quantity },
        ipAddress: request.ip,
      });
      if (notificationService) {
        void notificationService.create({
          type: "voucher_generated",
          severity: "low",
          title: "Vouchers generated",
          message: `${quantity} voucher(s) generated for ${plan.name}.`,
          link: "/admin/vouchers",
          metadata: { packageId: String(plan._id), quantity },
          recipientRoles: ["owner", "administrator"],
        });
      }
      response.status(201).json({ vouchers });
    } catch (error) {
      next(error);
    }
  });

  router.post("/vouchers/:id/disable", async (request, response, next) => {
    try {
      requireManagement(request);
      if (request.admin.role === "support") throw new HttpError(403, "Support accounts cannot disable vouchers.");
      if (voucherService) {
        const result = await voucherService.revokeVoucher({
          id: request.params.id,
          actorId: request.admin.id,
          ipAddress: request.ip || "",
        });
        response.json({ disabled: true, ...result });
        return;
      }
      if (!isDbReady() && devStorage?.devData) {
        const disabled = devStorage.devData.disableVoucher(request.params.id, request.admin.id);
        if (!disabled) throw new HttpError(404, "Voucher not found.");
        response.json({ disabled: true });
        return;
      }
      if (!mongoose.isValidObjectId(request.params.id)) throw new HttpError(400, "Invalid voucher identifier.");
      const voucher = await Voucher.findByIdAndUpdate(
        request.params.id,
        { $set: { disabled: true } },
        { returnDocument: "after", runValidators: true },
      );
      if (!voucher) throw new HttpError(404, "Voucher not found.");
      await AuditLog.create({
        actorId: request.admin.id,
        action: "voucher.disable",
        resourceType: "voucher",
        resourceId: String(voucher._id),
        ipAddress: request.ip,
      });
      response.json({ disabled: true });
    } catch (error) {
      next(error);
    }
  });

  router.post("/vouchers/:id/revoke", async (request, response, next) => {
    try {
      requireManagement(request);
      if (request.admin.role === "support") throw new HttpError(403, "Support accounts cannot revoke vouchers.");
      if (!voucherService) throw new HttpError(501, "Voucher revocation is unavailable.");
      const result = await voucherService.revokeVoucher({
        id: request.params.id,
        actorId: request.admin.id,
        ipAddress: request.ip || "",
      });
      response.json(result);
    } catch (error) {
      next(error);
    }
  });

  router.post("/vouchers/:id/qr/regenerate", async (request, response, next) => {
    try {
      requireManagement(request);
      if (request.admin.role === "support") throw new HttpError(403, "Support accounts cannot regenerate QR codes.");
      if (!voucherService) throw new HttpError(501, "QR code regeneration is unavailable.");
      const result = await voucherService.regenerateQrToken({
        id: request.params.id,
        actorId: request.admin.id,
        origin: deriveRequestOrigin(request),
        ipAddress: request.ip || "",
      });
      response.json(result);
    } catch (error) {
      next(error);
    }
  });

  router.post("/vouchers/:id/qr/revoke", async (request, response, next) => {
    try {
      requireManagement(request);
      if (request.admin.role === "support") throw new HttpError(403, "Support accounts cannot revoke QR codes.");
      if (!voucherService) throw new HttpError(501, "QR code revocation is unavailable.");
      const result = await voucherService.revokeQrToken({
        id: request.params.id,
        actorId: request.admin.id,
        ipAddress: request.ip || "",
      });
      response.json(result);
    } catch (error) {
      next(error);
    }
  });

  router.post("/vouchers/:id/resend-sms", async (request, response, next) => {
    try {
      requireManagement(request);
      if (request.admin.role === "support") throw new HttpError(403, "Support accounts cannot resend voucher SMS.");
      if (!voucherService) throw new HttpError(501, "Voucher SMS resend is unavailable.");
      const phoneOverride = typeof request.body?.phone === "string" ? request.body.phone.trim() : "";
      const result = await voucherService.resendVoucherSms({
        id: request.params.id,
        phoneOverride,
        actorId: request.admin.id,
        origin: deriveRequestOrigin(request),
        ipAddress: request.ip || "",
      });
      response.json(result);
    } catch (error) {
      next(error);
    }
  });

  router.get("/reports", async (request, response, next) => {
    try {
      if (!isDbReady() && devStorage?.devData) {
        response.json(devStorage.devData.getReports(request.query.start, request.query.end));
        return;
      }
      const start = typeof request.query.start === "string" && request.query.start
        ? new Date(`${request.query.start}T00:00:00.000Z`)
        : null;
      const end = typeof request.query.end === "string" && request.query.end
        ? new Date(`${request.query.end}T23:59:59.999Z`)
        : null;
      if ((start && Number.isNaN(start.getTime())) || (end && Number.isNaN(end.getTime())) || (start && end && start > end)) {
        throw new HttpError(400, "Provide a valid start and end date.");
      }
      const dateMatch = start || end
        ? { createdAt: { ...(start ? { $gte: start } : {}), ...(end ? { $lte: end } : {}) } }
        : {};
      const [revenueByStatus, packageSales] = await Promise.all([
        Transaction.aggregate([
          { $match: dateMatch },
          { $group: { _id: "$status", count: { $sum: 1 }, amountPesewas: { $sum: "$amountPesewas" } } },
        ]),
        Transaction.aggregate([
          { $match: { status: "success", ...dateMatch } },
          { $group: { _id: "$packageSnapshot.name", sales: { $sum: 1 }, revenuePesewas: { $sum: "$amountPesewas" } } },
          { $sort: { sales: -1 } },
        ]),
      ]);
      const [customerGrowth, voucherStats, failedPayments, connectionStats] = await Promise.all([
        Customer.aggregate([
          { $match: dateMatch },
          { $group: { _id: { $dateToString: { format: "%Y-%m-%d", date: "$createdAt" } }, customers: { $sum: 1 } } },
          { $sort: { _id: 1 } },
        ]),
        Voucher.aggregate([
          { $match: dateMatch },
          { $group: { _id: "$disabled", count: { $sum: 1 } } },
        ]),
        Transaction.countDocuments({ status: "failed", ...dateMatch }),
        HotspotAccount.aggregate([
          { $match: dateMatch },
          { $group: { _id: "$accessStatus", count: { $sum: 1 } } },
        ]),
      ]);
      response.json({
        revenueByStatus,
        packageSales,
        customerGrowth,
        voucherStats,
        failedPayments,
        connectionStats,
      });
    } catch (error) {
      next(error);
    }
  });

  router.get("/audit", async (_request, response, next) => {
    try {
      if (!isDbReady() && devStorage?.devData) {
        response.json(devStorage.devData.getAuditLogs());
        return;
      }
      const events = await AuditLog.find().sort({ createdAt: -1 }).limit(500).populate("actorId", "email role").lean();
      response.json({
        events: events.map((event) => ({
          id: String(event._id),
          actor: event.actorId?.email ?? null,
          action: event.action,
          resourceType: event.resourceType,
          resourceId: event.resourceId,
          metadata: event.metadata,
          ipAddress: event.ipAddress ?? null,
          createdAt: event.createdAt,
        })),
      });
    } catch (error) {
      next(error);
    }
  });

  router.get("/staff", async (request, response, next) => {
    try {
      if (!isDbReady() && devStorage?.devData) {
        response.json(devStorage.devData.getStaff());
        return;
      }
      const users = await AdminUser.find().sort({ createdAt: -1 }).lean();
      response.json({
        staff: users.map((user) => ({
          id: String(user._id),
          email: user.email,
          role: user.role,
          active: user.active,
          lastLoginAt: user.lastLoginAt,
          createdAt: user.createdAt,
        })),
      });
    } catch (error) {
      next(error);
    }
  });

  router.post("/staff", async (request, response, next) => {
    try {
      if (request.admin.role !== "owner") throw new HttpError(403, "Only the owner may create staff accounts.");
      const { email, password, role = "administrator" } = request.body ?? {};
      if (
        typeof email !== "string" ||
        !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ||
        email.length > 254 ||
        typeof password !== "string" ||
        password.length < 14 ||
        password.length > 72 ||
        !["owner", "administrator", "support"].includes(role)
      ) {
        throw new HttpError(400, "Provide a valid staff email, 14–72 character password, and role.");
      }
      if (!isDbReady() && devStorage?.devData) {
        const staff = devStorage.devData.createStaff({ email: email.trim().toLowerCase(), passwordHash: await bcryptHash(password), role, actorId: request.admin.id });
        response.status(201).json({ staff });
        return;
      }
      const existing = await AdminUser.findOne({ email: email.trim().toLowerCase() });
      if (existing) throw new HttpError(409, "A staff account already uses that email.");
      const staff = await AdminUser.create({
        email: email.trim().toLowerCase(),
        passwordHash: await bcryptHash(password),
        role,
        active: true,
        audit: { createdBy: request.admin.id },
      });
      await AuditLog.create({
        actorId: request.admin.id,
        action: "staff.create",
        resourceType: "staff",
        resourceId: String(staff._id),
        ipAddress: request.ip,
      });
      response.status(201).json({ staff: { id: String(staff._id), email: staff.email, role: staff.role, active: staff.active } });
    } catch (error) {
      next(error);
    }
  });

  router.patch("/staff/:id", async (request, response, next) => {
    try {
      if (request.admin.role !== "owner") throw new HttpError(403, "Only the owner may change staff access.");
      if (!isDbReady() && devStorage?.devData) {
        const update = { ...request.body };
        if (update.password) update.passwordHash = await bcryptHash(update.password);
        const staff = devStorage.devData.updateStaff(request.params.id, update, request.admin.id);
        if (!staff) throw new HttpError(404, "Staff account not found.");
        response.json({ staff });
        return;
      }
      if (!mongoose.isValidObjectId(request.params.id)) throw new HttpError(400, "Invalid staff identifier.");
      if (Object.keys(request.body ?? {}).some((key) => !["email", "role", "active", "password"].includes(key))) {
        throw new HttpError(400, "Unsupported staff fields.");
      }
      if (Object.keys(request.body ?? {}).length === 0) throw new HttpError(400, "Provide at least one staff field.");
      const update = {};
      if (request.body.email !== undefined) {
        if (typeof request.body.email !== "string" || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(request.body.email) || request.body.email.length > 254) {
          throw new HttpError(400, "Enter a valid staff email.");
        }
        const email = request.body.email.trim().toLowerCase();
        const existing = await AdminUser.findOne({ email, _id: { $ne: request.params.id } });
        if (existing) throw new HttpError(409, "A staff account already uses that email.");
        update.email = email;
      }
      if (request.body.role !== undefined) {
        if (!["owner", "administrator", "support"].includes(request.body.role)) throw new HttpError(400, "Invalid staff role.");
        update.role = request.body.role;
      }
      if (request.body.active !== undefined) {
        if (typeof request.body.active !== "boolean") throw new HttpError(400, "Staff active state must be a boolean.");
        update.active = request.body.active;
      }
      if (request.body.password !== undefined) {
        if (typeof request.body.password !== "string" || request.body.password.length < 14 || request.body.password.length > 72) {
          throw new HttpError(400, "The new password must be 14 to 72 characters.");
        }
        update.passwordHash = await bcryptHash(request.body.password);
      }
      const staff = await AdminUser.findByIdAndUpdate(request.params.id, { $set: update }, { returnDocument: "after", runValidators: true });
      if (!staff) throw new HttpError(404, "Staff account not found.");
      await AuditLog.create({
        actorId: request.admin.id,
        action: "staff.update",
        resourceType: "staff",
        resourceId: String(staff._id),
        metadata: update,
        ipAddress: request.ip,
      });
      response.json({ staff: { id: String(staff._id), email: staff.email, role: staff.role, active: staff.active } });
    } catch (error) {
      next(error);
    }
  });

  router.delete("/staff/:id", async (request, response, next) => {
    try {
      if (request.admin.role !== "owner") throw new HttpError(403, "Only the owner may delete staff accounts.");
      if (request.params.id === request.admin.id) throw new HttpError(400, "The owner cannot delete their own account.");
      if (!isDbReady() && devStorage?.devData) {
        const deleted = devStorage.devData.deleteStaff(request.params.id, request.admin.id);
        if (!deleted) throw new HttpError(404, "Staff account not found.");
        response.status(204).end();
        return;
      }
      if (!mongoose.isValidObjectId(request.params.id)) throw new HttpError(400, "Invalid staff identifier.");
      if (request.params.id === request.admin.id) throw new HttpError(400, "The owner cannot delete their own account.");
      const existing = await AdminUser.findById(request.params.id);
      if (!existing) throw new HttpError(404, "Staff account not found.");
      if (existing.role === "owner") throw new HttpError(400, "Owner accounts cannot be deleted.");
      await AdminUser.deleteOne({ _id: existing._id });
      await AuditLog.create({
        actorId: request.admin.id,
        action: "staff.delete",
        resourceType: "staff",
        resourceId: String(existing._id),
        ipAddress: request.ip,
      });
      response.status(204).end();
    } catch (error) {
      next(error);
    }
  });

  router.get("/settings", async (_request, response, next) => {
    try {
      if (!isDbReady() && devStorage?.devData) {
        response.json(devStorage.devData.getSettings());
        return;
      }
      const settingsDoc = await SiteSettings.findOneAndUpdate(
        { key: "default" },
        { $setOnInsert: { key: "default" } },
        { returnDocument: "after", upsert: true, setDefaultsOnInsert: true },
      ).lean();
      response.json({
        settings: {
          ...settingsDoc,
          defaultLanguage: normalizeLanguage(settingsDoc?.defaultLanguage),
          supportedLanguages: Array.isArray(settingsDoc?.supportedLanguages) && settingsDoc.supportedLanguages.length > 0
            ? settingsDoc.supportedLanguages
            : ["en", "fr"],
          smsTemplates: mergeSmsTemplates(settingsDoc?.smsTemplates),
          smsPermissions: { ...DEFAULT_SMS_PERMISSIONS, ...(settingsDoc?.smsPermissions || {}) },
          smsRules: { ...DEFAULT_SMS_RULES, ...(settingsDoc?.smsRules || {}) },
          notificationPreferences: {
            ...DEFAULT_NOTIFICATION_PREFERENCES,
            ...(settingsDoc?.notificationPreferences || {}),
          },
        },
      });
    } catch (error) {
      next(error);
    }
  });

  router.patch("/settings", async (request, response, next) => {
    try {
      requireManagement(request);
      if (request.admin.role === "support") throw new HttpError(403, "Support accounts cannot change settings.");
      if (
        typeof request.body !== "object" ||
        request.body === null ||
        Array.isArray(request.body) ||
        Object.keys(request.body).some((key) => !allowedSettingsFields.has(key))
      ) {
        throw new HttpError(400, "Provide supported settings fields.");
      }
      validatePortalSettings(request.body);
      validateSmsAndLanguageSettings(request.body);
      if (
        request.body?.customerCompensationRatePercent !== undefined &&
        (typeof request.body.customerCompensationRatePercent !== "number" ||
          !Number.isFinite(request.body.customerCompensationRatePercent) ||
          request.body.customerCompensationRatePercent < 0 ||
          request.body.customerCompensationRatePercent > 100)
      ) {
        throw new HttpError(400, "Customer compensation rate must be a number between 0 and 100.");
      }
      if (!isDbReady() && devStorage?.devData) {
        response.json(devStorage.devData.updateSettings(request.body, request.admin.id));
        return;
      }
      if (request.body.paymentSettings !== undefined) {
        const payment = request.body.paymentSettings;
        if (
          typeof payment !== "object" ||
          payment === null ||
          Object.keys(payment).some((key) => !["callbackUrl", "publicEnabled"].includes(key)) ||
          (payment.callbackUrl !== undefined && (typeof payment.callbackUrl !== "string" || payment.callbackUrl.length > 2048)) ||
          (payment.publicEnabled !== undefined && typeof payment.publicEnabled !== "boolean")
        ) {
          throw new HttpError(400, "Invalid payment settings.");
        }
      }
      const settings = await SiteSettings.findOneAndUpdate(
        { key: "default" },
        { $set: request.body },
        { returnDocument: "after", upsert: true, runValidators: true, setDefaultsOnInsert: true },
      );
      await AuditLog.create({
        actorId: request.admin.id,
        action: "settings.update",
        resourceType: "settings",
        resourceId: "default",
        ipAddress: request.ip,
      });
      response.json({ settings });
    } catch (error) {
      next(error);
    }
  });

  router.get("/notifications", async (request, response, next) => {
    try {
      const filter = typeof request.query.filter === "string" ? request.query.filter : "all";
      const category = typeof request.query.category === "string" ? request.query.category : "all";
      if (!isDbReady() && devStorage?.devData) {
        if (notificationService) {
          const result = await notificationService.listForAdmin(request.admin, { filter, category });
          response.json({
            notifications: result.items,
            unreadCount: result.unreadCount,
            total: result.total,
            archivedCount: result.archivedCount,
          });
          return;
        }
        const raw = devStorage.devData.getNotifications();
        response.json({
          notifications: raw.notifications,
          unreadCount: raw.notifications.filter((n) => !n.read).length,
          total: raw.notifications.length,
          archivedCount: 0,
        });
        return;
      }

      // Check real low voucher stock and persist deduplicated alert if needed
      if (notificationService) {
        try {
          const prefs = await notificationService.resolvePreferences();
          const lowThreshold = Number(prefs.lowVoucherThreshold) || 10;
          const unusedVouchers = await Voucher.countDocuments({
            disabled: false,
            usageCount: 0,
            $or: [{ expiresAt: null }, { expiresAt: { $gt: new Date() } }],
          });
          const totalVouchers = await Voucher.countDocuments({ disabled: false });
          if (totalVouchers > 0 && unusedVouchers <= lowThreshold) {
            await notificationService.create({
              type: "voucher_low",
              severity: "medium",
              title: "Vouchers running low",
              message: `Only ${unusedVouchers} unused voucher(s) remain (threshold: ${lowThreshold}).`,
              link: "/admin/vouchers",
              metadata: { unusedVouchers, lowThreshold },
              recipientRoles: ["owner", "administrator"],
              dedupeKey: `voucher-low-${unusedVouchers}`,
            });
          }
        } catch {
          // Do not fail notifications list if voucher check errors.
        }
        const result = await notificationService.listForAdmin(request.admin, { filter, category });
        response.json({
          notifications: result.items,
          unreadCount: result.unreadCount,
          total: result.total,
          archivedCount: result.archivedCount,
        });
        return;
      }

      const [failedActivations, offlineRouters, failedTransactions] = await Promise.all([
        Transaction.countDocuments({ status: "success", activationStatus: "failed" }),
        Router.countDocuments({ enabled: true, connectionStatus: "offline" }),
        Transaction.countDocuments({ status: "failed", createdAt: { $gte: new Date(Date.now() - 24 * 60 * 60 * 1000) } }),
      ]);
      const notifications = [];
      if (failedActivations) notifications.push({ id: "activation-failures", type: "activation", severity: "high", title: "Hotspot activation failures", message: `${failedActivations} successful payments have pending or failed hotspot activation.`, read: false, count: failedActivations, link: "/admin/payments" });
      if (offlineRouters) notifications.push({ id: "offline-routers", type: "router", severity: "high", title: "Routers offline", message: `${offlineRouters} enabled router profiles are offline.`, read: false, count: offlineRouters, link: "/admin/routers" });
      if (failedTransactions) notifications.push({ id: "failed-payments", type: "payment", severity: "medium", title: "Failed payments in the last 24 hours", message: `${failedTransactions} payment transactions failed.`, read: false, count: failedTransactions, link: "/admin/payments" });
      const stored = await Notification.find().sort({ createdAt: -1 }).limit(500).lean();
      notifications.push(...stored.map((item) => ({
        id: String(item._id),
        type: item.type,
        severity: item.severity,
        title: item.title,
        message: item.message,
        read: item.read,
        link: item.link || "",
        count: 1,
        createdAt: item.createdAt,
      })));
      response.json({
        notifications,
        unreadCount: notifications.filter((n) => !n.read).length,
      });
    } catch (error) {
      next(error);
    }
  });

  router.post("/notifications", async (request, response, next) => {
    try {
      requireManagement(request);
      const { type = "system", severity = "medium", title, message, link = "" } = request.body ?? {};
      if (!["low", "medium", "high"].includes(severity) ||
          typeof title !== "string" || title.trim().length < 1 || title.length > 160 ||
          typeof message !== "string" || message.trim().length < 1 || message.length > 1000) {
        throw new HttpError(400, "Provide a valid notification type, severity, title, and message.");
      }
      if (notificationService) {
        const created = await notificationService.create({
          type,
          severity,
          title,
          message,
          link,
          respectPreferences: false,
        });
        response.status(201).json({ notification: created });
        return;
      }
      const notification = await Notification.create({ type, severity, title: title.trim(), message: message.trim(), link });
      response.status(201).json({ notification: { id: String(notification._id), type, severity, title: notification.title, message: notification.message, read: false, createdAt: notification.createdAt } });
    } catch (error) {
      next(error);
    }
  });

  router.patch("/notifications/:id/read", async (request, response, next) => {
    try {
      if (notificationService) {
        const updated = await notificationService.updateReadState(
          request.params.id,
          request.admin,
          request.body?.read !== false,
        );
        if (!updated) throw new HttpError(404, "Notification not found.");
        response.json({ notification: updated });
        return;
      }
      requireManagement(request);
      if (!mongoose.isValidObjectId(request.params.id)) throw new HttpError(400, "Invalid notification identifier.");
      const notification = await Notification.findByIdAndUpdate(
        request.params.id,
        { $set: { read: request.body?.read !== false } },
        { returnDocument: "after", runValidators: true },
      );
      if (!notification) throw new HttpError(404, "Notification not found.");
      response.json({ notification: { id: String(notification._id), read: notification.read } });
    } catch (error) {
      next(error);
    }
  });

  router.delete("/notifications/:id", async (request, response, next) => {
    try {
      if (notificationService) {
        const deleted = await notificationService.remove(request.params.id, request.admin);
        if (!deleted) throw new HttpError(404, "Notification not found.");
        response.status(204).end();
        return;
      }
      requireManagement(request);
      if (!mongoose.isValidObjectId(request.params.id)) throw new HttpError(400, "Invalid notification identifier.");
      const notification = await Notification.findByIdAndDelete(request.params.id);
      if (!notification) throw new HttpError(404, "Notification not found.");
      response.status(204).end();
    } catch (error) {
      next(error);
    }
  });

  router.get("/customer-messages", async (_request, response, next) => {
    try {
      if (!isDbReady() && devStorage?.devData) {
        response.json(devStorage.devData.getCustomerMessages());
        return;
      }
      if (!isDbReady()) throw new HttpError(503, "Customer message inbox is temporarily unavailable.");
      const messages = await CustomerMessage.find()
        .sort({ createdAt: -1 })
        .limit(500)
        .lean();
      response.json({
        messages: messages.map((message) => ({
          id: String(message._id),
          name: message.name,
          phone: message.phone,
          message: message.message,
          read: message.read,
          readAt: message.readAt,
          createdAt: message.createdAt,
        })),
      });
    } catch (error) {
      next(error);
    }
  });

  router.patch("/customer-messages/:id/read", async (request, response, next) => {
    try {
      requireManagement(request);
      if (!mongoose.isValidObjectId(request.params.id)) throw new HttpError(400, "Invalid customer message identifier.");
      if (!isDbReady() && devStorage?.devData) {
        const message = devStorage.devData.markCustomerMessageRead(request.params.id);
        if (!message) throw new HttpError(404, "Customer message not found.");
        response.json({ message: { id: message.id, read: message.read, readAt: message.readAt } });
        return;
      }
      if (!isDbReady()) throw new HttpError(503, "Customer message inbox is temporarily unavailable.");
      const message = await CustomerMessage.findByIdAndUpdate(
        request.params.id,
        { $set: { read: true, readAt: new Date() } },
        { returnDocument: "after", runValidators: true },
      ).select("_id read readAt");
      if (!message) throw new HttpError(404, "Customer message not found.");
      response.json({
        message: { id: String(message._id), read: message.read, readAt: message.readAt },
      });
    } catch (error) {
      next(error);
    }
  });

  router.post("/connections/:id/disconnect", async (request, response, next) => {
    try {
      requireManagement(request);
      if (!mongoose.isValidObjectId(request.params.id)) throw new HttpError(400, "Invalid account identifier.");
      if (!accessProvisioning?.disconnect) throw new HttpError(503, "Live router disconnection is not configured.");
      const account = await HotspotAccount.findById(request.params.id);
      if (!account) throw new HttpError(404, "Hotspot account not found.");
      await accessProvisioning.disconnect(account.usernameReference, {
        routerId: account.routerId,
        sourceType: "hotspot-account",
        sourceId: String(account._id),
      });
      account.accessStatus = "revoked";
      await account.save();
      await AuditLog.create({
        actorId: request.admin.id,
        action: "hotspot.disconnect",
        resourceType: "hotspot-account",
        resourceId: String(account._id),
        ipAddress: request.ip,
      });
      liveMonitorService?.recordActivityEvent?.({
        type: "admin.disconnect",
        severity: "warning",
        title: "Administrator disconnected user",
        message: `Administrator disconnected user session ${account.usernameReference}.`,
        metadata: { username: account.usernameReference },
        actorId: request.admin.id,
        ipAddress: request.ip,
      });
      response.json({ status: "revoked" });
    } catch (error) {
      next(error);
    }
  });

  router.post("/connections/:id/extend", async (request, response, next) => {
    try {
      requireManagement(request);
      if (!mongoose.isValidObjectId(request.params.id)) throw new HttpError(400, "Invalid account identifier.");
      const { additionalSeconds } = request.body ?? {};
      if (!Number.isSafeInteger(additionalSeconds) || additionalSeconds < 60 || additionalSeconds > 31536000) {
        throw new HttpError(400, "Provide additionalSeconds from 60 to 31536000.");
      }
      const account = await HotspotAccount.findById(request.params.id);
      if (!account) throw new HttpError(404, "Hotspot account not found.");
      account.expiresAt = new Date(Math.max(Date.now(), new Date(account.expiresAt ?? Date.now()).getTime()) + additionalSeconds * 1000);
      account.accessStatus = "active";
      await account.save();
      await AuditLog.create({
        actorId: request.admin.id,
        action: "hotspot.extend",
        resourceType: "hotspot-account",
        resourceId: String(account._id),
        metadata: { additionalSeconds },
        ipAddress: request.ip,
      });
      liveMonitorService?.recordActivityEvent?.({
        type: "admin.extend",
        severity: "info",
        title: "Package extended",
        message: `Administrator extended package for user ${account.usernameReference} by ${Math.round(additionalSeconds / 3600)}h.`,
        metadata: { username: account.usernameReference, additionalSeconds },
        actorId: request.admin.id,
        ipAddress: request.ip,
      });
      if (smsService && account.customerId) {
        Customer.findById(account.customerId).lean().then((customer) => {
          if (!customer?.phoneNumber) return;
          const lang = normalizeLanguage(customer.preferredLanguage);
          return smsService.sendAutomated({
            ruleKey: "accountReactivation",
            templateKey: "account_reactivation",
            to: customer.phoneNumber,
            language: lang,
            customerId: customer._id,
            customerName: customer.name || "",
            variables: {
              username: account.usernameReference,
              expiresAt: new Intl.DateTimeFormat(lang === "fr" ? "fr-FR" : "en-GB", {
                dateStyle: "short",
                timeStyle: "short",
                timeZone: "Africa/Accra",
              }).format(account.expiresAt),
            },
            idempotencyKey: `react-${String(account._id)}-${account.expiresAt.getTime()}`,
          });
        }).catch(() => {});
      }
      response.json({ expiresAt: account.expiresAt });
    } catch (error) {
      next(error);
    }
  });

  router.post("/connections/:id/block", async (request, response, next) => {
    try {
      requireManagement(request);
      if (!mongoose.isValidObjectId(request.params.id)) throw new HttpError(400, "Invalid account identifier.");
      if (!accessProvisioning?.disconnect) throw new HttpError(503, "Live router blocking is not configured.");
      const account = await HotspotAccount.findById(request.params.id);
      if (!account) throw new HttpError(404, "Hotspot account not found.");
      await accessProvisioning.disconnect(account.usernameReference, {
        routerId: account.routerId,
        sourceType: "hotspot-account",
        sourceId: String(account._id),
      });
      account.accessStatus = "revoked";
      await account.save();
      if (account.customerId) {
        await Customer.updateOne({ _id: account.customerId }, { $set: { status: "disabled" } });
        if (smsService) {
          Customer.findById(account.customerId).lean().then((customer) => {
            if (!customer?.phoneNumber) return;
            return smsService.sendAutomated({
              ruleKey: "accountSuspension",
              templateKey: "account_suspension",
              to: customer.phoneNumber,
              language: normalizeLanguage(customer.preferredLanguage),
              customerId: customer._id,
              customerName: customer.name || "",
              variables: { username: account.usernameReference },
              idempotencyKey: `susp-${String(account._id)}-${Date.now()}`,
            });
          }).catch(() => {});
        }
      }
      await AuditLog.create({
        actorId: request.admin.id,
        action: "hotspot.block",
        resourceType: "hotspot-account",
        resourceId: String(account._id),
        ipAddress: request.ip,
      });
      liveMonitorService?.recordActivityEvent?.({
        type: "device.blocked",
        severity: "warning",
        title: "Device / account blocked",
        message: `Hotspot user ${account.usernameReference} was blocked by administrator.`,
        metadata: { username: account.usernameReference },
        actorId: request.admin.id,
        ipAddress: request.ip,
      });
      response.json({ status: "revoked" });
    } catch (error) {
      next(error);
    }
  });

  router.get("/network/detect", async (_request, response, next) => {
    try {
      if (!accessProvisioning?.detectNetworkConfiguration) {
        response.json({ connected: false, unavailableReason: "MikroTik network detection is not configured." });
        return;
      }
      try {
        response.json(sanitizeRouterCommandResult(await accessProvisioning.detectNetworkConfiguration()));
      } catch (error) {
        response.json({
          connected: false,
          unavailableReason: error instanceof Error ? error.message : "Router detection failed.",
        });
      }
    } catch (error) {
      next(error);
    }
  });

  router.post("/network/preview", async (request, response, next) => {
    try {
      if (Object.keys(request.body ?? {}).some((key) => !["purpose", "changes"].includes(key))) {
        throw new HttpError(400, "Unsupported configuration preview fields.");
      }
      const changes = Array.isArray(request.body?.changes) ? request.body.changes : [];
      if (changes.length > 100 || !changes.every((item) => typeof item === "string" && item.length <= 500)) {
        throw new HttpError(400, "Provide no more than 100 short configuration preview entries.");
      }
      response.json({
        applied: false,
        requiresExplicitApproval: true,
        backupRequired: true,
        preview: {
          purpose: typeof request.body?.purpose === "string" ? request.body.purpose : "Hotspot configuration",
          changes,
        },
        instructions: [
          "Back up the RouterOS configuration before making any changes.",
          "Review every proposed change and affected existing configuration.",
          "No configuration was changed.",
        ],
      });
    } catch (error) {
      next(error);
    }
  });

  router.get("/network/status", async (_request, response, next) => {
    try {
      if (!accessProvisioning?.status) {
        response.json({ connected: false, unavailableReason: "MikroTik monitoring is not configured." });
        return;
      }
      try {
        const status = await accessProvisioning.status();
        response.json(status);
      } catch (error) {
        response.json({
          connected: false,
          unavailableReason: error instanceof Error ? error.message : "The MikroTik router is unavailable.",
        });
      }
    } catch (error) {
      next(error);
    }
  });

  router.get("/network/test", async (_request, response, next) => {
    try {
      if (!accessProvisioning?.testConnection) {
        response.json({
          connected: false,
          routerState: "not_configured",
          diagnosticCode: "NOT_CONFIGURED",
          message: "MikroTik connection testing is not configured.",
        });
        return;
      }
      response.json(await accessProvisioning.testConnection());
    } catch (error) {
      next(error);
    }
  });

  router.get("/network", async (_request, response, next) => {
    try {
      const routers = await routerRepository.listEnabled();
      let liveStatus = null;
      let statusError = null;
      let connectionInfo = null;
      let interfaceTraffic = null;
      let activeSessions = null;
      let gatewayRegistrations = [];
      const connectorConfigured = Boolean(accessProvisioning?.isConfigured?.());
      const configuredAddress = normalizeManagementAddress(
        accessProvisioning?.getConfiguredManagementAddress?.(),
      );
      let unavailableReason = connectorConfigured
        ? "Unable to retrieve live router status."
        : "MikroTik connector is not configured; set the protected MIKROTIK_* settings.";
      if (accessProvisioning?.getConnectionInfo) {
        try {
          connectionInfo = await accessProvisioning.getConnectionInfo();
        } catch {
          connectionInfo = null;
        }
      }
      if (routerGatewayService?.listRouterRegistrations) {
        try {
          const registrations = await routerGatewayService.listRouterRegistrations();
          gatewayRegistrations = Array.isArray(registrations) ? registrations : [];
        } catch {
          gatewayRegistrations = [];
        }
      }
      const gatewayByRouterId = new Map(
        gatewayRegistrations.map((registration) => [String(registration.routerId), registration]),
      );
      if (accessProvisioning?.status && accessProvisioning?.interfaceTraffic && accessProvisioning?.activeSessions) {
        const [statusResult, trafficResult, sessionsResult] = await Promise.allSettled([
            accessProvisioning.status(),
            accessProvisioning.interfaceTraffic(),
            accessProvisioning.activeSessions(),
        ]);
        if (statusResult.status === "fulfilled") {
          liveStatus = statusResult.value;
          unavailableReason = liveStatus?.connected === false
            ? "The configured MikroTik router is disconnected."
            : "AP inventory is not configured.";
        } else {
          statusError = statusResult.reason;
          if (statusResult.reason instanceof Error) {
            unavailableReason = statusResult.reason.message;
          }
        }
        if (trafficResult.status === "fulfilled") {
          interfaceTraffic = trafficResult.value;
        }
        if (sessionsResult.status === "fulfilled") {
          activeSessions = sessionsResult.value;
        }
      } else if (accessProvisioning?.status) {
        try {
          liveStatus = await accessProvisioning.status();
          unavailableReason = liveStatus?.connected === false
            ? "The configured MikroTik router is disconnected."
            : "AP inventory is not configured.";
        } catch (error) {
          statusError = error;
          if (error instanceof Error) {
            unavailableReason = error.message;
          }
        }
      }
      response.json({
        routers: routers.map((routerRecord) => {
          const routerId = String(routerRecord._id ?? routerRecord.id);
          const profileAddress = normalizeManagementAddress(routerRecord.managementAddress);
          const reportedAddress = normalizeManagementAddress(liveStatus?.managementAddress);
          const configuredRouterId = accessProvisioning?.getConfiguredRouterId?.() ?? null;
          const configuredTargetMatches = configuredRouterId
            ? String(configuredRouterId) === routerId
            : Boolean(
                (reportedAddress && reportedAddress === profileAddress) ||
                (configuredAddress && configuredAddress === profileAddress),
              );
          const connectivity = classifyRouterConnectivity({
            routerRecord,
            configuredTargetMatches,
            connectorConfigured,
            gatewayRegistration: gatewayByRouterId.get(routerId) ?? null,
            connectionInfo: configuredTargetMatches ? connectionInfo : null,
            liveStatus: configuredTargetMatches ? liveStatus : null,
            statusError: configuredTargetMatches ? statusError : null,
            now: routerGatewayService?.getNow?.() ?? new Date(),
            handshakeTtlSeconds: routerGatewayService?.getHandshakeTtlSeconds?.() ?? 120,
          });
          return {
            id: routerId,
            name: routerRecord.displayName,
            vendor: routerRecord.vendor,
            model: routerRecord.deviceModel,
            address: routerRecord.managementAddress,
            status: connectivity.status,
            profileSaved: connectivity.profileSaved,
            tunnelStatus: connectivity.tunnelStatus,
            managementConnectionStatus: connectivity.managementConnectionStatus,
            routerOsStatus: connectivity.routerOsStatus,
            manageable: connectivity.manageable,
            simulated: connectivity.simulated,
            managementReason: connectivity.managementReason,
            lastHealthCheckAt: connectivity.manageable
              ? new Date().toISOString()
              : routerRecord.lastHealthCheckAt ?? null,
            liveMetricsAvailable: configuredTargetMatches && liveStatus !== null,
            liveStatus: configuredTargetMatches ? liveStatus : null,
            interfaceTraffic: configuredTargetMatches ? interfaceTraffic : null,
            activeSessions: configuredTargetMatches ? activeSessions : null,
          };
        }),
        accessPoints: [],
        unavailableReason,
      });
    } catch (error) {
      next(error);
    }
  });

  router.get("/network/live", async (request, response, next) => {
    try {
      const snapshot = await liveMonitorService.getSnapshot({
        userRole: request.admin.role,
        forceRefresh: request.query.refresh === "true",
      });
      response.json(snapshot);
    } catch (error) {
      next(error);
    }
  });

  router.get("/network/live/stream", (request, response) => {
    liveMonitorService.handleSseConnection(request, response, request.admin.role);
  });

  router.patch("/network/thresholds", async (request, response, next) => {
    try {
      requireManagement(request);
      const updated = await liveMonitorService.updateThresholds(request.body);
      await AuditLog.create({
        actorId: request.admin.id,
        action: "network.thresholds_update",
        resourceType: "network",
        resourceId: "thresholds",
        metadata: updated,
        ipAddress: request.ip,
      }).catch(() => {});
      response.json({ thresholds: updated });
    } catch (error) {
      next(error);
    }
  });

  router.get("/devices/:identifier/history", async (request, response, next) => {
    try {
      const history = liveMonitorService.getDeviceHistory(request.params.identifier);
      response.json(history);
    } catch (error) {
      next(error);
    }
  });

  router.post("/devices/:identifier/disconnect", async (request, response, next) => {
    try {
      requireManagement(request);
      const result = await liveMonitorService.disconnectDevice({
        identifier: request.params.identifier,
        username: request.body?.username,
        actorId: request.admin.id,
        ipAddress: request.ip,
      });
      response.json(result);
    } catch (error) {
      next(error);
    }
  });

  router.post("/devices/:identifier/block", async (request, response, next) => {
    try {
      requireManagement(request);
      const result = await liveMonitorService.blockDevice({
        identifier: request.params.identifier,
        username: request.body?.username,
        actorId: request.admin.id,
        ipAddress: request.ip,
      });
      response.json(result);
    } catch (error) {
      next(error);
    }
  });

  router.post("/devices/:identifier/unblock", async (request, response, next) => {
    try {
      requireManagement(request);
      const result = await liveMonitorService.unblockDevice({
        identifier: request.params.identifier,
        username: request.body?.username,
        actorId: request.admin.id,
        ipAddress: request.ip,
      });
      response.json(result);
    } catch (error) {
      next(error);
    }
  });

  router.post("/devices/:identifier/extend", async (request, response, next) => {
    try {
      requireManagement(request);
      const additionalSeconds = Number(request.body?.additionalSeconds) || 86400;
      if (!Number.isSafeInteger(additionalSeconds) || additionalSeconds < 60 || additionalSeconds > 31536000) {
        throw new HttpError(400, "Provide additionalSeconds from 60 to 31536000.");
      }
      const result = await liveMonitorService.extendDevicePackage({
        identifier: request.params.identifier,
        username: request.body?.username,
        additionalSeconds,
        actorId: request.admin.id,
        ipAddress: request.ip,
      });
      response.json(result);
    } catch (error) {
      next(error);
    }
  });

  router.get("/router-operations", async (request, response, next) => {
    try {
      requireManagement(request);
      const coordinator = accessProvisioning?.getOperationCoordinator?.() ?? null;
      if (!coordinator?.listOperations) {
        throw new HttpError(503, "Durable router operation tracking is not configured.");
      }
      const allowedStatuses = new Set(["queued", "running", "succeeded", "failed", "expired", "uncertain"]);
      const status = typeof request.query.status === "string" ? request.query.status.trim() : null;
      if (status && !allowedStatuses.has(status)) {
        throw new HttpError(400, "Select a valid router operation status filter.");
      }
      const routerId = typeof request.query.routerId === "string" && request.query.routerId.trim()
        ? request.query.routerId.trim()
        : null;
      const limit = request.query.limit !== undefined ? Number(request.query.limit) : 100;
      if (!Number.isSafeInteger(limit) || limit < 1 || limit > 500) {
        throw new HttpError(400, "Operation limit must be an integer between 1 and 500.");
      }
      const operations = await coordinator.listOperations({
        ...(status ? { status } : {}),
        ...(routerId ? { routerId } : {}),
        limit,
      });
      response.json({ operations });
    } catch (error) {
      next(error);
    }
  });

  router.post("/router-operations/:commandId/reconcile", async (request, response, next) => {
    try {
      requireManagement(request);
      const coordinator = accessProvisioning?.getOperationCoordinator?.() ?? null;
      if (!coordinator?.reconcileOperation) {
        throw new HttpError(503, "Durable router operation reconciliation is not configured.");
      }
      const commandId = typeof request.params.commandId === "string" ? request.params.commandId.trim() : "";
      if (!/^[A-Za-z0-9._:-]{1,64}$/.test(commandId)) {
        throw new HttpError(400, "Invalid router command identifier.");
      }
      const routerId = typeof request.body?.routerId === "string" && request.body.routerId.trim()
        ? request.body.routerId.trim()
        : null;
      const username = typeof request.body?.username === "string" && request.body.username.trim()
        ? request.body.username.trim()
        : null;
      const result = await coordinator.reconcileOperation(commandId, {
        ...(routerId ? { routerId } : {}),
        ...(username ? { username } : {}),
      });
      await auditRepository.create({
        actorId: request.admin.id,
        action: "router.operation_reconcile",
        resourceType: "router-command",
        resourceId: commandId,
        metadata: {
          outcome: result.outcome ?? result.errorCode ?? result.status,
          reconciliationStatus: result.reconciliationStatus ?? null,
        },
        ipAddress: request.ip,
      }).catch(() => {});
      if (!result.ok) {
        throw new HttpError(result.httpStatus ?? 504, result.error ?? "Router operation reconciliation failed.");
      }
      response.json(result);
    } catch (error) {
      next(error);
    }
  });

  return router;
}
