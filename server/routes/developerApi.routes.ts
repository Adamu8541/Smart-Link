/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import express from "express";
import path from "path";
import fs from "fs";
import crypto from "crypto";
import { readDB, writeDB } from "../db";
import { verifyUserOrAdminSession, requireAdmin } from "../middleware/auth";
import * as usersStore from "../../src/services/usersStore";
import { ServerWalletEngine } from "../../src/services/serverWalletEngine";
import { MultiProviderRoutingEngine } from "../../src/services/multiProviderRoutingEngine";
import { ProviderExecutor } from "../../src/services/providerExecutor";
import { getActiveProviderAndAdapter, getAdapterForProvider } from "../../src/services/providerConnector";
import { BigisubAdapter, detectNetworkFromPhone } from "../../src/services/providers/bigisubAdapter";
import { fetchLiveDataPlans, getLiveDataPlanById } from "../services/dataPlans.service";
import { getOrCreateUserVirtualAccount, normalizePhotoUrl } from "../services/sharedHelpers";
import { signQRPayload } from "../services/qrSecurity";
import { generateIdentitySlipPdf, type IdentitySlipData } from "../../identitySlipPdfOverlay";
import { executeTurso } from "../turso/client";
import {
  ServicePriceRepository,
  TransactionRepository,
  VirtualAccountRepository,
  AuditLogRepository,
} from "../turso/repositories";
import {
  safeTimingCompare,
  secureRandomId,
  validateExternalUrlSafe,
} from "../services/securityUtils";
import { sanitizeErrorMessage } from "../../src/utils/providerSanitizer";

const router = express.Router();

const PRODUCTION_DOMAIN = "https://smartlinkng.com.ng";
const MAX_IDEMPOTENCY_ENTRIES = 500;
const IDEMPOTENCY_TTL_MS = 15 * 60 * 1000;

interface IdempotencyEntry {
  status: "IN_PROGRESS" | "DONE";
  httpStatus?: number;
  body?: any;
  createdAt: number;
}

const idempotencyStore = new Map<string, IdempotencyEntry>();

function pruneIdempotencyStore() {
  const now = Date.now();
  for (const [k, entry] of idempotencyStore.entries()) {
    if (now - entry.createdAt > IDEMPOTENCY_TTL_MS) {
      idempotencyStore.delete(k);
    }
  }
  while (idempotencyStore.size > MAX_IDEMPOTENCY_ENTRIES) {
    const oldestKey = idempotencyStore.keys().next().value;
    if (!oldestKey) break;
    idempotencyStore.delete(oldestKey);
  }
}

function getClientIp(req: express.Request): string {
  const forwarded = req.headers["x-forwarded-for"];
  const raw = (Array.isArray(forwarded) ? forwarded[0] : forwarded || req.socket.remoteAddress || "").toString();
  const first = raw.split(",")[0].trim();
  return first.replace(/^::ffff:/i, "");
}

function normalizeIpEntry(ip: string): string {
  return String(ip || "").trim().replace(/^::ffff:/i, "");
}

function generateLiveApiKey(): string {
  return `sk_live_${crypto.randomBytes(24).toString("hex")}`;
}

function generateWebhookSecret(): string {
  return `whsec_${crypto.randomBytes(20).toString("hex")}`;
}

function normalizePhone11(raw: unknown): string {
  const digits = String(raw || "").replace(/\D/g, "");
  if (digits.startsWith("234") && digits.length === 13) return "0" + digits.slice(3);
  if (digits.length === 10 && !digits.startsWith("0")) return "0" + digits;
  return digits;
}

function isValidNigerianPhone(phone: string): boolean {
  return /^0(70|80|81|90|91|71|82)\d{8}$/.test(phone);
}

/**
 * Bounded Idempotency Guard
 * Checks both bounded in-memory cache and persistent Turso transaction records.
 */
async function acquireIdempotencyLock(
  req: express.Request,
  uid: string
): Promise<{
  key?: string;
  cacheKey?: string;
  replay?: { httpStatus: number; body: any };
  error?: { status: number; message: string; errorCode: string };
}> {
  const rawKey = req.headers["x-idempotency-key"] || req.headers["idempotency-key"] || req.body?.idempotencyKey;
  if (!rawKey) return {};
  const cleanKey = String(rawKey).trim();
  if (!cleanKey) return {};
  if (cleanKey.length > 128 || !/^[A-Za-z0-9_.:-]+$/.test(cleanKey)) {
    return {
      error: {
        status: 400,
        message: "X-Idempotency-Key must be 1–128 alphanumeric, dash, dot, colon, or underscore characters.",
        errorCode: "INVALID_IDEMPOTENCY_KEY",
      },
    };
  }

  pruneIdempotencyStore();
  const cacheKey = `${uid}:${req.path}:${cleanKey}`;
  const existing = idempotencyStore.get(cacheKey);
  if (existing) {
    if (existing.status === "IN_PROGRESS") {
      return {
        error: {
          status: 409,
          message: "A request with this X-Idempotency-Key is already being processed.",
          errorCode: "IDEMPOTENCY_CONFLICT",
        },
      };
    }
    if (existing.status === "DONE" && existing.body) {
      return {
        key: cleanKey,
        cacheKey,
        replay: {
          httpStatus: existing.httpStatus || 200,
          body: { ...existing.body, idempotentReplay: true },
        },
      };
    }
  }

  // Fallback check in Turso transactions table across worker restarts
  try {
    const dbTx = await TransactionRepository.findByIdempotencyKey(`${uid}:${cleanKey}`);
    if (dbTx && dbTx.user_id === uid) {
      let parsedRaw: any = null;
      try {
        parsedRaw = dbTx.raw_response ? JSON.parse(dbTx.raw_response) : null;
      } catch {}
      if (parsedRaw && typeof parsedRaw === "object" && parsedRaw.status) {
        return {
          key: cleanKey,
          cacheKey,
          replay: {
            httpStatus: parsedRaw.code || (parsedRaw.status === "success" ? 200 : 422),
            body: { ...parsedRaw, idempotentReplay: true },
          },
        };
      }
      return {
        key: cleanKey,
        cacheKey,
        replay: {
          httpStatus: 200,
          body: {
            status: dbTx.status === "SUCCESS" ? "success" : "error",
            code: dbTx.status === "SUCCESS" ? 200 : 422,
            reference: dbTx.reference,
            message: `Idempotent transaction status: ${dbTx.status}`,
            amountDebited: Number(dbTx.amount || 0),
            idempotentReplay: true,
          },
        },
      };
    }
  } catch {}

  idempotencyStore.set(cacheKey, { status: "IN_PROGRESS", createdAt: Date.now() });
  return { key: cleanKey, cacheKey };
}

function finalizeIdempotency(cacheKey: string | undefined, httpStatus: number, body: any) {
  if (!cacheKey) return;
  if (httpStatus === 400 || httpStatus === 401 || httpStatus === 402 || httpStatus === 403 || httpStatus === 429) {
    idempotencyStore.delete(cacheKey);
    return;
  }
  idempotencyStore.set(cacheKey, {
    status: "DONE",
    httpStatus,
    body,
    createdAt: Date.now(),
  });
}

function releaseIdempotency(cacheKey: string | undefined) {
  if (cacheKey) idempotencyStore.delete(cacheKey);
}

/**
 * Authoritative Pricing & Profit Margin Resolver
 * Reads retail price, wholesale cost, and service_charge from Turso ServicePriceRepository,
 * guaranteeing positive platform margin on every billable API request.
 */
interface ServicePricingQuote {
  serviceId: string;
  sellingPrice: number;
  costPrice: number;
  serviceCharge: number;
  profitMargin: number;
  slipSurcharge: number;
  totalPrice: number;
  isActive: boolean;
  adminConfiguredMarkup?: boolean;
}

const FALLBACK_PRICING: Record<string, { price: number; cost: number; serviceCharge: number }> = {
  id_nin_ver: { price: 200, cost: 100, serviceCharge: 30 },
  id_vnin_slip: { price: 1000, cost: 400, serviceCharge: 100 },
  id_bvn_ver: { price: 500, cost: 250, serviceCharge: 50 },
  id_cac_verification: { price: 500, cost: 250, serviceCharge: 50 },
  id_tin_verification: { price: 500, cost: 250, serviceCharge: 50 },
  id_bank_account_verification: { price: 100, cost: 50, serviceCharge: 20 },
  id_voters_card_ver: { price: 350, cost: 180, serviceCharge: 50 },
  id_drivers_license_ver: { price: 350, cost: 180, serviceCharge: 50 },
  vtu_data: { price: 260, cost: 240, serviceCharge: 20 },
  vtu_electricity: { price: 100, cost: 0, serviceCharge: 100 },
  vtu_cable: { price: 100, cost: 0, serviceCharge: 100 },
  slip_regular: { price: 180, cost: 50, serviceCharge: 30 },
  slip_premium: { price: 200, cost: 100, serviceCharge: 50 },
  slip_standard: { price: 200, cost: 80, serviceCharge: 40 },
  slip_bvn_slip: { price: 200, cost: 80, serviceCharge: 40 },
  slip_bvn_card: { price: 200, cost: 100, serviceCharge: 50 },
};

async function resolveDeveloperServicePricing(
  db: any,
  serviceId: string,
  options?: { generateSlip?: boolean; slipFormat?: string; prefetchedMap?: Map<string, any> }
): Promise<ServicePricingQuote> {
  const fallback = FALLBACK_PRICING[serviceId] || { price: 300, cost: 150, serviceCharge: 50 };
  let sellingPrice = fallback.price;
  let costPrice = fallback.cost;
  let serviceCharge = fallback.serviceCharge;
  let isActive = true;
  let foundInTurso = false;
  let hasExplicitApiPrice = false;
  let adminConfiguredMarkup = false;

  try {
    const tursoRow = options?.prefetchedMap?.get(serviceId) ?? await ServicePriceRepository.getPriceByServiceId(serviceId);
    if (tursoRow) {
      foundInTurso = true;
      isActive = Boolean(tursoRow.is_active);
      if (Number(tursoRow.cost_price) >= 0) costPrice = Number(tursoRow.cost_price);

      const hasApiPrice =
        tursoRow.api_price !== undefined &&
        tursoRow.api_price !== null &&
        Number.isFinite(Number(tursoRow.api_price)) &&
        Number(tursoRow.api_price) >= 0;

      if (serviceId === "vtu_electricity" || serviceId === "vtu_cable") {
        // Developer API uses independent api_price column (falls back to service_charge only if unset)
        const rawApiFee = hasApiPrice ? Number(tursoRow.api_price) : Number(tursoRow.service_charge);
        const effectiveFee = Number.isFinite(rawApiFee) && rawApiFee >= 0 ? rawApiFee : fallback.serviceCharge;
        serviceCharge = effectiveFee;
        sellingPrice = effectiveFee;
        hasExplicitApiPrice = true;
      } else if (serviceId === "vtu_data") {
        if (hasApiPrice) {
          const rawApiPrice = Number(tursoRow.api_price);
          sellingPrice = rawApiPrice;
          hasExplicitApiPrice = true;
          const computedMarkup = rawApiPrice >= costPrice ? Math.max(0, rawApiPrice - costPrice) : Math.max(0, rawApiPrice);
          serviceCharge = computedMarkup;
          if (computedMarkup !== fallback.serviceCharge) {
            adminConfiguredMarkup = true;
          }
        } else {
          if (Number(tursoRow.price) > 0) sellingPrice = Number(tursoRow.price);
          if (Number(tursoRow.service_charge) >= 0) serviceCharge = Number(tursoRow.service_charge);
          if (Number(tursoRow.service_charge) !== fallback.serviceCharge) {
            adminConfiguredMarkup = true;
          }
        }
      } else {
        if (hasApiPrice) {
          sellingPrice = Number(tursoRow.api_price);
          hasExplicitApiPrice = true;
        } else if (Number(tursoRow.price) > 0) {
          sellingPrice = Number(tursoRow.price);
        }
        if (Number(tursoRow.service_charge) >= 0) serviceCharge = Number(tursoRow.service_charge);
      }
    }
  } catch {}

  // Cross-check local catalog only if not already resolved from Turso
  if (!foundInTurso) {
    const catItem = Array.isArray(db?.servicesCatalog)
      ? db.servicesCatalog.find((s: any) => s?.id === serviceId || s?.service_id === serviceId)
      : null;
    if (catItem && Number(catItem.apiPrice ?? catItem.price) > 0) {
      sellingPrice = Number(catItem.apiPrice ?? catItem.price);
    }
  }

  // Enforce non-negative platform margin only when no explicit admin API price was configured
  if (!hasExplicitApiPrice && sellingPrice < costPrice) {
    sellingPrice = costPrice + Math.max(serviceCharge, 50);
  }

  let slipSurcharge = 0;
  if (options?.generateSlip) {
    const fmt = String(options.slipFormat || "standard").toLowerCase();
    const slipServiceId =
      fmt === "premium"
        ? "slip_premium"
        : fmt === "bvn_card"
        ? "slip_bvn_card"
        : fmt === "bvn_slip"
        ? "slip_bvn_slip"
        : fmt === "regular"
        ? "slip_regular"
        : "slip_standard";
    const slipFallback = FALLBACK_PRICING[slipServiceId] || { serviceCharge: 40 };
    slipSurcharge = slipFallback.serviceCharge;
    try {
      const slipRow = await ServicePriceRepository.getPriceByServiceId(slipServiceId);
      if (slipRow) {
        const rawSlipApi =
          slipRow.api_price !== undefined && slipRow.api_price !== null && Number.isFinite(Number(slipRow.api_price))
            ? Number(slipRow.api_price)
            : Number(slipRow.service_charge);
        if (Number.isFinite(rawSlipApi) && rawSlipApi >= 0) {
          slipSurcharge = rawSlipApi;
        }
      }
    } catch {}
  }

  const totalPrice = Math.round((sellingPrice + slipSurcharge) * 100) / 100;
  const profitMargin = Math.round((totalPrice - costPrice) * 100) / 100;

  return {
    serviceId,
    sellingPrice,
    costPrice,
    serviceCharge,
    profitMargin,
    slipSurcharge,
    totalPrice,
    isActive,
    adminConfiguredMarkup,
  };
}

function resolveDataPlanMargin(planProfitMargin: unknown, dataPricing: ServicePricingQuote): number {
  const defaultPlanMargin = Math.max(0, Number(planProfitMargin ?? 15));
  if (dataPricing.adminConfiguredMarkup) {
    return Math.max(0, Number(dataPricing.serviceCharge));
  }
  return Math.max(defaultPlanMargin, Number(dataPricing.serviceCharge || 0));
}

function recordDeveloperProfitTelemetry(
  db: any,
  params: {
    userId: string;
    service: string;
    reference: string;
    providerName: string;
    providerReference?: string;
    costPrice: number;
    sellingPrice: number;
    profitMargin: number;
    status: "SUCCESS" | "FAILED_REFUNDED";
    responseTimeMs?: number;
  }
) {
  try {
    if (!Array.isArray(db.providerLogs)) db.providerLogs = [];
    db.providerLogs.unshift({
      id: `DEVLOG-${Date.now()}-${crypto.randomBytes(3).toString("hex")}`,
      channel: "DEVELOPER_API",
      userId: params.userId,
      service: params.service,
      reference: params.reference,
      providerName: params.providerName,
      providerReference: params.providerReference || params.reference,
      costPrice: params.costPrice,
      sellingPrice: params.sellingPrice,
      profitMargin: params.status === "SUCCESS" ? params.profitMargin : 0,
      status: params.status,
      responseTimeMs: params.responseTimeMs || 0,
      timestamp: new Date().toISOString(),
    });
    if (db.providerLogs.length > 1000) {
      db.providerLogs = db.providerLogs.slice(0, 1000);
    }
    writeDB(db);
  } catch {}

  AuditLogRepository.recordLog({
    user_id: params.userId,
    action: "DEVELOPER_API_EXECUTION",
    resource_type: params.service,
    resource_id: params.reference,
    status: params.status === "SUCCESS" ? "SUCCESS" : "FAILURE",
    details: `API ${params.service} | Charge: ₦${params.sellingPrice.toFixed(2)} | Cost: ₦${params.costPrice.toFixed(2)} | Margin: ₦${(params.status === "SUCCESS" ? params.profitMargin : 0).toFixed(2)} | Provider: ${params.providerName}`,
    ip_address: "API_V1",
    user_agent: "SmartLink-Developer-API/2.0",
  }).catch(() => {});
}

