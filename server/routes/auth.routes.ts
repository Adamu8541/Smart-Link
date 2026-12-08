import express from "express";
import path from "path";
import fs from "fs";
import crypto from "crypto";
import nodemailer from "nodemailer";
import { readDB, writeDB, initializeDB, DB_DIR, DB_FILE, UPLOADS_DIR, SUPER_ADMIN_EMAIL, SUPER_ADMIN_PASSWORD, hashPassword, verifyPassword, safeCompareHash, generateSalt, isMaskedValue } from "../db";
import { verifyUserOrAdminSession, requireAdmin, extractAuthToken } from "../middleware/auth";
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
import { adminAuthService, ADMIN_ROLES_CONFIG, signAdminJwt, AdminRoleType } from "../../src/services/adminAuthService";
import { AutomaticWalletFundingEngine } from "../../src/services/automaticWalletFundingEngine";
import { PaymentVerificationReconciliationEngine } from "../../src/services/paymentVerificationReconciliationEngine";
import { getActiveProviderAndAdapter, getAdapterForProvider } from "../../src/services/providerConnector";
import { sendPlatformEmail } from "../services/email.service";
import { AspfiyAdapter } from "../../src/services/providers/aspfiyAdapter";
import { MultiProviderRoutingEngine } from "../../src/services/multiProviderRoutingEngine";
import { syncFromStorage, syncToStorage } from "../../src/services/settingsStore";
import * as usersStore from "../../src/services/usersStore";
import * as walletsStore from "../../src/services/walletsStore";
import * as securityStore from "../../src/services/securityStore";
import * as notificationsStore from "../../src/services/notificationsStore";
import { EmailOtpService, SensitiveOtpPurpose } from "../services/emailOtp.service";
import { createClient } from "@supabase/supabase-js";
import { getSupabaseAdmin, createSupabaseUser, updateSupabaseUserPassword, updateSupabaseUserEmail, updateSupabaseUserMetadata, sanitizeSupabaseUrl, confirmSupabaseUser, validateSupabaseUserToken } from "../services/supabaseAdmin";
import { escapeHtml, safeTimingCompare, secureRandomId } from "../services/securityUtils";


import { PasskeyRepository, UserRepository, WalletRepository, AuditLogRepository } from "../turso/repositories";
import { executeTurso } from "../turso/client";

const router = express.Router();
const app = router;

// In-memory challenge store for WebAuthn with automatic cleanup
const webauthnChallenges = new Map<string, { challenge: string; expiresAt: number; userId?: string }>();

function setChallenge(key: string, challenge: string, userId?: string) {
  webauthnChallenges.set(key, { challenge, expiresAt: Date.now() + 5 * 60 * 1000, userId });
}

function verifyAndConsumeChallenge(key: string, challenge: string): boolean {
  if (!key || !challenge || typeof challenge !== "string") return false;
  const record = webauthnChallenges.get(key);
  if (!record) return false;
  webauthnChallenges.delete(key);
  if (record.expiresAt < Date.now()) return false;
  return safeTimingCompare(record.challenge, challenge);
}

// Supabase Status & Connection Diagnostic Endpoint
app.get("/api/auth/supabase-status", async (req, res) => {
  const rawUrl = (process.env.VITE_SUPABASE_URL || process.env.SUPABASE_URL || "").trim();
  const sanitizedUrl = sanitizeSupabaseUrl(rawUrl);
  const anonKey = (process.env.VITE_SUPABASE_ANON_KEY || process.env.SUPABASE_ANON_KEY || "").trim();
  const serviceKey = (process.env.SUPABASE_SERVICE_ROLE_KEY || "").trim();

  const isConfigured = Boolean(sanitizedUrl && anonKey && sanitizedUrl.startsWith("https://"));
  let connectionStatus = "NOT_CONFIGURED";
  let userCount = 0;
  let connectionError: string | null = null;

  if (isConfigured) {
    const admin = getSupabaseAdmin();
    if (admin) {
      try {
        const { data, error } = await admin.auth.admin.listUsers({ page: 1, perPage: 1 });
        if (error) {
          connectionStatus = "ERROR";
          connectionError = error.message;
        } else {
          connectionStatus = "CONNECTED";
          userCount = data?.users?.length || 0;
        }
      } catch (err: any) {
        connectionStatus = "ERROR";
        connectionError = err.message || "Connection failed";
      }
    } else {
      connectionStatus = "CONNECTED_ANON_ONLY";
    }
  }

  return res.json({
    success: true,
    isConfigured,
    sanitizedUrl: sanitizedUrl ? `${sanitizedUrl.slice(0, 18)}...supabase.co` : null,
    hasAnonKey: Boolean(anonKey),
    hasServiceKey: Boolean(serviceKey),
    connectionStatus,
    connectionError,
  });
});

// Centralized Supabase User Synchronization Endpoint
app.post("/api/auth/sync-supabase-user", async (req, res) => {
  const { id, uid, email, fullName, phoneNumber } = req.body;
  if (!email) {
    return res.status(400).json({ error: "Email is required" });
  }

  const resolvedUid = id || uid;
  if (!resolvedUid) {
    return res.status(400).json({ error: "Supabase User ID is required" });
  }

  const lowerEmail = String(email).toLowerCase().trim();

  // Verify caller identity via verified Supabase Bearer token or direct Supabase Admin record lookup for brand-new signups
  const bearerToken = extractAuthToken(req);
  const verifiedSupaSession = bearerToken ? await validateSupabaseUserToken(bearerToken) : null;

  if (verifiedSupaSession) {
    const tokenEmail = (verifiedSupaSession.email || "").toLowerCase().trim();
    if (verifiedSupaSession.uid !== resolvedUid && tokenEmail !== lowerEmail) {
      return res.status(403).json({ error: "Forbidden: Authenticated Supabase identity does not match requested profile." });
    }
  }

  let existingUser = await usersStore.getUserByEmail(lowerEmail);
  if (!existingUser) {
    existingUser = await usersStore.getUserById(resolvedUid);
  }

  if (!verifiedSupaSession) {
    if (existingUser) {
      return res.status(401).json({ error: "Authentication required to synchronize existing account." });
    }
    const admin = getSupabaseAdmin();
    let verifiedAdminUser = false;
    if (admin) {
      try {
        const { data, error } = await admin.auth.admin.getUserById(String(resolvedUid));
        if (!error && data?.user && (data.user.email || "").toLowerCase().trim() === lowerEmail) {
          verifiedAdminUser = true;
        }
      } catch {}
    }
    if (!verifiedAdminUser) {
      return res.status(401).json({ error: "Valid Supabase session proof is required to provision account." });
    }
  }

  const superAdminEmails = [SUPER_ADMIN_EMAIL].filter(Boolean);
  const isSuperAdminEmail = Boolean(verifiedSupaSession && lowerEmail && superAdminEmails.includes(lowerEmail));

  if (phoneNumber !== undefined && phoneNumber !== null && phoneNumber !== "") {
    if (typeof phoneNumber !== "string" || !/^0\d{10}$/.test(phoneNumber.trim())) {
      return res.status(400).json({ error: "Phone number must be exactly 11 digits and must start with 0." });
    }
    const cleanPhone = phoneNumber.trim();
    const existingPhone = await usersStore.getUserByPhone(cleanPhone);
    if (
      existingPhone &&
      existingPhone.email?.toLowerCase().trim() !== lowerEmail &&
      existingPhone.uid !== (existingUser?.uid || resolvedUid) &&
      existingPhone.id !== (existingUser?.id || resolvedUid)
    ) {
      return res.status(400).json({ error: '"phone number already linked to another account" change phone number' });
    }
  }

  if (existingUser) {
    const updates: any = {};
    if (isSuperAdminEmail) updates.role = "SUPER_ADMIN";
    if (resolvedUid) updates.uid = resolvedUid;
    if (fullName) updates.fullName = fullName;
    if (phoneNumber) updates.phoneNumber = phoneNumber;
    updates.isVerified = true;

    const updated = await usersStore.updateUser(existingUser.id || existingUser.uid || resolvedUid, updates);
    const targetUser = updated || existingUser;

    AuditLogRepository.recordLog({
      user_id: targetUser.uid || targetUser.id || resolvedUid,
      action: "USER_LOGIN",
      resource_type: "AUTH",
      status: "SUCCESS",
      details: `User ${lowerEmail} logged in successfully`,
      ip_address: (req.headers["x-forwarded-for"] as string) || req.ip || "127.0.0.1",
      user_agent: (req.headers["user-agent"] as string) || "Browser",
    }).catch(() => {});

    const { passwordHash, salt, transactionPinHash, ...safeUser } = targetUser;
    const hasPin = Boolean(targetUser.transactionPinHash || targetUser.hasTransactionPin);

    return res.json({
      user: {
        ...safeUser,
        hasTransactionPin: hasPin,
        pinRequiredForTransactions: Boolean(targetUser.pinRequiredForTransactions !== false && hasPin),
      },
    });
  }

  // Create new user entry - strictly prevent privilege escalation
  const targetRole = isSuperAdminEmail ? "SUPER_ADMIN" : "CUSTOMER";
  const refCode = (fullName || "USER").replace(/\s+/g, "").substring(0, 8).toUpperCase() + crypto.randomInt(100, 1000);

  const newUser = {
    id: resolvedUid,
    uid: resolvedUid,
    email: lowerEmail,
    fullName: fullName || lowerEmail.split("@")[0],
    phoneNumber: phoneNumber || "",
    role: targetRole,
    walletBalance: 0.0,
    referralCode: refCode,
    isVerified: Boolean(verifiedSupaSession),
    authProvider: "supabase",
    createdAt: new Date().toISOString(),
  };

  const created = await usersStore.createUser(newUser);

  AuditLogRepository.recordLog({
    user_id: resolvedUid,
    action: "USER_LOGIN",
    resource_type: "AUTH",
    status: "SUCCESS",
    details: `User ${lowerEmail} registered and logged in successfully`,
    ip_address: (req.headers["x-forwarded-for"] as string) || req.ip || "127.0.0.1",
    user_agent: (req.headers["user-agent"] as string) || "Browser",
  }).catch(() => {});

  const { passwordHash, salt, transactionPinHash, ...safeUser } = created;
  res.json({ user: safeUser });
});

