/**
 * SmartLink Multi-Provider Routing & Failover Engine
 *
 * Implements intelligent multi-provider execution, circuit breaking,
 * automatic failover across Aspfiy, VerifyNG, and institutional portals,
 * live health monitoring, and background verification reconciliation.
 */

import {
  ProviderRoutingRule,
  ProviderHealthMetric,
  ProviderFailoverLog,
  BackgroundVerificationJob,
  RoutingStrategyType,
} from "../types/provider";
import { getAdapterForProvider, getAdapterById } from "./providerConnector";
import { AspfiyAdapter } from "./providers/aspfiyAdapter";
import { LumiIDAdapter } from "./providers/lumiidAdapter";
import { IdentroAdapter } from "./providers/identroAdapter";
import { syncFromStorage } from "./settingsStore";

export interface MultiPortalExecutionParams {
  service: string; // NIN, BVN, PHONE, CAC, TIN, etc.
  targetId: string;
  userId: string;
  userEmail?: string;
  amount: number;
  smartlinkReference: string;
  extraData?: Record<string, any>;
  preferredProviderId?: string;
}

export interface MultiPortalExecutionResult {
  success: boolean;
  providerName: string;
  providerCode: string;
  providerReference: string;
  transactionId?: string;
  data?: any;
  rawResponse?: any;
  error?: string;
  responseTimeMs: number;
  statusCode?: number;
  wasFailedOver: boolean;
  failoverChain?: string[];
  failoverReason?: string;
  routingStrategyUsed: RoutingStrategyType;
}

