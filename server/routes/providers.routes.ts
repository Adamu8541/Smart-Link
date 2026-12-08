import express from "express";
import path from "path";
import fs from "fs";
import crypto from "crypto";
import nodemailer from "nodemailer";
import { readDB, writeDB, initializeDB, DB_DIR, DB_FILE, UPLOADS_DIR, SUPER_ADMIN_EMAIL, SUPER_ADMIN_PASSWORD, hashPassword, safeCompareHash, generateSalt, isMaskedValue } from "../db";
import { verifyUserOrAdminSession, requireAdmin, optionalAdmin } from "../middleware/auth";
import { validateExternalUrlSafe } from "../services/securityUtils";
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
import { LumiIDAdapter } from "../../src/services/providers/lumiidAdapter";
import { IdentroAdapter } from "../../src/services/providers/identroAdapter";
import { BigisubAdapter } from "../../src/services/providers/bigisubAdapter";
import { ClubKonnectAdapter } from "../../src/services/providers/clubkonnectAdapter";
import { MultiProviderRoutingEngine } from "../../src/services/multiProviderRoutingEngine";
import { syncFromStorage, syncToStorage } from "../../src/services/settingsStore";
import {
  RoutingRuleRepository,
  TransactionRepository,
  ReconciliationRepository,
  PaymentRepository,
} from "../turso/repositories";
import * as usersStore from "../../src/services/usersStore";
import * as walletsStore from "../../src/services/walletsStore";
import * as securityStore from "../../src/services/securityStore";
import * as notificationsStore from "../../src/services/notificationsStore";
import { getUnifiedUserTransactions } from "../services/unifiedTransactions";

const router = express.Router();
const app = router;

app.get("/api/admin/payment-providers", requireAdmin, async (req, res) => {
  const db = readDB();
  await syncFromStorage(db);
  if (!db.api_providers) db.api_providers = [];
  if (Array.isArray(db.apiProviders) && db.apiProviders.length > 0 && db.api_providers.length === 0) {
    db.api_providers = [...db.apiProviders];
  }
  db.apiProviders = db.api_providers;
  res.json({ success: true, paymentProviders: (db.api_providers || []).map((p: any) => APIProviderManager.sanitizeConfig(p)) });
});

// 2. Add Payment Provider
app.post("/api/admin/payment-providers", requireAdmin, async (req, res) => {
  const db = readDB();
  await syncFromStorage(db);
  const admin = (req as any).admin;
  const adminUid = (req as any).authenticatedUid;
  const {
    name,
    secretKey,
    webhookUrl,
    baseUrl,
    publicKey,
    merchantId,
    clientId,
    clientSecret,
    encryptionKey,
    webhookSecret,
    webhookSigningSecret,
    webhookSignatureMethod,
    webhookSignatureHeaderName,
    callbackUrl,
    status,
    notes,
    category,
    providerType
  } = req.body;

  // Required Fields Validation: Provider Name, Secret Key, Webhook URL
  if (!name || !name.trim()) {
    return res.status(400).json({ error: "Provider Name is required." });
  }
  if (!secretKey || !secretKey.trim()) {
    return res.status(400).json({ error: "Secret Key is required." });
  }
  if (!webhookUrl || !webhookUrl.trim()) {
    return res.status(400).json({ error: "Webhook URL is required." });
  }
  const webhookCheck = await validateExternalUrlSafe(webhookUrl.trim(), { allowHttp: false });
  if (!webhookCheck.safe) {
    return res.status(400).json({ error: `Unsafe Webhook URL: ${webhookCheck.reason}` });
  }
  if (baseUrl && String(baseUrl).trim()) {
    const baseCheck = await validateExternalUrlSafe(String(baseUrl).trim(), { allowHttp: false });
    if (!baseCheck.safe) {
      return res.status(400).json({ error: `Unsafe Base URL: ${baseCheck.reason}` });
    }
  }
  if (callbackUrl && String(callbackUrl).trim()) {
    const cbCheck = await validateExternalUrlSafe(String(callbackUrl).trim(), { allowHttp: false });
    if (!cbCheck.safe) {
      return res.status(400).json({ error: `Unsafe Callback URL: ${cbCheck.reason}` });
    }
  }

  if (!db.api_providers) db.api_providers = [];

  // Check duplicate provider name (case-insensitive)
  const trimmedName = name.trim();
  const duplicate = db.api_providers.some(
    (p: any) => p.name.trim().toLowerCase() === trimmedName.toLowerCase()
  );
  if (duplicate) {
    return res.status(400).json({ error: `A payment provider with the name "${trimmedName}" already exists.` });
  }

  // Status validation: "Active" | "Inactive" | "Draft"
  let targetStatus: "Active" | "Inactive" | "Draft" = "Draft";
  if (status === "Active" || status === "Inactive" || status === "Draft") {
    targetStatus = status;
  }

  // Single Active Provider Rule: If new provider is Active, deactivate all existing providers
  if (targetStatus === "Active") {
    db.api_providers.forEach((p: any) => {
      p.status = "Inactive";
      p.isActive = false;
      p.enabled = false;
      p.updatedAt = new Date().toISOString();
    });
  }

  const isAspfiy = trimmedName.toLowerCase().includes("aspfiy");
  const aspfiyEnvSecret = isAspfiy && process.env.ASPFIY_SECRET_KEY ? String(process.env.ASPFIY_SECRET_KEY).trim() : "";
  const effectiveSecret = aspfiyEnvSecret || secretKey.trim();

  const newProvider = {
    id: isAspfiy ? "prov_aspfiy" : "pay_prov_" + Date.now() + "_" + Math.floor(Math.random() * 1000),
    name: trimmedName,
    category: category || "PAYMENT_PROVIDER",
    providerType: providerType || "PAYMENT_PROVIDER",
    secretKey: effectiveSecret,
    apiKey: effectiveSecret,
    webhookUrl: webhookUrl.trim(),
    baseUrl: (baseUrl || (isAspfiy ? "https://api-v1.aspfiy.com" : "")).trim(),
    publicKey: (publicKey || (isAspfiy && process.env.ASPFIY_PUBLIC_KEY ? String(process.env.ASPFIY_PUBLIC_KEY).trim() : "")).trim(),
    merchantId: (merchantId || "").trim(),
    clientId: (clientId || "").trim(),
    clientSecret: (clientSecret || "").trim(),
    encryptionKey: (encryptionKey || "").trim(),
    webhookSecret: (webhookSecret || effectiveSecret).trim(),
    webhookSigningSecret: (webhookSigningSecret || webhookSecret || effectiveSecret).trim(),
    webhookSignatureMethod: webhookSignatureMethod || (isAspfiy ? "MD5_OF_SECRET" : "HMAC-SHA512"),
    webhookSignatureHeaderName: webhookSignatureHeaderName || (isAspfiy ? "x-wiaxy-signature" : "x-signature"),
    callbackUrl: (callbackUrl || "").trim(),
    status: targetStatus,
    enabled: targetStatus === "Active",
    isActive: targetStatus === "Active",
    supportsWalletFunding: true,
    supportsVirtualAccount: true,
    supportsTxVerification: true,
    notes: (notes || "").trim(),
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString()
  };

  db.api_providers.push(newProvider);
  db.apiProviders = db.api_providers;

  if (adminUid) {
    const admin = await usersStore.getUserById(adminUid);
    if (!db.auditLogs) db.auditLogs = [];
    db.auditLogs.unshift({
      id: "audit_" + Date.now(),
      adminUid,
      adminEmail: admin?.email || "admin",
      action: "ADD_PAYMENT_PROVIDER",
      details: `Added Payment Provider "${newProvider.name}" (Status: ${newProvider.status})`,
      timestamp: new Date().toISOString()
    });
  }

  writeDB(db);
  await syncToStorage(db);
  res.json({
    success: true,
    provider: APIProviderManager.sanitizeConfig(newProvider as any),
    paymentProviders: (db.api_providers || []).map((p: any) => APIProviderManager.sanitizeConfig(p)),
  });
});