app.post("/api/auth/check-email-exists", async (req, res) => {
  const { email } = req.body;
  if (!email) return res.status(400).json({ error: "Email is required" });
  const user = await usersStore.getUserByEmail(email.toLowerCase().trim());
  if (user) {
    return res.json({ exists: true, error: "email exist sign in instead" });
  }
  res.json({ exists: false });
});

app.post("/api/auth/check-phone-exists", async (req, res) => {
  const { phoneNumber, email, excludeUid } = req.body;
  if (!phoneNumber || typeof phoneNumber !== "string" || !/^0\d{10}$/.test(phoneNumber.trim())) {
    return res.status(400).json({ error: "Phone number must be exactly 11 digits and must start with 0." });
  }
  const cleanPhone = phoneNumber.trim();
  const user = await usersStore.getUserByPhone(cleanPhone);
  if (user) {
    if (email && user.email?.toLowerCase().trim() === email.toLowerCase().trim()) {
      return res.json({ exists: false });
    }
    if (excludeUid && (user.uid === excludeUid || user.id === excludeUid)) {
      return res.json({ exists: false });
    }
    return res.json({ exists: true, error: '"phone number already linked to another account" change phone number' });
  }
  res.json({ exists: false });
});

app.post("/api/auth/login", async (req, res) => {
  const { email, password } = req.body;
  if (!email || !password) {
    return res.status(400).json({ error: "Email and password are required" });
  }

  const lowerEmail = email.toLowerCase().trim();
  let user = await usersStore.getUserByEmail(lowerEmail);

  const superAdminEmails = [SUPER_ADMIN_EMAIL].filter(Boolean);
  const isSuperAdminEmail = Boolean(lowerEmail && superAdminEmails.includes(lowerEmail));

  // Maintenance Mode check for Website Login
  const db = readDB();
  const mDetails = getMaintenanceDetails(db);
  if (mDetails.maintenanceMode || mDetails.loginMaintenanceMode) {
    const isUserAdmin = isSuperAdminEmail || user?.role === "SUPER_ADMIN" || user?.role === "ADMIN" || user?.role === "SUB_ADMIN";
    if (!isUserAdmin) {
      return res.status(503).json({
        success: false,
        error: "Website login is currently under scheduled maintenance.",
        loginMaintenance: true,
        maintenance: mDetails,
        message: mDetails.maintenanceMessage || "Website login is currently undergoing scheduled maintenance. Administrators may log in via the Admin Portal."
      });
    }
  }

  if (isSuperAdminEmail) {
    if (!user) {
      if (!SUPER_ADMIN_PASSWORD || password !== SUPER_ADMIN_PASSWORD) {
        return res.status(401).json({ error: "incorrect password, try forgot password instead" });
      }
      const saHash = hashPassword(password);
      const saSalt = "";
      user = await usersStore.createUser({
        uid: "usr_sa_primary",
        email: lowerEmail,
        fullName: "Super Admin",
        phoneNumber: "+2348000000000",
        role: "SUPER_ADMIN",
        walletBalance: 0.0,
        referralCode: "SUPER1",
        passwordHash: saHash,
        salt: saSalt,
        isVerified: true,
        status: "ACTIVE",
        createdAt: new Date().toISOString(),
      });
    } else {
      const vResult = verifyPassword(password, user.passwordHash || "", user.salt);
      if (!vResult.match) {
        return res.status(401).json({ error: "incorrect password, try forgot password instead" });
      }
      const updateData: any = {
        role: "SUPER_ADMIN",
        isVerified: true,
        status: "ACTIVE",
      };
      if (vResult.needsUpgrade) {
        updateData.passwordHash = hashPassword(password);
      }
      user = await usersStore.updateUser(user.id || user.uid || "usr_sa_primary", updateData);
    }

    if (!user) {
      return res.status(500).json({ error: "Failed to login Super Admin account." });
    }

    const { passwordHash, salt, ...safeUser } = user;
    const saRole = (user.role as AdminRoleType) || "SUPER_ADMIN";
    const saToken = signAdminJwt({
      uid: user.uid || user.id || "usr_sa_primary",
      email: user.email || lowerEmail,
      role: saRole,
      permissions: ADMIN_ROLES_CONFIG[saRole]?.permissions || ["*"],
      expiresAt: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString(),
    });
    (safeUser as any).sessionToken = saToken;
    (safeUser as any).token = saToken;

    // ENFORCED TURSO SQL & db.json SYNC: Record Super Admin login event
    AuditLogRepository.recordLog({
      user_id: user.uid || user.id || "usr_sa_primary",
      admin_email: lowerEmail,
      action: "USER_LOGIN",
      resource_type: "AUTH",
      status: "SUCCESS",
      details: `Super Admin ${lowerEmail} logged in successfully`,
      ip_address: (req.headers["x-forwarded-for"] as string) || req.ip || "127.0.0.1",
      user_agent: (req.headers["user-agent"] as string) || "Browser",
    }).catch(() => {});

    return res.json({ user: safeUser, token: saToken, sessionToken: saToken });
  }

  if (!user) {
    // ENFORCED TURSO SQL & db.json SYNC: Record failed login (user not found)
    AuditLogRepository.recordLog({
      user_id: null,
      action: "USER_LOGIN_FAILED",
      resource_type: "AUTH",
      status: "FAILURE",
      details: `Failed login attempt: account ${lowerEmail} does not exist`,
      ip_address: (req.headers["x-forwarded-for"] as string) || req.ip || "127.0.0.1",
      user_agent: (req.headers["user-agent"] as string) || "Browser",
    }).catch(() => {});

    return res.status(404).json({ error: "check email and try again or sign up if not register before." });
  }

  // Validate hashed password securely with auto-upgrade support
  const vResult = verifyPassword(password, user.passwordHash || "", user.salt);
  if (!vResult.match) {
    // ENFORCED TURSO SQL & db.json SYNC: Record failed login (incorrect password)
    AuditLogRepository.recordLog({
      user_id: user?.uid || user?.id || null,
      action: "USER_LOGIN_FAILED",
      resource_type: "AUTH",
      status: "FAILURE",
      details: `Failed login attempt for ${lowerEmail}: incorrect password`,
      ip_address: (req.headers["x-forwarded-for"] as string) || req.ip || "127.0.0.1",
      user_agent: (req.headers["user-agent"] as string) || "Browser",
    }).catch(() => {});

    return res.status(401).json({ error: "incorrect password, try forgot password instead" });
  }

  if (vResult.needsUpgrade) {
    const newHash = hashPassword(password);
    await usersStore.updateUser(user.id || user.uid || "", { passwordHash: newHash });
  }

  // Ensure user is verified automatically without email verification link block
  if (!user.isVerified) {
    user.isVerified = true;
    await usersStore.updateUser(user.id || user.uid || "", { isVerified: true });
    if (user.uid || user.id) {
      confirmSupabaseUser(user.uid || user.id || lowerEmail).catch(() => {});
    }
  }

  // Return user profile with their assigned role
  const { passwordHash, salt, ...safeUser } = user;
  try {
    const userPasskeys = await PasskeyRepository.listByUserId(user.uid || user.id || "");
    (safeUser as any).hasPasskeys = userPasskeys.length > 0;
    (safeUser as any).isBiometricEnrolled = userPasskeys.length > 0;
  } catch {
    (safeUser as any).hasPasskeys = false;
    (safeUser as any).isBiometricEnrolled = false;
  }
  const userRole = (user.role as AdminRoleType) || "CUSTOMER";
  const userToken = signAdminJwt({
    uid: user.uid || user.id || "usr_user",
    email: user.email || lowerEmail,
    role: userRole as any,
    permissions: userRole === "SUPER_ADMIN" ? ["*"] : ((ADMIN_ROLES_CONFIG as any)[userRole]?.permissions || []),
    expiresAt: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString(),
  });
  (safeUser as any).sessionToken = userToken;
  (safeUser as any).token = userToken;

  // ENFORCED TURSO SQL & db.json SYNC: Record regular user login event
  AuditLogRepository.recordLog({
    user_id: user.uid || user.id,
    action: "USER_LOGIN",
    resource_type: "AUTH",
    status: "SUCCESS",
    details: `User ${lowerEmail} logged in successfully`,
    ip_address: (req.headers["x-forwarded-for"] as string) || req.ip || "127.0.0.1",
    user_agent: (req.headers["user-agent"] as string) || "Browser",
  }).catch(() => {});

  res.json({ user: safeUser, token: userToken, sessionToken: userToken });
});

