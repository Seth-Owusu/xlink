import crypto from "node:crypto";
import { EventEmitter } from "node:events";
import { DEFAULT_NOTIFICATION_PREFERENCES } from "./smsTemplates.js";

export const NOTIFICATION_TYPES = new Set([
  "payment",
  "payment_success",
  "payment_failed",
  "customer_new",
  "router",
  "router_online",
  "router_offline",
  "gateway_disconnected",
  "router_connection_failed",
  "activation",
  "security",
  "voucher",
  "voucher_generated",
  "voucher_low",
  "subscription_expiry",
  "sms_failed",
  "system",
]);

const TYPE_TO_PREFERENCE = {
  payment_success: "paymentSuccess",
  payment_failed: "paymentFailed",
  customer_new: "customerNew",
  voucher_generated: "voucherGenerated",
  voucher_low: "voucherLow",
  router_online: "routerOnline",
  router_offline: "routerOffline",
  gateway_disconnected: "gatewayDisconnected",
  router_connection_failed: "routerConnectionFailed",
  subscription_expiry: "subscriptionExpiry",
  sms_failed: "smsFailed",
  system: "systemErrors",
  activation: "systemErrors",
};

function getAdminKey(admin) {
  if (!admin) return "";
  return String(admin.id || admin._id || admin.email || "").trim();
}

function getAdminRole(admin) {
  return typeof admin?.role === "string" ? admin.role : "support";
}

function canAdminSeeNotification(doc, admin) {
  if (!doc || !admin) return false;
  const adminKey = getAdminKey(admin);
  const role = getAdminRole(admin);
  const deletedBy = Array.isArray(doc.deletedBy) ? doc.deletedBy : [];
  if (adminKey && deletedBy.includes(adminKey)) return false;

  if (doc.recipientAdminId) {
    return String(doc.recipientAdminId) === adminKey;
  }

  const recipientRoles = Array.isArray(doc.recipientRoles) && doc.recipientRoles.length > 0
    ? doc.recipientRoles
    : ["owner", "administrator", "support"];

  if (role === "owner") return true;
  return recipientRoles.includes(role);
}

export function serializeNotification(doc, admin) {
  const adminKey = getAdminKey(admin);
  const readBy = Array.isArray(doc.readBy) ? doc.readBy : [];
  const archivedBy = Array.isArray(doc.archivedBy) ? doc.archivedBy : [];
  const isRead = adminKey && Array.isArray(doc.readBy)
    ? readBy.includes(adminKey)
    : Boolean(doc.read);
  const isArchived = adminKey ? archivedBy.includes(adminKey) : false;

  return {
    id: String(doc._id || doc.id),
    type: doc.type || "system",
    severity: doc.severity || "medium",
    title: doc.title || "",
    message: doc.message || "",
    link: doc.link || "",
    metadata: doc.metadata || null,
    read: isRead,
    archived: isArchived,
    createdAt: doc.createdAt instanceof Date ? doc.createdAt.toISOString() : doc.createdAt || new Date().toISOString(),
    source: doc.source || "stored",
  };
}

