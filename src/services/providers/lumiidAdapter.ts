/**
 * LumiID Sovereign Identity Verification Portal Adapter
 * Official Documentation: https://docs.lumiid.com | https://lumiid.com
 * Base URL: https://api.lumiid.com (versioned endpoints under /v1/...)
 *
 * Authentication:
 *   - Authorization: Bearer <LUMIID_API_KEY>
 *   - Content-Type: application/json
 *   - Accept: application/json
 *
 * Live Verified LumiID API Endpoints (https://api.lumiid.com):
 *   1. Wallet Balance              — GET  /v1/wallet/balance/
 *   2. NIN Basic Verification      — POST /v1/ng/nin-basic/          ({ nin })
 *   3. NIN Slip Download (PDF)     — POST /v1/ng/nin/slip/download    ({ nin, slip_type })
 *   4. BVN Basic Verification      — POST /v1/ng/bvn-basic/          ({ id_number })
 *   5. CAC Basic Lookup            — POST /v1/ng/cac-basic/          ({ reg_number })
 *   6. TIN Verification            — POST /v1/ng/tin/                ({ tin })
 *   7. NUBAN Bank Account Verify   — POST /v1/ng/nuban/              ({ account_number, bank_code })
 *   8. Biometric 1:1 Face Match    — POST /v1/ml/face-match/verify/  ({ reference_image, probe_image, idempotency_key })
 *   9. Passive Liveness Detection  — POST /v1/ml/liveness/verify/    ({ image_base64 })
 *  10. AML / Watchlist Screening   — POST /v1/aml/screening/         ({ entity_name, type, country, ... })
 */

import crypto from "crypto";
import { PaymentProviderConfig, ProviderAdapter, normalizeNigerianPhone } from "./aspfiyAdapter";
import { formatNaira } from "../../utils/formatUtils";

export interface LumiIDVerificationResult {
  success: boolean;
  providerReference: string;
  transactionId?: string;
  data?: any;
  error?: string;
  responseTimeMs: number;
  statusCode?: number;
  rawResponse?: any;
}

export interface LumiIDSlipDownloadResult {
  success: boolean;
  pdfBuffer?: Buffer;
  contentType?: string;
  filename?: string;
  error?: string;
  statusCode?: number;
  responseTimeMs: number;
}

export class LumiIDAdapter implements ProviderAdapter {
  id = "lumiid";
  name = "LumiID Sovereign Identity Portal (lumiid.com)";

  /**
   * Authoritative catalog of live services offered by LumiID (api.lumiid.com/v1)
   */
  public static readonly SUPPORTED_SERVICES = [
    { id: "NIN", name: "NIN Verification (NIMC Basic Search)", endpoint: "/v1/ng/nin-basic/", category: "IDENTITY" },
    { id: "NIN_SLIP", name: "Official NIN Slip PDF Download (Regular, Improved, Premium)", endpoint: "/v1/ng/nin/slip/download", category: "IDENTITY" },
    { id: "BVN", name: "BVN Verification (NIBSS Basic Search)", endpoint: "/v1/ng/bvn-basic/", category: "IDENTITY" },
    { id: "CAC", name: "CAC Company & Business Registration Lookup (Basic)", endpoint: "/v1/ng/cac-basic/", category: "KYB" },
    { id: "TIN", name: "Tax Identification Number (TIN / FIRS) Verification", endpoint: "/v1/ng/tin/", category: "KYB" },
    { id: "BANK_ACCOUNT", name: "NUBAN Bank Account Name Verification", endpoint: "/v1/ng/nuban/", category: "BANKING" },
    { id: "FACE_MATCH", name: "Biometric 1:1 Face Match Verification", endpoint: "/v1/ml/face-match/verify/", category: "BIOMETRIC" },
    { id: "LIVENESS", name: "Passive Liveness Detection (Anti-Spoofing)", endpoint: "/v1/ml/liveness/verify/", category: "BIOMETRIC" },
    { id: "AML", name: "AML / Watchlist & PEP Screening", endpoint: "/v1/aml/screening/", category: "COMPLIANCE" },
    { id: "WALLET", name: "LumiID Merchant Wallet Balance", endpoint: "/v1/wallet/balance/", category: "ACCOUNT" },
  ] as const;

  public static readonly SUPPORTED_ROUTING_SERVICE_CODES = new Set([
    "NIN",
    "NIN_SLIP",
    "BVN",
    "CAC",
    "TIN",
    "BANK_ACCOUNT",
    "NUBAN",
    "FACE_MATCH",
    "LIVENESS",
    "AML",
  ]);

  public static isServiceSupported(serviceType: string): boolean {
    const sType = String(serviceType || "").toUpperCase().replace(/[^A-Z0-9_]/g, "_");
    if (
      sType.includes("PHONE") ||
      sType.includes("TELCO") ||
      sType.includes("DRIVER") ||
      sType === "DL" ||
      sType.includes("VOTER") ||
      sType === "VIN" ||
      sType.includes("PASSPORT") ||
      sType.includes("SCUML") ||
      sType.includes("AIRTIME") ||
      sType.includes("DATA") ||
      sType.includes("ELECTRIC") ||
      sType.includes("CABLE") ||
      sType.includes("EDUCATION")
    ) {
      return false;
    }
    return (
      sType.includes("NIN") ||
      sType.includes("BVN") ||
      sType.includes("CAC") ||
      sType.includes("KYB") ||
      sType.includes("TIN") ||
      sType.includes("TAX") ||
      sType.includes("BANK") ||
      sType.includes("NUBAN") ||
      sType.includes("FACE") ||
      sType.includes("LIVENESS") ||
      sType.includes("BIOMETRIC") ||
      sType.includes("AML") ||
      sType.includes("WATCHLIST") ||
      sType.includes("PEP") ||
      sType.includes("SANCTION")
    );
  }

