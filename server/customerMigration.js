import { pathToFileURL } from "node:url";
import { Customer } from "./models/Customer.js";
import { HotspotAccount } from "./models/HotspotAccount.js";
import { Transaction } from "./models/Transaction.js";
import { CustomerSession } from "./models/CustomerSession.js";
import { CustomerNotification } from "./models/CustomerNotification.js";
import { connectDatabase } from "./db.js";
import { config } from "./config.js";
import { generateRandomUsername } from "./customerAuth.js";
import { normalizeGhanaPhone } from "./smsTemplates.js";

function scorePrimaryCustomer(c) {
  let score = 0;
  if (c.passwordHash) score += 100;
  if (c.username) score += 20;
  if (c.name) score += 5;
  if (c.status === "active") score += 2;
  return score;
}

export async function migrateCustomersWithData({
  customers = [],
  transactions = [],
  accounts = [],
  dryRun = true,
  usernameGenerator = generateRandomUsername,
  onSaveCustomer = async () => {},
  onRemoveCustomer = async () => {},
  onRelinkTransaction = async () => {},
  onRelinkAccount = async () => {},
  onRelinkSessions = async () => {},
  onRelinkNotifications = async () => {},
}) {
  const report = {
    dryRun,
    inspectedCustomers: customers.length,
    phonesNormalized: 0,
    duplicatesMerged: 0,
    transactionsLinked: 0,
    accountsLinked: 0,
    usernamesAssigned: 0,
    passwordsPreserved: 0,
    customersNeedingRecovery: 0,
  };

  const takenUsernames = new Set(
    customers
      .map((c) => (typeof c.username === "string" ? c.username.trim().toLowerCase() : ""))
      .filter(Boolean),
  );

  function pickUniqueUsername(phone) {
    for (let i = 0; i < 20; i += 1) {
      const candidate = usernameGenerator(phone);
      if (!takenUsernames.has(candidate)) {
        takenUsernames.add(candidate);
        return candidate;
      }
    }
    let fallback = `xl${Date.now().toString(36)}`;
    while (takenUsernames.has(fallback)) fallback = `${fallback}x`;
    takenUsernames.add(fallback);
    return fallback;
  }

  const byPhone = new Map();
  const idRedirect = new Map();

  for (const customer of customers) {
    const id = String(customer._id ?? customer.id);
    const normalized = customer.phoneNumber ? normalizeGhanaPhone(customer.phoneNumber) : null;
    if (customer.phoneNumber && normalized && normalized !== customer.phoneNumber) {
      report.phonesNormalized += 1;
      if (!dryRun) {
        customer.phoneNumber = normalized;
        await onSaveCustomer(id, { phoneNumber: normalized });
      }
    }
    if (!normalized) continue;
    if (!byPhone.has(normalized)) byPhone.set(normalized, []);
    byPhone.get(normalized).push(customer);
  }

  // Merge duplicate customers that normalize to the same Ghanaian mobile number
  const survivingByPhone = new Map();
  for (const [phone, group] of byPhone.entries()) {
    const sorted = [...group].sort((a, b) => {
      const scoreDiff = scorePrimaryCustomer(b) - scorePrimaryCustomer(a);
      if (scoreDiff !== 0) return scoreDiff;
      const timeA = a.createdAt ? new Date(a.createdAt).getTime() : 0;
      const timeB = b.createdAt ? new Date(b.createdAt).getTime() : 0;
      return timeA - timeB;
    });

    const primary = sorted[0];
    const primaryId = String(primary._id ?? primary.id);
    survivingByPhone.set(phone, primary);

    for (let i = 1; i < sorted.length; i += 1) {
      const dup = sorted[i];
      const dupId = String(dup._id ?? dup.id);
      idRedirect.set(dupId, primaryId);
      report.duplicatesMerged += 1;

      const patch = {};
      if (!primary.name && dup.name) {
        primary.name = dup.name;
        patch.name = dup.name;
      }
      if (!primary.username && dup.username) {
        primary.username = dup.username;
        patch.username = dup.username;
      }
      if (!primary.passwordHash && dup.passwordHash) {
        primary.passwordHash = dup.passwordHash;
        patch.passwordHash = dup.passwordHash;
        if (dup.passwordUpdatedAt) {
          primary.passwordUpdatedAt = dup.passwordUpdatedAt;
          patch.passwordUpdatedAt = dup.passwordUpdatedAt;
        }
      }
      if (!dryRun) {
        if (Object.keys(patch).length > 0) {
          await onSaveCustomer(primaryId, patch);
        }
        await onRelinkSessions(dupId, primaryId);
        await onRelinkNotifications(dupId, primaryId);
        await onRemoveCustomer(dupId);
      }
    }
  }

  // Re-link transactions from merged duplicate IDs or matching phone numbers
  const txCustomerById = new Map();
  for (const tx of transactions) {
    const txId = String(tx._id ?? tx.id);
    const currentCid = tx.customerId ? String(tx.customerId) : null;
    const txPhone = normalizeGhanaPhone(tx.recipientPhone || tx.phoneNumber || tx.buyerPhone || "");
    let targetCid = currentCid && idRedirect.has(currentCid) ? idRedirect.get(currentCid) : currentCid;

    if (!targetCid && txPhone && survivingByPhone.has(txPhone)) {
      targetCid = String(survivingByPhone.get(txPhone)._id ?? survivingByPhone.get(txPhone).id);
    }

    if (targetCid && targetCid !== currentCid) {
      report.transactionsLinked += 1;
      if (!dryRun) {
        await onRelinkTransaction(txId, targetCid);
      }
    }
    if (targetCid) {
      txCustomerById.set(txId, targetCid);
    }
  }

  // Re-link hotspot accounts from merged duplicate IDs or their linked transaction
  for (const acc of accounts) {
    const accId = String(acc._id ?? acc.id);
    const currentCid = acc.customerId ? String(acc.customerId) : null;
    const txId = acc.transactionId ? String(acc.transactionId) : null;
    let targetCid = currentCid && idRedirect.has(currentCid) ? idRedirect.get(currentCid) : currentCid;
    if (!targetCid && txId && txCustomerById.has(txId)) {
      targetCid = txCustomerById.get(txId);
    }
    if (targetCid && targetCid !== currentCid) {
      report.accountsLinked += 1;
      if (!dryRun) {
        await onRelinkAccount(accId, targetCid);
      }
    }
  }

  // Ensure surviving customers have usernames without overwriting existing passwords
  for (const [phone, customer] of survivingByPhone.entries()) {
    const cid = String(customer._id ?? customer.id);
    const patch = {};
    if (!customer.username) {
      patch.username = pickUniqueUsername(phone);
      report.usernamesAssigned += 1;
    }
    if (customer.passwordHash) {
      report.passwordsPreserved += 1;
    } else {
      report.customersNeedingRecovery += 1;
    }
    if (!dryRun && Object.keys(patch).length > 0) {
      await onSaveCustomer(cid, patch);
    }
  }

  return report;
}

