import "dotenv/config";
import { createInterface } from "node:readline";
import { resolve } from "node:path";
import { Writable } from "node:stream";
import { pathToFileURL } from "node:url";
import { readFile } from "node:fs/promises";
import mongoose from "mongoose";
import { AdminUser } from "./models/AdminUser.js";
import { AuditLog } from "./models/AuditLog.js";
import { Router } from "./models/Router.js";
import { RouterGatewayRegistration } from "./models/RouterGatewayRegistration.js";
import { RouterManagementCredential } from "./models/RouterManagementCredential.js";
import { encryptRouterManagementCredentials } from "./routerManagement.js";

function optionValue(args, option) {
  const index = args.indexOf(option);
  if (index < 0 || !args[index + 1] || args[index + 1].startsWith("--")) {
    throw new Error(`Provide ${option}.`);
  }
  if (args.indexOf(option, index + 1) >= 0) throw new Error(`Specify ${option} only once.`);
  return args[index + 1];
}

function ask(prompt, { hidden = false } = {}) {
  process.stdout.write(prompt);
  const output = hidden
    ? new Writable({ write(_chunk, _encoding, callback) { callback(); } })
    : process.stdout;
  const input = createInterface({
    input: process.stdin,
    output,
    terminal: process.stdin.isTTY,
  });
  return new Promise((resolve) => {
    input.question("", (value) => {
      input.close();
      process.stdout.write("\n");
      resolve(value);
    });
  });
}

export async function provisionRouterManagementCredentials({
  routerId,
  actorId,
  mongoUri = process.env.MONGODB_URI,
  gatewayId = process.env.ROUTER_GATEWAY_ID,
  sharedSecret = process.env.ROUTER_GATEWAY_SHARED_SECRET,
  managementEnabled = process.env.ROUTER_MANAGEMENT_ENABLED === "true",
  managementCredentialKey = process.env.ROUTER_MANAGEMENT_CREDENTIAL_KEY,
  input = ask,
  now = () => new Date(),
  interactive = process.stdin.isTTY,
} = {}) {
  if (!mongoose.isValidObjectId(routerId)) throw new Error("Provide a valid router ID.");
  if (!mongoose.isValidObjectId(actorId)) throw new Error("Provide a valid administrator ID.");
  if (!mongoUri) throw new Error("MONGODB_URI must be configured.");
  if (typeof gatewayId !== "string" || !/^[A-Za-z0-9_-]{1,100}$/.test(gatewayId)) {
    throw new Error("ROUTER_GATEWAY_ID must be configured.");
  }
  if (typeof sharedSecret !== "string" || sharedSecret.length < 32) {
    throw new Error("ROUTER_GATEWAY_SHARED_SECRET must contain at least 32 characters.");
  }
  if (!managementEnabled) {
    throw new Error("Set ROUTER_MANAGEMENT_ENABLED=true before provisioning RouterOS management credentials.");
  }
  if (typeof managementCredentialKey !== "string" || managementCredentialKey.length < 32) {
    throw new Error("ROUTER_MANAGEMENT_CREDENTIAL_KEY must contain at least 32 characters.");
  }
  if (!interactive) {
    throw new Error("Run this credential provisioning command in an interactive terminal.");
  }

  await mongoose.connect(mongoUri, { autoIndex: false, autoCreate: false });
  try {
    const [router, actor, registration] = await Promise.all([
      Router.findById(routerId).lean(),
      AdminUser.findOne({
        _id: actorId,
        active: true,
        role: { $in: ["owner", "administrator"] },
      }).lean(),
      RouterGatewayRegistration.findOne({
        routerId,
        gatewayId,
        active: true,
        provisioningStatus: "provisioned",
        status: { $ne: "revoked" },
      }).lean(),
    ]);
    if (!router || !router.enabled || router.vendor !== "mikrotik") {
      throw new Error("The selected router is missing, disabled, or not a MikroTik profile.");
    }
    if (!actor) throw new Error("The selected administrator is missing or not authorized.");
    if (!registration) {
      throw new Error("The router must have an active, provisioned gateway registration first.");
    }
    const confirmation = await input(
      `Provision read-only RouterOS credentials for "${router.displayName}" (${routerId})? Type the router ID to confirm: `,
    );
    if (confirmation.trim() !== routerId) throw new Error("Router ID confirmation did not match.");
    const username = (await input("Read-only RouterOS API username: ")).trim();
    const password = await input("RouterOS API password (input hidden): ", { hidden: true });
    const passwordConfirmation = await input("Confirm password (input hidden): ", { hidden: true });
    const certificatePath = (await input("Trusted RouterOS HTTPS CA certificate file: ")).trim();
    if (password !== passwordConfirmation) throw new Error("The password confirmation did not match.");
    const caCertificate = await readFile(certificatePath, "utf8");
    const credentials = { username, password, caCertificate };
    const encryptedCredentials = encryptRouterManagementCredentials(
      credentials,
      managementCredentialKey,
      { routerId: String(router._id), gatewayId },
    );
    const configuredAt = now();
    const session = await mongoose.startSession();
    try {
      await session.withTransaction(async () => {
        await RouterManagementCredential.findOneAndUpdate(
          { routerId: router._id },
          {
            $set: {
              gatewayId,
              encryptedCredentials,
              configuredBy: actor._id,
              configuredAt,
            },
          },
          {
            upsert: true,
            new: true,
            runValidators: true,
            setDefaultsOnInsert: true,
            session,
          },
        );
        await AuditLog.create([{
          actorId: actor._id,
          action: "router.management.credentials.configure",
          resourceType: "router",
          resourceId: String(router._id),
          metadata: { gatewayId, configuredAt },
        }], { session });
      });
    } finally {
      await session.endSession();
    }
    return { routerId: String(router._id), configuredAt };
  } finally {
    await mongoose.disconnect();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const args = process.argv.slice(2);
  provisionRouterManagementCredentials({
    routerId: optionValue(args, "--router-id"),
    actorId: optionValue(args, "--actor-id"),
  }).then(({ routerId, configuredAt }) => {
    console.info("RouterOS read-only credentials were encrypted and stored.", {
      routerId,
      configuredAt,
    });
  }).catch((error) => {
    console.error("RouterOS credential provisioning failed.", {
      message: error instanceof Error ? error.message : "The credential operation failed.",
    });
    process.exitCode = 1;
  });
}