/**
 * Non-blocking SSRF-safe HMAC-SHA512 webhook dispatcher
 */
function dispatchDeveloperWebhook(apiUser: any, event: string, data: any) {
  const webhookUrl = String(apiUser?.webhookUrl || apiUser?.webhook_url || "").trim();
  const webhookSecret = String(apiUser?.webhookSecret || apiUser?.webhook_secret || "").trim();
  if (!webhookUrl || !webhookSecret) return;

  setImmediate(async () => {
    try {
      const ssrf = await validateExternalUrlSafe(webhookUrl, { allowHttp: false });
      if (!ssrf.safe || !ssrf.url) return;

      const bodyStr = JSON.stringify({
        event,
        timestamp: new Date().toISOString(),
        data,
      });

      const signature = crypto.createHmac("sha512", webhookSecret).update(bodyStr).digest("hex");
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 5000);

      await fetch(ssrf.url.toString(), {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-SmartLink-Signature": signature,
          "X-SmartLink-Event": event,
          "User-Agent": "SmartLink-Webhook-Dispatcher/2.0",
        },
        body: bodyStr,
        redirect: "manual",
        signal: controller.signal,
      });
      clearTimeout(timer);
    } catch {}
  });
}

function extractDemographicFields(rawData: any, extraFields: Record<string, any> = {}) {
  const d = rawData?.data || rawData?.result || rawData?.response || rawData?.payload || rawData || {};
  const rawFields = rawData?.rawFields || d?.rawFields || {};

  let firstName = String(
    rawData.firstName || d.firstName || d.first_name || d.firstname || d.given_name || rawFields.firstName || rawFields.firstname || ""
  ).trim();
  let lastName = String(
    rawData.lastName || rawData.surname || d.lastName || d.last_name || d.lastname || d.surname || rawFields.surname || rawFields.lastName || ""
  ).trim();
  const middleName = String(
    rawData.middleName || d.middleName || d.middle_name || d.middlename || rawFields.middleName || ""
  ).trim();
  let fullName = String(
    rawData.fullName || d.fullName || d.full_name || d.name || rawFields.fullName || extraFields.fullName || ""
  ).trim();

  if (!fullName) {
    fullName = [lastName, firstName, middleName].filter(Boolean).join(" ");
  }
  if ((!lastName || !firstName) && fullName) {
    const parts = fullName.split(/\s+/).filter(Boolean);
    if (parts.length >= 2) {
      if (!firstName) firstName = parts[0];
      if (!lastName) lastName = parts[parts.length - 1];
    } else if (parts.length === 1 && !firstName) {
      firstName = parts[0];
    }
  }

  const photoUrl = normalizePhotoUrl(
    rawData.photoUrl ||
      rawData.photo_url ||
      rawData.photo ||
      rawData.image ||
      rawData.base64Image ||
      d.photo ||
      d.photoUrl ||
      d.image ||
      rawFields.photo ||
      ""
  );

  return {
    firstName,
    lastName,
    surname: lastName,
    middleName,
    fullName,
    gender: String(rawData.gender || d.gender || d.sex || rawFields.gender || "").trim(),
    dateOfBirth: String(rawData.dateOfBirth || rawData.dob || d.dob || d.birthdate || d.date_of_birth || rawFields.dob || "").trim(),
    phoneNumber: String(rawData.phoneNumber || rawData.phone || d.phone || d.telephoneno || rawFields.telephoneno || "").trim(),
    email: String(rawData.email || d.email || rawFields.email || "").trim(),
    address: String(
      rawData.address ||
        (typeof rawData.residence === "string" ? rawData.residence : rawData.residence?.address1) ||
        d.address ||
        d.residence_AdressLine1 ||
        ""
    ).trim(),
    stateOfOrigin: String(rawData.stateOfOrigin || d.stateOfOrigin || d.self_origin_state || d.state || "").trim(),
    lga: String(rawData.lga || d.lga || d.self_origin_lga || d.residence_lga || "").trim(),
    trackingId: String(rawData.trackingId || d.trackingId || d.tracking_id || rawFields.trackingId || "").trim(),
    photoUrl,
  };
}

let developerSlipsTableReady = false;

async function ensureDeveloperSlipsTable(): Promise<void> {
  if (developerSlipsTableReady) return;
  await executeTurso(`
    CREATE TABLE IF NOT EXISTS developer_api_slips (
      slip_id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      reference TEXT NOT NULL,
      service_type TEXT NOT NULL,
      slip_type TEXT NOT NULL,
      format_type TEXT NOT NULL,
      identification_number TEXT NOT NULL,
      holder_data_json TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
  `);
  developerSlipsTableReady = true;
}

async function getSlipFromTurso(slipId: string): Promise<any | null> {
  try {
    await ensureDeveloperSlipsTable();
    const res = await executeTurso(
      `SELECT * FROM developer_api_slips WHERE slip_id = ? LIMIT 1;`,
      [slipId]
    );
    const row = res.rows?.[0] as any;
    if (!row) return null;
    let holderData: any = {};
    try {
      holderData = JSON.parse(String(row.holder_data_json || "{}"));
    } catch {}
    return {
      id: String(row.slip_id),
      slipId: String(row.slip_id),
      userId: String(row.user_id),
      reference: String(row.reference),
      serviceType: String(row.service_type),
      slipType: String(row.slip_type),
      formatType: String(row.format_type),
      identificationNumber: String(row.identification_number),
      holderData,
      createdAt: String(row.created_at),
    };
  } catch {
    return null;
  }
}

const SENSITIVE_RAW_KEYS = new Set([
  "apikey",
  "api_key",
  "secretkey",
  "secret_key",
  "privatekey",
  "private_key",
  "token",
  "apitoken",
  "api_token",
  "authorization",
  "x-api-key",
  "password",
  "pin",
  "transactionpin",
  "transaction_pin",
  "walletbalance",
  "wallet_balance",
  "merchantbalance",
  "merchant_balance",
  "providerid",
  "provider_id",
  "providercode",
  "provider_code",
  "providername",
  "provider_name",
  "webhooksecret",
  "webhook_secret",
]);

function sanitizeRawProviderPayload(raw: any, depth = 0): any {
  if (raw === null || raw === undefined) return raw;
  if (depth > 8) return undefined;
  if (typeof raw === "string") {
    return raw
      .replace(/https?:\/\/[^\s"'<>]*(identro|lumiid|bigisub|clubkonnect|aspfiy|verifyng)[^\s"'<>]*/gi, "[INTERNAL_GATEWAY]")
      .replace(/\b(identro|lumiid|bigisub|clubkonnect|aspfiy|verifyng)\b/gi, "SmartLink Rail");
  }
  if (typeof raw === "number" || typeof raw === "boolean") return raw;
  if (Array.isArray(raw)) {
    return raw.map((item) => sanitizeRawProviderPayload(item, depth + 1)).filter((v) => v !== undefined);
  }
  if (typeof raw === "object") {
    const clean: Record<string, any> = {};
    for (const [key, value] of Object.entries(raw)) {
      const normalizedKey = key.toLowerCase().replace(/[^a-z0-9_-]/g, "");
      if (SENSITIVE_RAW_KEYS.has(normalizedKey)) continue;
      if (/identro|lumiid|verifyng/i.test(key)) continue;
      const sanitizedVal = sanitizeRawProviderPayload(value, depth + 1);
      if (sanitizedVal !== undefined) {
        clean[key] = sanitizedVal;
      }
    }
    return clean;
  }
  return undefined;
}

async function createAndStoreSlip(
  db: any,
  params: {
    userId: string;
    reference: string;
    serviceType: "NIN" | "VNIN" | "BVN";
    format: string;
    identificationNumber: string;
    demographics: ReturnType<typeof extractDemographicFields>;
    extraRaw?: any;
  }
): Promise<string> {
  const slipId = `SLIP-${crypto.randomBytes(6).toString("hex").toUpperCase()}`;
  const fmtLower = String(params.format || "standard").toLowerCase();
  const isBvn = params.serviceType === "BVN";

  let slipType = "STANDARD";
  let formatType = "SLIP_STANDARD";
  if (isBvn) {
    slipType = fmtLower === "bvn_card" || fmtLower === "card" ? "BVN_CARD" : "BVN_SLIP";
    formatType = slipType === "BVN_CARD" ? "BVN_CARD" : "BVN_SLIP_1";
  } else if (fmtLower === "premium") {
    slipType = "PREMIUM";
    formatType = "NIN_PREMIUM_WHITE";
  } else if (fmtLower === "regular") {
    slipType = "REGULAR";
    formatType = "NIN_REGULAR";
  }

  const createdAt = new Date().toISOString();
  const holderData = {
    firstName: params.demographics.firstName,
    surname: params.demographics.surname,
    lastName: params.demographics.lastName,
    middleName: params.demographics.middleName,
    fullName: params.demographics.fullName,
    gender: params.demographics.gender,
    dateOfBirth: params.demographics.dateOfBirth,
    photoUrl: params.demographics.photoUrl,
    nin: isBvn ? undefined : params.identificationNumber,
    bvn: isBvn ? params.identificationNumber : undefined,
    phoneNumber: params.demographics.phoneNumber,
    phone: params.demographics.phoneNumber,
    trackingId: params.demographics.trackingId,
    address: params.demographics.address,
    stateOfOrigin: params.demographics.stateOfOrigin,
    lga: params.demographics.lga,
    enrolmentInstitution: params.extraRaw?.enrollmentBank || params.extraRaw?.enrolmentInstitution,
    enrolmentBranch: params.extraRaw?.enrollmentBranch || params.extraRaw?.enrolmentBranch,
    maritalStatus: params.extraRaw?.maritalStatus,
  };

  const slipRecord = {
    id: slipId,
    slipId,
    userId: params.userId,
    reference: params.reference,
    serviceType: params.serviceType,
    slipType,
    formatType,
    identificationNumber: params.identificationNumber,
    holderData,
    createdAt,
  };

  if (!Array.isArray(db.slips)) db.slips = [];
  db.slips.unshift(slipRecord);
  if (db.slips.length > 1000) {
    db.slips = db.slips.slice(0, 1000);
  }
  writeDB(db);

  try {
    await ensureDeveloperSlipsTable();
    await executeTurso(
      `INSERT OR REPLACE INTO developer_api_slips (
        slip_id, user_id, reference, service_type, slip_type, format_type,
        identification_number, holder_data_json, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?);`,
      [
        slipId,
        params.userId,
        params.reference,
        params.serviceType,
        slipType,
        formatType,
        params.identificationNumber,
        JSON.stringify(holderData),
        createdAt,
      ]
    );
  } catch (err) {
    console.warn("[Developer API] Non-fatal Turso slip persistence note:", err);
  }

  return slipId;
}

/**
 * Developer API Key Authentication Middleware
 * Authenticates live Bearer sk_live_... tokens against Turso & db.json stores,
 * normalizes IPv4/IPv6-mapped IP whitelists, and hydrates authoritative Turso wallet balance.
 */
async function authenticateDeveloperApiKey(
  req: express.Request,
  res: express.Response,
  next: express.NextFunction
) {
  res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate");
  res.setHeader("X-Content-Type-Options", "nosniff");

  const authHeader = req.headers["authorization"] || req.headers["Authorization"];
  if (!authHeader || typeof authHeader !== "string") {
    return res.status(401).json({
      status: "error",
      code: 401,
      error: "Missing Authorization header. Expected: Authorization: Bearer sk_live_...",
      errorCode: "UNAUTHORIZED",
    });
  }

  const parts = authHeader.trim().split(/\s+/);
  if (parts.length !== 2 || parts[0].toLowerCase() !== "bearer") {
    return res.status(401).json({
      status: "error",
      code: 401,
      error: "Malformed Authorization header. Format: Bearer sk_live_...",
      errorCode: "INVALID_AUTH_HEADER",
    });
  }

  const token = parts[1].trim();
  if (!token) {
    return res.status(401).json({
      status: "error",
      code: 401,
      error: "Missing API Key token.",
      errorCode: "INVALID_API_KEY",
    });
  }

  if (token.startsWith("sk_sandbox_")) {
    return res.status(401).json({
      status: "error",
      code: 401,
      error: "Mock sandbox keys have been removed. Please use your live Bearer sk_live_... key from your SmartLink Dashboard.",
      errorCode: "SANDBOX_REMOVED",
    });
  }

  const db = readDB();
  let matchedUser: any = null;

  let fromDirectTursoLookup = false;
  try {
    const directUser = await usersStore.getUserByApiKey(token);
    if (directUser) {
      const liveKey = directUser.apiKey || directUser.api_key || "";
      if (liveKey && safeTimingCompare(liveKey, token)) {
        matchedUser = directUser;
        fromDirectTursoLookup = true;
      }
    }
  } catch {}

  if (!matchedUser) {
    try {
      const allUsers = await usersStore.getAllUsers();
      for (const u of allUsers) {
        const liveKey = u.apiKey || u.api_key || "";
        if (liveKey && safeTimingCompare(liveKey, token)) {
          matchedUser = u;
          break;
        }
      }
    } catch {}
  }

  if (!matchedUser) {
    for (const k of db.developer_keys || []) {
      if (k.apiKey && safeTimingCompare(k.apiKey, token)) {
        matchedUser = k;
        break;
      }
    }
  }

  if (!matchedUser) {
    for (const u of db.users || []) {
      const liveKey = u.apiKey || u.api_key || "";
      if (liveKey && safeTimingCompare(liveKey, token)) {
        matchedUser = u;
        break;
      }
    }
  }

  if (!matchedUser) {
    return res.status(401).json({
      status: "error",
      code: 401,
      error: "Invalid or revoked API Key. Verify your live key in your SmartLink Developer Portal.",
      errorCode: "INVALID_API_KEY",
    });
  }

  const uid = String(matchedUser.uid || matchedUser.id || "");
  if (!uid) {
    return res.status(401).json({
      status: "error",
      code: 401,
      error: "Developer account identifier is invalid.",
      errorCode: "INVALID_ACCOUNT",
    });
  }

  if (!fromDirectTursoLookup) {
    let latestUser: any = null;
    try {
      latestUser = await usersStore.getUserById(uid);
    } catch {}

    if (latestUser) {
      const authoritativeKey = String(latestUser.apiKey || latestUser.api_key || "").trim();
      if (!authoritativeKey || !safeTimingCompare(authoritativeKey, token)) {
        return res.status(401).json({
          status: "error",
          code: 401,
          error: "Invalid or revoked API Key. Verify your current live key in your SmartLink Developer Portal.",
          errorCode: "INVALID_API_KEY",
        });
      }
      matchedUser = { ...matchedUser, ...latestUser };
    }
  }

  if (
    matchedUser.status === "SUSPENDED" ||
    matchedUser.status === "BANNED" ||
    matchedUser.status === "DELETED" ||
    matchedUser.status === "INACTIVE"
  ) {
    return res.status(403).json({
      status: "error",
      code: 403,
      error: "Developer account is suspended or inactive.",
      errorCode: "ACCOUNT_SUSPENDED",
    });
  }

  // Normalized IP Whitelist verification
  const whitelist = matchedUser.ipWhitelist || matchedUser.ip_whitelist;
  const clientIp = getClientIp(req);
  if (Array.isArray(whitelist) && whitelist.length > 0) {
    const isAllowed = whitelist.some((entry: string) => normalizeIpEntry(entry) === clientIp);
    if (!isAllowed) {
      return res.status(403).json({
        status: "error",
        code: 403,
        error: "Access denied. Request IP is not in your configured IP Whitelist.",
        errorCode: "IP_RESTRICTED",
      });
    }
  }

  let authoritativeBalance = Number(matchedUser.walletBalance || 0);
  try {
    const wallet = await ServerWalletEngine.getOrCreateWallet(db, uid);
    if (wallet) {
      authoritativeBalance = Number(wallet.balance ?? wallet.currentBalance ?? authoritativeBalance);
    }
  } catch {}

  (req as any).apiUser = {
    ...matchedUser,
    uid,
    walletBalance: authoritativeBalance,
  };
  (req as any).apiClientIp = clientIp;
  next();
}

/**
 * -----------------------------------------------------------------------------
 * 1. USER DASHBOARD DEVELOPER KEYS MANAGEMENT (Protected by User Session)
 * -----------------------------------------------------------------------------
 */

async function resolveAuthenticatedUserId(req: any): Promise<string | null> {
  const candidateUid = (req.query?.uid || req.body?.uid || req.headers["x-user-uid"] || "").toString().trim();
  const db = readDB();
  const authCheck = await verifyUserOrAdminSession(req, candidateUid || undefined, db);
  if (!authCheck.authorized || !authCheck.authenticatedUid) {
    return null;
  }
  return authCheck.isAdmin && candidateUid ? candidateUid : authCheck.authenticatedUid;
}

router.post("/api/v1/developer/keys/instant", requireAdmin, async (req: any, res) => {
  try {
    const name = (req.body?.name || "Developer Account").toString().slice(0, 60);
    const email = (req.body?.email || `dev_${Date.now()}@developer.smartlinkng.com.ng`).toString().slice(0, 100);
    const newApiKey = generateLiveApiKey();
    const newWebhookSecret = generateWebhookSecret();
    const guestUid = `dev_${crypto.randomBytes(8).toString("hex")}`;

    const newUser = {
      uid: guestUid,
      name,
      email,
      role: "AGENT",
      status: "ACTIVE",
      apiKey: newApiKey,
      webhookSecret: newWebhookSecret,
      walletBalance: 0,
      createdAt: new Date().toISOString(),
      apiKeyCreatedAt: new Date().toISOString(),
    };

    try {
      await usersStore.createUser(newUser as any);
    } catch {}

    const db = readDB();
    if (!db.developer_keys) db.developer_keys = [];
    db.developer_keys.push({
      uid: guestUid,
      name,
      email,
      apiKey: newApiKey,
      webhookSecret: newWebhookSecret,
      walletBalance: 0,
      createdAt: new Date().toISOString(),
    });
    writeDB(db);

    return res.status(200).json({
      status: "success",
      code: 200,
      message: "Live developer API keys provisioned successfully.",
      credentials: {
        uid: guestUid,
        liveApiKey: newApiKey,
        webhookSecret: newWebhookSecret,
        headerExample: `Authorization: Bearer ${newApiKey}`,
        walletBalance: 0,
      },
    });
  } catch (err: any) {
    return res.status(500).json({
      status: "error",
      code: 500,
      error: err?.message || "Failed to generate instant developer key.",
    });
  }
});

router.get("/api/v1/developer/keys/instant", requireAdmin, async (_req: any, res) => {
  const newApiKey = generateLiveApiKey();
  const newWebhookSecret = generateWebhookSecret();
  return res.status(200).json({
    status: "success",
    code: 200,
    credentials: {
      liveApiKey: newApiKey,
      webhookSecret: newWebhookSecret,
      headerExample: `Authorization: Bearer ${newApiKey}`,
    },
  });
});

router.get("/api/user/developer-keys", async (req: any, res) => {
  try {
    const uid = await resolveAuthenticatedUserId(req);
    if (!uid) {
      return res.status(401).json({ success: false, error: "Authentication required." });
    }

    const db = readDB();
    const user = (await usersStore.getUserByUid(uid)) || (db.users || []).find((u: any) => u.uid === uid || u.id === uid);
    if (!user) {
      return res.status(404).json({ success: false, error: "User account not found." });
    }

    let apiKey = user.apiKey || user.api_key;
    let webhookSecret = user.webhookSecret || user.webhook_secret;
    let needsPersist = false;

    if (!apiKey) {
      apiKey = generateLiveApiKey();
      needsPersist = true;
    }
    if (!webhookSecret) {
      webhookSecret = generateWebhookSecret();
      needsPersist = true;
    }

    if (needsPersist) {
      await usersStore.updateUser(uid, {
        apiKey,
        webhookSecret,
        apiKeyCreatedAt: user.apiKeyCreatedAt || new Date().toISOString(),
      });
      const normEmail = String(user.email || "").toLowerCase().trim();
      const matchesAccount = (x: any) =>
        x && (x.uid === uid || x.id === uid || (normEmail && String(x.email || "").toLowerCase().trim() === normEmail));
      if (Array.isArray(db.users)) {
        for (const u of db.users) {
          if (matchesAccount(u)) {
            u.apiKey = apiKey;
            u.api_key = apiKey;
            u.webhookSecret = webhookSecret;
            u.webhook_secret = webhookSecret;
          }
        }
      }
      if (Array.isArray(db.developer_keys)) {
        for (const dk of db.developer_keys) {
          if (matchesAccount(dk)) {
            dk.apiKey = apiKey;
            dk.api_key = apiKey;
            dk.webhookSecret = webhookSecret;
            dk.webhook_secret = webhookSecret;
          }
        }
      }
      writeDB(db);
    }

    return res.json({
      success: true,
      apiKey,
      webhookSecret,
      webhookUrl: user.webhookUrl || user.webhook_url || "",
      ipWhitelist: user.ipWhitelist || user.ip_whitelist || [],
    });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err?.message || "Failed to fetch developer keys." });
  }
});

