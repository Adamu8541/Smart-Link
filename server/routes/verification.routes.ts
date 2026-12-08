import express from "express";
import path from "path";
import fs from "fs";
import crypto from "crypto";
import nodemailer from "nodemailer";
import { readDB, writeDB, initializeDB, DB_DIR, DB_FILE, UPLOADS_DIR, SUPER_ADMIN_EMAIL, SUPER_ADMIN_PASSWORD, hashPassword, safeCompareHash, generateSalt, isMaskedValue } from "../db";
import { verifyUserOrAdminSession, requireAdmin, requireAuth } from "../middleware/auth";
import { isMaintenanceModeActive, getMaintenanceDetails, getValueByJsonPath, seedModule7SettingsIfEmpty, sanitizePublicSettings } from "../middleware/maintenance";
import { getAI } from "../services/ai";
import {
  DEFAULT_SERVICES_CATALOG,
  seedDefaultServicesCatalogIfEmpty,
  seedDefaultUsersIfEmpty,
  seedDefaultTransactionsIfEmpty,
  recordAdminUserAction,
  getOrCreateUserVirtualAccount,
  resolveVtuPlanAndPricing,
  normalizePhotoUrl
} from "../services/sharedHelpers";
import { ServerWalletEngine } from "../../src/services/serverWalletEngine";
import { APIProviderManager, DEFAULT_PROVIDERS } from "../../src/services/apiProviderManager";
import { ProviderExecutor, verifyWebhookSignature } from "../../src/services/providerExecutor";
import { adminAuthService, ADMIN_ROLES_CONFIG } from "../../src/services/adminAuthService";
import { AutomaticWalletFundingEngine } from "../../src/services/automaticWalletFundingEngine";
import { PaymentVerificationReconciliationEngine } from "../../src/services/paymentVerificationReconciliationEngine";
import { getActiveProviderAndAdapter, getAdapterForProvider } from "../../src/services/providerConnector";
import { sendPlatformEmail } from "../services/email.service";
import { AspfiyAdapter } from "../../src/services/providers/aspfiyAdapter";
import { LumiIDAdapter } from "../../src/services/providers/lumiidAdapter";
import { IdentroAdapter } from "../../src/services/providers/identroAdapter";
import { MultiProviderRoutingEngine } from "../../src/services/multiProviderRoutingEngine";
import { syncFromStorage, syncToStorage } from "../../src/services/settingsStore";
import * as usersStore from "../../src/services/usersStore";
import * as walletsStore from "../../src/services/walletsStore";
import * as securityStore from "../../src/services/securityStore";
import * as notificationsStore from "../../src/services/notificationsStore";
import { signQRPayload } from "../services/qrSecurity";
import { generateIdentitySlipPdf, generateUniversalCertificatePdf, type IdentitySlipData } from "../../identitySlipPdfOverlay";
import { ServicePriceRepository, AuditLogRepository } from "../turso/repositories";
import { escapeHtml, sanitizeHttpUrl, secureRandomId, validateExternalUrlSafe } from "../services/securityUtils";


const router = express.Router();
const app = router;

app.post("/api/cac/apply", async (req, res) => {
  const { userId, type, proposedNames, businessType, objective, address, proprietors } = req.body;
  const db = readDB();

  const authCheck = await verifyUserOrAdminSession(req, userId, db);
  if (!authCheck.authorized) {
    return res.status(authCheck.reason?.includes("Authentication required") ? 401 : 403).json({ error: authCheck.reason || "Forbidden" });
  }

  const effectiveUserId = authCheck.isAdmin ? userId : authCheck.authenticatedUid!;

  let fee = 28000;
  if (type === "COMPANY" || type === "LTD") fee = 35000;
  if (type === "NGO" || type === "TRUSTEE") fee = 35000;

  const txRef = "SML-CAC-" + Math.floor(100000 + Math.random() * 900000);

  try {
    const debitRes = await ServerWalletEngine.debitWallet(db, {
      userId: effectiveUserId,
      amount: fee,
      serviceName: `CAC ${type} Application`,
      provider: "CAC E-Portal Engine",
      description: `CAC ${type} Application Filing: ${proposedNames.join(", ")}`,
      reference: txRef,
      recipientDetails: proposedNames[0],
      type: "CAC_REGISTRATION",
    });

    const appId = "cac_" + Math.random().toString(36).substring(2, 9);
    const newApp = {
      id: appId,
      userId: effectiveUserId,
      type,
      proposedNames,
      businessType,
      objective,
      address,
      proprietors,
      status: "PENDING",
      createdAt: new Date().toISOString(),
    };

    if (!db.cacApplications) db.cacApplications = [];
    db.cacApplications.push(newApp);

    // ENFORCED TURSO SQL & db.json SYNC: Record CAC service execution in Turso & db.json
    AuditLogRepository.recordLog({
      user_id: effectiveUserId,
      action: "SERVICE_EXECUTION",
      resource_type: "CAC_REGISTRATION",
      resource_id: appId,
      status: "SUCCESS",
      details: `CAC ${type} Application filed for '${proposedNames.join(", ")}'. Ref: ${txRef}`,
      ip_address: (req.headers["x-forwarded-for"] as string) || req.ip || "127.0.0.1",
      user_agent: (req.headers["user-agent"] as string) || "Browser",
    }).catch(() => {});

    writeDB(db);
    res.json({ success: true, application: newApp, balance: debitRes.wallet.currentBalance });
  } catch (err: any) {
    res.status(400).json({ error: err.message || "CAC application filing failed" });
  }
});

app.get("/api/cac/user/:userId", async (req, res) => {
  const { userId } = req.params;
  const db = readDB();

  const authCheck = await verifyUserOrAdminSession(req, userId, db);
  if (!authCheck.authorized) {
    return res.status(403).json({ error: authCheck.reason || "Forbidden" });
  }

  const apps = db.cacApplications.filter((app: any) => app.userId === userId);
  res.json({ applications: apps });
});

app.get("/api/cac/all", requireAdmin, async (req, res) => {
  const db = readDB();
  res.json({ applications: db.cacApplications || [] });
});

app.put("/api/cac/:id", requireAdmin, async (req, res) => {
  const { id } = req.params;
  const { status, approvedName, comments } = req.body;
  const db = readDB();

  const idx = db.cacApplications.findIndex((app: any) => app.id === id);
  if (idx === -1) return res.status(404).json({ error: "Application not found" });

  db.cacApplications[idx].status = status || db.cacApplications[idx].status;
  db.cacApplications[idx].approvedName = approvedName || db.cacApplications[idx].approvedName;
  db.cacApplications[idx].comments = comments || db.cacApplications[idx].comments;

  writeDB(db);
  res.json({ application: db.cacApplications[idx] });
});

// 5. Digital Identity & KYC Verifications (NIN/BVN API proxy with Provider Execution)


app.post("/api/verify/identity", async (req, res) => {
  const { userId, type, idNumber, faceImage, fullName } = req.body;
  const db = readDB();

  const authCheck = await verifyUserOrAdminSession(req, userId, db);
  if (!authCheck.authorized) {
    return res.status(authCheck.reason?.includes("Authentication required") ? 401 : 403).json({ error: authCheck.reason || "Forbidden" });
  }

  const effectiveUserId = authCheck.isAdmin ? userId : authCheck.authenticatedUid!;

  let verificationFee = 500.0;
  try {
    const sId = type === "NIN" ? "id_nin_ver" : "id_bvn_ver";
    const tursoPrice = await ServicePriceRepository.getPriceByServiceId(sId);
    if (tursoPrice && tursoPrice.is_active && tursoPrice.price > 0) {
      verificationFee = Number(tursoPrice.price);
    }
  } catch (tpErr: any) {
    console.warn("[Verification] Turso fee check note:", tpErr?.message);
  }
  const txRefType = String(type || "NIN").toUpperCase();
  const reference = secureRandomId(`SML-VER-${txRefType}-`, 6);
  const txType = type === "NIN" ? "NIN_VERIFICATION" : "BVN_VERIFICATION";

  // Pre-execution atomic debit BEFORE consuming 3rd party provider credits
  const userRecord = await usersStore.getUserById(effectiveUserId);
  if (!userRecord) return res.status(404).json({ error: "User account not found." });
  if (userRecord.status === "SUSPENDED") return res.status(403).json({ error: "Account is suspended." });

  let debitRes;
  try {
    debitRes = await ServerWalletEngine.debitWallet(db, {
      userId: effectiveUserId,
      amount: verificationFee,
      serviceName: `${type} Identity Verification`,
      provider: "Identity Verification Portal",
      description: `KYC Identity Verification: ${type} Lookup`,
      reference,
      recipientDetails: `${type}: ${idNumber}`,
      type: txType,
      providerReference: `PENDING_${reference}`,
    });
  } catch (err: any) {
    return res.status(400).json({ error: err.message || "Insufficient wallet balance for identity verification." });
  }

  // 1. Call real identity verification provider based on the service rendered
  const portalResult = await MultiProviderRoutingEngine.executeWithFailover(db, {
    service: type,
    targetId: idNumber,
    userId: effectiveUserId,
    amount: verificationFee,
    smartlinkReference: reference,
    extraData: { idNumber, fullName, type, faceImage, consent: true },
    preferredProviderId: req.body.provider || req.body.providerId || req.body.preferredProvider || undefined,
  });

  if (!portalResult.success) {
    try {
      await ServerWalletEngine.creditWallet(db, {
        userId: effectiveUserId,
        amount: verificationFee,
        serviceName: `${type} Verification Refund`,
        provider: "SmartLink Refund Engine",
        description: `Automatic refund for failed ${type} verification`,
        reference: `REFUND-${reference}`,
        type: "WALLET_REFUND",
      });
      writeDB(db);
    } catch (refundErr) {
      console.error("[verify/identity] Refund error:", refundErr);
    }

    const isNoProvider = portalResult.error?.includes("No active provider configured") || portalResult.error?.includes("not configured");
    return res.status(isNoProvider ? 400 : 422).json({
      error: isNoProvider
        ? "Identity verification provider not configured."
        : (portalResult.error || "Verification provider could not confirm this record."),
      errorCode: isNoProvider ? "PROVIDER_NOT_CONFIGURED" : "PROVIDER_FAILED",
      wasFailedOver: portalResult.wasFailedOver,
      failoverChain: portalResult.failoverChain,
    });
  }

  const resolvedProviderName = portalResult.providerName || "Identity Verification Portal";

  // 3. Map verified data directly from provider's real response
  const rawData = portalResult.data || {};
  const verificationData = {
    idNumber: rawData.idNumber || rawData.nin || rawData.bvn || idNumber,
    fullName: rawData.fullName || rawData.name || [rawData.firstName, rawData.lastName].filter(Boolean).join(" ") || fullName || "",
    gender: rawData.gender || rawData.sex || "",
    dob: rawData.dob || rawData.dateOfBirth || rawData.birthdate || "",
    stateOfOrigin: rawData.stateOfOrigin || rawData.state || "",
    localGov: rawData.localGov || rawData.lga || "",
    photoUrl: normalizePhotoUrl(rawData.photoUrl || rawData.photo || rawData.image || faceImage || ""),
    status: rawData.status || "VERIFIED_ACTIVE",
    verificationLog: rawData.verificationLog || `Identity verified via active KYC Portal (${resolvedProviderName}).`,
    rawResponse: portalResult.data,
  };

  writeDB(db);
  res.json({
    success: true,
    verification: verificationData,
    balance: debitRes.wallet.currentBalance,
    reference,
    providerReference: portalResult.providerReference,
  });
});

// Helper to dynamically resolve active non-Aspfiy identity provider and response mapping from Storage / DB
async function getActiveSecondaryIdentityProviderAndMapping(db: any) {
  let secondaryProvider: any = null;
  let mapping: any = null;

  if (db.api_providers) {
    secondaryProvider = db.api_providers.find((p: any) => {
      const name = (p.name || "").toLowerCase();
      const id = (p.id || "").toLowerCase();
      const isAspfiy = name.includes("aspfiy") || id === "prov_aspfiy";
      const isIdentity = p.category === "IDENTITY_API" || p.providerType === "IDENTITY_API";
      const isActive = p.status === "Active" || p.isActive === true || p.enabled === true;
      return !isAspfiy && isIdentity && isActive;
    });
  }

  if (secondaryProvider) {
    const provName = (secondaryProvider.name || "").trim().toLowerCase();
    if (db.api_response_mappings) {
      mapping = db.api_response_mappings.find((m: any) => {
        const mProv = (m.provider || "").trim().toLowerCase();
        const mName = (m.mappingName || "").trim().toLowerCase();
        const mStatus = m.status !== "DISABLED";
        return mStatus && (mProv === provName || mName.includes(provName) || m.provider === secondaryProvider.id);
      });
    }
  }

  return { secondaryProvider, mapping };
}

// Helper to extract verified identity attributes dynamically using response mapping paths
function extractDynamicIdentityData(rawData: any, mapping: any, options: {
  serviceType: string;
  targetId: string;
  defaultFullName?: string;
  defaultPhone?: string;
  defaultEmail?: string;
  extraFields?: Record<string, any>;
}) {
  const { serviceType, targetId, defaultFullName = "", defaultPhone = "", defaultEmail = "", extraFields = {} } = options;
  const sType = String(serviceType).toUpperCase();

  // Dynamic path evaluations using mapping configuration
  const dynamicFullName = mapping?.customerNamePath ? getValueByJsonPath(rawData, mapping.customerNamePath) : undefined;
  const dynamicFirstName = mapping?.firstNamePath ? getValueByJsonPath(rawData, mapping.firstNamePath) : undefined;
  const dynamicLastName = mapping?.lastNamePath ? getValueByJsonPath(rawData, mapping.lastNamePath) : undefined;
  const dynamicGender = mapping?.genderPath ? getValueByJsonPath(rawData, mapping.genderPath) : undefined;
  const dynamicDob = mapping?.dateOfBirthPath ? getValueByJsonPath(rawData, mapping.dateOfBirthPath) : (mapping?.dobPath ? getValueByJsonPath(rawData, mapping.dobPath) : undefined);
  const dynamicPhone = mapping?.customerPhonePath ? getValueByJsonPath(rawData, mapping.customerPhonePath) : (mapping?.phoneNumberPath ? getValueByJsonPath(rawData, mapping.phoneNumberPath) : undefined);
  const dynamicEmail = mapping?.customerEmailPath ? getValueByJsonPath(rawData, mapping.customerEmailPath) : undefined;
  const dynamicAddress = mapping?.addressPath ? getValueByJsonPath(rawData, mapping.addressPath) : undefined;
  const dynamicState = mapping?.stateOfOriginPath ? getValueByJsonPath(rawData, mapping.stateOfOriginPath) : undefined;
  const dynamicLga = mapping?.lgaPath ? getValueByJsonPath(rawData, mapping.lgaPath) : undefined;
  const dynamicPhotoUrl = mapping?.photoUrlPath ? getValueByJsonPath(rawData, mapping.photoUrlPath) : (mapping?.photoPath ? getValueByJsonPath(rawData, mapping.photoPath) : undefined);

  const dynamicNin = mapping?.ninPath ? getValueByJsonPath(rawData, mapping.ninPath) : undefined;
  const dynamicBvn = mapping?.bvnPath ? getValueByJsonPath(rawData, mapping.bvnPath) : undefined;
  const dynamicRcNumber = mapping?.rcNumberPath ? getValueByJsonPath(rawData, mapping.rcNumberPath) : (mapping?.accountNumberPath ? getValueByJsonPath(rawData, mapping.accountNumberPath) : undefined);
  const dynamicCompanyName = mapping?.companyNamePath ? getValueByJsonPath(rawData, mapping.companyNamePath) : (mapping?.accountNamePath ? getValueByJsonPath(rawData, mapping.accountNamePath) : undefined);
  const dynamicTin = mapping?.tinPath ? getValueByJsonPath(rawData, mapping.tinPath) : undefined;
  const dynamicTaxpayerName = mapping?.taxpayerNamePath ? getValueByJsonPath(rawData, mapping.taxpayerNamePath) : undefined;

  const resolvedFullName = dynamicFullName ?? (rawData.fullName || rawData.name || [rawData.firstName, rawData.lastName].filter(Boolean).join(" ") || defaultFullName || extraFields.fullName || "");
  const resolvedFirstName = dynamicFirstName ?? (rawData.firstName || "");
  const resolvedLastName = dynamicLastName ?? (rawData.lastName || "");
  const resolvedGender = dynamicGender ?? (rawData.gender || rawData.sex || "MALE");
  const resolvedDob = dynamicDob ?? (rawData.dateOfBirth || rawData.dob || "");
  const resolvedPhone = dynamicPhone ?? (rawData.phoneNumber || rawData.phone || rawData.mobile || defaultPhone || extraFields.phoneNumber || "");
  const resolvedEmail = dynamicEmail ?? (rawData.email || defaultEmail || extraFields.email || "");
  const resolvedAddress = dynamicAddress ?? (rawData.address || rawData.residence || "");
  const resolvedState = dynamicState ?? (rawData.stateOfOrigin || rawData.state || "");
  const resolvedLga = dynamicLga ?? (rawData.lga || rawData.localGov || "");
  const resolvedPhoto = normalizePhotoUrl(dynamicPhotoUrl ?? (rawData.photoUrl || rawData.photo || rawData.image || ""));

  const verifiedData: any = {
    ...rawData,
    fullName: resolvedFullName,
    firstName: resolvedFirstName,
    lastName: resolvedLastName,
    gender: resolvedGender,
    dateOfBirth: resolvedDob,
    phoneNumber: resolvedPhone,
    email: resolvedEmail,
    address: resolvedAddress,
    stateOfOrigin: resolvedState,
    lga: resolvedLga,
    photoUrl: resolvedPhoto,
    isVerified: true,
    verificationsPassed: rawData.verificationsPassed || ["Database Record Match", "Dynamic Identity Verified"],
    rawResponse: rawData,
  };

  if (sType === "NIN") {
    verifiedData.nin = dynamicNin ?? (rawData.nin || rawData.idNumber || targetId);
  } else if (sType === "BVN") {
    verifiedData.bvn = dynamicBvn ?? (rawData.bvn || rawData.idNumber || targetId);
  } else if (sType === "CAC") {
    verifiedData.rcNumber = dynamicRcNumber ?? (rawData.rcNumber || targetId);
    verifiedData.companyName = dynamicCompanyName ?? (rawData.companyName || rawData.name || defaultFullName || extraFields.fullName || "");
    verifiedData.companyStatus = rawData.companyStatus || "ACTIVE";
  } else if (sType === "TIN") {
    verifiedData.tin = dynamicTin ?? (rawData.tin || targetId);
    verifiedData.taxpayerName = dynamicTaxpayerName ?? (rawData.taxpayerName || rawData.name || defaultFullName || extraFields.fullName || "");
    verifiedData.taxStatus = rawData.taxStatus || "ACTIVE";
  }

  return verifiedData;
}

