import express from "express";
import crypto from "crypto";
import { requireAdmin } from "../middleware/auth";
import { safeTimingCompare, secureRandomId, validateExternalUrlSafe } from "../services/securityUtils";
import { DEFAULT_PROVIDERS } from "../../src/services/apiProviderManager";
import { APIProviderManager } from "../../src/services/apiProviderManager";
import { ProviderExecutor, verifyWebhookSignature } from "../../src/services/providerExecutor";
import { AutomaticWalletFundingEngine } from "../../src/services/automaticWalletFundingEngine";
import * as usersStore from "../../src/services/usersStore";
import * as notificationsStore from "../../src/services/notificationsStore";
import {
  UserRepository,
  VirtualAccountRepository,
  AtomicWalletOperations,
  WebhookRepository,
  TransactionRepository,
  PaymentRepository,
  ReconciliationRepository,
  UnmatchedPaymentRepository,
  ProviderRepository,
  SettingsRepository,
  WebhookConfigRepository,
  AuditLogRepository,
} from "../turso/repositories/index";

const router = express.Router();
const app = router;

/**
 * Resolves active payment/webhook provider configuration strictly from Turso & environment variables.
 * Never depends on ephemeral db.json.
 */
async function resolvePortalProviderFromTurso(preferredProviderName?: string): Promise<any> {
  const hint = String(preferredProviderName || "aspfiy").toLowerCase().trim();

  // 1. Check Turso `providers` table
  try {
    const provRows = await ProviderRepository.listAll();
    const matchedRow = (provRows || []).find((p: any) => {
      const name = String(p.name || "").toLowerCase();
      const pid = String(p.provider_id || p.id || "").toLowerCase();
      return name.includes(hint) || pid.includes(hint);
    });
    if (matchedRow) {
      let parsedCfg: any = {};
      try {
        parsedCfg = typeof matchedRow.config === "string" ? JSON.parse(matchedRow.config) : (matchedRow.config || {});
      } catch {}
      return {
        ...parsedCfg,
        id: matchedRow.provider_id || matchedRow.id,
        name: matchedRow.name,
        baseUrl: matchedRow.base_url || parsedCfg.baseUrl,
        secretKey: process.env.ASPFIY_SECRET_KEY || parsedCfg.secretKey || parsedCfg.apiKey || "",
        webhookSigningSecret:
          process.env.ASPFIY_SECRET_KEY ||
          parsedCfg.webhookSigningSecret ||
          parsedCfg.webhookSecret ||
          parsedCfg.secretKey ||
          parsedCfg.apiKey ||
          "",
        webhookSignatureMethod:
          parsedCfg.webhookSignatureMethod || (hint.includes("aspfiy") ? "MD5_OF_SECRET" : "HMAC-SHA256"),
        webhookSignatureHeaderName:
          parsedCfg.webhookSignatureHeaderName || (hint.includes("aspfiy") ? "x-wiaxy-signature" : "x-signature"),
      };
    }
  } catch {}

  // 2. Check Turso `application_settings` (`api_providers` / `apiProviders`)
  try {
    for (const key of ["api_providers", "apiProviders"]) {
      const settingRow = await SettingsRepository.get(key);
      if (settingRow?.value) {
        const list = typeof settingRow.value === "string" ? JSON.parse(settingRow.value) : settingRow.value;
        if (Array.isArray(list)) {
          const found =
            list.find((p: any) => String(p?.name || p?.id || "").toLowerCase().includes(hint)) ||
            list.find((p: any) => String(p?.category || p?.type || "").toLowerCase().includes("payment") && (p?.isActive || p?.status === "Active"));
          if (found) {
            return {
              ...found,
              secretKey: process.env.ASPFIY_SECRET_KEY || found.secretKey || found.apiKey || "",
              webhookSigningSecret:
                process.env.ASPFIY_SECRET_KEY ||
                found.webhookSigningSecret ||
                found.webhookSecret ||
                found.secretKey ||
                found.apiKey ||
                "",
            };
          }
        }
      }
    }
  } catch {}

  // 3. Fallback to process.env.ASPFIY_SECRET_KEY or DEFAULT_PROVIDERS
  if (process.env.ASPFIY_SECRET_KEY) {
    return {
      id: "prov_aspfiy",
      name: "Aspfiy Payment Portal",
      secretKey: String(process.env.ASPFIY_SECRET_KEY).trim(),
      webhookSigningSecret: String(process.env.ASPFIY_SECRET_KEY).trim(),
      webhookSignatureMethod: "MD5_OF_SECRET",
      webhookSignatureHeaderName: "x-wiaxy-signature",
      isActive: true,
    };
  }

  return (
    DEFAULT_PROVIDERS.find((p: any) => p.id === "prov_aspfiy" || String(p.name || "").toLowerCase().includes("aspfiy")) ||
    null
  );
}

async function verifyPortalWebhookSignature(req: express.Request): Promise<{ isValid: boolean; reason?: string; providerName?: string }> {
  const provider = await resolvePortalProviderFromTurso("aspfiy");
  const rawBodyStr =
    typeof (req as any).rawBody === "string"
      ? (req as any).rawBody
      : typeof req.body === "string"
        ? req.body
        : JSON.stringify(req.body || {});
  const res = verifyWebhookSignature(provider, rawBodyStr, req.headers as any);
  return { ...res, providerName: provider?.name || "Aspfiy Payment Portal" };
}

/**
 * Extracts normalized Aspfiy / bank-transfer webhook fields across nested/camel/snake schemas.
 */
