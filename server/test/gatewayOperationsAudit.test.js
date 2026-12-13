import assert from "node:assert/strict";
import { test } from "node:test";
import express from "express";
import mongoose from "mongoose";
import request from "supertest";
import { RouterGatewayJob } from "../models/RouterGatewayJob.js";
import { RouterGatewayRegistration } from "../models/RouterGatewayRegistration.js";
import { createAdminDataRouter } from "../adminData.js";
import { errorHandler } from "../errors.js";

const jobStatuses = ["queued", "running", "succeeded", "failed", "cancelled"];
function makeJob(overrides = {}) {
  const identity = overrides.routerIdentity ?? "d37a0e61-7921-42b8-9d0b-a8091cfa1032";
  return {
    _id: "job-record-1",
    jobId: "2b888d60-9012-47a5-98d9-03d7d0873618",
    gatewayId: "gateway-main",
    routerId: "507f1f77bcf86cd799439011",
    routerIdentity: identity,
    operation: "provision",
    status: "queued",
    active: true,
    attempts: 0,
    errorCode: null,
    leaseExpiresAt: null,
    completedAt: null,
    createdAt: new Date("2026-12-13T10:00:00.000Z"),
    updatedAt: new Date("2026-12-13T10:00:00.000Z"),
    ...overrides,
  };
}

function makeRegistration(overrides = {}) {
  const job = overrides.jobId;
  return {
    _id: "registration-1",
    routerId: "507f1f77bcf86cd799439011",
    routerIdentity: "d37a0e61-7921-42b8-9d0b-a8091cfa1032",
    gatewayId: "gateway-main",
    status: "pending",
    active: true,
    provisioningStatus: "queued",
    provisioningJobId: job ?? "2b888d60-9012-47a5-98d9-03d7d0873618",
    tunnelAddress: "10.88.0.2",
    tunnelAddressReserved: true,
    registeredAt: new Date("2026-12-13T09:00:00.000Z"),
    connectedAt: null,
    lastHandshakeAt: null,
    revokedAt: null,
    createdAt: new Date("2026-12-13T09:00:00.000Z"),
    updatedAt: new Date("2026-12-13T10:00:00.000Z"),
    wireGuardPublicKey: "must-not-be-returned",
    wireGuardPrivateKey: "must-not-be-returned",
    ...overrides,
  };
}

function createAuditRepository({ jobs = [], registrations = [] } = {}) {
  const calls = [];
  const repository = {
    calls,
    async listJobs({ status, skip, limit }) {
      calls.push("listJobs");
      return jobs
        .filter((job) => !status || job.status === status)
        .slice()
        .sort((left, right) => new Date(right.createdAt) - new Date(left.createdAt))
        .slice(skip, skip + limit);
    },
    async countJobs({ status, unrecognized } = {}) {
      calls.push("countJobs");
      return jobs.filter((job) =>
        status
          ? job.status === status
          : unrecognized
            ? !jobStatuses.includes(job.status)
            : true,
      ).length;
    },
    async findRegistrationsForJobs(selectedJobs) {
      calls.push("findRegistrationsForJobs");
      const identities = new Set(selectedJobs.map((job) => job.routerIdentity));
      return registrations.filter((registration) => identities.has(registration.routerIdentity));
    },
    async listRegistrations({ skip, limit }) {
      calls.push("listRegistrations");
      return registrations.slice(skip, skip + limit);
    },
    async countRegistrations() {
      calls.push("countRegistrations");
      return registrations.length;
    },
    async findJobsByIds(jobIds) {
      calls.push("findJobsByIds");
      const ids = new Set(jobIds);
      return jobs.filter((job) => ids.has(job.jobId));
    },
  };
  return repository;
}

function makeApp({ repository, sessionRole, databaseReady = repository ? true : undefined } = {}) {
  const app = express();
  app.use((req, _res, next) => {
    req.session = sessionRole ? { adminId: sessionRole } : {};
    next();
  });
  const routerOptions = {
    userRepository: {
      async findActiveById(id) {
        if (!["owner", "administrator", "support"].includes(id)) return null;
        return { _id: id, email: `${id}@example.test`, role: id, active: true };
      },
    },
    gatewayOperationsAuditRepository: repository,
  };
  if (databaseReady !== undefined) {
    routerOptions.isDatabaseReady = () => databaseReady;
  }
  app.use("/api/admin/data", createAdminDataRouter(routerOptions));
  app.use(errorHandler);
  return app;
}