async function extractVerifiedIdentityFields(rawData: any, extraFields: any = {}) {
  const d = rawData?.data || rawData?.result || rawData?.response || rawData?.payload || rawData || {};
  const rawFields = rawData?.rawFields || d?.rawFields || {};

  let candidateFirstName = (
    rawData.firstName ||
    d.firstName ||
    d.first_name ||
    d.firstname ||
    d.given_name ||
    d.given_names ||
    rawFields.firstName ||
    rawFields.first_name ||
    rawFields.firstname ||
    ""
  ).trim();

  let candidateLastName = (
    rawData.lastName ||
    rawData.surname ||
    d.lastName ||
    d.last_name ||
    d.lastname ||
    d.surname ||
    d.sur_name ||
    d.family_name ||
    rawFields.lastName ||
    rawFields.last_name ||
    rawFields.lastname ||
    rawFields.surname ||
    rawFields.sur_name ||
    ""
  ).trim();

  const candidateMiddleName = (
    rawData.middleName ||
    d.middleName ||
    d.middle_name ||
    d.middlename ||
    d.other_names ||
    d.otherNames ||
    rawFields.middleName ||
    rawFields.middle_name ||
    rawFields.middlename ||
    ""
  ).trim();

  let fullLegalName = (
    rawData.fullName ||
    d.fullName ||
    d.full_name ||
    d.name ||
    rawFields.fullName ||
    rawFields.full_name ||
    rawFields.name ||
    extraFields.fullName ||
    ""
  ).trim();

  // If surname/lastName is missing or identical to firstName, disambiguate from fullName
  if ((!candidateLastName || (candidateFirstName && candidateLastName.toLowerCase() === candidateFirstName.toLowerCase())) && fullLegalName) {
    const parts = fullLegalName.split(/\s+/).filter(Boolean);
    if (parts.length >= 2) {
      const distinct = parts.filter((p: string) => !candidateFirstName || p.toLowerCase() !== candidateFirstName.toLowerCase());
      if (distinct.length > 0) {
        candidateLastName = distinct.join(" ");
      } else {
        candidateLastName = parts[1] || parts[0];
      }
    }
  }

  if (!candidateFirstName && fullLegalName) {
    const parts = fullLegalName.split(/\s+/).filter(Boolean);
    if (parts.length >= 2) {
      if (candidateLastName) {
        const distinct = parts.filter((p: string) => p.toLowerCase() !== candidateLastName.toLowerCase());
        candidateFirstName = distinct[0] || parts[1];
      } else {
        candidateLastName = parts[0];
        candidateFirstName = parts[1];
      }
    } else {
      candidateFirstName = parts[0] || "";
    }
  }

  if (!fullLegalName) {
    fullLegalName = [candidateLastName, candidateFirstName, candidateMiddleName].filter(Boolean).join(" ");
  }

  const rawPhoto =
    rawData.photoUrl ||
    rawData.photo_url ||
    rawData.photo ||
    rawData.image ||
    rawData.image_url ||
    rawData.base64Image ||
    rawData.base64_image ||
    rawData.applicant_photo ||
    rawData.avatar ||
    rawData.picture ||
    rawData.rawPhoto ||
    d.photoUrl ||
    d.photo_url ||
    d.photo ||
    d.image ||
    d.image_url ||
    d.base64Image ||
    d.base64_image ||
    d.applicant_photo ||
    d.avatar ||
    d.picture ||
    rawFields.photo ||
    rawFields.photo_url ||
    rawFields.image ||
    rawFields.applicant_photo ||
    rawFields.base64Image ||
    "";

  let resolvedPhotoUrl = normalizePhotoUrl(rawPhoto);
  if (resolvedPhotoUrl && (resolvedPhotoUrl.startsWith("http://") || resolvedPhotoUrl.startsWith("https://"))) {
    try {
      const ssrfCheck = await validateExternalUrlSafe(resolvedPhotoUrl, { allowHttp: true });
      if (!ssrfCheck.safe) {
        resolvedPhotoUrl = "";
      } else {
        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(), 6000);
        const photoFetch = await fetch(ssrfCheck.url!.toString(), {
          signal: controller.signal,
          redirect: "manual",
        });
        clearTimeout(timeout);
        const contentType = (photoFetch.headers.get("content-type") || "").toLowerCase();
        if (photoFetch.ok && contentType.startsWith("image/")) {
          const ab = await photoFetch.arrayBuffer();
          if (ab.byteLength <= 5 * 1024 * 1024) {
            const b64 = Buffer.from(ab).toString("base64");
            resolvedPhotoUrl = `data:${contentType.includes("png") ? "image/png" : "image/jpeg"};base64,${b64}`;
          } else {
            resolvedPhotoUrl = "";
          }
        }
      }
    } catch (e) {
      console.warn("[extractVerifiedIdentityFields] Pre-fetching remote photo timed out or failed:", e);
    }
  }

  const candidateDob = (
    rawData.dateOfBirth ||
    rawData.dob ||
    rawData.birthdate ||
    rawData.birthDate ||
    rawData.date_of_birth ||
    rawData.birth_date ||
    d.dateOfBirth ||
    d.dob ||
    d.birthdate ||
    d.birthDate ||
    d.date_of_birth ||
    d.birth_date ||
    rawFields.dateOfBirth ||
    rawFields.dob ||
    rawFields.birthdate ||
    rawFields.birthDate ||
    rawFields.date_of_birth ||
    rawFields.birth_date ||
    extraFields.dateOfBirth ||
    extraFields.dob ||
    extraFields.birthdate ||
    ""
  ).toString().trim();

  const candidateGender = (
    rawData.gender ||
    rawData.sex ||
    d.gender ||
    d.sex ||
    rawFields.gender ||
    rawFields.sex ||
    ""
  ).toString().trim();

  return {
    firstName: candidateFirstName,
    lastName: candidateLastName,
    surname: candidateLastName,
    middleName: candidateMiddleName,
    fullName: fullLegalName,
    dateOfBirth: candidateDob,
    dob: candidateDob,
    birthdate: candidateDob,
    gender: candidateGender,
    photoUrl: resolvedPhotoUrl,
    rawPhoto: resolvedPhotoUrl,
  };
}

// Centralized Verification Engine Backend Endpoint
app.post("/api/verify/engine", async (req, res) => {
  const startTime = Date.now();
  try {
    const { userId, service, targetId, extraFields = {}, fee } = req.body;
    const db = readDB();

    const authCheck = await verifyUserOrAdminSession(req, userId, db);
    if (!authCheck.authorized) {
      return res.status(authCheck.reason?.includes("Authentication required") ? 401 : 403).json({ error: authCheck.reason || "Forbidden", errorCode: "AUTH_ERROR" });
    }

    const effectiveUserId = authCheck.isAdmin ? userId : (authCheck.authenticatedUid || userId);

    // --- MULTI-PORTAL INTELLIGENT ROUTING & AUTOMATED FAILOVER PIPELINE ---
    if (!effectiveUserId) {
      return res.status(401).json({ error: "User authentication required.", errorCode: "AUTH_ERROR" });
    }

    if (!service || !targetId) {
      return res.status(400).json({ error: "Service type and target ID are required.", errorCode: "INVALID_INPUT" });
    }

    const sType = String(service).toUpperCase();
    const rawSlipType = String(req.body.slipType || extraFields?.slipType || extraFields?.formatId || req.body.formatId || "").trim();
    const defaultServiceFeeMap: Record<string, number> = {
      CAC: 1000,
      CAC_PREMIUM: 1500,
      PASSPORT: 1000,
      DRIVER_LICENSE: 750,
      NIN: Number(db.systemSettings?.ninFee || db.priceMatrix?.identityRates?.ninFee || 500),
      NIN_PREMIUM: 700,
      BVN: Number(db.systemSettings?.bvnFee || db.priceMatrix?.identityRates?.bvnFee || 500),
      TIN: 500,
      BANK_ACCOUNT: 100,
      FACE_MATCH: 300,
      LIVENESS: 200,
      AML: 500,
      PHONE: 300,
      EMAIL: 200,
    };
    let serviceFee = defaultServiceFeeMap[sType] || 500;
    let appliedSlipName = "";

    try {
      // 1. If a specific slip, card, or preview format is selected, prioritize its Turso price!
      if (rawSlipType) {
        const tursoSlipPrice = await ServicePriceRepository.getPriceByServiceId(rawSlipType);
        if (tursoSlipPrice && tursoSlipPrice.is_active && tursoSlipPrice.price > 0) {
          serviceFee = Number(tursoSlipPrice.price);
          appliedSlipName = tursoSlipPrice.name;
        }
      }

      // 2. If no slip-specific price was found, resolve the base service price from Turso or servicesCatalog
      if (!appliedSlipName) {
        const tursoPrice = await ServicePriceRepository.getPriceByServiceId(service);
        if (tursoPrice && tursoPrice.is_active && tursoPrice.price > 0) {
          serviceFee = Number(tursoPrice.price);
          appliedSlipName = tursoPrice.name;
        } else {
          const catalogItem = (db.servicesCatalog || DEFAULT_SERVICES_CATALOG || []).find(
            (s: any) =>
              String(s.id || "").toUpperCase() === sType ||
              String(s.serviceCode || "").toUpperCase() === sType ||
              String(s.name || "").toUpperCase() === sType
          );
          if (catalogItem && Number(catalogItem.sellingFee ?? catalogItem.price ?? 0) > 0) {
            serviceFee = Number(catalogItem.sellingFee ?? catalogItem.price);
          }
        }
      }
    } catch (err: any) {
      console.warn("[/api/verify/engine] Note: Turso pricing resolution fallback:", err?.message);
    }

    if (!Number.isFinite(serviceFee) || serviceFee <= 0) {
      serviceFee = 500;
    }

    const reference = secureRandomId("SML-VER-", 6);
    const receiptNumber = `REC-${reference}`;

    // Pre-execution atomic debit BEFORE consuming upstream provider API quota
    const userRecord = await usersStore.getUserById(effectiveUserId);
    if (!userRecord) return res.status(404).json({ error: "User account not found.", errorCode: "USER_NOT_FOUND" });
    if (userRecord.status === "SUSPENDED") return res.status(403).json({ error: "Account is suspended.", errorCode: "ACCOUNT_SUSPENDED" });

    const preSlipLabel = appliedSlipName ? ` (${appliedSlipName})` : (rawSlipType ? ` (${rawSlipType})` : "");
    let debitRes;
    try {
      debitRes = await ServerWalletEngine.debitWallet(db, {
        userId: effectiveUserId,
        amount: serviceFee,
        serviceName: `${sType} Verification${preSlipLabel}`,
        provider: "SmartLink Verification Engine",
        description: `Central Verification Query: ${sType} ID [${String(targetId).substring(0, 4)}***]${preSlipLabel}`,
        reference,
        fee: 0,
        recipientDetails: `${sType}: ${targetId}`,
        type: `${sType}_VERIFICATION`,
        providerReference: `PENDING_${reference}`,
      });
    } catch (err: any) {
      return res.status(400).json({
        error: err.message || "Insufficient wallet balance to perform verification.",
        errorCode: "INSUFFICIENT_FUNDS",
        friendlyMessage: "Insufficient Wallet Balance",
      });
    }

    const isDemographics = sType.includes("DEMOGRAPHY") || sType.includes("DEMOGRAPHICS") || extraFields.searchMethod === "BY_DEMOGRAPHICS" || extraFields.searchMethod === "BY_BVN_DEMOGRAPHICS" || (extraFields.firstName && extraFields.dateOfBirth);
    const isNinPhone = sType === "NIN_PHONE" || sType === "PHONE_NIN" || (sType === "PHONE" && extraFields.searchMethod === "BY_PHONE_NUMBER") || extraFields.searchMethod === "BY_PHONE_NUMBER";
    const isBvnPhone = sType === "BVN_PHONE" || (sType === "BVN" && (extraFields.searchMethod === "BY_PHONE" || extraFields.searchMethod === "BY_PHONE_NUMBER" || (targetId && String(targetId).startsWith("0"))));

    // Execute verification via MultiProviderRoutingEngine with real connected providers
    const portalResult = await MultiProviderRoutingEngine.executeWithFailover(db, {
      service: sType,
      targetId,
      userId: effectiveUserId,
      userEmail: req.body.email || "",
      amount: serviceFee,
      smartlinkReference: reference,
      extraData: {
        ...extraFields,
        service: sType,
        targetId,
        firstName: extraFields.firstName,
        lastName: extraFields.lastName,
        surname: extraFields.lastName || extraFields.surname,
        gender: extraFields.gender,
        dateOfBirth: extraFields.dateOfBirth || extraFields.dob,
        dob: extraFields.dateOfBirth || extraFields.dob,
        phoneNumber: extraFields.phoneNumber || targetId,
        phone: extraFields.phoneNumber || targetId,
        ...(sType === "NIN" && !isDemographics && !isNinPhone ? {
          nin: targetId,
          id_number: targetId,
          idNumber: targetId,
          national_identity_number: targetId,
          search_value: targetId,
        } : {}),
        ...(sType === "BVN" && !isBvnPhone && !isDemographics ? {
          bvn: targetId,
          id_number: targetId,
          idNumber: targetId,
          number: targetId,
          bvn_number: targetId,
          search_value: targetId,
        } : {}),
        ...(sType === "TIN" || sType === "TAX" ? {
          tinNumber: targetId,
          registrationNumber: targetId,
          rcNumber: extraFields.rcNumber || targetId,
          tin: targetId,
        } : {}),
        consent: extraFields.consent === true || extraFields.consent === "true" || req.body.consent === true,
      },
      preferredProviderId: req.body.providerId || req.body.preferredProvider || req.body.provider || undefined,
    });

    if (!portalResult.success) {
      // Automatic atomic refund since upstream verification failed
      try {
        await ServerWalletEngine.creditWallet(db, {
          userId: effectiveUserId,
          amount: serviceFee,
          serviceName: `${sType} Verification Refund`,
          provider: "SmartLink Refund Engine",
          description: `Automatic refund for failed ${sType} verification [${reference}]`,
          reference: `REFUND-${reference}`,
          type: "WALLET_REFUND",
        });
        writeDB(db);
      } catch (refundErr) {
        console.error("[/api/verify/engine] Refund error:", refundErr);
      }

      const rawError = portalResult.error || "";
      const isGatewayLowBalance =
        rawError.toLowerCase().includes("insufficient wallet balance") ||
        rawError.toLowerCase().includes("merchant account low balance") ||
        rawError.toLowerCase().includes("gateway merchant") ||
        rawError.toLowerCase().includes("gateway low balance");

      const isConfigMissing =
        rawError.toLowerCase().includes("not configured") ||
        rawError.toLowerCase().includes("credentials need verification") ||
        rawError.toLowerCase().includes("no provider selected") ||
        rawError.toLowerCase().includes("a provider must be explicitly selected") ||
        rawError.toLowerCase().includes("api key") ||
        rawError.toLowerCase().includes("secret key");

      return res.status(isConfigMissing ? 400 : 422).json({
        error: isGatewayLowBalance
          ? "Gateway Merchant Low Balance: The upstream provider API account has insufficient merchant credit (₦0.00). Your SmartLink user wallet is unaffected and was refunded. Please top up your provider merchant account or switch provider in Admin Dashboard."
          : portalResult.error || "Verification portals failed to confirm this identity record.",
        errorCode: isGatewayLowBalance
          ? "PROVIDER_MERCHANT_LOW_BALANCE"
          : isConfigMissing
            ? "PORTAL_CONFIG_REQUIRED"
            : "PORTAL_VERIFICATION_FAILED",
        friendlyMessage: isGatewayLowBalance
          ? "Gateway Merchant Low Balance"
          : isConfigMissing
            ? "Identity Portal Not Configured"
            : `${sType} Verification Failed`,
        details: isGatewayLowBalance
          ? "The upstream provider API account has insufficient funds (₦0.00) to fulfill this verification request. Your personal SmartLink wallet was refunded."
          : isConfigMissing
            ? "No active provider is configured or selected for this service. Please navigate to Admin Dashboard > Multi-Provider Matrix to select and activate a provider."
            : portalResult.error,
        wasFailedOver: portalResult.wasFailedOver,
        failoverChain: portalResult.failoverChain,
        refunded: true,
      });
    }

    const resolvedProviderName = portalResult.providerName || "Identity Verification Portal";

    // 3. Map verified data dynamically
    const rawData = portalResult.data || {};
    const parsedFields = await extractVerifiedIdentityFields(rawData, extraFields);

    const verifiedData: any = {
      ...rawData,
      fullName: parsedFields.fullName || rawData.fullName || rawData.name || [parsedFields.firstName, parsedFields.lastName].filter(Boolean).join(" ") || extraFields.fullName || "",
      firstName: parsedFields.firstName,
      lastName: parsedFields.lastName,
      surname: parsedFields.surname,
      middleName: parsedFields.middleName || rawData.middleName || "",
      gender: parsedFields.gender || rawData.gender || rawData.sex || "",
      dateOfBirth: parsedFields.dateOfBirth || rawData.dateOfBirth || rawData.dob || rawData.birthdate || rawData.date_of_birth || "",
      dob: parsedFields.dob || rawData.dob || rawData.dateOfBirth || rawData.birthdate || "",
      birthdate: parsedFields.birthdate || rawData.birthdate || rawData.dateOfBirth || "",
      phoneNumber: rawData.phoneNumber || rawData.phone || extraFields.phoneNumber || "",
      email: rawData.email || rawData.companyEmail || extraFields.email || "",
      address: rawData.address || (typeof rawData.residence === "string" ? rawData.residence : rawData.residence?.address1) || rawData.headOfficeAddress || "",
      stateOfOrigin: rawData.stateOfOrigin || rawData.state || "",
      lga: rawData.lga || rawData.localGov || rawData.residence?.lga || "",
      photoUrl: parsedFields.photoUrl || normalizePhotoUrl(rawData.photoUrl || rawData.photo || rawData.image || rawData.rawPhoto || ""),
      rawPhoto: parsedFields.photoUrl || normalizePhotoUrl(rawData.photoUrl || rawData.photo || rawData.image || rawData.rawPhoto || ""),
      taxOffice: rawData.taxOffice || undefined,
      businessType: rawData.businessType || undefined,
      decision: rawData.decision || undefined,
      similarityScore: rawData.similarityScore ?? rawData.confidence ?? undefined,
      isMatch: rawData.isMatch,
      livenessCheck: rawData.livenessCheck,
      livenessProbability: rawData.livenessProbability,
      faceDetected: rawData.faceDetected,
      overallRisk: rawData.overallRisk,
      screeningId: rawData.screeningId,
      matches: rawData.matches,
      isVerified: true,
      verificationsPassed: rawData.verificationsPassed || ["Database Record Match", "KYC Identity Verified", "Portal Switch Integrity Passed"],
      provider: resolvedProviderName,
      rawResponse: portalResult.data,
      wasFailedOver: portalResult.wasFailedOver,
      failoverChain: portalResult.failoverChain,
    };

    if (sType === "NIN") verifiedData.nin = rawData.nin || targetId;
  else if (sType === "BVN") verifiedData.bvn = rawData.bvn || targetId;
  else if (sType === "PHONE") verifiedData.phoneNumber = rawData.phoneNumber || targetId;
  else if (sType === "CAC") verifiedData.rcNumber = rawData.rcNumber || targetId;

  // Generate cryptographically signed QR payload for NIN
  let signedQrContent: string | undefined;
  if (sType === "NIN") {
    signedQrContent = signQRPayload({
      nin: verifiedData.nin || targetId,
      firstName: verifiedData.firstName,
      surname: verifiedData.lastName || verifiedData.fullName?.split(" ").pop() || "",
      middleName: verifiedData.middleName,
      dob: verifiedData.dateOfBirth,
    });
  }

  const responseTime = portalResult.responseTimeMs || Math.max(180, Date.now() - startTime);

  // 4. Save Verification Record to DB History
  if (!db.verificationHistory) db.verificationHistory = [];

  const maskedId = targetId.length > 6
    ? `${targetId.substring(0, 3)}****${targetId.substring(targetId.length - 4)}`
    : targetId;

  const historyItem = {
    id: `ver_${crypto.randomBytes(4).toString("hex")}`,
    userId: effectiveUserId,
    userEmail: debitRes.wallet.userEmail || "",
    service: sType,
    serviceTitle: `${sType} Verification`,
    providerName: resolvedProviderName,
    reference,
    receiptNumber,
    verifiedId: targetId,
    maskedId,
    status: "SUCCESS",
    fee: serviceFee,
    responseTime,
    createdAt: new Date().toISOString(),
    signedQrContent,
    data: verifiedData,
    wasFailedOver: portalResult.wasFailedOver,
  };

  db.verificationHistory.unshift(historyItem);

  // 5. Save Official Receipt to DB
  if (!db.receipts) db.receipts = [];
  db.receipts.unshift({
    id: `rcp_${Date.now()}`,
    receiptId: receiptNumber,
    reference,
    smartlinkReference: reference,
    providerReference: portalResult.providerReference || `PRV-GW-${crypto.randomBytes(4).toString("hex")}`,
    userId: effectiveUserId,
    service: sType,
    serviceTitle: `${sType} Identity Verification`,
    amountPaid: serviceFee,
    status: "SUCCESS",
    verifiedTarget: maskedId,
    timestamp: historyItem.createdAt,
    data: verifiedData,
  });

  // 6. Dispatch Central Notification
  if (!db.notifications) db.notifications = [];
  db.notifications.unshift({
    id: "NOTIF_" + Date.now(),
    notificationId: "NOTIF_" + Date.now(),
    userId: effectiveUserId,
    title: `${sType} Verification Successful`,
    body: `Your query for ${sType} (${maskedId}) was verified successfully via ${resolvedProviderName}.`,
    reference,
    read: false,
    type: "VERIFICATION",
    createdAt: new Date().toISOString()
  });

  // 7. Record Central Activity Log
  if (!db.activityLogs) db.activityLogs = [];
  db.activityLogs.unshift({
    id: "ACT_" + Date.now(),
    activityId: "ACT_" + Date.now(),
    userId: effectiveUserId,
    userEmail: debitRes.wallet.userEmail || "",
    activityType: "VERIFICATION",
    action: `${sType}_VERIFICATION_SUCCESS`,
    description: `Verified ${sType} identity record for [${maskedId}] via ${resolvedProviderName}`,
    status: "SUCCESS",
    ipAddress: "127.0.0.1",
    timestamp: new Date().toISOString()
  });

    writeDB(db);

    return res.json({
      success: true,
      status: "SUCCESS",
      reference,
      message: `${sType} successfully verified from ${resolvedProviderName}`,
      data: verifiedData,
      timestamp: historyItem.createdAt,
      providerName: resolvedProviderName,
      responseTime,
      receiptNumber,
      service: sType,
      fee: serviceFee,
      verifiedId: targetId,
      maskedId,
      signedQrContent,
      balance: debitRes?.wallet?.currentBalance ?? 0,
    });
  } catch (err: any) {
    console.error("[/api/verify/engine] Critical execution failure:", err);
    return res.status(500).json({
      success: false,
      error: err?.message || "Internal server error in verification engine pipeline.",
      errorCode: "SERVER_ERROR",
      friendlyMessage: "Verification Engine Execution Error",
      details: err?.message,
    });
  }
});