app.post("/api/auth/register", async (req, res) => {
  const { email, fullName, phoneNumber, role, referralCode, password } = req.body;

  if (!email || !fullName || !password) {
    return res.status(400).json({ error: "Email, Full Name, and Password are required fields" });
  }

  const lowerEmail = email.toLowerCase().trim();
  const superAdminEmails = [SUPER_ADMIN_EMAIL].filter(Boolean);
  const isSuperAdminEmail = Boolean(lowerEmail && superAdminEmails.includes(lowerEmail));

  // Maintenance Mode check for Registration / Signup
  const db = readDB();
  const mDetails = getMaintenanceDetails(db);
  if (mDetails.maintenanceMode || mDetails.signupMaintenanceMode) {
    if (!isSuperAdminEmail) {
      return res.status(503).json({
        success: false,
        error: "User registration is currently under scheduled maintenance.",
        signupMaintenance: true,
        maintenance: mDetails,
        message: mDetails.maintenanceMessage || "New account registrations are temporarily suspended due to scheduled system maintenance."
      });
    }
  }

  // Block admin self-registration
  const adminRoles = ["SUPER_ADMIN", "ADMIN", "SUB_ADMIN", "STAFF", "FINANCE_MANAGER", "SUPPORT_OFFICER", "VERIFICATION_OFFICER", "READ_ONLY_AUDITOR"];
  if (role && adminRoles.includes(role.toUpperCase()) && !isSuperAdminEmail) {
    return res.status(400).json({
      error: "Admin self-registration is strictly blocked. Administrative access can only be assigned by the Super Admin."
    });
  }

  const targetRole = isSuperAdminEmail ? "SUPER_ADMIN" : "CUSTOMER";
  const initialVerified = true;

  const existing = await usersStore.getUserByEmail(lowerEmail);
  if (existing) {
    return res.status(400).json({ error: "email exist sign in instead" });
  }

  if (!phoneNumber || typeof phoneNumber !== "string" || !/^0\d{10}$/.test(phoneNumber.trim())) {
    return res.status(400).json({ error: "Phone number must be exactly 11 digits and must start with 0." });
  }
  const cleanPhone = phoneNumber.trim();

  const existingPhone = await usersStore.getUserByPhone(cleanPhone);
  if (existingPhone) {
    return res.status(400).json({ error: '"phone number already linked to another account" change phone number' });
  }

  // Create Supabase Auth user or fallback ID
  let userId: string;
  try {
    const supaUser = await createSupabaseUser({
      email: lowerEmail,
      password: password,
      user_metadata: { full_name: fullName, phone: cleanPhone },
    });
    if (supaUser?.id) {
      userId = supaUser.id;
    } else {
      userId = `usr_sb_${Date.now()}_${Math.floor(Math.random() * 1000)}`;
    }
  } catch (sbErr: any) {
    userId = `usr_sb_${Date.now()}_${Math.floor(Math.random() * 1000)}`;
  }

  const uid = userId;
  const refCode = fullName.replace(/\s+/g, "").substring(0, 8).toUpperCase() + Math.floor(100 + Math.random() * 900);

  // Check if referred by someone
  let referredBy = "";
  if (referralCode) {
    const allUsers = await usersStore.getAllUsers();
    const referrer = allUsers.find((u: any) => u.referralCode?.toUpperCase() === referralCode.toUpperCase());
    if (referrer) {
      referredBy = referrer.uid || referrer.id || "";
    }
  }

  // Hash password securely with bcrypt
  const userHash = hashPassword(password);
  const userSalt = "";

  const newUser = {
    id: uid,
    uid: uid,
    email: lowerEmail,
    fullName,
    phoneNumber: cleanPhone,
    role: targetRole,
    walletBalance: 0.0,
    referralCode: refCode,
    referredBy,
    passwordHash: userHash,
    salt: userSalt,
    isVerified: initialVerified,
    authProvider: "supabase",
    createdAt: new Date().toISOString(),
  };

  const created = await usersStore.createUser(newUser);

  // ENFORCED TURSO SQL & db.json SYNC: Record user registration event
  AuditLogRepository.recordLog({
    user_id: uid,
    action: "USER_REGISTRATION",
    resource_type: "AUTH",
    status: "SUCCESS",
    details: `New user registration: ${lowerEmail} (${fullName || ""})`,
    ip_address: (req.headers["x-forwarded-for"] as string) || req.ip || "127.0.0.1",
    user_agent: (req.headers["user-agent"] as string) || "Browser",
  }).catch(() => {});

  const { passwordHash: ph, salt: s, ...safeUser } = created;
  res.json({
    success: true,
    user: safeUser,
    needsEmailConfirmation: false,
  });
});

app.get("/api/auth/check-verification-status", async (req, res) => {
  const { email } = req.query;
  if (!email) {
    return res.status(400).json({ error: "Email is required" });
  }

  const user = await usersStore.getUserByEmail(String(email).toLowerCase().trim());

  if (!user) {
    return res.status(404).json({ error: "User profile not found." });
  }

  const authCheck = await verifyUserOrAdminSession(req, user.uid || user.id);
  if (authCheck.authorized && user.isVerified === true) {
    const { passwordHash, salt, transactionPinHash, ...safeUser } = user;
    return res.json({ isVerified: true, user: safeUser });
  }

  return res.json({ isVerified: Boolean(user.isVerified) });
});

app.post("/api/auth/verify-account-now", async (req, res) => {
  const { email } = req.body;
  if (!email) {
    return res.status(400).json({ error: "Email address is required." });
  }

  const cleanEmail = String(email).toLowerCase().trim();
  const user = await usersStore.getUserByEmail(cleanEmail);

  if (!user) {
    return res.status(404).json({ error: "User profile not found." });
  }

  const role = String(user.role || "").toUpperCase();
  if (role === "SUPER_ADMIN" || role === "ADMIN" || role === "SUB_ADMIN") {
    return res.status(403).json({ error: "Administrator accounts cannot use automated confirmation." });
  }

  const admin = getSupabaseAdmin();
  if (!admin) {
    return res.status(503).json({ error: "Verification service unavailable." });
  }

  let confirmedInSupabase = false;
  if (user.uid && /^[0-9a-f-]{36}$/i.test(user.uid)) {
    confirmedInSupabase = await confirmSupabaseUser(user.uid);
  }
  if (!confirmedInSupabase) {
    confirmedInSupabase = await confirmSupabaseUser(cleanEmail);
  }
  if (!confirmedInSupabase) {
    return res.status(404).json({ error: "Verification target not found in authentication provider." });
  }

  await usersStore.updateUser(user.id || user.uid || "", { isVerified: true });
  return res.json({ success: true, isVerified: true });
});

app.post("/api/auth/resend-verification", async (req, res) => {
  const { email } = req.body;
  if (!email) {
    return res.status(400).json({ error: "Email address is required." });
  }

  const user = await usersStore.getUserByEmail(email.toLowerCase().trim());

  if (!user) {
    return res.status(404).json({ error: "No registered account found with this email." });
  }

  if (user.isVerified === true) {
    return res.status(400).json({ error: "This email address is already verified. Please sign in." });
  }

  res.json({
    success: true,
    message: "Verification is managed by Supabase Authentication.",
  });
});

app.post("/api/auth/forgot-password", async (req, res) => {
  const { email } = req.body;
  if (!email) {
    return res.status(400).json({ error: "Email address is required" });
  }

  const cleanEmail = email.toLowerCase().trim();
  const user = await usersStore.getUserByEmail(cleanEmail);

  if (!user) {
    return res.status(404).json({ error: "email not found or not registered, register instead" });
  }

  // Generate cryptographically random high-entropy token and 6-digit verification code
  const token = crypto.randomBytes(24).toString("hex");
  const otpCode = crypto.randomInt(100000, 1000000).toString();
  const expires = Date.now() + 2 * 3600000; // 2 hours validity

  const targetUid = user.id || user.uid || "";
  await usersStore.updateUser(targetUid, {
    resetToken: token,
    resetTokenExpires: expires,
    resetOtp: otpCode,
  });

  try {
    await executeTurso(
      `UPDATE users SET reset_token = ?, reset_token_expires = ?, reset_otp = ?, updated_at = ? WHERE uid = ? OR id = ? OR lower(email) = lower(?);`,
      [token, expires, otpCode, new Date().toISOString(), targetUid, targetUid, cleanEmail]
    );
  } catch (tursoErr) {
    console.warn("[ForgotPassword] Turso immediate write note:", tursoErr);
  }

  const safeFullName = escapeHtml(user.fullName || "User");
  const safeEmail = escapeHtml(cleanEmail);

  let emailSent = false;
  try {
    const emailResult = await sendPlatformEmail({
      to: cleanEmail,
      subject: "SmartLink Account Password Reset - Action Required",
      html: `
        <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; max-width: 600px; margin: 0 auto; padding: 24px; color: #1e293b; background-color: #ffffff; border: 1px solid #e2e8f0; border-radius: 16px;">
          <div style="text-align: center; margin-bottom: 24px;">
            <h1 style="color: #0F2D5C; font-size: 24px; font-weight: 800; margin: 0;">SmartLink NG</h1>
            <p style="color: #64748b; font-size: 13px; margin: 4px 0 0 0;">Secure Digital Services &amp; Payments</p>
          </div>

          <div style="background-color: #f8fafc; border-radius: 12px; padding: 20px; border: 1px solid #e2e8f0; margin-bottom: 24px;">
            <h2 style="color: #0F2D5C; font-size: 18px; margin-top: 0; margin-bottom: 12px;">Password Reset Request</h2>
            <p style="font-size: 14px; line-height: 1.6; color: #334155; margin-bottom: 16px;">
              Hello <strong>${safeFullName}</strong>,<br/>
              We received a request to reset the password for your SmartLink account (<strong>${safeEmail}</strong>).
            </p>

            <div style="margin: 24px 0; padding: 16px; background-color: #ffffff; border-radius: 8px; border: 1px dashed #cbd5e1; text-align: center;">
              <p style="font-size: 12px; color: #64748b; margin: 0 0 8px 0; text-transform: uppercase; font-weight: 600; letter-spacing: 0.5px;">Enter this 6-digit reset code:</p>
              <div style="font-size: 28px; font-weight: 800; letter-spacing: 6px; color: #0F2D5C; font-family: monospace;">
                ${otpCode}
              </div>
            </div>
          </div>

          <div style="border-top: 1px solid #e2e8f0; padding-top: 16px; font-size: 12px; color: #94a3b8; line-height: 1.5;">
            <p style="margin: 0 0 8px 0;">This password reset code will expire in <strong>2 hours</strong>.</p>
            <p style="margin: 0;">If you did not request this password reset, no action is needed. Your account remains secure.</p>
          </div>
        </div>
      `,
    });
    emailSent = emailResult.success;
  } catch (mailErr) {
    console.error("[ForgotPassword] Email dispatch error:", mailErr);
    emailSent = false;
  }

  // Create in-app notification record for audit (never store OTP code in notifications)
  try {
    const notifMsg = "A 6-digit password reset verification code was dispatched to your email address (valid for 2 hours).";
    await notificationsStore.createNotification({
      id: secureRandomId("notif_"),
      userId: user.id || user.uid || "",
      userEmail: cleanEmail,
      title: "Password Reset Requested",
      message: notifMsg,
      category: "SECURITY",
      priority: "High",
      status: "Sent",
      body: notifMsg,
      createdAt: new Date().toISOString(),
    });
  } catch (notifErr) {
    console.error("[ForgotPassword] Notification dispatch error:", notifErr);
  }

  res.json({
    success: true,
    message: "Your 6-digit password reset code has been sent to your email address. Please check your inbox and spam folder.",
    email: cleanEmail,
    emailDispatched: emailSent,
  });
});

