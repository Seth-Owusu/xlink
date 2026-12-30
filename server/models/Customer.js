import mongoose from "mongoose";

const customerSchema = new mongoose.Schema(
  {
    phoneNumber: {
      type: String,
      trim: true,
      match: /^\+233\d{9}$/,
      sparse: true,
    },
    name: {
      type: String,
      trim: true,
      maxlength: 120,
      default: "",
    },
    preferredLanguage: {
      type: String,
      enum: ["en", "fr"],
      default: "en",
      required: true,
    },
    username: {
      type: String,
      trim: true,
      lowercase: true,
      match: /^[a-z0-9._-]{3,40}$/,
      sparse: true,
    },
    passwordHash: {
      type: String,
      select: false,
      default: null,
      maxlength: 200,
    },
    passwordUpdatedAt: {
      type: Date,
      default: null,
    },
    lastLoginAt: {
      type: Date,
      default: null,
    },
    status: {
      type: String,
      enum: ["active", "disabled"],
      default: "active",
      required: true,
    },
  },
  { timestamps: true, strict: "throw" },
);

customerSchema.index(
  { phoneNumber: 1 },
  { unique: true, sparse: true, name: "unique_customer_phone" },
);
customerSchema.index(
  { username: 1 },
  { unique: true, sparse: true, name: "unique_customer_username" },
);

export const Customer = mongoose.model("Customer", customerSchema);
