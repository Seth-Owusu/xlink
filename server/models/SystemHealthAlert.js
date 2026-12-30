import mongoose from "mongoose";

const systemHealthAlertSchema = new mongoose.Schema(
  {
    incidentKey: {
      type: String,
      required: true,
      trim: true,
      maxlength: 160,
    },
    componentKey: {
      type: String,
      required: true,
      trim: true,
      maxlength: 80,
    },
    displayName: {
      type: String,
      required: true,
      trim: true,
      maxlength: 120,
    },
    severity: {
      type: String,
      enum: ["info", "warning", "critical"],
      required: true,
      default: "warning",
    },
    status: {
      type: String,
      enum: ["open", "acknowledged", "resolved"],
      required: true,
      default: "open",
    },
    title: {
      type: String,
      required: true,
      trim: true,
      maxlength: 180,
    },
    message: {
      type: String,
      required: true,
      trim: true,
      maxlength: 1000,
    },
    errorCode: {
      type: String,
      trim: true,
      maxlength: 80,
      default: null,
    },
    occurrences: {
      type: Number,
      min: 1,
      default: 1,
      validate: Number.isSafeInteger,
    },
    firstDetectedAt: {
      type: Date,
      required: true,
      default: Date.now,
    },
    lastDetectedAt: {
      type: Date,
      required: true,
      default: Date.now,
    },
    lastNotifiedAt: {
      type: Date,
      default: null,
    },
    cooldownUntil: {
      type: Date,
      default: null,
    },
    notificationChannels: {
      type: [String],
      default: [],
    },
    acknowledgedBy: {
      type: String,
      trim: true,
      maxlength: 120,
      default: null,
    },
    acknowledgedAt: {
      type: Date,
      default: null,
    },
    resolvedBy: {
      type: String,
      trim: true,
      maxlength: 120,
      default: null,
    },
    resolvedAt: {
      type: Date,
      default: null,
    },
    autoResolved: {
      type: Boolean,
      default: false,
    },
  },
  { timestamps: true, strict: "throw" },
);

systemHealthAlertSchema.index({ incidentKey: 1, status: 1 });
systemHealthAlertSchema.index({ status: 1, severity: 1, lastDetectedAt: -1 });
systemHealthAlertSchema.index({ componentKey: 1, lastDetectedAt: -1 });

export const SystemHealthAlert = mongoose.model(
  "SystemHealthAlert",
  systemHealthAlertSchema,
);
