import mongoose from "mongoose";
import { connectDatabase } from "./db.js";
import { config } from "./config.js";
import { seedInitialPackages } from "./initialPackageSeed.js";

try {
  await connectDatabase(config.mongoUri);
  const insertedCount = await seedInitialPackages();
  console.info(
    insertedCount > 0
      ? `Seeded ${insertedCount} initial packages.`
      : "Packages already exist; no data was changed.",
  );
} catch (error) {
  console.error("Unable to seed the initial package catalog.", {
    error: error instanceof Error ? error.name : "Error",
  });
  process.exitCode = 1;
} finally {
  await mongoose.disconnect();
}
