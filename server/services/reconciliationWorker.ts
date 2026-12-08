/**
 * SmartLink Automated Payment Reconciliation & Recovery Worker (100% Turso-Backed)
 *
 * Periodically and on-demand:
 * 1. Scans Turso `unmatched_payments` & unresolved `reconciliations` rows.
 * 2. Re-resolves users via Turso virtual accounts, customer references (SL-...), email, or phone.
 * 3. Atomically verifies and credits deposits to customer wallets in Turso without manual intervention.
 * 4. Notifies customers in real-time via Turso when a recovery credit completes.
 */

import {
  VirtualAccountRepository,
  UserRepository,
  UnmatchedPaymentRepository,
  ReconciliationRepository,
} from "../turso/repositories/index";
import { PaymentVerificationReconciliationEngine } from "../../src/services/paymentVerificationReconciliationEngine";
import * as usersStore from "../../src/services/usersStore";
import { createNotification } from "../../src/services/notificationsStore";
import { formatNaira } from "../../src/utils/formatUtils";
import { syncAuthoritativeWalletBalance } from "./unifiedTransactions";

let isWorkerRunning = false;
let workerInterval: NodeJS.Timeout | null = null;

function parseRawPayload(raw: any): any {
  if (!raw) return null;
  if (typeof raw === "object") return raw;
  if (typeof raw === "string") {
    try {
      return JSON.parse(raw);
    } catch {
      return null;
    }
  }
  return null;
}

/**
 * Reconciles any unmatched or pending payments for a specific user on-demand (100% Turso).
 */