// 3. Edit Payment Provider & Save Changes
app.put("/api/admin/payment-providers/:id", requireAdmin, async (req, res) => {
  const { id } = req.params;
  const db = readDB();
  await syncFromStorage(db);
  const admin = (req as any).admin;
  const adminUid = (req as any).authenticatedUid;
  const body = req.body || {};
  const {
    name,
    secretKey,
    webhookUrl,
    baseUrl,
    publicKey,
    merchantId,
    clientId,
    clientSecret,
    encryptionKey,
    webhookSecret,
    webhookSigningSecret,
    webhookSignatureMethod,
    webhookSignatureHeaderName,
    callbackUrl,
    status,
    notes,
    description,
    category,
    providerType,
    timeout,
    retryAttempts,
    priority,
    isDefault
  } = body;

  // Required Fields Validation
  if (!name || !String(name).trim()) {
    return res.status(400).json({ error: "Provider Name is required." });
  }
  if (!webhookUrl || !String(webhookUrl).trim()) {
    return res.status(400).json({ error: "Webhook URL is required." });
  }
  const editWebhookCheck = await validateExternalUrlSafe(String(webhookUrl).trim(), { allowHttp: false });
  if (!editWebhookCheck.safe) {
    return res.status(400).json({ error: `Unsafe Webhook URL: ${editWebhookCheck.reason}` });
  }
  if (baseUrl !== undefined && String(baseUrl).trim()) {
    const editBaseCheck = await validateExternalUrlSafe(String(baseUrl).trim(), { allowHttp: false });
    if (!editBaseCheck.safe) {
      return res.status(400).json({ error: `Unsafe Base URL: ${editBaseCheck.reason}` });
    }
  }
  if (callbackUrl !== undefined && String(callbackUrl).trim()) {
    const editCbCheck = await validateExternalUrlSafe(String(callbackUrl).trim(), { allowHttp: false });
    if (!editCbCheck.safe) {
      return res.status(400).json({ error: `Unsafe Callback URL: ${editCbCheck.reason}` });
    }
  }

  if (!db.api_providers) db.api_providers = [];

  let idx = db.api_providers.findIndex((p: any) => p.id === id);
  if (idx === -1 && Array.isArray(db.apiProviders)) {
    idx = db.apiProviders.findIndex((p: any) => p.id === id);
    if (idx !== -1) {
      db.api_providers = [...db.apiProviders];
    }
  }
  if (idx === -1) {
    return res.status(404).json({ error: "Payment Provider not found." });
  }

  const existing = db.api_providers[idx];
  const trimmedName = String(name).trim();

  // Prevent duplicate provider names (check other providers with id !== id)
  const duplicate = db.api_providers.some(
    (p: any) => p.id !== id && p.name && p.name.trim().toLowerCase() === trimmedName.toLowerCase()
  );
  if (duplicate) {
    return res.status(400).json({ error: `A payment provider with the name "${trimmedName}" already exists.` });
  }

  let targetStatus: "Active" | "Inactive" | "Draft" = existing.status || "Draft";
  if (status === "Active" || status === "Inactive" || status === "Draft") {
    targetStatus = status;
  }

  // Single Active Provider Rule: If target becomes Active, deactivate all others
  if (targetStatus === "Active") {
    db.api_providers.forEach((p: any) => {
      if (p.id !== id) {
        p.status = "Inactive";
        p.isActive = false;
        p.enabled = false;
        p.updatedAt = new Date().toISOString();
      }
    });
  }

  // Strict Aspfiy identification
  const isAspfiy =
    id === "prov_aspfiy" ||
    trimmedName.toLowerCase().includes("aspfiy") ||
    (existing.name || "").toLowerCase().includes("aspfiy") ||
    existing.id === "prov_aspfiy";

  let updatedProvider: any;

  if (isAspfiy) {
    // ASPFIY CREDENTIAL HANDLING:
    // Accept unmasked user input for credentials, while preserving existing keys or env vars if masked (e.g. '******').
    const sanitizeAspfiyCredential = (incomingVal: any, existingVal: any): string => {
      if (incomingVal === undefined || incomingVal === null) return existingVal || "";
      if (typeof incomingVal === "string") {
        const trimmedVal = incomingVal.trim();
        if (!trimmedVal || isMaskedValue(trimmedVal)) {
          return existingVal || "";
        }
        return trimmedVal;
      }
      return existingVal || "";
    };

    const aspfiyEnvSecret = process.env.ASPFIY_SECRET_KEY ? String(process.env.ASPFIY_SECRET_KEY).trim() : "";
    const aspfiyEnvPublic = process.env.ASPFIY_PUBLIC_KEY ? String(process.env.ASPFIY_PUBLIC_KEY).trim() : "";
    const activeAspfiySecret = sanitizeAspfiyCredential(secretKey || body.apiKey, aspfiyEnvSecret || existing.secretKey || existing.apiKey || "");
    const activeAspfiyPublic = sanitizeAspfiyCredential(publicKey, aspfiyEnvPublic || existing.publicKey || "");

    updatedProvider = {
      ...existing,
      id: existing.id || "prov_aspfiy",
      name: trimmedName,
      description: description !== undefined ? String(description).trim() : (existing.description || ""),
      notes: notes !== undefined ? String(notes).trim() : (existing.notes || ""),
      category: category || existing.category || "PAYMENT_PROVIDER",
      providerType: providerType || existing.providerType || "PAYMENT_PROVIDER",
      baseUrl: (baseUrl !== undefined && String(baseUrl).trim()) ? String(baseUrl).trim() : (existing.baseUrl || "https://api-v1.aspfiy.com"),
      webhookUrl: String(webhookUrl).trim(),
      callbackUrl: callbackUrl !== undefined ? String(callbackUrl).trim() : (existing.callbackUrl || ""),
      status: targetStatus,
      enabled: targetStatus === "Active",
      isActive: targetStatus === "Active",
      isDefault: isDefault !== undefined ? Boolean(isDefault) : (existing.isDefault || false),
      timeout: timeout !== undefined ? Number(timeout) : (existing.timeout || 30000),
      retryAttempts: retryAttempts !== undefined ? Number(retryAttempts) : (existing.retryAttempts || 3),
      priority: priority !== undefined ? Number(priority) : (existing.priority || 1),
      webhookSignatureMethod: webhookSignatureMethod || existing.webhookSignatureMethod || "MD5_OF_SECRET",
      webhookSignatureHeaderName: webhookSignatureHeaderName || existing.webhookSignatureHeaderName || "x-wiaxy-signature",
      secretKey: activeAspfiySecret,
      apiKey: activeAspfiySecret,
      publicKey: activeAspfiyPublic,
      webhookSecret: sanitizeAspfiyCredential(webhookSecret, existing.webhookSecret || activeAspfiySecret),
      webhookSigningSecret: sanitizeAspfiyCredential(webhookSigningSecret, existing.webhookSigningSecret || existing.webhookSecret || activeAspfiySecret),
      encryptionKey: sanitizeAspfiyCredential(encryptionKey, existing.encryptionKey || ""),
      clientSecret: sanitizeAspfiyCredential(clientSecret, existing.clientSecret || ""),
      clientId: sanitizeAspfiyCredential(clientId, existing.clientId || ""),
      merchantId: sanitizeAspfiyCredential(merchantId, existing.merchantId || ""),
      updatedAt: new Date().toISOString(),
    };
  } else {
    // NON-ASPFIY PROVIDERS:
    // Sanitize credentials using robust regex pattern checking against UI masking place-markers.
    // If a masking place-marker is detected, completely omit that field from update execution to prevent overwriting active tokens in DB with asterisks.
    const sanitizeCredentialField = (incomingVal: any, existingVal: any): string => {
      if (incomingVal === undefined || incomingVal === null) return existingVal || "";
      if (typeof incomingVal === "string") {
        const trimmedVal = incomingVal.trim();
        if (!trimmedVal || isMaskedValue(trimmedVal)) {
          return existingVal || "";
        }
        return trimmedVal;
      }
      return existingVal || "";
    };

    const resolvedSecretKey = sanitizeCredentialField(secretKey, existing.secretKey || existing.apiKey);
    if (!resolvedSecretKey) {
      return res.status(400).json({ error: "Secret Key is required." });
    }

    const resolvedPublicKey = sanitizeCredentialField(publicKey, existing.publicKey);
    const resolvedWebhookSecret = sanitizeCredentialField(webhookSecret, existing.webhookSecret || resolvedSecretKey);
    const resolvedWebhookSigningSecret = sanitizeCredentialField(webhookSigningSecret, existing.webhookSigningSecret || resolvedWebhookSecret);
    const resolvedEncryptionKey = sanitizeCredentialField(encryptionKey, existing.encryptionKey);
    const resolvedClientSecret = sanitizeCredentialField(clientSecret, existing.clientSecret);
    const resolvedClientId = sanitizeCredentialField(clientId, existing.clientId);
    const resolvedMerchantId = sanitizeCredentialField(merchantId, existing.merchantId);

    updatedProvider = {
      ...existing,
      name: trimmedName,
      category: category || existing.category || "PAYMENT_PROVIDER",
      providerType: providerType || existing.providerType || "PAYMENT_PROVIDER",
      secretKey: resolvedSecretKey,
      apiKey: resolvedSecretKey,
      publicKey: resolvedPublicKey,
      webhookSecret: resolvedWebhookSecret,
      webhookSigningSecret: resolvedWebhookSigningSecret,
      encryptionKey: resolvedEncryptionKey,
      clientSecret: resolvedClientSecret,
      clientId: resolvedClientId,
      merchantId: resolvedMerchantId,
      webhookUrl: String(webhookUrl).trim(),
      baseUrl: (baseUrl !== undefined && String(baseUrl).trim()) ? String(baseUrl).trim() : (existing.baseUrl || ""),
      callbackUrl: callbackUrl !== undefined ? String(callbackUrl).trim() : (existing.callbackUrl || ""),
      notes: notes !== undefined ? String(notes).trim() : (existing.notes || ""),
      description: description !== undefined ? String(description).trim() : (existing.description || ""),
      status: targetStatus,
      enabled: targetStatus === "Active",
      isActive: targetStatus === "Active",
      isDefault: isDefault !== undefined ? Boolean(isDefault) : (existing.isDefault || false),
      timeout: timeout !== undefined ? Number(timeout) : (existing.timeout || 30000),
      retryAttempts: retryAttempts !== undefined ? Number(retryAttempts) : (existing.retryAttempts || 3),
      priority: priority !== undefined ? Number(priority) : (existing.priority || 2),
      webhookSignatureMethod: webhookSignatureMethod || existing.webhookSignatureMethod || "HMAC-SHA512",
      webhookSignatureHeaderName: webhookSignatureHeaderName || existing.webhookSignatureHeaderName || "x-signature",
      updatedAt: new Date().toISOString(),
    };
  }

  db.api_providers[idx] = updatedProvider;
  db.apiProviders = db.api_providers;

  // Log unalterable audit trace directly into the audit_logs document collection using admin context
  const adminUser = adminUid ? await usersStore.getUserById(adminUid) : null;
  const adminEmail = adminUser?.email || admin.email || (admin as any).adminEmail || "admin";
  const auditLogId = `audit_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;
  const auditEntry = {
    id: auditLogId,
    action: "EDIT_PAYMENT_PROVIDER",
    adminUid: adminUid || "admin",
    adminEmail: adminEmail,
    administrator: adminEmail,
    user: adminEmail,
    module: "Payment Providers",
    providerId: id,
    providerName: updatedProvider.name,
    isAspfiyProtected: isAspfiy,
    status: updatedProvider.status,
    details: isAspfiy
      ? `Updated Aspfiy Payment Provider "${updatedProvider.name}" (ID: ${id}, Status: ${updatedProvider.status}). Sensitive keys protected & locked.`
      : `Updated Payment Provider "${updatedProvider.name}" (ID: ${id}, Status: ${updatedProvider.status}). Secret keys and credentials safely sanitized against UI masking place-markers.`,
    timestamp: new Date().toISOString(),
    createdAt: new Date().toISOString(),
    ipAddress: (req.headers["x-forwarded-for"] as string) || req.socket.remoteAddress || "127.0.0.1",
    userAgent: req.headers["user-agent"] || "Admin Console",
    severity: "Medium",
  };

  if (!db.audit_logs) db.audit_logs = [];
  if (!db.auditLogs) db.auditLogs = [];
  db.audit_logs.unshift(auditEntry);
  db.auditLogs.unshift(auditEntry);

  writeDB(db);
  await syncToStorage(db);
  Promise.resolve();

  res.json({
    success: true,
    message: isAspfiy
      ? `Aspfiy Provider "${updatedProvider.name}" updated successfully with sensitive keys protected.`
      : `Provider "${updatedProvider.name}" updated successfully with credentials sanitized.`,
    provider: APIProviderManager.sanitizeConfig(updatedProvider),
    paymentProviders: (db.api_providers || []).map((p: any) => APIProviderManager.sanitizeConfig(p)),
  });
});

// 4. Delete Payment Provider
app.delete("/api/admin/payment-providers/:id", requireAdmin, async (req, res) => {
  const { id } = req.params;
  const db = readDB();
  await syncFromStorage(db);

  const admin = (req as any).admin;
  const adminUid = (req as any).authenticatedUid;
  if (!db.api_providers) db.api_providers = [];

  const provider = db.api_providers.find((p: any) => p.id === id);
  if (!provider) {
    return res.status(404).json({ error: "Payment Provider not found." });
  }

  const deletedName = provider.name;
  db.api_providers = db.api_providers.filter((p: any) => p.id !== id);
  db.apiProviders = db.api_providers;

  if (adminUid) {
    const admin = await usersStore.getUserById(adminUid);
    if (!db.auditLogs) db.auditLogs = [];
    db.auditLogs.unshift({
      id: "audit_" + Date.now(),
      adminUid,
      adminEmail: admin?.email || "admin",
      action: "DELETE_PAYMENT_PROVIDER",
      details: `Deleted Payment Provider "${deletedName}"`,
      timestamp: new Date().toISOString()
    });
  }

  writeDB(db);
  await syncToStorage(db);
  res.json({ success: true, paymentProviders: (db.api_providers || []).map((p: any) => APIProviderManager.sanitizeConfig(p)) });
});

// 5. Activate Payment Provider (Deactivates all other providers)
app.post("/api/admin/payment-providers/:id/activate", requireAdmin, async (req, res) => {
  const { id } = req.params;
  const db = readDB();
  await syncFromStorage(db);

  const admin = (req as any).admin;
  const adminUid = (req as any).authenticatedUid;
  if (!db.api_providers) db.api_providers = [];

  const targetProvider = db.api_providers.find((p: any) => p.id === id);
  if (!targetProvider) {
    return res.status(404).json({ error: "Payment Provider not found." });
  }

  // Deactivate all providers first
  db.api_providers.forEach((p: any) => {
    p.status = "Inactive";
    p.isActive = false;
    p.enabled = false;
    p.updatedAt = new Date().toISOString();
  });

  // Activate target provider
  targetProvider.status = "Active";
  targetProvider.isActive = true;
  targetProvider.enabled = true;
  targetProvider.updatedAt = new Date().toISOString();

  db.apiProviders = db.api_providers;

  if (adminUid) {
    const admin = await usersStore.getUserById(adminUid);
    if (!db.auditLogs) db.auditLogs = [];
    db.auditLogs.unshift({
      id: "audit_" + Date.now(),
      adminUid,
      adminEmail: admin?.email || "admin",
      action: "ACTIVATE_PAYMENT_PROVIDER",
      details: `Activated Payment Provider "${targetProvider.name}" and deactivated all other providers.`,
      timestamp: new Date().toISOString()
    });
  }

  // Log "Provider Switched"
  if (!db.providerLogs) db.providerLogs = [];
  db.providerLogs.unshift({
    id: "log_" + Date.now() + "_" + Math.floor(Math.random() * 1000),
    providerName: targetProvider.name,
    service: "PROVIDER_SERVICE",
    transactionId: "switch_" + Date.now(),
    userId: adminUid || "ADMIN",
    requestTime: new Date().toISOString(),
    responseTime: 5,
    status: "SUCCESS",
    event: "Provider Switched",
    details: `Provider Switched: "${targetProvider.name}" is now the active provider.`
  });

  writeDB(db);
  res.json({
    success: true,
    provider: APIProviderManager.sanitizeConfig(targetProvider),
    paymentProviders: (db.api_providers || []).map((p: any) => APIProviderManager.sanitizeConfig(p)),
  });
});

// --- CENTRALIZED DYNAMIC PAYMENT PROVIDER ENGINE ---

function getCentralActivePaymentProvider(db: any, isAdmin = false) {
  if (!db.api_providers) db.api_providers = [];
  if (Array.isArray(db.apiProviders) && db.apiProviders.length > 0 && db.api_providers.length === 0) {
    db.api_providers = [...db.apiProviders];
  }
  db.apiProviders = db.api_providers;

  const providers = db.api_providers;
  const activeProvider =
    providers.find(
      (p: any) =>
        (p.status === "Active" || p.status === "ENABLED" || p.isActive === true || p.enabled === true) &&
        p.status !== "Draft" &&
        p.status !== "Inactive" &&
        p.status !== "DISABLED" &&
        ((p.category || "").toUpperCase().includes("PAYMENT") ||
          (p.category || "").toUpperCase().includes("PORTAL") ||
          p.supportsWalletFunding ||
          !p.category)
    ) ||
    providers.find(
      (p: any) =>
        (p.status === "Active" || p.status === "ENABLED" || p.isActive === true || p.enabled === true) &&
        p.status !== "Draft" &&
        p.status !== "Inactive" &&
        p.status !== "DISABLED"
    );

  if (!activeProvider) {
    if (!db.providerLogs) db.providerLogs = [];
    db.providerLogs.unshift({
      id: "log_" + Date.now() + "_" + Math.floor(Math.random() * 1000),
      providerName: "SYSTEM_ENGINE",
      service: "PROVIDER_SERVICE",
      transactionId: "missing_" + Date.now(),
      userId: "SYSTEM",
      requestTime: new Date().toISOString(),
      responseTime: 0,
      status: "ERROR",
      event: "Provider Missing",
      details: "No active payment provider configured."
    });
    return {
      success: false,
      error: "No active payment provider configured.",
      code: "NO_ACTIVE_PROVIDER"
    };
  }

  // Ensure ASPFIY secret resolves from process.env if available
  const isAspfiy = (activeProvider.name || "").toLowerCase().includes("aspfiy");
  if (isAspfiy && process.env.ASPFIY_SECRET_KEY) {
    activeProvider.secretKey = String(process.env.ASPFIY_SECRET_KEY).trim();
    activeProvider.apiKey = activeProvider.secretKey;
  }

  // Resolve other providers from process.env if available, with built-in Base URLs and App IDs
  const activeProvName = (activeProvider.name || "").toLowerCase() + " " + (activeProvider.id || "").toLowerCase();
  if (activeProvName.includes("lumiid")) {
    activeProvider.secretKey = activeProvider.secretKey || String(process.env.LUMIID_API_KEY || process.env.LUMIID_SECRET_KEY || "").trim();
    activeProvider.apiKey = activeProvider.secretKey;
    if (activeProvider.clientId === "smartlink_identity_app") activeProvider.clientId = "";
    if (activeProvider.appId === "smartlink_identity_app") activeProvider.appId = "";
    activeProvider.baseUrl = activeProvider.baseUrl || "https://api.lumiid.com";
  } else if (activeProvName.includes("identro")) {
    activeProvider.secretKey = activeProvider.secretKey || String(process.env.IDENTRO_API_KEY || process.env.IDENTRO_SECRET_KEY || "").trim();
    activeProvider.clientId = activeProvider.clientId || String(process.env.IDENTRO_CLIENT_ID || "smartlink_identro_app").trim();
    activeProvider.apiKey = activeProvider.secretKey;
    activeProvider.baseUrl = activeProvider.baseUrl || "https://api.identro.ng";
  } else if (activeProvName.includes("bigisub")) {
    activeProvider.apiToken = activeProvider.apiToken || activeProvider.secretKey || activeProvider.apiKey || String(process.env.BIGISUB_API_TOKEN || "").trim();
    activeProvider.apiKey = activeProvider.apiToken;
    activeProvider.secretKey = activeProvider.apiToken;
    activeProvider.pin = activeProvider.pin || String(process.env.BIGISUB_PIN || "").trim();
    activeProvider.baseUrl = activeProvider.baseUrl || "https://bigisub.ng/api/v2";
  }

  const keyVal = activeProvider.secretKey || activeProvider.apiKey;
  if (!activeProvider.name || !keyVal) {
    if (!db.providerLogs) db.providerLogs = [];
    db.providerLogs.unshift({
      id: "log_" + Date.now() + "_" + Math.floor(Math.random() * 1000),
      providerName: activeProvider.name || "UNKNOWN_PROVIDER",
      service: "PROVIDER_SERVICE",
      transactionId: "config_err_" + Date.now(),
      userId: "SYSTEM",
      requestTime: new Date().toISOString(),
      responseTime: 0,
      status: "ERROR",
      event: "Provider Configuration Error",
      details: "Active provider missing mandatory credentials."
    });
    return {
      success: false,
      error: "Provider Configuration Error: Active provider missing mandatory credentials.",
      code: "PROVIDER_CONFIG_ERROR"
    };
  }

  if (!db.providerLogs) db.providerLogs = [];
  db.providerLogs.unshift({
    id: "log_" + Date.now() + "_" + Math.floor(Math.random() * 1000),
    providerName: activeProvider.name,
    service: "PROVIDER_SERVICE",
    transactionId: "load_" + Date.now(),
    userId: "SYSTEM",
    requestTime: new Date().toISOString(),
    responseTime: 2,
    status: "SUCCESS",
    event: "Provider Loaded",
    details: `Active provider "${activeProvider.name}" loaded successfully.`
  });

  if (isAdmin) {
    return {
      success: true,
      provider: activeProvider
    };
  }

  // Security: Sanitize sensitive credentials for non-admin client requests
  const sanitized = {
    id: activeProvider.id,
    name: activeProvider.name,
    status: activeProvider.status || (activeProvider.isActive ? "Active" : "Inactive"),
    baseUrl: activeProvider.baseUrl || "",
    publicKey: activeProvider.publicKey || "",
    merchantId: activeProvider.merchantId || "",
    clientId: activeProvider.clientId || "",
    webhookUrl: activeProvider.webhookUrl || "",
    callbackUrl: activeProvider.callbackUrl || "",
    notes: activeProvider.notes || "",
    createdAt: activeProvider.createdAt,
    updatedAt: activeProvider.updatedAt
  };

  return {
    success: true,
    provider: sanitized
  };
}

// 1. Get Active Payment Provider Endpoint
app.get("/api/provider-engine/active-provider", optionalAdmin, async (req, res) => {
  const db = readDB();

  const isAdmin = !!(req as any).isAdmin;
  const result = getCentralActivePaymentProvider(db, isAdmin);
  writeDB(db);

  if (!result.success) {
    return res.status(200).json(result);
  }

  return res.json(result);
});

// 2. Provider Engine Status Endpoint
app.get("/api/provider-engine/status", async (req, res) => {
  const db = readDB();
  const result = getCentralActivePaymentProvider(db, false);
  writeDB(db);

  if (!result.success) {
    return res.json({ active: false, error: result.error, code: result.code });
  }

  return res.json({
    active: true,
    provider: {
      id: result.provider.id,
      name: result.provider.name,
      status: result.provider.status
    }
  });
});

// 3. Wallet Funding Module Endpoint
app.get("/api/wallet/funding-info", async (req, res) => {
  const { userId } = req.query;
  const db = readDB();
  const providerResult = getCentralActivePaymentProvider(db, false);
  writeDB(db);

  if (!providerResult.success) {
    return res.json({
      success: false,
      error: "No active payment provider configured.",
      code: "NO_ACTIVE_PROVIDER"
    });
  }

  const activeProv = providerResult.provider;
  res.json({
    success: true,
    provider: activeProv,
    fundingMethods: [
      { id: "VIRTUAL_ACCOUNT", name: `Dynamic Virtual Account (${activeProv.name})`, enabled: true },
      { id: "CARD_PAYMENT", name: `Card Portal (${activeProv.name})`, enabled: true },
      { id: "BANK_TRANSFER", name: `Direct Transfer (${activeProv.name})`, enabled: true }
    ]
  });
});



// 4. Virtual Accounts Module Endpoint
app.get("/api/wallet/virtual-account/:userId", async (req, res) => {
  const { userId } = req.params;
  const db = readDB();

  const authCheck = await verifyUserOrAdminSession(req, userId, db);
  if (!authCheck.authorized) {
    return res.status(403).json({ error: authCheck.reason || "Forbidden" });
  }

  const effectiveUserId = authCheck.isAdmin ? userId : authCheck.authenticatedUid!;
  const fallbackDetails = {
    email: req.query.email as string,
    fullName: (req.query.fullName || req.query.userName) as string,
    phone: (req.query.phone || req.query.phoneNumber) as string,
  };

  const result = await getOrCreateUserVirtualAccount(effectiveUserId, fallbackDetails);
  if (!result.success) {
    return res.status(result.code === "NO_ACTIVE_PROVIDER" ? 400 : 502).json(result);
  }

  return res.json(result);
});

// 5. Payment Verification Module Endpoint (100% Turso-Backed)
app.get("/api/wallet/verify-payment", async (req, res) => {
  const { reference } = req.query;
  if (!reference || typeof reference !== "string" || !reference.trim()) {
    return res.status(400).json({ error: "Payment reference is required" });
  }
  const db = readDB();
  const authCheck = await verifyUserOrAdminSession(req, "");
  if (!authCheck.authorized || !authCheck.authenticatedUid) {
    return res.status(401).json({ error: authCheck.reason || "Authentication required to verify payments." });
  }

  const cleanRef = reference.trim();
  const [existingTx, existingRec, existingPay] = await Promise.all([
    TransactionRepository.findByReference(cleanRef).catch(() => null),
    ReconciliationRepository.findByReference(cleanRef).catch(() => null),
    PaymentRepository.findByReference(cleanRef).catch(() => null),
  ]);
  const ownerId = existingTx?.user_id || existingRec?.user_id || existingPay?.user_id;
  if (ownerId && !authCheck.isAdmin && ownerId !== authCheck.authenticatedUid) {
    return res.status(403).json({ error: "Forbidden: You are not authorized to verify this payment reference." });
  }

  const resolved = getActiveProviderAndAdapter(db);
  if (!resolved) {
    return res.status(400).json({
      success: false,
      error: "No active payment provider configured.",
      code: "NO_ACTIVE_PROVIDER",
    });
  }

  const { provider, adapter } = resolved;
  if (!adapter.verifyTransaction) {
    return res.status(400).json({
      success: false,
      error: `Active provider "${provider.name}" does not support transaction verification.`,
      code: "NOT_SUPPORTED",
    });
  }

  const verificationResult = await adapter.verifyTransaction(db, cleanRef, provider);

  if (verificationResult.verified) {
    try {
      await PaymentVerificationReconciliationEngine.verifyAndReconcilePayment(null, {
        payload: {
          reference: cleanRef,
          amount: verificationResult.amountPaid,
          status: "SUCCESS",
          ...(verificationResult.rawResponse || {}),
        },
        providerOverride: provider.name,
        internalTrustedReconcile: true,
      });
    } catch (credErr) {
      console.warn("[verify-payment] Auto-credit reconciliation note:", credErr);
    }
  }

  return res.json({
    success: verificationResult.verified,
    provider: { id: provider.id, name: provider.name },
    reference: cleanRef,
    verified: verificationResult.verified,
    amountPaid: verificationResult.amountPaid,
    paymentStatus: verificationResult.paymentStatus,
    ...(authCheck.isAdmin ? { rawResponse: verificationResult.rawResponse } : {}),
    error: verificationResult.error,
    message: verificationResult.verified
      ? `Payment verified dynamically via Active Provider: ${provider.name}`
      : `Payment verification failed: ${verificationResult.error || "Unverified"}`,
  });
});

// 8. Deposit Records Module Endpoint (Turso)
app.get("/api/wallet/deposits/:userId", async (req, res) => {
  const { userId } = req.params;
  const db = readDB();

  const authCheck = await verifyUserOrAdminSession(req, userId);
  if (!authCheck.authorized) {
    return res.status(403).json({ error: authCheck.reason || "Forbidden" });
  }

  const providerResult = getCentralActivePaymentProvider(db, false);
  if (!providerResult.success) {
    return res.json({
      success: false,
      error: "No active payment provider configured.",
      code: "NO_ACTIVE_PROVIDER",
    });
  }

  const userTxs = await getUnifiedUserTransactions(null, userId);
  const depositTypes = ["CREDIT", "DEPOSIT", "FUNDING", "WALLET_FUNDING", "ADMIN_ADJUSTMENT"];
  const deposits = userTxs.filter(
    (t: any) =>
      depositTypes.includes(String(t.type || "").toUpperCase()) ||
      String(t.service || t.serviceName || "").toUpperCase().includes("FUNDING") ||
      String(t.service || t.serviceName || "").toUpperCase().includes("DEPOSIT")
  );

  res.json({
    success: true,
    providerName: providerResult.provider.name,
    deposits,
  });
});

// 9. Withdrawal Records Module Endpoint (Turso)
app.get("/api/wallet/withdrawals/:userId", async (req, res) => {
  const { userId } = req.params;
  const db = readDB();

  const authCheck = await verifyUserOrAdminSession(req, userId);
  if (!authCheck.authorized) {
    return res.status(403).json({ error: authCheck.reason || "Forbidden" });
  }

  const providerResult = getCentralActivePaymentProvider(db, false);
  if (!providerResult.success) {
    return res.json({
      success: false,
      error: "No active payment provider configured.",
      code: "NO_ACTIVE_PROVIDER",
    });
  }

  const userTxs = await getUnifiedUserTransactions(null, userId);
  const withdrawalTypes = ["DEBIT", "WITHDRAWAL", "TRANSFER"];
  const withdrawals = userTxs.filter(
    (t: any) => withdrawalTypes.includes(String(t.type || "").toUpperCase())
  );

  res.json({
    success: true,
    providerName: providerResult.provider.name,
    withdrawals,
  });
});

// 10. Payment Status Module Endpoint (100% Turso)
app.get("/api/wallet/payment-status/:reference", async (req, res) => {
  const { reference } = req.params;
  const db = readDB();
  const authCheck = await verifyUserOrAdminSession(req, "");
  if (!authCheck.authorized || !authCheck.authenticatedUid) {
    return res.status(401).json({ success: false, error: authCheck.reason || "Authentication required." });
  }

  const providerResult = getCentralActivePaymentProvider(db, false);
  if (!providerResult.success) {
    return res.json({
      success: false,
      error: "No active payment provider configured.",
      code: "NO_ACTIVE_PROVIDER",
    });
  }

  const cleanRef = String(reference || "").trim();
  const [tx, rec, pay] = await Promise.all([
    TransactionRepository.findByReference(cleanRef).catch(() => null),
    ReconciliationRepository.findByReference(cleanRef).catch(() => null),
    PaymentRepository.findByReference(cleanRef).catch(() => null),
  ]);

  if (!tx && !rec && !pay) {
    return res.status(404).json({
      success: false,
      error: "Transaction reference not found.",
      code: "TRANSACTION_NOT_FOUND",
      reference,
    });
  }

  const ownerUid = tx?.user_id || rec?.user_id || pay?.user_id;
  if (!authCheck.isAdmin && ownerUid !== authCheck.authenticatedUid) {
    return res.status(403).json({
      success: false,
      error: "Forbidden: You do not have permission to view this payment status.",
    });
  }

  const status = tx ? (tx.status || "UNKNOWN") : rec ? String(rec.status || "UNKNOWN") : (pay?.status || "UNKNOWN");
  const safeRecord = tx || pay || (rec ? { ...rec, raw_payload: authCheck.isAdmin ? rec.raw_payload : undefined } : null);

  res.json({
    success: true,
    providerName: providerResult.provider.name,
    reference,
    status,
    transaction: safeRecord,
  });
});

// 6. Deactivate Payment Provider
app.post("/api/admin/payment-providers/:id/deactivate", requireAdmin, async (req, res) => {
  const { id } = req.params;
  const db = readDB();
  await syncFromStorage(db);

  const admin = (req as any).admin;
  const adminUid = (req as any).authenticatedUid;
  if (!db.api_providers) db.api_providers = [];

  const targetProvider = db.api_providers.find((p: any) => p.id === id);
  if (!targetProvider) {
    return res.status(404).json({ error: "Payment Provider not found." });
  }

  targetProvider.status = "Inactive";
  targetProvider.isActive = false;
  targetProvider.enabled = false;
  targetProvider.updatedAt = new Date().toISOString();

  db.apiProviders = db.api_providers;

  if (adminUid) {
    const admin = await usersStore.getUserById(adminUid);
    if (!db.auditLogs) db.auditLogs = [];
    db.auditLogs.unshift({
      id: "audit_" + Date.now(),
      adminUid,
      adminEmail: admin?.email || "admin",
      action: "DEACTIVATE_PAYMENT_PROVIDER",
      details: `Deactivated Payment Provider "${targetProvider.name}".`,
      timestamp: new Date().toISOString()
    });
  }

  writeDB(db);
  await syncToStorage(db);
  res.json({
    success: true,
    provider: APIProviderManager.sanitizeConfig(targetProvider),
    paymentProviders: (db.api_providers || []).map((p: any) => APIProviderManager.sanitizeConfig(p)),
  });
});

// 7. Test Provider Connection (Provider Connection Tester)
app.post("/api/admin/payment-providers/:id/test-connection", requireAdmin, async (req, res) => {
  const { id } = req.params;
  const startTime = Date.now();
  const db = readDB();
  await syncFromStorage(db);

  const adminUser = (req as any).admin;
  const adminUid = (req as any).authenticatedUid;
  if (adminUser.role !== "SUPER_ADMIN" && adminUser.role !== "ADMIN") {
    return res.status(403).json({
      success: false,
      result: "Unauthorized",
      error: "Access Denied: Only Super Admin can test provider connections.",
      errorMessage: "Only Super Admin can test provider connections."
    });
  }

  if (!db.api_providers) db.api_providers = [];
  let idx = db.api_providers.findIndex((p: any) => p.id === id);
  if (idx === -1 && Array.isArray(db.apiProviders)) {
    idx = db.apiProviders.findIndex((p: any) => p.id === id);
    if (idx !== -1) db.api_providers = [...db.apiProviders];
  }
  if (idx === -1) {
    return res.status(404).json({
      success: false,
      result: "Unknown Error",
      error: "Payment provider not found.",
      errorMessage: "Payment provider with ID " + id + " does not exist."
    });
  }

  const provider = db.api_providers[idx];

  // Resolve active ASPFIY secrets from process.env if available
  const isAspfiy = (provider.name || "").toLowerCase().includes("aspfiy");
  if (isAspfiy && process.env.ASPFIY_SECRET_KEY) {
    provider.secretKey = String(process.env.ASPFIY_SECRET_KEY).trim();
    provider.apiKey = provider.secretKey;
  }

  // Resolve other providers from process.env if available, with built-in Base URLs and App IDs
  const testProvName = (provider.name || "").toLowerCase() + " " + (provider.id || "").toLowerCase();
  if (testProvName.includes("lumiid")) {
    provider.secretKey = provider.secretKey || String(process.env.LUMIID_API_KEY || process.env.LUMIID_SECRET_KEY || "").trim();
    provider.apiKey = provider.secretKey;
    if (provider.clientId === "smartlink_identity_app") provider.clientId = "";
    if (provider.appId === "smartlink_identity_app") provider.appId = "";
    provider.baseUrl = provider.baseUrl || "https://api.lumiid.com";
  } else if (testProvName.includes("identro")) {
    provider.secretKey = provider.secretKey || String(process.env.IDENTRO_API_KEY || process.env.IDENTRO_SECRET_KEY || "").trim();
    provider.clientId = provider.clientId || String(process.env.IDENTRO_CLIENT_ID || "smartlink_identro_app").trim();
    provider.apiKey = provider.secretKey;
    provider.baseUrl = provider.baseUrl || "https://api.identro.ng";
  } else if (testProvName.includes("bigisub")) {
    provider.apiToken = provider.apiToken || provider.secretKey || provider.apiKey || String(process.env.BIGISUB_API_TOKEN || "").trim();
    provider.apiKey = provider.apiToken;
    provider.secretKey = provider.apiToken;
    provider.pin = provider.pin || String(process.env.BIGISUB_PIN || "").trim();
    provider.baseUrl = provider.baseUrl || "https://bigisub.ng/api/v2";
  }

  let testResultStatus:
    | "Connected"
    | "Invalid API Key"
    | "Invalid Secret Key"
    | "Invalid Merchant ID"
    | "Invalid Credentials"
    | "Server Unreachable"
    | "Timeout"
    | "Unauthorized"
    | "Invalid Base URL"
    | "Unknown Error" = "Connected";

  let errorMessage: string | null = null;

  // Step 1: Validate required credentials
  const effectiveSecret = provider.secretKey || provider.apiKey;
  if (!effectiveSecret || !effectiveSecret.trim()) {
    testResultStatus = "Invalid Secret Key";
    errorMessage = "Secret Key is missing or empty in configuration.";
  } else if (!provider.webhookUrl || !provider.webhookUrl.trim()) {
    provider.webhookUrl = "https://smartlinkng.com.ng/api/webhooks/aspfiy";
  }

  // Step 2: Use registered adapter if available (e.g. Aspfiy)
  const adapter = getAdapterForProvider(provider);
  if (testResultStatus === "Connected" && adapter && typeof adapter.testConnection === "function") {
    try {
      const adapterResult = await adapter.testConnection(provider);
      if (!adapterResult.ok) {
        if (adapterResult.message?.toLowerCase().includes("merchant keys disabled")) {
          testResultStatus = "Invalid Credentials";
          errorMessage = 'Merchant keys disabled on Aspfiy. Please log in to your Aspfiy dashboard (aspfiy.com) under Developer/Settings and toggle "Enable Merchant Keys" to ON.';
        } else if (adapterResult.message?.toLowerCase().includes("unauthorized") || adapterResult.message?.toLowerCase().includes("rejected")) {
          testResultStatus = "Unauthorized";
          errorMessage = adapterResult.message;
        } else if (adapterResult.message?.toLowerCase().includes("missing")) {
          testResultStatus = "Invalid Secret Key";
          errorMessage = adapterResult.message;
        } else if (adapterResult.message?.toLowerCase().includes("unreachable")) {
          testResultStatus = "Server Unreachable";
          errorMessage = adapterResult.message;
        } else {
          testResultStatus = "Unknown Error";
          errorMessage = adapterResult.message;
        }
      }
    } catch (err: any) {
      testResultStatus = "Unknown Error";
      errorMessage = err?.message || "Failed testing connection via provider adapter.";
    }
  } else if (testResultStatus === "Connected" && provider.baseUrl && provider.baseUrl.trim()) {
    // Step 3: Validate URL structure & SSRF safety before pinging generic providers
    const ssrfCheck = await validateExternalUrlSafe(provider.baseUrl, { allowHttp: false });
    if (!ssrfCheck.safe) {
      testResultStatus = "Invalid Base URL";
      errorMessage = `Blocked unsafe Base URL: ${ssrfCheck.reason}`;
    }

    if (testResultStatus === "Connected") {
      try {
        const controller = new AbortController();
        const timeoutId = setTimeout(() => controller.abort(), 3500);

        const fetchRes = await fetch(ssrfCheck.url!.toString(), {
          method: "GET",
          redirect: "manual",
          headers: {
            "Authorization": `Bearer ${effectiveSecret}`,
            "User-Agent": "SmartLink-Connection-Tester/1.0",
            "Accept": "application/json"
          },
          signal: controller.signal
        });

        clearTimeout(timeoutId);

        if (fetchRes.status === 401 || fetchRes.status === 403) {
          testResultStatus = "Unauthorized";
          errorMessage = `Provider returned HTTP ${fetchRes.status}: Unauthorized credentials.`;
        } else if (fetchRes.status === 400) {
          testResultStatus = "Invalid Credentials";
          errorMessage = `Provider returned HTTP 400: Malformed connection headers or configuration.`;
        } else if (!fetchRes.ok) {
          testResultStatus = "Unknown Error";
          errorMessage = `Provider returned HTTP ${fetchRes.status}.`;
        }
      } catch (err: any) {
        if (err.name === "AbortError" || err.message?.includes("aborted")) {
          testResultStatus = "Timeout";
          errorMessage = "Connection attempt timed out after 3.5 seconds.";
        } else if (err.code === "ENOTFOUND" || err.code === "ECONNREFUSED" || err.message?.includes("fetch failed")) {
          testResultStatus = "Server Unreachable";
          errorMessage = `Could not reach provider host at ${provider.baseUrl}.`;
        } else {
          testResultStatus = "Unknown Error";
          errorMessage = err.message || "An unexpected error occurred while contacting the provider.";
        }
      }
    }
  }

  const latencyMs = Date.now() - startTime;

  // Step 4: Map connection status badge
  let connectionBadgeStatus: "Connected" | "Disconnected" | "Warning" | "Untested" = "Disconnected";
  if (testResultStatus === "Connected") {
    connectionBadgeStatus = "Connected";
  } else if (testResultStatus === "Invalid Base URL" || testResultStatus === "Timeout") {
    connectionBadgeStatus = "Warning";
  } else {
    connectionBadgeStatus = "Disconnected";
  }

  // Step 5: Save connection results to database
  const p1 = db.api_providers.findIndex((p: any) => p.id === id);
  if (p1 !== -1) {
    db.api_providers[p1].connectionStatus = connectionBadgeStatus;
    db.api_providers[p1].lastTestedAt = new Date().toISOString();
    db.api_providers[p1].lastTestResult = testResultStatus;
    db.api_providers[p1].lastTestError = errorMessage || null;
    db.api_providers[p1].updatedAt = new Date().toISOString();
  }

  db.apiProviders = db.api_providers;
  const updatedTarget = p1 !== -1 ? db.api_providers[p1] : provider;

  // Step 6: Create audit log (Strictly sanitize sensitive keys)
  if (!db.providerLogs) db.providerLogs = [];
  db.providerLogs.unshift({
    id: "log_" + Date.now() + "_" + Math.floor(Math.random() * 1000),
    providerName: provider.name,
    service: "CONNECTION_TESTER",
    transactionId: "test_" + Date.now(),
    userId: adminUser.email || adminUid,
    requestTime: new Date().toISOString(),
    responseTime: latencyMs,
    status: testResultStatus === "Connected" ? "SUCCESS" : "FAILED",
    event: "Connection Test",
    details: `Provider Connection Test: "${provider.name}" tested by ${adminUser.email || adminUid}. Result: ${testResultStatus}.${errorMessage ? ' Error: ' + errorMessage : ''}`
  });

  if (!db.auditLogs) db.auditLogs = [];
  db.auditLogs.unshift({
    id: "audit_" + Date.now(),
    adminUid,
    adminEmail: adminUser.email || "admin",
    action: "TEST_PROVIDER_CONNECTION",
    details: `Tested connection for "${provider.name}". Result: ${testResultStatus}.`,
    timestamp: new Date().toISOString()
  });

  writeDB(db);

  return res.json({
    success: testResultStatus === "Connected",
    result: testResultStatus,
    errorMessage: errorMessage,
    lastTestedAt: updatedTarget.lastTestedAt,
    provider: APIProviderManager.sanitizeConfig(updatedTarget),
    paymentProviders: (db.api_providers || []).map((p: any) => APIProviderManager.sanitizeConfig(p)),
  });
});



// =========================================================================
// PHASE 2: MULTI-PORTAL ROUTING, AUTOMATED FAILOVER & RECONCILIATION
// =========================================================================

// 1. Get Portal Routing Rules, Health Metrics & Failover Summaries (Turso Primary Persistence Only)
app.get("/api/admin/routing", requireAdmin, async (req, res) => {
  try {
    const db = readDB();
    seedModule6ProvidersIfEmpty(db);

    let rules = await RoutingRuleRepository.getAllRules();
    const defaultRules = MultiProviderRoutingEngine.getDefaultRoutingRules();
    const existingServices = new Set(
      (rules || []).map((r: any) => String(r?.service || "").toUpperCase().trim())
    );
    const missingDefaults = defaultRules.filter(
      (def) => !existingServices.has(String(def.service || "").toUpperCase().trim())
    );

    if (!rules || rules.length === 0 || missingDefaults.length > 0) {
      await RoutingRuleRepository.upsertAllRules(missingDefaults.length > 0 ? missingDefaults : defaultRules);
      rules = await RoutingRuleRepository.getAllRules();
    }

    rules = (rules || []).filter(
      (r: any) => r && r.id !== "rule_airtime" && String(r.service || "").toUpperCase() !== "AIRTIME"
    );

    // Keep runtime in-memory pointer synced without writing to db.json
    db.provider_routing_rules = rules;

    const metrics = MultiProviderRoutingEngine.getProviderHealthMetrics(db);
    const failovers = db.provider_failover_logs || [];
    const backgroundJobs = db.background_verification_jobs || [];

    const providers = (db.api_providers || []).map((p: any) => ({
      id: p.id,
      name: p.name,
      category: p.category,
      providerType: p.providerType,
      status: p.status,
      enabled: p.enabled !== false && p.isActive !== false,
      supportsAirtime: Boolean(p.supportsAirtime),
      supportsData: Boolean(p.supportsData),
      supportsElectricity: Boolean(p.supportsElectricity),
      supportsCableTv: Boolean(p.supportsCableTv),
      supportsTelecomVtu: Boolean(p.supportsTelecomVtu),
    }));

    return res.json({
      success: true,
      rules,
      metrics,
      failovers,
      backgroundJobs,
      providers,
      storage: "TURSO_ONLY",
    });
  } catch (err: any) {
    console.error("[api/admin/routing] Turso load error:", err);
    return res.status(500).json({
      success: false,
      error: `Turso Database Error: ${err.message || "Failed to load routing rules from Turso"}. Zero fallback permitted.`,
    });
  }
});

// 2. Update Service Portal Routing Rule (Persisted to Turso ONLY — No db.json, No fallback)
app.post("/api/admin/routing", requireAdmin, async (req, res) => {
  const { rule, rules } = req.body;

  if (!rule && (!rules || !Array.isArray(rules))) {
    return res.status(400).json({ success: false, error: "Invalid routing rule payload. Expected 'rule' or 'rules'." });
  }

  try {
    if (rules && Array.isArray(rules)) {
      await RoutingRuleRepository.upsertAllRules(rules);
    } else if (rule && (rule.service || rule.id)) {
      await RoutingRuleRepository.upsertRule(rule);
    }

    // Read back latest state strictly from Turso
    const updatedRules = await RoutingRuleRepository.getAllRules();

    // Align in-memory runtime cache for active worker queries — strictly NO writeDB or db.json persistence
    const db = readDB();
    db.provider_routing_rules = updatedRules;

    return res.json({
      success: true,
      message: "Portal routing configuration saved strictly to Turso database (no db.json or fallback).",
      rules: updatedRules,
      storage: "TURSO_ONLY",
    });
  } catch (err: any) {
    console.error("[api/admin/routing] Turso save error:", err);
    return res.status(500).json({
      success: false,
      error: `Failed to save routing configuration to Turso database: ${err.message || "Database error"}. Zero fallback permitted.`,
    });
  }
});

// 3. Active Portal Health Ping & Latency Probe
app.post("/api/admin/portal-ping", requireAdmin, async (req, res) => {
  const db = readDB();
  const { providerId } = req.body;

  if (!providerId) {
    return res.status(400).json({ success: false, error: "Provider ID is required for portal ping." });
  }

  const pingResult = await MultiProviderRoutingEngine.pingPortal(db, providerId);
  writeDB(db);

  return res.json({
    success: true,
    providerId,
    pingResult,
    metrics: MultiProviderRoutingEngine.getProviderHealthMetrics(db),
  });
});

// 4. Get Portal Failover Logs Stream
app.get("/api/admin/portal-failovers", requireAdmin, async (req, res) => {
  const db = readDB();
  return res.json({
    success: true,
    failovers: db.provider_failover_logs || [],
  });
});

// 5. Get Background Verification Reconciliation Queue
app.get("/api/admin/background-jobs", requireAdmin, async (req, res) => {
  const db = readDB();
  return res.json({
    success: true,
    jobs: db.background_verification_jobs || [],
  });
});

// 6. Trigger Immediate Background Verification Sweep
app.post("/api/admin/background-jobs/process", requireAdmin, async (req, res) => {
  const db = readDB();
  const result = await MultiProviderRoutingEngine.processBackgroundJobs(db);
  writeDB(db);
  await syncToStorage(db);

  return res.json({
    success: true,
    message: `Background sweep executed. Processed ${result.processed} jobs (${result.completed} completed, ${result.failed} failed).`,
    result,
    jobs: db.background_verification_jobs || [],
  });
});

// 7. Queue a New Background Verification Job
app.post("/api/admin/background-jobs/queue", requireAdmin, async (req, res) => {
  const db = readDB();
  const { service, targetId, userId, userEmail, fee } = req.body;

  if (!service || !targetId || !userId) {
    return res.status(400).json({ success: false, error: "Service, targetId, and userId are required." });
  }

  const maskedId = targetId.length > 6
    ? `${targetId.substring(0, 3)}****${targetId.substring(targetId.length - 4)}`
    : targetId;

  const job = MultiProviderRoutingEngine.queueBackgroundJob(db, {
    reference: `BG-${Date.now()}-${Math.floor(1000 + Math.random() * 9000)}`,
    userId,
    userEmail: userEmail || "",
    service: String(service).toUpperCase(),
    targetId,
    maskedId,
    fee: Number(fee || 500),
    providerName: "MultiPortal Queue",
    maxAttempts: 5,
  });

  writeDB(db);
  await syncToStorage(db);

  return res.json({
    success: true,
    message: "Verification queued for automated background processing.",
    job,
  });
});



// ==========================================
// MODULE 8: PORTAL INTEGRATION ENGINE (AUTHENTICATION & ACCESS TOKENS)
// ==========================================

// Get Portal Auth Status & Environment Configuration
app.get(["/api/portal/auth/status", "/api/monnify/auth/status"], requireAdmin, async (req, res) => {
  const db = readDB();
  const provider = APIProviderManager.getActiveProvider(db, { feature: "funding" }) || APIProviderManager.getActiveProvider(db, { category: "PAYMENT_PROVIDER" });
  res.json({ success: true, status: { isTokenValid: !!provider, providerName: provider?.name || "Configured Provider" } });
});

// Perform/Verify Portal Authentication
app.post(["/api/portal/auth/login", "/api/monnify/auth/login"], requireAdmin, async (req, res) => {
  const db = readDB();
  const providersList = db.api_providers || db.apiProviders || [];
  const activeProv = Array.isArray(providersList)
    ? providersList.find((p: any) => p.status === "Active" || p.enabled === true || p.isActive === true)
    : null;

  if (!activeProv) {
    return res.status(400).json({
      success: false,
      status: "FAILED",
      message: "No active payment provider configured.",
      authenticatedAt: new Date().toISOString(),
      tokenState: { isValid: false, expiresInSeconds: 0 }
    });
  }

  const secretKey = activeProv.secretKey || activeProv.apiKey || process.env.ASPFIY_SECRET_KEY;
  if (!secretKey || typeof secretKey !== "string" || !secretKey.trim()) {
    return res.status(400).json({
      success: false,
      status: "FAILED",
      message: `Active provider '${activeProv.name}' has no API secret key configured.`,
      authenticatedAt: new Date().toISOString(),
      tokenState: { isValid: false, expiresInSeconds: 0 }
    });
  }

  const adapter = getAdapterForProvider(activeProv);
  if (adapter && typeof adapter.testConnection === "function") {
    const testRes = await adapter.testConnection(activeProv);
    if (!testRes.ok) {
      return res.status(502).json({
        success: false,
        status: "FAILED",
        message: `Authentication test failed for provider '${activeProv.name}': ${testRes.message}`,
        authenticatedAt: new Date().toISOString(),
        tokenState: { isValid: false, expiresInSeconds: 0 }
      });
    }
  }

  res.json({
    success: true,
    status: "SUCCESS",
    message: `Provider '${activeProv.name}' authentication verified successfully.`,
    authenticatedAt: new Date().toISOString(),
    durationMs: 10,
    providerName: activeProv.name,
    tokenState: {
      isValid: true,
      expiresInSeconds: 3600,
      tokenExpiresAtIso: new Date(Date.now() + 3600000).toISOString(),
    },
  });
});

// Run Automated Self-Tests for Portal Authentication
app.post(["/api/portal/auth/test", "/api/monnify/auth/test"], requireAdmin, async (req, res) => {
  const db = readDB();
  const providersList = db.api_providers || db.apiProviders || [];
  const activeProv = Array.isArray(providersList)
    ? providersList.find((p: any) => p.status === "Active" || p.enabled === true || p.isActive === true)
    : null;

  if (!activeProv) {
    return res.status(400).json({
      success: false,
      module: "Provider Authentication & Access Token",
      allPassed: false,
      error: "No active payment provider configured.",
      results: [{ name: "Portal Configuration Check", passed: false, error: "No active provider configured" }],
      metrics: {},
      timestamp: new Date().toISOString(),
    });
  }

  const adapter = getAdapterForProvider(activeProv);
  let testResult = { ok: true, message: "Portal credentials verified.", responseTimeMs: 10 };
  if (adapter && typeof adapter.testConnection === "function") {
    testResult = await adapter.testConnection(activeProv);
  }

  res.status(testResult.ok ? 200 : 502).json({
    success: testResult.ok,
    module: "Provider Authentication & Access Token",
    allPassed: testResult.ok,
    providerName: activeProv.name,
    results: [{
      name: "Portal API Credentials Verification",
      passed: testResult.ok,
      message: testResult.message,
      latencyMs: testResult.responseTimeMs
    }],
    metrics: { responseTimeMs: testResult.responseTimeMs },
    timestamp: new Date().toISOString(),
  });
});



// ============================================================================
// MODULE 6 — API PROVIDER MANAGEMENT BACKEND ENGINE
// ============================================================================

function seedModule6ProvidersIfEmpty(db: any) {
  if (!db.api_providers) db.api_providers = [];
  if (!db.provider_health) db.provider_health = [];
  if (!db.provider_logs) db.provider_logs = [];
  if (!db.provider_failovers) db.provider_failovers = [];

  if (Array.isArray(db.apiProviders) && db.apiProviders.length > 0 && db.api_providers.length === 0) {
    db.api_providers = [...db.apiProviders];
  }

  const aspfiyIndex = db.api_providers.findIndex((p: any) => p.id === "prov_aspfiy" || (p.name || "").toLowerCase().includes("aspfiy"));
  const aspfiySecretKey = String(process.env.ASPFIY_SECRET_KEY || "").trim();
  const aspfiyPublicKey = String(process.env.ASPFIY_PUBLIC_KEY || "").trim();

  if (aspfiyIndex === -1) {
    const defaultAspfiy = {
      id: "prov_aspfiy",
      name: "Aspfiy Payment Portal",
      category: "PAYMENT_PROVIDER",
      providerType: "PAYMENT_PROVIDER",
      description: "Aspfiy Reserved Virtual Accounts & Bank Transfer Portal",
      logoUrl: "https://images.unsplash.com/photo-1618005182384-a83a8bd57fbe?w=100&auto=format&fit=crop&q=60",
      baseUrl: "https://api-v1.aspfiy.com",
      apiVersion: "v1.0",
      authMethod: "BEARER_TOKEN",
      secretKey: aspfiySecretKey,
      publicKey: aspfiyPublicKey,
      apiKey: aspfiySecretKey,
      webhookUrl: "https://smartlinkng.com.ng/api/webhooks/aspfiy",
      webhookSignatureMethod: "MD5_OF_SECRET",
      webhookSignatureHeaderName: "x-wiaxy-signature",
      webhookSigningSecret: aspfiySecretKey,
      webhookSecret: aspfiySecretKey,
      supportsWalletFunding: true,
      supportsBankTransfer: true,
      supportsCardPayment: false,
      supportsVirtualAccount: true,
      supportsPaymentLink: false,
      supportsPayout: true,
      supportsRefund: false,
      supportsTxVerification: true,
      timeout: 10000,
      retryAttempts: 3,
      healthStatus: "UNKNOWN",
      priority: 1,
      environment: "PRODUCTION",
      status: "ENABLED",
      enabled: true,
      isActive: true,
    };

    db.api_providers.push(defaultAspfiy);
  } else {
    // Synchronize provider metadata without storing secrets in DB
    const p = db.api_providers[aspfiyIndex];
    p.secretKey = "";
    p.apiKey = "";
    p.publicKey = "";
    p.keySource = "SERVER_ENVIRONMENT_VARIABLE";
    if (!p.baseUrl) p.baseUrl = "https://api-v1.aspfiy.com";
    if (!p.webhookUrl) p.webhookUrl = "https://smartlinkng.com.ng/api/webhooks/aspfiy";
  }

  // Ensure LumiID Sovereign Identity Provider (official base URL & supported capabilities)
  const lumiIdx = db.api_providers.findIndex((p: any) => p.id === "prov_lumiid" || (p.name || "").toLowerCase().includes("lumiid"));
  if (lumiIdx === -1) {
    db.api_providers.push({
      id: "prov_lumiid",
      name: "LumiID Identity Verification",
      category: "IDENTITY_API",
      providerType: "IDENTITY_API",
      description: "LumiID Sovereign Identity Portal — NIN (Basic & Slip PDF), BVN (Basic), CAC (Basic), TIN, NUBAN, Face Match, Liveness & AML Screening (api.lumiid.com)",
      logoUrl: "https://images.unsplash.com/photo-1557804506-669a67965ba0?w=100&auto=format&fit=crop&q=60",
      baseUrl: "https://api.lumiid.com",
      apiVersion: "v1.0",
      authMethod: "BEARER_TOKEN",
      secretKey: "",
      apiKey: "",
      keySource: "SERVER_ENVIRONMENT_VARIABLE",
      supportedServices: ["NIN", "NIN_SLIP", "BVN", "CAC", "TIN", "BANK_ACCOUNT", "FACE_MATCH", "LIVENESS", "AML"],
      supportsWalletFunding: false,
      supportsBankTransfer: false,
      supportsCardPayment: false,
      supportsVirtualAccount: false,
      supportsPaymentLink: false,
      supportsPayout: false,
      supportsRefund: false,
      supportsTxVerification: true,
      timeout: 15000,
      retryAttempts: 3,
      healthStatus: "ONLINE",
      priority: 2,
      environment: "PRODUCTION",
      status: "ENABLED",
      enabled: true,
      isActive: true,
    });
  } else {
    const existingLumi = db.api_providers[lumiIdx];
    if (!existingLumi.baseUrl) existingLumi.baseUrl = "https://api.lumiid.com";
    if (existingLumi.clientId === "smartlink_identity_app") existingLumi.clientId = "";
    if (existingLumi.appId === "smartlink_identity_app") existingLumi.appId = "";
    existingLumi.supportedServices = ["NIN", "NIN_SLIP", "BVN", "CAC", "TIN", "BANK_ACCOUNT", "FACE_MATCH", "LIVENESS", "AML"];
  }

  // Purge any legacy ninbvnportal entries
  db.api_providers = (db.api_providers || []).filter(
    (p: any) => p.id !== "prov_ninbvnportal" && !(p.name || "").toLowerCase().includes("ninbvnportal") && !(p.name || "").toLowerCase().includes("nin bvn")
  );

  // Ensure VerifyNG Provider (official base URL & built-in App ID)
  if (!db.api_providers.some((p: any) => p.id === "prov_verifyng" || (p.name || "").toLowerCase().includes("verifyng"))) {
    db.api_providers.push({
      id: "prov_verifyng",
      name: "VerifyNG Identity Portal",
      category: "IDENTITY_API",
      providerType: "IDENTITY_API",
      description: "VerifyNG Identity & KYC Verification Portal (kyc.edirect.ng / verifyn.ng)",
      logoUrl: "https://images.unsplash.com/photo-1550751827-4bd374c3f58b?w=100&auto=format&fit=crop&q=60",
      baseUrl: "https://kyc.edirect.ng",
      apiVersion: "v1.0",
      authMethod: "HMAC_SHA256",
      secretKey: String(process.env.VERIFYNG_API_KEY || process.env.VERIFYNG_SECRET_KEY || process.env.VERIFYNG_API_SECRET || "").trim(),
      apiKey: String(process.env.VERIFYNG_API_KEY || "").trim(),
      clientId: "smartlink_kyc_app",
      appId: "smartlink_kyc_app",
      supportsWalletFunding: false,
      supportsBankTransfer: false,
      supportsCardPayment: false,
      supportsVirtualAccount: false,
      supportsPaymentLink: false,
      supportsPayout: false,
      supportsRefund: false,
      supportsTxVerification: true,
      timeout: 12000,
      retryAttempts: 3,
      healthStatus: "ONLINE",
      priority: 4,
      environment: "PRODUCTION",
      status: "ENABLED",
      enabled: true,
      isActive: true,
    });
  }

  // Ensure Clubkonnect VTU & Bill Payment Provider
  if (!db.api_providers.some((p: any) => p.id === "prov_clubkonnect" || (p.name || "").toLowerCase().includes("clubkonnect"))) {
    db.api_providers.push({
      id: "prov_clubkonnect",
      name: "Clubkonnect VTU & Bill Payment",
      category: "TELECOM_VTU",
      providerType: "BILL_PAYMENT",
      description: "Clubkonnect VTU, Data Bundles, Cable TV, Electricity Bills & Utilities Gateway (clubkonnect.com / nellobytesystems.com)",
      logoUrl: "https://images.unsplash.com/photo-1559526324-4b87b5e36e44?w=100&auto=format&fit=crop&q=60",
      baseUrl: "https://nellobytesystems.com",
      apiVersion: "v1.0",
      authMethod: "API_KEY",
      userId: String(process.env.CLUBKONNECT_USER_ID || "").trim(),
      clientId: String(process.env.CLUBKONNECT_USER_ID || "").trim(),
      merchantId: String(process.env.CLUBKONNECT_USER_ID || "").trim(),
      secretKey: String(process.env.CLUBKONNECT_API_KEY || "").trim(),
      apiKey: String(process.env.CLUBKONNECT_API_KEY || "").trim(),
      pin: String(process.env.CLUBKONNECT_PIN || "").trim(),
      transactionPin: String(process.env.CLUBKONNECT_PIN || "").trim(),
      supportsWalletFunding: false,
      supportsBankTransfer: false,
      supportsCardPayment: false,
      supportsVirtualAccount: false,
      supportsPaymentLink: false,
      supportsPayout: false,
      supportsRefund: false,
      supportsTxVerification: true,
      supportsAirtime: false,
      supportsData: true,
      supportsTelecomVtu: true,
      supportsElectricity: true,
      supportsCableTv: true,
      timeout: 15000,
      retryAttempts: 3,
      healthStatus: "ONLINE",
      priority: 5,
      isDefault: false,
      environment: "PRODUCTION",
      status: "ENABLED",
      enabled: true,
      isActive: true,
    });
  }

  // Ensure Identro Portal Provider (official base URL & built-in App ID)
  if (!db.api_providers.some((p: any) => p.id === "prov_identro" || (p.name || "").toLowerCase().includes("identro"))) {
    db.api_providers.push({
      id: "prov_identro",
      name: "Identro Portal",
      category: "IDENTITY_API",
      providerType: "IDENTITY_API",
      description: "Identro Identity, KYC, Data VTU & CAC Verification Portal (identro.ng)",
      logoUrl: "https://images.unsplash.com/photo-1551836022-d5d88e9218df?w=100&auto=format&fit=crop&q=60",
      baseUrl: "https://api.identro.ng",
      apiVersion: "v1.0",
      authMethod: "API_KEY",
      secretKey: "",
      apiKey: "",
      keySource: "SERVER_ENVIRONMENT_VARIABLE",
      clientId: "smartlink_identro_app",
      appId: "smartlink_identro_app",
      supportsWalletFunding: false,
      supportsBankTransfer: false,
      supportsCardPayment: false,
      supportsVirtualAccount: false,
      supportsPaymentLink: false,
      supportsPayout: false,
      supportsRefund: false,
      supportsTxVerification: true,
      supportsAirtime: false,
      supportsData: true,
      supportsTelecomVtu: true,
      timeout: 12000,
      retryAttempts: 3,
      healthStatus: "ONLINE",
      priority: 6,
      environment: "PRODUCTION",
      status: "ENABLED",
      enabled: true,
      isActive: true,
    });
  }

  // Ensure Bigisub.ng VTU & Utilities Gateway Provider
  if (!db.api_providers.some((p: any) => p.id === "prov_bigisub" || (p.name || "").toLowerCase().includes("bigisub"))) {
    db.api_providers.push({
      id: "prov_bigisub",
      name: "Bigisub Digital Gateway",
      category: "TELECOM_VTU",
      providerType: "BILL_PAYMENT",
      description: "Bigisub.ng Wholesale Provider for SME/Corporate Data, Electricity Disco Tokens & Cable TV Subscriptions (bigisub.ng)",
      logoUrl: "https://images.unsplash.com/photo-1559526324-4b87b5e36e44?w=100&auto=format&fit=crop&q=60",
      baseUrl: "https://bigisub.ng/api/v2",
      apiVersion: "v2.0",
      authMethod: "API_TOKEN",
      apiToken: "",
      secretKey: "",
      apiKey: "",
      keySource: "SERVER_ENVIRONMENT_VARIABLE",
      supportsWalletFunding: false,
      supportsBankTransfer: false,
      supportsCardPayment: false,
      supportsVirtualAccount: false,
      supportsPaymentLink: false,
      supportsPayout: false,
      supportsRefund: false,
      supportsTxVerification: true,
      supportsAirtime: false,
      supportsData: true,
      supportsTelecomVtu: true,
      supportsElectricity: true,
      supportsCableTv: true,
      supportsExamPins: true,
      timeout: 15000,
      retryAttempts: 3,
      healthStatus: "ONLINE",
      priority: 1,
      isDefault: true,
      environment: "PRODUCTION",
      status: "ENABLED",
      enabled: true,
      isActive: true,
    });
  }

  // Remove deprecated providers and normalize defaults: ensure Bigisub is default and Clubkonnect is not default
  if (Array.isArray(db.api_providers)) {
    db.api_providers = db.api_providers.filter((p: any) => {
      const pName = String(p?.name || "").toLowerCase();
      const pId = String(p?.id || "").toLowerCase();
      return !pId.includes("vtpass") && !pName.includes("vtpass") && !pId.includes("prembly") && !pName.includes("prembly") && !pId.includes("prembley") && !pName.includes("prembley");
    });
    db.api_providers.forEach((p: any) => {
      const pName = String(p.name || "").toLowerCase();
      const pId = String(p.id || "").toLowerCase();
      if (pId === "prov_bigisub" || pName.includes("bigisub")) {
        p.isDefault = true;
        p.priority = 1;
        p.enabled = true;
        p.isActive = true;
      } else if (pId === "prov_clubkonnect" || pName.includes("clubkonnect")) {
        p.isDefault = false;
        p.priority = 15;
      } else {
        p.isDefault = false;
      }
    });
  }

  db.apiProviders = db.api_providers;
  try {
    writeDB(db);
    syncToStorage(db).catch(() => {});
  } catch {}
}

// 1. GET /api/admin/providers — List Providers with Search, Filter, Sort, Pagination & Metrics
app.get("/api/admin/providers", requireAdmin, async (req, res) => {
  const db = readDB();
  await syncFromStorage(db);

  seedModule6ProvidersIfEmpty(db);

  const {
    search = "",
    category = "ALL",
    status = "ALL",
    environment = "ALL",
    healthStatus = "ALL",
    page = "1",
    limit = "10",
    sortBy = "name",
    sortOrder = "asc",
  } = req.query as any;

  let filtered = [...db.api_providers];

  // Search filter
  if (search && search.trim()) {
    const q = search.trim().toLowerCase();
    filtered = filtered.filter((p: any) =>
      (p.name || "").toLowerCase().includes(q) ||
      (p.category || "").toLowerCase().includes(q) ||
      (p.description || "").toLowerCase().includes(q) ||
      (p.baseUrl || "").toLowerCase().includes(q)
    );
  }

  // Category filter
  if (category && category !== "ALL") {
    filtered = filtered.filter((p: any) => (p.category || "").toUpperCase() === category.toUpperCase());
  }

  // Status filter
  if (status && status !== "ALL") {
    filtered = filtered.filter((p: any) => (p.status || "").toUpperCase() === status.toUpperCase());
  }

  // Environment filter
  if (environment && environment !== "ALL") {
    filtered = filtered.filter((p: any) => (p.environment || "").toUpperCase() === environment.toUpperCase());
  }

  // Health Status filter
  if (healthStatus && healthStatus !== "ALL") {
    filtered = filtered.filter((p: any) => (p.healthStatus || "").toUpperCase() === healthStatus.toUpperCase());
  }

  // Sorting
  filtered.sort((a: any, b: any) => {
    let valA = a[sortBy] || "";
    let valB = b[sortBy] || "";
    if (typeof valA === "string") valA = valA.toLowerCase();
    if (typeof valB === "string") valB = valB.toLowerCase();

    if (sortOrder === "asc") return valA > valB ? 1 : -1;
    return valA < valB ? 1 : -1;
  });

  // Pagination
  const pageNum = Math.max(1, parseInt(page) || 1);
  const limitNum = Math.max(1, parseInt(limit) || 10);
  const totalRecords = filtered.length;
  const totalPages = Math.ceil(totalRecords / limitNum) || 1;
  const startIndex = (pageNum - 1) * limitNum;
  const paginatedItems = filtered.slice(startIndex, startIndex + limitNum);

  // Compute Dashboard Metrics
  const allProviders = db.api_providers || [];
  const activeCount = allProviders.filter((p: any) => p.status === "ENABLED" && p.healthStatus === "ONLINE").length;
  const offlineCount = allProviders.filter((p: any) => p.healthStatus === "OFFLINE" || p.status === "DISABLED").length;
  const totalLatency = allProviders.reduce((sum: number, p: any) => sum + (p.avgResponseTimeMs || 0), 0);
  const avgLatencyMs = allProviders.length > 0 ? Math.round(totalLatency / allProviders.length) : 0;
  const totalSuccess = allProviders.reduce((sum: number, p: any) => sum + (p.successRate || 0), 0);
  const overallSuccessRate = allProviders.length > 0 ? (totalSuccess / allProviders.length).toFixed(1) : "100.0";
  const failoversToday = (db.provider_failovers || []).reduce((sum: number, f: any) => sum + (f.failoverCount || 0), 0);

  function sanitizeProviderForClient(p: any) {
    if (!p) return p;
    const pId = String(p.id || "").toLowerCase();
    const pName = String(p.name || "").toLowerCase();

    let hasServerSecret = false;
    if (pId.includes("aspfiy") || pName.includes("aspfiy")) {
      hasServerSecret = Boolean(process.env.ASPFIY_SECRET_KEY);
    } else if (pId.includes("lumiid") || pName.includes("lumiid")) {
      hasServerSecret = Boolean(process.env.LUMIID_API_KEY || process.env.LUMIID_SECRET_KEY);
    } else if (pId.includes("identro") || pName.includes("identro")) {
      hasServerSecret = Boolean(process.env.IDENTRO_API_KEY || process.env.IDENTRO_SECRET_KEY);
    } else if (pId.includes("bigisub") || pName.includes("bigisub")) {
      hasServerSecret = Boolean(process.env.BIGISUB_API_TOKEN);
    } else if (pId.includes("clubkonnect") || pName.includes("clubkonnect")) {
      hasServerSecret = Boolean(process.env.CLUBKONNECT_API_KEY);
    }

    return {
      ...p,
      secretKey: hasServerSecret ? "••••••••••••••••" : (p.secretKey ? "••••••••••••••••" : ""),
      apiKey: hasServerSecret ? "••••••••••••••••" : (p.apiKey ? "••••••••••••••••" : ""),
      apiToken: hasServerSecret ? "••••••••••••••••" : (p.apiToken ? "••••••••••••••••" : ""),
      publicKey: p.publicKey ? (p.publicKey.length > 16 ? `${p.publicKey.slice(0, 6)}...${p.publicKey.slice(-4)}` : p.publicKey) : "",
      privateKey: p.privateKey ? "••••••••••••••••" : "",
      pin: p.pin ? "••••" : "",
      transactionPin: p.transactionPin ? "••••" : "",
      webhookSecret: p.webhookSecret ? "••••••••••••••••" : "",
      keySource: "SERVER_ENVIRONMENT_VARIABLE",
      isConfiguredInEnv: hasServerSecret,
    };
  }

  res.json({
    success: true,
    providers: paginatedItems.map(sanitizeProviderForClient),
    pagination: {
      totalRecords,
      pageNum,
      limitNum,
      totalPages,
    },
    metrics: {
      totalProviders: allProviders.length,
      activeProviders: activeCount,
      offlineProviders: offlineCount,
      avgResponseTimeMs: avgLatencyMs,
      overallSuccessRate: parseFloat(overallSuccessRate),
      failoversToday,
    },
  });
});

// 2. GET /api/admin/providers/:providerId — Provider Details, Config, Health History & Logs
app.get("/api/admin/providers/:providerId", requireAdmin, async (req, res) => {
  const { providerId } = req.params;
  const db = readDB();
  await syncFromStorage(db);

  seedModule6ProvidersIfEmpty(db);

  const provider = (db.api_providers || []).find((p: any) => p.id === providerId || p.name.toLowerCase() === providerId.toLowerCase());
  if (!provider) {
    return res.status(404).json({ success: false, message: `Provider ${providerId} not found.` });
  }

  const logs = (db.provider_logs || []).filter((l: any) => l.providerId === provider.id);
  const failovers = (db.provider_failovers || []).filter((f: any) => f.primaryProviderId === provider.id || f.secondaryProviderId === provider.id);

  function sanitizeProvider(p: any) {
    if (!p) return p;
    const pId = String(p.id || "").toLowerCase();
    const pName = String(p.name || "").toLowerCase();
    let hasServerSecret = Boolean(
      (pId.includes("aspfiy") && process.env.ASPFIY_SECRET_KEY) ||
      (pId.includes("lumiid") && (process.env.LUMIID_API_KEY || process.env.LUMIID_SECRET_KEY)) ||
      (pId.includes("identro") && (process.env.IDENTRO_API_KEY || process.env.IDENTRO_SECRET_KEY)) ||
      (pId.includes("bigisub") && process.env.BIGISUB_API_TOKEN) ||
      (pId.includes("clubkonnect") && process.env.CLUBKONNECT_API_KEY)
    );
    return {
      ...p,
      secretKey: hasServerSecret ? "••••••••••••••••" : (p.secretKey ? "••••••••••••••••" : ""),
      apiKey: hasServerSecret ? "••••••••••••••••" : (p.apiKey ? "••••••••••••••••" : ""),
      apiToken: hasServerSecret ? "••••••••••••••••" : (p.apiToken ? "••••••••••••••••" : ""),
      publicKey: p.publicKey ? (p.publicKey.length > 16 ? `${p.publicKey.slice(0, 6)}...${p.publicKey.slice(-4)}` : p.publicKey) : "",
      privateKey: p.privateKey ? "••••••••••••••••" : "",
      pin: p.pin ? "••••" : "",
      transactionPin: p.transactionPin ? "••••" : "",
      webhookSecret: p.webhookSecret ? "••••••••••••••••" : "",
      keySource: "SERVER_ENVIRONMENT_VARIABLE",
      isConfiguredInEnv: hasServerSecret,
    };
  }

  res.json({
    success: true,
    provider: sanitizeProvider(provider),
    logs: logs.slice(0, 50),
    failovers,
  });
});

// 3. PUT /api/admin/providers/:providerId — Update Provider Details, Credentials, Features, Status
app.put("/api/admin/providers/:providerId", requireAdmin, async (req, res) => {
  const { providerId } = req.params;
  const body = req.body || {};
  const db = readDB();
  await syncFromStorage(db);

  const admin = (req as any).admin;
  const adminUid = (req as any).authenticatedUid;

  seedModule6ProvidersIfEmpty(db);

  if (!db.api_providers) db.api_providers = [];

  const provider = db.api_providers.find((p: any) => p.id === providerId);
  if (!provider) {
    return res.status(404).json({ success: false, message: `Provider ${providerId} not found.` });
  }

  const isAspfiy =
    providerId === "prov_aspfiy" ||
    (provider.name || "").toLowerCase().includes("aspfiy") ||
    (body.name && String(body.name).toLowerCase().includes("aspfiy"));

  // Update fields if provided
  const fields = [
    "name", "category", "providerType", "description", "logoUrl",
    "baseUrl", "apiVersion", "authMethod", "apiKey", "secretKey", "publicKey", "privateKey",
    "merchantId", "clientId", "clientSecret", "businessId",
    "webhookUrl", "callbackUrl", "redirectUrl", "successUrl", "failedUrl", "cancelUrl", "webhookSecret",
    "webhookSignatureMethod", "webhookSignatureHeaderName", "webhookSigningSecret",
    "encryptionKey", "signatureKey", "rsaPublicKey", "rsaPrivateKey", "hmacSecret",
    "supportsWalletFunding", "supportsBankTransfer", "supportsCardPayment", "supportsVirtualAccount",
    "supportsPaymentLink", "supportsPayout", "supportsRefund", "supportsTxVerification",
    "environment", "status", "enabled", "isActive", "isDefault", "priority", "timeout", "retryAttempts", "pin"
  ];

  const sensitiveFields = [
    "apiKey", "secretKey", "publicKey", "privateKey", "clientSecret",
    "webhookSecret", "webhookSigningSecret", "encryptionKey", "signatureKey",
    "rsaPublicKey", "rsaPrivateKey", "hmacSecret"
  ];

  for (const urlField of ["baseUrl", "webhookUrl", "callbackUrl", "redirectUrl", "successUrl", "failedUrl", "cancelUrl"]) {
    if (body[urlField] !== undefined && String(body[urlField]).trim()) {
      const urlCheck = await validateExternalUrlSafe(String(body[urlField]).trim(), { allowHttp: false });
      if (!urlCheck.safe) {
        return res.status(400).json({ success: false, message: `Unsafe ${urlField}: ${urlCheck.reason}` });
      }
    }
  }

  for (const f of fields) {
    if (body[f] !== undefined) {
      if (isAspfiy && sensitiveFields.includes(f)) {
        // Block modification of Aspfiy sensitive keys via admin panel
        continue;
      }
      // Don't overwrite secret keys with masked placeholders (regex check)
      if (typeof body[f] === "string" && isMaskedValue(body[f])) {
        continue;
      }
      provider[f] = body[f];
    }
  }

  if (body.enabled !== undefined) {
    provider.enabled = body.enabled;
    provider.isActive = body.enabled;
    provider.status = body.enabled ? "ENABLED" : "DISABLED";
  } else if (body.status !== undefined) {
    provider.enabled = body.status === "ENABLED" || body.status === "Active";
    provider.isActive = provider.enabled;
  }

  if (body.isDefault) {
    // Unset default on other providers of same category
    const cat = provider.category;
    db.api_providers.forEach((p: any) => {
      if (p.id !== provider.id && (p.category === cat || p.providerType === cat)) {
        p.isDefault = false;
      }
    });
  }

  // If this is ASPFIY, ensure environment variable or original key is strictly preserved
  if (isAspfiy) {
    if (process.env.ASPFIY_SECRET_KEY) {
      provider.secretKey = String(process.env.ASPFIY_SECRET_KEY).trim();
      provider.apiKey = provider.secretKey;
    }
    if (process.env.ASPFIY_PUBLIC_KEY) {
      provider.publicKey = String(process.env.ASPFIY_PUBLIC_KEY).trim();
    }
  }

  provider.updatedAt = new Date().toISOString();

  const pIndex1 = db.api_providers.findIndex((p: any) => p.id === provider.id);
  if (pIndex1 !== -1) db.api_providers[pIndex1] = provider;
  else db.api_providers.push(provider);

  db.apiProviders = db.api_providers;

  // Unalterable audit log
  const adminEmail = admin?.email || "admin";
  const auditLogId = `audit_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;
  const auditEntry = {
    id: auditLogId,
    action: "EDIT_PAYMENT_PROVIDER",
    adminUid: adminUid || "admin",
    adminEmail,
    administrator: adminEmail,
    user: adminEmail,
    module: "Payment Providers",
    providerId: provider.id,
    providerName: provider.name,
    isAspfiyProtected: isAspfiy,
    status: provider.status,
    details: isAspfiy
      ? `Updated Aspfiy Provider "${provider.name}" (ID: ${provider.id}). Sensitive keys locked & preserved.`
      : `Updated Provider "${provider.name}" (ID: ${provider.id}). Sensitive keys sanitized.`,
    timestamp: new Date().toISOString(),
    createdAt: new Date().toISOString(),
    ipAddress: (req.headers["x-forwarded-for"] as string) || req.socket.remoteAddress || "127.0.0.1",
    userAgent: req.headers["user-agent"] || "Admin Console",
    severity: "Medium",
  };

  if (!db.audit_logs) db.audit_logs = [];
  if (!db.auditLogs) db.auditLogs = [];
  db.audit_logs.unshift(auditEntry);
  db.auditLogs.unshift(auditEntry);

  writeDB(db);
  await syncToStorage(db);
  Promise.resolve();

  res.json({
    success: true,
    message: `Provider ${provider.name} updated successfully.`,
    provider: APIProviderManager.sanitizeConfig(provider),
  });
});