  /**
   * Resolve root Base URL for LumiID API without trailing /v1 so /v1/* paths never duplicate.
   */
  private rootBaseUrl(config: PaymentProviderConfig = {} as PaymentProviderConfig): string {
    const raw = String(config?.baseUrl || config?.apiUrl || "https://api.lumiid.com").trim();
    return raw.replace(/\/+$/, "").replace(/\/v1$/i, "");
  }

  /**
   * Resolve live API key from provider config or server environment variables.
   */
  private getResolvedKey(config: PaymentProviderConfig = {} as PaymentProviderConfig): string {
    const candidates = [
      config?.secretKey,
      config?.apiKey,
      (config as any)?.apiToken,
      process.env.LUMIID_API_KEY,
      process.env.LUMIID_SECRET_KEY,
    ];
    for (const candidate of candidates) {
      const raw = String(candidate || "").trim();
      if (!raw) continue;
      if (raw.includes("•") || raw.includes("***") || raw.includes("....")) continue;
      const clean = raw.replace(/[^\x00-\x7F]/g, "").trim();
      if (clean.length >= 12) return clean;
    }
    return "";
  }

  /**
   * Build authentication and request headers per LumiID API specification (Bearer token only).
   */
  private headers(config: PaymentProviderConfig, accept = "application/json"): Record<string, string> {
    const cleanKey = this.getResolvedKey(config);

    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      Accept: accept,
      "User-Agent": "SmartLink-LumiID-Client/3.0",
    };

    if (cleanKey) {
      headers["Authorization"] = cleanKey.startsWith("Bearer ") ? cleanKey : `Bearer ${cleanKey}`;
    }

