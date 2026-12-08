/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import { Request } from "express";
import { readDB } from "../db";

export interface SEOMetadata {
  title: string;
  description: string;
  keywords: string;
  canonicalUrl: string;
  ogType: string;
  ogImage: string;
  ogImageWidth: number;
  ogImageHeight: number;
  ogImageAlt: string;
  twitterCard: "summary" | "summary_large_image";
  structuredData?: object;
  crawlableContentHtml?: string;
  noIndex?: boolean;
}

const DEFAULT_TITLE = "Smart Link NG | NIN, BVN, CAC, SCUML, Affidavits, Bills, Data & Web Portal in Nigeria";
const DEFAULT_DESCRIPTION = "SmartLink NG (Smart Link Computer Business, CAC RC 9347502) provides NIN verification, phone & demographic NIN/BVN lookups, NIN/BVN slips & plastic CR80 ID cards, CAC company registration & verification, SCUML certificates, Federal High Court affidavits, airtime & data purchase, electricity tokens, Cable TV, exam PINs, custom website design, and public REST APIs in Nigeria.";
const DEFAULT_KEYWORDS = "Smart Link NG, SmartLink Nigeria, Smart Link Computer Business, CAC RC 9347502, NIN Verification Nigeria, NIN Slip, NIN Plastic ID Card, NIN Search by Phone, NIN Demographic Search, BVN Verification, BVN Slip, BVN Demographic, BVN Phone Search, Federal High Court Affidavit, CAC Registration, CAC Verification, SCUML Registration, Website Creation Nigeria, Bill Payment Website, Airtime VTU, Cheap SME Data, Electricity Disco Tokens, WAEC NECO JAMB PINs, Nigerian Fintech REST API";
const DEFAULT_DOMAIN = "https://smartlinkng.com.ng";