export async function reconcileUserPendingDeposits(_db: any, userId: string): Promise<{
  reconciledCount: number;
  totalAmountReconciled: number;
  newBalance: number;
}> {
  if (!userId) return { reconciledCount: 0, totalAmountReconciled: 0, newBalance: 0 };

  const targetIds = new Set<string>();
  targetIds.add(userId);

  let targetPhone = "";
  let targetEmail = "";
  const targetAccounts: string[] = [];

  try {
    const user =
      (await UserRepository.findByUid(userId)) ||
      (await usersStore.getUserById(userId)) ||
      (await usersStore.getUserByUid(userId));
    if (user) {
      if (user.uid) targetIds.add(user.uid);
      if (user.id) targetIds.add(user.id);
      if (user.email) {
        targetEmail = user.email.toLowerCase().trim();
        targetIds.add(targetEmail);
      }
      if ((user as any).phoneNumber || (user as any).phone || (user as any).phone_number) {
        targetPhone = String((user as any).phoneNumber || (user as any).phone || (user as any).phone_number).replace(
          /\D/g,
          ""
        );
      }
      if ((user as any).virtualAccountNumber) {
        targetAccounts.push(String((user as any).virtualAccountNumber).trim());
      }
    }
  } catch {}

  try {
    const tursoVa = await VirtualAccountRepository.findByUserId(userId);
    if (tursoVa?.account_number) {
      targetAccounts.push(tursoVa.account_number.trim());
    }
  } catch {}

  const cleanAccountSet = new Set<string>();
  for (const acc of targetAccounts) {
    const raw = acc.replace(/\D/g, "");
    if (raw) {
      cleanAccountSet.add(raw);
      if (raw.length === 9) cleanAccountSet.add(`0${raw}`);
    }
  }

  // Gather unresolved entries from Turso unmatched_payments & reconciliations
  const [unmatchedRows, unresolvedRecRows] = await Promise.all([
    UnmatchedPaymentRepository.listUnresolved(200).catch(() => []),
    ReconciliationRepository.listUnresolved(200).catch(() => []),
  ]);

  const candidatesMap = new Map<string, any>();
  for (const row of unmatchedRows as any[]) {
    const key = row.payment_reference || row.provider_reference || row.id;
    if (key) candidatesMap.set(key, { source: "unmatched", row });
  }
  for (const row of unresolvedRecRows as any[]) {
    const key = row.payment_reference || row.provider_transaction_id || row.id;
    if (key && !candidatesMap.has(key)) {
      candidatesMap.set(key, { source: "reconciliation", row });
    }
  }

  if (candidatesMap.size === 0) {
    const balance = await syncAuthoritativeWalletBalance(null, userId);
    return { reconciledCount: 0, totalAmountReconciled: 0, newBalance: balance };
  }

  let reconciledCount = 0;
  let totalAmountReconciled = 0;

  for (const { row } of candidatesMap.values()) {
    const rowUid = String(row.user_id || "");
    if (rowUid === "UNAUTHENTICATED") continue;

    const rawPayload = parseRawPayload(row.raw_payload);
    const itemAccRaw = String(row.account_number || "").replace(/\D/g, "");
    const itemAccPadded = itemAccRaw.length === 9 ? `0${itemAccRaw}` : itemAccRaw;

    const itemEmail = String(
      row.user_email || rawPayload?.email || rawPayload?.customer?.email || rawPayload?.data?.customer?.email || ""
    )
      .toLowerCase()
      .trim();
    const itemPhone = String(
      rawPayload?.phone || rawPayload?.customer?.phone || rawPayload?.data?.customer?.phone || ""
    ).replace(/\D/g, "");
    const itemRef = String(row.payment_reference || row.provider_reference || row.provider_transaction_id || "").trim();

    const isDirectUserMatch = rowUid && targetIds.has(rowUid);
    const isAccountMatch = itemAccRaw && (cleanAccountSet.has(itemAccRaw) || cleanAccountSet.has(itemAccPadded));
    const isEmailMatch = itemEmail && targetEmail && itemEmail === targetEmail;
    const isPhoneMatch =
      itemPhone && targetPhone && (itemPhone === targetPhone || itemPhone.slice(-10) === targetPhone.slice(-10));
    const isRefMatch =
      itemRef && itemRef.startsWith("SL-") && (itemRef.includes(userId) || Array.from(targetIds).some((id) => itemRef.includes(id)));

    if (!(isDirectUserMatch || isAccountMatch || isEmailMatch || isPhoneMatch || isRefMatch)) {
      continue;
    }

    const result = await PaymentVerificationReconciliationEngine.verifyAndReconcilePayment(null, {
      payload: rawPayload || {
        reference: itemRef,
        amount: Number(row.amount || 0),
        accountNumber: itemAccPadded || itemAccRaw,
        email: targetEmail || undefined,
        event: "charge.success",
        status: "SUCCESS",
      },
      expectedAccount: itemAccPadded || itemAccRaw || undefined,
      providerOverride: row.provider || "Aspfiy Payment Portal",
      internalTrustedReconcile: true,
    });

    if (result.success || result.isDuplicate) {
      reconciledCount++;
      totalAmountReconciled += Number(row.amount || 0);

      await UnmatchedPaymentRepository.markResolved(
        row.id || itemRef,
        "AUTO_RECOVERY_USER",
        `Auto-reconciled deposit for user ${userId}`,
        userId
      ).catch(() => {});

      await ReconciliationRepository.upsert({
        id: row.id || `rec_${Date.now()}`,
        reconciliation_id: row.reconciliation_id || row.id || `rec_${Date.now()}`,
        payment_reference: itemRef || row.id,
        provider_transaction_id: row.provider_transaction_id || row.provider_reference || itemRef,
        provider: row.provider || "Aspfiy Payment Portal",
        amount: Number(row.amount || 0),
        account_number: itemAccPadded || itemAccRaw || undefined,
        status: "VERIFIED",
        user_id: userId,
        wallet_id: `wal_${userId}`,
      }).catch(() => {});

      if (result.success) {
        try {
          await createNotification({
            userId,
            userEmail: targetEmail || undefined,
            title: "Wallet Credited Successfully",
            message: `Your bank deposit of ${formatNaira(Number(row.amount || 0), true)} has been verified and credited to your wallet balance.`,
            type: "WALLET_FUNDING",
            reference: itemRef,
            read: false,
          });
        } catch {}
      }
    }
  }

  const newBalance = await syncAuthoritativeWalletBalance(null, userId);

  return {
    reconciledCount,
    totalAmountReconciled,
    newBalance,
  };
}

/**
 * Background recovery job (100% Turso-Only):
 * Scans all unresolved records in Turso `unmatched_payments` & `reconciliations`
 * and attempts automated user matching and wallet crediting.
 */