// Dedicated NIN Verification API Route (Production Portal)
app.post("/api/services/nin-verify", async (req, res) => {
  const startTime = Date.now();
  const { userId, nin, fullName, consent } = req.body;
  const db = readDB();

  const authCheck = await verifyUserOrAdminSession(req, userId, db);
  if (!authCheck.authorized) {
    return res.status(authCheck.reason?.includes("Authentication required") ? 401 : 403).json({ error: authCheck.reason || "Forbidden", errorCode: "AUTH_ERROR" });
  }

  const effectiveUserId = authCheck.isAdmin ? userId : authCheck.authenticatedUid!;
  if (!effectiveUserId) {
    return res.status(401).json({ error: "User authentication required.", errorCode: "AUTH_ERROR" });
  }

  const cleanNin = (nin || "").replace(/\s+/g, "").trim();
  if (!/^\d{11}$/.test(cleanNin)) {
    return res.status(400).json({
      error: "NIN must consist of exactly 11 numeric digits.",
      errorCode: "INVALID_INPUT",
      friendlyMessage: "Invalid NIN Format"
    });
  }

  if (!consent) {
    return res.status(400).json({
      error: "User consent confirmation is required for NIN verification under NIMC & NDPR regulations.",
      errorCode: "CONSENT_REQUIRED",
      friendlyMessage: "User Consent Missing"
    });
  }

  const fee = 500;
  const reference = secureRandomId("SML-VER-NIN-", 6);
  const receiptNumber = `REC-${reference}`;

  // Pre-execution atomic debit BEFORE upstream provider lookup
  let debitRes;
  try {
    debitRes = await ServerWalletEngine.debitWallet(db, {
      userId: effectiveUserId,
      amount: fee,
      serviceName: "NIN Identity Verification (NIMC)",
      provider: "NIMC Portal",
      description: `NIMC National ID Lookup: [${cleanNin.substring(0, 3)}****${cleanNin.substring(7)}]`,
      reference,
      fee: 0,
      recipientDetails: `NIN: ${cleanNin}`,
      type: "NIN_VERIFICATION",
      providerReference: `PENDING_${reference}`,
    });
  } catch (err: any) {
    return res.status(400).json({
      error: err.message || "Insufficient wallet balance to perform NIN verification.",
      errorCode: "WALLET_ERROR",
      friendlyMessage: "Insufficient Wallet Balance"
    });
  }

  // Execute verification via MultiProviderRoutingEngine with real connected providers (LumiID, Identro)
  const portalResult = await MultiProviderRoutingEngine.executeWithFailover(db, {
    service: "NIN",
    targetId: cleanNin,
    userId: effectiveUserId,
    userEmail: req.body.email || "",
    amount: fee,
    smartlinkReference: reference,
    extraData: { nin: cleanNin, idNumber: cleanNin, fullName, verificationType: "NIN", consent: Boolean(consent) },
    preferredProviderId: req.body.providerId || req.body.provider || req.body.preferredProvider,
  });

  if (!portalResult.success) {
    try {
      await ServerWalletEngine.creditWallet(db, {
        userId: effectiveUserId,
        amount: fee,
        serviceName: "NIN Verification Refund",
        provider: "SmartLink Refund Engine",
        description: `Automatic refund for failed NIN verification [${reference}]`,
        reference: `REFUND-${reference}`,
        type: "WALLET_REFUND",
      });
      writeDB(db);
    } catch (refundErr) {
      console.error("[nin-verify] Refund error:", refundErr);
    }

    AuditLogRepository.recordLog({
      user_id: effectiveUserId,
      action: "SERVICE_EXECUTION",
      resource_type: "NIN_VERIFICATION",
      resource_id: reference,
      status: "FAILURE",
      details: `NIN Verification failed for [${cleanNin.substring(0, 3)}****${cleanNin.substring(7)}]: ${portalResult.error || "Provider error"}`,
      ip_address: (req.headers["x-forwarded-for"] as string) || req.ip || "127.0.0.1",
      user_agent: (req.headers["user-agent"] as string) || "Browser",
    }).catch(() => {});

    return res.status(422).json({
      error: portalResult.error || "Identity verification provider could not confirm this record.",
      errorCode: "PROVIDER_FAILED",
      friendlyMessage: "NIN Verification Failed",
      details: portalResult.error,
      wasFailedOver: portalResult.wasFailedOver,
      failoverChain: portalResult.failoverChain,
      refunded: true,
    });
  }

  const resolvedProviderName = portalResult.providerName || "NIMC Portal";

  const maskedId = `${cleanNin.substring(0, 3)}****${cleanNin.substring(7)}`;

  // 3. Extract real verified data directly from provider's response
  const rawData = portalResult.data || {};
  const parsedFields = await extractVerifiedIdentityFields(rawData);

  const verifiedData: any = {
    ...rawData,
    nin: rawData.nin || rawData.idNumber || cleanNin,
    fullName: parsedFields.fullName || rawData.fullName || rawData.name || [parsedFields.firstName, parsedFields.lastName].filter(Boolean).join(" ") || fullName || "",
    firstName: parsedFields.firstName,
    lastName: parsedFields.lastName,
    surname: parsedFields.surname,
    middleName: parsedFields.middleName || rawData.middleName || "",
    gender: parsedFields.gender || rawData.gender || rawData.sex || "",
    dateOfBirth: parsedFields.dateOfBirth || rawData.dateOfBirth || rawData.dob || rawData.birthdate || rawData.date_of_birth || "",
    dob: parsedFields.dob || rawData.dob || rawData.dateOfBirth || rawData.birthdate || "",
    birthdate: parsedFields.birthdate || rawData.birthdate || rawData.dateOfBirth || "",
    phoneNumber: rawData.phoneNumber || rawData.phone || rawData.mobile || "",
    address: rawData.address || rawData.residence || "",
    stateOfOrigin: rawData.stateOfOrigin || rawData.state || "",
    lga: rawData.lga || rawData.localGov || "",
    photoUrl: parsedFields.photoUrl || normalizePhotoUrl(rawData.photoUrl || rawData.photo || rawData.image || rawData.rawPhoto || ""),
    rawPhoto: parsedFields.photoUrl || normalizePhotoUrl(rawData.photoUrl || rawData.photo || rawData.image || rawData.rawPhoto || ""),
    isVerified: true,
    verificationsPassed: rawData.verificationsPassed || ["NIMC Database Record Match", "Identity Verified"],
    provider: resolvedProviderName,
    rawResponse: portalResult.data,
    wasFailedOver: portalResult.wasFailedOver,
  };

  // Generate cryptographically signed QR payload for direct offline validation
  const signedQrContent = signQRPayload({
    nin: cleanNin,
    firstName: verifiedData.firstName,
    surname: verifiedData.lastName || verifiedData.fullName?.split(" ").pop() || "",
    middleName: verifiedData.middleName,
    dob: verifiedData.dateOfBirth,
  });

  const responseTime = portalResult.responseTimeMs || Math.max(180, Date.now() - startTime);

  const historyItem = {
    id: `ver_${Math.random().toString(36).substring(2, 9)}`,
    userId: effectiveUserId,
    userEmail: debitRes.wallet.userEmail || "",
    service: "NIN",
    serviceTitle: "NIN Identity Verification",
    providerName: resolvedProviderName,
    reference,
    receiptNumber,
    verifiedId: cleanNin,
    maskedId,
    status: "SUCCESS",
    fee,
    responseTime,
    createdAt: new Date().toISOString(),
    signedQrContent,
    data: verifiedData,
    wasFailedOver: portalResult.wasFailedOver,
  };

  if (!db.verificationHistory) db.verificationHistory = [];
  db.verificationHistory.unshift(historyItem);

  if (!db.receipts) db.receipts = [];
  db.receipts.unshift({
    id: `rcp_${Date.now()}`,
    receiptId: receiptNumber,
    reference,
    smartlinkReference: reference,
    providerReference: portalResult.providerReference || `NIMC-GW-${Math.floor(100000 + Math.random() * 900000)}`,
    userId: effectiveUserId,
    service: "NIN",
    serviceTitle: "NIN Identity Verification",
    amountPaid: fee,
    status: "SUCCESS",
    verifiedTarget: maskedId,
    timestamp: historyItem.createdAt,
    data: verifiedData,
  });

  if (!db.notifications) db.notifications = [];
  db.notifications.unshift({
    id: "NOTIF_" + Date.now(),
    notificationId: "NOTIF_" + Date.now(),
    userId: effectiveUserId,
    title: "NIN Verification Successful",
    body: `NIN record (${maskedId}) verified successfully via ${resolvedProviderName}.`,
    reference,
    read: false,
    type: "VERIFICATION",
    createdAt: new Date().toISOString()
  });

  if (!db.activityLogs) db.activityLogs = [];
  db.activityLogs.unshift({
    id: "ACT_" + Date.now(),
    activityId: "ACT_" + Date.now(),
    userId: effectiveUserId,
    userEmail: debitRes.wallet.userEmail || "",
    activityType: "VERIFICATION",
    action: "NIN_VERIFICATION_SUCCESS",
    description: `Verified NIN record [${maskedId}] via ${resolvedProviderName}`,
    status: "SUCCESS",
    ipAddress: "127.0.0.1",
    timestamp: new Date().toISOString()
  });

  // ENFORCED TURSO SQL & db.json SYNC: Record NIN service execution in Turso & db.json
  AuditLogRepository.recordLog({
    user_id: effectiveUserId,
    action: "SERVICE_EXECUTION",
    resource_type: "NIN_VERIFICATION",
    resource_id: reference,
    status: "SUCCESS",
    details: `Verified NIN record [${maskedId}] via ${resolvedProviderName}. Ref: ${reference}`,
    ip_address: (req.headers["x-forwarded-for"] as string) || req.ip || "127.0.0.1",
    user_agent: (req.headers["user-agent"] as string) || "Browser",
  }).catch(() => {});

  writeDB(db);

  return res.json({
    success: true,
    status: "SUCCESS",
    reference,
    message: `NIN successfully verified from ${resolvedProviderName}`,
    data: verifiedData,
    timestamp: historyItem.createdAt,
    providerName: resolvedProviderName,
    responseTime,
    receiptNumber,
    service: "NIN",
    fee,
    verifiedId: cleanNin,
    maskedId,
    signedQrContent,
    balance: debitRes.wallet.currentBalance,
  });
});

// Dedicated BVN Verification API Route (Production NIBSS Portal)
app.post("/api/services/bvn-verify", async (req, res) => {
  const startTime = Date.now();
  const { userId, bvn, fullName, consent, referenceNote, verificationPurpose } = req.body;
  const db = readDB();

  const authCheck = await verifyUserOrAdminSession(req, userId, db);
  if (!authCheck.authorized) {
    return res.status(authCheck.reason?.includes("Authentication required") ? 401 : 403).json({ error: authCheck.reason || "Forbidden", errorCode: "AUTH_ERROR" });
  }

  const effectiveUserId = authCheck.isAdmin ? userId : authCheck.authenticatedUid!;
  if (!effectiveUserId) {
    return res.status(401).json({ error: "User authentication required.", errorCode: "AUTH_ERROR" });
  }

  const cleanBvn = (bvn || "").replace(/\s+/g, "").trim();
  if (!/^\d{11}$/.test(cleanBvn)) {
    return res.status(400).json({
      error: "BVN must consist of exactly 11 numeric digits.",
      errorCode: "INVALID_INPUT",
      friendlyMessage: "Invalid BVN Format"
    });
  }

  if (!consent) {
    return res.status(400).json({
      error: "User consent confirmation is required for BVN verification under NIBSS & NDPR regulations.",
      errorCode: "CONSENT_REQUIRED",
      friendlyMessage: "User Consent Missing"
    });
  }

  const fee = 500;
  const reference = secureRandomId("SML-VER-BVN-", 6);
  const receiptNumber = `REC-${reference}`;

  // Pre-execution atomic debit BEFORE upstream provider lookup
  let debitRes;
  try {
    debitRes = await ServerWalletEngine.debitWallet(db, {
      userId: effectiveUserId,
      amount: fee,
      serviceName: "BVN Identity Verification (NIBSS)",
      provider: "NIBSS Portal",
      description: `NIBSS Central Banking Lookup: [${cleanBvn.substring(0, 3)}****${cleanBvn.substring(7)}]`,
      reference,
      fee: 0,
      recipientDetails: `BVN: ${cleanBvn}`,
      type: "BVN_VERIFICATION",
      providerReference: `PENDING_${reference}`,
    });
  } catch (err: any) {
    return res.status(400).json({
      error: err.message || "Insufficient wallet balance to perform BVN verification.",
      errorCode: "WALLET_ERROR",
      friendlyMessage: "Insufficient Wallet Balance"
    });
  }

  // Execute verification via MultiProviderRoutingEngine with real connected providers (LumiID, Identro)
  const portalResult = await MultiProviderRoutingEngine.executeWithFailover(db, {
    service: "BVN",
    targetId: cleanBvn,
    userId: effectiveUserId,
    userEmail: req.body.email || "",
    amount: fee,
    smartlinkReference: reference,
    extraData: {
      bvn: cleanBvn,
      id_number: cleanBvn,
      idNumber: cleanBvn,
      number: cleanBvn,
      bvn_number: cleanBvn,
      search_value: cleanBvn,
      fullName,
      referenceNote,
      verificationPurpose,
      verificationType: "BVN",
      consent: Boolean(consent),
    },
    preferredProviderId: req.body.providerId || req.body.provider || req.body.preferredProvider || undefined,
  });

  if (!portalResult.success) {
    try {
      await ServerWalletEngine.creditWallet(db, {
        userId: effectiveUserId,
        amount: fee,
        serviceName: "BVN Verification Refund",
        provider: "SmartLink Refund Engine",
        description: `Automatic refund for failed BVN verification [${reference}]`,
        reference: `REFUND-${reference}`,
        type: "WALLET_REFUND",
      });
      writeDB(db);
    } catch (refundErr) {
      console.error("[bvn-verify] Refund error:", refundErr);
    }

    AuditLogRepository.recordLog({
      user_id: effectiveUserId,
      action: "SERVICE_EXECUTION",
      resource_type: "BVN_VERIFICATION",
      resource_id: reference,
      status: "FAILURE",
      details: `BVN Verification failed for [${cleanBvn.substring(0, 3)}****${cleanBvn.substring(7)}]: ${portalResult.error || "Provider error"}`,
      ip_address: (req.headers["x-forwarded-for"] as string) || req.ip || "127.0.0.1",
      user_agent: (req.headers["user-agent"] as string) || "Browser",
    }).catch(() => {});

    return res.status(422).json({
      error: portalResult.error || "Verification provider could not confirm this record.",
      errorCode: "PROVIDER_FAILED",
      friendlyMessage: "BVN Verification Failed",
      details: portalResult.error,
      wasFailedOver: portalResult.wasFailedOver,
      failoverChain: portalResult.failoverChain,
      refunded: true,
    });
  }

  const resolvedProviderName = portalResult.providerName || "NIBSS Portal";

  const maskedId = `${cleanBvn.substring(0, 3)}****${cleanBvn.substring(7)}`;

  // 3. Extract real verified data directly from provider's response
  const rawData = portalResult.data || {};
  const verifiedData: any = {
    ...rawData,
    bvn: rawData.bvn || rawData.idNumber || cleanBvn,
    fullName: rawData.fullName || rawData.name || [rawData.firstName, rawData.lastName].filter(Boolean).join(" ") || fullName || "",
    firstName: rawData.firstName || "",
    lastName: rawData.lastName || "",
    middleName: rawData.middleName || "",
    gender: rawData.gender || rawData.sex || "",
    dateOfBirth: rawData.dateOfBirth || rawData.dob || "",
    phoneNumber: rawData.phoneNumber || rawData.phone || rawData.mobile || "",
    address: rawData.address || rawData.residence || "",
    stateOfOrigin: rawData.stateOfOrigin || rawData.state || "",
    lga: rawData.lga || rawData.localGov || "",
    photoUrl: normalizePhotoUrl(rawData.photoUrl || rawData.photo || rawData.image || ""),
    isVerified: true,
    verificationPurpose: verificationPurpose || "KYC Onboarding",
    referenceNote: referenceNote || "",
    verificationsPassed: rawData.verificationsPassed || ["NIBSS Central Switch Match", "Bank Account Linkage Active"],
    provider: resolvedProviderName,
    rawResponse: portalResult.data,
    wasFailedOver: portalResult.wasFailedOver,
  };

  const responseTime = portalResult.responseTimeMs || Math.max(180, Date.now() - startTime);

  const historyItem = {
    id: `ver_${Math.random().toString(36).substring(2, 9)}`,
    userId: effectiveUserId,
    userEmail: debitRes.wallet.userEmail || "",
    service: "BVN",
    serviceTitle: "BVN Identity Verification",
    providerName: resolvedProviderName,
    reference,
    receiptNumber,
    verifiedId: cleanBvn,
    maskedId,
    status: "SUCCESS",
    fee,
    responseTime,
    createdAt: new Date().toISOString(),
    data: verifiedData,
    wasFailedOver: portalResult.wasFailedOver,
  };

  if (!db.verificationHistory) db.verificationHistory = [];
  db.verificationHistory.unshift(historyItem);

  if (!db.receipts) db.receipts = [];
  db.receipts.unshift({
    id: `rcp_${Date.now()}`,
    receiptId: receiptNumber,
    reference,
    smartlinkReference: reference,
    providerReference: portalResult.providerReference || `NIBSS-GW-${Math.floor(100000 + Math.random() * 900000)}`,
    userId: effectiveUserId,
    service: "BVN",
    serviceTitle: "BVN Identity Verification",
    amountPaid: fee,
    status: "SUCCESS",
    verifiedTarget: maskedId,
    timestamp: historyItem.createdAt,
    data: verifiedData,
  });

  if (!db.notifications) db.notifications = [];
  db.notifications.unshift({
    id: "NOTIF_" + Date.now(),
    notificationId: "NOTIF_" + Date.now(),
    userId: effectiveUserId,
    title: "BVN Verification Successful",
    body: `BVN record (${maskedId}) verified successfully via ${resolvedProviderName}.`,
    reference,
    read: false,
    type: "VERIFICATION",
    createdAt: new Date().toISOString()
  });

  if (!db.activityLogs) db.activityLogs = [];
  db.activityLogs.unshift({
    id: "ACT_" + Date.now(),
    activityId: "ACT_" + Date.now(),
    userId: effectiveUserId,
    userEmail: debitRes.wallet.userEmail || "",
    activityType: "VERIFICATION",
    action: "BVN_VERIFICATION_SUCCESS",
    description: `Verified BVN record [${maskedId}] via ${resolvedProviderName}`,
    status: "SUCCESS",
    ipAddress: "127.0.0.1",
    timestamp: new Date().toISOString()
  });

  // ENFORCED TURSO SQL & db.json SYNC: Record BVN service execution in Turso & db.json
  AuditLogRepository.recordLog({
    user_id: effectiveUserId,
    action: "SERVICE_EXECUTION",
    resource_type: "BVN_VERIFICATION",
    resource_id: reference,
    status: "SUCCESS",
    details: `Verified BVN record [${maskedId}] via ${resolvedProviderName}. Ref: ${reference}`,
    ip_address: (req.headers["x-forwarded-for"] as string) || req.ip || "127.0.0.1",
    user_agent: (req.headers["user-agent"] as string) || "Browser",
  }).catch(() => {});

  writeDB(db);

  return res.json({
    success: true,
    status: "SUCCESS",
    reference,
    message: `BVN successfully verified from ${resolvedProviderName}`,
    data: verifiedData,
    timestamp: historyItem.createdAt,
    providerName: resolvedProviderName,
    responseTime,
    receiptNumber,
    service: "BVN",
    fee,
    verifiedId: cleanBvn,
    maskedId,
    balance: debitRes.wallet.currentBalance,
  });
});