    return headers;
  }

  /**
   * Sanitize error strings to ensure credentials are never leaked and DRF ErrorDetail syntax is readable.
   */
  private sanitizeError(msg: string): string {
    let s = String(msg || "")
      .replace(/Bearer\s+[A-Za-z0-9_.-]+/gi, "Bearer [REDACTED]")
      .replace(/X-App-ID:\s*[A-Za-z0-9_.-]+/gi, "X-App-ID: [REDACTED]");

    if (s.includes("ErrorDetail") || s.includes("string=")) {
      const match = s.match(/ErrorDetail\(string=['"]([^'"]+)['"]/);
      if (match && match[1]) {
        return match[1];
      }
      s = s.replace(/ErrorDetail\(string=['"]([^'"]+)['"],\s*code=['"][^'"]+['"]\)/g, "$1");
    }

    if (s.includes("{") && s.includes("}")) {
      s = s.replace(/\{['"]?(\w+)['"]?:\s*\[?['"]?([^'"\]}]+)['"]?\]?\}/g, "$1: $2");
      s = s.replace(/[\[\]'"{}]/g, "").trim();
    }

    return s;
  }

  /**
   * Extract human-readable error message from LumiID JSON response body.
   */
  private extractErrorMessage(json: any, status: number): string {
    if (!json) return `LumiID request rejected (HTTP ${status}).`;

    if (typeof json.message === "string" && json.message.trim()) return json.message.trim();
    if (typeof json.error === "string" && json.error.trim()) return json.error.trim();
    if (typeof json.msg === "string" && json.msg.trim()) return json.msg.trim();
    if (typeof json.detail === "string" && json.detail.trim()) return json.detail.trim();
    if (typeof json.details === "string" && json.details.trim()) return json.details.trim();
    if (typeof json.data?.message === "string" && json.data.message.trim()) return json.data.message.trim();

    if (typeof json.errors === "object" && json.errors !== null) {
      const msgs: string[] = [];
      for (const [field, val] of Object.entries(json.errors)) {
        if (Array.isArray(val)) msgs.push(`${field}: ${val.join(", ")}`);
        else if (typeof val === "string") msgs.push(`${field}: ${val}`);
      }
      if (msgs.length > 0) return msgs.join("; ");
    }

    if (typeof json === "object") {
      const messages: string[] = [];
      for (const [key, val] of Object.entries(json)) {
        if (key === "status" || key === "code" || key === "success" || key === "meta" || key === "summary") continue;
        if (Array.isArray(val)) {
          for (const item of val) {
            const itemStr = String(item || "");
            const m = itemStr.match(/string=['"]([^'"]+)['"]/);
            messages.push(m ? m[1] : itemStr.replace(/^[\[{\s'"]+|[\]}\s'"]+$/g, ""));
          }
        } else if (typeof val === "string") {
          const m = val.match(/string=['"]([^'"]+)['"]/);
          messages.push(m ? m[1] : val);
        }
      }
      if (messages.length > 0) {
        return messages.filter(Boolean).join("; ");
      }
    }

    return `LumiID request rejected (HTTP ${status}).`;
  }

  /**
   * Normalize photo/signature data from LumiID response (Base64 data URI or image URL).
   */
  private formatPhotoUrl(rawPhoto?: string): string {
    if (!rawPhoto || typeof rawPhoto !== "string") return "";
    const clean = rawPhoto.trim();
    if (!clean) return "";
    if (clean.startsWith("http://") || clean.startsWith("https://") || clean.startsWith("data:image/")) {
      return clean;
    }
    return `data:image/jpeg;base64,${clean}`;
  }

  /**
   * Map raw LumiID API response to SmartLink unified schema across all supported LumiID products.
   */
  public mapToStandardFields(raw: any, serviceType?: string): Record<string, any> {
    const d = raw?.data || raw?.result || raw?.response || raw || {};
    const meta = raw?.meta || {};
    const summary = raw?.summary || {};
    const residenceObj = typeof d.residence === "object" && d.residence !== null ? d.residence : {};
    const livenessObj = typeof d.liveness === "object" && d.liveness !== null ? d.liveness : null;
    const faceObj = typeof d.face === "object" && d.face !== null ? d.face : null;

    const firstName = d.first_name || d.firstName || d.firstname || "";
    const lastName = d.last_name || d.lastName || d.surname || "";
    const middleName = d.middle_name || d.middleName || d.middlename || "";
    const fullName =
      [firstName, middleName, lastName].filter(Boolean).join(" ") ||
      d.full_name ||
      d.fullName ||
      d.account_name ||
      d.accountName ||
      d.companyName ||
      d.company_name ||
      d.name ||
      d.entity ||
      "";

    const photoUrl = this.formatPhotoUrl(
      d.photo_url ||
        d.photoUrl ||
        d.photo ||
        d.image ||
        d.base64Image ||
        d.base64_image ||
        d.avatar
    );

    const signatureUrl = this.formatPhotoUrl(d.signature || "");

    const resolvedAddress =
      residenceObj.address1 ||
      residenceObj.address ||
      (typeof d.residence === "string" ? d.residence : "") ||
      d.headOfficeAddress ||
      d.head_office_address ||
      d.registered_address ||
      d.address ||
      d.residential_address ||
      d.residence_address ||
      d.residenceAddress ||
      d.residentialAddress ||
      d.street ||
      "";

    const resolvedState =
      residenceObj.state ||
      d.state ||
      d.residence_state ||
      d.residenceState ||
      d.state_of_residence ||
      d.stateOfResidence ||
      d.state_of_origin ||
      d.stateOfOrigin ||
      "";

    const resolvedLga =
      residenceObj.lga ||
      d.lga ||
      d.residence_lga ||
      d.residenceLga ||
      d.lga_of_residence ||
      d.lgaOfResidence ||
      d.lga_of_origin ||
      d.lgaOfOrigin ||
      residenceObj.town ||
      d.town ||
      d.city ||
      "";

    const resolvedDob =
      d.date_of_birth || d.dateOfBirth || d.birthdate || d.birthDate || d.dob || d.birth_date || "";

    const isFaceMatch = Boolean(d.decision !== undefined || d.similarity_score !== undefined);
    const faceMatched =
      d.decision !== undefined
        ? String(d.decision).toUpperCase() === "MATCH"
        : (d.is_match !== undefined ? Boolean(d.is_match) : d.match);

    const standard: Record<string, any> = {
      fullName,
      firstName,
      lastName,
      middleName,
      title: d.title || undefined,
      gender: d.gender || d.sex || "",
      dateOfBirth: resolvedDob,
      dob: resolvedDob,
      birthdate: resolvedDob,
      phoneNumber: normalizeNigerianPhone(d.phone || d.phone_number || d.phoneNumber || d.telephone || ""),
      email: d.email || d.email_address || d.companyEmail || "",
      address: resolvedAddress,
      addressLine1: d.addressLine1 || residenceObj.address1 || resolvedAddress,
      town: residenceObj.town || d.town || d.city || "",
      city: d.city || residenceObj.town || "",
      state: resolvedState,
      stateOfOrigin: d.state_of_origin || d.stateOfOrigin || d.origin_state || d.originState || resolvedState,
      stateOfResidence: residenceObj.state || d.residence_state || d.residenceState || resolvedState,
      residenceState: residenceObj.state || d.residence_state || d.residenceState || resolvedState,
      lga: resolvedLga,
      lgaOfOrigin: d.lga_of_origin || d.lgaOfOrigin || d.origin_lga || d.originLga || resolvedLga,
      lgaOfResidence: residenceObj.lga || d.residence_lga || d.residenceLga || resolvedLga,
      residenceLga: residenceObj.lga || d.residence_lga || d.residenceLga || resolvedLga,
      birthState: d.birth_state || d.birthState || undefined,
      birthCountry: d.birth_country || d.birthCountry || undefined,
      maritalStatus: d.marital_status || d.maritalStatus || undefined,
      employmentStatus: d.employment_status || d.employmentStatus || undefined,
      profession: d.profession || undefined,
      religion: d.religion || undefined,
      spokenLanguage: d.nspokenlang || d.spokenLanguage || undefined,
      nextOfKin: d.next_of_kin || d.nextOfKin || undefined,
      photoUrl,
      rawPhoto: photoUrl,
      signatureUrl: signatureUrl || undefined,

      // Specific Identity Numbers
      trackingId: d.tracking_id || d.trackingId || d.trackingID || undefined,
      nin: d.nin || d.national_identity_number || d.vNin || d.vnin || undefined,
      bvn:
        d.bvn ||
        d.bank_verification_number ||
        d.id_number ||
        d.idNumber ||
        (serviceType && serviceType.toUpperCase().includes("BVN") ? d.search_value || d.number : undefined),
      tin: d.tin || d.tax_identification_number || d.taxId || undefined,

      // TIN-specific fields
      taxpayerName: d.tin ? d.name || fullName : d.taxpayerName || undefined,
      taxOffice: d.tax_office || d.taxOffice || undefined,
      businessType: d.business_type || d.businessType || undefined,

      // Corporate / KYB (CAC) fields
      rcNumber: d.rcNumber || d.rc_number || d.registration_number || d.registrationNumber || undefined,
      companyName: d.companyName || d.company_name || (d.rcNumber ? d.name : undefined) || undefined,
      companyType: d.companyType || d.company_type || d.classification || undefined,
      classification: d.classification || undefined,
      natureOfBusiness: d.natureOfBusiness || d.nature_of_business || undefined,
      companyEmail: d.companyEmail || d.company_email || undefined,
      registrationDate: d.registrationDate || d.registration_date || d.incorporation_date || undefined,
      companyStatus: d.status || d.company_status || undefined,
      headOfficeAddress: d.headOfficeAddress || d.head_office_address || d.registered_address || resolvedAddress || undefined,
      branchAddress: d.branchAddress || d.branch_address || undefined,
      shareCapital: d.shareCapital || d.share_capital || undefined,
      shareCapitalInWords: d.shareCapitalInWords || d.share_capital_in_words || undefined,
      directors: d.affiliatesData || d.affiliates || d.directors || d.beneficial_owners || d.officers || undefined,
      affiliates: d.affiliates || d.affiliatesData || undefined,
      registeredAddress: d.headOfficeAddress || d.registered_address || d.head_office_address || resolvedAddress || undefined,

      // NUBAN Banking fields
      accountNumber: d.account_number || d.accountNumber || undefined,
      accountName: d.account_name || d.accountName || (d.account_number ? fullName : undefined) || undefined,
      bankName: d.bank_name || d.bankName || undefined,
      bankCode: d.bank_code || d.bankCode || undefined,

      // Biometric / Face Match & Liveness fields
      decision: d.decision || undefined,
      similarityScore: d.similarity_score ?? d.similarity ?? d.confidence ?? undefined,
      confidence:
        d.similarity_score ??
        faceObj?.confidence ??
        d.confidence ??
        d.match_score ??
        d.similarity ??
        undefined,
      marginBand: d.margin_band || undefined,
      strategyUsed: d.strategy_used || undefined,
      isMatch: isFaceMatch ? faceMatched : undefined,
      livenessCheck: livenessObj ? Boolean(livenessObj.liveness_check) : undefined,
      livenessProbability: livenessObj?.liveness_probability ?? undefined,
      faceDetected: faceObj?.face_detected ?? undefined,
      multifaceDetected: faceObj?.multiface_detected ?? undefined,
      faceQuality: faceObj?.quality || undefined,
      faceMessage: faceObj?.message || undefined,

      // AML Screening fields
      screeningId: d.screening_id || undefined,
      overallRisk: d.overall_risk || summary.overall_risk || undefined,
      reviewRequired: d.review_required ?? undefined,
      entityName: d.entity || undefined,
      matches: d.matches || d.hits || d.records || undefined,

      // Verification metadata
      verificationType: serviceType || summary.verification_type || d.type || "IDENTITY",
      sourceProvider: "LumiID",
      providerRequestId: meta.request_id || d.id || d.screening_id || raw.reference || d.reference || undefined,
      rawFields: d,
    };

    return standard;
  }

  /**
   * Resolve exact live LumiID API endpoint paths for a requested service.
   * Rejects unsupported services explicitly instead of sending requests to nonexistent 404 routes.
   */
  private resolveEndpoints(
    serviceType: string,
    extraData: Record<string, any> = {}
  ): {
    supported: boolean;
    primary: string;
    fallbacks: string[];
    payloadKey: string;
    unsupportedReason?: string;
  } {
    const sType = String(serviceType || "").toUpperCase().replace(/[^A-Z0-9_]/g, "_");

    // Services NOT offered by LumiID (return clean 501-style error so failover routes to Identro)
    if (
      sType.includes("PHONE") ||
      sType.includes("TELCO") ||
      sType.includes("DRIVER") ||
      sType === "DL" ||
      sType.includes("VOTER") ||
      sType === "VIN" ||
      sType.includes("PASSPORT") ||
      sType.includes("SCUML")
    ) {
      return {
        supported: false,
        primary: "",
        fallbacks: [],
        payloadKey: "",
        unsupportedReason: `LumiID does not offer ${sType.replace(/_/g, " ")} API verification. Configure Identro Portal as Primary or Failover in Admin Multi-Provider Routing.`,
      };
    }

    // 1. NIN Verification (Strictly Basic endpoint)
    if (sType.includes("NIN")) {
      return {
        supported: true,
        primary: "/v1/ng/nin-basic/",
        fallbacks: [],
        payloadKey: "nin",
      };
    }

    // 2. BVN Verification (Strictly Basic endpoint)
    if (sType.includes("BVN")) {
      return {
        supported: true,
        primary: "/v1/ng/bvn-basic/",
        fallbacks: [],
        payloadKey: "id_number",
      };
    }

    // 3. CAC / KYB Verification (Strictly Basic endpoint)
    if (sType.includes("CAC") || sType.includes("KYB") || sType.includes("BUSINESS")) {
      return {
        supported: true,
        primary: "/v1/ng/cac-basic/",
        fallbacks: [],
        payloadKey: "reg_number",
      };
    }

    // 4. TIN Verification (FIRS / JTB)
    if (sType.includes("TIN") || sType.includes("TAX")) {
      return {
        supported: true,
        primary: "/v1/ng/tin/",
        fallbacks: [],
        payloadKey: "tin",
      };
    }

    // 5. NUBAN Bank Account Resolution
    if (sType.includes("BANK") || sType.includes("NUBAN") || sType.includes("ACCOUNT")) {
      return {
        supported: true,
        primary: "/v1/ng/nuban/",
        fallbacks: [],
        payloadKey: "account_number",
      };
    }

    // 6. Passive Liveness Detection (Anti-Spoof)
    if (sType.includes("LIVENESS")) {
      return {
        supported: true,
        primary: "/v1/ml/liveness/verify/",
        fallbacks: [],
        payloadKey: "image_base64",
      };
    }

    // 7. Biometric 1:1 Face Match Verification
    if (sType.includes("FACE") || sType.includes("BIOMETRIC")) {
      return {
        supported: true,
        primary: "/v1/ml/face-match/verify/",
        fallbacks: [],
        payloadKey: "reference_image",
      };
    }

    // 8. AML / Watchlist & PEP Screening
    if (sType.includes("AML") || sType.includes("WATCHLIST") || sType.includes("PEP") || sType.includes("SANCTION")) {
      return {
        supported: true,
        primary: "/v1/aml/screening/",
        fallbacks: [],
        payloadKey: "entity_name",
      };
    }

    return {
      supported: false,
      primary: "",
      fallbacks: [],
      payloadKey: "",
      unsupportedReason: `Service "${serviceType}" is not supported by LumiID API.`,
    };
  }

  /**
   * Build exact schema-compliant request payload per LumiID documentation.
   */
  private buildPayload(
    serviceType: string,
    targetId: string,
    extraData: Record<string, any>,
    reference: string
  ): Record<string, any> {
    const sType = String(serviceType || "").toUpperCase().replace(/[^A-Z0-9_]/g, "_");
    const cleanId = String(targetId || "").trim();

    if (sType.includes("NIN")) {
      const cleanNin = (cleanId.replace(/\D/g, "") || String(extraData.nin || "").replace(/\D/g, "")).trim();
      return { nin: cleanNin || cleanId };
    }

    if (sType.includes("BVN")) {
      const cleanBvn = (
        cleanId.replace(/\D/g, "") ||
        String(extraData.bvn || extraData.id_number || "").replace(/\D/g, "")
      ).trim();
      return { id_number: cleanBvn || cleanId };
    }

    if (sType.includes("CAC") || sType.includes("KYB") || sType.includes("BUSINESS")) {
      const regNumber = String(
        extraData.reg_number || extraData.registrationNumber || extraData.rcNumber || cleanId
      )
        .replace(/\s+/g, "")
        .toUpperCase();
      return { reg_number: regNumber || cleanId };
    }

    if (sType.includes("TIN") || sType.includes("TAX")) {
      const tin = String(extraData.tin || extraData.tinNumber || cleanId).replace(/\s+/g, "").trim();
      return { tin };
    }

    if (sType.includes("BANK") || sType.includes("NUBAN") || sType.includes("ACCOUNT")) {
      const accountNumber = String(extraData.account_number || extraData.accountNumber || cleanId)
        .replace(/\s+/g, "")
        .trim();
      const bankCode = String(extraData.bank_code || extraData.bankCode || "").trim();
      return {
        account_number: accountNumber,
        bank_code: bankCode,
      };
    }

    if (sType.includes("LIVENESS")) {
      const img = String(
        extraData.image_base64 || extraData.imageBase64 || extraData.selfie || extraData.faceImage || extraData.image || cleanId
      ).trim();
      return {
        image_base64: img,
      };
    }

    if (sType.includes("FACE") || sType.includes("BIOMETRIC")) {
      const refImg = String(
        extraData.reference_image || extraData.referenceImage || extraData.image1 || extraData.idImage || cleanId || ""
      ).trim();
      const probeImg = String(
        extraData.probe_image || extraData.probeImage || extraData.image2 || extraData.selfie || extraData.faceImage || ""
      ).trim();
      return {
        reference_image: refImg,
        probe_image: probeImg,
        idempotency_key: String(extraData.idempotency_key || extraData.idempotencyKey || reference),
      };
    }

    if (sType.includes("AML") || sType.includes("WATCHLIST") || sType.includes("PEP") || sType.includes("SANCTION")) {
      const entityName = String(
        extraData.entity_name || extraData.entityName || extraData.fullName || extraData.businessName || cleanId
      ).trim();
      const entityType =
        String(extraData.type || extraData.entityType || "").toLowerCase() === "business" ? "business" : "individual";
      const country = Array.isArray(extraData.country)
        ? extraData.country
        : [String(extraData.country || "Nigeria").trim() || "Nigeria"];

      const payload: Record<string, any> = {
        entity_name: entityName,
        type: entityType,
        country,
        idempotency_key: String(extraData.idempotency_key || extraData.idempotencyKey || reference),
      };
      if (extraData.gender) payload.gender = String(extraData.gender).toLowerCase();
      if (extraData.date_of_birth || extraData.dateOfBirth || extraData.dob) {
        payload.date_of_birth = String(extraData.date_of_birth || extraData.dateOfBirth || extraData.dob);
      }
      return payload;
    }

    return { id_number: cleanId };
  }

  /**
   * Test Live Connectivity & Authentication against LumiID API (/v1/wallet/balance/).
   */
  async testConnection(
    config: PaymentProviderConfig
  ): Promise<{ ok: boolean; message: string; responseTimeMs: number; balance?: number }> {
    const startTime = Date.now();
    const base = this.rootBaseUrl(config);
    const balanceUrl = `${base}/v1/wallet/balance/`;
    const safeKey = this.getResolvedKey(config);
    const rawSecret = String(config?.secretKey || config?.apiKey || "").trim();
    const isMasked =
      !safeKey &&
      Boolean(rawSecret) &&
      (rawSecret.includes("•") || rawSecret.includes("***") || rawSecret.includes("...."));

    try {
      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), 8000);

      const res = await fetch(balanceUrl, {
        method: "GET",
        headers: this.headers(config),
        signal: controller.signal,
      });
      clearTimeout(timeoutId);
      const elapsed = Date.now() - startTime;
      const json: any = await res.json().catch(() => null);

      if (res.ok) {
        const rawBalance = json?.data?.balance ?? json?.balance ?? json?.data?.wallet_balance ?? json?.credits;
        const balanceNum =
          rawBalance !== undefined && rawBalance !== null && !Number.isNaN(Number(rawBalance))
            ? Number(rawBalance)
            : undefined;
        const clientName = json?.client?.name ? ` | Account: ${json.client.name}` : "";
        const balStr = balanceNum !== undefined ? ` (Wallet Balance: ${formatNaira(balanceNum)}${clientName})` : clientName;
        return {
          ok: true,
          message: `LumiID Portal Connected & Authenticated Successfully${balStr}`,
          responseTimeMs: elapsed,
          balance: balanceNum,
        };
      }

      if (res.status === 401 || res.status === 403) {
        if (!safeKey) {
          return {
            ok: false,
            message: isMasked
              ? `LumiID API reachable at ${balanceUrl} (${elapsed}ms), but stored key is masked and LUMIID_API_KEY env var is missing.`
              : `LumiID API reachable at ${balanceUrl} (${elapsed}ms), but LUMIID_API_KEY is not configured. Add your LumiID Secret Key to activate live calls.`,
            responseTimeMs: elapsed,
          };
        }
        const authErr = this.extractErrorMessage(json, res.status);
        return {
          ok: false,
          message: `LumiID Authentication Rejected (HTTP ${res.status}): ${this.sanitizeError(authErr)}`,
          responseTimeMs: elapsed,
        };
      }

      const errMsg = this.extractErrorMessage(json, res.status);
      return {
        ok: false,
        message: `LumiID returned HTTP ${res.status}: ${this.sanitizeError(errMsg)}`,
        responseTimeMs: elapsed,
      };
    } catch (err: any) {
      return {
        ok: false,
        message:
          err?.name === "AbortError"
            ? "LumiID connection test timed out after 8000ms."
            : `LumiID unreachable at ${balanceUrl}: ${this.sanitizeError(err?.message || "Network error")}`,
        responseTimeMs: Date.now() - startTime,
      };
    }
  }

  /**
   * Main Identity / KYB / Banking / Biometric / Compliance Execution Engine for LumiID.
   */
  async verifyIdentity(
    serviceType: string,
    targetId: string,
    extraData: Record<string, any> = {},
    config: PaymentProviderConfig = {} as PaymentProviderConfig
  ): Promise<LumiIDVerificationResult> {
    const startTime = Date.now();
    const reference = `LMD-${Date.now()}-${Math.floor(1000 + Math.random() * 9000)}`;

    const endpointSpec = this.resolveEndpoints(serviceType, extraData);
    if (!endpointSpec.supported) {
      return {
        success: false,
        providerReference: reference,
        error: endpointSpec.unsupportedReason || `Service "${serviceType}" is not offered by LumiID.`,
        responseTimeMs: 0,
        statusCode: 501,
      };
    }

    const key = this.getResolvedKey(config);
    if (!key) {
      return {
        success: false,
        providerReference: reference,
        error: "LumiID API Key is not configured. Set LUMIID_API_KEY in server environment or enter your Secret Key in Admin Providers.",
        responseTimeMs: 0,
        statusCode: 401,
      };
    }

    const payload = this.buildPayload(serviceType, targetId, extraData, reference);

    // For Face Match with ID+Selfie (no pre-fetched reference_image), first fetch NIN/BVN photo automatically if NIN/BVN provided
    const sUpper = String(serviceType || "").toUpperCase();
    if (
      sUpper.includes("FACE") &&
      !sUpper.includes("LIVENESS") &&
      !payload.reference_image &&
      (extraData.nin || extraData.bvn || (/^\d{11}$/.test(String(targetId || "").trim()) && extraData.idType))
    ) {
      const idType = extraData.bvn || String(extraData.idType || "").toUpperCase() === "BVN" ? "BVN" : "NIN";
      const lookupId = String(extraData.nin || extraData.bvn || targetId).trim();
      const idLookupRes = await this.verifyIdentity(idType, lookupId, {}, config);
      if (!idLookupRes.success || !idLookupRes.data?.photoUrl) {
        return {
          success: false,
          providerReference: reference,
          error: idLookupRes.error || `Unable to retrieve reference portrait from ${idType} for Face Match.`,
          responseTimeMs: Date.now() - startTime,
          statusCode: idLookupRes.statusCode || 422,
        };
      }
      payload.reference_image = idLookupRes.data.photoUrl;
    }

    const base = this.rootBaseUrl(config);
    const candidateEndpoints = [endpointSpec.primary, ...endpointSpec.fallbacks].filter(Boolean);
    const custRef = String(extraData.customerReference || extraData.customer_reference || "").trim();

    let lastError = "";
    let lastStatusCode = 500;
    let lastRawResponse: any = null;

    for (const endpointPath of candidateEndpoints) {
      const cleanPath = endpointPath.startsWith("/") ? endpointPath : `/${endpointPath}`;
      const urlObj = new URL(`${base}${cleanPath}`);
      if (custRef) {
        urlObj.searchParams.set("customer_reference", custRef);
      }
      const fullUrl = urlObj.toString();

      try {
        const controller = new AbortController();
        const timeoutId = setTimeout(() => controller.abort(), 15000);

        const res = await fetch(fullUrl, {
          method: "POST",
          headers: this.headers(config),
          body: JSON.stringify(payload),
          signal: controller.signal,
        });
        clearTimeout(timeoutId);

        const elapsed = Date.now() - startTime;
        lastStatusCode = res.status;
        const json: any = await res.json().catch(() => null);
        lastRawResponse = json;

        const codeStr = String(json?.code || "").toUpperCase();
        const msgStr = String(json?.message || json?.detail || "").toLowerCase();

        // 1. Insufficient funds / subscription / unapproved account (do not retry fallback)
        const isInsufficientCredit = Boolean(
          res.status === 402 ||
            codeStr === "INSUFFICIENT_FUNDS" ||
            codeStr === "INSUFFICIENT_CREDITS" ||
            msgStr.includes("insufficient funds") ||
            msgStr.includes("insufficient credits") ||
            msgStr.includes("fund your wallet") ||
            msgStr.includes("top up")
        );

        if (isInsufficientCredit) {
          return {
            success: false,
            providerReference: json?.meta?.request_id || json?.reference || reference,
            error:
              json?.message ||
              "LumiID Provider error: Insufficient LumiID wallet funds. Please top up your LumiID wallet at lumiid.com.",
            rawResponse: json,
            responseTimeMs: elapsed,
            statusCode: 402,
          };
        }

        if (res.status === 401 || res.status === 403 || codeStr === "INVALID_API_KEY" || codeStr === "UNAPPROVED_ORGANIZATION" || codeStr === "SUBSCRIPTION_REQUIRED") {
          const authMsg = this.extractErrorMessage(json, res.status);
          return {
            success: false,
            providerReference: json?.meta?.request_id || reference,
            error: `LumiID ${codeStr || "Authorization Error"}: ${this.sanitizeError(authMsg)}`,
            rawResponse: json,
            responseTimeMs: elapsed,
            statusCode: res.status,
          };
        }

        // 2. Identity / Entity record-level not found (200 with verified:false or data:null, or 404 JSON code)
        const isRecordNotFound = Boolean(
          json &&
            (codeStr === "BVN_NOT_FOUND" ||
              codeStr === "NIN_NOT_FOUND" ||
              codeStr === "CAC_NOT_FOUND" ||
              codeStr === "TIN_NOT_FOUND" ||
              codeStr === "ACCOUNT_NOT_FOUND" ||
              codeStr === "RECORD_NOT_FOUND" ||
              codeStr === "NOT_FOUND" ||
              codeStr === "NIN_SUSPENDED" ||
              codeStr === "NIN_VERIFICATION_FAILED" ||
              (json.summary && json.summary.verified === false) ||
              (json.success === true && json.data === null))
        );

        if (isRecordNotFound) {
          const providerRef = json.meta?.request_id || json.reference || json.data?.reference || reference;
          return {
            success: false,
            providerReference: providerRef,
            error:
              this.sanitizeError(json.message || "") ||
              `Identity record not found on LumiID (${codeStr || "NOT_FOUND"}). Please verify the provided ${serviceType} input.`,
            rawResponse: json,
            responseTimeMs: elapsed,
            statusCode: res.status === 200 ? 404 : res.status,
          };
        }

        // 3. Only try fallback endpoint if this route 404'd without JSON domain code or hit 5xx
        if ((res.status === 404 && !json?.code) || res.status >= 500) {
          lastError = json ? this.extractErrorMessage(json, res.status) : `Endpoint ${cleanPath} returned HTTP ${res.status}`;
          continue;
        }

        // 4. Success envelope
        const isSuccessStatus =
          res.ok &&
          json &&
          json.summary?.verified !== false &&
          (json.success === true ||
            json.status === true ||
            json.status === "success" ||
            json.code === "00" ||
            json.code === 200 ||
            (json.data && typeof json.data === "object" && !json.error));

        if (isSuccessStatus) {
          const standardizedData = this.mapToStandardFields(json, serviceType);
          const providerRef =
            json.meta?.request_id ||
            json.data?.screening_id ||
            json.data?.id ||
            json.reference ||
            reference;

          const hasValidRecord = Boolean(
            standardizedData.fullName ||
              standardizedData.firstName ||
              standardizedData.lastName ||
              standardizedData.nin ||
              standardizedData.bvn ||
              standardizedData.rcNumber ||
              standardizedData.companyName ||
              standardizedData.tin ||
              standardizedData.accountNumber ||
              standardizedData.accountName ||
              standardizedData.decision !== undefined ||
              standardizedData.similarityScore !== undefined ||
              standardizedData.livenessCheck !== undefined ||
              standardizedData.faceDetected !== undefined ||
              standardizedData.screeningId ||
              standardizedData.overallRisk
          );

          if (!hasValidRecord) {
            return {
              success: false,
              providerReference: providerRef,
              error: json?.message || "LumiID returned an empty payload for this query.",
              rawResponse: json,
              responseTimeMs: elapsed,
              statusCode: res.status,
            };
          }

          return {
            success: true,
            providerReference: providerRef,
            transactionId: reference,
            data: standardizedData,
            rawResponse: json,
            responseTimeMs: elapsed,
            statusCode: res.status,
          };
        }

        // 5. Explicit 400 validation or business rejection (do not retry fallback with same bad input)
        const backendMessage = this.extractErrorMessage(json, res.status);
        return {
          success: false,
          providerReference: json?.meta?.request_id || reference,
          error: this.sanitizeError(backendMessage),
          rawResponse: json,
          responseTimeMs: elapsed,
          statusCode: res.status,
        };
      } catch (err: any) {
        if (err?.name === "AbortError") {
          lastError = "LumiID request timed out after 15000ms.";
          lastStatusCode = 504;
        } else {
          lastError = this.sanitizeError(err?.message || "LumiID network error.");
        }
      }
    }

    const userFriendlyError =
      lastStatusCode >= 500 && (!lastError || lastError.includes("returned HTTP 500"))
        ? `LumiID Gateway Error: Upstream service returned HTTP ${lastStatusCode} for ${serviceType.replace(/_/g, " ")}.`
        : lastError || "Failed to complete verification via LumiID Portal.";

    return {
      success: false,
      providerReference: reference,
      error: userFriendlyError,
      rawResponse: lastRawResponse,
      responseTimeMs: Date.now() - startTime,
      statusCode: lastStatusCode,
    };
  }

  /**
   * Download official NIMC NIN Slip PDF from LumiID (/v1/ng/nin/slip/download).
   * Note: LumiID requires that the NIN has been verified first (otherwise returns 404 NIN_NOT_VERIFIED).
   */
  async downloadNinSlip(
    nin: string,
    slipType: "regular" | "improved" | "premium" = "regular",
    config: PaymentProviderConfig = {} as PaymentProviderConfig
  ): Promise<LumiIDSlipDownloadResult> {
    const startTime = Date.now();
    const cleanNin = String(nin || "").replace(/\D/g, "").trim();
    if (!/^\d{11}$/.test(cleanNin)) {
      return {
        success: false,
        error: "NIN must be exactly 11 digits.",
        statusCode: 400,
        responseTimeMs: 0,
      };
    }

    const key = this.getResolvedKey(config);
    if (!key) {
      return {
        success: false,
        error: "LumiID API Key is not configured.",
        statusCode: 401,
        responseTimeMs: 0,
      };
    }

    const normalizedSlip =
      slipType === "improved" || slipType === "premium" ? slipType : "regular";
    const url = `${this.rootBaseUrl(config)}/v1/ng/nin/slip/download`;

    try {
      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), 20000);

      const res = await fetch(url, {
        method: "POST",
        headers: this.headers(config, "application/pdf"),
        body: JSON.stringify({
          nin: cleanNin,
          slip_type: normalizedSlip,
        }),
        signal: controller.signal,
      });
      clearTimeout(timeoutId);

      const elapsed = Date.now() - startTime;
      const contentType = (res.headers.get("content-type") || "").toLowerCase();

      if (res.ok && (contentType.includes("application/pdf") || !contentType.includes("json"))) {
        const ab = await res.arrayBuffer();
        return {
          success: true,
          pdfBuffer: Buffer.from(ab),
          contentType: contentType || "application/pdf",
          filename: `nin-slip-${normalizedSlip}-${cleanNin}.pdf`,
          statusCode: res.status,
          responseTimeMs: elapsed,
        };
      }

      const json: any = await res.json().catch(() => null);
      return {
        success: false,
        error: this.sanitizeError(this.extractErrorMessage(json, res.status)),
        statusCode: res.status,
        responseTimeMs: elapsed,
      };
    } catch (err: any) {
      return {
        success: false,
        error:
          err?.name === "AbortError"
            ? "LumiID NIN slip download timed out."
            : this.sanitizeError(err?.message || "LumiID slip download error"),
        statusCode: 500,
        responseTimeMs: Date.now() - startTime,
      };
    }
  }

  /**
   * Retrieve current LumiID wallet credits / balance via GET /v1/wallet/balance/.
   */
  async getBalance(
    config: PaymentProviderConfig = {} as PaymentProviderConfig
  ): Promise<{ success: boolean; balance?: number; currency?: string; clientName?: string; rawResponse?: any; error?: string }> {
    const key = this.getResolvedKey(config);
    if (!key) {
      return { success: false, error: "LumiID API Key is not configured." };
    }

    try {
      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), 8000);
      const res = await fetch(`${this.rootBaseUrl(config)}/v1/wallet/balance/`, {
        method: "GET",
        headers: this.headers(config),
        signal: controller.signal,
      });
      clearTimeout(timeoutId);

      const json: any = await res.json().catch(() => ({}));
      if (res.ok) {
        const bal = json?.data?.balance ?? json?.balance ?? json?.data?.wallet_balance ?? json?.credits;
        return {
          success: true,
          balance: typeof bal === "number" ? bal : parseFloat(String(bal ?? "0")) || 0,
          currency: json?.data?.currency || json?.currency || "NGN",
          clientName: json?.client?.name || undefined,
          rawResponse: json,
        };
      }
      return { success: false, error: this.sanitizeError(this.extractErrorMessage(json, res.status)), rawResponse: json };
    } catch (err: any) {
      return { success: false, error: this.sanitizeError(err?.message || "Balance lookup failed") };
    }
  }

  /**
   * Compatibility alias expected by /api/admin/providers/:providerId/balance
   */
  async queryBalance(
    config: PaymentProviderConfig = {} as PaymentProviderConfig
  ): Promise<{ success: boolean; balance?: number; currency?: string; clientName?: string; rawResponse?: any; error?: string }> {
    return this.getBalance(config);
  }

  /**
   * Bank Account Resolution (NUBAN) via POST /v1/ng/nuban/.
   */
  async resolveAccount(
    accountNumber: string,
    bankCode: string,
    config: PaymentProviderConfig = {} as PaymentProviderConfig
  ): Promise<{
    success: boolean;
    accountName?: string;
    accountNumber?: string;
    bankCode?: string;
    bankName?: string;
    error?: string;
  }> {
    const key = this.getResolvedKey(config);
    if (!key) {
      return { success: false, error: "LumiID API Key is not configured." };
    }

    try {
      const res = await fetch(`${this.rootBaseUrl(config)}/v1/ng/nuban/`, {
        method: "POST",
        headers: this.headers(config),
        body: JSON.stringify({
          account_number: String(accountNumber || "").trim(),
          bank_code: String(bankCode || "").trim(),
        }),
      });
      const json: any = await res.json().catch(() => ({}));
      if (res.ok && (json.success === true || json.status === true || json.status === "success" || json.data?.account_name)) {
        const d = json.data || json;
        return {
          success: true,
          accountName: d.account_name || d.accountName || d.name || "",
          accountNumber: d.account_number || d.accountNumber || accountNumber,
          bankCode: d.bank_code || d.bankCode || bankCode,
          bankName: d.bank_name || d.bankName || "",
        };
      }
      return {
        success: false,
        error: this.sanitizeError(this.extractErrorMessage(json, res.status)),
      };
    } catch (err: any) {
      return { success: false, error: this.sanitizeError(err?.message || "LumiID account resolution error") };
    }
  }

  /**
   * Webhook Signature Verification
   */
  verifyWebhookSignature(headers: Record<string, any>, rawBody: string, config: PaymentProviderConfig): boolean {
    const signature =
      headers["x-lumiid-signature"] ||
      headers["x-signature"] ||
      headers["signature"] ||
      headers["x-lumi-signature"];

    const secret = config.webhookSecret || config.secretKey || "";
    if (!signature || !secret) return true;

    try {
      const hmac = crypto.createHmac("sha256", secret.trim());
      const expected = hmac.update(rawBody).digest("hex");
      return crypto.timingSafeEqual(Buffer.from(signature), Buffer.from(expected));
    } catch {
      return false;
    }
  }
}
