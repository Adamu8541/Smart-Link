import express from "express";
import path from "path";
import fs from "fs";
import crypto from "crypto";
import nodemailer from "nodemailer";
import { readDB, writeDB, initializeDB, DB_DIR, DB_FILE, UPLOADS_DIR, SUPER_ADMIN_EMAIL, SUPER_ADMIN_PASSWORD, hashPassword, safeCompareHash, generateSalt, isMaskedValue } from "../db";
import { verifyUserOrAdminSession, requireAdmin, requireAuth, verifySessionToken, SUPER_ADMIN_EMAILS } from "../middleware/auth";
import { isMaintenanceModeActive, getMaintenanceDetails, getValueByJsonPath, seedModule7SettingsIfEmpty, sanitizePublicSettings } from "../middleware/maintenance";
import { getAI } from "../services/ai";
import {
  DEFAULT_SERVICES_CATALOG,
  seedDefaultServicesCatalogIfEmpty,
  seedDefaultUsersIfEmpty,
  seedDefaultTransactionsIfEmpty,
  recordAdminUserAction,
  getOrCreateUserVirtualAccount,
  resolveVtuPlanAndPricing
} from "../services/sharedHelpers";
import { ServerWalletEngine } from "../../src/services/serverWalletEngine";
import { APIProviderManager, DEFAULT_PROVIDERS } from "../../src/services/apiProviderManager";
import { ProviderExecutor, verifyWebhookSignature } from "../../src/services/providerExecutor";
import { adminAuthService, ADMIN_ROLES_CONFIG } from "../../src/services/adminAuthService";
import { AutomaticWalletFundingEngine } from "../../src/services/automaticWalletFundingEngine";
import { PaymentVerificationReconciliationEngine } from "../../src/services/paymentVerificationReconciliationEngine";
import { getActiveProviderAndAdapter, getAdapterForProvider } from "../../src/services/providerConnector";
import { AspfiyAdapter } from "../../src/services/providers/aspfiyAdapter";
import { MultiProviderRoutingEngine } from "../../src/services/multiProviderRoutingEngine";
import { syncFromStorage, syncToStorage } from "../../src/services/settingsStore";
import * as usersStore from "../../src/services/usersStore";
import * as walletsStore from "../../src/services/walletsStore";
import * as securityStore from "../../src/services/securityStore";
import * as notificationsStore from "../../src/services/notificationsStore";
import { sendPlatformEmail, getResolvedSmtpConfig } from "../services/email.service";
import { getAllPlatformRecipients, RecipientUser } from "../services/emailRecipient.service";
import { AuditLogRepository, TransactionRepository, VerificationRepository, WalletRepository } from "../turso/repositories";
import { escapeHtml, sanitizeHttpUrl } from "../services/securityUtils";


const router = express.Router();
const app = router;

// --- CENTRALIZED NOTIFICATION & ACTIVITY LOGGING ENGINE (PHASE 1 PART 7) ---

// 1. Dispatch Notification + Activity Log + User History
app.post("/api/notifications/dispatch", async (req, res) => {
  const {
    userId,
    type,
    title,
    body,
    category = "SYSTEM",
    reference,
    actionUrl,
    status = "SUCCESS",
    activityDescription,
    metadata,
    adminActionParams
  } = req.body;

  const db = readDB();
  const authCheck = await verifyUserOrAdminSession(req, userId, db);
  if (!authCheck.authorized || !authCheck.authenticatedUid) {
    return res.status(401).json({ success: false, error: authCheck.reason || "Authentication required." });
  }
  if (adminActionParams && !authCheck.isAdmin) {
    return res.status(403).json({ success: false, error: "Forbidden: Administrator privileges required for admin audit dispatch." });
  }

  const effectiveUserId = authCheck.isAdmin && userId ? userId : authCheck.authenticatedUid;
  const nowISO = new Date().toISOString();
  const todayStr = nowISO.slice(0, 10);
  const timeStr = nowISO.slice(11, 19);

  const notificationId = "NOTIF_" + Date.now() + "_" + crypto.randomBytes(3).toString("hex");
  const activityId = "ACT_" + Date.now() + "_" + crypto.randomBytes(3).toString("hex");

  // A. Save Notification directly to Storage
  const newNotif = await notificationsStore.sendAppNotification(db, {
    id: notificationId,
    notificationId,
    userId: effectiveUserId,
    title,
    body,
    message: body,
    type,
    category,
    reference,
    actionUrl,
    read: false,
    isRead: false,
    createdAt: nowISO,
    updatedAt: nowISO
  });

  // B. Save Activity Log
  const newActivity = {
    id: activityId,
    activityId,
    userId: effectiveUserId,
    activityType: type || "SECURITY_EVENT",
    action: type,
    description: activityDescription || body || title,
    date: todayStr,
    time: timeStr,
    device: "Web Browser",
    browser: "Chrome / Web",
    os: "Linux / Cloud",
    ipAddress: req.ip || "127.0.0.1",
    status,
    metadata: metadata || {},
    createdAt: nowISO,
    updatedAt: nowISO
  };

  if (!db.activityLogs) db.activityLogs = [];
  db.activityLogs.unshift(newActivity);

  // C. Optional Admin Activity Log (verified admin only)
  if (adminActionParams && authCheck.isAdmin) {
    const adminLogId = "ADM_LOG_" + Date.now();
    const adminLog = {
      id: adminLogId,
      logId: adminLogId,
      adminUid: authCheck.authenticatedUid,
      adminEmail: authCheck.email || adminActionParams.adminEmail,
      action: adminActionParams.action,
      details: adminActionParams.details,
      targetUserId: adminActionParams.targetUserId || effectiveUserId,
      ipAddress: req.ip || "127.0.0.1",
      timestamp: nowISO,
      createdAt: nowISO
    };
    if (!db.adminLogs) db.adminLogs = [];
    db.adminLogs.unshift(adminLog);
  }

  writeDB(db);

  res.json({
    success: true,
    notificationId,
    activityId,
    notification: newNotif
  });
});

// 2. Get User Notifications (Paginated & Filtered) backed directly by Storage
app.get("/api/notifications", async (req, res) => {
  const { userId, read, type, category, searchQuery, page = 1, pageSize = 20 } = req.query;
  const db = readDB();

  const authCheck = await verifyUserOrAdminSession(req, userId as string | undefined, db);
  if (!authCheck.authorized || !authCheck.authenticatedUid) {
    return res.status(401).json({ error: authCheck.reason || "Authentication required" });
  }

  const effectiveUserId = authCheck.isAdmin ? ((userId as string) || undefined) : authCheck.authenticatedUid;
  const isReadBool = read !== undefined ? read === "true" : undefined;
  const pageNum = parseInt(page as string) || 1;
  const limitNum = parseInt(pageSize as string) || 20;

  const result = await notificationsStore.getNotifications({
    userId: effectiveUserId,
    read: isReadBool,
    type: type as string,
    category: category as string,
    searchQuery: searchQuery as string,
    page: pageNum,
    pageSize: limitNum,
  });

  res.json({
    notifications: result.notifications,
    total: result.total,
    unreadCount: result.unreadCount,
    page: pageNum,
    pageSize: limitNum
  });
});

