import mongoose from "mongoose";

const hotspotAccountSchema = new mongoose.Schema(
  {
    transactionId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Transaction",
      default: null,
    },
    customerId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Customer",
      default: null,
    },
    routerId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Router",
      required: true,
    },
    usernameReference: {
      type: String,
      required: true,
      trim: true,
      maxlength: 120,
    },
    packageId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Package",
      required: true,
    },
    activatedAt: { type: Date, default: null },
    expiresAt: { type: Date, default: null },
    accessStatus: {
      type: String,
      enum: ["pending", "active", "expired", "exhausted", "revoked", "failed"],
      default: "pending",
      required: true,
    },
    sessionReference: { type: String, trim: true, maxlength: 120 },
    dataLimitBytes: {
      type: Number,
      min: 1,
      default: null,
    },
    totalDownloadBytes: {
      type: Number,
      min: 0,
      default: 0,
    },
    totalUploadBytes: {
      type: Number,
      min: 0,
      default: 0,
    },
    totalBytes: {
      type: Number,
      min: 0,
      default: 0,
    },
    sessionActive: {
      type: Boolean,
      default: false,
    },
    lastConnectedAt: {
      type: Date,
      default: null,
    },
    lastDisconnectedAt: {
      type: Date,
      default: null,
    },
    lastAccountingSyncAt: {
      type: Date,
      default: null,
    },
    lastAccountingSource: {
      type: String,
      enum: ["live-mikrotik", "recorded", "unavailable"],
      default: "unavailable",
    },
    lastAccountingError: {
      type: String,
      trim: true,
      maxlength: 240,
      default: null,
    },
  },
  { timestamps: true, strict: "throw" },
);

hotspotAccountSchema.index(
  { transactionId: 1 },
  {
    unique: true,
    partialFilterExpression: { transactionId: { $type: "objectId" } },
    name: "unique_hotspot_account_transaction",
  },
);
hotspotAccountSchema.index({ routerId: 1, usernameReference: 1 }, { unique: true });
hotspotAccountSchema.index({ accessStatus: 1, expiresAt: 1 });
hotspotAccountSchema.index({ customerId: 1, createdAt: -1 });
hotspotAccountSchema.index({ usernameReference: 1 });

export const HotspotAccount = mongoose.model("HotspotAccount", hotspotAccountSchema);