app.post("/api/auth/reset-password", async (req, res) => {
  const rawToken = (req.body.token || req.body.code || req.body.oobCode || req.body.resetToken || req.body.otp || req.body.normalizedCode || "").toString().trim();
  const password = (req.body.password || req.body.newPassword || "").toString();
  const email = (req.body.email || "").toString().toLowerCase().trim();

  if (!rawToken || !password) {
    return res.status(400).json({ error: "Reset code/token and new password are required fields" });
  }

  if (password.length < 6) {
    return res.status(400).json({ error: "Password must be at least 6 characters long for security compliance" });
  }

  const cleanToken = rawToken.replace(/[\s-]+/g, "").trim();
  const now = Date.now();
  let user: any = null;

  // Path A: Cryptographically verified Supabase recovery session via Bearer token
  if (rawToken === "supabase_session" || cleanToken === "supabase_session") {
    const bearer = extractAuthToken(req);
    if (!bearer) {
      return res.status(401).json({ error: "A valid recovery session token is required to reset your password." });
    }
    const verifiedSupa = await validateSupabaseUserToken(bearer);
    if (!verifiedSupa || !verifiedSupa.uid) {
      return res.status(401).json({ error: "Your recovery session has expired or is invalid. Please request a new password reset link." });
    }
    const supaEmail = (verifiedSupa.email || "").toLowerCase().trim();
    if (email && supaEmail && email !== supaEmail) {
      return res.status(403).json({ error: "Recovery session does not match the requested email address." });
    }
    user = (supaEmail ? await usersStore.getUserByEmail(supaEmail) : null) || (await usersStore.getUserById(verifiedSupa.uid));
    if (!user) {
      return res.status(404).json({ error: "Account not found for recovery session." });
    }
  } else {
    // Path B: Timing-safe comparison of emailed OTP (requires email) or high-entropy hex resetToken
    if (email) {
      const directUser = await usersStore.getUserByEmail(email);
      if (directUser) {
        const storedOtp = directUser.resetOtp ? String(directUser.resetOtp).replace(/[\s-]+/g, "").trim() : "";
        const storedToken = directUser.resetToken ? String(directUser.resetToken).replace(/[\s-]+/g, "").trim() : "";
        const isOtpMatch = Boolean(storedOtp && (safeTimingCompare(storedOtp, cleanToken) || safeTimingCompare(storedOtp, rawToken)));
        const isTokenMatch = Boolean(storedToken && (safeTimingCompare(storedToken, cleanToken) || safeTimingCompare(storedToken, rawToken)));
        const notExpired = Boolean(directUser.resetTokenExpires && Number(directUser.resetTokenExpires) > now);

        if ((isOtpMatch || isTokenMatch) && notExpired) {
          user = directUser;
        } else if (isOtpMatch || isTokenMatch) {
          return res.status(400).json({ error: "The reset code has expired. Please request a new code from the forgot password page." });
        }
      }
    } else if (cleanToken.length >= 32) {
      // Allow high-entropy reset link tokens without requiring email in payload
      const allUsers = await usersStore.getAllUsers();
      for (const u of allUsers) {
        const storedToken = u.resetToken ? String(u.resetToken).replace(/[\s-]+/g, "").trim() : "";
        const isTokenMatch = Boolean(storedToken && (safeTimingCompare(storedToken, cleanToken) || safeTimingCompare(storedToken, rawToken)));
        const notExpired = Boolean(u.resetTokenExpires && Number(u.resetTokenExpires) > now);

        if (isTokenMatch && notExpired) {
          user = u;
          break;
        }
      }
    } else {
      return res.status(400).json({ error: "Email address is required when resetting with a 6-digit verification code." });
    }
  }

  if (!user) {
    return res.status(400).json({ error: "The reset code or link is invalid, already used, or has expired. Please request a new code." });
  }

  const newHash = hashPassword(password);
  const uid = user.id || user.uid || "";

  // 1. Update user store & db.json
  await usersStore.updateUser(uid, {
    passwordHash: newHash,
    salt: "",
    resetToken: "",
    resetTokenExpires: 0,
    resetOtp: "",
  });

  // 2. Direct Turso SQL update to ensure immediate database consistency
  try {
    await executeTurso(
      `UPDATE users SET password_hash = ?, salt = '', reset_token = '', reset_token_expires = 0, reset_otp = '', updated_at = ? WHERE uid = ? OR id = ? OR lower(email) = lower(?);`,
      [newHash, new Date().toISOString(), uid, uid, user.email || email]
    );
  } catch (sqlErr) {
    console.warn("[ResetPassword] Direct SQL update note:", sqlErr);
  }

  // 3. Keep Supabase Auth in sync
  try {
    const supaAdmin = getSupabaseAdmin();
    if (supaAdmin) {
      let supaUid = uid;
      if (!supaUid || !supaUid.includes("-")) {
        const { data: supaUsers } = await supaAdmin.auth.admin.listUsers();
        const found = supaUsers?.users?.find((u: any) => u.email?.toLowerCase() === (user.email || email).toLowerCase());
        if (found) supaUid = (found as any).id;
      }
      if (supaUid) {
        await supaAdmin.auth.admin.updateUserById(supaUid, { password });
      }
    }
  } catch (supaErr) {
    console.warn("[ResetPassword] Supabase sync note:", supaErr);
  }

  // 4. ENFORCED TURSO SQL & db.json SYNC: Record password reset completion event
  AuditLogRepository.recordLog({
    user_id: user?.uid || user?.id || null,
    action: "PASSWORD_RESET",
    resource_type: "AUTH",
    status: "SUCCESS",
    details: `Password reset successfully completed for ${user?.email || email}`,
    ip_address: (req.headers["x-forwarded-for"] as string) || req.ip || "127.0.0.1",
    user_agent: (req.headers["user-agent"] as string) || "Browser",
  }).catch(() => {});

  res.json({
    success: true,
    message: "Your password has been successfully updated. You can now log in with your new password.",
  });
});

// =========================================================================
// SENSITIVE ACCOUNT CHANGES — EMAIL OTP VERIFICATION ENDPOINTS
// =========================================================================

/**
 * Request 6-Digit Email OTP for Sensitive Account Actions
 * Requires authenticated session; never trusts client-controlled identity.
 */
app.post("/api/auth/otp/request", async (req, res) => {
  const { purpose, targetValue } = req.body;

  const validPurposes: SensitiveOtpPurpose[] = [
    "CHANGE_PASSWORD",
    "CHANGE_EMAIL",
    "CHANGE_PHONE",
    "CHANGE_PIN",
    "TOGGLE_PIN_REQUIREMENT",
    "CHANGE_SECURITY_SETTINGS",
    "CHANGE_ACCOUNT_INFO",
    "CHANGE_USER_PRIVILEGES",
    "CRITICAL_ADMIN_OPERATION",
  ];

  if (!purpose || !validPurposes.includes(purpose)) {
    return res.status(400).json({
      success: false,
      error: "Invalid or missing purpose. Must be a valid SensitiveActionPurpose.",
    });
  }

  // Authorize session strictly
  const authCheck = await verifyUserOrAdminSession(req, req.body?.userId);
  if (!authCheck.authorized || !authCheck.authenticatedUid) {
    return res.status(401).json({
      success: false,
      error: authCheck.reason || "Authentication required to perform sensitive operations.",
    });
  }

  const userId = authCheck.authenticatedUid;
  const user = await usersStore.getUserById(userId);
  if (!user || !user.email) {
    return res.status(404).json({
      success: false,
      error: "User record or registered email address not found.",
    });
  }

  // Pre-validation for target values
  if (purpose === "CHANGE_EMAIL") {
    if (!targetValue || typeof targetValue !== "string" || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(targetValue.trim())) {
      return res.status(400).json({ success: false, error: "A valid new email address is required." });
    }
    const cleanTargetEmail = targetValue.trim().toLowerCase();
    if (cleanTargetEmail === user.email.toLowerCase().trim()) {
      return res.status(400).json({ success: false, error: "New email cannot be identical to your current email address." });
    }
    const existing = await usersStore.getUserByEmail(cleanTargetEmail);
    if (existing && existing.uid !== userId && existing.id !== userId) {
      return res.status(400).json({ success: false, error: "This email address is already registered to another account." });
    }
  }

  if (purpose === "CHANGE_PHONE") {
    if (!targetValue || typeof targetValue !== "string" || !/^0\d{10}$/.test(targetValue.trim())) {
      return res.status(400).json({ success: false, error: "Phone number must be exactly 11 digits and begin with 0 (e.g., 08012345678)." });
    }
    const cleanPhone = targetValue.trim();
    if (cleanPhone === (user.phoneNumber || "").trim()) {
      return res.status(400).json({ success: false, error: "New phone number cannot be identical to your current phone number." });
    }
    const existingPhone = await usersStore.getUserByPhone(cleanPhone);
    if (existingPhone && existingPhone.uid !== userId && existingPhone.id !== userId) {
      return res.status(400).json({ success: false, error: "This phone number is already registered to another account." });
    }
  }

  if (purpose === "CHANGE_PIN") {
    if (targetValue && (typeof targetValue !== "string" || !/^\d{4}$/.test(targetValue.trim()))) {
      return res.status(400).json({ success: false, error: "Transaction PIN must be exactly 4 digits." });
    }
  }

  const result = await EmailOtpService.requestOtp({
    userId,
    userEmail: user.email,
    purpose,
    targetValue,
    ipAddress: req.ip || req.socket?.remoteAddress,
  });

  if (!result.success) {
    return res.status(result.status || 400).json(result);
  }

  res.json(result);
});

/**
 * Verify 6-Digit Email OTP and Complete Sensitive Account Action
 * Enforces one-time use, attempt counters, and timing-safe comparisons.
 */