// Dedicated CAC Business Verification API Route (Production CAC Portal)
app.post("/api/services/cac-verify", async (req, res) => {
  const startTime = Date.now();
  const {
    userId,
    verificationType = "COMPANY_RC",
    registrationNumber = "",
    businessName = "",
    consent,
    referenceNote = "",
    verificationPurpose = "Corporate Due Diligence",
  } = req.body;
  const db = readDB();

  const authCheck = await verifyUserOrAdminSession(req, userId, db);
  if (!authCheck.authorized) {
    return res.status(authCheck.reason?.includes("Authentication required") ? 401 : 403).json({ error: authCheck.reason || "Forbidden", errorCode: "AUTH_ERROR" });
  }

  const effectiveUserId = authCheck.isAdmin ? userId : authCheck.authenticatedUid!;

  const cleanRegNo = (registrationNumber || "").replace(/\s+/g, " ").trim();
  const cleanBizName = (businessName || "").trim();

  const isNameSearch = verificationType === "BUSINESS_NAME" || verificationType === "CAC_NAME_SEARCH" || verificationType === "CAC_COMPANY_SEARCH";

  if (isNameSearch) {
    const targetSearch = cleanBizName || cleanRegNo;
    if (!targetSearch || targetSearch.length < 3) {
      return res.status(400).json({
        error: "Business or Company Name must be at least 3 characters.",
        errorCode: "INVALID_INPUT",
        friendlyMessage: "Invalid Business Name",
      });
    }
  } else {
    if (!cleanRegNo || cleanRegNo.length < 3) {
      return res.status(400).json({
        error: "CAC Registration Number must be at least 3 characters (e.g. RC1234567, BN2345678).",
        errorCode: "INVALID_INPUT",
        friendlyMessage: "Invalid Registration Number",
      });
    }
  }

  if (!consent) {
    return res.status(400).json({
      error: "User consent confirmation is required for CAC verification under regulatory guidelines.",
      errorCode: "CONSENT_REQUIRED",
      friendlyMessage: "Regulatory Consent Missing",
    });
  }

  let fee = 500;
  try {
    const tursoPrice = await ServicePriceRepository.getPriceByServiceId("id_cac_verification");
    if (tursoPrice && tursoPrice.is_active && tursoPrice.price > 0) {
      fee = Number(tursoPrice.price);
    }
  } catch {}
  const reference = secureRandomId("SML-VER-CAC-", 6);
  const targetId = isNameSearch ? (cleanBizName || cleanRegNo) : cleanRegNo;

  // Pre-execution atomic debit BEFORE consuming provider API quota
  const userRecord = await usersStore.getUserById(effectiveUserId);
  if (!userRecord) return res.status(404).json({ error: "User account not found.", errorCode: "USER_NOT_FOUND" });
  if (userRecord.status === "SUSPENDED") return res.status(403).json({ error: "Account is suspended.", errorCode: "ACCOUNT_SUSPENDED" });

  let debitRes;
  try {
    debitRes = await ServerWalletEngine.debitWallet(db, {
      userId: effectiveUserId,
      amount: fee,
      serviceName: "CAC Business Verification (CAC National)",
      provider: "CAC Enterprise Portal",
      description: `CAC Business Registry Lookup: [${verificationType === "BUSINESS_NAME" ? cleanBizName : cleanRegNo}]`,
      reference,
      fee: 0,
      recipientDetails: `CAC Query: ${verificationType === "BUSINESS_NAME" ? cleanBizName : cleanRegNo}`,
      type: "CAC_VERIFICATION",
      providerReference: `PENDING_${reference}`,
    });
  } catch (err: any) {
    return res.status(400).json({
      error: err.message || "Insufficient wallet balance to perform CAC business verification.",
      errorCode: "INSUFFICIENT_FUNDS",
      friendlyMessage: "Insufficient Wallet Balance",
    });
  }

  // 1. Call real CAC identity verification provider using MultiProviderRoutingEngine (Prioritizing Identro)
  const portalResult = await MultiProviderRoutingEngine.executeWithFailover(db, {
    service: "CAC",
    targetId,
    userId: effectiveUserId,
    userEmail: req.body.email || "",
    amount: fee,
    smartlinkReference: reference,
    extraData: {
      registrationNumber: cleanRegNo,
      businessName: cleanBizName || cleanRegNo,
      companyName: cleanBizName || cleanRegNo,
      verificationType,
      referenceNote,
      verificationPurpose,
      consent: Boolean(consent),
      rcNumber: cleanRegNo,
    },
    preferredProviderId: req.body.providerId || req.body.provider || req.body.preferredProvider || undefined,
  });

  if (!portalResult.success) {
    try {
      await ServerWalletEngine.creditWallet(db, {
        userId: effectiveUserId,
        amount: fee,
        serviceName: "CAC Verification Refund",
        provider: "SmartLink Refund Engine",
        description: `Automatic refund for failed CAC verification [${reference}]`,
        reference: `REFUND-${reference}`,
        type: "WALLET_REFUND",
      });
      writeDB(db);
    } catch (refundErr) {
      console.error("[cac-verify] Refund error:", refundErr);
    }

    const isNoProvider = portalResult.error?.includes("No active provider configured") || portalResult.error?.includes("not configured");
    return res.status(isNoProvider ? 400 : 422).json({
      error: isNoProvider
        ? "Identity verification provider not configured."
        : (portalResult.error || "Verification provider could not confirm this record."),
      errorCode: isNoProvider ? "PROVIDER_NOT_CONFIGURED" : "PROVIDER_FAILED",
      friendlyMessage: isNoProvider ? "Identity Provider Not Configured" : "CAC Verification Failed",
      details: portalResult.error,
      wasFailedOver: portalResult.wasFailedOver,
      failoverChain: portalResult.failoverChain,
      refunded: true,
    });
  }

  const resolvedProviderName = portalResult.providerName || "CAC Enterprise Portal";

  const maskedId = targetId.length > 8
    ? `${targetId.substring(0, 4)}***${targetId.substring(targetId.length - 3)}`
    : targetId;

  // 3. Extract real verified data from provider's response
  const rawData = portalResult.data || {};
  const verifiedData: any = {
    ...rawData,
    companyName: rawData.companyName || rawData.name || rawData.businessName || cleanBizName || "",
    rcNumber: rawData.rcNumber || rawData.registrationNumber || cleanRegNo || "",
    bnNumber: rawData.bnNumber || (verificationType === "BUSINESS_NAME" ? cleanRegNo : undefined),
    itNumber: rawData.itNumber || (verificationType === "INCORPORATED_TRUSTEE" ? cleanRegNo : undefined),
    companyStatus: rawData.companyStatus || rawData.status || "ACTIVE",
    registrationDate: rawData.registrationDate || rawData.incorporationDate || "",
    companyType:
      rawData.companyType ||
      (verificationType === "BUSINESS_NAME"
        ? "Business Name Enterprise"
        : verificationType === "INCORPORATED_TRUSTEE"
        ? "Incorporated Trustee"
        : "Private Limited Company"),
    address: rawData.address || rawData.headOfficeAddress || rawData.headOffice || "",
    branchAddress: rawData.branchAddress || "",
    state: rawData.state || "",
    lga: rawData.lga || "",
    classification: rawData.classification || "",
    natureOfBusiness: rawData.natureOfBusiness || rawData.businessNature || "",
    email: rawData.email || rawData.companyEmail || "",
    directors: rawData.directors || rawData.affiliates || rawData.proprietors || [],
    shareCapital: rawData.shareCapital || "",
    shareCapitalInWords: rawData.shareCapitalInWords || "",
    isVerified: true,
    verificationPurpose,
    referenceNote,
    verificationsPassed: rawData.verificationsPassed || ["CAC Corporate Register Match"],
    rawResponse: portalResult.data,
  };

  const receiptNumber = `REC-${reference}`;
  const responseTime = portalResult.responseTimeMs || Math.max(180, Date.now() - startTime);

  const historyItem = {
    id: `ver_${crypto.randomBytes(4).toString("hex")}`,
    userId: effectiveUserId,
    userEmail: debitRes.wallet.userEmail || "",
    service: "CAC",
    serviceTitle: "CAC Business Verification",
    providerName: resolvedProviderName,
    reference,
    receiptNumber,
    verifiedId: targetId,
    maskedId,
    status: "SUCCESS",
    fee,
    responseTime,
    createdAt: new Date().toISOString(),
    data: verifiedData,
  };

  if (!db.verificationHistory) db.verificationHistory = [];
  db.verificationHistory.unshift(historyItem);

  if (!db.receipts) db.receipts = [];
  db.receipts.unshift({
    id: `rcp_${Date.now()}`,
    receiptId: receiptNumber,
    reference,
    smartlinkReference: reference,
    providerReference: portalResult.providerReference || `CAC-GW-${crypto.randomBytes(4).toString("hex")}`,
    userId: effectiveUserId,
    service: "CAC",
    serviceTitle: "CAC Business Verification",
    amountPaid: fee,
    status: "SUCCESS",
    verifiedTarget: maskedId,
    timestamp: historyItem.createdAt,
    data: verifiedData,
  });

  if (!db.notifications) db.notifications = [];
  db.notifications.unshift({
    id: "NOTIF_" + Date.now(),
    notificationId: "NOTIF_" + Date.now(),
    userId: effectiveUserId,
    title: "CAC Business Verification Successful",
    body: `Corporate entity record (${verifiedData.companyName || maskedId}) verified successfully via ${resolvedProviderName}.`,
    reference,
    read: false,
    type: "VERIFICATION",
    createdAt: new Date().toISOString(),
  });

  if (!db.activityLogs) db.activityLogs = [];
  db.activityLogs.unshift({
    id: "ACT_" + Date.now(),
    activityId: "ACT_" + Date.now(),
    userId: effectiveUserId,
    userEmail: debitRes.wallet.userEmail || "",
    activityType: "VERIFICATION",
    action: "CAC_VERIFICATION_SUCCESS",
    description: `Verified CAC corporate entity [${verifiedData.companyName || maskedId}] via ${resolvedProviderName}`,
    status: "SUCCESS",
    ipAddress: "127.0.0.1",
    timestamp: new Date().toISOString(),
  });

  writeDB(db);

  res.json({
    success: true,
    status: "SUCCESS",
    reference,
    message: `CAC corporate entity successfully verified from ${resolvedProviderName}`,
    data: verifiedData,
    timestamp: historyItem.createdAt,
    providerName: resolvedProviderName,
    responseTime,
    receiptNumber,
    service: "CAC",
    fee,
    verifiedId: targetId,
    maskedId,
    balance: debitRes.wallet.currentBalance,
  });
});

