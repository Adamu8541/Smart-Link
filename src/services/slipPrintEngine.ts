/**
 * SmartLink High-Resolution Slip Print & PDF Export Engine
 *
 * Provides crisp 300 DPI PDF generation, PNG image export,
 * and direct thermal / desktop printing routines.
 */

import type { IdentitySlipData } from "./identitySlipPdfOverlay";
import {
  generateIdentitySlipPdf,
  generateUniversalCertificatePdf,
  sanitizeWinAnsiText,
} from "./identitySlipPdfOverlay";
import type { StandardizedVerificationResult } from "../types/verification";
import { getAuthHeaders } from "./providerService";

export function isValidPdfBytes(data: ArrayBuffer | Uint8Array | null | undefined): boolean {
  if (!data) return false;
  const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
  if (bytes.byteLength < 8) return false;
  // Check for "%PDF" magic header within first 16 bytes
  const limit = Math.min(bytes.byteLength - 4, 16);
  for (let i = 0; i <= limit; i++) {
    if (bytes[i] === 0x25 && bytes[i + 1] === 0x50 && bytes[i + 2] === 0x44 && bytes[i + 3] === 0x46) {
      return true;
    }
  }
  return false;
}

export function resolveStoredUserId(): string | undefined {
  try {
    const raw =
      localStorage.getItem("smart_link_user") ||
      localStorage.getItem("smartlink_user") ||
      sessionStorage.getItem("smart_link_user");
    if (raw) {
      const parsed = JSON.parse(raw);
      return parsed?.uid || parsed?.id || undefined;
    }
  } catch {
    // ignore storage errors
  }
  return undefined;
}

function uint8ArrayToBase64(bytes: Uint8Array): string {
  let binary = "";
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.byteLength; i += chunkSize) {
    const chunk = bytes.subarray(i, Math.min(i + chunkSize, bytes.byteLength));
    binary += String.fromCharCode(...chunk);
  }
  return btoa(binary);
}

function isAndroidWebViewOrInAppBrowser(): boolean {
  if (typeof navigator === "undefined") return false;
  const ua = navigator.userAgent || "";
  return (
    /;\s*wv\)/i.test(ua) ||
    /FBAN|FBAV|Instagram|WhatsApp|Telegram|Line\/|MicroMessenger|Twitter|Snapchat/i.test(ua)
  );
}

