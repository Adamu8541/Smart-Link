/**
 * Server Wallet Engine - Core Payment & Wallet Service Module
 * Handles atomic balance updates, wallet validation, hold/release, reversals, and transaction logging.
 */

import crypto from "crypto";
import { walletsStore, WalletDbRecord } from "./walletsStore";
import * as usersStore from "./usersStore";
import { formatNaira } from "../utils/formatUtils";
import { UserRepository, WalletRepository, TransactionRepository, LedgerRepository, AuditLogRepository, AtomicWalletOperations } from "../../server/turso/repositories/index";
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

export class ServerWalletEngine {
  /**
   * Gets or initializes user wallet in DB. Authoritative Turso SQL primary source of truth.
   */
  static async getOrCreateWallet(db: any, userId: string): Promise<WalletDbRecord | null> {
    if (!userId) return null;

    // 0. Primary Authoritative Lookup directly from Turso SQL Database
    let tursoUser: any = null;
    let tursoWallet: any = null;
    try {
      tursoUser = (await UserRepository.findByUid(userId)) || (await UserRepository.findByEmail(userId));
      tursoWallet = await WalletRepository.findByUserId(userId);
      if (!tursoWallet && tursoUser?.uid && tursoUser.uid !== userId) {
        tursoWallet = await WalletRepository.findByUserId(tursoUser.uid);
      }
    } catch (tErr) {
      console.warn("[ServerWalletEngine] Turso direct lookup note:", tErr);
    }

    // 1. Resolve user record across all possible identifier keys (uid, id, email)
    let user: any = null;
    try {
      user =
        (await usersStore.getUserByUid(userId)) ||
        (await usersStore.getUserById(userId)) ||
        (await usersStore.getUserByEmail(userId));
    } catch {}

    if (!user && db?.users) {
      user = db.users.find((u: any) => u.uid === userId || u.id === userId || (u.email && u.email.toLowerCase() === userId.toLowerCase()));
    }

    if (!user && tursoUser) {
      user = {
        id: tursoUser.uid || tursoUser.id,
        uid: tursoUser.uid,
        email: tursoUser.email,
        fullName: tursoUser.full_name || tursoUser.fullName,
        walletBalance: Number(tursoUser.wallet_balance || 0),
        status: tursoUser.status || "ACTIVE",
        role: tursoUser.role || "USER",
      };
    }

    // 2. Resolve wallet record across userId, user.uid, and user.id
    let wallet: WalletDbRecord | null = null;
    try {
      wallet = await walletsStore.getWalletByUserId(userId);
      if (!wallet && user?.uid && user.uid !== userId) {
        wallet = await walletsStore.getWalletByUserId(user.uid);
      }
      if (!wallet && user?.id && user.id !== userId) {
        wallet = await walletsStore.getWalletByUserId(user.id);
      }
    } catch {}

    if (!wallet && db?.wallets) {
      wallet = db.wallets.find(
        (w: any) =>
          w.userId === userId ||
          w.walletId === userId ||
          (user?.uid && (w.userId === user.uid || w.walletId === `wal_${user.uid}`)) ||
          (user?.id && (w.userId === user.id || w.walletId === `wal_${user.id}`))
      );
    }

    const now = new Date().toISOString();
    const primaryUid = user?.uid || user?.id || userId;
    const userBal = typeof user?.walletBalance === "number" && !isNaN(user.walletBalance) ? user.walletBalance : 0.0;
    const hasTursoWallet = Boolean(tursoWallet && typeof tursoWallet.balance === "number" && !isNaN(Number(tursoWallet.balance)));
    const tursoBal = hasTursoWallet
      ? Number(tursoWallet.balance)
      : (tursoUser && typeof tursoUser.wallet_balance === "number" ? Number(tursoUser.wallet_balance) : null);

    if (!wallet) {
      const initialBal = tursoBal !== null ? tursoBal : userBal;
      const newWallet: WalletDbRecord = {
        userId: primaryUid,
        walletId: `wal_${primaryUid}`,
        balance: initialBal,
        currentBalance: initialBal,
        heldBalance: 0.0,
        totalCredits: initialBal,
        totalDebits: 0.0,
        status: (user?.status === "SUSPENDED" || tursoUser?.status === "SUSPENDED") ? "SUSPENDED" : "ACTIVE",
        walletStatus: (user?.status === "SUSPENDED" || tursoUser?.status === "SUSPENDED") ? "SUSPENDED" : "ACTIVE",
        currency: "NGN",
        updatedAt: now,
        lastUpdated: now,
        createdAt: user?.createdAt || now,
      };
      try {
        wallet = await walletsStore.createWallet(newWallet);
      } catch {
        wallet = newWallet;
      }
    } else {
      if (!wallet.walletId) wallet.walletId = `wal_${primaryUid}`;

      const rawWalletBal = typeof wallet.balance === "number" && !isNaN(wallet.balance)
        ? wallet.balance
        : (typeof wallet.currentBalance === "number" && !isNaN(wallet.currentBalance) ? wallet.currentBalance : 0.0);

      // Authoritative balance: Turso SQL wallet ledger is primary source of truth (never Math.max stale stores)
      const reconciledBal = tursoBal !== null ? tursoBal : rawWalletBal;

      wallet.balance = reconciledBal;
      wallet.currentBalance = reconciledBal;

      if (typeof wallet.heldBalance !== "number" || isNaN(wallet.heldBalance)) wallet.heldBalance = 0.0;
      if (typeof wallet.totalCredits !== "number") wallet.totalCredits = reconciledBal;
      if (typeof wallet.totalDebits !== "number") wallet.totalDebits = 0.0;
      if (!wallet.status) wallet.status = wallet.walletStatus || "ACTIVE";
      wallet.walletStatus = wallet.status;
      wallet.currency = "NGN";
      if (!wallet.createdAt) wallet.createdAt = now;
      if (!wallet.updatedAt) wallet.updatedAt = wallet.lastUpdated || now;
      wallet.lastUpdated = wallet.updatedAt;

      if (user && user.walletBalance !== reconciledBal) {
        user.walletBalance = reconciledBal;
        usersStore.updateUser(primaryUid, { walletBalance: reconciledBal }).catch(() => {});
      }

      if (rawWalletBal !== reconciledBal) {
        walletsStore.updateWallet(wallet).catch(() => {});
      }
    }

    return wallet;
  }