router.post("/api/user/developer-keys/rotate", async (req: any, res) => {
  try {
    const uid = await resolveAuthenticatedUserId(req);
    if (!uid) {
      return res.status(401).json({ success: false, error: "Authentication required." });
    }

    const db = readDB();
    const existingUser = (await usersStore.getUserByUid(uid)) || (db.users || []).find((u: any) => u.uid === uid || u.id === uid);
    const normEmail = String(existingUser?.email || "").toLowerCase().trim();

    const newApiKey = generateLiveApiKey();
    const newWebhookSecret = generateWebhookSecret();

    await usersStore.updateUser(uid, {
      apiKey: newApiKey,
      webhookSecret: newWebhookSecret,
      apiKeyRotatedAt: new Date().toISOString(),
    });

    const matchesAccount = (x: any) =>
      x && (x.uid === uid || x.id === uid || (normEmail && String(x.email || "").toLowerCase().trim() === normEmail));

    let dbModified = false;
    if (Array.isArray(db.users)) {
      for (const u of db.users) {
        if (matchesAccount(u)) {
          u.apiKey = newApiKey;
          u.api_key = newApiKey;
          u.webhookSecret = newWebhookSecret;
          u.webhook_secret = newWebhookSecret;
          dbModified = true;
        }
      }
    }
    if (Array.isArray(db.developer_keys)) {
      for (const dk of db.developer_keys) {
        if (matchesAccount(dk)) {
          dk.apiKey = newApiKey;
          dk.api_key = newApiKey;
          dk.webhookSecret = newWebhookSecret;
          dk.webhook_secret = newWebhookSecret;
          dbModified = true;
        }
      }
    }
    if (dbModified) writeDB(db);

    return res.json({
      success: true,
      message: "API Key rotated successfully. The previous key is permanently revoked.",
      apiKey: newApiKey,
      webhookSecret: newWebhookSecret,
    });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err?.message || "Failed to rotate API key." });
  }
});

router.post("/api/user/developer-keys/settings", async (req: any, res) => {
  try {
    const uid = await resolveAuthenticatedUserId(req);
    if (!uid) {
      return res.status(401).json({ success: false, error: "Authentication required." });
    }

    const { webhookUrl, ipWhitelist } = req.body;
    const cleanWebhookUrl = typeof webhookUrl === "string" ? webhookUrl.trim() : "";
    if (cleanWebhookUrl) {
      const ssrfCheck = await validateExternalUrlSafe(cleanWebhookUrl, { allowHttp: false });
      if (!ssrfCheck.safe) {
        return res.status(400).json({
          success: false,
          error: ssrfCheck.reason || "Webhook URL must be a valid public HTTPS endpoint.",
        });
      }
    }

    const cleanIps = Array.isArray(ipWhitelist)
      ? ipWhitelist.map((ip: any) => normalizeIpEntry(String(ip))).filter(Boolean).slice(0, 20)
      : [];

    const db = readDB();
    const existingUser = (await usersStore.getUserByUid(uid)) || (db.users || []).find((u: any) => u.uid === uid || u.id === uid);
    const normEmail = String(existingUser?.email || "").toLowerCase().trim();
    const matchesAccount = (x: any) =>
      x && (x.uid === uid || x.id === uid || (normEmail && String(x.email || "").toLowerCase().trim() === normEmail));

    await usersStore.updateUser(uid, {
      webhookUrl: cleanWebhookUrl,
      ipWhitelist: cleanIps,
      updatedAt: new Date().toISOString(),
    });

    let dbModified = false;
    if (Array.isArray(db.users)) {
      for (const u of db.users) {
        if (matchesAccount(u)) {
          u.webhookUrl = cleanWebhookUrl;
          u.ipWhitelist = cleanIps;
          dbModified = true;
        }
      }
    }
    if (Array.isArray(db.developer_keys)) {
      for (const dk of db.developer_keys) {
        if (matchesAccount(dk)) {
          dk.webhookUrl = cleanWebhookUrl;
          dk.ipWhitelist = cleanIps;
          dbModified = true;
        }
      }
    }
    if (dbModified) writeDB(db);

    return res.json({
      success: true,
      message: "Developer webhook and IP settings saved.",
    });
  } catch {
    return res.status(500).json({ success: false, error: "Failed to save settings." });
  }
});

router.post("/api/user/developer-keys/test-webhook", async (req: any, res) => {
  try {
    const uid = await resolveAuthenticatedUserId(req);
    if (!uid) {
      return res.status(401).json({ success: false, error: "Authentication required." });
    }

    const { webhookUrl } = req.body;
    const ssrfCheck = await validateExternalUrlSafe(String(webhookUrl || ""), { allowHttp: false });
    if (!ssrfCheck.safe || !ssrfCheck.url) {
      return res.status(400).json({
        success: false,
        error: ssrfCheck.reason || "Valid public HTTPS Webhook URL is required.",
      });
    }

    const user = (await usersStore.getUserByUid(uid)) || (readDB().users || []).find((u: any) => u.uid === uid || u.id === uid);
    if (!user?.webhookSecret) {
      return res.status(400).json({ success: false, error: "Developer webhook secret is not configured for this account." });
    }

    const payload = JSON.stringify({
      event: "test.ping",
      timestamp: new Date().toISOString(),
      message: "SmartLink webhook connectivity ping",
      data: {
        domain: "smartlinkng.com.ng",
        status: "OPERATIONAL",
      },
    });

    const signature = crypto.createHmac("sha512", user.webhookSecret).update(payload).digest("hex");
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 6000);

    const webhookRes = await fetch(ssrfCheck.url.toString(), {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-SmartLink-Signature": signature,
        "X-SmartLink-Event": "test.ping",
        "User-Agent": "SmartLink-Webhook-Dispatcher/2.0",
      },
      body: payload,
      redirect: "manual",
      signal: controller.signal,
    });
    clearTimeout(timer);

    return res.json({
      success: webhookRes.ok,
      message: webhookRes.ok
        ? `Webhook endpoint accepted test payload (HTTP ${webhookRes.status}).`
        : `Webhook endpoint returned HTTP status ${webhookRes.status}.`,
    });
  } catch {
    return res.status(502).json({
      success: false,
      error: "Webhook delivery failed or timed out.",
    });
  }
});

/**
 * -----------------------------------------------------------------------------
 * 2. MACHINE-READABLE OPENAPI 3.0, POSTMAN, SERVICES CATALOG & PROVIDER HEALTH
 * -----------------------------------------------------------------------------
 */

router.get("/api/v1/openapi.json", (_req, res) => {
  const openapiPath = path.join(process.cwd(), "public", "openapi.json");
  if (fs.existsSync(openapiPath)) {
    res.setHeader("Content-Type", "application/json; charset=utf-8");
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Cache-Control", "public, max-age=300");
    return res.sendFile(openapiPath);
  }
  return res.status(404).json({ error: "OpenAPI specification not found." });
});

