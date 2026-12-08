/**
 * SmartLink Provider Executor Engine
 * Server-side service for executing real HTTP calls to admin-configured API providers.
 *
 * Constructs requests dynamically based on provider configurations (db.api_providers / db.apiProviders)
 * and request templates (db.api_requests), applies template parameter substitutions,
 * executes real HTTP calls, and evaluates responses using response mappings (db.api_response_mappings).
 */

import crypto from "crypto";
import { getActiveProviderAndAdapter, getAdapterForProvider } from "./providerConnector";
import { detectNetworkFromPhone } from "./providers/bigisubAdapter";
import { safeTimingCompare, validateExternalUrlSafe } from "../../server/services/securityUtils";

export interface ProviderExecutionParams {
  category: string; // AIRTIME, DATA, ELECTRICITY, CABLE, EDUCATION, UTILITY, etc.
  customerId?: string;
  customerName?: string;
  phoneNumber?: string;
  amount: number;
  charge?: number;
  meterType?: string;
  planId?: string;
  planName?: string;
  smartlinkReference: string;
  providerCode?: string;
  providerName?: string;
  userId?: string;
  extraData?: Record<string, any>;
}

export interface ProviderExecutionResult {
  success: boolean;
  providerName: string;
  providerCode: string;
  providerReference?: string;
  transactionId?: string;
  token?: string;
  units?: string;
  pins?: any[];
  message?: string;
  error?: string;
  rawResponse?: any;
  statusCode?: number;
  responseTimeMs?: number;
}

export interface VirtualAccountCreationParams {
  userId: string;
  userName?: string;
  userEmail?: string;
  providerCode?: string;
  providerName?: string;
  amount?: number;
}

export interface VirtualAccountCreationResult {
  success: boolean;
  providerName: string;
  providerCode: string;
  accountNumber?: string;
  bankName?: string;
  accountName?: string;
  bankCode?: string;
  accountReference?: string;
  reservationReference?: string;
  accounts?: any[];
  contractCode?: string;
  error?: string;
  rawResponse?: any;
}

export interface TransactionVerificationParams {
  paymentReference: string;
  providerCode?: string;
  providerName?: string;
  category?: string;
}

export interface TransactionVerificationResult {
  success: boolean;
  verified: boolean;
  providerName: string;
  providerCode: string;
  paymentStatus: string;
  amountPaid?: number;
  transactionReference?: string;
  customerEmail?: string;
  rawResponse?: any;
  error?: string;
}

/**
 * Generic Webhook Signature Verification Utility.
 * Verifies incoming webhook payloads against configured provider signature settings.
 * Supports HMAC-SHA512, HMAC-SHA256, and MD5_OF_SECRET (Aspfiy).
 * Uses crypto.timingSafeEqual for constant-time signature comparison and strictly fails closed.
 */
export function verifyWebhookSignature(
  providerConfig: any,
  rawBody: string,
  headers: Record<string, any>
): { isValid: boolean; reason?: string } {
  if (!providerConfig) {
    if (process.env.ASPFIY_SECRET_KEY) {
      providerConfig = {
        name: "Aspfiy Payment Portal",
        id: "aspfiy",
        webhookSigningSecret: process.env.ASPFIY_SECRET_KEY,
        webhookSignatureMethod: "MD5_OF_SECRET",
      };
    } else {
      return { isValid: false, reason: "No provider configuration supplied for webhook signature verification." };
    }
  }

  const isAspfiy = String(providerConfig.name || providerConfig.id || "").toLowerCase().includes("aspfiy");
  const rawMethod = String(providerConfig.webhookSignatureMethod || "").toUpperCase().trim();
  const method =
    rawMethod && rawMethod !== "NONE"
      ? rawMethod
      : isAspfiy
        ? "MD5_OF_SECRET"
        : "HMAC-SHA256";

  // Determine header name
  const headerName = (
    providerConfig.webhookSignatureHeaderName ||
    (isAspfiy ? "x-wiaxy-signature" : "") ||
    "x-signature"
  ).toLowerCase().trim();

  // Find signature header value (case-insensitive lookup)
  let signatureHeaderVal: string | undefined = undefined;
  if (headers) {
    for (const [k, v] of Object.entries(headers)) {
      if (k.toLowerCase() === headerName || k.toLowerCase() === `x-${headerName}`) {
        signatureHeaderVal = Array.isArray(v) ? v[0] : String(v);
        break;
      }
    }

    if (!signatureHeaderVal) {
      signatureHeaderVal = (
        headers["x-wiaxy-signature"] ||
        headers["x-aspfiy-signature"] ||
        headers["x-paystack-signature"] ||
        headers["verif-hash"] ||
        headers["authorization"] ||
        headers["x-signature"] ||
        headers["signature"]
      ) as string;
    }
  }

  if (!signatureHeaderVal || typeof signatureHeaderVal !== "string" || !signatureHeaderVal.trim()) {
    return { isValid: false, reason: `Missing signature header '${headerName}' in webhook request.` };
  }

  // Secret lookup: prefer webhookSigningSecret, then webhookSecret, secretKey, apiKey, and env vars
  const envSecret = isAspfiy && process.env.ASPFIY_SECRET_KEY ? String(process.env.ASPFIY_SECRET_KEY).trim() : "";
  const signingSecret = String(
    envSecret ||
      providerConfig.webhookSigningSecret ||
      providerConfig.webhookSecret ||
      providerConfig.secretKey ||
      providerConfig.apiKey ||
      ""
  ).trim();

  if (!signingSecret) {
    return {
      isValid: false,
      reason: `Webhook signing secret is not configured for provider '${providerConfig.name || providerConfig.id}'.`,
    };
  }

  // Clean signature header (strip "Bearer " if present)
  const receivedSig = signatureHeaderVal.replace(/^Bearer\s+/i, "").trim();
  const receivedLower = receivedSig.toLowerCase();

  // Optional direct secret header verification only if explicitly configured for static secret headers (e.g., Flutterwave verif-hash)
  if (method === "STATIC_SECRET" || method === "BEARER_SECRET") {
    if (safeTimingCompare(receivedSig, signingSecret)) {
      return { isValid: true };
    }
    return { isValid: false, reason: `Static secret signature mismatch for provider '${providerConfig.name}'.` };
  }

  // MD5 of secret (Aspfiy x-wiaxy-signature protocol)
  if (method === "MD5_OF_SECRET" || isAspfiy) {
    const expectedMd5 = crypto.createHash("md5").update(signingSecret).digest("hex").toLowerCase();
    if (safeTimingCompare(receivedLower, expectedMd5)) {
      return { isValid: true };
    }
    if (method === "MD5_OF_SECRET") {
      // Also allow HMAC-SHA512 / HMAC-SHA256 in case Aspfiy signs body with secret
      const rawBodyStr = typeof rawBody === "string" ? rawBody : JSON.stringify(rawBody || {});
      const hmac512 = crypto.createHmac("sha512", signingSecret).update(rawBodyStr, "utf8").digest("hex").toLowerCase();
      const hmac256 = crypto.createHmac("sha256", signingSecret).update(rawBodyStr, "utf8").digest("hex").toLowerCase();
      if (safeTimingCompare(receivedLower, hmac512) || safeTimingCompare(receivedLower, hmac256)) {
        return { isValid: true };
      }
      return { isValid: false, reason: `Signature mismatch for provider '${providerConfig.name}'.` };
    }
  }

  const algorithm = method === "HMAC-SHA512" || method === "SHA512" ? "sha512" : "sha256";

  try {
    const rawBodyStr = typeof rawBody === "string" ? rawBody : JSON.stringify(rawBody || {});
    const computedHash = crypto
      .createHmac(algorithm, signingSecret)
      .update(rawBodyStr, "utf8")
      .digest("hex")
      .toLowerCase();

    if (safeTimingCompare(computedHash, receivedLower)) {
      return { isValid: true };
    }

    return { isValid: false, reason: `Webhook ${method} signature mismatch for provider '${providerConfig.name}'.` };
  } catch (err: any) {
    return { isValid: false, reason: `Error verifying webhook signature: ${err.message}` };
  }
}

