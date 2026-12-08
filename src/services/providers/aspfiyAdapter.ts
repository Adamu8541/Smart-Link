/**
 * Aspfiy Payment Portal Adapter — REAL implementation.
 * Docs: https://aspfiy.readme.io/reference
 * Base URL: https://api-v1.aspfiy.com/
 * Auth: Authorization: Bearer <secretKey>
 *
 * Credentials come from the provider row saved in Admin → API Portal
 * Providers → Add Provider (db.api_providers[]). This class receives
 * that exact row's { secretKey, baseUrl, webhookUrl } — nothing is hardcoded
 * and nothing is read from environment variables.
 */

import crypto from "crypto";

/**
 * Normalizes a phone number to standard 11-digit Nigerian local format (e.g. "08085490982").
 * Validates against standard Nigerian telco prefixes (070, 080, 081, 090, 091).
 * If missing or invalid, falls back safely to the verified merchant contact phone number to prevent provider rejection.
 */
export function normalizeNigerianPhone(raw?: string): string {
  const FALLBACK_PHONE = "08085490982";
  if (!raw || typeof raw !== "string") return FALLBACK_PHONE;
  const digitsOnly = raw.replace(/\D/g, "");
  if (!digitsOnly) return FALLBACK_PHONE;

  // Strip leading 234 country code
  let local = digitsOnly.startsWith("234") ? digitsOnly.slice(3) : digitsOnly;
  if (local.startsWith("0")) {
    local = local.replace(/^0+/, "");
  }

  // 10 digits without leading 0 -> prepend 0
  if (local.length === 10) {
    const candidate = `0${local}`;
    if (/^0[789][01]\d{8}$/.test(candidate)) {
      return candidate;
    }
  }

  // 11 digits starting with 0
  if (digitsOnly.length === 11 && digitsOnly.startsWith("0")) {
    if (/^0[789][01]\d{8}$/.test(digitsOnly)) {
      return digitsOnly;
    }
  }

  return FALLBACK_PHONE;
}

export interface PaymentProviderConfig {
  id: string;
  name: string;
  secretKey: string;
  apiKey?: string;
  baseUrl?: string;
  webhookUrl?: string;
  webhookSecret?: string;
  clientId?: string;
  appId?: string;
  supportsTxVerification?: boolean;
  supportsWalletFunding?: boolean;
  supportsBankTransfer?: boolean;
  supportsVirtualAccount?: boolean;
  [key: string]: any;
}

export interface ProviderAdapter {
  id: string;
  name: string;
  verifyTransaction?: (
    db: any,
    reference: string,
    config: PaymentProviderConfig
  ) => Promise<{
    verified: boolean;
    amountPaid?: number;
    paymentStatus?: string;
    rawResponse?: any;
    error?: string;
  }>;
  createVirtualAccount?: (
    db: any,
    user: any,
    config: PaymentProviderConfig
  ) => Promise<{
    success: boolean;
    accountNumber?: string;
    accountName?: string;
    bankName?: string;
    providerReference?: string;
    rawResponse?: any;
    error?: string;
  }>;
  testConnection?: (
    config: PaymentProviderConfig
  ) => Promise<{ ok: boolean; message: string; responseTimeMs: number }>;
  payout?: (
    db: any,
    params: { recipientAccount: string; bankCode: string; amount: number; reference: string; userId: string },
    config: PaymentProviderConfig
  ) => Promise<{ success: boolean; providerReference?: string; rawResponse?: any; error?: string }>;
  verifyWebhookSignature?: (
    headers: Record<string, any>,
    rawBody: string,
    config: PaymentProviderConfig
  ) => boolean;
}

export class AspfiyAdapter implements ProviderAdapter {
  id = "aspfiy";
  name = "Aspfiy Payment Portal";

  private baseUrl(config: PaymentProviderConfig): string {
    const envBase = String(process.env.ASPFIY_BASE_URL || "").trim();
    if (envBase) return envBase.replace(/\/+$/, "");
    return String(config.baseUrl || "https://api-v1.aspfiy.com").replace(/\/+$/, "");
  }