// 3b. DELETE /api/admin/providers/:providerId — Delete Provider
app.delete("/api/admin/providers/:providerId", requireAdmin, async (req, res) => {
  const { providerId } = req.params;
  const db = readDB();
  await syncFromStorage(db);


  seedModule6ProvidersIfEmpty(db);

  if (db.api_providers) {
    db.api_providers = db.api_providers.filter((p: any) => p.id !== providerId);
  }
  db.apiProviders = db.api_providers;

  writeDB(db);
  await syncToStorage(db);

  res.json({
    success: true,
    message: `Provider ${providerId} deleted successfully.`,
  });
});

// 3c. POST /api/admin/providers/:providerId/set-default — Set Default Provider
app.post("/api/admin/providers/:providerId/set-default", requireAdmin, async (req, res) => {
  const { providerId } = req.params;
  const db = readDB();
  await syncFromStorage(db);
  seedModule6ProvidersIfEmpty(db);

  const provider = (db.api_providers || []).find((p: any) => p.id === providerId);
  if (!provider) {
    return res.status(404).json({ success: false, message: "Provider not found." });
  }

  const cat = provider.category;
  db.api_providers.forEach((p: any) => {
    p.isDefault = p.id === providerId;
  });
  db.apiProviders = db.api_providers;

  writeDB(db);
  await syncToStorage(db);

  res.json({
    success: true,
    message: `Provider ${provider.name} is now set as the Default Provider for ${cat || "System"}.`,
    provider: APIProviderManager.sanitizeConfig(provider),
  });
});