/**
 * Utility: Evaluates dot/bracket notation paths against a JSON object.
 * Example: getValueByJsonPath({ data: { token: "123" } }, "data.token") => "123"
 */
export function getValueByJsonPath(obj: any, path: string | undefined): any {
  if (!path || typeof path !== "string" || !path.trim()) return undefined;
  const cleanPath = path.trim().replace(/\[(\w+)\]/g, ".$1").replace(/^\./, "");
  const keys = cleanPath.split(".");
  let current = obj;
  for (const key of keys) {
    if (current === null || current === undefined) return undefined;
    if (typeof current === "object" && key in current) {
      current = current[key];
    } else {
      return undefined;
    }
  }
  return current;
}

/**
 * Utility: Applies response mapping configuration to extract standard attributes from provider JSON response.
 */
export function mapProviderResponseToStandard(mapping: any, rawJsonObj: any) {
  const statusField = mapping.responseStatusPath || mapping.statusField || "status";
  const statusRaw = getValueByJsonPath(rawJsonObj, statusField);
  let isSuccess = false;

  const targetSuccessVal = mapping.successValue !== undefined && mapping.successValue !== null && mapping.successValue !== ""
    ? mapping.successValue
    : (mapping.statusSuccessValue !== undefined ? mapping.statusSuccessValue : undefined);

  if (targetSuccessVal !== undefined && statusRaw !== undefined) {
    isSuccess = String(statusRaw).trim().toLowerCase() === String(targetSuccessVal).trim().toLowerCase();
  } else if (statusRaw !== undefined) {
    const str = String(statusRaw).toLowerCase();
    isSuccess = str === "true" || str === "00" || str === "0" || str === "success" || str === "ok" || str === "1" || str === "yes" || str === "200";
  }

  const transactionId = getValueByJsonPath(rawJsonObj, mapping.transactionIdPath || mapping.referenceField);
  const transactionRef = getValueByJsonPath(rawJsonObj, mapping.transactionRefPath || mapping.referenceField);
  const amount = getValueByJsonPath(rawJsonObj, mapping.amountPath);
  const currency = getValueByJsonPath(rawJsonObj, mapping.currencyPath) || "NGN";
  const charges = getValueByJsonPath(rawJsonObj, mapping.chargesPath);
  const walletBalance = getValueByJsonPath(rawJsonObj, mapping.walletBalancePath);
  const customerName = getValueByJsonPath(rawJsonObj, mapping.customerNamePath);
  const message = getValueByJsonPath(rawJsonObj, mapping.messagePath || mapping.messageField);
  const errorCode = getValueByJsonPath(rawJsonObj, mapping.errorCodePath);
  const errorMessage = getValueByJsonPath(rawJsonObj, mapping.errorMessagePath || mapping.messageField);
  const rawJson = mapping.rawJsonPath ? getValueByJsonPath(rawJsonObj, mapping.rawJsonPath) : rawJsonObj;

  // Additional token/units/pins paths if configured on mapping
  const token = mapping.tokenPath ? getValueByJsonPath(rawJsonObj, mapping.tokenPath) : undefined;
  const units = mapping.unitsPath ? getValueByJsonPath(rawJsonObj, mapping.unitsPath) : undefined;
  const pins = mapping.pinsPath ? getValueByJsonPath(rawJsonObj, mapping.pinsPath) : undefined;

  return {
    status: isSuccess ? "SUCCESS" : "FAILED",
    rawStatusValue: statusRaw,
    transactionId: transactionId ?? null,
    transactionReference: transactionRef ?? null,
    amount: amount !== undefined && amount !== null ? (isNaN(Number(amount)) ? amount : Number(amount)) : null,
    currency,
    charges: charges !== undefined && charges !== null ? (isNaN(Number(charges)) ? charges : Number(charges)) : null,
    walletBalance: walletBalance !== undefined && walletBalance !== null ? (isNaN(Number(walletBalance)) ? walletBalance : Number(walletBalance)) : null,
    customerName: customerName ?? null,
    message: message ?? null,
    errorCode: errorCode ?? null,
    errorMessage: errorMessage ?? null,
    token: token ?? null,
    units: units ?? null,
    pins: pins ?? null,
    rawJson: rawJson ?? null,
  };
}

/**
 * Replaces placeholders like {customerId}, {{amount}}, $apiKey, :reference in template string.
 */
function interpolateTemplate(template: string, vars: Record<string, any>): string {
  if (!template) return "";
  let result = template;
  for (const [key, val] of Object.entries(vars)) {
    const strVal = val !== undefined && val !== null ? String(val) : "";
    result = result.replace(new RegExp(`\\{${key}\\}`, "gi"), strVal);
    result = result.replace(new RegExp(`\\{\\{${key}\\}\\}`, "gi"), strVal);
    result = result.replace(new RegExp(`\\$${key}\\b`, "g"), strVal);
    result = result.replace(new RegExp(`:${key}\\b`, "g"), strVal);
  }
  return result;
}

