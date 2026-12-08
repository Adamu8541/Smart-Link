/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import React, { useState, useMemo, useEffect, useCallback } from "react";
import {
  Code,
  Terminal,
  KeyRound,
  Webhook,
  Copy,
  Check,
  ShieldCheck,
  Server,
  Play,
  RotateCcw,
  Search,
  Download,
  AlertTriangle,
  Lock,
  RefreshCw,
  Menu,
  X,
  CreditCard,
  Building2,
  Tv,
  Wifi,
  ChevronRight,
  Fingerprint,
  BookOpen,
  ArrowRight,
  Eye,
  EyeOff,
  FileText,
  Zap,
} from "lucide-react";
import SEOHead from "../landing/SEOHead";
import { useSiteConfig } from "../../context/SiteConfigContext";
import { DEFAULT_LOGO_URL } from "../../utils/brandLogo";
import { UserProfile } from "../../types";

interface ApiDocsPublicViewProps {
  currentUser?: UserProfile | null;
  onLogin?: () => void;
  onRegister?: () => void;
  onGetStarted?: () => void;
  onNavigateHome: () => void;
  onNavigateToDashboardApiKeys?: () => void;
  onNavigateLegal?: (docId?: string) => void;
}

type EndpointCategory =
  | "Catalog & System"
  | "Wallet & Transactions"
  | "Identity & KYC"
  | "Telecom & VTU"
  | "Utility Bills";

interface EndpointParameter {
  name: string;
  location: "body" | "query" | "path";
  type: string;
  required: boolean;
  description: string;
  example: string;
}

interface ResponseField {
  name: string;
  type: string;
  description: string;
}

interface EndpointDefinition {
  id: string;
  servicePriceId?: string;
  category: EndpointCategory;
  method: "GET" | "POST";
  path: string;
  title: string;
  shortDesc: string;
  description: string;
  requiresAuth: boolean;
  supportsIdempotency?: boolean;
  billableNote?: string;
  parameters: EndpointParameter[];
  responseFields: ResponseField[];
  defaultPayload?: Record<string, any>;
  defaultPathParam?: string;
  defaultQuery?: string;
}

interface LiveServiceEntry {
  id: string;
  name: string;
  endpoint: string;
  plansEndpoint?: string;
  price?: number;
  slipAddonFee?: number;
  premiumSlipAddonFee?: number;
  convenienceFee?: number;
  minimumAmount?: number;
  maximumAmount?: number;
  minimumPlatformMarkup?: number;
  pricingModel?: string;
  active: boolean;
}

interface GatewayStatusEntry {
  service: string;
  label: string;
  status: "OPERATIONAL" | "UNCONFIGURED";
  activeGateways: number;
  observedSuccessRate: string | null;
  observedAvgLatencyMs: number | null;
  sampleSize: number;
}

const PRODUCTION_BASE_URL = "https://smartlinkng.com.ng";