router.get("/api/v1/postman.json", (_req, res) => {
  const collection = {
    info: {
      name: "Smart Link NG Enterprise REST API v2",
      schema: "https://schema.getpostman.com/json/collection/v2.1.0/collection.json",
      description: "Production REST APIs for Nigerian Identity KYC, VTU Data Bundles, Electricity & Cable TV Bills, and Wallet Settlement on smartlinkng.com.ng.",
    },
    variable: [
      { key: "baseUrl", value: PRODUCTION_DOMAIN, type: "string" },
      { key: "apiKey", value: "sk_live_YOUR_API_KEY", type: "string" },
    ],
    auth: {
      type: "bearer",
      bearer: [{ key: "token", value: "{{apiKey}}", type: "string" }],
    },
    item: [
      {
        name: "Catalog & System",
        item: [
          { name: "Get Live Service Prices", request: { method: "GET", url: "{{baseUrl}}/api/v1/services" } },
          { name: "Get Gateway Health", request: { method: "GET", url: "{{baseUrl}}/api/v1/providers/status" } },
        ],
      },
      {
        name: "Wallet & Transactions",
        item: [
          { name: "Get Wallet Balance", request: { method: "GET", url: "{{baseUrl}}/api/v1/wallet/balance" } },
          {
            name: "Create Virtual Account",
            request: { method: "POST", url: "{{baseUrl}}/api/v1/wallet/virtual-account", body: { mode: "raw", raw: "{}" } },
          },
          { name: "Query Transaction", request: { method: "GET", url: "{{baseUrl}}/api/v1/transactions/SL-REF-EXAMPLE" } },
        ],
      },
      {
        name: "Identity & KYC",
        item: [
          {
            name: "Verify NIN",
            request: {
              method: "POST",
              url: "{{baseUrl}}/api/v1/nin/verify",
              header: [{ key: "Content-Type", value: "application/json" }],
              body: { mode: "raw", raw: JSON.stringify({ nin: "65406875569", generateSlip: true, format: "standard", includeRawData: false }, null, 2) },
            },
          },
          {
            name: "Verify Virtual NIN (vNIN)",
            request: {
              method: "POST",
              url: "{{baseUrl}}/api/v1/vnin/verify",
              header: [{ key: "Content-Type", value: "application/json" }],
              body: { mode: "raw", raw: JSON.stringify({ vnin: "AB123456789012CD", generateSlip: false, includeRawData: false }, null, 2) },
            },
          },
          {
            name: "Verify BVN",
            request: {
              method: "POST",
              url: "{{baseUrl}}/api/v1/bvn/verify",
              header: [{ key: "Content-Type", value: "application/json" }],
              body: { mode: "raw", raw: JSON.stringify({ bvn: "22465834435", generateSlip: false, format: "bvn_slip", includeRawData: false }, null, 2) },
            },
          },
          {
            name: "Verify CAC Registration",
            request: {
              method: "POST",
              url: "{{baseUrl}}/api/v1/cac/verify",
              header: [{ key: "Content-Type", value: "application/json" }],
              body: { mode: "raw", raw: JSON.stringify({ rcNumber: "RC1234567", companyType: "LTD", includeRawData: false }, null, 2) },
            },
          },
          {
            name: "Verify TIN",
            request: {
              method: "POST",
              url: "{{baseUrl}}/api/v1/tin/verify",
              header: [{ key: "Content-Type", value: "application/json" }],
              body: { mode: "raw", raw: JSON.stringify({ tin: "12345678-0001", includeRawData: false }, null, 2) },
            },
          },
          {
            name: "Resolve Bank Account (NUBAN)",
            request: {
              method: "POST",
              url: "{{baseUrl}}/api/v1/bank/resolve",
              header: [{ key: "Content-Type", value: "application/json" }],
              body: { mode: "raw", raw: JSON.stringify({ accountNumber: "0123456789", bankCode: "058", includeRawData: false }, null, 2) },
            },
          },
          {
            name: "Verify Voter's Card",
            request: {
              method: "POST",
              url: "{{baseUrl}}/api/v1/voters-card/verify",
              header: [{ key: "Content-Type", value: "application/json" }],
              body: { mode: "raw", raw: JSON.stringify({ vin: "90F5B12345678901234", state: "Lagos", includeRawData: false }, null, 2) },
            },
          },
          {
            name: "Verify Driver's License",
            request: {
              method: "POST",
              url: "{{baseUrl}}/api/v1/drivers-license/verify",
              header: [{ key: "Content-Type", value: "application/json" }],
              body: { mode: "raw", raw: JSON.stringify({ licenseNumber: "ABC12345AA12", dob: "1990-01-01", includeRawData: false }, null, 2) },
            },
          },
          { name: "Download Official PDF Slip", request: { method: "GET", url: "{{baseUrl}}/api/v1/slips/SLIP-EXAMPLE01/pdf" } },
        ],
      },
      {
        name: "VTU Data Bundles",
        item: [
          { name: "List Live Data Plans", request: { method: "GET", url: "{{baseUrl}}/api/v1/vtu/data/plans?network=MTN" } },
          {
            name: "Purchase Data Bundle",
            request: {
              method: "POST",
              url: "{{baseUrl}}/api/v1/vtu/data",
              header: [{ key: "Content-Type", value: "application/json" }],
              body: { mode: "raw", raw: JSON.stringify({ network: "MTN", phone: "08012345678", planId: 20 }, null, 2) },
            },
          },
        ],
      },
      {
        name: "Utility Bills (Electricity & Cable TV)",
        item: [
          {
            name: "Verify Electricity Meter",
            request: {
              method: "POST",
              url: "{{baseUrl}}/api/v1/bills/electricity/verify",
              header: [{ key: "Content-Type", value: "application/json" }],
              body: { mode: "raw", raw: JSON.stringify({ disco: "IKEDC", meterNumber: "45020102030", meterType: "PREPAID" }, null, 2) },
            },
          },
          {
            name: "Pay Electricity Bill",
            request: {
              method: "POST",
              url: "{{baseUrl}}/api/v1/bills/electricity/pay",
              header: [{ key: "Content-Type", value: "application/json" }],
              body: {
                mode: "raw",
                raw: JSON.stringify({ disco: "IKEDC", meterNumber: "45020102030", meterType: "PREPAID", amount: 1000, phone: "08012345678" }, null, 2),
              },
            },
          },
          { name: "List Cable TV Packages", request: { method: "GET", url: "{{baseUrl}}/api/v1/bills/cable/plans?provider=DSTV" } },
          {
            name: "Verify Cable Smartcard",
            request: {
              method: "POST",
              url: "{{baseUrl}}/api/v1/bills/cable/verify",
              header: [{ key: "Content-Type", value: "application/json" }],
              body: { mode: "raw", raw: JSON.stringify({ provider: "DSTV", smartcardNumber: "1029384756" }, null, 2) },
            },
          },
          {
            name: "Pay Cable TV Subscription",
            request: {
              method: "POST",
              url: "{{baseUrl}}/api/v1/bills/cable/pay",
              header: [{ key: "Content-Type", value: "application/json" }],
              body: {
                mode: "raw",
                raw: JSON.stringify({ provider: "DSTV", smartcardNumber: "1029384756", packageCode: "dstv_padi", phone: "08012345678" }, null, 2),
              },
            },
          },
        ],
      },
    ],
  };

  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Cache-Control", "public, max-age=300");
  return res.json(collection);
});

/**
 * GET /api/v1/services
 * Public live tariff & endpoint directory hydrated from Turso ServicePriceRepository.
 * Shows retail prices and convenience fees without exposing internal cost margins.
 */
router.get("/api/v1/services", async (_req, res) => {
  try {
    const db = readDB();
    const allTursoPrices = await ServicePriceRepository.getAllPrices();
    const prefetchedMap = new Map(allTursoPrices.map((row) => [row.service_id, row]));
    const [ninP, vninP, bvnP, cacP, tinP, bankP, voterP, dlP, elecP, cableP, dataP, slipStdP, slipPremP] =
      await Promise.all([
        resolveDeveloperServicePricing(db, "id_nin_ver", { prefetchedMap }),
        resolveDeveloperServicePricing(db, "id_vnin_slip", { prefetchedMap }),
        resolveDeveloperServicePricing(db, "id_bvn_ver", { prefetchedMap }),
        resolveDeveloperServicePricing(db, "id_cac_verification", { prefetchedMap }),
        resolveDeveloperServicePricing(db, "id_tin_verification", { prefetchedMap }),
        resolveDeveloperServicePricing(db, "id_bank_account_verification", { prefetchedMap }),
        resolveDeveloperServicePricing(db, "id_voters_card_ver", { prefetchedMap }),
        resolveDeveloperServicePricing(db, "id_drivers_license_ver", { prefetchedMap }),
        resolveDeveloperServicePricing(db, "vtu_electricity", { prefetchedMap }),
        resolveDeveloperServicePricing(db, "vtu_cable", { prefetchedMap }),
        resolveDeveloperServicePricing(db, "vtu_data", { prefetchedMap }),
        resolveDeveloperServicePricing(db, "slip_standard", { prefetchedMap }),
        resolveDeveloperServicePricing(db, "slip_premium", { prefetchedMap }),
      ]);

    res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate");
    res.setHeader("Pragma", "no-cache");
    return res.json({
      status: "success",
      code: 200,
      currency: "NGN",
      domain: PRODUCTION_DOMAIN,
      services: [
        {
          id: "nin_verify",
          name: "NIN Verification",
          endpoint: "POST /api/v1/nin/verify",
          price: ninP.sellingPrice,
          slipAddonFee: slipStdP.sellingPrice,
          premiumSlipAddonFee: slipPremP.sellingPrice,
          active: ninP.isActive,
        },
        {
          id: "vnin_verify",
          name: "Virtual NIN (vNIN) Verification",
          endpoint: "POST /api/v1/vnin/verify",
          price: vninP.sellingPrice,
          slipAddonFee: slipStdP.sellingPrice,
          active: vninP.isActive,
        },
        {
          id: "bvn_verify",
          name: "BVN Verification",
          endpoint: "POST /api/v1/bvn/verify",
          price: bvnP.sellingPrice,
          slipAddonFee: slipStdP.sellingPrice,
          active: bvnP.isActive,
        },
        {
          id: "cac_verify",
          name: "CAC Corporate Lookup",
          endpoint: "POST /api/v1/cac/verify",
          price: cacP.sellingPrice,
          active: cacP.isActive,
        },
        {
          id: "tin_verify",
          name: "TIN Tax Verification",
          endpoint: "POST /api/v1/tin/verify",
          price: tinP.sellingPrice,
          active: tinP.isActive,
        },
        {
          id: "bank_resolve",
          name: "NUBAN Bank Account Resolve",
          endpoint: "POST /api/v1/bank/resolve",
          price: bankP.sellingPrice,
          active: bankP.isActive,
        },
        {
          id: "voters_card_verify",
          name: "Voter's Card Verification",
          endpoint: "POST /api/v1/voters-card/verify",
          price: voterP.sellingPrice,
          active: voterP.isActive,
        },
        {
          id: "drivers_license_verify",
          name: "Driver's License Verification",
          endpoint: "POST /api/v1/drivers-license/verify",
          price: dlP.sellingPrice,
          active: dlP.isActive,
        },
        {
          id: "vtu_data",
          name: "SME & Corporate Data Bundles",
          endpoint: "POST /api/v1/vtu/data",
          plansEndpoint: "GET /api/v1/vtu/data/plans",
          pricingModel: "PER_PLAN_LIVE",
          minimumPlatformMarkup: dataP.serviceCharge,
          active: dataP.isActive,
        },
        {
          id: "electricity_verify",
          name: "Electricity Meter Validation",
          endpoint: "POST /api/v1/bills/electricity/verify",
          price: 0,
          active: elecP.isActive,
        },
        {
          id: "electricity_pay",
          name: "Electricity Meter Token Purchase",
          endpoint: "POST /api/v1/bills/electricity/pay",
          convenienceFee: elecP.serviceCharge,
          minimumAmount: 1000,
          maximumAmount: 500000,
          active: elecP.isActive,
        },
        {
          id: "cable_verify",
          name: "Cable TV Smartcard Validation",
          endpoint: "POST /api/v1/bills/cable/verify",
          price: 0,
          active: cableP.isActive,
        },
        {
          id: "cable_pay",
          name: "Cable TV Bouquet Subscription",
          endpoint: "POST /api/v1/bills/cable/pay",
          plansEndpoint: "GET /api/v1/bills/cable/plans",
          convenienceFee: cableP.serviceCharge,
          active: cableP.isActive,
        },
      ],
    });
  } catch (err: any) {
    return res.status(500).json({ status: "error", code: 500, error: err?.message || "Failed to load service catalog." });
  }
});

/**
 * GET /api/v1/providers/status
 * Real gateway health & routing status read directly from configured providers & runtime metrics.
 */
router.get("/api/v1/providers/status", async (_req, res) => {
  try {
    const db = readDB();
    const providers = Array.isArray(db.api_providers) ? db.api_providers : [];
    const metrics = Array.isArray(db.provider_health_metrics) ? db.provider_health_metrics : [];

    const services = [
      { code: "IDENTITY_NIN", label: "NIN / vNIN Verification", match: ["identro", "lumiid"] },
      { code: "IDENTITY_BVN", label: "BVN & Bank Account Resolve", match: ["identro", "lumiid"] },
      { code: "CORPORATE_CAC_TIN", label: "CAC & TIN Registry", match: ["identro", "lumiid"] },
      { code: "TELECOM_DATA", label: "Telecom Data Bundles", match: ["bigisub", "clubkonnect"] },
      { code: "UTILITY_BILLS", label: "Electricity & Cable TV", match: ["bigisub", "clubkonnect"] },
      { code: "VIRTUAL_ACCOUNTS", label: "Dedicated Virtual Accounts", match: ["aspfiy"] },
    ];

    const report = services.map((svc) => {
      const matchingProviders = providers.filter((p: any) => {
        const idName = `${p?.id || ""} ${p?.name || ""}`.toLowerCase();
        return svc.match.some((m) => idName.includes(m));
      });
      const enabledCount = matchingProviders.filter((p: any) => {
        const st = String(p?.status || "").toUpperCase();
        return p?.isActive !== false && st !== "DISABLED" && st !== "SUSPENDED";
      }).length;

      const relevantMetrics = metrics.filter((m: any) => {
        const mName = `${m?.providerId || ""} ${m?.providerName || ""}`.toLowerCase();
        return svc.match.some((k) => mName.includes(k));
      });
      const totalQueries = relevantMetrics.reduce((acc: number, m: any) => acc + Number(m?.totalQueries || 0), 0);
      const successQueries = relevantMetrics.reduce((acc: number, m: any) => acc + Number(m?.successQueries || 0), 0);
      const weightedLatency =
        totalQueries > 0
          ? Math.round(
              relevantMetrics.reduce((acc: number, m: any) => acc + Number(m?.avgLatencyMs || 0) * Number(m?.totalQueries || 0), 0) /
                totalQueries
            )
          : null;

      return {
        service: svc.code,
        label: svc.label,
        status: enabledCount > 0 ? "OPERATIONAL" : "UNCONFIGURED",
        activeGateways: enabledCount,
        observedSuccessRate: totalQueries > 0 ? `${Math.round((successQueries / totalQueries) * 1000) / 10}%` : null,
        observedAvgLatencyMs: weightedLatency,
        sampleSize: totalQueries,
      };
    });

    res.setHeader("Cache-Control", "no-store");
    return res.json({
      status: "success",
      code: 200,
      checkedAt: new Date().toISOString(),
      environment: "production",
      gateways: report,
    });
  } catch (err: any) {
    return res.status(500).json({ status: "error", code: 500, error: err?.message || "Failed to retrieve gateway health." });
  }
});

/**
 * -----------------------------------------------------------------------------
 * 3. WALLET, VIRTUAL ACCOUNTS, TRANSACTIONS & PDF SLIPS (Bearer sk_live_...)
 * -----------------------------------------------------------------------------
 */

router.get("/api/v1/wallet/balance", authenticateDeveloperApiKey, async (req: any, res) => {
  try {
    const db = readDB();
    const uid = req.apiUser.uid;
    const wallet = await ServerWalletEngine.getOrCreateWallet(db, uid);
    const liveBal = Number(wallet?.balance ?? wallet?.currentBalance ?? req.apiUser.walletBalance ?? 0);

    let virtualAccounts: any[] = [];
    try {
      const tursoVas = await VirtualAccountRepository.findByUserId(uid);
      if (Array.isArray(tursoVas) && tursoVas.length > 0) {
        virtualAccounts = tursoVas.map((v: any) => ({
          bankName: v.bank_name,
          accountNumber: v.account_number,
          accountName: v.account_name,
          status: v.is_active ? "ACTIVE" : "INACTIVE",
        }));
      }
    } catch {}

    if (virtualAccounts.length === 0 && Array.isArray(db.virtualAccounts)) {
      virtualAccounts = db.virtualAccounts
        .filter((va: any) => va.userId === uid)
        .map((va: any) => ({
          bankName: va.bankName,
          accountNumber: va.accountNumber,
          accountName: va.accountName,
          status: va.status || "ACTIVE",
        }));
    }

    return res.status(200).json({
      status: "success",
      code: 200,
      data: {
        uid,
        email: req.apiUser.email,
        availableBalance: liveBal,
        heldBalance: Number(wallet?.heldBalance || 0),
        currency: "NGN",
        virtualAccounts,
      },
    });
  } catch (err: any) {
    return res.status(500).json({
      status: "error",
      code: 500,
      error: err?.message || "Failed to retrieve wallet balance.",
      errorCode: "WALLET_QUERY_FAILED",
    });
  }
});