app.post("/api/auth/otp/verify-and-change", async (req, res) => {
  const { purpose, otp, payload } = req.body;

  if (!purpose || !otp || !payload) {
    return res.status(400).json({
      success: false,
      error: "Missing required fields: purpose, 6-digit OTP, and payload are required.",
    });
  }

  // Authorize session strictly
  const authCheck = await verifyUserOrAdminSession(req, req.body?.userId);
  if (!authCheck.authorized || !authCheck.authenticatedUid) {
    return res.status(401).json({
      success: false,
      error: authCheck.reason || "Authentication session expired. Please sign in again.",
    });
  }

  const userId = authCheck.authenticatedUid;
  const user = await usersStore.getUserById(userId);
  if (!user) {
    return res.status(404).json({ success: false, error: "User account not found." });
  }

  // Validate payload before consuming OTP
  if (purpose === "CHANGE_PASSWORD") {
    const { newPassword } = payload;
    if (!newPassword || typeof newPassword !== "string" || newPassword.length < 6) {
      return res.status(400).json({
        success: false,
        error: "New password must be at least 6 characters long.",
      });
    }

    const verifyRes = EmailOtpService.verifyOtp({
      userId,
      purpose,
      otp,
    });

    if (!verifyRes.success) {
      return res.status(verifyRes.status || 400).json({
        success: false,
        error: verifyRes.error || "Invalid verification code.",
      });
    }

    // Update password hash locally
    const newHash = hashPassword(newPassword);
    const updated = await usersStore.updateUser(userId, {
      passwordHash: newHash,
      salt: "",
      updatedAt: new Date().toISOString(),
    });

    // Update in Supabase Auth if applicable
    await updateSupabaseUserPassword(userId, newPassword);

    // Audit notification
    try {
      await notificationsStore.createNotification({
        id: `notif_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`,
        userId,
        userEmail: user.email,
        title: "Account Password Changed",
        message: "Your account password was successfully updated after email OTP verification.",
        category: "SECURITY",
        priority: "High",
        status: "Sent",
        body: "Your account password was successfully changed. If this wasn't you, contact support immediately.",
        createdAt: new Date().toISOString(),
      });
    } catch {}

    const { passwordHash: ph, salt: s, ...safeUser } = updated || user;
    return res.json({
      success: true,
      message: "Password has been successfully updated.",
      user: safeUser,
    });
  }

  if (purpose === "CHANGE_EMAIL") {
    const { newEmail } = payload;
    if (!newEmail || typeof newEmail !== "string" || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(newEmail.trim())) {
      return res.status(400).json({ success: false, error: "Valid new email address is required." });
    }
    const cleanNewEmail = newEmail.trim().toLowerCase();

    const verifyRes = EmailOtpService.verifyOtp({
      userId,
      purpose,
      otp,
      targetValue: cleanNewEmail,
    });

    if (!verifyRes.success) {
      return res.status(verifyRes.status || 400).json({
        success: false,
        error: verifyRes.error || "Invalid verification code.",
      });
    }

    // Re-verify uniqueness
    const existing = await usersStore.getUserByEmail(cleanNewEmail);
    if (existing && existing.uid !== userId && existing.id !== userId) {
      return res.status(400).json({ success: false, error: "This email address is already linked to another account." });
    }

    const updated = await usersStore.updateUser(userId, {
      email: cleanNewEmail,
      updatedAt: new Date().toISOString(),
    });

    // Update in Supabase Auth if applicable
    await updateSupabaseUserEmail(userId, cleanNewEmail);

    // Audit notification
    try {
      await notificationsStore.createNotification({
        id: `notif_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`,
        userId,
        userEmail: cleanNewEmail,
        title: "Registered Email Changed",
        message: `Your account email address was changed to ${cleanNewEmail} via email OTP verification.`,
        category: "SECURITY",
        priority: "High",
        status: "Sent",
        body: `Your registered email has been updated to ${cleanNewEmail}.`,
        createdAt: new Date().toISOString(),
      });
    } catch {}

    const { passwordHash: ph, salt: s, ...safeUser } = updated || user;
    return res.json({
      success: true,
      message: `Your email address has been successfully updated to ${cleanNewEmail}.`,
      user: safeUser,
    });
  }

  if (purpose === "CHANGE_PHONE") {
    const { newPhoneNumber } = payload;
    if (!newPhoneNumber || typeof newPhoneNumber !== "string" || !/^0\d{10}$/.test(newPhoneNumber.trim())) {
      return res.status(400).json({
        success: false,
        error: "Phone number must be exactly 11 digits and start with 0.",
      });
    }
    const cleanPhone = newPhoneNumber.trim();

    const verifyRes = EmailOtpService.verifyOtp({
      userId,
      purpose,
      otp,
      targetValue: cleanPhone,
    });

    if (!verifyRes.success) {
      return res.status(verifyRes.status || 400).json({
        success: false,
        error: verifyRes.error || "Invalid verification code.",
      });
    }

    // Re-verify uniqueness
    const existingPhone = await usersStore.getUserByPhone(cleanPhone);
    if (existingPhone && existingPhone.uid !== userId && existingPhone.id !== userId) {
      return res.status(400).json({ success: false, error: "This phone number is already registered to another account." });
    }

    const updated = await usersStore.updateUser(userId, {
      phoneNumber: cleanPhone,
      updatedAt: new Date().toISOString(),
    });

    // Update in Supabase Auth user_metadata
    await updateSupabaseUserMetadata(userId, { phoneNumber: cleanPhone });

    // Audit notification
    try {
      await notificationsStore.createNotification({
        id: `notif_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`,
        userId,
        userEmail: user.email,
        title: "Phone Number Updated",
        message: `Your account phone number was successfully updated to ${cleanPhone}.`,
        category: "SECURITY",
        priority: "High",
        status: "Sent",
        body: `Phone number updated to ${cleanPhone}.`,
        createdAt: new Date().toISOString(),
      });
    } catch {}

    const { passwordHash: ph, salt: s, ...safeUser } = updated || user;
    return res.json({
      success: true,
      message: `Phone number successfully updated to ${cleanPhone}.`,
      user: safeUser,
    });
  }

  if (purpose === "CHANGE_PIN") {
    const { newPin } = payload;
    if (!newPin || typeof newPin !== "string" || !/^\d{4}$/.test(newPin.trim())) {
      return res.status(400).json({
        success: false,
        error: "Transaction PIN must be exactly 4 digits.",
      });
    }
    const cleanPin = newPin.trim();

    const verifyRes = EmailOtpService.verifyOtp({
      userId,
      purpose,
      otp,
      targetValue: cleanPin,
    });

    if (!verifyRes.success) {
      return res.status(verifyRes.status || 400).json({
        success: false,
        error: verifyRes.error || "Invalid verification code.",
      });
    }

    // Hash the 4-digit PIN securely
    const pinHash = hashPassword(cleanPin);
    const updated = await usersStore.updateUser(userId, {
      transactionPinHash: pinHash,
      hasTransactionPin: true,
      pinRequiredForTransactions: true,
      updatedAt: new Date().toISOString(),
    });

    // Audit notification
    try {
      await notificationsStore.createNotification({
        id: secureRandomId("notif_"),
        userId,
        userEmail: user.email,
        title: "Transaction PIN Configured",
        message: "Your 4-digit Transaction Authorization PIN was successfully configured/updated.",
        category: "SECURITY",
        priority: "High",
        status: "Sent",
        body: "Your 4-digit Transaction Authorization PIN was updated. Keep your PIN private.",
        createdAt: new Date().toISOString(),
      });
    } catch {}

    const { passwordHash: ph, salt: s, transactionPinHash: tph, ...safeUser } = updated || user;
    return res.json({
      success: true,
      message: "Transaction PIN successfully updated and secured.",
      user: {
        ...safeUser,
        hasTransactionPin: true,
        pinRequiredForTransactions: true,
      },
    });
  }

  if (purpose === "TOGGLE_PIN_REQUIREMENT") {
    const pinRequired = typeof payload.pinRequiredForTransactions === "boolean" ? payload.pinRequiredForTransactions : true;
    const { newPin } = payload;

    const verifyRes = EmailOtpService.verifyOtp({
      userId,
      purpose,
      otp,
      targetValue: String(pinRequired),
    });

    if (!verifyRes.success) {
      return res.status(verifyRes.status || 400).json({
        success: false,
        error: verifyRes.error || "Invalid verification code.",
      });
    }

    let extraUpdates: any = {};
    if (newPin && typeof newPin === "string" && /^\d{4}$/.test(newPin.trim())) {
      extraUpdates = {
        transactionPinHash: hashPassword(newPin.trim()),
        hasTransactionPin: true,
      };
    }

    const updated = await usersStore.updateUser(userId, {
      pinRequiredForTransactions: pinRequired,
      ...extraUpdates,
      updatedAt: new Date().toISOString(),
    });

    // Audit notification
    try {
      await notificationsStore.createNotification({
        id: `notif_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`,
        userId,
        userEmail: user.email,
        title: `Transaction PIN Requirement ${pinRequired ? "Enabled" : "Disabled"}`,
        message: `Your account security was updated: Transaction PIN is now ${pinRequired ? "required" : "optional"} for debit transactions and transfers.`,
        category: "SECURITY",
        priority: "High",
        status: "Sent",
        body: `Transaction authorization PIN requirement was toggled to ${pinRequired ? "ON" : "OFF"}.`,
        createdAt: new Date().toISOString(),
      });
    } catch {}

    const { passwordHash: ph, salt: s, transactionPinHash: tph, ...safeUser } = updated || user;
    return res.json({
      success: true,
      message: `Transaction PIN requirement successfully turned ${pinRequired ? "ON" : "OFF"}.`,
      user: {
        ...safeUser,
        hasTransactionPin: Boolean((updated || user).transactionPinHash || (updated || user).hasTransactionPin),
        pinRequiredForTransactions: pinRequired,
      },
    });
  }

  if (purpose === "CHANGE_ACCOUNT_INFO") {
    const { fullName } = payload;
    const verifyRes = EmailOtpService.verifyOtp({
      userId,
      purpose,
      otp,
    });

    if (!verifyRes.success) {
      return res.status(verifyRes.status || 400).json({
        success: false,
        error: verifyRes.error || "Invalid verification code.",
      });
    }

    const updated = await usersStore.updateUser(userId, {
      fullName: fullName || user.fullName,
      updatedAt: new Date().toISOString(),
    });

    const ticketResult = EmailOtpService.createHighRiskTicket({
      userId,
      userEmail: user.email,
      purpose: "CHANGE_ACCOUNT_INFO",
      ipAddress: req.ip || req.socket?.remoteAddress,
    });

    const { passwordHash: ph, salt: s, ...safeUser } = updated || user;
    return res.json({
      success: true,
      message: "Account information updated successfully.",
      user: safeUser,
      highRiskTicket: ticketResult.ticket,
      expiresInSeconds: ticketResult.expiresInSeconds,
    });
  }

  if (purpose === "CHANGE_SECURITY_SETTINGS" || purpose === "CHANGE_USER_PRIVILEGES" || purpose === "CRITICAL_ADMIN_OPERATION") {
    const verifyRes = EmailOtpService.verifyOtp({
      userId,
      purpose,
      otp,
    });

    if (!verifyRes.success) {
      return res.status(verifyRes.status || 400).json({
        success: false,
        error: verifyRes.error || "Invalid verification code.",
      });
    }

    const ticketResult = EmailOtpService.createHighRiskTicket({
      userId,
      userEmail: user.email,
      purpose,
      ipAddress: req.ip || req.socket?.remoteAddress,
    });

    return res.json({
      success: true,
      message: "Security authorization confirmed.",
      highRiskTicket: ticketResult.ticket,
      expiresInSeconds: ticketResult.expiresInSeconds,
    });
  }

  return res.status(400).json({ success: false, error: "Unhandled sensitive action purpose." });
});

