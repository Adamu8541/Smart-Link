/**
 * Server Wallet Engine - Core Payment & Wallet Service Module
 * 100% Turso-backed ACID balance updates, validation, hold/release, reversals, and ledger logging.
 */

import crypto from "crypto";
import { WalletDbRecord } from "./walletsStore";
import * as usersStore from "./usersStore";
import { formatNaira } from "../utils/formatUtils";
import {
  UserRepository,
  WalletRepository,
  TransactionRepository,
  AuditLogRepository,
  AtomicWalletOperations,
} from "../../server/turso/repositories/index";
import { executeTurso } from "../../server/turso/client";

export type { WalletDbRecord };

export interface WalletTxRecord {
  id: string;
  transactionId: string;
  reference: string;
  userId: string;
  userEmail?: string;
  serviceName: string;
  amount: number;
  fee?: number;
  walletBalanceBefore: number;
  walletBalanceAfter: number;
  status: "SUCCESS" | "FAILED" | "PENDING" | "REVERSED";
  provider: string;
  description: string;
  createdAt: string;
  updatedAt: string;
  type?: string;
  recipientDetails?: string;
  idempotencyKey?: string;
  currency?: "NGN";
  providerReference?: string;
  rawResponse?: any;
  token?: string;
  units?: string;
  pins?: string;
}

export interface WalletEngineValidationResult {
  valid: boolean;
  error?: string;
  errorCode?: "INSUFFICIENT_BALANCE" | "WALLET_NOT_FOUND" | "WALLET_SUSPENDED" | "SERVER_ERROR" | "NETWORK_ERROR" | "UNKNOWN_ERROR";
  wallet?: WalletDbRecord;
  availableBalance?: number;
}

function mapTursoWalletToRecord(w: any): WalletDbRecord {
  const bal = Number(w.balance ?? 0);
  const held = Number(w.held_balance ?? 0);
  const status = (String(w.status || "ACTIVE").toUpperCase() || "ACTIVE") as WalletDbRecord["status"];
  const updatedAt = String(w.updated_at || new Date().toISOString());
  return {
    userId: String(w.user_id),
    walletId: String(w.wallet_id || w.id || `wal_${w.user_id}`),
    balance: bal,
    currentBalance: bal,
    heldBalance: held,
    totalCredits: Number(w.total_credits ?? bal),
    totalDebits: Number(w.total_debits ?? 0),
    status,
    walletStatus: status,
    currency: "NGN" as const,
    createdAt: String(w.created_at || updatedAt),
    updatedAt,
    lastUpdated: updatedAt,
  };
}

function mapTursoTxToRecord(t: any, userEmail = ""): WalletTxRecord {
  const id = String(t.id || t.transaction_id);
  const txId = String(t.transaction_id || id);
  return {
    id,
    transactionId: txId,
    reference: String(t.reference || id),
    userId: String(t.user_id),
    userEmail: userEmail || t.recipient_details || "",
    serviceName: String(t.service_name || t.description || t.service_type || "Transaction"),
    amount: Number(t.amount || 0),
    currency: "NGN",
    fee: Number(t.fee || 0),
    walletBalanceBefore: Number(t.wallet_balance_before ?? 0),
    walletBalanceAfter: Number(t.wallet_balance_after ?? 0),
    status: String(t.status || "SUCCESS").toUpperCase() as WalletTxRecord["status"],
    provider: String(t.provider || "SmartLink System"),
    description: String(t.description || t.service_name || ""),
    createdAt: String(t.created_at || new Date().toISOString()),
    updatedAt: String(t.updated_at || t.created_at || new Date().toISOString()),
    type: String(t.service_type || t.service_category || "WALLET"),
    recipientDetails: t.recipient_details || undefined,
    idempotencyKey: t.idempotency_key || t.reference || undefined,
    providerReference: t.provider_reference || undefined,
    rawResponse: t.raw_response || undefined,
    token: t.token || undefined,
    units: t.units || undefined,
    pins: t.pins || undefined,
  };
}