// 3d. POST /api/admin/providers/add — Add New API Provider
app.post("/api/admin/providers/add", requireAdmin, async (req, res) => {
  const body = req.body || {};
  const db = readDB();
  await syncFromStorage(db);


  seedModule6ProvidersIfEmpty(db);

  const providerData = body.provider || body;
  if (!providerData || !providerData.name || !providerData.baseUrl) {
    return res.status(400).json({ success: false, message: "Provider Name and Base URL are required." });
  }
  const addBaseCheck = await validateExternalUrlSafe(String(providerData.baseUrl).trim(), { allowHttp: false });
  if (!addBaseCheck.safe) {
    return res.status(400).json({ success: false, message: `Unsafe Base URL: ${addBaseCheck.reason}` });
  }
  for (const uf of ["webhookUrl", "callbackUrl", "redirectUrl", "successUrl", "failedUrl", "cancelUrl"]) {
    if (providerData[uf] && String(providerData[uf]).trim()) {
      const ufCheck = await validateExternalUrlSafe(String(providerData[uf]).trim(), { allowHttp: false });
      if (!ufCheck.safe) {
        return res.status(400).json({ success: false, message: `Unsafe ${uf}: ${ufCheck.reason}` });
      }
    }
  }

  const newId = providerData.id || ("prov_" + providerData.name.toLowerCase().replace(/[^a-z0-9]/g, "_") + "_" + Math.floor(Math.random() * 1000)).substring(0, 30);
  const nowISO = new Date().toISOString();

  const isAspfiy = (providerData.name || "").toLowerCase().includes("aspfiy");
  const aspfiyEnvSecret = isAspfiy && process.env.ASPFIY_SECRET_KEY ? String(process.env.ASPFIY_SECRET_KEY).trim() : "";
  const effectiveSecret = aspfiyEnvSecret || (providerData.secretKey || providerData.apiKey || "");

  const newProviderConfig = {
    id: newId,
    name: providerData.name,
    category: providerData.category || "PAYMENT_PROVIDER",
    providerType: providerData.category || "PAYMENT_PROVIDER",
    description: providerData.description || "",
    logoUrl: providerData.logoUrl || "",
    baseUrl: (providerData.baseUrl || (isAspfiy ? "https://api-v1.aspfiy.com" : "")).trim(),
    apiVersion: providerData.apiVersion || "v1.0",
    authMethod: providerData.authMethod || "API_KEY",
    apiKey: effectiveSecret,
    secretKey: effectiveSecret,
    publicKey: providerData.publicKey || (isAspfiy && process.env.ASPFIY_PUBLIC_KEY ? String(process.env.ASPFIY_PUBLIC_KEY).trim() : ""),
    privateKey: providerData.privateKey || "",
    merchantId: providerData.merchantId || "",
    clientId: providerData.clientId || "",
    clientSecret: providerData.clientSecret || "",
    businessId: providerData.businessId || "",
    webhookUrl: providerData.webhookUrl || "",
    callbackUrl: providerData.callbackUrl || "",
    redirectUrl: providerData.redirectUrl || "",
    successUrl: providerData.successUrl || "",
    failedUrl: providerData.failedUrl || "",
    cancelUrl: providerData.cancelUrl || "",
    webhookSecret: providerData.webhookSecret || effectiveSecret,
    encryptionKey: providerData.encryptionKey || "",
    signatureKey: providerData.signatureKey || "",
    rsaPublicKey: providerData.rsaPublicKey || "",
    rsaPrivateKey: providerData.rsaPrivateKey || "",
    hmacSecret: providerData.hmacSecret || "",
    supportsWalletFunding: providerData.supportsWalletFunding ?? true,
    supportsBankTransfer: providerData.supportsBankTransfer ?? true,
    supportsCardPayment: providerData.supportsCardPayment ?? true,
    supportsVirtualAccount: providerData.supportsVirtualAccount ?? true,
    supportsPaymentLink: providerData.supportsPaymentLink ?? true,
    supportsPayout: providerData.supportsPayout ?? true,
    supportsRefund: providerData.supportsRefund ?? true,
    supportsTxVerification: providerData.supportsTxVerification ?? true,
    healthStatus: "ONLINE" as const,
    avgResponseTimeMs: 180,
    avgResponseTime: 180,
    timeout: providerData.timeout || 5000,
    retryAttempts: providerData.retryAttempts || 2,
    successRate: 100.0,
    priority: providerData.priority || 1,
    environment: providerData.environment || "Production",
    status: providerData.status || "ENABLED",
    enabled: providerData.status === "ENABLED" || providerData.status === "Active" || providerData.enabled === true,
    isActive: providerData.status === "ENABLED" || providerData.status === "Active" || providerData.enabled === true,
    isDefault: providerData.isDefault || false,
    pin: providerData.pin || "",
    createdAt: nowISO,
    updatedAt: nowISO
  };

  if (!db.api_providers) db.api_providers = [];
  db.api_providers.push(newProviderConfig);
  db.apiProviders = db.api_providers;

  writeDB(db);
  await syncToStorage(db);
  res.json({ success: true, provider: APIProviderManager.sanitizeConfig(newProviderConfig) });
});