// Dedicated TIN Tax Verification API Route (Joint Tax Board Portal)
app.post("/api/services/tin-verify", async (req, res) => {
  const startTime = Date.now();
  const {
    userId,
    verificationType = "VERIFY_BY_TIN",
    tinNumber = "",
    businessName = "",
    rcNumber = "",
    phoneNumber = "",
    consent,
    referenceNote = "",
    verificationPurpose = "Tax Compliance & Filing Audit",
  } = req.body;
  const db = readDB();

  const authCheck = await verifyUserOrAdminSession(req, userId, db);
  if (!authCheck.authorized) {
    return res.status(authCheck.reason?.includes("Authentication required") ? 401 : 403).json({ error: authCheck.reason || "Forbidden", errorCode: "AUTH_ERROR" });
  }

  const effectiveUserId = authCheck.isAdmin ? userId : authCheck.authenticatedUid!;

  const cleanTin = (tinNumber || "").replace(/\s+/g, "").trim();
  const cleanBizName = (businessName || "").trim();
  const cleanRc = (rcNumber || "").replace(/\s+/g, "").trim();
  const cleanPhone = (phoneNumber || "").replace(/\s+/g, "").trim();

  if (verificationType === "VERIFY_BY_TIN") {
    if (!cleanTin || cleanTin.length < 5) {
      return res.status(400).json({
        error: "Tax Identification Number (TIN) must be at least 5 characters.",
        errorCode: "INVALID_INPUT",
        friendlyMessage: "Invalid TIN Number",
      });
    }
  } else if (verificationType === "VERIFY_BY_BUSINESS_NAME") {
    if (!cleanBizName || cleanBizName.length < 3) {
      return res.status(400).json({
        error: "Registered Business Name must be at least 3 characters.",
        errorCode: "INVALID_INPUT",
        friendlyMessage: "Invalid Business Name",
      });
    }
  } else if (verificationType === "VERIFY_BY_RC_NUMBER") {
    if (!cleanRc || cleanRc.length < 3) {
      return res.status(400).json({
        error: "RC or Business Registration Number must be at least 3 characters.",
        errorCode: "INVALID_INPUT",
        friendlyMessage: "Invalid RC Number",
      });
    }
  } else if (verificationType === "VERIFY_BY_PHONE") {
    if (!cleanPhone || cleanPhone.length < 10) {
      return res.status(400).json({
        error: "Valid Nigerian Phone Number is required for TIN retrieval.",
        errorCode: "INVALID_INPUT",
        friendlyMessage: "Invalid Phone Number",
      });
    }
  }

  if (!consent) {
    return res.status(400).json({
      error: "User consent confirmation is required for TIN verification under JTB & FIRS regulatory guidelines.",
      errorCode: "CONSENT_REQUIRED",
      friendlyMessage: "Regulatory Consent Missing",
    });
  }

  const fee = 500;
  const reference = secureRandomId("SML-VER-TIN-", 6);

  const targetId =
    verificationType === "VERIFY_BY_TIN"
      ? cleanTin
      : verificationType === "VERIFY_BY_RC_NUMBER"
      ? cleanRc
      : verificationType === "VERIFY_BY_BUSINESS_NAME"
      ? cleanBizName
      : cleanPhone;

  // Pre-execution atomic debit BEFORE consuming provider API quota
  const userRecord = await usersStore.getUserById(effectiveUserId);
  if (!userRecord) return res.status(404).json({ error: "User account not found.", errorCode: "USER_NOT_FOUND" });
  if (userRecord.status === "SUSPENDED") return res.status(403).json({ error: "Account is suspended.", errorCode: "ACCOUNT_SUSPENDED" });

  let debitRes;
  try {
    debitRes = await ServerWalletEngine.debitWallet(db, {
      userId: effectiveUserId,
      amount: fee,
      serviceName: "TIN Tax Verification (JTB / FIRS)",
      provider: "Joint Tax Board (JTB) Portal",
      description: `TIN Tax Record Query: [${targetId}]`,
      reference,
      fee: 0,
      recipientDetails: `TIN Query: ${targetId}`,
      type: "TIN_VERIFICATION",
      providerReference: `PENDING_${reference}`,
    });
  } catch (err: any) {
    return res.status(400).json({
      error: err.message || "Insufficient wallet balance to perform TIN verification.",
      errorCode: "INSUFFICIENT_FUNDS",
      friendlyMessage: "Insufficient Wallet Balance",
    });
  }

  // 1. Call real TIN identity verification provider via MultiProviderRoutingEngine
  const portalResult = await MultiProviderRoutingEngine.executeWithFailover(db, {
    service: "TIN",
    targetId,
    userId: effectiveUserId,
    userEmail: req.body.email || "",
    amount: fee,
    smartlinkReference: reference,
    extraData: {
      tinNumber: cleanTin,
      businessName: cleanBizName,
      rcNumber: cleanRc,
      phoneNumber: cleanPhone,
      phone: cleanPhone,
      registrationNumber: cleanTin || cleanRc || cleanBizName || targetId,
      verificationType,
      serviceType: verificationType === "VERIFY_BY_PHONE" ? "TIN_RETRIEVAL" : "TIN_VALIDATION",
      referenceNote,
      verificationPurpose,
      consent: Boolean(consent),
    },
    preferredProviderId: req.body.providerId || req.body.provider || req.body.preferredProvider || undefined,
  });

  if (!portalResult.success) {
    try {
      await ServerWalletEngine.creditWallet(db, {
        userId: effectiveUserId,
        amount: fee,
        serviceName: "TIN Verification Refund",
        provider: "SmartLink Refund Engine",
        description: `Automatic refund for failed TIN verification [${reference}]`,
        reference: `REFUND-${reference}`,
        type: "WALLET_REFUND",
      });
      writeDB(db);
    } catch (refundErr) {
      console.error("[tin-verify] Refund error:", refundErr);
    }

    const isNoProvider = portalResult.error?.includes("No active provider configured") || portalResult.error?.includes("not configured");
    return res.status(isNoProvider ? 400 : 422).json({
      error: isNoProvider
        ? "Identity verification provider not configured."
        : (portalResult.error || "Verification provider could not confirm this record."),
      errorCode: isNoProvider ? "PROVIDER_NOT_CONFIGURED" : "PROVIDER_FAILED",
      friendlyMessage: isNoProvider ? "Identity Provider Not Configured" : "TIN Verification Failed",
      details: portalResult.error,
      wasFailedOver: portalResult.wasFailedOver,
      failoverChain: portalResult.failoverChain,
      refunded: true,
    });
  }

  const resolvedProviderName = portalResult.providerName || "Joint Tax Board (JTB) Portal";

  const maskedId =
    targetId.length > 8
      ? `${targetId.substring(0, 4)}***${targetId.substring(targetId.length - 3)}`
      : targetId;

  // 3. Extract real verified data from provider's response
  const rawData = portalResult.data || {};
  const verifiedData: any = {
    ...rawData,
    tin: rawData.tin || rawData.tinNumber || (verificationType === "VERIFY_BY_TIN" ? cleanTin : ""),
    taxpayerName: rawData.taxpayerName || rawData.name || rawData.companyName || cleanBizName || "",
    businessName: rawData.businessName || rawData.taxpayerName || rawData.name || cleanBizName || "",
    rcNumber: rawData.rcNumber || cleanRc || "",
    taxOffice: rawData.taxOffice || rawData.tax_office || rawData.office || "",
    businessType: rawData.businessType || rawData.business_type || "",
    taxStatus: rawData.taxStatus || rawData.status || "ACTIVE / COMPLIANT",
    registrationDate: rawData.registrationDate || rawData.taxRegistrationDate || "",
    taxpayerType: rawData.businessType || rawData.taxpayerType || "Corporate Taxpayer",
    taxpayerCategory: rawData.businessType || rawData.taxpayerCategory || "Private Enterprise",
    email: rawData.email || "",
    phone: rawData.phone || rawData.phoneNumber || "",
    jurisdiction: rawData.jurisdiction || "Federal Inland Revenue Service (FIRS)",
    isVerified: true,
    verificationPurpose,
    referenceNote,
    verificationsPassed: rawData.verificationsPassed || [
      "JTB Central Taxpayer Record Match",
      "FIRS Compliance Status Active",
    ],
    rawResponse: portalResult.data,
  };

  const receiptNumber = `REC-${reference}`;
  const responseTime = portalResult.responseTimeMs || Math.max(180, Date.now() - startTime);

  const historyItem = {
    id: `ver_${crypto.randomBytes(4).toString("hex")}`,
    userId: effectiveUserId,
    userEmail: debitRes.wallet.userEmail || "",
    service: "TIN",
    serviceTitle: "TIN Tax Verification",
    providerName: resolvedProviderName,
    reference,
    receiptNumber,
    verifiedId: targetId,
    maskedId,
    status: "SUCCESS",
    fee,
    responseTime,
    createdAt: new Date().toISOString(),
    data: verifiedData,
  };

  if (!db.verificationHistory) db.verificationHistory = [];
  db.verificationHistory.unshift(historyItem);

  if (!db.receipts) db.receipts = [];
  db.receipts.unshift({
    id: `rcp_${Date.now()}`,
    receiptId: receiptNumber,
    reference,
    smartlinkReference: reference,
    providerReference: portalResult.providerReference || `JTB-GW-${crypto.randomBytes(4).toString("hex")}`,
    userId: effectiveUserId,
    service: "TIN",
    serviceTitle: "TIN Tax Verification",
    amountPaid: fee,
    status: "SUCCESS",
    verifiedTarget: maskedId,
    timestamp: historyItem.createdAt,
    data: verifiedData,
  });

  if (!db.notifications) db.notifications = [];
  db.notifications.unshift({
    id: "NOTIF_" + Date.now(),
    notificationId: "NOTIF_" + Date.now(),
    userId: effectiveUserId,
    title: "TIN Tax Verification Successful",
    body: `Taxpayer identification record (${verifiedData.taxpayerName || maskedId}) verified successfully via ${resolvedProviderName}.`,
    reference,
    read: false,
    type: "VERIFICATION",
    createdAt: new Date().toISOString(),
  });

  if (!db.activityLogs) db.activityLogs = [];
  db.activityLogs.unshift({
    id: "ACT_" + Date.now(),
    activityId: "ACT_" + Date.now(),
    userId: effectiveUserId,
    userEmail: debitRes.wallet.userEmail || "",
    activityType: "VERIFICATION",
    action: "TIN_VERIFICATION_SUCCESS",
    description: `Verified TIN taxpayer record [${verifiedData.taxpayerName || maskedId}] via ${resolvedProviderName}`,
    status: "SUCCESS",
    ipAddress: "127.0.0.1",
    timestamp: new Date().toISOString(),
  });

  writeDB(db);

  res.json({
    success: true,
    status: "SUCCESS",
    reference,
    message: `TIN taxpayer record successfully verified from ${resolvedProviderName}`,
    data: verifiedData,
    timestamp: historyItem.createdAt,
    providerName: resolvedProviderName,
    responseTime,
    receiptNumber,
    service: "TIN",
    fee,
    verifiedId: targetId,
    maskedId,
    balance: debitRes.wallet.currentBalance,
  });
});

// GET /api/services/banks - Supported Nigerian Banks Endpoint
app.get("/api/services/banks", async (req, res) => {
  const banks = [
    { id: "bank_011", name: "First Bank of Nigeria", code: "011", slug: "first-bank", category: "COMMERCIAL", status: "ACTIVE" },
    { id: "bank_033", name: "United Bank for Africa (UBA)", code: "033", slug: "uba", category: "COMMERCIAL", status: "ACTIVE" },
    { id: "bank_058", name: "Guaranty Trust Bank (GTBank)", code: "058", slug: "gtbank", category: "COMMERCIAL", status: "ACTIVE" },
    { id: "bank_057", name: "Zenith Bank", code: "057", slug: "zenith-bank", category: "COMMERCIAL", status: "ACTIVE" },
    { id: "bank_044", name: "Access Bank", code: "044", slug: "access-bank", category: "COMMERCIAL", status: "ACTIVE" },
    { id: "bank_214", name: "First City Monument Bank (FCMB)", code: "214", slug: "fcmb", category: "COMMERCIAL", status: "ACTIVE" },
    { id: "bank_070", name: "Fidelity Bank", code: "070", slug: "fidelity-bank", category: "COMMERCIAL", status: "ACTIVE" },
    { id: "bank_035", name: "Wema Bank (ALAT)", code: "035", slug: "wema-bank", category: "COMMERCIAL", status: "ACTIVE" },
    { id: "bank_221", name: "Stanbic IBTC Bank", code: "221", slug: "stanbic-ibtc", category: "COMMERCIAL", status: "ACTIVE" },
    { id: "bank_232", name: "Sterling Bank", code: "232", slug: "sterling-bank", category: "COMMERCIAL", status: "ACTIVE" },
    { id: "bank_032", name: "Union Bank of Nigeria", code: "032", slug: "union-bank", category: "COMMERCIAL", status: "ACTIVE" },
    { id: "bank_050", name: "Ecobank Nigeria", code: "050", slug: "ecobank", category: "COMMERCIAL", status: "ACTIVE" },
    { id: "bank_101", name: "Providus Bank", code: "101", slug: "providus-bank", category: "COMMERCIAL", status: "ACTIVE" },
    { id: "bank_076", name: "Polaris Bank", code: "076", slug: "polaris-bank", category: "COMMERCIAL", status: "ACTIVE" },
    { id: "bank_082", name: "Keystone Bank", code: "082", slug: "keystone-bank", category: "COMMERCIAL", status: "ACTIVE" },
    { id: "bank_215", name: "Unity Bank", code: "215", slug: "unity-bank", category: "COMMERCIAL", status: "ACTIVE" },
    { id: "bank_000006", name: "Jaiz Bank", code: "000006", slug: "jaiz-bank", category: "COMMERCIAL", status: "ACTIVE" },
    { id: "bank_000026", name: "Taj Bank", code: "000026", slug: "taj-bank", category: "COMMERCIAL", status: "ACTIVE" },
    { id: "bank_000029", name: "Lotus Bank", code: "000029", slug: "lotus-bank", category: "COMMERCIAL", status: "ACTIVE" },
    { id: "bank_50211", name: "Kuda Microfinance Bank", code: "50211", slug: "kuda-bank", category: "MICROFINANCE", status: "ACTIVE" },
    { id: "bank_999991", name: "PalmPay Nigeria", code: "999991", slug: "palmpay", category: "PAYMENT_SERVICE", status: "ACTIVE" },
    { id: "bank_50515", name: "Moniepoint Microfinance Bank", code: "50515", slug: "moniepoint", category: "MICROFINANCE", status: "ACTIVE" },
    { id: "bank_566", name: "VFD Microfinance Bank", code: "566", slug: "vfd-bank", category: "MICROFINANCE", status: "ACTIVE" },
    { id: "bank_51318", name: "FairMoney Microfinance Bank", code: "51318", slug: "fairmoney", category: "MICROFINANCE", status: "ACTIVE" },
    { id: "bank_565", name: "Carbon Microfinance Bank", code: "565", slug: "carbon", category: "MICROFINANCE", status: "ACTIVE" },
    { id: "bank_125", name: "Rubies Bank", code: "125", slug: "rubies-bank", category: "MICROFINANCE", status: "ACTIVE" },
  ];
  res.json({ success: true, count: banks.length, banks });
});

// Dedicated Bank Account Verification API Route (NIBSS Portal)
app.post("/api/services/bank-account-verify", async (req, res) => {
  const startTime = Date.now();
  const {
    userId,
    accountNumber = "",
    bankCode = "058",
    bankName = "Guaranty Trust Bank",
    consent,
    referenceNote = "",
    verificationPurpose = "KYC & Account Onboarding",
  } = req.body;
  const db = readDB();

  const authCheck = await verifyUserOrAdminSession(req, userId, db);
  if (!authCheck.authorized) {
    return res.status(authCheck.reason?.includes("Authentication required") ? 401 : 403).json({ error: authCheck.reason || "Forbidden", errorCode: "AUTH_ERROR" });
  }

  const effectiveUserId = authCheck.isAdmin ? userId : authCheck.authenticatedUid!;

  const cleanAccount = (accountNumber || "").replace(/\s+/g, "").trim();

  if (!cleanAccount || !/^\d{10}$/.test(cleanAccount)) {
    return res.status(400).json({
      error: "Account Number must be exactly 10 digits.",
      errorCode: "INVALID_INPUT",
      friendlyMessage: "Invalid Account Number",
    });
  }

  if (!consent) {
    return res.status(400).json({
      error: "User consent confirmation is required for bank account name enquiry under NIBSS & CBN guidelines.",
      errorCode: "CONSENT_REQUIRED",
      friendlyMessage: "Regulatory Consent Missing",
    });
  }

  const fee = 100;
  const reference = secureRandomId("SML-VER-ACC-", 6);
  const displayTarget = `${bankName} (${bankCode}) - ${cleanAccount.substring(0, 3)}****${cleanAccount.substring(7)}`;

  // Pre-execution atomic debit BEFORE consuming provider API quota
  const userRecord = await usersStore.getUserById(effectiveUserId);
  if (!userRecord) return res.status(404).json({ error: "User account not found.", errorCode: "USER_NOT_FOUND" });
  if (userRecord.status === "SUSPENDED") return res.status(403).json({ error: "Account is suspended.", errorCode: "ACCOUNT_SUSPENDED" });

  let debitRes;
  try {
    debitRes = await ServerWalletEngine.debitWallet(db, {
      userId: effectiveUserId,
      amount: fee,
      serviceName: "Bank Account Verification (NIBSS)",
      provider: "NIBSS Instant Payment (NIP) Portal",
      description: `Account Name Enquiry: [${bankName} (${bankCode}) - ${cleanAccount}]`,
      reference,
      fee: 0,
      recipientDetails: `NIBSS Query: ${bankName} - ${cleanAccount}`,
      type: "BANK_ACCOUNT_VERIFICATION",
      providerReference: `PENDING_${reference}`,
    });
  } catch (err: any) {
    return res.status(400).json({
      error: err.message || "Insufficient wallet balance to perform bank account verification.",
      errorCode: "INSUFFICIENT_FUNDS",
      friendlyMessage: "Insufficient Wallet Balance",
    });
  }

  // 1. Call real bank account identity verification provider via MultiProviderRoutingEngine
  const portalResult = await MultiProviderRoutingEngine.executeWithFailover(db, {
    service: "BANK_ACCOUNT",
    targetId: cleanAccount,
    userId: effectiveUserId,
    userEmail: req.body.email || "",
    amount: fee,
    smartlinkReference: reference,
    extraData: {
      accountNumber: cleanAccount,
      bankCode,
      bankName,
      referenceNote,
      verificationPurpose,
      consent: Boolean(consent),
      verificationType: "BANK_ACCOUNT",
    },
    preferredProviderId: req.body.providerId || req.body.provider || req.body.preferredProvider,
  });

  if (!portalResult.success) {
    try {
      await ServerWalletEngine.creditWallet(db, {
        userId: effectiveUserId,
        amount: fee,
        serviceName: "Bank Account Verification Refund",
        provider: "SmartLink Refund Engine",
        description: `Automatic refund for failed Bank Account verification [${reference}]`,
        reference: `REFUND-${reference}`,
        type: "WALLET_REFUND",
      });
      writeDB(db);
    } catch (refundErr) {
      console.error("[bank-account-verify] Refund error:", refundErr);
    }

    const isNoProvider = portalResult.error?.includes("No active provider configured") || portalResult.error?.includes("not configured");
    return res.status(isNoProvider ? 400 : 422).json({
      error: isNoProvider
        ? "Identity verification provider not configured."
        : (portalResult.error || "Verification provider could not confirm this record."),
      errorCode: isNoProvider ? "PROVIDER_NOT_CONFIGURED" : "PROVIDER_FAILED",
      friendlyMessage: isNoProvider ? "Identity Provider Not Configured" : "Account Verification Failed",
      details: portalResult.error,
      wasFailedOver: portalResult.wasFailedOver,
      failoverChain: portalResult.failoverChain,
      refunded: true,
    });
  }

  const resolvedProviderName = portalResult.providerName || "NIBSS Instant Payment (NIP) Portal";

  // 3. Extract real verified data from provider's response
  const rawData = portalResult.data || {};
  const verifiedData: any = {
    ...rawData,
    fullName: rawData.fullName || rawData.accountName || rawData.name || [rawData.firstName, rawData.lastName].filter(Boolean).join(" ") || "",
    firstName: rawData.firstName || "",
    lastName: rawData.lastName || "",
    middleName: rawData.middleName || "",
    accountNumber: rawData.accountNumber || cleanAccount,
    bankName: rawData.bankName || bankName,
    bankCode: rawData.bankCode || bankCode,
    companyStatus: rawData.companyStatus || rawData.accountStatus || "ACTIVE",
    currency: rawData.currency || "NGN",
    bvnStatus: rawData.bvnStatus || "LINKED & VERIFIED",
    isVerified: true,
    verificationPurpose,
    referenceNote,
    verificationsPassed: rawData.verificationsPassed || [
      "NIBSS Central Switch Match",
      "Account Active & Debit Operational",
    ],
    rawResponse: portalResult.data,
  };

  const receiptNumber = `REC-${reference}`;
  const responseTime = portalResult.responseTimeMs || Math.max(180, Date.now() - startTime);

  const historyItem = {
    id: `ver_${crypto.randomBytes(4).toString("hex")}`,
    userId: effectiveUserId,
    userEmail: debitRes.wallet.userEmail || "",
    service: "BANK_ACCOUNT",
    serviceTitle: "Bank Account Verification",
    providerName: resolvedProviderName,
    reference,
    receiptNumber,
    verifiedId: `${bankName} - ${cleanAccount}`,
    maskedId: displayTarget,
    status: "SUCCESS",
    fee,
    responseTime,
    createdAt: new Date().toISOString(),
    data: verifiedData,
  };

  if (!db.verificationHistory) db.verificationHistory = [];
  db.verificationHistory.unshift(historyItem);

  if (!db.receipts) db.receipts = [];
  db.receipts.unshift({
    id: `rcp_${Date.now()}`,
    receiptId: receiptNumber,
    reference,
    smartlinkReference: reference,
    providerReference: portalResult.providerReference || `NIBSS-NE-${crypto.randomBytes(4).toString("hex")}`,
    userId: effectiveUserId,
    service: "BANK_ACCOUNT",
    serviceTitle: "Bank Account Verification",
    amountPaid: fee,
    status: "SUCCESS",
    verifiedTarget: displayTarget,
    timestamp: historyItem.createdAt,
    data: verifiedData,
  });

  if (!db.notifications) db.notifications = [];
  db.notifications.unshift({
    id: "NOTIF_" + Date.now(),
    notificationId: "NOTIF_" + Date.now(),
    userId: effectiveUserId,
    title: "Account Name Enquiry Successful",
    body: `Bank account (${verifiedData.fullName || displayTarget}) verified successfully via ${resolvedProviderName}.`,
    reference,
    read: false,
    type: "VERIFICATION",
    createdAt: new Date().toISOString(),
  });

  if (!db.activityLogs) db.activityLogs = [];
  db.activityLogs.unshift({
    id: "ACT_" + Date.now(),
    activityId: "ACT_" + Date.now(),
    userId: effectiveUserId,
    userEmail: debitRes.wallet.userEmail || "",
    activityType: "VERIFICATION",
    action: "BANK_ACCOUNT_VERIFICATION_SUCCESS",
    description: `Verified bank account [${verifiedData.fullName || displayTarget}] via ${resolvedProviderName}`,
    status: "SUCCESS",
    ipAddress: "127.0.0.1",
    timestamp: new Date().toISOString(),
  });

  writeDB(db);

  res.json({
    success: true,
    status: "SUCCESS",
    reference,
    message: `Bank account holder name verified successfully via ${resolvedProviderName}`,
    data: verifiedData,
    timestamp: historyItem.createdAt,
    providerName: resolvedProviderName,
    responseTime,
    receiptNumber,
    service: "BANK_ACCOUNT",
    fee,
    verifiedId: `${bankName} - ${cleanAccount}`,
    maskedId: displayTarget,
    balance: debitRes.wallet.currentBalance,
  });
});