export class ServerWalletEngine {
  /**
   * Resolves canonical user and ensures wallet row exists strictly in Turso SQL.
   */
  static async getOrCreateWallet(_db: any, userId: string): Promise<WalletDbRecord | null> {
    if (!userId) return null;

    let tursoUser: any = null;
    try {
      tursoUser = (await UserRepository.findByUid(userId)) || (await UserRepository.findByEmail(userId));
    } catch {}

    const primaryUid = String(tursoUser?.uid || userId).trim();

    let tursoWallet: any = null;
    try {
      tursoWallet = await WalletRepository.findByUserId(primaryUid);
    } catch (tErr) {
      console.warn("[ServerWalletEngine] Turso wallet lookup note:", tErr);
    }

    if (tursoWallet) {
      const record = mapTursoWalletToRecord(tursoWallet);
      if (tursoUser && Number(tursoUser.wallet_balance ?? 0) !== record.balance) {
        UserRepository.updateBalance(primaryUid, record.balance).catch(() => {});
      }
      return record;
    }

    // If user does not exist in Turso users yet, cannot satisfy FK wallets.user_id -> users(uid)
    if (!tursoUser) {
      const storeUser = await usersStore.getUserByUid(userId) || await usersStore.getUserByEmail(userId);
      if (!storeUser) return null;
      tursoUser = storeUser;
    }

    const canonicalUid = String(tursoUser.uid || primaryUid);
    const initialBal = Math.max(0, Number(tursoUser.wallet_balance ?? tursoUser.walletBalance ?? 0));
    const now = new Date().toISOString();
    const walletStatus = String(tursoUser.status || "ACTIVE").toUpperCase() === "SUSPENDED" ? "SUSPENDED" : "ACTIVE";
    const walletId = `wal_${canonicalUid}`;

    try {
      const created = await WalletRepository.create({
        id: walletId,
        wallet_id: walletId,
        user_id: canonicalUid,
        currency: "NGN",
        balance: initialBal,
        held_balance: 0,
        total_credits: initialBal,
        total_debits: 0,
        status: walletStatus as "ACTIVE" | "SUSPENDED" | "FROZEN",
      });
      return mapTursoWalletToRecord(created);
    } catch {
      const existing = await WalletRepository.findByUserId(canonicalUid);
      if (existing) return mapTursoWalletToRecord(existing);
      return {
        userId: canonicalUid,
        walletId,
        balance: initialBal,
        currentBalance: initialBal,
        heldBalance: 0,
        totalCredits: initialBal,
        totalDebits: 0,
        status: walletStatus,
        walletStatus,
        currency: "NGN",
        createdAt: now,
        updatedAt: now,
        lastUpdated: now,
      };
    }
  }

  /**
   * Validate wallet before performing a debit or purchase operation strictly via Turso.
   */
  static async validateWalletForPurchase(db: any, userId: string, amountRequired: number): Promise<WalletEngineValidationResult> {
    try {
      if (!userId) {
        return { valid: false, error: "User ID is required for wallet validation.", errorCode: "WALLET_NOT_FOUND" };
      }
      const amt = parseFloat(String(amountRequired));
      if (isNaN(amt) || !isFinite(amt) || amt <= 0) {
        return { valid: false, error: "Invalid purchase amount requested.", errorCode: "SERVER_ERROR" };
      }

      const wallet = await this.getOrCreateWallet(db, userId);
      if (!wallet) {
        return { valid: false, error: "Wallet not found for user.", errorCode: "WALLET_NOT_FOUND" };
      }

      if (wallet.status !== "ACTIVE" && wallet.walletStatus !== "ACTIVE") {
        return { valid: false, error: "Your wallet is currently suspended or locked.", errorCode: "WALLET_SUSPENDED", wallet };
      }

      const balance = Number(wallet.balance || 0);
      const held = Number(wallet.heldBalance || 0);
      const available = Math.max(0, balance - held);

      if (available < amt) {
        return {
          valid: false,
          error: `Insufficient wallet balance. Available: ${formatNaira(available, true)}, Required: ${formatNaira(amt, true)}.`,
          errorCode: "INSUFFICIENT_BALANCE",
          wallet,
          availableBalance: available,
        };
      }

      return { valid: true, wallet, availableBalance: available };
    } catch (err: any) {
      return { valid: false, error: err?.message || "Server error during wallet validation.", errorCode: "SERVER_ERROR" };
    }
  }

