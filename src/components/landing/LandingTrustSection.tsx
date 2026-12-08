/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import React from "react";
import { ShieldCheck, Zap, Code, Clock, Lock, CheckCircle2, Award, Building2 } from "lucide-react";

export const LandingTrustSection: React.FC = () => {
  const trustBadges = [
    {
      id: "secure-payments",
      title: "CBN-Licensed Payment Partners",
      description: "Wallet funding and checkouts route exclusively through CBN-licensed, PCI-DSS compliant partner gateways and virtual banks.",
      icon: ShieldCheck,
      badgeText: "Partner Rails",
    },
    {
      id: "data-privacy",
      title: "NDPA 2023 & NDPR Aligned",
      description: "Consent-driven identity validation managed under the Nigeria Data Protection Act (NDPA) 2023 and NDPR safeguards.",
      icon: Lock,
      badgeText: "NDPA 2023",
    },
    {
      id: "uninterrupted-service",
      title: "High-Availability Routing",
      description: "Multi-provider failover architecture engineered toward a 99.9% operational availability target during peak traffic.",
      icon: Clock,
      badgeText: "99.9% Target",
    },
    {
      id: "rapid-api",
      title: "Rapid API Performance",
      description: "Optimized for efficiency, our sub-second API routing ensures your applications deliver fast, real-time verification results.",
      icon: Zap,
      badgeText: "Sub-second Latency",
    },
    {
      id: "proactive-oversight",
      title: "Proactive Oversight",
      description: "Round-the-clock monitoring 24/7/365 to proactively detect and resolve provider routing issues before they impact your flow.",
      icon: Code,
      badgeText: "24/7/365 Monitor",
    },
  ];

  return (
    <section id="trust-section" aria-labelledby="trust-heading" className="py-6 sm:py-10 bg-[#F5F7FA] border-b border-[#E5E7EB]">
      <div className="max-w-7xl mx-auto px-3.5 sm:px-6 lg:px-8">
        
        {/* Header Title */}
        <div className="text-center space-y-1.5 max-w-3xl mx-auto mb-5 sm:mb-8">
          <p className="text-xs font-semibold text-[#0F2D5C] flex items-center justify-center gap-1.5">
            <Award className="h-3.5 w-3.5" aria-hidden="true" />
            <span>Registered Enterprise</span>
            <span aria-hidden="true">·</span>
            <span>CAC RC 9347502</span>
          </p>
          <h2 id="trust-heading" className="text-lg sm:text-2xl lg:text-3xl font-bold text-[#111827] tracking-tight">
            Built for Enterprise Reliability
          </h2>
          <p className="text-xs sm:text-sm text-[#4B5563] font-normal max-w-2xl mx-auto leading-relaxed">
            Your business operations require infrastructure that is both stable and verifiable. SmartLink provides a registered digital foundation to process verifications and bills with clarity.
          </p>
        </div>

        {/* 5 Badges Display Grid */}
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-2.5 lg:gap-3.5">
          {trustBadges.map((badge) => {
            const IconComponent = badge.icon;
            return (
              <div
                key={badge.id}
                id={`trust-badge-${badge.id}`}
                className="bg-white border border-[#E5E7EB] rounded-xl p-3 sm:p-4 shadow-xs hover:border-[#0F2D5C] transition-all flex flex-col justify-between group"
              >
                <div className="space-y-2">
                  <div className="flex items-center justify-between gap-2">
                    <div className="h-7 w-7 sm:h-8 sm:w-8 rounded-lg bg-[#0F2D5C] text-white flex items-center justify-center shadow-xs group-hover:scale-105 transition-transform duration-200 shrink-0">
                      <IconComponent className="h-3.5 w-3.5 sm:h-4 sm:w-4" aria-hidden="true" />
                    </div>
                    <span className="text-[10px] font-semibold text-[#0F2D5C]">
                      {badge.badgeText}
                    </span>
                  </div>

                  <h3 className="text-xs sm:text-sm font-bold text-[#111827] pt-0.5">
                    {badge.title}
                  </h3>

                  <p className="text-[10.5px] sm:text-[11px] text-[#4B5563] font-normal leading-relaxed">
                    {badge.description}
                  </p>
                </div>

                <div className="pt-2 mt-1.5 border-t border-[#E5E7EB] flex items-center gap-1.5 text-[9.5px] sm:text-[10px] font-semibold text-[#0F2D5C]">
                  <CheckCircle2 className="h-3 w-3 text-[#0F2D5C] shrink-0" aria-hidden="true" />
                  <span>Verified Architecture</span>
                </div>
              </div>
            );
          })}
        </div>

        {/* Statutory Entity & Independent Facilitator Verification Strip */}
        <div className="mt-4 grid grid-cols-1 md:grid-cols-2 gap-2.5 lg:gap-3.5">
          <div className="bg-white border border-[#E5E7EB] rounded-xl p-3.5 sm:p-4 flex items-start gap-3">
            <div className="h-8 w-8 rounded-lg bg-[#F5F7FA] border border-[#E5E7EB] text-[#0F2D5C] flex items-center justify-center shrink-0">
              <Building2 className="h-4 w-4" aria-hidden="true" />
            </div>
            <div className="text-left space-y-0.5">
              <h3 className="text-xs font-bold text-[#111827]">
                Smart Link Computer Business (CAC RC 9347502)
              </h3>
              <p className="text-[11px] text-[#4B5563] leading-relaxed">
                Registered Nigerian business entity trading publicly as SmartLink NG and Smart Link Nigeria. All corporate records are publicly verifiable under CAMA.
              </p>
            </div>
          </div>

          <div className="bg-white border border-[#E5E7EB] rounded-xl p-3.5 sm:p-4 flex items-start gap-3">
            <div className="h-8 w-8 rounded-lg bg-[#F5F7FA] border border-[#E5E7EB] text-[#0F2D5C] flex items-center justify-center shrink-0">
              <ShieldCheck className="h-4 w-4" aria-hidden="true" />
            </div>
            <div className="text-left space-y-0.5">
              <h3 className="text-xs font-bold text-[#111827]">
                Independent Third-Party Digital Platform
              </h3>
              <p className="text-[11px] text-[#4B5563] leading-relaxed">
                SmartLink NG is a private technology facilitator routing authorized KYC verification, CAC business filing, and utility token workflows with transparent legal notices.
              </p>
            </div>
          </div>
        </div>

      </div>
    </section>
  );
};

export default LandingTrustSection;