function sanitizeClientFilename(name: string, ext = ".pdf"): string {
  const cleaned = String(name || "SmartLink_Document")
    .replace(/["\\\r\n/:?*<>|]+/g, "_")
    .trim();
  const base = cleaned || "SmartLink_Document";
  return base.toLowerCase().endsWith(ext.toLowerCase()) ? base : `${base}${ext}`;
}

const recentAutoDownloadedRefs = new Map<string, number>();

export class SlipPrintEngine {
  static hasRecentlyAutoDownloaded(key?: string): boolean {
    if (!key) return false;
    const ts = recentAutoDownloadedRefs.get(key);
    if (!ts) return false;
    if (Date.now() - ts > 120_000) {
      recentAutoDownloadedRefs.delete(key);
      return false;
    }
    return true;
  }

  static markAutoDownloaded(key?: string): void {
    if (!key) return;
    recentAutoDownloadedRefs.set(key, Date.now());
  }

  /**
   * Builds normalized key/value certificate PDF for any verification service
   * (Bank Account, TIN, Voter Card, Driver License, CAC, Phone) or as an unbreakable
   * offline/fallback PDF if template fetch fails.
   */
  static async generateUniversalVerificationPdfBytes(
    result: StandardizedVerificationResult,
    slipData?: IdentitySlipData
  ): Promise<Uint8Array> {
    const dataObj: any = result.data || {};
    const rawFields: any = dataObj.rawFields || {};
    const resolvedSlip = slipData || this.buildIdentitySlipData(result);
    const fields: Array<{ label: string; value: string }> = [];
    const seenLabels = new Set<string>();

    const addField = (label: string, val: unknown) => {
      const cleanVal = sanitizeWinAnsiText(val);
      const normLabel = label.toLowerCase();
      if (!cleanVal || seenLabels.has(normLabel)) return;
      seenLabels.add(normLabel);
      fields.push({ label, value: cleanVal });
    };

    const svc = String(result.service || "").toUpperCase();
    if (svc.includes("BANK")) {
      addField("Account Name", dataObj.accountName || dataObj.fullName || dataObj.account_name || rawFields.account_name);
      addField("Account Number", dataObj.accountNumber || dataObj.account_number || rawFields.account_number || result.verifiedId);
      addField("Bank Name", dataObj.bankName || dataObj.bank_name || rawFields.bank_name);
      addField("Bank Code", dataObj.bankCode || dataObj.bank_code || rawFields.bank_code);
      addField("BVN", dataObj.bvn || rawFields.bvn);
      addField("Status", dataObj.status || result.status || "VERIFIED");
    } else if (svc.includes("TIN")) {
      addField("Taxpayer / Entity Name", dataObj.taxpayerName || dataObj.companyName || dataObj.fullName || dataObj.name);
      addField("TIN Number", dataObj.tin || dataObj.tinNumber || dataObj.taxIdentificationNumber || result.verifiedId);
      addField("RC / BN Number", dataObj.rcNumber || dataObj.registrationNumber);
      addField("Tax Office", dataObj.taxOffice || dataObj.jtbOffice || dataObj.tax_office);
      addField("Tax Authority", dataObj.taxAuthority || "Joint Tax Board (JTB) / FIRS");
      addField("Phone Number", dataObj.phoneNumber || dataObj.phone);
      addField("Email", dataObj.email);
      addField("Tax Status", dataObj.taxStatus || dataObj.status || "ACTIVE");
    } else {
      addField("Full / Entity Name", resolvedSlip.fullName || dataObj.companyName || dataObj.taxpayerName || dataObj.accountName);
      addField("First Name", resolvedSlip.firstName);
      addField("Middle Name", resolvedSlip.middleName);
      addField("Surname / Last Name", resolvedSlip.lastName || resolvedSlip.surname);
      addField("National ID (NIN)", resolvedSlip.nin);
      addField("BVN", resolvedSlip.bvn);
      addField("Verified ID", result.verifiedId || resolvedSlip.idNumber);
      addField("Date of Birth", resolvedSlip.dateOfBirth);
      addField("Gender", resolvedSlip.gender);
      addField("Phone Number", resolvedSlip.phoneNumber || resolvedSlip.phone);
      addField("Tracking ID", resolvedSlip.trackingId);
      addField("Address", resolvedSlip.address || resolvedSlip.addressLine1);
      addField("LGA", resolvedSlip.residenceLga || resolvedSlip.lga || resolvedSlip.originLga);
      addField("State", resolvedSlip.residenceState || resolvedSlip.state || resolvedSlip.originState);
    }

    // Append up to 16 total scalar fields from dataObj for completeness
    const skipKeys = new Set([
      "photo", "photourl", "photo_url", "image", "imageurl", "rawphoto", "base64image",
      "applicant_photo", "picture", "avatar", "rawfields", "rawproviderdata", "raw",
      "slipid", "qrverificationurl", "verificationurl", "password", "pin"
    ]);
    for (const [k, v] of Object.entries(dataObj)) {
      if (fields.length >= 16) break;
      if (skipKeys.has(k.toLowerCase())) continue;
      if (v === null || v === undefined || typeof v === "object") continue;
      const prettyLabel = k
        .replace(/([A-Z])/g, " $1")
        .replace(/[_-]+/g, " ")
        .replace(/\b\w/g, (c) => c.toUpperCase())
        .trim();
      addField(prettyLabel, v);
    }

    return generateUniversalCertificatePdf({
      ...resolvedSlip,
      serviceTitle: result.serviceTitle || `${result.service || "Identity"} Verification`,
      service: result.service,
      reference: result.reference,
      receiptNumber: result.receiptNumber,
      providerName: result.providerName,
      verifiedId: result.verifiedId,
      maskedId: result.maskedId,
      verificationDate: result.timestamp ? new Date(result.timestamp) : new Date(),
      fields,
    });
  }

  /**
   * Stages PDF bytes on the server so WebViews, iOS Safari, and DownloadManager
   * can save via a real HTTPS Content-Disposition: attachment endpoint.
   */
  static async stageServerDownloadUrl(
    pdfBytesOrBlob: Uint8Array | Blob,
    filename: string,
    userId?: string
  ): Promise<string | null> {
    try {
      const effectiveUserId = userId || resolveStoredUserId();
      const bytes =
        pdfBytesOrBlob instanceof Blob
          ? new Uint8Array(await pdfBytesOrBlob.arrayBuffer())
          : new Uint8Array(pdfBytesOrBlob);
      if (!isValidPdfBytes(bytes) || bytes.byteLength > 5.5 * 1024 * 1024) {
        return null;
      }
      const headers = await getAuthHeaders(effectiveUserId);
      const controller = typeof AbortController !== "undefined" ? new AbortController() : null;
      const timer = controller ? setTimeout(() => controller.abort(), 5000) : null;
      try {
        const res = await fetch("/api/slips/stage-download", {
          method: "POST",
          headers,
          signal: controller ? controller.signal : undefined,
          body: JSON.stringify({
            userId: effectiveUserId,
            filename: sanitizeClientFilename(filename),
            pdfBase64: uint8ArrayToBase64(bytes),
          }),
        });
        if (!res.ok) return null;
        const json = await res.json().catch(() => null);
        return json?.success && json?.downloadUrl ? String(json.downloadUrl) : null;
      } finally {
        if (timer) clearTimeout(timer);
      }
    } catch {
      return null;
    }
  }
  /**
   * Helper to extract and normalize provider data into IdentitySlipData,
   * disambiguating first name and surname from fullName, and sniffing all photo fields.
   */
  static buildIdentitySlipData(result: StandardizedVerificationResult): IdentitySlipData {
    const d: any = result.data || {};
    const rawFields: any = (result.data as any)?.rawFields || {};

    const candidatePhoto = (
      d.photoUrl ||
      d.photo_url ||
      d.photo ||
      d.image ||
      d.imageUrl ||
      d.image_url ||
      d.rawPhoto ||
      d.raw_photo ||
      d.base64Image ||
      d.base64_image ||
      d.applicant_photo ||
      d.picture ||
      d.avatar ||
      d.passport ||
      d.passport_photo ||
      d.face ||
      d.face_image ||
      d.data?.photoUrl ||
      d.data?.photo_url ||
      d.data?.photo ||
      d.data?.image ||
      d.data?.applicant_photo ||
      d.data?.base64Image ||
      rawFields.photo ||
      rawFields.photoUrl ||
      rawFields.photo_url ||
      rawFields.image ||
      rawFields.applicant_photo ||
      rawFields.base64Image ||
      rawFields.base64_image ||
      rawFields.picture ||
      rawFields.avatar ||
      rawFields.passport ||
      (result as any).photoUrl ||
      (result as any).photo ||
      (result as any).rawPhoto ||
      (result as any).image ||
      (result as any).holderData?.photoUrl ||
      (result as any).holderData?.photo ||
      ""
    ).toString().trim();

    const candidateDob = (
      d.dateOfBirth ||
      d.dob ||
      d.birthdate ||
      d.birthDate ||
      d.date_of_birth ||
      d.birth_date ||
      d.data?.dateOfBirth ||
      d.data?.dob ||
      d.data?.birthdate ||
      d.data?.birthDate ||
      d.data?.date_of_birth ||
      rawFields.dateOfBirth ||
      rawFields.dob ||
      rawFields.birthdate ||
      rawFields.birthDate ||
      rawFields.date_of_birth ||
      rawFields.birth_date ||
      (result as any).dateOfBirth ||
      (result as any).dob ||
      (result as any).birthdate ||
      (result as any).birthDate ||
      (result as any).date_of_birth ||
      (result as any).holderData?.dateOfBirth ||
      (result as any).holderData?.dob ||
      (result as any).holderData?.birthdate ||
      ""
    ).toString().trim();

    let fName = (
      d.firstName ||
      (d as any).first_name ||
      (d as any).firstname ||
      rawFields.firstName ||
      ""
    ).trim();

    let lName = (
      d.lastName ||
      (d as any).surname ||
      (d as any).last_name ||
      rawFields.lastName ||
      rawFields.surname ||
      ""
    ).trim();

    const fFullName = (
      d.fullName ||
      (d as any).name ||
      rawFields.fullName ||
      ""
    ).trim();

    // Disambiguate if surname is missing or equal to first name
    if ((!lName || (fName && lName.toLowerCase() === fName.toLowerCase())) && fFullName) {
      const parts = fFullName.split(/\s+/).filter(Boolean);
      if (parts.length >= 2) {
        const others = parts.filter((p) => !fName || p.toLowerCase() !== fName.toLowerCase());
        lName = others.length > 0 ? others.join(" ") : parts[1] || parts[0];
      }
    }

    if (!fName && fFullName) {
      const parts = fFullName.split(/\s+/).filter(Boolean);
      if (parts.length >= 2) {
        if (lName) {
          const others = parts.filter((p) => p.toLowerCase() !== lName.toLowerCase());
          fName = others[0] || parts[1];
        } else {
          lName = parts[0];
          fName = parts[1];
        }
      } else {
        fName = parts[0] || "";
      }
    }

    return {
      firstName: fName,
      lastName: lName,
      surname: lName,
      middleName:
        d.middleName ||
        (d as any).middle_name ||
        (d as any).middlename ||
        (d as any).otherName ||
        (d as any).other_name ||
        (d as any).otherNames ||
        (d as any).other_names ||
        rawFields.middleName ||
        rawFields.middle_name ||
        rawFields.middlename ||
        rawFields.otherName ||
        rawFields.other_name ||
        rawFields.otherNames,
      otherName:
        d.otherName ||
        (d as any).other_name ||
        (d as any).otherNames ||
        (d as any).other_names ||
        d.middleName ||
        (d as any).middle_name ||
        (d as any).middlename,
      fullName: fFullName || [lName, fName].filter(Boolean).join(" ") || "RECORD CONFIRMED",
      gender: d.gender || (d as any).sex || "M",
      dateOfBirth: candidateDob,
      dob: candidateDob,
      birthdate: candidateDob,
      birthDate: candidateDob,
      photoUrl: candidatePhoto,
      photo: candidatePhoto,
      rawPhoto: candidatePhoto,
      image: candidatePhoto,
      nin: (() => {
        // Collect all possible candidate NIN fields returned from provider
        const candidates = [
          d.nin,
          d.national_identity_number,
          d.nationalId,
          d.national_id,
          d.vnin,
          d.vNin,
          d.idNumber,
          d.id_number,
          d.identificationNumber,
          d.identityNumber,
          rawFields.nin,
          rawFields.national_identity_number,
          rawFields.nationalId,
          rawFields.national_id,
          rawFields.vnin,
          rawFields.vNin,
          rawFields.idNumber,
          result.verifiedId,
          (result as any).idNumber,
          (result as any).identificationNumber,
          (result as any).nin,
          (result as any).searchQuery,
          (result as any).query,
          result.maskedId,
        ].filter(Boolean).map((v) => String(v).trim());

        // Prefer exact 11-digit unmasked NIN
        const clean11 = candidates.find((c) => c.replace(/\D/g, "").length === 11);
        if (clean11) return clean11.replace(/\D/g, "");

        // Otherwise return first non-empty candidate
        return candidates[0] || "";
      })(),
      bvn: (() => {
        const candidates = [
          d.bvn,
          d.bvnNumber,
          d.bvn_number,
          rawFields.bvn,
          rawFields.bvnNumber,
          rawFields.bvn_number,
          (result as any).bvn,
          ((result.service || "").toUpperCase().includes("BVN") ? result.verifiedId : undefined),
        ].filter(Boolean).map((v) => String(v).trim());
        const clean11 = candidates.find((c) => c.replace(/\D/g, "").length === 11);
        if (clean11) return clean11.replace(/\D/g, "");
        return candidates[0] || undefined;
      })(),
      idNumber: (() => {
        const rawNin =
          d.nin ||
          d.national_identity_number ||
          d.nationalId ||
          d.national_id ||
          d.idNumber ||
          rawFields.nin ||
          result.verifiedId ||
          (result as any).identificationNumber;
        return rawNin ? String(rawNin).trim() : undefined;
      })(),
      trackingId: (() => {
        const raw =
          d.trackingId ||
          d.tracking_id ||
          d.trackingID ||
          rawFields.trackingId ||
          rawFields.tracking_id ||
          rawFields.trackingID ||
          (result as any).trackingId ||
          (result as any).tracking_id;
        return raw ? String(raw).trim() : undefined;
      })(),
      phoneNumber: (() => {
        const raw =
          d.phoneNumber ||
          d.phone ||
          d.phone_number ||
          d.telephone ||
          d.mobile ||
          d.mobile_number ||
          d.phoneNo ||
          d.phone_no ||
          d.phoneNumber1 ||
          d.telephoneno ||
          d.telephone_number ||
          rawFields.phoneNumber ||
          rawFields.phone ||
          rawFields.phone_number ||
          rawFields.telephone ||
          rawFields.mobile ||
          rawFields.mobile_number ||
          rawFields.phoneNo ||
          rawFields.phone_no ||
          rawFields.phoneNumber1 ||
          rawFields.telephoneno ||
          rawFields.telephone_number ||
          (result as any).phoneNumber ||
          (result as any).phone ||
          (result as any).phone_number ||
          (result as any).userPhone;
        return raw ? String(raw).trim() : undefined;
      })(),
      phone: (() => {
        const raw =
          d.phone ||
          d.phoneNumber ||
          d.phone_number ||
          rawFields.phone ||
          rawFields.phoneNumber ||
          rawFields.phone_number;
        return raw ? String(raw).trim() : undefined;
      })(),
      maritalStatus:
        d.maritalStatus ||
        d.marital_status ||
        rawFields.maritalStatus ||
        rawFields.marital_status ||
        "Single",
      enrolmentInstitution:
        d.enrolmentInstitution ||
        d.institution ||
        d.bank ||
        d.enrolment_institution ||
        rawFields.enrolmentInstitution ||
        rawFields.institution ||
        rawFields.bank ||
        "NIBSS",
      enrolmentBranch:
        d.enrolmentBranch ||
        d.branch ||
        d.enrolment_branch ||
        rawFields.enrolmentBranch ||
        rawFields.branch ||
        "HEAD OFFICE",
      originState:
        d.originState ||
        d.stateOfOrigin ||
        d.state_of_origin ||
        d.origin_state ||
        d.state ||
        rawFields.originState ||
        rawFields.stateOfOrigin ||
        rawFields.state_of_origin ||
        rawFields.state,
      originLga:
        d.originLga ||
        d.lgaOfOrigin ||
        d.lga_of_origin ||
        d.origin_lga ||
        d.lga ||
        rawFields.originLga ||
        rawFields.lgaOfOrigin ||
        rawFields.lga_of_origin ||
        rawFields.lga,
      residenceState:
        d.residenceState ||
        d.stateOfResidence ||
        d.residence_state ||
        d.state_of_residence ||
        d.state ||
        rawFields.residenceState ||
        rawFields.stateOfResidence ||
        rawFields.residence_state ||
        rawFields.state,
      residenceLga:
        d.residenceLga ||
        d.lgaOfResidence ||
        d.residence_lga ||
        d.lga_of_residence ||
        d.lga ||
        rawFields.residenceLga ||
        rawFields.lgaOfResidence ||
        rawFields.residence_lga ||
        rawFields.lga,
      address:
        d.address ||
        d.residence_address ||
        d.residential_address ||
        d.home_address ||
        rawFields.address ||
        rawFields.residence_address ||
        rawFields.residential_address,
      addressLine1:
        d.addressLine1 ||
        d.street ||
        d.residence_address ||
        d.residential_address ||
        d.address ||
        rawFields.addressLine1 ||
        rawFields.street ||
        rawFields.residence_address ||
        rawFields.address,
      addressLine2:
        d.addressLine2 ||
        d.lga ||
        d.residence_lga ||
        rawFields.addressLine2 ||
        rawFields.lga,
      lga:
        d.lga ||
        d.residence_lga ||
        d.lga_of_residence ||
        d.lgaOfOrigin ||
        d.town ||
        d.city ||
        rawFields.lga ||
        rawFields.residence_lga ||
        rawFields.lga_of_residence,
      state:
        d.state ||
        d.residence_state ||
        d.state_of_residence ||
        d.stateOfResidence ||
        d.stateOfOrigin ||
        d.state_of_origin ||
        rawFields.state ||
        rawFields.residence_state ||
        rawFields.state_of_residence,
      slipType:
        (result as any).slipType ||
        (result as any).formatType ||
        (result as any).selectedSlip?.formatId ||
        (result as any).selectedSlip?.id ||
        (result.data as any)?.slipType,
      providerReference: result.reference || (result as any).providerReference,
      engineTransactionId: result.receiptNumber || (result as any).slipId || (result as any).id,
      verificationDate: new Date(),
    };
  }

  /**
   * Generates official overlaid PDF bytes (using authentic background template)
   */
  static async generateOverlayPdfBytes(
    data: IdentitySlipData,
    requestedType?: string,
    userId?: string
  ): Promise<Uint8Array> {
    const isBvnSlip =
      requestedType === "BVN_SLIP" ||
      requestedType === "BVN_SLIP_1" ||
      requestedType === "STANDARD_SLIP" ||
      data.slipType === "BVN_SLIP" ||
      data.slipType === "BVN_SLIP_1" ||
      (typeof data.slipType === "string" && data.slipType.toUpperCase().includes("BVN_SLIP"));

    const isBvnCard =
      !isBvnSlip && (
        requestedType === "BVN_CARD" ||
        requestedType === "BVN" ||
        requestedType === "BVN_PLASTIC" ||
        data.slipType === "BVN_CARD" ||
        data.slipType === "BVN" ||
        (typeof data.slipType === "string" && data.slipType.toUpperCase().includes("BVN_CARD"))
      );

    const isRegular =
      !isBvnSlip && !isBvnCard && (
        requestedType === "REGULAR" ||
        requestedType === "NIN_REGULAR" ||
        data.slipType === "REGULAR" ||
        data.slipType === "NIN_REGULAR" ||
        (typeof data.slipType === "string" && data.slipType.toUpperCase().includes("REGULAR"))
      );

    let templateBuffer: ArrayBuffer | null = null;
    const templateUrls = isBvnSlip
      ? [
          "/templates/BVN%20Slip.pdf",
          "/templates/BVN Slip.pdf",
          "/templates/BVN%20SLIP.pdf",
          "/BVN%20Slip.pdf",
          "/assets/BVN%20Slip.pdf",
          "/assets/BVN%20SLIP.pdf",
        ]
      : isBvnCard
      ? [
          "/templates/BVN%20Card.pdf",
          "/templates/BVN Card.pdf",
          "/BVN%20Card.pdf",
          "/assets/BVN%20Card.pdf",
        ]
      : isRegular
      ? [
          "/templates/Regular%20Slip.pdf",
          "/templates/Regular Slip.pdf",
          "/Regular%20Slip.pdf",
          "/assets/Regular%20Slip.pdf",
        ]
      : [
          "/templates/Premium%20NIN%20Slip.pdf",
          "/templates/Premium NIN Slip.pdf",
          "/assets/Premium%20NIN%20Slip.pdf",
          "/Premium%20NIN%20Slip.pdf",
        ];

    for (const url of templateUrls) {
      try {
        const res = await fetch(url, { cache: "no-store" });
        if (!res.ok) continue;
        const contentType = (res.headers.get("content-type") || "").toLowerCase();
        if (contentType.includes("text/html") || contentType.includes("application/json")) {
          continue;
        }
        const ab = await res.arrayBuffer();
        if (isValidPdfBytes(ab)) {
          templateBuffer = ab;
          break;
        }
      } catch {
        // try next candidate
      }
    }

    if (!templateBuffer) {
      // Backend generation fallback
      const targetSlipType = isBvnSlip
        ? "BVN_SLIP"
        : isBvnCard
        ? "BVN_CARD"
        : isRegular
        ? "NIN_REGULAR"
        : (data.slipType || "NIN_PREMIUM_WHITE");

      const effectiveUserId = userId || resolveStoredUserId();
      const headers = await getAuthHeaders(effectiveUserId);
      const res = await fetch("/api/slips/generate-overlay-pdf", {
        method: "POST",
        headers,
        body: JSON.stringify({ ...data, userId: effectiveUserId, slipType: targetSlipType }),
      });
      if (res.ok) {
        const contentType = (res.headers.get("content-type") || "").toLowerCase();
        if (!contentType.includes("text/html") && !contentType.includes("application/json")) {
          const arrayBuf = await res.arrayBuffer();
          if (isValidPdfBytes(arrayBuf)) {
            return new Uint8Array(arrayBuf);
          }
        }
      }
      throw new Error("Unable to load valid PDF template from client or server.");
    }

    return await generateIdentitySlipPdf(templateBuffer, {
      ...data,
      slipType: isBvnSlip ? "BVN_SLIP" : isBvnCard ? "BVN_CARD" : isRegular ? "REGULAR" : (data.slipType || "PREMIUM"),
    });
  }

  /**
   * Triggers a download via a real HTTPS Content-Disposition: attachment URL in a hidden iframe
   * (works cleanly in Android WebView DownloadManager & strict in-app browsers without opening popups).
   */
  static triggerIframeUrlDownload(downloadUrl: string): void {
    if (typeof document === "undefined" || !downloadUrl) return;
    const iframe = document.createElement("iframe");
    iframe.style.position = "fixed";
    iframe.style.left = "-9999px";
    iframe.style.top = "-9999px";
    iframe.style.width = "1px";
    iframe.style.height = "1px";
    iframe.style.border = "0";
    iframe.setAttribute("aria-hidden", "true");
    iframe.src = downloadUrl;
    document.body.appendChild(iframe);
    setTimeout(() => {
      if (document.body.contains(iframe)) {
        document.body.removeChild(iframe);
      }
    }, 60_000);
  }

  /**
   * Triggers an immediate browser / mobile / WebView download with multi-tier delivery
   */
  static triggerBlobDownload(
    pdfBytesOrBlob: Uint8Array | Blob,
    filename: string,
    options?: { userId?: string; stagedUrl?: string; mimeType?: string }
  ): void {
    const mimeType = options?.mimeType || "application/pdf";
    const ext = mimeType === "image/png" ? ".png" : ".pdf";
    const cleanFilename = sanitizeClientFilename(filename, ext);

    const blob =
      pdfBytesOrBlob instanceof Blob
        ? (pdfBytesOrBlob.type === mimeType ? pdfBytesOrBlob : new Blob([pdfBytesOrBlob], { type: mimeType }))
        : new Blob([new Uint8Array(pdfBytesOrBlob)], { type: mimeType });

    const nav = navigator as any;
    if (typeof nav?.msSaveOrOpenBlob === "function") {
      nav.msSaveOrOpenBlob(blob, cleanFilename);
      return;
    }

    const triggerAnchor = (href: string, revokeAfterMs?: number) => {
      const link = document.createElement("a");
      link.href = href;
      link.download = cleanFilename;
      link.setAttribute("download", cleanFilename);
      link.rel = "noopener noreferrer";
      link.style.position = "fixed";
      link.style.left = "-9999px";
      link.style.top = "0";
      link.style.width = "1px";
      link.style.height = "1px";
      document.body.appendChild(link);
      try {
        link.click();
      } catch {
        try {
          link.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, view: window }));
        } catch {}
      }
      setTimeout(() => {
        if (document.body.contains(link)) {
          document.body.removeChild(link);
        }
      }, 15_000);
      if (revokeAfterMs) {
        setTimeout(() => {
          try {
            URL.revokeObjectURL(href);
          } catch {}
        }, revokeAfterMs);
      }
    };

    // Android WebView / in-app browser DownloadManager cannot fetch blob: URLs reliably;
    // prefer real HTTPS Content-Disposition attachment URL via hidden iframe, falling back to data: URL.
    if (isAndroidWebViewOrInAppBrowser() && mimeType === "application/pdf") {
      if (options?.stagedUrl) {
        this.triggerIframeUrlDownload(options.stagedUrl);
        return;
      }

      this.stageServerDownloadUrl(blob, cleanFilename, options?.userId).then((stagedUrl) => {
        if (stagedUrl) {
          this.triggerIframeUrlDownload(stagedUrl);
          return;
        }
        if (typeof FileReader !== "undefined") {
          const reader = new FileReader();
          reader.onloadend = () => {
            if (typeof reader.result === "string" && reader.result.startsWith("data:")) {
              triggerAnchor(reader.result);
            } else {
              triggerAnchor(URL.createObjectURL(blob), 180_000);
            }
          };
          reader.readAsDataURL(blob);
        } else {
          triggerAnchor(URL.createObjectURL(blob), 180_000);
        }
      });
      return;
    }

    const downloadUrl = URL.createObjectURL(blob);
    triggerAnchor(downloadUrl, 180_000);
  }

  /**
   * Automatically extracts provider return data, builds the official PDF (with overlay or vector certificate),
   * stages a mobile/WebView direct download URL in the background, and triggers automatic download.
   */
  static async autoExportIdentitySlip(
    result: StandardizedVerificationResult,
    customFilename?: string,
    options?: { forceDownload?: boolean }
  ): Promise<{
    success: boolean;
    pdfBytes?: Uint8Array;
    blob?: Blob;
    serverDownloadUrl?: string | null;
    filename: string;
    slipData: IdentitySlipData;
    error?: string;
  }> {
    const slipData = this.buildIdentitySlipData(result);
    const rawId = (
      slipData.nin ||
      slipData.bvn ||
      slipData.idNumber ||
      result.verifiedId ||
      (result.data as any)?.nin ||
      (result.data as any)?.bvn ||
      ""
    ).toString().trim();
    const safeId = rawId ? rawId.replace(/[^a-zA-Z0-9_-]/g, "") : "";
    const svcUpper = String(result.service || "").toUpperCase();
    const isBvnService = svcUpper.includes("BVN") || Boolean(slipData.bvn);

    const isBvnSlip =
      (result as any).formatId === "BVN_SLIP_1" ||
      (result as any).slipType === "BVN_SLIP_1" ||
      (result as any).slipType === "BVN_SLIP" ||
      (result as any).selectedSlip?.id === "BVN_SLIP_1" ||
      (result as any).selectedSlip?.formatId === "BVN_SLIP_1" ||
      slipData.slipType === "BVN_SLIP" ||
      slipData.slipType === "BVN_SLIP_1";

    const isBvnCard =
      !isBvnSlip && (
        isBvnService ||
        slipData.slipType === "BVN_CARD" ||
        (result as any).slipType === "BVN_CARD" ||
        (result as any).formatId === "BVN_CARD" ||
        (result as any).selectedSlip?.id === "BVN_CARD" ||
        (result as any).selectedSlip?.formatId === "BVN_CARD"
      );

    const isNinService = svcUpper.includes("NIN") || Boolean(slipData.nin);
    const isRegular =
      !isBvnSlip && !isBvnCard && (
        slipData.slipType === "REGULAR" ||
        slipData.slipType === "NIN_REGULAR" ||
        (typeof slipData.slipType === "string" && slipData.slipType.toUpperCase().includes("REGULAR")) ||
        (result as any).slipType === "REGULAR" ||
        (result as any).slipType === "NIN_REGULAR" ||
        (result as any).formatId === "NIN_REGULAR" ||
        (result as any).selectedSlip?.id === "REGULAR" ||
        (result as any).selectedSlip?.formatId === "NIN_REGULAR"
      );

    const isTemplateIdentitySlip =
      isBvnSlip ||
      isBvnCard ||
      isRegular ||
      isNinService ||
      svcUpper === "VNIN";

    let defaultFilename: string;
    if (isBvnSlip) {
      defaultFilename = safeId ? `BVN Slip ${safeId}.pdf` : `BVN Slip.pdf`;
    } else if (isBvnCard) {
      defaultFilename = safeId ? `BVN ${safeId}.pdf` : `BVN.pdf`;
    } else if (isRegular) {
      defaultFilename = safeId ? `NIN Regular slip ${safeId}.pdf` : `NIN Regular slip.pdf`;
    } else if (isNinService) {
      defaultFilename = safeId ? `NIN Premium card ${safeId}.pdf` : `NIN Premium card.pdf`;
    } else {
      const cleanSvc = (result.service || "Verification").replace(/[^a-zA-Z0-9_-]/g, "_");
      defaultFilename = `SmartLink_${cleanSvc}_${safeId || "Verified"}.pdf`;
    }

    const filename = sanitizeClientFilename(customFilename || defaultFilename);
    const effectiveType = isBvnSlip ? "BVN_SLIP" : isBvnCard ? "BVN_CARD" : isRegular ? "REGULAR" : (slipData.slipType || "PREMIUM");
    const effectiveUserId = (result as any).userId || resolveStoredUserId();

    const dedupKey = result.reference || result.transactionId || "";
    const skipTrigger = Boolean(!options?.forceDownload && dedupKey && this.hasRecentlyAutoDownloaded(dedupKey));

    let finalPdfBytes: Uint8Array | null = null;

    if (isTemplateIdentitySlip) {
      try {
        const pdfBytes = await this.generateOverlayPdfBytes(
          { ...slipData, slipType: effectiveType },
          effectiveType,
          effectiveUserId
        );
        if (isValidPdfBytes(pdfBytes)) {
          finalPdfBytes = new Uint8Array(pdfBytes);
        }
      } catch (overlayErr) {
        console.warn("[SlipPrintEngine] Client overlay failed, trying server overlay:", overlayErr);
      }

      if (!finalPdfBytes) {
        try {
          const headers = await getAuthHeaders(effectiveUserId);
          const res = await fetch("/api/slips/generate-overlay-pdf", {
            method: "POST",
            headers,
            body: JSON.stringify({
              ...slipData,
              userId: effectiveUserId,
              slipType: effectiveType,
              serviceTitle: result.serviceTitle,
              providerName: result.providerName,
            }),
          });
          if (res.ok) {
            const contentType = (res.headers.get("content-type") || "").toLowerCase();
            if (!contentType.includes("text/html") && !contentType.includes("application/json")) {
              const ab = await res.arrayBuffer();
              if (isValidPdfBytes(ab)) {
                finalPdfBytes = new Uint8Array(ab);
              }
            }
          }
        } catch (srvErr) {
          console.warn("[SlipPrintEngine] Server overlay fallback failed, using vector certificate fallback:", srvErr);
        }
      }
    }

    // Unbreakable fallback: either non-template service (Bank Account, TIN, etc.) or both template paths failed
    if (!finalPdfBytes) {
      try {
        const certBytes = await this.generateUniversalVerificationPdfBytes(result, {
          ...slipData,
          slipType: effectiveType,
        });
        if (isValidPdfBytes(certBytes)) {
          finalPdfBytes = new Uint8Array(certBytes);
        }
      } catch (certErr: any) {
        console.error("[SlipPrintEngine] Universal certificate fallback error:", certErr);
        return {
          success: false,
          filename,
          slipData: { ...slipData, slipType: effectiveType },
          error: certErr?.message || "Failed to generate verification PDF.",
        };
      }
    }

    if (!finalPdfBytes) {
      return {
        success: false,
        filename,
        slipData: { ...slipData, slipType: effectiveType },
        error: "Unable to generate PDF document.",
      };
    }

    const blob = new Blob([finalPdfBytes], { type: "application/pdf" });

    // Pre-stage on server for mobile WebViews or if user clicks download fallback on iOS/strict browsers
    let serverDownloadUrl: string | null = null;
    if (isAndroidWebViewOrInAppBrowser()) {
      serverDownloadUrl = await this.stageServerDownloadUrl(finalPdfBytes, filename, effectiveUserId);
    } else {
      // Stage quietly in background so "Download again" / direct anchor has a real HTTPS attachment link ready too
      this.stageServerDownloadUrl(finalPdfBytes, filename, effectiveUserId).catch(() => null);
    }

    if (!skipTrigger) {
      if (dedupKey) {
        this.markAutoDownloaded(dedupKey);
      }
      this.triggerBlobDownload(blob, filename, {
        userId: effectiveUserId,
        stagedUrl: serverDownloadUrl || undefined,
      });
    }

    return {
      success: true,
      pdfBytes: finalPdfBytes,
      blob,
      serverDownloadUrl,
      filename,
      slipData: { ...slipData, slipType: effectiveType },
    };
  }

  /**
   * Export official BVN Slip PDF overlaid on the authentic template
   * using exact locked coordinates and pdf-lib
   */
  static async exportBvnSlipPdf(
    data: IdentitySlipData,
    filename: string
  ): Promise<boolean> {
    try {
      const pdfBytes = await this.generateOverlayPdfBytes({ ...data, slipType: "BVN_SLIP" }, "BVN_SLIP");
      this.triggerBlobDownload(pdfBytes, filename);
      return true;
    } catch (err) {
      console.error("[SlipPrintEngine] Error exporting authentic BVN Slip PDF:", err);
      return false;
    }
  }

  /**
   * Export official BVN Card PDF overlaid on the authentic template
   * using exact locked coordinates and pdf-lib
   */
  static async exportBvnCardPdf(
    data: IdentitySlipData,
    filename: string
  ): Promise<boolean> {
    try {
      const pdfBytes = await this.generateOverlayPdfBytes({ ...data, slipType: "BVN_CARD" }, "BVN_CARD");
      this.triggerBlobDownload(pdfBytes, filename);
      return true;
    } catch (err) {
      console.error("[SlipPrintEngine] Error exporting authentic BVN Card PDF:", err);
      return false;
    }
  }

  /**
   * Export official Regular NIN Slip PDF overlaid on the authentic template
   */
  static async exportRegularNinPdf(
    data: IdentitySlipData,
    filename: string
  ): Promise<boolean> {
    try {
      const pdfBytes = await this.generateOverlayPdfBytes({ ...data, slipType: "REGULAR" }, "REGULAR");
      this.triggerBlobDownload(pdfBytes, filename);
      return true;
    } catch (err) {
      console.error("[SlipPrintEngine] Error exporting authentic Regular NIN Slip PDF:", err);
      return false;
    }
  }

  /**
   * Export official Premium NIN Slip PDF overlaid on the authentic template
   * using exact locked coordinates and pdf-lib
   */
  static async exportPremiumNinPdf(
    data: IdentitySlipData,
    filename: string
  ): Promise<boolean> {
    try {
      const pdfBytes = await this.generateOverlayPdfBytes({ ...data, slipType: "PREMIUM" }, "PREMIUM");
      this.triggerBlobDownload(pdfBytes, filename);
      return true;
    } catch (err) {
      console.error("[SlipPrintEngine] Error exporting authentic Premium NIN Slip PDF:", err);
      return false;
    }
  }

  /**
   * Export DOM element as a crisp, print-ready PDF
   */
  static async exportToPdf(params: {
    elementId: string;
    filename: string;
    format?: "a4" | "card";
    orientation?: "portrait" | "landscape";
  }): Promise<boolean> {
    const { elementId, filename, format = "a4", orientation = "portrait" } = params;

    const element = document.getElementById(elementId);
    if (!element) {
      console.error(`Slip element with ID "${elementId}" not found in DOM.`);
      return false;
    }

    try {
      const [{ default: jsPDF }, { default: html2canvas }] = await Promise.all([
        import("jspdf"),
        import("html2canvas"),
      ]);

      // 1. Render high-resolution canvas at 2.5x - 3x display scale
      const canvas = await html2canvas(element, {
        scale: 3, // High-DPI 300 DPI equivalent
        useCORS: true,
        allowTaint: true,
        backgroundColor: "#FFFFFF",
        logging: false,
      });

      const imgData = canvas.toDataURL("image/png", 1.0);

      // 2. Determine PDF dimensions
      if (format === "card") {
        // Standard ID-1 card size: 85.6mm x 54mm (or double height for foldable 85.6mm x 108mm)
        const pdf = new jsPDF({
          orientation: orientation,
          unit: "mm",
          format: [85.6, 110], // Foldable card format
        });

        pdf.addImage(imgData, "PNG", 0, 0, 85.6, 110);
        const ab = pdf.output("arraybuffer");
        this.triggerBlobDownload(new Uint8Array(ab), `${filename}.pdf`);
      } else {
        // Standard A4 sheet: 210mm x 297mm
        const pdf = new jsPDF({
          orientation: orientation,
          unit: "mm",
          format: "a4",
        });

        const imgWidth = 190;
        const pageHeight = 297;
        const imgHeight = (canvas.height * imgWidth) / canvas.width;
        let heightLeft = imgHeight;
        let position = 10;

        pdf.addImage(imgData, "PNG", 10, position, imgWidth, imgHeight);
        heightLeft -= pageHeight;

        while (heightLeft >= 0) {
          position = heightLeft - imgHeight;
          pdf.addPage();
          pdf.addImage(imgData, "PNG", 10, position, imgWidth, imgHeight);
          heightLeft -= pageHeight;
        }

        const ab = pdf.output("arraybuffer");
        this.triggerBlobDownload(new Uint8Array(ab), `${filename}.pdf`);
      }

      return true;
    } catch (err) {
      console.error("PDF Export Error:", err);
      // Fallback: trigger system print
      window.print();
      return false;
    }
  }

  /**
   * Export DOM element as a High-Resolution PNG image
   */
  static async exportToPng(elementId: string, filename: string): Promise<boolean> {
    const element = document.getElementById(elementId);
    if (!element) return false;

    try {
      const { default: html2canvas } = await import("html2canvas");
      const canvas = await html2canvas(element, {
        scale: 3,
        useCORS: true,
        allowTaint: true,
        backgroundColor: "#FFFFFF",
      });

      const blob = await new Promise<Blob | null>((resolve) =>
        canvas.toBlob((b) => resolve(b), "image/png", 1.0)
      );
      if (blob) {
        this.triggerBlobDownload(blob, `${filename}.png`, { mimeType: "image/png" });
      } else {
        const imgData = canvas.toDataURL("image/png", 1.0);
        const link = document.createElement("a");
        link.href = imgData;
        link.download = `${filename}.png`;
        document.body.appendChild(link);
        link.click();
        setTimeout(() => document.body.contains(link) && document.body.removeChild(link), 10000);
      }
      return true;
    } catch (err) {
      console.error("PNG Export Error:", err);
      return false;
    }
  }

  /**
   * Trigger direct system print for thermal or standard office printers
   */
  static triggerPrint(): void {
    window.print();
  }
}