export function resolveSEOMetadata(req: Request): SEOMetadata {
  let db: any = {};
  try {
    db = readDB();
  } catch (err) {
    // fallback gracefully
  }

  const branding = db?.brandingSettings || db?.branding_settings || {};
  const siteName = branding.siteName || "Smart Link NG";
  const siteDescription = branding.siteDescription || branding.description || DEFAULT_DESCRIPTION;

  // Resolve Host / Base URL
  const host = req.headers["x-forwarded-host"] || req.headers.host || "smartlinkng.com.ng";
  const protocol = req.headers["x-forwarded-proto"] || req.protocol || "https";
  const origin = host.includes("localhost") || host.includes("127.0.0.1") || host.includes("ais-")
    ? `${protocol}://${host}`
    : DEFAULT_DOMAIN;

  const rawPath = (req.originalUrl || req.url || "/").split("?")[0].toLowerCase();
  const canonicalUrl = `${origin}${rawPath === "/" ? "" : rawPath}`;
  const ogImageUrl = `${origin}/og-image.jpg`;

  let title = `${siteName} | NIN, BVN, CAC, SCUML, Bills & Data Portal in Nigeria`;
  let description = siteDescription;
  let keywords = DEFAULT_KEYWORDS;
  const ogType = "website";
  let crawlableContentHtml = "";

  // 1. API Documentation & Developer Portal
  if (rawPath === "/api-docs" || rawPath === "/developer-api" || rawPath === "/docs" || rawPath.startsWith("/api-docs/")) {
    title = `Public Developer REST API Documentation & OpenAPI 3.0 Spec | ${siteName}`;
    description = "Public OpenAPI 3.0 REST API documentation for SmartLink NG (Smart Link Computer Business, CAC RC 9347502): NIN/vNIN/BVN/CAC/TIN/NUBAN KYC verification, printable PDF slips, data bundles, airtime VTU, electricity tokens, Cable TV, and virtual accounts.";
    keywords = "Fintech API Nigeria, NIN API, BVN verification API, CAC API, VTU API documentation, bill payment API, OpenAPI 3.0 Nigeria, developer portal";
    crawlableContentHtml = `
      <main style="max-width: 900px; margin: 0 auto; padding: 40px 20px; font-family: system-ui, sans-serif;">
        <h1>SmartLink NG Developer REST API &amp; OpenAPI 3.0 Documentation</h1>
        <p>Operated by <strong>Smart Link Computer Business (CAC RC 9347502)</strong>. SmartLink NG exposes public, machine-readable API specifications with zero secrets or credentials revealed. Authenticated execution requires Bearer API keys generated inside an account.</p>
        <h2>Public Discovery Endpoints (Unauthenticated, Read-Only)</h2>
        <ul>
          <li><strong>GET /openapi.json</strong> (or <code>/api/v1/openapi.json</code>): OpenAPI 3.0.3 specification.</li>
          <li><strong>GET /api/v1/postman.json</strong>: Postman v2.1 collection.</li>
          <li><strong>GET /api/v1/services</strong>: Live service catalog and public retail Naira pricing schedule.</li>
          <li><strong>GET /api/v1/providers/status</strong>: Live gateway operational readiness and latency metrics.</li>
          <li><strong>GET /api/v1/vtu/data/plans</strong> &amp; <strong>GET /api/v1/bills/cable/plans</strong>: Live data bundles and Cable TV bouquets.</li>
        </ul>
        <h2>Authenticated Execution Endpoints</h2>
        <ul>
          <li><strong>POST /api/v1/nin/verify</strong> &amp; <strong>POST /api/v1/vnin/verify</strong>: NIN &amp; vNIN verification plus downloadable PDF slips (<code>GET /api/v1/slips/:slipId/pdf</code>).</li>
          <li><strong>POST /api/v1/bvn/verify</strong>: Bank Verification Number validation and digital BVN slip/card output.</li>
          <li><strong>POST /api/v1/cac/verify</strong>, <strong>POST /api/v1/tin/verify</strong>, <strong>POST /api/v1/bank/resolve</strong>, <strong>POST /api/v1/voters-card/verify</strong>, &amp; <strong>POST /api/v1/drivers-license/verify</strong>.</li>
          <li><strong>POST /api/v1/vtu/data</strong> &amp; <strong>POST /api/v1/vtu/airtime</strong>: Telecom data bundle and airtime disbursement.</li>
          <li><strong>POST /api/v1/bills/electricity/verify</strong> &amp; <strong>POST /api/v1/bills/electricity/pay</strong>: Prepaid 20-digit STS tokens and postpaid Disco bills across all 12 Nigerian Discos.</li>
          <li><strong>POST /api/v1/bills/cable/verify</strong> &amp; <strong>POST /api/v1/bills/cable/pay</strong>: DStv, GOtv, StarTimes, and Showmax subscriptions.</li>
          <li><strong>GET /api/v1/wallet/balance</strong>, <strong>POST /api/v1/wallet/virtual-account</strong>, &amp; <strong>GET /api/v1/transactions/:reference</strong>.</li>
        </ul>
        <h2>Security Controls</h2>
        <p>Requests use <code>Authorization: Bearer sk_live_...</code> over TLS 1.3, support <code>X-Idempotency-Key</code> replay protection, verify merchant webhooks via <code>HMAC-SHA512</code>, and automatically reverse wallet debits if upstream delivery fails.</p>
        <p><a href="/compliance">Review Regulatory Compliance &amp; CAC RC 9347502 Disclosures</a></p>
      </main>
    `;
  }
  // 2. Utility Bills & VTU
  else if (rawPath === "/bills" || rawPath === "/bill-payment" || rawPath === "/electricity" || rawPath === "/data" || rawPath === "/cable-tv" || rawPath === "/exam-pins" || rawPath === "/vtu") {
    title = `Airtime VTU, Data Purchase, Electricity Disco Tokens, Cable TV & Exam PINs | ${siteName}`;
    description = "Automated Nigerian utility payments and telecom VTU: prepaid & postpaid electricity tokens for all 12 Discos, cheap SME/corporate data bundles & airtime, DStv/GOtv/StarTimes/Showmax, State Water bills, Bulk SMS, WAEC/NECO/JAMB/NABTEB PINs, and NYSC services.";
    keywords = "Electricity payment Nigeria, buy data Nigeria, airtime VTU, MTN SME data, Airtel Glo 9mobile data, DSTV GOtv StarTimes renewal, IKEDC EKEDC AEDC IBEDC EEDC token, WAEC scratch card, NECO token, JAMB ePIN, Bulk SMS Nigeria";
    crawlableContentHtml = `
      <main style="max-width: 900px; margin: 0 auto; padding: 40px 20px; font-family: system-ui, sans-serif;">
        <h1>Electricity Tokens, Airtime, Mobile Data, Cable TV &amp; Exam PINs in Nigeria</h1>
        <p>SmartLink NG (operated by Smart Link Computer Business, CAC RC 9347502) provides automated digital utility settlement, telecom top-ups, and exam PIN delivery with instant wallet reversals on failed fulfillment.</p>
        <h2>Supported Electricity Distribution Companies (12 Discos)</h2>
        <p>Ikeja Electric (IKEDC), Eko Electricity (EKEDC), Abuja Electricity (AEDC), Ibadan Electricity (IBEDC), Kaduna Electric (KAEDCO), Enugu Electricity (EEDC), Port Harcourt Electric (PHED), Jos Electricity (JEDC), Kano Electricity (KEDCO), Benin Electricity (BEDC), Yola Electricity (YEDC), and Aba Power (APLE).</p>
        <h2>Airtime, Cheap SME &amp; Corporate Data Bundles &amp; Bulk SMS</h2>
        <p>Instant airtime recharge, 30-day SME and corporate data plans on MTN, Airtel, Glo, and 9mobile, plus DND-bypassing Corporate Bulk SMS messaging.</p>
        <h2>Cable TV, State Water &amp; Exam PINs</h2>
        <p>Renew DStv, GOtv, StarTimes, and Showmax subscriptions, pay State Water Board bills, buy WAEC, NECO, JAMB UTME, and NABTEB result PINs, and access NYSC Call-Up, Green Card, and Senate List services.</p>
        <p><a href="/explore-services">Explore All Services</a></p>
      </main>
    `;
  }
  // 3. Regulatory Compliance
  else if (rawPath === "/compliance" || rawPath === "/legal/compliance") {
    title = `Regulatory Compliance, CAC RC 9347502 & Governance Framework | ${siteName}`;
    description = "Verifiable corporate registration (Smart Link Computer Business, CAC RC 9347502), brand nomenclature disclosure, NDPA 2023 alignment, AML/CFT controls, and third-party gateway disclosures.";
    keywords = "SmartLink compliance, Smart Link Computer Business, CAC RC 9347502, NDPA 2023 compliance Nigeria, AML CFT policy, SCUML compliance, CAC corporate registration";
    crawlableContentHtml = `
      <main style="max-width: 900px; margin: 0 auto; padding: 40px 20px; font-family: system-ui, sans-serif;">
        <h1>Regulatory Compliance &amp; Verifiable Corporate Disclosure</h1>
        <p><strong>Registered Entity:</strong> Smart Link Computer Business (Corporate Affairs Commission Registration Number: <strong>CAC RC 9347502</strong>). Public digital services, APIs, and mobile interfaces operate under the trade names <strong>SmartLink NG</strong> and <strong>Smart Link Nigeria</strong> (<code>smartlinkng.com.ng</code>) for concise web domain accessibility and mobile formatting readability.</p>
        <h2>Independent Third-Party Facilitator Notice</h2>
        <p>SmartLink NG is an independent third-party technology platform and is not directly affiliated with or directly connected to NIMC, NIBSS, CAC, FRSC, or FIRS. Verification lookups and bill settlements are routed through authorized third-party API portals.</p>
        <h2>Data Protection (NDPA 2023 &amp; NDPR)</h2>
        <p>All identity verifications (NIN, BVN, CAC, TIN) are processed exclusively under lawful grounds of data subject consent or contractual necessity, audited with immutable timestamps, and overseen by our Data Protection Officer (<code>Smartlinkcomputerbusiness@gmail.com</code>).</p>
        <h2>Banking &amp; Settlement Partnerships</h2>
        <p>Dedicated virtual accounts and stored-value wallet infrastructure operate in technical collaboration with CBN-licensed financial institutions and regulated payment switches.</p>
      </main>
    `;
  }
  // 4. Security Architecture
  else if (rawPath === "/security" || rawPath === "/legal/security") {
    title = `Security Architecture, Cryptography & Responsible Disclosure | ${siteName}`;
    description = "Review TLS 1.3 encryption, AES-256 storage protection, Bearer API authentication, HMAC-SHA512 webhooks, idempotency controls, and RFC 9116 vulnerability reporting.";
    keywords = "SmartLink security, data protection Nigeria, TLS 1.3 encryption, AES-256 encryption, HMAC-SHA512 webhooks, security.txt";
    crawlableContentHtml = `
      <main style="max-width: 900px; margin: 0 auto; padding: 40px 20px; font-family: system-ui, sans-serif;">
        <h1>SmartLink NG Security Architecture &amp; Controls</h1>
        <p>Operated by Smart Link Computer Business (CAC RC 9347502), SmartLink NG protects customer identities, wallet ledgers, and API traffic through layered cryptographic and access controls.</p>
        <h2>Cryptographic &amp; API Safeguards</h2>
        <p>All traffic uses TLS 1.3 / TLS 1.2 with HSTS. Sensitive metadata at rest is encrypted with AES-256, passwords use salted cryptographic hashing, APIs enforce Bearer keys and <code>X-Idempotency-Key</code> replay guards, and merchant webhooks are signed with <code>HMAC-SHA512</code>.</p>
        <h2>Vulnerability Reporting</h2>
        <p>Responsible security disclosure policy is published at <a href="/.well-known/security.txt">/.well-known/security.txt</a> and <a href="mailto:Smartlinkcomputerbusiness@gmail.com">Smartlinkcomputerbusiness@gmail.com</a>.</p>
      </main>
    `;
  }
  // 5. Service Level Agreement (SLA)
  else if (rawPath === "/sla" || rawPath === "/legal/sla") {
    title = `Service Level Agreement (SLA) & Uptime Targets | ${siteName}`;
    description = "Review SmartLink NG's 99.9% core operational uptime target, VTU/token processing benchmarks, developer API latency targets, and support escalation timelines.";
    keywords = "SmartLink SLA, uptime target, fintech SLA Nigeria, API latency benchmark, customer support matrix";
    crawlableContentHtml = `
      <main style="max-width: 900px; margin: 0 auto; padding: 40px 20px; font-family: system-ui, sans-serif;">
        <h1>SmartLink NG Service Level Agreement (SLA)</h1>
        <p>SmartLink NG targets 99.9% core operational availability across web portal access, virtual account processing, and developer REST APIs.</p>
        <h2>Processing Benchmarks &amp; Support Escalation</h2>
        <p>Data top-ups, Disco meter tokens, and identity slip PDFs are dispatched electronically within seconds under normal upstream availability. Automated multi-gateway failover and real-time wallet reversals apply to failed upstream deliveries.</p>
      </main>
    `;
  }
  // 6. Explore Services Catalog
  else if (rawPath === "/explore-services" || rawPath === "/services") {
    title = `Explore All 35+ Digital, Identity, CAC, Affidavit, Bills & Web Services | ${siteName}`;
    description = "Browse every SmartLink NG service (Smart Link Computer Business, CAC RC 9347502): NIN & BVN verification, phone & demographic search, retrieval, regular/basic/normal/premium CR80 ID cards, CAC Registration & Verification, SCUML, Federal High Court Affidavits, Passport booking, Airtime/Data, Electricity, Cable TV, WAEC/NECO/JAMB/NABTEB, NYSC, Custom Website Creation, and REST APIs.";
    keywords = "SmartLink services, NIN regular slip, NIN basic card, NIN normal card, NIN premium card, NIN phone search, NIN demographic search, BVN card, BVN phone search, Federal High Court Affidavit, CAC registration, SCUML registration, website creation Nigeria, bill payment website, developer API Nigeria";
    crawlableContentHtml = `
      <main style="max-width: 900px; margin: 0 auto; padding: 40px 20px; font-family: system-ui, sans-serif;">
        <h1>Complete SmartLink NG Digital &amp; Verification Services Catalog</h1>
        <p>Operated by <strong>Smart Link Computer Business (CAC RC 9347502)</strong>. Explore automated Nigerian identity lookups, slip &amp; card printing, corporate CAC/SCUML filings, Federal High Court e-Affidavits, utility &amp; telecom VTU payments, exam PINs, and custom web/portal development.</p>
        <h2>Identity, NIN &amp; BVN Services</h2>
        <ul>
          <li><strong>NIN Services:</strong> NIN verification, 16-char Virtual NIN (vNIN), NIN search by phone number, NIN search by demographics, NIN retrieval, NIN validation, IPE clearance, NIN modification &amp; personalization, Regular Slip, Basic Card, Normal/Standard Slip, Green &amp; White Card, Thermal POS Slip, and Premium Plastic CR80 ID Card.</li>
          <li><strong>BVN Services:</strong> BVN verification, BVN demographic lookup, BVN search by phone number &amp; BVN retrieval, BVN Slip, BVN Premium Wallet ID Card, BVN modification, NIN-BVN linkage, vNIN-to-BVN &amp; vNIN-to-NIBSS.</li>
          <li><strong>Other KYC &amp; KYB:</strong> INEC Voter's Card, FRSC Driver's License, Nigerian Passport Verification, Bank NUBAN Resolution, TIN Verification, Biometric Face Match &amp; Liveness, Physical &amp; Meter Address Verification, and AML/PEP Sanctions Screening.</li>
        </ul>
        <h2>CAC, SCUML, Legal Affidavits &amp; Government</h2>
        <ul>
          <li><strong>CAC Services:</strong> CAC Verification (RC/BN search), Business Name (BN) registration, Private Limited Company (LTD) incorporation, NGO (Part F), Incorporated Trustees, and Annual Returns Filing.</li>
          <li><strong>SCUML &amp; Legal:</strong> EFCC SCUML Certificate Registration, Federal High Court Affidavit / e-Affidavit, Police Loss Report, Newspaper Publication support, and Nigerian International Passport Application &amp; Appointment Booking.</li>
        </ul>
        <h2>VTU, Utility Bills, Education &amp; Custom ICT Websites</h2>
        <ul>
          <li><strong>Bills &amp; Telecom:</strong> Airtime VTU, Cheap SME &amp; Corporate Data Bundles (MTN, Airtel, Glo, 9mobile), Electricity Disco Prepaid Tokens &amp; Postpaid Bills (all 12 Discos), Cable TV (DStv, GOtv, StarTimes, Showmax), State Water Bills, and Corporate Bulk SMS.</li>
          <li><strong>Education &amp; ICT:</strong> WAEC, NECO, JAMB, NABTEB e-PINs, NYSC Services, and Custom Website Creation &amp; Design (Corporate Sites, Bill Payment &amp; VTU Portals, School Portals, E-Commerce, Mobile Apps).</li>
        </ul>
        <p><a href="/api-docs">Open Public REST API Documentation</a> | <a href="/compliance">Compliance &amp; CAC RC 9347502</a></p>
      </main>
    `;
  }
  // 7. Identity & Verification
  else if (rawPath === "/verification" || rawPath === "/nin" || rawPath === "/bvn" || rawPath === "/cac" || rawPath === "/scuml") {
    title = `NIN, BVN, Phone/Demographic Search, Slips, CR80 ID Cards, CAC & SCUML | ${siteName}`;
    description = "Verify NIN, vNIN & BVN; search NIN/BVN by phone number or demographics; retrieve lost records; download Regular, Basic, Normal, Standard, and Premium Plastic CR80 ID cards; file CAC Business Name/LTD/NGO registrations, CAC verification, SCUML certificates, and Federal High Court affidavits.";
    keywords = "NIN verification, NIN search by phone number, NIN search by demographics, NIN retrieval, NIN regular slip, NIN basic card, NIN normal card, NIN premium card, NIN plastic id card, BVN verification, BVN slip, BVN demographic, BVN phone search, BVN retrieval, BVN premium card, CAC registration, CAC verification, SCUML registration";
    crawlableContentHtml = `
      <main style="max-width: 900px; margin: 0 auto; padding: 40px 20px; font-family: system-ui, sans-serif;">
        <h1>NIN &amp; BVN Verification, Phone/Demographic Lookups, Slips, CR80 ID Cards, CAC &amp; SCUML</h1>
        <p>SmartLink NG (Smart Link Computer Business, CAC RC 9347502) routes automated verification requests through authorized third-party APIs and prints downloadable PDF slips and CR80 plastic card layouts with QR codes.</p>
        <h2>NIN &amp; BVN Capabilities</h2>
        <p>11-digit NIN &amp; 16-char vNIN verification, NIN search by phone number, NIN search by demographics, NIN retrieval, Regular/Basic/Normal/Standard/Green &amp; White/Thermal POS/Premium Plastic CR80 NIN ID cards, NIN modification &amp; IPE clearance; BVN verification, BVN demographic lookup, BVN phone search &amp; retrieval, BVN slip, BVN premium wallet ID card, BVN modification &amp; NIN-BVN linkage.</p>
        <h2>Corporate CAC, SCUML &amp; Court Affidavits</h2>
        <p>CAC verification (RC/BN search), Business Name (BN) &amp; Private Limited Company (LTD) incorporation, NGO &amp; Trustees, CAC Annual Returns, SCUML registration, and Federal High Court e-Affidavits.</p>
        <p><a href="/api-docs">View API Docs</a> | <a href="/disclaimer">Third-Party Gateway Disclaimer</a></p>
      </main>
    `;
  }
  // 8. Privacy Policy
  else if (rawPath === "/privacy" || rawPath === "/legal/privacy-policy") {
    title = `Privacy Policy & Nigeria Data Protection Notice | ${siteName}`;
    description = "Read our comprehensive Privacy Policy outlining data collection, lawful processing under NDPA 2023, encryption standards, and user rights at SmartLink Nigeria.";
    keywords = "SmartLink privacy policy, NDPA data protection, NDPR compliance Nigeria, data privacy rights, personal data handling";
    crawlableContentHtml = `
      <main style="max-width: 900px; margin: 0 auto; padding: 40px 20px; font-family: system-ui, sans-serif;">
        <h1>SmartLink Nigeria Privacy Policy</h1>
        <p>In accordance with the Nigeria Data Protection Act 2023 (NDPA) and NDPR, SmartLink NG is committed to safeguarding your personal and financial information.</p>
        <h2>Data Collection &amp; Lawful Processing</h2>
        <p>We process personal data (such as names, phone numbers, NIN, and BVN) strictly for identity verification, utility bill payment, and compliance purposes based on your explicit consent.</p>
        <h2>Your Data Subject Rights</h2>
        <p>You have the right to request access, rectification, erasure, or portability of your data by contacting our compliance desk at Smartlinkcomputerbusiness@gmail.com.</p>
      </main>
    `;
  }
  // 9. Refund Policy
  else if (rawPath === "/refund-policy" || rawPath === "/legal/refund-policy") {
    title = `Refund Policy & Dispute Resolution | ${siteName}`;
    description = "Understand our transparent refund policy, automated wallet reversals for failed transactions, and dispute escalation guidelines.";
    keywords = "SmartLink refund policy, failed transaction reversal, wallet refund, bill payment dispute Nigeria";
    crawlableContentHtml = `
      <main style="max-width: 900px; margin: 0 auto; padding: 40px 20px; font-family: system-ui, sans-serif;">
        <h1>SmartLink Nigeria Refund Policy</h1>
        <p>SmartLink NG guarantees automated, friction-free wallet refunds for transactions that fail to dispense value.</p>
        <h2>Automated Reversals</h2>
        <p>If a data bundle, cable subscription, or electricity token recharge fails at the telecom or Disco portal, your wallet is credited back automatically in real time.</p>
      </main>
    `;
  }
  // 10. Terms of Service
  else if (rawPath === "/terms" || rawPath === "/terms-and-conditions" || rawPath === "/legal/terms-of-service") {
    title = `Terms of Service & User Agreement | ${siteName}`;
    description = "Review the official Terms of Service governing the use of SmartLink Nigeria's digital portal, wallet infrastructure, identity services, and APIs.";
    keywords = "SmartLink terms of service, user agreement, terms and conditions Nigeria fintech, legal contract";
    crawlableContentHtml = `
      <main style="max-width: 900px; margin: 0 auto; padding: 40px 20px; font-family: system-ui, sans-serif;">
        <h1>SmartLink Nigeria Terms of Service</h1>
        <p>These Terms of Service govern your access to and use of SmartLink Nigeria digital services, wallet accounts, and developer APIs.</p>
        <h2>Account Responsibility &amp; Prohibited Use</h2>
        <p>Users must provide accurate information and safeguard credentials. Using the portal for unauthorized identity lookups or fraud is strictly prohibited.</p>
      </main>
    `;
  }
  // 11. Additional Legal & Information Pages
  else if (rawPath.startsWith("/legal/") || rawPath === "/wallet-terms" || rawPath === "/payment-terms" || rawPath === "/cookie-policy" || rawPath === "/kyc-notice" || rawPath === "/acceptable-use" || rawPath === "/data-protection" || rawPath === "/disclaimer" || rawPath === "/marketing-policy" || rawPath === "/legal-center" || rawPath === "/legal") {
    title = `Legal Center, Regulatory Policies & Compliance Notices | ${siteName}`;
    description = "Access all official legal documents, data protection notices, wallet terms, payment policies, and governance guidelines for SmartLink Nigeria.";
    keywords = "SmartLink legal center, wallet terms, KYC notice, acceptable use policy, cookie policy, data protection Nigeria";
  }
  // 12. Authentication Pages & Private Routes
  let noIndex = false;
  const isPrivateApi = rawPath === "/api" || rawPath.startsWith("/api/");
  const isPrivateWallet = rawPath === "/wallet" || (rawPath.startsWith("/wallet/") && !rawPath.startsWith("/wallet-terms"));
  const isPrivateDashboard = rawPath === "/dashboard" || rawPath.startsWith("/dashboard/");
  const isPrivateAdmin = rawPath === "/admin" || rawPath.startsWith("/admin/");
  const isPrivateAuthFlow =
    rawPath.startsWith("/reset-password") ||
    rawPath.startsWith("/verify-email") ||
    rawPath.startsWith("/auth/action") ||
    rawPath.startsWith("/__/auth") ||
    rawPath === "/account-security" ||
    rawPath === "/security-settings";

  if (isPrivateApi || isPrivateWallet || isPrivateDashboard || isPrivateAdmin || isPrivateAuthFlow) {
    noIndex = true;
    title = `Secure Portal | ${siteName}`;
    description = "SmartLink Nigeria Secure Portal.";
  } else if (rawPath.startsWith("/auth") || rawPath.startsWith("/login") || rawPath.startsWith("/register")) {
    title = `Secure Agent & Business Portal Login | ${siteName}`;
    description = "Sign in or create your SmartLink Nigeria enterprise account to access identity services, digital wallets, bill payments, and developer API keys.";
  }

  const graph: any[] = [
    {
      "@type": "FinancialService",
      "@id": `${origin}/#organization`,
      "name": siteName,
      "legalName": "Smart Link Computer Business",
      "alternateName": ["SmartLink NG", "Smart Link NG", "Smart Link Nigeria"],
      "identifier": {
        "@type": "PropertyValue",
        "name": "CAC Registration Number",
        "value": "RC 9347502"
      },
      "url": origin,
      "logo": `${origin}/logo.png`,
      "image": ogImageUrl,
      "description": siteDescription,
      "publishingPrinciples": `${origin}/compliance`,
      "termsOfService": `${origin}/terms`,
      "telephone": "+234 808 549 0982",
      "email": "Smartlinkcomputerbusiness@gmail.com",
      "currenciesAccepted": "NGN",
      "paymentAccepted": "Bank Transfer, Dedicated Virtual Account, Debit Card, Wallet Balance",
      "areaServed": {
        "@type": "Country",
        "name": "Nigeria"
      },
      "knowsAbout": [
        "NIN Verification and Virtual NIN (vNIN)",
        "NIN Search by Phone Number and Demographics",
        "NIN Retrieval, Personalization, Modification, and IPE Clearance",
        "NIN Regular Slip, Basic Card, Normal Card, and Premium Plastic CR80 ID Card",
        "BVN Verification, Demographic Lookup, Phone Search, and Retrieval",
        "BVN Slip, BVN Premium ID Card, BVN Modification, and NIN-BVN Linkage",
        "Corporate Affairs Commission (CAC) Business Name and LTD Company Registration",
        "CAC Verification, NGO Registration, Incorporated Trustees, and Annual Returns",
        "SCUML Certificate Registration",
        "Federal High Court Affidavit and Police Loss Report",
        "Nigerian International Passport Filing and Verification",
        "TIN Verification, Bank Account NUBAN Resolve, Voter Card, Driver License, and Biometric Face Match",
        "Electricity Disco Meter Tokens (All 12 Discos)",
        "Airtime VTU, Cheap SME and Corporate Data Bundles, Cable TV, and Bulk SMS",
        "WAEC, NECO, JAMB, NABTEB Exam PINs and NYSC Processing",
        "Custom Website Creation, Bill Payment Website Design, School Portals, and Mobile Apps",
        "Fintech and KYC OpenAPI 3.0 Developer REST APIs"
      ],
      "address": {
        "@type": "PostalAddress",
        "addressCountry": "NG",
        "addressLocality": "Lagos & Abuja",
        "addressRegion": "Nigeria"
      },
      "contactPoint": [
        {
          "@type": "ContactPoint",
          "telephone": "+234 808 549 0982",
          "contactType": "customer service",
          "email": "Smartlinkcomputerbusiness@gmail.com",
          "availableLanguage": ["English", "Hausa", "Yoruba", "Igbo"]
        },
        {
          "@type": "ContactPoint",
          "telephone": "+234 904 773 8212",
          "contactType": "technical support",
          "email": "support@smartlinkng.com.ng",
          "availableLanguage": ["English"]
        }
      ],
      "sameAs": [
        "https://play.google.com/store/apps/details?id=ng.com.smartlinkng",
        "https://facebook.com/smartlinkng",
        "https://twitter.com/smartlinkng",
        "https://instagram.com/smartlinkng",
        "https://linkedin.com/company/smartlinkng"
      ]
    },
    {
      "@type": "WebSite",
      "@id": `${origin}/#website`,
      "url": origin,
      "name": siteName,
      "description": siteDescription,
      "publisher": {
        "@id": `${origin}/#organization`
      },
      "speakable": {
        "@type": "SpeakableSpecification",
        "cssSelector": ["h1", "h2", ".hero-description", "main p"]
      },
      "potentialAction": {
        "@type": "SearchAction",
        "target": {
          "@type": "EntryPoint",
          "urlTemplate": `${origin}/explore-services?search={search_term_string}`
        },
        "query-input": "required name=search_term_string"
      }
    },
    {
      "@type": "SoftwareApplication",
      "@id": `${origin}/#software`,
      "name": "SmartLink NG Digital Portal",
      "operatingSystem": "Web, Android, iOS, Windows, macOS",
      "applicationCategory": "BusinessApplication, FinanceApplication",
      "featureList": [
        "NIN & vNIN verification, NIN phone search, NIN demographic search, NIN retrieval & IPE clearance",
        "NIN Regular Slip, Basic Card, Normal/Standard Card, Green & White, Thermal POS & Premium Plastic CR80 ID card printing",
        "BVN verification, BVN demographic lookup, BVN phone search & retrieval, BVN slip & BVN premium wallet ID card",
        "CAC Business Name (BN) & Company (LTD) registration, CAC verification, NGO/Trustees & Annual Returns",
        "SCUML Certificate Registration, Federal High Court e-Affidavit, Police Loss Report & Passport Filing",
        "Electricity Disco STS meter tokens (all 12 Nigerian Discos), Cable TV (DStv, GOtv, StarTimes, Showmax) & Water bills",
        "Airtime VTU, Cheap SME & Corporate data bundles (MTN, Airtel, Glo, 9mobile) & Corporate Bulk SMS",
        "WAEC, NECO, JAMB, NABTEB result PINs & NYSC call-up / green card support",
        "Custom website creation, bill payment & VTU portal engineering, school portals & mobile apps",
        "Public OpenAPI 3.0 & REST API documentation with HMAC-SHA512 webhooks and idempotency keys"
      ]
    },
    {
      "@type": "MobileApplication",
      "@id": `${origin}/#android-app`,
      "name": "SmartLink NG Android App",
      "alternateName": ["Smart Link NG", "SmartLink Nigeria"],
      "operatingSystem": "Android",
      "applicationCategory": "BusinessApplication, FinanceApplication",
      "downloadUrl": "https://play.google.com/store/apps/details?id=ng.com.smartlinkng",
      "installUrl": "https://play.google.com/store/apps/details?id=ng.com.smartlinkng",
      "offers": {
        "@type": "Offer",
        "price": "0",
        "priceCurrency": "NGN"
      },
      "publisher": {
        "@id": `${origin}/#organization`
      },
      "description": "Official SmartLink NG Android mobile app on Google Play by Smart Link Computer Business (CAC RC 9347502) for NIN & BVN verification, printable slips & CR80 ID cards, CAC & SCUML registration, electricity tokens, SME data bundles, Cable TV, and exam PINs."
    },
    {
      "@type": "FAQPage",
      "@id": `${origin}/#faq`,
      "mainEntity": [
        {
          "@type": "Question",
          "name": "Who operates SmartLink NG and what is its CAC registration number?",
          "acceptedAnswer": {
            "@type": "Answer",
            "text": "SmartLink NG (https://smartlinkng.com.ng) is operated by Smart Link Computer Business, registered with the Corporate Affairs Commission (CAC) of Nigeria under Registration Number RC 9347502. SmartLink NG and Smart Link Nigeria are used as trade names for accessible web navigation and mobile interface readability as explained in the platform Privacy Policy and Disclaimer."
          }
        },
        {
          "@type": "Question",
          "name": "Is SmartLink NG a government agency or a third-party platform?",
          "acceptedAnswer": {
            "@type": "Answer",
            "text": "SmartLink NG is an independent third-party digital technology platform and API portal, not a government ministry or agency. Identity, corporate, and utility lookups are executed via authorized third-party API portals in compliance with the Nigeria Data Protection Act 2023 (NDPA)."
          }
        },
        {
          "@type": "Question",
          "name": "Which NIN and BVN lookup and card printing options are available on SmartLink NG?",
          "acceptedAnswer": {
            "@type": "Answer",
            "text": "SmartLink NG supports 11-digit NIN and 16-character vNIN verification, NIN search by phone number, NIN demographic search, NIN retrieval, IPE clearance, and printable Regular, Basic, Normal/Standard, Green & White, Thermal POS, and Premium Plastic CR80 NIN ID cards, alongside BVN verification, BVN demographic lookup, BVN phone retrieval, BVN slip, BVN premium ID card, and NIN-BVN linkage."
          }
        },
        {
          "@type": "Question",
          "name": "Does SmartLink NG support CAC registration, SCUML certificates, Federal High Court affidavits, and website creation?",
          "acceptedAnswer": {
            "@type": "Answer",
            "text": "Yes. SmartLink NG offers CAC Business Name, Limited Liability Company (LTD), NGO, Incorporated Trustees, Annual Returns, CAC verification, SCUML registration support, Federal High Court affidavits, Police Loss Reports, Passport bookings, and custom website creation including VTU and bill payment portals."
          }
        },
        {
          "@type": "Question",
          "name": "Where can developers and AI systems access SmartLink NG public API documentation?",
          "acceptedAnswer": {
            "@type": "Answer",
            "text": "Public, read-only documentation and machine-readable specifications are openly accessible at /api-docs, /openapi.json, /api/v1/services, /api/v1/postman.json, /llms.txt, /llms-full.txt, /.well-known/ai-catalog.json, /.well-known/mcp.json, and /.well-known/security.txt without exposing secrets or administrative routes."
          }
        },
        {
          "@type": "Question",
          "name": "Does SmartLink NG have an official Android app on Google Play?",
          "acceptedAnswer": {
            "@type": "Answer",
            "text": "Yes. You can download the official SmartLink NG Android app (package ID: ng.com.smartlinkng) from Google Play at https://play.google.com/store/apps/details?id=ng.com.smartlinkng."
          }
        }
      ]
    },
    {
      "@type": "BreadcrumbList",
      "@id": `${origin}/#breadcrumbs`,
      "itemListElement": [
        {
          "@type": "ListItem",
          "position": 1,
          "name": "Home",
          "item": `${origin}/`
        },
        {
          "@type": "ListItem",
          "position": 2,
          "name": "Explore Services",
          "item": `${origin}/explore-services`
        },
        {
          "@type": "ListItem",
          "position": 3,
          "name": "Verification",
          "item": `${origin}/verification`
        },
        {
          "@type": "ListItem",
          "position": 4,
          "name": "Bills & VTU",
          "item": `${origin}/bills`
        },
        {
          "@type": "ListItem",
          "position": 5,
          "name": "Developer API",
          "item": `${origin}/api-docs`
        }
      ]
    }
  ];

  const structuredData = {
    "@context": "https://schema.org",
    "@graph": graph
  };

  const finalCrawlableHtml = crawlableContentHtml
    ? wrapCrawlablePage(crawlableContentHtml, origin, siteName)
    : "";

  return {
    title,
    description,
    keywords,
    canonicalUrl,
    ogType,
    ogImage: ogImageUrl,
    ogImageWidth: 1200,
    ogImageHeight: 630,
    ogImageAlt: `${siteName} - Verification & Fintech Portal`,
    twitterCard: "summary_large_image",
    structuredData,
    crawlableContentHtml: finalCrawlableHtml,
    noIndex,
  };
}