router.post("/api/v1/wallet/virtual-account", authenticateDeveloperApiKey, async (req: any, res) => {
  try {
    const db = readDB();
    const uid = req.apiUser.uid;
    const result = await getOrCreateUserVirtualAccount(uid, db);
    const va = result.account || result.virtualAccount;

    if (!result.success || !va?.accountNumber) {
      return res.status(502).json({
        status: "error",
        code: 502,
        error: "Virtual account bank rail is temporarily unavailable.",
        errorCode: "VIRTUAL_ACCOUNT_FAILED",
      });
    }

    dispatchDeveloperWebhook(req.apiUser, "wallet.virtual_account.ready", {
      uid,
      bankName: va.bankName,
      accountNumber: va.accountNumber,
      accountName: va.accountName,
    });

    return res.status(200).json({
      status: "success",
      code: 200,
      message: "Dedicated funding virtual account resolved successfully.",
      data: {
        bankName: va.bankName || "PalmPay",
        accountNumber: va.accountNumber,
        accountName: va.accountName,
        reference: va.providerReference || va.reference || `SL-${uid}`,
        status: va.status || "ACTIVE",
      },
    });
  } catch (err: any) {
    return res.status(500).json({
      status: "error",
      code: 500,
      error: sanitizeErrorMessage(err?.message) || "Failed to create or resolve virtual account.",
      errorCode: "VIRTUAL_ACCOUNT_ERROR",
    });
  }
});

router.get("/api/v1/transactions/:reference", authenticateDeveloperApiKey, async (req: any, res) => {
  try {
    const reference = String(req.params.reference || "").trim();
    const uid = req.apiUser.uid;
    if (!reference) {
      return res.status(400).json({ status: "error", code: 400, error: "Transaction reference is required." });
    }

    let tx: any = null;
    try {
      const tursoTx = await TransactionRepository.findByReference(reference);
      if (tursoTx && tursoTx.user_id === uid) {
        tx = {
          reference: tursoTx.reference,
          type: tursoTx.service_type || tursoTx.service_category,
          serviceName: tursoTx.service_name,
          amount: Number(tursoTx.amount || 0),
          fee: Number(tursoTx.fee || 0),
          status: tursoTx.status,
          description: tursoTx.description,
          providerReference: tursoTx.provider_reference,
          createdAt: tursoTx.created_at,
          updatedAt: tursoTx.updated_at,
        };
      } else if (tursoTx && tursoTx.user_id !== uid) {
        return res.status(403).json({
          status: "error",
          code: 403,
          error: "Access denied. Transaction belongs to another account.",
          errorCode: "FORBIDDEN",
        });
      }
    } catch {}

    if (!tx) {
      const db = readDB();
      const localTx = (db.transactions || []).find((t: any) => t.reference === reference || t.transactionId === reference);
      if (localTx) {
        if (localTx.userId && localTx.userId !== uid) {
          return res.status(403).json({
            status: "error",
            code: 403,
            error: "Access denied. Transaction belongs to another account.",
            errorCode: "FORBIDDEN",
          });
        }
        tx = {
          reference: localTx.reference,
          type: localTx.type,
          serviceName: localTx.serviceName,
          amount: Number(localTx.amount || 0),
          fee: Number(localTx.fee || 0),
          status: localTx.status,
          description: localTx.description,
          providerReference: localTx.providerReference,
          token: localTx.token,
          units: localTx.units,
          createdAt: localTx.createdAt,
          updatedAt: localTx.updatedAt,
        };
      }
    }

    if (!tx) {
      return res.status(404).json({
        status: "error",
        code: 404,
        error: `Transaction ${reference} not found.`,
        errorCode: "NOT_FOUND",
      });
    }

    return res.status(200).json({ status: "success", code: 200, data: tx });
  } catch (err: any) {
    return res.status(500).json({ status: "error", code: 500, error: err?.message || "Failed to query transaction." });
  }
});

router.get("/api/v1/slips/:slipId/pdf", authenticateDeveloperApiKey, async (req: any, res) => {
  try {
    const slipId = String(req.params.slipId || "").trim();
    const uid = req.apiUser.uid;
    const db = readDB();

    let slip = (db.slips || []).find((s: any) => s.slipId === slipId || s.id === slipId);
    if (!slip) {
      slip = await getSlipFromTurso(slipId);
    }
    if (!slip) {
      return res.status(404).json({ status: "error", code: 404, error: "Slip record not found.", errorCode: "SLIP_NOT_FOUND" });
    }
    if (slip.userId !== uid) {
      return res.status(403).json({ status: "error", code: 403, error: "Forbidden: Slip belongs to another developer account.", errorCode: "FORBIDDEN" });
    }

    const isBvnSlip = slip.slipType === "BVN_SLIP" || slip.formatType === "BVN_SLIP_1";
    const isBvnCard = !isBvnSlip && (slip.slipType === "BVN_CARD" || slip.formatType === "BVN_CARD" || (slip.serviceType === "BVN" && !isBvnSlip));
    const isRegular = !isBvnSlip && !isBvnCard && (slip.slipType === "REGULAR" || slip.formatType === "NIN_REGULAR");

    const slipData: IdentitySlipData = {
      firstName: slip.holderData?.firstName,
      lastName: slip.holderData?.surname || slip.holderData?.lastName,
      middleName: slip.holderData?.middleName,
      fullName: slip.holderData?.fullName,
      gender: slip.holderData?.gender,
      dateOfBirth: slip.holderData?.dateOfBirth,
      photoUrl: slip.holderData?.photoUrl,
      nin: slip.identificationNumber || slip.holderData?.nin,
      bvn: slip.holderData?.bvn || (slip.serviceType === "BVN" ? slip.identificationNumber : undefined),
      idNumber: slip.identificationNumber,
      phoneNumber: slip.holderData?.phoneNumber || slip.holderData?.phone,
      trackingId: slip.holderData?.trackingId,
      address: slip.holderData?.address,
      originState: slip.holderData?.stateOfOrigin,
      originLga: slip.holderData?.lga,
      enrolmentInstitution: slip.holderData?.enrolmentInstitution,
      enrolmentBranch: slip.holderData?.enrolmentBranch,
      maritalStatus: slip.holderData?.maritalStatus,
      slipType: isBvnSlip ? "BVN_SLIP" : isBvnCard ? "BVN_CARD" : isRegular ? "REGULAR" : "PREMIUM",
      providerReference: slip.reference,
      engineTransactionId: slip.slipId,
      verificationDate: slip.createdAt ? new Date(slip.createdAt) : new Date(),
    };

    const templateName = isBvnSlip
      ? "BVN Slip.pdf"
      : isBvnCard
      ? "BVN Card.pdf"
      : isRegular
      ? "Regular Slip.pdf"
      : "Premium NIN Slip.pdf";
    const candidates = [
      path.resolve(process.cwd(), templateName),
      path.resolve(process.cwd(), "public", templateName),
      path.resolve(process.cwd(), "public", "assets", templateName),
      path.resolve(process.cwd(), "public", "templates", templateName),
    ];
    const templatePath = candidates.find((p) => fs.existsSync(p));
    if (!templatePath) {
      return res.status(500).json({ status: "error", code: 500, error: "PDF slip template is not available on server." });
    }

    const templateBytes = fs.readFileSync(templatePath);
    const pdfBytes = await generateIdentitySlipPdf(templateBytes, slipData);
    res.setHeader("Content-Type", "application/pdf");
    res.setHeader("Content-Disposition", `attachment; filename="${slipId}.pdf"`);
    return res.send(Buffer.from(pdfBytes));
  } catch (err: any) {
    return res.status(500).json({ status: "error", code: 500, error: err?.message || "Failed to generate slip PDF." });
  }
});

/**
 * -----------------------------------------------------------------------------
 * 4. IDENTITY & KYC VERIFICATION ENDPOINTS (100% Real Provider Failover + Margins)
 * -----------------------------------------------------------------------------
 */

async function executeIdentityApiVerification(
  req: any,
  res: express.Response,
  config: {
    serviceCode: "NIN" | "VNIN" | "BVN" | "CAC" | "TIN" | "BANK_ACCOUNT" | "VOTER_CARD" | "DRIVER_LICENSE";
    priceServiceId: string;
    targetId: string;
    serviceLabel: string;
    recipientLabel: string;
    extraData?: Record<string, any>;
    generateSlip?: boolean;
    slipFormat?: string;
    includeRawData?: boolean;
    mapResponseData: (
      rawData: any,
      demographics: ReturnType<typeof extractDemographicFields>,
      slipUrl?: string,
      signedQr?: string,
      slipId?: string
    ) => any;
  }
) {
  const uid = req.apiUser.uid;
  const db = readDB();
  const idem = await acquireIdempotencyLock(req, uid);
  if (idem.error) {
    return res.status(idem.error.status).json({ status: "error", code: idem.error.status, error: idem.error.message, errorCode: idem.error.errorCode });
  }
  if (idem.replay) {
    return res.status(idem.replay.httpStatus).json(idem.replay.body);
  }

  try {
    const pricing = await resolveDeveloperServicePricing(db, config.priceServiceId, {
      generateSlip: config.generateSlip,
      slipFormat: config.slipFormat,
    });
    if (!pricing.isActive) {
      releaseIdempotency(idem.cacheKey);
      return res.status(503).json({
        status: "error",
        code: 503,
        error: `${config.serviceLabel} service is currently disabled by administrator.`,
        errorCode: "SERVICE_DISABLED",
      });
    }

    const valCheck = await ServerWalletEngine.validateWalletForPurchase(db, uid, pricing.totalPrice);
    if (!valCheck.valid) {
      releaseIdempotency(idem.cacheKey);
      return res.status(402).json({
        status: "error",
        code: 402,
        error: valCheck.error || `Insufficient balance. Required: ₦${pricing.totalPrice.toFixed(2)}.`,
        errorCode: "INSUFFICIENT_BALANCE",
        requiredAmount: pricing.totalPrice,
        availableBalance: valCheck.availableBalance ?? 0,
      });
    }

    const reference = secureRandomId(`SL-API-${config.serviceCode.slice(0, 4)}-`, 8);
    let debitRes;
    try {
      debitRes = await ServerWalletEngine.debitWallet(db, {
        userId: uid,
        amount: pricing.totalPrice,
        serviceName: `${config.serviceLabel} (API)`,
        provider: "SmartLink Identity Network",
        description: `Developer API ${config.serviceLabel} for ${config.recipientLabel}`,
        reference,
        idempotencyKey: idem.key ? `${uid}:${idem.key}` : undefined,
        fee: pricing.slipSurcharge,
        recipientDetails: config.recipientLabel,
        type: "API_IDENTITY_VERIFICATION",
        providerReference: `PENDING_${reference}`,
      });
    } catch (debitErr: any) {
      releaseIdempotency(idem.cacheKey);
      return res.status(402).json({
        status: "error",
        code: 402,
        error: debitErr?.message || "Wallet debit failed due to insufficient balance.",
        errorCode: "INSUFFICIENT_BALANCE",
      });
    }

    const portalResult = await MultiProviderRoutingEngine.executeWithFailover(db, {
      service: config.serviceCode,
      targetId: config.targetId,
      userId: uid,
      userEmail: req.apiUser.email || "",
      amount: pricing.totalPrice,
      smartlinkReference: reference,
      extraData: {
        ...(config.extraData || {}),
        service: config.serviceCode,
        targetId: config.targetId,
        consent: true,
      },
    });

    if (!portalResult.success) {
      let currentBalAfterRefund = debitRes.wallet.currentBalance;
      try {
        const refundRes = await ServerWalletEngine.creditWallet(db, {
          userId: uid,
          amount: pricing.totalPrice,
          serviceName: `${config.serviceLabel} Refund`,
          provider: "SmartLink Refund Engine",
          description: `Automatic refund for failed ${config.serviceLabel} [${reference}]`,
          reference: `REFUND-${reference}`,
          type: "WALLET_REFUND",
        });
        currentBalAfterRefund = refundRes.wallet.currentBalance;
      } catch (refundErr) {
        console.error(`[Developer API ${config.serviceCode}] Refund failed:`, refundErr);
      }

      recordDeveloperProfitTelemetry(db, {
        userId: uid,
        service: config.serviceCode,
        reference,
        providerName: portalResult.providerName || "Identity Switch",
        costPrice: pricing.costPrice,
        sellingPrice: pricing.totalPrice,
        profitMargin: 0,
        status: "FAILED_REFUNDED",
        responseTimeMs: portalResult.responseTimeMs,
      });

      const failBody = {
        status: "error",
        code: 422,
        reference,
        error: sanitizeErrorMessage(portalResult.error) || `${config.serviceLabel} verification failed on upstream registries.`,
        errorCode: "VERIFICATION_FAILED",
        refunded: true,
        feeCharged: 0,
        balanceRemaining: currentBalAfterRefund,
        responseTimeMs: portalResult.responseTimeMs,
      };
      finalizeIdempotency(idem.cacheKey, 422, failBody);
      dispatchDeveloperWebhook(req.apiUser, "verification.failed_refunded", {
        service: config.serviceCode,
        reference,
        refunded: true,
      });
      return res.status(422).json(failBody);
    }

    const rawData = portalResult.data || {};
    const demographics = extractDemographicFields(rawData, config.extraData);

    let slipId: string | undefined;
    let slipUrl: string | undefined;
    if (
      config.generateSlip &&
      (config.serviceCode === "NIN" || config.serviceCode === "VNIN" || config.serviceCode === "BVN")
    ) {
      slipId = await createAndStoreSlip(db, {
        userId: uid,
        reference,
        serviceType: config.serviceCode,
        format: config.slipFormat || "standard",
        identificationNumber: config.targetId,
        demographics,
        extraRaw: rawData,
      });
      slipUrl = `${PRODUCTION_DOMAIN}/api/v1/slips/${slipId}/pdf`;
    }

    let signedQr: string | undefined;
    if (config.serviceCode === "NIN" || config.serviceCode === "VNIN") {
      signedQr = signQRPayload({
        nin: config.targetId,
        firstName: demographics.firstName,
        surname: demographics.surname,
        middleName: demographics.middleName,
        dob: demographics.dateOfBirth,
      });
    }

    recordDeveloperProfitTelemetry(db, {
      userId: uid,
      service: config.serviceCode,
      reference,
      providerName: portalResult.providerName || "Identity Switch",
      providerReference: portalResult.providerReference,
      costPrice: pricing.costPrice,
      sellingPrice: pricing.totalPrice,
      profitMargin: pricing.profitMargin,
      status: "SUCCESS",
      responseTimeMs: portalResult.responseTimeMs,
    });

    const mappedData = config.mapResponseData(rawData, demographics, slipUrl, signedQr, slipId);
    const includeRaw = Boolean(config.includeRawData);
    const rawUpstreamSource = portalResult.rawResponse ?? rawData?.rawFields ?? rawData;
    const responseData =
      includeRaw && rawUpstreamSource
        ? {
            ...mappedData,
            rawProviderData: sanitizeRawProviderPayload(rawUpstreamSource),
          }
        : mappedData;

    const okBody = {
      status: "success",
      code: 200,
      message: `${config.serviceLabel} completed successfully.`,
      reference,
      feeCharged: pricing.totalPrice,
      balanceRemaining: debitRes.wallet.currentBalance,
      responseTimeMs: portalResult.responseTimeMs,
      data: responseData,
    };

    finalizeIdempotency(idem.cacheKey, 200, okBody);
    dispatchDeveloperWebhook(req.apiUser, "verification.completed", {
      service: config.serviceCode,
      reference,
      feeCharged: pricing.totalPrice,
      slipId,
      slipUrl,
    });
    return res.status(200).json(okBody);
  } catch (err: any) {
    releaseIdempotency(idem.cacheKey);
    return res.status(500).json({
      status: "error",
      code: 500,
      error: sanitizeErrorMessage(err?.message) || `Unexpected error processing ${config.serviceLabel}.`,
      errorCode: "INTERNAL_ERROR",
    });
  }
}

