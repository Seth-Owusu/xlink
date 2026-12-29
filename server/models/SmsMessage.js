import mongoose from "mongoose";

const smsAttemptSchema = new mongoose.Schema(
  {
    attemptNumber: { type: Number, required: true, min: 1 },
    timestamp: { type: Date, required: true, default: Date.now },
    status: {
      type: String,
      enum: ["queued", "sent", "delivered", "failed", "not_configured"],
      required: true,
    },
    error: { type: String, trim: true, maxlength: 300, default: "" },
  },
  { _id: false, strict: "throw" },
);

const smsMessageSchema = new mongoose.Schema(
  {
    recipientPhone: {
      type: String,
      required: true,
      trim: true,
      match: /^\+233\d{9}$/,
    },
    customerId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Customer",
      default: null,
    },
    customerName: { type: String, trim: true, maxlength: 120, default: "" },
    message: { type: String, required: true, trim: true, maxlength: 1000 },
    language: {
      type: String,
      enum: ["en", "fr"],
      default: "en",
      required: true,
    },
    templateKey: { type: String, trim: true, maxlength: 80, default: "" },
    category: { type: String, trim: true, maxlength: 60, default: "custom" },
    source: {
      type: String,
      enum: ["individual", "bulk", "automated"],
      default: "individual",
      required: true,
    },
    batchId: { type: String, trim: true, maxlength: 100, default: null },
    reference: { type: String, trim: true, maxlength: 120, default: null },
    idempotencyKey: {
      type: String,
      trim: true,
      maxlength: 128,
      default: undefined,
    },
    status: {
      type: String,
      enum: ["queued", "sent", "delivered", "failed", "not_configured"],
      default: "queued",
      required: true,
    },
    provider: {
      type: String,
      enum: ["moolre"],
      default: "moolre",
      required: true,
    },
    providerReference: { type: String, trim: true, maxlength: 128, default: null },
    deliveryConfirmationSupported: { type: Boolean, default: false, required: true },
    failureReason: { type: String, trim: true, maxlength: 300, default: "" },
    attempts: { type: [smsAttemptSchema], default: [] },
    attemptCount: { type: Number, min: 0, default: 0, validate: Number.isSafeInteger },
    costAmount: { type: Number, min: 0, default: null },
    costCurrency: { type: String, trim: true, maxlength: 10, default: null },
    sentBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "AdminUser",
      default: null,
    },
    sentByEmail: { type: String, trim: true, maxlength: 180, default: "" },
    sentAt: { type: Date, default: null },
  },
  { timestamps: true, strict: "throw" },
);

smsMessageSchema.index({ createdAt: -1 });
smsMessageSchema.index({ recipientPhone: 1, createdAt: -1 });
smsMessageSchema.index({ status: 1, createdAt: -1 });
smsMessageSchema.index({ batchId: 1, createdAt: -1 });
smsMessageSchema.index(
  { idempotencyKey: 1 },
  { unique: true, sparse: true, name: "unique_sms_idempotency_key" },
);

export const SmsMessage = mongoose.model("SmsMessage", smsMessageSchema);