export function createNotificationService({
  NotificationModel = null,
  devStorage = null,
  getSettings = null,
  logger = console,
} = {}) {
  const emitter = new EventEmitter();
  emitter.setMaxListeners(100);

  async function resolvePreferences() {
    if (typeof getSettings === "function") {
      try {
        const settings = await getSettings();
        return {
          ...DEFAULT_NOTIFICATION_PREFERENCES,
          ...(settings?.notificationPreferences || {}),
        };
      } catch {
        return { ...DEFAULT_NOTIFICATION_PREFERENCES };
      }
    }
    return { ...DEFAULT_NOTIFICATION_PREFERENCES };
  }

  function emitChange(payload) {
    emitter.emit("notification", payload);
  }

  async function create({
    type = "system",
    severity = "medium",
    title,
    message,
    link = "",
    metadata = null,
    recipientRoles = ["owner", "administrator", "support"],
    recipientAdminId = null,
    dedupeKey = undefined,
    respectPreferences = true,
  } = {}) {
    const safeType = NOTIFICATION_TYPES.has(type) ? type : "system";
    const safeSeverity = ["low", "medium", "high"].includes(severity) ? severity : "medium";
    const cleanTitle = typeof title === "string" ? title.trim().slice(0, 160) : "";
    const cleanMessage = typeof message === "string" ? message.trim().slice(0, 1000) : "";
    if (!cleanTitle || !cleanMessage) return null;

    if (respectPreferences) {
      const prefs = await resolvePreferences();
      const prefKey = TYPE_TO_PREFERENCE[safeType];
      if (prefKey && prefs[prefKey] === false) return null;
    }

    const cleanLink = typeof link === "string" && link.startsWith("/admin") ? link.slice(0, 200) : "";
    const cleanRoles = Array.isArray(recipientRoles) && recipientRoles.length > 0
      ? recipientRoles.filter((role) => ["owner", "administrator", "support"].includes(role))
      : ["owner", "administrator", "support"];
    const cleanDedupeKey = typeof dedupeKey === "string" && dedupeKey.trim()
      ? dedupeKey.trim().slice(0, 180)
      : undefined;

    try {
      let created;
      if (NotificationModel) {
        if (cleanDedupeKey) {
          const existing = await NotificationModel.findOne({ dedupeKey: cleanDedupeKey }).lean();
          if (existing) return existing;
        }
        created = await NotificationModel.create({
          type: safeType,
          severity: safeSeverity,
          title: cleanTitle,
          message: cleanMessage,
          read: false,
          link: cleanLink,
          metadata,
          readBy: [],
          archivedBy: [],
          deletedBy: [],
          recipientRoles: cleanRoles,
          recipientAdminId: recipientAdminId || null,
          ...(cleanDedupeKey ? { dedupeKey: cleanDedupeKey } : {}),
        });
        created = created.toObject ? created.toObject() : created;
      } else if (devStorage) {
        if (cleanDedupeKey && devStorage.notifications.some((item) => item.dedupeKey === cleanDedupeKey)) {
          return devStorage.notifications.find((item) => item.dedupeKey === cleanDedupeKey);
        }
        created = {
          id: `notif-${crypto.randomUUID()}`,
          type: safeType,
          severity: safeSeverity,
          title: cleanTitle,
          message: cleanMessage,
          read: false,
          link: cleanLink,
          metadata,
          readBy: [],
          archivedBy: [],
          deletedBy: [],
          recipientRoles: cleanRoles,
          recipientAdminId: recipientAdminId ? String(recipientAdminId) : null,
          dedupeKey: cleanDedupeKey,
          createdAt: new Date().toISOString(),
          source: "stored",
        };
        devStorage.notifications.unshift(created);
        if (devStorage.notifications.length > 500) {
          devStorage.notifications.length = 500;
        }
      } else {
        return null;
      }

      emitChange({ event: "created", notification: created });
      return created;
    } catch (error) {
      if (error?.code === 11000 && cleanDedupeKey && NotificationModel) {
        return NotificationModel.findOne({ dedupeKey: cleanDedupeKey }).lean();
      }
      logger?.error?.("Failed to persist admin notification", {
        type: safeType,
        error: error?.message,
      });
      return null;
    }
  }

  async function listRaw() {
    if (NotificationModel) {
      return NotificationModel.find({}).sort({ createdAt: -1 }).limit(200).lean();
    }
    if (devStorage) {
      return [...devStorage.notifications];
    }
    return [];
  }

  async function listForAdmin(admin, { filter = "all", category = "all", limit = 100 } = {}) {
    const raw = await listRaw();
    const visible = raw.filter((doc) => canAdminSeeNotification(doc, admin));
    const serialized = visible.map((doc) => serializeNotification(doc, admin));

    const unreadCount = serialized.filter((item) => !item.read && !item.archived).length;
    let filtered = serialized;

    if (filter === "archived") {
      filtered = filtered.filter((item) => item.archived);
    } else {
      filtered = filtered.filter((item) => !item.archived);
      if (filter === "unread") filtered = filtered.filter((item) => !item.read);
      if (filter === "urgent") filtered = filtered.filter((item) => item.severity === "high");
    }

    if (category && category !== "all") {
      filtered = filtered.filter((item) => item.type === category || item.type.startsWith(`${category}_`));
    }

    return {
      items: filtered.slice(0, Math.min(Math.max(Number(limit) || 100, 1), 200)),
      unreadCount,
      total: serialized.filter((item) => !item.archived).length,
      archivedCount: serialized.filter((item) => item.archived).length,
    };
  }

  async function getUnreadCount(admin) {
    const { unreadCount } = await listForAdmin(admin, { filter: "all", limit: 1 });
    return unreadCount;
  }

  async function updateReadState(id, admin, read) {
    const adminKey = getAdminKey(admin);
    if (!adminKey || !id) return null;

    if (NotificationModel) {
      const existing = await NotificationModel.findById(id);
      if (!existing || !canAdminSeeNotification(existing, admin)) return null;
      const nextReadBy = new Set(Array.isArray(existing.readBy) ? existing.readBy : []);
      if (read) {
        nextReadBy.add(adminKey);
      } else {
        nextReadBy.delete(adminKey);
      }
      existing.readBy = Array.from(nextReadBy);
      await existing.save();
      const result = serializeNotification(existing.toObject(), admin);
      emitChange({ event: "updated", notification: existing.toObject() });
      return result;
    }

    if (devStorage) {
      const existing = devStorage.notifications.find((item) => String(item.id || item._id) === String(id));
      if (!existing || !canAdminSeeNotification(existing, admin)) return null;
      const nextReadBy = new Set(Array.isArray(existing.readBy) ? existing.readBy : []);
      if (read) {
        nextReadBy.add(adminKey);
      } else {
        nextReadBy.delete(adminKey);
      }
      existing.readBy = Array.from(nextReadBy);
      emitChange({ event: "updated", notification: existing });
      return serializeNotification(existing, admin);
    }

    return null;
  }

  async function markAllRead(admin) {
    const adminKey = getAdminKey(admin);
    if (!adminKey) return { updated: 0 };

    if (NotificationModel) {
      const docs = await NotificationModel.find({
        deletedBy: { $ne: adminKey },
      }).limit(300);
      let updated = 0;
      for (const doc of docs) {
        if (!canAdminSeeNotification(doc, admin)) continue;
        const nextReadBy = new Set(Array.isArray(doc.readBy) ? doc.readBy : []);
        if (!nextReadBy.has(adminKey)) {
          nextReadBy.add(adminKey);
          doc.readBy = Array.from(nextReadBy);
          await doc.save();
          updated += 1;
        }
      }
      emitChange({ event: "mark_all_read", adminKey });
      return { updated };
    }

    if (devStorage) {
      let updated = 0;
      for (const doc of devStorage.notifications) {
        if (!canAdminSeeNotification(doc, admin)) continue;
        const nextReadBy = new Set(Array.isArray(doc.readBy) ? doc.readBy : []);
        if (!nextReadBy.has(adminKey)) {
          nextReadBy.add(adminKey);
          doc.readBy = Array.from(nextReadBy);
          updated += 1;
        }
      }
      emitChange({ event: "mark_all_read", adminKey });
      return { updated };
    }

    return { updated: 0 };
  }

  async function archive(id, admin, archived = true) {
    const adminKey = getAdminKey(admin);
    if (!adminKey || !id) return null;

    if (NotificationModel) {
      const existing = await NotificationModel.findById(id);
      if (!existing || !canAdminSeeNotification(existing, admin)) return null;
      const next = new Set(Array.isArray(existing.archivedBy) ? existing.archivedBy : []);
      if (archived) {
        next.add(adminKey);
        const readSet = new Set(Array.isArray(existing.readBy) ? existing.readBy : []);
        readSet.add(adminKey);
        existing.readBy = Array.from(readSet);
      } else {
        next.delete(adminKey);
      }
      existing.archivedBy = Array.from(next);
      await existing.save();
      emitChange({ event: "updated", notification: existing.toObject() });
      return serializeNotification(existing.toObject(), admin);
    }

    if (devStorage) {
      const existing = devStorage.notifications.find((item) => String(item.id || item._id) === String(id));
      if (!existing || !canAdminSeeNotification(existing, admin)) return null;
      const next = new Set(Array.isArray(existing.archivedBy) ? existing.archivedBy : []);
      if (archived) {
        next.add(adminKey);
        const readSet = new Set(Array.isArray(existing.readBy) ? existing.readBy : []);
        readSet.add(adminKey);
        existing.readBy = Array.from(readSet);
      } else {
        next.delete(adminKey);
      }
      existing.archivedBy = Array.from(next);
      emitChange({ event: "updated", notification: existing });
      return serializeNotification(existing, admin);
    }

    return null;
  }

  async function remove(id, admin) {
    const adminKey = getAdminKey(admin);
    if (!adminKey || !id) return false;

    if (NotificationModel) {
      const existing = await NotificationModel.findById(id);
      if (!existing || !canAdminSeeNotification(existing, admin)) return false;
      const next = new Set(Array.isArray(existing.deletedBy) ? existing.deletedBy : []);
      next.add(adminKey);
      existing.deletedBy = Array.from(next);
      await existing.save();
      emitChange({ event: "deleted", id: String(id), adminKey });
      return true;
    }

    if (devStorage) {
      const existing = devStorage.notifications.find((item) => String(item.id || item._id) === String(id));
      if (!existing || !canAdminSeeNotification(existing, admin)) return false;
      const next = new Set(Array.isArray(existing.deletedBy) ? existing.deletedBy : []);
      next.add(adminKey);
      existing.deletedBy = Array.from(next);
      emitChange({ event: "deleted", id: String(id), adminKey });
      return true;
    }

    return false;
  }

  function subscribe(listener) {
    emitter.on("notification", listener);
    return () => {
      emitter.off("notification", listener);
    };
  }

  return {
    create,
    listForAdmin,
    getUnreadCount,
    updateReadState,
    markAllRead,
    archive,
    remove,
    subscribe,
    resolvePreferences,
  };
}