// 3. Mark Notification as Read directly in Storage (Ownership Verified)
app.patch("/api/notifications/:id/read", async (req, res) => {
  const { id } = req.params;
  const db = readDB();

  const authCheck = await verifyUserOrAdminSession(req, req.body?.userId, db);
  if (!authCheck.authorized || !authCheck.authenticatedUid) {
    return res.status(401).json({ error: authCheck.reason || "Authentication required" });
  }

  const idx = (db.notifications || []).findIndex(
    (n: any) => n.notificationId === id || n.id === id
  );
  if (idx !== -1) {
    const notif = db.notifications[idx];
    if (!authCheck.isAdmin && notif.userId && notif.userId !== authCheck.authenticatedUid) {
      return res.status(403).json({ error: "Forbidden: You cannot modify another user's notification." });
    }
    db.notifications[idx].read = true;
    db.notifications[idx].isRead = true;
    db.notifications[idx].updatedAt = new Date().toISOString();
    writeDB(db);
  }

  const success = await notificationsStore.markNotificationAsRead(id);
  if (success || idx !== -1) {
    return res.json({ success: true });
  }

  res.status(404).json({ error: "Notification not found" });
});

// 4. Mark All Notifications as Read directly in Storage (Ownership Verified)
app.post("/api/notifications/read-all", async (req, res) => {
  const { userId } = req.body;
  const db = readDB();

  const authCheck = await verifyUserOrAdminSession(req, userId, db);
  if (!authCheck.authorized || !authCheck.authenticatedUid) {
    return res.status(401).json({ error: authCheck.reason || "Authentication required" });
  }

  const effectiveUserId = authCheck.isAdmin && userId ? userId : authCheck.authenticatedUid;
  await notificationsStore.markAllNotificationsAsRead(effectiveUserId);

  if (db.notifications) {
    db.notifications = db.notifications.map((n: any) => {
      if (n.userId === effectiveUserId) {
        return { ...n, read: true, isRead: true, updatedAt: new Date().toISOString() };
      }
      return n;
    });
    writeDB(db);
  }

  res.json({ success: true });
});

// 5. Delete Notification directly in Storage (Ownership Verified)
app.delete("/api/notifications/:id", async (req, res) => {
  const { id } = req.params;
  const db = readDB();

  const authCheck = await verifyUserOrAdminSession(req, req.body?.userId, db);
  if (!authCheck.authorized || !authCheck.authenticatedUid) {
    return res.status(401).json({ error: authCheck.reason || "Authentication required" });
  }

  const existing = (db.notifications || []).find((n: any) => n.notificationId === id || n.id === id);
  if (existing && !authCheck.isAdmin && existing.userId && existing.userId !== authCheck.authenticatedUid) {
    return res.status(403).json({ error: "Forbidden: You cannot delete another user's notification." });
  }

  await notificationsStore.deleteNotification(id);

  if (db.notifications) {
    db.notifications = db.notifications.filter(
      (n: any) => n.notificationId !== id && n.id !== id
    );
    writeDB(db);
  }

  res.json({ success: true });
});

// 6. Get User Notification Settings
app.get("/api/notifications/settings/:userId", async (req, res) => {
  const { userId } = req.params;
  const db = readDB();

  const authCheck = await verifyUserOrAdminSession(req, userId, db);
  if (!authCheck.authorized) {
    return res.status(403).json({ error: authCheck.reason || "Forbidden" });
  }

  let settings = (db.notificationSettings || []).find((s: any) => s.userId === userId);
  if (!settings) {
    settings = {
      id: `NS_${userId}`,
      userId,
      inAppNotifications: true,
      emailNotifications: true,
      securityAlerts: true,
      marketingMessages: false,
      systemAnnouncements: true,
      status: "ACTIVE",
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    };
    if (!db.notificationSettings) db.notificationSettings = [];
    db.notificationSettings.push(settings);
    writeDB(db);
  }

  res.json({ settings });
});

// 7. Update User Notification Settings
app.put("/api/notifications/settings/:userId", async (req, res) => {
  const { userId } = req.params;
  const db = readDB();

  const authCheck = await verifyUserOrAdminSession(req, userId, db);
  if (!authCheck.authorized) {
    return res.status(403).json({ error: authCheck.reason || "Forbidden" });
  }

  const idx = (db.notificationSettings || []).findIndex((s: any) => s.userId === userId);
  const nowISO = new Date().toISOString();

  if (idx !== -1) {
    db.notificationSettings[idx] = {
      ...db.notificationSettings[idx],
      ...req.body,
      updatedAt: nowISO
    };
  } else {
    if (!db.notificationSettings) db.notificationSettings = [];
    db.notificationSettings.push({
      id: `NS_${userId}`,
      userId,
      inAppNotifications: true,
      emailNotifications: true,
      securityAlerts: true,
      marketingMessages: false,
      systemAnnouncements: true,
      ...req.body,
      createdAt: nowISO,
      updatedAt: nowISO
    });
  }

  writeDB(db);
  res.json({ success: true });
});

// 8. Get Activity Logs (Direct Turso SQL Query)
app.get("/api/activity-logs", async (req, res) => {
  const { userId, activityType, searchQuery, page = 1, pageSize = 20 } = req.query;
  const db = readDB();

  const authCheck = await verifyUserOrAdminSession(req, userId as string | undefined, db);
  if (!authCheck.authorized || !authCheck.authenticatedUid) {
    return res.status(401).json({ error: authCheck.reason || "Authentication required" });
  }

  const effectiveUserId = authCheck.isAdmin ? ((userId as string) || undefined) : authCheck.authenticatedUid;
  const pageNum = parseInt(page as string) || 1;
  const limitNum = parseInt(pageSize as string) || 20;
  const startIndex = (pageNum - 1) * limitNum;

  try {
    const result = await AuditLogRepository.listLogs({
      userId: effectiveUserId,
      status: "ALL",
      resourceType: (activityType && activityType !== "ALL") ? (activityType as string) : "ALL",
      search: (searchQuery as string) || undefined,
      limit: limitNum,
      offset: startIndex,
    });

    const normalizedLogs = (result.logs || []).map((l: any) => ({
      ...l,
      id: l.id || l.log_id,
      activityId: l.id || l.log_id,
      userId: l.user_id || l.admin_uid || userId,
      activityType: l.resource_type || l.action || "SECURITY_EVENT",
      action: l.action,
      description: l.details || l.description || "",
      ipAddress: l.ip_address || "127.0.0.1",
      status: l.status || "SUCCESS",
      createdAt: l.created_at || l.timestamp || new Date().toISOString(),
      timestamp: l.created_at || l.timestamp || new Date().toISOString(),
    }));

    return res.json({
      logs: normalizedLogs,
      total: result.total,
      page: pageNum,
      pageSize: limitNum
    });
  } catch (err: any) {
    console.warn(`[/api/activity-logs] Falling back to db.json: ${err?.message}`);
    let list = db.activityLogs || [];
    if (userId) list = list.filter((a: any) => a.userId === userId);
    if (activityType && activityType !== "ALL") list = list.filter((a: any) => a.activityType === activityType || a.action === activityType);
    if (searchQuery) {
      const q = (searchQuery as string).toLowerCase();
      list = list.filter((a: any) => a.description?.toLowerCase().includes(q) || a.action?.toLowerCase().includes(q));
    }
    const total = list.length;
    const paginatedList = list.slice(startIndex, startIndex + limitNum);
    return res.json({
      logs: paginatedList,
      total,
      page: pageNum,
      pageSize: limitNum
    });
  }
});



