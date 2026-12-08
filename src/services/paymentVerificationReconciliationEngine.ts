/**
 * SmartLink Payment Verification & Reconciliation Engine (100% Turso-Backed)
 *
 * All verification, idempotency, user matching, wallet crediting, payment logging,
 * reconciliation records, unmatched payment queuing, and notifications execute
 * strictly against Turso libSQL so zero deposits are ever lost across restarts.
 */

import crypto from "crypto";
import { ServerWalletEngine } from "./serverWalletEngine";
import { verifyWebhookSignature } from "./providerExecutor";
import { getActiveProviderAndAdapter } from "./providerConnector";
import * as usersStore from "./usersStore";
import { formatNaira } from "../utils/formatUtils";
import {
  VirtualAccountRepository,
  UserRepository,
  TransactionRepository,
  PaymentRepository,
  ReconciliationRepository,
  UnmatchedPaymentRepository,
  ProviderRepository,
  SettingsRepository,
  AuditLogRepository,
} from "../../server/turso/repositories/index";
import { createNotification } from "./notificationsStore";

export type PaymentState = "PENDING" | "VERIFIED" | "FAILED" | "UNMATCHED" | "REVERSED";

export interface ComparisonDetails {
  amountMatch: boolean;
  referenceMatch: boolean;
  accountMatch: boolean;
  providerTxIdMatch: boolean;
  statusMatch: boolean;
  expectedAmount?: number;
  verifiedAmount?: number;
  expectedReference?: string;
  verifiedReference?: string;
  expectedAccount?: string;
  verifiedAccount?: string;
}

export interface VerificationResult {
  verified: boolean;
  matched: boolean;
  providerName: string;
  providerResponseCode?: string;
  comparisonDetails: ComparisonDetails;
  message: string;
  failureReason?: string;
}

export interface ReconciliationRecord {
  id: string;
  paymentReference: string;
  providerTransactionId: string;
  provider: string;
  amount: number;
  accountNumber: string;
  status: PaymentState;
  userId: string;
  userEmail: string;
  walletId: string;
  date: string;
  verificationResult: VerificationResult;
  rawPayload?: any;
  createdAt: string;
  updatedAt: string;
}

export interface IncomingPaymentParams {
  payload: any;
  headers?: Record<string, any>;
  providerOverride?: string;
  expectedAccount?: string;
  expectedAmount?: number;
  expectedReference?: string;
  internalTrustedReconcile?: boolean;
}

async function resolveProviderConfigFromTurso(preferred?: string, payload?: any, fallbackDb?: any): Promise<any> {
  const hint = String(preferred || "").toLowerCase();
  const payloadStr = payload ? JSON.stringify(payload).toLowerCase() : "";
  const isAspfiy = hint.includes("aspfiy") || payloadStr.includes("aspfiy") || !hint;

  // 1. Check Turso providers table
  try {
    const provRows = await ProviderRepository.listAll();
    const row = (provRows || []).find((p: any) => {
      const name = String(p.name || "").toLowerCase();
      const pid = String(p.provider_id || p.id || "").toLowerCase();
      return isAspfiy ? (name.includes("aspfiy") || pid.includes("aspfiy")) : (name.includes(hint) || pid.includes(hint));
    });
    if (row) {
      let cfg: any = {};
      try {
        cfg = typeof row.config === "string" ? JSON.parse(row.config) : (row.config || {});
      } catch {}
      return {
        ...cfg,
        id: row.provider_id || row.id,
        name: row.name || "Aspfiy Payment Portal",
        baseUrl: row.base_url || cfg.baseUrl || process.env.ASPFIY_BASE_URL || "https://api-v1.aspfiy.com",
        secretKey: process.env.ASPFIY_SECRET_KEY || cfg.secretKey || cfg.apiKey || "",
        apiKey: process.env.ASPFIY_SECRET_KEY || cfg.apiKey || cfg.secretKey || "",
        webhookSigningSecret:
          process.env.ASPFIY_SECRET_KEY || cfg.webhookSigningSecret || cfg.webhookSecret || cfg.secretKey || "",
        webhookSignatureMethod: cfg.webhookSignatureMethod || "MD5_OF_SECRET",
        supportsTxVerification: true,
        status: "Active",
        isActive: true,
      };
    }
  } catch {}

  // 2. Check Turso application_settings
  try {
    for (const key of ["api_providers", "apiProviders"]) {
      const settingRow = await SettingsRepository.get(key);
      if (settingRow?.value) {
        const list = typeof settingRow.value === "string" ? JSON.parse(settingRow.value) : settingRow.value;
        if (Array.isArray(list)) {
          const matched = list.find((p: any) => {
            const name = String(p?.name || "").toLowerCase();
            const id = String(p?.id || "").toLowerCase();
            return isAspfiy ? (name.includes("aspfiy") || id.includes("aspfiy")) : (name.includes(hint) || id.includes(hint));
          });
          if (matched) {
            return {
              ...matched,
              secretKey: process.env.ASPFIY_SECRET_KEY || matched.secretKey || matched.apiKey || "",
              apiKey: process.env.ASPFIY_SECRET_KEY || matched.apiKey || matched.secretKey || "",
              webhookSigningSecret:
                process.env.ASPFIY_SECRET_KEY || matched.webhookSigningSecret || matched.webhookSecret || matched.secretKey || "",
            };
          }
        }
      }
    }
  } catch {}

  // 3. Optional fallback from caller context if present
  const dbList = fallbackDb?.api_providers || fallbackDb?.apiProviders || [];
  if (Array.isArray(dbList) && dbList.length > 0) {
    const found = dbList.find((p: any) =>
      String(p?.name || p?.id || "").toLowerCase().includes(isAspfiy ? "aspfiy" : hint)
    );
    if (found) return found;
  }

  return {
    id: "prov_aspfiy",
    name: "Aspfiy Payment Portal",
    baseUrl: process.env.ASPFIY_BASE_URL || "https://api-v1.aspfiy.com",
    secretKey: process.env.ASPFIY_SECRET_KEY || "",
    apiKey: process.env.ASPFIY_SECRET_KEY || "",
    webhookSigningSecret: process.env.ASPFIY_SECRET_KEY || "",
    webhookSignatureMethod: "MD5_OF_SECRET",
    supportsTxVerification: true,
    status: "Active",
    isActive: true,
  };
}

