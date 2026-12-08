import retry from 'async-retry';
import express from "express";
import path from "path";
import fs from "fs";
import crypto from "crypto";
import nodemailer from "nodemailer";
import { readDB, writeDB, initializeDB, DB_DIR, DB_FILE, UPLOADS_DIR, SUPER_ADMIN_EMAIL, SUPER_ADMIN_PASSWORD, hashPassword, verifyPassword, safeCompareHash, generateSalt, isMaskedValue } from "../db";
import { verifyUserOrAdminSession, requireAdmin } from "../middleware/auth";
import { isMaintenanceModeActive, getMaintenanceDetails, getValueByJsonPath, seedModule7SettingsIfEmpty, sanitizePublicSettings } from "../middleware/maintenance";
import { getAI } from "../services/ai";
import { secureRandomId } from "../services/securityUtils";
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
import { ClubKonnectAdapter } from "../../src/services/providers/clubkonnectAdapter";
import { MultiProviderRoutingEngine } from "../../src/services/multiProviderRoutingEngine";
import { syncFromStorage, syncToStorage } from "../../src/services/settingsStore";
import * as usersStore from "../../src/services/usersStore";
import * as walletsStore from "../../src/services/walletsStore";
import * as securityStore from "../../src/services/securityStore";
import * as notificationsStore from "../../src/services/notificationsStore";
import { ServicePriceRepository, AuditLogRepository, TransactionRepository } from "../turso/repositories";
import { executeTurso } from "../turso/client";
import { sanitizeErrorMessage, sanitizeUserDescription } from "../../src/utils/providerSanitizer";


const router = express.Router();
const app = router;

