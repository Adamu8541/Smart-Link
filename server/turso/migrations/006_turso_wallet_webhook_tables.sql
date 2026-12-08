-- ============================================================================
-- SMART LINK NG — Migration 006: Complete Turso-Only Wallet, Webhook & Audit Tables
-- Eliminates remaining ephemeral db.json dependencies for notifications,
-- wallet admin actions, webhook configs/logs, transaction notes, and reports.
-- ============================================================================

CREATE TABLE IF NOT EXISTS notifications (
    id TEXT PRIMARY KEY,
    notification_id TEXT NOT NULL UNIQUE,
    user_id TEXT,
    user_email TEXT,
    target_email TEXT,
    title TEXT NOT NULL,
    message TEXT NOT NULL,
    body TEXT,
    category TEXT NOT NULL DEFAULT 'SYSTEM',
    type TEXT NOT NULL DEFAULT 'INFO',
    channel TEXT NOT NULL DEFAULT 'IN_APP',
    priority TEXT NOT NULL DEFAULT 'NORMAL',
    status TEXT NOT NULL DEFAULT 'UNREAD',
    is_read INTEGER NOT NULL DEFAULT 0,
    read_at TEXT,
    reference TEXT,
    metadata TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_notifications_user_id ON notifications(user_id);
CREATE INDEX IF NOT EXISTS idx_notifications_user_email ON notifications(user_email);
CREATE INDEX IF NOT EXISTS idx_notifications_is_read ON notifications(is_read);
CREATE INDEX IF NOT EXISTS idx_notifications_created_at ON notifications(created_at);

CREATE TABLE IF NOT EXISTS wallet_admin_actions (
    id TEXT PRIMARY KEY,
    action_type TEXT NOT NULL,
    user_id TEXT NOT NULL,
    admin_uid TEXT,
    admin_email TEXT,
    amount REAL NOT NULL DEFAULT 0.0,
    previous_balance REAL NOT NULL DEFAULT 0.0,
    new_balance REAL NOT NULL DEFAULT 0.0,
    previous_status TEXT,
    new_status TEXT,
    reason TEXT,
    reference TEXT,
    metadata TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_wallet_admin_actions_user_id ON wallet_admin_actions(user_id);
CREATE INDEX IF NOT EXISTS idx_wallet_admin_actions_type ON wallet_admin_actions(action_type);
CREATE INDEX IF NOT EXISTS idx_wallet_admin_actions_created_at ON wallet_admin_actions(created_at);

CREATE TABLE IF NOT EXISTS webhook_configs (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    provider TEXT NOT NULL,
    event_type TEXT NOT NULL DEFAULT '*',
    url TEXT NOT NULL,
    secret_token TEXT NOT NULL DEFAULT '',
    signature_header TEXT NOT NULL DEFAULT 'X-Signature',
    http_method TEXT NOT NULL DEFAULT 'POST',
    retry_count INTEGER NOT NULL DEFAULT 3,
    retry_interval INTEGER NOT NULL DEFAULT 60,
    status TEXT NOT NULL DEFAULT 'ACTIVE',
    notes TEXT,
    last_tested_at TEXT,
    last_result TEXT,
    last_status_code INTEGER,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_webhook_configs_provider ON webhook_configs(provider);
CREATE INDEX IF NOT EXISTS idx_webhook_configs_status ON webhook_configs(status);

CREATE TABLE IF NOT EXISTS webhook_delivery_logs (
    id TEXT PRIMARY KEY,
    webhook_id TEXT,
    webhook_name TEXT,
    provider TEXT,
    event_type TEXT,
    url TEXT,
    result_status TEXT NOT NULL,
    status_code INTEGER,
    response_time_ms INTEGER,
    response_body TEXT,
    tested_by TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_webhook_delivery_logs_webhook_id ON webhook_delivery_logs(webhook_id);
CREATE INDEX IF NOT EXISTS idx_webhook_delivery_logs_created_at ON webhook_delivery_logs(created_at);

CREATE TABLE IF NOT EXISTS transaction_notes (
    id TEXT PRIMARY KEY,
    transaction_id TEXT NOT NULL,
    admin_uid TEXT,
    admin_email TEXT,
    admin_name TEXT,
    note TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_tx_notes_tx_id ON transaction_notes(transaction_id);

CREATE TABLE IF NOT EXISTS reconciliation_reports (
    id TEXT PRIMARY KEY,
    status TEXT NOT NULL DEFAULT 'COMPLETED',
    matched_count INTEGER NOT NULL DEFAULT 0,
    discrepancy_count INTEGER NOT NULL DEFAULT 0,
    total_processed INTEGER NOT NULL DEFAULT 0,
    details TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_rec_reports_created_at ON reconciliation_reports(created_at);