const ENDPOINTS: EndpointDefinition[] = [
  {
    id: "services_list",
    category: "Catalog & System",
    method: "GET",
    path: "/api/v1/services",
    title: "List Active API Endpoints",
    shortDesc: "Fetch supported service endpoints & status",
    description:
      "Public discovery endpoint returning active service endpoints, request paths, and operational availability status.",
    requiresAuth: false,
    parameters: [],
    responseFields: [
      { name: "currency", type: "string", description: "Settlement currency (NGN)" },
      { name: "domain", type: "string", description: "Canonical production host (https://smartlinkng.com.ng)" },
      { name: "services[]", type: "array", description: "Active endpoints and operational status flags" },
    ],
  },
  {
    id: "providers_status",
    category: "Catalog & System",
    method: "GET",
    path: "/api/v1/providers/status",
    title: "Gateway Health Monitor",
    shortDesc: "Inspect active gateway availability",
    description:
      "Public endpoint returning configured gateway readiness and real observed query telemetry across identity, telecom, utility, and virtual account services.",
    requiresAuth: false,
    parameters: [],
    responseFields: [
      { name: "checkedAt", type: "string (ISO-8601)", description: "UTC timestamp of health inspection" },
      { name: "gateways[]", type: "array", description: "Operational status and observed latency metrics per service group" },
    ],
  },
  {
    id: "wallet_balance",
    category: "Wallet & Transactions",
    method: "GET",
    path: "/api/v1/wallet/balance",
    title: "Query Wallet Balance",
    shortDesc: "Read real-time NGN balance & funding accounts",
    description:
      "Returns the authoritative Naira wallet balance and attached virtual bank accounts for the authenticated developer key.",
    requiresAuth: true,
    parameters: [],
    responseFields: [
      { name: "data.availableBalance", type: "number", description: "Spendable NGN wallet balance" },
      { name: "data.heldBalance", type: "number", description: "Amount currently reserved in pending holds" },
      { name: "data.virtualAccounts[]", type: "array", description: "Dedicated bank accounts for instant wallet settlement" },
    ],
  },
  {
    id: "wallet_virtual_account",
    category: "Wallet & Transactions",
    method: "POST",
    path: "/api/v1/wallet/virtual-account",
    title: "Create Virtual Funding Account",
    shortDesc: "Resolve or provision a NUBAN account",
    description:
      "Resolves existing virtual bank account numbers or provisions a dedicated NUBAN account for automated bank-transfer wallet top-up.",
    requiresAuth: true,
    parameters: [],
    defaultPayload: {},
    responseFields: [
      { name: "data.bankName", type: "string", description: "Issuing bank name" },
      { name: "data.accountNumber", type: "string", description: "10-digit NUBAN account number" },
      { name: "data.accountName", type: "string", description: "Account beneficiary title" },
    ],
  },
  {
    id: "transaction_lookup",
    category: "Wallet & Transactions",
    method: "GET",
    path: "/api/v1/transactions/:reference",
    title: "Query Transaction by Reference",
    shortDesc: "Requery final settlement state",
    description:
      "Retrieves status, amount debited, provider reference, and utility token (if applicable) for a transaction belonging to your developer account.",
    requiresAuth: true,
    defaultPathParam: "SL-API-EXAMPLE",
    parameters: [
      {
        name: "reference",
        location: "path",
        type: "string",
        required: true,
        description: "SmartLink transaction reference returned by a POST request",
        example: "SL-API-NIN-1A2B3C4D",
      },
    ],
    responseFields: [
      { name: "data.status", type: "string", description: "SUCCESS, PENDING, FAILED, or REVERSED" },
      { name: "data.amount", type: "number", description: "Transaction amount in NGN" },
      { name: "data.providerReference", type: "string", description: "Upstream reference identifier" },
    ],
  },
  {
    id: "nin_verify",
    servicePriceId: "nin_verify",
    category: "Identity & KYC",
    method: "POST",
    path: "/api/v1/nin/verify",
    title: "Verify NIN",
    shortDesc: "11-digit NIMC lookup & optional PDF slip",
    description:
      "Validates an 11-digit National Identity Number across configured failover rails. Automatically generates a cryptographically signed QR payload and optional official PDF slip.",
    requiresAuth: true,
    supportsIdempotency: true,
    billableNote: "Debits live NIN verification fee (+ optional slip surcharge). Automatically refunded if upstream registries cannot verify.",
    defaultPayload: {
      nin: "65406875569",
      generateSlip: true,
      format: "standard",
      includeRawData: false,
    },
    parameters: [
      { name: "nin", location: "body", type: "string", required: true, description: "11-digit National Identity Number", example: "65406875569" },
      { name: "generateSlip", location: "body", type: "boolean", required: false, description: "Generates authenticated PDF download URL", example: "true" },
      { name: "format", location: "body", type: "string", required: false, description: "regular, standard, or premium", example: "standard" },
      { name: "includeRawData", location: "body", type: "boolean", required: false, description: "Return raw upstream registry fields in data.rawProviderData", example: "false" },
    ],
    responseFields: [
      { name: "reference", type: "string", description: "Unique SmartLink audit reference" },
      { name: "feeCharged", type: "number", description: "Total NGN debited from wallet" },
      { name: "data.fullName", type: "string", description: "Legal full name registered with NIMC" },
      { name: "data.slipId", type: "string (optional)", description: "Slip identifier when generateSlip=true" },
      { name: "data.slipUrl", type: "string (optional)", description: "Authenticated PDF slip download URL (requires Bearer key)" },
      { name: "data.signedQrPayload", type: "string", description: "Cryptographically signed offline QR string" },
      { name: "data.rawProviderData", type: "object (optional)", description: "Sanitized full raw NIMC registry payload when includeRawData=true" },
    ],
  },
  {
    id: "vnin_verify",
    servicePriceId: "vnin_verify",
    category: "Identity & KYC",
    method: "POST",
    path: "/api/v1/vnin/verify",
    title: "Verify Virtual NIN (vNIN)",
    shortDesc: "16-character tokenized NIMC vNIN check",
    description:
      "Validates a 16-character tokenized Virtual NIN issued via the NIMC Mobile ID system with automatic failover and wallet refund protection.",
    requiresAuth: true,
    supportsIdempotency: true,
    billableNote: "Debits live vNIN verification fee. Auto-refunded on upstream failure.",
    defaultPayload: {
      vnin: "AB123456789012CD",
      generateSlip: false,
      format: "standard",
      includeRawData: false,
    },
    parameters: [
      { name: "vnin", location: "body", type: "string", required: true, description: "16-character alphanumeric Virtual NIN", example: "AB123456789012CD" },
      { name: "generateSlip", location: "body", type: "boolean", required: false, description: "Generate downloadable PDF slip", example: "false" },
      { name: "format", location: "body", type: "string", required: false, description: "regular, standard, or premium", example: "standard" },
      { name: "includeRawData", location: "body", type: "boolean", required: false, description: "Include sanitized raw registry payload in data.rawProviderData", example: "false" },
    ],
    responseFields: [
      { name: "data.vnin", type: "string", description: "Verified 16-character vNIN token" },
      { name: "data.fullName", type: "string", description: "Verified holder name" },
      { name: "data.slipId", type: "string (optional)", description: "Slip identifier when generateSlip=true" },
      { name: "data.signedQrPayload", type: "string", description: "Cryptographically signed QR verification string" },
      { name: "data.rawProviderData", type: "object (optional)", description: "Sanitized raw registry payload when includeRawData=true" },
    ],
  },
  {
    id: "bvn_verify",
    servicePriceId: "bvn_verify",
    category: "Identity & KYC",
    method: "POST",
    path: "/api/v1/bvn/verify",
    title: "Verify BVN",
    shortDesc: "11-digit NIBSS Bank Verification lookup",
    description:
      "Confirms Bank Verification Number holder demographics, enrollment institution, watch-list status, and optional downloadable BVN PDF card or slip.",
    requiresAuth: true,
    supportsIdempotency: true,
    billableNote: "Debits live BVN verification fee (+ optional slip surcharge). Auto-refunded on failure.",
    defaultPayload: {
      bvn: "22465834435",
      generateSlip: false,
      format: "bvn_slip",
      includeRawData: false,
    },
    parameters: [
      { name: "bvn", location: "body", type: "string", required: true, description: "11-digit Bank Verification Number", example: "22465834435" },
      { name: "generateSlip", location: "body", type: "boolean", required: false, description: "Generate downloadable BVN PDF", example: "false" },
      { name: "format", location: "body", type: "string", required: false, description: "bvn_slip or bvn_card", example: "bvn_slip" },
      { name: "includeRawData", location: "body", type: "boolean", required: false, description: "Include sanitized raw NIBSS payload in data.rawProviderData", example: "false" },
    ],
    responseFields: [
      { name: "data.fullName", type: "string", description: "Registered NIBSS account holder name" },
      { name: "data.dateOfBirth", type: "string", description: "Registered birth date" },
      { name: "data.enrollmentBank", type: "string", description: "Original BVN enrollment bank" },
      { name: "data.watchListed", type: "boolean", description: "NIBSS watch-list status flag" },
      { name: "data.slipId", type: "string (optional)", description: "Slip identifier when generateSlip=true" },
      { name: "data.slipUrl", type: "string (optional)", description: "Authenticated PDF URL when generateSlip=true" },
      { name: "data.rawProviderData", type: "object (optional)", description: "Sanitized raw NIBSS payload when includeRawData=true" },
    ],
  },
  {
    id: "cac_verify",
    servicePriceId: "cac_verify",
    category: "Identity & KYC",
    method: "POST",
    path: "/api/v1/cac/verify",
    title: "Verify CAC Registration",
    shortDesc: "Lookup RC, BN, or IT corporate entities",
    description:
      "Queries Corporate Affairs Commission registry records to confirm legal entity status, registration date, registered office address, and directors.",
    requiresAuth: true,
    supportsIdempotency: true,
    billableNote: "Debits CAC lookup fee. Auto-refunded on upstream failure.",
    defaultPayload: {
      rcNumber: "RC1234567",
      companyType: "LTD",
      includeRawData: false,
    },
    parameters: [
      { name: "rcNumber", location: "body", type: "string", required: true, description: "CAC RC, BN, or IT number", example: "RC1234567" },
      { name: "companyType", location: "body", type: "string", required: false, description: "LTD, BN, or IT", example: "LTD" },
      { name: "includeRawData", location: "body", type: "boolean", required: false, description: "Include full CAC registry JSON in data.rawProviderData", example: "false" },
    ],
    responseFields: [
      { name: "data.companyName", type: "string", description: "Official registered business or company name" },
      { name: "data.status", type: "string", description: "CAC registration status" },
      { name: "data.address", type: "string", description: "Registered head office address" },
      { name: "data.rawProviderData", type: "object (optional)", description: "Full sanitized CAC registry payload when includeRawData=true" },
    ],
  },
  {
    id: "tin_verify",
    servicePriceId: "tin_verify",
    category: "Identity & KYC",
    method: "POST",
    path: "/api/v1/tin/verify",
    title: "Verify Tax ID (TIN)",
    shortDesc: "Confirm FIRS / JTB taxpayer identity",
    description:
      "Validates a Federal Inland Revenue Service or Joint Tax Board Tax Identification Number for corporate KYB onboarding.",
    requiresAuth: true,
    supportsIdempotency: true,
    billableNote: "Debits TIN verification fee. Auto-refunded on failure.",
    defaultPayload: {
      tin: "12345678-0001",
      includeRawData: false,
    },
    parameters: [
      { name: "tin", location: "body", type: "string", required: true, description: "FIRS or JTB Tax Identification Number", example: "12345678-0001" },
      { name: "includeRawData", location: "body", type: "boolean", required: false, description: "Include full FIRS/JTB payload in data.rawProviderData", example: "false" },
    ],
    responseFields: [
      { name: "data.taxpayerName", type: "string", description: "Registered entity or individual taxpayer name" },
      { name: "data.taxOffice", type: "string", description: "Assigned FIRS tax office" },
      { name: "data.rawProviderData", type: "object (optional)", description: "Full sanitized tax registry payload when includeRawData=true" },
    ],
  },
  {
    id: "bank_resolve",
    servicePriceId: "bank_resolve",
    category: "Identity & KYC",
    method: "POST",
    path: "/api/v1/bank/resolve",
    title: "Resolve NUBAN Bank Account",
    shortDesc: "Verify Nigerian bank account holder name",
    description:
      "Resolves any 10-digit Nigerian NUBAN account number and 3-digit CBN bank code to verify the legal account holder name before payouts.",
    requiresAuth: true,
    supportsIdempotency: true,
    billableNote: "Debits bank resolution fee. Auto-refunded on failure.",
    defaultPayload: {
      accountNumber: "0123456789",
      bankCode: "058",
      includeRawData: false,
    },
    parameters: [
      { name: "accountNumber", location: "body", type: "string", required: true, description: "10-digit NUBAN account number", example: "0123456789" },
      { name: "bankCode", location: "body", type: "string", required: true, description: "CBN bank code (e.g. 058, 044, 011)", example: "058" },
      { name: "includeRawData", location: "body", type: "boolean", required: false, description: "Include raw banking gateway response in data.rawProviderData", example: "false" },
    ],
    responseFields: [
      { name: "data.accountName", type: "string", description: "Verified bank account holder name" },
      { name: "data.bankName", type: "string", description: "Issuing financial institution" },
      { name: "data.rawProviderData", type: "object (optional)", description: "Sanitized raw response when includeRawData=true" },
    ],
  },
  {
    id: "voters_card_verify",
    servicePriceId: "voters_card_verify",
    category: "Identity & KYC",
    method: "POST",
    path: "/api/v1/voters-card/verify",
    title: "Verify Voter's Card (VIN)",
    shortDesc: "INEC PVC voter identification check",
    description: "Validates an INEC Voter Identification Number (VIN) against configured national KYC providers.",
    requiresAuth: true,
    supportsIdempotency: true,
    billableNote: "Debits voter's card verification fee. Auto-refunded on failure.",
    defaultPayload: {
      vin: "90F5B12345678901234",
      state: "Lagos",
      lastName: "ADEBAYO",
      includeRawData: false,
    },
    parameters: [
      { name: "vin", location: "body", type: "string", required: true, description: "INEC Voter Identification Number", example: "90F5B12345678901234" },
      { name: "state", location: "body", type: "string", required: false, description: "Registration state", example: "Lagos" },
      { name: "lastName", location: "body", type: "string", required: false, description: "Holder surname", example: "ADEBAYO" },
      { name: "includeRawData", location: "body", type: "boolean", required: false, description: "Include raw INEC response in data.rawProviderData", example: "false" },
    ],
    responseFields: [
      { name: "data.fullName", type: "string", description: "Registered voter name" },
      { name: "data.pollingUnit", type: "string", description: "Registered INEC polling unit" },
      { name: "data.rawProviderData", type: "object (optional)", description: "Sanitized raw response when includeRawData=true" },
    ],
  },
  {
    id: "drivers_license_verify",
    servicePriceId: "drivers_license_verify",
    category: "Identity & KYC",
    method: "POST",
    path: "/api/v1/drivers-license/verify",
    title: "Verify Driver's License",
    shortDesc: "FRSC driver's license status & expiry",
    description: "Validates a Nigerian FRSC Driver's License number with optional date of birth confirmation.",
    requiresAuth: true,
    supportsIdempotency: true,
    billableNote: "Debits driver's license verification fee. Auto-refunded on failure.",
    defaultPayload: {
      licenseNumber: "ABC12345AA12",
      dob: "1990-01-01",
      includeRawData: false,
    },
    parameters: [
      { name: "licenseNumber", location: "body", type: "string", required: true, description: "FRSC Driver's License number", example: "ABC12345AA12" },
      { name: "dob", location: "body", type: "string", required: false, description: "YYYY-MM-DD date of birth", example: "1990-01-01" },
      { name: "includeRawData", location: "body", type: "boolean", required: false, description: "Include raw FRSC response in data.rawProviderData", example: "false" },
    ],
    responseFields: [
      { name: "data.fullName", type: "string", description: "License holder name" },
      { name: "data.expiryDate", type: "string", description: "FRSC license expiration date" },
      { name: "data.rawProviderData", type: "object (optional)", description: "Sanitized raw response when includeRawData=true" },
    ],
  },
  {
    id: "slip_pdf",
    category: "Identity & KYC",
    method: "GET",
    path: "/api/v1/slips/:slipId/pdf",
    title: "Download Official PDF Slip",
    shortDesc: "Download generated NIN/BVN slip as PDF",
    description:
      "Downloads the cryptographically watermarked PDF slip or plastic card document generated during a NIN, vNIN, or BVN verification call. Strictly scoped to the API key owner who created the slip.",
    requiresAuth: true,
    defaultPathParam: "SLIP-EXAMPLE01",
    parameters: [
      {
        name: "slipId",
        location: "path",
        type: "string",
        required: true,
        description: "Slip ID returned in data.slipId or data.slipUrl",
        example: "SLIP-9F3A1B2C4D5E",
      },
    ],
    responseFields: [
      { name: "Content-Type", type: "application/pdf", description: "Binary PDF document stream ready for storage or printing" },
    ],
  },
  {
    id: "vtu_data_plans",
    category: "Telecom & VTU",
    method: "GET",
    path: "/api/v1/vtu/data/plans",
    title: "List Live Data Plans",
    shortDesc: "Fetch active numeric planId values",
    description:
      "Retrieves active SME, Corporate Gifting, and Direct data bundle plan IDs required when calling POST /api/v1/vtu/data.",
    requiresAuth: true,
    defaultQuery: "network=MTN",
    parameters: [
      { name: "network", location: "query", type: "string", required: false, description: "MTN, AIRTEL, GLO, 9MOBILE, or ALL", example: "MTN" },
    ],
    responseFields: [
      { name: "data[].planId", type: "number", description: "Numeric plan identifier required for purchase" },
      { name: "data[].network", type: "string", description: "Telecom carrier code" },
      { name: "data[].price", type: "number", description: "Account plan amount in NGN" },
    ],
  },
  {
    id: "vtu_data_purchase",
    servicePriceId: "vtu_data",
    category: "Telecom & VTU",
    method: "POST",
    path: "/api/v1/vtu/data",
    title: "Purchase Data Bundle",
    shortDesc: "Vend MTN, Airtel, Glo & 9mobile data",
    description:
      "Delivers an active data bundle to any valid 11-digit Nigerian mobile number using a live numeric planId from GET /api/v1/vtu/data/plans.",
    requiresAuth: true,
    supportsIdempotency: true,
    billableNote: "Debits exact live retail plan price. Automatically refunds 100% if carrier delivery fails.",
    defaultPayload: {
      network: "MTN",
      phone: "08012345678",
      planId: 20,
    },
    parameters: [
      { name: "phone", location: "body", type: "string", required: true, description: "11-digit Nigerian phone number", example: "08012345678" },
      { name: "planId", location: "body", type: "number", required: true, description: "Numeric planId from /api/v1/vtu/data/plans", example: "20" },
      { name: "network", location: "body", type: "string", required: false, description: "MTN, AIRTEL, GLO, or 9MOBILE", example: "MTN" },
    ],
    responseFields: [
      { name: "amountPaid", type: "number", description: "Exact retail Naira price charged" },
      { name: "balanceRemaining", type: "number", description: "Wallet balance after settlement" },
      { name: "data.deliveryStatus", type: "string", description: "DELIVERED upon telecom confirmation" },
    ],
  },
  {
    id: "electricity_verify",
    servicePriceId: "electricity_verify",
    category: "Utility Bills",
    method: "POST",
    path: "/api/v1/bills/electricity/verify",
    title: "Verify Electricity Meter",
    shortDesc: "Confirm DISCO customer name & address",
    description:
      "Validates a Nigerian prepaid or postpaid electricity meter across IKEDC, EKEDC, AEDC, IBEDC, KEDCO, EEDC, PHED, JEDC, KAEDCO, BEDC, and YEDC before vending.",
    requiresAuth: true,
    defaultPayload: {
      disco: "IKEDC",
      meterNumber: "45020102030",
      meterType: "PREPAID",
    },
    parameters: [
      { name: "disco", location: "body", type: "string", required: true, description: "DISCO code (e.g. IKEDC, EKEDC, AEDC)", example: "IKEDC" },
      { name: "meterNumber", location: "body", type: "string", required: true, description: "Customer meter number", example: "45020102030" },
      { name: "meterType", location: "body", type: "string", required: false, description: "PREPAID or POSTPAID", example: "PREPAID" },
    ],
    responseFields: [
      { name: "data.customerName", type: "string", description: "Registered utility account name" },
      { name: "data.minimumAmount", type: "number", description: "Minimum allowed vend amount (1000)" },
      { name: "data.convenienceFee", type: "number", description: "Platform service fee charged per vend" },
    ],
  },
  {
    id: "electricity_pay",
    servicePriceId: "electricity_pay",
    category: "Utility Bills",
    method: "POST",
    path: "/api/v1/bills/electricity/pay",
    title: "Pay Electricity & Vend Token",
    shortDesc: "Generate 20-digit STS prepaid tokens",
    description:
      "Purchases electricity units for a verified meter within allowed DISCO bounds. Auto-refunds immediately on DISCO rejection.",
    requiresAuth: true,
    supportsIdempotency: true,
    billableNote: "Debits vend amount + utility convenience fee. 100% auto-refund on upstream failure.",
    defaultPayload: {
      disco: "IKEDC",
      meterNumber: "45020102030",
      meterType: "PREPAID",
      amount: 1000,
      phone: "08012345678",
    },
    parameters: [
      { name: "disco", location: "body", type: "string", required: true, description: "DISCO code", example: "IKEDC" },
      { name: "meterNumber", location: "body", type: "string", required: true, description: "Verified meter number", example: "45020102030" },
      { name: "meterType", location: "body", type: "string", required: false, description: "PREPAID or POSTPAID", example: "PREPAID" },
      { name: "amount", location: "body", type: "number", required: true, description: "Vend value in NGN (1000–500000)", example: "1000" },
      { name: "phone", location: "body", type: "string", required: false, description: "Customer notification phone", example: "08012345678" },
    ],
    responseFields: [
      { name: "vendAmount", type: "number", description: "Electricity value sent to meter" },
      { name: "convenienceFee", type: "number", description: "Platform utility fee" },
      { name: "totalDebited", type: "number", description: "Total wallet deduction" },
      { name: "data.token", type: "string | null", description: "20-digit STS meter recharge token" },
      { name: "data.units", type: "string | null", description: "Allocated kWh units" },
    ],
  },
  {
    id: "cable_plans",
    category: "Utility Bills",
    method: "GET",
    path: "/api/v1/bills/cable/plans",
    title: "List Cable TV Bouquets",
    shortDesc: "Fetch DStv, GOtv & StarTimes package codes",
    description:
      "Lists supported Cable TV bouquet codes, package retail prices, and applicable convenience fees.",
    requiresAuth: true,
    defaultQuery: "provider=DSTV",
    parameters: [
      { name: "provider", location: "query", type: "string", required: false, description: "DSTV, GOTV, STARTIMES, or ALL", example: "DSTV" },
    ],
    responseFields: [
      { name: "data[].packageCode", type: "string", description: "Package identifier required for cable payment" },
      { name: "data[].packagePrice", type: "number", description: "Bouquet price in NGN" },
      { name: "data[].totalPayable", type: "number", description: "Package price + convenience fee" },
    ],
  },
  {
    id: "cable_verify",
    servicePriceId: "cable_verify",
    category: "Utility Bills",
    method: "POST",
    path: "/api/v1/bills/cable/verify",
    title: "Verify Cable Smartcard / IUC",
    shortDesc: "Confirm DStv, GOtv & StarTimes subscriber",
    description: "Validates subscriber name and active decoder plan before submitting renewal.",
    requiresAuth: true,
    defaultPayload: {
      provider: "DSTV",
      smartcardNumber: "1029384756",
    },
    parameters: [
      { name: "provider", location: "body", type: "string", required: true, description: "DSTV, GOTV, STARTIMES, or SHOWMAX", example: "DSTV" },
      { name: "smartcardNumber", location: "body", type: "string", required: true, description: "Decoder smartcard / IUC number", example: "1029384756" },
    ],
    responseFields: [
      { name: "data.customerName", type: "string", description: "Registered subscriber full name" },
      { name: "data.currentPlan", type: "string", description: "Current bouquet on smartcard" },
    ],
  },
  {
    id: "cable_pay",
    servicePriceId: "cable_pay",
    category: "Utility Bills",
    method: "POST",
    path: "/api/v1/bills/cable/pay",
    title: "Pay Cable TV Subscription",
    shortDesc: "Renew DStv, GOtv or StarTimes bouquet",
    description:
      "Submits an instant decoder renewal using a valid packageCode from GET /api/v1/bills/cable/plans plus configured convenience fee.",
    requiresAuth: true,
    supportsIdempotency: true,
    billableNote: "Debits bouquet price + utility convenience fee. Auto-refunded on failure.",
    defaultPayload: {
      provider: "DSTV",
      smartcardNumber: "1029384756",
      packageCode: "dstv_padi",
      phone: "08012345678",
    },
    parameters: [
      { name: "provider", location: "body", type: "string", required: true, description: "DSTV, GOTV, STARTIMES, or SHOWMAX", example: "DSTV" },
      { name: "smartcardNumber", location: "body", type: "string", required: true, description: "Subscriber smartcard / IUC", example: "1029384756" },
      { name: "packageCode", location: "body", type: "string", required: true, description: "Package code from /api/v1/bills/cable/plans", example: "dstv_padi" },
      { name: "phone", location: "body", type: "string", required: false, description: "Customer contact number", example: "08012345678" },
    ],
    responseFields: [
      { name: "packagePrice", type: "number", description: "Bouquet tariff in NGN" },
      { name: "convenienceFee", type: "number", description: "Platform convenience fee" },
      { name: "totalDebited", type: "number", description: "Total wallet deduction" },
      { name: "data.subscriptionStatus", type: "string", description: "ACTIVE when decoder activation succeeds" },
    ],
  },
];

