import assert from "node:assert/strict";
import test from "node:test";
import { AuditLog } from "../models/AuditLog.js";

test("audit logs expire 365 days after creation", () => {
  const ttlIndex = AuditLog.schema.indexes().find(([, options]) =>
    options.name === "audit_log_retention_ttl"
  );

  assert.ok(ttlIndex);
  assert.deepEqual(ttlIndex[0], { createdAt: 1 });
  assert.equal(ttlIndex[1].expireAfterSeconds, 365 * 24 * 60 * 60);
});