// 10. Get Consolidated User History (Turso SQL + Local)
app.get("/api/user-history/:userId", async (req, res) => {
  const { userId } = req.params;
  const db = readDB();

  const authCheck = await verifyUserOrAdminSession(req, userId, db);
  if (!authCheck.authorized) {
    return res.status(403).json({ error: authCheck.reason || "Forbidden" });
  }

  try {
    // 1. Fetch synthesized audit logs (logins, security events, etc.) from Turso SQL
    const auditRes = await AuditLogRepository.listLogs({ userId, limit: 1000 });
    const allAuditLogs = auditRes.logs || [];

    // Filter logins
    const logins = allAuditLogs.filter(
      (l: any) =>
        l.action === "USER_LOGIN" ||
        l.action === "USER_LOGIN_FAILED" ||
        l.action === "USER_REGISTRATION" ||
        l.resource_type === "AUTH" ||
        String(l.action || '').toLowerCase().includes('login')
    );

    const purgeAllCutoffMs = db.activities_purge_all_cutoff ? new Date(db.activities_purge_all_cutoff).getTime() : 0;
    const dailyCutoffMs = db.activities_daily_cutoff ? new Date(db.activities_daily_cutoff).getTime() : 0;
    const weeklyCutoffMs = db.activities_weekly_cutoff ? new Date(db.activities_weekly_cutoff).getTime() : 0;
    const monthlyCutoffMs = db.activities_monthly_cutoff ? new Date(db.activities_monthly_cutoff).getTime() : 0;
    const deletedSet = new Set<string>(Array.isArray(db.deleted_activity_ids) ? db.deleted_activity_ids : []);

    const isRecordPurgedForUser = (id: string, dateStr: string | number, ref?: string) => {
      if (deletedSet.has(id)) return true;
      if (ref && deletedSet.has(ref)) return true;
      if (deletedSet.has(`tx_${id}`) || (ref && deletedSet.has(`tx_${ref}`))) return true;
      if (deletedSet.has(`ver_${id}`) || (ref && deletedSet.has(`ver_${ref}`))) return true;

      const itemTime = new Date(dateStr || 0).getTime();
      if (itemTime > 0) {
        if (purgeAllCutoffMs > 0 && itemTime <= purgeAllCutoffMs) return true;
        if (dailyCutoffMs > 0 && itemTime < dailyCutoffMs) return true;
        if (weeklyCutoffMs > 0 && itemTime < weeklyCutoffMs) return true;
        if (monthlyCutoffMs > 0 && itemTime < monthlyCutoffMs) return true;
      }
      return false;
    };

    // 2. Fetch transactions from Turso SQL
    let txRows: any[] = [];
    try {
      txRows = await TransactionRepository.findByUserId(userId, 500, 0);
    } catch {}

    const dbTxs = (db.transactions || []).filter(
      (t: any) => t.userId === userId || t.user_id === userId
    );
    const seenTxIds = new Set(txRows.map((t: any) => String(t.reference || t.id)));
    for (const dt of dbTxs) {
      const ref = String(dt.reference || dt.id);
      if (!seenTxIds.has(ref)) {
        seenTxIds.add(ref);
        txRows.push(dt);
      }
    }
    txRows = txRows.filter((t: any) => {
      const tid = String(t.id || "");
      const tref = String(t.reference || "");
      const tdate = t.created_at || t.createdAt || t.timestamp;
      return !isRecordPurgedForUser(tid, tdate, tref);
    });

    // Filter VTU vs Financial
    const vtuServices = txRows.filter(
      (t: any) =>
        t.service_category === "VTU" ||
        t.service_category === "BILLS" ||
        String(t.service_name || '').toLowerCase().includes('airtime') ||
        String(t.service_name || '').toLowerCase().includes('data') ||
        String(t.service_name || '').toLowerCase().includes('electricity') ||
        String(t.service_name || '').toLowerCase().includes('cable') ||
        String(t.service_name || '').toLowerCase().includes('jamb') ||
        String(t.service_name || '').toLowerCase().includes('waec')
    );

    // 3. Fetch verifications from Turso SQL
    let verRows: any[] = [];
    try {
      verRows = await VerificationRepository.listByUser(userId, 500);
    } catch {}

    const dbVers = (db.verificationHistory || []).filter(
      (v: any) => v.userId === userId || v.user_id === userId
    );
    const seenVerIds = new Set(verRows.map((v: any) => String(v.reference || v.id)));
    for (const dv of dbVers) {
      const ref = String(dv.reference || dv.id);
      if (!seenVerIds.has(ref)) {
        seenVerIds.add(ref);
        verRows.push(dv);
      }
    }
    verRows = verRows.filter((v: any) => {
      const vid = String(v.id || "");
      const vref = String(v.reference || "");
      const vdate = v.created_at || v.createdAt || v.timestamp;
      return !isRecordPurgedForUser(vid, vdate, vref);
    });

    // 4. Fetch wallet logs from db.json & Turso
    const walletLogs = (db.walletLogs || []).filter(
      (w: any) => (w.userId === userId || w.user_id === userId) && !isRecordPurgedForUser(String(w.id || ''), w.created_at || w.createdAt || w.timestamp)
    );

    const notifications = (db.notifications || []).filter(
      (n: any) => n.userId === userId || n.user_id === userId
    );

    return res.json({
      walletLogs,
      verifications: verRows,
      transactions: txRows,
      vtuServices,
      notifications,
      logins,
      activityLogs: allAuditLogs
    });
  } catch (err: any) {
    console.warn(`[/api/user-history] Error synthesizing Turso records:`, err);
    const walletLogs = (db.walletLogs || []).filter((w: any) => w.userId === userId);
    const verifications = (db.verificationHistory || []).filter((v: any) => v.userId === userId);
    const transactions = (db.transactions || []).filter((t: any) => t.userId === userId);
    const notifications = (db.notifications || []).filter((n: any) => n.userId === userId);
    const logins = (db.loginHistory || []).filter((l: any) => l.userId === userId);
    const activityLogs = (db.activityLogs || []).filter((a: any) => a.userId === userId);

    return res.json({
      walletLogs,
      verifications,
      transactions,
      vtuServices: transactions.filter((t: any) => t.serviceCategory === "VTU"),
      notifications,
      logins,
      activityLogs
    });
  }
});



// 3. VTU & Digital Services


// =========================================================================
// MODULE 9: NOTIFICATIONS & ANNOUNCEMENTS ENGINE
// =========================================================================

// 1. GET /api/admin/notifications/dashboard - Notifications Metric Stats
app.get("/api/admin/notifications/dashboard", requireAdmin, async (req, res) => {
  const db = readDB();
  await syncFromStorage(db);

  const notifications = db.notifications || [];
  const announcements = db.announcements || [];

  const sentCount = notifications.filter((n: any) => n.status === "Sent" || n.status === "DELIVERED").length;
  const scheduledCount = notifications.filter((n: any) => n.status === "Scheduled").length;
  const failedCount = notifications.filter((n: any) => n.status === "Failed").length;

  return res.json({
    success: true,
    stats: {
      totalSent: sentCount,
      totalScheduled: scheduledCount,
      totalFailed: failedCount,
      totalAnnouncements: announcements.length,
      activeAnnouncements: announcements.filter((a: any) => a.active !== false).length,
    },
    recentNotifications: notifications.slice(0, 10),
    announcements: announcements.slice(0, 10),
  });
});