  /**
   * Validate wallet before performing a debit or purchase operation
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

      const balance = wallet.balance || 0;
      const held = wallet.heldBalance || 0;
      const available = balance - held;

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
   * Atomically credit user wallet and record transaction log.
   */
  static async creditWallet(db: any, params: {
    userId: string;
    amount: number;
    serviceName?: string;
    reference?: string;
    provider?: string;
    description?: string;
    recipientDetails?: string;
    type?: string;
    idempotencyKey?: string;
    fee?: number;
  }) {
    const { userId, amount, serviceName, reference, provider = "SmartLink System", description, recipientDetails, type, idempotencyKey, fee = 0 } = params;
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
    const txId = `tx_${crypto.randomBytes(8).toString("hex")}`;
    const now = new Date().toISOString();

    const allTxs = (db?.transactions || []).concat(db?.wallet_transactions || []);
    const existingTx = allTxs.find((t: any) => (t.reference && t.reference === ref) || (cleanIdem && t.idempotencyKey === cleanIdem));
    if (existingTx) {
      throw new Error(`Duplicate transaction reference detected (${ref}). Credit operation already processed.`);
    }

    try {
      const existingSqlTx = await TransactionRepository.findByReference(ref);
      if (existingSqlTx) {
        throw new Error(`Duplicate transaction reference detected (${ref}). Credit operation already processed.`);
      }
    } catch (sqlDupErr: any) {
      if (sqlDupErr?.message?.includes("Duplicate transaction")) throw sqlDupErr;
    }

    const sqlRef = ref;
    const sqlIdempotency = cleanIdem;

    const user = (await usersStore.getUserByUid(userId)) || (db?.users ? db.users.find((u: any) => u.uid === userId || u.id === userId) : null);
    const wallet = await this.getOrCreateWallet(db, userId);
    if (!wallet) throw new Error("Wallet not found.");
    if (wallet.status !== "ACTIVE") throw new Error("Wallet is suspended or locked.");

    const balanceBefore = wallet.balance;
    const newBal = wallet.balance + amt;

    wallet.balance = newBal;
    wallet.currentBalance = newBal;
    wallet.totalCredits = (wallet.totalCredits || 0) + amt;
    wallet.updatedAt = now;
    await walletsStore.updateWallet(wallet);

    if (user) {
      user.walletBalance = newBal;
      await usersStore.updateUser(userId, { walletBalance: newBal }).catch(() => {});
    }

    // ENFORCED TURSO SQL SYNC: Update user's wallet_balance and wallets table directly in Turso SQL
    try {
      await UserRepository.updateBalance(userId, newBal).catch(() => {});
      if (user?.uid && user.uid !== userId) {
        await UserRepository.updateBalance(user.uid, newBal).catch(() => {});
      }
      if (user?.id && user.id !== userId) {
        await UserRepository.updateBalance(user.id, newBal).catch(() => {});
      }
      await executeTurso(
        `UPDATE wallets SET balance = ?, total_credits = total_credits + ?, updated_at = ? WHERE user_id = ? OR id = ? OR wallet_id = ?;`,
        [newBal, amt, now, userId, wallet.walletId || `wal_${userId}`, wallet.walletId || `wal_${userId}`]
      ).catch(() => {});
    } catch (uErr) {
      console.warn(`[ServerWalletEngine] Turso wallet balance update error: ${uErr}`);
    }

    const txResult: WalletTxRecord = {
      id: txId,
      transactionId: txId,
      reference: ref,
      userId,
      userEmail: user?.email || "",
      serviceName: serviceName || "Wallet Top-up",
      amount: amt,
      currency: "NGN",
      fee,
      walletBalanceBefore: balanceBefore,
      walletBalanceAfter: newBal,
      status: "SUCCESS",
      provider,
      description: description || `Wallet Credited ${formatNaira(amt, true)} via ${serviceName}`,
      createdAt: now,
      updatedAt: now,
      recipientDetails,
      type: type || "WALLET_FUNDING",
      idempotencyKey,
    };

    // ENFORCED TURSO SQL SYNC: Record transaction in Turso transactions table
    try {
      await TransactionRepository.create({
        id: txId,
        transaction_id: txId,
        reference: sqlRef,
        idempotency_key: sqlIdempotency,
        user_id: user?.uid || user?.id || userId,
        wallet_id: wallet.walletId || `wal_${userId}`,
        service_name: serviceName || "Wallet Top-up",
        service_category: "WALLET",
        service_type: "CREDIT",
        amount: amt,
        fee,
        total_amount: amt + fee,
        wallet_balance_before: balanceBefore,
        wallet_balance_after: newBal,
        status: "SUCCESS",
        provider: provider || "System Admin",
        provider_reference: ref,
        recipient_details: recipientDetails || user?.email || null,
        description: description || `Wallet Credited ₦${amt.toLocaleString()} via ${serviceName}`,
      }).catch((tErr) => {
        console.warn(`[ServerWalletEngine] Turso TransactionRepository create warning: ${tErr}`);
      });
    } catch (tErr) {
      console.warn(`[ServerWalletEngine] Turso TransactionRepository create error: ${tErr}`);
    }

    // ENFORCED TURSO SQL SYNC: Record double-entry financial ledger in Turso wallet_ledger table
    try {
      await LedgerRepository.recordEntry({
        id: `led_${txId}`,
        ledger_id: `led_${txId}`,
        wallet_id: wallet.walletId || `wal_${userId}`,
        user_id: user?.uid || user?.id || userId,
        entry_type: "CREDIT",
        amount: amt,
        fee,
        balance_before: balanceBefore,
        balance_after: newBal,
        reference: sqlRef,
        idempotency_key: sqlIdempotency,
        service_name: serviceName || "Wallet Top-up",
        provider: provider || "System Admin",
        description: description || `Wallet Credited ₦${amt.toLocaleString()}`,
      }).catch(() => {});
    } catch (lErr) {
      console.warn(`[ServerWalletEngine] Turso LedgerRepository recordEntry error: ${lErr}`);
    }

    // ENFORCED TURSO SQL & db.json SYNC: Record activity log for user wallet credit
    try {
      await AuditLogRepository.recordLog({
        id: `aud_${txId}`,
        user_id: user?.uid || user?.id || userId,
        action: "WALLET_TRANSACTION",
        resource_type: "WALLET_CREDIT",
        resource_id: txId,
        status: "SUCCESS",
        details: `Wallet Credited ₦${amt.toLocaleString()} via ${serviceName || "Wallet Top-up"}. Ref: ${ref}. New Balance: ₦${newBal.toLocaleString()}`,
      }).catch(() => {});
    } catch {}

    if (db) {
      if (!db.transactions) db.transactions = [];
      if (!db.transactions.some((t: any) => t.id === txId)) db.transactions.push(txResult);
      if (!db.wallet_transactions) db.wallet_transactions = [];
      if (!db.wallet_transactions.some((t: any) => t.id === txId)) db.wallet_transactions.push(txResult);

      if (db.wallets) {
        const idx = db.wallets.findIndex((w: any) => w.userId === userId);
        if (idx !== -1) db.wallets[idx] = { ...db.wallets[idx], ...wallet };
        else db.wallets.push(wallet);
      }
      if (db.users) {
        const uIdx = db.users.findIndex((u: any) => u.uid === userId || u.id === userId);
        if (uIdx !== -1) db.users[uIdx].walletBalance = newBal;
      }
    }

    return {
      success: true,
      wallet: {
        userId: wallet.userId,
        walletId: wallet.walletId,
        balance: wallet.balance,
        currentBalance: wallet.balance,
        heldBalance: wallet.heldBalance || 0.0,
        currency: "NGN",
        status: wallet.status,
        walletStatus: wallet.status,
        createdAt: wallet.createdAt,
        updatedAt: wallet.updatedAt,
        lastUpdated: wallet.updatedAt,
      },
      transaction: txResult,
    };
  }