/**
 * Step-Up Security Verification Endpoint
 * Allows users/administrators to obtain a short-lived high-risk authorization ticket
 * by either verifying an email OTP or re-authenticating with their current password.
 */
app.post("/api/auth/step-up/verify", async (req, res) => {
  const { purpose, otp, password, targetValue } = req.body;

  if (!purpose) {
    return res.status(400).json({
      success: false,
      error: "Purpose is required for step-up verification.",
    });
  }

  const authCheck = await verifyUserOrAdminSession(req, req.body?.userId);
  if (!authCheck.authorized || !authCheck.authenticatedUid) {
    return res.status(401).json({
      success: false,
      error: authCheck.reason || "Active session required for step-up authorization.",
    });
  }

  const userId = authCheck.authenticatedUid;
  const user = await usersStore.getUserById(userId);
  if (!user || !user.email) {
    return res.status(404).json({ success: false, error: "Authenticated user record not found." });
  }

  // 1. Verify via OTP if provided
  if (otp && typeof otp === "string" && otp.trim()) {
    const verifyRes = EmailOtpService.verifyOtp({
      userId,
      purpose,
      otp: otp.trim(),
      targetValue,
    });

    if (!verifyRes.success) {
      return res.status(verifyRes.status || 400).json({
        success: false,
        error: verifyRes.error || "Invalid verification code.",
      });
    }

    const ticketResult = EmailOtpService.createHighRiskTicket({
      userId,
      userEmail: user.email,
      purpose,
      ipAddress: req.ip || req.socket?.remoteAddress,
    });

    return res.json({
      success: true,
      message: "Step-up authorization confirmed via OTP.",
      highRiskTicket: ticketResult.ticket,
      expiresInSeconds: ticketResult.expiresInSeconds,
    });
  }

  // 2. Verify via Password re-authentication if provided
  if (password && typeof password === "string" && password.trim()) {
    let passwordValid = false;

    // Check local bcrypt hash first
    if (user.passwordHash) {
      const vResult = verifyPassword(password, user.passwordHash, user.salt || "");
      if (vResult.match) {
        passwordValid = true;
      }
    }

    // Check super admin password from environment variable if configured
    if (!passwordValid && SUPER_ADMIN_EMAIL && SUPER_ADMIN_PASSWORD && user.email.toLowerCase().trim() === SUPER_ADMIN_EMAIL) {
      if (safeTimingCompare(password, SUPER_ADMIN_PASSWORD)) {
        passwordValid = true;
      }
    }

    if (!passwordValid) {
      return res.status(401).json({
        success: false,
        error: "Incorrect password. Re-authentication failed.",
      });
    }

    const ticketResult = EmailOtpService.createHighRiskTicket({
      userId,
      userEmail: user.email,
      purpose,
      ipAddress: req.ip || req.socket?.remoteAddress,
    });

    return res.json({
      success: true,
      message: "Step-up authorization confirmed via re-authentication.",
      highRiskTicket: ticketResult.ticket,
      expiresInSeconds: ticketResult.expiresInSeconds,
    });
  }

  return res.status(400).json({
    success: false,
    error: "A valid 6-digit verification OTP code or current account password is required for step-up authorization.",
  });
});

app.get("/api/auth/profile", async (req, res) => {
  let uid = (req.query.uid as string) || (req.query.userId as string) || "";
  const authCheck = await verifyUserOrAdminSession(req, uid);

  if (!uid && authCheck.authorized && authCheck.authenticatedUid) {
    uid = authCheck.authenticatedUid;
  }

  if (!uid) {
    return res.status(400).json({ error: "User ID is required" });
  }

  if (!authCheck.authorized) {
    return res.status(403).json({ error: authCheck.reason || "Forbidden" });
  }

  const user = await usersStore.getUserById(uid as string);
  if (!user) return res.status(404).json({ error: "User not found" });

  // Resolve authoritative live wallet balance directly from Turso SQL Database
  let liveWalletBal = typeof user.walletBalance === "number" ? user.walletBalance : 0;
  try {
    const tursoWal = await WalletRepository.findByUserId(uid as string);
    if (tursoWal && typeof tursoWal.balance === "number") {
      liveWalletBal = Number(tursoWal.balance);
    } else {
      const tursoUser = await UserRepository.findByUid(uid as string);
      if (tursoUser && typeof tursoUser.wallet_balance === "number") {
        liveWalletBal = Number(tursoUser.wallet_balance);
      }
    }
  } catch {}

  const { passwordHash, salt, transactionPinHash, ...safeUser } = user;
  safeUser.walletBalance = liveWalletBal;
  (safeUser as any).wallet_balance = liveWalletBal;
  const hasPin = Boolean(user.transactionPinHash || user.hasTransactionPin);

  res.json({
    user: {
      ...safeUser,
      hasTransactionPin: hasPin,
      pinRequiredForTransactions: Boolean(user.pinRequiredForTransactions !== false && hasPin),
    },
  });
});

// Verify 4-Digit Transaction PIN
app.post("/api/auth/verify-pin", async (req, res) => {
  const { pin, userId } = req.body || {};
  const authCheck = await verifyUserOrAdminSession(req, userId);
  if (!authCheck.authorized || !authCheck.authenticatedUid) {
    return res.status(401).json({
      success: false,
      error: authCheck.reason || "Authentication required to verify transaction PIN.",
    });
  }

  const user = await usersStore.getUserById(authCheck.authenticatedUid);
  if (!user) {
    return res.status(404).json({ success: false, error: "User account not found." });
  }

  if (!user.transactionPinHash || user.pinRequiredForTransactions === false) {
    return res.json({
      success: true,
      pinRequired: false,
      message: "Transaction PIN is not required for this account.",
    });
  }

  if (!pin || typeof pin !== "string" || !/^\d{4}$/.test(pin.trim())) {
    return res.status(400).json({
      success: false,
      pinRequired: true,
      error: "Please enter a valid 4-digit Transaction PIN.",
    });
  }

  const vResult = verifyPassword(pin.trim(), user.transactionPinHash, user.salt || "");
  if (!vResult.match) {
    return res.status(401).json({
      success: false,
      pinRequired: true,
      error: "Incorrect 4-digit Transaction PIN.",
    });
  }

  return res.json({
    success: true,
    pinRequired: true,
    message: "Transaction PIN verified.",
  });
});

// Get User Profile
app.get("/api/users/:uid", async (req, res) => {
  const { uid } = req.params;
  const authCheck = await verifyUserOrAdminSession(req, uid);
  if (!authCheck.authorized) {
    return res.status(403).json({ error: authCheck.reason || "Forbidden" });
  }

  const user = await usersStore.getUserById(uid);
  if (!user) return res.status(404).json({ error: "User not found" });

  // Resolve authoritative live wallet balance directly from Turso SQL Database
  let liveWalletBal = typeof user.walletBalance === "number" ? user.walletBalance : 0;
  try {
    const tursoWal = await WalletRepository.findByUserId(uid);
    if (tursoWal && typeof tursoWal.balance === "number") {
      liveWalletBal = Number(tursoWal.balance);
    } else {
      const tursoUser = await UserRepository.findByUid(uid);
      if (tursoUser && typeof tursoUser.wallet_balance === "number") {
        liveWalletBal = Number(tursoUser.wallet_balance);
      }
    }
  } catch {}

  const { passwordHash, salt, transactionPinHash, ...safeUser } = user;
  safeUser.walletBalance = liveWalletBal;
  (safeUser as any).wallet_balance = liveWalletBal;
  const hasPin = Boolean(user.transactionPinHash || user.hasTransactionPin);

  res.json({
    user: {
      ...safeUser,
      hasTransactionPin: hasPin,
      pinRequiredForTransactions: Boolean(user.pinRequiredForTransactions !== false && hasPin),
    },
  });
});