const ERROR_CODES = [
  { code: "200", symbol: "OK", meaning: "Request succeeded cleanly and settlement completed." },
  { code: "400", symbol: "BAD_REQUEST", meaning: "Missing or malformed input (e.g., invalid NIN digits or invalid amount)." },
  { code: "401", symbol: "UNAUTHORIZED", meaning: "Missing, invalid, or revoked Bearer sk_live_... API key." },
  { code: "402", symbol: "INSUFFICIENT_BALANCE", meaning: "Wallet available balance is below the required service + fee total." },
  { code: "403", symbol: "FORBIDDEN / IP_RESTRICTED", meaning: "Suspended account, IP not whitelisted, or accessing another account's resource." },
  { code: "409", symbol: "IDEMPOTENCY_CONFLICT", meaning: "A request with the same X-Idempotency-Key is currently in flight." },
  { code: "422", symbol: "UPSTREAM_FAILED", meaning: "External registry or utility rejected request; wallet is automatically refunded 100%." },
  { code: "429", symbol: "RATE_LIMIT_EXCEEDED", meaning: "Exceeded 120 requests per minute on /api/v1/*." },
];

const DISCO_CODES = [
  { code: "IKEDC", name: "Ikeja Electric" },
  { code: "EKEDC", name: "Eko Electricity" },
  { code: "AEDC", name: "Abuja Electricity" },
  { code: "IBEDC", name: "Ibadan Electricity" },
  { code: "KEDCO", name: "Kano Electricity" },
  { code: "EEDC", name: "Enugu Electricity" },
  { code: "PHED", name: "Port Harcourt Electricity" },
  { code: "JEDC", name: "Jos Electricity" },
  { code: "KAEDCO", name: "Kaduna Electric" },
  { code: "BEDC", name: "Benin Electricity" },
  { code: "YEDC", name: "Yola Electricity" },
  { code: "ABEDC", name: "Aba Power" },
];