  /**
   * Atomically credit user wallet inside Turso ACID transaction and record ledger + transaction + audit log.
   */
  static async creditWallet(_db: any, params: {
    userId: string;
    amount: number;
    serviceName?: string;
    reference?: string;
    provider?: string;
    providerReference?: string;
    description?: string;
    recipientDetails?: string;
    type?: string;
    idempotencyKey?: string;
    fee?: number;
    rawPayload?: any;
  }) {
    const {
      userId,
      amount,
      serviceName = "Wallet Top-up",
      reference,
      provider = "SmartLink System",
      providerReference,
      description,
      recipientDetails,
      type = "WALLET_FUNDING",
      idempotencyKey,
      fee = 0,
      rawPayload,
    } = params;

    const amt = parseFloat(String(amount));
    const parsedFee = parseFloat(String(fee ?? 0));
    if (isNaN(amt) || !isFinite(amt) || amt <= 0) {
      throw new Error("Invalid credit amount. Amount must be a positive number greater than zero.");
    }
    if (isNaN(parsedFee) || !isFinite(parsedFee) || parsedFee < 0) {
      throw new Error("Invalid fee value.");
    }

    const ref = (reference || idempotencyKey || `SML-CRD-${crypto.randomBytes(6).toString("hex").toUpperCase()}`).trim();
    const cleanIdem = (idempotencyKey || ref).trim();
    const tursoUser = (await UserRepository.findByUid(userId)) || (await UserRepository.findByEmail(userId));
    const canonicalUserId = tursoUser?.uid || userId;

    const atomicResult = await AtomicWalletOperations.creditWalletAtomic({
      userId: canonicalUserId,
      amount: amt,
      reference: ref,
      idempotencyKey: cleanIdem,
      serviceName,
      serviceCategory: "WALLET",
      serviceType: type || "WALLET_FUNDING",
      provider,
      providerReference: providerReference || ref,
      description: description || `Wallet Credited ${formatNaira(amt, true)} via ${serviceName}`,
      fee: parsedFee,
      recipientDetails: recipientDetails || tursoUser?.email || undefined,
      rawPayload: rawPayload ? (typeof rawPayload === "string" ? rawPayload : JSON.stringify(rawPayload)) : undefined,
      metadata: { type, recipientDetails },
    });

    await AuditLogRepository.recordLog({
      id: `aud_${atomicResult.txId}`,
      user_id: atomicResult.userId,
      action: "WALLET_TRANSACTION",
      resource_type: "WALLET_CREDIT",
      resource_id: atomicResult.txId,
      status: "SUCCESS",
      details: `Wallet Credited ₦${amt.toLocaleString()} via ${serviceName}. Ref: ${ref}. New Balance: ₦${atomicResult.newBalance.toLocaleString()}`,
    }).catch(() => {});

    const updatedWallet = await this.getOrCreateWallet(null, atomicResult.userId);
    const txResult = mapTursoTxToRecord(atomicResult.transaction, tursoUser?.email || "");

    return {
      success: true,
      wallet: updatedWallet || {
        userId: atomicResult.userId,
        walletId: atomicResult.walletId,
        balance: atomicResult.newBalance,
        currentBalance: atomicResult.newBalance,
        heldBalance: 0,
        currency: "NGN",
        status: "ACTIVE",
        walletStatus: "ACTIVE",
        createdAt: atomicResult.transaction.created_at,
        updatedAt: atomicResult.transaction.updated_at,
        lastUpdated: atomicResult.transaction.updated_at,
      },
      transaction: txResult,
    };
  }

