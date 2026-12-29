import mongoose from "mongoose";

mongoose.set("bufferCommands", false);

export async function connectDatabase(uri) {
  await mongoose.connect(uri, {
    serverSelectionTimeoutMS: 5000,
  });
}