app.post("/api/services/vtu", async (req, res) => {
  const { userId, type, provider, phoneNumber, amount, extra } = req.body;
  const db = readDB();

  const authCheck = await verifyUserOrAdminSession(req, userId, db);
  if (!authCheck.authorized) {
    return res.status(authCheck.reason?.includes("Authentication required") ? 401 : 403).json({
      error: authCheck.reason || "Forbidden",
      errorCode: "AUTH_ERROR"
    });
  }
  const effectiveUserId = authCheck.isAdmin ? (userId || authCheck.authenticatedUid!) : authCheck.authenticatedUid!;

  const reqTypeUpper = String(type || "").toUpperCase().trim();
  if (reqTypeUpper.includes("AIRTIME")) {
    return res.status(400).json({
      error: "Airtime purchase service has been discontinued.",
      errorCode: "SERVICE_REMOVED",
    });
  }

  // Strict Aspfiy isolation guard: run original untouched Aspfiy telecom execution code blocks
  const isAspfiy =
    req.body.provider === "Aspfiy" ||
    req.body.providerName === "Aspfiy" ||
    req.body.provider === "prov_aspfiy" ||
    (typeof req.body.provider === "string" && req.body.provider.toLowerCase().includes("aspfiy")) ||
    (typeof req.body.providerName === "string" && req.body.providerName.toLowerCase().includes("aspfiy"));

  if (isAspfiy) {
    // Enforce server-side pricing for DATA bundles
    const pricing = await resolveVtuPlanAndPricing(db, { type: "DATA", provider, extra, amount });
    const amt = pricing.finalCustomerPrice;

    if (!Number.isFinite(amt) || amt <= 0) {
      return res.status(400).json({ error: "Invalid data plan or amount." });
    }

    const reference = secureRandomId("SML-VTU-", 8);
    const txType = "VTU_DATA";
    const desc = `${provider} Data Bundle (${pricing.planName || extra}) sent to ${phoneNumber}`;

    // 1. Atomic pre-debit BEFORE calling upstream provider (eliminates parallel double-spend race)
    let debitRes;
    try {
      debitRes = await ServerWalletEngine.debitWallet(db, {
        userId: effectiveUserId,
        amount: amt,
        serviceName: `${provider} Data Bundle`,
        provider,
        description: desc,
        reference,
        recipientDetails: `${provider} | ${phoneNumber}`,
        type: txType,
        providerReference: `PENDING_${reference}`,
      });
    } catch (err: any) {
      return res.status(400).json({
        error: err.message || "Insufficient wallet balance for data bundle service.",
        errorCode: "INSUFFICIENT_BALANCE",
      });
    }

    // 2. Execute real provider call
    const providerResult = await ProviderExecutor.executeProviderCall(db, {
      category: "DATA",
      providerName: provider,
      userId: effectiveUserId,
      customerId: phoneNumber,
      phoneNumber,
      amount: pricing.baseCost,
      smartlinkReference: reference,
      extraData: {
        planId: pricing.providerPlanId || extra,
        network: provider,
        type: "DATA",
      },
    });

    if (!providerResult.success) {
      try {
        await ServerWalletEngine.creditWallet(db, {
          userId: effectiveUserId,
          amount: amt,
          serviceName: "Data Refund",
          provider: "SmartLink Telecom Network",
          description: `Automatic refund for failed data purchase to ${phoneNumber}`,
          reference: `REF-${reference}`,
          type: "WALLET_REFUND",
        });
        writeDB(db);
      } catch (refundErr) {
        console.error("[VTU Aspfiy] Error issuing refund for failed provider call:", refundErr);
      }

      AuditLogRepository.recordLog({
        user_id: effectiveUserId,
        action: "SERVICE_EXECUTION",
        resource_type: "VTU_EXECUTION",
        resource_id: reference,
        status: "FAILURE",
        details: `${provider} DATA purchase failed for ${phoneNumber}: ${providerResult.error || "Provider error"}`,
        ip_address: (req.headers["x-forwarded-for"] as string) || req.ip || "127.0.0.1",
        user_agent: (req.headers["user-agent"] as string) || "Browser",
      }).catch(() => {});

      return res.status(422).json({
        error: sanitizeErrorMessage(providerResult.error) || "The network could not complete this data purchase at this time. Your wallet has been refunded.",
        errorCode: "NETWORK_FAILED",
        refunded: true,
      });
    }

    try {
      AuditLogRepository.recordLog({
        user_id: effectiveUserId,
        action: "SERVICE_EXECUTION",
        resource_type: "VTU_EXECUTION",
        resource_id: reference,
        status: "SUCCESS",
        details: `${provider} ${type} purchase successful for ${phoneNumber}. Amount: ₦${amt}. Ref: ${reference}`,
        ip_address: (req.headers["x-forwarded-for"] as string) || req.ip || "127.0.0.1",
        user_agent: (req.headers["user-agent"] as string) || "Browser",
      }).catch(() => {});

      const user = await usersStore.getUserById(effectiveUserId);
      if (user && user.referredBy) {
        const referrer = await usersStore.getUserById(user.referredBy);
        if (referrer) {
          const comm = Math.round(amt * 0.02 * 100) / 100;
          await ServerWalletEngine.creditWallet(db, {
            userId: referrer.uid,
            amount: comm,
            serviceName: "Referral Commission",
            provider: "SmartLink Referral Engine",
            description: `2% Referral commission from ${user.fullName}'s VTU purchase`,
            reference: "COMM-" + reference,
            type: "COMMISSION_EARNING",
          });
        }
      }

      writeDB(db);
      return res.json({
        balance: debitRes.wallet.currentBalance,
        transaction: debitRes.transaction,
        providerReference: providerResult.providerReference || providerResult.transactionId,
        rawResponse: providerResult.rawResponse,
      });
    } catch (err: any) {
      return res.status(400).json({ error: err.message || "VTU service completion error" });
    }
  }

  // --- SECONDARY / FALLBACK NON-ASPFIY VTU EXECUTION ENGINE WITH SECURE SERVER-SIDE MARKUP ---
  if (!effectiveUserId) {
    return res.status(401).json({ error: "User authentication required.", errorCode: "AUTH_ERROR" });
  }

  if (!phoneNumber) {
    return res.status(400).json({ error: "Recipient phone number is required.", errorCode: "INVALID_INPUT" });
  }

  const secondaryProvider = provider || "Telecom Portal";
  const reference = secureRandomId("SML-VTU-", 8);
  const txType = "VTU_DATA";

  // Calculate wholesale baseline cost and administrative markup fee on server side
  const {
    baseCost,
    markupFee,
    finalCustomerPrice,
    profitMargin,
    providerPlanId,
    planName,
    network,
  } = await resolveVtuPlanAndPricing(db, { type: "DATA", provider, extra, amount });

  if (!Number.isFinite(finalCustomerPrice) || finalCustomerPrice <= 0) {
    return res.status(400).json({ error: "Invalid VTU plan or amount.", errorCode: "INVALID_INPUT" });
  }

  const desc = `${secondaryProvider} Data Bundle (${planName}) to ${phoneNumber}`;

  // 1. Atomically debit user's wallet BEFORE provider call
  let debitRes;
  try {
    debitRes = await ServerWalletEngine.debitWallet(db, {
      userId: effectiveUserId,
      amount: finalCustomerPrice,
      serviceName: `${secondaryProvider} Data Bundle`,
      provider: secondaryProvider,
      description: `${desc} [Retail: ₦${finalCustomerPrice.toFixed(2)}]`,
      reference,
      recipientDetails: `${secondaryProvider} | ${phoneNumber}`,
      type: txType,
      providerReference: `PENDING_${reference}`,
    });
  } catch (err: any) {
    return res.status(400).json({
      error: err.message || "Failed to debit wallet for data bundle service.",
      errorCode: "WALLET_DEBIT_FAILED",
    });
  }

  // 3. Send API purchase handshake request to active fallback provider using ONLY expected wholesale providerPlanId and raw baseCost
  let providerResult: any;
  try {
    providerResult = await retry(
      async (bail) => {
        const result = await ProviderExecutor.executeProviderCall(db, {
          category: "DATA",
          providerName: secondaryProvider,
          userId: effectiveUserId,
          customerId: phoneNumber,
          phoneNumber,
          amount: baseCost,
          smartlinkReference: reference,
          extraData: {
            planId: providerPlanId,
            providerPlanId,
            wholesaleCost: baseCost,
            network: network || provider || secondaryProvider,
            type: "DATA",
          },
        });

        // If result.success is false and it's a client error (e.g., 400-499), bail.
        if (!result.success && result.statusCode && result.statusCode >= 400 && result.statusCode < 500) {
          bail(new Error(result.error || "Permanent provider failure"));
        } else if (!result.success) {
          throw new Error(result.error || "Provider call failed, retrying...");
        }
        return result;
      },
      {
        retries: 2,
        minTimeout: 500,
        onRetry: (err) => console.log(`Retry attempt for VTU: ${(err as Error).message}`),
      }
    );
  } catch (retryErr: any) {
    providerResult = {
      success: false,
      error: retryErr.message || "Provider gateway connection failure",
      rawResponse: { error: retryErr.message },
    };
  }

  if (!providerResult.success) {
    // Atomically refund wallet if fallback provider call fails
    try {
      await ServerWalletEngine.creditWallet(db, {
        userId: effectiveUserId,
        amount: finalCustomerPrice,
        serviceName: "Data Refund",
        provider: "SmartLink Telecom Network",
        description: `Automatic refund for failed data purchase to ${phoneNumber}`,
        reference: `REF-${reference}`,
        type: "WALLET_REFUND",
      });
      writeDB(db);
    } catch (refundErr) {
      console.error("[VTU Engine] Error issuing refund for failed provider call:", refundErr);
    }

    return res.status(422).json({
      error: sanitizeErrorMessage(providerResult.error) || `The network could not complete this purchase. Your wallet has been refunded.`,
      errorCode: "NETWORK_FAILED",
      refunded: true,
    });
  }

  // 4. Log generated profit margins and audit states cleanly into providerLogs database collection
  const providerLogEntry = {
    id: `plog_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`,
    providerName: secondaryProvider,
    service: "TELECOM_VTU",
    transactionId: reference,
    userId: effectiveUserId,
    phoneNumber,
    type: txType,
    planId: providerPlanId,
    planName,
    baseCost,
    markupFee,
    retailPrice: finalCustomerPrice,
    profitMargin,
    requestTime: new Date().toISOString(),
    responseTime: providerResult.responseTimeMs || 120,
    status: "SUCCESS",
    providerReference: providerResult.providerReference || providerResult.transactionId || reference,
    details: `VTU Purchase: ${type} ${planName} to ${phoneNumber}. Base: ₦${baseCost}, Markup: ₦${markupFee}, Retail: ₦${finalCustomerPrice}, Profit: ₦${profitMargin}`,
    createdAt: new Date().toISOString(),
  };

  if (!db.providerLogs) db.providerLogs = [];
  db.providerLogs.unshift(providerLogEntry);

  // Process referral bonus if applicable
  const user = await usersStore.getUserById(effectiveUserId);
  if (user && user.referredBy) {
    const referrer = await usersStore.getUserById(user.referredBy);
    if (referrer) {
      const comm = Math.round(finalCustomerPrice * 0.02 * 100) / 100;
      await ServerWalletEngine.creditWallet(db, {
        userId: referrer.uid,
        amount: comm,
        serviceName: "Referral Commission",
        provider: "SmartLink Referral Engine",
        description: `2% Referral commission from ${user.fullName}'s VTU purchase`,
        reference: "COMM-" + reference,
        type: "COMMISSION_EARNING",
      });
    }
  }

  writeDB(db);

  return res.json({
    success: true,
    status: "SUCCESS",
    balance: debitRes.wallet.currentBalance,
    transaction: debitRes.transaction,
    providerReference: providerResult.providerReference || providerResult.transactionId,
    rawResponse: providerResult.rawResponse,
    retailPrice: finalCustomerPrice,
    baseCost,
    markupFee,
    profitMargin,
  });
});