function extractWebhookFields(body: any, rawBodyStr: string) {
  const eventData = body?.data || body?.eventData || body?.payload || body || {};
  const accountObj = eventData.account || eventData.virtual_account || eventData.virtualAccount || body?.account || {};
  const customerObj = eventData.customer || body?.customer || {};

  const eventName = String(
    body?.event || body?.type || body?.action || eventData.event || eventData.type || ""
  )
    .toLowerCase()
    .trim();

  const amountCandidates = [
    eventData.amount,
    eventData.amountPaid,
    eventData.amount_paid,
    eventData.settledAmount,
    eventData.settled_amount,
    eventData.orderAmount,
    eventData.order_amount,
    eventData.total_amount,
    eventData.totalAmount,
    body?.amount,
    body?.amountPaid,
    body?.amount_paid,
    body?.settledAmount,
    body?.orderAmount,
  ];
  let parsedAmount = 0;
  for (const c of amountCandidates) {
    const n = typeof c === "number" ? c : parseFloat(String(c ?? "").replace(/,/g, ""));
    if (!isNaN(n) && isFinite(n) && n > 0) {
      parsedAmount = n;
      break;
    }
  }

  const rawAccountNum = String(
    accountObj.account_number ||
      accountObj.accountNumber ||
      eventData.account_number ||
      eventData.accountNumber ||
      eventData.virtual_account_number ||
      eventData.virtualAccountNumber ||
      eventData.destinationAccountNumber ||
      eventData.destination_account_number ||
      eventData.nuban ||
      body?.accountNumber ||
      body?.account_number ||
      body?.virtual_account_number ||
      body?.destinationAccountNumber ||
      ""
  ).replace(/\D/g, "");

  const reservationRef = String(
    accountObj.reference ||
      eventData.customer_reference ||
      eventData.customerReference ||
      eventData.userReference ||
      eventData.merchant_reference ||
      eventData.merchantReference ||
      body?.userReference ||
      ""
  ).trim();

  const rawTxRef = String(
    eventData.reference ||
      body?.reference ||
      eventData.paymentReference ||
      body?.paymentReference ||
      eventData.tx_ref ||
      body?.tx_ref ||
      eventData.aspfiy_ref ||
      body?.aspfiy_ref ||
      eventData.processorReference ||
      eventData.providerReference ||
      eventData.session_id ||
      eventData.sessionId ||
      eventData.transaction_id ||
      eventData.transactionId ||
      eventData.transactionReference ||
      eventData.orderNo ||
      eventData.flwRef ||
      body?.session_id ||
      body?.transactionId ||
      ""
  ).trim();

  // If primary ref is an SL-<uid> reservation ref, prioritize real processor tx ID first, then composite deterministic ref
  const secondaryProcessorRef = String(
    eventData.processorReference ||
      eventData.providerReference ||
      eventData.session_id ||
      eventData.sessionId ||
      eventData.transaction_id ||
      eventData.transactionId ||
      eventData.aspfiy_ref ||
      body?.aspfiy_ref ||
      eventData.transactionReference ||
      eventData.orderNo ||
      ""
  ).trim();

  let uniqueTxRef = rawTxRef && !rawTxRef.startsWith("SL-") ? rawTxRef : secondaryProcessorRef;
  if (!uniqueTxRef && parsedAmount > 0 && rawAccountNum) {
    const timeKey = String(eventData.paid_at || eventData.paidAt || eventData.createdAt || eventData.timestamp || "");
    const stableSeed = timeKey ? `${rawAccountNum}_${parsedAmount}_${timeKey}` : rawBodyStr;
    const digest = crypto.createHash("sha256").update(stableSeed).digest("hex").slice(0, 14).toUpperCase();
    uniqueTxRef = `ASP_${digest}`;
  }

  const customerEmail = String(
    customerObj.email ||
      eventData.customer_email ||
      eventData.customerEmail ||
      eventData.email ||
      body?.customerEmail ||
      body?.email ||
      ""
  )
    .toLowerCase()
    .trim();

  const customerPhone = String(
    customerObj.phone ||
      customerObj.phoneNumber ||
      eventData.phone ||
      eventData.phoneNumber ||
      ""
  ).trim();

  const payStatus = String(
    eventData.status || body?.status || eventData.paymentStatus || body?.paymentStatus || eventName || "SUCCESS"
  ).toUpperCase();

  return {
    eventData,
    accountObj,
    customerObj,
    eventName,
    parsedAmount,
    rawAccountNum,
    reservationRef: reservationRef || (rawTxRef.startsWith("SL-") ? rawTxRef : ""),
    rawTxRef: rawTxRef || uniqueTxRef,
    uniqueTxRef,
    customerEmail,
    customerPhone,
    payStatus,
  };
}

/**
 * Resolves a Turso user using 5-level matching (Virtual Account, SL-Reference, UID, Email, Phone).
 */
async function resolveUserFromTurso(fields: ReturnType<typeof extractWebhookFields>): Promise<{ user: any; matchedBy: string; accountNumber: string } | null> {
  const { rawAccountNum, reservationRef, rawTxRef, customerEmail, customerPhone } = fields;

  // 1. Virtual Account exact/padded/tail-10 lookup in Turso user_virtual_accounts
  if (rawAccountNum && rawAccountNum.length >= 8) {
    const cleanPadded = rawAccountNum.length === 9 ? `0${rawAccountNum}` : rawAccountNum;
    const va =
      (await VirtualAccountRepository.findByAccountNumber(cleanPadded)) ||
      (await VirtualAccountRepository.findByAccountNumber(rawAccountNum));
    if (va && va.user_id) {
      const user = await UserRepository.findByUid(va.user_id);
      if (user) {
        return { user, matchedBy: "TURSO_VIRTUAL_ACCOUNT", accountNumber: va.account_number || cleanPadded };
      }
    }
  }

  // 2. Virtual Account reservation reference lookup (`SL-<uid>` or reference)
  for (const refCandidate of [reservationRef, rawTxRef].filter(Boolean)) {
    const vaByRef = await VirtualAccountRepository.findByReference(refCandidate).catch(() => null);
    if (vaByRef && vaByRef.user_id) {
      const user = await UserRepository.findByUid(vaByRef.user_id);
      if (user) {
        return { user, matchedBy: "TURSO_VA_REFERENCE", accountNumber: vaByRef.account_number || rawAccountNum };
      }
    }

    if (refCandidate.startsWith("SL-")) {
      const extractedUid = refCandidate.slice(3).trim();
      if (extractedUid) {
        const user = await UserRepository.findByUid(extractedUid);
        if (user) {
          return { user, matchedBy: "SL_PREFIX_UID", accountNumber: rawAccountNum };
        }
      }
    }
  }

  // 3. Direct User Email match in Turso users
  if (customerEmail && customerEmail.includes("@")) {
    const user = await UserRepository.findByEmail(customerEmail);
    if (user) {
      return { user, matchedBy: "TURSO_CUSTOMER_EMAIL", accountNumber: rawAccountNum };
    }
  }

  // 4. Direct User Phone match in Turso users
  if (customerPhone && customerPhone.length >= 10) {
    const userByPhone = await usersStore.getUserByPhone(customerPhone).catch(() => null);
    if (userByPhone && (userByPhone.uid || userByPhone.id)) {
      const user = await UserRepository.findByUid(userByPhone.uid || userByPhone.id!);
      if (user) {
        return { user, matchedBy: "TURSO_CUSTOMER_PHONE", accountNumber: rawAccountNum };
      }
    }
  }

  return null;
}

async function recordUnmatchedToTurso(params: {
  provider: string;
  reason: string;
  payload: any;
  reference: string;
  providerTxId?: string;
  amount: number;
  accountNumber?: string;
  sessionId?: string;
  userEmail?: string;
  isUnauthenticated?: boolean;
}) {
  const recId = secureRandomId(params.isUnauthenticated ? "rec_unauth_" : "rec_unm_", 6);
  const now = new Date().toISOString();
  const payloadStr = JSON.stringify(params.payload || {});

  const verificationResult = {
    verified: !params.isUnauthenticated,
    matched: false,
    providerName: params.provider,
    comparisonDetails: {
      amountMatch: !params.isUnauthenticated && params.amount > 0,
      referenceMatch: false,
      accountMatch: false,
      providerTxIdMatch: Boolean(params.providerTxId),
      statusMatch: !params.isUnauthenticated,
      verifiedAmount: Number(params.amount || 0),
      verifiedReference: params.reference,
    },
    message: params.isUnauthenticated
      ? `Suspicious/Unauthenticated Webhook attempt rejected: ${params.reason}`
      : `Unmatched webhook deposit stored in Turso: ${params.reason}`,
    failureReason: params.reason,
  };

  await ReconciliationRepository.upsert({
    id: recId,
    reconciliation_id: recId,
    payment_reference: params.reference,
    provider_transaction_id: params.providerTxId || params.reference,
    provider: params.provider,
    amount: Number(params.amount || 0),
    account_number: params.accountNumber || "N/A",
    status: "UNMATCHED",
    verification_result: JSON.stringify(verificationResult),
    raw_payload: payloadStr,
  }).catch((err) => console.warn("[Webhook Turso] ReconciliationRepository.upsert warn:", err?.message));

  await UnmatchedPaymentRepository.upsert({
    id: recId,
    provider_reference: params.providerTxId || params.reference,
    payment_reference: params.reference,
    provider: params.provider,
    amount: Number(params.amount || 0),
    account_number: params.accountNumber || "N/A",
    session_id: params.sessionId,
    user_email: params.userEmail || (params.isUnauthenticated ? "suspicious@smartlink.ng" : undefined),
    status: params.isUnauthenticated ? "REJECTED_UNAUTHENTICATED" : "UNMATCHED",
    failure_reason: params.reason,
    raw_payload: payloadStr,
    resolved: 0,
  }).catch((err) => console.warn("[Webhook Turso] UnmatchedPaymentRepository.upsert warn:", err?.message));

  await AuditLogRepository.recordLog({
    id: `aud_${recId}`,
    admin_uid: params.isUnauthenticated ? "SYSTEM_SECURITY" : "WEBHOOK_ENGINE",
    admin_email: params.isUnauthenticated ? "security@smartlink.ng" : "webhooks@smartlink.ng",
    action: params.isUnauthenticated ? "SUSPICIOUS_WEBHOOK_BLOCKED" : "UNMATCHED_PAYMENT_LOGGED",
    resource_type: "WEBHOOK_RECONCILIATION",
    resource_id: params.reference,
    status: params.isUnauthenticated ? "FAILURE" : "WARNING",
    details: `${params.reason} [Provider: ${params.provider}, Ref: ${params.reference}, Account: ${params.accountNumber || "N/A"}, Amount: ₦${Number(params.amount || 0).toLocaleString()}, Time: ${now}]`,
  }).catch(() => {});

  return recId;
}