class MockReadQuery {
  constructor(value) {
    this.value = value;
  }

  sort() { return this; }
  skip() { return this; }
  limit() { return this; }
  select() { return this; }
  lean() { return Promise.resolve(this.value); }
}

test("gateway operations audit is limited to owners and administrators", async () => {
  const repository = createAuditRepository();
  const missingSession = await request(makeApp({ repository })).get(
    "/api/admin/data/gateway-operations",
  );
  const support = await request(makeApp({ repository, sessionRole: "support" })).get(
    "/api/admin/data/gateway-operations",
  );
  const owner = await request(makeApp({ repository, sessionRole: "owner" })).get(
    "/api/admin/data/gateway-operations",
  );
  const administrator = await request(makeApp({ repository, sessionRole: "administrator" })).get(
    "/api/admin/data/gateway-operations",
  );

  assert.equal(missingSession.status, 401);
  assert.equal(support.status, 403);
  assert.equal(owner.status, 200);
  assert.equal(administrator.status, 200);
});

test("gateway job audit filters status and paginates results", async () => {
  const first = makeJob({ jobId: "job-first", status: "queued", createdAt: new Date("2026-12-13T10:00:00Z") });
  const second = makeJob({
    _id: "job-record-2",
    jobId: "job-second",
    routerIdentity: "a7b3f987-334c-4bd0-9cee-d3dedc118cfe",
    status: "queued",
    createdAt: new Date("2026-12-13T09:00:00Z"),
  });
  const completed = makeJob({
    _id: "job-record-3",
    jobId: "job-completed",
    routerIdentity: "2d23e37e-a3f4-4a2c-a207-bd8e781d9f9e",
    status: "succeeded",
    active: false,
    createdAt: new Date("2026-12-13T08:00:00Z"),
  });
  const repository = createAuditRepository({
    jobs: [first, second, completed],
    registrations: [
      makeRegistration({ routerIdentity: first.routerIdentity, provisioningJobId: first.jobId }),
      makeRegistration({
        _id: "registration-2",
        routerIdentity: second.routerIdentity,
        provisioningJobId: second.jobId,
      }),
      makeRegistration({
        _id: "registration-3",
        routerIdentity: completed.routerIdentity,
        provisioningJobId: completed.jobId,
        provisioningStatus: "provisioned",
      }),
    ],
  });

  const response = await request(makeApp({ repository, sessionRole: "administrator" }))
    .get("/api/admin/data/gateway-operations?page=2&registrationPage=2&pageSize=1&status=queued");

  assert.equal(response.status, 200);
  assert.equal(response.body.pagination.page, 2);
  assert.equal(response.body.pagination.total, 2);
  assert.equal(response.body.pagination.totalPages, 2);
  assert.equal(response.body.jobs[0].jobId, "job-second");
  assert.equal(response.body.statusCounts.queued, 2);
  assert.equal(response.body.statusCounts.succeeded, 1);
  assert.equal(response.body.statusCounts.total, 3);
  assert.equal(response.body.registrationAudit.pagination.page, 2);
  assert.equal(response.body.registrationAudit.pagination.total, 3);
  assert.equal(response.body.registrationAudit.records[0].registration.routerIdentity, second.routerIdentity);
  assert.equal(JSON.stringify(response.body).includes("must-not-be-returned"), false);
});

test("gateway job with no matching registration is reported as orphaned", async () => {
  const job = makeJob();
  const repository = createAuditRepository({ jobs: [job] });
  const response = await request(makeApp({ repository, sessionRole: "owner" }))
    .get("/api/admin/data/gateway-operations");

  assert.equal(response.status, 200);
  assert.equal(response.body.jobs[0].category, "inconsistent");
  assert.deepEqual(response.body.jobs[0].issues, ["orphaned_job_missing_registration"]);
  assert.equal(response.body.jobs[0].registration, null);
});

test("gateway job and registration state conflicts are reported as inconsistent", async () => {
  const job = makeJob();
  const registration = makeRegistration({
    provisioningStatus: "provisioned",
    active: false,
    tunnelAddressReserved: false,
  });
  const originalRegistration = { ...registration };
  const repository = createAuditRepository({ jobs: [job], registrations: [registration] });
  const response = await request(makeApp({ repository, sessionRole: "owner" }))
    .get("/api/admin/data/gateway-operations");

  assert.equal(response.status, 200);
  assert.equal(response.body.jobs[0].category, "inconsistent");
  assert.ok(response.body.jobs[0].issues.includes("provisioning_status_mismatch"));
  assert.ok(response.body.jobs[0].issues.includes("registration_active_mismatch"));
  assert.ok(response.body.jobs[0].issues.includes("address_reservation_mismatch"));
  assert.deepEqual(registration, originalRegistration);
});