export class ProviderExecutor {
  /**
   * Find the active default provider for a given service category and optional service type.
   */
  static getActiveProviderForCategory(db: any, category: string, providerCode?: string, providerName?: string, serviceType?: string): any | null {
    if (!db) return null;
    const providersList = db.api_providers || db.apiProviders || [];
    if (!Array.isArray(providersList) || providersList.length === 0) return null;

    // Filter enabled/active providers
    const enabled = providersList.filter((p: any) =>
      p &&
      p.enabled !== false &&
      p.isActive !== false &&
      p.status !== "DISABLED" &&
      p.status !== "Inactive"
    );

    if (enabled.length === 0) return null;

    const catUpper = (category || "").toUpperCase().trim();
    const effectiveService = (serviceType || category || "").toUpperCase().trim();

    // 1. If caller specified a provider code or name, try exact match among enabled providers first
    if (providerCode || providerName) {
      const pCodeUpper = (providerCode || "").toUpperCase().trim();
      const pNameLower = (providerName || "").toLowerCase().trim();
      const directMatch = enabled.find((p: any) =>
        (p.id && String(p.id).toUpperCase().trim() === pCodeUpper) ||
        (p.name && String(p.name).toLowerCase().trim() === pNameLower) ||
        (p.id && pNameLower && String(p.id).toLowerCase().includes(pNameLower)) ||
        (p.name && pNameLower && String(p.name).toLowerCase().includes(pNameLower))
      );
      if (directMatch) return directMatch;
    }

    // 2. Resolve provider designated in routing rules for any service / category
    if (effectiveService) {
      const rules = Array.isArray(db.provider_routing_rules) ? db.provider_routing_rules : [];
      const matchedRule = rules.find((r: any) =>
        r &&
        r.enabled !== false &&
        (String(r.service || "").toUpperCase().trim() === effectiveService ||
         (effectiveService.includes("AIRTIME") && String(r.service || "").toUpperCase().includes("AIRTIME")) ||
         (effectiveService.includes("DATA") && String(r.service || "").toUpperCase().includes("DATA")) ||
         (effectiveService.includes("ELECTRICITY") && String(r.service || "").toUpperCase().includes("ELECTRICITY")) ||
         (effectiveService.includes("VTU") && String(r.service || "").toUpperCase().includes("VTU")))
      );
      if (matchedRule?.primaryProviderId) {
        const ruleId = String(matchedRule.primaryProviderId).toLowerCase().trim();
        const ruleProv = enabled.find((p: any) => {
          const pid = String(p.id || "").toLowerCase().trim();
          const pname = String(p.name || "").toLowerCase().trim();
          return (
            pid === ruleId ||
            pid === `prov_${ruleId}` ||
            pid.replace(/^prov_/, "") === ruleId.replace(/^prov_/, "") ||
            pname.includes(ruleId.replace(/^prov_/, ""))
          );
        });
        if (ruleProv) return ruleProv;
      }
    }

    // 3. Filter enabled providers by category match
    let categoryMatches = enabled.filter((p: any) => {
      const pCat = (p.category || p.providerType || "").toUpperCase().trim();
      const nameLower = (p.name || "").toLowerCase();
      const idLower = (p.id || "").toLowerCase();
      if (catUpper === "IDENTITY_API" || catUpper === "VERIFICATION") {
        const isIdentityName = nameLower.includes("lumi") || nameLower.includes("verify") || nameLower.includes("identro") || nameLower.includes("nin") || nameLower.includes("bvn") || idLower.includes("lumi") || idLower.includes("verify") || idLower.includes("identro") || idLower.includes("nin");
        return (pCat === "IDENTITY_API" || isIdentityName) && !nameLower.includes("aspfiy") && idLower !== "prov_aspfiy";
      }
      if (
        catUpper === "VTU_API" ||
        catUpper === "AIRTIME" ||
        catUpper === "DATA" ||
        catUpper === "TELECOM_VTU" ||
        catUpper === "UTILITY_BILL" ||
        catUpper === "ELECTRICITY" ||
        catUpper === "CABLE" ||
        catUpper === "CABLE_TV" ||
        catUpper === "EDUCATION"
      ) {
        // Bigisub Digital Gateway is the exclusive designated provider for all VTU, telecom, electricity, and cable operations
        const isBigisub = idLower === "prov_bigisub" || idLower === "bigisub" || nameLower.includes("bigisub");
        if (isBigisub) return true;
        return (
          pCat === "VTU_API" ||
          pCat === "AIRTIME_API" ||
          pCat === "TELECOM_VTU" ||
          pCat === "BILL_PAYMENT" ||
          p.supportsAirtime === true ||
          p.supportsData === true ||
          p.supportsTelecomVtu === true ||
          p.supportsBills === true ||
          p.supportsElectricity === true ||
          p.supportsCableTv === true
        ) && !nameLower.includes("aspfiy");
      }
      if (catUpper === "PAYMENT_PROVIDER" || catUpper === "PAYMENT" || catUpper === "WALLET_ENGINE") {
        return pCat === "PAYMENT_PROVIDER" || pCat === "PAYMENT" || pCat === "WALLET_ENGINE" || nameLower.includes("aspfiy");
      }
      return pCat === catUpper;
    });

    if (categoryMatches.length === 0) {
      if (catUpper === "IDENTITY_API") {
        return null;
      }
      categoryMatches = enabled;
    }

    const candidates = categoryMatches;

    // 4. Prefer default provider
    const defaultProvider = candidates.find((p: any) => p.isDefault === true);
    if (defaultProvider) return defaultProvider;

    // 5. Prefer providers with live API keys configured
    const withValidKey = candidates.filter((p: any) => {
      const key = String(p.secretKey || p.apiKey || "").trim();
      return key && key.length > 8 && !key.includes("•") && !key.includes("*");
    });
    if (withValidKey.length > 0) {
      return withValidKey.sort((a: any, b: any) => (Number(a.priority) || 1) - (Number(b.priority) || 1))[0];
    }

    // 6. Otherwise pick highest priority (lowest priority number)
    return candidates.sort((a: any, b: any) => (Number(a.priority) || 1) - (Number(b.priority) || 1))[0];
  }

