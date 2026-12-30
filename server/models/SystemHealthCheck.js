import mongoose from "mongoose";

export const HEALTH_STATUSES = [
  "operational",
  "degraded",
  "offline",
  "checking",
  "unknown",
  "not_configured",
];

const systemHealthCheckSchema = new mongoose.Schema(
  {
    componentKey: {
      type: String,
      required: true,
      trim: true,
      maxlength: 80,
      match: /^[a-z0-9_.:-]+$/i,
    },
    category: {
      type: String,
      enum: ["core", "infrastructure", "router", "payment", "messaging", "jobs", "security", "logs"],
      required: true,
      default: "core",
    },
    displayName: {
      type: String,
      required: true,
      trim: true,
      maxlength: 120,
    },
    status: {
      type: String,
      enum: HEALTH_STATUSES,
      required: true,
    },
    responseTimeMs: {
      type: Number,
      min: 0,
      default: null,
    },
    errorCode: {
      type: String,
      trim: true,
      maxlength: 80,
      default: null,
    },
    message: {
      type: String,
      trim: true,
      maxlength: 600,
      default: "",
    },
    details: {
      type: mongoose.Schema.Types.Mixed,
      default: null,
    },
    checkedAt: {
      type: Date,
      required: true,
      default: Date.now,
    },
    recoveredAt: {
      type: Date,
      default: null,
    },
    expiresAt: {
      type: Date,
      required: true,
      default: () => new Date(Date.now() + 30 * 24 * 60 * 60 * 1000),
    },
  },
  { timestamps: true, strict: "throw" },
);

systemHealthCheckSchema.index({ componentKey: 1, checkedAt: -1 });
systemHealthCheckSchema.index({ status: 1, checkedAt: -1 });
systemHealthCheckSchema.index({ checkedAt: -1 });
systemHealthCheckSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

export const SystemHealthCheck = mongoose.model(
  "SystemHealthCheck",
  systemHealthCheckSchema,
);