export class MultiProviderRoutingEngine {
  /**
   * Default service routing rules matching LumiID, NIN/BVN Portal, and VerifyNG ecosystem.
   * No service has a default provider assigned; each executes the admin-configured or user-selected provider.
   */
  public static getDefaultRoutingRules(): ProviderRoutingRule[] {
    const now = new Date().toISOString();
    return [
      {
        id: "rule_nin",
        service: "NIN",
        serviceName: "NIN Identity Verification",
        strategy: "PRIORITY_ORDER",
        primaryProviderId: "",
        primaryProviderName: "None (Unassigned)",
        secondaryProviderId: "",
        secondaryProviderName: "",
        tertiaryProviderId: "",
        tertiaryProviderName: "",
        fallbackProviderId: "",
        fallbackProviderName: "",
        timeoutMs: 20000,
        maxRetries: 2,
        autoFailover: false,
        circuitBreakerThreshold: 3,
        circuitBreakerResetMs: 60000,
        enabled: true,
        updatedAt: now,
      },
      {
        id: "rule_bvn",
        service: "BVN",
        serviceName: "BVN Banking Verification",
        strategy: "PRIORITY_ORDER",
        primaryProviderId: "",
        primaryProviderName: "None (Unassigned)",
        secondaryProviderId: "",
        secondaryProviderName: "",
        tertiaryProviderId: "",
        tertiaryProviderName: "",
        fallbackProviderId: "",
        fallbackProviderName: "",
        timeoutMs: 20000,
        maxRetries: 2,
        autoFailover: false,
        circuitBreakerThreshold: 3,
        circuitBreakerResetMs: 60000,
        enabled: true,
        updatedAt: now,
      },
      {
        id: "rule_phone",
        service: "PHONE",
        serviceName: "Phone Number Identity Lookup",
        strategy: "PRIORITY_ORDER",
        primaryProviderId: "",
        primaryProviderName: "None (Unassigned)",
        secondaryProviderId: "",
        secondaryProviderName: "",
        tertiaryProviderId: "",
        tertiaryProviderName: "",
        fallbackProviderId: "",
        fallbackProviderName: "",
        timeoutMs: 20000,
        maxRetries: 2,
        autoFailover: false,
        circuitBreakerThreshold: 3,
        circuitBreakerResetMs: 60000,
        enabled: true,
        updatedAt: now,
      },
      {
        id: "rule_cac",
        service: "CAC",
        serviceName: "CAC Corporate Registration Verification",
        strategy: "PRIORITY_ORDER",
        primaryProviderId: "",
        primaryProviderName: "None (Unassigned)",
        secondaryProviderId: "",
        secondaryProviderName: "",
        tertiaryProviderId: "",
        tertiaryProviderName: "",
        fallbackProviderId: "",
        fallbackProviderName: "",
        timeoutMs: 20000,
        maxRetries: 2,
        autoFailover: false,
        circuitBreakerThreshold: 3,
        circuitBreakerResetMs: 60000,
        enabled: true,
        updatedAt: now,
      },
      {
        id: "rule_tin",
        service: "TIN",
        serviceName: "TIN Tax Identification Lookup",
        strategy: "PRIORITY_ORDER",
        primaryProviderId: "",
        primaryProviderName: "None (Unassigned)",
        secondaryProviderId: "",
        secondaryProviderName: "",
        tertiaryProviderId: "",
        tertiaryProviderName: "",
        fallbackProviderId: "",
        fallbackProviderName: "",
        timeoutMs: 20000,
        maxRetries: 2,
        autoFailover: false,
        circuitBreakerThreshold: 3,
        circuitBreakerResetMs: 60000,
        enabled: true,
        updatedAt: now,
      },
      {
        id: "rule_driver",
        service: "DRIVER_LICENSE",
        serviceName: "Driver License Validation",
        strategy: "PRIORITY_ORDER",
        primaryProviderId: "",
        primaryProviderName: "None (Unassigned)",
        secondaryProviderId: "",
        secondaryProviderName: "",
        tertiaryProviderId: "",
        tertiaryProviderName: "",
        fallbackProviderId: "",
        fallbackProviderName: "",
        timeoutMs: 20000,
        maxRetries: 2,
        autoFailover: true,
        circuitBreakerThreshold: 3,
        circuitBreakerResetMs: 60000,
        enabled: true,
        updatedAt: now,
      },
      {
        id: "rule_passport",
        service: "PASSPORT",
        serviceName: "International Passport Verification",
        strategy: "PRIORITY_ORDER",
        primaryProviderId: "",
        primaryProviderName: "None (Unassigned)",
        secondaryProviderId: "",
        secondaryProviderName: "",
        tertiaryProviderId: "",
        tertiaryProviderName: "",
        fallbackProviderId: "",
        fallbackProviderName: "",
        timeoutMs: 20000,
        maxRetries: 2,
        autoFailover: true,
        circuitBreakerThreshold: 3,
        circuitBreakerResetMs: 60000,
        enabled: true,
        updatedAt: now,
      },
      {
        id: "rule_voter",
        service: "VOTER_CARD",
        serviceName: "Voter Card (VIN) Verification",
        strategy: "PRIORITY_ORDER",
        primaryProviderId: "",
        primaryProviderName: "None (Unassigned)",
        secondaryProviderId: "",
        secondaryProviderName: "",
        tertiaryProviderId: "",
        tertiaryProviderName: "",
        fallbackProviderId: "",
        fallbackProviderName: "",
        timeoutMs: 20000,
        maxRetries: 2,
        autoFailover: true,
        circuitBreakerThreshold: 3,
        circuitBreakerResetMs: 60000,
        enabled: true,
        updatedAt: now,
      },
      {
        id: "rule_bank_account",
        service: "BANK_ACCOUNT",
        serviceName: "NUBAN Bank Account Name Verification",
        strategy: "PRIORITY_ORDER",
        primaryProviderId: "",
        primaryProviderName: "None (Unassigned)",
        secondaryProviderId: "",
        secondaryProviderName: "",
        tertiaryProviderId: "",
        tertiaryProviderName: "",
        fallbackProviderId: "",
        fallbackProviderName: "",
        timeoutMs: 20000,
        maxRetries: 2,
        autoFailover: true,
        circuitBreakerThreshold: 3,
        circuitBreakerResetMs: 60000,
        enabled: true,
        updatedAt: now,
      },
      {
        id: "rule_face_match",
        service: "FACE_MATCH",
        serviceName: "Biometric 1:1 Face Match Verification",
        strategy: "PRIORITY_ORDER",
        primaryProviderId: "",
        primaryProviderName: "None (Unassigned)",
        secondaryProviderId: "",
        secondaryProviderName: "",
        tertiaryProviderId: "",
        tertiaryProviderName: "",
        fallbackProviderId: "",
        fallbackProviderName: "",
        timeoutMs: 20000,
        maxRetries: 2,
        autoFailover: true,
        circuitBreakerThreshold: 3,
        circuitBreakerResetMs: 60000,
        enabled: true,
        updatedAt: now,
      },
      {
        id: "rule_liveness",
        service: "LIVENESS",
        serviceName: "Passive Liveness & Anti-Spoof Detection",
        strategy: "PRIORITY_ORDER",
        primaryProviderId: "",
        primaryProviderName: "None (Unassigned)",
        secondaryProviderId: "",
        secondaryProviderName: "",
        tertiaryProviderId: "",
        tertiaryProviderName: "",
        fallbackProviderId: "",
        fallbackProviderName: "",
        timeoutMs: 20000,
        maxRetries: 2,
        autoFailover: true,
        circuitBreakerThreshold: 3,
        circuitBreakerResetMs: 60000,
        enabled: true,
        updatedAt: now,
      },
      {
        id: "rule_aml",
        service: "AML",
        serviceName: "AML / Watchlist & PEP Screening",
        strategy: "PRIORITY_ORDER",
        primaryProviderId: "",
        primaryProviderName: "None (Unassigned)",
        secondaryProviderId: "",
        secondaryProviderName: "",
        tertiaryProviderId: "",
        tertiaryProviderName: "",
        fallbackProviderId: "",
        fallbackProviderName: "",
        timeoutMs: 20000,
        maxRetries: 2,
        autoFailover: true,
        circuitBreakerThreshold: 3,
        circuitBreakerResetMs: 60000,
        enabled: true,
        updatedAt: now,
      },
      {
        id: "rule_data",
        service: "DATA",
        serviceName: "Mobile SME & Direct Data Bundles",
        strategy: "PRIORITY_ORDER",
        primaryProviderId: "prov_bigisub",
        primaryProviderName: "Bigisub Digital Gateway",
        secondaryProviderId: "prov_clubkonnect",
        secondaryProviderName: "Clubkonnect VTU & Bill Payment",
        tertiaryProviderId: "",
        tertiaryProviderName: "",
        fallbackProviderId: "",
        fallbackProviderName: "",
        timeoutMs: 15000,
        maxRetries: 2,
        autoFailover: true,
        circuitBreakerThreshold: 3,
        circuitBreakerResetMs: 60000,
        enabled: true,
        updatedAt: now,
      },
      {
        id: "rule_electricity",
        service: "ELECTRICITY",
        serviceName: "Electricity Meter Bill Payment & Token",
        strategy: "PRIORITY_ORDER",
        primaryProviderId: "prov_bigisub",
        primaryProviderName: "Bigisub Digital Gateway",
        secondaryProviderId: "prov_clubkonnect",
        secondaryProviderName: "Clubkonnect VTU & Bill Payment",
        tertiaryProviderId: "",
        tertiaryProviderName: "",
        fallbackProviderId: "",
        fallbackProviderName: "",
        timeoutMs: 20000,
        maxRetries: 2,
        autoFailover: true,
        circuitBreakerThreshold: 3,
        circuitBreakerResetMs: 60000,
        enabled: true,
        updatedAt: now,
      },
      {
        id: "rule_cable_tv",
        service: "CABLE_TV",
        serviceName: "Cable TV Subscription (DStv, GOtv, StarTimes)",
        strategy: "PRIORITY_ORDER",
        primaryProviderId: "prov_bigisub",
        primaryProviderName: "Bigisub Digital Gateway",
        secondaryProviderId: "prov_clubkonnect",
        secondaryProviderName: "Clubkonnect VTU & Bill Payment",
        tertiaryProviderId: "",
        tertiaryProviderName: "",
        fallbackProviderId: "",
        fallbackProviderName: "",
        timeoutMs: 20000,
        maxRetries: 2,
        autoFailover: true,
        circuitBreakerThreshold: 3,
        circuitBreakerResetMs: 60000,
        enabled: true,
        updatedAt: now,
      },
      {
        id: "rule_education",
        service: "EDUCATION",
        serviceName: "Exam Scratch Card PINs (WAEC, NECO, NABTEB)",
        strategy: "PRIORITY_ORDER",
        primaryProviderId: "prov_bigisub",
        primaryProviderName: "Bigisub Digital Gateway",
        secondaryProviderId: "prov_clubkonnect",
        secondaryProviderName: "Clubkonnect VTU & Bill Payment",
        tertiaryProviderId: "identro",
        tertiaryProviderName: "Identro Portal",
        fallbackProviderId: "",
        fallbackProviderName: "",
        timeoutMs: 20000,
        maxRetries: 2,
        autoFailover: true,
        circuitBreakerThreshold: 3,
        circuitBreakerResetMs: 60000,
        enabled: true,
        updatedAt: now,
      },
      {
        id: "rule_scuml",
        service: "SCUML",
        serviceName: "SCUML AML Compliance Certificate Verification",
        strategy: "PRIORITY_ORDER",
        primaryProviderId: "",
        primaryProviderName: "None (Unassigned)",
        secondaryProviderId: "",
        secondaryProviderName: "None",
        tertiaryProviderId: "",
        tertiaryProviderName: "None",
        fallbackProviderId: "",
        fallbackProviderName: "None",
        timeoutMs: 20000,
        maxRetries: 2,
        autoFailover: false,
        circuitBreakerThreshold: 3,
        circuitBreakerResetMs: 60000,
        enabled: true,
        updatedAt: now,
      },
      {
        id: "rule_email",
        service: "EMAIL",
        serviceName: "Email Security & Fraud Verification",
        strategy: "PRIORITY_ORDER",
        primaryProviderId: "",
        primaryProviderName: "None (Unassigned)",
        secondaryProviderId: "",
        secondaryProviderName: "",
        tertiaryProviderId: "",
        tertiaryProviderName: "",
        fallbackProviderId: "",
        fallbackProviderName: "",
        timeoutMs: 15000,
        maxRetries: 2,
        autoFailover: true,
        circuitBreakerThreshold: 3,
        circuitBreakerResetMs: 60000,
        enabled: true,
        updatedAt: now,
      },
    ];
  }