export class PaymentVerificationReconciliationEngine {
  /**
   * Primary Entry Point: Verify & Reconcile Payment (100% Turso-Only)
   */
  static async verifyAndReconcilePayment(
    db: any,
    params: IncomingPaymentParams
  ): Promise<{
    success: boolean;
    code: string;
    message: string;
    record?: ReconciliationRecord;
    userId?: string;
    userEmail?: string;
    walletBalance?: number;
    transaction?: any;
    isDuplicate?: boolean;
  }> {
    // 1. Resolve Active Payment Provider dynamically from Turso & env
    const activeProvider = await resolveProviderConfigFromTurso(params.providerOverride, params.payload, db);
    const providerName =
      params.providerOverride ||
      activeProvider?.name ||
      activeProvider?.providerName ||
      "Aspfiy Payment Portal";

    const isAspfiy =
      providerName.toLowerCase().includes("aspfiy") ||
      String(activeProvider?.id || "").toLowerCase().includes("aspfiy");

    // 2. Extract & Normalize Payment Information across all known provider variations
    const payload = params.payload || {};
    const eventData = payload.eventData || payload.data || payload;

    const extractAccNumFromObj = (val: any): string => {
      if (!val) return "";
      if (typeof val === "string" || typeof val === "number") return String(val).trim();
      if (typeof val === "object") {
        return String(
          val.account_number ||
            val.accountNumber ||
            val.account_no ||
            val.accountNo ||
            val.account ||
            val.nuban ||
            val.destinationAccountNumber ||
            val.destination_account_number ||
            val.virtualAccountNumber ||
            val.virtual_account_number ||
            ""
        ).trim();
      }
      return "";
    };

    const rawAccountExtracted = String(
      extractAccNumFromObj(payload.accountNumber) ||
        extractAccNumFromObj(payload.account_number) ||
        extractAccNumFromObj(payload.destinationAccountNumber) ||
        extractAccNumFromObj(payload.destination_account_number) ||
        extractAccNumFromObj(payload.virtualAccountNumber) ||
        extractAccNumFromObj(payload.virtual_account_number) ||
        extractAccNumFromObj(payload.account) ||
        extractAccNumFromObj(eventData.account) ||
        extractAccNumFromObj(eventData.accountNumber) ||
        extractAccNumFromObj(eventData.account_number) ||
        extractAccNumFromObj(eventData.virtual_account_number) ||
        extractAccNumFromObj(eventData.virtualAccountNumber) ||
        extractAccNumFromObj(eventData.destinationAccountNumber) ||
        extractAccNumFromObj(eventData.destination_account_number) ||
        extractAccNumFromObj(eventData.virtual_account) ||
        extractAccNumFromObj(eventData.virtualAccount) ||
        extractAccNumFromObj(eventData.bank_account) ||
        extractAccNumFromObj(eventData.bankAccount) ||
        extractAccNumFromObj(eventData.customer_account) ||
        extractAccNumFromObj(eventData.customerAccount) ||
        extractAccNumFromObj(eventData.palmpay_account) ||
        extractAccNumFromObj(eventData.palmpayAccount) ||
        extractAccNumFromObj(eventData.nuban) ||
        extractAccNumFromObj(params.expectedAccount) ||
        ""
    ).trim();

    const cleanAccDigits = rawAccountExtracted.replace(/\D/g, "");
    const cleanAccPadded = cleanAccDigits.length === 9 ? `0${cleanAccDigits}` : cleanAccDigits;
    const accountNumber = cleanAccPadded || rawAccountExtracted;

    const rawReference = String(
      payload.reference ||
        payload.tx_ref ||
        payload.transactionReference ||
        payload.paymentReference ||
        payload.merchant_reference ||
        payload.merchantReference ||
        payload.aspfiy_ref ||
        payload.transaction_ref ||
        payload.transaction_id ||
        payload.transRef ||
        payload.orderNo ||
        payload.order_id ||
        payload.ref ||
        payload.id ||
        eventData.reference ||
        eventData.tx_ref ||
        eventData.merchant_reference ||
        eventData.merchantReference ||
        eventData.aspfiy_ref ||
        eventData.transaction_ref ||
        eventData.transaction_id ||
        eventData.trans_id ||
        eventData.transRef ||
        eventData.transactionReference ||
        eventData.paymentReference ||
        eventData.orderNo ||
        eventData.order_id ||
        eventData.id ||
        params.expectedReference ||
        ""
    ).trim();

    const providerTransactionId = String(
      payload.processorReference ||
        payload.processor_reference ||
        payload.paymentReference ||
        payload.payment_reference ||
        payload.providerTransactionId ||
        payload.aspfiy_ref ||
        payload.transaction_ref ||
        payload.transactionId ||
        payload.flwRef ||
        payload.paystackRef ||
        payload.sessionId ||
        payload.session_id ||
        eventData.processorReference ||
        eventData.processor_reference ||
        eventData.paymentReference ||
        eventData.payment_reference ||
        eventData.aspfiy_ref ||
        eventData.transaction_ref ||
        eventData.transactionReference ||
        eventData.transactionId ||
        eventData.trans_id ||
        eventData.sessionId ||
        eventData.session_id ||
        ""
    ).trim();

    const virtualAccountReservationRef = String(
      eventData.account?.reference ||
        eventData.reservation_reference ||
        eventData.account_reference ||
        payload.account_reference ||
        (rawReference.startsWith("SL-") ? rawReference : "") ||
        ""
    ).trim();

    const amountCandidates = [
      payload.amount,
      payload.amountPaid,
      payload.amount_paid,
      payload.settledAmount,
      payload.settled_amount,
      payload.orderAmount,
      payload.order_amount,
      payload.total_amount,
      eventData.amountPaid,
      eventData.amount_paid,
      eventData.settledAmount,
      eventData.settled_amount,
      eventData.orderAmount,
      eventData.order_amount,
      eventData.total_amount,
      eventData.amount,
      params.expectedAmount,
    ];
    let amount = 0;
    for (const cand of amountCandidates) {
      const parsed = typeof cand === "number" ? cand : parseFloat(String(cand ?? "").replace(/,/g, ""));
      if (!isNaN(parsed) && isFinite(parsed) && parsed > 0) {
        amount = parsed;
        break;
      }
    }

    const rawStatus = String(
      payload.status ||
        payload.transactionStatus ||
        payload.paymentStatus ||
        eventData.paymentStatus ||
        eventData.status ||
        payload.event ||
        eventData.event ||
        eventData.type ||
        "SUCCESS"
    ).toUpperCase();

    // Signature verification (ALWAYS enforced unless invoked by trusted internal recovery)
    let signatureVerified = Boolean(params.internalTrustedReconcile);
    let signatureFailureReason: string | undefined = undefined;
    if (!params.internalTrustedReconcile) {
      const sigCheck = verifyWebhookSignature(activeProvider, JSON.stringify(params.payload || {}), params.headers || {});
      signatureVerified = sigCheck.isValid;
      if (!sigCheck.isValid) {
        signatureFailureReason = sigCheck.reason || "Invalid webhook signature.";
      }
    }

    if (!signatureVerified) {
      return {
        success: false,
        code: "INVALID_SIGNATURE",
        message: signatureFailureReason || "Webhook signature verification failed.",
      };
    }

    // 3. Establish Canonical Unique Payment Key
    const isVirtualAccRef = rawReference.startsWith("SL-") || rawReference === virtualAccountReservationRef;
    const txTime = eventData.paid_at || eventData.created_at || eventData.timestamp || eventData.date || "";

    let uniquePaymentKey = "";
    if (!isVirtualAccRef && rawReference) {
      uniquePaymentKey = rawReference;
    } else if (providerTransactionId && providerTransactionId !== rawReference && !providerTransactionId.startsWith("SL-")) {
      uniquePaymentKey = providerTransactionId;
    } else if (txTime) {
      uniquePaymentKey = `${rawReference || "DEP"}_${cleanAccPadded || "ACC"}_${amount}_${txTime}`;
    } else if (cleanAccPadded && amount > 0) {
      const hash = crypto.createHash("sha256").update(JSON.stringify(payload || {})).digest("hex").slice(0, 16);
      uniquePaymentKey = `ASP_${cleanAccPadded}_${amount}_${hash}`;
    } else {
      return {
        success: false,
        code: "MISSING_UNIQUE_TRANSACTION_REF",
        message: "Payment payload lacks a unique provider transaction reference.",
      };
    }

    const effectiveRef = rawReference || uniquePaymentKey;

    // 4. Strict Duplicate Payment Protection purely against Turso Ledger
    const existingTursoTx = await TransactionRepository.findByReference(uniquePaymentKey).catch(() => null);
    const existingPayment = await PaymentRepository.findByReference(uniquePaymentKey).catch(() => null);
    const existingRec = await ReconciliationRepository.findByReference(uniquePaymentKey).catch(() => null);
    const existingAltTx =
      !isVirtualAccRef && effectiveRef && effectiveRef !== uniquePaymentKey
        ? await TransactionRepository.findByReference(effectiveRef).catch(() => null)
        : null;

    const alreadyCredited =
      Boolean(existingTursoTx) ||
      Boolean(existingAltTx) ||
      (existingPayment && String(existingPayment.status || "").toUpperCase() === "SUCCESS") ||
      (existingRec && String(existingRec.status || "").toUpperCase() === "VERIFIED");

    if (alreadyCredited) {
      return {
        success: false,
        isDuplicate: true,
        code: "DUPLICATE_PAYMENT",
        message: `Duplicate payment ignored (${uniquePaymentKey}).`,
      };
    }

    // 5. Status Validation & Optional Server-to-Server Provider Verification
    const isSuccessfulStatus =
      [
        "SUCCESS",
        "SUCCESSFUL",
        "PAID",
        "COMPLETED",
        "APPROVED",
        "PAYMENT_NOTIFICATION",
        "RESERVED_ACCOUNT_TRANSACTION",
        "CHARGE.SUCCESS",
        "CHARGE.COMPLETED",
        "TRANSFER.SUCCESS",
        "PAYMENT",
        "00",
        "0",
        "PAID_SUCCESSFUL",
        "SUCCESSFUL_TRANSACTION",
        "PAYMENT_SUCCESS",
      ].some((s) => rawStatus.includes(s)) ||
      String(payload.event || "").toUpperCase().includes("PAYMENT") ||
      String(payload.event || "").toUpperCase().includes("CHARGE") ||
      String(eventData.type || "").toUpperCase().includes("TRANSACTION") ||
      String(eventData.event || "").toUpperCase().includes("PAYMENT") ||
      String(eventData.event || "").toUpperCase().includes("CHARGE");

    const isReversedStatus = [
      "REVERSED",
      "REFUNDED",
      "CHARGEBACK",
      "CANCELLED",
      "DISPUTED",
      "FAILED",
    ].some((s) => rawStatus.includes(s) && !isSuccessfulStatus);

    let verifiedAmount = amount;
    let apiVerificationFailureReason: string | undefined = undefined;

    const verifiableRef =
      !isVirtualAccRef && rawReference
        ? rawReference
        : providerTransactionId && !providerTransactionId.startsWith("SL-")
          ? providerTransactionId
          : "";
    if (isAspfiy && verifiableRef) {
      try {
        const virtualDbCtx = { api_providers: [activeProvider] };
        const resolved = getActiveProviderAndAdapter(virtualDbCtx);
        if (resolved && resolved.adapter && typeof resolved.adapter.verifyTransaction === "function") {
          const verifiedData = await resolved.adapter.verifyTransaction(
            virtualDbCtx,
            verifiableRef,
            resolved.provider || activeProvider
          );
          if (verifiedData && verifiedData.verified) {
            const gatewayAmt = Number(verifiedData.amountPaid || 0);
            if (isNaN(gatewayAmt) || gatewayAmt <= 0) {
              apiVerificationFailureReason = "Aspfiy verification returned invalid payment amount.";
            } else {
              verifiedAmount = gatewayAmt;
            }
          } else if (
            verifiedData &&
            (verifiedData.paymentStatus === "FAILED" ||
              verifiedData.paymentStatus === "CANCELLED" ||
              verifiedData.paymentStatus === "REVERSED")
          ) {
            apiVerificationFailureReason = `Aspfiy reported transaction status as ${verifiedData.paymentStatus}`;
          }
        }
      } catch (err: any) {
        console.warn(`[ReconciliationEngine] Direct Aspfiy verification note: ${err?.message || err}`);
      }
    }

    const amountMatch =
      !isNaN(verifiedAmount) &&
      verifiedAmount > 0 &&
      (params.expectedAmount === undefined ||
        params.expectedAmount === null ||
        Math.abs(verifiedAmount - params.expectedAmount) < 0.01) &&
      !apiVerificationFailureReason;

    const referenceMatch =
      !params.expectedReference || params.expectedReference.toLowerCase() === effectiveRef.toLowerCase();

    const accountMatch =
      !params.expectedAccount ||
      params.expectedAccount === cleanAccPadded ||
      params.expectedAccount === cleanAccDigits;

    const statusMatch = isSuccessfulStatus && !apiVerificationFailureReason;

    const comparisonDetails: ComparisonDetails = {
      amountMatch,
      referenceMatch,
      accountMatch,
      providerTxIdMatch: !!providerTransactionId,
      statusMatch,
      expectedAmount: params.expectedAmount,
      verifiedAmount,
      expectedReference: params.expectedReference,
      verifiedReference: effectiveRef,
      expectedAccount: params.expectedAccount,
      verifiedAccount: accountNumber,
    };

    let state: PaymentState = "PENDING";
    if (isReversedStatus) {
      state = "REVERSED";
    } else if (!signatureVerified || isNaN(verifiedAmount) || verifiedAmount <= 0 || !statusMatch || !amountMatch || apiVerificationFailureReason) {
      state = apiVerificationFailureReason ? "UNMATCHED" : "FAILED";
    } else {
      state = "VERIFIED";
    }

    // 6. Multi-Strategy User & Wallet Matching purely against Turso
    let matchedUser: any = null;

    // Strategy 6A: Turso user_virtual_accounts lookup
    if (cleanAccDigits) {
      try {
        const tursoVa =
          (await VirtualAccountRepository.findByAccountNumber(cleanAccPadded)) ||
          (await VirtualAccountRepository.findByAccountNumber(cleanAccDigits));

        if (tursoVa && tursoVa.user_id) {
          matchedUser =
            (await UserRepository.findByUid(tursoVa.user_id)) ||
            (await usersStore.getUserById(tursoVa.user_id)) ||
            (await usersStore.getUserByUid(tursoVa.user_id));
        }
      } catch (vaErr) {
        console.warn(`[ReconciliationEngine] Turso virtual account lookup note: ${vaErr}`);
      }

      // Scan users stored in Turso if VA account number was stored on user profile
      if (!matchedUser) {
        try {
          const allUsers = await usersStore.getAllUsers();
          matchedUser = allUsers.find((u: any) => {
            const userAcc = String(
              u.virtualAccountNumber || u.accountNumber || (u.virtualAccount && u.virtualAccount.accountNumber) || ""
            ).replace(/\D/g, "");
            return (
              userAcc &&
              (userAcc === cleanAccDigits ||
                userAcc === cleanAccPadded ||
                userAcc.endsWith(cleanAccDigits) ||
                cleanAccDigits.endsWith(userAcc))
            );
          });
        } catch {}
      }
    }

    // Strategy 6B: Reservation Reference (e.g., SL-<uid>-...)
    const candidateRef = virtualAccountReservationRef || (rawReference.startsWith("SL-") ? rawReference : "");
    if (!matchedUser && candidateRef) {
      if (candidateRef.startsWith("SL-")) {
        const parts = candidateRef.split("-");
        if (parts.length >= 2) {
          const extractedUid = parts[1];
          if (extractedUid && extractedUid !== "objectObject" && !extractedUid.startsWith("{")) {
            matchedUser =
              (await UserRepository.findByUid(extractedUid)) ||
              (await usersStore.getUserById(extractedUid)) ||
              (await usersStore.getUserByUid(extractedUid));
          }
        }
      }

      if (!matchedUser) {
        try {
          const tursoVaRef = await VirtualAccountRepository.findByReference(candidateRef);
          if (tursoVaRef && tursoVaRef.user_id) {
            matchedUser =
              (await UserRepository.findByUid(tursoVaRef.user_id)) ||
              (await usersStore.getUserById(tursoVaRef.user_id)) ||
              (await usersStore.getUserByUid(tursoVaRef.user_id));
          }
        } catch {}
      }
    }

    // Strategy 6C: Customer Email Lookup in Turso
    if (!matchedUser) {
      const extractedEmail = String(
        payload.email ||
          payload.customerEmail ||
          (payload.customer && (payload.customer.email || payload.customer.customerEmail)) ||
          eventData.email ||
          eventData.customerEmail ||
          (eventData.customer && (eventData.customer.email || eventData.customer.customerEmail)) ||
          ""
      )
        .trim()
        .toLowerCase();

      if (extractedEmail && extractedEmail.includes("@")) {
        matchedUser =
          (await UserRepository.findByEmail(extractedEmail)) ||
          (await usersStore.getUserByEmail(extractedEmail));
      }
    }

    // Strategy 6D: Customer Phone Number Lookup in Turso
    if (!matchedUser) {
      const extractedPhoneRaw = String(
        payload.phone ||
          payload.phoneNumber ||
          payload.customerPhone ||
          (payload.customer && (payload.customer.phone || payload.customer.phoneNumber)) ||
          eventData.phone ||
          eventData.phoneNumber ||
          (eventData.customer && (eventData.customer.phone || eventData.customer.phoneNumber)) ||
          ""
      ).replace(/\D/g, "");

      if (extractedPhoneRaw && extractedPhoneRaw.length >= 10) {
        const phoneTail = extractedPhoneRaw.slice(-10);
        try {
          const allUsers = await usersStore.getAllUsers();
          matchedUser = allUsers.find((u: any) => {
            const uPhone = String(u.phone || u.phoneNumber || "").replace(/\D/g, "");
            return uPhone && uPhone.slice(-10) === phoneTail;
          });
        } catch {}
      }
    }

    if (matchedUser) {
      if (!matchedUser.uid && matchedUser.id) matchedUser.uid = matchedUser.id;
      if (!matchedUser.id && matchedUser.uid) matchedUser.id = matchedUser.uid;
    }

    if (state === "VERIFIED" && !matchedUser) {
      state = "UNMATCHED";
    }

    const verificationResult: VerificationResult = {
      verified: state === "VERIFIED",
      matched: !!matchedUser,
      providerName,
      providerResponseCode: rawStatus,
      comparisonDetails,
      message:
        state === "VERIFIED"
          ? "Payment verified and matched successfully."
          : state === "UNMATCHED"
            ? "Payment verified through provider but awaiting account matching. Saved in Turso for automated reconciliation."
            : state === "FAILED"
              ? `Payment verification failed (Status: ${rawStatus}, Amount: ${amount}).`
              : state === "REVERSED"
                ? "Payment has been reversed or refunded by provider."
                : "Payment verification pending.",
      failureReason:
        state === "FAILED"
          ? "Invalid payment status or amount mismatch."
          : state === "UNMATCHED"
            ? `No matching user account found for account ${accountNumber || "N/A"}.`
            : undefined,
    };

    const recId = `rec_${Date.now()}_${crypto.randomBytes(3).toString("hex")}`;
    const targetUid = matchedUser ? matchedUser.uid : "UNMATCHED";
    const targetEmail = matchedUser ? matchedUser.email : "unmatched@smartlink.ng";
    const walletId = matchedUser ? `wal_${matchedUser.uid}` : "N/A";
    const nowIso = new Date().toISOString();

    const reconciliationRecord: ReconciliationRecord = {
      id: recId,
      paymentReference: uniquePaymentKey,
      providerTransactionId: providerTransactionId || uniquePaymentKey,
      provider: providerName,
      amount: isNaN(verifiedAmount) ? 0 : verifiedAmount,
      accountNumber: accountNumber || "N/A",
      status: state,
      userId: targetUid,
      userEmail: targetEmail,
      walletId,
      date: nowIso,
      verificationResult,
      rawPayload: payload,
      createdAt: nowIso,
      updatedAt: nowIso,
    };

    // Persist reconciliation entry in Turso
    await ReconciliationRepository.upsert({
      id: recId,
      reconciliation_id: recId,
      payment_reference: uniquePaymentKey,
      provider_transaction_id: providerTransactionId || uniquePaymentKey,
      provider: providerName,
      amount: isNaN(verifiedAmount) ? 0 : verifiedAmount,
      account_number: accountNumber || "N/A",
      status: state,
      user_id: matchedUser ? targetUid : undefined,
      wallet_id: matchedUser ? walletId : undefined,
      verification_result: JSON.stringify(verificationResult),
      raw_payload: JSON.stringify(payload),
    }).catch((err) => console.warn("[ReconciliationEngine] Turso reconciliation upsert warning:", err?.message));

    // If UNMATCHED or FAILED, persist in Turso unmatched_payments for automated background/on-demand recovery
    if (state === "UNMATCHED" || state === "FAILED") {
      await UnmatchedPaymentRepository.upsert({
        id: recId,
        provider_reference: uniquePaymentKey,
        payment_reference: effectiveRef,
        provider: providerName,
        amount: isNaN(amount) ? 0 : amount,
        account_number: accountNumber || "N/A",
        user_id: matchedUser ? targetUid : "UNMATCHED",
        user_email: targetEmail,
        wallet_id: walletId,
        status: state,
        failure_reason: verificationResult.failureReason || verificationResult.message,
        raw_payload: JSON.stringify(payload),
        resolved: 0,
      }).catch((err) => console.warn("[ReconciliationEngine] Turso unmatched_payments upsert warning:", err?.message));

      return {
        success: false,
        code: state === "UNMATCHED" ? "UNMATCHED_PAYMENT" : "VERIFICATION_FAILED",
        message: verificationResult.message,
        record: reconciliationRecord,
      };
    }

    if (state === "REVERSED") {
      return {
        success: false,
        code: "PAYMENT_REVERSED",
        message: verificationResult.message,
        record: reconciliationRecord,
      };
    }

    // 7. Valid & Verified: Atomically Credit Wallet strictly via Turso AtomicWalletOperations
    let creditResult: any;
    try {
      creditResult = await ServerWalletEngine.creditWallet(null, {
        userId: matchedUser.uid,
        amount: verifiedAmount,
        serviceName: "Automated Virtual Account Top-Up",
        provider: providerName,
        description: `Verified deposit received via ${providerName} (Ref: ${uniquePaymentKey})`,
        reference: uniquePaymentKey,
        fee: 0,
        recipientDetails: matchedUser.email,
        type: "WALLET_FUNDING",
        idempotencyKey: uniquePaymentKey,
      });
    } catch (err: any) {
      await ReconciliationRepository.upsert({
        id: recId,
        reconciliation_id: recId,
        payment_reference: uniquePaymentKey,
        provider_transaction_id: providerTransactionId || uniquePaymentKey,
        provider: providerName,
        amount: verifiedAmount,
        account_number: accountNumber || "N/A",
        status: "FAILED",
        user_id: matchedUser.uid,
        wallet_id: walletId,
        verification_result: JSON.stringify({ ...verificationResult, error: err?.message }),
        raw_payload: JSON.stringify(payload),
      }).catch(() => {});

      return {
        success: false,
        code: "WALLET_CREDIT_FAILED",
        message: err?.message || "Failed to credit user wallet in Turso.",
        record: { ...reconciliationRecord, status: "FAILED" },
      };
    }

    // Record authoritative Turso payment entry
    await PaymentRepository.create({
      id: `pay_${crypto.randomBytes(6).toString("hex")}`,
      payment_reference: uniquePaymentKey,
      provider_reference: providerTransactionId || effectiveRef,
      provider: providerName,
      user_id: matchedUser.uid,
      wallet_id: creditResult.wallet?.walletId || walletId,
      amount: verifiedAmount,
      fee: 0,
      currency: "NGN",
      account_number: accountNumber || undefined,
      bank_name: "PalmPay",
      channel: "VIRTUAL_ACCOUNT",
      status: "VERIFIED",
      raw_webhook_payload: JSON.stringify(payload),
      verified_at: nowIso,
    }).catch(() => {});

    // Mark any previously unmatched entries as resolved in Turso
    await UnmatchedPaymentRepository.markResolved(
      uniquePaymentKey,
      "SYSTEM_RECONCILER",
      `Matched and credited ₦${verifiedAmount.toLocaleString()} to user ${matchedUser.uid}`,
      matchedUser.uid
    ).catch(() => {});

    if (effectiveRef && effectiveRef !== uniquePaymentKey && !effectiveRef.startsWith("SL-")) {
      await UnmatchedPaymentRepository.markResolved(
        effectiveRef,
        "SYSTEM_RECONCILER",
        `Matched and credited ₦${verifiedAmount.toLocaleString()} to user ${matchedUser.uid}`,
        matchedUser.uid
      ).catch(() => {});
    }

    await AuditLogRepository.recordLog({
      user_id: matchedUser.uid,
      action: "WALLET_DEPOSIT_CREDITED",
      resource_type: "WALLET",
      resource_id: uniquePaymentKey,
      status: "SUCCESS",
      details: `Verified and credited ₦${verifiedAmount.toLocaleString()} via ${providerName} (Ref: ${uniquePaymentKey})`,
    }).catch(() => {});

    // Notify customer in real-time via Turso
    try {
      await createNotification({
        userId: matchedUser.uid,
        userEmail: matchedUser.email,
        title: "Wallet Credited Successfully",
        message: `Your bank transfer deposit of ${formatNaira(verifiedAmount, true)} has been verified and credited to your wallet balance.`,
        type: "WALLET_FUNDING",
        reference: uniquePaymentKey,
        read: false,
      });
    } catch {}

    const newBalance = creditResult.wallet?.balance ?? creditResult.wallet?.currentBalance ?? verifiedAmount;

    return {
      success: true,
      code: "PAYMENT_VERIFIED_AND_CREDITED",
      message: `Successfully verified payment and credited ${formatNaira(verifiedAmount, true)} to wallet.`,
      record: reconciliationRecord,
      userId: matchedUser.uid,
      userEmail: matchedUser.email,
      walletBalance: newBalance,
      transaction: creditResult.transaction,
    };
  }