  /**
   * Main method to execute a real HTTP call to the admin-configured provider for a transaction.
   */
  static async executeProviderCall(db: any, params: ProviderExecutionParams): Promise<ProviderExecutionResult> {
    const startTime = Date.now();
    const serviceType = params.extraData?.service || params.extraData?.type || params.extraData?.verificationType || params.extraData?.serviceType || (params as any).service || "";

    // 1. Find active provider for category and specific service rendered
    const provider = this.getActiveProviderForCategory(db, params.category, params.providerCode, params.providerName, serviceType);
    if (!provider) {
      return {
        success: false,
        providerName: params.providerName || "Unconfigured Provider",
        providerCode: params.providerCode || "NO_PROVIDER",
        error: `No active provider configured for category ${params.category}`,
      };
    }

    const providerName = provider.name || params.providerName || "Provider";
    const providerCode = provider.id || params.providerCode || "PROV";

    // 2. Check if there's a specialized ProviderAdapter for IDENTITY_API (LumiID, Identro, VerifyNG, etc.) or VTU/Bills (Bigisub)
    const registeredAdapter = getAdapterForProvider(provider);
    const apiRequests = db.api_requests || [];
    const requestTemplate = apiRequests.find((r: any) =>
      r &&
      r.status !== "DISABLED" &&
      (r.provider === provider.id || r.provider === provider.name || (r.provider && String(r.provider).toLowerCase().includes(String(provider.name).toLowerCase())))
    );

    if (params.category === "IDENTITY_API" && registeredAdapter && typeof (registeredAdapter as any).verifyIdentity === "function") {
      const sType = params.extraData?.type || params.extraData?.verificationType || params.extraData?.serviceType || params.extraData?.service || "NIN";
      const targetId = params.customerId || params.phoneNumber || params.extraData?.idNumber || params.extraData?.rcNumber || params.extraData?.nin || params.extraData?.bvn || "";
      const adapterRes = await (registeredAdapter as any).verifyIdentity(sType, targetId, params.extraData || {}, provider);
      
      if (adapterRes.success) {
        return {
          success: true,
          providerName,
          providerCode,
          providerReference: adapterRes.providerReference,
          transactionId: adapterRes.transactionId || adapterRes.providerReference,
          rawResponse: adapterRes.data ? { success: true, data: adapterRes.data, ...(typeof adapterRes.data === 'object' ? adapterRes.data : {}) } : adapterRes,
          statusCode: adapterRes.statusCode || 200,
          responseTimeMs: adapterRes.responseTimeMs || (Date.now() - startTime),
        };
      }

      // If primary provider returned 404, connection error, or failed, attempt failover across other active identity providers
      const allProviders = (Array.isArray(db?.api_providers) && db.api_providers.length > 0)
        ? db.api_providers
        : (Array.isArray(db?.apiProviders) ? db.apiProviders : []);
      
      const fallbackCandidates = allProviders.filter((p: any) =>
        p &&
        p.id !== provider.id &&
        (p.enabled !== false && p.isActive !== false) &&
        p.status !== "Draft" &&
        p.status !== "Inactive" &&
        p.status !== "DISABLED" &&
        ((p.category && p.category.toUpperCase() === "IDENTITY_API") ||
         (p.providerType && p.providerType.toUpperCase() === "IDENTITY_API") ||
         (p.name && /lumi|identro|verify/i.test(p.name)))
      );

      for (const altProvider of fallbackCandidates) {
        const altAdapter = getAdapterForProvider(altProvider);
        if (altAdapter && typeof (altAdapter as any).verifyIdentity === "function") {
          try {
            const altRes = await (altAdapter as any).verifyIdentity(sType, targetId, params.extraData || {}, altProvider);
            if (altRes.success) {
              return {
                success: true,
                providerName: altProvider.name || "Fallback Identity Provider",
                providerCode: altProvider.id || "FALLBACK_PROV",
                providerReference: altRes.providerReference,
                transactionId: altRes.transactionId || altRes.providerReference,
                rawResponse: altRes.data ? { success: true, data: altRes.data, ...(typeof altRes.data === 'object' ? altRes.data : {}) } : altRes,
                statusCode: altRes.statusCode || 200,
                responseTimeMs: Date.now() - startTime,
              };
            }
          } catch (altErr) {
            console.warn(`[ProviderExecutor] Failover verification to ${altProvider.name} failed:`, altErr);
          }
        }
      }

      return {
        success: false,
        providerName,
        providerCode,
        providerReference: adapterRes.providerReference,
        transactionId: adapterRes.transactionId || adapterRes.providerReference,
        message: adapterRes.error,
        error: adapterRes.error,
        rawResponse: adapterRes.data ? { success: adapterRes.success, data: adapterRes.data, ...(typeof adapterRes.data === 'object' ? adapterRes.data : {}) } : adapterRes,
        statusCode: adapterRes.statusCode || (adapterRes.success ? 200 : 400),
        responseTimeMs: adapterRes.responseTimeMs || (Date.now() - startTime),
      };
    }

    // Direct routing for Identro, Bigisub or similar adapters when no explicit custom request template is defined
    if (registeredAdapter && !requestTemplate) {
      const cat = (params.category || "").toUpperCase().trim();
      const targetCustomerId = params.customerId || params.phoneNumber || "";
      const targetPhoneNumber = params.phoneNumber || params.customerId || "";

      const resolveNetwork = (raw?: any): string => {
        if (!raw) return "";
        const upper = String(raw).toUpperCase().trim();
        // Ignore aggregator/gateway provider names that are not telecom networks
        if (
          upper === "BIGISUB" ||
          upper === "PROV_BIGISUB" ||
          upper.includes("BIGISUB DIGITAL") ||
          upper === "CLUBKONNECT" ||
          upper === "ASPFIY" ||
          upper === "IDENTRO" ||
          upper === "TELECOM PORTAL" ||
          upper === "AIRTIME" ||
          upper === "DATA" ||
          upper === "TELECOM_VTU"
        ) {
          return "";
        }
        if (upper.includes("MTN") || upper === "01" || upper === "1") return "MTN";
        if (upper.includes("GLO") || upper === "02" || upper === "2") return "GLO";
        if (upper.includes("AIRTEL") || upper === "03" || upper === "3") return "AIRTEL";
        if (upper.includes("9MOBILE") || upper.includes("ETISALAT") || upper.includes("EMTS") || upper === "04" || upper === "4") return "9MOBILE";
        return "";
      };

      const resolvedNet =
        resolveNetwork(params.extraData?.network) ||
        resolveNetwork(params.extraData?.networkOrProvider) ||
        resolveNetwork(params.extraData?.operator) ||
        resolveNetwork(params.extraData?.provider) ||
        resolveNetwork(params.extraData?.originalProviderCode) ||
        resolveNetwork(params.extraData?.originalProviderName) ||
        resolveNetwork(params.extraData?.planName) ||
        resolveNetwork(params.planName) ||
        resolveNetwork(params.planId) ||
        resolveNetwork(params.providerCode) ||
        resolveNetwork(params.providerName) ||
        resolveNetwork(params.category) ||
        detectNetworkFromPhone(targetPhoneNumber) ||
        resolveNetwork(params.customerName) ||
        "MTN";

      const allProviders = (Array.isArray(db?.api_providers) && db.api_providers.length > 0)
        ? db.api_providers
        : (Array.isArray(db?.apiProviders) ? db.apiProviders : []);

      const getFallbackProviders = () => {
        return allProviders.filter((p: any) =>
          p &&
          p.id !== provider.id &&
          (p.enabled !== false && p.isActive !== false) &&
          p.status !== "Draft" &&
          p.status !== "Inactive" &&
          p.status !== "DISABLED" &&
          !String(p.name || "").toLowerCase().includes("aspfiy")
        );
      };

      // Dynamic Multi-Provider Failover Helper for Telecom VTU, Data, Electricity & Cable TV
      const attemptVtuFailover = async (serviceCat: string, executeFunc: (adapter: any, prov: any) => Promise<any>, primaryError: string) => {
        const rules = Array.isArray(db.provider_routing_rules) ? db.provider_routing_rules : [];
        const routingRule = rules.find((r: any) =>
          r && r.enabled !== false &&
          (String(r.service || "").toUpperCase() === serviceCat ||
           (serviceCat.includes("AIRTIME") && String(r.service || "").toUpperCase().includes("AIRTIME")) ||
           (serviceCat.includes("DATA") && String(r.service || "").toUpperCase().includes("DATA")) ||
           (serviceCat.includes("ELECTRIC") && String(r.service || "").toUpperCase().includes("ELECTRICITY")) ||
           (serviceCat.includes("CABLE") && String(r.service || "").toUpperCase().includes("CABLE")))
        );

        if (!routingRule || routingRule.autoFailover === false) return null;

        const candidateIds = [routingRule.secondaryProviderId, routingRule.tertiaryProviderId].filter(
          (cid) => cid && String(cid).trim() !== "" && String(cid).toLowerCase() !== "none"
        );

        for (const targetId of candidateIds) {
          const cleanTarget = String(targetId).toLowerCase().trim();
          const fallbackProv = allProviders.find((p: any) => {
            const pid = String(p.id || "").toLowerCase().trim();
            const pname = String(p.name || "").toLowerCase().trim();
            return (
              (pid === cleanTarget || pid === `prov_${cleanTarget}` || pid.replace(/^prov_/, "") === cleanTarget.replace(/^prov_/, "") || pname.includes(cleanTarget.replace(/^prov_/, ""))) &&
              pid !== String(provider.id || "").toLowerCase().trim()
            );
          });

          if (fallbackProv) {
            const fbAdapter = getAdapterForProvider(fallbackProv);
            if (fbAdapter) {
              try {
                const fbRes = await executeFunc(fbAdapter, fallbackProv);
                if (!db.provider_failover_logs) db.provider_failover_logs = [];
                db.provider_failover_logs.unshift({
                  id: `fol_${Date.now()}_${Math.random().toString(36).substr(2, 6)}`,
                  service: serviceCat,
                  failedProviderId: provider.id || providerCode,
                  failedProviderName: providerName,
                  fallbackProviderId: fallbackProv.id,
                  fallbackProviderName: fallbackProv.name || "Failover Provider",
                  reason: primaryError || "Primary provider request failed, routing engine engaged failover.",
                  timestamp: new Date().toISOString(),
                  reference: params.smartlinkReference,
                  success: Boolean(fbRes?.success),
                });

                if (fbRes?.success) {
                  return {
                    success: true,
                    providerName: fallbackProv.name || "Failover Provider",
                    providerCode: fallbackProv.id,
                    providerReference: fbRes.orderId || fbRes.reference,
                    transactionId: fbRes.orderId || fbRes.reference,
                    token: fbRes.token,
                    units: fbRes.units,
                    message: `${fbRes.message || "Transaction Successful"} (via Failover: ${fallbackProv.name})`,
                    error: fbRes.error,
                    rawResponse: fbRes.rawResponse,
                    responseTimeMs: Date.now() - startTime,
                    wasFailedOver: true,
                  };
                }
              } catch (foErr) {
                console.warn(`[ProviderExecutor] Failover to ${fallbackProv.name} failed:`, foErr);
              }
            }
          }
        }
        return null;
      };

      // Reject Airtime requests (service permanently removed)
      const isExplicitAirtime = cat === "AIRTIME" || params.extraData?.type === "AIRTIME" || (params as any).type === "AIRTIME";
      if (isExplicitAirtime) {
        return {
          success: false,
          providerName,
          providerCode,
          message: "Airtime purchase service is no longer available.",
          error: "Airtime purchase service is disabled.",
          responseTimeMs: Date.now() - startTime,
        };
      }

      // Data Bundle
      const isData = cat === "DATA" || (cat === "TELECOM_VTU" && (params.extraData?.planId || params.extraData?.type === "DATA" || (params as any).type === "DATA"));
      if (isData && typeof (registeredAdapter as any).purchaseData === "function") {
        const rawPlan = params.planId || params.extraData?.planId || params.extraData?.planCode || "1000";
        const plan = String(rawPlan).replace(/^ck_[a-zA-Z0-9]+_/i, "").trim();
        const res = await (registeredAdapter as any).purchaseData(
          { network: resolvedNet, phoneNumber: targetPhoneNumber, planCode: plan, reference: params.smartlinkReference },
          provider
        );

        if (res.success) {
          return {
            success: true,
            providerName,
            providerCode,
            providerReference: res.orderId || res.reference,
            transactionId: res.orderId,
            message: res.message || "Data Purchase Successful",
            error: res.error,
            rawResponse: res.rawResponse,
            responseTimeMs: Date.now() - startTime,
          };
        }

        // Attempt automated failover (e.g. Clubkonnect)
        const failoverRes = await attemptVtuFailover(
          "DATA",
          (ad, p) => ad.purchaseData({ network: resolvedNet, phoneNumber: targetPhoneNumber, planCode: plan, reference: `${params.smartlinkReference}-FO` }, p),
          res.error || res.message || "Data purchase failed"
        );
        if (failoverRes) return failoverRes;

        return {
          success: false,
          providerName,
          providerCode,
          providerReference: res.orderId || res.reference,
          transactionId: res.orderId,
          message: res.message || "Data Purchase Failed",
          error: res.error || "Data purchase failed",
          rawResponse: res.rawResponse,
          responseTimeMs: Date.now() - startTime,
        };
      }

      // Electricity Bill
      if (cat === "ELECTRICITY" && typeof (registeredAdapter as any).payElectricity === "function") {
        const disco = params.providerCode || params.extraData?.disco || "IKEDC";
        const res = await (registeredAdapter as any).payElectricity(
          {
            electricCompany: disco,
            meterType: params.meterType || "PREPAID",
            meterNo: targetCustomerId,
            amount: params.amount,
            phoneNumber: targetPhoneNumber,
            reference: params.smartlinkReference,
          },
          provider
        );

        if (res.success) {
          return {
            success: true,
            providerName,
            providerCode,
            providerReference: res.orderId || res.reference,
            transactionId: res.orderId,
            token: res.token,
            units: res.units,
            message: res.message || "Electricity Payment Successful",
            error: res.error,
            rawResponse: res.rawResponse,
            responseTimeMs: Date.now() - startTime,
          };
        }

        // Attempt automated failover (e.g. Clubkonnect)
        const failoverRes = await attemptVtuFailover(
          "ELECTRICITY",
          (ad, p) => ad.payElectricity({
            electricCompany: disco,
            meterType: params.meterType || "PREPAID",
            meterNo: targetCustomerId,
            amount: params.amount,
            phoneNumber: targetPhoneNumber,
            reference: `${params.smartlinkReference}-FO`,
          }, p),
          res.error || res.message || "Electricity payment failed"
        );
        if (failoverRes) return failoverRes;

        return {
          success: false,
          providerName,
          providerCode,
          providerReference: res.orderId || res.reference,
          transactionId: res.orderId,
          token: res.token,
          units: res.units,
          message: res.message || "Electricity Payment Failed",
          error: res.error || "Electricity payment failed",
          rawResponse: res.rawResponse,
          responseTimeMs: Date.now() - startTime,
        };
      }

      // Cable TV
      if ((cat === "CABLE_TV" || cat === "CABLE") && typeof (registeredAdapter as any).payCableTV === "function") {
        const cable = params.providerCode || "DSTV";
        const pkg = params.planId || params.extraData?.packageCode || "";
        const res = await (registeredAdapter as any).payCableTV(
          {
            cableProvider: cable,
            packageCode: pkg,
            smartCardNo: targetCustomerId,
            phoneNumber: targetPhoneNumber,
            reference: params.smartlinkReference,
          },
          provider
        );
        if (res.success) {
          return {
            success: true,
            providerName,
            providerCode,
            providerReference: res.orderId || res.reference,
            transactionId: res.orderId,
            message: res.message || "Cable Subscription Successful",
            error: res.error,
            rawResponse: res.rawResponse,
            responseTimeMs: Date.now() - startTime,
          };
        }

        // Attempt automated failover (e.g. Clubkonnect)
        const failoverRes = await attemptVtuFailover(
          "CABLE_TV",
          (ad, p) => ad.payCableTV({
            cableProvider: cable,
            packageCode: pkg,
            smartCardNo: targetCustomerId,
            phoneNumber: targetPhoneNumber,
            reference: `${params.smartlinkReference}-FO`,
          }, p),
          res.error || res.message || "Cable payment failed"
        );
        if (failoverRes) return failoverRes;

        return {
          success: false,
          providerName,
          providerCode,
          providerReference: res.orderId || res.reference,
          transactionId: res.orderId,
          message: res.message || "Cable Subscription Failed",
          error: res.error || "Cable payment could not be completed by provider gateway.",
          rawResponse: res.rawResponse,
          responseTimeMs: Date.now() - startTime,
        };
      }

      // Exam PINs
      if (cat === "EDUCATION" && typeof (registeredAdapter as any).purchaseExamPin === "function") {
        const exam = params.providerCode || "WAEC";
        const res = await (registeredAdapter as any).purchaseExamPin(
          { examType: exam, quantity: params.extraData?.quantity || 1, reference: params.smartlinkReference },
          provider
        );
        return {
          success: res.success,
          providerName,
          providerCode,
          providerReference: res.orderId || res.reference,
          transactionId: res.orderId,
          pins: res.pins,
          message: res.message || (res.success ? "Exam PIN Generated" : "Failed"),
          error: res.error,
          rawResponse: res.rawResponse,
          responseTimeMs: Date.now() - startTime,
        };
      }
    }

    // 3. Construct Context Variables for Template Substitution
    const targetCustomerId = params.customerId || params.phoneNumber || "";
    const targetPhoneNumber = params.phoneNumber || params.customerId || "";

    const templateVars: Record<string, any> = {
      userId: params.userId || "",
      category: params.category || "",
      providerCode: providerCode,
      providerName: providerName,
      customerId: targetCustomerId,
      customerName: params.customerName || "",
      phoneNumber: targetPhoneNumber,
      amount: params.amount,
      charge: params.charge || 0,
      meterType: params.meterType || "PREPAID",
      planId: params.planId || "",
      planName: params.planName || "",
      smartlinkReference: params.smartlinkReference,
      reference: params.smartlinkReference,
      apiKey: provider.apiKey || "",
      secretKey: provider.secretKey || "",
      publicKey: provider.publicKey || "",
      merchantId: provider.merchantId || "",
      clientId: provider.clientId || "",
      clientSecret: provider.clientSecret || "",
      baseUrl: provider.baseUrl || "",
      ...(params.extraData || {})
    };

    // 4. Resolve Endpoint, HTTP Method, Headers, and Body
    let endpoint = requestTemplate?.endpoint || provider.baseUrl || "";
    if (!endpoint) {
      return {
        success: false,
        providerName,
        providerCode,
        error: "Provider endpoint URL is not configured.",
      };
    }

    // Handle relative vs absolute URL
    let finalUrl = endpoint.trim();
    if (!finalUrl.startsWith("http://") && !finalUrl.startsWith("https://")) {
      const base = (provider.baseUrl || "").trim().replace(/\/+$/, "");
      const path = finalUrl.replace(/^\/+/, "");
      finalUrl = base ? `${base}/${path}` : `https://${path}`;
    }

    // Interpolate path variables in finalUrl
    finalUrl = interpolateTemplate(finalUrl, templateVars);

    // Append URL path params if present on requestTemplate
    if (requestTemplate && Array.isArray(requestTemplate.urlParams)) {
      requestTemplate.urlParams.forEach((p: any) => {
        if (p.key && p.enabled !== false) {
          const val = interpolateTemplate(p.value || "", templateVars);
          finalUrl = finalUrl.replace(new RegExp(`\\{${p.key}\\}`, "gi"), encodeURIComponent(val));
        }
      });
    }

    // Append Query parameters if present
    const queryParamsList: string[] = [];
    if (requestTemplate && Array.isArray(requestTemplate.queryParams)) {
      requestTemplate.queryParams.forEach((p: any) => {
        if (p.key && p.enabled !== false) {
          const val = interpolateTemplate(p.value || "", templateVars);
          queryParamsList.push(`${encodeURIComponent(p.key)}=${encodeURIComponent(val)}`);
        }
      });
    }
    if (queryParamsList.length > 0) {
      finalUrl += (finalUrl.includes("?") ? "&" : "?") + queryParamsList.join("&");
    }

    // Build Headers
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      "Accept": "application/json",
    };

