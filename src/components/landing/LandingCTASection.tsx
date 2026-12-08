/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import React, { useState } from "react";
import { 
  ArrowRight, 
  ShieldCheck, 
  UserPlus, 
  Zap, 
  Building2, 
  Store, 
  Code2, 
  User, 
  FileText, 
  CreditCard,
  Headphones,
  CheckCircle2,
  Smartphone
} from "lucide-react";

interface LandingCTASectionProps {
  onRegister: () => void;
  onContactSales: () => void;
  onOpenApiDocs?: () => void;
  onOpenApiKeys?: () => void;
}

type UserCategory = "individuals" | "agents" | "businesses" | "developers";

export const LandingCTASection: React.FC<LandingCTASectionProps> = ({
  onRegister,
  onContactSales,
  onOpenApiDocs,
  onOpenApiKeys,
}) => {
  const [activeTab, setActiveTab] = useState<UserCategory>("individuals");

  const ctaSegments = {
    individuals: {
      title: "For Individuals",
      icon: User,
      heading: "Verify Your Documents & Pay Bills Without the Queues",
      description: "Get verified NIN and BVN slips, buy instant electricity tokens, and top up SME data bundles in seconds.",
      primaryCTA: "Print Your NIN / BVN Slip",
      secondaryCTA: "Pay Electricity or Data",
      supportLine: "Instant PDF downloads • Zero registration fees • Settle via card or bank transfer",
      features: [
        "Instant standard & premium NIN slip generator",
        "Fast electricity tokens for all Nigerian Discos",
        "Affordable SME data bundles for MTN, Airtel, Glo & 9mobile",
      ],
    },
    agents: {
      title: "For POS & Cyber Cafe Agents",
      icon: Store,
      heading: "Grow Your Agency Business with High-Margin Services",
      description: "Offer full NIN printing, CAC filing assistance, BVN validation, SME data bundles, and utility bill payments to walk-in customers.",
      primaryCTA: "Open Agent Portal Account",
      secondaryCTA: "Contact Agent Support",
      supportLine: "Dedicated virtual funding accounts • Fast thermal & card slip printing • 24/7 WhatsApp agent desk",
      features: [
        "Agent discounts on data bundles and utility tokens",
        "Print-ready thermal and PVC card slip layouts",
        "Automated wallet funding with zero credit delays",
      ],
    },
    businesses: {
      title: "For Businesses & Enterprises",
      icon: Building2,
      heading: "Automate KYC Onboarding, CAC Filing & SCUML Compliance",
      description: "Verify identity credentials, confirm corporate RC numbers, and file business documentation with end-to-end security.",
      primaryCTA: "Register Your Business Account",
      secondaryCTA: "Contact Enterprise Desk",
      supportLine: "NDPA / NDPR compliant • Bulk verification spreadsheets • Dedicated enterprise account manager",
      features: [
        "Automated customer KYC & corporate RC verification",
        "Business name registration & SCUML status assistance",
        "Audit-ready logs and downloadable compliance receipts",
      ],
    },
    developers: {
      title: "For Developers & Tech Teams",
      icon: Code2,
      heading: "Integrate Reliable Verification & Billing APIs in Minutes",
      description: "Access high-availability REST endpoints with 99.9% uptime, sandbox testing keys, and real-time transaction webhooks.",
      primaryCTA: "Get Developer API Keys",
      secondaryCTA: "Explore API Documentation",
      supportLine: "Average <450ms latency • Standardized JSON webhooks • Multi-language code snippets",
      features: [
        "High-throughput NIN, BVN, and CAC REST endpoints",
        "Instant sandbox credentials and mock test data",
        "Automated balance threshold webhooks and alerting",
      ],
    },
  };

  const current = ctaSegments[activeTab];
  const CurrentIcon = current.icon;

  return (
    <section id="cta-section" className="py-6 sm:py-10 bg-white relative overflow-hidden text-[#111827] border-b border-[#E5E7EB]">
      <div className="max-w-6xl mx-auto px-3.5 sm:px-6 lg:px-8 relative z-10 space-y-4 sm:space-y-6">
        
        {/* Section Header */}
        <div className="text-center space-y-1.5 max-w-3xl mx-auto">
          <div className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full bg-[#F5F7FA] border border-[#E5E7EB] text-[#0F2D5C] text-[10.5px] sm:text-[11px] font-bold">
            <Zap className="h-3 w-3 text-[#0F2D5C]" aria-hidden="true" />
            <span>Tailored Solutions For Every Use Case</span>
          </div>

          <h2 id="cta-heading" className="text-lg sm:text-2.5xl lg:text-3xl font-bold text-[#111827] tracking-tight leading-tight">
            Start Verifying and Transacting in Seconds
          </h2>

          <p className="text-xs sm:text-sm text-[#4B5563] font-normal max-w-2xl mx-auto leading-relaxed">
            Choose your user profile below to access dedicated tools and direct onboarding workflows.
          </p>
        </div>

        {/* Audience Segment Tabs */}
        <div className="flex items-center justify-center">
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-1 p-1 bg-[#F1F5F9] rounded-xl border border-[#E2E8F0] w-full max-w-3xl" role="tablist" aria-label="Target audience profiles">
            {(Object.keys(ctaSegments) as UserCategory[]).map((tabKey) => {
              const seg = ctaSegments[tabKey];
              const TabIcon = seg.icon;
              const isActive = activeTab === tabKey;
              return (
                <button
                  key={tabKey}
                  type="button"
                  role="tab"
                  id={`cta-tab-${tabKey}`}
                  aria-selected={isActive}
                  aria-controls={`cta-panel-${tabKey}`}
                  onClick={() => setActiveTab(tabKey)}
                  className={`min-h-[44px] flex items-center justify-center gap-1.5 py-2 px-3 rounded-lg text-xs font-semibold transition-colors cursor-pointer touch-manipulation focus:outline-none focus:ring-2 focus:ring-[#0F2D5C] ${
                    isActive
                      ? "bg-[#0F2D5C] text-white shadow-xs font-bold"
                      : "text-[#1E293B] hover:text-[#0F2D5C] hover:bg-white/60"
                  }`}
                >
                  <TabIcon className={`h-4 w-4 shrink-0 ${isActive ? "text-white" : "text-[#0F2D5C]"}`} aria-hidden="true" />
                  <span className="truncate">{seg.title}</span>
                </button>
              );
            })}
          </div>
        </div>

        {/* Dynamic CTA Card */}
        <div
          key={activeTab}
          id={`cta-panel-${activeTab}`}
          role="tabpanel"
          aria-labelledby={`cta-tab-${activeTab}`}
          className="p-3.5 sm:p-6 rounded-xl sm:rounded-2xl bg-[#F8FAFC] border border-[#E2E8F0] shadow-2xs max-w-4xl mx-auto space-y-4 animate-in fade-in duration-200"
        >
            <div className="flex flex-col md:flex-row md:items-center justify-between gap-3 pb-3.5 border-b border-[#E2E8F0]">
              <div className="space-y-1">
                <div className="inline-flex items-center gap-1.5 text-[10px] sm:text-[11px] font-bold text-[#0F2D5C] uppercase tracking-wider">
                  <CurrentIcon className="h-3 w-3 sm:h-3.5 sm:w-3.5" aria-hidden="true" />
                  <span>{current.title}</span>
                </div>
                <h3 className="text-sm sm:text-xl lg:text-2xl font-bold text-[#111827]">
                  {current.heading}
                </h3>
                <p className="text-[11px] sm:text-sm text-[#4B5563] max-w-2xl leading-relaxed">
                  {current.description}
                </p>
              </div>
            </div>

            {/* Feature Highlights */}
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
              {current.features.map((feat, i) => (
                <div key={i} className="flex items-start gap-1.5 p-2 sm:p-2.5 rounded-lg bg-white border border-[#E2E8F0] text-[11px] sm:text-xs font-semibold text-[#1E293B]">
                  <CheckCircle2 className="h-3.5 w-3.5 text-emerald-600 shrink-0 mt-0.5" aria-hidden="true" />
                  <span>{feat}</span>
                </div>
              ))}
            </div>

            {/* Action Buttons & Targeted Support Line */}
            <div className="space-y-2.5 pt-0.5">
              <div className="flex flex-col sm:flex-row items-center gap-2 sm:gap-3">
                <button
                  id={`cta-primary-${activeTab}`}
                  type="button"
                  onClick={() => {
                    if (activeTab === "developers") {
                      if (onOpenApiKeys) onOpenApiKeys();
                      else if (onOpenApiDocs) onOpenApiDocs();
                      else onRegister();
                    } else {
                      onRegister();
                    }
                  }}
                  className="w-full sm:w-auto min-h-[48px] px-6 sm:px-7 py-3 bg-[#0F2D5C] hover:bg-[#17407E] active:bg-[#0A1E3F] text-white font-bold rounded-xl text-xs sm:text-sm shadow-xs transition-colors cursor-pointer flex items-center justify-center gap-2 touch-manipulation focus:outline-none focus:ring-2 focus:ring-offset-2 focus:ring-[#0F2D5C]"
                >
                  <UserPlus className="h-4 w-4 text-white" aria-hidden="true" />
                  <span>{current.primaryCTA}</span>
                  <ArrowRight className="h-4 w-4 text-white" aria-hidden="true" />
                </button>

                <button
                  id={`cta-secondary-${activeTab}`}
                  type="button"
                  onClick={() => {
                    if (activeTab === "developers") {
                      if (onOpenApiDocs) onOpenApiDocs();
                      else onRegister();
                    } else if (activeTab === "businesses") {
                      onContactSales();
                    } else {
                      onRegister();
                    }
                  }}
                  className="w-full sm:w-auto min-h-[48px] px-6 sm:px-7 py-3 bg-white hover:bg-[#F1F5F9] active:bg-[#E2E8F0] text-[#0F2D5C] border border-[#CBD5E1] font-bold rounded-xl text-xs sm:text-sm transition-colors cursor-pointer flex items-center justify-center gap-2 touch-manipulation focus:outline-none focus:ring-2 focus:ring-offset-2 focus:ring-[#0F2D5C]"
                >
                  {activeTab === "developers" ? (
                    <Code2 className="h-4 w-4 text-[#0F2D5C]" aria-hidden="true" />
                  ) : activeTab === "businesses" ? (
                    <Headphones className="h-4 w-4 text-[#0F2D5C]" aria-hidden="true" />
                  ) : (
                    <CreditCard className="h-4 w-4 text-[#0F2D5C]" aria-hidden="true" />
                  )}
                  <span>{current.secondaryCTA}</span>
                </button>
              </div>

              {/* Specific Support Line */}
              <p className="text-[10.5px] sm:text-xs text-[#374151] flex items-center gap-1.5 pt-0.5">
                <ShieldCheck className="h-3.5 w-3.5 sm:h-4 sm:w-4 text-[#0F2D5C] shrink-0" aria-hidden="true" />
                <span>{current.supportLine}</span>
              </p>
            </div>

        </div>

        {/* Official Android App Showcase Strip */}
        <div className="max-w-4xl mx-auto p-4 sm:p-5 rounded-xl bg-[#0F2D5C] text-white flex flex-col sm:flex-row items-center justify-between gap-4">
          <div className="flex items-start sm:items-center gap-3 text-left">
            <div className="h-10 w-10 rounded-lg bg-white/10 border border-white/15 flex items-center justify-center shrink-0">
              <Smartphone className="h-5 w-5 text-white" aria-hidden="true" />
            </div>
            <div>
              <h3 className="text-sm sm:text-base font-bold text-white">
                Verify NIN, BVN &amp; Pay Bills Faster on the SmartLink NG Android App
              </h3>
              <p className="text-xs text-slate-200 mt-0.5">
                Install the official mobile app from Google Play for one-tap wallet funding, instant slip downloads, and real-time notifications.
              </p>
            </div>
          </div>
          <a
            id="cta-google-play-download"
            href="https://play.google.com/store/apps/details?id=ng.com.smartlinkng"
            target="_blank"
            rel="noopener noreferrer"
            className="min-h-[44px] px-4 py-2 bg-white hover:bg-slate-100 text-[#0F2D5C] font-bold text-xs rounded-lg flex items-center gap-2 transition-colors whitespace-nowrap shrink-0 focus:outline-none focus:ring-2 focus:ring-offset-2 focus:ring-white"
          >
            <svg className="h-4 w-4 shrink-0" viewBox="0 0 24 24" aria-hidden="true">
              <path fill="#4285F4" d="M3.61 1.814L13.793 12 3.61 22.186a1.75 1.75 0 0 1-.485-1.22V3.034c0-.463.175-.893.485-1.22z" />
              <path fill="#34A853" d="M17.245 8.548L13.793 12l3.452 3.452 3.896-2.222a1.4 1.4 0 0 0 0-2.46l-3.896-2.222z" />
              <path fill="#FBBC05" d="M13.793 12L3.61 22.186c.353.37.878.525 1.448.2l12.187-6.934L13.793 12z" />
              <path fill="#EA4335" d="M17.245 8.548L5.058 1.614c-.57-.325-1.095-.17-1.448.2L13.793 12l3.452-3.452z" />
            </svg>
            <span>Download on Google Play</span>
          </a>
        </div>

        {/* Global Bottom Reassurance */}
        <div className="pt-4 flex flex-wrap items-center justify-center gap-6 sm:gap-10 text-xs text-[#374151]">
          <span className="flex items-center gap-1.5">
            <ShieldCheck className="h-4 w-4 text-emerald-600" aria-hidden="true" />
            Instant Automated Dispatch
          </span>
          <span className="flex items-center gap-1.5">
            <ShieldCheck className="h-4 w-4 text-emerald-600" aria-hidden="true" />
            Dedicated Virtual Account Funding
          </span>
          <span className="flex items-center gap-1.5">
            <ShieldCheck className="h-4 w-4 text-emerald-600" aria-hidden="true" />
            24/7 Nigerian Support Desk
          </span>
        </div>

      </div>
    </section>
  );
};

export default LandingCTASection;

