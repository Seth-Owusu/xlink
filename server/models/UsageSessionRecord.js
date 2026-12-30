import mongoose from "mongoose";

const usageSessionRecordSchema = new mongoose.Schema(
  {
    routerId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Router",
      default: null,
    },
    routerName: {
      type: String,
      trim: true,
      maxlength: 120,
      default: "",
    },
    hotspotAccountId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "HotspotAccount",
      default: null,
    },
    customerId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Customer",
      default: null,
    },
    usernameReference: {
      type: String,
      required: true,
      trim: true,
      maxlength: 120,
    },
    routerSessionKey: {
      type: String,
      required: true,
      trim: true,
      maxlength: 200,
    },
    protocol: {
      type: String,
      enum: ["hotspot", "pppoe"],
      default: "hotspot",
      required: true,
    },
    macAddress: {
      type: String,
      trim: true,
      maxlength: 40,
      default: "",
    },
    ipAddress: {
      type: String,
      trim: true,
      maxlength: 64,
      default: "",
    },
    lastCounterInBytes: {
      type: Number,
      min: 0,
      default: 0,
    },
    lastCounterOutBytes: {
      type: Number,
      min: 0,
      default: 0,
    },
    totalUploadBytes: {
      type: Number,
      min: 0,
      default: 0,
    },
    totalDownloadBytes: {
      type: Number,
      min: 0,
      default: 0,
    },
    totalBytes: {
      type: Number,
      min: 0,
      default: 0,
    },
    startedAt: {
      type: Date,
      required: true,
    },
    lastSeenAt: {
      type: Date,
      required: true,
    },
    endedAt: {
      type: Date,
      default: null,
    },
    active: {
      type: Boolean,
      default: true,
      required: true,
    },
    discrepancyDetected: {
      type: Boolean,
      default: false,
    },
    discrepancyReason: {
      type: String,
      trim: true,
      maxlength: 200,
      default: "",
    },
  },
  { timestamps: true, strict: "throw" },
);

usageSessionRecordSchema.index(
  { routerSessionKey: 1, usernameReference: 1, protocol: 1 },
  { unique: true, name: "unique_router_session_accounting" },
);
usageSessionRecordSchema.index({ customerId: 1, startedAt: -1 });
usageSessionRecordSchema.index({ hotspotAccountId: 1, startedAt: -1 });
usageSessionRecordSchema.index({ active: 1, lastSeenAt: -1 });

export const UsageSessionRecord = mongoose.model("UsageSessionRecord", usageSessionRecordSchema);