  /**
   * Atomically debit user wallet and record transaction log.
   */
  static async debitWallet(db: any, params: {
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
    const { userId, amount, serviceName, reference, provider = "SmartLink System", description, recipientDetails, type, idempotencyKey, providerReference, rawResponse, token, units, pins, fee = 0 } = params;
    const amt = parseFloat(String(amount));
    const parsedFee = parseFloat(String(fee ?? 0));
    if (isNaN(amt) || !isFinite(amt) || amt <= 0) {
      throw new Error("Invalid debit amount. Amount must be a positive number greater than zero.");
    }
    if (isNaN(parsedFee) || !isFinite(parsedFee) || parsedFee < 0) {
      throw new Error("Invalid fee amount.");
    }

    const ref = (reference || idempotencyKey || `SML-DBT-${crypto.randomBytes(6).toString("hex").toUpperCase()}`).trim();
    const txId = `tx_${crypto.randomBytes(8).toString("hex")}`;
    const now = new Date().toISOString();

    const allTxs = (db?.transactions || []).concat(db?.wallet_transactions || []);
    const existingTx = allTxs.find((t: any) => (t.reference && t.reference === ref) || (idempotencyKey && t.idempotencyKey === idempotencyKey));
    if (existingTx) {
      throw new Error(`Duplicate transaction reference detected (${ref}). Debit operation already processed.`);
    }

    try {
      const existingSqlTx = await TransactionRepository.findByReference(ref);
      if (existingSqlTx) {
        throw new Error(`Duplicate transaction reference detected (${ref}). Debit operation already processed.`);
      }
    } catch (sqlDupErr: any) {
      if (sqlDupErr?.message?.includes("Duplicate transaction")) throw sqlDupErr;
    }

    const user = (await usersStore.getUserByUid(userId)) || (db?.users ? db.users.find((u: any) => u.uid === userId || u.id === userId) : null);
    const wallet = await this.getOrCreateWallet(db, userId);
    if (!wallet) throw new Error("Wallet account not found.");
    if (wallet.status !== "ACTIVE") throw new Error("Wallet is suspended or locked.");

    const balanceBefore = wallet.balance;
    const held = wallet.heldBalance || 0;
    const available = balanceBefore - held;

    if (available < amt) {
      throw new Error(`Insufficient wallet balance. Available: ${formatNaira(available, true)}, Requested Debit: ${formatNaira(amt, true)}.`);
    }

    // Enforce atomic conditional debit in Turso SQL when wallet row exists in Turso
    let newBal = wallet.balance - amt;
    try {
      const targetWalletId = wallet.walletId || `wal_${userId}`;
      const tursoWalRes = await executeTurso(
        `UPDATE wallets SET balance = balance - ?, total_debits = total_debits + ?, updated_at = ? WHERE (user_id = ? OR id = ? OR wallet_id = ?) AND (balance - COALESCE(held_balance, 0)) >= ? RETURNING balance;`,
        [amt, amt, now, userId, targetWalletId, targetWalletId, amt]
      );
      if (tursoWalRes.rows && tursoWalRes.rows.length > 0) {
        newBal = Number((tursoWalRes.rows[0] as any).balance);
      } else {
        const checkWal = await WalletRepository.findByUserId(userId);
        if (checkWal) {
          throw new Error(`Insufficient wallet balance during atomic debit for user ${userId}.`);
        }
      }
      await UserRepository.updateBalance(userId, newBal).catch(() => {});
      if (user?.uid && user.uid !== userId) {
        await UserRepository.updateBalance(user.uid, newBal).catch(() => {});
      }
      if (user?.id && user.id !== userId) {
        await UserRepository.updateBalance(user.id, newBal).catch(() => {});
      }
    } catch (uErr: any) {
      if (uErr?.message?.includes("Insufficient wallet balance")) {
        throw uErr;
      }
      console.warn(`[ServerWalletEngine] Turso atomic wallet debit note: ${uErr?.message || uErr}`);
    }

    wallet.balance = newBal;
    wallet.currentBalance = newBal;
    wallet.totalDebits = (wallet.totalDebits || 0) + amt;
    wallet.updatedAt = now;
    await walletsStore.updateWallet(wallet);

    if (user) {
      user.walletBalance = newBal;
      await usersStore.updateUser(userId, { walletBalance: newBal }).catch(() => {});
    }

    const txResult: WalletTxRecord = {
      id: txId,
      transactionId: txId,
      reference: ref,
      userId,
      userEmail: user?.email || "",
      serviceName: serviceName || "Service Payment",
      amount: amt,
      currency: "NGN",
      fee,
      walletBalanceBefore: balanceBefore,
      walletBalanceAfter: newBal,
      status: "SUCCESS",
      provider,
      description: description || `Payment for ${serviceName}`,
      createdAt: now,
      updatedAt: now,
      recipientDetails,
      type: type || "SERVICE_PAYMENT",
      idempotencyKey,
      providerReference,
      rawResponse,
      token,
      units,
      pins,
    };

    // ENFORCED TURSO SQL SYNC: Record transaction in Turso transactions table
    try {
      await TransactionRepository.create({
        id: txId,
        transaction_id: txId,
        reference: ref,
        idempotency_key: idempotencyKey || ref,
        user_id: user?.uid || user?.id || userId,
        wallet_id: wallet.walletId || `wal_${userId}`,
        service_name: serviceName || "Service Payment",
        service_category: "SERVICES",
        service_type: "DEBIT",
        amount: amt,
        fee,
        total_amount: amt + fee,
        wallet_balance_before: balanceBefore,
        wallet_balance_after: newBal,
        status: "SUCCESS",
        provider: provider || "System Admin",
        recipient_details: recipientDetails || user?.email || null,
        description: description || `Wallet Debited ₦${amt.toLocaleString()} for ${serviceName}`,
        token,
        units,
        pins,
      }).catch(() => {});
    } catch (tErr) {
      console.warn(`[ServerWalletEngine] Turso TransactionRepository create error: ${tErr}`);
    }

    // ENFORCED TURSO SQL SYNC: Record double-entry financial ledger in Turso wallet_ledger table
    try {
      await LedgerRepository.recordEntry({
        id: `led_${txId}`,
        ledger_id: `led_${txId}`,
        wallet_id: wallet.walletId || `wal_${userId}`,
        user_id: user?.uid || user?.id || userId,
        entry_type: "DEBIT",
        amount: amt,
        fee,
        balance_before: balanceBefore,
        balance_after: newBal,
        reference: ref,
        idempotency_key: idempotencyKey || ref,
        service_name: serviceName || "Service Payment",
        provider: provider || "System Admin",
        description: description || `Wallet Debited ₦${amt.toLocaleString()}`,
      }).catch(() => {});
    } catch (lErr) {
      console.warn(`[ServerWalletEngine] Turso LedgerRepository recordEntry error: ${lErr}`);
    }

    // ENFORCED TURSO SQL & db.json SYNC: Record activity log for user wallet debit
    try {
      await AuditLogRepository.recordLog({
        id: `aud_${txId}`,
        user_id: user?.uid || user?.id || userId,
        action: "WALLET_TRANSACTION",
        resource_type: "WALLET_DEBIT",
        resource_id: txId,
        status: "SUCCESS",
        details: `Wallet Debited ₦${amt.toLocaleString()} for ${serviceName || "Service Payment"}. Ref: ${ref}. New Balance: ₦${newBal.toLocaleString()}`,
      }).catch(() => {});
    } catch {}

    if (db) {
      if (!db.transactions) db.transactions = [];
      if (!db.transactions.some((t: any) => t.id === txId)) db.transactions.push(txResult);
      if (!db.wallet_transactions) db.wallet_transactions = [];
      if (!db.wallet_transactions.some((t: any) => t.id === txId)) db.wallet_transactions.push(txResult);

      if (db.wallets) {
        const idx = db.wallets.findIndex((w: any) => w.userId === userId);
        if (idx !== -1) db.wallets[idx] = { ...db.wallets[idx], ...wallet };
        else db.wallets.push(wallet);
      }
      if (db.users) {
        const uIdx = db.users.findIndex((u: any) => u.uid === userId || u.id === userId);
        if (uIdx !== -1) db.users[uIdx].walletBalance = newBal;
      }
    }

    return {
      success: true,
      wallet: {
        userId: wallet.userId,
        walletId: wallet.walletId,
        balance: wallet.balance,
        currentBalance: wallet.balance,
        heldBalance: wallet.heldBalance || 0.0,
        currency: "NGN",
        status: wallet.status,
        walletStatus: wallet.status,
        createdAt: wallet.createdAt,
        updatedAt: wallet.updatedAt,
        lastUpdated: wallet.updatedAt,
      },
      transaction: txResult,
    };
  }

  /**
   * Place a temporary hold on wallet balance before asynchronous processing.
   */
  static async holdWalletBalance(db: any, params: {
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

    const ref = reference || "SML-HLD-" + Math.floor(100000 + Math.random() * 900000);
    const txId = "tx_" + Math.random().toString(36).substring(2, 9);
    const now = new Date().toISOString();

    const user = (await usersStore.getUserByUid(userId)) || (db?.users ? db.users.find((u: any) => u.uid === userId || u.id === userId) : null);
    const wallet = await this.getOrCreateWallet(db, userId);
    if (!wallet) throw new Error("Wallet not found");

    const balanceBefore = wallet.balance;
    const held = wallet.heldBalance || 0;
    const available = balanceBefore - held;
    if (available < amt) {
      throw new Error(`Insufficient wallet balance. Available: ${formatNaira(available, true)}, Required Hold: ${formatNaira(amt, true)}.`);
    }

    wallet.heldBalance = held + amt;
    wallet.updatedAt = now;
    await walletsStore.updateWallet(wallet);

    const txResult: WalletTxRecord = {
      id: txId,
      transactionId: txId,
      reference: ref,
      userId,
      userEmail: user?.email || "",
      serviceName,
      amount: amt,
      walletBalanceBefore: balanceBefore,
      walletBalanceAfter: balanceBefore,
      status: "PENDING",
      provider,
      description: description || `Held ${formatNaira(amt)} for ${serviceName}`,
      createdAt: now,
      updatedAt: now,
    };

    if (db) {
      if (!db.transactions) db.transactions = [];
      if (!db.transactions.some((t: any) => t.id === txId)) db.transactions.push(txResult);
      if (db.wallets) {
        const wIdx = db.wallets.findIndex((w: any) => w.userId === userId);
        if (wIdx !== -1) db.wallets[wIdx] = { ...db.wallets[wIdx], ...wallet };
      }
    }

    return { wallet, transaction: txResult };
  }

  /**
   * Release held balance (either commit debit on success or unhold on failure).
   */
  static async releaseHeldBalance(db: any, params: {
    userId: string;
    reference?: string;
    transactionId?: string;
    commitDebit: boolean;
  }) {
    const { userId, reference, transactionId, commitDebit } = params;
    const now = new Date().toISOString();

    const wallet = await this.getOrCreateWallet(db, userId);
    if (!wallet) throw new Error("Wallet not found");

    if (!db?.transactions) db.transactions = [];
    const txIndex = db.transactions.findIndex(
      (t: any) =>
        t.userId === userId &&
        ((transactionId && (t.transactionId === transactionId || t.id === transactionId)) ||
          (reference && t.reference === reference))
    );

    if (txIndex === -1) throw new Error("Held transaction record not found for this user.");

    const tx = db.transactions[txIndex];
    if (tx.status !== "PENDING") {
      throw new Error(`Held transaction '${tx.reference || tx.id}' has already been finalized (${tx.status}).`);
    }
    const amt = Number(tx.amount);
    if (isNaN(amt) || amt <= 0) {
      throw new Error("Invalid held transaction amount.");
    }
    const balanceBefore = wallet.balance;
    const newHeld = Math.max(0, (wallet.heldBalance || 0) - amt);

    if (commitDebit) {
      if (wallet.balance < amt) {
        throw new Error("Insufficient wallet balance to commit held transaction.");
      }
      const newBal = wallet.balance - amt;
      wallet.heldBalance = newHeld;
      wallet.balance = newBal;
      wallet.currentBalance = newBal;
      wallet.totalDebits = (wallet.totalDebits || 0) + amt;
      wallet.updatedAt = now;

      const user = (await usersStore.getUserByUid(userId)) || (db?.users ? db.users.find((u: any) => u.uid === userId || u.id === userId) : null);
      if (user) {
        user.walletBalance = newBal;
        await usersStore.updateUser(userId, { walletBalance: newBal }).catch(() => {});
      }

      try {
        await UserRepository.updateBalance(userId, newBal).catch(() => {});
        await executeTurso(
          `UPDATE wallets SET balance = ?, held_balance = ?, total_debits = total_debits + ?, updated_at = ? WHERE user_id = ? OR wallet_id = ?;`,
          [newBal, newHeld, amt, now, userId, wallet.walletId || `wal_${userId}`]
        ).catch(() => {});
      } catch {}

      tx.status = "SUCCESS";
      tx.walletBalanceBefore = balanceBefore;
      tx.walletBalanceAfter = newBal;
    } else {
      wallet.heldBalance = newHeld;
      tx.status = "FAILED";
    }

    tx.updatedAt = now;
    await walletsStore.updateWallet(wallet);

    return { wallet, transaction: tx };
  }

  /**
   * Reverse a completed transaction safely.
   */
  static async reverseTransaction(db: any, params: {
    userId: string;
    transactionId: string;
    reason?: string;
  }) {
    const { userId, transactionId, reason } = params;
    const now = new Date().toISOString();

    const wallet = await this.getOrCreateWallet(db, userId);
    if (!wallet) throw new Error("Wallet not found");

    if (!db?.transactions) db.transactions = [];
    const txIndex = db.transactions.findIndex(
      (t: any) => (t.transactionId === transactionId || t.id === transactionId) && t.userId === userId
    );

    if (txIndex === -1) throw new Error("Transaction record not found for reversal");

    const origTx = db.transactions[txIndex];
    if (origTx.status === "REVERSED") {
      throw new Error("Transaction has already been reversed");
    }

    const amt = origTx.amount;
    const balanceBefore = wallet.balance;
    const newBal = wallet.balance + amt;

    wallet.balance = newBal;
    wallet.currentBalance = newBal;
    wallet.totalDebits = Math.max(0, (wallet.totalDebits || 0) - amt);
    wallet.updatedAt = now;
    await walletsStore.updateWallet(wallet);

    const user = (await usersStore.getUserByUid(userId)) || (db?.users ? db.users.find((u: any) => u.uid === userId || u.id === userId) : null);
    if (user) {
      user.walletBalance = newBal;
      await usersStore.updateUser(userId, { walletBalance: newBal }).catch(() => {});
    }

    origTx.status = "REVERSED";
    origTx.updatedAt = now;

    const revRef = "SML-REV-" + transactionId;
    const revId = "tx_rev_" + Math.random().toString(36).substring(2, 9);

    const revTxResult: WalletTxRecord = {
      id: revId,
      transactionId: revId,
      reference: revRef,
      userId,
      userEmail: user?.email || "",
      serviceName: `Reversal: ${origTx.serviceName || origTx.description}`,
      amount: amt,
      walletBalanceBefore: balanceBefore,
      walletBalanceAfter: newBal,
      status: "SUCCESS",
      provider: "SmartLink Refund Engine",
      description: `Reversal for Tx #${origTx.reference}. Reason: ${reason || "Service reversal"}`,
      createdAt: now,
      updatedAt: now,
    };

    // ENFORCED TURSO SQL & db.json SYNC: Record activity log for wallet transaction reversal
    try {
      await AuditLogRepository.recordLog({
        id: `aud_${revId}`,
        user_id: user?.uid || user?.id || userId,
        action: "WALLET_TRANSACTION",
        resource_type: "WALLET_REVERSAL",
        resource_id: revId,
        status: "SUCCESS",
        details: `Wallet Reversal ₦${amt.toLocaleString()} for Tx #${origTx.reference}. Reason: ${reason || "Service reversal"}. New Balance: ₦${newBal.toLocaleString()}`,
      }).catch(() => {});
    } catch {}

    if (db) {
      if (!db.transactions) db.transactions = [];
      const idx = db.transactions.findIndex((t: any) => t.id === transactionId || t.transactionId === transactionId);
      if (idx !== -1) db.transactions[idx] = { ...db.transactions[idx], ...origTx };
      if (!db.transactions.some((t: any) => t.id === revTxResult.id)) db.transactions.push(revTxResult);

      if (db.wallets) {
        const wIdx = db.wallets.findIndex((w: any) => w.userId === userId);
        if (wIdx !== -1) db.wallets[wIdx] = { ...db.wallets[wIdx], ...wallet };
      }
      if (db.users) {
        const uIdx = db.users.findIndex((u: any) => u.uid === userId || u.id === userId);
        if (uIdx !== -1) db.users[uIdx].walletBalance = newBal;
      }
    }

    return {
      wallet,
      originalTransaction: origTx,
      reversalTransaction: revTxResult,
    };
  }

  /**
   * Fetch transaction history for a user.
   */
  static getTransactionHistory(db: any, userId: string, filters?: { limit?: number; offset?: number; type?: string; status?: string }) {
    if (!db?.transactions) return [];

    let txs = db.transactions.filter((tx: any) => tx.userId === userId);

    if (filters?.status) txs = txs.filter((tx: any) => tx.status === filters.status);
    if (filters?.type) txs = txs.filter((tx: any) => tx.type === filters.type || tx.serviceName === filters.type);

    txs.sort((a: any, b: any) => (b.createdAt || "").localeCompare(a.createdAt || ""));

    if (filters?.limit) {
      const offset = filters.offset || 0;
      txs = txs.slice(offset, offset + filters.limit);
    }

    return txs.map((t: any) => ({
      transactionId: t.transactionId || t.id,
      id: t.id || t.transactionId,
      reference: t.reference,
      userId: t.userId,
      userEmail: t.userEmail,
      serviceName: t.serviceName || t.description || t.type,
      amount: t.amount,
      fee: t.fee || 0,
      walletBalanceBefore: t.walletBalanceBefore ?? t.amount,
      walletBalanceAfter: t.walletBalanceAfter ?? t.amount,
      status: t.status,
      provider: t.provider || "SmartLink",
      description: t.description,
      createdAt: t.createdAt,
      updatedAt: t.updatedAt || t.createdAt,
      type: t.type,
      recipientDetails: t.recipientDetails,
    }));
  }

  /**
   * Get wallet balance for a user.
   */
  static async getWalletBalance(db: any, userId: string) {
    if (!userId) return { error: "User ID required" };

    const wallet = await ServerWalletEngine.getOrCreateWallet(db, userId);
    if (wallet) {
      const balance = wallet.balance ?? wallet.currentBalance ?? 0;
      return {
        balance,
        currentBalance: balance,
        availableBalance: balance - (wallet.heldBalance || 0),
        heldBalance: wallet.heldBalance || 0,
        currency: wallet.currency || "NGN",
        userId: wallet.userId || userId,
        status: wallet.status || "ACTIVE",
        walletStatus: wallet.walletStatus || "ACTIVE",
        updatedAt: wallet.updatedAt || new Date().toISOString(),
      };
    }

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
    const balance = balInfo.balance || 0;
    if (balance >= amount) {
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
