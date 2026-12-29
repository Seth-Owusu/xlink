import { useCallback, useEffect, useRef, useState } from "react";
import { Link } from "react-router-dom";
import { Archive, Bell, Check, CheckCheck, Trash2 } from "lucide-react";
import {
  archiveAdminNotification,
  deleteAdminNotification,
  getAdminNotifications,
  markAdminNotificationRead,
  markAllAdminNotificationsRead,
  subscribeAdminNotificationsStream,
  type AdminNotificationItem,
} from "../adminApi";
import { formatRelativeTime, statusTone } from "./utils";

const CATEGORY_LABELS: Record<string, string> = {
  payment: "Payment",
  payment_success: "Payment received",
  payment_failed: "Payment failed",
  customer_new: "New customer",
  voucher: "Voucher",
  voucher_generated: "Vouchers generated",
  voucher_low: "Low vouchers",
  router: "Router",
  router_online: "Router online",
  router_offline: "Router offline",
  gateway_disconnected: "Gateway disconnected",
  router_connection_failed: "Router connection failed",
  subscription_expiry: "Subscription expiry",
  sms_failed: "SMS failed",
  activation: "Activation",
  security: "Security",
  system: "System",
};

function isEditableNotification(item: AdminNotificationItem): boolean {
  if (item.source === "live") return false;
  return !["activation-failures", "offline-routers", "failed-payments"].includes(item.id);
}

function defaultNotificationLink(type: string): string {
  if (type.startsWith("payment") || type === "activation") return "/admin/payments";
  if (type.startsWith("router") || type.startsWith("gateway")) return "/admin/routers";
  if (type.startsWith("voucher")) return "/admin/vouchers";
  if (type === "customer_new" || type === "subscription_expiry") return "/admin/customers";
  if (type === "sms_failed") return "/admin/sms?tab=history";
  return "/admin/notifications";
}