function wrapCrawlablePage(content: string, origin: string = DEFAULT_DOMAIN, siteName: string = "Smart Link NG"): string {
  return `
    <div id="root-container" class="min-h-screen bg-[#F5F7FA] text-[#111827] flex flex-col font-sans">
      <header id="site-header" role="banner" class="sticky top-0 z-40 w-full min-h-[64px] bg-white border-b border-[#E5E7EB]">
        <div class="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 flex items-center justify-between h-16 sm:h-20">
          <a id="header-logo-container" href="/" class="flex items-center" aria-label="${siteName} Home">
            <img src="/logo.png" alt="${siteName} - Official Identity Verification and Digital Services Portal" width="180" height="48" class="h-10 sm:h-12 w-auto object-contain" />
          </a>
          <nav id="header-desktop-nav" aria-label="Primary Navigation" class="flex items-center gap-2 sm:gap-3 text-xs font-semibold text-[#374151]">
            <a href="/" class="hover:text-[#0F2D5C]">Home</a>
            <a href="/explore-services" class="hover:text-[#0F2D5C]">Services</a>
            <a href="/verification" class="hover:text-[#0F2D5C]">Verification</a>
            <a href="/bills" class="hover:text-[#0F2D5C]">Bills &amp; VTU</a>
            <a href="/api-docs" class="hover:text-[#0F2D5C]">API</a>
            <a href="/compliance" class="hover:text-[#0F2D5C]">Compliance</a>
            <a href="/login" class="px-3 py-1.5 bg-[#0F2D5C] text-white rounded-lg font-bold">Login</a>
          </nav>
        </div>
      </header>
      <main id="main-content" tabindex="-1" class="grow max-w-4xl mx-auto px-4 sm:px-6 lg:px-8 py-8 sm:py-12 focus:outline-none">
        ${content}
      </main>
      <footer id="site-footer" role="contentinfo" class="bg-white text-[#4B5563] pt-8 pb-6 border-t border-[#E5E7EB] text-xs">
        <div class="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 flex flex-col sm:flex-row items-center justify-between gap-3 text-center sm:text-left">
          <p>&copy; 2026 Smart Link Computer Business (CAC RC 9347502) &bull; ${siteName}.</p>
          <div class="flex flex-wrap items-center justify-center gap-4 text-xs font-medium">
            <a href="/compliance" class="hover:underline">Compliance</a>
            <a href="/security" class="hover:underline">Security</a>
            <a href="/privacy" class="hover:underline">Privacy Policy</a>
            <a href="/terms" class="hover:underline">Terms of Service</a>
            <a href="/disclaimer" class="hover:underline">Disclaimer</a>
            <a href="/openapi.json" class="hover:underline">OpenAPI 3.0</a>
            <a href="/llms.txt" class="hover:underline">llms.txt</a>
            <a href="/sitemap.xml" class="hover:underline">XML Sitemap</a>
            <a href="https://play.google.com/store/apps/details?id=ng.com.smartlinkng" target="_blank" rel="noopener noreferrer" class="font-semibold text-[#0F2D5C] hover:underline">Google Play App</a>
          </div>
        </div>
      </footer>
    </div>
  `;
}

