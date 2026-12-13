import mongoose from "mongoose";

const customerMessageSchema = new mongoose.Schema(
  {
    name: { type: String, required: true, trim: true, minlength: 2, maxlength: 80 },
    phone: { type: String, required: true, trim: true, minlength: 7, maxlength: 32 },
    message: { type: String, required: true, trim: true, minlength: 5, maxlength: 1500 },
    read: { type: Boolean, default: false, required: true },
    readAt: { type: Date, default: null },
  },
  { timestamps: true, strict: "throw" },
);

customerMessageSchema.index({ read: 1, createdAt: -1 });

export const CustomerMessage = mongoose.model("CustomerMessage", customerMessageSchema);
