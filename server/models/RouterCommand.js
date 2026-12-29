import mongoose from "mongoose";

const routerCommandSchema = new mongoose.Schema(
  {
    commandId: { type: String, required: true, unique: true, maxlength: 64 },
    siteId: { type: String, required: true, trim: true, maxlength: 100 },
    operation: { type: String, required: true, maxlength: 40 },
    encryptedPayload: {
      iv: { type: String, required: true },
      authTag: { type: String, required: true },
      ciphertext: { type: String, required: true },
    },
    status: {
      type: String,
      enum: ["queued", "running", "succeeded", "failed", "expired", "uncertain"],
      default: "queued",
      required: true,
    },
    transport: {
      type: String,
      enum: ["remote", "vps-proxy", "direct", "simulated"],
      default: "remote",
    },
    routerId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Router",
      default: null,
    },
    routerIdentity: { type: String, trim: true, maxlength: 100, default: null },
    gatewayId: { type: String, trim: true, maxlength: 100, default: null },
    tunnelAddress: { type: String, trim: true, maxlength: 64, default: null },
    sourceType: {
      type: String,
      enum: ["transaction", "hotspot-account", "admin", "monitor", null],
      default: null,
    },
    sourceId: { type: String, trim: true, maxlength: 128, default: null },
    attempts: {
      type: Number,
      min: 0,
      default: 0,
      validate: Number.isSafeInteger,
    },
    errorCode: { type: String, trim: true, maxlength: 80, default: null },
    uncertain: { type: Boolean, default: false },
    retryOfCommandId: { type: String, trim: true, maxlength: 64, default: null },
    reconciledAt: { type: Date, default: null },
    reconciliationStatus: {
      type: String,
      enum: ["not_needed", "pending", "found_succeeded", "not_found_retryable", "failed", null],
      default: null,
    },
    reconciledByOperationId: { type: String, trim: true, maxlength: 64, default: null },
    operationMeta: { type: mongoose.Schema.Types.Mixed, default: null },
    result: { type: mongoose.Schema.Types.Mixed, default: null },
    error: { type: String, maxlength: 300, default: null },
    claimedAt: { type: Date, default: null },
    leaseExpiresAt: { type: Date, default: null },
    completedAt: { type: Date, default: null },
    expiresAt: { type: Date, required: true },
    purgeAt: { type: Date, required: true },
  },
  { timestamps: true, strict: "throw" },
);

routerCommandSchema.index({ siteId: 1, status: 1, createdAt: 1 });
routerCommandSchema.index({ routerId: 1, status: 1, createdAt: 1 });
routerCommandSchema.index({ status: 1, leaseExpiresAt: 1 });
routerCommandSchema.index({ routerId: 1, sourceType: 1, sourceId: 1, operation: 1 });
routerCommandSchema.index(
  { routerId: 1, sourceType: 1, sourceId: 1, operation: 1 },
  {
    name: "unique_active_router_command_source",
    unique: true,
    partialFilterExpression: {
      status: { $in: ["queued", "running"] },
      routerId: { $type: "objectId" },
      sourceType: { $type: "string" },
      sourceId: { $type: "string" },
    },
  },
);
routerCommandSchema.index({ purgeAt: 1 }, { expireAfterSeconds: 0 });

export const RouterCommand = mongoose.model("RouterCommand", routerCommandSchema);
