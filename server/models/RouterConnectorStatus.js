import mongoose from "mongoose";

const routerConnectorStatusSchema = new mongoose.Schema(
  {
    siteId: { type: String, required: true, unique: true, trim: true, maxlength: 100 },
    connectedAt: { type: Date, required: true },
    lastSeenAt: { type: Date, required: true },
    lastSuccessfulCommunicationAt: { type: Date, default: null },
    lastError: { type: String, maxlength: 300, default: null },
  },
  { timestamps: true, strict: "throw" },
);

export const RouterConnectorStatus = mongoose.model("RouterConnectorStatus", routerConnectorStatusSchema);
