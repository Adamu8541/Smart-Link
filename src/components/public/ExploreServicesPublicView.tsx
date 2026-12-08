/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import React from "react";
import { ArrowRight, Lock, LogIn, UserPlus, Code2 } from "lucide-react";
import SEOHead from "../landing/SEOHead";
import LandingHeader from "../landing/LandingHeader";
import LandingFooter from "../landing/LandingFooter";

interface ExploreServicesPublicViewProps {
  onLogin: () => void;
  onRegister: () => void;
  onGetStarted?: () => void;
  onNavigateHome: (targetSection?: string) => void;
  onNavigateLegal?: (docId?: string) => void;
  onOpenApiDocs?: () => void;
  onSelectServiceItem?: (serviceId: string) => void;
  onSelectService?: (serviceId: string) => void;
}

export const ExploreServicesPublicView: React.FC<ExploreServicesPublicViewProps> = ({
  onLogin,
  onRegister,
  onGetStarted,
  onNavigateHome,
  onNavigateLegal,
  onOpenApiDocs,
}) => {
  const triggerGetStarted = onGetStarted || onRegister;

  const handleHeaderSection = (sectionId: string) => {
    if ((sectionId === "api-section" || sectionId === "api") && onOpenApiDocs) {
      onOpenApiDocs();
      return;
    }
    onNavigateHome(sectionId);
  };

  return (
    <div className="min-h-screen flex flex-col bg-[#F9FAFB] font-sans text-[#111827] antialiased">
      <SEOHead
        title="Member Portal Access | Smart Link NG"
        description="Sign in or create an account on SmartLink NG to access identity verification, corporate filings, and utility settlement workflows."
        canonicalUrl="https://smartlinkng.com.ng/explore-services"
      />

      <LandingHeader
        onLogin={onLogin}
        onRegister={onRegister}
        onGetStarted={triggerGetStarted}
        onNavigateSection={handleHeaderSection}
        onOpenApiDocs={onOpenApiDocs}
      />

      <main className="flex-1 flex items-center justify-center px-4 sm:px-6 lg:px-8 py-16">
        <div className="max-w-xl w-full bg-white rounded-3xl border border-slate-200 p-8 sm:p-10 shadow-xs text-center space-y-6">
          <div className="w-12 h-12 rounded-2xl bg-[#0F2D5C]/10 text-[#0F2D5C] flex items-center justify-center mx-auto">
            <Lock className="h-6 w-6" aria-hidden="true" />
          </div>

          <div className="space-y-2">
            <h1 className="text-2xl sm:text-3xl font-extrabold text-slate-900 tracking-tight">
              Sign In to Access Portal Services
            </h1>
            <p className="text-xs sm:text-sm text-slate-600 leading-relaxed">
              Full service workflows and account pricing are available exclusively inside your authenticated SmartLink NG dashboard.
            </p>
          </div>

          <div className="flex flex-col sm:flex-row items-center justify-center gap-3 pt-2">
            <button
              type="button"
              onClick={onLogin}
              className="w-full sm:w-auto min-h-[48px] px-6 py-3 bg-[#0F2D5C] hover:bg-[#17407E] text-white font-bold text-xs sm:text-sm rounded-xl flex items-center justify-center gap-2 cursor-pointer shadow-xs transition-colors"
            >
              <LogIn className="h-4 w-4" aria-hidden="true" />
              <span>Sign In to Portal</span>
              <ArrowRight className="h-4 w-4" aria-hidden="true" />
            </button>

            <button
              type="button"
              onClick={triggerGetStarted}
              className="w-full sm:w-auto min-h-[48px] px-6 py-3 bg-white hover:bg-slate-50 text-[#0F2D5C] border border-[#0F2D5C] font-bold text-xs sm:text-sm rounded-xl flex items-center justify-center gap-2 cursor-pointer transition-colors"
            >
              <UserPlus className="h-4 w-4" aria-hidden="true" />
              <span>Create Free Account</span>
            </button>
          </div>

          {onOpenApiDocs && (
            <div className="pt-4 border-t border-slate-100">
              <button
                type="button"
                onClick={onOpenApiDocs}
                className="inline-flex items-center gap-1.5 text-xs font-semibold text-[#0F2D5C] hover:underline cursor-pointer bg-transparent border-none"
              >
                <Code2 className="h-3.5 w-3.5" aria-hidden="true" />
                <span>View Public Developer API Documentation</span>
              </button>
            </div>
          )}
        </div>
      </main>

      <LandingFooter
        onNavigateSection={handleHeaderSection}
        onLogin={onLogin}
        onRegister={onRegister}
        onNavigateLegal={onNavigateLegal}
        onOpenApiDocs={onOpenApiDocs}
        activeInfoTab={null}
        setActiveInfoTab={() => {}}
      />
    </div>
  );
};

export default ExploreServicesPublicView;