// Biometric 1:1 Face Match Route (Routed via Admin Multi-Provider Routing)
app.post("/api/services/face-match", async (req, res) => {
  const startTime = Date.now();
  const { userId, referenceImage, probeImage, idNumber, idType, consent = true } = req.body;
  const db = readDB();

  const authCheck = await verifyUserOrAdminSession(req, userId, db);
  if (!authCheck.authorized) {
    return res.status(authCheck.reason?.includes("Authentication required") ? 401 : 403).json({ error: authCheck.reason || "Forbidden", errorCode: "AUTH_ERROR" });
  }
  const effectiveUserId = authCheck.isAdmin ? userId : authCheck.authenticatedUid!;

  if (!probeImage || (!referenceImage && !idNumber)) {
    return res.status(400).json({
      error: "probeImage and either referenceImage or idNumber (NIN/BVN) are required.",
      errorCode: "INVALID_INPUT",
    });
  }
  if (!consent) {
    return res.status(400).json({ error: "User biometric consent is required.", errorCode: "CONSENT_REQUIRED" });
  }

  const fee = 300;
  const reference = secureRandomId("SML-VER-FACE-", 6);
  const userRecord = await usersStore.getUserById(effectiveUserId);
  if (!userRecord) return res.status(404).json({ error: "User account not found." });

  let debitRes;
  try {
    debitRes = await ServerWalletEngine.debitWallet(db, {
      userId: effectiveUserId,
      amount: fee,
      serviceName: "Biometric Face Match Verification",
      provider: "SmartLink Biometric Engine",
      description: `Biometric 1:1 Face Verification [${reference}]`,
      reference,
      fee: 0,
      recipientDetails: idNumber ? `${idType || "ID"}: ${idNumber}` : "1:1 Face Match",
      type: "FACE_MATCH_VERIFICATION",
      providerReference: `PENDING_${reference}`,
    });
  } catch (err: any) {
    return res.status(400).json({ error: err.message || "Insufficient wallet balance.", errorCode: "INSUFFICIENT_FUNDS" });
  }

  const portalResult = await MultiProviderRoutingEngine.executeWithFailover(db, {
    service: "FACE_MATCH",
    targetId: String(idNumber || reference),
    userId: effectiveUserId,
    amount: fee,
    smartlinkReference: reference,
    extraData: {
      reference_image: referenceImage || "",
      probe_image: probeImage,
      idType: idType || "",
      ...(idType?.toUpperCase() === "BVN" ? { bvn: idNumber } : { nin: idNumber }),
      idempotency_key: reference,
      consent: true,
    },
    preferredProviderId: req.body.providerId || req.body.provider || req.body.preferredProvider,
  });

  if (!portalResult.success) {
    await ServerWalletEngine.creditWallet(db, {
      userId: effectiveUserId,
      amount: fee,
      serviceName: "Face Match Verification Refund",
      provider: "SmartLink Refund Engine",
      description: `Refund for failed face match [${reference}]`,
      reference: `REFUND-${reference}`,
      type: "WALLET_REFUND",
    }).catch(() => {});
    writeDB(db);
    return res.status(422).json({
      error: portalResult.error || "Biometric face match failed.",
      errorCode: "PROVIDER_FAILED",
      wasFailedOver: portalResult.wasFailedOver,
      failoverChain: portalResult.failoverChain,
      refunded: true,
    });
  }

  writeDB(db);
  return res.json({
    success: true,
    status: "SUCCESS",
    reference,
    providerName: portalResult.providerName,
    data: portalResult.data,
    responseTime: portalResult.responseTimeMs || (Date.now() - startTime),
    balance: debitRes.wallet.currentBalance,
  });
});

// Passive Liveness Detection Route (Routed via Admin Multi-Provider Routing)
app.post("/api/services/liveness-verify", async (req, res) => {
  const startTime = Date.now();
  const { userId, imageBase64, selfie, faceImage, consent = true } = req.body;
  const db = readDB();

  const authCheck = await verifyUserOrAdminSession(req, userId, db);
  if (!authCheck.authorized) {
    return res.status(authCheck.reason?.includes("Authentication required") ? 401 : 403).json({ error: authCheck.reason || "Forbidden", errorCode: "AUTH_ERROR" });
  }
  const effectiveUserId = authCheck.isAdmin ? userId : authCheck.authenticatedUid!;
  const img = String(imageBase64 || selfie || faceImage || "").trim();
  if (!img) {
    return res.status(400).json({ error: "imageBase64 (selfie image) is required.", errorCode: "INVALID_INPUT" });
  }
  if (!consent) {
    return res.status(400).json({ error: "User biometric consent is required.", errorCode: "CONSENT_REQUIRED" });
  }

  const fee = 200;
  const reference = secureRandomId("SML-VER-LIVE-", 6);
  const userRecord = await usersStore.getUserById(effectiveUserId);
  if (!userRecord) return res.status(404).json({ error: "User account not found." });

  let debitRes;
  try {
    debitRes = await ServerWalletEngine.debitWallet(db, {
      userId: effectiveUserId,
      amount: fee,
      serviceName: "Passive Liveness Detection",
      provider: "SmartLink Biometric Engine",
      description: `Biometric Liveness Check [${reference}]`,
      reference,
      fee: 0,
      recipientDetails: "Liveness Check",
      type: "LIVENESS_VERIFICATION",
      providerReference: `PENDING_${reference}`,
    });
  } catch (err: any) {
    return res.status(400).json({ error: err.message || "Insufficient wallet balance.", errorCode: "INSUFFICIENT_FUNDS" });
  }

  const portalResult = await MultiProviderRoutingEngine.executeWithFailover(db, {
    service: "LIVENESS",
    targetId: reference,
    userId: effectiveUserId,
    amount: fee,
    smartlinkReference: reference,
    extraData: { image_base64: img, consent: true },
    preferredProviderId: req.body.providerId || req.body.provider || req.body.preferredProvider,
  });

  if (!portalResult.success) {
    await ServerWalletEngine.creditWallet(db, {
      userId: effectiveUserId,
      amount: fee,
      serviceName: "Liveness Verification Refund",
      provider: "SmartLink Refund Engine",
      description: `Refund for failed liveness check [${reference}]`,
      reference: `REFUND-${reference}`,
      type: "WALLET_REFUND",
    }).catch(() => {});
    writeDB(db);
    return res.status(422).json({
      error: portalResult.error || "Liveness check failed.",
      errorCode: "PROVIDER_FAILED",
      wasFailedOver: portalResult.wasFailedOver,
      failoverChain: portalResult.failoverChain,
      refunded: true,
    });
  }

  writeDB(db);
  return res.json({
    success: true,
    status: "SUCCESS",
    reference,
    providerName: portalResult.providerName,
    data: portalResult.data,
    responseTime: portalResult.responseTimeMs || (Date.now() - startTime),
    balance: debitRes.wallet.currentBalance,
  });
});

// AML / Watchlist & PEP Screening Route (Routed via Admin Multi-Provider Routing)
app.post("/api/services/aml-screening", async (req, res) => {
  const startTime = Date.now();
  const { userId, entityName, entityType = "individual", country = ["Nigeria"], gender, dateOfBirth, consent = true } = req.body;
  const db = readDB();

  const authCheck = await verifyUserOrAdminSession(req, userId, db);
  if (!authCheck.authorized) {
    return res.status(authCheck.reason?.includes("Authentication required") ? 401 : 403).json({ error: authCheck.reason || "Forbidden", errorCode: "AUTH_ERROR" });
  }
  const effectiveUserId = authCheck.isAdmin ? userId : authCheck.authenticatedUid!;
  const cleanEntity = String(entityName || "").trim();
  if (!cleanEntity || cleanEntity.length < 2) {
    return res.status(400).json({ error: "entityName is required for AML screening.", errorCode: "INVALID_INPUT" });
  }
  if (!consent) {
    return res.status(400).json({ error: "Regulatory consent is required for AML screening.", errorCode: "CONSENT_REQUIRED" });
  }

  const fee = 500;
  const reference = secureRandomId("SML-VER-AML-", 6);
  const userRecord = await usersStore.getUserById(effectiveUserId);
  if (!userRecord) return res.status(404).json({ error: "User account not found." });

  let debitRes;
  try {
    debitRes = await ServerWalletEngine.debitWallet(db, {
      userId: effectiveUserId,
      amount: fee,
      serviceName: "AML & Watchlist Screening",
      provider: "SmartLink Compliance Engine",
      description: `AML Watchlist Screening: ${cleanEntity}`,
      reference,
      fee: 0,
      recipientDetails: cleanEntity,
      type: "AML_SCREENING",
      providerReference: `PENDING_${reference}`,
    });
  } catch (err: any) {
    return res.status(400).json({ error: err.message || "Insufficient wallet balance.", errorCode: "INSUFFICIENT_FUNDS" });
  }

  const portalResult = await MultiProviderRoutingEngine.executeWithFailover(db, {
    service: "AML",
    targetId: cleanEntity,
    userId: effectiveUserId,
    amount: fee,
    smartlinkReference: reference,
    extraData: {
      entity_name: cleanEntity,
      type: entityType === "business" ? "business" : "individual",
      country: Array.isArray(country) ? country : [String(country || "Nigeria")],
      gender,
      date_of_birth: dateOfBirth,
      idempotency_key: reference,
      consent: true,
    },
    preferredProviderId: req.body.providerId || req.body.provider || req.body.preferredProvider,
  });

  if (!portalResult.success) {
    await ServerWalletEngine.creditWallet(db, {
      userId: effectiveUserId,
      amount: fee,
      serviceName: "AML Screening Refund",
      provider: "SmartLink Refund Engine",
      description: `Refund for failed AML screening [${reference}]`,
      reference: `REFUND-${reference}`,
      type: "WALLET_REFUND",
    }).catch(() => {});
    writeDB(db);
    return res.status(422).json({
      error: portalResult.error || "AML screening failed.",
      errorCode: "PROVIDER_FAILED",
      wasFailedOver: portalResult.wasFailedOver,
      failoverChain: portalResult.failoverChain,
      refunded: true,
    });
  }

  writeDB(db);
  return res.json({
    success: true,
    status: "SUCCESS",
    reference,
    providerName: portalResult.providerName,
    data: portalResult.data,
    responseTime: portalResult.responseTimeMs || (Date.now() - startTime),
    balance: debitRes.wallet.currentBalance,
  });
});

// Official LumiID NIN Slip PDF Download Route
app.post("/api/services/nin-slip-download", async (req, res) => {
  const { userId, nin, slipType = "regular" } = req.body;
  const db = readDB();

  const authCheck = await verifyUserOrAdminSession(req, userId, db);
  if (!authCheck.authorized) {
    return res.status(authCheck.reason?.includes("Authentication required") ? 401 : 403).json({ error: authCheck.reason || "Forbidden", errorCode: "AUTH_ERROR" });
  }

  const cleanNin = String(nin || "").replace(/\D/g, "").trim();
  if (!/^\d{11}$/.test(cleanNin)) {
    return res.status(400).json({ error: "NIN must be 11 numeric digits.", errorCode: "INVALID_INPUT" });
  }

  const lumiCfg = (db.api_providers || []).find(
    (p: any) => p.id === "prov_lumiid" || String(p.name || "").toLowerCase().includes("lumiid")
  ) || { id: "prov_lumiid", name: "LumiID Identity Verification", baseUrl: "https://api.lumiid.com" };

  const lumiAdapter = new LumiIDAdapter();
  const slipRes = await lumiAdapter.downloadNinSlip(cleanNin, slipType, lumiCfg);
  if (!slipRes.success || !slipRes.pdfBuffer) {
    return res.status(slipRes.statusCode || 422).json({
      success: false,
      error: slipRes.error || "Unable to download NIN slip PDF from LumiID.",
    });
  }

  res.setHeader("Content-Type", slipRes.contentType || "application/pdf");
  res.setHeader("Content-Disposition", `attachment; filename="${slipRes.filename || `nin-slip-${cleanNin}.pdf`}"`);
  return res.send(slipRes.pdfBuffer);
});

// Verification History Endpoint
app.get("/api/verify/history/:userId", async (req, res) => {
  const { userId } = req.params;
  const db = readDB();

  const authCheck = await verifyUserOrAdminSession(req, userId, db);
  if (!authCheck.authorized) {
    return res.status(403).json({ error: authCheck.reason || "Forbidden" });
  }

  const userHistory = (db.verificationHistory || []).filter(
    (item: any) => item.userId === userId
  );

  res.json({ history: userHistory });
});

// --- Phase 1: High-Fidelity Slip Verification & Validation Endpoints ---
// Website-based QR validation approach removed in favor of direct signed QR payloads.
// Public QR Verification Token Lookup Endpoint deleted.

// Get User Slips Endpoint
app.get("/api/slips/user/:userId", async (req, res) => {
  const { userId } = req.params;
  const db = readDB();

  const authCheck = await verifyUserOrAdminSession(req, userId, db);
  if (!authCheck.authorized) {
    return res.status(403).json({ error: authCheck.reason || "Forbidden" });
  }

  const userSlips = (db.slips || []).filter((s: any) => s.userId === userId);
  res.json({ slips: userSlips });
});

// Save Slip Record Endpoint
app.post("/api/slips", async (req, res) => {
  const slipData = req.body;
  const db = readDB();

  if (!slipData || !slipData.slipId || !slipData.userId) {
    return res.status(400).json({ error: "Invalid slip data provided" });
  }

  const authCheck = await verifyUserOrAdminSession(req, slipData.userId, db);
  if (!authCheck.authorized) {
    return res.status(authCheck.reason?.includes("Authentication required") ? 401 : 403).json({
      error: authCheck.reason || "Forbidden"
    });
  }

  const effectiveUserId = authCheck.isAdmin ? slipData.userId : authCheck.authenticatedUid!;
  slipData.userId = effectiveUserId;

  if (!db.slips) db.slips = [];
  // slip_validations removed for direct signed QR approach

  // Upsert slip
  const existingIdx = db.slips.findIndex((s: any) => s.slipId === slipData.slipId);
  if (existingIdx >= 0) {
    db.slips[existingIdx] = slipData;
  } else {
    db.slips.unshift(slipData);
  }

  writeDB(db);
  res.json({ success: true, slip: slipData });
});

// =========================================================================
// OFFICIAL VECTOR PDF OVERLAY GENERATION ENGINE (pdf-lib)
// =========================================================================