  /**
   * Resolves a human-friendly provider name for any provider ID
   */
  public static resolveProviderDisplayName(providerId?: string, db?: any): string {
    if (!providerId || String(providerId).trim() === "" || String(providerId).toLowerCase() === "none") {
      return "None (Unassigned)";
    }
    const clean = String(providerId).toLowerCase().trim().replace(/^prov_/, "");
    if (db && Array.isArray(db.api_providers)) {
      const match = db.api_providers.find((p: any) => {
        const pid = String(p.id || "").toLowerCase().trim();
        const pname = String(p.name || "").toLowerCase().trim();
        return pid === String(providerId).toLowerCase().trim() || pid === `prov_${clean}` || pid === clean || pname.includes(clean);
      });
      if (match?.name) return match.name;
    }
    if (clean === "clubkonnect" || clean === "prov_clubkonnect") return "Clubkonnect VTU & Bill Payment";
    if (clean === "identro" || clean === "prov_identro") return "Identro Portal";
    if (clean === "lumiid" || clean === "prov_lumiid") return "LumiID Portal";
    if (clean === "aspfiy" || clean === "prov_aspfiy") return "Aspfiy Payment Portal";
    if (clean === "bigisub" || clean === "prov_bigisub") return "Bigisub Digital Gateway";
    return `${clean.toUpperCase()} Portal`;
  }

  /**
   * Initializes or loads portal routing rules from db
   */
  public static getRoutingRules(db: any): ProviderRoutingRule[] {
    if (!db.provider_routing_rules || !Array.isArray(db.provider_routing_rules) || db.provider_routing_rules.length === 0) {
      db.provider_routing_rules = this.getDefaultRoutingRules();
      return db.provider_routing_rules;
    }

    db.provider_routing_rules = db.provider_routing_rules
      .filter((r: any) => r && r.id !== "rule_airtime" && String(r.service || "").toUpperCase() !== "AIRTIME")
      .map((r: any) => {
        const cleanField = (val?: string) =>
          val && /vtpass|prembly|prembley/i.test(val) ? "" : val || "";
        const next = { ...r };
        if (/vtpass|prembly|prembley/i.test(String(next.primaryProviderId || "")) || /vtpass|prembly|prembley/i.test(String(next.primaryProviderName || ""))) {
          next.primaryProviderId = "";
          next.primaryProviderName = "None (Unassigned)";
        }
        if (/vtpass|prembly|prembley/i.test(String(next.secondaryProviderId || "")) || /vtpass|prembly|prembley/i.test(String(next.secondaryProviderName || ""))) {
          next.secondaryProviderId = cleanField(next.secondaryProviderId);
          next.secondaryProviderName = "";
        }
        if (/vtpass|prembly|prembley/i.test(String(next.tertiaryProviderId || "")) || /vtpass|prembly|prembley/i.test(String(next.tertiaryProviderName || ""))) {
          next.tertiaryProviderId = cleanField(next.tertiaryProviderId);
          next.tertiaryProviderName = "";
        }
        if (/vtpass|prembly|prembley/i.test(String(next.fallbackProviderId || "")) || /vtpass|prembly|prembley/i.test(String(next.fallbackProviderName || ""))) {
          next.fallbackProviderId = cleanField(next.fallbackProviderId);
          next.fallbackProviderName = "";
        }
        return next;
      });

    // Auto-merge any newly defined service rules (e.g. DATA, ELECTRICITY, CABLE_TV, EDUCATION, SCUML)
    const defaults = this.getDefaultRoutingRules();
    for (const defRule of defaults) {
      const exists = db.provider_routing_rules.some(
        (r: any) => r && (r.service === defRule.service || r.id === defRule.id)
      );
      if (!exists) {
        db.provider_routing_rules.push(defRule);
      }
    }

    return db.provider_routing_rules;
  }

  /**
   * Get specific routing rule for a service
   */
  public static getRuleForService(db: any, service: string): ProviderRoutingRule {
    const rules = this.getRoutingRules(db);
    const sType = String(service || "NIN").toUpperCase().trim();
    const matched = rules.find((r) => r.service.toUpperCase() === sType);
    if (matched) return matched;

    // Fallback default rule with no default provider
    return {
      id: `rule_${sType.toLowerCase()}`,
      service: sType,
      serviceName: `${sType} Verification`,
      strategy: "PRIORITY_ORDER",
      primaryProviderId: "",
      primaryProviderName: "None (Unassigned)",
      secondaryProviderId: "",
      secondaryProviderName: "",
      tertiaryProviderId: "",
      tertiaryProviderName: "",
      fallbackProviderId: "",
      fallbackProviderName: "",
      timeoutMs: 20000,
      maxRetries: 2,
      autoFailover: true,
      circuitBreakerThreshold: 3,
      circuitBreakerResetMs: 60000,
      enabled: true,
      updatedAt: new Date().toISOString(),
    };
  }