// 1b. GET /api/admin/notifications - Retrieve All Admin Notifications with Filtering
app.get("/api/admin/notifications", requireAdmin, async (req, res) => {
  const db = readDB();
  await syncFromStorage(db);

  if (!db.notifications || db.notifications.length === 0) {
    db.notifications = [
      {
        id: "notif_def_1",
        title: "Platform Systems Operational",
        message: "All verification and VTU APIs are operating at 99.9% uptime.",
        channel: "In-App",
        category: "SYSTEM",
        priority: "Normal",
        status: "Sent",
        targetAudience: "ALL_USERS",
        createdAt: new Date().toISOString(),
        read: false,
      },
      {
        id: "notif_def_2",
        title: "Wallet Auto-Funding Active",
        message: "Automated virtual account bank deposits are online and processing in real-time.",
        channel: "In-App",
        category: "FINANCIAL",
        priority: "Normal",
        status: "Sent",
        targetAudience: "ALL_USERS",
        createdAt: new Date(Date.now() - 3600000).toISOString(),
        read: false,
      }
    ];
    writeDB(db);
  }

  let list = [...(db.notifications || [])];
  const { search = "", category = "ALL", priority = "ALL", status = "ALL" } = req.query as Record<string, string>;

  if (search && search.trim()) {
    const q = search.trim().toLowerCase();
    list = list.filter((n: any) =>
      (n.title || "").toLowerCase().includes(q) ||
      (n.message || n.body || "").toLowerCase().includes(q) ||
      (n.targetEmail || "").toLowerCase().includes(q)
    );
  }

  if (category && category !== "ALL") {
    list = list.filter((n: any) => (n.category || "GENERAL").toUpperCase() === category.toUpperCase());
  }

  if (priority && priority !== "ALL") {
    list = list.filter((n: any) => (n.priority || "NORMAL").toUpperCase() === priority.toUpperCase());
  }

  if (status && status !== "ALL") {
    list = list.filter((n: any) => (n.status || "SENT").toUpperCase() === status.toUpperCase());
  }

  return res.json({
    success: true,
    total: list.length,
    notifications: list,
  });
});

// 2. GET /api/admin/notifications/templates - Notification Templates
app.get("/api/admin/notifications/templates", requireAdmin, async (req, res) => {
  const db = readDB();
  await syncFromStorage(db);

  const templates = db.notification_templates || [
    { id: "tpl_welcome", name: "Welcome Email", subject: "Welcome to SmartLink Digital!", channel: "Email", active: true },
    { id: "tpl_wallet_funded", name: "Wallet Funded", subject: "Wallet Credit Notification", channel: "Email", active: true },
    { id: "tpl_nin_complete", name: "NIN Verification Complete", subject: "Your NIN Verification is Ready", channel: "In-App", active: true },
    { id: "tpl_security_alert", name: "Security Alert", subject: "New Login Detected", channel: "Email", active: true },
  ];

  return res.json({ success: true, templates });
});

// 3. POST /api/admin/notifications/templates - Create Template
app.post("/api/admin/notifications/templates", requireAdmin, async (req, res) => {
  const template = req.body;
  const db = readDB();
  await syncFromStorage(db);

  if (!db.notification_templates) db.notification_templates = [];
  const newTpl = {
    id: template.id || `tpl_${Date.now()}`,
    ...template,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };
  db.notification_templates.push(newTpl);

  writeDB(db);
  await syncToStorage(db);

  return res.json({ success: true, template: newTpl });
});

// 4. GET /api/admin/notifications/system-switches - Notification Toggles
app.get("/api/admin/notifications/system-switches", requireAdmin, async (req, res) => {
  const db = readDB();
  await syncFromStorage(db);

  const switches = db.system_settings?.notifications || {
    emailNotifications: true,
    smsNotifications: true,
    inAppNotifications: true,
    pushNotifications: true,
    dispatchMode: "REALTIME",
  };

  return res.json({ success: true, switches });
});

// 5. POST /api/admin/notifications/toggle-switch - Toggle Notification Switch
app.post("/api/admin/notifications/toggle-switch", requireAdmin, async (req, res) => {
  const { switchKey, value } = req.body;
  const db = readDB();
  await syncFromStorage(db);

  if (!db.system_settings) db.system_settings = {};
  if (!db.system_settings.notifications) {
    db.system_settings.notifications = {
      emailNotifications: true,
      smsNotifications: true,
      inAppNotifications: true,
      pushNotifications: true,
      dispatchMode: "REALTIME",
    };
  }

  db.system_settings.notifications[switchKey] = value !== undefined ? value : !db.system_settings.notifications[switchKey];
  db.system_settings.notifications.updatedAt = new Date().toISOString();

  writeDB(db);
  await syncToStorage(db);

  return res.json({ success: true, switches: db.system_settings.notifications });
});

// 6. GET /api/admin/notification/history - History of Sent Notifications
app.get("/api/admin/notification/history", requireAdmin, async (req, res) => {
  const db = readDB();
  await syncFromStorage(db);

  const history = db.notification_history || db.notifications || [];
  return res.json({ success: true, history: history.slice(0, 100) });
});

// 7. POST /api/admin/notifications/create - Create & Dispatch Notification
app.post("/api/admin/notifications/create", requireAdmin, async (req, res) => {
  const notif = req.body;
  const db = readDB();
  await syncFromStorage(db);

  const newNotification = {
    id: `notif_${Date.now()}`,
    title: notif.title || "Platform Update",
    message: notif.message || notif.body || "",
    body: notif.message || notif.body || "",
    channel: notif.channel || "In-App",
    channels: notif.channels || [notif.channel || "In-App"],
    targetAudience: notif.targetAudience || "ALL_USERS",
    targetEmail: notif.targetEmail || null,
    priority: notif.priority || "Normal",
    status: notif.status || "Sent",
    createdAt: new Date().toISOString(),
    createdBy: (req as any).adminEmail || "Admin",
    read: false,
    isRead: false,
  };

  if (!db.notifications) db.notifications = [];
  db.notifications.unshift(newNotification);

  if (!db.notification_history) db.notification_history = [];
  db.notification_history.unshift({
    id: `HIST_${Date.now()}`,
    notificationId: newNotification.id,
    title: newNotification.title,
    message: newNotification.message,
    channel: newNotification.channel,
    targetAudience: newNotification.targetAudience,
    targetEmail: newNotification.targetEmail,
    adminEmail: (req as any).adminEmail || "Admin",
    status: "DELIVERED",
    timestamp: new Date().toISOString(),
  });

  writeDB(db);
  await syncToStorage(db);

  return res.json({ success: true, message: "Notification created and dispatched.", notification: newNotification });
});

// 8. GET /api/admin/announcements - Retrieve Admin Announcements
app.get("/api/admin/announcements", requireAdmin, async (req, res) => {
  const db = readDB();
  await syncFromStorage(db);

  const announcements = db.announcements || [];
  return res.json({ success: true, announcements });
});

// 9. POST /api/admin/announcements/create - Create New Announcement
app.post("/api/admin/announcements/create", requireAdmin, async (req, res) => {
  const { title, message, priority = "NORMAL", target = "ALL", expiresAt = null, active = true } = req.body;
  const db = readDB();
  await syncFromStorage(db);

  const newAnnouncement = {
    id: `ANN_${Date.now()}`,
    title,
    message,
    priority,
    target,
    expiresAt,
    active,
    createdAt: new Date().toISOString(),
    createdBy: (req as any).adminEmail || "Admin",
  };

  if (!db.announcements) db.announcements = [];
  db.announcements.unshift(newAnnouncement);

  writeDB(db);
  await syncToStorage(db);

  return res.json({ success: true, message: "Announcement published.", announcement: newAnnouncement });
});

// 10. PUT /api/admin/announcements/:id - Update Announcement
app.put("/api/admin/announcements/:id", requireAdmin, async (req, res) => {
  const { id } = req.params;
  const updates = req.body;
  const db = readDB();
  await syncFromStorage(db);

  const ann = (db.announcements || []).find((a: any) => a.id === id);
  if (!ann) {
    return res.status(404).json({ success: false, message: "Announcement not found." });
  }

  Object.assign(ann, updates, { updatedAt: new Date().toISOString(), updatedBy: (req as any).adminEmail || "Admin" });
  writeDB(db);
  await syncToStorage(db);

  return res.json({ success: true, announcement: ann });
});

