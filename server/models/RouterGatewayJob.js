import mongoose from "mongoose";

const routerGatewayJobSchema = new mongoose.Schema(
  {
    jobId: {
      type: String,
      required: true,
      unique: true,
      match: /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i,
    },
    gatewayId: {
      type: String,
      required: true,
      trim: true,
      match: /^[A-Za-z0-9_-]{1,100}$/,
    },
    routerId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Router",
      required: true,
    },
    routerIdentity: {
      type: String,
      required: true,
      match: /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i,
    },
    operation: {
      type: String,
      enum: ["provision", "revoke"],
      required: true,
    },
    status: {
      type: String,
      enum: ["queued", "running", "succeeded", "failed", "cancelled"],
      default: "queued",
      required: true,
    },
    active: { type: Boolean, default: true, required: true },
    attempts: { type: Number, min: 0, default: 0 },
    leaseExpiresAt: { type: Date, default: null },
    nextAttemptAt: { type: Date, default: null },
    errorCode: {
      type: String,
      enum: [
        "wg_command_failed",
        "verification_failed",
        "interface_mismatch",
        "peer_configuration_mismatch",
        "peer_ownership_unverified",
      ],
      default: null,
    },
    completedAt: { type: Date, default: null },
  },
  { timestamps: true, strict: "throw" },
);

routerGatewayJobSchema.index({ gatewayId: 1, status: 1, createdAt: 1 });
routerGatewayJobSchema.index(
  { routerIdentity: 1, operation: 1 },
  { unique: true, partialFilterExpression: { active: true } },
);

export const RouterGatewayJob = mongoose.model(
  "RouterGatewayJob",
  routerGatewayJobSchema,
);
