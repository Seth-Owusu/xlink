import mongoose from "mongoose";

const adminUserSchema = new mongoose.Schema(
  {
    email: {
      type: String,
      required: true,
      lowercase: true,
      trim: true,
      maxlength: 254,
      match: /^[^\s@]+@[^\s@]+\.[^\s@]+$/,
    },
    passwordHash: {
      type: String,
      required: true,
      select: false,
      minlength: 20,
      maxlength: 255,
    },
    role: {
      type: String,
      enum: ["owner", "administrator", "support"],
      default: "administrator",
      required: true,
    },
    active: { type: Boolean, default: true, required: true },
    lastLoginAt: { type: Date, default: null },
    audit: {
      createdBy: { type: mongoose.Schema.Types.ObjectId, ref: "AdminUser", default: null },
      updatedBy: { type: mongoose.Schema.Types.ObjectId, ref: "AdminUser", default: null },
    },
  },
  { timestamps: true, strict: "throw" },
);

adminUserSchema.index({ email: 1 }, { unique: true });

export const AdminUser = mongoose.model("AdminUser", adminUserSchema);