function mapReconciliationRow(r: any) {
  let verificationResult = r.verification_result;
  if (typeof verificationResult === "string") {
    try {
      verificationResult = JSON.parse(verificationResult);
    } catch {}
  }
  let rawPayload = r.raw_payload;
  if (typeof rawPayload === "string") {
    try {
      rawPayload = JSON.parse(rawPayload);
    } catch {}
  }
  return {
    id: r.id,
    reconciliationId: r.reconciliation_id || r.id,
    paymentReference: r.payment_reference || r.provider_reference || r.id,
    providerTransactionId: r.provider_transaction_id || r.provider_reference || r.payment_reference || r.id,
    provider: r.provider || "Aspfiy Payment Portal",
    amount: Number(r.amount || 0),
    accountNumber: r.account_number || "N/A",
    status: r.status || "UNMATCHED",
    userId: r.user_id || null,
    userEmail: r.user_email || verificationResult?.userEmail || null,
    walletId: r.wallet_id || null,
    resolved: Boolean(r.resolved),
    failureReason: r.failure_reason || verificationResult?.failureReason || null,
    verificationResult,
    rawPayload,
    createdAt: r.created_at,
    updatedAt: r.updated_at || r.created_at,
  };
}

function mapWebhookConfigRow(w: any) {
  return {
    id: w.id,
    name: w.name,
    provider: w.provider,
    eventType: w.event_type || "*",
    url: w.url,
    secretToken: w.secret_token || "",
    signatureHeader: w.signature_header || "X-Webhook-Signature",
    httpMethod: w.http_method || "POST",
    retryCount: Number(w.retry_count ?? 3),
    retryInterval: Number(w.retry_interval ?? 60),
    status: w.status || "Enabled",
    notes: w.notes || "",
    lastTestedAt: w.last_tested_at || null,
    lastResult: w.last_result || null,
    lastStatusCode: w.last_status_code ?? null,
    createdAt: w.created_at,
    updatedAt: w.updated_at,
  };
}

function mapWebhookDeliveryRow(l: any) {
  return {
    id: l.id,
    webhookId: l.webhook_id,
    webhookName: l.webhook_name,
    provider: l.provider,
    eventType: l.event_type,
    url: l.url,
    resultStatus: l.result_status,
    statusCode: l.status_code,
    responseTimeMs: l.response_time_ms,
    responseBody: l.response_body,
    testedBy: l.tested_by,
    timestamp: l.created_at,
  };
}

const WEBHOOK_ENDPOINTS = [
  "/webhook",
  "/webhook/",
  "/webhooks",
  "/webhooks/",
  "/api/webhooks",
  "/api/webhooks/",
  "/api/webhook",
  "/api/webhook/",
  "/api/webhooks/aspfiy",
  "/api/webhooks/aspfiy/",
  "/api/aspfiy/webhook",
  "/api/aspfiy/webhook/",
  "/api/webhooks/incoming",
  "/api/webhooks/payment",
  "/api/webhooks/portal",
  "/api/webhooks/reconcile",
  "/api/webhooks/reconcile/",
  "/api/wallet/funding/webhook",
  "/api/wallet/webhook",
  "/api/v1/webhooks",
  "/api/v1/webhook",
];

// Webhook Connectivity Health & Status Ping
app.get(WEBHOOK_ENDPOINTS, (_req, res) => {
  res.status(200).json({
    status: "SUCCESS",
    success: true,
    message: "SmartLink Turso-Native Webhook Portal is active, healthy, and listening for payment events.",
    timestamp: new Date().toISOString(),
  });
});