export function NotificationBell({
  onUnreadCountChange,
}: {
  onUnreadCountChange?: (count: number) => void;
}) {
  const [open, setOpen] = useState(false);
  const [items, setItems] = useState<AdminNotificationItem[]>([]);
  const [unreadCount, setUnreadCount] = useState(0);
  const [loading, setLoading] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [markingAll, setMarkingAll] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const containerRef = useRef<HTMLDivElement | null>(null);

  const load = useCallback(
    async (silent = false) => {
      if (!silent) setLoading(true);
      try {
        const res = await getAdminNotifications({ limit: 15 });
        const list = Array.isArray(res.notifications) ? res.notifications : [];
        const computedUnread =
          typeof res.unreadCount === "number"
            ? res.unreadCount
            : list.filter((item) => !item.read && !item.archived).length;
        setItems(list);
        setUnreadCount(computedUnread);
        onUnreadCountChange?.(computedUnread);
        setError(null);
      } catch {
        if (!silent) setError("Unable to load notifications.");
      } finally {
        if (!silent) setLoading(false);
      }
    },
    [onUnreadCountChange],
  );

  // Initial load + SSE stream with polling fallback
  useEffect(() => {
    void load(true);
    let fallbackTimer: number | null = null;
    const startPolling = () => {
      if (fallbackTimer !== null) return;
      fallbackTimer = window.setInterval(() => {
        void load(true);
      }, 30_000);
    };

    let unsubscribe = () => {};
    try {
      unsubscribe = subscribeAdminNotificationsStream(
        (payload) => {
          setUnreadCount(payload.unreadCount);
          onUnreadCountChange?.(payload.unreadCount);
          void load(true);
        },
        () => {
          startPolling();
        },
      );
    } catch {
      startPolling();
    }

    // Also poll softly every 60s so derived live alerts stay fresh
    const livePoll = window.setInterval(() => {
      void load(true);
    }, 60_000);

    return () => {
      unsubscribe();
      if (fallbackTimer !== null) window.clearInterval(fallbackTimer);
      window.clearInterval(livePoll);
    };
  }, [load, onUnreadCountChange]);

  // Close on outside click or Escape
  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: MouseEvent) => {
      if (containerRef.current && !containerRef.current.contains(event.target as Node)) {
        setOpen(false);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") setOpen(false);
    };
    document.addEventListener("mousedown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [open]);

  function handleToggle() {
    const next = !open;
    setOpen(next);
    if (next) void load(false);
  }

  async function handleMarkRead(item: AdminNotificationItem, read: boolean) {
    setBusyId(item.id);
    try {
      await markAdminNotificationRead(item.id, read);
      await load(true);
    } catch {
      setError("Could not update notification.");
    } finally {
      setBusyId(null);
    }
  }

  async function handleMarkAllRead() {
    setMarkingAll(true);
    try {
      await markAllAdminNotificationsRead();
      await load(true);
    } catch {
      setError("Could not mark all notifications as read.");
    } finally {
      setMarkingAll(false);
    }
  }

  async function handleArchive(item: AdminNotificationItem) {
    setBusyId(item.id);
    try {
      await archiveAdminNotification(item.id, true);
      await load(true);
    } catch {
      setError("Could not archive notification.");
    } finally {
      setBusyId(null);
    }
  }

  async function handleDelete(item: AdminNotificationItem) {
    setBusyId(item.id);
    try {
      await deleteAdminNotification(item.id);
      await load(true);
    } catch {
      setError("Could not delete notification.");
    } finally {
      setBusyId(null);
    }
  }

  return (
    <div className="xl-notif-wrap" ref={containerRef}>
      <button
        type="button"
        className="xl-icon-link xl-notif-trigger"
        aria-label={unreadCount > 0 ? `Notifications, ${unreadCount} unread` : "Notifications"}
        aria-expanded={open}
        aria-haspopup="dialog"
        onClick={handleToggle}
      >
        <Bell size={16} aria-hidden="true" />
        <span className="xl-notif-label">Alerts</span>
        {unreadCount > 0 && (
          <span className="xl-icon-link-count">{unreadCount > 99 ? "99+" : unreadCount}</span>
        )}
      </button>

      {open && (
        <div className="xl-notif-dropdown" role="dialog" aria-label="Notification centre">
          <div className="xl-notif-head">
            <div>
              <strong>Notifications</strong>
              <span>{unreadCount > 0 ? `${unreadCount} unread` : "All caught up"}</span>
            </div>
            {unreadCount > 0 && (
              <button
                type="button"
                className="xl-btn xl-btn--sm xl-btn--ghost"
                disabled={markingAll}
                onClick={() => void handleMarkAllRead()}
              >
                <CheckCheck size={14} aria-hidden="true" />
                Mark all read
              </button>
            )}
          </div>

          {error && (
            <div className="xl-notif-error" role="alert">
              {error}
            </div>
          )}

          <div className="xl-notif-body">
            {loading && items.length === 0 ? (
              <div className="xl-notif-empty">Loading notifications…</div>
            ) : items.length === 0 ? (
              <div className="xl-notif-empty">
                <strong>No notifications yet</strong>
                <p>Real payment, voucher, router, and SMS events will appear here.</p>
              </div>
            ) : (
              items.slice(0, 12).map((item) => {
                const editable = isEditableNotification(item);
                const targetLink = item.link && item.link.startsWith("/admin")
                  ? item.link
                  : defaultNotificationLink(item.type);
                const isUnread = !item.read;
                const categoryLabel = CATEGORY_LABELS[item.type] || item.type.replace(/_/g, " ");
                return (
                  <div
                    key={item.id}
                    className={`xl-notif-item${isUnread ? " xl-notif-item--unread" : ""}`}
                  >
                    <Link
                      to={targetLink}
                      className="xl-notif-item-main"
                      onClick={() => {
                        setOpen(false);
                        if (editable && isUnread) {
                          void markAdminNotificationRead(item.id, true).catch(() => {});
                        }
                      }}
                    >
                      <div className="xl-notif-item-meta">
                        <span className={`xl-notif-dot xl-notif-dot--${statusTone(item.severity)}`} aria-hidden="true" />
                        <span className="xl-notif-category">{categoryLabel}</span>
                        {item.createdAt && (
                          <span className="xl-notif-time">{formatRelativeTime(item.createdAt)}</span>
                        )}
                      </div>
                      <strong className="xl-notif-title">{item.title}</strong>
                      {item.message && <p className="xl-notif-msg">{item.message}</p>}
                    </Link>

                    {editable && (
                      <div className="xl-notif-actions">
                        <button
                          type="button"
                          className="xl-notif-action-btn"
                          title={isUnread ? "Mark as read" : "Mark as unread"}
                          aria-label={isUnread ? "Mark as read" : "Mark as unread"}
                          disabled={busyId === item.id}
                          onClick={() => void handleMarkRead(item, isUnread)}
                        >
                          <Check size={13} />
                        </button>
                        <button
                          type="button"
                          className="xl-notif-action-btn"
                          title="Archive"
                          aria-label="Archive notification"
                          disabled={busyId === item.id}
                          onClick={() => void handleArchive(item)}
                        >
                          <Archive size={13} />
                        </button>
                        <button
                          type="button"
                          className="xl-notif-action-btn xl-notif-action-btn--danger"
                          title="Delete"
                          aria-label="Delete notification"
                          disabled={busyId === item.id}
                          onClick={() => void handleDelete(item)}
                        >
                          <Trash2 size={13} />
                        </button>
                      </div>
                    )}
                  </div>
                );
              })
            )}
          </div>

          <div className="xl-notif-foot">
            <Link to="/admin/notifications" onClick={() => setOpen(false)}>
              Open full notification centre
            </Link>
          </div>
        </div>
      )}
    </div>
  );
}