// Bill payments (Electricity, Cable TV)
app.post("/api/services/bill", async (req, res) => {
  const { userId, category, provider, customerId, amount, plan } = req.body;
  const db = readDB();

  const authCheck = await verifyUserOrAdminSession(req, userId, db);
  if (!authCheck.authorized) {
    return res.status(authCheck.reason?.includes("Authentication required") ? 401 : 403).json({
      error: authCheck.reason || "Forbidden",
      errorCode: "AUTH_ERROR"
    });
  }
  const effectiveUserId = authCheck.isAdmin ? (userId || authCheck.authenticatedUid!) : authCheck.authenticatedUid!;

  const amt = parseFloat(amount);
  if (!Number.isFinite(amt) || amt <= 0) return res.status(400).json({ error: "Invalid amount" });

  const serviceFee = 50.0;
  const reference = secureRandomId("SML-BILL-", 8);
  const txType = category === "ELECTRICITY" ? "UTILITY_ELECTRICITY" : "CABLE_TV";
  const desc = `${provider} Bill Payment ${plan ? "(" + plan + ")" : ""} for Meter/ID: ${customerId}`;

  // 1. Atomic debit BEFORE upstream provider call
  let debitRes;
  try {
    debitRes = await ServerWalletEngine.debitWallet(db, {
      userId: effectiveUserId,
      amount: amt + serviceFee,
      serviceName: `${provider} Bill Payment`,
      provider,
      description: desc,
      reference,
      fee: serviceFee,
      recipientDetails: `${provider} | ID: ${customerId}`,
      type: txType,
      providerReference: `PENDING_${reference}`,
    });
  } catch (err: any) {
    return res.status(400).json({
      error: err.message || "Insufficient wallet balance for bill payment.",
      errorCode: "INSUFFICIENT_BALANCE",
    });
  }

  // 2. Execute real provider call
  let providerResult: any;
  try {
    providerResult = await retry(
      async (bail) => {
        const result = await ProviderExecutor.executeProviderCall(db, {
          category: "UTILITY_BILL",
          providerName: provider,
          userId: effectiveUserId,
          customerId,
          phoneNumber: customerId,
          amount: amt,
          smartlinkReference: reference,
          extraData: { plan, category },
        });

        // If result.success is false and it's a client error (e.g., 400-499), bail.
        if (!result.success && result.statusCode && result.statusCode >= 400 && result.statusCode < 500) {
          bail(new Error(result.error || "Permanent provider failure"));
        } else if (!result.success) {
          throw new Error(result.error || "Provider call failed, retrying...");
        }
        return result;
      },
      {
        retries: 3,
        minTimeout: 1000,
        onRetry: (err) => console.log(`Retry attempt for Bill: ${(err as Error).message}`),
      }
    );
  } catch (retryErr: any) {
    providerResult = { success: false, error: retryErr?.message || "Provider request failed" };
  }

  if (!providerResult?.success) {
    try {
      await ServerWalletEngine.creditWallet(db, {
        userId: effectiveUserId,
        amount: amt + serviceFee,
        serviceName: `${provider} Bill Payment Refund`,
        provider,
        description: `Automatic refund for failed ${provider} bill payment`,
        reference: `REF-${reference}`,
        type: "WALLET_REFUND",
      });
      writeDB(db);
    } catch (refundErr) {
      console.error("[Bill Payment] Refund error:", refundErr);
    }
    return res.status(422).json({
      error: sanitizeErrorMessage(providerResult?.error) || `${provider} bill payment provider did not confirm this transaction. Your wallet has been refunded.`,
      errorCode: "PROVIDER_FAILED",
      refunded: true,
    });
  }

  writeDB(db);
  res.json({
    balance: debitRes.wallet.currentBalance,
    transaction: debitRes.transaction,
    token: providerResult.token,
    units: providerResult.units,
    providerReference: providerResult.providerReference || providerResult.transactionId,
    rawResponse: providerResult.rawResponse,
  });
});

// Education Cards & Tokens (WAEC scratch card, JAMB ePIN, NECO token, NABTEB)
app.post("/api/services/education", async (req, res) => {
  const { userId, cardType = "JAMB", quantity, profileCode, phoneNumber } = req.body;
  const db = readDB();

  const authCheck = await verifyUserOrAdminSession(req, userId, db);
  if (!authCheck.authorized) {
    return res.status(authCheck.reason?.includes("Authentication required") ? 401 : 403).json({
      error: authCheck.reason || "Forbidden",
      errorCode: "AUTH_ERROR"
    });
  }
  const effectiveUserId = authCheck.isAdmin ? (userId || authCheck.authenticatedUid!) : authCheck.authenticatedUid!;

  const qty = parseInt(String(quantity ?? 1), 10);
  if (!Number.isInteger(qty) || qty < 1 || qty > 50) {
    return res.status(400).json({ error: "Quantity must be an integer between 1 and 50." });
  }

  const normalizedExam = String(cardType).toUpperCase().trim();
  let unitPrice = 0;
  try {
    const tursoPrice = await ServicePriceRepository.getPriceByServiceId(`edu_${normalizedExam.toLowerCase()}`);
    if (tursoPrice && tursoPrice.is_active && tursoPrice.price > 0) {
      unitPrice = Number(tursoPrice.price);
    }
  } catch {}
  if (!unitPrice) {
    const serverEduPrices: Record<string, number> = { JAMB: 4500, WAEC: 3500, NECO: 1500, NABTEB: 1500 };
    unitPrice = serverEduPrices[normalizedExam] || 3500;
  }
  const totalCost = unitPrice * qty;

  const reference = secureRandomId("SML-EDU-", 8);
  const txType =
    normalizedExam === "WAEC"
      ? "WAEC_SCRATCH_CARD"
      : normalizedExam === "JAMB"
      ? "JAMB_EPIN"
      : normalizedExam === "NABTEB"
      ? "NABTEB_CARD"
      : "NECO_TOKEN";

  // 1. Atomic debit BEFORE upstream provider call
  let debitRes;
  try {
    debitRes = await ServerWalletEngine.debitWallet(db, {
      userId: effectiveUserId,
      amount: totalCost,
      serviceName: `${normalizedExam} ${normalizedExam === "JAMB" ? "ePIN" : "Scratch Card"}`,
      provider: "Exam Portal Engine",
      description: `Purchase ${qty}x ${normalizedExam} Examination Tokens/PINs (Ref: ${reference})`,
      reference,
      type: txType,
    });
  } catch (err: any) {
    return res.status(400).json({ error: err.message || "Insufficient wallet balance for education token purchase." });
  }

  // 2. Call real provider adapter
  let realPins: string[] = [];
  let execSuccess = false;
  let execError = "";
  try {
    const execRes = await ProviderExecutor.executeProviderCall(db, {
      category: "EDUCATION",
      providerCode: normalizedExam,
      providerName: `${normalizedExam} Examination Board`,
      customerId: profileCode || phoneNumber || effectiveUserId,
      phoneNumber: phoneNumber || "",
      amount: totalCost,
      extraData: { quantity: qty, examType: normalizedExam, profileCode },
      smartlinkReference: reference,
    });
    if (execRes.success && execRes.pins && Array.isArray(execRes.pins) && execRes.pins.length > 0) {
      execSuccess = true;
      realPins = execRes.pins.map((p: any) => typeof p === "string" ? p : `Serial: ${p.serial || p.serialNumber || "N/A"}, PIN: ${p.pin || p.token || p}`);
    } else if (execRes.success && execRes.token) {
      execSuccess = true;
      realPins = [String(execRes.token)];
    } else {
      execError = execRes.error || "Exam token provider failed to issue PINs.";
    }
  } catch (provErr: any) {
    execError = provErr?.message || "Upstream exam provider unavailable.";
  }

  if (!execSuccess || realPins.length === 0) {
    try {
      await ServerWalletEngine.creditWallet(db, {
        userId: effectiveUserId,
        amount: totalCost,
        serviceName: `${normalizedExam} Token Refund`,
        provider: "Exam Portal Engine",
        description: `Refund for unfulfilled ${normalizedExam} token purchase`,
        reference: `REF-${reference}`,
        type: "WALLET_REFUND",
      });
      writeDB(db);
    } catch (refundErr) {
      console.error("[Education] Refund error:", refundErr);
    }
    return res.status(422).json({
      success: false,
      error: sanitizeErrorMessage(execError) || "Exam board provider could not issue PINs at this time. Your wallet has been refunded.",
      refunded: true,
    });
  }

  writeDB(db);
  res.json({
    success: true,
    balance: debitRes.wallet.currentBalance,
    transaction: debitRes.transaction,
    pins: realPins,
    reference,
    examType: normalizedExam,
    quantity: qty
  });
});