router.post("/api/v1/nin/verify", authenticateDeveloperApiKey, async (req: any, res) => {
  const nin = String(req.body?.nin || "").trim();
  if (!/^\d{11}$/.test(nin)) {
    return res.status(400).json({ status: "error", code: 400, error: "Invalid NIN. Must be exactly 11 numeric digits.", errorCode: "INVALID_NIN_FORMAT" });
  }
  const generateSlip = Boolean(req.body?.generateSlip);
  const format = String(req.body?.format || "standard").toLowerCase();
  const includeRawData = Boolean(req.body?.includeRawData ?? req.body?.raw);

  return executeIdentityApiVerification(req, res, {
    serviceCode: "NIN",
    priceServiceId: "id_nin_ver",
    targetId: nin,
    serviceLabel: "NIN Verification",
    recipientLabel: `NIN:${nin.slice(0, 3)}****${nin.slice(-4)}`,
    extraData: { nin, id_number: nin, idNumber: nin, national_identity_number: nin, search_value: nin },
    generateSlip,
    slipFormat: format,
    includeRawData,
    mapResponseData: (_raw, d, slipUrl, signedQr, slipId) => ({
      nin,
      firstName: d.firstName,
      surname: d.surname,
      middleName: d.middleName,
      fullName: d.fullName,
      gender: d.gender,
      dateOfBirth: d.dateOfBirth,
      phoneNumber: d.phoneNumber,
      stateOfOrigin: d.stateOfOrigin,
      lga: d.lga,
      address: d.address,
      trackingId: d.trackingId || undefined,
      photoUrl: d.photoUrl || undefined,
      slipId,
      slipUrl,
      signedQrPayload: signedQr,
      verified: true,
    }),
  });
});

router.post("/api/v1/vnin/verify", authenticateDeveloperApiKey, async (req: any, res) => {
  const vnin = String(req.body?.vnin || "").trim().toUpperCase();
  if (!/^[A-Z0-9]{16}$/.test(vnin)) {
    return res.status(400).json({ status: "error", code: 400, error: "Invalid vNIN. Must be exactly 16 alphanumeric characters.", errorCode: "INVALID_VNIN_FORMAT" });
  }
  const generateSlip = Boolean(req.body?.generateSlip);
  const format = String(req.body?.format || "standard").toLowerCase();
  const includeRawData = Boolean(req.body?.includeRawData ?? req.body?.raw);

  return executeIdentityApiVerification(req, res, {
    serviceCode: "VNIN",
    priceServiceId: "id_vnin_slip",
    targetId: vnin,
    serviceLabel: "Virtual NIN Verification",
    recipientLabel: `vNIN:${vnin.slice(0, 4)}****${vnin.slice(-4)}`,
    extraData: { vnin, nin: vnin, id_number: vnin, idNumber: vnin },
    generateSlip,
    slipFormat: format,
    includeRawData,
    mapResponseData: (_raw, d, slipUrl, signedQr, slipId) => ({
      vnin,
      firstName: d.firstName,
      surname: d.surname,
      middleName: d.middleName,
      fullName: d.fullName,
      gender: d.gender,
      dateOfBirth: d.dateOfBirth,
      phoneNumber: d.phoneNumber,
      photoUrl: d.photoUrl || undefined,
      slipId,
      slipUrl,
      signedQrPayload: signedQr,
      verified: true,
    }),
  });
});

router.post("/api/v1/bvn/verify", authenticateDeveloperApiKey, async (req: any, res) => {
  const bvn = String(req.body?.bvn || "").trim();
  if (!/^\d{11}$/.test(bvn)) {
    return res.status(400).json({ status: "error", code: 400, error: "Invalid BVN. Must be exactly 11 numeric digits.", errorCode: "INVALID_BVN_FORMAT" });
  }
  const generateSlip = Boolean(req.body?.generateSlip);
  const format = String(req.body?.format || "bvn_slip").toLowerCase();
  const includeRawData = Boolean(req.body?.includeRawData ?? req.body?.raw);

  return executeIdentityApiVerification(req, res, {
    serviceCode: "BVN",
    priceServiceId: "id_bvn_ver",
    targetId: bvn,
    serviceLabel: "BVN Verification",
    recipientLabel: `BVN:${bvn.slice(0, 3)}****${bvn.slice(-4)}`,
    extraData: { bvn, id_number: bvn, idNumber: bvn, number: bvn, bvn_number: bvn, search_value: bvn, consent: true },
    generateSlip,
    slipFormat: format,
    includeRawData,
    mapResponseData: (raw, d, slipUrl, _signedQr, slipId) => ({
      bvn,
      firstName: d.firstName,
      surname: d.surname,
      middleName: d.middleName,
      fullName: d.fullName,
      gender: d.gender,
      dateOfBirth: d.dateOfBirth,
      phoneNumber: d.phoneNumber,
      enrollmentBank: raw.enrollmentBank || raw.enrolmentInstitution || undefined,
      enrollmentBranch: raw.enrollmentBranch || raw.enrolmentBranch || undefined,
      levelOfAccount: raw.levelOfAccount || undefined,
      watchListed: raw.watchListed ?? false,
      photoUrl: d.photoUrl || undefined,
      slipId,
      slipUrl,
      verified: true,
    }),
  });
});

router.post("/api/v1/cac/verify", authenticateDeveloperApiKey, async (req: any, res) => {
  const rcNumber = String(req.body?.rcNumber || "").trim().toUpperCase();
  if (!rcNumber || rcNumber.length < 4) {
    return res.status(400).json({ status: "error", code: 400, error: "Valid CAC Registration Number (RC, BN, or IT) is required.", errorCode: "INVALID_RC_NUMBER" });
  }
  const companyType = String(req.body?.companyType || "LTD").toUpperCase();
  const includeRawData = Boolean(req.body?.includeRawData ?? req.body?.raw);

  return executeIdentityApiVerification(req, res, {
    serviceCode: "CAC",
    priceServiceId: "id_cac_verification",
    targetId: rcNumber,
    serviceLabel: "CAC Corporate Lookup",
    recipientLabel: `CAC:${rcNumber}`,
    extraData: { rcNumber, companyType },
    includeRawData,
    mapResponseData: (raw) => ({
      rcNumber: raw.rcNumber || rcNumber,
      companyName: raw.companyName || raw.name || raw.fullName || "",
      companyType: raw.companyType || raw.classification || companyType,
      status: raw.companyStatus || raw.status || "ACTIVE",
      registrationDate: raw.registrationDate || raw.dateOfRegistration || "",
      address: raw.address || raw.headOfficeAddress || "",
      email: raw.email || raw.companyEmail || "",
      directors: raw.directors || raw.affiliates || undefined,
      verified: true,
    }),
  });
});

router.post("/api/v1/tin/verify", authenticateDeveloperApiKey, async (req: any, res) => {
  const tin = String(req.body?.tin || "").trim();
  if (!tin || tin.length < 6) {
    return res.status(400).json({ status: "error", code: 400, error: "Valid Tax Identification Number (TIN) is required.", errorCode: "INVALID_TIN" });
  }
  const includeRawData = Boolean(req.body?.includeRawData ?? req.body?.raw);

  return executeIdentityApiVerification(req, res, {
    serviceCode: "TIN",
    priceServiceId: "id_tin_verification",
    targetId: tin,
    serviceLabel: "TIN Tax Verification",
    recipientLabel: `TIN:${tin}`,
    extraData: { tin, tinNumber: tin, registrationNumber: tin },
    includeRawData,
    mapResponseData: (raw) => ({
      tin: raw.tin || raw.tinNumber || tin,
      taxpayerName: raw.taxpayerName || raw.companyName || raw.fullName || raw.name || "",
      taxOffice: raw.taxOffice || raw.firsTaxOffice || "",
      businessType: raw.businessType || "",
      phoneNumber: raw.phoneNumber || raw.phone || "",
      email: raw.email || "",
      verified: true,
    }),
  });
});

router.post("/api/v1/bank/resolve", authenticateDeveloperApiKey, async (req: any, res) => {
  const accountNumber = String(req.body?.accountNumber || "").trim();
  const bankCode = String(req.body?.bankCode || "").trim();
  if (!/^\d{10}$/.test(accountNumber) || !bankCode) {
    return res.status(400).json({
      status: "error",
      code: 400,
      error: "10-digit NUBAN accountNumber and CBN bankCode are required.",
      errorCode: "INVALID_NUBAN",
    });
  }
  const includeRawData = Boolean(req.body?.includeRawData ?? req.body?.raw);

  return executeIdentityApiVerification(req, res, {
    serviceCode: "BANK_ACCOUNT",
    priceServiceId: "id_bank_account_verification",
    targetId: accountNumber,
    serviceLabel: "NUBAN Bank Account Resolve",
    recipientLabel: `NUBAN:${accountNumber}:${bankCode}`,
    extraData: { accountNumber, bankCode },
    includeRawData,
    mapResponseData: (raw) => ({
      accountNumber: raw.accountNumber || accountNumber,
      accountName: raw.accountName || raw.fullName || raw.name || "",
      bankCode: raw.bankCode || bankCode,
      bankName: raw.bankName || raw.bank || "",
      bvn: raw.bvn || undefined,
      verified: true,
    }),
  });
});

router.post("/api/v1/voters-card/verify", authenticateDeveloperApiKey, async (req: any, res) => {
  const vin = String(req.body?.vin || "").trim().toUpperCase();
  if (!vin || vin.length < 10) {
    return res.status(400).json({ status: "error", code: 400, error: "Valid INEC Voter Identification Number (VIN) is required.", errorCode: "INVALID_VIN" });
  }
  const includeRawData = Boolean(req.body?.includeRawData ?? req.body?.raw);

  return executeIdentityApiVerification(req, res, {
    serviceCode: "VOTER_CARD",
    priceServiceId: "id_voters_card_ver",
    targetId: vin,
    serviceLabel: "Voter's Card Verification",
    recipientLabel: `VIN:${vin}`,
    extraData: { vin, state: req.body?.state || "", lastName: req.body?.lastName || "" },
    includeRawData,
    mapResponseData: (raw, d) => ({
      vin: raw.vin || vin,
      fullName: d.fullName,
      firstName: d.firstName,
      surname: d.surname,
      gender: d.gender,
      dateOfBirth: d.dateOfBirth,
      state: raw.state || d.stateOfOrigin,
      lga: d.lga,
      pollingUnit: raw.pollingUnit || raw.polling_unit || "",
      verified: true,
    }),
  });
});

router.post("/api/v1/drivers-license/verify", authenticateDeveloperApiKey, async (req: any, res) => {
  const licenseNumber = String(req.body?.licenseNumber || req.body?.frscNumber || "").trim().toUpperCase();
  if (!licenseNumber || licenseNumber.length < 6) {
    return res.status(400).json({ status: "error", code: 400, error: "Valid FRSC Driver's License number is required.", errorCode: "INVALID_LICENSE_NO" });
  }
  const includeRawData = Boolean(req.body?.includeRawData ?? req.body?.raw);

  return executeIdentityApiVerification(req, res, {
    serviceCode: "DRIVER_LICENSE",
    priceServiceId: "id_drivers_license_ver",
    targetId: licenseNumber,
    serviceLabel: "Driver's License Verification",
    recipientLabel: `FRSC:${licenseNumber}`,
    extraData: {
      licenseNumber,
      dob: req.body?.dob || req.body?.dateOfBirth || "",
      dateOfBirth: req.body?.dob || req.body?.dateOfBirth || "",
    },
    includeRawData,
    mapResponseData: (raw, d) => ({
      licenseNumber: raw.licenseNumber || licenseNumber,
      fullName: d.fullName,
      firstName: d.firstName,
      surname: d.surname,
      gender: d.gender,
      dateOfBirth: d.dateOfBirth,
      issueDate: raw.issuedDate || raw.issueDate || "",
      expiryDate: raw.expiryDate || "",
      stateOfIssue: raw.stateOfIssue || d.stateOfOrigin,
      photoUrl: d.photoUrl || undefined,
      verified: true,
    }),
  });
});

/**
 * -----------------------------------------------------------------------------
 * 5. TELECOM DATA & UTILITY BILLS ENDPOINTS (100% Real Provider Execution + Profit Margins)
 * -----------------------------------------------------------------------------
 */

router.get("/api/v1/vtu/data/plans", authenticateDeveloperApiKey, async (req: any, res) => {
  try {
    const db = readDB();
    const networkFilter = String(req.query.network || "").toUpperCase().trim();
    const pricing = await resolveDeveloperServicePricing(db, "vtu_data");
    const livePlans = await fetchLiveDataPlans(db);

    const formatted = livePlans
      .filter((p) => !networkFilter || networkFilter === "ALL" || p.providerCode === networkFilter)
      .map((p) => {
        const enforcedMargin = resolveDataPlanMargin(p.profitMargin, pricing);
        const retailPrice = Math.round((Number(p.baseCost || 0) + enforcedMargin) * 100) / 100;
        return {
          planId: Number(p.planCode) || p.id,
          planCode: String(p.planCode || p.id),
          network: p.providerCode,
          name: p.planName,
          volume: p.volume || "",
          validity: p.validity || "30 Days",
          price: retailPrice,
          currency: "NGN",
        };
      });

    return res.status(200).json({
      status: "success",
      code: 200,
      count: formatted.length,
      network: networkFilter || "ALL",
      data: formatted,
    });
  } catch (err: any) {
    return res.status(500).json({
      status: "error",
      code: 500,
      error: sanitizeErrorMessage(err?.message) || "Failed to retrieve live telecom data plans.",
      errorCode: "PLANS_FETCH_FAILED",
    });
  }
});

