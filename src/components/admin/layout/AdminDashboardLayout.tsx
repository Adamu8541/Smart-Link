/**
 * SmartLink Admin Panel — Responsive Shell Layout
 * Enforcing Homepage Design Aesthetic (#F5F7FA, #0F2D5C, #111827, #E5E7EB)
 */

import React, { useState, useEffect, Suspense } from "react";
import { motion, AnimatePresence } from "motion/react";
import AdminSidebar from "./AdminSidebar";
import AdminHeader from "./AdminHeader";
import AdminBreadcrumbs from "./AdminBreadcrumbs";
import AdminNotificationDrawer from "./AdminNotificationDrawer";
import { AdminSession } from "../../../services/adminAuthTypes";
import { adminLayoutService } from "../../../services/adminLayoutService";
import { AdminNotification, AdminBreadcrumb } from "../../../types/adminLayoutTypes";
import { useSiteConfig } from "../../../context/SiteConfigContext";
import { safeFetchJson } from "../../../utils/authErrorHandler";

interface AdminDashboardLayoutProps {
  currentRoute: string;
  session: AdminSession;
  onNavigate: (routePath: string) => void;
  onLogout: () => void;
  children: React.ReactNode;
}

export default function AdminDashboardLayout({
  currentRoute,
  session,
  onNavigate,
  onLogout,
  children,
}: AdminDashboardLayoutProps) {
  const { maintenanceActive, refreshConfig } = useSiteConfig();
  const [disablingMaintenance, setDisablingMaintenance] = useState(false);
  const [sidebarCollapsed, setSidebarCollapsed] = useState<boolean>(() => {
    return adminLayoutService.getPreferences().sidebarCollapsed;
  });

  const handleQuickDisableMaintenance = async () => {
    setDisablingMaintenance(true);
    try {
      const res = await safeFetchJson<{ success: boolean; message: string }>("/api/admin/maintenance/toggle", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-admin-token": session.sessionToken || "",
        },
        body: JSON.stringify({ maintenanceMode: false }),
      });
      if (res.ok) {
        window.dispatchEvent(new CustomEvent("site_config_updated"));
        await refreshConfig();
      }
    } catch (e) {
      console.error("Failed to disable maintenance mode:", e);
    } finally {
      setDisablingMaintenance(false);
    }
  };

  const [mobileDrawerOpen, setMobileDrawerOpen] = useState(false);
  const [notificationDrawerOpen, setNotificationDrawerOpen] = useState(false);
  const [notifications, setNotifications] = useState<AdminNotification[]>(() => {
    return adminLayoutService.getNotifications();
  });

  // Always close mobile/notification drawers on route changes, Escape key, or desktop resize
  useEffect(() => {
    setMobileDrawerOpen(false);
    setNotificationDrawerOpen(false);
  }, [currentRoute]);

  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setMobileDrawerOpen(false);
        setNotificationDrawerOpen(false);
      }
    };
    const handleResize = () => {
      if (window.innerWidth >= 1024) {
        setMobileDrawerOpen(false);
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    window.addEventListener("resize", handleResize);
    return () => {
      window.removeEventListener("keydown", handleKeyDown);
      window.removeEventListener("resize", handleResize);
    };
  }, []);

  const breadcrumbs: AdminBreadcrumb[] = adminLayoutService.getBreadcrumbs(currentRoute);

  const toggleSidebarCollapse = () => {
    const nextState = !sidebarCollapsed;
    setSidebarCollapsed(nextState);
    adminLayoutService.savePreferences({ sidebarCollapsed: nextState });
  };

  const handleMarkRead = (id: string) => {
    const updated = adminLayoutService.markNotificationRead(id);
    setNotifications(updated);
  };

  const handleMarkAllRead = () => {
    const updated = adminLayoutService.markAllNotificationsRead();
    setNotifications(updated);
  };

  const unreadNotifCount = notifications.filter((n) => !n.read).length;

  return (
    <div className="min-h-screen flex flex-col font-sans bg-[#F5F7FA] text-[#111827]">
      <div className="flex-1 flex overflow-hidden">
        {/* Desktop Left Sidebar */}
        <div className="hidden lg:block shrink-0 sticky top-0 h-screen z-20">
          <AdminSidebar
            currentRoute={currentRoute}
            session={session}
            collapsed={sidebarCollapsed}
            onToggleCollapse={toggleSidebarCollapse}
            onNavigate={(routePath) => {
              onNavigate(routePath);
            }}
            onLogout={onLogout}
          />
        </div>

        {/* Mobile / Tablet Drawer Overlay */}
        <AnimatePresence>
          {mobileDrawerOpen && (
            <motion.div
              key="admin-mobile-drawer-overlay"
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
              exit={{ opacity: 0, pointerEvents: "none" }}
              transition={{ duration: 0.18 }}
              className="lg:hidden fixed inset-0 z-50 flex"
            >
              <div
                onClick={() => setMobileDrawerOpen(false)}
                className="fixed inset-0 bg-[#111827]/60 backdrop-blur-xs"
              />
              <motion.div
                initial={{ x: "-100%" }}
                animate={{ x: 0 }}
                exit={{ x: "-100%" }}
                transition={{ duration: 0.2, ease: "easeOut" }}
                className="relative w-72 max-w-[85vw] h-full z-10 bg-[#0F2D5C] text-white shadow-2xl"
              >
                <AdminSidebar
                  currentRoute={currentRoute}
                  session={session}
                  collapsed={false}
                  onToggleCollapse={() => {}}
                  onCloseDrawer={() => setMobileDrawerOpen(false)}
                  onNavigate={(routePath) => {
                    setMobileDrawerOpen(false);
                    onNavigate(routePath);
                  }}
                  onLogout={() => {
                    setMobileDrawerOpen(false);
                    onLogout();
                  }}
                  isMobileDrawer
                />
              </motion.div>
            </motion.div>
          )}
        </AnimatePresence>

        {/* Right Main Container */}
        <div className="flex-1 flex flex-col min-w-0 overflow-y-auto bg-[#F5F7FA] text-[#111827]">
          {/* Top Sticky Header */}
          <AdminHeader
            currentRoute={currentRoute}
            session={session}
            theme="light"
            onToggleTheme={() => {}}
            onToggleMobileDrawer={() => setMobileDrawerOpen((prev) => !prev)}
            onToggleNotificationDrawer={() => setNotificationDrawerOpen(true)}
            unreadNotifCount={unreadNotifCount}
            onNavigate={onNavigate}
            onLogout={onLogout}
          />

          {/* Maintenance Active Warning Banner */}
          {maintenanceActive && (
            <div className="bg-amber-600 text-white px-4 md:px-8 py-2.5 flex flex-wrap items-center justify-between gap-3 font-semibold text-xs shadow-sm border-b border-amber-700">
              <div className="flex items-center gap-2.5">
                <span className="relative flex h-2.5 w-2.5">
                  <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-white opacity-75"></span>
                  <span className="relative inline-flex rounded-full h-2.5 w-2.5 bg-white"></span>
                </span>
                <span>
                  <strong className="tracking-wide text-amber-100">MAINTENANCE MODE IS CURRENTLY ON:</strong> All user transactions and customer services are restricted. Admins have access.
                </span>
              </div>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={handleQuickDisableMaintenance}
                  disabled={disablingMaintenance}
                  className="px-3 py-1 bg-white hover:bg-amber-50 text-amber-900 font-bold rounded-md text-[11px] transition-colors cursor-pointer disabled:opacity-50"
                >
                  {disablingMaintenance ? "Disabling..." : "Turn OFF Maintenance Mode"}
                </button>
                <button
                  type="button"
                  onClick={() => onNavigate("/admin/settings")}
                  className="px-2.5 py-1 bg-amber-700/80 hover:bg-amber-750 text-white font-bold rounded-md text-[11px] transition-colors cursor-pointer"
                >
                  Configure
                </button>
              </div>
            </div>
          )}

          {/* Breadcrumbs Bar */}
          <div className="px-4 md:px-8 py-2.5 border-b border-[#E5E7EB] bg-[#F8FAFC] text-[#4B5563] shadow-xs">
            <AdminBreadcrumbs breadcrumbs={breadcrumbs} onNavigate={onNavigate} />
          </div>

          {/* Main Body View Content */}
          <main className="flex-1 p-4 md:p-8 space-y-6 max-w-7xl w-full mx-auto">
            <Suspense
              fallback={
                <div className="py-20 flex flex-col items-center justify-center gap-3 text-[#4B5563]">
                  <div className="h-8 w-8 rounded-full border-2 border-[#0F2D5C] border-t-transparent animate-spin" />
                  <p className="text-xs font-semibold">Loading section...</p>
                </div>
              }
            >
              {children}
            </Suspense>
          </main>
        </div>
      </div>
    </div>
  );
}