    if (requestTemplate?.contentType) {
      headers["Content-Type"] = interpolateTemplate(requestTemplate.contentType, templateVars);
    }
    if (requestTemplate?.acceptHeader) {
      headers["Accept"] = interpolateTemplate(requestTemplate.acceptHeader, templateVars);
    }

    // Authorization Headers
    if (requestTemplate?.authorizationHeader) {
      headers["Authorization"] = interpolateTemplate(requestTemplate.authorizationHeader, templateVars);
    } else if (provider.apiKey || provider.secretKey) {
      const keyVal = provider.secretKey || provider.apiKey;
      const authMethod = (requestTemplate?.authType || provider.authMethod || "").toUpperCase();
      if (authMethod.includes("BEARER") || authMethod === "TOKEN") {
        headers["Authorization"] = `Bearer ${keyVal}`;
      } else if (authMethod.includes("API_KEY") || authMethod.includes("KEY")) {
        headers["x-api-key"] = keyVal;
      } else {
        headers["Authorization"] = `Bearer ${keyVal}`;
      }
    }

    // Custom Headers
    if (requestTemplate && Array.isArray(requestTemplate.customHeaders)) {
      requestTemplate.customHeaders.forEach((h: any) => {
        if (h.key && h.enabled !== false) {
          headers[h.key] = interpolateTemplate(h.value || "", templateVars);
        }
      });
    }