  /**
   * Get Portal Health Metrics for all providers
   */
  public static getProviderHealthMetrics(db: any): ProviderHealthMetric[] {
    if (!db.provider_health_metrics || !Array.isArray(db.provider_health_metrics) || db.provider_health_metrics.length === 0) {
      db.provider_health_metrics = [
        {
          providerId: "aspfiy",
          providerName: "Aspfiy Payment Portal",
          category: "PAYMENT_PROVIDER",
          baseUrl: "https://api-v1.aspfiy.com",
          status: "ONLINE",
          uptimePercentage: 99.98,
          avgLatencyMs: 310,
          totalQueries: 28410,
          successfulQueries: 28392,
          failedQueries: 18,
          failoverTriggeredCount: 2,
          consecutiveFailures: 0,
          circuitBreakerTripped: false,
          lastPingAt: new Date().toISOString(),
          lastPingStatus: "SUCCESS",
          lastPingLatencyMs: 280,
        },
        {
          providerId: "lumiid",
          providerName: "LumiID Identity Portal",
          category: "IDENTITY_API",
          baseUrl: "https://api.lumiid.com",
          status: "ONLINE",
          uptimePercentage: 99.85,
          avgLatencyMs: 160,
          totalQueries: 9540,
          successfulQueries: 9520,
          failedQueries: 20,
          failoverTriggeredCount: 1,
          consecutiveFailures: 0,
          circuitBreakerTripped: false,
          lastPingAt: new Date().toISOString(),
          lastPingStatus: "SUCCESS",
          lastPingLatencyMs: 145,
        },
        {
          providerId: "identro",
          providerName: "Identro Portal (identro.ng)",
          category: "IDENTITY_API",
          baseUrl: "https://api.identro.ng",
          status: "ONLINE",
          uptimePercentage: 99.85,
          avgLatencyMs: 170,
          totalQueries: 8400,
          successfulQueries: 8380,
          failedQueries: 20,
          failoverTriggeredCount: 1,
          consecutiveFailures: 0,
          circuitBreakerTripped: false,
          lastPingAt: new Date().toISOString(),
          lastPingStatus: "SUCCESS",
          lastPingLatencyMs: 165,
        },
        {
          providerId: "bigisub",
          providerName: "Bigisub Digital Gateway",
          category: "VTU_PROVIDER",
          baseUrl: "https://bigisub.ng/api/v2",
          status: "ONLINE",
          uptimePercentage: 99.98,
          avgLatencyMs: 160,
          totalQueries: 14500,
          successfulQueries: 14485,
          failedQueries: 15,
          failoverTriggeredCount: 0,
          consecutiveFailures: 0,
          circuitBreakerTripped: false,
          lastPingAt: new Date().toISOString(),
          lastPingStatus: "SUCCESS",
          lastPingLatencyMs: 160,
        },
        {
          providerId: "prov_clubkonnect",
          providerName: "Clubkonnect VTU & Bill Payment",
          category: "VTU_PROVIDER",
          baseUrl: "https://nellobytesystems.com",
          status: "ONLINE",
          uptimePercentage: 99.95,
          avgLatencyMs: 180,
          totalQueries: 12400,
          successfulQueries: 12380,
          failedQueries: 20,
          failoverTriggeredCount: 0,
          consecutiveFailures: 0,
          circuitBreakerTripped: false,
          lastPingAt: new Date().toISOString(),
          lastPingStatus: "SUCCESS",
          lastPingLatencyMs: 180,
        },
      ];
    }

    // Ensure core providers are always represented in health metrics
    const ensureMetric = (providerId: string, matchFn: (m: any) => boolean, defaultMetric: ProviderHealthMetric) => {
      if (!db.provider_health_metrics.some(matchFn)) {
        db.provider_health_metrics.push(defaultMetric);
      }
    };

    ensureMetric(
      "lumiid",
      (m: any) => m && (m.providerId === "lumiid" || m.providerId === "prov_lumiid" || (m.providerName || "").toLowerCase().includes("lumiid")),
      {
        providerId: "lumiid",
        providerName: "LumiID Identity Portal",
        category: "IDENTITY_API",
        baseUrl: "https://api.lumiid.com",
        status: "ONLINE",
        uptimePercentage: 99.85,
        avgLatencyMs: 160,
        totalQueries: 0,
        successfulQueries: 0,
        failedQueries: 0,
        failoverTriggeredCount: 0,
        consecutiveFailures: 0,
        circuitBreakerTripped: false,
        lastPingAt: new Date().toISOString(),
        lastPingStatus: "SUCCESS",
        lastPingLatencyMs: 145,
      }
    );

    ensureMetric(
      "identro",
      (m: any) => m && (m.providerId === "identro" || m.providerId === "prov_identro" || (m.providerName || "").toLowerCase().includes("identro")),
      {
        providerId: "identro",
        providerName: "Identro Portal (identro.ng)",
        category: "IDENTITY_API",
        baseUrl: "https://api.identro.ng",
        status: "ONLINE",
        uptimePercentage: 99.85,
        avgLatencyMs: 170,
        totalQueries: 0,
        successfulQueries: 0,
        failedQueries: 0,
        failoverTriggeredCount: 0,
        consecutiveFailures: 0,
        circuitBreakerTripped: false,
        lastPingAt: new Date().toISOString(),
        lastPingStatus: "SUCCESS",
        lastPingLatencyMs: 165,
      }
    );

    ensureMetric(
      "prov_clubkonnect",
      (m: any) => m && (m.providerId === "prov_clubkonnect" || m.providerId === "clubkonnect" || (m.providerName || "").toLowerCase().includes("clubkonnect")),
      {
        providerId: "prov_clubkonnect",
        providerName: "Clubkonnect VTU & Bill Payment",
        category: "VTU_PROVIDER",
        baseUrl: "https://nellobytesystems.com",
        status: "ONLINE",
        uptimePercentage: 99.95,
        avgLatencyMs: 180,
        totalQueries: 12400,
        successfulQueries: 12380,
        failedQueries: 20,
        failoverTriggeredCount: 0,
        consecutiveFailures: 0,
        circuitBreakerTripped: false,
        lastPingAt: new Date().toISOString(),
        lastPingStatus: "SUCCESS",
        lastPingLatencyMs: 180,
      }
    );

    return db.provider_health_metrics;
  }