// Update Profile
app.put("/api/users/:uid", async (req, res) => {
  const { uid } = req.params;
  const authCheck = await verifyUserOrAdminSession(req, uid);
  if (!authCheck.authorized || !authCheck.authenticatedUid) {
    return res.status(403).json({ error: authCheck.reason || "Forbidden" });
  }

  const { fullName, phoneNumber } = req.body;

  const existing = await usersStore.getUserById(uid);
  if (!existing) return res.status(404).json({ error: "User not found" });

  // If changing phone number: require security verification
  if (phoneNumber && typeof phoneNumber === "string" && phoneNumber.trim()) {
    if (!/^0\d{10}$/.test(phoneNumber.trim())) {
      return res.status(400).json({ error: "Phone number must be exactly 11 digits and must start with 0." });
    }
    const cleanPhone = phoneNumber.trim();
    if (cleanPhone !== (existing.phoneNumber || "").trim()) {
      const existingPhone = await usersStore.getUserByPhone(cleanPhone);
      if (existingPhone && existingPhone.uid !== uid && existingPhone.id !== uid) {
        return res.status(400).json({ error: "This phone number is already registered to another account." });
      }

      // Zero-trust backend enforcement for phone change
      const phoneAuth = EmailOtpService.validateHighRiskAction({
        req,
        userId: authCheck.authenticatedUid,
        purpose: "CHANGE_PHONE",
        targetValue: cleanPhone,
      });
      if (!phoneAuth.valid) {
        return res.status(phoneAuth.status || 403).json({
          error: phoneAuth.reason,
          requiresVerification: true,
          purpose: "CHANGE_PHONE",
        });
      }
    }
  }

  // If changing full name: require security verification
  if (fullName && typeof fullName === "string" && fullName.trim() && fullName.trim() !== (existing.fullName || "").trim()) {
    const nameAuth = EmailOtpService.validateHighRiskAction({
      req,
      userId: authCheck.authenticatedUid,
      purpose: "CHANGE_ACCOUNT_INFO",
    });
    if (!nameAuth.valid) {
      return res.status(nameAuth.status || 403).json({
        error: nameAuth.reason,
        requiresVerification: true,
        purpose: "CHANGE_ACCOUNT_INFO",
      });
    }
  }

  const updated = await usersStore.updateUser(uid, {
    fullName: fullName || existing.fullName,
    phoneNumber: phoneNumber || existing.phoneNumber,
  });

  res.json({ user: updated });
});

// --- PORTAL SIGNATURE & SECURE DIGITAL WALLET HELPER FUNCTIONS ---


// --- USER MANAGEMENT & RBAC AUTH ENDPOINTS ---



// Update user role and assign Custom Claims
app.put("/api/admin/users/:uid/role", requireAdmin, async (req, res) => {
  const { uid } = req.params;
  const { role, customClaims } = req.body;
  const admin = (req as any).admin;
  const adminUid = (req as any).authenticatedUid;
  const db = readDB();

  if (admin.role !== "SUPER_ADMIN" && admin.role !== "ADMIN") {
    return res.status(403).json({ error: "Unauthorized. Admin privileges required." });
  }

  // Super Admin protection for assigning Admin roles
  if ((role === "ADMIN" || role === "SUPER_ADMIN") && admin.role !== "SUPER_ADMIN") {
    return res.status(403).json({ error: "Only Super Administrators can assign Admin or Super Admin roles." });
  }

  const targetUser = await usersStore.getUserById(uid);
  if (!targetUser) return res.status(404).json({ error: "User not found" });

  const oldRole = targetUser.role;
  const newClaims = customClaims ? { ...(targetUser.customClaims || {}), ...customClaims } : targetUser.customClaims;

  const updatedUser = await usersStore.updateUser(uid, {
    role,
    customClaims: newClaims
  });

  // Synchronize admin_users collection
  if (!db.admin_users) db.admin_users = [];
  const adminRoles = ["SUPER_ADMIN", "ADMIN", "SUB_ADMIN", "STAFF", "FINANCE_MANAGER", "SUPPORT_OFFICER", "VERIFICATION_OFFICER", "READ_ONLY_AUDITOR"];

  if (targetUser.email && adminRoles.includes(role)) {
    const adminIdx = db.admin_users.findIndex((a: any) => a.email.toLowerCase() === targetUser.email?.toLowerCase());
    if (adminIdx !== -1) {
      db.admin_users[adminIdx].role = role;
      db.admin_users[adminIdx].status = "ACTIVE";
    } else {
      db.admin_users.push({
        uid: targetUser.uid || `adm_${Date.now()}`,
        email: targetUser.email.toLowerCase(),
        fullName: targetUser.fullName,
        role: role,
        permissions: ["*"],
        status: "ACTIVE",
        passwordHash: targetUser.passwordHash || "",
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString()
      });
    }
  } else if (targetUser.email && role === "CUSTOMER") {
    db.admin_users = db.admin_users.filter((a: any) => a.email.toLowerCase() !== targetUser.email?.toLowerCase());
  }

  db.auditLogs.unshift({
    id: "audit_" + Date.now(),
    adminUid,
    adminEmail: admin.email,
    action: "UPDATE_USER_ROLE_AND_CLAIMS",
    details: `Changed role for user "${targetUser.email}" from ${oldRole} to ${role} (Claims: ${JSON.stringify(customClaims || {})})`,
    timestamp: new Date().toISOString()
  });

  writeDB(db);
  res.json({ success: true, role, customClaims: updatedUser?.customClaims });
});



// Record user login audit history (authenticated)
app.post("/api/auth/record-login", async (req, res) => {
  const { userId, ipAddress, browser, os, deviceType, status, failureReason } = req.body;
  const authCheck = await verifyUserOrAdminSession(req, userId);
  if (!authCheck.authorized || !authCheck.authenticatedUid) {
    return res.status(401).json({ error: authCheck.reason || "Authentication required" });
  }

  const effectiveUid = authCheck.authenticatedUid;
  const db = readDB();

  const historyItem = {
    id: secureRandomId("login_"),
    userId: effectiveUid,
    email: authCheck.email || "unknown",
    loginTime: new Date().toLocaleString(),
    ipAddress: ipAddress || req.ip || "127.0.0.1",
    browser: browser || "Web Browser",
    os: os || "Web OS",
    deviceType: deviceType || "DESKTOP",
    status: status || "SUCCESS",
    failureReason: failureReason || undefined
  };

  if (!db.loginHistory) db.loginHistory = [];
  db.loginHistory.unshift(historyItem);

  await usersStore.updateUser(effectiveUid, { lastLogin: historyItem.loginTime });

  writeDB(db);
  res.json({ success: true, historyRecord: historyItem });
});

// Get user login history
app.get("/api/admin/users/:uid/login-history", requireAdmin, async (req, res) => {
  const { uid } = req.params;
  const db = readDB();
  const history = (db.loginHistory || []).filter((h: any) => h.userId === uid);
  res.json({ history });
});

// Set Custom Claims for user (Super Admin Endpoint)
app.post("/api/auth/set-custom-claims", requireAdmin, async (req, res) => {
  const { targetUid, claims } = req.body;
  const admin = (req as any).admin;
  const adminUid = (req as any).authenticatedUid;
  const db = readDB();

  if (admin.role !== "SUPER_ADMIN") {
    return res.status(403).json({ error: "Only Super Administrators can assign Custom Claims." });
  }

  const targetUser = await usersStore.getUserById(targetUid);
  if (!targetUser) return res.status(404).json({ error: "Target user not found" });

  const updatedUser = await usersStore.updateUser(targetUid, {
    customClaims: { ...(targetUser.customClaims || {}), ...claims }
  });

  db.auditLogs.unshift({
    id: "audit_" + Date.now(),
    adminUid,
    adminEmail: admin.email,
    action: "ASSIGN_CUSTOM_CLAIMS",
    details: `Assigned Custom Claims to user "${targetUser.email}": ${JSON.stringify(claims)}`,
    timestamp: new Date().toISOString()
  });

  writeDB(db);
  res.json({ success: true, customClaims: updatedUser?.customClaims });
});

// Get User Claims
app.get("/api/auth/user-claims/:uid", async (req, res) => {
  const { uid } = req.params;

  const authCheck = await verifyUserOrAdminSession(req, uid);
  if (!authCheck.authorized) {
    return res.status(403).json({ error: authCheck.reason || "Forbidden" });
  }

  const user = await usersStore.getUserById(uid);
  if (!user) return res.status(404).json({ error: "User not found" });
  res.json({ claims: user.customClaims || {} });
});

// ============================================================================
// WEBAUTHN / BIOMETRIC FINGERPRINT PASSKEY ENDPOINTS (Step 2)
// ============================================================================

// 1. Generate Registration Options (Prompt device fingerprint creation)
app.post("/api/auth/passkeys/register-options", async (req, res) => {
  try {
    const authCheck = await verifyUserOrAdminSession(req);
    const userId = authCheck.authenticatedUid || (authCheck as any).session?.uid;
    if (!authCheck.authorized || !userId) {
      return res.status(401).json({ error: "Authentication required to register biometric credentials" });
    }

    let user = await usersStore.getUserById(userId);
    if (!user) {
      user = {
        uid: userId,
        email: authCheck.email || "user@smartlinkng.com.ng",
        fullName: authCheck.email?.split("@")[0] || "SmartLink User",
      } as any;
    }

    const challenge = crypto.randomBytes(32).toString("base64url");
    setChallenge(`reg_${userId}`, challenge, userId);

    const existingPasskeys = await PasskeyRepository.listByUserId(userId);
    const excludeCredentials = existingPasskeys.map((p: any) => ({
      id: p.credential_id,
      type: "public-key" as const,
      transports: p.transports ? JSON.parse(p.transports) : undefined,
    }));

    const options = {
      challenge,
      rp: {
        name: "SmartLink NG",
        id: req.hostname?.split(":")[0] || "localhost",
      },
      user: {
        id: Buffer.from(user.uid).toString("base64url"),
        name: user.email,
        displayName: user.fullName || user.email,
      },
      pubKeyCredParams: [
        { alg: -7, type: "public-key" as const },   // ES256
        { alg: -257, type: "public-key" as const }, // RS256
      ],
      authenticatorSelection: {
        authenticatorAttachment: "platform" as const, // Touch ID / Face ID / Android Fingerprint / Windows Hello
        userVerification: "preferred" as const,
        residentKey: "preferred" as const,
      },
      timeout: 60000,
      attestation: "none" as const,
      excludeCredentials,
    };

    res.json({ success: true, options });
  } catch (err: any) {
    console.error("[Passkey] register-options error:", err);
    res.status(500).json({ error: err.message || "Failed to generate biometric registration options" });
  }
});

