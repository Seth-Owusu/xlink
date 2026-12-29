import mongoose from "mongoose";

const smsBatchSchema = new mongoose.Schema(
  {
    batchId: {
      type: String,
      required: true,
      unique: true,
      trim: true,
      maxlength: 100,
    },
    idempotencyKey: {
      type: String,
      required: true,
      unique: true,
      trim: true,
      maxlength: 128,
    },
    filters: { type: mongoose.Schema.Types.Mixed, default: {} },
    languageMode: {
      type: String,
      enum: ["customer", "en", "fr"],
      default: "customer",
      required: true,
    },
    templateKey: { type: String, trim: true, maxlength: 80, default: "" },
    messageEn: { type: String, trim: true, maxlength: 1000, default: "" },
    messageFr: { type: String, trim: true, maxlength: 1000, default: "" },
    recipientCount: { type: Number, min: 0, default: 0, validate: Number.isSafeInteger },
    queuedCount: { type: Number, min: 0, default: 0, validate: Number.isSafeInteger },
    sentCount: { type: Number, min: 0, default: 0, validate: Number.isSafeInteger },
    failedCount: { type: Number, min: 0, default: 0, validate: Number.isSafeInteger },
    notConfiguredCount: { type: Number, min: 0, default: 0, validate: Number.isSafeInteger },
    status: {
      type: String,
      enum: ["queued", "processing", "completed", "partial", "failed", "not_configured"],
      default: "queued",
      required: true,
    },
    createdBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "AdminUser",
      default: null,
    },
    createdByEmail: { type: String, trim: true, maxlength: 180, default: "" },
    completedAt: { type: Date, default: null },
  },
  { timestamps: true, strict: "throw" },
);

smsBatchSchema.index({ createdAt: -1 });

export const SmsBatch = mongoose.model("SmsBatch", smsBatchSchema);