// Canonical ASPFIY & Payment Portal Webhook Handler (100% Turso-Only)
app.post(WEBHOOK_ENDPOINTS, async (req, res) => {
  let body = req.body || {};
  if (typeof body === "string") {
    try {
      body = JSON.parse(body);
    } catch {
      body = {};
    }
  } else if (Buffer.isBuffer(body)) {
    try {
      body = JSON.parse(body.toString("utf8"));
    } catch {
      body = {};
    }
  }
  if ((!body || Object.keys(body).length === 0) && req.query && Object.keys(req.query).length > 0) {
    body = { ...req.query };
  }

  const rawBodyStr =
    typeof (req as any).rawBody === "string"
      ? (req as any).rawBody
      : typeof req.body === "string"
        ? req.body
        : JSON.stringify(body || {});

  const fields = extractWebhookFields(body, rawBodyStr);

  console.log(`[Webhook Turso] Incoming on ${req.originalUrl || req.url}:`, {
    event: fields.eventName || body?.event || body?.type,
    ref: fields.uniqueTxRef,
    amount: fields.parsedAmount,
    account: fields.rawAccountNum,
  });

  // 1. Ping / Test / Handshake check (only when zero transfer amount & zero virtual account or explicit test flag with zero amount)
  const isTestOrPing =
    fields.parsedAmount <= 0 &&
    (body.test === true ||
      body.is_test === true ||
      body.ping === true ||
      fields.eventName === "test" ||
      fields.eventName === "ping" ||
      fields.eventName === "pong" ||
      fields.eventName === "handshake" ||
      fields.eventName === "test_notification" ||
      fields.eventName === "webhook_test" ||
      fields.eventName === "verification" ||
      Object.keys(body).length === 0 ||
      fields.rawTxRef.toLowerCase().startsWith("test"));

  if (isTestOrPing) {
    return res.status(200).json({
      status: "SUCCESS",
      success: true,
      responseCode: "0",
      responseMessage: "Aspfiy webhook endpoint is active, verified, and listening for payment events.",
      message: "Aspfiy webhook endpoint is active, verified, and listening for payment events.",
      provider: "ASPFIY",
      endpoint: req.originalUrl || req.url,
      timestamp: new Date().toISOString(),
    });
  }

  // 2. Fail-Closed Signature Verification using Turso/env provider secret
  const sigResult = await verifyPortalWebhookSignature(req);
  const webhookEventId = secureRandomId("whk_", 8);
  const deterministicDigest = crypto
    .createHash("sha256")
    .update(fields.uniqueTxRef || rawBodyStr)
    .digest("hex")
    .slice(0, 24);
  const canonicalEventId = `whk_aspfiy_${deterministicDigest}`;
  const sigHeaderValue =
    (req.headers["x-wiaxy-signature"] as string) ||
    (req.headers["x-aspfiy-signature"] as string) ||
    (req.headers["x-paystack-signature"] as string) ||
    (req.headers["verif-hash"] as string) ||
    (req.headers["x-signature"] as string) ||
    null;

  if (!sigResult.isValid) {
    console.warn(`[Webhook Turso] REJECTED unauthorized webhook on ${req.originalUrl || req.url}: ${sigResult.reason}`);
    const unauthRef = fields.uniqueTxRef || fields.rawTxRef || `UNAUTH_${Date.now()}`;
    await recordUnmatchedToTurso({
      provider: sigResult.providerName || "ASPFIY",
      reason: sigResult.reason || "Invalid or missing webhook signature",
      payload: body,
      reference: unauthRef,
      amount: fields.parsedAmount,
      accountNumber: fields.rawAccountNum || "N/A",
      isUnauthenticated: true,
    });
    await WebhookRepository.recordEvent({
      id: webhookEventId,
      event_id: `rej_${webhookEventId}`,
      provider: "ASPFIY",
      event_type: fields.eventName || "unknown",
      reference: unauthRef,
      signature: sigHeaderValue,
      signature_valid: 0,
      status: "FAILED",
      payload: body,
      ip_address: req.ip || null,
      processed_at: null,
      processing_error: sigResult.reason || "Invalid webhook signature",
    }).catch(() => {});

    return res.status(401).json({
      status: "FAILED",
      success: false,
      error: sigResult.reason || "Invalid webhook signature.",
    });
  }

  // 3. Deterministic Turso Idempotency Guard before any processing
  if (fields.uniqueTxRef) {
    const existingProcessedWhk = await WebhookRepository.findProcessedByReference(fields.uniqueTxRef).catch(() => null);
    const existingTx = await TransactionRepository.findByReference(fields.uniqueTxRef).catch(() => null);
    if (existingProcessedWhk || existingTx) {
      return res.status(200).json({
        status: "SUCCESS",
        success: true,
        isDuplicate: true,
        responseCode: "0",
        responseMessage: "Payment reference already processed.",
        reference: fields.uniqueTxRef,
      });
    }
  }

  const existingEvent = await WebhookRepository.findByEventId(canonicalEventId).catch(() => null);
  if (existingEvent && existingEvent.status === "PROCESSED") {
    return res.status(200).json({
      status: "SUCCESS",
      success: true,
      isDuplicate: true,
      responseCode: "0",
      responseMessage: "Webhook event already processed.",
      reference: fields.uniqueTxRef || existingEvent.reference,
    });
  }

  // Stage verified event in Turso `webhook_events` immediately
  await WebhookRepository.recordEvent({
    id: webhookEventId,
    event_id: canonicalEventId,
    provider: "ASPFIY",
    event_type: fields.eventName || "charge.success",
    reference: fields.uniqueTxRef || fields.rawTxRef || null,
    signature: sigHeaderValue,
    signature_valid: 1,
    status: "PENDING",
    payload: body,
    ip_address: req.ip || null,
    processed_at: null,
    processing_error: null,
  }).catch((err) => console.warn("[Webhook Turso] recordEvent warn:", err?.message));

  // 4. Reject failed / reversed / chargeback / zero-amount events safely
  const isRejectedOrReversedStatus = ["FAIL", "REVERS", "REFUND", "CANCEL", "DISPUTE", "CHARGEBACK", "EXPIRE"].some(
    (kw) => fields.payStatus.includes(kw)
  );
  if (isRejectedOrReversedStatus) {
    await WebhookRepository.updateStatus(canonicalEventId, "IGNORED", `Non-credit payment status: ${fields.payStatus}`).catch(() => {});
    return res.status(200).json({
      status: "IGNORED",
      success: true,
      responseCode: "0",
      responseMessage: `Ignored non-success webhook status '${fields.payStatus}'.`,
    });
  }

  if (!fields.parsedAmount || fields.parsedAmount <= 0 || !fields.uniqueTxRef) {
    const recId = await recordUnmatchedToTurso({
      provider: sigResult.providerName || "Aspfiy Payment Portal",
      reason: !fields.uniqueTxRef ? "Missing transaction reference" : "Invalid or zero transfer amount",
      payload: body,
      reference: fields.uniqueTxRef || `NO_REF_${Date.now()}`,
      amount: fields.parsedAmount,
      accountNumber: fields.rawAccountNum || "N/A",
    });
    await WebhookRepository.updateStatus(canonicalEventId, "FAILED", "Missing amount or reference").catch(() => {});
    return res.status(200).json({
      status: "SUCCESS",
      success: true,
      responseCode: "0",
      code: "UNMATCHED_PAYMENT_LOGGED",
      unmatchedPaymentId: recId,
      responseMessage: "Webhook recorded in Turso for manual reconciliation.",
    });
  }

  // 5. Primary Direct Turso User Resolution + ACID Credit
  try {
    const matched = await resolveUserFromTurso(fields);
    if (matched && matched.user) {
      const targetUid = String(matched.user.uid || matched.user.id);
      const userEmail = String(matched.user.email || fields.customerEmail || "");

      const creditRes = await AtomicWalletOperations.creditWalletAtomic({
        userId: targetUid,
        amount: fields.parsedAmount,
        reference: fields.uniqueTxRef,
        idempotencyKey: fields.uniqueTxRef,
        serviceName: "Automated Virtual Account Top-Up",
        serviceCategory: "WALLET",
        serviceType: "WALLET_FUNDING",
        provider: "Aspfiy Payment Portal",
        providerReference: fields.rawTxRef || fields.uniqueTxRef,
        description: `Bank transfer deposit of ₦${fields.parsedAmount.toLocaleString()} credited automatically via Turso (${matched.matchedBy})`,
        fee: 0,
        recipientDetails: userEmail,
        rawPayload: JSON.stringify(body),
        metadata: {
          accountNumber: matched.accountNumber || fields.rawAccountNum,
          reference: fields.uniqueTxRef,
          matchedBy: matched.matchedBy,
          webhookEventId: canonicalEventId,
        },
      });

      const now = new Date().toISOString();

      await PaymentRepository.create({
        id: `pay_${crypto.randomBytes(6).toString("hex")}`,
        payment_reference: fields.uniqueTxRef,
        provider_reference: fields.rawTxRef || fields.uniqueTxRef,
        provider: "Aspfiy Payment Portal",
        user_id: targetUid,
        wallet_id: creditRes.walletId,
        amount: fields.parsedAmount,
        fee: 0,
        currency: "NGN",
        account_number: matched.accountNumber || fields.rawAccountNum || null,
        bank_name: fields.accountObj.bank_name || fields.accountObj.bankName || "PalmPay",
        channel: "VIRTUAL_ACCOUNT",
        status: "VERIFIED",
        raw_webhook_payload: JSON.stringify(body),
        verified_at: now,
      }).catch(() => {});

      await ReconciliationRepository.upsert({
        id: `rec_${crypto.randomBytes(6).toString("hex")}`,
        reconciliation_id: `rec_${fields.uniqueTxRef}`,
        payment_reference: fields.uniqueTxRef,
        provider_transaction_id: fields.rawTxRef || fields.uniqueTxRef,
        provider: "Aspfiy Payment Portal",
        amount: fields.parsedAmount,
        account_number: matched.accountNumber || fields.rawAccountNum || undefined,
        status: "VERIFIED",
        user_id: targetUid,
        wallet_id: creditRes.walletId,
        verification_result: JSON.stringify({
          verified: true,
          matched: true,
          matchedBy: matched.matchedBy,
          userEmail,
          verifiedAmount: fields.parsedAmount,
        }),
        raw_payload: JSON.stringify(body),
      }).catch(() => {});

      await UnmatchedPaymentRepository.markResolved(
        fields.uniqueTxRef,
        "SYSTEM_WEBHOOK",
        `Automatically credited via webhook (${matched.matchedBy})`,
        targetUid
      ).catch(() => {});

      await WebhookRepository.updateStatus(canonicalEventId, "PROCESSED").catch(() => {});

      await AuditLogRepository.recordLog({
        id: `aud_${creditRes.txId}`,
        user_id: targetUid,
        action: "WEBHOOK_WALLET_CREDIT",
        resource_type: "WALLET_CREDIT",
        resource_id: creditRes.txId,
        status: "SUCCESS",
        details: `Credited ₦${fields.parsedAmount.toLocaleString()} to ${userEmail} via Aspfiy webhook (${matched.matchedBy}). Ref: ${fields.uniqueTxRef}. New Balance: ₦${creditRes.newBalance.toLocaleString()}`,
      }).catch(() => {});

      await notificationsStore.createNotification({
        userId: targetUid,
        userEmail,
        title: "Wallet Credited Successfully",
        message: `Your bank transfer deposit of ₦${fields.parsedAmount.toLocaleString()} has been verified and credited to your wallet balance.`,
        type: "WALLET_FUNDING",
        reference: fields.uniqueTxRef,
        read: false,
      }).catch(() => {});

      console.log(`[Webhook Turso] CREDITED ₦${fields.parsedAmount} to ${userEmail} (${targetUid}). New balance: ₦${creditRes.newBalance}`);

      return res.status(200).json({
        status: "SUCCESS",
        success: true,
        responseCode: "0",
        responseMessage: `Payment of ₦${fields.parsedAmount.toLocaleString()} successfully credited directly to Turso wallet.`,
        walletBalance: creditRes.newBalance,
        userId: targetUid,
        reference: fields.uniqueTxRef,
      });
    }
  } catch (creditErr: any) {
    const errMsg = String(creditErr?.message || "");
    if (creditErr?.code === "DUPLICATE_TRANSACTION" || errMsg.toLowerCase().includes("duplicate") || errMsg.toLowerCase().includes("unique constraint")) {
      await WebhookRepository.updateStatus(canonicalEventId, "DUPLICATE").catch(() => {});
      return res.status(200).json({
        status: "SUCCESS",
        success: true,
        isDuplicate: true,
        responseCode: "0",
        responseMessage: "Payment already processed.",
        reference: fields.uniqueTxRef,
      });
    }
    console.warn(`[Webhook Turso] Direct match/credit note:`, errMsg);
  }

  // 6. Fallback through Turso-backed AutomaticWalletFundingEngine (still fail-closed, Turso-only)
  const fallbackResult = await AutomaticWalletFundingEngine.processIncomingPaymentNotification(null, {
    payload: body,
    headers: req.headers,
    providerOverride: "Aspfiy Payment Portal",
  });

  if (fallbackResult.success) {
    await WebhookRepository.updateStatus(canonicalEventId, "PROCESSED").catch(() => {});
    return res.status(200).json({
      status: "SUCCESS",
      success: true,
      responseCode: "0",
      responseMessage: fallbackResult.message || "Payment successfully verified and credited to Turso wallet.",
      data: fallbackResult,
      ...fallbackResult,
    });
  }

  // Ensure unmatched transfer is saved in Turso unmatched_payments + reconciliations
  await WebhookRepository.updateStatus(canonicalEventId, "FAILED", fallbackResult.message || "Unmatched virtual account or user").catch(() => {});

  return res.status(200).json({
    status: "SUCCESS",
    success: true,
    responseCode: "0",
    responseMessage: fallbackResult.message || "Webhook received and persisted in Turso for reconciliation.",
    code: fallbackResult.code || "UNMATCHED_PAYMENT_LOGGED",
    unmatchedPaymentId: fallbackResult.unmatchedPaymentId,
    data: fallbackResult,
  });
});