// 2. Verify and Save Biometric Registration
app.post("/api/auth/passkeys/register-verify", async (req, res) => {
  try {
    const authCheck = await verifyUserOrAdminSession(req);
    const userId = authCheck.authenticatedUid || (authCheck as any).session?.uid;
    if (!authCheck.authorized || !userId) {
      return res.status(401).json({ error: "Authentication required to register biometric credentials" });
    }

    const { credentialId, publicKey, deviceName, transports, challenge } = req.body;

    if (!credentialId || !publicKey || !challenge) {
      return res.status(400).json({ error: "Missing credential ID, public key, or registration challenge." });
    }

    if (publicKey === credentialId) {
      return res.status(400).json({ error: "Invalid SPKI public key format." });
    }

    if (!verifyAndConsumeChallenge(`reg_${userId}`, String(challenge))) {
      return res.status(400).json({ error: "Biometric registration challenge has expired or is invalid. Please try again." });
    }

    try {
      crypto.createPublicKey({
        key: Buffer.from(String(publicKey), "base64url"),
        format: "der",
        type: "spki",
      });
    } catch {
      return res.status(400).json({ error: "Biometric public key could not be verified as a valid cryptographic SPKI key." });
    }

    const id = secureRandomId("pk_");
    await PasskeyRepository.create({
      id,
      user_id: userId,
      credential_id: credentialId,
      public_key: publicKey,
      counter: 0,
      device_name: deviceName || "Biometric Authenticator",
      transports: transports ? (typeof transports === "string" ? transports : JSON.stringify(transports)) : undefined,
    });

    res.json({
      success: true,
      message: "Biometric fingerprint enrolled successfully!",
      passkey: {
        id,
        deviceName: deviceName || "Biometric Authenticator",
        createdAt: new Date().toISOString(),
      },
    });
  } catch (err: any) {
    console.error("[Passkey] register-verify error:", err);
    res.status(500).json({ error: err.message || "Failed to enroll biometric fingerprint" });
  }
});

// 3. Generate Login Options (Prompt device fingerprint read)
app.post("/api/auth/passkeys/login-options", async (req, res) => {
  try {
    const { email } = req.body;
    const challenge = crypto.randomBytes(32).toString("base64url");

    let allowCredentials: any[] | undefined = undefined;
    let challengeKey = `login_${challenge}`;

    if (email && typeof email === "string" && email.trim()) {
      const user = await usersStore.getUserByEmail(email.trim());
      if (user) {
        challengeKey = `login_${user.uid}`;
        const passkeys = await PasskeyRepository.listByUserId(user.uid);
        if (passkeys.length > 0) {
          allowCredentials = passkeys.map((p: any) => ({
            id: p.credential_id,
            type: "public-key" as const,
            transports: p.transports ? JSON.parse(p.transports) : undefined,
          }));
        }
      }
    }

    setChallenge(challengeKey, challenge);

    const options = {
      challenge,
      timeout: 60000,
      rpId: req.hostname?.split(":")[0] || "localhost",
      userVerification: "required" as const,
      allowCredentials,
    };

    res.json({ success: true, options });
  } catch (err: any) {
    console.error("[Passkey] login-options error:", err);
    res.status(500).json({ error: err.message || "Failed to generate biometric authentication challenge" });
  }
});

// 4. Verify Biometric Fingerprint Cryptographically and Log In User
app.post("/api/auth/passkeys/login-verify", async (req, res) => {
  try {
    const { credentialId, challenge, authenticatorData, clientDataJSON, signature } = req.body;

    if (!credentialId || !challenge || !authenticatorData || !clientDataJSON || !signature) {
      return res.status(400).json({ error: "Missing required cryptographic biometric assertion fields." });
    }

    const passkey = await PasskeyRepository.findByCredentialId(credentialId);
    if (!passkey) {
      return res.status(404).json({ error: "Biometric credential not recognized on this account." });
    }

    const challengeValid =
      verifyAndConsumeChallenge(`login_${passkey.user_id}`, String(challenge)) ||
      verifyAndConsumeChallenge(`login_${String(challenge)}`, String(challenge));
    if (!challengeValid) {
      return res.status(401).json({ error: "Biometric authentication challenge expired or invalid." });
    }

    // 1. Validate clientDataJSON
    let clientDataBuf: Buffer;
    let clientData: any;
    try {
      clientDataBuf = Buffer.from(String(clientDataJSON), "base64url");
      clientData = JSON.parse(clientDataBuf.toString("utf8"));
    } catch {
      return res.status(400).json({ error: "Invalid clientDataJSON assertion payload." });
    }

    if (clientData?.type !== "webauthn.get" || !safeTimingCompare(String(clientData?.challenge || ""), String(challenge))) {
      return res.status(401).json({ error: "Biometric challenge verification failed." });
    }

    const expectedRpId = (req.hostname?.split(":")[0] || "localhost").toLowerCase();
    let originHost = "";
    try {
      originHost = new URL(String(clientData.origin || "")).hostname.toLowerCase();
    } catch {
      return res.status(401).json({ error: "Invalid assertion origin." });
    }
    if (originHost !== expectedRpId && !originHost.endsWith(`.${expectedRpId}`)) {
      return res.status(401).json({ error: "Biometric assertion origin mismatch." });
    }

    // 2. Validate authenticatorData (rpIdHash + UP/UV flags + monotonic signCount)
    const authDataBuf = Buffer.from(String(authenticatorData), "base64url");
    if (authDataBuf.length < 37) {
      return res.status(400).json({ error: "Malformed authenticatorData assertion buffer." });
    }
    const rpIdHash = authDataBuf.subarray(0, 32);
    const expectedRpIdHash = crypto.createHash("sha256").update(expectedRpId).digest();
    if (!crypto.timingSafeEqual(rpIdHash, expectedRpIdHash)) {
      return res.status(401).json({ error: "Biometric RP ID hash mismatch." });
    }
    const flags = authDataBuf[32];
    const userPresent = (flags & 0x01) !== 0;
    const userVerified = (flags & 0x04) !== 0;
    if (!userPresent || !userVerified) {
      return res.status(401).json({ error: "Biometric user verification flag was not asserted." });
    }
    const signCount = authDataBuf.readUInt32BE(33);
    const storedCounter = Number(passkey.counter) || 0;
    if (storedCounter > 0 && signCount > 0 && signCount <= storedCounter) {
      return res.status(401).json({ error: "Possible cloned biometric authenticator detected." });
    }

    // 3. Cryptographically verify WebAuthn assertion signature against stored SPKI public key
    let isSigValid = false;
    try {
      const pubKey = crypto.createPublicKey({
        key: Buffer.from(String(passkey.public_key), "base64url"),
        format: "der",
        type: "spki",
      });
      const clientDataHash = crypto.createHash("sha256").update(clientDataBuf).digest();
      const signedData = Buffer.concat([authDataBuf, clientDataHash]);
      isSigValid = crypto.verify("sha256", signedData, pubKey, Buffer.from(String(signature), "base64url"));
    } catch {
      isSigValid = false;
    }

    if (!isSigValid) {
      return res.status(401).json({ error: "Biometric cryptographic signature verification failed." });
    }

    const user = await usersStore.getUserById(String(passkey.user_id));
    if (!user) {
      return res.status(404).json({ error: "User account linked to biometric passkey was not found." });
    }

    if (user.status === "SUSPENDED" || user.status === "DEACTIVATED" || user.status === "INACTIVE" || user.status === "BLOCKED") {
      return res.status(403).json({ error: `Account is ${user.status.toLowerCase()}. Contact support.` });
    }

    // Update passkey usage timestamp and counter in Turso
    const newCounter = signCount > storedCounter ? signCount : storedCounter + 1;
    await PasskeyRepository.updateCounter(credentialId, newCounter);

    // Issue platform JWT session token
    const userRole = (user.role as AdminRoleType) || "CUSTOMER";
    const token = signAdminJwt({
      uid: user.uid || user.id || "usr_user",
      email: user.email,
      role: userRole as any,
      permissions: userRole === "SUPER_ADMIN" ? ["*"] : ((ADMIN_ROLES_CONFIG as any)[userRole]?.permissions || []),
      expiresAt: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString(),
    });

    const safeUser: any = { ...user };
    delete safeUser.passwordHash;
    delete safeUser.salt;
    delete safeUser.transactionPinHash;
    safeUser.token = token;
    safeUser.hasPasskeys = true;
    safeUser.isBiometricEnrolled = true;

    res.json({
      success: true,
      message: "Biometric fingerprint authentication successful!",
      user: safeUser,
      token,
      sessionToken: token,
    });
  } catch (err: any) {
    console.error("[Passkey] login-verify error:", err);
    res.status(500).json({ error: err.message || "Biometric authentication failed" });
  }
});

// 5. List User Passkeys
app.get("/api/auth/passkeys/list", async (req, res) => {
  try {
    const authCheck = await verifyUserOrAdminSession(req);
    const userId = authCheck.authenticatedUid || (authCheck as any).session?.uid;
    if (!authCheck.authorized || !userId) {
      return res.status(401).json({ error: "Authentication required" });
    }

    const passkeys = await PasskeyRepository.listByUserId(userId);
    const sanitized = passkeys.map((p: any) => ({
      id: p.id,
      credentialId: p.credential_id ? p.credential_id.substring(0, 16) + "..." : "passkey",
      deviceName: p.device_name || "Biometric Sensor",
      createdAt: p.created_at,
      lastUsedAt: p.last_used_at,
    }));

    res.json({ success: true, passkeys: sanitized });
  } catch (err: any) {
    res.status(500).json({ error: err.message || "Failed to list biometric devices" });
  }
});

// 6. Delete a Biometric Passkey
app.delete("/api/auth/passkeys/:id", async (req, res) => {
  try {
    const authCheck = await verifyUserOrAdminSession(req);
    const userId = authCheck.authenticatedUid || (authCheck as any).session?.uid;
    if (!authCheck.authorized || !userId) {
      return res.status(401).json({ error: "Authentication required" });
    }

    const { id } = req.params;
    const deleted = await PasskeyRepository.deleteById(id, userId);

    res.json({ success: true, message: deleted ? "Biometric passkey deleted" : "Passkey not found" });
  } catch (err: any) {
    res.status(500).json({ error: err.message || "Failed to delete biometric device" });
  }
});

export default router;