// POST /api/slips/generate-overlay-pdf
app.post("/api/slips/generate-overlay-pdf", async (req, res) => {
  try {
    const db = readDB();
    const body = req.body || {};

    const authCheck = await verifyUserOrAdminSession(req, body.userId || undefined, db);
    if (!authCheck.authorized) {
      return res.status(authCheck.reason?.includes("Authentication required") ? 401 : 403).json({
        error: authCheck.reason || "Authentication required to generate official slips."
      });
    }

    let fName = (body.firstName || body.holderData?.firstName || "").trim();
    let lName = (body.lastName || body.holderData?.surname || body.holderData?.lastName || body.surname || "").trim();
    const fullLegal = (body.fullName || body.holderData?.fullName || "").trim();

    if ((!lName || (fName && lName.toLowerCase() === fName.toLowerCase())) && fullLegal) {
      const parts = fullLegal.split(/\s+/).filter(Boolean);
      if (parts.length >= 2) {
        const others = parts.filter((p: string) => !fName || p.toLowerCase() !== fName.toLowerCase());
        if (others.length > 0) lName = others.join(" ");
        else lName = parts[1] || parts[0];
      }
    }

    if (!fName && fullLegal) {
      const parts = fullLegal.split(/\s+/).filter(Boolean);
      if (parts.length >= 2) {
        if (lName) {
          const others = parts.filter((p: string) => p.toLowerCase() !== lName.toLowerCase());
          fName = others[0] || parts[1];
        } else {
          lName = parts[0];
          fName = parts[1];
        }
      } else {
        fName = parts[0] || "";
      }
    }

    const candidateDob = (
      body.dateOfBirth ||
      body.dob ||
      body.birthdate ||
      body.birthDate ||
      body.date_of_birth ||
      body.birth_date ||
      body.holderData?.dateOfBirth ||
      body.holderData?.dob ||
      body.holderData?.birthdate ||
      body.holderData?.birthDate ||
      body.holderData?.date_of_birth ||
      body.holderData?.birth_date ||
      ""
    ).toString().trim();

    let candidatePhoto = (
      body.photoUrl ||
      body.photo ||
      body.image ||
      body.rawPhoto ||
      body.base64Image ||
      body.applicant_photo ||
      body.picture ||
      body.avatar ||
      body.photo_url ||
      body.holderData?.photoUrl ||
      body.holderData?.photo ||
      body.holderData?.image ||
      body.holderData?.rawPhoto ||
      body.holderData?.base64Image ||
      body.holderData?.applicant_photo ||
      body.holderData?.picture ||
      body.holderData?.avatar ||
      body.holderData?.photo_url ||
      ""
    ).toString().trim();

    if (candidatePhoto && (candidatePhoto.startsWith("http://") || candidatePhoto.startsWith("https://"))) {
      const photoSsrfCheck = await validateExternalUrlSafe(candidatePhoto, { allowHttp: true });
      if (!photoSsrfCheck.safe) {
        candidatePhoto = "";
      }
    } else if (candidatePhoto.startsWith("/")) {
      candidatePhoto = "";
    }

    const slipData: IdentitySlipData = {
      firstName: fName,
      lastName: lName,
      surname: lName,
      middleName: body.middleName || body.holderData?.middleName,
      fullName: fullLegal || [lName, fName].filter(Boolean).join(" "),
      gender: body.gender || body.holderData?.gender,
      dateOfBirth: candidateDob,
      dob: candidateDob,
      birthdate: candidateDob,
      birthDate: candidateDob,
      photoUrl: candidatePhoto,
      photo: candidatePhoto,
      rawPhoto: candidatePhoto,
      image: candidatePhoto,
      nin:
        body.nin ||
        body.holderData?.nin ||
        body.identificationNumber ||
        body.holderData?.identificationNumber ||
        body.national_identity_number ||
        body.nationalId ||
        body.national_id ||
        body.vnin ||
        body.vNin ||
        body.idNumber,
      bvn:
        body.bvn ||
        body.bvnNumber ||
        body.holderData?.bvn ||
        body.holderData?.bvnNumber ||
        (typeof body.slipType === "string" && body.slipType.toUpperCase().includes("BVN") ? (body.idNumber || body.identificationNumber) : undefined),
      idNumber: body.idNumber || body.identificationNumber || body.bvn || body.nin || body.holderData?.bvn || body.holderData?.nin,
      phoneNumber:
        body.phoneNumber ||
        body.phone ||
        body.phone_number ||
        body.holderData?.phoneNumber ||
        body.holderData?.phone ||
        body.holderData?.phone_number ||
        (body.rawFields as any)?.phoneNumber ||
        (body.rawFields as any)?.phone ||
        (body.rawFields as any)?.phone_number,
      phone:
        body.phone ||
        body.phoneNumber ||
        body.holderData?.phone ||
        body.holderData?.phoneNumber,
      maritalStatus:
        body.maritalStatus ||
        body.marital_status ||
        body.holderData?.maritalStatus ||
        body.holderData?.marital_status ||
        (body.rawFields as any)?.maritalStatus ||
        (body.rawFields as any)?.marital_status,
      enrolmentInstitution:
        body.enrolmentInstitution ||
        body.institution ||
        body.bank ||
        body.holderData?.enrolmentInstitution ||
        body.holderData?.institution ||
        body.holderData?.bank,
      enrolmentBranch:
        body.enrolmentBranch ||
        body.branch ||
        body.holderData?.enrolmentBranch ||
        body.holderData?.branch,
      originState:
        body.originState ||
        body.stateOfOrigin ||
        body.state_of_origin ||
        body.holderData?.originState ||
        body.holderData?.stateOfOrigin,
      originLga:
        body.originLga ||
        body.lgaOfOrigin ||
        body.lga_of_origin ||
        body.holderData?.originLga ||
        body.holderData?.lgaOfOrigin,
      residenceState:
        body.residenceState ||
        body.stateOfResidence ||
        body.residence_state ||
        body.holderData?.residenceState ||
        body.holderData?.stateOfResidence,
      residenceLga:
        body.residenceLga ||
        body.lgaOfResidence ||
        body.residence_lga ||
        body.holderData?.residenceLga ||
        body.holderData?.lgaOfResidence,
      providerReference: body.providerReference || body.reference,
      engineTransactionId: body.engineTransactionId || body.slipId || body.id,
      verificationDate: body.verificationDate ? new Date(body.verificationDate) : new Date(),
    };

    const isBvnSlip =
      body.slipType === "BVN_SLIP" ||
      body.slipType === "BVN_SLIP_1" ||
      body.formatType === "BVN_SLIP_1" ||
      body.formatType === "BVN_SLIP" ||
      (typeof body.slipType === "string" && body.slipType.toUpperCase().includes("BVN_SLIP")) ||
      (typeof body.formatType === "string" && body.formatType.toUpperCase().includes("BVN_SLIP"));

    const isBvnCard =
      !isBvnSlip && (
        body.slipType === "BVN_CARD" ||
        body.formatType === "BVN_CARD" ||
        body.slipType === "BVN" ||
        (typeof body.slipType === "string" && body.slipType.toUpperCase().includes("BVN_CARD")) ||
        (typeof body.formatType === "string" && body.formatType.toUpperCase().includes("BVN_CARD")) ||
        Boolean(slipData.bvn && !slipData.nin)
      );

    const isRegular =
      !isBvnSlip && !isBvnCard && (
        body.slipType === "REGULAR" ||
        body.slipType === "NIN_REGULAR" ||
        body.formatType === "NIN_REGULAR" ||
        (typeof body.slipType === "string" && body.slipType.toUpperCase().includes("REGULAR")) ||
        (typeof body.formatType === "string" && body.formatType.toUpperCase().includes("REGULAR"))
      );

    const templateName = isBvnSlip
      ? "BVN Slip.pdf"
      : isBvnCard
      ? "BVN Card.pdf"
      : isRegular
      ? "Regular Slip.pdf"
      : "Premium NIN Slip.pdf";
    const altTemplateName = isBvnSlip
      ? "BVN SLIP.pdf"
      : isBvnCard
      ? "BVN Card.pdf"
      : isRegular
      ? "Regular slip.pdf"
      : "Premium NIN Slip.pdf";

    const templateCandidates = [
      templateName,
      altTemplateName,
    ];
    const searchDirs = [
      process.cwd(),
      path.resolve(process.cwd(), "public"),
      path.resolve(process.cwd(), "public", "assets"),
      path.resolve(process.cwd(), "public", "templates"),
      path.resolve(process.cwd(), "dist"),
      path.resolve(process.cwd(), "dist", "assets"),
      path.resolve(process.cwd(), "dist", "templates"),
    ];

    let templatePath: string | null = null;
    for (const dir of searchDirs) {
      for (const name of templateCandidates) {
        const candidate = path.resolve(dir, name);
        if (fs.existsSync(candidate)) {
          templatePath = candidate;
          break;
        }
      }
      if (templatePath) break;
    }

    let pdfBytes: Uint8Array;
    const enrichedSlipPayload = {
      ...slipData,
      trackingId: body.trackingId || body.tracking_id || (body.rawFields as any)?.trackingId || slipData.trackingId || undefined,
      address: body.address || body.residence_address,
      addressLine1: body.addressLine1 || body.street,
      addressLine2: body.addressLine2 || body.lga,
      lga: body.lga || body.residence_lga,
      state: body.state || body.residence_state,
      slipType: isBvnSlip ? "BVN_SLIP" : isBvnCard ? "BVN_CARD" : isRegular ? "REGULAR" : "PREMIUM",
    };

    let overlaySucceeded = false;
    if (templatePath) {
      try {
        const templateBytes = fs.readFileSync(templatePath);
        if (templateBytes.subarray(0, 16).toString("latin1").indexOf("%PDF") !== -1) {
          pdfBytes = await generateIdentitySlipPdf(templateBytes, enrichedSlipPayload);
          overlaySucceeded = true;
        }
      } catch (overlayErr: any) {
        console.warn("[generate-overlay-pdf] Template overlay failed, falling back to universal PDF:", overlayErr?.message);
      }
    }

    if (!overlaySucceeded) {
      pdfBytes = await generateUniversalCertificatePdf({
        ...enrichedSlipPayload,
        serviceTitle: body.serviceTitle || (isBvnSlip || isBvnCard ? "BVN Identity Verification" : "NIN Identity Verification"),
        reference: slipData.providerReference || slipData.engineTransactionId,
        providerName: body.providerName || "SmartLink National Identity Gateway",
      });
    }

    const rawId = (slipData.bvn || slipData.nin || slipData.idNumber || "").toString().trim();
    const safeId = rawId ? rawId.replace(/[^a-zA-Z0-9_-]/g, "") : "";
    const downloadFilename = isBvnSlip
      ? (safeId ? `BVN Slip ${safeId}.pdf` : "BVN Slip.pdf")
      : isBvnCard
      ? (safeId ? `BVN ${safeId}.pdf` : "BVN.pdf")
      : isRegular
      ? (safeId ? `NIN Regular slip ${safeId}.pdf` : "NIN Regular slip.pdf")
      : (safeId ? `NIN Premium card ${safeId}.pdf` : "NIN Premium card.pdf");
    res.setHeader("Content-Type", "application/pdf");
    res.setHeader("Content-Disposition", `attachment; filename="${downloadFilename}"`);
    res.setHeader("Content-Length", String(pdfBytes!.byteLength));
    res.setHeader("Cache-Control", "no-store");
    return res.send(Buffer.from(pdfBytes!));
  } catch (err: any) {
    console.error("[generate-overlay-pdf] Error:", err);
    return res.status(500).json({ error: err.message || "Failed to generate overlay PDF." });
  }
});

// =========================================================================
// STAGED DIRECT ATTACHMENT DOWNLOADS (Android WebView, iOS Safari & Strict Browsers)
// =========================================================================
interface StagedPdfDownload {
  buffer: Buffer;
  filename: string;
  userId: string;
  expiresAt: number;
}
const stagedPdfDownloads = new Map<string, StagedPdfDownload>();
const STAGED_DOWNLOAD_TTL_MS = 3 * 60 * 1000;
const MAX_STAGED_DOWNLOADS = 250;

function pruneStagedDownloads() {
  const now = Date.now();
  for (const [key, item] of stagedPdfDownloads.entries()) {
    if (item.expiresAt <= now) {
      stagedPdfDownloads.delete(key);
    }
  }
  while (stagedPdfDownloads.size >= MAX_STAGED_DOWNLOADS) {
    const oldestKey = stagedPdfDownloads.keys().next().value;
    if (!oldestKey) break;
    stagedPdfDownloads.delete(oldestKey);
  }
}