// 4. CAC Business Applications


// ==========================================
// MODULE 7: BILL PAYMENT SERVICES API ENDPOINTS
// ==========================================

// Get Available Bill Categories
app.get("/api/bills/categories", async (req, res) => {
  const categories = [
    {
      id: "DATA",
      name: "Data Bundles",
      description: "SME, Corporate Gifting & Direct Data bundles with max validity.",
      icon: "Wifi",
      estimatedProcessingTime: "Instant (~1.5s)",
      providerStatus: "ONLINE",
      requiresValidation: false,
    },
    {
      id: "ELECTRICITY",
      name: "Electricity Bill & Tokens",
      description: "Pay Prepaid & Postpaid electricity bills for all DISCOs with instant tokens.",
      icon: "Zap",
      estimatedProcessingTime: "Instant (~2.0s)",
      providerStatus: "ONLINE",
      requiresValidation: true,
    },
    {
      id: "CABLE_TV",
      name: "Cable TV Subscription",
      description: "Recharge DStv, GOtv, Startimes & Showmax with customer lookup.",
      icon: "Tv",
      estimatedProcessingTime: "Instant (~1.8s)",
      providerStatus: "ONLINE",
      requiresValidation: true,
    },
    {
      id: "INTERNET",
      name: "Internet Services",
      description: "Smile, Spectranet, Swift & Broadband Fiber monthly subscriptions.",
      icon: "Globe",
      estimatedProcessingTime: "Instant (~2.5s)",
      providerStatus: "ONLINE",
      requiresValidation: true,
    },
    {
      id: "EDUCATION",
      name: "Education & Exams",
      description: "WAEC Result Checker PINs, NECO Tokens, JAMB ePINS & NABTEB.",
      icon: "GraduationCap",
      estimatedProcessingTime: "Instant (~1.0s)",
      providerStatus: "ONLINE",
      requiresValidation: false,
    },
    {
      id: "BETTING",
      name: "Betting Wallet Funding",
      description: "Instant deposit to SportyBet, Bet9ja, 1xBet & MSport accounts.",
      icon: "Dices",
      estimatedProcessingTime: "Instant (~1.5s)",
      providerStatus: "ONLINE",
      requiresValidation: true,
    },
    {
      id: "INSURANCE",
      name: "Insurance Premiums",
      description: "Third-party motor insurance, health policy & life cover payments.",
      icon: "Shield",
      estimatedProcessingTime: "< 5 Minutes",
      providerStatus: "ONLINE",
      requiresValidation: true,
    },
    {
      id: "WATER",
      name: "Water Utility Bills",
      description: "Lagos Water Corporation, State Water Board & municipal water authorities.",
      icon: "Droplets",
      estimatedProcessingTime: "< 5 Minutes",
      providerStatus: "ONLINE",
      requiresValidation: true,
    },
    {
      id: "WASTE",
      name: "Waste Management (LAWMA)",
      description: "LAWMA & PSP residential or commercial waste billing settlement.",
      icon: "Trash2",
      estimatedProcessingTime: "< 5 Minutes",
      providerStatus: "ONLINE",
      requiresValidation: true,
    },
    {
      id: "GOVERNMENT",
      name: "Government Levies & Taxes",
      description: "LIRS Tax, FIRS Tax, Land Use Charge & vehicle registration fees.",
      icon: "Landmark",
      estimatedProcessingTime: "< 10 Minutes",
      providerStatus: "ONLINE",
      requiresValidation: true,
    },
    {
      id: "FUTURE_SERVICES",
      name: "Custom / Future Services",
      description: "Extensible provider portal for custom vendor bill collections.",
      icon: "Sparkles",
      estimatedProcessingTime: "Variable",
      providerStatus: "ONLINE",
      requiresValidation: false,
    },
  ];

  res.json({ success: true, categories });
});