// Admin Unmatched Payments Review Endpoint (100% Turso)
app.get("/api/admin/unmatched-payments", requireAdmin, async (_req, res) => {
  const rows = await UnmatchedPaymentRepository.listUnresolved(200).catch(() => []);
  const unmatchedPayments = (rows || []).map(mapReconciliationRow);
  res.json({ success: true, unmatchedPayments });
});

// Admin All Reconciliations Endpoint for Super Admin Review (100% Turso)
app.get("/api/admin/reconciliations", requireAdmin, async (req, res) => {
  const statusFilter = req.query.status as string | undefined;
  const providerFilter = req.query.provider as string | undefined;
  const search = String(req.query.search || "").toLowerCase().trim();

  const rows = await ReconciliationRepository.listFiltered({
    status: statusFilter,
    provider: providerFilter,
    limit: 300,
  }).catch(() => []);

  let records = (rows || []).map(mapReconciliationRow);
  if (search) {
    records = records.filter(
      (r: any) =>
        (r.paymentReference && r.paymentReference.toLowerCase().includes(search)) ||
        (r.providerTransactionId && r.providerTransactionId.toLowerCase().includes(search)) ||
        (r.accountNumber && r.accountNumber.toLowerCase().includes(search)) ||
        (r.userEmail && r.userEmail.toLowerCase().includes(search))
    );
  }

  res.json({ success: true, reconciliations: records });
});