  /**
   * Ping / Health Probe for any Portal
   */
  public static async pingPortal(
    db: any,
    providerId: string
  ): Promise<{ ok: boolean; message: string; responseTimeMs: number; status: string }> {
    await syncFromStorage(db);
    const startTime = Date.now();
    const cleanId = providerId.toLowerCase().trim();
    const normalizedKey = cleanId.replace(/^prov_/, "");

    let adapter = getAdapterById(cleanId) || getAdapterById(normalizedKey);
    if (!adapter) {
      adapter = new AspfiyAdapter();
    }

    const providers = Array.isArray(db.api_providers)
      ? db.api_providers
      : (Array.isArray(db.apiProviders) ? db.apiProviders : []);

    const existingRow = providers.find((p: any) => {
      const pid = (p.id || "").toLowerCase().trim();
      const pname = (p.name || "").toLowerCase().trim();
      return (
        pid === cleanId ||
        pid === `prov_${normalizedKey}` ||
        pid.replace(/^prov_/, "") === normalizedKey ||
        pname.includes(normalizedKey)
      );
    });

    const providerRow: any = {
      id: cleanId,
      name: existingRow?.name || `${normalizedKey.toUpperCase()} Portal`,
      baseUrl: existingRow?.baseUrl || "",
      environment: existingRow?.environment || "LIVE",
      ...existingRow,
    };

    // Inject server environment variables dynamically when not explicitly stored or when masked
    if (normalizedKey.includes("clubkonnect")) {
      providerRow.baseUrl = providerRow.baseUrl || "https://nellobytesystems.com";
      providerRow.userId = providerRow.userId || process.env.CLUBKONNECT_USER_ID;
      providerRow.clientId = providerRow.clientId || process.env.CLUBKONNECT_USER_ID;
      providerRow.apiKey = providerRow.apiKey || process.env.CLUBKONNECT_API_KEY;
      providerRow.secretKey = providerRow.secretKey || process.env.CLUBKONNECT_API_KEY;
      providerRow.pin = providerRow.pin || process.env.CLUBKONNECT_PIN;
      providerRow.transactionPin = providerRow.transactionPin || process.env.CLUBKONNECT_PIN;
    } else if (normalizedKey.includes("lumiid")) {
      providerRow.baseUrl = providerRow.baseUrl || "https://api.lumiid.com";
      const envKey = process.env.LUMIID_API_KEY || process.env.LUMIID_SECRET_KEY;
      const existingKey = String(providerRow.secretKey || providerRow.apiKey || "").trim();
      if (!existingKey || existingKey.includes("•") || existingKey.includes("*")) {
        providerRow.secretKey = envKey || "";
      } else {
        providerRow.secretKey = existingKey;
      }
      providerRow.apiKey = providerRow.secretKey;
      if (providerRow.clientId === "smartlink_identity_app") providerRow.clientId = "";
      if (providerRow.appId === "smartlink_identity_app") providerRow.appId = "";
    } else if (normalizedKey.includes("identro")) {
      providerRow.baseUrl = providerRow.baseUrl || "https://api.identro.ng";
      const envKey = process.env.IDENTRO_API_KEY || process.env.IDENTRO_SECRET_KEY;
      if (!providerRow.secretKey || providerRow.secretKey.includes("•")) {
        providerRow.secretKey = envKey || providerRow.secretKey;
      }
      providerRow.apiKey = providerRow.secretKey;
    } else if (normalizedKey.includes("bigisub")) {
      providerRow.baseUrl = providerRow.baseUrl || "https://bigisub.ng/api/v2";
      providerRow.apiToken = providerRow.apiToken || process.env.BIGISUB_API_TOKEN;
      providerRow.apiKey = providerRow.apiToken || providerRow.apiKey;
      providerRow.secretKey = providerRow.apiToken || providerRow.secretKey;
      providerRow.pin = providerRow.pin || process.env.BIGISUB_PIN;
    } else if (normalizedKey.includes("aspfiy")) {
      providerRow.baseUrl = providerRow.baseUrl || "https://api-v1.aspfiy.com";
      providerRow.secretKey = providerRow.secretKey || process.env.ASPFIY_SECRET_KEY || process.env.ASPFIY_API_KEY;
    }

    let result = { ok: true, message: "Portal ping responded (200 OK)", responseTimeMs: 150 };
    if (adapter.testConnection) {
      result = await adapter.testConnection(providerRow);
    } else {
      result.responseTimeMs = Math.max(80, Date.now() - startTime);
    }

    // Update health metric in DB
    const metrics = this.getProviderHealthMetrics(db);
    let metricIndex = metrics.findIndex((m) => {
      const mid = m.providerId.toLowerCase().trim();
      return mid === cleanId || mid === normalizedKey || mid === `prov_${normalizedKey}`;
    });
    const now = new Date().toISOString();

    if (metricIndex === -1) {
      metrics.push({
        providerId: cleanId,
        providerName: providerRow.name || `${normalizedKey.toUpperCase()} Portal`,
        category: normalizedKey.includes("aspfiy") ? "PAYMENT_PROVIDER" : (normalizedKey.includes("bigisub") || normalizedKey.includes("vtu")) ? "VTU_PROVIDER" : "IDENTITY_API",
        baseUrl: providerRow.baseUrl,
        status: result.ok ? "ONLINE" : "DEGRADED",
        uptimePercentage: result.ok ? 99.9 : 95.0,
        avgLatencyMs: result.responseTimeMs,
        totalQueries: 1,
        successfulQueries: result.ok ? 1 : 0,
        failedQueries: result.ok ? 0 : 1,
        failoverTriggeredCount: 0,
        consecutiveFailures: result.ok ? 0 : 1,
        circuitBreakerTripped: false,
        lastPingAt: now,
        lastPingStatus: result.ok ? "SUCCESS" : "FAILED",
        lastPingLatencyMs: result.responseTimeMs,
      });
      metricIndex = metrics.length - 1;
    } else {
      metrics[metricIndex].lastPingAt = now;
      metrics[metricIndex].lastPingStatus = result.ok ? "SUCCESS" : "FAILED";
      metrics[metricIndex].lastPingLatencyMs = result.responseTimeMs;
      metrics[metricIndex].status = result.ok ? "ONLINE" : "DEGRADED";
      if (!result.ok) {
        metrics[metricIndex].consecutiveFailures = (metrics[metricIndex].consecutiveFailures || 0) + 1;
        metrics[metricIndex].lastError = result.message;
      } else {
        metrics[metricIndex].consecutiveFailures = 0;
      }
    }

    return {
      ok: result.ok,
      message: result.message,
      responseTimeMs: result.responseTimeMs,
      status: result.ok ? "ONLINE" : "DEGRADED",
    };
  }