export async function migrateMongoCustomers({ dryRun = true } = {}) {
  const [customers, transactions, accounts] = await Promise.all([
    Customer.find({}).select("+passwordHash").lean(),
    Transaction.find({}).select("customerId recipientPhone buyerPhone").lean(),
    HotspotAccount.find({}).select("customerId transactionId").lean(),
  ]);

  return migrateCustomersWithData({
    customers,
    transactions,
    accounts,
    dryRun,
    onSaveCustomer: (id, patch) => Customer.updateOne({ _id: id }, { $set: patch }),
    onRemoveCustomer: (id) => Customer.deleteOne({ _id: id }),
    onRelinkTransaction: (id, customerId) => Transaction.updateOne({ _id: id }, { $set: { customerId } }),
    onRelinkAccount: (id, customerId) => HotspotAccount.updateOne({ _id: id }, { $set: { customerId } }),
    onRelinkSessions: (fromId, toId) => CustomerSession.updateMany({ customerId: fromId }, { $set: { customerId: toId } }),
    onRelinkNotifications: (fromId, toId) => CustomerNotification.updateMany({ customerId: fromId }, { $set: { customerId: toId } }),
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const apply = process.argv.includes("--apply");
  if (!config.mongoUri) {
    console.error("MONGODB_URI is required to run customer migration.");
    process.exitCode = 1;
  } else {
    connectDatabase(config.mongoUri)
      .then(() => migrateMongoCustomers({ dryRun: !apply }))
      .then((report) => {
        console.info(JSON.stringify(report, null, 2));
        process.exit(0);
      })
      .catch((error) => {
        console.error("Customer migration failed.", {
          error: error instanceof Error ? error.name : "Error",
          message: error instanceof Error ? error.message : String(error),
        });
        process.exit(1);
      });
  }
}
