import { useEffect, useState } from "react";
import { NavLink, Outlet, useLocation, useNavigate } from "react-router-dom";
import {
  Activity,
  BarChart3,
  Bell,
  ChevronDown,
  ChevronRight,
  CreditCard,
  FileText,
  HeartPulse,
  LayoutDashboard,
  LogOut,
  Menu,
  MessageSquare,
  Package,
  Router as RouterIcon,
  Send,
  Settings,
  ShieldCheck,
  Ticket,
  Users,
  Wifi,
  X,
} from "lucide-react";
import {
  AdminApiError,
  logoutAdmin,
  type AdminIdentity,
} from "../adminApi";
import { useAdminAuth } from "./AdminAuth";
import { NotificationBell } from "./NotificationBell";
import { getSystemHealthAlerts } from "../systemHealthApi";

interface NavItem {
  to: string;
  label: string;
  icon: typeof LayoutDashboard;
  end?: boolean;
  adminOnly?: boolean;
}

const navSections: Array<{ label: string; items: NavItem[] }> = [
  {
    label: "Main",
    items: [
      { to: "/admin", label: "Overview", icon: LayoutDashboard, end: true },
      { to: "/admin/system-health", label: "System Health", icon: HeartPulse },
    ],
  },
  {
    label: "Operations",
    items: [
      { to: "/admin/customers", label: "Customers", icon: Users },
      { to: "/admin/routers", label: "Routers", icon: RouterIcon },
      { to: "/admin/packages", label: "Packages", icon: Package },
      { to: "/admin/vouchers", label: "Vouchers", icon: Ticket },
      { to: "/admin/payments", label: "Payments", icon: CreditCard },
    ],
  },
  {
    label: "Channels",
    items: [
      { to: "/admin/sms", label: "SMS", icon: Send },
      { to: "/admin/portal", label: "Login page", icon: Wifi },
      { to: "/admin/reports", label: "Reports", icon: BarChart3 },
      { to: "/admin/settings", label: "Settings", icon: Settings, adminOnly: true },
    ],
  },
];

const moreNav: NavItem[] = [
  { to: "/admin/notifications", label: "Alerts", icon: Bell },
  { to: "/admin/live-monitor", label: "Live monitor", icon: Activity },
  { to: "/admin/customer-messages", label: "Messages", icon: MessageSquare },
  { to: "/admin/advertisements", label: "Adverts", icon: FileText, adminOnly: true },
  { to: "/admin/staff", label: "Team", icon: ShieldCheck, adminOnly: true },
  { to: "/admin/audit", label: "Activity log", icon: FileText, adminOnly: true },
  { to: "/admin/gateway-operations", label: "Connection queue", icon: RouterIcon, adminOnly: true },
];

const allNav = [...navSections.flatMap((section) => section.items), ...moreNav];

function XlinkWordmark() {
  return (
    <span className="xl-brand">
      <span className="xl-brand-mark" aria-hidden="true">
        <Wifi size={18} strokeWidth={2.2} />
      </span>
      <span className="xl-brand-text">
        <strong>XLINK</strong>
        <small>Admin console</small>
      </span>
    </span>
  );
}