// Admin Manual Reconcile & Credit Endpoint - Guarantees Single Credit in Turso ACID Transaction
app.post("/api/admin/unmatched-payments/reconcile", requireAdmin, async (req, res) => {
  const { recordId, targetUserId, notes } = req.body;
  const adminUser = (req as any).admin;
  const adminUid = (req as any).authenticatedUid;

  if (!recordId || !targetUserId) {
    return res.status(400).json({ success: false, message: "Record ID and Target User ID/Email are required." });
  }

  const cleanRecordId = String(recordId).trim();
  const recRow: any =
    (await ReconciliationRepository.findByReference(cleanRecordId)) ||
    (await UnmatchedPaymentRepository.findByIdOrReference(cleanRecordId));

  if (!recRow) {
    return res.status(404).json({ success: false, message: "Reconciliation record not found in Turso." });
  }

  const paymentRef = String(recRow.payment_reference || recRow.provider_reference || recRow.id);
  const providerTxId = String(recRow.provider_transaction_id || recRow.provider_reference || paymentRef);

  const existingTx =
    (await TransactionRepository.findByReference(paymentRef).catch(() => null)) ||
    (providerTxId ? await TransactionRepository.findByReference(providerTxId).catch(() => null) : null);

  if (String(recRow.status || "").toUpperCase() === "VERIFIED" || recRow.resolved === 1 || existingTx) {
    return res.status(409).json({
      success: false,
      code: "DUPLICATE_PAYMENT",
      message: `Payment '${paymentRef}' has already been reconciled and credited.`,
    });
  }

  const cleanTargetUser = String(targetUserId).trim();
  const targetUser =
    (await UserRepository.findByUid(cleanTargetUser)) ||
    (await UserRepository.findByEmail(cleanTargetUser)) ||
    (await usersStore.getUserById(cleanTargetUser)) ||
    (await usersStore.getUserByEmail(cleanTargetUser));

  if (!targetUser || !(targetUser.uid || targetUser.id)) {
    return res.status(404).json({ success: false, message: `Target user '${targetUserId}' not found.` });
  }

  const canonicalUid = String(targetUser.uid || targetUser.id);
  const amountToCredit = Number(recRow.amount || 0);
  if (isNaN(amountToCredit) || amountToCredit <= 0) {
    return res.status(400).json({ success: false, message: "Invalid amount on reconciliation record." });
  }

  try {
    const creditResult = await AtomicWalletOperations.creditWalletAtomic({
      userId: canonicalUid,
      amount: amountToCredit,
      reference: paymentRef,
      idempotencyKey: `recon_admin_${recRow.id}_${paymentRef}`,
      serviceName: "Admin Manual Reconciliation",
      serviceCategory: "WALLET",
      serviceType: "WALLET_FUNDING",
      provider: recRow.provider || "Aspfiy Payment Portal",
      providerReference: providerTxId,
      description: `Manual admin reconciliation credit (Ref: ${paymentRef}${notes ? ` - ${notes}` : ""})`,
      fee: 0,
      recipientDetails: targetUser.email || undefined,
    });

    const now = new Date().toISOString();
    await PaymentRepository.create({
      id: `pay_${crypto.randomBytes(6).toString("hex")}`,
      payment_reference: paymentRef,
      provider_reference: providerTxId,
      provider: recRow.provider || "Aspfiy Payment Portal",
      user_id: canonicalUid,
      wallet_id: creditResult.walletId,
      amount: amountToCredit,
      fee: 0,
      currency: "NGN",
      account_number: recRow.account_number || null,
      bank_name: "PalmPay",
      channel: "VIRTUAL_ACCOUNT",
      status: "VERIFIED",
      verified_at: now,
    }).catch(() => {});

    const updatedRec = await ReconciliationRepository.upsert({
      id: recRow.id,
      reconciliation_id: recRow.reconciliation_id || recRow.id,
      payment_reference: paymentRef,
      provider_transaction_id: providerTxId,
      provider: recRow.provider || "Aspfiy Payment Portal",
      amount: amountToCredit,
      account_number: recRow.account_number || undefined,
      status: "VERIFIED",
      user_id: canonicalUid,
      wallet_id: creditResult.walletId,
      verification_result: JSON.stringify({
        verified: true,
        matched: true,
        userEmail: targetUser.email,
        reconciledBy: adminUser?.email || adminUid,
        reconciliationNotes: notes || "Manually reconciled by Super Admin",
        reconciledAt: now,
      }),
    });

    await UnmatchedPaymentRepository.markResolved(
      paymentRef,
      adminUser?.email || adminUid || "ADMIN",
      notes || "Manually reconciled by Super Admin",
      canonicalUid
    ).catch(() => {});

    await UnmatchedPaymentRepository.markResolved(
      recRow.id,
      adminUser?.email || adminUid || "ADMIN",
      notes || "Manually reconciled by Super Admin",
      canonicalUid
    ).catch(() => {});

    await notificationsStore.createNotification({
      userId: canonicalUid,
      userEmail: targetUser.email,
      title: "Wallet Deposit Reconciled",
      message: `Your deposit of ₦${amountToCredit.toLocaleString()} (Ref: ${paymentRef}) has been verified and credited to your wallet.`,
      type: "WALLET_FUNDING",
      reference: paymentRef,
      read: false,
    }).catch(() => {});

    await AuditLogRepository.recordLog({
      admin_uid: adminUid,
      admin_email: adminUser?.email || "admin",
      user_id: canonicalUid,
      action: "MANUAL_WALLET_RECONCILIATION",
      resource_type: "WALLET_RECONCILIATION",
      resource_id: paymentRef,
      status: "SUCCESS",
      details: `Reconciled ₦${amountToCredit.toLocaleString()} for payment ${paymentRef} to user ${targetUser.email}`,
    });

    return res.json({
      success: true,
      message: `Successfully reconciled and credited ₦${amountToCredit.toLocaleString()} to ${targetUser.email}`,
      newBalance: creditResult.newBalance,
      record: mapReconciliationRow(updatedRec || recRow),
    });
  } catch (err: any) {
    return res.status(err?.code === "DUPLICATE_TRANSACTION" ? 409 : 500).json({
      success: false,
      message: `Failed to credit wallet: ${err.message}`,
    });
  }
});

// Standalone Payment Verification & Reconciliation Trigger Endpoint (Admin or Internal Secret Only)
app.post(
  ["/api/reconciliation/verify", "/api/reconciliation/verify/"],
  async (req, res, next) => {
    const internalHeader = String(req.headers["x-internal-secret"] || "");
    const envInternalSecret = String(process.env.INTERNAL_API_SECRET || "");
    if (envInternalSecret && internalHeader && safeTimingCompare(internalHeader, envInternalSecret)) {
      return next();
    }
    return requireAdmin(req, res, next);
  },
  async (req, res) => {
    const { PaymentVerificationReconciliationEngine } = await import("../../src/services/paymentVerificationReconciliationEngine");
    const payload = req.body?.payload || req.body || {};
    const result = await PaymentVerificationReconciliationEngine.verifyAndReconcilePayment(null, {
      payload,
      headers: req.headers,
      providerOverride: req.body?.providerOverride,
      expectedAccount: req.body?.expectedAccount,
      expectedAmount: req.body?.expectedAmount,
      expectedReference: req.body?.expectedReference,
    });
    res.status(result.success ? 200 : 400).json({
      status: result.success ? "SUCCESS" : "FAILED",
      ...result,
    });
  }
);

// ==========================================
// DYNAMIC WEBHOOK MANAGER API ENDPOINTS (100% Turso)
// ==========================================

app.get("/api/admin/webhooks", requireAdmin, async (_req, res) => {
  const [whRows, logRows] = await Promise.all([
    WebhookConfigRepository.listAll().catch(() => []),
    WebhookConfigRepository.listDeliveryLogs(undefined, 200).catch(() => []),
  ]);
  res.json({
    success: true,
    webhooks: whRows.map(mapWebhookConfigRow),
    webhookLogs: logRows.map(mapWebhookDeliveryRow),
  });
});

app.post("/api/admin/webhooks", requireAdmin, async (req, res) => {
  const { name, provider, eventType, url, secretToken, signatureHeader, httpMethod, retryCount, retryInterval, status, notes } = req.body;
  const adminUser = (req as any).admin;
  const adminUid = (req as any).authenticatedUid;

  if (adminUser.role !== "SUPER_ADMIN" && adminUser.role !== "ADMIN") {
    return res.status(403).json({ success: false, message: "Unauthorized: Only Super Admin can manage webhooks." });
  }

  if (!name || !name.trim() || !eventType || !eventType.trim() || !url || !url.trim()) {
    return res.status(400).json({ success: false, message: "Webhook Name, Event Type, and Webhook URL are required." });
  }

  const urlSafety = await validateExternalUrlSafe(url.trim(), { allowHttp: true });
  if (!urlSafety.safe) {
    return res.status(400).json({
      success: false,
      message: urlSafety.reason || "Invalid or unsafe Webhook URL target.",
    });
  }

  const saved = await WebhookConfigRepository.upsert({
    id: secureRandomId("wh_", 6),
    name: name.trim(),
    provider: provider ? provider.trim() : "All Providers",
    eventType: eventType.trim(),
    url: url.trim(),
    secretToken: secretToken ? secretToken.trim() : "",
    signatureHeader: signatureHeader ? signatureHeader.trim() : "X-Webhook-Signature",
    httpMethod: httpMethod || "POST",
    retryCount: Number(retryCount) || 3,
    retryInterval: Number(retryInterval) || 5,
    status: status || "Enabled",
    notes: notes ? notes.trim() : "",
  });

  await AuditLogRepository.recordLog({
    admin_uid: adminUid,
    admin_email: adminUser.email || "admin",
    action: "CREATE_WEBHOOK",
    resource_type: "WEBHOOK_CONFIG",
    resource_id: saved?.id ? String(saved.id) : undefined,
    status: "SUCCESS",
    details: `Created Webhook "${name.trim()}" (${eventType.trim()}) -> ${url.trim()}`,
  });

  const allWebhooks = (await WebhookConfigRepository.listAll()).map(mapWebhookConfigRow);
  return res.json({
    success: true,
    webhook: mapWebhookConfigRow(saved),
    webhooks: allWebhooks,
  });
});