router.post("/api/v1/vtu/data", authenticateDeveloperApiKey, async (req: any, res) => {
  const uid = req.apiUser.uid;
  const phone = normalizePhone11(req.body?.phone || req.body?.phoneNumber);
  const rawPlanId = String(req.body?.planId || req.body?.planCode || "").trim();
  const networkInput = String(req.body?.network || "").toUpperCase().trim();

  if (!isValidNigerianPhone(phone)) {
    return res.status(400).json({
      status: "error",
      code: 400,
      error: "Valid 11-digit Nigerian recipient phone number is required (e.g. 08012345678).",
      errorCode: "INVALID_PHONE_NUMBER",
    });
  }
  if (!rawPlanId) {
    return res.status(400).json({
      status: "error",
      code: 400,
      error: "planId is required. Query GET /api/v1/vtu/data/plans for active numeric plan IDs.",
      errorCode: "MISSING_PLAN_ID",
    });
  }

  const idem = await acquireIdempotencyLock(req, uid);
  if (idem.error) {
    return res.status(idem.error.status).json({ status: "error", code: idem.error.status, error: idem.error.message, errorCode: idem.error.errorCode });
  }
  if (idem.replay) {
    return res.status(idem.replay.httpStatus).json(idem.replay.body);
  }

  const db = readDB();
  try {
    const dataCfg = await resolveDeveloperServicePricing(db, "vtu_data");
    if (!dataCfg.isActive) {
      releaseIdempotency(idem.cacheKey);
      return res.status(503).json({ status: "error", code: 503, error: "Data bundle vending is temporarily disabled.", errorCode: "SERVICE_DISABLED" });
    }

    const livePlan = await getLiveDataPlanById(db, rawPlanId);
    if (!livePlan || !livePlan.baseCost || livePlan.baseCost <= 0) {
      releaseIdempotency(idem.cacheKey);
      return res.status(400).json({
        status: "error",
        code: 400,
        error: `Data plan '${rawPlanId}' was not found in active catalog. Fetch current planId values from GET /api/v1/vtu/data/plans.`,
        errorCode: "INVALID_DATA_PLAN",
      });
    }

    const resolvedNetwork = networkInput || livePlan.providerCode || detectNetworkFromPhone(phone) || "MTN";
    const baseCost = Number(livePlan.baseCost);
    const margin = resolveDataPlanMargin(livePlan.profitMargin, dataCfg);
    const retailPrice = Math.round((baseCost + margin) * 100) / 100;

    const walletVal = await ServerWalletEngine.validateWalletForPurchase(db, uid, retailPrice);
    if (!walletVal.valid) {
      releaseIdempotency(idem.cacheKey);
      return res.status(402).json({
        status: "error",
        code: 402,
        error: walletVal.error || `Insufficient wallet balance. Required: ₦${retailPrice.toFixed(2)}.`,
        errorCode: "INSUFFICIENT_BALANCE",
        requiredAmount: retailPrice,
        availableBalance: walletVal.availableBalance ?? 0,
      });
    }

    const reference = secureRandomId("SL-DATA-", 8);
    let debitRes;
    try {
      debitRes = await ServerWalletEngine.debitWallet(db, {
        userId: uid,
        amount: retailPrice,
        serviceName: `${resolvedNetwork} Data Bundle (API)`,
        provider: "SmartLink Telecom Gateway",
        description: `Developer API ${resolvedNetwork} Data (${livePlan.planName}) to ${phone}`,
        reference,
        idempotencyKey: idem.key ? `${uid}:${idem.key}` : undefined,
        fee: margin,
        recipientDetails: `${resolvedNetwork} | ${phone}`,
        type: "VTU_DATA",
        providerReference: `PENDING_${reference}`,
      });
    } catch (debitErr: any) {
      releaseIdempotency(idem.cacheKey);
      return res.status(402).json({
        status: "error",
        code: 402,
        error: debitErr?.message || "Wallet debit failed.",
        errorCode: "INSUFFICIENT_BALANCE",
      });
    }

    const activeProv = ProviderExecutor.getActiveProviderForCategory(db, "DATA", resolvedNetwork);
    const execRes = await ProviderExecutor.executeProviderCall(db, {
      category: "DATA",
      customerId: phone,
      phoneNumber: phone,
      amount: baseCost,
      planId: String(livePlan.planCode || livePlan.id),
      planName: livePlan.planName,
      smartlinkReference: reference,
      providerCode: activeProv?.id || resolvedNetwork,
      providerName: activeProv?.name || resolvedNetwork,
      userId: uid,
      extraData: {
        network: resolvedNetwork,
        type: "DATA",
        planId: String(livePlan.planCode || livePlan.id),
        planCode: String(livePlan.planCode || livePlan.id),
        baseCost,
        profitMargin: margin,
      },
    });

    if (!execRes.success) {
      let refundedBal = debitRes.wallet.currentBalance;
      try {
        const refRes = await ServerWalletEngine.creditWallet(db, {
          userId: uid,
          amount: retailPrice,
          serviceName: "Data Purchase Refund",
          provider: "SmartLink Telecom Gateway",
          description: `Automatic refund for failed ${resolvedNetwork} data purchase to ${phone} [${reference}]`,
          reference: `REFUND-${reference}`,
          type: "WALLET_REFUND",
        });
        refundedBal = refRes.wallet.currentBalance;
      } catch {}

      recordDeveloperProfitTelemetry(db, {
        userId: uid,
        service: "VTU_DATA",
        reference,
        providerName: execRes.providerName || "Telecom Switch",
        costPrice: baseCost,
        sellingPrice: retailPrice,
        profitMargin: 0,
        status: "FAILED_REFUNDED",
        responseTimeMs: execRes.responseTimeMs,
      });

      const failBody = {
        status: "error",
        code: 422,
        reference,
        error: sanitizeErrorMessage(execRes.error) || "Telecom provider could not deliver this data bundle. Your wallet was refunded.",
        errorCode: "VTU_DELIVERY_FAILED",
        refunded: true,
        feeCharged: 0,
        balanceRemaining: refundedBal,
      };
      finalizeIdempotency(idem.cacheKey, 422, failBody);
      dispatchDeveloperWebhook(req.apiUser, "vtu.data.failed_refunded", { reference, phone, refunded: true });
      return res.status(422).json(failBody);
    }

    recordDeveloperProfitTelemetry(db, {
      userId: uid,
      service: "VTU_DATA",
      reference,
      providerName: execRes.providerName || "Telecom Switch",
      providerReference: execRes.providerReference,
      costPrice: baseCost,
      sellingPrice: retailPrice,
      profitMargin: margin,
      status: "SUCCESS",
      responseTimeMs: execRes.responseTimeMs,
    });

    const okBody = {
      status: "success",
      code: 200,
      message: `${livePlan.planName} delivered successfully to ${phone}.`,
      reference,
      amountPaid: retailPrice,
      balanceRemaining: debitRes.wallet.currentBalance,
      data: {
        reference,
        providerReference: execRes.providerReference || execRes.transactionId || reference,
        network: resolvedNetwork,
        phone,
        planId: livePlan.planCode || livePlan.id,
        planName: livePlan.planName,
        amountPaid: retailPrice,
        deliveryStatus: "DELIVERED",
      },
    };

    finalizeIdempotency(idem.cacheKey, 200, okBody);
    dispatchDeveloperWebhook(req.apiUser, "vtu.data.completed", okBody.data);
    return res.status(200).json(okBody);
  } catch (err: any) {
    releaseIdempotency(idem.cacheKey);
    return res.status(500).json({
      status: "error",
      code: 500,
      error: sanitizeErrorMessage(err?.message) || "Failed to process data bundle purchase.",
      errorCode: "VTU_DATA_ERROR",
    });
  }
});

router.post("/api/v1/bills/electricity/verify", authenticateDeveloperApiKey, async (req: any, res) => {
  try {
    const disco = String(req.body?.disco || req.body?.electricCompany || "").trim().toUpperCase();
    const meterNumber = String(req.body?.meterNumber || req.body?.meterNo || "").trim();
    const meterType = String(req.body?.meterType || "PREPAID").toUpperCase().includes("POST") ? "POSTPAID" : "PREPAID";

    if (!disco || !meterNumber || meterNumber.length < 6) {
      return res.status(400).json({
        status: "error",
        code: 400,
        error: "Valid disco code (e.g. IKEDC, EKEDC, AEDC) and meterNumber are required.",
        errorCode: "INVALID_METER_INPUT",
      });
    }

    const db = readDB();
    const pricing = await resolveDeveloperServicePricing(db, "vtu_electricity");
    const activeProv = ProviderExecutor.getActiveProviderForCategory(db, "ELECTRICITY", disco);
    const activeConnector = activeProv
      ? { provider: activeProv, adapter: getAdapterForProvider(activeProv) }
      : getActiveProviderAndAdapter(db, "ELECTRICITY");

    if (!activeConnector?.adapter || typeof (activeConnector.adapter as any).validateElectricityCustomer !== "function") {
      return res.status(503).json({
        status: "error",
        code: 503,
        error: "Electricity meter verification gateway is currently unavailable.",
        errorCode: "GATEWAY_UNAVAILABLE",
      });
    }

    const check = await (activeConnector.adapter as any).validateElectricityCustomer(
      { electricCompany: disco, meterType, meterNo: meterNumber },
      activeConnector.provider
    );

    if (!check?.valid) {
      return res.status(422).json({
        status: "error",
        code: 422,
        error: sanitizeErrorMessage(check?.error) || `Unable to verify ${disco} meter ${meterNumber}.`,
        errorCode: "METER_VERIFICATION_FAILED",
      });
    }

    return res.status(200).json({
      status: "success",
      code: 200,
      message: "Meter verified successfully.",
      data: {
        disco,
        meterNumber,
        meterType,
        customerName: check.customerName || "",
        customerAddress: check.customerAddress || "",
        minimumAmount: 1000,
        convenienceFee: pricing.serviceCharge,
        valid: true,
      },
    });
  } catch (err: any) {
    return res.status(500).json({
      status: "error",
      code: 500,
      error: sanitizeErrorMessage(err?.message) || "Electricity meter verification error.",
    });
  }
});

router.post("/api/v1/bills/electricity/pay", authenticateDeveloperApiKey, async (req: any, res) => {
  const uid = req.apiUser.uid;
  const disco = String(req.body?.disco || req.body?.electricCompany || "").trim().toUpperCase();
  const meterNumber = String(req.body?.meterNumber || req.body?.meterNo || "").trim();
  const meterType = String(req.body?.meterType || "PREPAID").toUpperCase().includes("POST") ? "POSTPAID" : "PREPAID";
  const amount = Number(req.body?.amount);
  const phone = normalizePhone11(req.body?.phone || req.body?.phoneNumber || req.apiUser?.phone || "08000000000");

  if (!disco || !meterNumber || meterNumber.length < 6) {
    return res.status(400).json({
      status: "error",
      code: 400,
      error: "Valid disco code and meterNumber are required.",
      errorCode: "INVALID_METER_INPUT",
    });
  }
  if (!Number.isFinite(amount) || amount < 1000 || amount > 500000) {
    return res.status(400).json({
      status: "error",
      code: 400,
      error: "Electricity vend amount must be between ₦1,000 and ₦500,000.",
      errorCode: "INVALID_AMOUNT",
    });
  }

  const idem = await acquireIdempotencyLock(req, uid);
  if (idem.error) {
    return res.status(idem.error.status).json({ status: "error", code: idem.error.status, error: idem.error.message, errorCode: idem.error.errorCode });
  }
  if (idem.replay) {
    return res.status(idem.replay.httpStatus).json(idem.replay.body);
  }

  const db = readDB();
  try {
    const elecPricing = await resolveDeveloperServicePricing(db, "vtu_electricity");
    if (!elecPricing.isActive) {
      releaseIdempotency(idem.cacheKey);
      return res.status(503).json({ status: "error", code: 503, error: "Electricity vending service is disabled.", errorCode: "SERVICE_DISABLED" });
    }

    const convenienceFee = Math.max(0, Number(elecPricing.serviceCharge ?? 100));
    const totalDebited = Math.round((amount + convenienceFee) * 100) / 100;

    const walletVal = await ServerWalletEngine.validateWalletForPurchase(db, uid, totalDebited);
    if (!walletVal.valid) {
      releaseIdempotency(idem.cacheKey);
      return res.status(402).json({
        status: "error",
        code: 402,
        error: walletVal.error || `Insufficient wallet balance. Total required (vend + ₦${convenienceFee} fee): ₦${totalDebited.toFixed(2)}.`,
        errorCode: "INSUFFICIENT_BALANCE",
        requiredAmount: totalDebited,
        availableBalance: walletVal.availableBalance ?? 0,
      });
    }

    const reference = secureRandomId("SL-ELEC-", 8);
    let debitRes;
    try {
      debitRes = await ServerWalletEngine.debitWallet(db, {
        userId: uid,
        amount: totalDebited,
        serviceName: `${disco} Electricity (${meterType})`,
        provider: "SmartLink Utility Gateway",
        description: `Developer API Electricity ${disco} Meter ${meterNumber} (Vend: ₦${amount}, Fee: ₦${convenienceFee})`,
        reference,
        idempotencyKey: idem.key ? `${uid}:${idem.key}` : undefined,
        fee: convenienceFee,
        recipientDetails: `${disco} | ${meterNumber}`,
        type: "ELECTRICITY_BILL",
        providerReference: `PENDING_${reference}`,
      });
    } catch (debitErr: any) {
      releaseIdempotency(idem.cacheKey);
      return res.status(402).json({
        status: "error",
        code: 402,
        error: debitErr?.message || "Wallet debit failed.",
        errorCode: "INSUFFICIENT_BALANCE",
      });
    }

    const activeProv = ProviderExecutor.getActiveProviderForCategory(db, "ELECTRICITY", disco);
    const activeConnector = activeProv
      ? { provider: activeProv, adapter: getAdapterForProvider(activeProv) }
      : getActiveProviderAndAdapter(db, "ELECTRICITY");

    let payResult: { success: boolean; token?: string; units?: string; orderId?: string; message?: string; error?: string };
    if (activeConnector?.adapter && typeof (activeConnector.adapter as any).payElectricity === "function") {
      payResult = await (activeConnector.adapter as any).payElectricity(
        {
          electricCompany: disco,
          meterType,
          meterNo: meterNumber,
          amount,
          phoneNumber: phone,
          reference,
        },
        activeConnector.provider
      );
    } else {
      const execRes = await ProviderExecutor.executeProviderCall(db, {
        category: "ELECTRICITY",
        customerId: meterNumber,
        phoneNumber: phone,
        amount,
        meterType,
        smartlinkReference: reference,
        providerCode: disco,
      });
      payResult = {
        success: execRes.success,
        token: execRes.token,
        units: execRes.units,
        orderId: execRes.providerReference || execRes.transactionId,
        message: execRes.message,
        error: execRes.error,
      };
    }

    if (!payResult.success) {
      let refundedBal = debitRes.wallet.currentBalance;
      try {
        const refRes = await ServerWalletEngine.creditWallet(db, {
          userId: uid,
          amount: totalDebited,
          serviceName: "Electricity Bill Refund",
          provider: "SmartLink Utility Gateway",
          description: `Automatic refund for failed ${disco} payment to meter ${meterNumber} [${reference}]`,
          reference: `REFUND-${reference}`,
          type: "WALLET_REFUND",
        });
        refundedBal = refRes.wallet.currentBalance;
      } catch {}

      recordDeveloperProfitTelemetry(db, {
        userId: uid,
        service: "ELECTRICITY_BILL",
        reference,
        providerName: activeConnector?.provider?.name || "Utility Gateway",
        costPrice: amount,
        sellingPrice: totalDebited,
        profitMargin: 0,
        status: "FAILED_REFUNDED",
      });

      const failBody = {
        status: "error",
        code: 422,
        reference,
        error: sanitizeErrorMessage(payResult.error) || "Electricity utility gateway could not complete this vend. Your wallet was refunded.",
        errorCode: "ELECTRICITY_VEND_FAILED",
        refunded: true,
        feeCharged: 0,
        balanceRemaining: refundedBal,
      };
      finalizeIdempotency(idem.cacheKey, 422, failBody);
      dispatchDeveloperWebhook(req.apiUser, "bills.electricity.failed_refunded", { reference, meterNumber, refunded: true });
      return res.status(422).json(failBody);
    }

    recordDeveloperProfitTelemetry(db, {
      userId: uid,
      service: "ELECTRICITY_BILL",
      reference,
      providerName: activeConnector?.provider?.name || "Utility Gateway",
      providerReference: payResult.orderId,
      costPrice: amount,
      sellingPrice: totalDebited,
      profitMargin: convenienceFee,
      status: "SUCCESS",
    });

    const okBody = {
      status: "success",
      code: 200,
      message: payResult.message || `${disco} electricity vend successful.`,
      reference,
      vendAmount: amount,
      convenienceFee,
      totalDebited,
      balanceRemaining: debitRes.wallet.currentBalance,
      data: {
        reference,
        providerReference: payResult.orderId || reference,
        disco,
        meterNumber,
        meterType,
        amount,
        convenienceFee,
        totalDebited,
        token: payResult.token || null,
        units: payResult.units || null,
      },
    };

    finalizeIdempotency(idem.cacheKey, 200, okBody);
    dispatchDeveloperWebhook(req.apiUser, "bills.electricity.completed", okBody.data);
    return res.status(200).json(okBody);
  } catch (err: any) {
    releaseIdempotency(idem.cacheKey);
    return res.status(500).json({
      status: "error",
      code: 500,
      error: sanitizeErrorMessage(err?.message) || "Failed to process electricity bill payment.",
      errorCode: "ELECTRICITY_ERROR",
    });
  }
});

