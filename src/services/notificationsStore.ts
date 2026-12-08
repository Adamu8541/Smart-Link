import { NotificationRepository, SettingsRepository } from "../../server/turso/repositories/index";

export interface NotificationDoc {
  id: string;
  notificationId?: string;
  userId?: string;
  userEmail?: string;
  targetEmail?: string | null;
  targetAudience?: string;
  title: string;
  message?: string;
  body?: string;
  category?: string;
  type?: string;
  channel?: "In-App" | "Push" | "SMS" | "Email" | string;
  channels?: string[];
  priority?: "Normal" | "High" | "Critical" | string;
  status?: "Sent" | "Scheduled" | "Draft" | "Failed" | "Cancelled" | string;
  read?: boolean;
  isRead?: boolean;
  readAt?: string;
  sentAt?: string;
  scheduledFor?: string;
  scheduledSendTime?: string | null;
  expiryDate?: string | null;
  createdBy?: string;
  createdAt: string;
  updatedAt?: string;
  deliveredCount?: number;
  readCount?: number;
  failedCount?: number;
  reference?: string;
  amount?: number;
  service?: string;
  metadata?: Record<string, any>;
  [key: string]: any;
}

export interface NotificationHistoryDoc {
  id: string;
  notificationId?: string;
  title: string;
  category?: string;
  channel?: string;
  type?: string;
  sender?: string;
  audience?: string;
  deliveryChannels?: string[];
  deliveryStatus?: string;
  readCount?: number;
  failedCount?: number;
  recipientCount?: number;
  recipientsCount?: number;
  status?: string;
  sentDate?: string;
  sentAt?: string;
  sentBy?: string;
  [key: string]: any;
}

function mapTursoRowToNotificationDoc(row: any): NotificationDoc {
  let meta: Record<string, any> = {};
  if (row.metadata) {
    try {
      meta = typeof row.metadata === "string" ? JSON.parse(row.metadata) : row.metadata;
    } catch {
      meta = {};
    }
  }
  const isRead = Boolean(row.is_read) || row.status === "READ";
  const docId = String(row.id || row.notification_id);
  const rawStatus = meta?.originalStatus || (row.status === "UNREAD" || row.status === "READ" ? "Sent" : row.status) || "Sent";
  return {
    ...meta,
    id: docId,
    notificationId: String(row.notification_id || docId),
    userId: row.user_id || meta?.userId || undefined,
    userEmail: row.user_email || meta?.userEmail || undefined,
    targetEmail: row.target_email ?? meta?.targetEmail ?? null,
    title: String(row.title || "Notification"),
    message: String(row.message || row.body || ""),
    body: String(row.body || row.message || ""),
    category: row.category || meta?.category || "SYSTEM",
    type: row.type || meta?.type || "INFO",
    channel: row.channel || meta?.channel || "IN_APP",
    priority: row.priority || meta?.priority || "NORMAL",
    status: rawStatus,
    read: isRead,
    isRead,
    readAt: row.read_at || undefined,
    reference: row.reference || meta?.reference || undefined,
    metadata: meta,
    createdAt: String(row.created_at || new Date().toISOString()),
    updatedAt: String(row.updated_at || row.created_at || new Date().toISOString()),
  };
}

export async function getNotifications(filters?: {
  userId?: string;
  userEmail?: string;
  status?: string;
  category?: string;
  type?: string;
  read?: boolean;
  priority?: string;
  searchQuery?: string;
  limit?: number;
  page?: number;
  pageSize?: number;
}): Promise<{ notifications: NotificationDoc[]; total: number; unreadCount: number }> {
  try {
    const rawRows = filters?.userId
      ? await NotificationRepository.listForUser(filters.userId, { limit: 500 })
      : filters?.userEmail
        ? await NotificationRepository.listForUser(filters.userEmail, { limit: 500 })
        : await NotificationRepository.listAll(500);

    let list: NotificationDoc[] = (rawRows || []).map(mapTursoRowToNotificationDoc);

    if (filters?.category) {
      list = list.filter((n) => n.category === filters.category);
    }
    if (filters?.type) {
      list = list.filter((n) => n.type === filters.type);
    }
    if (filters?.status) {
      list = list.filter((n) => n.status === filters.status);
    }
    if (filters?.read !== undefined) {
      list = list.filter((n) => Boolean(n.read) === filters.read);
    }
    if (filters?.priority) {
      list = list.filter((n) => n.priority === filters.priority);
    }
    if (filters?.searchQuery) {
      const q = filters.searchQuery.toLowerCase();
      list = list.filter(
        (n) =>
          (n.title && n.title.toLowerCase().includes(q)) ||
          (n.message && n.message.toLowerCase().includes(q)) ||
          (n.body && n.body.toLowerCase().includes(q)) ||
          (n.reference && n.reference.toLowerCase().includes(q))
      );
    }

    list.sort((a, b) => ((b.createdAt || "") > (a.createdAt || "") ? 1 : -1));

    const unreadCount = list.filter((n) => !n.read).length;
    const total = list.length;

    if (filters?.page && filters?.pageSize) {
      const start = (filters.page - 1) * filters.pageSize;
      list = list.slice(start, start + filters.pageSize);
    } else if (filters?.limit) {
      list = list.slice(0, filters.limit);
    }

    return { notifications: list, total, unreadCount };
  } catch (err) {
    console.error("[notificationsStore] getNotifications error:", err);
    return { notifications: [], total: 0, unreadCount: 0 };
  }
}