test("valid provisioning and revocation lifecycle states remain correctly classified", async () => {
  const states = [
    { operation: "provision", status: "queued", provisioningStatus: "queued", registrationStatus: "pending", active: true, reserved: true, category: "pending" },
    { operation: "provision", status: "running", provisioningStatus: "provisioning", registrationStatus: "offline", active: true, reserved: true, category: "active" },
    { operation: "provision", status: "succeeded", provisioningStatus: "provisioned", registrationStatus: "connected", active: true, reserved: true, category: "completed" },
    { operation: "provision", status: "failed", provisioningStatus: "failed", registrationStatus: "offline", active: true, reserved: true, category: "failed" },
    { operation: "revoke", status: "queued", provisioningStatus: "revocation_pending", registrationStatus: "offline", active: false, reserved: true, category: "pending" },
    { operation: "revoke", status: "running", provisioningStatus: "revocation_pending", registrationStatus: "offline", active: false, reserved: true, category: "active" },
    { operation: "revoke", status: "succeeded", provisioningStatus: "revoked", registrationStatus: "revoked", active: false, reserved: false, category: "completed" },
    { operation: "revoke", status: "failed", provisioningStatus: "revocation_failed", registrationStatus: "offline", active: false, reserved: true, category: "failed" },
  ];
  const jobs = states.map((state, index) => makeJob({
    _id: `lifecycle-job-${index}`,
    jobId: `lifecycle-job-${index}`,
    routerIdentity: `lifecycle-router-${index}`,
    operation: state.operation,
    status: state.status,
    active: ["queued", "running"].includes(state.status),
  }));
  const registrations = states.map((state, index) => makeRegistration({
    _id: `lifecycle-registration-${index}`,
    routerIdentity: `lifecycle-router-${index}`,
    provisioningJobId: `lifecycle-job-${index}`,
    provisioningStatus: state.provisioningStatus,
    status: state.registrationStatus,
    active: state.active,
    tunnelAddressReserved: state.reserved,
  }));
  const repository = createAuditRepository({ jobs, registrations });
  const response = await request(makeApp({ repository, sessionRole: "owner" }))
    .get("/api/admin/data/gateway-operations");

  assert.equal(response.status, 200);
  assert.deepEqual(response.body.jobs.map((job) => job.category), states.map((state) => state.category));
  assert.ok(response.body.jobs.every((job) => job.consistency === "consistent"));
  assert.ok(response.body.registrationAudit.records.every((record) => record.consistency === "consistent"));
});

test("registration with a pending state and no linked job is reported as inconsistent", async () => {
  const registration = makeRegistration({ provisioningJobId: null });
  const repository = createAuditRepository({ registrations: [registration] });
  const response = await request(makeApp({ repository, sessionRole: "administrator" }))
    .get("/api/admin/data/gateway-operations");

  assert.equal(response.status, 200);
  assert.equal(response.body.registrationAudit.records.length, 1);
  assert.equal(response.body.registrationAudit.records[0].category, "inconsistent");
  assert.deepEqual(response.body.registrationAudit.records[0].issues, ["missing_job_reference"]);
  assert.equal(response.body.registrationAudit.records[0].job, null);
});

test("completed registrations with missing job references are detected", async () => {
  const registrations = [
    makeRegistration({
      _id: "registration-provisioned-missing-job",
      status: "offline",
      provisioningStatus: "provisioned",
      provisioningJobId: null,
    }),
    makeRegistration({
      _id: "registration-revoked-missing-job",
      status: "revoked",
      active: false,
      provisioningStatus: "revoked",
      provisioningJobId: "deleted-job",
      tunnelAddressReserved: false,
    }),
  ];
  const repository = createAuditRepository({ registrations });
  const response = await request(makeApp({ repository, sessionRole: "administrator" }))
    .get("/api/admin/data/gateway-operations");

  assert.equal(response.status, 200);
  assert.deepEqual(
    response.body.registrationAudit.records.map((record) => record.issues),
    [["missing_job_reference"], ["missing_job"]],
  );
});