// Get Providers for Category
app.get("/api/bills/providers", async (req, res) => {
  const category = (req.query.category as string) || "DATA";

  let providers = [];
  switch (category) {
    case "DATA":
      providers = [
        { id: "mtn", code: "MTN", name: "MTN Nigeria", category, status: "ACTIVE" },
        { id: "glo", code: "GLO", name: "Glo Nigeria", category, status: "ACTIVE" },
        { id: "airtel", code: "AIRTEL", name: "Airtel Nigeria", category, status: "ACTIVE" },
        { id: "9mobile", code: "9MOBILE", name: "9mobile Nigeria", category, status: "ACTIVE" },
      ];
      break;
    case "ELECTRICITY":
      providers = [
        { id: "ikedc", code: "IKEDC", name: "Ikeja Electric (IKEDC)", category, status: "ACTIVE", supportedMeterTypes: ["PREPAID", "POSTPAID"] },
        { id: "ekedc", code: "EKEDC", name: "Eko Electricity (EKEDC)", category, status: "ACTIVE", supportedMeterTypes: ["PREPAID", "POSTPAID"] },
        { id: "aedc", code: "AEDC", name: "Central Electricity (AEDC)", category, status: "ACTIVE", supportedMeterTypes: ["PREPAID", "POSTPAID"] },
        { id: "ibedc", code: "IBEDC", name: "Ibadan Electricity (IBEDC)", category, status: "ACTIVE", supportedMeterTypes: ["PREPAID", "POSTPAID"] },
        { id: "kedco", code: "KEDCO", name: "Kano Electricity (KEDCO)", category, status: "ACTIVE", supportedMeterTypes: ["PREPAID", "POSTPAID"] },
        { id: "eedc", code: "EEDC", name: "Enugu Electricity (EEDC)", category, status: "ACTIVE", supportedMeterTypes: ["PREPAID", "POSTPAID"] },
        { id: "phed", code: "PHED", name: "Port Harcourt Electricity (PHED)", category, status: "ACTIVE", supportedMeterTypes: ["PREPAID", "POSTPAID"] },
      ];
      break;
    case "CABLE_TV":
      providers = [
        { id: "dstv", code: "DSTV", name: "DStv Nigeria", category, status: "ACTIVE" },
        { id: "gotv", code: "GOTV", name: "GOtv Nigeria", category, status: "ACTIVE" },
        { id: "startimes", code: "STARTIMES", name: "Startimes Nigeria", category, status: "ACTIVE" },
        { id: "showmax", code: "SHOWMAX", name: "Showmax", category, status: "ACTIVE" },
      ];
      break;
    case "BETTING":
      providers = [
        { id: "sportybet", code: "SPORTYBET", name: "SportyBet Nigeria", category, status: "ACTIVE" },
        { id: "bet9ja", code: "BET9JA", name: "Bet9ja", category, status: "ACTIVE" },
        { id: "1xbet", code: "1XBET", name: "1xBet", category, status: "ACTIVE" },
        { id: "msport", code: "MSPORT", name: "MSport", category, status: "ACTIVE" },
        { id: "bangbet", code: "BANGBET", name: "BangBet", category, status: "ACTIVE" },
      ];
      break;
    case "EDUCATION":
      providers = [
        { id: "waec", code: "WAEC", name: "WAEC Result Checker PIN", category, status: "ACTIVE" },
        { id: "neco", code: "NECO", name: "NECO Result Token", category, status: "ACTIVE" },
        { id: "jamb", code: "JAMB", name: "JAMB UTME / DE ePINS", category, status: "ACTIVE" },
        { id: "nabteb", code: "NABTEB", name: "NABTEB Result Scratch Card", category, status: "ACTIVE" },
      ];
      break;
    case "INTERNET":
      providers = [
        { id: "smile", code: "SMILE", name: "Smile Telecoms", category, status: "ACTIVE" },
        { id: "spectranet", code: "SPECTRANET", name: "Spectranet 4G LTE", category, status: "ACTIVE" },
        { id: "swift", code: "SWIFT", name: "Swift Networks", category, status: "ACTIVE" },
      ];
      break;
    default:
      providers = [
        { id: "generic", code: "GENERIC_PROVIDER", name: "SmartLink Unified Payment Portal", category, status: "ACTIVE" },
      ];
      break;
  }

  res.json({ success: true, providers });
});

export {
  isDataPlanUnder1GB,
  extractDataPlanValidity,
  extractDataPlanVolume,
  fetchLiveClubkonnectDataPlans,
  fetchLiveBigisubDataPlans,
  fetchLiveDataPlans,
  getLiveDataPlanById
} from "../services/dataPlans.service";
import { fetchLiveDataPlans, getLiveDataPlanById } from "../services/dataPlans.service";

// Get Plans for Provider
app.get("/api/bills/plans", async (req, res) => {
  const provider = (req.query.provider as string) || "MTN";
  const category = (req.query.category as string) || "DATA";
  const db = readDB();

  let plans: any[] = [];
  if (category === "DATA") {
    const liveDataPlans = await fetchLiveDataPlans(db);
    const reqProvUpper = String(provider || "").toUpperCase().trim();
    if (reqProvUpper && reqProvUpper !== "ALL") {
      plans = liveDataPlans.filter((p: any) => p.providerCode === reqProvUpper);
    } else {
      plans = liveDataPlans;
    }
  } else if (category === "CABLE_TV") {
    if (provider === "DSTV") {
      plans = [
        { id: "dstv_padi", providerCode: "DSTV", planName: "DStv Yanga / Padi", amount: 4200, category },
        { id: "dstv_confam", providerCode: "DSTV", planName: "DStv Confam", amount: 7400, category },
        { id: "dstv_compact", providerCode: "DSTV", planName: "DStv Compact", amount: 15700, category },
        { id: "dstv_premium", providerCode: "DSTV", planName: "DStv Premium", amount: 37000, category },
      ];
    } else if (provider === "GOTV") {
      plans = [
        { id: "gotv_smallie", providerCode: "GOTV", planName: "GOtv Smallie", amount: 1570, category },
        { id: "gotv_jinja", providerCode: "GOTV", planName: "GOtv Jinja", amount: 3300, category },
        { id: "gotv_jolli", providerCode: "GOTV", planName: "GOtv Jolli", amount: 4850, category },
        { id: "gotv_max", providerCode: "GOTV", planName: "GOtv Max", amount: 7200, category },
        { id: "gotv_supa", providerCode: "GOTV", planName: "GOtv Supa+", amount: 15700, category },
      ];
    } else {
      plans = [
        { id: "st_basic", providerCode: provider, planName: "Startimes Nova / Basic", amount: 2600, category },
        { id: "st_smart", providerCode: provider, planName: "Startimes Smart", amount: 4700, category },
        { id: "st_super", providerCode: provider, planName: "Startimes Super", amount: 8200, category },
      ];
    }
  } else if (category === "EDUCATION") {
    const provUpper = (provider || "").toUpperCase();
    if (provUpper.includes("WAEC")) {
      plans = [
        { id: "waec_result_pin", providerCode: "WAEC", planName: "WAEC Result Checker ePIN", amount: 3800, category },
        { id: "waec_verification_pin", providerCode: "WAEC", planName: "WAEC Certificate Verification PIN", amount: 4200, category },
      ];
    } else if (provUpper.includes("NECO")) {
      plans = [
        { id: "neco_result_token", providerCode: "NECO", planName: "NECO Result Checker Token", amount: 1200, category },
        { id: "neco_bece_token", providerCode: "NECO", planName: "NECO BECE (Junior WAEC) Result Token", amount: 1500, category },
        { id: "neco_ncee_token", providerCode: "NECO", planName: "NECO NCEE (Common Entrance) Token", amount: 1500, category },
      ];
    } else if (provUpper.includes("JAMB")) {
      plans = [
        { id: "jamb_utme_epin", providerCode: "JAMB", planName: "JAMB UTME Registration ePIN", amount: 6200, category },
        { id: "jamb_de_epin", providerCode: "JAMB", planName: "JAMB Direct Entry (DE) ePIN", amount: 6200, category },
        { id: "jamb_result_pin", providerCode: "JAMB", planName: "JAMB Result Slip Printing PIN", amount: 1500, category },
        { id: "jamb_admission_pin", providerCode: "JAMB", planName: "JAMB Admission Letter Printing PIN", amount: 1500, category },
      ];
    } else if (provUpper.includes("NABTEB")) {
      plans = [
        { id: "nabteb_result_card", providerCode: "NABTEB", planName: "NABTEB Result Checker Scratch Card", amount: 1500, category },
        { id: "nabteb_novdec_card", providerCode: "NABTEB", planName: "NABTEB Nov/Dec GCE Registration PIN", amount: 4500, category },
      ];
    } else {
      plans = [
        { id: "waec_pin", providerCode: "WAEC", planName: "WAEC Result Checker ePIN", amount: 3800, category },
        { id: "neco_token", providerCode: "NECO", planName: "NECO Result Token", amount: 1200, category },
        { id: "jamb_epin", providerCode: "JAMB", planName: "JAMB UTME Registration ePIN", amount: 6200, category },
        { id: "nabteb_card", providerCode: "NABTEB", planName: "NABTEB Result Scratch Card", amount: 1500, category },
      ];
    }
  }

  res.json({ success: true, plans });
});