const BANK_CODES = [
  { code: "058", name: "Guaranty Trust Bank (GTBank)" },
  { code: "044", name: "Access Bank" },
  { code: "011", name: "First Bank of Nigeria" },
  { code: "057", name: "Zenith Bank" },
  { code: "033", name: "United Bank for Africa (UBA)" },
  { code: "035", name: "Wema Bank" },
  { code: "232", name: "Sterling Bank" },
  { code: "999992", name: "OPay Digital Services" },
  { code: "999991", name: "PalmPay" },
  { code: "50515", name: "Moniepoint MFB" },
  { code: "50211", name: "Kuda Microfinance Bank" },
];

const WEBHOOK_EVENTS = [
  { event: "test.ping", trigger: "Manual test delivery triggered from Developer API Keys settings" },
  { event: "verification.completed", trigger: "NIN, vNIN, BVN, CAC, TIN, NUBAN, PVC, or Driver's License check succeeded" },
  { event: "verification.failed_refunded", trigger: "Upstream KYC registry rejected lookup; wallet automatically refunded" },
  { event: "vtu.data.completed", trigger: "Telecom data bundle delivered to recipient phone number" },
  { event: "vtu.data.failed_refunded", trigger: "Carrier delivery failed; retail amount automatically refunded" },
  { event: "bills.electricity.completed", trigger: "Electricity meter payment completed and STS token generated" },
  { event: "bills.electricity.failed_refunded", trigger: "DISCO rejected vend; vend amount and convenience fee refunded" },
  { event: "bills.cable.completed", trigger: "Cable TV smartcard renewal completed cleanly" },
  { event: "bills.cable.failed_refunded", trigger: "Decoder renewal failed; bouquet fee and charge refunded" },
  { event: "wallet.virtual_account.ready", trigger: "Dedicated NUBAN funding virtual account resolved or provisioned" },
];