test("revocation state conflicts with address reservation are inconsistent", async () => {
  const job = makeJob({
    operation: "revoke",
    status: "failed",
    active: false,
  });
  const registration = makeRegistration({
    status: "revoked",
    active: false,
    provisioningStatus: "revocation_failed",
    tunnelAddressReserved: false,
  });
  const repository = createAuditRepository({ jobs: [job], registrations: [registration] });
  const response = await request(makeApp({ repository, sessionRole: "owner" }))
    .get("/api/admin/data/gateway-operations");

  assert.equal(response.status, 200);
  assert.equal(response.body.jobs[0].category, "inconsistent");
  assert.ok(response.body.jobs[0].issues.includes("registration_status_mismatch"));
  assert.ok(response.body.jobs[0].issues.includes("address_reservation_mismatch"));
});

test("unrequested registrations are visible without being marked inconsistent", async () => {
  const registration = makeRegistration({
    status: "pending",
    active: true,
    provisioningStatus: "not_requested",
    provisioningJobId: null,
    tunnelAddressReserved: true,
  });
  const repository = createAuditRepository({ registrations: [registration] });
  const response = await request(makeApp({ repository, sessionRole: "owner" }))
    .get("/api/admin/data/gateway-operations");

  assert.equal(response.status, 200);
  assert.equal(response.body.registrationAudit.records[0].category, "pending");
  assert.equal(response.body.registrationAudit.records[0].consistency, "consistent");
  assert.equal(response.body.registrationAudit.records[0].job, null);
});

test("registrations with missing or unsupported provisioning states are inconsistent", async () => {
  const registrations = [
    makeRegistration({
      _id: "registration-missing-state",
      provisioningStatus: undefined,
      provisioningJobId: null,
    }),
    makeRegistration({
      _id: "registration-unknown-state",
      provisioningStatus: "unknown",
      provisioningJobId: null,
    }),
  ];
  const repository = createAuditRepository({ registrations });
  const response = await request(makeApp({ repository, sessionRole: "administrator" }))
    .get("/api/admin/data/gateway-operations");

  assert.equal(response.status, 200);
  assert.ok(response.body.registrationAudit.records.every(
    (record) => record.consistency === "inconsistent",
  ));
  assert.ok(response.body.registrationAudit.records.every(
    (record) => record.issues.includes("unknown_provisioning_status"),
  ));
});

test("successfully revoked and failed-revocation registrations retain safe reservation states", async () => {
  const successfulRevoke = makeJob({
    _id: "job-successful-revoke",
    jobId: "job-successful-revoke",
    operation: "revoke",
    status: "succeeded",
    active: false,
    routerIdentity: "d37a0e61-7921-42b8-9d0b-a8091cfa1032",
  });
  const failedRevoke = makeJob({
    _id: "job-failed-revoke",
    jobId: "job-failed-revoke",
    operation: "revoke",
    status: "failed",
    active: false,
    routerIdentity: "a7b3f987-334c-4bd0-9cee-d3dedc118cfe",
  });
  const registrations = [
    makeRegistration({
      routerIdentity: successfulRevoke.routerIdentity,
      provisioningJobId: successfulRevoke.jobId,
      status: "revoked",
      active: false,
      provisioningStatus: "revoked",
      tunnelAddressReserved: false,
    }),
    makeRegistration({
      _id: "registration-failed-revoke",
      routerIdentity: failedRevoke.routerIdentity,
      provisioningJobId: failedRevoke.jobId,
      status: "offline",
      active: false,
      provisioningStatus: "revocation_failed",
      tunnelAddressReserved: true,
    }),
  ];
  const repository = createAuditRepository({
    jobs: [successfulRevoke, failedRevoke],
    registrations,
  });
  const response = await request(makeApp({ repository, sessionRole: "owner" }))
    .get("/api/admin/data/gateway-operations");

  assert.equal(response.status, 200);
  assert.deepEqual(response.body.jobs.map((job) => job.category), ["completed", "failed"]);
  assert.ok(response.body.jobs.every((job) => job.consistency === "consistent"));
  assert.equal(response.body.jobs[0].registration.tunnelAddressReserved, false);
  assert.equal(response.body.jobs[1].registration.tunnelAddressReserved, true);
});