function sanitizeDownloadFilename(rawName?: unknown): string {
  const cleaned = String(rawName || "SmartLink_Verification_Slip.pdf")
    .replace(/["\\\r\n/:\?\*<>|]+/g, "_")
    .trim()
    .slice(0, 120);
  if (!cleaned) return "SmartLink_Verification_Slip.pdf";
  return cleaned.toLowerCase().endsWith(".pdf") ? cleaned : `${cleaned}.pdf`;
}

// POST /api/slips/stage-download (Authenticated)
app.post("/api/slips/stage-download", async (req, res) => {
  try {
    const db = readDB();
    const { pdfBase64, filename, userId } = req.body || {};

    const authCheck = await verifyUserOrAdminSession(req, userId || undefined, db);
    if (!authCheck.authorized) {
      return res.status(authCheck.reason?.includes("Authentication required") ? 401 : 403).json({
        success: false,
        error: authCheck.reason || "Authentication required to stage download.",
      });
    }

    const rawBase64 = String(pdfBase64 || "").replace(/^data:[^;]+;base64,/, "").replace(/\s+/g, "");
    if (!rawBase64) {
      return res.status(400).json({ success: false, error: "pdfBase64 payload is required." });
    }

    const buffer = Buffer.from(rawBase64, "base64");
    if (buffer.byteLength < 8 || buffer.byteLength > 6 * 1024 * 1024) {
      return res.status(400).json({ success: false, error: "PDF payload size is out of bounds." });
    }

    if (buffer.subarray(0, 16).toString("latin1").indexOf("%PDF") === -1) {
      return res.status(400).json({ success: false, error: "Payload is not a valid PDF document." });
    }

    pruneStagedDownloads();
    const token = crypto.randomBytes(32).toString("hex");
    const safeName = sanitizeDownloadFilename(filename);

    stagedPdfDownloads.set(token, {
      buffer,
      filename: safeName,
      userId: authCheck.authenticatedUid || String(userId || "authenticated"),
      expiresAt: Date.now() + STAGED_DOWNLOAD_TTL_MS,
    });

    return res.json({
      success: true,
      token,
      filename: safeName,
      downloadUrl: `/api/slips/download-staged/${token}`,
      expiresInSeconds: Math.floor(STAGED_DOWNLOAD_TTL_MS / 1000),
    });
  } catch (err: any) {
    console.error("[stage-download] Error:", err);
    return res.status(500).json({ success: false, error: "Failed to prepare direct download." });
  }
});

// GET /api/slips/download-staged/:token (256-bit unguessable CSPRNG short-lived download token)
app.get("/api/slips/download-staged/:token", (req, res) => {
  pruneStagedDownloads();
  const token = String(req.params.token || "").trim();
  if (!/^[a-f0-9]{64}$/i.test(token)) {
    return res.status(400).send("Invalid download token.");
  }

  const entry = stagedPdfDownloads.get(token);
  if (!entry || entry.expiresAt <= Date.now()) {
    stagedPdfDownloads.delete(token);
    return res.status(404).send("Download link expired. Please click Download again.");
  }

  res.setHeader("Content-Type", "application/pdf");
  res.setHeader("Content-Disposition", `attachment; filename="${entry.filename}"; filename*=UTF-8''${encodeURIComponent(entry.filename)}`);
  res.setHeader("Content-Length", String(entry.buffer.byteLength));
  res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate, private");
  res.setHeader("X-Content-Type-Options", "nosniff");
  return res.send(entry.buffer);
});

// Proxy endpoint for remote photos with strict DNS-resolving SSRF defense
app.get("/api/slips/proxy-image", async (req, res) => {
  try {
    const rawUrl = String(req.query.url || "").trim();
    const ssrfCheck = await validateExternalUrlSafe(rawUrl, { allowHttp: false });
    if (!ssrfCheck.safe || !ssrfCheck.url) {
      return res.status(403).send(ssrfCheck.reason || "Invalid or prohibited remote image URL.");
    }

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 6000);
    const fetchRes = await fetch(ssrfCheck.url.toString(), {
      signal: controller.signal,
      redirect: "manual",
      headers: { "User-Agent": "SmartLink-ImageProxy/1.0" }
    });
    clearTimeout(timeout);

    if (fetchRes.status >= 300 && fetchRes.status < 400) {
      return res.status(403).send("External redirects are blocked.");
    }

    if (!fetchRes.ok) {
      return res.status(fetchRes.status).send("Failed to fetch remote image");
    }

    const contentType = (fetchRes.headers.get("content-type") || "").toLowerCase();
    if (!contentType.startsWith("image/") || contentType.includes("svg")) {
      return res.status(400).send("Target resource is not a valid raster image format.");
    }

    const arrayBuffer = await fetchRes.arrayBuffer();
    if (arrayBuffer.byteLength > 5 * 1024 * 1024) { // 5MB limit
      return res.status(400).send("Image exceeds maximum permitted size (5MB).");
    }

    res.setHeader("Content-Type", contentType);
    res.setHeader("Cache-Control", "public, max-age=86400");
    res.setHeader("X-Content-Type-Options", "nosniff");
    return res.send(Buffer.from(arrayBuffer));
  } catch (err: any) {
    return res.status(500).send("Proxy error");
  }
});

// GET /api/slips/:slipId/pdf (Authenticated Owner or Admin only)
app.get("/api/slips/:slipId/pdf", async (req, res) => {
  try {
    const { slipId } = req.params;
    const db = readDB();

    const authCheck = await verifyUserOrAdminSession(req, undefined, db);
    if (!authCheck.authorized) {
      return res.status(401).json({ error: authCheck.reason || "Authentication required." });
    }

    const slip = (db.slips || []).find((s: any) => s.slipId === slipId || s.id === slipId);
    if (!slip) {
      return res.status(404).json({ error: "Slip record not found." });
    }

    if (!authCheck.isAdmin && slip.userId !== authCheck.authenticatedUid) {
      return res.status(403).json({ error: "Forbidden: You are not authorized to download this slip." });
    }

    const isBvnSlip =
      slip.slipType === "BVN_SLIP" ||
      slip.formatType === "BVN_SLIP_1" ||
      slip.formatType === "BVN_SLIP" ||
      (typeof slip.formatType === "string" && slip.formatType.toUpperCase().includes("BVN_SLIP")) ||
      (slip.serviceType?.toUpperCase().includes("BVN") && (slip.formatType === "BVN_SLIP_1" || slip.formatType === "BVN_SLIP"));

    const isBvnCard =
      !isBvnSlip && (
        slip.formatType === "BVN_CARD" ||
        slip.slipType === "BVN_CARD" ||
        slip.formatType === "BVN_STANDARD" ||
        (slip.serviceType?.toUpperCase().includes("BVN") && slip.formatType !== "NIN_REGULAR") ||
        Boolean(slip.holderData?.bvn && !slip.holderData?.nin)
      );

    const isRegular =
      !isBvnSlip && !isBvnCard && (
        slip.slipType === "REGULAR" ||
        slip.formatType === "NIN_REGULAR" ||
        slip.slipType === "NIN_REGULAR" ||
        (typeof slip.formatType === "string" && slip.formatType.toUpperCase().includes("REGULAR")) ||
        (typeof slip.slipType === "string" && slip.slipType.toUpperCase().includes("REGULAR"))
      );

    const slipData: IdentitySlipData = {
      firstName: slip.holderData?.firstName,
      lastName: slip.holderData?.surname || slip.holderData?.lastName,
      middleName: slip.holderData?.middleName,
      fullName: slip.holderData?.fullName,
      gender: slip.holderData?.gender,
      dateOfBirth: slip.holderData?.dateOfBirth,
      photoUrl: slip.holderData?.photoUrl,
      nin: slip.identificationNumber || slip.holderData?.nin,
      bvn: slip.holderData?.bvn || (slip.serviceType?.toUpperCase().includes("BVN") ? slip.identificationNumber : undefined),
      idNumber: slip.identificationNumber,
      phoneNumber:
        slip.holderData?.phoneNumber ||
        slip.holderData?.phone ||
        slip.holderData?.phone_number ||
        (slip.holderData?.rawFields as any)?.phoneNumber ||
        (slip.holderData?.rawFields as any)?.phone,
      phone:
        slip.holderData?.phone ||
        slip.holderData?.phoneNumber,
      maritalStatus:
        slip.holderData?.maritalStatus ||
        slip.holderData?.marital_status,
      enrolmentInstitution:
        slip.holderData?.enrolmentInstitution ||
        slip.holderData?.institution ||
        slip.holderData?.bank,
      enrolmentBranch:
        slip.holderData?.enrolmentBranch ||
        slip.holderData?.branch,
      originState:
        slip.holderData?.originState ||
        slip.holderData?.stateOfOrigin ||
        slip.holderData?.state_of_origin,
      originLga:
        slip.holderData?.originLga ||
        slip.holderData?.lgaOfOrigin ||
        slip.holderData?.lga_of_origin,
      residenceState:
        slip.holderData?.residenceState ||
        slip.holderData?.stateOfResidence ||
        slip.holderData?.residence_state,
      residenceLga:
        slip.holderData?.residenceLga ||
        slip.holderData?.lgaOfResidence ||
        slip.holderData?.residence_lga,
      trackingId: slip.holderData?.trackingId || slip.holderData?.tracking_id || slip.holderData?.trackingID || (slip.holderData?.rawFields as any)?.trackingId || undefined,
      address: slip.holderData?.address || slip.holderData?.residence_address,
      addressLine1: slip.holderData?.addressLine1 || slip.holderData?.street,
      addressLine2: slip.holderData?.addressLine2 || slip.holderData?.lga,
      lga: slip.holderData?.lga || slip.holderData?.residence_lga,
      state: slip.holderData?.state || slip.holderData?.residence_state,
      slipType: isBvnSlip ? "BVN_SLIP" : isBvnCard ? "BVN_CARD" : isRegular ? "REGULAR" : "PREMIUM",
      providerReference: slip.reference,
      engineTransactionId: slip.slipId || slip.id,
      verificationDate: slip.createdAt ? new Date(slip.createdAt) : new Date(),
    };

    const templateName = isBvnSlip
      ? "BVN Slip.pdf"
      : isBvnCard
      ? "BVN Card.pdf"
      : isRegular
      ? "Regular Slip.pdf"
      : "Premium NIN Slip.pdf";
    const altTemplateName = isBvnSlip
      ? "BVN SLIP.pdf"
      : isBvnCard
      ? "BVN Card.pdf"
      : isRegular
      ? "Regular slip.pdf"
      : "Premium NIN Slip.pdf";

    let templatePath = path.resolve(process.cwd(), templateName);
    if (!fs.existsSync(templatePath)) {
      templatePath = path.resolve(process.cwd(), altTemplateName);
    }
    if (!fs.existsSync(templatePath)) {
      templatePath = path.resolve(process.cwd(), "public", templateName);
    }
    if (!fs.existsSync(templatePath)) {
      templatePath = path.resolve(process.cwd(), "public", "assets", templateName);
    }
    if (!fs.existsSync(templatePath)) {
      templatePath = path.resolve(process.cwd(), "public", "templates", templateName);
    }
    if (!fs.existsSync(templatePath)) {
      return res.status(500).json({ error: `Background template PDF (${templateName}) not found on server.` });
    }

    const templateBytes = fs.readFileSync(templatePath);
    const pdfBytes = await generateIdentitySlipPdf(templateBytes, slipData);

    const rawId = (slipData.bvn || slipData.nin || slipData.idNumber || "").toString().trim();
    const safeId = rawId ? rawId.replace(/[^a-zA-Z0-9_-]/g, "") : "";
    const downloadFilename = isBvnSlip
      ? (safeId ? `BVN Slip ${safeId}.pdf` : "BVN Slip.pdf")
      : isBvnCard
      ? (safeId ? `BVN ${safeId}.pdf` : "BVN.pdf")
      : isRegular
      ? (safeId ? `NIN Regular slip ${safeId}.pdf` : "NIN Regular slip.pdf")
      : (safeId ? `NIN Premium card ${safeId}.pdf` : "NIN Premium card.pdf");
    res.setHeader("Content-Type", "application/pdf");
    res.setHeader("Content-Disposition", `attachment; filename="${downloadFilename}"`);
    return res.send(Buffer.from(pdfBytes));
  } catch (err: any) {
    console.error("[slips/:slipId/pdf] Error:", err);
    return res.status(500).json({ error: err.message || "Failed to generate slip PDF." });
  }
});



// =========================================================================
// VERIFICATION SLIP EMAIL DISPATCH ENGINE (PLAIN TEXT + ATTACHMENT)
// =========================================================================

// Helper function to build plain-text email for verification slips with attachment
function buildSlipEmailText(params: {
  serviceType: string;
  holderName: string;
  maskedId: string;
  trackingId?: string;
  reference: string;
  dateOfBirth?: string;
  gender?: string;
  stateOfOrigin?: string;
  lga?: string;
  phoneNumber?: string;
  address?: string;
  qrVerificationUrl: string;
  slipId: string;
  verifiedAt: string;
  customNote?: string;
  attachmentFilename?: string;
  appUrl: string;
}): string {
  const {
    serviceType,
    holderName,
    maskedId,
    trackingId,
    reference,
    dateOfBirth,
    gender,
    stateOfOrigin,
    lga,
    phoneNumber,
    address,
    qrVerificationUrl,
    slipId,
    verifiedAt,
    customNote,
    attachmentFilename,
    appUrl,
  } = params;

  const cleanServiceType = String(serviceType || "IDENTITY").toUpperCase();
  const cleanGender = gender
    ? (gender.toUpperCase() === "M" || gender.toUpperCase() === "MALE" ? "MALE" : "FEMALE")
    : "";
  const cleanQrUrl = sanitizeHttpUrl(qrVerificationUrl);
  const cleanAppUrl = sanitizeHttpUrl(appUrl, "https://smartlinkng.com.ng");

  const lines: string[] = [
    "SmartLink NG - Verification Slip",
    "----------------------------------------",
    "",
    "Your requested verification slip is attached to this email.",
    "",
    `Service: ${cleanServiceType} Verification`,
    `Full Name: ${holderName}`,
    `${cleanServiceType} Number: ${maskedId}`,
  ];

  if (trackingId) lines.push(`Tracking Number: ${trackingId}`);
  if (dateOfBirth) lines.push(`Date of Birth: ${dateOfBirth}`);
  if (cleanGender) lines.push(`Gender: ${cleanGender}`);
  if (stateOfOrigin) lines.push(`State of Origin / LGA: ${stateOfOrigin}${lga ? ` (${lga})` : ""}`);
  if (phoneNumber) lines.push(`Phone: ${phoneNumber}`);
  if (address) lines.push(`Address: ${address}`);

  lines.push(
    `Reference: #${reference}`,
    `Date: ${verifiedAt}`,
    `Slip ID: ${slipId}`
  );

  if (customNote) {
    lines.push("", `Note: ${customNote}`);
  }

  if (attachmentFilename) {
    lines.push("", `Attachment: ${attachmentFilename}`);
  }

  if (cleanQrUrl) {
    lines.push("", `Validation Link: ${cleanQrUrl}`);
  }

  lines.push(
    "",
    "----------------------------------------",
    "Smart Link Computer Business (CAC RC 9347502)",
    `Portal: ${cleanAppUrl}`,
    `Terms: ${cleanAppUrl}/terms | Privacy: ${cleanAppUrl}/privacy`
  );

  return lines.join("\n");
}

// 1. Dispatch Verification Slip / Certificate to Registered Email or Custom Recipient
app.post("/api/verification/send-email-slip", async (req, res) => {
  try {
    const db = readDB();
    const {
      userId,
      recipientEmail,
      sendToRegistered = true,
      customRecipientEmail,
      verificationResult,
      slipData,
      formatType = "NIN_REGULAR",
      customNote = "",
      pdfBase64,
      pdfFilename,
    } = req.body;

    if (!userId) {
      return res.status(400).json({ success: false, error: "User ID is required." });
    }

    const authCheck = await verifyUserOrAdminSession(req, userId, db);
    if (!authCheck.authorized) {
      return res.status(authCheck.reason?.includes("Authentication required") ? 401 : 403).json({ error: authCheck.reason || "Forbidden" });
    }

    // Resolve user's registered email
    const allUsers = db.users || [];
    const matchedUser = allUsers.find((u: any) => u.id === userId || u.uid === userId || u.email === recipientEmail);
    const registeredEmail = matchedUser?.email || recipientEmail || "";

    // Determine target recipient(s)
    const emailRe = /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/;
    const targetEmails: string[] = [];
    if (customRecipientEmail && typeof customRecipientEmail === "string") {
      const cleanCustom = customRecipientEmail.trim().toLowerCase();
      if (emailRe.test(cleanCustom) && !/[\r\n]/.test(cleanCustom)) {
        targetEmails.push(cleanCustom);
      }
    }

    if (sendToRegistered || targetEmails.length === 0) {
      if (registeredEmail && typeof registeredEmail === "string") {
        const cleanReg = registeredEmail.trim().toLowerCase();
        if (emailRe.test(cleanReg) && !/[\r\n]/.test(cleanReg) && !targetEmails.includes(cleanReg)) {
          targetEmails.push(cleanReg);
        }
      }
    }

    if (targetEmails.length === 0) {
      return res.status(400).json({ success: false, error: "No valid destination email address found." });
    }

    // Resolve slip and holder details
    const serviceType = verificationResult?.service || slipData?.serviceType || "NIN";
    const holderName = verificationResult?.data?.fullName || slipData?.holderData?.fullName || "RECORD CONFIRMED";
    const maskedId = verificationResult?.maskedId || slipData?.maskedId || "VERIFIED";
    const reference = verificationResult?.reference || slipData?.reference || `REF-${Date.now()}`;
    const trackingId = verificationResult?.data?.rawFields?.trackingId || slipData?.trackingId || "";
    const dateOfBirth = verificationResult?.data?.dateOfBirth || slipData?.holderData?.dateOfBirth || "";
    const gender = verificationResult?.data?.gender || slipData?.holderData?.gender || "";
    const stateOfOrigin = verificationResult?.data?.stateOfOrigin || slipData?.holderData?.stateOfOrigin || "";
    const lga = verificationResult?.data?.lga || slipData?.holderData?.lga || "";
    const phoneNumber = verificationResult?.data?.phoneNumber || slipData?.holderData?.phoneNumber || "";
    const address = verificationResult?.data?.address || slipData?.holderData?.address || "";
    const slipId = slipData?.slipId || secureRandomId("slip_", 6);
    const qrToken = slipData?.qrVerificationToken || `SLIP-${serviceType.toUpperCase()}-${crypto.randomBytes(6).toString("hex")}`;

    const appUrl = process.env.APP_URL || `${req.protocol}://${req.get("host")}`;
    const qrVerificationUrl = slipData?.qrVerificationUrl || `${appUrl}/verify/slip/${qrToken}`;
    const verifiedAt = new Date().toLocaleString("en-US", { timeZone: "Africa/Lagos", dateStyle: "medium", timeStyle: "short" });

    const subject = `${String(serviceType).toUpperCase()} Verification Slip - ${String(holderName)} [#${String(reference)}]`
      .replace(/[\r\n]+/g, " ")
      .slice(0, 200);

    // Attempt SMTP dispatch with PDF attachment if available
    let deliveryMode: "LIVE_SMTP" | "SIMULATED_SANDBOX" = "SIMULATED_SANDBOX";
    let smtpError: string | null = null;

    let emailAttachments: Array<{ filename: string; content?: any; contentType?: string }> | undefined;
    try {
      let validClientPdfBuffer: Buffer | null = null;
      if (pdfBase64 && typeof pdfBase64 === "string") {
        const cleanB64 = pdfBase64.replace(/^data:[^;]+;base64,/, "").replace(/\s+/g, "");
        if (cleanB64.length > 14 * 1024 * 1024) {
          return res.status(400).json({ success: false, error: "PDF attachment exceeds 10MB limit." });
        }
        const decodedBuf = Buffer.from(cleanB64, "base64");
        if (decodedBuf.subarray(0, 16).toString("latin1").includes("%PDF")) {
          validClientPdfBuffer = decodedBuf;
        }
      }

      if (validClientPdfBuffer) {
        const isNinService = serviceType.toUpperCase().includes("NIN");
        const rawMaskedId = (maskedId !== "VERIFIED" ? maskedId : reference).toString().trim();
        const safeMaskedId = rawMaskedId.replace(/[^a-zA-Z0-9_-]/g, "");
        const defaultPdfFilename = isNinService
          ? (safeMaskedId ? `NIN_Slip_${safeMaskedId}.pdf` : "NIN_Slip.pdf")
          : `SmartLink_${serviceType.toUpperCase()}_Slip_${safeMaskedId}.pdf`;

        const safeCustomPdfName = pdfFilename
          ? path.basename(String(pdfFilename)).replace(/[\r\n"<>]/g, "_")
          : defaultPdfFilename;

        emailAttachments = [
          {
            filename: safeCustomPdfName,
            content: validClientPdfBuffer,
            contentType: "application/pdf",
          },
        ];
      } else {
        const isBvnService =
          serviceType.toUpperCase().includes("BVN") ||
          (typeof formatType === "string" && formatType.toUpperCase().includes("BVN"));
        const isRegularSlip =
          !isBvnService && (
            formatType === "NIN_REGULAR" ||
            (typeof formatType === "string" && formatType.toUpperCase().includes("REGULAR"))
          );
        const isBvnCard =
          isBvnService && (
            formatType === "BVN_CARD" ||
            (typeof formatType === "string" && formatType.toUpperCase().includes("BVN_CARD"))
          );

        const templateName = isBvnService
          ? (isBvnCard ? "BVN Card.pdf" : "BVN Slip.pdf")
          : (isRegularSlip ? "Regular Slip.pdf" : "Premium NIN Slip.pdf");
        const altTemplateName = isBvnService
          ? (isBvnCard ? "BVN Card.pdf" : "BVN SLIP.pdf")
          : (isRegularSlip ? "Regular slip.pdf" : "Premium NIN Slip.pdf");

        const candidatePaths = [
          path.resolve(process.cwd(), "public", "templates", templateName),
          path.resolve(process.cwd(), "public", "templates", altTemplateName),
          path.resolve(process.cwd(), "public", "assets", templateName),
          path.resolve(process.cwd(), "public", "assets", altTemplateName),
          path.resolve(process.cwd(), "public", templateName),
          path.resolve(process.cwd(), "public", altTemplateName),
          path.resolve(process.cwd(), templateName),
          path.resolve(process.cwd(), altTemplateName),
        ];
        const templatePath = candidatePaths.find((p) => fs.existsSync(p)) || candidatePaths[0];

        const isIdentitySlip =
          isBvnService ||
          serviceType === "NIN" ||
          formatType === "NIN_PREMIUM_WHITE" ||
          formatType === "NIN_PREMIUM_GREEN" ||
          formatType === "NIN_REGULAR" ||
          formatType === "NIN_STANDARD" ||
          (typeof formatType === "string" && (formatType.toUpperCase().includes("PREMIUM") || formatType.toUpperCase().includes("NIN") || formatType.toUpperCase().includes("REGULAR")));

        if (fs.existsSync(templatePath) && isIdentitySlip) {
          let fName = (verificationResult?.data?.firstName || slipData?.holderData?.firstName || "").trim();
          let lName = (verificationResult?.data?.surname || verificationResult?.data?.lastName || slipData?.holderData?.surname || slipData?.holderData?.lastName || "").trim();
          const fFullName = (holderName || "").trim();

          if ((!lName || (fName && lName.toLowerCase() === fName.toLowerCase())) && fFullName) {
            const parts = fFullName.split(/\s+/).filter(Boolean);
            if (parts.length >= 2) {
              const others = parts.filter((p: string) => !fName || p.toLowerCase() !== fName.toLowerCase());
              lName = others.length > 0 ? others.join(" ") : parts[1] || parts[0];
            }
          }
          if (!fName && fFullName) {
            const parts = fFullName.split(/\s+/).filter(Boolean);
            if (parts.length >= 2) {
              if (lName) {
                const others = parts.filter((p: string) => p.toLowerCase() !== lName.toLowerCase());
                fName = others[0] || parts[1];
              } else {
                lName = parts[0];
                fName = parts[1];
              }
            } else {
              fName = parts[0] || "";
            }
          }

          const candidatePhoto =
            verificationResult?.data?.photoUrl ||
            verificationResult?.data?.photo ||
            verificationResult?.data?.image ||
            slipData?.holderData?.photoUrl ||
            "";

          const resolvedSlipType = isBvnService
            ? (isBvnCard ? "BVN_CARD" : "BVN_SLIP")
            : (isRegularSlip ? "REGULAR" : "PREMIUM");

          const slipOverlayData: IdentitySlipData = {
            firstName: fName,
            lastName: lName,
            surname: lName,
            middleName: verificationResult?.data?.middleName || slipData?.holderData?.middleName,
            fullName: fFullName || [lName, fName].filter(Boolean).join(" "),
            gender: gender,
            dateOfBirth: dateOfBirth,
            photoUrl: candidatePhoto,
            nin: !isBvnService ? (maskedId !== "VERIFIED" ? maskedId : slipData?.identificationNumber) : undefined,
            bvn: isBvnService ? (maskedId !== "VERIFIED" ? maskedId : slipData?.identificationNumber) : undefined,
            idNumber: slipData?.identificationNumber || maskedId,
            trackingId: trackingId || undefined,
            address: address,
            addressLine1: verificationResult?.data?.addressLine1 || verificationResult?.data?.street,
            addressLine2: verificationResult?.data?.addressLine2 || lga,
            lga: lga,
            state: stateOfOrigin,
            slipType: resolvedSlipType,
            providerReference: reference,
            engineTransactionId: slipId,
            verificationDate: new Date(),
          };
          const templateBytes = fs.readFileSync(templatePath);
          const pdfBytes = await generateIdentitySlipPdf(templateBytes, slipOverlayData);
          const rawEmailId = (slipOverlayData.idNumber || slipOverlayData.nin || slipOverlayData.bvn || "").toString().trim();
          const safeEmailId = rawEmailId ? rawEmailId.replace(/[^a-zA-Z0-9_-]/g, "") : "";
          const emailAttachmentFilename = isBvnService
            ? (isBvnCard
                ? (safeEmailId ? `BVN Card ${safeEmailId}.pdf` : "BVN Card.pdf")
                : (safeEmailId ? `BVN Slip ${safeEmailId}.pdf` : "BVN Slip.pdf"))
            : isRegularSlip
            ? (safeEmailId ? `NIN Regular slip ${safeEmailId}.pdf` : "NIN Regular slip.pdf")
            : (safeEmailId ? `NIN Premium card ${safeEmailId}.pdf` : "NIN Premium card.pdf");

          emailAttachments = [
            {
              filename: emailAttachmentFilename,
              content: Buffer.from(pdfBytes),
              contentType: "application/pdf",
            },
          ];
        }
      }
    } catch (attachErr) {
      console.warn("[SlipEmailDispatch] Could not generate PDF attachment:", attachErr);
    }

    // Generate plain-text email body (no exposed provider, no official/government claim)
    const emailText = buildSlipEmailText({
      serviceType,
      holderName,
      maskedId,
      trackingId,
      reference,
      dateOfBirth,
      gender,
      stateOfOrigin,
      lga,
      phoneNumber,
      address,
      qrVerificationUrl,
      slipId,
      verifiedAt,
      customNote,
      attachmentFilename: emailAttachments?.[0]?.filename,
      appUrl,
    });

    for (const destEmail of targetEmails) {
      const emailRes = await sendPlatformEmail({
        to: destEmail,
        subject,
        text: emailText,
        attachments: emailAttachments,
      });
      if (emailRes.success) {
        deliveryMode = "LIVE_SMTP";
      } else {
        smtpError = emailRes.message;
      }
    }

    // Save in slip_email_logs
    if (!db.slip_email_logs) db.slip_email_logs = [];
    const logEntry = {
      id: `email_log_${Date.now()}_${Math.random().toString(36).substring(2, 6)}`,
      userId,
      registeredEmail,
      recipientEmails: targetEmails,
      serviceType,
      holderName,
      maskedId,
      reference,
      slipId,
      qrVerificationUrl,
      deliveryMode,
      smtpError,
      status: "DELIVERED",
      dispatchedAt: new Date().toISOString(),
    };

    db.slip_email_logs.unshift(logEntry);

    // Save in user notifications
    if (!db.notifications) db.notifications = [];
    db.notifications.unshift({
      id: `notif_${Date.now()}_${Math.random().toString(36).substring(2, 6)}`,
      userId,
      userEmail: registeredEmail,
      title: `${serviceType.toUpperCase()} Verification Slip Sent`,
      message: `Verification slip for ${holderName} (${maskedId}) was sent to ${targetEmails.join(", ")}.`,
      category: "VERIFICATION",
      priority: "Normal",
      isRead: false,
      createdAt: new Date().toISOString(),
      actionUrl: qrVerificationUrl,
    });

    writeDB(db);
    await syncToStorage(db);

    return res.json({
      success: true,
      message: `${String(serviceType).toUpperCase()} verification slip sent to ${targetEmails.join(", ")}.`,
      recipientEmails: targetEmails,
      registeredEmail,
      deliveryMode,
      slipId,
      qrVerificationUrl,
      log: logEntry,
    });
  } catch (err: any) {
    console.error("[SlipEmailDispatch] Unhandled error:", err);
    return res.status(500).json({ success: false, error: err.message || "Failed to dispatch slip via email." });
  }
});

// 2. Get User's Slip Email Logs
app.get("/api/verification/slip-email-logs/:userId", async (req, res) => {
  const { userId } = req.params;
  const db = readDB();

  const authCheck = await verifyUserOrAdminSession(req, userId, db);
  if (!authCheck.authorized) {
    return res.status(authCheck.reason?.includes("Authentication required") ? 401 : 403).json({ error: authCheck.reason || "Forbidden" });
  }

  const userLogs = (db.slip_email_logs || []).filter((l: any) => l.userId === userId || l.registeredEmail === userId);
  return res.json({ success: true, logs: userLogs });
});

// 3. Update User Email Preferences for Automated Slip Dispatch
app.post("/api/verification/user-email-preferences", async (req, res) => {
  const { userId, autoEmailSlipsToRegisteredEmail, customDispatchEmail } = req.body;
  const db = readDB();

  if (!userId) {
    return res.status(400).json({ success: false, error: "User ID is required." });
  }

  const authCheck = await verifyUserOrAdminSession(req, userId, db);
  if (!authCheck.authorized) {
    return res.status(authCheck.reason?.includes("Authentication required") ? 401 : 403).json({ error: authCheck.reason || "Forbidden" });
  }

  if (!db.user_email_preferences) db.user_email_preferences = {};
  db.user_email_preferences[userId] = {
    userId,
    autoEmailSlipsToRegisteredEmail: Boolean(autoEmailSlipsToRegisteredEmail),
    customDispatchEmail: customDispatchEmail || "",
    updatedAt: new Date().toISOString(),
  };

  writeDB(db);
  await syncToStorage(db);

  return res.json({
    success: true,
    preferences: db.user_email_preferences[userId],
  });
});

// 4. Get User Email Preferences
app.get("/api/verification/user-email-preferences/:userId", async (req, res) => {
  const { userId } = req.params;
  const db = readDB();

  const authCheck = await verifyUserOrAdminSession(req, userId, db);
  if (!authCheck.authorized) {
    return res.status(authCheck.reason?.includes("Authentication required") ? 401 : 403).json({ error: authCheck.reason || "Forbidden" });
  }

  const prefs = db.user_email_preferences?.[userId] || {
    userId,
    autoEmailSlipsToRegisteredEmail: true,
    customDispatchEmail: "",
  };

  return res.json({ success: true, preferences: prefs });
});


// 6. Multi-Vendor Marketplace


export default router;