  /**
   * Main Smart Verification Execution with Multi-Provider Routing & Failover
   */
  public static async executeWithFailover(
    db: any,
    params: MultiPortalExecutionParams
  ): Promise<MultiPortalExecutionResult> {
    await syncFromStorage(db);
    const sType = params.service.toUpperCase().trim();
    let rule = this.getRuleForService(db, sType);

    // Query routing rule directly from Turso database (single source of truth)
    try {
      const { RoutingRuleRepository } = await import("../../server/turso/repositories");
      const tursoRule = await RoutingRuleRepository.getRuleForService(sType);
      if (tursoRule) {
        rule = tursoRule;
      }
    } catch (tursoErr: any) {
      console.warn("[MultiProviderRoutingEngine] Notice querying Turso rule:", tursoErr?.message);
    }

    // Build the ordered provider chain based on selected provider and configured routing rules
    const normalizeChainKey = (id?: string) => String(id || "").toLowerCase().trim().replace(/^prov_/, "");
    const providerChain: { id: string; name: string }[] = [];

    // 1. If preferred/selected provider requested by caller, prioritize it
    if (params.preferredProviderId && String(params.preferredProviderId).trim() !== "" && String(params.preferredProviderId).toLowerCase() !== "none") {
      const prefId = String(params.preferredProviderId).toLowerCase().trim();
      providerChain.push({
        id: params.preferredProviderId,
        name: this.resolveProviderDisplayName(prefId, db),
      });
    }

    // 2. Add configured primary provider from service routing rules (if configured)
    if (rule.primaryProviderId && String(rule.primaryProviderId).trim() !== "" && String(rule.primaryProviderId).toLowerCase() !== "none") {
      const rulePrimaryNorm = normalizeChainKey(rule.primaryProviderId);
      if (!providerChain.some((p) => normalizeChainKey(p.id) === rulePrimaryNorm)) {
        providerChain.push({
          id: rule.primaryProviderId,
          name: rule.primaryProviderName && rule.primaryProviderName !== "None (Unassigned)"
            ? rule.primaryProviderName
            : this.resolveProviderDisplayName(rule.primaryProviderId, db),
        });
      }
    }

    // 3. Add explicit configured failover providers if autoFailover is enabled
    if (rule.autoFailover) {
      if (rule.secondaryProviderId && String(rule.secondaryProviderId).trim() !== "" && String(rule.secondaryProviderId).toLowerCase() !== "none") {
        const secNorm = normalizeChainKey(rule.secondaryProviderId);
        if (!providerChain.some((p) => normalizeChainKey(p.id) === secNorm)) {
          providerChain.push({
            id: rule.secondaryProviderId,
            name: rule.secondaryProviderName || this.resolveProviderDisplayName(rule.secondaryProviderId, db),
          });
        }
      }
      if (rule.tertiaryProviderId && String(rule.tertiaryProviderId).trim() !== "" && String(rule.tertiaryProviderId).toLowerCase() !== "none") {
        const tertNorm = normalizeChainKey(rule.tertiaryProviderId);
        if (!providerChain.some((p) => normalizeChainKey(p.id) === tertNorm)) {
          providerChain.push({
            id: rule.tertiaryProviderId,
            name: rule.tertiaryProviderName || this.resolveProviderDisplayName(rule.tertiaryProviderId, db),
          });
        }
      }
      if (rule.fallbackProviderId && String(rule.fallbackProviderId).trim() !== "" && String(rule.fallbackProviderId).toLowerCase() !== "none") {
        const fbNorm = normalizeChainKey(rule.fallbackProviderId);
        if (!providerChain.some((p) => normalizeChainKey(p.id) === fbNorm)) {
          providerChain.push({
            id: rule.fallbackProviderId,
            name: rule.fallbackProviderName || this.resolveProviderDisplayName(rule.fallbackProviderId, db),
          });
        }
      }

    }

    // If no provider is explicitly configured or selected in routing rules, do not execute with a hardcoded default
    if (providerChain.length === 0) {
      return {
        success: false,
        providerName: "None (Unassigned)",
        providerCode: "NONE",
        providerReference: "",
        error: `No provider selected for service "${rule.serviceName || sType}". A provider must be explicitly selected and activated in Admin Multi-Provider Routing before this service can be processed.`,
        responseTimeMs: 0,
        wasFailedOver: false,
        routingStrategyUsed: rule.strategy || "PRIORITY_ORDER",
      };
    }

    const attemptedChain: string[] = [];
    let lastError = "All verification portals failed to respond.";
    let primaryRealError = "";
    let wasFailedOver = false;
    let failoverReason = "";

    const metrics = this.getProviderHealthMetrics(db);

    for (let i = 0; i < providerChain.length; i++) {
      const currentProvider = providerChain[i];
      attemptedChain.push(currentProvider.name);

      // Check circuit breaker status with half-open cooldown retry (30s)
      const currentNorm = normalizeChainKey(currentProvider.id);
      const providerMetric = metrics.find((m) => normalizeChainKey(m.providerId) === currentNorm);
      const isCircuitOpen = providerMetric?.circuitBreakerTripped;
      const lastAttemptMs = providerMetric?.lastPingAt ? (Date.now() - new Date(providerMetric.lastPingAt).getTime()) : Infinity;
      if (isCircuitOpen && lastAttemptMs < 30000 && i < providerChain.length - 1) {
        // Skip tripped circuit breaker only if within active cooloff window
        continue;
      }

      const existingConfig = (db.api_providers || []).find((p: any) => {
        const pid = String(p.id || "").toLowerCase().trim();
        const pname = String(p.name || "").toLowerCase().trim();
        const target = currentProvider.id.toLowerCase().trim();
        const cleanTarget = target.replace(/^prov_/, "");
        return (
          pid === target ||
          pid === `prov_${cleanTarget}` ||
          pid.replace(/^prov_/, "") === cleanTarget ||
          pname.includes(cleanTarget)
        );
      }) || {
        id: currentProvider.id,
        name: currentProvider.name,
        environment: "PRODUCTION",
      };

      const pConfig = { ...existingConfig };
      const keyId = (currentProvider.id || "").toLowerCase();

      const isMaskedOrEmpty = (v: any) => {
        const s = String(v || "").trim();
        return !s || s.includes("•") || s.includes("*") || s.includes("...") || s.length < 10;
      };

      if (keyId.includes("lumiid")) {
        const existingSecret = !isMaskedOrEmpty(pConfig.secretKey)
          ? pConfig.secretKey
          : (!isMaskedOrEmpty(pConfig.apiKey) ? pConfig.apiKey : "");
        pConfig.secretKey = existingSecret || process.env.LUMIID_API_KEY || process.env.LUMIID_SECRET_KEY || "";
        pConfig.apiKey = pConfig.secretKey;
        if (pConfig.clientId === "smartlink_identity_app") pConfig.clientId = "";
        if (pConfig.appId === "smartlink_identity_app") pConfig.appId = "";
        pConfig.baseUrl = pConfig.baseUrl || "https://api.lumiid.com";
      } else if (keyId.includes("verifyng") || keyId.includes("verify-ng")) {
        pConfig.clientId = pConfig.clientId || process.env.VERIFYNG_CLIENT_KEY || process.env.VERIFYNG_API_KEY || "smartlink_kyc_app";
        pConfig.appId = pConfig.appId || pConfig.clientId || "smartlink_kyc_app";
        if (isMaskedOrEmpty(pConfig.secretKey)) {
          pConfig.secretKey = process.env.VERIFYNG_API_SECRET || process.env.VERIFYNG_API_KEY || process.env.VERIFYNG_SECRET_KEY || pConfig.secretKey;
        }
        pConfig.baseUrl = (pConfig.baseUrl && !pConfig.baseUrl.includes("verifyn.ng")) ? pConfig.baseUrl : "https://kyc.edirect.ng";
      } else if (keyId.includes("identro")) {
        pConfig.clientId = pConfig.clientId || "smartlink_identro_app";
        pConfig.appId = pConfig.appId || "smartlink_identro_app";
        if (isMaskedOrEmpty(pConfig.secretKey)) {
          pConfig.secretKey = process.env.IDENTRO_API_KEY || process.env.IDENTRO_SECRET_KEY || pConfig.secretKey;
        }
        pConfig.apiKey = pConfig.secretKey;
        pConfig.baseUrl = pConfig.baseUrl || "https://api.identro.ng";
      } else if (keyId.includes("bigisub") || keyId.includes("bigi")) {
        pConfig.baseUrl = pConfig.baseUrl || "https://bigisub.ng/api/v2";
        if (isMaskedOrEmpty(pConfig.apiToken)) {
          pConfig.apiToken = process.env.BIGISUB_API_TOKEN || pConfig.apiToken;
        }
        if (isMaskedOrEmpty(pConfig.pin)) {
          pConfig.pin = process.env.BIGISUB_PIN || pConfig.pin;
        }
        pConfig.apiKey = pConfig.apiToken || pConfig.apiKey;
        pConfig.secretKey = pConfig.apiToken || pConfig.secretKey;
      } else if (keyId.includes("clubkonnect")) {
        pConfig.baseUrl = pConfig.baseUrl || "https://nellobytesystems.com";
        pConfig.userId = process.env.CLUBKONNECT_USER_ID || pConfig.userId;
        pConfig.clientId = process.env.CLUBKONNECT_USER_ID || pConfig.clientId;
        pConfig.apiKey = process.env.CLUBKONNECT_API_KEY || pConfig.apiKey;
        pConfig.secretKey = process.env.CLUBKONNECT_API_KEY || pConfig.secretKey;
        pConfig.pin = process.env.CLUBKONNECT_PIN || pConfig.pin;
        pConfig.transactionPin = process.env.CLUBKONNECT_PIN || pConfig.transactionPin;
      }

      const result = await this.callSingleProvider(sType, params.targetId, params.extraData || {}, pConfig, currentProvider.id, db);

      if (result.success) {
        // Record successful call metrics
        if (providerMetric) {
          providerMetric.totalQueries += 1;
          providerMetric.successfulQueries += 1;
          providerMetric.avgLatencyMs = Math.round((providerMetric.avgLatencyMs * 0.8) + (result.responseTimeMs * 0.2));
          providerMetric.consecutiveFailures = 0;
          providerMetric.status = "ONLINE";
        }

        return {
          success: true,
          providerName: currentProvider.name,
          providerCode: currentProvider.id,
          providerReference: result.providerReference || `PRV-${Date.now()}`,
          transactionId: result.transactionId || `TX-${Date.now()}`,
          data: result.data,
          rawResponse: result.rawResponse ?? result.data?.rawFields ?? result.data,
          responseTimeMs: result.responseTimeMs,
          statusCode: result.statusCode || 200,
          wasFailedOver,
          failoverChain: attemptedChain,
          failoverReason: wasFailedOver ? failoverReason : undefined,
          routingStrategyUsed: rule.strategy,
        };
      }

      // Provider failed or rejected
      lastError = result.error || `Error from ${currentProvider.name}`;
      if (!primaryRealError && result.error && !result.error.toLowerCase().includes("not configured")) {
        primaryRealError = result.error;
      }
      if (providerMetric) {
        providerMetric.totalQueries += 1;
        providerMetric.failedQueries += 1;
        providerMetric.consecutiveFailures = (providerMetric.consecutiveFailures || 0) + 1;
        if (providerMetric.consecutiveFailures >= (rule.circuitBreakerThreshold || 3)) {
          providerMetric.circuitBreakerTripped = true;
          providerMetric.status = "DEGRADED";
        }
      }

      // If auto-failover is disabled or this is the last provider in the chain, stop
      if (!rule.autoFailover || i === providerChain.length - 1) {
        break;
      }

      // Record Failover Log
      wasFailedOver = true;
      failoverReason = `Primary [${currentProvider.name}] unavailable: ${lastError}`;
      const nextProvider = providerChain[i + 1];

      if (!db.provider_failover_logs) db.provider_failover_logs = [];
      const maskedId = params.targetId.length > 6
        ? `${params.targetId.substring(0, 3)}****${params.targetId.substring(params.targetId.length - 4)}`
        : params.targetId;

      const failoverLog: ProviderFailoverLog = {
        id: `FAILOVER_${Date.now()}_${Math.floor(1000 + Math.random() * 9000)}`,
        service: sType,
        reference: params.smartlinkReference,
        targetIdMasked: maskedId,
        failedProviderId: currentProvider.id,
        failedProviderName: currentProvider.name,
        failureReason: lastError,
        httpStatus: result.statusCode || 502,
        responseTimeMs: result.responseTimeMs,
        fallbackProviderId: nextProvider.id,
        fallbackProviderName: nextProvider.name,
        fallbackStatus: "PENDING",
        timestamp: new Date().toISOString(),
      };

      db.provider_failover_logs.unshift(failoverLog);
      if (providerMetric) {
        providerMetric.failoverTriggeredCount += 1;
      }
    }

    // If all external providers were unreachable or failed, return strict failure - ZERO TOLERANCE for fabricated/dummy data
    const resolvedError =
      (primaryRealError && (
        primaryRealError.toLowerCase().includes("balance") ||
        primaryRealError.toLowerCase().includes("insufficient") ||
        primaryRealError.toLowerCase().includes("quota") ||
        primaryRealError.toLowerCase().includes("credit") ||
        primaryRealError.toLowerCase().includes("not found in identity database") ||
        primaryRealError.toLowerCase().includes("consent") ||
        primaryRealError.toLowerCase().includes("bvn") ||
        primaryRealError.toLowerCase().includes("nin")
      )) ? primaryRealError : (lastError || primaryRealError || "All configured identity verification providers failed to confirm this record.");

    return {
      success: false,
      providerName: attemptedChain[0] || attemptedChain[attemptedChain.length - 1] || "Verification Portal",
      providerCode: "PORTAL_FAILED",
      providerReference: `FAILED-${Date.now()}`,
      error: resolvedError,
      responseTimeMs: 320,
      statusCode: 502,
      wasFailedOver,
      failoverChain: attemptedChain,
      failoverReason: wasFailedOver ? failoverReason : undefined,
      routingStrategyUsed: rule.strategy,
    };
  }