test("a failed retry superseded by a new active job is treated as historical", async () => {
  const oldJob = makeJob({
    jobId: "old-failed-job",
    status: "failed",
    active: false,
  });
  const currentJob = makeJob({
    _id: "current-job",
    jobId: "current-job",
    status: "queued",
    active: true,
  });
  const registration = makeRegistration({
    provisioningJobId: currentJob.jobId,
    provisioningStatus: "queued",
  });
  const repository = createAuditRepository({ jobs: [oldJob, currentJob], registrations: [registration] });
  const response = await request(makeApp({ repository, sessionRole: "owner" }))
    .get("/api/admin/data/gateway-operations");

  assert.equal(response.status, 200);
  const oldAudit = response.body.jobs.find((job) => job.jobId === oldJob.jobId);
  assert.equal(oldAudit.category, "failed");
  assert.equal(oldAudit.consistency, "consistent");
  assert.equal(response.body.registrationAudit.records[0].job.jobId, currentJob.jobId);
});

test("cancelled provisioning jobs are consistent only after a revocation supersedes them", async () => {
  const cancelledProvision = makeJob({
    jobId: "cancelled-provision-job",
    operation: "provision",
    status: "cancelled",
    active: false,
  });
  const revokeJob = makeJob({
    _id: "current-revoke-job",
    jobId: "current-revoke-job",
    operation: "revoke",
    status: "running",
    active: true,
  });
  const registration = makeRegistration({
    provisioningJobId: revokeJob.jobId,
    status: "offline",
    active: false,
    provisioningStatus: "revocation_pending",
    tunnelAddressReserved: true,
  });
  const repository = createAuditRepository({
    jobs: [cancelledProvision, revokeJob],
    registrations: [registration],
  });
  const response = await request(makeApp({ repository, sessionRole: "owner" }))
    .get("/api/admin/data/gateway-operations");

  assert.equal(response.status, 200);
  const cancelledAudit = response.body.jobs.find((job) => job.jobId === cancelledProvision.jobId);
  assert.equal(cancelledAudit.category, "completed");
  assert.equal(cancelledAudit.consistency, "consistent");
  assert.equal(response.body.jobs.find((job) => job.jobId === revokeJob.jobId).consistency, "consistent");
});

test("empty gateway queue is reported cleanly without exposing authentication material", async () => {
  const repository = createAuditRepository();
  const response = await request(makeApp({ repository, sessionRole: "owner" }))
    .get("/api/admin/data/gateway-operations");

  assert.equal(response.status, 200);
  assert.deepEqual(response.body.jobs, []);
  assert.deepEqual(response.body.registrationAudit.records, []);
  assert.deepEqual(response.body.statusCounts, {
    queued: 0,
    running: 0,
    succeeded: 0,
    failed: 0,
    cancelled: 0,
    unrecognized: 0,
    total: 0,
  });
  assert.equal(JSON.stringify(response.body).includes("must-not-be-returned"), false);
  assert.equal(JSON.stringify(response.body).includes("wireGuardPublicKey"), false);
  assert.ok(jobStatuses.every((status) => status in response.body.statusCounts));
});

test("default Mongoose repository returns empty results through supported read query chains", async () => {
  const originals = {
    jobFind: RouterGatewayJob.find,
    jobCountDocuments: RouterGatewayJob.countDocuments,
    registrationFind: RouterGatewayRegistration.find,
    registrationCountDocuments: RouterGatewayRegistration.countDocuments,
  };
  RouterGatewayJob.find = () => new MockReadQuery([]);
  RouterGatewayJob.countDocuments = async () => 0;
  RouterGatewayRegistration.find = () => new MockReadQuery([]);
  RouterGatewayRegistration.countDocuments = async () => 0;

  try {
    const response = await request(makeApp({ sessionRole: "owner", databaseReady: true }))
      .get("/api/admin/data/gateway-operations");

    assert.equal(response.status, 200);
    assert.deepEqual(response.body.jobs, []);
    assert.deepEqual(response.body.registrationAudit.records, []);
    assert.equal(response.body.statusCounts.total, 0);
  } finally {
    RouterGatewayJob.find = originals.jobFind;
    RouterGatewayJob.countDocuments = originals.jobCountDocuments;
    RouterGatewayRegistration.find = originals.registrationFind;
    RouterGatewayRegistration.countDocuments = originals.registrationCountDocuments;
  }
});

