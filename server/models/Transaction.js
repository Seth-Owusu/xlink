import mongoose from "mongoose";

const transactionSchema = new mongoose.Schema(
  {
    reference: {
      type: String,
      required: true,
      unique: true,
      trim: true,
      maxlength: 120,
    },
    customerId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Customer",
      default: null,
    },
    buyerPhone: {
      type: String,
      trim: true,
      match: /^\+233\d{9}$/,
      required: true,
    },
    recipientPhone: {
      type: String,
      trim: true,
      match: /^\+233\d{9}$/,
      required: true,
    },
    buyingForSomeoneElse: { type: Boolean, default: false, required: true },
    packageId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Package",
      required: true,
    },
    routerId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Router",
      default: null,
    },
    packageSnapshot: {
      name: { type: String, required: true },
      durationSeconds: { type: Number, required: true, min: 1 },
      dataLimitBytes: { type: Number, min: 1, default: null },
    },
    amountPesewas: {
      type: Number,
      required: true,
      min: 1,
      validate: Number.isSafeInteger,
    },
    compensationRatePercent: { type: Number, min: 0, max: 100, default: 0, required: true },
    compensationPesewas: {
      type: Number,
      min: 0,
      default: 0,
      validate: Number.isSafeInteger,
      required: true,
    },
    currency: {
      type: String,
      enum: ["GHS"],
      required: true,
    },
    provider: {
      type: String,
      enum: ["paystack"],
      required: true,
    },
    providerReference: { type: String, trim: true, maxlength: 120 },
    accessUsername: { type: String, match: /^[A-Z0-9]{8}$/, default: null },
    accessCredentialsEncrypted: { type: String, select: false, maxlength: 500, default: null },
    autoConnectTokenHash: {
      type: String,
      select: false,
      match: /^[a-f0-9]{64}$/,
      default: null,
    },
    autoConnectUsedAt: { type: Date, select: false, default: null },
    status: {
      type: String,
      enum: ["pending", "success", "failed", "cancelled"],
      default: "pending",
      required: true,
    },
    verifiedAt: { type: Date, default: null },
    activationStatus: {
      type: String,
      enum: ["pending", "active", "failed"],
      default: "pending",
      required: true,
    },
    smsStatus: {
      type: String,
      enum: ["pending", "sent", "failed", "not_configured"],
      default: "pending",
      required: true,
    },
    smsErrorCode: { type: String, trim: true, maxlength: 80, default: null },
    preferredLanguage: {
      type: String,
      enum: ["en", "fr"],
      default: "en",
      required: true,
    },
    smsAttempts: {
      type: Number,
      min: 0,
      default: 0,
      validate: Number.isSafeInteger,
    },
    smsLastAttemptAt: { type: Date, default: null },
    activationAttempts: {
      type: Number,
      min: 0,
      default: 0,
      validate: Number.isSafeInteger,
    },
    routerReference: { type: String, trim: true, maxlength: 120 },
    lastCommandId: { type: String, trim: true, maxlength: 64, default: null },
    errorCode: { type: String, trim: true, maxlength: 80 },
  },
  { timestamps: true, strict: "throw" },
);

transactionSchema.index({ status: 1, createdAt: -1 });
transactionSchema.index({ status: 1, buyerPhone: 1 });
transactionSchema.index({ activationStatus: 1, createdAt: 1 });
transactionSchema.index({ customerId: 1, createdAt: -1 });
transactionSchema.index({ routerId: 1, createdAt: -1 });
transactionSchema.index({ buyerPhone: 1, createdAt: -1 });
transactionSchema.index({ recipientPhone: 1, createdAt: -1 });

export const Transaction = mongoose.model("Transaction", transactionSchema);