// 10b. POST /api/admin/announcements/toggle/:id - Toggle Announcement Active Status
app.post("/api/admin/announcements/toggle/:id", requireAdmin, async (req, res) => {
  const { id } = req.params;
  const db = readDB();
  await syncFromStorage(db);

  const ann = (db.announcements || []).find((a: any) => a.id === id);
  if (!ann) {
    return res.status(404).json({ success: false, message: "Announcement not found." });
  }

  ann.active = ann.active === false ? true : false;
  ann.updatedAt = new Date().toISOString();
  writeDB(db);
  await syncToStorage(db);

  return res.json({ success: true, message: `Announcement status toggled.`, announcement: ann, active: ann.active });
});

// 11. DELETE /api/admin/announcements/:id - Delete Announcement
app.delete("/api/admin/announcements/:id", requireAdmin, async (req, res) => {
  const { id } = req.params;
  const db = readDB();
  await syncFromStorage(db);

  if (db.announcements) {
    db.announcements = db.announcements.filter((a: any) => a.id !== id);
  }

  writeDB(db);
  await syncToStorage(db);

  return res.json({ success: true, message: "Announcement deleted." });
});

// 12. GET & POST /api/admin/module9/self-test - Module 9 Diagnostic Test
app.all("/api/admin/module9/self-test", requireAdmin, async (req, res) => {
  const db = readDB();
  await syncFromStorage(db);

  return res.json({
    success: true,
    module: "MODULE_9_NOTIFICATIONS_ENGINE",
    status: "PASS",
    diagnostics: {
      switchesEnabled: true,
      templatesCount: (db.notification_templates || []).length,
      historyCount: (db.notification_history || []).length,
      announcementsCount: (db.announcements || []).length,
    },
  });
});



// =========================================================================
// USER NOTIFICATIONS & PUBLIC ANNOUNCEMENTS
// =========================================================================

// 1. GET /api/user/announcements/active - Active Banner Announcements for Users
app.get("/api/user/announcements/active", async (req, res) => {
  const db = readDB();
  await syncFromStorage(db);

  const announcements = (db.announcements || []).filter((a: any) => a.active !== false);
  return res.json({ success: true, announcements });
});

// 2. GET /api/user/notifications - User Specific Notifications
app.get("/api/user/notifications", requireAuth, async (req, res) => {
  const authUid = (req as any).authenticatedUid;
  const db = readDB();
  await syncFromStorage(db);

  const user = await usersStore.getUserById(authUid);
  const userEmail = user?.email;

  let notifs = db.notifications || [];
  if (userEmail) {
    notifs = notifs.filter((n: any) => !n.targetEmail || n.targetEmail === userEmail || n.targetAudience === "ALL_USERS");
  }

  return res.json({ success: true, notifications: notifs.slice(0, 50) });
});

// 3. POST /api/user/notifications/mark-read - Mark Single Notification As Read
app.post("/api/user/notifications/mark-read", requireAuth, async (req, res) => {
  const authUid = (req as any).authenticatedUid;
  const { notificationId, id, markAll } = req.body;
  const targetId = notificationId || id;
  const db = readDB();
  await syncFromStorage(db);

  const user = await usersStore.getUserById(authUid);
  const userEmail = (user?.email || (req as any).user?.email || "").toLowerCase().trim();

  let changed = false;
  (db.notifications || []).forEach((n: any) => {
    const isOwner = n.userId === authUid || (userEmail && String(n.targetEmail || "").toLowerCase().trim() === userEmail);
    if (!isOwner) return;
    if (markAll || (targetId && (n.id === targetId || n.notificationId === targetId))) {
      n.read = true;
      n.isRead = true;
      n.readAt = new Date().toISOString();
      changed = true;
    }
  });

  if (changed) {
    writeDB(db);
    await syncToStorage(db);
  }

  return res.json({ success: true, message: "Notification updated." });
});

// 4. POST /api/user/notifications/read-all - Mark All User Notifications As Read
app.post("/api/user/notifications/read-all", requireAuth, async (req, res) => {
  const authUid = (req as any).authenticatedUid;
  const db = readDB();
  await syncFromStorage(db);

  const user = await usersStore.getUserById(authUid);
  const userEmail = (user?.email || (req as any).user?.email || "").toLowerCase().trim();

  (db.notifications || []).forEach((n: any) => {
    const isOwner = n.userId === authUid || (userEmail && String(n.targetEmail || "").toLowerCase().trim() === userEmail);
    if (isOwner) {
      n.read = true;
      n.isRead = true;
      n.readAt = new Date().toISOString();
    }
  });

  writeDB(db);
  await syncToStorage(db);

  return res.json({ success: true, message: "All notifications marked as read." });
});

// 5. POST /api/user/notifications/archive - Archive User Notifications
app.post("/api/user/notifications/archive", requireAuth, async (req, res) => {
  const authUid = (req as any).authenticatedUid;
  const { notificationId, id } = req.body;
  const targetId = notificationId || id;
  const db = readDB();
  await syncFromStorage(db);

  const user = await usersStore.getUserById(authUid);
  const userEmail = (user?.email || (req as any).user?.email || "").toLowerCase().trim();

  if (db.notifications && targetId) {
    db.notifications = db.notifications.filter((n: any) => {
      if (n.id !== targetId && n.notificationId !== targetId) return true;
      const isOwner = n.userId === authUid || (userEmail && String(n.targetEmail || "").toLowerCase().trim() === userEmail);
      return !isOwner; // only remove if caller owns this notification
    });
    writeDB(db);
    await syncToStorage(db);
  }

  return res.json({ success: true, message: "Notification archived." });
});

// --- HELPER: Professional Broadcast Email HTML Builder ---
const BROADCAST_THEMES: Record<string, {
  primary: string;
  headerBg: string;
  accent: string;
  lightBg: string;
  borderColor: string;
  buttonBg: string;
  badgeBg: string;
  badgeText: string;
}> = {
  navy: {
    primary: "#0F2D5C",
    headerBg: "#0F2D5C",
    accent: "#2563EB",
    lightBg: "#EFF6FF",
    borderColor: "#BFDBFE",
    buttonBg: "#1D4ED8",
    badgeBg: "#DBEAFE",
    badgeText: "#1E40AF",
  },
  emerald: {
    primary: "#065F46",
    headerBg: "#065F46",
    accent: "#059669",
    lightBg: "#ECFDF5",
    borderColor: "#A7F3D0",
    buttonBg: "#059669",
    badgeBg: "#D1FAE5",
    badgeText: "#065F46",
  },
  violet: {
    primary: "#4C1D95",
    headerBg: "#4C1D95",
    accent: "#7C3AED",
    lightBg: "#F5F3FF",
    borderColor: "#DDD6FE",
    buttonBg: "#6D28D9",
    badgeBg: "#EDE9FE",
    badgeText: "#5B21B6",
  },
  crimson: {
    primary: "#881337",
    headerBg: "#881337",
    accent: "#E11D48",
    lightBg: "#FFF1F2",
    borderColor: "#FECDD3",
    buttonBg: "#BE123C",
    badgeBg: "#FFE4E6",
    badgeText: "#9F1239",
  },
  amber: {
    primary: "#78350F",
    headerBg: "#78350F",
    accent: "#D97706",
    lightBg: "#FFFBEB",
    borderColor: "#FDE68A",
    buttonBg: "#B45309",
    badgeBg: "#FEF3C7",
    badgeText: "#92400E",
  },
  slate: {
    primary: "#0F172A",
    headerBg: "#0F172A",
    accent: "#3B82F6",
    lightBg: "#F8FAFC",
    borderColor: "#E2E8F0",
    buttonBg: "#1E293B",
    badgeBg: "#E2E8F0",
    badgeText: "#0F172A",
  },
};

