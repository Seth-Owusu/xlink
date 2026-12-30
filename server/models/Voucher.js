import mongoose from "mongoose";

const redemptionAttemptSchema = new mongoose.Schema(
  {
    method: {
      type: String,
      enum: ["voucher", "username", "qr"],
      required: true,
    },
    outcome: {
      type: String,
      enum: ["success", "denied"],
      required: true,
    },
    reason: { type: String, trim: true, maxlength: 120, default: "" },
    ipAddress: { type: String, trim: true, maxlength: 64, default: "" },
    attemptedAt: { type: Date, required: true, default: Date.now },
  },
  { _id: false, strict: "throw" },
);

const voucherSchema = new mongoose.Schema(
  {
    tokenHash: {
      type: String,
      required: true,
      unique: true,
      select: false,
      minlength: 64,
      maxlength: 128,
    },
    voucherCode: {
      type: String,
      trim: true,
      uppercase: true,
      maxlength: 32,
      default: null,
    },
    username: {
      type: String,
      trim: true,
      uppercase: true,
      maxlength: 32,
      default: null,
    },
    passwordHash: {
      type: String,
      select: false,
      default: null,
      maxlength: 160,
    },
    customerId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Customer",
      default: null,
    },
    transactionId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Transaction",
      default: null,
    },
    hotspotAccountId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "HotspotAccount",
      default: null,
    },
    packageId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Package",
      required: true,
    },
    packageSnapshot: {
      name: { type: String, trim: true, maxlength: 120, default: "" },
      durationSeconds: { type: Number, min: 1, default: null },
      dataLimitBytes: { type: Number, min: 1, default: null },
      pricePesewas: { type: Number, min: 0, default: null },
      currency: { type: String, enum: ["GHS"], default: "GHS" },
      uploadKbps: { type: Number, min: 1, default: null },
      downloadKbps: { type: Number, min: 1, default: null },
      deviceLimit: { type: Number, min: 1, default: null },
      sessionPolicy: { type: String, enum: ["single", "multiple"], default: "single" },
    },
    pricePesewas: {
      type: Number,
      min: 0,
      default: 0,
      validate: Number.isSafeInteger,
    },
    currency: {
      type: String,
      enum: ["GHS"],
      default: "GHS",
    },
    source: {
      type: String,
      enum: ["admin", "purchase"],
      default: "admin",
    },
    expiresAt: { type: Date, default: null },
    redeemedAt: { type: Date, default: null },
    usageLimit: {
      type: Number,
      min: 1,
      default: 1,
      validate: Number.isSafeInteger,
    },
    usageCount: {
      type: Number,
      min: 0,
      default: 0,
      validate: Number.isSafeInteger,
    },
    disabled: { type: Boolean, default: false },
    revokedAt: { type: Date, default: null },
    qrTokenId: {
      type: String,
      trim: true,
      maxlength: 64,
      default: null,
    },
    qrTokenVersion: {
      type: Number,
      min: 1,
      default: 1,
      validate: Number.isSafeInteger,
    },
    qrTokenHash: {
      type: String,
      select: false,
      default: null,
      maxlength: 128,
    },
    qrExpiresAt: { type: Date, default: null },
    qrRevokedAt: { type: Date, default: null },
    qrUsedAt: { type: Date, default: null },
    createdBy: { type: String, trim: true, maxlength: 120, default: "admin" },
    redemptions: [
      {
        customerId: {
          type: mongoose.Schema.Types.ObjectId,
          ref: "Customer",
          default: null,
        },
        redeemedAt: { type: Date, required: true },
        transactionId: {
          type: mongoose.Schema.Types.ObjectId,
          ref: "Transaction",
          default: null,
        },
      },
    ],
    redemptionAttempts: {
      type: [redemptionAttemptSchema],
      default: [],
    },
  },
  { timestamps: true, strict: "throw" },
);

voucherSchema.index({ packageId: 1, createdAt: -1 });
voucherSchema.index({ disabled: 1, expiresAt: 1 });
voucherSchema.index(
  { voucherCode: 1 },
  { unique: true, partialFilterExpression: { voucherCode: { $type: "string" } } },
);
voucherSchema.index(
  { username: 1 },
  { unique: true, partialFilterExpression: { username: { $type: "string" } } },
);
voucherSchema.index({ customerId: 1, createdAt: -1 });
voucherSchema.index(
  { transactionId: 1 },
  { partialFilterExpression: { transactionId: { $type: "objectId" } } },
);

export const Voucher = mongoose.model("Voucher", voucherSchema);