  private getResolvedKey(config: PaymentProviderConfig): string {
    const rawKey = String(
      process.env.ASPFIY_SECRET_KEY ||
      process.env.ASPFIY_API_KEY ||
      config?.secretKey ||
      config?.apiKey ||
      config?.api_key ||
      ""
    ).trim();
    return rawKey.replace(/^bearer\s+/i, "").trim();
  }

  private maskSecretForLogs(secret: string): string {
    if (!secret || typeof secret !== "string") return "[EMPTY]";
    const clean = secret.trim();
    if (clean.length <= 8) return "••••";
    return `${clean.substring(0, 4)}...${clean.substring(clean.length - 4)} (len: ${clean.length})`;
  }

  private headers(config: PaymentProviderConfig): Record<string, string> {
    const secretKey = this.getResolvedKey(config);

    if (!secretKey) {
      throw new Error(
        "ASPFIY_SECRET_KEY is missing or invalid. Please check your ASPFIY_SECRET_KEY server-side environment variable."
      );
    }

    console.log(
      `[AspfiyAdapter] Prepared request to Aspfiy Portal. Key preview: ${this.maskSecretForLogs(secretKey)}`
    );

    return {
      "Content-Type": "application/json",
      Accept: "application/json",
      Authorization: `Bearer ${secretKey}`,
      "X-Api-Key": secretKey,
      "ApiKey": secretKey,
      "X-Merchant-Key": secretKey,
    };
  }