    // Build Request Body
    const httpMethod = (requestTemplate?.httpMethod || "POST").toUpperCase();
    let bodyData: any = undefined;

    if (httpMethod !== "GET" && httpMethod !== "HEAD") {
      if (requestTemplate?.bodyContent) {
        const interpolatedBodyStr = interpolateTemplate(requestTemplate.bodyContent, templateVars);
        try {
          bodyData = interpolatedBodyStr;
        } catch {
          bodyData = interpolatedBodyStr;
        }
      } else {
        // Fallback default JSON payload
        bodyData = JSON.stringify({
          customerId: targetCustomerId,
          phoneNumber: targetPhoneNumber,
          amount: params.amount,
          category: params.category,
          meterType: params.meterType,
          planId: params.planId,
          reference: params.smartlinkReference,
        });
      }
    }

    // Sanitize Headers (strip non-ASCII and invisible unicode formatting)
    const sanitizedHeaders: Record<string, string> = {};
    for (const [k, v] of Object.entries(headers)) {
      if (k && v !== undefined && v !== null) {
        const cleanKey = String(k).replace(/[^\x20-\x7E]/g, "").trim();
        const cleanVal = String(v).replace(/[^\x20-\x7E]/g, "").trim();
        if (cleanKey) {
          sanitizedHeaders[cleanKey] = cleanVal;
        }
      }
    }

    const urlCheck = await validateExternalUrlSafe(finalUrl, { allowHttp: true });
    if (!urlCheck.safe) {
      return {
        success: false,
        providerName,
        providerCode,
        error: `Blocked unsafe provider target URL: ${urlCheck.reason || "SSRF protection triggered."}`,
        statusCode: 400,
        responseTimeMs: Date.now() - startTime,
      };
    }