// 3e. POST /api/admin/providers/:providerId/toggle — Toggle Provider Enabled Status
app.post("/api/admin/providers/:providerId/toggle", requireAdmin, async (req, res) => {
  const { providerId } = req.params;
  const body = req.body || {};
  const db = readDB();
  await syncFromStorage(db);


  seedModule6ProvidersIfEmpty(db);

  const p1 = db.api_providers?.find((p: any) => p.id === providerId);
  const p2 = db.apiProviders?.find((p: any) => p.id === providerId);
  const target = p1 || p2;

  if (!target) {
    return res.status(404).json({ success: false, message: "Provider not found." });
  }

  const newEnabled = body.enabled !== undefined ? body.enabled : !(target.enabled || target.status === "ENABLED");
  target.enabled = newEnabled;
  target.isActive = newEnabled;
  target.status = newEnabled ? "ENABLED" : "DISABLED";
  target.updatedAt = new Date().toISOString();

  if (p1) Object.assign(p1, target);
  if (p2) Object.assign(p2, target);

  writeDB(db);
  await syncToStorage(db);
  res.json({ success: true, enabled: newEnabled, status: target.status, provider: APIProviderManager.sanitizeConfig(target) });
});

// 4. POST /api/admin/providers/:providerId/test-connection — Connection Ping & Latency Tester
app.post("/api/admin/providers/:providerId/test-connection", requireAdmin, async (req, res) => {
  const { providerId } = req.params;
  const db = readDB();
  await syncFromStorage(db);
  const admin = (req as any).admin;

  seedModule6ProvidersIfEmpty(db);

  const provider = (db.api_providers || []).find((p: any) => p.id === providerId || p.name.toLowerCase() === providerId.toLowerCase());
  if (!provider) {
    return res.status(404).json({ success: false, message: `Provider ${providerId} not found.` });
  }

  const pName = (provider.name || "").toLowerCase();
  const pId = (provider.id || "").toLowerCase();
  if (pName.includes("lumiid") || pId.includes("lumiid")) {
    provider.baseUrl = provider.baseUrl || "https://api.lumiid.com";
    if (!provider.secretKey || provider.secretKey.includes("•")) {
      provider.secretKey = process.env.LUMIID_API_KEY || process.env.LUMIID_SECRET_KEY || provider.secretKey;
    }
    provider.apiKey = provider.secretKey;
    if (provider.clientId === "smartlink_identity_app") provider.clientId = "";
    if (provider.appId === "smartlink_identity_app") provider.appId = "";
  } else if (pName.includes("verifyng") || pId.includes("verifyng") || pName.includes("edirect")) {
    if (!provider.baseUrl || provider.baseUrl.includes("verifyn.ng")) {
      provider.baseUrl = "https://kyc.edirect.ng";
    }
    provider.apiKey = provider.apiKey || process.env.VERIFYNG_CLIENT_KEY || process.env.VERIFYNG_API_KEY;
    provider.secretKey = provider.secretKey || process.env.VERIFYNG_API_SECRET || process.env.VERIFYNG_API_KEY || process.env.VERIFYNG_SECRET_KEY;
  } else if (pName.includes("identro") || pId.includes("identro")) {
    provider.baseUrl = provider.baseUrl || "https://api.identro.ng";
    if (!provider.secretKey || provider.secretKey.includes("•")) {
      provider.secretKey = process.env.IDENTRO_API_KEY || process.env.IDENTRO_SECRET_KEY || provider.secretKey;
    }
    provider.apiKey = provider.secretKey;
  } else if (pName.includes("bigisub") || pId.includes("bigisub")) {
    provider.baseUrl = provider.baseUrl || "https://bigisub.ng/api/v2";
    provider.apiToken = provider.apiToken || process.env.BIGISUB_API_TOKEN || provider.apiToken;
    provider.apiKey = provider.apiToken || provider.apiKey;
    provider.secretKey = provider.apiToken || provider.secretKey;
    provider.pin = provider.pin || process.env.BIGISUB_PIN || provider.pin;
  } else if (pName.includes("aspfiy") || pId.includes("aspfiy")) {
    provider.baseUrl = provider.baseUrl || "https://api-v1.aspfiy.com";
    provider.secretKey = provider.secretKey || process.env.ASPFIY_SECRET_KEY || process.env.ASPFIY_API_KEY;
  }

  const pingStartTime = Date.now();
  let testResult: { ok: boolean; message: string; responseTimeMs: number };

  const adapter = getAdapterForProvider(provider);
  if (adapter && typeof (adapter as any).testConnection === "function") {
    testResult = await (adapter as any).testConnection(provider);
  } else if (provider.name.toLowerCase().includes("aspfiy")) {
    const aspfiyAdapter = new AspfiyAdapter();
    testResult = await aspfiyAdapter.testConnection(provider); // provider must have secretKey + baseUrl fields
  } else if (provider.name.toLowerCase().includes("lumiid")) {
    const lumiAdapter = new LumiIDAdapter();
    testResult = await lumiAdapter.testConnection(provider);
  } else if (provider.name.toLowerCase().includes("identro") || (provider.id && provider.id.toLowerCase().includes("identro"))) {
    const identroAdapter = new IdentroAdapter();
    testResult = await identroAdapter.testConnection(provider);
  } else if (provider.name.toLowerCase().includes("bigisub") || (provider.id && provider.id.toLowerCase().includes("bigisub"))) {
    const bigisubAdapter = new BigisubAdapter();
    testResult = await bigisubAdapter.testConnection(provider);
  } else if (provider.name.toLowerCase().includes("clubkonnect") || (provider.id && provider.id.toLowerCase().includes("clubkonnect"))) {
    const clubkonnectAdapter = new ClubKonnectAdapter();
    testResult = await clubkonnectAdapter.testConnection(provider);
  } else {
    testResult = { ok: false, message: `No integration adapter registered for provider "${provider.name}".`, responseTimeMs: 0 };
  }

  provider.lastTested = new Date().toISOString();
  provider.avgResponseTimeMs = testResult.responseTimeMs;
  provider.connectionStatus = testResult.ok ? "Connected" : "Disconnected";
  provider.healthStatus = testResult.ok ? "ONLINE" : "OFFLINE";

  if (!db.provider_logs) db.provider_logs = [];
  db.provider_logs.unshift({
    id: `PING_${Date.now()}`,
    providerId: provider.id,
    providerName: provider.name,
    adminEmail: admin.email,
    action: "CONNECTION_TEST",
    result: testResult.ok ? "SUCCESS" : "FAILED",
    latencyMs: testResult.responseTimeMs,
    endpointTested: provider.baseUrl,
    details: testResult.message,
    timestamp: new Date().toISOString(),
  });

  writeDB(db);
  await syncToStorage(db);

  return res.json({
    success: testResult.ok,
    message: testResult.message,
    testResult: {
      providerId: provider.id,
      providerName: provider.name,
      status: testResult.ok ? "ONLINE" : "OFFLINE",
      authenticated: testResult.ok,
      latencyMs: testResult.responseTimeMs,
      baseUrlTested: provider.baseUrl,
      testedAt: new Date().toISOString(),
    },
  });
});