  /**
   * Atomically debit user wallet inside Turso ACID transaction with strict overdraft guard.
   */
  static async debitWallet(_db: any, params: {
    userId: string;
    amount: number;
    serviceName?: string;
    reference?: string;
    provider?: string;
    description?: string;
    recipientDetails?: string;
    type?: string;
    idempotencyKey?: string;
    providerReference?: string;
    rawResponse?: any;
    token?: string;
    units?: string;
    pins?: string;
    fee?: number;
  }) {
    const {
      userId,
      amount,
      serviceName = "Service Payment",
      reference,
      provider = "SmartLink System",
      description,
      recipientDetails,
      type = "SERVICE_PAYMENT",
      idempotencyKey,
      providerReference,
      rawResponse,
      token,
      units,
      pins,
      fee = 0,
    } = params;

    const amt = parseFloat(String(amount));
    const parsedFee = parseFloat(String(fee ?? 0));
    if (isNaN(amt) || !isFinite(amt) || amt <= 0) {
      throw new Error("Invalid debit amount. Amount must be a positive number greater than zero.");
    }
    if (isNaN(parsedFee) || !isFinite(parsedFee) || parsedFee < 0) {
      throw new Error("Invalid fee amount.");
    }

    const ref = (reference || idempotencyKey || `SML-DBT-${crypto.randomBytes(6).toString("hex").toUpperCase()}`).trim();
    const tursoUser = (await UserRepository.findByUid(userId)) || (await UserRepository.findByEmail(userId));
    const canonicalUserId = tursoUser?.uid || userId;
    const rawRespStr = rawResponse ? (typeof rawResponse === "string" ? rawResponse : JSON.stringify(rawResponse)) : undefined;

    const atomicResult = await AtomicWalletOperations.debitWalletAtomic({
      userId: canonicalUserId,
      amount: amt,
      reference: ref,
      idempotencyKey: (idempotencyKey || ref).trim(),
      serviceName,
      serviceCategory: "SERVICES",
      serviceType: type || "SERVICE_PAYMENT",
      provider,
      providerReference,
      description: description || `Payment for ${serviceName}`,
      fee: parsedFee,
      recipientDetails: recipientDetails || tursoUser?.email || undefined,
      rawResponse: rawRespStr,
      metadata: { type, recipientDetails, token, units, pins },
    });

    if (token || units || pins) {
      await TransactionRepository.updateFields(atomicResult.txId, {
        token: token ?? null,
        units: units ?? null,
        pins: pins ?? null,
      }).catch(() => {});
    }

    await AuditLogRepository.recordLog({
      id: `aud_${atomicResult.txId}`,
      user_id: atomicResult.userId,
      action: "WALLET_TRANSACTION",
      resource_type: "WALLET_DEBIT",
      resource_id: atomicResult.txId,
      status: "SUCCESS",
      details: `Wallet Debited ₦${amt.toLocaleString()} for ${serviceName}. Ref: ${ref}. New Balance: ₦${atomicResult.newBalance.toLocaleString()}`,
    }).catch(() => {});

    const updatedWallet = await this.getOrCreateWallet(null, atomicResult.userId);
    const txResult = mapTursoTxToRecord(
      { ...atomicResult.transaction, token, units, pins },
      tursoUser?.email || ""
    );

    return {
      success: true,
      wallet: updatedWallet || {
        userId: atomicResult.userId,
        walletId: atomicResult.walletId,
        balance: atomicResult.newBalance,
        currentBalance: atomicResult.newBalance,
        heldBalance: 0,
        currency: "NGN",
        status: "ACTIVE",
        walletStatus: "ACTIVE",
        createdAt: atomicResult.transaction.created_at,
        updatedAt: atomicResult.transaction.updated_at,
        lastUpdated: atomicResult.transaction.updated_at,
      },
      transaction: txResult,
    };
  }

  /**
   * Place a temporary hold on wallet balance inside Turso ACID transaction.
   */
  static async holdWalletBalance(_db: any, params: {
    userId: string;
    amount: number;
    serviceName: string;
    reference?: string;
    provider?: string;
    description?: string;
  }) {
    const { userId, amount, serviceName, reference, provider = "SmartLink Escrow Engine", description } = params;
    const amt = parseFloat(String(amount));
    if (isNaN(amt) || !isFinite(amt) || amt <= 0) {
      throw new Error("Invalid hold amount.");
    }

    const ref = (reference || `SML-HLD-${crypto.randomBytes(4).toString("hex").toUpperCase()}`).trim();
    const res = await AtomicWalletOperations.holdBalanceAtomic({
      userId,
      amount: amt,
      reference: ref,
      serviceName,
      provider,
      description: description || `Held ${formatNaira(amt)} for ${serviceName}`,
    });

    const wallet = await this.getOrCreateWallet(null, res.transaction.user_id);
    const tx = mapTursoTxToRecord(res.transaction);
    return { wallet, transaction: tx };
  }

  /**
   * Release held balance inside Turso ACID transaction (either commit debit on success or unhold on failure).
   */
  static async releaseHeldBalance(_db: any, params: {
    userId: string;
    reference?: string;
    transactionId?: string;
    commitDebit: boolean;
  }) {
    const res = await AtomicWalletOperations.releaseHoldAtomic(params);
    const wallet = await this.getOrCreateWallet(null, res.transaction.user_id);
    const tx = mapTursoTxToRecord(res.transaction);
    return { wallet, transaction: tx };
  }