export async function getAllNotifications(filters?: {
  category?: string;
  priority?: string;
  status?: string;
  search?: string;
  limit?: number;
}): Promise<NotificationDoc[]> {
  try {
    const res = await getNotifications({
      category: filters?.category !== "ALL" ? filters?.category : undefined,
      priority: filters?.priority !== "ALL" ? filters?.priority : undefined,
      status: filters?.status !== "ALL" ? filters?.status : undefined,
      searchQuery: filters?.search,
      limit: filters?.limit || 200,
    });
    return res.notifications;
  } catch (err) {
    console.error("[notificationsStore] getAllNotifications error:", err);
    return [];
  }
}

export async function getNotificationById(id: string): Promise<NotificationDoc | null> {
  if (!id) return null;
  try {
    const row = await NotificationRepository.findById(id);
    if (row) return mapTursoRowToNotificationDoc(row);
  } catch (err) {
    console.error("[notificationsStore] getNotificationById error:", err);
  }
  return null;
}

export async function createNotification(notif: Partial<NotificationDoc>): Promise<NotificationDoc> {
  const docId = notif.id || notif.notificationId || `NTF_${Date.now()}_${Math.floor(100 + Math.random() * 900)}`;
  const now = new Date().toISOString();
  const isRead = notif.read !== undefined ? Boolean(notif.read) : Boolean(notif.isRead);
  const metadataPayload = {
    ...(notif.metadata || {}),
    targetAudience: notif.targetAudience,
    channels: notif.channels,
    scheduledFor: notif.scheduledFor,
    sentAt: notif.sentAt,
    createdBy: notif.createdBy,
    amount: notif.amount,
    service: notif.service,
    originalStatus: notif.status || "Sent",
  };

  try {
    const row = await NotificationRepository.create({
      id: docId,
      user_id: notif.userId || null,
      user_email: notif.userEmail || null,
      target_email: notif.targetEmail || null,
      title: notif.title || "Notification",
      message: notif.message || notif.body || "",
      body: notif.body || notif.message || "",
      category: notif.category || "SYSTEM",
      type: notif.type || "INFO",
      channel: notif.channel || "IN_APP",
      priority: notif.priority || "NORMAL",
      status: isRead ? "READ" : "UNREAD",
      is_read: isRead ? 1 : 0,
      read_at: notif.readAt || null,
      reference: notif.reference || null,
      metadata: metadataPayload,
    });
    if (row) return mapTursoRowToNotificationDoc(row);
  } catch (err) {
    console.error("[notificationsStore] createNotification Turso error:", err);
  }

  return {
    ...notif,
    id: docId,
    notificationId: notif.notificationId || docId,
    title: notif.title || "Notification",
    message: notif.message || notif.body || "",
    body: notif.body || notif.message || "",
    read: isRead,
    isRead,
    status: notif.status || "Sent",
    createdAt: notif.createdAt || now,
    updatedAt: now,
  };
}

export async function updateNotification(id: string, updates: Partial<NotificationDoc>): Promise<NotificationDoc | null> {
  try {
    const sqlUpdates: Record<string, any> = {};
    if (updates.title !== undefined) sqlUpdates.title = updates.title;
    if (updates.message !== undefined) sqlUpdates.message = updates.message;
    if (updates.body !== undefined) sqlUpdates.body = updates.body;
    if (updates.category !== undefined) sqlUpdates.category = updates.category;
    if (updates.type !== undefined) sqlUpdates.type = updates.type;
    if (updates.read !== undefined || updates.isRead !== undefined) {
      const nextRead = updates.isRead !== undefined ? Boolean(updates.isRead) : Boolean(updates.read);
      sqlUpdates.is_read = nextRead ? 1 : 0;
      sqlUpdates.status = nextRead ? "READ" : "UNREAD";
    }
    if (updates.readAt !== undefined) sqlUpdates.read_at = updates.readAt;
    const row = await NotificationRepository.update(id, sqlUpdates);
    return row ? mapTursoRowToNotificationDoc(row) : null;
  } catch (err) {
    console.error("[notificationsStore] updateNotification error:", err);
    return null;
  }
}