export const ApiDocsPublicView: React.FC<ApiDocsPublicViewProps> = ({
  currentUser,
  onLogin,
  onRegister,
  onNavigateHome,
  onNavigateToDashboardApiKeys,
  onNavigateLegal,
}) => {
  const { config, logoUrl: configuredLogoUrl, siteName } = useSiteConfig();
  const activeLogo =
    config.branding?.logoUrl || config.branding?.lightLogoUrl || configuredLogoUrl || DEFAULT_LOGO_URL;

  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");
  const [selectedEndpointId, setSelectedEndpointId] = useState<string>("nin_verify");
  const [codeLang, setCodeLang] = useState<"curl" | "node" | "python" | "php" | "go">("curl");
  const [copiedCode, setCopiedCode] = useState(false);
  const [copiedResponse, setCopiedResponse] = useState(false);

  // Live API Explorer State
  const [apiKeyInput, setApiKeyInput] = useState("");
  const [showApiKey, setShowApiKey] = useState(false);
  const [payloadText, setPayloadText] = useState("");
  const [pathParamInput, setPathParamInput] = useState("");
  const [queryInput, setQueryInput] = useState("");
  const [idempotencyKey, setIdempotencyKey] = useState("");
  const [isExecuting, setIsExecuting] = useState(false);
  const [liveResult, setLiveResult] = useState<{
    status: number;
    durationMs: number;
    body: any;
  } | null>(null);
  const [downloadingSlip, setDownloadingSlip] = useState(false);

  // Live Server Data Hydration
  const [gatewayStatuses, setGatewayStatuses] = useState<GatewayStatusEntry[]>([]);
  const [statusLoading, setStatusLoading] = useState(true);

  const selectedEndpoint = useMemo(
    () => ENDPOINTS.find((e) => e.id === selectedEndpointId) || ENDPOINTS[0],
    [selectedEndpointId]
  );

  const loadLiveMetadata = useCallback(async () => {
    setStatusLoading(true);
    try {
      const statRes = await fetch("/api/v1/providers/status");
      if (statRes.ok) {
        const statData = await statRes.json();
        if (Array.isArray(statData?.gateways)) setGatewayStatuses(statData.gateways);
      }
    } catch {
      // Non-fatal metadata fetch failure
    } finally {
      setStatusLoading(false);
    }
  }, []);

  useEffect(() => {
    loadLiveMetadata();
  }, [loadLiveMetadata]);

  useEffect(() => {
    setPayloadText(selectedEndpoint.defaultPayload ? JSON.stringify(selectedEndpoint.defaultPayload, null, 2) : "{}");
    setPathParamInput(selectedEndpoint.defaultPathParam || "");
    setQueryInput(selectedEndpoint.defaultQuery || "");
    setLiveResult(null);
  }, [selectedEndpoint]);

  const resolvedRelativeUrl = useMemo(() => {
    let targetPath = selectedEndpoint.path;
    if (targetPath.includes(":reference")) {
      targetPath = targetPath.replace(":reference", encodeURIComponent(pathParamInput.trim() || "SL-REF-EXAMPLE"));
    }
    if (targetPath.includes(":slipId")) {
      targetPath = targetPath.replace(":slipId", encodeURIComponent(pathParamInput.trim() || "SLIP-EXAMPLE01"));
    }
    if (selectedEndpoint.method === "GET" && queryInput.trim()) {
      targetPath += `?${queryInput.trim().replace(/^\?/, "")}`;
    }
    return targetPath;
  }, [selectedEndpoint, pathParamInput, queryInput]);

  const filteredCategories = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    const categories: EndpointCategory[] = [
      "Catalog & System",
      "Wallet & Transactions",
      "Identity & KYC",
      "Telecom & VTU",
      "Utility Bills",
    ];
    return categories
      .map((cat) => ({
        category: cat,
        items: ENDPOINTS.filter(
          (ep) =>
            ep.category === cat &&
            (!q ||
              ep.title.toLowerCase().includes(q) ||
              ep.path.toLowerCase().includes(q) ||
              ep.shortDesc.toLowerCase().includes(q))
        ),
      }))
      .filter((g) => g.items.length > 0);
  }, [searchQuery]);

  const codeSnippet = useMemo(() => {
    const fullUrl = `${PRODUCTION_BASE_URL}${resolvedRelativeUrl}`;
    const maskedKey = apiKeyInput.trim() ? apiKeyInput.trim() : "sk_live_YOUR_API_KEY";
    const idemHeader = selectedEndpoint.supportsIdempotency
      ? idempotencyKey.trim() || "req_unique_001"
      : "";
    const rawBody = selectedEndpoint.method === "POST" ? payloadText : "";

    if (codeLang === "curl") {
      const headers = [
        selectedEndpoint.requiresAuth ? `  -H "Authorization: Bearer ${maskedKey}"` : null,
        selectedEndpoint.method === "POST" ? `  -H "Content-Type: application/json"` : null,
        idemHeader ? `  -H "X-Idempotency-Key: ${idemHeader}"` : null,
      ]
        .filter(Boolean)
        .join(" \\\n");
      const dataPart = selectedEndpoint.method === "POST" ? ` \\\n  -d '${rawBody}'` : "";
      return `curl -X ${selectedEndpoint.method} "${fullUrl}"${headers ? ` \\\n${headers}` : ""}${dataPart}`;
    }

    if (codeLang === "node") {
      const headersObj: Record<string, string> = {};
      if (selectedEndpoint.requiresAuth) headersObj["Authorization"] = `Bearer ${maskedKey}`;
      if (selectedEndpoint.method === "POST") headersObj["Content-Type"] = "application/json";
      if (idemHeader) headersObj["X-Idempotency-Key"] = idemHeader;

      return `const controller = new AbortController();
setTimeout(() => controller.abort(), 30000);

const response = await fetch("${fullUrl}", {
  method: "${selectedEndpoint.method}",
  headers: ${JSON.stringify(headersObj, null, 2)},${
    selectedEndpoint.method === "POST" ? `\n  body: JSON.stringify(${rawBody}),` : ""
  }
  signal: controller.signal
});

const data = await response.json();
console.log(data);`;
    }

    if (codeLang === "python") {
      const headersLines = [
        selectedEndpoint.requiresAuth ? `    "Authorization": "Bearer ${maskedKey}",` : null,
        selectedEndpoint.method === "POST" ? `    "Content-Type": "application/json",` : null,
        idemHeader ? `    "X-Idempotency-Key": "${idemHeader}",` : null,
      ]
        .filter(Boolean)
        .join("\n");
      return `import requests

headers = {
${headersLines}
}
${
  selectedEndpoint.method === "POST"
    ? `payload = ${rawBody.replace(/\btrue\b/g, "True").replace(/\bfalse\b/g, "False").replace(/\bnull\b/g, "None")}\n\nresp = requests.post("${fullUrl}", json=payload, headers=headers, timeout=30)`
    : `\nresp = requests.get("${fullUrl}", headers=headers, timeout=30)`
}
print(resp.status_code, resp.json())`;
    }

    if (codeLang === "php") {
      return `<?php
$ch = curl_init("${fullUrl}");
curl_setopt($ch, CURLOPT_RETURNTRANSFER, true);
curl_setopt($ch, CURLOPT_TIMEOUT, 30);
curl_setopt($ch, CURLOPT_CUSTOMREQUEST, "${selectedEndpoint.method}");
curl_setopt($ch, CURLOPT_HTTPHEADER, [
  ${selectedEndpoint.requiresAuth ? `"Authorization: Bearer ${maskedKey}",` : ""}
  ${selectedEndpoint.method === "POST" ? `"Content-Type: application/json",` : ""}
  ${idemHeader ? `"X-Idempotency-Key: ${idemHeader}",` : ""}
]);
${selectedEndpoint.method === "POST" ? `curl_setopt($ch, CURLOPT_POSTFIELDS, '${rawBody.replace(/'/g, "\\'")}');` : ""}
$response = curl_exec($ch);
curl_close($ch);
echo $response;`;
    }

    return `package main

import (
  "bytes"
  "fmt"
  "io"
  "net/http"
  "time"
)

func main() {
  client := &http.Client{Timeout: 30 * time.Second}
  ${
    selectedEndpoint.method === "POST"
      ? `body := []byte(\`${rawBody}\`)\n  req, _ := http.NewRequest("POST", "${fullUrl}", bytes.NewBuffer(body))`
      : `req, _ := http.NewRequest("GET", "${fullUrl}", nil)`
  }
  ${selectedEndpoint.requiresAuth ? `req.Header.Set("Authorization", "Bearer ${maskedKey}")` : ""}
  ${selectedEndpoint.method === "POST" ? `req.Header.Set("Content-Type", "application/json")` : ""}
  ${idemHeader ? `req.Header.Set("X-Idempotency-Key", "${idemHeader}")` : ""}
  resp, err := client.Do(req)
  if err != nil { panic(err) }
  defer resp.Body.Close()
  out, _ := io.ReadAll(resp.Body)
  fmt.Println(resp.StatusCode, string(out))
}`;
  }, [codeLang, resolvedRelativeUrl, selectedEndpoint, apiKeyInput, payloadText, idempotencyKey]);

  const handleCopySnippet = async () => {
    try {
      await navigator.clipboard.writeText(codeSnippet);
      setCopiedCode(true);
      setTimeout(() => setCopiedCode(false), 1800);
    } catch {}
  };

  const handleCopyResponse = async () => {
    if (!liveResult?.body) return;
    try {
      await navigator.clipboard.writeText(JSON.stringify(liveResult.body, null, 2));
      setCopiedResponse(true);
      setTimeout(() => setCopiedResponse(false), 1800);
    } catch {}
  };

  const handleExecuteLiveRequest = async () => {
    if (selectedEndpoint.requiresAuth && !apiKeyInput.trim()) {
      setLiveResult({
        status: 401,
        durationMs: 0,
        body: {
          status: "error",
          code: 401,
          error: "Enter your live Bearer sk_live_... API key above to execute this endpoint.",
          errorCode: "API_KEY_REQUIRED",
        },
      });
      return;
    }

    let parsedBody: any = undefined;
    if (selectedEndpoint.method === "POST") {
      try {
        parsedBody = JSON.parse(payloadText || "{}");
      } catch (e: any) {
        setLiveResult({
          status: 400,
          durationMs: 0,
          body: {
            status: "error",
            code: 400,
            error: `Invalid JSON request body: ${e?.message}`,
            errorCode: "INVALID_JSON",
          },
        });
        return;
      }
    }

    setIsExecuting(true);
    const start = performance.now();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 35000);

    try {
      const headers: Record<string, string> = {
        Accept: "application/json",
      };
      if (selectedEndpoint.requiresAuth && apiKeyInput.trim()) {
        headers["Authorization"] = `Bearer ${apiKeyInput.trim()}`;
      }
      if (selectedEndpoint.method === "POST") {
        headers["Content-Type"] = "application/json";
        if (idempotencyKey.trim()) {
          headers["X-Idempotency-Key"] = idempotencyKey.trim();
        }
      }

      const res = await fetch(resolvedRelativeUrl, {
        method: selectedEndpoint.method,
        headers,
        body: selectedEndpoint.method === "POST" ? JSON.stringify(parsedBody) : undefined,
        signal: controller.signal,
      });
      clearTimeout(timer);
      const durationMs = Math.round(performance.now() - start);
      const contentType = String(res.headers.get("content-type") || "").toLowerCase();
      if (res.ok && contentType.includes("application/pdf")) {
        const blob = await res.blob();
        const objUrl = URL.createObjectURL(blob);
        const a = document.createElement("a");
        a.href = objUrl;
        a.download = `smartlink-slip-${Date.now()}.pdf`;
        document.body.appendChild(a);
        a.click();
        a.remove();
        URL.revokeObjectURL(objUrl);
        setLiveResult({
          status: res.status,
          durationMs,
          body: {
            status: "success",
            code: res.status,
            contentType: "application/pdf",
            bytes: blob.size,
            message: "Official PDF slip downloaded.",
          },
        });
        return;
      }
      const rawText = await res.text();
      let parsedRes: any;
      try {
        parsedRes = JSON.parse(rawText);
      } catch {
        parsedRes = { rawText };
      }
      setLiveResult({ status: res.status, durationMs, body: parsedRes });
    } catch (err: any) {
      clearTimeout(timer);
      setLiveResult({
        status: 504,
        durationMs: Math.round(performance.now() - start),
        body: {
          status: "error",
          code: 504,
          error: err?.name === "AbortError" ? "Request timed out after 35s." : err?.message || "Network request failed.",
          errorCode: "REQUEST_TIMEOUT",
        },
      });
    } finally {
      setIsExecuting(false);
    }
  };

  const handleDownloadSlip = async (slipUrl: string) => {
    if (!slipUrl || !apiKeyInput.trim()) return;
    setDownloadingSlip(true);
    try {
      const relUrl = slipUrl.replace(/^https?:\/\/[^/]+/, "");
      const res = await fetch(relUrl, {
        headers: { Authorization: `Bearer ${apiKeyInput.trim()}` },
      });
      if (!res.ok) return;
      const blob = await res.blob();
      const objUrl = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = objUrl;
      a.download = `smartlink-slip-${Date.now()}.pdf`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(objUrl);
    } catch {} finally {
      setDownloadingSlip(false);
    }
  };

  const returnedSlipUrl = liveResult?.body?.data?.slipUrl as string | undefined;

  return (
    <div className="min-h-screen bg-slate-50 text-slate-900 font-sans antialiased">
      <SEOHead
        title={`Developer API Reference | ${siteName || "SmartLink NG"}`}
        description="Production REST API documentation, OpenAPI 3.0 specification, and interactive API Explorer for SmartLink NG (smartlinkng.com.ng)."
        canonicalUrl="https://smartlinkng.com.ng/api-docs"
      />

      {/* Sticky Top Header */}
      <header className="sticky top-0 z-40 border-b border-slate-200 bg-white/95 backdrop-blur-md">
        <div className="max-w-[1440px] mx-auto px-4 sm:px-6 h-16 flex items-center justify-between gap-4">
          <div className="flex items-center gap-3">
            <button
              type="button"
              onClick={() => setMobileMenuOpen((v) => !v)}
              className="lg:hidden p-2 rounded-md border border-slate-200 text-slate-700 hover:bg-slate-100"
              aria-label="Toggle endpoint navigation"
            >
              {mobileMenuOpen ? <X className="w-5 h-5" /> : <Menu className="w-5 h-5" />}
            </button>
            <button
              type="button"
              onClick={onNavigateHome}
              className="flex items-center gap-2.5 text-left group"
            >
              <img
                src={activeLogo}
                alt={siteName || "SmartLink NG"}
                className="h-8 w-auto object-contain rounded-md"
              />
              <div className="hidden sm:flex items-center gap-2 border-l border-slate-200 pl-2.5">
                <span className="font-semibold text-sm tracking-tight text-slate-900">Developer Hub</span>
                <span className="px-1.5 py-0.5 text-[11px] font-mono font-semibold bg-slate-100 text-slate-700 border border-slate-200 rounded">
                  v2.0
                </span>
              </div>
            </button>
          </div>

          <div className="hidden md:flex items-center gap-5 text-xs font-medium text-slate-600">
            <a href="#gateway-status" className="hover:text-slate-900 transition-colors">
              Gateway Status
            </a>
            <a href="#security-webhooks" className="hover:text-slate-900 transition-colors">
              Webhooks & Security
            </a>
            <a
              href="/api/v1/openapi.json"
              target="_blank"
              rel="noreferrer"
              className="inline-flex items-center gap-1.5 text-blue-700 hover:text-blue-800"
            >
              <FileText className="w-3.5 h-3.5" />
              OpenAPI JSON
            </a>
            <a
              href="/api/v1/postman.json"
              download="smartlink-postman-collection.json"
              className="inline-flex items-center gap-1.5 text-blue-700 hover:text-blue-800"
            >
              <Download className="w-3.5 h-3.5" />
              Postman Collection
            </a>
          </div>

          <div className="flex items-center gap-2.5">
            {currentUser ? (
              <button
                type="button"
                onClick={onNavigateToDashboardApiKeys || onNavigateHome}
                className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-md bg-blue-700 hover:bg-blue-800 text-white text-xs font-semibold transition-colors"
              >
                <KeyRound className="w-3.5 h-3.5" />
                Manage API Keys
              </button>
            ) : (
              <>
                {onLogin && (
                  <button
                    type="button"
                    onClick={onLogin}
                    className="px-3 py-2 rounded-md border border-slate-300 text-slate-700 hover:bg-slate-100 text-xs font-semibold transition-colors"
                  >
                    Sign In
                  </button>
                )}
                {onRegister && (
                  <button
                    type="button"
                    onClick={onRegister}
                    className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-md bg-blue-700 hover:bg-blue-800 text-white text-xs font-semibold transition-colors"
                  >
                    Get API Key
                    <ArrowRight className="w-3.5 h-3.5" />
                  </button>
                )}
              </>
            )}
          </div>
        </div>
      </header>

      {/* Main 3-Column Documentation Grid */}
      <div className="max-w-[1440px] mx-auto px-4 sm:px-6 py-6 grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
        {/* Left Navigation Sidebar */}
        <aside
          className={`${
            mobileMenuOpen ? "block" : "hidden"
          } lg:block lg:col-span-3 xl:col-span-2 lg:sticky lg:top-20 bg-white border border-slate-200 rounded-lg p-3.5 max-h-[calc(100vh-6rem)] overflow-y-auto`}
        >
          <div className="relative mb-3.5">
            <Search className="w-3.5 h-3.5 text-slate-400 absolute left-2.5 top-1/2 -translate-y-1/2" />
            <input
              type="text"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="Filter endpoints..."
              className="w-full pl-8 pr-2.5 py-1.5 text-xs bg-slate-50 border border-slate-200 rounded-md text-slate-800 placeholder:text-slate-400 focus:outline-none focus:border-blue-600"
            />
          </div>

          <div className="space-y-4">
            {filteredCategories.map((group) => (
              <div key={group.category}>
                <div className="px-2 mb-1.5 text-[11px] font-semibold uppercase tracking-wider text-slate-500 flex items-center gap-1.5">
                  {group.category === "Identity & KYC" && <Fingerprint className="w-3 h-3 text-blue-600" />}
                  {group.category === "Telecom & VTU" && <Wifi className="w-3 h-3 text-emerald-600" />}
                  {group.category === "Utility Bills" && <Tv className="w-3 h-3 text-amber-600" />}
                  {group.category === "Wallet & Transactions" && <CreditCard className="w-3 h-3 text-indigo-600" />}
                  {group.category === "Catalog & System" && <Server className="w-3 h-3 text-slate-600" />}
                  {group.category}
                </div>
                <div className="space-y-0.5">
                  {group.items.map((ep) => {
                    const active = ep.id === selectedEndpointId;
                    return (
                      <button
                        key={ep.id}
                        type="button"
                        onClick={() => {
                          setSelectedEndpointId(ep.id);
                          setMobileMenuOpen(false);
                          document.getElementById("endpoint-reference")?.scrollIntoView({ behavior: "smooth", block: "start" });
                        }}
                        className={`w-full text-left px-2 py-1.5 rounded-md text-xs flex items-center justify-between gap-2 transition-colors ${
                          active
                            ? "bg-blue-50 text-blue-800 font-semibold border border-blue-200"
                            : "text-slate-700 hover:bg-slate-100 border border-transparent"
                        }`}
                      >
                        <span className="truncate">{ep.title}</span>
                        <span
                          className={`shrink-0 px-1.5 py-0.5 text-[10px] font-mono font-bold rounded ${
                            ep.method === "GET"
                              ? "bg-emerald-50 text-emerald-700 border border-emerald-200"
                              : "bg-blue-50 text-blue-700 border border-blue-200"
                          }`}
                        >
                          {ep.method}
                        </span>
                      </button>
                    );
                  })}
                </div>
              </div>
            ))}
          </div>
        </aside>

        {/* Center Specification & Production Guide */}
        <main className="lg:col-span-9 xl:col-span-5 space-y-6">
          {/* Overview Card */}
          <section className="bg-white border border-slate-200 rounded-lg p-6">
            <div className="flex flex-wrap items-center justify-between gap-2 mb-3">
              <span className="inline-flex items-center gap-1.5 px-2.5 py-1 text-[11px] font-semibold bg-emerald-50 text-emerald-800 border border-emerald-200 rounded">
                <ShieldCheck className="w-3.5 h-3.5" />
                Production REST API
              </span>
              <code className="text-xs font-mono text-slate-700 bg-slate-100 border border-slate-200 px-2.5 py-1 rounded">
                https://smartlinkng.com.ng
              </code>
            </div>

            <h1 className="text-2xl sm:text-3xl font-bold tracking-tight text-slate-900 mb-2">
              SmartLink NG Developer API
            </h1>
            <p className="text-sm text-slate-600 leading-relaxed mb-5">
              Production API infrastructure for Nigerian Identity Verification (NIN, vNIN, BVN, CAC, TIN, NUBAN),
              Telecom Data Bundles, Disco Electricity Tokens, Cable TV Subscriptions, and Virtual Wallet Funding.
              Every billable request executes directly against live upstream gateways with automatic atomic wallet refunds on upstream failure.
            </p>

            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 text-xs">
              <div className="p-3 bg-slate-50 border border-slate-200 rounded-md">
                <div className="font-semibold text-slate-900 flex items-center gap-1.5 mb-1">
                  <Lock className="w-3.5 h-3.5 text-blue-700" />
                  Bearer Auth
                </div>
                <p className="text-slate-600">
                  Authenticate every private call with <code className="font-mono text-[11px]">Authorization: Bearer sk_live_...</code>
                </p>
              </div>
              <div className="p-3 bg-slate-50 border border-slate-200 rounded-md">
                <div className="font-semibold text-slate-900 flex items-center gap-1.5 mb-1">
                  <Zap className="w-3.5 h-3.5 text-emerald-700" />
                  Auto-Refund Guarantee
                </div>
                <p className="text-slate-600">
                  Pre-debited funds are immediately credited back on any <code className="font-mono text-[11px]">422</code> upstream rejection.
                </p>
              </div>
              <div className="p-3 bg-slate-50 border border-slate-200 rounded-md">
                <div className="font-semibold text-slate-900 flex items-center gap-1.5 mb-1">
                  <Webhook className="w-3.5 h-3.5 text-indigo-700" />
                  HMAC-SHA512 Webhooks
                </div>
                <p className="text-slate-600">
                  Verify asynchronous notifications via <code className="font-mono text-[11px]">X-SmartLink-Signature</code>.
                </p>
              </div>
            </div>
          </section>

          {/* Active Endpoint Reference */}
          <section id="endpoint-reference" className="bg-white border border-slate-200 rounded-lg p-6 scroll-mt-20">
            <div className="flex flex-wrap items-center justify-between gap-2 pb-4 border-b border-slate-200 mb-4">
              <div className="flex items-center gap-2">
                <span
                  className={`px-2 py-0.5 text-xs font-mono font-bold rounded ${
                    selectedEndpoint.method === "GET"
                      ? "bg-emerald-50 text-emerald-800 border border-emerald-200"
                      : "bg-blue-50 text-blue-800 border border-blue-200"
                  }`}
                >
                  {selectedEndpoint.method}
                </span>
                <code className="text-sm font-mono font-semibold text-slate-900">{selectedEndpoint.path}</code>
              </div>

              <div className="flex items-center gap-2">
                {selectedEndpoint.requiresAuth ? (
                  <span className="px-2 py-0.5 text-[11px] font-medium bg-slate-100 text-slate-700 border border-slate-200 rounded">
                    Bearer Key Required
                  </span>
                ) : (
                  <span className="px-2 py-0.5 text-[11px] font-medium bg-emerald-50 text-emerald-700 border border-emerald-200 rounded">
                    Public Endpoint
                  </span>
                )}
              </div>
            </div>

            <h2 className="text-xl font-bold text-slate-900 mb-2">{selectedEndpoint.title}</h2>
            <p className="text-sm text-slate-600 leading-relaxed mb-4">{selectedEndpoint.description}</p>

            {selectedEndpoint.billableNote && (
              <div className="mb-5 p-3 bg-amber-50 border border-amber-200 rounded-md flex items-start gap-2.5 text-xs text-amber-900">
                <AlertTriangle className="w-4 h-4 text-amber-700 shrink-0 mt-0.5" />
                <span>{selectedEndpoint.billableNote}</span>
              </div>
            )}

            {/* Request Parameters Table */}
            <div className="mb-6">
              <h3 className="text-xs font-semibold uppercase tracking-wider text-slate-500 mb-2.5">
                Request Parameters
              </h3>
              {selectedEndpoint.parameters.length === 0 ? (
                <div className="p-3 bg-slate-50 border border-slate-200 rounded-md text-xs text-slate-600">
                  No body or query parameters required for this endpoint.
                </div>
              ) : (
                <div className="border border-slate-200 rounded-md overflow-hidden">
                  <table className="w-full text-left border-collapse text-xs">
                    <thead className="bg-slate-50 border-b border-slate-200 text-slate-600">
                      <tr>
                        <th className="py-2 px-3 font-semibold">Field</th>
                        <th className="py-2 px-3 font-semibold">Type</th>
                        <th className="py-2 px-3 font-semibold">Description</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-200">
                      {selectedEndpoint.parameters.map((p) => (
                        <tr key={p.name}>
                          <td className="py-2.5 px-3 font-mono font-semibold text-slate-900 align-top">
                            {p.name}
                            {p.required && (
                              <span className="ml-1.5 text-[10px] font-sans font-semibold text-red-600">required</span>
                            )}
                            <div className="text-[10px] font-sans text-slate-400 uppercase mt-0.5">{p.location}</div>
                          </td>
                          <td className="py-2.5 px-3 font-mono text-slate-600 align-top">{p.type}</td>
                          <td className="py-2.5 px-3 text-slate-600 align-top">
                            {p.description}
                            <div className="mt-1 font-mono text-[11px] text-slate-500">Example: {p.example}</div>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </div>

            {/* Response Schema Table */}
            <div>
              <h3 className="text-xs font-semibold uppercase tracking-wider text-slate-500 mb-2.5">
                Response Schema Fields
              </h3>
              <div className="border border-slate-200 rounded-md overflow-hidden">
                <table className="w-full text-left border-collapse text-xs">
                  <thead className="bg-slate-50 border-b border-slate-200 text-slate-600">
                    <tr>
                      <th className="py-2 px-3 font-semibold">Property</th>
                      <th className="py-2 px-3 font-semibold">Type</th>
                      <th className="py-2 px-3 font-semibold">Description</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-200">
                    {selectedEndpoint.responseFields.map((rf) => (
                      <tr key={rf.name}>
                        <td className="py-2 px-3 font-mono font-semibold text-slate-900">{rf.name}</td>
                        <td className="py-2 px-3 font-mono text-slate-600">{rf.type}</td>
                        <td className="py-2 px-3 text-slate-600">{rf.description}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          </section>

          {/* Gateway Health Status */}
          <section id="gateway-status" className="bg-white border border-slate-200 rounded-lg p-6 scroll-mt-20">
            <div className="flex items-center justify-between gap-3 mb-4">
              <div>
                <h2 className="text-lg font-bold text-slate-900">Real Gateway Availability</h2>
                <p className="text-xs text-slate-600">
                  Live telemetry reported by <code className="font-mono">/api/v1/providers/status</code>.
                </p>
              </div>
              {statusLoading && <span className="text-xs text-slate-500">Checking rails...</span>}
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              {gatewayStatuses.map((gw) => (
                <div key={gw.service} className="p-3.5 border border-slate-200 rounded-md bg-slate-50/50">
                  <div className="flex items-center justify-between gap-2 mb-1.5">
                    <span className="text-xs font-semibold text-slate-900">{gw.label}</span>
                    <span
                      className={`px-2 py-0.5 text-[10px] font-mono font-bold rounded border ${
                        gw.status === "OPERATIONAL"
                          ? "bg-emerald-50 text-emerald-800 border-emerald-200"
                          : "bg-amber-50 text-amber-800 border-amber-200"
                      }`}
                    >
                      {gw.status}
                    </span>
                  </div>
                  <div className="flex items-center justify-between text-[11px] text-slate-600 tabular-nums">
                    <span>Active gateways: {gw.activeGateways}</span>
                    <span>
                      {gw.observedAvgLatencyMs !== null
                        ? `${gw.observedAvgLatencyMs}ms (${gw.observedSuccessRate})`
                        : "Ready (no recent calls)"}
                    </span>
                  </div>
                </div>
              ))}
            </div>
          </section>

          {/* Security, Idempotency & Webhooks */}
          <section id="security-webhooks" className="bg-white border border-slate-200 rounded-lg p-6 space-y-5 scroll-mt-20">
            <div>
              <h2 className="text-lg font-bold text-slate-900 mb-1">Security, Idempotency & Webhooks</h2>
              <p className="text-xs text-slate-600">
                Production hardening guidelines for integrating reliably with SmartLink NG.
              </p>
            </div>

            <div className="space-y-3 text-xs text-slate-700 leading-relaxed">
              <div className="p-3.5 bg-slate-50 border border-slate-200 rounded-md">
                <div className="font-semibold text-slate-900 mb-1">1. Per-User API Keys & Account Isolation</div>
                <p>
                  Sign in to your SmartLink NG account and open <strong>Account Dashboard → Developer API Keys</strong> to view or rotate your personal{" "}
                  <code className="font-mono bg-white px-1 py-0.5 border border-slate-200 rounded">sk_live_...</code> key and{" "}
                  <code className="font-mono bg-white px-1 py-0.5 border border-slate-200 rounded">whsec_...</code> secret. Every key is strictly scoped to its owner's wallet balance, NUBAN funding accounts, transaction lookups, and PDF slips—cross-account access is rejected with HTTP <code className="font-mono">403 FORBIDDEN</code>.
                </p>
              </div>

              <div className="p-3.5 bg-slate-50 border border-slate-200 rounded-md">
                <div className="font-semibold text-slate-900 mb-1">2. Idempotency Protection (X-Idempotency-Key)</div>
                <p>
                  Pass a unique <code className="font-mono bg-white px-1 py-0.5 border border-slate-200 rounded">X-Idempotency-Key</code> header (1–128 alphanumeric/dash characters) on all billable{" "}
                  <code className="font-mono">POST</code> requests. Safe retries with the same key return the stored transaction result instead of creating duplicate debits.
                </p>
              </div>

              <div className="p-3.5 bg-slate-50 border border-slate-200 rounded-md">
                <div className="font-semibold text-slate-900 mb-1">3. HMAC-SHA512 Webhook Verification</div>
                <p className="mb-2">
                  When configured in your Developer Dashboard, SmartLink delivers signed HTTPS{" "}
                  <code className="font-mono">POST</code> webhooks containing{" "}
                  <code className="font-mono">X-SmartLink-Signature</code> and{" "}
                  <code className="font-mono">X-SmartLink-Event</code> headers. Verify signatures using your{" "}
                  <code className="font-mono">whsec_...</code> secret with constant-time comparison:
                </p>
                <pre className="p-3 rounded bg-slate-900 text-slate-100 font-mono text-[11px] overflow-x-auto">
{`const crypto = require("crypto");
const expected = crypto
  .createHmac("sha512", process.env.SMARTLINK_WEBHOOK_SECRET)
  .update(rawRequestBody, "utf8")
  .digest("hex");

const valid = crypto.timingSafeEqual(
  Buffer.from(req.headers["x-smartlink-signature"], "utf8"),
  Buffer.from(expected, "utf8")
);`}
                </pre>
              </div>

              <div className="p-3.5 bg-slate-50 border border-slate-200 rounded-md">
                <div className="font-semibold text-slate-900 mb-1">4. Rate Limits & Client Timeouts</div>
                <p>
                  All <code className="font-mono">/api/v1/*</code> routes allow up to <strong>120 requests per minute</strong> per client IP (standard <code className="font-mono">RateLimit-*</code> headers returned). Configure HTTP client timeouts to at least <strong>30 seconds</strong> for upstream NIMC/NIBSS/DISCO latency and automatic cold-start wakeups.
                </p>
              </div>

              <div className="p-3.5 bg-slate-50 border border-slate-200 rounded-md">
                <div className="font-semibold text-slate-900 mb-1">5. Raw Registry Forwarding & Overlaid PDF Slips</div>
                <p className="mb-1.5">
                  By default, all identity and KYB endpoints (<code className="font-mono">NIN</code>, <code className="font-mono">vNIN</code>, <code className="font-mono">BVN</code>, <code className="font-mono">CAC</code>, <code className="font-mono">TIN</code>, <code className="font-mono">NUBAN</code>, <code className="font-mono">Voter's Card</code>, <code className="font-mono">Driver's License</code>) return clean normalized JSON fields. Pass{" "}
                  <code className="font-mono bg-white px-1 py-0.5 border border-slate-200 rounded">"includeRawData": true</code> in your POST body to also receive the full sanitized upstream registry response inside{" "}
                  <code className="font-mono bg-white px-1 py-0.5 border border-slate-200 rounded">data.rawProviderData</code>.
                </p>
                <p>
                  When <code className="font-mono bg-white px-1 py-0.5 border border-slate-200 rounded">"generateSlip": true</code> is passed for NIN, vNIN, or BVN, the API stores a persistent slip record and returns <code className="font-mono">data.slipUrl</code>. Requesting{" "}
                  <code className="font-mono">GET /api/v1/slips/:slipId/pdf</code> dynamically overlays the verified portrait, demographics, formatted ID numbers, diagonal security watermark, and verifiable QR code onto the official slip/card template before streaming <code className="font-mono">application/pdf</code>.
                </p>
              </div>
            </div>

            <div>
              <h3 className="text-xs font-semibold uppercase tracking-wider text-slate-500 mb-2.5">
                Webhook Events (X-SmartLink-Event)
              </h3>
              <div className="border border-slate-200 rounded-md overflow-hidden">
                <table className="w-full text-left border-collapse text-xs">
                  <thead className="bg-slate-50 border-b border-slate-200 text-slate-600">
                    <tr>
                      <th className="py-2 px-3 font-semibold">Event Name</th>
                      <th className="py-2 px-3 font-semibold">Trigger Condition</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-200">
                    {WEBHOOK_EVENTS.map((ev) => (
                      <tr key={ev.event}>
                        <td className="py-2 px-3 font-mono font-semibold text-slate-900">{ev.event}</td>
                        <td className="py-2 px-3 text-slate-600">{ev.trigger}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>

            <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
              <div>
                <h3 className="text-xs font-semibold uppercase tracking-wider text-slate-500 mb-2.5">
                  Supported DISCO Codes
                </h3>
                <div className="border border-slate-200 rounded-md overflow-hidden">
                  <table className="w-full text-left border-collapse text-xs">
                    <thead className="bg-slate-50 border-b border-slate-200 text-slate-600">
                      <tr>
                        <th className="py-2 px-3 font-semibold">Code</th>
                        <th className="py-2 px-3 font-semibold">Distribution Company</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-200">
                      {DISCO_CODES.map((d) => (
                        <tr key={d.code}>
                          <td className="py-1.5 px-3 font-mono font-semibold text-slate-900">{d.code}</td>
                          <td className="py-1.5 px-3 text-slate-600">{d.name}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>

              <div>
                <h3 className="text-xs font-semibold uppercase tracking-wider text-slate-500 mb-2.5">
                  Common CBN Bank Codes
                </h3>
                <div className="border border-slate-200 rounded-md overflow-hidden">
                  <table className="w-full text-left border-collapse text-xs">
                    <thead className="bg-slate-50 border-b border-slate-200 text-slate-600">
                      <tr>
                        <th className="py-2 px-3 font-semibold">Code</th>
                        <th className="py-2 px-3 font-semibold">Financial Institution</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-200">
                      {BANK_CODES.map((b) => (
                        <tr key={b.code}>
                          <td className="py-1.5 px-3 font-mono font-semibold text-slate-900 tabular-nums">{b.code}</td>
                          <td className="py-1.5 px-3 text-slate-600">{b.name}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            </div>

            <div>
              <h3 className="text-xs font-semibold uppercase tracking-wider text-slate-500 mb-2.5">
                Standard HTTP Status & Error Codes
              </h3>
              <div className="border border-slate-200 rounded-md overflow-hidden">
                <table className="w-full text-left border-collapse text-xs">
                  <thead className="bg-slate-50 border-b border-slate-200 text-slate-600">
                    <tr>
                      <th className="py-2 px-3 font-semibold">Code</th>
                      <th className="py-2 px-3 font-semibold">Error Symbol</th>
                      <th className="py-2 px-3 font-semibold">Resolution</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-200">
                    {ERROR_CODES.map((ec) => (
                      <tr key={ec.code}>
                        <td className="py-2 px-3 font-mono font-bold text-slate-900 tabular-nums">{ec.code}</td>
                        <td className="py-2 px-3 font-mono text-slate-700">{ec.symbol}</td>
                        <td className="py-2 px-3 text-slate-600">{ec.meaning}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          </section>
        </main>

        {/* Right Sticky Code & Live API Explorer */}
        <aside className="lg:col-span-12 xl:col-span-5 xl:sticky xl:top-20 space-y-4">
          {/* Code Examples Terminal */}
          <div className="bg-[#0B1120] text-slate-100 border border-slate-800 rounded-lg overflow-hidden shadow-sm">
            <div className="px-4 py-2.5 bg-slate-900/90 border-b border-slate-800 flex items-center justify-between gap-2">
              <div className="flex items-center gap-1.5 overflow-x-auto">
                {(["curl", "node", "python", "php", "go"] as const).map((lang) => (
                  <button
                    key={lang}
                    type="button"
                    onClick={() => setCodeLang(lang)}
                    className={`px-2.5 py-1 text-[11px] font-mono font-semibold rounded transition-colors ${
                      codeLang === lang
                        ? "bg-blue-600 text-white"
                        : "text-slate-400 hover:text-slate-200 hover:bg-slate-800"
                    }`}
                  >
                    {lang === "curl" ? "cURL" : lang === "node" ? "Node.js" : lang.toUpperCase()}
                  </button>
                ))}
              </div>
              <button
                type="button"
                onClick={handleCopySnippet}
                className="inline-flex items-center gap-1 px-2.5 py-1 text-[11px] font-medium text-slate-300 hover:text-white bg-slate-800 hover:bg-slate-700 rounded border border-slate-700 shrink-0"
              >
                {copiedCode ? <Check className="w-3 h-3 text-emerald-400" /> : <Copy className="w-3 h-3" />}
                {copiedCode ? "Copied" : "Copy"}
              </button>
            </div>
            <pre className="p-4 text-[12px] font-mono leading-relaxed text-slate-200 overflow-x-auto max-h-72">
              {codeSnippet}
            </pre>
          </div>

          {/* Live API Explorer */}
          <div className="bg-[#0B1120] text-slate-100 border border-slate-800 rounded-lg overflow-hidden shadow-sm">
            <div className="px-4 py-3 bg-slate-900/90 border-b border-slate-800 flex items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <Terminal className="w-4 h-4 text-emerald-400" />
                <span className="text-xs font-semibold tracking-tight text-white">Live API Explorer</span>
              </div>
              <span className="text-[11px] font-mono text-slate-400">https://smartlinkng.com.ng</span>
            </div>

            <div className="p-4 space-y-3.5 text-xs">
              {/* API Key Input */}
              {selectedEndpoint.requiresAuth && (
                <div>
                  <div className="flex items-center justify-between mb-1.5">
                    <label className="font-medium text-slate-300">Authorization Bearer Key</label>
                    {onNavigateToDashboardApiKeys && (
                      <button
                        type="button"
                        onClick={onNavigateToDashboardApiKeys}
                        className="text-[11px] text-blue-400 hover:text-blue-300"
                      >
                        Open Dashboard Keys
                      </button>
                    )}
                  </div>
                  <div className="relative">
                    <input
                      type={showApiKey ? "text" : "password"}
                      value={apiKeyInput}
                      onChange={(e) => setApiKeyInput(e.target.value)}
                      placeholder="sk_live_..."
                      autoComplete="off"
                      className="w-full pr-9 pl-3 py-2 bg-slate-900 border border-slate-700 rounded-md font-mono text-xs text-white placeholder:text-slate-500 focus:outline-none focus:border-blue-500"
                    />
                    <button
                      type="button"
                      onClick={() => setShowApiKey((v) => !v)}
                      className="absolute right-2.5 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-200"
                      aria-label={showApiKey ? "Hide API key" : "Show API key"}
                    >
                      {showApiKey ? <EyeOff className="w-3.5 h-3.5" /> : <Eye className="w-3.5 h-3.5" />}
                    </button>
                  </div>
                </div>
              )}

              {/* Path / Query Inputs */}
              {(selectedEndpoint.path.includes(":reference") || selectedEndpoint.path.includes(":slipId")) && (
                <div>
                  <label className="block font-medium text-slate-300 mb-1.5">
                    {selectedEndpoint.path.includes(":slipId") ? "Path Parameter (:slipId)" : "Path Parameter (:reference)"}
                  </label>
                  <input
                    type="text"
                    value={pathParamInput}
                    onChange={(e) => setPathParamInput(e.target.value)}
                    className="w-full px-3 py-2 bg-slate-900 border border-slate-700 rounded-md font-mono text-xs text-white focus:outline-none focus:border-blue-500"
                  />
                </div>
              )}

              {selectedEndpoint.method === "GET" && selectedEndpoint.parameters.some((p) => p.location === "query") && (
                <div>
                  <label className="block font-medium text-slate-300 mb-1.5">Query String</label>
                  <input
                    type="text"
                    value={queryInput}
                    onChange={(e) => setQueryInput(e.target.value)}
                    placeholder="network=MTN"
                    className="w-full px-3 py-2 bg-slate-900 border border-slate-700 rounded-md font-mono text-xs text-white focus:outline-none focus:border-blue-500"
                  />
                </div>
              )}

              {/* Optional Idempotency Key */}
              {selectedEndpoint.supportsIdempotency && (
                <div>
                  <div className="flex items-center justify-between mb-1.5">
                    <label className="font-medium text-slate-300">X-Idempotency-Key (Optional)</label>
                    <button
                      type="button"
                      onClick={() => setIdempotencyKey(`req_${Date.now().toString(36)}`)}
                      className="text-[11px] text-blue-400 hover:text-blue-300"
                    >
                      Generate
                    </button>
                  </div>
                  <input
                    type="text"
                    value={idempotencyKey}
                    onChange={(e) => setIdempotencyKey(e.target.value)}
                    placeholder="e.g. order_987654"
                    className="w-full px-3 py-2 bg-slate-900 border border-slate-700 rounded-md font-mono text-xs text-white placeholder:text-slate-500 focus:outline-none focus:border-blue-500"
                  />
                </div>
              )}

              {/* Request Body */}
              {selectedEndpoint.method === "POST" && (
                <div>
                  <div className="flex items-center justify-between mb-1.5">
                    <label className="font-medium text-slate-300">JSON Request Body</label>
                    <button
                      type="button"
                      onClick={() =>
                        setPayloadText(
                          selectedEndpoint.defaultPayload ? JSON.stringify(selectedEndpoint.defaultPayload, null, 2) : "{}"
                        )
                      }
                      className="inline-flex items-center gap-1 text-[11px] text-slate-400 hover:text-slate-200"
                    >
                      <RotateCcw className="w-3 h-3" />
                      Reset
                    </button>
                  </div>
                  <textarea
                    rows={6}
                    value={payloadText}
                    onChange={(e) => setPayloadText(e.target.value)}
                    spellCheck={false}
                    className="w-full p-3 bg-slate-900 border border-slate-700 rounded-md font-mono text-xs text-emerald-300 focus:outline-none focus:border-blue-500"
                  />
                </div>
              )}

              <button
                type="button"
                disabled={isExecuting}
                onClick={handleExecuteLiveRequest}
                className="w-full py-2.5 px-4 rounded-md bg-blue-600 hover:bg-blue-700 disabled:opacity-60 text-white font-semibold text-xs inline-flex items-center justify-center gap-2 transition-colors"
              >
                <Play className="w-3.5 h-3.5" />
                {isExecuting
                  ? "Sending Request..."
                  : selectedEndpoint.method === "POST" && selectedEndpoint.billableNote
                  ? "Send Live Billable Request"
                  : `Send ${selectedEndpoint.method} Request`}
              </button>

              {/* Live Response Viewer */}
              {liveResult && (
                <div className="pt-2 border-t border-slate-800 space-y-2.5">
                  <div className="flex items-center justify-between text-[11px] tabular-nums">
                    <div className="flex items-center gap-2">
                      <span
                        className={`px-2 py-0.5 font-mono font-bold rounded border ${
                          liveResult.status >= 200 && liveResult.status < 300
                            ? "bg-emerald-950/70 text-emerald-300 border-emerald-700"
                            : "bg-red-950/70 text-red-300 border-red-700"
                        }`}
                      >
                        HTTP {liveResult.status}
                      </span>
                      <span className="text-slate-400">{liveResult.durationMs}ms</span>
                    </div>
                    <button
                      type="button"
                      onClick={handleCopyResponse}
                      className="inline-flex items-center gap-1 text-slate-300 hover:text-white"
                    >
                      {copiedResponse ? <Check className="w-3 h-3 text-emerald-400" /> : <Copy className="w-3 h-3" />}
                      {copiedResponse ? "Copied" : "Copy JSON"}
                    </button>
                  </div>

                  {returnedSlipUrl && (
                    <button
                      type="button"
                      disabled={downloadingSlip}
                      onClick={() => handleDownloadSlip(returnedSlipUrl)}
                      className="w-full py-2 px-3 rounded-md bg-emerald-700 hover:bg-emerald-600 text-white text-xs font-semibold inline-flex items-center justify-center gap-2"
                    >
                      <Download className="w-3.5 h-3.5" />
                      {downloadingSlip ? "Downloading PDF..." : "Download Official PDF Slip"}
                    </button>
                  )}

                  <pre className="p-3 bg-slate-950 border border-slate-800 rounded-md font-mono text-[11px] text-slate-200 overflow-x-auto max-h-80">
                    {JSON.stringify(liveResult.body, null, 2)}
                  </pre>
                </div>
              )}
            </div>
          </div>
        </aside>
      </div>

      {/* Footer */}
      <footer className="border-t border-slate-200 bg-white mt-12 py-6">
        <div className="max-w-[1440px] mx-auto px-4 sm:px-6 flex flex-col sm:flex-row items-center justify-between gap-4 text-xs text-slate-500">
          <div className="flex items-center gap-2">
            <Building2 className="w-4 h-4 text-slate-400" />
            <span>Smart Link Computer Business Solutions Ltd · https://smartlinkng.com.ng</span>
          </div>
          <div className="flex items-center gap-4">
            <a href="/api/v1/openapi.json" className="hover:text-slate-900">
              OpenAPI Spec
            </a>
            <a href="/api/v1/postman.json" className="hover:text-slate-900">
              Postman Collection
            </a>
            {onNavigateLegal && (
              <button type="button" onClick={() => onNavigateLegal("privacy")} className="hover:text-slate-900">
                Privacy & Terms
              </button>
            )}
          </div>
        </div>
      </footer>
    </div>
  );
};

export default ApiDocsPublicView;