export function AdminShell({ admin }: { admin: AdminIdentity }) {
  const navigate = useNavigate();
  const location = useLocation();
  const { clearAuth } = useAdminAuth();
  const [mobileNavOpen, setMobileNavOpen] = useState(false);
  const [loggingOut, setLoggingOut] = useState(false);
  const [alertCount, setAlertCount] = useState(0);
  const [healthAlertCount, setHealthAlertCount] = useState(0);

  const isMoreRoute = moreNav.some((item) => location.pathname.startsWith(item.to));
  const [moreOpen, setMoreOpen] = useState(isMoreRoute);

  useEffect(() => {
    if (isMoreRoute) setMoreOpen(true);
  }, [isMoreRoute]);

  useEffect(() => {
    if (!mobileNavOpen) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") setMobileNavOpen(false);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [mobileNavOpen]);

  useEffect(() => {
    let active = true;
    const poll = () => {
      getSystemHealthAlerts({ status: "active" })
        .then((res) => {
          if (active) setHealthAlertCount(res.alerts.length);
        })
        .catch(() => {
          // Keep previous badge count silently if polling fails.
        });
    };
    poll();
    const timer = window.setInterval(poll, 60_000);
    return () => {
      active = false;
      window.clearInterval(timer);
    };
  }, []);

  useEffect(() => {
    setMobileNavOpen(false);
  }, [location.pathname]);

  const activeItem = allNav.find((item) =>
    item.end ? location.pathname === item.to : location.pathname.startsWith(item.to),
  );
  const pageTitle = activeItem?.label ?? "Admin";

  async function handleLogout() {
    setLoggingOut(true);
    try {
      await logoutAdmin();
      clearAuth();
      navigate("/admin/login", { replace: true });
    } catch (cause) {
      if (cause instanceof AdminApiError && cause.status === 401) {
        clearAuth();
        navigate("/admin/login", { replace: true });
        return;
      }
      setLoggingOut(false);
    }
  }

  return (
    <div className={`xl-shell${mobileNavOpen ? " xl-shell--nav-open" : ""}`}>
      {mobileNavOpen && (
        <button
          type="button"
          className="xl-overlay"
          aria-label="Close menu"
          onClick={() => setMobileNavOpen(false)}
        />
      )}

      <aside className="xl-sidebar" aria-label="Primary navigation">
        <div className="xl-sidebar-head">
          <NavLink to="/admin" end aria-label="XLINK Overview">
            <XlinkWordmark />
          </NavLink>
          <button
            type="button"
            className="xl-sidebar-close"
            aria-label="Close navigation"
            onClick={() => setMobileNavOpen(false)}
          >
            <X size={18} aria-hidden="true" />
          </button>
        </div>

        <nav id="xl-admin-nav" className="xl-nav" aria-label="Admin sections">
          {navSections.map((section) => {
            const visibleItems = section.items.filter(
              (item) => !item.adminOnly || admin.role !== "support",
            );
            if (visibleItems.length === 0) return null;
            return (
              <div key={section.label} className="xl-nav-group">
                <p className="xl-nav-group-label">{section.label}</p>
                {visibleItems.map(({ to, label, icon: Icon, end }) => (
                  <NavLink
                    key={to}
                    to={to}
                    end={end}
                    className={({ isActive }) =>
                      `xl-nav-link${isActive ? " xl-nav-link--active" : ""}`
                    }
                  >
                    <Icon size={16} aria-hidden="true" />
                    <span>{label}</span>
                    {to === "/admin/system-health" && healthAlertCount > 0 && (
                      <span className="xl-nav-count">{healthAlertCount}</span>
                    )}
                  </NavLink>
                ))}
              </div>
            );
          })}

          <div className="xl-nav-group xl-nav-group--divider">
            <button
              type="button"
              className="xl-nav-more-toggle"
              aria-expanded={moreOpen}
              onClick={() => setMoreOpen((open) => !open)}
            >
              <span>More tools</span>
              {moreOpen ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
            </button>
            {moreOpen &&
              moreNav
                .filter((item) => !item.adminOnly || admin.role !== "support")
                .map(({ to, label, icon: Icon }) => (
                  <NavLink
                    key={to}
                    to={to}
                    className={({ isActive }) =>
                      `xl-nav-link${isActive ? " xl-nav-link--active" : ""}`
                    }
                  >
                    <Icon size={16} aria-hidden="true" />
                    <span>{label}</span>
                    {to === "/admin/notifications" && alertCount > 0 && (
                      <span className="xl-nav-count">{alertCount}</span>
                    )}
                  </NavLink>
                ))}
          </div>
        </nav>

        <div className="xl-sidebar-foot">
          <div className="xl-user-card">
            <div className="xl-user-row">
              <span className="xl-avatar" aria-hidden="true">
                {admin.email.slice(0, 1).toUpperCase()}
              </span>
              <div className="xl-user-meta">
                <strong title={admin.email}>{admin.email}</strong>
                <span>{admin.role}</span>
              </div>
            </div>
            <button
              type="button"
              className="xl-signout"
              onClick={() => void handleLogout()}
              disabled={loggingOut}
            >
              <LogOut size={15} aria-hidden="true" />
              <span>{loggingOut ? "Signing out…" : "Sign out"}</span>
            </button>
          </div>
        </div>
      </aside>

      <div className="xl-main">
        <header className="xl-topbar">
          <div className="xl-topbar-left">
            <button
              type="button"
              className="xl-menu-btn"
              aria-label="Open menu"
              aria-expanded={mobileNavOpen}
              aria-controls="xl-admin-nav"
              onClick={() => setMobileNavOpen(true)}
            >
              <Menu size={18} aria-hidden="true" />
            </button>
            <p className="xl-topbar-title">
              <span className="xl-topbar-crumb">XLINK / </span>
              {pageTitle}
            </p>
          </div>
          <div className="xl-topbar-right">
            <NotificationBell onUnreadCountChange={setAlertCount} />
          </div>
        </header>

        <main className="xl-content">
          <Outlet />
        </main>
      </div>
    </div>
  );
}