export async function deleteNotification(id: string): Promise<boolean> {
  try {
    return await NotificationRepository.deleteById(id);
  } catch (err) {
    console.error("[notificationsStore] deleteNotification error:", err);
    return false;
  }
}

export async function markNotificationAsRead(id: string, _userId?: string): Promise<boolean> {
  const existing = await getNotificationById(id);
  if (!existing) return false;
  return (await updateNotification(existing.id, { read: true, isRead: true, readAt: new Date().toISOString() })) !== null;
}

export async function markAllNotificationsAsRead(userId: string): Promise<boolean> {
  try {
    await NotificationRepository.markAllRead(userId);
    return true;
  } catch (err) {
    console.error("[notificationsStore] markAllNotificationsAsRead error:", err);
    return false;
  }
}

export async function getNotificationHistory(limit: number = 50): Promise<NotificationHistoryDoc[]> {
  try {
    const row = await SettingsRepository.get("notification_history");
    let list: NotificationHistoryDoc[] = [];
    if (row?.value) {
      list = typeof row.value === "string" ? JSON.parse(row.value) : row.value;
    }
    if (!Array.isArray(list)) list = [];
    list.sort((a, b) => ((b.sentDate || b.sentAt || "") > (a.sentDate || a.sentAt || "") ? 1 : -1));
    return list.slice(0, limit);
  } catch (err) {
    console.error("[notificationsStore] getNotificationHistory error:", err);
    return [];
  }
}

export async function addNotificationHistory(record: NotificationHistoryDoc): Promise<NotificationHistoryDoc> {
  const docId = record.id || `HIST_${Date.now()}`;
  const clean: NotificationHistoryDoc = {
    ...record,
    id: docId,
    sentAt: record.sentAt || record.sentDate || new Date().toISOString(),
  };
  try {
    const existing = await getNotificationHistory(500);
    existing.unshift(clean);
    await SettingsRepository.set(
      "set_notification_history",
      "notification_history",
      "SYSTEM",
      existing.slice(0, 500),
      false,
      "Notification broadcast history"
    );
  } catch (err) {
    console.error("[notificationsStore] addNotificationHistory error:", err);
  }
  return clean;
}

export async function seedNotificationsIfEmpty(
  initialNotifs?: NotificationDoc[],
  initialHistory?: NotificationHistoryDoc[]
): Promise<void> {
  try {
    const existing = await NotificationRepository.listAll(1);
    if (existing.length === 0) {
      if (initialNotifs && initialNotifs.length > 0) {
        for (const n of initialNotifs) await createNotification(n);
      }
      if (initialHistory && initialHistory.length > 0) {
        for (const h of initialHistory) await addNotificationHistory(h);
      }
    }
  } catch (err) {
    console.error("[notificationsStore] seedNotificationsIfEmpty error:", err);
  }
}

export async function getUserNotifications(userEmail: string): Promise<NotificationDoc[]> {
  try {
    const list = await getAllNotifications({ limit: 100 });
    return list.filter(
      (n) =>
        n.status === "Sent" &&
        (!n.targetEmail || n.targetEmail === userEmail || n.userEmail === userEmail)
    );
  } catch (err) {
    console.error("[notificationsStore] getUserNotifications error:", err);
    return [];
  }
}

export async function markAsRead(id: string): Promise<boolean> {
  return markNotificationAsRead(id);
}

export async function markAllAsRead(userEmail: string): Promise<boolean> {
  return markAllNotificationsAsRead(userEmail);
}

export async function sendAppNotification(_db: any, notif: Partial<NotificationDoc>): Promise<NotificationDoc> {
  return await createNotification(notif);
}

export const notificationsStore = {
  getNotifications,
  getAllNotifications,
  getNotificationById,
  getUserNotifications,
  createNotification,
  sendAppNotification,
  updateNotification,
  deleteNotification,
  markNotificationAsRead,
  markAllNotificationsAsRead,
  markAsRead,
  markAllAsRead,
  getNotificationHistory,
  addNotificationHistory,
  seedNotificationsIfEmpty,
};

export default notificationsStore;
