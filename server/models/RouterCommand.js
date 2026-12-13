import mongoose from "mongoose";

const routerCommandSchema = new mongoose.Schema(
  {
    commandId: { type: String, required: true, unique: true, maxlength: 64 },
    siteId: { type: String, required: true, trim: true, maxlength: 100 },
    operation: { type: String, required: true, maxlength: 40 },
    encryptedPayload: {
      iv: { type: String, required: true },
      authTag: { type: String, required: true },
      ciphertext: { type: String, required: true },
    },
    status: {
      type: String,
      enum: ["queued", "running", "succeeded", "failed", "expired"],
      default: "queued",
      required: true,
    },
    result: { type: mongoose.Schema.Types.Mixed, default: null },
    error: { type: String, maxlength: 300, default: null },
    claimedAt: { type: Date, default: null },
    completedAt: { type: Date, default: null },
    expiresAt: { type: Date, required: true },
    purgeAt: { type: Date, required: true },
  },
  { timestamps: true, strict: "throw" },
);

routerCommandSchema.index({ siteId: 1, status: 1, createdAt: 1 });
routerCommandSchema.index({ purgeAt: 1 }, { expireAfterSeconds: 0 });

export const RouterCommand = mongoose.model("RouterCommand", routerCommandSchema);