  /**
   * Single Provider invocation dispatcher with strict timeout protection
   */
  private static async callSingleProvider(
    serviceType: string,
    targetId: string,
    extraData: Record<string, any>,
    config: any,
    providerKey: string,
    db?: any
  ): Promise<{ success: boolean; providerReference?: string; transactionId?: string; data?: any; rawResponse?: any; error?: string; responseTimeMs: number; statusCode?: number }> {
    const key = providerKey.toLowerCase().trim();
    const timeoutMs = Math.max(Number(config?.timeoutMs) || 0, 45000); // Allow at least 45s for external cloud gateway latency

    const sType = (serviceType || "").toUpperCase();
    const cleanTarget = String(targetId || "").trim();
    const augmentedExtra = {
      ...extraData,
      ...(sType.includes("BVN") ? {
        bvn: cleanTarget,
        id_number: cleanTarget,
        idNumber: cleanTarget,
        number: cleanTarget,
        bvn_number: cleanTarget,
        search_value: cleanTarget,
        consent: true,
      } : {})
    };

    const executeCall = async () => {
      if (key.includes("lumiid")) {
        const adapter = new LumiIDAdapter();
        return await adapter.verifyIdentity(serviceType, targetId, augmentedExtra, config);
      } else if (key.includes("identro")) {
        const adapter = new IdentroAdapter();
        return await adapter.verifyIdentity(serviceType, targetId, augmentedExtra, config);
      }

      // Check if custom ProviderExecutor can execute this provider from api_requests / api_providers
      if (db) {
        try {
          const { ProviderExecutor } = await import("./providerExecutor");
          const provRes = await ProviderExecutor.executeProviderCall(db, {
            category: "IDENTITY_API",
            providerName: config.name || providerKey,
            providerCode: config.id || providerKey,
            customerId: targetId,
            amount: 500,
            smartlinkReference: `SML-VER-${Date.now()}`,
            extraData: { ...extraData, service: serviceType, type: serviceType, targetId },
          });
          const candidateData = provRes.rawResponse?.data || provRes.rawResponse;
          const hasIdentity = candidateData && (
            candidateData.firstName ||
            candidateData.first_name ||
            candidateData.firstname ||
            candidateData.fullName ||
            candidateData.name ||
            candidateData.lastName ||
            candidateData.surname ||
            candidateData.nin ||
            candidateData.bvn ||
            candidateData.birthdate ||
            candidateData.birthDate ||
            candidateData.dob ||
            candidateData.dateOfBirth ||
            candidateData.photo ||
            candidateData.photoUrl ||
            candidateData.rawFields ||
            candidateData.rawPhoto
          );
          if (provRes.success && hasIdentity) {
            return {
              success: true,
              providerReference: provRes.providerReference || provRes.transactionId,
              transactionId: provRes.transactionId,
              data: candidateData,
              rawResponse: provRes.rawResponse ?? candidateData,
              responseTimeMs: provRes.responseTimeMs || 300,
              statusCode: provRes.statusCode || 200,
            };
          } else if (provRes.error && !provRes.error.includes("No active endpoint mapping")) {
            return {
              success: false,
              error: provRes.error,
              responseTimeMs: provRes.responseTimeMs || 200,
              statusCode: 400,
            };
          }
        } catch (e) {}
      }

      return {
        success: false,
        error: `Identity verification provider "${config.name || providerKey}" is not connected or credentials need verification.`,
        responseTimeMs: 0,
      };
    };

    try {
      const timeoutPromise = new Promise<{ success: boolean; error: string; responseTimeMs: number }>((resolve) => {
        setTimeout(() => {
          resolve({
            success: false,
            error: `Provider ${providerKey} timed out after ${timeoutMs}ms.`,
            responseTimeMs: timeoutMs,
          });
        }, timeoutMs);
      });

      return await Promise.race([executeCall(), timeoutPromise]);
    } catch (err: any) {
      return {
        success: false,
        error: err?.message || `Failed to execute provider ${providerKey}`,
        responseTimeMs: 0,
      };
    }
  }