app.put("/api/admin/webhooks/:id", requireAdmin, async (req, res) => {
  const { id } = req.params;
  const { name, provider, eventType, url, secretToken, signatureHeader, httpMethod, retryCount, retryInterval, status, notes } = req.body;
  const adminUser = (req as any).admin;
  const adminUid = (req as any).authenticatedUid;

  if (adminUser.role !== "SUPER_ADMIN" && adminUser.role !== "ADMIN") {
    return res.status(403).json({ success: false, message: "Unauthorized: Only Super Admin can edit webhooks." });
  }

  const existing: any = await WebhookConfigRepository.findById(id);
  if (!existing) {
    return res.status(404).json({ success: false, message: "Webhook not found." });
  }

  if (!name || !name.trim() || !eventType || !eventType.trim() || !url || !url.trim()) {
    return res.status(400).json({ success: false, message: "Webhook Name, Event Type, and Webhook URL are required." });
  }

  const editUrlSafety = await validateExternalUrlSafe(url.trim(), { allowHttp: true });
  if (!editUrlSafety.safe) {
    return res.status(400).json({ success: false, message: editUrlSafety.reason || "Invalid or unsafe Webhook URL target." });
  }

  const updated = await WebhookConfigRepository.upsert({
    id,
    name: name.trim(),
    provider: provider ? provider.trim() : "All Providers",
    eventType: eventType.trim(),
    url: url.trim(),
    secretToken: secretToken !== undefined ? secretToken.trim() : existing.secret_token,
    signatureHeader: signatureHeader ? signatureHeader.trim() : existing.signature_header,
    httpMethod: httpMethod || existing.http_method || "POST",
    retryCount: Number(retryCount) || 3,
    retryInterval: Number(retryInterval) || 5,
    status: status || existing.status || "Enabled",
    notes: notes !== undefined ? notes.trim() : existing.notes,
    createdAt: existing.created_at,
  });

  await AuditLogRepository.recordLog({
    admin_uid: adminUid,
    admin_email: adminUser.email || "admin",
    action: "UPDATE_WEBHOOK",
    resource_type: "WEBHOOK_CONFIG",
    resource_id: id,
    status: "SUCCESS",
    details: `Updated Webhook "${name.trim()}" (${eventType.trim()})`,
  });

  const allWebhooks = (await WebhookConfigRepository.listAll()).map(mapWebhookConfigRow);
  return res.json({
    success: true,
    webhook: mapWebhookConfigRow(updated),
    webhooks: allWebhooks,
  });
});

app.delete("/api/admin/webhooks/:id", requireAdmin, async (req, res) => {
  const { id } = req.params;
  const adminUser = (req as any).admin;
  const adminUid = (req as any).authenticatedUid;

  if (adminUser.role !== "SUPER_ADMIN" && adminUser.role !== "ADMIN") {
    return res.status(403).json({ success: false, message: "Unauthorized: Only Super Admin can delete webhooks." });
  }

  const target: any = await WebhookConfigRepository.findById(id);
  await WebhookConfigRepository.deleteById(id);

  await AuditLogRepository.recordLog({
    admin_uid: adminUid,
    admin_email: adminUser.email || "admin",
    action: "DELETE_WEBHOOK",
    resource_type: "WEBHOOK_CONFIG",
    resource_id: id,
    status: "SUCCESS",
    details: `Deleted Webhook "${target?.name || id}"`,
  });

  const allWebhooks = (await WebhookConfigRepository.listAll()).map(mapWebhookConfigRow);
  return res.json({ success: true, webhooks: allWebhooks });
});

app.patch("/api/admin/webhooks/:id/toggle-status", requireAdmin, async (req, res) => {
  const { id } = req.params;
  const adminUser = (req as any).admin;
  const adminUid = (req as any).authenticatedUid;

  if (adminUser.role !== "SUPER_ADMIN" && adminUser.role !== "ADMIN") {
    return res.status(403).json({ success: false, message: "Unauthorized: Only Super Admin can toggle webhook status." });
  }

  const existing: any = await WebhookConfigRepository.findById(id);
  if (!existing) {
    return res.status(404).json({ success: false, message: "Webhook not found." });
  }

  const nextStatus = existing.status === "Enabled" ? "Disabled" : "Enabled";
  const updated = await WebhookConfigRepository.upsert({
    ...existing,
    status: nextStatus,
  });

  await AuditLogRepository.recordLog({
    admin_uid: adminUid,
    admin_email: adminUser.email || "admin",
    action: "TOGGLE_WEBHOOK_STATUS",
    resource_type: "WEBHOOK_CONFIG",
    resource_id: id,
    status: "SUCCESS",
    details: `Toggled Webhook "${existing.name}" status to ${nextStatus}`,
  });

  const allWebhooks = (await WebhookConfigRepository.listAll()).map(mapWebhookConfigRow);
  return res.json({
    success: true,
    webhook: mapWebhookConfigRow(updated),
    webhooks: allWebhooks,
  });
});

