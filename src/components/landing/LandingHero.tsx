/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import React from "react";
import {
  ArrowRight,
  ShieldCheck,
  Zap,
  Lock,
} from "lucide-react";

interface LandingHeroProps {
  onGetStarted: () => void;
  onExploreServices: () => void;
  onLogin?: () => void;
}

export const LandingHero: React.FC<LandingHeroProps> = ({
  onGetStarted,
  onExploreServices,
  onLogin,
}) => {
  return (
    <section id="hero-section" className="relative overflow-hidden bg-white text-[#111827] py-6 sm:py-10 lg:py-14 border-b border-[#E5E7EB]">
      
      {/* Background Subtle Overlay */}
      <div className="absolute inset-0 bg-[radial-gradient(rgba(15,45,92,0.04)_1px,transparent_1px)] [background-size:24px_24px] pointer-events-none" />

      <div className="max-w-4xl mx-auto px-3.5 sm:px-6 lg:px-8 relative z-10 text-center w-full">
        <div className="w-full flex flex-col gap-3.5 sm:gap-5">
          
          {/* Main Semantic H1 Headline */}
          <h1
            id="hero-main-heading"
            className="text-lg sm:text-2xl md:text-3xl lg:text-4xl font-extrabold tracking-tight leading-[1.25] text-[#111827]"
          >
            Instant Identity Verification, Business Filing &amp;{" "}
            <span className="text-[#0F2D5C]">
              Automated Utility Bills in Nigeria
            </span>
          </h1>

          {/* High-Intent Subheading */}
          <p
            id="hero-subheading"
            className="text-xs sm:text-sm md:text-base text-[#374151] font-normal leading-relaxed max-w-2xl mx-auto"
          >
            Verify NIN and BVN records with slip downloads, register businesses with CAC, and settle electricity, data, and utility transactions in seconds through one unified portal and developer API.
          </p>

          {/* 3 Focused Benefit Cards */}
          <div
            id="hero-benefits-grid"
            className="grid grid-cols-1 md:grid-cols-3 gap-2 sm:gap-3 pt-0.5 text-left max-w-3xl mx-auto w-full"
          >
            <div className="flex items-start gap-2 p-2.5 sm:p-3 rounded-xl bg-[#F8FAFC] border border-[#E2E8F0] shadow-2xs">
              <ShieldCheck className="h-4 w-4 text-[#0F2D5C] shrink-0 mt-0.5" aria-hidden="true" />
              <div>
                <h2 className="text-xs sm:text-sm font-bold text-[#0F2D5C]">Instant Verification &amp; Slips</h2>
                <p className="text-[10.5px] sm:text-[11px] text-[#374151] mt-0.5 leading-snug">Regular/premium NIN slips, BVN cards, and CAC reports with QR codes.</p>
              </div>
            </div>

            <div className="flex items-start gap-2 p-2.5 sm:p-3 rounded-xl bg-[#F8FAFC] border border-[#E2E8F0] shadow-2xs">
              <Zap className="h-4 w-4 text-[#0F2D5C] shrink-0 mt-0.5" aria-hidden="true" />
              <div>
                <h2 className="text-xs sm:text-sm font-bold text-[#0F2D5C]">Automated Bills &amp; Data</h2>
                <p className="text-[10.5px] sm:text-[11px] text-[#374151] mt-0.5 leading-snug">Zero-delay Disco tokens, cheap SME data bundles, Cable TV, and exam pins.</p>
              </div>
            </div>

            <div className="flex items-start gap-2 p-2.5 sm:p-3 rounded-xl bg-[#F8FAFC] border border-[#E2E8F0] shadow-2xs">
              <Lock className="h-4 w-4 text-[#0F2D5C] shrink-0 mt-0.5" aria-hidden="true" />
              <div>
                <h2 className="text-xs sm:text-sm font-bold text-[#0F2D5C]">Bank-Grade &amp; 99.9% Uptime</h2>
                <p className="text-[10.5px] sm:text-[11px] text-[#374151] mt-0.5 leading-snug">Dedicated virtual account funding, encrypted payouts, and REST APIs.</p>
              </div>
            </div>
          </div>

          {/* Action Buttons */}
          <div
            id="hero-actions"
            className="flex flex-col items-center justify-center gap-2.5 pt-2"
          >
            <div className="flex flex-col sm:flex-row items-center justify-center gap-3 w-full sm:w-auto">
              <button
                id="hero-primary-btn"
                onClick={onLogin || onGetStarted}
                type="button"
                data-tool-name="login"
                data-tool-description="Authenticate user or agent to access client portal"
                data-agent-action="login"
                data-agent-target="auth-portal"
                className="w-full sm:w-auto min-h-[48px] px-8 py-3.5 bg-[#0F2D5C] hover:bg-[#17407E] active:bg-[#0A1E3F] text-white font-bold rounded-xl text-xs sm:text-sm shadow-md transition-all cursor-pointer flex items-center justify-center gap-2 touch-manipulation focus:outline-none focus:ring-2 focus:ring-offset-2 focus:ring-[#0F2D5C]"
              >
                <span>Log in</span>
                <ArrowRight className="h-4 w-4" aria-hidden="true" />
              </button>
              <button
                id="hero-secondary-btn"
                onClick={onGetStarted}
                type="button"
                data-tool-name="register"
                data-tool-description="Create a free SmartLink NG user or agent account"
                data-agent-action="register"
                data-agent-target="auth-portal"
                className="w-full sm:w-auto min-h-[48px] px-8 py-3.5 bg-white hover:bg-[#F5F7FA] active:bg-[#E5E7EB] text-[#0F2D5C] border border-[#0F2D5C] font-bold rounded-xl text-xs sm:text-sm shadow-xs transition-all cursor-pointer flex items-center justify-center gap-2 touch-manipulation focus:outline-none focus:ring-2 focus:ring-offset-2 focus:ring-[#0F2D5C] whitespace-nowrap shrink-0"
              >
                <span>Create Free Account</span>
              </button>
            </div>
            <div className="pt-1 flex justify-center">
              <a
                id="hero-google-play-link"
                href="https://play.google.com/store/apps/details?id=ng.com.smartlinkng"
                target="_blank"
                rel="noopener noreferrer"
                aria-label="Get SmartLink NG on Google Play"
                className="inline-flex items-center gap-2.5 px-4 py-2 min-h-[44px] rounded-xl bg-[#111827] hover:bg-[#0F2D5C] text-white border border-[#1F2937] shadow-xs transition-colors whitespace-nowrap shrink-0 focus:outline-none focus:ring-2 focus:ring-offset-2 focus:ring-[#0F2D5C]"
              >
                <svg className="h-5 w-5 shrink-0" viewBox="0 0 24 24" aria-hidden="true">
                  <path fill="#4285F4" d="M3.61 1.814L13.793 12 3.61 22.186a1.75 1.75 0 0 1-.485-1.22V3.034c0-.463.175-.893.485-1.22z" />
                  <path fill="#34A853" d="M17.245 8.548L13.793 12l3.452 3.452 3.896-2.222a1.4 1.4 0 0 0 0-2.46l-3.896-2.222z" />
                  <path fill="#FBBC05" d="M13.793 12L3.61 22.186c.353.37.878.525 1.448.2l12.187-6.934L13.793 12z" />
                  <path fill="#EA4335" d="M17.245 8.548L5.058 1.614c-.57-.325-1.095-.17-1.448.2L13.793 12l3.452-3.452z" />
                </svg>
                <span className="text-left leading-tight">
                  <span className="block text-[9px] font-medium text-slate-300 tracking-wide">Get it on</span>
                  <span className="block text-xs font-bold text-white">Google Play</span>
                </span>
              </a>
            </div>
            <p className="text-[11px] sm:text-xs text-[#374151] pt-1 flex items-center justify-center gap-1.5 flex-wrap">
              <span>Instant Automated Processing</span>
              <span aria-hidden="true">•</span>
              <span>Dedicated Virtual Account Funding</span>
              <span aria-hidden="true">•</span>
              <span>No Hidden Setup Fees</span>
            </p>
          </div>

        </div>
      </div>
    </section>
  );
};

export default LandingHero;