export async function runBackgroundReconciliationCycle() {
  if (isWorkerRunning) return;
  isWorkerRunning = true;

  try {
    const [unmatchedRows, unresolvedRecRows] = await Promise.all([
      UnmatchedPaymentRepository.listUnresolved(200).catch(() => []),
      ReconciliationRepository.listUnresolved(200).catch(() => []),
    ]);

    const itemsToCheck: any[] = [];
    const seenKeys = new Set<string>();
    for (const r of unmatchedRows as any[]) {
      const k = r.payment_reference || r.provider_reference || r.id;
      if (k && !seenKeys.has(k)) {
        seenKeys.add(k);
        itemsToCheck.push(r);
      }
    }
    for (const r of unresolvedRecRows as any[]) {
      const k = r.payment_reference || r.provider_transaction_id || r.id;
      if (k && !seenKeys.has(k)) {
        seenKeys.add(k);
        itemsToCheck.push(r);
      }
    }

    if (itemsToCheck.length === 0) return;

    let resolvedCount = 0;

    for (const item of itemsToCheck) {
      if (item.user_id === "UNAUTHENTICATED") continue;

      const rawAcc = String(item.account_number || "").replace(/\D/g, "");
      const paddedAcc = rawAcc.length === 9 ? `0${rawAcc}` : rawAcc;
      const ref = String(item.payment_reference || item.provider_reference || item.provider_transaction_id || "").trim();
      const rawPayload = parseRawPayload(item.raw_payload);

      let targetUser: any = null;

      if (rawAcc && rawAcc !== "N/A" && rawAcc !== "9999999999") {
        try {
          const tursoVa =
            (await VirtualAccountRepository.findByAccountNumber(paddedAcc)) ||
            (await VirtualAccountRepository.findByAccountNumber(rawAcc));
          if (tursoVa?.user_id) {
            targetUser =
              (await UserRepository.findByUid(tursoVa.user_id)) ||
              (await usersStore.getUserById(tursoVa.user_id));
          }
        } catch {}
      }

      if (!targetUser && ref && ref.startsWith("SL-")) {
        const parts = ref.split("-");
        if (parts.length >= 2) {
          const potentialUid = parts[1];
          if (potentialUid && potentialUid !== "objectObject") {
            targetUser =
              (await UserRepository.findByUid(potentialUid)) ||
              (await usersStore.getUserById(potentialUid));
          }
        }
      }

      if (!targetUser && item.user_id && item.user_id !== "UNMATCHED") {
        targetUser =
          (await UserRepository.findByUid(item.user_id)) ||
          (await usersStore.getUserById(item.user_id));
      }

      if (!targetUser && item.user_email && String(item.user_email).includes("@")) {
        targetUser =
          (await UserRepository.findByEmail(item.user_email)) ||
          (await usersStore.getUserByEmail(item.user_email));
      }

      if (!targetUser) continue;

      const uid = targetUser.uid || targetUser.id;
      const res = await PaymentVerificationReconciliationEngine.verifyAndReconcilePayment(null, {
        payload: rawPayload || {
          reference: ref,
          amount: Number(item.amount || 0),
          accountNumber: paddedAcc || rawAcc,
          email: targetUser.email || undefined,
          event: "charge.success",
          status: "SUCCESS",
        },
        expectedAccount: paddedAcc || rawAcc || undefined,
        providerOverride: item.provider || "Aspfiy Payment Portal",
        internalTrustedReconcile: true,
      });

      if (res.success || res.isDuplicate) {
        resolvedCount++;
        await UnmatchedPaymentRepository.markResolved(
          item.id || ref,
          "AUTO_RECOVERY_CYCLE",
          `Background reconciliation credited user ${uid}`,
          uid
        ).catch(() => {});

        await ReconciliationRepository.upsert({
          id: item.id || `rec_${Date.now()}`,
          reconciliation_id: item.reconciliation_id || item.id || `rec_${Date.now()}`,
          payment_reference: ref || item.id,
          provider_transaction_id: item.provider_transaction_id || item.provider_reference || ref,
          provider: item.provider || "Aspfiy Payment Portal",
          amount: Number(item.amount || 0),
          account_number: paddedAcc || rawAcc || undefined,
          status: "VERIFIED",
          user_id: uid,
          wallet_id: `wal_${uid}`,
        }).catch(() => {});
      }
    }

    if (resolvedCount > 0) {
      console.log(`[ReconciliationWorker] Auto-recovered ${resolvedCount} Turso unmatched/pending payments.`);
    }
  } catch (err: any) {
    console.warn(`[ReconciliationWorker] Cycle exception note: ${err?.message}`);
  } finally {
    isWorkerRunning = false;
  }
}

/**
 * Initializes the background reconciliation worker.
 */
export function startReconciliationWorker(intervalMs = 30000) {
  if (workerInterval) return;
  console.log(
    `[ReconciliationWorker] Turso background reconciliation engine started (polling every ${intervalMs / 1000}s).`
  );

  setTimeout(() => {
    runBackgroundReconciliationCycle().catch(() => {});
  }, 3000);

  workerInterval = setInterval(() => {
    runBackgroundReconciliationCycle().catch(() => {});
  }, intervalMs);
}