// Validate Customer Details (Meter, IUC, Phone, Student ID)
app.post("/api/bills/validate-customer", async (req, res) => {
  const db = readDB();
  const authCheck = await verifyUserOrAdminSession(req, undefined, db);
  if (!authCheck.authorized) {
    return res.status(401).json({ valid: false, error: authCheck.reason || "Authentication required." });
  }

  const { category, providerCode, customerId, meterType } = req.body;
  if (!customerId || String(customerId).trim().length < 5) {
    return res.status(400).json({ valid: false, error: "Please provide a valid Account / Meter / Customer ID (at least 5 digits)." });
  }

  const activeProv = ProviderExecutor.getActiveProviderForCategory(db, category || "ELECTRICITY", providerCode);
  if (activeProv) {
    const adapter = getAdapterForProvider(activeProv);
    if (adapter) {
      if (category === "ELECTRICITY" && typeof (adapter as any).validateElectricityCustomer === "function") {
        try {
          const valRes = await (adapter as any).validateElectricityCustomer(
            { electricCompany: providerCode || "IKEDC", meterType: meterType || "PREPAID", meterNo: customerId },
            activeProv
          );
          if (valRes.valid) {
            return res.json({
              valid: true,
              customerName: valRes.customerName || "VERIFIED ELECTRICITY CUSTOMER",
              customerAddress: valRes.customerAddress || "",
              accountStatus: "ACTIVE",
              currentPlan: `${providerCode} ${meterType || "PREPAID"}`,
              minimumAmount: 1000,
              providerName: activeProv.name,
              ...(authCheck.isAdmin ? { rawResponse: valRes.rawResponse } : {}),
            });
          }
        } catch (e: any) {
          console.warn("[validate-customer] Error from adapter:", e.message);
        }
      }

      if (category === "CABLE_TV" && typeof (adapter as any).validateCableTVCustomer === "function") {
        try {
          const valRes = await (adapter as any).validateCableTVCustomer(
            { cableProvider: providerCode || "DSTV", smartCardNo: customerId },
            activeProv
          );
          if (valRes.valid) {
            return res.json({
              valid: true,
              customerName: valRes.customerName || "VERIFIED SUBSCRIBER",
              accountStatus: "ACTIVE",
              currentPlan: valRes.currentPlan || `${providerCode} ACTIVE`,
              minimumAmount: 1000,
              providerName: activeProv.name,
              ...(authCheck.isAdmin ? { rawResponse: valRes.rawResponse } : {}),
            });
          }
        } catch (e: any) {
          console.warn("[validate-customer] Error from cable adapter:", e.message);
        }
      }
    }
  }

  return res.status(422).json({
    valid: false,
    error: `Customer validation failed for ${category} (${providerCode}). Unable to verify account/meter/smartcard "${customerId}" with provider gateway.`,
  });
});