  /**
   * Reverse a completed transaction safely inside Turso ACID transaction.
   */
  static async reverseTransaction(_db: any, params: {
    userId: string;
    transactionId: string;
    reason?: string;
  }) {
    const res = await AtomicWalletOperations.reverseTransactionAtomic(params);

    await AuditLogRepository.recordLog({
      id: `aud_${res.reversalTransaction.id}`,
      user_id: res.reversalTransaction.user_id,
      action: "WALLET_TRANSACTION",
      resource_type: "WALLET_REVERSAL",
      resource_id: res.reversalTransaction.id,
      status: "SUCCESS",
      details: `Wallet Reversal ₦${Number(res.reversalTransaction.amount || 0).toLocaleString()} for Tx #${res.originalTransaction.reference}. Reason: ${params.reason || "Service reversal"}. New Balance: ₦${res.newBalance.toLocaleString()}`,
    }).catch(() => {});

    const wallet = await this.getOrCreateWallet(null, res.reversalTransaction.user_id);
    return {
      wallet,
      originalTransaction: mapTursoTxToRecord(res.originalTransaction),
      reversalTransaction: mapTursoTxToRecord(res.reversalTransaction),
    };
  }

  /**
   * Fetch transaction history for a user strictly from Turso SQL.
   */
  static async getTransactionHistory(_db: any, userId: string, filters?: { limit?: number; offset?: number; type?: string; status?: string }) {
    if (!userId) return [];
    const tursoRes = await TransactionRepository.listFiltered({
      userId,
      status: filters?.status,
      type: filters?.type,
      limit: filters?.limit || 100,
      offset: filters?.offset || 0,
    });
    return (tursoRes.transactions || []).map((t) => mapTursoTxToRecord(t));
  }

  /**
   * Get authoritative wallet balance directly from Turso SQL.
   */
  static async getWalletBalance(db: any, userId: string) {
    if (!userId) return { error: "User ID required" };

    const wallet = await ServerWalletEngine.getOrCreateWallet(db, userId);
    if (wallet) {
      const balance = Number(wallet.balance ?? wallet.currentBalance ?? 0);
      const held = Number(wallet.heldBalance || 0);
      return {
        balance,
        currentBalance: balance,
        availableBalance: Math.max(0, balance - held),
        heldBalance: held,
        currency: wallet.currency || "NGN",
        userId: wallet.userId || userId,
        status: wallet.status || "ACTIVE",
        walletStatus: wallet.walletStatus || wallet.status || "ACTIVE",
        updatedAt: wallet.updatedAt || new Date().toISOString(),
      };
    }

    // Fallback check directly in Turso wallets table if getOrCreateWallet returned null
    try {
      const row = await WalletRepository.findByUserId(userId);
      if (row) {
        const balance = Number(row.balance || 0);
        const held = Number(row.held_balance || 0);
        return {
          balance,
          currentBalance: balance,
          availableBalance: Math.max(0, balance - held),
          heldBalance: held,
          currency: row.currency || "NGN",
          userId: row.user_id || userId,
          status: row.status || "ACTIVE",
          walletStatus: row.status || "ACTIVE",
          updatedAt: row.updated_at || new Date().toISOString(),
        };
      }
    } catch {}

    return { balance: 0, currentBalance: 0, availableBalance: 0, heldBalance: 0, currency: "NGN", userId, status: "ACTIVE", walletStatus: "ACTIVE" };
  }

  /**
   * Validate wallet balance for a purchase amount.
   */
  static async validateWallet(db: any, userId: string, amount: number) {
    const valResult = await ServerWalletEngine.validateWalletForPurchase(db, userId, amount);
    if (valResult.valid) {
      return {
        valid: true,
        balance: valResult.availableBalance ?? 0,
        availableBalance: valResult.availableBalance ?? 0,
        required: amount,
        wallet: valResult.wallet,
      };
    }
    const balInfo = await ServerWalletEngine.getWalletBalance(db, userId);
    const balance = balInfo.availableBalance ?? balInfo.balance ?? 0;
    if (balance >= amount && valResult.errorCode !== "WALLET_SUSPENDED") {
      return {
        valid: true,
        balance,
        availableBalance: balance,
        required: amount,
      };
    }
    return {
      valid: false,
      balance: valResult.availableBalance ?? balance,
      availableBalance: valResult.availableBalance ?? balance,
      required: amount,
      error: valResult.error || "Insufficient wallet balance.",
      message: valResult.error || "Insufficient wallet balance.",
      errorCode: valResult.errorCode || "INSUFFICIENT_BALANCE",
      wallet: valResult.wallet,
    };
  }
}