    // Execute Request with Timeout
    const timeoutMs = Math.min(Math.max(Number(requestTemplate?.timeout || provider.timeout) || 10000, 1000), 30000);
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), timeoutMs);

    let fetchRes: Response;
    let responseText = "";
    let responseJson: any = null;

    try {
      fetchRes = await fetch(urlCheck.url!.toString(), {
        method: httpMethod,
        headers: sanitizedHeaders,
        body: bodyData,
        signal: controller.signal,
        redirect: "manual",
      });

      clearTimeout(timeoutId);
      responseText = await fetchRes.text();

      try {
        responseJson = JSON.parse(responseText);
      } catch {
        responseJson = { rawText: responseText };
      }
    } catch (fetchErr: any) {
      clearTimeout(timeoutId);
      const elapsed = Date.now() - startTime;
      const errMsg = fetchErr.name === "AbortError"
        ? `Provider request timed out after ${timeoutMs}ms`
        : (fetchErr.message || "Failed to reach provider endpoint");

      // Log error to provider logs
      if (!db.provider_logs) db.provider_logs = [];
      db.provider_logs.unshift({
        id: `PLOG_${Date.now()}`,
        providerId: providerCode,
        providerName,
        action: "BILL_PAYMENT_HTTP_CALL",
        status: "FAILED",
        endpoint: finalUrl,
        responseTimeMs: elapsed,
        error: errMsg,
        timestamp: new Date().toISOString(),
      });

      return {
        success: false,
        providerName,
        providerCode,
        error: errMsg,
        statusCode: 504,
        responseTimeMs: elapsed,
      };
    }

    const responseTimeMs = Date.now() - startTime;

    // Log call to provider_logs / api_request_logs
    if (!db.provider_logs) db.provider_logs = [];
    db.provider_logs.unshift({
      id: `PLOG_${Date.now()}`,
      providerId: providerCode,
      providerName,
      action: "BILL_PAYMENT_HTTP_CALL",
      status: fetchRes.ok ? "SUCCESS" : "FAILED",
      endpoint: finalUrl,
      httpStatus: fetchRes.status,
      responseTimeMs,
      timestamp: new Date().toISOString(),
    });

    // 5. Apply Response Mapping (db.api_response_mappings)
    const responseMappings = db.api_response_mappings || [];
    const responseMapping = responseMappings.find((m: any) =>
      m &&
      m.status !== "DISABLED" &&
      (
        (m.provider && (m.provider === provider.id || m.provider === provider.name)) ||
        (m.endpoint && requestTemplate?.endpoint && m.endpoint === requestTemplate?.endpoint)
      )
    );

    if (responseMapping) {
      const mapped = mapProviderResponseToStandard(responseMapping, responseJson);
      const isSuccess = mapped.status === "SUCCESS" && fetchRes.ok;

      // Extract real token/units/pins/reference
      const realToken = mapped.token || getValueByJsonPath(responseJson, "token") || getValueByJsonPath(responseJson, "data.token") || getValueByJsonPath(responseJson, "purchased_code");
      const realUnits = mapped.units || getValueByJsonPath(responseJson, "units") || getValueByJsonPath(responseJson, "data.units") || getValueByJsonPath(responseJson, "kwh");
      const realPins = mapped.pins || getValueByJsonPath(responseJson, "pins") || getValueByJsonPath(responseJson, "data.pins");
      const realRef = mapped.transactionReference || mapped.transactionId || getValueByJsonPath(responseJson, "reference") || getValueByJsonPath(responseJson, "providerReference") || getValueByJsonPath(responseJson, "data.reference") || getValueByJsonPath(responseJson, "data.transaction_id");

      const rawErr = mapped.errorMessage || mapped.errorCode || mapped.message || responseJson?.message || responseJson?.error || responseJson?.detail;
      const fallbackErr = fetchRes.ok ? "Verification could not be confirmed with identity provider record." : `Provider HTTP error ${fetchRes.status}`;

      return {
        success: isSuccess,
        providerName,
        providerCode,
        providerReference: realRef ? String(realRef) : undefined,
        token: realToken ? String(realToken) : undefined,
        units: realUnits ? String(realUnits) : undefined,
        pins: Array.isArray(realPins) ? realPins : undefined,
        message: mapped.message || (isSuccess ? "Transaction successful" : "Transaction failed"),
        error: isSuccess ? undefined : (rawErr || fallbackErr),
        rawResponse: responseJson,
        statusCode: fetchRes.status,
        responseTimeMs,
      };
    }

    // Standard Default Evaluation when no specific response mapping exists
    const statusVal = responseJson?.status !== undefined ? responseJson.status : responseJson?.code;
    const statusStr = String(statusVal || "").toLowerCase().trim();
    const isSuccessStatus = statusStr === "success" || statusStr === "00" || statusStr === "0" || statusStr === "true" || statusStr === "ok" || statusStr === "200" || responseJson?.success === true;
    
    // If response body is generic or HTTP 200 OK without explicit error fields
    let isSuccess = fetchRes.ok && (isSuccessStatus || (responseJson && !responseJson.error && !responseJson.errorMessage && fetchRes.status === 200));

    // Special verification check for IDENTITY_API category: MUST have actual verified record details
    if (params.category === "IDENTITY_API") {
      const hasIdData = Boolean(
        responseJson?.data?.fullName ||
        responseJson?.data?.firstName ||
        responseJson?.data?.nin ||
        responseJson?.data?.bvn ||
        responseJson?.data?.rcNumber ||
        responseJson?.data?.tin ||
        responseJson?.fullName ||
        responseJson?.firstName ||
        responseJson?.nin ||
        responseJson?.bvn ||
        responseJson?.rcNumber ||
        responseJson?.tin
      );
      if (!hasIdData) {
        isSuccess = false;
      }
    }

    const token = getValueByJsonPath(responseJson, "token") || getValueByJsonPath(responseJson, "data.token") || getValueByJsonPath(responseJson, "purchased_code") || getValueByJsonPath(responseJson, "electricity_token") || getValueByJsonPath(responseJson, "pin");
    const units = getValueByJsonPath(responseJson, "units") || getValueByJsonPath(responseJson, "data.units") || getValueByJsonPath(responseJson, "kwh");
    let pins = getValueByJsonPath(responseJson, "pins") || getValueByJsonPath(responseJson, "data.pins");
    if (!pins && responseJson?.pin) {
      pins = [{ serial: responseJson.serial || responseJson.serialNumber || "", pin: responseJson.pin }];
    }

    const providerRef = getValueByJsonPath(responseJson, "reference") || getValueByJsonPath(responseJson, "providerReference") || getValueByJsonPath(responseJson, "txRef") || getValueByJsonPath(responseJson, "transactionId") || getValueByJsonPath(responseJson, "data.reference") || getValueByJsonPath(responseJson, "data.transaction_id") || getValueByJsonPath(responseJson, "order_id");

    const message = responseJson?.message || responseJson?.msg || responseJson?.response_description || (isSuccess ? "Payment completed successfully." : "Payment failed.");
    const errorMsg = isSuccess ? undefined : (responseJson?.error || responseJson?.errorMessage || responseJson?.message || responseJson?.description || (fetchRes.ok ? "Identity record not found in provider response." : `Provider HTTP error ${fetchRes.status}`));

    return {
      success: isSuccess,
      providerName,
      providerCode,
      providerReference: providerRef ? String(providerRef) : undefined,
      token: token ? String(token) : undefined,
      units: units ? String(units) : undefined,
      pins: Array.isArray(pins) ? pins : undefined,
      message,
      error: errorMsg,
      rawResponse: responseJson,
      statusCode: fetchRes.status,
      responseTimeMs,
    };
  }

  /**
   * Executes Virtual Account Creation call using admin-configured provider endpoint and credentials.
   */
  static async executeVirtualAccountCreation(
    db: any,
    params: VirtualAccountCreationParams
  ): Promise<VirtualAccountCreationResult> {
    const resolved = getActiveProviderAndAdapter(db);
    if (resolved) {
      const { provider, adapter } = resolved;
      if (adapter.createVirtualAccount) {
        const user = {
          id: params.userId,
          uid: params.userId,
          fullName: params.userName || "SMARTLINK CUSTOMER",
          email: params.userEmail || "customer@smartlink.ng",
          phone: (params as any).phone || "",
        };
        const res = await adapter.createVirtualAccount(db, user, provider);
        if (res.success && res.accountNumber) {
          return {
            success: true,
            providerName: provider.name,
            providerCode: provider.id,
            accountNumber: res.accountNumber,
            bankName: res.bankName,
            accountName: res.accountName,
            accountReference: res.providerReference || `SL-${params.userId}`,
            reservationReference: res.providerReference,
            accounts: [{ bankName: res.bankName, accountNumber: res.accountNumber }],
            rawResponse: res.rawResponse,
          };
        }
        return {
          success: false,
          providerName: provider.name,
          providerCode: provider.id,
          error: res.error || "Failed to create virtual account",
          rawResponse: res.rawResponse,
        };
      }
    }

    const provider = this.getActiveProviderForCategory(
      db,
      "PAYMENT_PROVIDER",
      params.providerCode,
      params.providerName
    ) || this.getActiveProviderForCategory(
      db,
      "WALLET_ENGINE",
      params.providerCode,
      params.providerName
    );

    if (!provider) {
      return {
        success: false,
        providerName: params.providerName || "Unconfigured Provider",
        providerCode: params.providerCode || "NO_PROVIDER",
        error: "No active provider configured for virtual account creation.",
      };
    }

    const directAdapter = getAdapterForProvider(provider);
    if (directAdapter && directAdapter.createVirtualAccount) {
      const user = {
        id: params.userId,
        uid: params.userId,
        fullName: params.userName || "SMARTLINK CUSTOMER",
        email: params.userEmail || "customer@smartlink.ng",
        phone: (params as any).phone || "",
      };
      const res = await directAdapter.createVirtualAccount(db, user, provider);
      if (res.success && res.accountNumber) {
        return {
          success: true,
          providerName: provider.name,
          providerCode: provider.id,
          accountNumber: res.accountNumber,
          bankName: res.bankName,
          accountName: res.accountName,
          accountReference: res.providerReference || `SL-${params.userId}`,
          reservationReference: res.providerReference,
          accounts: [{ bankName: res.bankName, accountNumber: res.accountNumber }],
          rawResponse: res.rawResponse,
        };
      }
      return {
        success: false,
        providerName: provider.name,
        providerCode: provider.id,
        error: res.error || "Failed to create virtual account",
        rawResponse: res.rawResponse,
      };
    }

    const providerName = provider.name || params.providerName || "Provider";
    const providerCode = provider.id || params.providerCode || "PROV";

    const cleanUserId = params.userId.replace(/[^a-zA-Z0-9]/g, "").substring(0, 12).toUpperCase();
    const accountReference = `SL-USER-${cleanUserId}`;
    const nameToUse = params.userName || "SMARTLINK CUSTOMER";
    const emailToUse = params.userEmail || "customer@smartlink.ng";

    // Look up request template in db.api_requests for VIRTUAL_ACCOUNT
    const apiRequests = db.api_requests || [];
    const requestTemplate = apiRequests.find(
      (r: any) =>
        r &&
        r.status !== "DISABLED" &&
        (r.category === "VIRTUAL_ACCOUNT" ||
          r.category === "WALLET_FUNDING" ||
          (r.provider && String(r.provider).toLowerCase().includes(String(providerName).toLowerCase())))
    );

    // If template exists and endpoint is configured, execute HTTP request
    let endpoint = requestTemplate?.endpoint || "";
    if (!endpoint && (provider.baseUrl || "").trim()) {
      endpoint = `${provider.baseUrl.replace(/\/+$/, "")}/api/v2/bank-transfer/reserved-accounts`;
    }

    if (endpoint) {
      let finalUrl = endpoint.trim();
      if (!finalUrl.startsWith("http://") && !finalUrl.startsWith("https://")) {
        const base = (provider.baseUrl || "").trim().replace(/\/+$/, "");
        finalUrl = base ? `${base}/${finalUrl.replace(/^\/+/, "")}` : `https://${finalUrl.replace(/^\/+/, "")}`;
      }

      const templateVars: Record<string, any> = {
        userId: params.userId,
        userName: nameToUse,
        userEmail: emailToUse,
        customerName: nameToUse,
        customerEmail: emailToUse,
        accountReference,
        amount: params.amount || 0,
        apiKey: provider.apiKey || "",
        secretKey: provider.secretKey || "",
        merchantId: provider.merchantId || provider.clientId || "",
        contractCode: provider.contractCode || provider.businessId || "",
      };

      finalUrl = interpolateTemplate(finalUrl, templateVars);

      const headers: Record<string, string> = {
        "Content-Type": "application/json",
        "Accept": "application/json",
      };

      const keyVal = provider.secretKey || provider.apiKey;
      if (keyVal) {
        headers["Authorization"] = `Bearer ${keyVal}`;
      }
      if (provider.merchantId) {
        headers["MerchantId"] = provider.merchantId;
      }

      const bodyObj = {
        accountReference,
        accountName: `SMARTLINK / ${nameToUse.toUpperCase()}`,
        currencyCode: "NGN",
        contractCode: provider.contractCode || provider.businessId || "0000000000",
        customerEmail: emailToUse,
        customerName: nameToUse,
        getAllAvailableBanks: true,
      };

      try {
        const vaUrlCheck = await validateExternalUrlSafe(finalUrl, { allowHttp: true });
        if (!vaUrlCheck.safe) {
          return {
            success: false,
            providerName,
            providerCode,
            error: `Blocked unsafe provider URL: ${vaUrlCheck.reason}`,
          };
        }

        const controller = new AbortController();
        const timeoutId = setTimeout(() => controller.abort(), 10000);

        const fetchRes = await fetch(vaUrlCheck.url!.toString(), {
          method: "POST",
          headers,
          body: JSON.stringify(bodyObj),
          signal: controller.signal,
          redirect: "manual",
        });

        clearTimeout(timeoutId);
        const resText = await fetchRes.text();
        let resJson: any = null;
        try { resJson = JSON.parse(resText); } catch { resJson = {}; }

        const resBody = resJson?.responseBody || resJson?.data || resJson;
        const primaryAcc = resBody?.accounts?.[0] || resBody;

        const accountNumber = primaryAcc?.accountNumber || resBody?.accountNumber || getValueByJsonPath(resJson, "accountNumber");
        const bankName = primaryAcc?.bankName || resBody?.bankName || getValueByJsonPath(resJson, "bankName");
        const accountName = resBody?.accountName || primaryAcc?.accountName || getValueByJsonPath(resJson, "accountName");

        if (fetchRes.ok && accountNumber) {
          return {
            success: true,
            providerName,
            providerCode,
            accountNumber,
            bankName: bankName || "Dedicated Bank",
            accountName: accountName || `SMARTLINK / ${nameToUse.toUpperCase()}`,
            bankCode: primaryAcc?.bankCode,
            accountReference: resBody?.accountReference || accountReference,
            reservationReference: resBody?.reservationReference,
            accounts: resBody?.accounts || (accountNumber ? [{ bankName: bankName || "Dedicated Bank", accountNumber }] : []),
            contractCode: resBody?.contractCode,
            rawResponse: resJson,
          };
        } else {
          return {
            success: false,
            providerName,
            providerCode,
            error: resJson?.message || resJson?.error || `Provider ${providerName} did not return an account number (HTTP ${fetchRes.status})`,
            rawResponse: resJson,
          };
        }
      } catch (err: any) {
        console.warn(`[ProviderExecutor] Outbound HTTP virtual account call failed for ${providerName}:`, err.message);
        return {
          success: false,
          providerName,
          providerCode,
          error: `Virtual account request to ${providerName} failed: ${err.message}`,
        };
      }
    }

    return {
      success: false,
      providerName,
      providerCode,
      error: `Virtual account creation failed: No active endpoint configured for provider ${providerName}.`,
    };
  }

  /**
   * Executes Transaction Verification check using admin-configured provider endpoint and credentials.
   */
  static async executeTransactionVerification(
    db: any,
    params: TransactionVerificationParams
  ): Promise<TransactionVerificationResult> {
    const resolved = getActiveProviderAndAdapter(db);
    if (resolved) {
      const { provider, adapter } = resolved;
      if (adapter.verifyTransaction) {
        const res = await adapter.verifyTransaction(db, params.paymentReference, provider);
        return {
          success: res.verified,
          verified: res.verified,
          providerName: provider.name,
          providerCode: provider.id,
          paymentStatus: res.paymentStatus || (res.verified ? "SUCCESSFUL" : "FAILED"),
          amountPaid: res.amountPaid,
          transactionReference: params.paymentReference,
          rawResponse: res.rawResponse,
          error: res.error,
        };
      }
    }

    const provider = this.getActiveProviderForCategory(
      db,
      params.category || "PAYMENT_PROVIDER",
      params.providerCode,
      params.providerName
    );

    if (!provider) {
      return {
        success: false,
        verified: false,
        providerName: params.providerName || "Unconfigured Provider",
        providerCode: params.providerCode || "NO_PROVIDER",
        paymentStatus: "UNCONFIGURED",
        error: "No active provider configuration found for transaction verification.",
      };
    }

    const directAdapter = getAdapterForProvider(provider);
    if (directAdapter && directAdapter.verifyTransaction) {
      const res = await directAdapter.verifyTransaction(db, params.paymentReference, provider);
      return {
        success: res.verified,
        verified: res.verified,
        providerName: provider.name,
        providerCode: provider.id,
        paymentStatus: res.paymentStatus || (res.verified ? "SUCCESSFUL" : "FAILED"),
        amountPaid: res.amountPaid,
        transactionReference: params.paymentReference,
        rawResponse: res.rawResponse,
        error: res.error,
      };
    }

    const providerName = provider.name || params.providerName || "Provider";
    const providerCode = provider.id || params.providerCode || "PROV";

    // Build Endpoint
    let endpoint = provider.baseUrl ? provider.baseUrl.trim().replace(/\/+$/, "") : "";
    endpoint += `/api/v1/transactions/verify/${encodeURIComponent(params.paymentReference)}`;

    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      "Accept": "application/json",
    };

    const keyVal = provider.secretKey || provider.apiKey;
    if (keyVal) {
      headers["Authorization"] = `Bearer ${keyVal}`;
    }
    if (provider.merchantId) {
      headers["MerchantId"] = provider.merchantId;
    }

    try {
      const verifyUrlCheck = await validateExternalUrlSafe(endpoint, { allowHttp: true });
      if (!verifyUrlCheck.safe) {
        return {
          success: false,
          verified: false,
          providerName,
          providerCode,
          paymentStatus: "UNVERIFIED",
          transactionReference: params.paymentReference,
          error: `Blocked unsafe verification URL: ${verifyUrlCheck.reason}`,
        };
      }

      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), 8000);

      const fetchRes = await fetch(verifyUrlCheck.url!.toString(), {
        method: "GET",
        headers,
        signal: controller.signal,
        redirect: "manual",
      });

      clearTimeout(timeoutId);
      const resText = await fetchRes.text();
      let resJson: any = null;
      try { resJson = JSON.parse(resText); } catch { resJson = {}; }

      const responseBody = resJson?.responseBody || resJson?.data || resJson;
      const rawStatus = (responseBody?.paymentStatus || responseBody?.status || responseBody?.code || "").toString().toUpperCase();
      const amountPaidRaw = responseBody?.amountPaid ?? responseBody?.settledAmount ?? responseBody?.totalPayable ?? responseBody?.amount;
      const amountPaidNum = amountPaidRaw !== undefined ? Number(amountPaidRaw) : undefined;

      const isPaidStatus =
        rawStatus === "PAID" ||
        rawStatus === "SUCCESSFUL" ||
        rawStatus === "SUCCESS" ||
        rawStatus === "COMPLETED" ||
        rawStatus === "00" ||
        rawStatus === "00000";

      const isPaid = fetchRes.ok && isPaidStatus && (amountPaidNum === undefined || (!isNaN(amountPaidNum) && amountPaidNum > 0));

      return {
        success: fetchRes.ok,
        verified: isPaid,
        providerName,
        providerCode,
        paymentStatus: rawStatus || (fetchRes.ok ? "UNKNOWN" : `HTTP_${fetchRes.status}`),
        amountPaid: amountPaidNum !== undefined && !isNaN(amountPaidNum) ? amountPaidNum : undefined,
        transactionReference: responseBody?.transactionReference || params.paymentReference,
        customerEmail: responseBody?.customer?.email || responseBody?.customerEmail,
        rawResponse: resJson,
      };
    } catch (err: any) {
      return {
        success: false,
        verified: false,
        providerName,
        providerCode,
        paymentStatus: "UNVERIFIED",
        transactionReference: params.paymentReference,
        error: `Provider verification check failed: ${err.message}`,
      };
    }
  }
}