test("default gateway GET returns promptly when the real Mongoose connection is disconnected", async () => {
  assert.notEqual(mongoose.connection.readyState, 1);
  const response = await request(makeApp({ sessionRole: "owner" }))
    .get("/api/admin/data/gateway-operations");

  assert.equal(response.status, 503);
  assert.match(response.body.error.message, /database is disconnected/i);
});

test("gateway audit query failures return a generic error and log safe diagnostics", async () => {
  const repository = createAuditRepository();
  repository.listJobs = async () => {
    const error = new Error("query failed for mongodb+srv://fake-user:fake-password@example.test/database");
    error.code = "ETIMEDOUT";
    throw error;
  };
  const originalConsoleError = console.error;
  let loggedArguments;
  console.error = (...args) => { loggedArguments = args; };

  try {
    const response = await request(makeApp({ repository, sessionRole: "owner" }))
      .get("/api/admin/data/gateway-operations");

    assert.equal(response.status, 500);
    assert.equal(response.body.error.message, "An unexpected server error occurred.");
    assert.equal(JSON.stringify(response.body).includes("fake-password"), false);
    const logged = JSON.stringify(loggedArguments);
    assert.equal(logged.includes("fake-password"), false);
    assert.equal(logged.includes("mongodb+srv://"), false);
    assert.equal(logged.includes("ETIMEDOUT"), true);
    assert.ok(loggedArguments[1].stack.length > 0);
  } finally {
    console.error = originalConsoleError;
  }
});

test("gateway audit rejects invalid filters and is GET-only", async () => {
  const repository = createAuditRepository();
  const app = makeApp({ repository, sessionRole: "owner" });
  const invalidFilter = await request(app)
    .get("/api/admin/data/gateway-operations?status=delete");
  const invalidPageSize = await request(app)
    .get("/api/admin/data/gateway-operations?pageSize=101");
  const excessivePage = await request(app)
    .get("/api/admin/data/gateway-operations?page=10001");
  const unsafePage = await request(app)
    .get("/api/admin/data/gateway-operations?page=9007199254740992&pageSize=100");
  const mutation = await request(app)
    .post("/api/admin/data/gateway-operations")
    .send({ retry: true });

  assert.equal(invalidFilter.status, 400);
  assert.equal(invalidPageSize.status, 400);
  assert.equal(excessivePage.status, 400);
  assert.equal(unsafePage.status, 400);
  assert.equal(mutation.status, 404);
  assert.ok(repository.calls.every((call) =>
    ["listJobs", "countJobs", "findRegistrationsForJobs", "listRegistrations", "countRegistrations", "findJobsByIds"].includes(call),
  ));
});

test("status totals cover a queue larger than one page", async () => {
  const jobs = Array.from({ length: 205 }, (_, index) =>
    makeJob({
      _id: `job-record-${index}`,
      jobId: `job-${index}`,
      routerIdentity: `router-identity-${index}`,
      status: "queued",
      createdAt: new Date(1_800_000_000_000 + index),
    }),
  );
  const repository = createAuditRepository({ jobs });
  const app = makeApp({ repository, sessionRole: "owner" });
  const secondPage = await request(app)
    .get("/api/admin/data/gateway-operations?page=2&pageSize=100&status=queued");
  const thirdPage = await request(app)
    .get("/api/admin/data/gateway-operations?page=3&pageSize=100&status=queued");

  assert.equal(secondPage.status, 200);
  assert.equal(secondPage.body.jobs.length, 100);
  assert.equal(secondPage.body.pagination.total, 205);
  assert.equal(secondPage.body.statusCounts.queued, 205);
  assert.equal(secondPage.body.statusCounts.total, 205);
  assert.equal(thirdPage.status, 200);
  assert.equal(thirdPage.body.jobs.length, 5);
  assert.equal(thirdPage.body.statusCounts.queued, 205);
});

test("unrecognized job statuses are counted and marked inconsistent", async () => {
  const job = makeJob({ status: "unknown", active: false });
  const registration = makeRegistration();
  const repository = createAuditRepository({ jobs: [job], registrations: [registration] });
  const response = await request(makeApp({ repository, sessionRole: "owner" }))
    .get("/api/admin/data/gateway-operations");

  assert.equal(response.status, 200);
  assert.equal(response.body.statusCounts.unrecognized, 1);
  assert.equal(response.body.jobs[0].category, "inconsistent");
  assert.ok(response.body.jobs[0].issues.includes("unknown_job_status"));
});