const STANDARD_CABLE_CATALOG: Array<{ packageCode: string; provider: string; name: string; amount: number }> = [
  { packageCode: "dstv_padi", provider: "DSTV", name: "DStv Padi", amount: 4400 },
  { packageCode: "dstv_yanga", provider: "DSTV", name: "DStv Yanga", amount: 6000 },
  { packageCode: "dstv_confam", provider: "DSTV", name: "DStv Confam", amount: 11000 },
  { packageCode: "dstv_compact", provider: "DSTV", name: "DStv Compact", amount: 19000 },
  { packageCode: "dstv_compact_plus", provider: "DSTV", name: "DStv Compact Plus", amount: 30000 },
  { packageCode: "dstv_premium", provider: "DSTV", name: "DStv Premium", amount: 44500 },
  { packageCode: "gotv_smallie", provider: "GOTV", name: "GOtv Smallie Monthly", amount: 1900 },
  { packageCode: "gotv_jinja", provider: "GOTV", name: "GOtv Jinja", amount: 3900 },
  { packageCode: "gotv_jolli", provider: "GOTV", name: "GOtv Jolli", amount: 5800 },
  { packageCode: "gotv_max", provider: "GOTV", name: "GOtv Max", amount: 8500 },
  { packageCode: "gotv_supa", provider: "GOTV", name: "GOtv Supa", amount: 11400 },
  { packageCode: "gotv_supa_plus", provider: "GOTV", name: "GOtv Supa Plus", amount: 16800 },
  { packageCode: "startimes_nova", provider: "STARTIMES", name: "StarTimes Nova", amount: 2100 },
  { packageCode: "startimes_basic", provider: "STARTIMES", name: "StarTimes Basic", amount: 4000 },
  { packageCode: "startimes_smart", provider: "STARTIMES", name: "StarTimes Smart", amount: 5100 },
  { packageCode: "startimes_classic", provider: "STARTIMES", name: "StarTimes Classic", amount: 6000 },
  { packageCode: "startimes_super", provider: "STARTIMES", name: "StarTimes Super", amount: 9800 },
];

async function fetchLiveOrCatalogCablePlans(db: any, providerFilter?: string) {
  const cablePricing = await resolveDeveloperServicePricing(db, "vtu_cable");
  const fee = Math.max(0, Number(cablePricing.serviceCharge ?? 100));
  const filterUpper = String(providerFilter || "").toUpperCase().trim();

  let livePlans: Array<{ packageCode: string; provider: string; name: string; amount: number }> = [];
  try {
    const activeConn = getActiveProviderAndAdapter(db, "CABLE_TV");
    if (activeConn && activeConn.adapter instanceof BigisubAdapter) {
      const baseUrl = (activeConn.provider.baseUrl || "https://bigisub.ng/api/v2").replace(/\/+$/, "");
      const headers = activeConn.adapter.getHeaders(activeConn.provider);
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 8000);
      const r = await fetch(`${baseUrl}/vtu/cable/plans/`, { method: "GET", headers, signal: ctrl.signal });
      clearTimeout(timer);
      if (r.ok) {
        const json: any = await r.json().catch(() => null);
        const rows = Array.isArray(json?.data) ? json.data : Array.isArray(json) ? json : [];
        livePlans = rows
          .map((item: any) => ({
            packageCode: String(item.id || item.plan_id || item.code || ""),
            provider: String(item.cable_name || item.cable || item.provider || "").toUpperCase().trim(),
            name: String(item.name || item.package_name || item.plan || "").trim(),
            amount: Number(item.amount || item.price || 0),
          }))
          .filter((x: any) => x.packageCode && x.amount > 0 && x.name);
      }
    }
  } catch {}

  const source = livePlans.length > 0 ? livePlans : STANDARD_CABLE_CATALOG;
  const filtered = source.filter((p) => !filterUpper || filterUpper === "ALL" || p.provider.includes(filterUpper));
  return {
    convenienceFee: fee,
    plans: filtered.map((p) => ({
      packageCode: p.packageCode,
      provider: p.provider,
      name: p.name,
      packagePrice: p.amount,
      convenienceFee: fee,
      totalPayable: Math.round((p.amount + fee) * 100) / 100,
      currency: "NGN",
    })),
  };
}

router.get("/api/v1/bills/cable/plans", authenticateDeveloperApiKey, async (req: any, res) => {
  try {
    const db = readDB();
    const provider = String(req.query.provider || "").trim();
    const result = await fetchLiveOrCatalogCablePlans(db, provider);
    return res.status(200).json({
      status: "success",
      code: 200,
      convenienceFee: result.convenienceFee,
      count: result.plans.length,
      data: result.plans,
    });
  } catch (err: any) {
    return res.status(500).json({ status: "error", code: 500, error: err?.message || "Failed to load cable plans." });
  }
});

router.post("/api/v1/bills/cable/verify", authenticateDeveloperApiKey, async (req: any, res) => {
  try {
    const provider = String(req.body?.provider || req.body?.cableProvider || "").toUpperCase().trim();
    const smartcardNumber = String(req.body?.smartcardNumber || req.body?.smartCardNo || "").trim();
    if (!provider || !smartcardNumber || smartcardNumber.length < 6) {
      return res.status(400).json({
        status: "error",
        code: 400,
        error: "Cable provider (DSTV, GOTV, STARTIMES, SHOWMAX) and smartcardNumber are required.",
        errorCode: "INVALID_SMARTCARD_INPUT",
      });
    }

    const db = readDB();
    const activeProv = ProviderExecutor.getActiveProviderForCategory(db, "CABLE_TV", provider);
    const activeConnector = activeProv
      ? { provider: activeProv, adapter: getAdapterForProvider(activeProv) }
      : getActiveProviderAndAdapter(db, "CABLE_TV");

    if (!activeConnector?.adapter || typeof (activeConnector.adapter as any).validateCableTVCustomer !== "function") {
      return res.status(503).json({
        status: "error",
        code: 503,
        error: "Cable TV validation gateway is currently unavailable.",
        errorCode: "GATEWAY_UNAVAILABLE",
      });
    }

    const check = await (activeConnector.adapter as any).validateCableTVCustomer(
      { cableProvider: provider, smartCardNo: smartcardNumber },
      activeConnector.provider
    );
    if (!check?.valid) {
      return res.status(422).json({
        status: "error",
        code: 422,
        error: sanitizeErrorMessage(check?.error) || `Unable to validate ${provider} smartcard ${smartcardNumber}.`,
        errorCode: "SMARTCARD_VERIFICATION_FAILED",
      });
    }

    return res.status(200).json({
      status: "success",
      code: 200,
      message: "Smartcard verified successfully.",
      data: {
        provider,
        smartcardNumber,
        customerName: check.customerName || "",
        currentPlan: check.currentPlan || "",
        valid: true,
      },
    });
  } catch (err: any) {
    return res.status(500).json({
      status: "error",
      code: 500,
      error: sanitizeErrorMessage(err?.message) || "Cable TV verification error.",
    });
  }
});

router.post("/api/v1/bills/cable/pay", authenticateDeveloperApiKey, async (req: any, res) => {
  const uid = req.apiUser.uid;
  const provider = String(req.body?.provider || req.body?.cableProvider || "").toUpperCase().trim();
  const smartcardNumber = String(req.body?.smartcardNumber || req.body?.smartCardNo || "").trim();
  const packageCode = String(req.body?.packageCode || req.body?.planId || "").trim();
  const phone = normalizePhone11(req.body?.phone || req.body?.phoneNumber || req.apiUser?.phone || "08000000000");

  if (!provider || !smartcardNumber || smartcardNumber.length < 6 || !packageCode) {
    return res.status(400).json({
      status: "error",
      code: 400,
      error: "provider, smartcardNumber, and packageCode are required.",
      errorCode: "INVALID_CABLE_INPUT",
    });
  }

  const idem = await acquireIdempotencyLock(req, uid);
  if (idem.error) {
    return res.status(idem.error.status).json({ status: "error", code: idem.error.status, error: idem.error.message, errorCode: idem.error.errorCode });
  }
  if (idem.replay) {
    return res.status(idem.replay.httpStatus).json(idem.replay.body);
  }

  const db = readDB();
  try {
    const cablePricing = await resolveDeveloperServicePricing(db, "vtu_cable");
    if (!cablePricing.isActive) {
      releaseIdempotency(idem.cacheKey);
      return res.status(503).json({ status: "error", code: 503, error: "Cable TV vending service is disabled.", errorCode: "SERVICE_DISABLED" });
    }

    const catalog = await fetchLiveOrCatalogCablePlans(db, provider);
    const matchedPlan = catalog.plans.find(
      (p) => p.packageCode.toLowerCase() === packageCode.toLowerCase()
    );
    const packageAmount = matchedPlan ? Number(matchedPlan.packagePrice) : Number(req.body?.amount || 0);
    if (!Number.isFinite(packageAmount) || packageAmount < 500) {
      releaseIdempotency(idem.cacheKey);
      return res.status(400).json({
        status: "error",
        code: 400,
        error: `Unknown cable package '${packageCode}'. Query GET /api/v1/bills/cable/plans for supported packageCode values.`,
        errorCode: "INVALID_CABLE_PACKAGE",
      });
    }

    const convenienceFee = Math.max(0, Number(cablePricing.serviceCharge ?? 100));
    const totalDebited = Math.round((packageAmount + convenienceFee) * 100) / 100;

    const walletVal = await ServerWalletEngine.validateWalletForPurchase(db, uid, totalDebited);
    if (!walletVal.valid) {
      releaseIdempotency(idem.cacheKey);
      return res.status(402).json({
        status: "error",
        code: 402,
        error: walletVal.error || `Insufficient balance. Required: ₦${totalDebited.toFixed(2)}.`,
        errorCode: "INSUFFICIENT_BALANCE",
        requiredAmount: totalDebited,
        availableBalance: walletVal.availableBalance ?? 0,
      });
    }

    const reference = secureRandomId("SL-CABLE-", 8);
    let debitRes;
    try {
      debitRes = await ServerWalletEngine.debitWallet(db, {
        userId: uid,
        amount: totalDebited,
        serviceName: `${provider} Cable TV (${matchedPlan?.name || packageCode})`,
        provider: "SmartLink Utility Gateway",
        description: `Developer API ${provider} ${packageCode} for IUC ${smartcardNumber}`,
        reference,
        idempotencyKey: idem.key ? `${uid}:${idem.key}` : undefined,
        fee: convenienceFee,
        recipientDetails: `${provider} | ${smartcardNumber}`,
        type: "CABLE_TV",
        providerReference: `PENDING_${reference}`,
      });
    } catch (debitErr: any) {
      releaseIdempotency(idem.cacheKey);
      return res.status(402).json({
        status: "error",
        code: 402,
        error: debitErr?.message || "Wallet debit failed.",
        errorCode: "INSUFFICIENT_BALANCE",
      });
    }

    const activeProv = ProviderExecutor.getActiveProviderForCategory(db, "CABLE_TV", provider);
    const activeConnector = activeProv
      ? { provider: activeProv, adapter: getAdapterForProvider(activeProv) }
      : getActiveProviderAndAdapter(db, "CABLE_TV");

    let payResult: { success: boolean; orderId?: string; message?: string; error?: string };
    if (activeConnector?.adapter && typeof (activeConnector.adapter as any).payCableTV === "function") {
      payResult = await (activeConnector.adapter as any).payCableTV(
        {
          cableProvider: provider,
          packageCode,
          smartCardNo: smartcardNumber,
          amount: packageAmount,
          phoneNumber: phone,
          reference,
        },
        activeConnector.provider
      );
    } else {
      const execRes = await ProviderExecutor.executeProviderCall(db, {
        category: "CABLE_TV",
        customerId: smartcardNumber,
        phoneNumber: phone,
        amount: packageAmount,
        planId: packageCode,
        planName: matchedPlan?.name || packageCode,
        smartlinkReference: reference,
        providerCode: provider,
      });
      payResult = {
        success: execRes.success,
        orderId: execRes.providerReference || execRes.transactionId,
        message: execRes.message,
        error: execRes.error,
      };
    }

    if (!payResult.success) {
      let refundedBal = debitRes.wallet.currentBalance;
      try {
        const refRes = await ServerWalletEngine.creditWallet(db, {
          userId: uid,
          amount: totalDebited,
          serviceName: "Cable TV Refund",
          provider: "SmartLink Utility Gateway",
          description: `Automatic refund for failed ${provider} payment to ${smartcardNumber} [${reference}]`,
          reference: `REFUND-${reference}`,
          type: "WALLET_REFUND",
        });
        refundedBal = refRes.wallet.currentBalance;
      } catch {}

      recordDeveloperProfitTelemetry(db, {
        userId: uid,
        service: "CABLE_TV",
        reference,
        providerName: activeConnector?.provider?.name || "Utility Gateway",
        costPrice: packageAmount,
        sellingPrice: totalDebited,
        profitMargin: 0,
        status: "FAILED_REFUNDED",
      });

      const failBody = {
        status: "error",
        code: 422,
        reference,
        error: sanitizeErrorMessage(payResult.error) || "Cable TV renewal failed on provider gateway. Your wallet was refunded.",
        errorCode: "CABLE_VEND_FAILED",
        refunded: true,
        feeCharged: 0,
        balanceRemaining: refundedBal,
      };
      finalizeIdempotency(idem.cacheKey, 422, failBody);
      dispatchDeveloperWebhook(req.apiUser, "bills.cable.failed_refunded", { reference, smartcardNumber, refunded: true });
      return res.status(422).json(failBody);
    }

    recordDeveloperProfitTelemetry(db, {
      userId: uid,
      service: "CABLE_TV",
      reference,
      providerName: activeConnector?.provider?.name || "Utility Gateway",
      providerReference: payResult.orderId,
      costPrice: packageAmount,
      sellingPrice: totalDebited,
      profitMargin: convenienceFee,
      status: "SUCCESS",
    });

    const okBody = {
      status: "success",
      code: 200,
      message: payResult.message || `${provider} subscription renewed successfully.`,
      reference,
      packagePrice: packageAmount,
      convenienceFee,
      totalDebited,
      balanceRemaining: debitRes.wallet.currentBalance,
      data: {
        reference,
        providerReference: payResult.orderId || reference,
        provider,
        smartcardNumber,
        packageCode,
        packageName: matchedPlan?.name || packageCode,
        packagePrice: packageAmount,
        convenienceFee,
        totalDebited,
        subscriptionStatus: "ACTIVE",
      },
    };

    finalizeIdempotency(idem.cacheKey, 200, okBody);
    dispatchDeveloperWebhook(req.apiUser, "bills.cable.completed", okBody.data);
    return res.status(200).json(okBody);
  } catch (err: any) {
    releaseIdempotency(idem.cacheKey);
    return res.status(500).json({
      status: "error",
      code: 500,
      error: sanitizeErrorMessage(err?.message) || "Failed to process cable TV subscription.",
      errorCode: "CABLE_ERROR",
    });
  }
});

/**
 * Explicitly removed legacy Airtime endpoints
 */
router.post("/api/v1/vtu/airtime", authenticateDeveloperApiKey, (_req, res) => {
  return res.status(410).json({
    status: "error",
    code: 410,
    error: "Airtime purchase service has been discontinued.",
    errorCode: "SERVICE_REMOVED",
  });
});

router.post("/api/v1/vtu/airtime-to-cash", authenticateDeveloperApiKey, (_req, res) => {
  return res.status(410).json({
    status: "error",
    code: 410,
    error: "Airtime-to-Cash service has been discontinued.",
    errorCode: "SERVICE_REMOVED",
  });
});

export default router;
