import mongoose from "mongoose";

const credentialSmsJobSchema = new mongoose.Schema(
  {
    customerId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Customer",
      required: true,
      index: true,
    },
    recipientPhone: {
      type: String,
      required: true,
      trim: true,
      match: /^\+233\d{9}$/,
    },
    purpose: {
      type: String,
      enum: ["account_setup", "password_recovery", "admin_resend"],
      required: true,
    },
    language: {
      type: String,
      enum: ["en", "fr"],
      default: "en",
      required: true,
    },
    reference: {
      type: String,
      trim: true,
      maxlength: 120,
      default: null,
    },
    idempotencyKey: {
      type: String,
      required: true,
      trim: true,
      maxlength: 128,
      unique: true,
    },
    encryptedPayload: {
      type: String,
      required: true,
      select: false,
    },
    status: {
      type: String,
      enum: ["queued", "processing", "sent", "failed", "not_configured", "expired"],
      default: "queued",
      required: true,
      index: true,
    },
    attempts: {
      type: Number,
      default: 0,
      min: 0,
      validate: Number.isSafeInteger,
    },
    maxAttempts: {
      type: Number,
      default: 5,
      min: 1,
      max: 10,
      validate: Number.isSafeInteger,
    },
    nextAttemptAt: {
      type: Date,
      required: true,
      default: Date.now,
      index: true,
    },
    lastError: {
      type: String,
      trim: true,
      maxlength: 240,
      default: "",
    },
    sentAt: {
      type: Date,
      default: null,
    },
    expiresAt: {
      type: Date,
      required: true,
      index: { expireAfterSeconds: 0 },
    },
  },
  { timestamps: true, strict: "throw" },
);

credentialSmsJobSchema.index({ status: 1, nextAttemptAt: 1 });
credentialSmsJobSchema.index({ customerId: 1, createdAt: -1 });

export const CredentialSmsJob = mongoose.model("CredentialSmsJob", credentialSmsJobSchema);