// Execute Bill Payment Transaction (Atomic Debit, Real Provider Call via ProviderExecutor, Receipt, Notification & History)
app.post("/api/bills/pay", async (req, res) => {
  const {
    userId,
    category,
    providerCode,
    providerName,
    customerId,
    customerName,
    amount,
    charge = 0,
    meterType,
    planId,
    planName,
    phoneNumber,
    network,
    operator,
    provider,
    extraData,
  } = req.body;

  if (!userId || !category || !amount || amount <= 0) {
    return res.status(400).json({ error: "Missing required payment parameter (userId, category, amount)." });
  }

  const db = readDB();

  const authCheck = await verifyUserOrAdminSession(req, userId, db);
  if (!authCheck.authorized) {
    return res.status(authCheck.reason?.includes("Authentication required") ? 401 : 403).json({
      error: authCheck.reason || "Forbidden",
      errorCode: "AUTH_ERROR"
    });
  }
  const effectiveUserId = authCheck.isAdmin ? (userId || authCheck.authenticatedUid!) : authCheck.authenticatedUid!;

  const catUpper = String(category || "").toUpperCase().trim();
  if (catUpper.includes("AIRTIME")) {
    return res.status(400).json({
      success: false,
      error: "Airtime purchase service has been discontinued.",
      errorCode: "SERVICE_REMOVED",
    });
  }

  // 1a. Transaction PIN requirement removed project-wide (direct checkout allowed)
  const userRecord = await usersStore.getUserById(effectiveUserId);

  // 1. Check if there is an active provider configured for this service category (Requirement 5)
  const activeProvider = ProviderExecutor.getActiveProviderForCategory(db, category, providerCode, providerName);
  if (!activeProvider) {
    return res.status(400).json({
      success: false,
      error: "No active provider configured for this service",
    });
  }

  let effectiveAmount = parseFloat(amount);
  let livePlan: any = null;

  if (catUpper === "DATA" && planId) {
    livePlan = await getLiveDataPlanById(db, planId);
    if (livePlan && livePlan.amount) {
      // Securely enforce exact wholesale + profit margin pricing
      effectiveAmount = livePlan.amount;
    } else {
      return res.status(400).json({ error: "Selected data plan not found or inactive." });
    }
  } else if (catUpper === "CABLE_TV") {
    const cablePlanCatalog: Record<string, number> = {
      dstv_padi: 4200,
      dstv_confam: 7400,
      dstv_compact: 15700,
      dstv_premium: 37000,
      gotv_smallie: 1570,
      gotv_jinja: 3300,
      gotv_jolli: 4850,
      gotv_max: 7200,
      gotv_supa: 15700,
      st_basic: 2600,
      st_smart: 4700,
      st_super: 8200,
    };
    if (planId && cablePlanCatalog[String(planId)]) {
      effectiveAmount = cablePlanCatalog[String(planId)];
    } else if (effectiveAmount < 500) {
      return res.status(400).json({ error: "Cable TV subscription minimum amount is ₦500." });
    }
  } else if (catUpper === "EDUCATION") {
    const eduPlanCatalog: Record<string, number> = {
      waec_result_pin: 3800,
      waec_verification_pin: 4200,
      waec_pin: 3800,
      neco_result_token: 1200,
      neco_bece_token: 1500,
      neco_ncee_token: 1500,
      neco_token: 1200,
      jamb_utme_epin: 6200,
      jamb_de_epin: 6200,
      jamb_epin: 6200,
      jamb_result_pin: 1500,
      jamb_admission_pin: 1500,
      nabteb_result_card: 1500,
      nabteb_novdec_card: 4500,
      nabteb_card: 1500,
    };
    if (planId && eduPlanCatalog[String(planId)]) {
      effectiveAmount = eduPlanCatalog[String(planId)];
    } else if (effectiveAmount < 500) {
      return res.status(400).json({ error: "Education ePIN minimum amount is ₦500." });
    }
  } else if (catUpper === "ELECTRICITY") {
    if (!Number.isFinite(effectiveAmount) || effectiveAmount < 500) {
      return res.status(400).json({ error: "Minimum electricity payment amount is ₦500." });
    }
  }

  const parsedCharge = parseFloat(String(charge ?? 0));
  const safeCharge = Number.isFinite(parsedCharge) && parsedCharge >= 0 ? parsedCharge : 0;
  if (!Number.isFinite(effectiveAmount) || effectiveAmount <= 0 || effectiveAmount > 5000000) {
    return res.status(400).json({ error: "Invalid payment amount specified." });
  }

  const totalDeduction = effectiveAmount + safeCharge;
  const smartlinkReference = secureRandomId(`SL-BILL-${category}-`, 8);
  const receiptId = `REC-${smartlinkReference}`;

  const rawProvName = String(providerName || activeProvider.name || providerCode || "Telecom Network").trim();
  const lowerProv = rawProvName.toLowerCase();
  const userFacingProviderName = (lowerProv.includes("bigisub") || lowerProv.includes("prov_") || lowerProv.includes("clubkonnect"))
    ? `${category} Service Network`
    : rawProvName;

  // 2. Debit user wallet
  let debitRes;
  try {
    debitRes = await ServerWalletEngine.debitWallet(db, {
      userId: effectiveUserId,
      amount: totalDeduction,
      serviceName: `Bill Payment - ${category} (${userFacingProviderName})`,
      provider: userFacingProviderName,
      description: `Payment for ${category} [Target: ${customerId || phoneNumber}]`,
      reference: smartlinkReference,
      fee: safeCharge,
      recipientDetails: customerId || phoneNumber,
      type: "BILL_PAYMENT",
    });
  } catch (err: any) {
    return res.status(400).json({ error: err.message || "Wallet debit failed due to insufficient balance or wallet error." });
  }

  // 3. Execute real HTTP call to the active provider via providerExecutor (Requirements 1 & 2)
  const execPlanId = livePlan?.planCode || planId;
  const execPlanName = livePlan?.planName || planName;
  const execRes = await ProviderExecutor.executeProviderCall(db, {
    category,
    customerId,
    customerName,
    phoneNumber,
    amount: livePlan?.baseCost || effectiveAmount,
    charge: safeCharge,
    meterType,
    planId: execPlanId,
    planName: execPlanName,
    smartlinkReference,
    providerCode: activeProvider.id || providerCode,
    providerName: activeProvider.name || providerName,
    userId: effectiveUserId,
    extraData: {
      network: network || providerCode || provider || operator,
      originalProviderCode: providerCode,
      originalProviderName: providerName,
      type: category === "DATA" ? "DATA" : undefined,
      planId: execPlanId,
      planCode: execPlanId,
      planName: execPlanName,
      meterType,
      baseCost: livePlan?.baseCost,
      profitMargin: livePlan?.profitMargin,
      wholesaleCost: livePlan?.baseCost,
      ...(extraData || {}),
    },
  });

  // 4. Handle Failure: Refund debit immediately and do not fabricate token/PIN (Requirement 3)
  if (!execRes.success) {
    try {
      await ServerWalletEngine.creditWallet(null, {
        userId: effectiveUserId,
        amount: totalDeduction,
        serviceName: `Bill Payment Refund - ${category}`,
        provider: userFacingProviderName,
        description: `Refund for unconfirmed ${category} payment to ${customerId || phoneNumber}`,
        reference: `REFUND-${smartlinkReference}`,
        type: "REFUND",
      });
    } catch (refundErr) {
      console.error("Wallet refund error during failed provider call:", refundErr);
    }

    await TransactionRepository.updateFields(smartlinkReference, {
      status: "FAILED",
      provider_reference: execRes.providerReference || `PROV-${activeProvider.id || providerCode}-FAILED`,
      raw_response: JSON.stringify({
        receiptId,
        errorReason: sanitizeErrorMessage(execRes.error || execRes.message),
      }),
    }).catch(() => {});

    await notificationsStore.createNotification({
      userId: effectiveUserId,
      userEmail: debitRes.wallet?.userEmail || "",
      title: `${category} Bill Payment Unsuccessful`,
      message: `Your payment of ₦${totalDeduction.toLocaleString("en-NG", { minimumFractionDigits: 2 })} for ${category} could not be completed at this time. Your wallet balance has been refunded.`,
      reference: smartlinkReference,
      type: "BILL_PAYMENT",
    }).catch(() => {});

    await AuditLogRepository.recordLog({
      user_id: effectiveUserId,
      action: "BILL_PAYMENT_FAILED",
      resource_type: "BILL_PAYMENT",
      resource_id: smartlinkReference,
      status: "FAILURE",
      details: `Unsuccessful payment of ₦${totalDeduction.toLocaleString()} for ${category}. Refunded to wallet.`,
    }).catch(() => {});

    return res.status(400).json({
      success: false,
      error: sanitizeErrorMessage(execRes.error || execRes.message),
      refundStatus: "REFUNDED",
      smartlinkReference,
    });
  }

  // 5. Handle Success: Use real tokens, units, pins, and reference returned by provider
  const realProviderReference = execRes.providerReference || secureRandomId(`PROV-${activeProvider.id || providerCode}-`, 8);
  const realToken = execRes.token;
  const realUnits = execRes.units;
  const realPins = execRes.pins;

  await TransactionRepository.updateFields(smartlinkReference, {
    status: "SUCCESS",
    provider_reference: realProviderReference,
    token: realToken ? String(realToken) : null,
    units: realUnits ? String(realUnits) : null,
    pins: realPins ? (typeof realPins === "string" ? realPins : JSON.stringify(realPins)) : null,
    raw_response: JSON.stringify({
      receiptId,
      customerId: customerId || phoneNumber,
      customerName: customerName || "Customer",
      token: realToken,
      units: realUnits,
      pins: realPins,
    }),
  }).catch(() => {});

  await notificationsStore.createNotification({
    userId: effectiveUserId,
    userEmail: debitRes.wallet?.userEmail || "",
    title: `${category} Bill Payment Successful`,
    message: `Your payment of ₦${totalDeduction.toLocaleString("en-NG", { minimumFractionDigits: 2 })} for ${userFacingProviderName} [Ref: ${smartlinkReference}] was completed successfully.`,
    reference: smartlinkReference,
    type: "BILL_PAYMENT",
  }).catch(() => {});

  await AuditLogRepository.recordLog({
    user_id: effectiveUserId,
    action: "BILL_PAYMENT_SUCCESS",
    resource_type: "BILL_PAYMENT",
    resource_id: smartlinkReference,
    status: "SUCCESS",
    details: `Paid ₦${totalDeduction.toLocaleString()} for ${category} (${activeProvider.name || providerCode}) Target: ${customerId || phoneNumber}`,
  }).catch(() => {});

  res.json({
    success: true,
    transactionId: debitRes.transaction.transactionId,
    smartlinkReference,
    providerReference: realProviderReference,
    receiptId,
    serviceName: category,
    category,
    providerName: activeProvider.name || providerName || providerCode,
    customerId: customerId || phoneNumber,
    customerName: customerName || "Customer",
    amountPaid: effectiveAmount,
    charge: safeCharge,
    totalDeducted: totalDeduction,
    status: "SUCCESSFUL",
    token: realToken,
    units: realUnits,
    pins: realPins,
    balanceBefore: debitRes.wallet.currentBalance + totalDeduction,
    balanceAfter: debitRes.wallet.currentBalance,
    timestamp: new Date().toISOString(),
  });
});

