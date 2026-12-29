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
  LayoutDashboard,
  LogOut,
  Menu,
  MessageSquare,
  Package,
  Router as RouterIcon,
  Settings,
  ShieldCheck,
  Ticket,
  Users,
  Wifi,
  X,
} from "lucide-react";
import {
  AdminApiError,
  getAdminNotifications,
  logoutAdmin,
  type AdminIdentity,
} from "../adminApi";
import { useAdminAuth } from "./AdminAuth";

interface NavItem {
  to: string;
  label: string;
  icon: typeof LayoutDashboard;
  end?: boolean;
  adminOnly?: boolean;
}

const primaryNav: NavItem[] = [
  { to: "/admin", label: "Overview", icon: LayoutDashboard, end: true },
  { to: "/admin/customers", label: "Customers", icon: Users },
  { to: "/admin/routers", label: "Routers", icon: RouterIcon },
  { to: "/admin/packages", label: "Packages", icon: Package },
  { to: "/admin/vouchers", label: "Vouchers", icon: Ticket },
  { to: "/admin/payments", label: "Payments", icon: CreditCard },
  { to: "/admin/portal", label: "Login page", icon: Wifi },
  { to: "/admin/reports", label: "Reports", icon: BarChart3 },
  { to: "/admin/settings", label: "Settings", icon: Settings, adminOnly: true },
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

const allNav = [...primaryNav, ...moreNav];

function XlinkWordmark() {
  return (
    <span className="xl-brand">
      <svg viewBox="0 0 64 56" fill="currentColor" aria-hidden="true">
        <path d="M5 10h12l11 16 11-16h12L35 31l17 21H40L28 36 16 52H4l17-21z" />
      </svg>
      <span>XLINK</span>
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

  const isMoreRoute = moreNav.some((item) => location.pathname.startsWith(item.to));
  const [moreOpen, setMoreOpen] = useState(isMoreRoute);

  useEffect(() => {
    if (isMoreRoute) setMoreOpen(true);
  }, [isMoreRoute]);

  useEffect(() => {
    setMobileNavOpen(false);
  }, [location.pathname]);

  useEffect(() => {
    let active = true;
    const loadAlerts = () => {
      getAdminNotifications()
        .then((res) => {
          if (!active) return;
          const unread = (res.notifications ?? []).filter((item) => {
            const record = item as { read?: boolean; id?: string };
            if (typeof record.id === "string" && (record.id.startsWith("activation") || record.id.startsWith("offline") || record.id.startsWith("failed"))) {
              return true;
            }
            return record.read !== true;
          }).length;
          setAlertCount(unread);
        })
        .catch(() => {
          if (active) setAlertCount(0);
        });
    };
    loadAlerts();
    const id = window.setInterval(loadAlerts, 60000);
    return () => {
      active = false;
      window.clearInterval(id);
    };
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
          <div className="xl-nav-group">
            {primaryNav
              .filter((item) => !item.adminOnly || admin.role !== "support")
              .map(({ to, label, icon: Icon, end }) => (
                <NavLink
                  key={to}
                  to={to}
                  end={end}
                  className={({ isActive }) =>
                    `xl-nav-link${isActive ? " xl-nav-link--active" : ""}`
                  }
                >
                  <Icon size={17} aria-hidden="true" />
                  <span>{label}</span>
                </NavLink>
              ))}
          </div>

          <div className="xl-nav-group">
            <button
              type="button"
              className="xl-nav-more-toggle"
              aria-expanded={moreOpen}
              onClick={() => setMoreOpen((open) => !open)}
            >
              <span>More tools</span>
              {moreOpen ? <ChevronDown size={15} /> : <ChevronRight size={15} />}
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
                    <Icon size={17} aria-hidden="true" />
                    <span>{label}</span>
                    {to === "/admin/notifications" && alertCount > 0 && (
                      <span className="xl-nav-count">{alertCount}</span>
                    )}
                  </NavLink>
                ))}
          </div>
        </nav>

        <div className="xl-sidebar-foot">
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
            <LogOut size={16} aria-hidden="true" />
            <span>{loggingOut ? "Signing out…" : "Sign out"}</span>
          </button>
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
            <NavLink to="/admin/notifications" className="xl-icon-link" aria-label="View alerts">
              <Bell size={16} aria-hidden="true" />
              <span>Alerts</span>
              {alertCount > 0 && <span className="xl-icon-link-count">{alertCount}</span>}
            </NavLink>
          </div>
        </header>

        <main className="xl-content">
          <Outlet />
        </main>
      </div>
    </div>
  );
}