app.post("/api/admin/webhooks/:id/test", requireAdmin, async (req, res) => {
  const { id } = req.params;
  const startTime = Date.now();
  const adminUser = (req as any).admin;
  const adminUid = (req as any).authenticatedUid;

  if (adminUser.role !== "SUPER_ADMIN" && adminUser.role !== "ADMIN") {
    return res.status(403).json({
      success: false,
      resultStatus: "Unauthorized",
      statusCode: 403,
      message: "Unauthorized: Only Super Admin can test webhooks.",
    });
  }

  const webhook: any = await WebhookConfigRepository.findById(id);
  if (!webhook) {
    return res.status(404).json({
      success: false,
      resultStatus: "Invalid URL",
      statusCode: 404,
      message: "Webhook configuration not found.",
    });
  }

  const webhookUrlCheck = await validateExternalUrlSafe(webhook.url, { allowHttp: true });
  if (!webhookUrlCheck.safe) {
    const responseTimeMs = Date.now() - startTime;
    const now = new Date().toISOString();
    await WebhookConfigRepository.upsert({
      ...webhook,
      lastTestedAt: now,
      lastResult: "Invalid URL",
      lastStatusCode: 0,
    });
    await WebhookConfigRepository.recordDeliveryLog({
      id: secureRandomId("whlog_", 6),
      webhookId: webhook.id,
      webhookName: webhook.name,
      provider: webhook.provider,
      eventType: webhook.event_type,
      url: webhook.url,
      status: "Invalid URL",
      statusCode: 0,
      responseTimeMs,
      responseBody: webhookUrlCheck.reason || "Invalid or blocked URL target.",
      testedBy: adminUser.email || adminUid,
    });

    const [whRows, logRows] = await Promise.all([
      WebhookConfigRepository.listAll(),
      WebhookConfigRepository.listDeliveryLogs(undefined, 200),
    ]);

    return res.json({
      success: false,
      resultStatus: "Invalid URL",
      statusCode: 0,
      responseTimeMs,
      responseBody: webhookUrlCheck.reason || "Invalid or blocked URL target.",
      webhooks: whRows.map(mapWebhookConfigRow),
      webhookLogs: logRows.map(mapWebhookDeliveryRow),
    });
  }

  const simulatedPayload = {
    event: webhook.event_type,
    timestamp: new Date().toISOString(),
    data: {
      reference: "SIM_WH_" + Date.now(),
      amount: 500000,
      currency: "NGN",
      status: "SUCCESSFUL",
      provider: webhook.provider || "SmartLink Provider",
      customer: {
        email: "simulated.test@smartlinkdigital.ng",
        name: "SmartLink Webhook Verification",
      },
    },
    testMode: true,
  };

  const method = webhook.http_method || "POST";
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    "User-Agent": "SmartLink-Dynamic-Webhook-Manager/1.0",
  };
  if (webhook.secret_token) {
    headers["Authorization"] = `Bearer ${webhook.secret_token}`;
  }
  const sigHeader = webhook.signature_header || "X-Webhook-Signature";
  headers[sigHeader] = "sha256_simulated_hash_" + Date.now();

  let resultStatus: "Success" | "Failed" | "Timeout" | "Unauthorized" | "Invalid URL" = "Success";
  let statusCode = 200;
  let responseBody = "";

  try {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 4000);
    const fetchOptions: any = { method, headers, signal: controller.signal, redirect: "manual" };
    if (method !== "GET") fetchOptions.body = JSON.stringify(simulatedPayload);

    const resObj = await fetch(webhookUrlCheck.url!.toString(), fetchOptions);
    clearTimeout(timeoutId);
    statusCode = resObj.status;
    const bodyText = await resObj.text();
    responseBody = bodyText ? bodyText.substring(0, 500) : `HTTP ${resObj.status} ${resObj.statusText}`;

    if (resObj.ok) resultStatus = "Success";
    else if (resObj.status === 401 || resObj.status === 403) resultStatus = "Unauthorized";
    else resultStatus = "Failed";
  } catch (err: any) {
    if (err.name === "AbortError" || err.message?.includes("aborted")) {
      resultStatus = "Timeout";
      statusCode = 408;
      responseBody = "Connection timed out after 4 seconds.";
    } else {
      resultStatus = "Invalid URL";
      statusCode = 0;
      responseBody = err.message || "Failed to establish connection to target URL.";
    }
  }

  const responseTimeMs = Date.now() - startTime;
  const now = new Date().toISOString();

  const updatedWh = await WebhookConfigRepository.upsert({
    ...webhook,
    lastTestedAt: now,
    lastResult: resultStatus,
    lastStatusCode: statusCode,
  });

  await WebhookConfigRepository.recordDeliveryLog({
    id: secureRandomId("whlog_", 6),
    webhookId: webhook.id,
    webhookName: webhook.name,
    provider: webhook.provider,
    eventType: webhook.event_type,
    url: webhook.url,
    status: resultStatus,
    statusCode,
    responseTimeMs,
    responseBody,
    testedBy: adminUser.email || adminUid,
  });

  await AuditLogRepository.recordLog({
    admin_uid: adminUid,
    admin_email: adminUser.email || "admin",
    action: "TEST_WEBHOOK",
    resource_type: "WEBHOOK_CONFIG",
    resource_id: webhook.id,
    status: resultStatus === "Success" ? "SUCCESS" : "FAILURE",
    details: `Tested Webhook "${webhook.name}" (${webhook.event_type}). Result: ${resultStatus} (HTTP ${statusCode}, ${responseTimeMs}ms)`,
  });

  const [whRows, logRows] = await Promise.all([
    WebhookConfigRepository.listAll(),
    WebhookConfigRepository.listDeliveryLogs(undefined, 200),
  ]);

  return res.json({
    success: resultStatus === "Success",
    resultStatus,
    statusCode,
    responseTimeMs,
    responseBody,
    lastTestedAt: now,
    webhook: mapWebhookConfigRow(updatedWh),
    webhooks: whRows.map(mapWebhookConfigRow),
    webhookLogs: logRows.map(mapWebhookDeliveryRow),
  });
});

// Generic Provider Execution Router (Admin Only)
app.post("/api/provider/execute", requireAdmin, async (req, res) => {
  const { userId, serviceName, requestData, category } = req.body;
  const startTime = Date.now();

  const stdReq = APIProviderManager.buildStandardRequest({
    userId: userId || "ANONYMOUS",
    serviceName: serviceName || "GENERIC_SERVICE",
    requestData: requestData || {},
    providerName: "Central Provider Router",
  });

  const tursoProviders = await ProviderRepository.listAll().catch(() => []);
  const mappedProviders = (tursoProviders || []).map((p: any) => ({
    id: p.provider_id || p.id,
    name: p.name,
    category: p.category,
    enabled: Boolean(p.is_active),
    priority: Number(p.priority || 0),
  }));

  const availableProviders = (mappedProviders.length > 0 ? mappedProviders : DEFAULT_PROVIDERS)
    .filter((p: any) => p.enabled && (category ? p.category === category : true))
    .sort((a: any, b: any) => a.priority - b.priority);

  if (availableProviders.length === 0) {
    return res.status(503).json(
      APIProviderManager.buildStandardResponse({
        success: false,
        statusCode: 503,
        message: "No active service provider available for this request.",
        provider: "Central Router",
        responseTime: Date.now() - startTime,
        error: "PROVIDER_OFFLINE",
      })
    );
  }

  const selectedProvider = availableProviders[0];
  const execResult = await ProviderExecutor.executeProviderCall({}, {
    category: category || "GENERIC",
    providerName: selectedProvider.name,
    providerCode: selectedProvider.id,
    userId: stdReq.userId,
    amount: requestData?.amount ? Number(requestData.amount) : 0,
    customerId: requestData?.customerId || requestData?.phoneNumber || "",
    smartlinkReference: stdReq.transactionId,
    extraData: requestData || {},
  });

  const responseTime = Date.now() - startTime;

  await AuditLogRepository.recordLog({
    user_id: stdReq.userId,
    action: "PROVIDER_EXECUTION",
    resource_type: selectedProvider.name,
    resource_id: stdReq.transactionId,
    status: execResult.success ? "SUCCESS" : "FAILURE",
    details: `${serviceName || "GENERIC_SERVICE"} via ${selectedProvider.name} (${responseTime}ms)`,
  }).catch(() => {});

  if (!execResult.success) {
    return res.status(execResult.statusCode || 502).json(
      APIProviderManager.buildStandardResponse({
        success: false,
        statusCode: execResult.statusCode || 502,
        message: execResult.error || execResult.message || `Provider execution failed via ${selectedProvider.name}`,
        provider: selectedProvider.name,
        responseTime,
        error: execResult.error || "PROVIDER_EXECUTION_FAILED",
      })
    );
  }

  return res.json(
    APIProviderManager.buildStandardResponse({
      success: true,
      statusCode: 200,
      message: execResult.message || `Request processed successfully via ${selectedProvider.name}`,
      provider: selectedProvider.name,
      smartlinkReference: stdReq.transactionId,
      providerReference: execResult.providerReference || execResult.transactionId || `REF-${selectedProvider.id.toUpperCase()}-${Date.now()}`,
      data: execResult.rawResponse || { ...requestData, processedBy: selectedProvider.id, timestamp: new Date().toISOString() },
      responseTime,
    })
  );
});

export default router;