// Bill Payment History Endpoint (100% Turso)
app.get("/api/bills/history", async (req, res) => {
  const userId = req.query.userId as string;
  if (!userId) {
    return res.status(400).json({ error: "User ID is required." });
  }

  const authCheck = await verifyUserOrAdminSession(req, userId);
  if (!authCheck.authorized) {
    return res.status(403).json({ error: authCheck.reason || "Forbidden" });
  }

  const tursoRows = await TransactionRepository.findByUserId(userId, 500, 0).catch(() => []);
  const txs = (tursoRows || [])
    .filter((t: any) => {
      const cat = String(t.service_category || "").toUpperCase();
      const stype = String(t.service_type || "").toUpperCase();
      const sname = String(t.service_name || "").toUpperCase();
      const desc = String(t.description || "").toLowerCase();
      return (
        cat === "VTU" ||
        cat === "BILLS" ||
        stype.includes("BILL") ||
        stype.includes("VTU") ||
        stype.includes("DATA") ||
        stype.includes("ELECTRICITY") ||
        stype.includes("CABLE") ||
        sname.includes("DATA") ||
        sname.includes("ELECTRIC") ||
        sname.includes("CABLE") ||
        desc.includes("bill")
      );
    })
    .map((t: any) => ({
      id: t.id,
      transactionId: t.transaction_id || t.id,
      reference: t.reference,
      userId: t.user_id,
      type: t.service_type,
      service: t.service_name,
      category: t.service_category,
      amount: Number(t.amount || 0),
      fee: Number(t.fee || 0),
      totalAmount: Number(t.total_amount || t.amount || 0),
      status: t.status,
      provider: t.provider,
      providerReference: t.provider_reference,
      description: t.description,
      token: t.token,
      units: t.units,
      pins: t.pins,
      createdAt: t.created_at,
    }));

  res.json({ success: true, history: txs });
});

// Admin Bill Payment Performance Stats (100% Turso)
app.get("/api/admin/bills/stats", requireAdmin, async (req, res) => {
  const rowsRes = await executeTurso(`SELECT * FROM transactions ORDER BY created_at DESC LIMIT 2000;`).catch(() => ({ rows: [] }));
  const allTxns = ((rowsRes.rows || []) as any[]).filter((t: any) => {
    const cat = String(t.service_category || "").toUpperCase();
    const stype = String(t.service_type || "").toUpperCase();
    const desc = String(t.description || "").toLowerCase();
    return (
      cat === "VTU" ||
      cat === "BILLS" ||
      stype.includes("BILL") ||
      stype.includes("VTU") ||
      stype.includes("DATA") ||
      stype.includes("ELECTRICITY") ||
      stype.includes("CABLE") ||
      desc.includes("bill")
    );
  });

  const totalPayments = allTxns.length;
  const totalVolume = allTxns.reduce((sum: number, t: any) => sum + (Number(t.amount) || 0), 0);
  const successCount = allTxns.filter((t: any) => {
    const s = String(t.status || "").toUpperCase();
    return s === "SUCCESSFUL" || s === "SUCCESS" || s === "COMPLETED";
  }).length;
  const successRate = totalPayments > 0 ? parseFloat(((successCount / totalPayments) * 100).toFixed(1)) : 100;
  const failureRate = totalPayments > 0 ? parseFloat((100 - successRate).toFixed(1)) : 0;

  const revenueByCategory: Record<string, number> = {};
  const revenueByProvider: Record<string, number> = {};
  const providerStatsMap: Record<string, { total: number; success: number; failed: number; totalTimeMs: number }> = {};

  allTxns.forEach((t: any) => {
    const amt = Number(t.amount) || 0;
    const cat = t.service_category || t.service_type || "UNCATEGORIZED";
    const prov = t.provider || "DEFAULT_PROVIDER";
    const s = String(t.status || "").toUpperCase();
    const isSuccess = s === "SUCCESSFUL" || s === "SUCCESS" || s === "COMPLETED";

    revenueByCategory[cat] = (revenueByCategory[cat] || 0) + amt;
    revenueByProvider[prov] = (revenueByProvider[prov] || 0) + amt;

    if (!providerStatsMap[prov]) {
      providerStatsMap[prov] = { total: 0, success: 0, failed: 0, totalTimeMs: 0 };
    }
    providerStatsMap[prov].total += 1;
    if (isSuccess) providerStatsMap[prov].success += 1;
    else providerStatsMap[prov].failed += 1;
    providerStatsMap[prov].totalTimeMs += 1200;
  });

  const providerPerformance = Object.keys(providerStatsMap).map((prov) => {
    const p = providerStatsMap[prov];
    return {
      provider: prov,
      total: p.total,
      success: p.success,
      failed: p.failed,
      avgTime: Math.round(p.totalTimeMs / (p.total || 1)),
    };
  });

  const stats = {
    totalPayments,
    totalVolume,
    successRate,
    failureRate,
    avgProcessingTimeMs: 1200,
    revenueByCategory,
    revenueByProvider,
    providerPerformance,
  };

  res.json({ success: true, stats });
});



export default router;