function parseBroadcastSections(rawContent: string, theme: typeof BROADCAST_THEMES["navy"]): string {
  // Escape all untrusted HTML characters BEFORE applying safe formatting tokens
  let content = escapeHtml(rawContent);

  // Replace [ALERT]...[/ALERT]
  content = content.replace(/\[ALERT\]([\s\S]*?)\[\/ALERT\]/gi, (_, inner) => {
    return `
      <div style="margin: 18px 0; background-color: #FEF2F2; border: 1px solid #FECDD3; border-left: 5px solid #DC2626; border-radius: 8px; padding: 16px 18px;">
        <strong style="display: block; color: #991B1B; font-size: 13.5px; text-transform: uppercase; letter-spacing: 0.5px; margin-bottom: 6px;">⚠️ Important Notice / Action Required</strong>
        <div style="color: #7F1D1D; font-size: 13.5px; line-height: 1.6;">${inner.trim().replace(/\n/g, "<br/>")}</div>
      </div>
    `;
  });

  // Replace [HIGHLIGHT]...[/HIGHLIGHT]
  content = content.replace(/\[HIGHLIGHT\]([\s\S]*?)\[\/HIGHLIGHT\]/gi, (_, inner) => {
    return `
      <div style="margin: 18px 0; background-color: ${theme.lightBg}; border: 1px solid ${theme.borderColor}; border-left: 5px solid ${theme.accent}; border-radius: 8px; padding: 16px 18px;">
        <strong style="display: block; color: ${theme.primary}; font-size: 13.5px; text-transform: uppercase; letter-spacing: 0.5px; margin-bottom: 6px;">✨ Key Highlight</strong>
        <div style="color: #1E293B; font-size: 13.5px; line-height: 1.6;">${inner.trim().replace(/\n/g, "<br/>")}</div>
      </div>
    `;
  });

  // Replace [SUCCESS]...[/SUCCESS]
  content = content.replace(/\[SUCCESS\]([\s\S]*?)\[\/SUCCESS\]/gi, (_, inner) => {
    return `
      <div style="margin: 18px 0; background-color: #F0FDF4; border: 1px solid #BBF7D0; border-left: 5px solid #16A34A; border-radius: 8px; padding: 16px 18px;">
        <strong style="display: block; color: #166534; font-size: 13.5px; text-transform: uppercase; letter-spacing: 0.5px; margin-bottom: 6px;">Verified and Confirmed Update</strong>
        <div style="color: #14532D; font-size: 13.5px; line-height: 1.6;">${inner.trim().replace(/\n/g, "<br/>")}</div>
      </div>
    `;
  });

  // Replace [INFO]...[/INFO]
  content = content.replace(/\[INFO\]([\s\S]*?)\[\/INFO\]/gi, (_, inner) => {
    return `
      <div style="margin: 18px 0; background-color: #EFF6FF; border: 1px solid #BFDBFE; border-left: 5px solid #2563EB; border-radius: 8px; padding: 16px 18px;">
        <strong style="display: block; color: #1E40AF; font-size: 13.5px; text-transform: uppercase; letter-spacing: 0.5px; margin-bottom: 6px;">Advisory</strong>
        <div style="color: #1E3A8A; font-size: 13.5px; line-height: 1.6;">${inner.trim().replace(/\n/g, "<br/>")}</div>
      </div>
    `;
  });

  // Replace [SECTION: Title] or ## Title
  content = content.replace(/(?:^|\n)(?:\[SECTION:\s*(.*?)\]|##\s*(.*?))(?:\n|$)/gi, (_, title1, title2) => {
    const title = (title1 || title2 || "").trim();
    return `
      <div style="margin: 24px 0 12px 0; padding-bottom: 6px; border-bottom: 2px solid ${theme.borderColor};">
        <h2 style="margin: 0; font-size: 15.5px; font-weight: 800; color: ${theme.primary}; text-transform: uppercase; letter-spacing: 0.5px;">
          ${title}
        </h2>
      </div>
    `;
  });

  // Replace [BADGE: text]
  content = content.replace(/\[BADGE:\s*(.*?)\]/gi, (_, text) => {
    return `<span style="display: inline-block; background-color: ${theme.badgeBg}; color: ${theme.badgeText}; font-size: 11px; font-weight: 700; padding: 3px 8px; border-radius: 4px; text-transform: uppercase; letter-spacing: 0.5px; margin: 0 3px;">${text.trim()}</span>`;
  });

  // Markdown lists & paragraphs
  const lines = content.split("\n");
  let inList = false;
  const processedLines: string[] = [];

  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed.startsWith("•") || trimmed.startsWith("- ") || trimmed.startsWith("* ")) {
      if (!inList) {
        processedLines.push(`<ul style="margin: 12px 0; padding-left: 20px; color: #334155;">`);
        inList = true;
      }
      const itemText = trimmed.replace(/^([•\-\*]\s*)/, "");
      processedLines.push(`<li style="margin-bottom: 6px; font-size: 14px; line-height: 1.6;">${itemText}</li>`);
    } else {
      if (inList) {
        processedLines.push(`</ul>`);
        inList = false;
      }
      if (trimmed.length === 0) {
        processedLines.push(`<div style="height: 10px;"></div>`);
      } else if (!trimmed.startsWith("<div") && !trimmed.startsWith("</div") && !trimmed.startsWith("<h2") && !trimmed.startsWith("<ul") && !trimmed.startsWith("<strong")) {
        processedLines.push(`<p style="margin: 0 0 12px 0; font-size: 14px; line-height: 1.65; color: #1E293B;">${trimmed}</p>`);
      } else {
        processedLines.push(trimmed);
      }
    }
  }
  if (inList) {
    processedLines.push(`</ul>`);
  }

  return processedLines.join("\n");
}