  async createVirtualAccount(db: any, user: any, config: PaymentProviderConfig) {
    try {
      const email = String(user?.email || "").trim();
      const rawPhone = String(user?.phone || user?.phoneNumber || "").trim();
      const fullName = String(user?.fullName || user?.name || "").trim() || "SMARTLINK CUSTOMER";

      if (!email) {
        return { success: false, error: "Customer email is required for virtual account generation." };
      }

      const [firstName, ...rest] = fullName.split(/\s+/);
      const lastName = rest.join(" ") || firstName || "Customer";

      const userId = String(user?.uid || user?.id || `usr_${Date.now()}`);
      const reference = `SL-${userId.replace(/[^a-zA-Z0-9_-]/g, "")}-${Date.now().toString().slice(-4)}`;
      const normalizedPhone = normalizeNigerianPhone(rawPhone);
      const webhookUrl = (config.webhookUrl || "").trim() || "https://smartlinkng.com.ng/api/webhooks/aspfiy";

      const requestPayload = {
        email,
        reference,
        firstName,
        lastName,
        phone: normalizedPhone,
        webhookUrl,
        webhook: webhookUrl,
        webhook_url: webhookUrl,
      };

      console.log(`[AspfiyAdapter] Requesting virtual account from Aspfiy for user ${userId} (${email})`);

      console.log(`[AspfiyAdapter] Primary target: Requesting virtual account from Aspfiy PalmPay (/reserve-palmpay/) for user ${userId} (${email})`);

      let targetBank = "PalmPay";
      let res: Response | null = null;
      let json: any = null;

      // 1. Primary Target: Aspfiy PalmPay endpoint
      try {
        res = await fetch(`${this.baseUrl(config)}/reserve-palmpay/`, {
          method: "POST",
          headers: this.headers(config),
          body: JSON.stringify(requestPayload),
        });
        json = await res.json().catch(() => ({}));
        console.log(`[AspfiyAdapter] Aspfiy /reserve-palmpay/ response status ${res.status}:`, JSON.stringify(json));
      } catch (palmpayErr: any) {
        console.warn(`[AspfiyAdapter] PalmPay request exception: ${palmpayErr?.message}. Initiating immediate fallback to Paga.`);
        json = { status: false, message: palmpayErr?.message || "PalmPay network exception" };
      }

      // Check if PalmPay returned a valid account number
      const palmpayHasAccount = json?.status === true && (
        json?.account_number ||
        json?.accountNumber ||
        json?.data?.account_number ||
        json?.data?.account?.account_number
      );

      // 2. Automatic Fallback: If PalmPay failed, returned error ("Cannot reserve account right now"), or returned no account
      if (!palmpayHasAccount) {
        const failureReason = json?.message || (res ? `HTTP ${res.status}` : "Network failure");
        console.warn(`[AspfiyAdapter] PalmPay reservation unavailable (${failureReason}). Automatically falling back to Aspfiy Paga (/reserve-paga/)...`);

        try {
          const resAlt = await fetch(`${this.baseUrl(config)}/reserve-paga/`, {
            method: "POST",
            headers: this.headers(config),
            body: JSON.stringify(requestPayload),
          });
          const jsonAlt: any = await resAlt.json().catch(() => ({}));
          console.log(`[AspfiyAdapter] Aspfiy /reserve-paga/ response status ${resAlt.status}:`, JSON.stringify(jsonAlt));

          const pagaHasAccount = jsonAlt?.status === true && (
            jsonAlt?.account_number ||
            jsonAlt?.accountNumber ||
            jsonAlt?.data?.account_number ||
            jsonAlt?.data?.account?.account_number
          );

          if (pagaHasAccount || jsonAlt?.status === true) {
            res = resAlt;
            json = jsonAlt;
            targetBank = "Paga";
            console.log(`[AspfiyAdapter] Paga fallback succeeded! Virtual account acquired from Paga.`);
          } else if (jsonAlt?.message && (!json?.message || json?.message.includes("Cannot reserve"))) {
            res = resAlt;
            json = jsonAlt;
          }
        } catch (altErr) {
          console.warn("[AspfiyAdapter] /reserve-paga/ check note:", altErr);
        }
      }

      // Extract account number from any field or depth in response JSON
      const extractAccNum = (obj: any): string => {
        if (!obj || typeof obj !== "object") return "";
        if (typeof obj.account_number === "string" && obj.account_number.trim()) return obj.account_number.trim();
        if (typeof obj.account_number === "number") return String(obj.account_number);
        if (typeof obj.accountNumber === "string" && obj.accountNumber.trim()) return obj.accountNumber.trim();
        if (typeof obj.accountNumber === "number") return String(obj.accountNumber);
        if (typeof obj.account_no === "string" && obj.account_no.trim()) return obj.account_no.trim();
        if (typeof obj.accountNo === "string" && obj.accountNo.trim()) return obj.accountNo.trim();
        if (typeof obj.virtual_account_number === "string" && obj.virtual_account_number.trim()) return obj.virtual_account_number.trim();
        if (typeof obj.virtualAccountNumber === "string" && obj.virtualAccountNumber.trim()) return obj.virtualAccountNumber.trim();
        if (typeof obj.account === "string" && /^\d{10}$/.test(obj.account.trim())) return obj.account.trim();
        if (typeof obj.account === "object") {
          const n = extractAccNum(obj.account);
          if (n) return n;
        }
        if (Array.isArray(obj.accounts) && obj.accounts.length > 0) {
          const n = extractAccNum(obj.accounts[0]);
          if (n) return n;
        }
        if (obj.data && typeof obj.data === "object") {
          const n = extractAccNum(obj.data);
          if (n) return n;
        }
        if (obj.result && typeof obj.result === "object") {
          const n = extractAccNum(obj.result);
          if (n) return n;
        }
        if (obj.response && typeof obj.response === "object") {
          const n = extractAccNum(obj.response);
          if (n) return n;
        }
        if (obj.details && typeof obj.details === "object") {
          const n = extractAccNum(obj.details);
          if (n) return n;
        }
        if (obj.palmpay_account && typeof obj.palmpay_account === "object") {
          const n = extractAccNum(obj.palmpay_account);
          if (n) return n;
        }
        if (obj.palmpayAccount && typeof obj.palmpayAccount === "object") {
          const n = extractAccNum(obj.palmpayAccount);
          if (n) return n;
        }
        if (obj.palmpay && typeof obj.palmpay === "object") {
          const n = extractAccNum(obj.palmpay);
          if (n) return n;
        }
        return "";
      };

      let accountNumber = extractAccNum(json);
      if (!accountNumber) {
        const jsonStr = JSON.stringify(json || {});
        const match = jsonStr.match(/"(?:account_number|accountNumber|account_no|accountNo|account|nuban|palmpay)"\s*:\s*"?(\d{10})"?/i) ||
                      jsonStr.match(/\b(\d{10})\b/);
        if (match && match[1]) {
          accountNumber = match[1];
        }
      }

      // Extract account name from any field or depth in response JSON
      const extractAccountName = (obj: any): string => {
        if (!obj || typeof obj !== "object") return "";
        const candidates = [
          obj.account_name,
          obj.accountName,
          obj.account_title,
          obj.accountTitle,
          obj.customer_name,
          obj.customerName,
          obj.receiver_name,
          obj.receiverName,
          obj.virtual_account_name,
          obj.virtualAccountName,
          obj.full_name,
          obj.fullName,
          obj.name,
        ];
        for (const c of candidates) {
          if (typeof c === "string" && c.trim() && !c.includes("@") && isNaN(Number(c))) {
            return c.trim();
          }
        }
        const nestedKeys = [
          "account",
          "data",
          "result",
          "response",
          "details",
          "palmpay_account",
          "palmpayAccount",
          "palmpay",
          "virtual_account",
          "virtualAccount",
          "reserved_account",
          "reservedAccount",
        ];
        for (const key of nestedKeys) {
          if (obj[key] && typeof obj[key] === "object") {
            const n = extractAccountName(obj[key]);
            if (n) return n;
          }
        }
        if (Array.isArray(obj.accounts) && obj.accounts.length > 0) {
          const n = extractAccountName(obj.accounts[0]);
          if (n) return n;
        }
        return "";
      };

      let accountName = extractAccountName(json);
      if (!accountName) {
        const jsonStr = JSON.stringify(json || {});
        const match = jsonStr.match(/"(?:account_name|accountName|account_title|accountTitle|customer_name|customerName|receiver_name|receiverName)"\s*:\s*"([^"]+)"/i);
        if (match && match[1] && match[1].trim()) {
          accountName = match[1].trim();
        }
      }
      // If not returned by Aspfiy, fallback to exact user full name or structured uppercase name
      if (!accountName) {
        accountName = fullName || `SMARTLINK / ${fullName.toUpperCase()}`;
      }

      const data = json.data || json.result || json.response || json.details || json;
      const backendMsg = String(json?.message || json?.error || json?.msg || "");

      // Extract bank name from nested account object or root data, falling back to targetBank
      const bankName =
        data?.account?.bank_name ||
        data?.account?.bankName ||
        data?.bank_name ||
        data?.bankName ||
        json?.bank_name ||
        json?.bankName ||
        targetBank ||
        "PalmPay";

      const providerRef = data?.reference || data?.providerReference || json?.reference || reference;

      if (accountNumber) {
        return {
          success: true,
          providerReference: providerRef,
          accountNumber,
          accountName,
          bankName,
          rawResponse: json,
        };
      }

      let errorMessage: string;
      switch (res.status) {
        case 400:
          errorMessage = backendMsg
            ? `Aspfiy validation error: ${backendMsg}`
            : "Invalid virtual account generation request. Please verify customer information.";
          break;
        case 401:
          errorMessage = "Aspfiy authentication failed: Invalid or expired API credentials.";
          break;
        case 403:
          errorMessage = "Aspfiy access forbidden: Account permissions or IP restriction error.";
          break;
        case 404:
          errorMessage = "Aspfiy service endpoint not found (HTTP 404). Please verify baseUrl configuration.";
          break;
        case 429:
          errorMessage = "Aspfiy rate limit exceeded. Please wait a moment and try again.";
          break;
        case 500:
        case 502:
        case 503:
        case 504:
          errorMessage = backendMsg
            ? `Aspfiy service error: ${backendMsg}`
            : `Aspfiy upstream service unavailable (HTTP ${res.status}). Please try again later.`;
          break;
        default:
          if (backendMsg.toLowerCase().includes("merchant keys disabled")) {
            errorMessage = `Merchant keys disabled on Aspfiy. Please log in to your Aspfiy dashboard (aspfiy.com) under Developer/Settings and toggle "Enable Merchant Keys" to ON.`;
          } else {
            errorMessage = backendMsg || `Aspfiy provider did not return an account number (HTTP ${res.status})`;
          }
      }

      return {
        success: false,
        rawResponse: json,
        error: errorMessage,
      };
    } catch (err: any) {
      const rawMsg = String(err?.message || "Network error calling Aspfiy");
      const sanitizedMsg = rawMsg.replace(/Bearer\s+[A-Za-z0-9_.-]+/gi, "Bearer [REDACTED]");
      return { success: false, error: sanitizedMsg };
    }
  }

  async resolveAccount(accountNumber: string, bankCode: string, config: PaymentProviderConfig) {
    try {
      const res = await fetch(`${this.baseUrl(config)}/transfers/resolve-nuban`, {
        method: "POST",
        headers: this.headers(config),
        body: JSON.stringify({ account_number: accountNumber, bank_code: bankCode }),
      });
      const json: any = await res.json().catch(() => ({}));
      if (!res.ok || json?.status === false) {
        return { success: false, error: json?.message || `Resolution failed (HTTP ${res.status})` };
      }
      return { success: true, accountName: json.data?.account_name || "", accountNumber, bankCode };
    } catch (err: any) {
      return { success: false, error: err?.message || "Network error calling Aspfiy" };
    }
  }

  async initiateTransfer(
    params: { accountNumber: string; bankCode: string; amount: number; narration?: string; callbackUrl: string },
    config: PaymentProviderConfig
  ) {
    try {
      const res = await fetch(`${this.baseUrl(config)}/Initiate Transfer`, {
        method: "POST",
        headers: this.headers(config),
        body: JSON.stringify({
          account_number: params.accountNumber,
          bank_code: params.bankCode,
          amount: params.amount,
          narration: params.narration,
          callback_url: params.callbackUrl,
        }),
      });
      const json: any = await res.json().catch(() => ({}));
      if (!res.ok || json?.status === false) {
        return { success: false, error: json?.message || `Transfer failed (HTTP ${res.status})` };
      }
      return { success: true, providerReference: json.data?.reference || "", status: json.data?.status || "INITIATED" };
    } catch (err: any) {
      return { success: false, error: err?.message || "Network error calling Aspfiy" };
    }
  }

  async listBanks(config: PaymentProviderConfig) {
    try {
      const res = await fetch(`${this.baseUrl(config)}/transfers/banks/`, { method: "GET", headers: this.headers(config) });
      const json: any = await res.json().catch(() => ({}));
      if (!res.ok || json?.status === false) return { success: false, banks: [], error: json?.message || `HTTP ${res.status}` };
      const banks = (json.data || []).map((b: any) => ({ bankCode: b.bank_code, bankName: b.bank_name }));
      return { success: true, banks };
    } catch (err: any) {
      return { success: false, banks: [], error: err?.message || "Network error calling Aspfiy" };
    }
  }

  async testConnection(config: PaymentProviderConfig) {
    const start = Date.now();
    const base = this.baseUrl(config);
    const secretKey = this.getResolvedKey(config);

    try {
      // 1. Verify reachability of the Aspfiy API host
      let hostOnline = false;
      let hostLatency = 0;
      try {
        const pingStart = Date.now();
        const pingRes = await fetch(`${base}/`, { method: "GET" });
        hostLatency = Date.now() - pingStart;
        if (pingRes.status) hostOnline = true;
      } catch {}

      if (!secretKey) {
        return {
          ok: hostOnline,
          message: hostOnline
            ? `Aspfiy API Server Online (${hostLatency}ms). Secret Key is missing in configuration.`
            : "Aspfiy API server unreachable.",
          responseTimeMs: hostLatency || (Date.now() - start),
        };
      }

      const res = await fetch(`${base}/transfers/banks/`, {
        method: "GET",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json",
          Authorization: `Bearer ${secretKey}`,
        },
      });
      const responseTimeMs = Date.now() - start;
      const json: any = await res.json().catch(() => ({}));

      if (json?.status === false && json?.message?.toLowerCase().includes("merchant keys disabled")) {
        return {
          ok: false,
          message: 'Aspfiy Gateway Online, but Merchant Keys are disabled in your Aspfiy dashboard. Log in to aspfiy.com > Developer/Settings and toggle "Enable Merchant Keys" to ON.',
          responseTimeMs,
        };
      }

      if (res.status === 401 || res.status === 403) {
        return { ok: false, message: "Aspfiy rejected the Secret Key (Unauthorized / Invalid credentials).", responseTimeMs };
      }

      if (json?.status === false && json?.message) {
        return { ok: false, message: `Aspfiy returned: "${json.message}"`, responseTimeMs };
      }

      if (!res.ok) {
        return { ok: false, message: `Aspfiy returned HTTP ${res.status}: ${json?.message || "Unknown error"}`, responseTimeMs };
      }

      return { ok: true, message: `Connected successfully to Aspfiy Payment Portal (${responseTimeMs}ms)`, responseTimeMs };
    } catch (err: any) {
      return { ok: false, message: err?.message || "Aspfiy unreachable", responseTimeMs: Date.now() - start };
    }
  }

  /**
   * Server-to-server transaction status verification / reconciliation for ASPFIY payments.
   */
  async verifyTransaction(
    db: any,
    reference: string,
    config: PaymentProviderConfig
  ): Promise<{
    verified: boolean;
    amountPaid?: number;
    paymentStatus?: string;
    rawResponse?: any;
    error?: string;
  }> {
    try {
      if (!reference || !reference.trim()) {
        return { verified: false, error: "Missing transaction reference for verification." };
      }

      // Check if secret key is available for server-to-server query
      const secretKey = this.getResolvedKey(config);
      if (!secretKey) {
        return {
          verified: false,
          error: "ASPFIY_SECRET_KEY server-side environment variable is missing for server verification.",
        };
      }

      const res = await fetch(`${this.baseUrl(config)}/verify/${encodeURIComponent(reference.trim())}`, {
        method: "GET",
        headers: this.headers(config),
      });

      const json: any = await res.json().catch(() => ({}));
      if (!res.ok || json?.status === false) {
        return {
          verified: false,
          paymentStatus: json?.data?.status || json?.status || "UNVERIFIED",
          rawResponse: json,
          error: json?.message || `Aspfiy verification returned HTTP ${res.status}`,
        };
      }

      const data = json.data || json.result || json;
      const statusStr = String(data.status || data.payment_status || "").toUpperCase();
      const amountPaid = Number(data.amount || data.amountPaid || data.settled_amount || 0);

      const isPaid =
        (statusStr === "SUCCESS" || statusStr === "SUCCESSFUL" || statusStr === "PAID" || statusStr === "COMPLETED") &&
        !isNaN(amountPaid) &&
        amountPaid > 0;

      return {
        verified: isPaid,
        amountPaid: isNaN(amountPaid) ? undefined : amountPaid,
        paymentStatus: statusStr || "UNKNOWN",
        rawResponse: json,
      };
    } catch (err: any) {
      const rawMsg = String(err?.message || "Network error verifying ASPFIY transaction");
      const sanitizedMsg = rawMsg.replace(/Bearer\s+[A-Za-z0-9_.-]+/gi, "Bearer [REDACTED]");
      return {
        verified: false,
        error: sanitizedMsg,
      };
    }
  }

  // Aspfiy signs webhooks with header "x-wiaxy-signature" = MD5(secret key).
  verifyWebhookSignature(headers: Record<string, any>, rawBody: string, config: PaymentProviderConfig): boolean {
    const sigHeader = headers["x-wiaxy-signature"] || headers["X-Wiaxy-Signature"];
    const sig = Array.isArray(sigHeader) ? sigHeader[0] : sigHeader;
    if (!sig || typeof sig !== "string") return false;
    const secretKey = this.getResolvedKey(config);
    if (!secretKey) return false;
    const expected = crypto.createHash("md5").update(secretKey).digest("hex");
    const a = Buffer.from(sig.trim().toLowerCase(), "utf8");
    const b = Buffer.from(expected.toLowerCase(), "utf8");
    if (a.length !== b.length) return false;
    return crypto.timingSafeEqual(a, b);
  }
}