  /**
   * Super Admin Helper: Get All Reconciliation Records from Turso
   */
  static async getReconciliationRecords(
    _db?: any,
    filters?: {
      status?: string;
      provider?: string;
      search?: string;
    }
  ): Promise<ReconciliationRecord[]> {
    const rows = await ReconciliationRepository.listFiltered({
      status: filters?.status,
      provider: filters?.provider,
      limit: 500,
    }).catch(() => []);

    let mapped: ReconciliationRecord[] = (rows || []).map((r: any) => {
      let verRes: any = {};
      try {
        verRes = r.verification_result ? JSON.parse(r.verification_result) : {};
      } catch {}
      let rawPay: any = undefined;
      try {
        rawPay = r.raw_payload ? JSON.parse(r.raw_payload) : undefined;
      } catch {}
      return {
        id: r.id,
        paymentReference: r.payment_reference,
        providerTransactionId: r.provider_transaction_id || r.payment_reference,
        provider: r.provider,
        amount: Number(r.amount || 0),
        accountNumber: r.account_number || "N/A",
        status: (r.status || "PENDING") as PaymentState,
        userId: r.user_id || "UNMATCHED",
        userEmail: verRes?.userEmail || "",
        walletId: r.wallet_id || "N/A",
        date: r.created_at,
        verificationResult: verRes,
        rawPayload: rawPay,
        createdAt: r.created_at,
        updatedAt: r.updated_at || r.created_at,
      };
    });

    if (filters?.search) {
      const q = filters.search.toLowerCase();
      mapped = mapped.filter(
        (r) =>
          r.paymentReference.toLowerCase().includes(q) ||
          r.providerTransactionId.toLowerCase().includes(q) ||
          r.userEmail.toLowerCase().includes(q) ||
          r.userId.toLowerCase().includes(q)
      );
    }

    return mapped;
  }
}