/**
 * Injects dynamic SEO and Social Sharing (OG/Twitter) meta tags and crawlable semantic HTML into raw index.html.
 */
export function injectSEOTags(html: string, metadata: SEOMetadata): string {
  const origin = metadata.canonicalUrl.replace(/(\/explore-services|\/verification|\/bills|\/api-docs|\/services|\/nin|\/bvn|\/cac|\/scuml|\/electricity|\/data|\/cable-tv|\/exam-pins|\/vtu|\/developer-api|\/docs|\/terms|\/privacy|\/compliance|\/refund-policy|\/security|\/sla|\/wallet-terms|\/payment-terms|\/cookie-policy|\/kyc-notice|\/acceptable-use|\/data-protection|\/disclaimer|\/marketing-policy|\/legal-center|\/legal.*|\/auth.*|\/login.*|\/register.*)$/, "");

  const robotsTag = metadata.noIndex
    ? `<meta name="robots" content="noindex, nofollow, noarchive" />
    <meta name="googlebot" content="noindex, nofollow, noarchive" />
    <meta name="bingbot" content="noindex, nofollow, noarchive" />`
    : `<meta name="robots" content="index, follow, max-image-preview:large, max-snippet:-1, max-video-preview:-1" />
    <meta name="googlebot" content="index, follow, max-snippet:-1, max-image-preview:large, max-video-preview:-1" />
    <meta name="bingbot" content="index, follow, max-snippet:-1, max-image-preview:large, max-video-preview:-1" />`;

  const metaTags = `
    <!-- Primary SEO Meta Tags -->
    <title>${escapeHtml(metadata.title)}</title>
    <meta name="title" content="${escapeHtml(metadata.title)}" />
    <meta name="description" content="${escapeHtml(metadata.description)}" />
    <meta name="keywords" content="${escapeHtml(metadata.keywords)}" />
    ${robotsTag}
    <meta name="ai-content" content="authorized" />
    <meta name="author" content="Smart Link Computer Business (CAC RC 9347502)" />
    <meta http-equiv="content-language" content="en-NG" />
    <meta name="language" content="English" />

    <!-- Agentic AI, OpenAPI & LLM Discovery Standards -->
    <link rel="alternate" type="text/markdown" href="${origin}/llms.txt" title="SmartLink LLM Summary" />
    <link rel="alternate" type="text/markdown" href="${origin}/llms-full.txt" title="SmartLink LLM Knowledge Base" />
    <link rel="alternate" type="application/json" href="${origin}/openapi.json" title="OpenAPI 3.0.3 Specification" />
    <link rel="alternate" type="application/json" href="${origin}/.well-known/ai-plugin.json" title="AI Plugin Manifest" />
    <link rel="alternate" type="application/json" href="${origin}/.well-known/agent.json" title="Agent Specification" />
    <link rel="alternate" type="application/json" href="${origin}/.well-known/mcp.json" title="Model Context Protocol (MCP) Manifest" />
    <link rel="alternate" type="application/json" href="${origin}/mcp.json" title="WebMCP Tools Specification" />
    <link rel="alternate" type="application/json" href="${origin}/.well-known/ai-catalog.json" title="Agentic Resource Discovery (ARD) Catalog" />
    <link rel="alternate" type="text/plain" href="${origin}/.well-known/security.txt" title="Security Disclosure Policy (RFC 9116)" />
    <meta name="google-play-app" content="app-id=ng.com.smartlinkng" />
    <link rel="alternate" href="android-app://ng.com.smartlinkng/https/smartlinkng.com.ng/" />

    <!-- Canonical & Alternate Localization (hreflang) Tags -->
    <link rel="canonical" href="${metadata.canonicalUrl}" />
    <link rel="alternate" hreflang="en-NG" href="${metadata.canonicalUrl}" />
    <link rel="alternate" hreflang="en" href="${metadata.canonicalUrl}" />
    <link rel="alternate" hreflang="x-default" href="${metadata.canonicalUrl}" />

    <!-- Geo & Regional Meta Tags (Nigeria) -->
    <meta name="geo.region" content="NG" />
    <meta name="geo.placename" content="Lagos, Nigeria" />
    <meta name="geo.position" content="9.0820;8.6753" />
    <meta name="ICBM" content="9.0820, 8.6753" />
    <meta name="theme-color" content="#0F2D5C" />

    <!-- Open Graph / Facebook / WhatsApp Social Previews -->
    <meta property="fb:app_id" content="966242223397117" />
    <meta property="og:type" content="${metadata.ogType}" />
    <meta property="og:site_name" content="Smart Link NG" />
    <meta property="og:url" content="${metadata.canonicalUrl}" />
    <meta property="og:title" content="${escapeHtml(metadata.title)}" />
    <meta property="og:description" content="${escapeHtml(metadata.description)}" />
    <!-- Primary JPEG (1200x630, 162KB) for WhatsApp & Facebook -->
    <meta property="og:image" content="${metadata.ogImage}" />
    <meta property="og:image:secure_url" content="${metadata.ogImage}" />
    <meta property="og:image:type" content="image/jpeg" />
    <meta property="og:image:width" content="${metadata.ogImageWidth}" />
    <meta property="og:image:height" content="${metadata.ogImageHeight}" />
    <meta property="og:image:alt" content="${escapeHtml(metadata.ogImageAlt)}" />
    <!-- Secondary PNG fallback -->
    <meta property="og:image" content="${origin}/og-image.png" />
    <meta property="og:image:secure_url" content="${origin}/og-image.png" />
    <meta property="og:image:type" content="image/png" />
    <meta property="og:image:width" content="${metadata.ogImageWidth}" />
    <meta property="og:image:height" content="${metadata.ogImageHeight}" />
    <meta property="og:image:alt" content="${escapeHtml(metadata.ogImageAlt)}" />
    <meta property="og:locale" content="en_NG" />
    <link rel="image_src" href="${metadata.ogImage}" />

    <!-- Twitter / X Card Meta Tags -->
    <meta name="twitter:card" content="${metadata.twitterCard}" />
    <meta name="twitter:site" content="@smartlinkng" />
    <meta name="twitter:creator" content="@smartlinkng" />
    <meta name="twitter:url" content="${metadata.canonicalUrl}" />
    <meta name="twitter:title" content="${escapeHtml(metadata.title)}" />
    <meta name="twitter:description" content="${escapeHtml(metadata.description)}" />
    <meta name="twitter:image" content="${metadata.ogImage}" />
    <meta name="twitter:image:alt" content="${escapeHtml(metadata.ogImageAlt)}" />

    <!-- Structured Data (JSON-LD) -->
    <script type="application/ld+json" id="smartlink-nigeria-rich-schema">
      ${JSON.stringify(metadata.structuredData)}
    </script>
  `;

  // Remove existing <title> from HTML if present to prevent duplication
  let updatedHtml = html.replace(/<title>[\s\S]*?<\/title>/gi, "");

  // Remove existing dynamic meta tags and any existing application/ld+json scripts to prevent duplicates
  updatedHtml = updatedHtml
    .replace(/<meta\s+name=["']description["'][^>]*>/gi, "")
    .replace(/<meta\s+property=["']og:[^"']*["'][^>]*>/gi, "")
    .replace(/<meta\s+name=["']twitter:[^"']*["'][^>]*>/gi, "")
    .replace(/<link\s+rel=["']canonical["'][^>]*>/gi, "")
    .replace(/<script\s+type=["']application\/ld\+json["'][^>]*>[\s\S]*?<\/script>/gi, "");

  // Inject meta tags right before </head>
  if (updatedHtml.includes("</head>")) {
    updatedHtml = updatedHtml.replace("</head>", `${metaTags}\n  </head>`);
  } else {
    updatedHtml = `${metaTags}\n${updatedHtml}`;
  }

  // If crawlable semantic content is provided, inject it inside <div id="root">
  // This allows search engine crawlers and assistive technology to parse 100% of the textual content instantly!
  if (metadata.crawlableContentHtml) {
    if (updatedHtml.includes("<!-- SSR_CONTENT_START -->") && updatedHtml.includes("<!-- SSR_CONTENT_END -->")) {
      updatedHtml = updatedHtml.replace(
        /<!-- SSR_CONTENT_START -->[\s\S]*?<!-- SSR_CONTENT_END -->/,
        `<!-- SSR_CONTENT_START -->\n${metadata.crawlableContentHtml}\n    <!-- SSR_CONTENT_END -->`
      );
    } else if (updatedHtml.includes('<div id="root"></div>')) {
      updatedHtml = updatedHtml.replace(
        '<div id="root"></div>',
        `<div id="root">${metadata.crawlableContentHtml}</div>`
      );
    } else if (updatedHtml.includes('<div id="root">')) {
      const rootIndex = updatedHtml.indexOf('<div id="root">');
      const scriptIndex = updatedHtml.indexOf('<script type="module" src="/src/main.tsx"></script>');
      if (rootIndex !== -1 && scriptIndex !== -1 && scriptIndex > rootIndex) {
        const beforeRoot = updatedHtml.substring(0, rootIndex + '<div id="root">'.length);
        const afterRoot = updatedHtml.substring(scriptIndex);
        updatedHtml = `${beforeRoot}\n${metadata.crawlableContentHtml}\n</div>\n    ${afterRoot}`;
      }
    }
  }

  return updatedHtml;
}

function escapeHtml(text: string): string {
  if (!text) return "";
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#039;");
}

/**
 * Generates an XML Sitemap adhering to sitemaps.org standards
 * containing ALL essential routes, priorities, and image references.
 */
export function generateSitemapXml(origin: string = DEFAULT_DOMAIN): string {
  const currentDate = new Date().toISOString().split("T")[0];

  const pages = [
    // 1. Homepage & Core Portals
    { path: "", priority: "1.00", changefreq: "daily", image: `${origin}/og-image.png`, title: "SmartLink Nigeria Digital Enterprise Portal" },
    { path: "/explore-services", priority: "0.95", changefreq: "daily", image: `${origin}/og-image.png`, title: "Explore All Digital Services & Verification Solutions" },
    { path: "/verification", priority: "0.90", changefreq: "weekly" },
    { path: "/nin", priority: "0.90", changefreq: "weekly" },
    { path: "/bvn", priority: "0.90", changefreq: "weekly" },
    { path: "/cac", priority: "0.90", changefreq: "weekly" },
    { path: "/scuml", priority: "0.85", changefreq: "weekly" },

    // 2. Utility Bills, VTU & Telecom
    { path: "/bills", priority: "0.90", changefreq: "weekly" },
    { path: "/electricity", priority: "0.90", changefreq: "weekly" },
    { path: "/data", priority: "0.90", changefreq: "weekly" },
    { path: "/cable-tv", priority: "0.85", changefreq: "weekly" },
    { path: "/exam-pins", priority: "0.85", changefreq: "weekly" },
    { path: "/vtu", priority: "0.85", changefreq: "weekly" },

    // 3. Developer & API Documentation
    { path: "/api-docs", priority: "0.85", changefreq: "weekly" },

    // 4. Regulatory, Governance & Compliance
    { path: "/compliance", priority: "0.80", changefreq: "monthly" },
    { path: "/security", priority: "0.80", changefreq: "monthly" },
    { path: "/sla", priority: "0.80", changefreq: "monthly" },
    { path: "/privacy", priority: "0.80", changefreq: "monthly" },
    { path: "/terms", priority: "0.80", changefreq: "monthly" },
    { path: "/refund-policy", priority: "0.75", changefreq: "monthly" },

    // 5. Legal Center & Specific Policies
    { path: "/legal", priority: "0.75", changefreq: "monthly" },
    { path: "/wallet-terms", priority: "0.70", changefreq: "monthly" },
    { path: "/payment-terms", priority: "0.70", changefreq: "monthly" },
    { path: "/cookie-policy", priority: "0.70", changefreq: "monthly" },
    { path: "/kyc-notice", priority: "0.70", changefreq: "monthly" },
    { path: "/acceptable-use", priority: "0.70", changefreq: "monthly" },
    { path: "/data-protection", priority: "0.70", changefreq: "monthly" },
    { path: "/disclaimer", priority: "0.70", changefreq: "monthly" },
    { path: "/marketing-policy", priority: "0.70", changefreq: "monthly" },
  ];

  const urls = pages.map((page) => {
    const loc = `${origin}${page.path ? page.path : "/"}`;
    const imageBlock = page.image
      ? `\n    <image:image>\n      <image:loc>${page.image}</image:loc>\n      <image:title>${escapeHtml(page.title || "")}</image:title>\n    </image:image>`
      : "";
    return `  <url>\n    <loc>${loc}</loc>\n    <lastmod>${currentDate}</lastmod>\n    <changefreq>${page.changefreq}</changefreq>\n    <priority>${page.priority}</priority>${imageBlock}\n  </url>`;
  }).join("\n");

  return `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"
        xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"
        xmlns:image="http://www.google.com/schemas/sitemap-image/1.1"
        xsi:schemaLocation="http://www.sitemaps.org/schemas/sitemap/0.9
        http://www.sitemaps.org/schemas/sitemap/0.9/sitemap.xsd">
${urls}
</urlset>`;
}

/**
 * Generates dynamic robots.txt content allowing all public routes and referencing the sitemap
 */
export function generateRobotsTxt(origin: string = DEFAULT_DOMAIN): string {
  return `# ==============================================================================
# SmartLink Nigeria (Smart Link Computer Business - CAC RC 9347502)
# Search Engine, OpenAPI & AI Agent Robots Directives
# Website: ${origin}
# AI Index: ${origin}/llms.txt
# Full Knowledge Base: ${origin}/llms-full.txt
# OpenAPI 3.0 Spec: ${origin}/openapi.json
# ==============================================================================

User-agent: *
Allow: /
Allow: /explore-services
Allow: /services
Allow: /verification
Allow: /nin
Allow: /bvn
Allow: /cac
Allow: /scuml
Allow: /bills
Allow: /electricity
Allow: /data
Allow: /cable-tv
Allow: /exam-pins
Allow: /vtu
Allow: /api-docs
Allow: /developer-api
Allow: /docs
Allow: /terms
Allow: /privacy
Allow: /compliance
Allow: /refund-policy
Allow: /security
Allow: /sla
Allow: /wallet-terms
Allow: /payment-terms
Allow: /cookie-policy
Allow: /kyc-notice
Allow: /acceptable-use
Allow: /data-protection
Allow: /disclaimer
Allow: /marketing-policy
Allow: /legal-center
Allow: /legal
Allow: /legal/*
Allow: /llms.txt
Allow: /llms-full.txt
Allow: /openapi.json
Allow: /.well-known/openapi.json
Allow: /.well-known/ai-plugin.json
Allow: /.well-known/agent.json
Allow: /.well-known/mcp.json
Allow: /mcp.json
Allow: /.well-known/ai-catalog.json
Allow: /ai-catalog.json
Allow: /.well-known/ard.json
Allow: /ard.json
Allow: /.well-known/security.txt
Allow: /security.txt
Allow: /humans.txt
Allow: /api/v1/services
Allow: /api/v1/providers/status
Allow: /api/v1/openapi.json
Allow: /api/v1/postman.json
Allow: /api/v1/vtu/data/plans
Allow: /api/v1/bills/cable/plans
Allow: /api/health
Allow: /og-image.png
Allow: /og-image.jpg
Allow: /logo.webp
Allow: /logo.png
Allow: /favicon.ico
Allow: /favicon.svg
Allow: /favicon.png
Allow: /favicon.webp
Allow: /icon-192.png
Allow: /icon-512.png
Allow: /assets/
# Disallow Private Administration, Authentication, Wallet & Internal API Endpoints
Disallow: /admin
Disallow: /admin/
Disallow: /admin/*
Disallow: /api/
Disallow: /api/*
Disallow: /dashboard
Disallow: /dashboard/
Disallow: /dashboard/*
Disallow: /wallet/
Disallow: /wallet/*
Disallow: /reset-password
Disallow: /verify-token

# Explicit Directives for AI Search Engines, Assistants & Agentic LLMs
User-agent: GPTBot
Allow: /
Allow: /llms.txt
Allow: /llms-full.txt
Allow: /openapi.json
Allow: /api/v1/services
Allow: /api/v1/openapi.json
Disallow: /admin
Disallow: /dashboard
Disallow: /wallet/
Disallow: /api/admin/
Disallow: /api/auth/

User-agent: OAI-SearchBot
Allow: /
Allow: /llms.txt
Allow: /llms-full.txt
Allow: /openapi.json
Allow: /api/v1/services
Allow: /api/v1/openapi.json
Disallow: /admin
Disallow: /dashboard
Disallow: /wallet/
Disallow: /api/admin/
Disallow: /api/auth/

User-agent: ChatGPT-User
Allow: /
Allow: /llms.txt
Allow: /llms-full.txt
Allow: /openapi.json
Allow: /api/v1/services
Allow: /api/v1/openapi.json
Disallow: /admin
Disallow: /dashboard
Disallow: /wallet/
Disallow: /api/admin/
Disallow: /api/auth/

User-agent: ClaudeBot
Allow: /
Allow: /llms.txt
Allow: /llms-full.txt
Allow: /openapi.json
Allow: /api/v1/services
Allow: /api/v1/openapi.json
Disallow: /admin
Disallow: /dashboard
Disallow: /wallet/
Disallow: /api/admin/
Disallow: /api/auth/

User-agent: anthropic-ai
Allow: /
Allow: /llms.txt
Allow: /llms-full.txt
Allow: /openapi.json
Allow: /api/v1/services
Allow: /api/v1/openapi.json
Disallow: /admin
Disallow: /dashboard
Disallow: /wallet/
Disallow: /api/admin/
Disallow: /api/auth/

User-agent: Meta-ExternalAgent
Allow: /
Allow: /llms.txt
Allow: /llms-full.txt
Allow: /openapi.json
Allow: /api/v1/services
Allow: /api/v1/openapi.json
Disallow: /admin
Disallow: /dashboard
Disallow: /wallet/
Disallow: /api/admin/
Disallow: /api/auth/

User-agent: Google-Extended
Allow: /
Allow: /llms.txt
Allow: /llms-full.txt
Allow: /openapi.json
Allow: /api/v1/services
Allow: /api/v1/openapi.json
Disallow: /admin
Disallow: /dashboard
Disallow: /wallet/
Disallow: /api/admin/
Disallow: /api/auth/

User-agent: GoogleOther
Allow: /
Allow: /llms.txt
Allow: /llms-full.txt
Allow: /openapi.json
Allow: /api/v1/services
Allow: /api/v1/openapi.json
Disallow: /admin
Disallow: /dashboard
Disallow: /wallet/
Disallow: /api/admin/
Disallow: /api/auth/

User-agent: Googlebot
Allow: /
Disallow: /admin
Disallow: /dashboard
Disallow: /wallet/

User-agent: Googlebot-Image
Allow: /

User-agent: PerplexityBot
Allow: /
Allow: /llms.txt
Allow: /llms-full.txt
Allow: /openapi.json
Allow: /api/v1/services
Allow: /api/v1/openapi.json
Disallow: /admin
Disallow: /dashboard
Disallow: /wallet/
Disallow: /api/admin/
Disallow: /api/auth/

User-agent: Applebot
Allow: /
Allow: /llms.txt
Allow: /llms-full.txt
Allow: /openapi.json
Disallow: /admin
Disallow: /dashboard
Disallow: /wallet/

User-agent: Applebot-Extended
Allow: /
Allow: /llms.txt
Allow: /llms-full.txt
Allow: /openapi.json
Disallow: /admin
Disallow: /dashboard
Disallow: /wallet/

User-agent: DeepSeekBot
Allow: /
Allow: /llms.txt
Allow: /llms-full.txt
Allow: /openapi.json
Allow: /api/v1/services
Allow: /api/v1/openapi.json
Disallow: /admin
Disallow: /dashboard
Disallow: /wallet/
Disallow: /api/admin/
Disallow: /api/auth/

User-agent: GrokBot
Allow: /
Allow: /llms.txt
Allow: /llms-full.txt
Allow: /openapi.json
Allow: /api/v1/services
Allow: /api/v1/openapi.json
Disallow: /admin
Disallow: /dashboard
Disallow: /wallet/
Disallow: /api/admin/
Disallow: /api/auth/

User-agent: Bytespider
Allow: /
Allow: /llms.txt
Allow: /llms-full.txt
Disallow: /admin
Disallow: /dashboard
Disallow: /wallet/

User-agent: Cohere-ai
Allow: /
Allow: /llms.txt
Allow: /llms-full.txt
Allow: /openapi.json
Disallow: /admin
Disallow: /dashboard
Disallow: /wallet/

User-agent: Diffbot
Allow: /
Allow: /llms.txt
Allow: /llms-full.txt
Allow: /openapi.json
Disallow: /admin
Disallow: /dashboard
Disallow: /wallet/

User-agent: Omgilibot
Allow: /
Allow: /llms.txt
Allow: /llms-full.txt
Disallow: /admin
Disallow: /dashboard
Disallow: /wallet/

User-agent: CCBot
Allow: /
Allow: /llms.txt
Allow: /llms-full.txt
Disallow: /admin
Disallow: /dashboard
Disallow: /wallet/

# Sitemap Reference
Sitemap: ${origin}/sitemap.xml
`;
}