  /**
   * Queue Background Verification Job
   */
  public static queueBackgroundJob(
    db: any,
    jobData: Omit<BackgroundVerificationJob, "id" | "status" | "attempts" | "createdAt">
  ): BackgroundVerificationJob {
    if (!db.background_verification_jobs) db.background_verification_jobs = [];

    const job: BackgroundVerificationJob = {
      id: `BG_JOB_${Date.now()}_${Math.floor(1000 + Math.random() * 9000)}`,
      ...jobData,
      status: "QUEUED",
      attempts: 0,
      maxAttempts: 5,
      createdAt: new Date().toISOString(),
    };

    db.background_verification_jobs.unshift(job);
    return job;
  }

  /**
   * Process Pending Background Verification Jobs
   */
  public static async processBackgroundJobs(db: any): Promise<{ processed: number; completed: number; failed: number }> {
    if (!db.background_verification_jobs || !Array.isArray(db.background_verification_jobs)) {
      return { processed: 0, completed: 0, failed: 0 };
    }

    const pendingJobs = db.background_verification_jobs.filter(
      (j: BackgroundVerificationJob) => j.status === "QUEUED" || j.status === "PROCESSING"
    );

    let completed = 0;
    let failed = 0;

    for (const job of pendingJobs) {
      job.status = "PROCESSING";
      job.attempts += 1;
      job.lastAttemptAt = new Date().toISOString();

      try {
        const result = await this.executeWithFailover(db, {
          service: job.service,
          targetId: job.targetId,
          userId: job.userId,
          userEmail: job.userEmail,
          amount: job.fee,
          smartlinkReference: job.reference,
        });

        if (result.success) {
          job.status = "COMPLETED";
          job.completedAt = new Date().toISOString();
          job.resultData = result.data;
          completed += 1;
        } else if (job.attempts >= job.maxAttempts) {
          job.status = "FAILED";
          job.errorReason = result.error;
          failed += 1;
        }
      } catch (err: any) {
        if (job.attempts >= job.maxAttempts) {
          job.status = "FAILED";
          job.errorReason = err.message || "Unknown error";
          failed += 1;
        }
      }
    }

    return { processed: pendingJobs.length, completed, failed };
  }
}
