import "dotenv/config";
import bcrypt from "bcryptjs";
import mongoose from "mongoose";
import { AdminUser } from "./models/AdminUser.js";
import { connectDatabase } from "./db.js";
import { config } from "./config.js";

const email = process.env.BOOTSTRAP_OWNER_EMAIL?.trim().toLowerCase();
const password = process.env.BOOTSTRAP_OWNER_PASSWORD;

if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
  throw new Error("Set a valid BOOTSTRAP_OWNER_EMAIL to create the owner account.");
}
if (!password || password.length < 14 || password.length > 72) {
  throw new Error("Set a BOOTSTRAP_OWNER_PASSWORD between 14 and 72 characters.");
}

try {
  await connectDatabase(config.mongoUri);
  if ((await AdminUser.countDocuments()) > 0) {
    throw new Error("An administrator already exists; owner bootstrap is one-time only.");
  }

  await AdminUser.create({
    email,
    passwordHash: await bcrypt.hash(password, 12),
    role: "owner",
    active: true,
  });
  console.info("Owner account created. Remove the bootstrap credentials from the environment.");
} catch (error) {
  console.error("Unable to create the owner account.", {
    error: error instanceof Error ? error.message : "Error",
  });
  process.exitCode = 1;
} finally {
  await mongoose.disconnect();
}