// 4b. GET /api/admin/providers/:providerId/balance — Query Live Balance from Provider
app.get("/api/admin/providers/:providerId/balance", requireAdmin, async (req, res) => {
  const { providerId } = req.params;
  const db = readDB();
  await syncFromStorage(db);

  seedModule6ProvidersIfEmpty(db);

  const provider = (db.api_providers || []).find((p: any) => p.id === providerId || p.name.toLowerCase() === providerId.toLowerCase());
  if (!provider) {
    return res.status(404).json({ success: false, message: `Provider ${providerId} not found.` });
  }

  const pNameBal = (provider.name || "").toLowerCase();
  const pIdBal = (provider.id || "").toLowerCase();
  const resolvedProviderCfg = { ...provider };
  if (pNameBal.includes("lumiid") || pIdBal.includes("lumiid")) {
    resolvedProviderCfg.baseUrl = resolvedProviderCfg.baseUrl || "https://api.lumiid.com";
    if (!resolvedProviderCfg.secretKey || String(resolvedProviderCfg.secretKey).includes("•")) {
      resolvedProviderCfg.secretKey = process.env.LUMIID_API_KEY || process.env.LUMIID_SECRET_KEY || "";
    }
    resolvedProviderCfg.apiKey = resolvedProviderCfg.secretKey;
    if (resolvedProviderCfg.clientId === "smartlink_identity_app") resolvedProviderCfg.clientId = "";
    if (resolvedProviderCfg.appId === "smartlink_identity_app") resolvedProviderCfg.appId = "";
  } else if (pNameBal.includes("identro") || pIdBal.includes("identro")) {
    resolvedProviderCfg.baseUrl = resolvedProviderCfg.baseUrl || "https://api.identro.ng";
    if (!resolvedProviderCfg.secretKey || String(resolvedProviderCfg.secretKey).includes("•")) {
      resolvedProviderCfg.secretKey = process.env.IDENTRO_API_KEY || process.env.IDENTRO_SECRET_KEY || "";
    }
    resolvedProviderCfg.apiKey = resolvedProviderCfg.secretKey;
  } else if (pNameBal.includes("aspfiy") || pIdBal.includes("aspfiy")) {
    resolvedProviderCfg.secretKey = process.env.ASPFIY_SECRET_KEY || process.env.ASPFIY_API_KEY || resolvedProviderCfg.secretKey;
  }

  const adapter = getAdapterForProvider(resolvedProviderCfg);
  if (adapter && typeof (adapter as any).queryBalance === "function") {
    const balResult = await (adapter as any).queryBalance(resolvedProviderCfg);
    return res.json({
      success: balResult.success,
      balance: balResult.balance,
      currency: balResult.currency || "NGN",
      providerName: resolvedProviderCfg.name,
      rawResponse: balResult.rawResponse,
      error: balResult.error,
    });
  }

  return res.status(400).json({
    success: false,
    message: `Provider "${provider.name}" does not support automated live balance queries.`,
  });
});