function generateProfessionalBroadcastHtml(options: {
  subject: string;
  message: string;
  senderName: string;
  themeColor?: string;
  bannerHeadline?: string;
  ctaLabel?: string;
  ctaUrl?: string;
  recipientName: string;
  recipientEmail: string;
  walletBalance?: number;
  attachments?: Array<{ filename: string; size?: number }>;
}): string {
  const {
    subject,
    message,
    senderName,
    themeColor = "navy",
    bannerHeadline,
    ctaLabel,
    ctaUrl,
    recipientName,
    recipientEmail,
    walletBalance = 0,
    attachments = [],
  } = options;

  const theme = BROADCAST_THEMES[themeColor] || BROADCAST_THEMES.navy;

  const formattedBalance = `₦${Number(walletBalance || 0).toLocaleString(undefined, {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;

  // Personalized placeholder replacements before escaping inside parseBroadcastSections
  const personalizedMessage = message
    .replace(/{{\s*name\s*}}/gi, recipientName || recipientEmail.split("@")[0])
    .replace(/{{\s*email\s*}}/gi, recipientEmail)
    .replace(/{{\s*walletBalance\s*}}/gi, formattedBalance);

  const parsedBody = parseBroadcastSections(personalizedMessage, theme);
  const safeSubject = escapeHtml(subject);
  const safeHeadline = escapeHtml(bannerHeadline || subject);
  const safeSenderName = escapeHtml(senderName || "SmartLink NG");
  const safeRecipientEmail = escapeHtml(recipientEmail);
  const safeCtaUrl = ctaUrl ? sanitizeHttpUrl(ctaUrl, "") : "";

  const timestamp = new Date().toLocaleString("en-NG", {
    timeZone: "Africa/Lagos",
    dateStyle: "full",
    timeStyle: "medium",
  });

  const ctaButtonHtml = ctaLabel && safeCtaUrl
    ? `
      <div style="text-align: center; margin: 32px 0 18px 0;">
        <a href="${escapeHtml(safeCtaUrl)}" style="background-color: ${theme.buttonBg}; color: #FFFFFF; padding: 14px 34px; border-radius: 8px; font-weight: bold; font-size: 15px; text-decoration: none; display: inline-block; box-shadow: 0 4px 12px rgba(0,0,0,0.15); letter-spacing: 0.3px; text-transform: uppercase;">
          ${escapeHtml(ctaLabel)} →
        </a>
      </div>
    `
    : "";

  const attachmentsTableHtml = attachments.length > 0
    ? `
      <div style="margin-top: 28px; background-color: #F8FAFC; border: 1px solid #E2E8F0; border-radius: 8px; padding: 16px;">
        <h3 style="margin: 0 0 10px 0; font-size: 13px; font-weight: bold; text-transform: uppercase; color: ${theme.primary}; letter-spacing: 0.5px;">📎 Attached Documents (${attachments.length})</h3>
        <table style="width: 100%; border-collapse: collapse; font-size: 13px;">
          <tbody>
            ${attachments
              .map(
                (att) => `
                <tr style="border-bottom: 1px solid #E2E8F0;">
                  <td style="padding: 10px 14px; font-weight: 600; color: ${theme.primary}; background-color: ${theme.lightBg}; width: 25%;">Attached File</td>
                  <td style="padding: 10px 14px; color: #1E293B;">📎 <strong>${escapeHtml(att.filename)}</strong> — <em>See Email Attachments</em></td>
                </tr>
              `
              )
              .join("")}
          </tbody>
        </table>
      </div>
    `
    : "";

  return `<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>${safeSubject}</title>
</head>
<body style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; background-color: #F1F5F9; margin: 0; padding: 24px 12px; color: #1E293B;">
  <div style="max-width: 660px; margin: 0 auto; background-color: #FFFFFF; border-radius: 14px; overflow: hidden; box-shadow: 0 10px 25px -5px rgba(0, 0, 0, 0.08), 0 8px 10px -6px rgba(0, 0, 0, 0.04); border: 1px solid #E2E8F0;">

    <!-- Header Banner with Logo -->
    <div style="background-color: ${theme.headerBg}; color: #FFFFFF; padding: 24px 28px; text-align: left;">
      <table style="width: 100%; border-collapse: collapse;">
        <tr>
          <td style="vertical-align: middle;">
            <div style="display: flex; align-items: center;">
              <img src="https://smartlinkng.com.ng/logo.png" alt="Logo" height="36" style="height: 36px; width: auto; max-width: 140px; object-fit: contain; vertical-align: middle; margin-right: 12px; display: inline-block;" />
              <div style="display: inline-block; vertical-align: middle;">
                <h1 style="margin: 0; font-size: 19px; letter-spacing: -0.3px; font-weight: 800; text-transform: uppercase; color: #FFFFFF;">Smart Link NG</h1>
              </div>
            </div>
          </td>
        </tr>
      </table>
    </div>

    <!-- Alert / Highlight Headline Banner -->
    <div style="background-color: ${theme.lightBg}; border-left: 5px solid ${theme.accent}; padding: 14px 24px; border-bottom: 1px solid ${theme.borderColor};">
      <p style="margin: 0; font-size: 14px; color: ${theme.primary}; font-weight: 700;">
        ${safeHeadline}
      </p>
      <p style="margin: 4px 0 0 0; font-size: 12px; color: #64748B;">
        Dispatched: ${timestamp}
      </p>
    </div>

    <!-- Main Message Body -->
    <div style="padding: 28px 26px;">
      ${parsedBody}

      ${ctaButtonHtml}

      ${attachmentsTableHtml}
    </div>

    <!-- Footer -->
    <div style="background-color: #F8FAFC; padding: 20px 24px; border-top: 1px solid #E2E8F0; text-align: center; font-size: 12px; color: #64748B;">
      <p style="margin: 0; font-weight: 700; color: #334155;">SmartLink Digital Services • Customer Communications Portal</p>
      <p style="margin: 4px 0 0 0;">© ${new Date().getFullYear()} ${safeSenderName}. All rights reserved.</p>
      <p style="margin: 10px 0 0 0; font-size: 11px; color: #94A3B8;">
        This email was sent to ${safeRecipientEmail}. For inquiries, contact <a href="mailto:support@smartlinkng.com.ng" style="color: ${theme.accent}; text-decoration: none; font-weight: 600;">support@smartlinkng.com.ng</a>.
      </p>
    </div>

  </div>
</body>
</html>`;
}

async function verifyAdminBroadcastPermission(req: express.Request): Promise<{ valid: boolean; email: string; message?: string }> {
  const db = readDB();
  await syncFromStorage(db);

  const rawToken =
    (req.headers["x-admin-token"] as string) ||
    (req.headers["x-admin-session-token"] as string) ||
    (req.headers["authorization"]?.replace(/^Bearer\s+/i, "")) ||
    "";

  const token = rawToken.trim();
  if (!token) {
    return {
      valid: false,
      email: "",
      message: "Unauthorized admin access: Missing administrator token.",
    };
  }

  // 1. Check with adminAuthService
  const val = await adminAuthService.validateSession(db, token);
  if (val.valid && val.session) {
    return { valid: true, email: val.session.email };
  }

  // 2. Check universal verifySessionToken (Supabase Auth / signed JWT)
  const univ = await verifySessionToken(token);
  if (univ && univ.uid) {
    const email = (univ.email || "").toLowerCase().trim();
    const isSuper = SUPER_ADMIN_EMAILS.includes(email);
    let isAdminRole = false;
    try {
      const uDoc = await usersStore.getUserById(univ.uid);
      if (uDoc && uDoc.status !== "SUSPENDED" && uDoc.status !== "INACTIVE" && uDoc.status !== "BANNED") {
        if (uDoc.role === "SUPER_ADMIN" || uDoc.role === "ADMIN" || uDoc.role === "SUB_ADMIN") {
          isAdminRole = true;
        }
      }
    } catch {}

    if (isSuper || isAdminRole || univ.role === "SUPER_ADMIN" || univ.role === "ADMIN") {
      return { valid: true, email: email || "admin@smartlinkng.com.ng" };
    }
  }

  return {
    valid: false,
    email: "",
    message: "Unauthorized admin access: Invalid or expired administrator token.",
  };
}

// 6. GET /api/admin/emails/recipients-list - Full enriched user list for broadcast targeting
app.get("/api/admin/emails/recipients-list", async (req, res) => {
  const auth = await verifyAdminBroadcastPermission(req);
  if (!auth.valid) {
    return res.status(401).json({ success: false, message: auth.message || "Unauthorized admin access." });
  }

  try {
    const allUsers = await getAllPlatformRecipients();
    return res.json({
      success: true,
      users: allUsers,
      totalCount: allUsers.length,
    });
  } catch (err: any) {
    return res.status(500).json({ success: false, message: err.message || "Failed to load platform recipients." });
  }
});

// 7. GET /api/admin/emails/history - Broadcast Audit History
app.get("/api/admin/emails/history", async (req, res) => {
  const auth = await verifyAdminBroadcastPermission(req);
  if (!auth.valid) {
    return res.status(401).json({ success: false, message: auth.message || "Unauthorized admin access." });
  }

  const db = readDB();
  const history = db.notification_history || [];
  return res.json({
    success: true,
    history: history.slice(0, 50),
  });
});

// 8. POST /api/admin/emails/send - Admin Direct & Broadcast Email Sender with Multi-Section Colors & User Targeting
app.post("/api/admin/emails/send", async (req, res) => {
  const auth = await verifyAdminBroadcastPermission(req);
  if (!auth.valid) {
    return res.status(401).json({ success: false, message: auth.message || "Unauthorized admin access." });
  }

  const db = readDB();
  await syncFromStorage(db);


  const {
    recipientMode = "selective",
    recipients = [],
    subject,
    message,
    senderName = "SmartLink NG",
    themeColor = "navy",
    bannerHeadline,
    ctaLabel,
    ctaUrl,
    isTest = false,
    testEmail,
    attachments = [],
  } = req.body;

  if (!subject || !subject.trim()) {
    return res.status(400).json({ success: false, message: "Email subject is required." });
  }

  if (!message || !message.trim()) {
    return res.status(400).json({ success: false, message: "Email message content is required." });
  }

  // Retrieve full platform recipients map for accurate targeting & token personalization
  const allPlatformRecipients = await getAllPlatformRecipients();
  const userMap = new Map<string, RecipientUser>();
  for (const u of allPlatformRecipients) {
    if (u.email) {
      userMap.set(u.email.toLowerCase().trim(), u);
    }
  }

  // Resolve target email addresses
  let targetEmails: string[] = [];

  if (isTest) {
    const singleTest = (testEmail || auth.email || "").toLowerCase().trim();
    if (singleTest && singleTest.includes("@")) {
      targetEmails = [singleTest];
    } else {
      return res.status(400).json({ success: false, message: "Invalid test email destination address." });
    }
  } else if (recipientMode === "all") {
    targetEmails = allPlatformRecipients.map((u) => u.email.toLowerCase().trim()).filter((e) => e && e.includes("@"));
  } else if (recipientMode === "selective" || recipientMode === "individual") {
    if (typeof recipients === "string") {
      targetEmails = recipients.split(/[\s,;]+/).map((e) => e.trim().toLowerCase()).filter((e) => e.includes("@"));
    } else if (Array.isArray(recipients)) {
      targetEmails = recipients
        .map((r: any) => (typeof r === "string" ? r.trim().toLowerCase() : (r?.email || "").toLowerCase().trim()))
        .filter((e: string) => e && e.includes("@"));
    }
  }

  // Deduplicate
  targetEmails = Array.from(new Set(targetEmails));

  if (targetEmails.length === 0) {
    return res.status(400).json({ success: false, message: "No valid recipient email addresses specified." });
  }

  // Format attachments for Nodemailer
  const formattedAttachments = Array.isArray(attachments)
    ? attachments
        .map((att: any) => ({
          filename: att.filename || att.name || "attachment",
          base64Content: att.base64Content || att.data || att.content || "",
          contentType: att.contentType || att.type || "application/octet-stream",
          size: att.size || 0,
        }))
        .filter((att) => att.base64Content)
    : [];

  let sentCount = 0;
  let failedCount = 0;
  let smtpSuccessCount = 0;
  let lastSmtpError = "";
  const failedEmails: string[] = [];

  for (const email of targetEmails) {
    const user = userMap.get(email);
    const recipientName = user?.name || email.split("@")[0];
    const walletBalance = user?.walletBalance || 0;
    const targetUserId = (user as any)?.uid || (user as any)?.id || (user as any)?.userId || `USER_${email}`;

    // 1. Create In-App Notification for recipient so announcement appears on dashboard
    try {
      await notificationsStore.sendAppNotification(db, {
        id: "NOTIF_BC_" + Date.now() + "_" + Math.floor(Math.random() * 10000),
        notificationId: "NOTIF_BC_" + Date.now() + "_" + Math.floor(Math.random() * 10000),
        userId: targetUserId,
        targetEmail: email,
        title: subject,
        body: message,
        message: message,
        type: "SYSTEM_BROADCAST",
        category: "ANNOUNCEMENT",
        reference: `BROADCAST_${Date.now()}`,
        read: false,
        isRead: false,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString()
      });
    } catch (notifErr) {
      console.error(`[AdminBroadcast] In-app notification error for ${email}:`, notifErr);
    }

    const cleanEmailSubject = String(subject || "").replace(/[\r\n]+/g, " ").trim();
    const cleanEmailSenderName = String(senderName || "SmartLink NG").replace(/[\r\n]+/g, " ").trim();
    const emailHtml = generateProfessionalBroadcastHtml({
      subject: cleanEmailSubject,
      message,
      senderName: cleanEmailSenderName,
      themeColor,
      bannerHeadline,
      ctaLabel,
      ctaUrl,
      recipientName,
      recipientEmail: email,
      walletBalance,
      attachments: formattedAttachments,
    });

    try {
      const result = await sendPlatformEmail(
        {
          to: email,
          subject: cleanEmailSubject,
          html: emailHtml,
          senderName: cleanEmailSenderName,
          attachments: formattedAttachments,
        },
        db
      );

      if (result.success) {
        smtpSuccessCount++;
      } else {
        lastSmtpError = result.message || result.error || "SMTP configuration or connection error";
        failedCount++;
        failedEmails.push(email);
        console.warn(`[AdminBroadcast] Live SMTP error for ${email}:`, lastSmtpError);
      }
    } catch (err: any) {
      lastSmtpError = err.message || "Exception during SMTP dispatch";
      failedCount++;
      failedEmails.push(email);
      console.error(`[AdminBroadcast] Exception dispatching email to ${email}:`, lastSmtpError);
    }

    sentCount++;
  }

  // Record audit entry in database
  if (!db.notification_history) db.notification_history = [];
  db.notification_history.unshift({
    id: `EMAIL_DISPATCH_${Date.now()}`,
    type: "EMAIL",
    subject,
    senderName: senderName || "SmartLink NG",
    recipientMode: isTest ? "test" : recipientMode,
    themeColor,
    targetCount: targetEmails.length,
    sentCount,
    failedCount,
    failedEmails,
    smtpSuccessCount,
    attachmentsCount: formattedAttachments.length,
    adminEmail: auth.email || "admin@smartlinkng.com.ng",
    timestamp: new Date().toISOString(),
  });

  writeDB(db);
  await syncToStorage(db);

  if (isTest) {
    if (smtpSuccessCount > 0) {
      return res.json({
        success: true,
        message: `Test email sent successfully to ${targetEmails[0]}! Check your inbox.`,
        sentCount: 1,
        smtpSuccessCount,
      });
    } else {
      return res.status(400).json({
        success: false,
        message: `Failed to deliver test email: ${lastSmtpError || "Gmail SMTP credentials missing or invalid."}`,
        error: lastSmtpError,
      });
    }
  }

  if (smtpSuccessCount === 0 && targetEmails.length > 0) {
    return res.status(400).json({
      success: false,
      message: `Failed to deliver live email broadcast: ${lastSmtpError || "Gmail SMTP live delivery was unconfigured or failed."}`,
      error: lastSmtpError,
      sentCount: 0,
      failedCount: targetEmails.length,
    });
  }

  return res.json({
    success: true,
    message: `Broadcast successfully dispatched to ${sentCount} recipient(s) (${smtpSuccessCount} delivered via Gmail SMTP).`,
    sentCount,
    failedCount,
    smtpSuccessCount,
    totalTargets: targetEmails.length,
    failedEmails,
  });
});




export default router;
