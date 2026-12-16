import mongoose from "mongoose";

const encryptedCredentialsSchema = new mongoose.Schema(
  {
    version: { type: Number, required: true, enum: [1] },
    iv: { type: String, required: true, match: /^[A-Za-z0-9_-]{16}$/ },
    authTag: { type: String, required: true, match: /^[A-Za-z0-9_-]{22}$/ },
    ciphertext: { type: String, required: true, maxlength: 100_000 },
  },
  { _id: false, strict: "throw" },
);

const routerManagementCredentialSchema = new mongoose.Schema(
  {
    routerId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Router",
      required: true,
      unique: true,
    },
    gatewayId: {
      type: String,
      required: true,
      trim: true,
      match: /^[A-Za-z0-9_-]{1,100}$/,
    },
    encryptedCredentials: {
      type: encryptedCredentialsSchema,
      required: true,
      select: false,
    },
    configuredBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "AdminUser",
      required: true,
    },
    configuredAt: { type: Date, required: true },
  },
  { timestamps: true, strict: "throw" },
);

export const RouterManagementCredential = mongoose.model(
  "RouterManagementCredential",
  routerManagementCredentialSchema,
);