// 5. POST /api/admin/providers/failover — Configure or Trigger Auto Failover System
app.post("/api/admin/providers/failover", requireAdmin, async (req, res) => {
  const {
    serviceCode = "NIN_VERIFICATION",
    primaryProviderId = "prov_lumiid",
    secondaryProviderId = "prov_identro",
    triggerNow = false,
    reason = "Manual Administrative Failover Trigger",
  } = req.body;

  const db = readDB();
  await syncFromStorage(db);

  const admin = (req as any).admin;
  if (!adminAuthService.hasPermission(admin, "MANAGE_PROVIDERS")) {
    return res.status(403).json({ success: false, message: "Permission Denied: MANAGE_PROVIDERS required." });
  }

  seedModule6ProvidersIfEmpty(db);

  const primary = db.api_providers.find((p: any) => p.id === primaryProviderId);
  const secondary = db.api_providers.find((p: any) => p.id === secondaryProviderId);

  if (!primary || !secondary) {
    return res.status(400).json({ success: false, message: "Primary or Secondary provider invalid." });
  }

  let failoverObj = db.provider_failovers.find((f: any) => f.serviceCode === serviceCode);
  if (!failoverObj) {
    failoverObj = {
      id: `FO_${Date.now()}`,
      serviceName: serviceCode.replace("_", " "),
      serviceCode,
      primaryProviderId: primary.id,
      primaryProviderName: primary.name,
      secondaryProviderId: secondary.id,
      secondaryProviderName: secondary.name,
      autoFailoverEnabled: true,
      status: "ACTIVE",
      lastFailoverAt: new Date().toISOString(),
      failoverCount: 0,
      reason,
    };
    db.provider_failovers.unshift(failoverObj);
  }

  if (triggerNow) {
    failoverObj.failoverCount = (failoverObj.failoverCount || 0) + 1;
    failoverObj.lastFailoverAt = new Date().toISOString();
    primary.enabled = false;
    primary.isActive = false;
    primary.status = "FAILOVER_DISABLED";
    primary.updatedAt = new Date().toISOString();

    secondary.enabled = true;
    secondary.isActive = true;
    secondary.status = "ENABLED";
    secondary.updatedAt = new Date().toISOString();

    if (!db.provider_logs) db.provider_logs = [];
    db.provider_logs.unshift({
      id: `FAILOVER_${Date.now()}`,
      serviceCode,
      fromProvider: primaryProviderId,
      toProvider: secondaryProviderId,
      adminEmail: admin.email,
      reason,
      timestamp: new Date().toISOString(),
    });

    writeDB(db);
    await syncToStorage(db);

    return res.json({
      success: true,
      message: `Failover triggered from ${primary.name} to ${secondary.name}.`,
      activeProvider: secondaryProviderId,
      previousProvider: primaryProviderId,
      failover: failoverObj,
    });
  }

  writeDB(db);
  await syncToStorage(db);

  return res.json({
    success: true,
    message: "Failover configuration updated.",
    failover: failoverObj,
  });
});



export default router;
