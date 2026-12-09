/**
 * identitySlipPdfOverlay.ts
 * ---------------------------------------------------------------
 * Overlays LumiID (or any identity-provider) verification data
 * onto a FIXED PDF template at exact, pre-measured coordinates.
 *
 * Coordinates below were measured directly off the uploaded
 * template (595 x 841 pt page) by rendering it at 200 DPI and
 * mapping each field's pixel bounding box back to PDF points
 * (pt = px * 72/200). Adjust CONFIG if your production template
 * differs by even a few px — everything is centralized there.
 *
 * npm install pdf-lib qrcode
 * (qrcode is already a dependency in this project)
 * ---------------------------------------------------------------
 */

import {
  PDFDocument,
  PDFFont,
  PDFImage,
  PDFPage,
  StandardFonts,
  degrees,
  rgb,
  pushGraphicsState,
  popGraphicsState,
  clip,
  endPath,
  moveTo,
  lineTo,
  closePath,
} from "pdf-lib";
import QRCode from "qrcode";

// ---------------------------------------------------------------
// 1. Types — mirrors LumiIDAdapter.mapToStandardFields() output
// ---------------------------------------------------------------

export interface IdentitySlipData {
  firstName?: string;
  lastName?: string;
  surname?: string;
  middleName?: string;
  otherName?: string;
  otherNames?: string;
  fullName?: string;
  gender?: string;              // "Male" | "Female" | "M" | "F"
  dateOfBirth?: string;         // any parseable date string
  dob?: string;                 // convenient alias for dateOfBirth
  birthdate?: string;           // provider alias
  birthDate?: string;           // provider alias
  photoUrl?: string;            // data:image/jpeg;base64,... OR raw base64 OR http/https URL
  photo?: string;               // provider alias
  rawPhoto?: string;            // provider alias
  image?: string;               // provider alias
  base64Image?: string;         // provider alias
  bvn?: string;
  nin?: string;
  idNumber?: string;            // fallback generic ID number if bvn/nin absent
  phoneNumber?: string;         // Phone number (e.g. 08012345678)
  phone?: string;               // alias
  telephone?: string;           // alias
  mobile?: string;              // alias
  maritalStatus?: string;
  enrolmentInstitution?: string;
  enrolmentBranch?: string;
  originState?: string;
  originLga?: string;
  residenceState?: string;
  residenceLga?: string;
  trackingId?: string;          // Tracking ID for regular slip (e.g. 0RM7XBOSO2FCCD2)
  address?: string;             // Residence / street address
  addressLine1?: string;
  addressLine2?: string;
  lga?: string;                 // LGA of residence
  state?: string;               // State of residence
  providerReference?: string;   // from LumiID's response (json.meta.request_id / reference)
  engineTransactionId?: string; // your own engine's transaction id (SmartLink side)
  verificationDate?: Date;      // defaults to "now" if omitted
  qrPayload?: string;           // optional custom QR payload override
  slipType?: "PREMIUM" | "REGULAR" | "STANDARD" | "NIN_PREMIUM_WHITE" | "NIN_PREMIUM_GREEN" | "NIN_REGULAR" | "NIN_STANDARD" | string;
  rawFields?: any;
}

// ---------------------------------------------------------------
// 2. CONFIG — every fixed coordinate, font size and color lives here.
//    All x/y are in PDF points, origin bottom-left (PDF standard).
//    Page assumed 595 x 841 pt (matches the uploaded template).
// ---------------------------------------------------------------

export const PAGE = { width: 595.276, height: 841.89 };

export const CONFIG = {
  photo: {
    // Measured across 5 independent methods against clear template white aperture
    // Sub-pixel aligned to aperture perimeter: [x=202.4, y=601.2, w=55.6, h=63.2] pt
    x: 202.4,
    y: 601.2,
    width: 55.6,
    height: 63.2,
  },
  firstName: {
    x: 268.0,
    y: 623.6,   // lower baseline (first name & other/middle names)
    size: 6.5,
    color: rgb(0.05, 0.05, 0.1),
    bold: false,
  },
  lastName: {
    x: 268.0,
    y: 641.0,   // upper baseline (surname)
    size: 6.5,
    color: rgb(0.05, 0.05, 0.1),
    bold: false,
  },
  dateOfBirth: {
    x: 268.0,
    y: 604.0,
    size: 8,
    color: rgb(0.05, 0.05, 0.1),
    bold: false,
  },
  gender: {
    x: 340.0,
    y: 604.0,
    size: 8,
    color: rgb(0.05, 0.05, 0.1),
    bold: false,
  },
  issueDate: {
    x: 369.5,
    y: 600.9,
    size: 7,
    color: rgb(0.05, 0.05, 0.1),
    bold: false,
  },
  idNumber: {
    // "1264 567 8910" style, grouped 4-3-4 (standard BVN/NIN length = 11)
    startX: 237.0,
    y: 563.0,
    size: 20,
    color: rgb(0, 0, 0),
    groupGapPt: 12,   // extra gap inserted between digit groups
    groups: [4, 3, 4],
    bold: false,
  },
  qr: {
    // Exact template vector bytecode QR bounds: x=362.8346 pt, y=634.9608 pt, 56.6929 pt (20.0 mm)
    x: 362.83,
    y: 634.96,
    size: 56.69, // exactly 20.0 mm square
  },
  bottomRightDiagonalNin: {
    // Relocated from below QR to bottom-right corner of the card
    // Diagonally oriented (55°), placed in the right bottom corner opposite to the parallel lines on the left
    x: 396.0,
    y: 558.0,
    angle: 55, // degrees (best fit and optical balance matching the 55° security watermark angle)
    size: 6.0,
    color: rgb(0.55, 0.55, 0.55),
  },
  ninBelowQr: {
    // Maintained for backward compatibility, mapped to bottom-right diagonal position
    x: 396.0,
    y: 558.0,
    angle: 55,
    size: 6.0,
    color: rgb(0.55, 0.55, 0.55),
  },
  engineRef: {
    // Small reference line fallback
    x: 364.5,
    y: 625.5,
    size: 6,
    color: rgb(0.55, 0.55, 0.55),
  },
  diagonalNin: {
    // 2 parallel lines of NIN overlayed diagonally (55°), 12pt distance between lines
    // First 7 digits start above NIN x coordinate, and last 4 digits overlay onto the photo
    line1: {
      x: 233.0,
      y: 582.2,
    },
    line2: {
      x: 218.35, // 233.0 - 12 / sin(55°), maintaining exact 12pt perpendicular distance
      y: 582.2,  // matched Y ensures both lines cross the photo bottom edge (y=601.3) at the last 4 digits
    },
    angle: 55, // degrees
    distancePt: 12,
    size: 6,
    color: rgb(0.55, 0.55, 0.55),
  },
} as const;

// Exact coordinates for Regular NIN Slip (A4 Sheet Top Section)
// Measured directly from bytecode vector transforms and content stream of Regular Slip.pdf
export const REGULAR_SLIP_CONFIG = {
  trackingId: {
    x: 78.89, // Exactly 1 character space after "Tracking ID:" colon (ends at x=75.74)
    y: 718.07,
    size: 11.34,
    color: rgb(0, 0, 0),
    bold: false,
  },
  nin: {
    x: 89.86,
    y: 689.42,
    size: 11.34,
    color: rgb(0, 0, 0),
    bold: false,
  },
  dateOfBirth: {
    x: 98.0, // Shifted to right so overlayed date of birth starts cleanly after "Date of birth:" label (y=644.44)
    y: 644.44,
    size: 11.34,
    color: rgb(0, 0, 0),
    bold: false,
  },
  surname: {
    x: 264.18, // Exactly 1 character space after "Surname:" colon (ends at x=261.03)
    y: 718.07,
    size: 11.34,
    color: rgb(0, 0, 0),
    bold: false,
  },
  firstName: {
    x: 273.69, // Exactly 1 character space after "First Name:" colon (ends at x=270.53)
    y: 689.42,
    size: 11.34,
    color: rgb(0, 0, 0),
    bold: false,
  },
  middleName: {
    x: 285.04, // Exactly 1 character space after "Middle Name:" colon (ends at x=281.89)
    y: 661.67,
    size: 11.34,
    color: rgb(0, 0, 0),
    bold: false,
  },
  gender: {
    x: 256.40, // Exactly 1 character space after "Gender:" colon (ends at x=253.25)
    y: 633.91,
    size: 11.34,
    color: rgb(0, 0, 0),
    bold: false,
  },
  addressLine1: {
    x: 351.64,
    y: 718.07, // Perfectly aligned with Surname baseline (y=718.07)
    size: 11.34,
    color: rgb(0, 0, 0),
    bold: false,
  },
  addressLine2: {
    x: 351.64,
    y: 689.42, // Perfectly aligned with First Name baseline (y=689.42)
    size: 11.34,
    color: rgb(0, 0, 0),
    bold: false,
  },
  addressLine3: {
    x: 351.64,
    y: 661.67, // Perfectly aligned with Middle Name baseline (y=661.67)
    size: 11.34,
    color: rgb(0, 0, 0),
    bold: false,
  },
  photo: {
    // Exact placement from Regular Slip.pdf: [x=483.47, y=627.08, w=85.68, h=107.10] pt
    x: 483.47,
    y: 627.08,
    width: 85.68,
    height: 107.10,
  },
} as const;

export const BVN_CARD_CONFIG = {
  photo: {
    // Exact measured coordinates from BVN Card.pdf (x=73.50mm, y_bottom=209.30mm, w=17.80mm, h=22.00mm)
    x: 208.35,
    y: 593.29,
    width: 50.46,
    height: 62.36,
  },
  surname: {
    // Exact measured coordinates: x=94.30mm (267.31 pt), y_bottom=227.39mm (644.58 pt)
    x: 267.31,
    y: 644.58,
    size: 9.0,
    color: rgb(0, 0, 0),
    bold: false,
  },
  firstOtherNames: {
    // Exact measured coordinates: x=94.30mm (267.31 pt), y_bottom=220.39mm (624.74 pt)
    x: 267.31,
    y: 624.74,
    size: 9.0,
    color: rgb(0, 0, 0),
    bold: false,
  },
  dateOfBirth: {
    // Exact measured coordinates: x=94.30mm (267.31 pt), y_bottom=213.04mm (603.89 pt)
    x: 267.31,
    y: 603.89,
    size: 8.0,
    color: rgb(0, 0, 0),
    bold: false,
  },
  gender: {
    // Exact measured coordinates: x=115.00mm (325.98 pt), y_bottom=212.89mm (603.48 pt)
    x: 325.98,
    y: 603.48,
    size: 9.0,
    color: rgb(0, 0, 0),
    bold: false,
  },
  issueDate: {
    // Exact measured coordinates: x=130.50mm (369.92 pt), y_bottom=215.93mm (612.08 pt)
    x: 369.92,
    y: 612.08,
    size: 6.0,
    color: rgb(0, 0, 0),
    bold: false,
  },
  bvnNumber: {
    // Exact measured coordinates: x=92.00mm (260.79 pt), y_bottom=201.82mm (572.10 pt)
    x: 260.79,
    y: 572.10,
    size: 15.0,
    color: rgb(0, 0, 0),
    bold: false,
  },
} as const;

export const BVN_SLIP_CONFIG = {
  photo: {
    // Adjusted to fully cover the square box gray border lines (box at [108.70, 434.14, 181.50, 160.40])
    x: 108.20,
    y: 433.64,
    width: 182.50,
    height: 161.40,
  },
  headerDate: {
    x: 395.00,
    y: 616.30,
    size: 9.5,
    color: rgb(0, 0, 0),
  },
  table: {
    valueX: 225.05,
    maxWidth: 225.0,
    fontSize: 9.5,
    color: rgb(0, 0, 0),
    rows: {
      bvn: { y: 394.85, isBold: false },
      firstName: { y: 373.61, isBold: false },
      middleName: { y: 352.49, isBold: false },
      lastName: { y: 331.25, isBold: false },
      dateOfBirth: { y: 310.01, isBold: false },
      gender: { y: 288.89, isBold: false },
      maritalStatus: { y: 267.62, isBold: false },
      phoneNumber: { y: 246.38, isBold: false },
      enrolmentInstitution: { y: 225.26, isBold: false },
      enrolmentBranch: { y: 204.02, isBold: false },
      originState: { y: 182.78, isBold: false },
      originLga: { y: 161.66, isBold: false },
      residenceState: { y: 140.42, isBold: false },
      residenceLga: { y: 119.18, isBold: false },
      residentialAddress: { y: 98.04, isBold: false },
    },
  },
} as const;

// ---------------------------------------------------------------
// 3. Small helpers
// ---------------------------------------------------------------

/**
 * Sanitizes arbitrary Unicode text to strictly WinAnsi-encodable characters
 * so pdf-lib's StandardFonts never throw "WinAnsi cannot encode ...".
 */
export function sanitizeWinAnsiText(value: unknown): string {
  if (value === null || value === undefined) return "";
  let s = String(value);
  // Map common Nigerian extended Latin characters & typographic punctuation before NFKD
  s = s
    .replace(/[\r\n\t]+/g, " ")
    .replace(/[\u2018\u2019\u201A\u201B\u02BC\u02BB]/g, "'")
    .replace(/[\u201C\u201D\u201E\u201F]/g, '"')
    .replace(/[\u2013\u2014\u2015]/g, "-")
    .replace(/\u2026/g, "...")
    .replace(/\u00A0/g, " ")
    .replace(/\u20A6/g, "NGN ")
    .replace(/\u0198/g, "K")
    .replace(/\u0199/g, "k")
    .replace(/\u0181/g, "B")
    .replace(/\u0253/g, "b")
    .replace(/\u018A/g, "D")
    .replace(/\u0257/g, "d")
    .replace(/\u01B3/g, "Y")
    .replace(/\u01B4/g, "y")
    .replace(/\u018F/g, "E")
    .replace(/\u0259/g, "e");

  try {
    s = s.normalize("NFKD").replace(/[\u0300-\u036f]/g, "");
  } catch {
    // ignore normalize errors
  }

  // Keep only WinAnsi-safe Latin-1 printable range (0x20-0x7E and 0xA0-0xFF)
  return s.replace(/[^\x20-\x7E\xA0-\xFF]/g, "").replace(/\s{2,}/g, " ").trim();
}

function safeDrawText(
  page: PDFPage,
  text: unknown,
  options: Parameters<PDFPage["drawText"]>[1]
): void {
  const clean = sanitizeWinAnsiText(text);
  if (!clean) return;
  try {
    page.drawText(clean, options);
  } catch (err) {
    // Ultra-safe ASCII fallback if a Latin-1 symbol fails an obscure font table
    const asciiOnly = clean.replace(/[^\x20-\x7E]/g, "");
    if (asciiOnly) {
      page.drawText(asciiOnly, options);
    } else {
      console.warn("[identitySlipPdfOverlay] Skipped undrawable text:", err);
    }
  }
}

function safeTextWidth(font: PDFFont, text: unknown, size: number): number {
  const clean = sanitizeWinAnsiText(text);
  if (!clean) return 0;
  try {
    return font.widthOfTextAtSize(clean, size);
  } catch {
    const asciiOnly = clean.replace(/[^\x20-\x7E]/g, "");
    return asciiOnly ? font.widthOfTextAtSize(asciiOnly, size) : 0;
  }
}

async function loadBrowserImageToJpegBytes(src: string, timeoutMs = 8000): Promise<Uint8Array> {
  return new Promise((resolve, reject) => {
    if (typeof window === "undefined" || typeof document === "undefined") {
      return reject(new Error("Browser DOM environment not available for canvas rendering"));
    }
    let settled = false;
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        reject(new Error("Timed out loading image from src"));
      }
    }, timeoutMs);

    const img = new Image();
    img.crossOrigin = "anonymous";
    img.onload = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        const canvas = document.createElement("canvas");
        canvas.width = img.naturalWidth || img.width || 300;
        canvas.height = img.naturalHeight || img.height || 360;
        const ctx = canvas.getContext("2d");
        if (!ctx) return reject(new Error("Unable to create canvas 2d context"));
        ctx.fillStyle = "#FFFFFF";
        ctx.fillRect(0, 0, canvas.width, canvas.height);
        ctx.drawImage(img, 0, 0);
        const dataUrl = canvas.toDataURL("image/jpeg", 0.95);
        const base64 = dataUrl.split(",")[1];
        const binary = atob(base64);
        const bytes = new Uint8Array(binary.length);
        for (let i = 0; i < binary.length; i++) {
          bytes[i] = binary.charCodeAt(i);
        }
        resolve(bytes);
      } catch (err) {
        reject(err);
      }
    };
    img.onerror = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(new Error("Failed to load image from src"));
    };
    img.src = src;
  });
}

/** Accepts a data URI, raw base64, or plain base64 without prefix and
 *  returns { bytes, mime } ready for pdf-lib embedding. */
/**
 * Safely extracts pure base64 payload and identifies MIME hint,
 * handling multiline inputs, newlines (\r, \n), whitespace, URL-safe base64, and data: prefixes.
 */
function cleanAndExtractBase64(input: string): { base64: string; mime: "image/jpeg" | "image/png" | "image/webp" | "image/unknown" } {
  let str = (input || "").trim();
  let mime: "image/jpeg" | "image/png" | "image/webp" | "image/unknown" = "image/jpeg";

  const commaIdx = str.indexOf(",");
  if (commaIdx !== -1 && str.substring(0, commaIdx).toLowerCase().includes("base64")) {
    const header = str.substring(0, commaIdx).toLowerCase();
    if (header.includes("png")) mime = "image/png";
    else if (header.includes("webp")) mime = "image/webp";
    else mime = "image/jpeg";
    str = str.substring(commaIdx + 1);
  }

  // Strip all whitespace, newlines, tabs, carriage returns, and fix URL-safe chars
  let clean = str.replace(/\s+/g, "").replace(/-/g, "+").replace(/_/g, "/");
  while (clean.length % 4 !== 0) clean += "=";

  return { base64: clean, mime };
}

/** Accepts a data URI, raw base64, or plain base64 without prefix and
 *  returns { bytes, mime } ready for pdf-lib embedding. */
function decodeBase64Image(input: string): { bytes: Uint8Array; mime: "image/jpeg" | "image/png" } {
  const { base64, mime: detectedMime } = cleanAndExtractBase64(input);
  let mime: "image/jpeg" | "image/png" = detectedMime === "image/png" ? "image/png" : "image/jpeg";

  let bytes: Uint8Array;
  if (typeof Buffer !== "undefined") {
    bytes = new Uint8Array(Buffer.from(base64, "base64"));
  } else {
    const cleanStr = base64.replace(/[^A-Za-z0-9+/=]/g, "");
    const binary = atob(cleanStr);
    bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
      bytes[i] = binary.charCodeAt(i);
    }
  }

  if (bytes[0] === 0x89 && bytes[1] === 0x50) mime = "image/png";
  else if (bytes[0] === 0xff && bytes[1] === 0xd8) mime = "image/jpeg";

  return { bytes, mime };
}

async function embedProviderImage(pdfDoc: PDFDocument, photoInput: string): Promise<PDFImage> {
  let raw = (photoInput || "").trim();
  if (!raw) throw new Error("Empty photo string provided");

  // 1. If it is a remote HTTP(S) URL or relative URL (/...)
  if (raw.startsWith("http://") || raw.startsWith("https://") || raw.startsWith("/")) {
    const proxyUrl = raw.startsWith("http") ? `/api/slips/proxy-image?url=${encodeURIComponent(raw)}` : raw;
    if (typeof window !== "undefined") {
      try {
        const jpegBytes = await loadBrowserImageToJpegBytes(raw, 6000);
        return await pdfDoc.embedJpg(jpegBytes);
      } catch {
        try {
          const jpegBytes = await loadBrowserImageToJpegBytes(proxyUrl, 6000);
          return await pdfDoc.embedJpg(jpegBytes);
        } catch {}
      }
    }

    const fetchTarget = typeof window !== "undefined" && raw.startsWith("http") ? proxyUrl : raw;
    try {
      const controller = typeof AbortController !== "undefined" ? new AbortController() : null;
      const timer = controller ? setTimeout(() => controller.abort(), 7000) : null;
      try {
        const res = await fetch(fetchTarget, controller ? { signal: controller.signal } : undefined);
        if (!res.ok) throw new Error(`HTTP ${res.status} fetching photo from ${fetchTarget}`);
        const buf = await res.arrayBuffer();
        const bytes = new Uint8Array(buf);
        if (bytes[0] === 0x89 && bytes[1] === 0x50) {
          return await pdfDoc.embedPng(bytes);
        }
        return await pdfDoc.embedJpg(bytes);
      } finally {
        if (timer) clearTimeout(timer);
      }
    } catch (fetchErr) {
      console.warn("[identitySlipPdfOverlay] Direct fetch of photo URL failed:", fetchErr);
    }
  }

  // 2. Base64 payload (handles data:image/...;base64, prefixes, multiline strings, raw base64)
  const { base64, mime } = cleanAndExtractBase64(raw);

  // If WebP in browser, convert via canvas to JPEG
  if (mime === "image/webp" && typeof window !== "undefined") {
    try {
      const jpegBytes = await loadBrowserImageToJpegBytes(`data:image/webp;base64,${base64}`);
      return await pdfDoc.embedJpg(jpegBytes);
    } catch {}
  }

  let bytes: Uint8Array;
  try {
    if (typeof Buffer !== "undefined") {
      bytes = new Uint8Array(Buffer.from(base64, "base64"));
    } else {
      const cleanStr = base64.replace(/[^A-Za-z0-9+/=]/g, "");
      const binary = atob(cleanStr);
      bytes = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i++) {
        bytes[i] = binary.charCodeAt(i);
      }
    }
  } catch (decodeErr) {
    if (typeof window !== "undefined") {
      const src = `data:image/jpeg;base64,${base64}`;
      const jpegBytes = await loadBrowserImageToJpegBytes(src);
      return await pdfDoc.embedJpg(jpegBytes);
    }
    throw decodeErr;
  }

  // Magic bytes sniffing:
  // PNG magic bytes: 0x89 0x50 ('%PNG')
  if (bytes[0] === 0x89 && bytes[1] === 0x50) {
    try {
      return await pdfDoc.embedPng(bytes);
    } catch {
      return await pdfDoc.embedJpg(bytes);
    }
  }
  // JPEG magic bytes: 0xFF 0xD8 (SOI)
  if (bytes[0] === 0xff && bytes[1] === 0xd8) {
    try {
      return await pdfDoc.embedJpg(bytes);
    } catch {
      return await pdfDoc.embedPng(bytes);
    }
  }

  // WebP magic bytes: RIFF .... WEBP
  if (bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46 && typeof window !== "undefined") {
    try {
      const jpegBytes = await loadBrowserImageToJpegBytes(`data:image/webp;base64,${base64}`);
      return await pdfDoc.embedJpg(jpegBytes);
    } catch {}
  }

  try {
    return await pdfDoc.embedJpg(bytes);
  } catch {
    try {
      return await pdfDoc.embedPng(bytes);
    } catch {
      if (typeof window !== "undefined") {
        const src = `data:image/jpeg;base64,${base64}`;
        const jpegBytes = await loadBrowserImageToJpegBytes(src);
        return await pdfDoc.embedJpg(jpegBytes);
      }
      throw new Error("Unable to embed photo: unrecognized image format");
    }
  }
}

/** Draws an image into a fixed box using "cover" fit (fills the box,
 *  cropping overflow) via a clip path, so aspect ratio is preserved
 *  and the box position/size is respected exactly. */
function drawImageCover(
  page: PDFPage,
  image: PDFImage,
  box: { x: number; y: number; width: number; height: number }
) {
  const imgRatio = image.width / image.height;
  const boxRatio = box.width / box.height;

  let drawWidth: number, drawHeight: number;
  if (imgRatio > boxRatio) {
    drawHeight = box.height;
    drawWidth = drawHeight * imgRatio;
  } else {
    drawWidth = box.width;
    drawHeight = drawWidth / imgRatio;
  }
  const drawX = box.x - (drawWidth - box.width) / 2;
  const drawY = box.y - (drawHeight - box.height) / 2;

  page.pushOperators(
    pushGraphicsState(),
    moveTo(box.x, box.y),
    lineTo(box.x + box.width, box.y),
    lineTo(box.x + box.width, box.y + box.height),
    lineTo(box.x, box.y + box.height),
    closePath(),
    clip(),
    endPath()
  );

  page.drawImage(image, { x: drawX, y: drawY, width: drawWidth, height: drawHeight });

  page.pushOperators(popGraphicsState());
}

/**
 * Parses date inputs across common ISO (YYYY-MM-DD), Nigerian/Commonwealth (DD/MM/YYYY, DD-MM-YYYY),
 * and standard text date formats.
 */
function parseFlexibleDate(input?: string | Date): Date | null {
  if (!input) return null;
  if (input instanceof Date) return isNaN(input.getTime()) ? null : input;
  const str = String(input).trim();
  if (!str) return null;

  // Standard Date parse (handles YYYY-MM-DD, Month DD YYYY, etc.)
  const d = new Date(str);
  if (!isNaN(d.getTime())) return d;

  // DD/MM/YYYY or DD-MM-YYYY
  const dmyMatch = str.match(/^(\d{1,2})[\/\-](\d{1,2})[\/\-](\d{4})$/);
  if (dmyMatch) {
    const day = parseInt(dmyMatch[1], 10);
    const month = parseInt(dmyMatch[2], 10) - 1;
    const year = parseInt(dmyMatch[3], 10);
    const parsed = new Date(year, month, day);
    if (!isNaN(parsed.getTime())) return parsed;
  }

  // YYYY/MM/DD
  const ymdMatch = str.match(/^(\d{4})[\/\-](\d{1,2})[\/\-](\d{1,2})$/);
  if (ymdMatch) {
    const year = parseInt(ymdMatch[1], 10);
    const month = parseInt(ymdMatch[2], 10) - 1;
    const day = parseInt(ymdMatch[3], 10);
    const parsed = new Date(year, month, day);
    if (!isNaN(parsed.getTime())) return parsed;
  }

  return null;
}

export function formatDateLikeTemplate(input?: string | Date): string {
  if (!input) return "";
  const d = parseFlexibleDate(input);
  if (!d) return String(input ?? "");
  const day = String(d.getDate()).padStart(2, "0");
  const month = d.toLocaleString("en-US", { month: "short" });
  const year = d.getFullYear();
  return `${day} ${month} ${year}`; // e.g. "20 Jul 1994"
}

/**
 * Formats date and time specifically for the BVN Slip "Date:" header field
 * Example output: "25 Sep, 2026. 10:00pm"
 */
export function formatBvnSlipDateTime(input?: string | Date): string {
  const d = input instanceof Date ? input : parseFlexibleDate(input) || new Date();
  const validDate = isNaN(d.getTime()) ? new Date() : d;

  const day = String(validDate.getDate()).padStart(2, "0");
  const month = validDate.toLocaleString("en-US", { month: "short" });
  const year = validDate.getFullYear();

  const hours = validDate.getHours();
  const minutes = String(validDate.getMinutes()).padStart(2, "0");
  const ampm = hours >= 12 ? "pm" : "am";
  const formattedHours = hours % 12 === 0 ? 12 : hours % 12;
  const time = `${String(formattedHours).padStart(2, "0")}:${minutes}${ampm}`;

  return `${day} ${month}, ${year}. ${time}`;
}

/**
 * Generates the standardized QR code payload for Nigerian Identity Slips.
 * Always encodes:
 * - First Name
 * - Surname
 * - Date of Birth (formatted like "DD Mon YYYY")
 * - NIN / ID number
 *
 * If a custom payload is provided, checks whether Date of Birth is already encoded;
 * if not present, it appends Date of Birth.
 */
export function generateIdentitySlipQrPayload(params: {
  firstName?: string;
  lastName?: string;
  surname?: string;
  dateOfBirth?: string | Date;
  dob?: string | Date;
  birthdate?: string | Date;
  birthDate?: string | Date;
  nin?: string;
  bvn?: string;
  idNumber?: string;
  customPayload?: string;
}): string {
  const fName = (params.firstName || "").trim();
  const lName = (params.lastName || params.surname || "").trim();
  const rawDob = params.dateOfBirth || params.dob || params.birthdate || params.birthDate || "";
  const dobText = formatDateLikeTemplate(rawDob);
  const id = (params.nin || params.bvn || params.idNumber || "").toString().trim();

  // If a custom payload was explicitly passed, verify if Date of Birth is already present
  if (params.customPayload && params.customPayload.trim()) {
    const custom = params.customPayload.trim();
    const hasDob = /date\s*of\s*birth|dob/i.test(custom);
    if (!hasDob && dobText) {
      return `${custom}\nDate of Birth: ${dobText}`;
    }
    return custom;
  }

  // Canonical payload with Date of Birth included
  const lines: string[] = [
    `First Name: ${fName}`,
    `Surname: ${lName}`,
    `Date of Birth: ${dobText}`,
    `NIN: ${id}`,
  ];

  return lines.join("\n");
}

function normalizeGender(g?: string): string {
  if (!g) return "";
  const first = g.trim().charAt(0).toUpperCase();
  return first === "M" || first === "F" ? first : g.trim().toUpperCase();
}

/** Splits a numeric string into groups (e.g. [4,3,4]) and draws each
 *  group at a fixed x offset so spacing matches the template exactly,
 *  regardless of what font metrics say the "natural" width would be. */
function drawGroupedNumber(
  page: PDFPage,
  font: PDFFont,
  digits: string,
  cfg: typeof CONFIG.idNumber
) {
  const clean = digits.replace(/\D/g, "");
  let cursor = cfg.startX;
  let offset = 0;

  for (const groupLen of cfg.groups) {
    const group = clean.slice(offset, offset + groupLen);
    offset += groupLen;

    safeDrawText(page, group, {
      x: cursor,
      y: cfg.y,
      size: cfg.size,
      font,
      color: cfg.color,
    });

    const groupWidth = safeTextWidth(font, group, cfg.size);
    cursor += groupWidth + cfg.groupGapPt;
  }
}

// ---------------------------------------------------------------
// 4. Main overlay function (Premium Card)
// ---------------------------------------------------------------

export async function generatePremiumCardPdf(
  templatePdfBytes: Uint8Array | ArrayBuffer,
  data: IdentitySlipData
): Promise<Uint8Array> {
  const pdfDoc = await PDFDocument.load(templatePdfBytes);
  const page = pdfDoc.getPages()[0];

  // Sanity check — warn (don't throw) if template isn't the expected size,
  // since CONFIG coordinates are calibrated to a 595x842 page.
  const { width, height } = page.getSize();
  if (Math.abs(width - PAGE.width) > 1.0 || Math.abs(height - PAGE.height) > 1.0) {
    console.warn(
      `[identitySlipPdfOverlay] Template page is ${width}x${height}pt, ` +
      `CONFIG was calibrated for ${PAGE.width}x${PAGE.height}pt. Positions may be off.`
    );
  }

  const fontBold = await pdfDoc.embedFont(StandardFonts.HelveticaBold);
  const fontRegular = await pdfDoc.embedFont(StandardFonts.Helvetica);

  // ---- Photo -----------------------------------------------------
  const candidatePhoto = (
    data.photoUrl ||
    data.photo ||
    data.rawPhoto ||
    data.image ||
    data.base64Image ||
    (data as any)?.picture ||
    (data as any)?.avatar ||
    (data as any)?.applicant_photo ||
    (data as any)?.photo_url ||
    ""
  ).toString().trim();

  if (candidatePhoto) {
    try {
      const image = await embedProviderImage(pdfDoc, candidatePhoto);
      drawImageCover(page, image, CONFIG.photo);
    } catch (err) {
      console.error("[identitySlipPdfOverlay] Failed to embed photo:", err);
    }
  }

  // ---- Names & Other/Middle Name Overlay --------------------------
  let rawFirstName = (data.firstName || "").trim();
  let rawLastName = (data.lastName || data.surname || "").trim();
  let rawMiddleName = (
    data.middleName ||
    data.otherName ||
    data.otherNames ||
    (data as any).middle_name ||
    (data as any).middlename ||
    (data as any).other_name ||
    (data as any).other_names ||
    ""
  ).trim();
  const rawFullName = (data.fullName || "").trim();

  // If lastName is empty OR if lastName is identical to firstName, extract distinct names from fullName
  const isLastNameMissingOrDuplicate =
    !rawLastName ||
    (rawFirstName && rawLastName.toLowerCase() === rawFirstName.toLowerCase());

  if (isLastNameMissingOrDuplicate && rawFullName) {
    const parts = rawFullName.split(/\s+/).filter(Boolean);
    if (parts.length >= 2) {
      // Find candidate parts that are distinct from rawFirstName
      const distinctParts = parts.filter(
        (p) => !rawFirstName || p.toLowerCase() !== rawFirstName.toLowerCase()
      );
      if (distinctParts.length > 0) {
        rawLastName = distinctParts[0];
        if (!rawMiddleName && distinctParts.length > 1) {
          rawMiddleName = distinctParts.slice(1).join(" ");
        }
      } else {
        rawLastName = parts[1] || parts[0];
      }
    }
  }

  // If firstName is missing but fullName is present
  if (!rawFirstName && rawFullName) {
    const parts = rawFullName.split(/\s+/).filter(Boolean);
    if (parts.length >= 2) {
      if (rawLastName) {
        const distinct = parts.filter(
          (p) => p.toLowerCase() !== rawLastName.toLowerCase()
        );
        rawFirstName = distinct[0] || parts[1];
        if (!rawMiddleName && distinct.length > 1) {
          rawMiddleName = distinct.slice(1).join(" ");
        }
      } else {
        rawLastName = parts[0];
        rawFirstName = parts[1];
        if (!rawMiddleName && parts.length > 2) {
          rawMiddleName = parts.slice(2).join(" ");
        }
      }
    } else {
      rawFirstName = parts[0] || "";
    }
  }

  // If middle/other name wasn't provided directly, extract from fullName if it has 3+ parts
  if (!rawMiddleName && rawFullName) {
    const parts = rawFullName.split(/[\s,]+/).filter(Boolean);
    if (parts.length >= 3) {
      const remaining = parts.filter((p) => {
        const lower = p.toLowerCase();
        return (
          (!rawLastName || lower !== rawLastName.toLowerCase()) &&
          (!rawFirstName || lower !== rawFirstName.toLowerCase())
        );
      });
      if (remaining.length > 0) {
        rawMiddleName = remaining.join(" ");
      }
    }
  }

  // If one of the names is still missing, fallback gracefully
  if (!rawFirstName && rawLastName) {
    rawFirstName = rawLastName;
  }
  if (!rawLastName && rawFirstName) {
    rawLastName = rawFirstName;
  }

  // Combine first name and other/middle name together immediately after first name
  // with ONE character space between the firstname and the other/middle name
  let combinedFirstName = rawFirstName.replace(/\s+/g, " ").trim();
  const cleanMiddle = rawMiddleName.replace(/\s+/g, " ").trim();

  if (cleanMiddle) {
    const lowerFirst = combinedFirstName.toLowerCase();
    const lowerMiddle = cleanMiddle.toLowerCase();
    // Only append if other/middle name is not already included in combinedFirstName
    if (!lowerFirst.includes(lowerMiddle)) {
      if (combinedFirstName) {
        combinedFirstName = `${combinedFirstName} ${cleanMiddle}`;
      } else {
        combinedFirstName = cleanMiddle;
      }
    }
  }

  // Ensure single spaces between words and uppercase for official standard
  combinedFirstName = combinedFirstName.replace(/\s+/g, " ").trim();

  const firstName = combinedFirstName.toUpperCase();
  const lastName = rawLastName.replace(/\s+/g, " ").trim().toUpperCase();

  // Width safety: ensure long names don't overlap QR code (at x=362.5)
  const maxNameWidth = 92;
  const firstFont = CONFIG.firstName.bold ? fontBold : fontRegular;
  let firstSize: number = CONFIG.firstName.size;
  const currentFirstWidth = safeTextWidth(firstFont, firstName, firstSize);
  if (currentFirstWidth > maxNameWidth && currentFirstWidth > 0) {
    firstSize = Math.max(5.0, (maxNameWidth / currentFirstWidth) * firstSize);
  }

  const lastFont = CONFIG.lastName.bold ? fontBold : fontRegular;
  let lastSize: number = CONFIG.lastName.size;
  const currentLastWidth = safeTextWidth(lastFont, lastName, lastSize);
  if (currentLastWidth > maxNameWidth && currentLastWidth > 0) {
    lastSize = Math.max(5.0, (maxNameWidth / currentLastWidth) * lastSize);
  }

  safeDrawText(page, firstName, {
    x: CONFIG.firstName.x,
    y: CONFIG.firstName.y,
    size: firstSize,
    font: firstFont,
    color: CONFIG.firstName.color,
  });

  safeDrawText(page, lastName, {
    x: CONFIG.lastName.x,
    y: CONFIG.lastName.y,
    size: lastSize,
    font: lastFont,
    color: CONFIG.lastName.color,
  });

  // ---- DOB / Gender --------------------------------------------
  const rawDob =
    data.dateOfBirth ||
    data.dob ||
    data.birthdate ||
    data.birthDate ||
    (data as any)?.date_of_birth ||
    (data as any)?.birth_date ||
    "";
  const formattedDob = formatDateLikeTemplate(rawDob);

  safeDrawText(page, formattedDob, {
    x: CONFIG.dateOfBirth.x,
    y: CONFIG.dateOfBirth.y,
    size: CONFIG.dateOfBirth.size,
    font: fontRegular,
    color: CONFIG.dateOfBirth.color,
  });

  safeDrawText(page, normalizeGender(data.gender), {
    x: CONFIG.gender.x,
    y: CONFIG.gender.y,
    size: CONFIG.gender.size,
    font: fontRegular,
    color: CONFIG.gender.color,
  });

  // ---- Issue / verification date ---------------------------------
  safeDrawText(page, formatDateLikeTemplate(data.verificationDate || new Date()), {
    x: CONFIG.issueDate.x,
    y: CONFIG.issueDate.y,
    size: CONFIG.issueDate.size,
    font: fontRegular,
    color: CONFIG.issueDate.color,
  });

  // ---- ID number (BVN/NIN), grouped 4-3-4 ------------------------
  const idNumber = data.nin || data.bvn || data.idNumber || "";
  if (idNumber) {
    drawGroupedNumber(page, fontRegular, idNumber, CONFIG.idNumber);
  }

  // ---- QR code (encodes First Name, Surname, Date of Birth, NIN) ----------------
  try {
    const qrPayload = generateIdentitySlipQrPayload({
      firstName,
      lastName,
      dateOfBirth: formattedDob || rawDob,
      dob: formattedDob || rawDob,
      birthdate: formattedDob || rawDob,
      nin: idNumber,
      customPayload: data.qrPayload,
    });
    const qrDataUrl = await QRCode.toDataURL(qrPayload, { margin: 0, width: 400 });
    const { bytes: qrBytes } = decodeBase64Image(qrDataUrl);
    const qrImage = await pdfDoc.embedPng(qrBytes);
    page.drawImage(qrImage, {
      x: CONFIG.qr.x,
      y: CONFIG.qr.y,
      width: CONFIG.qr.size,
      height: CONFIG.qr.size,
    });
  } catch (qrErr) {
    console.warn("[identitySlipPdfOverlay] QR embed warning:", qrErr);
  }

  // ---- Diagonal Security NIN Overlays ----
  const diagonalNinText = (
    data.nin ||
    data.idNumber ||
    ""
  ).toString().trim();

  if (diagonalNinText) {
    // 1. Right Bottom Corner: Diagonal NIN (relocated from below QR code, 55° diagonal angle)
    safeDrawText(page, diagonalNinText, {
      x: CONFIG.bottomRightDiagonalNin.x,
      y: CONFIG.bottomRightDiagonalNin.y,
      size: CONFIG.bottomRightDiagonalNin.size,
      font: fontRegular,
      color: CONFIG.bottomRightDiagonalNin.color,
      rotate: degrees(CONFIG.bottomRightDiagonalNin.angle),
    });

    // 2. Left Side: 2 Parallel Diagonal Lines of NIN (12pt distance, crossing over the photo area)
    // Line 1
    safeDrawText(page, diagonalNinText, {
      x: CONFIG.diagonalNin.line1.x,
      y: CONFIG.diagonalNin.line1.y,
      size: CONFIG.diagonalNin.size,
      font: fontRegular,
      color: CONFIG.diagonalNin.color,
      rotate: degrees(CONFIG.diagonalNin.angle),
    });

    // Line 2 (parallel, 12pt perpendicular distance)
    safeDrawText(page, diagonalNinText, {
      x: CONFIG.diagonalNin.line2.x,
      y: CONFIG.diagonalNin.line2.y,
      size: CONFIG.diagonalNin.size,
      font: fontRegular,
      color: CONFIG.diagonalNin.color,
      rotate: degrees(CONFIG.diagonalNin.angle),
    });
  }

  return pdfDoc.save();
}

/**
 * Formats raw date string into clean uppercase NIMC date format (e.g. 20 JUL 1996 or 20-07-1996).
 */
export function formatDobForSlip(rawDate?: string): string {
  if (!rawDate) return "";
  const s = rawDate.toString().trim();
  if (!s) return "";

  if (/^\d{1,2}[\s\/\-][A-Za-z]{3,9}[\s\/\-]\d{4}$/i.test(s) || /^\d{1,2}[\/\-]\d{1,2}[\/\-]\d{4}$/.test(s)) {
    return s.toUpperCase();
  }

  const isoMatch = s.match(/^(\d{4})[-\/\. ](\d{1,2})[-\/\. ](\d{1,2})/);
  if (isoMatch) {
    const year = isoMatch[1];
    const monthNum = parseInt(isoMatch[2], 10);
    const day = parseInt(isoMatch[3], 10).toString().padStart(2, "0");
    const months = ["JAN", "FEB", "MAR", "APR", "MAY", "JUN", "JUL", "AUG", "SEP", "OCT", "NOV", "DEC"];
    if (monthNum >= 1 && monthNum <= 12) {
      return `${day} ${months[monthNum - 1]} ${year}`;
    }
  }

  return s.toUpperCase();
}

/**
 * Splits and formats candidate address fields into the 3 official NIMC Regular Slip lines:
 * Line 1: Street / Residential address
 * Line 2: Local Government Area (LGA) / Town
 * Line 3: State of Residence
 */
export function splitRegularSlipAddress(data: IdentitySlipData): { line1: string; line2: string; line3: string } {
  const d = (data || {}) as any;
  const rawFields = d.rawFields || {};
  const holderData = d.holderData || {};
  const innerData = d.data || {};

  // 1. Extract raw State
  let rawState = (
    d.residenceState ||
    d.stateOfResidence ||
    d.state ||
    d.residence_state ||
    d.state_of_residence ||
    d.stateOfOrigin ||
    d.state_of_origin ||
    rawFields.residenceState ||
    rawFields.stateOfResidence ||
    rawFields.residence_state ||
    rawFields.state_of_residence ||
    rawFields.state ||
    holderData.residenceState ||
    holderData.stateOfResidence ||
    holderData.state ||
    innerData.residenceState ||
    innerData.stateOfResidence ||
    innerData.state ||
    innerData.residence_state ||
    ""
  ).toString().trim();

  // 2. Extract raw LGA
  let rawLga = (
    d.residenceLga ||
    d.lgaOfResidence ||
    d.lga ||
    d.residence_lga ||
    d.lga_of_residence ||
    d.lgaOfOrigin ||
    d.lga_of_origin ||
    d.town ||
    d.city ||
    rawFields.residenceLga ||
    rawFields.lgaOfResidence ||
    rawFields.residence_lga ||
    rawFields.lga_of_residence ||
    rawFields.lga ||
    holderData.residenceLga ||
    holderData.lgaOfResidence ||
    holderData.lga ||
    innerData.residenceLga ||
    innerData.lgaOfResidence ||
    innerData.lga ||
    innerData.residence_lga ||
    ""
  ).toString().trim();

  // 3. Extract raw Residential / Street Address
  let rawAddress = (
    d.address ||
    d.residence_address ||
    d.residential_address ||
    d.residenceAddress ||
    d.residentialAddress ||
    d.addressLine1 ||
    d.street ||
    d.home_address ||
    d.registered_address ||
    rawFields.address ||
    rawFields.residence_address ||
    rawFields.residential_address ||
    rawFields.residenceAddress ||
    rawFields.residentialAddress ||
    rawFields.addressLine1 ||
    rawFields.street ||
    rawFields.home_address ||
    holderData.address ||
    holderData.residence_address ||
    holderData.residential_address ||
    holderData.addressLine1 ||
    holderData.street ||
    innerData.address ||
    innerData.residence_address ||
    innerData.residential_address ||
    innerData.addressLine1 ||
    innerData.street ||
    ""
  ).toString().trim();

  let line1 = rawAddress;
  let line2 = rawLga;
  let line3 = rawState;

  // Clean trailing state/lga repetitions from line1 ONLY IF line1 contains full text that ends with them and leaving non-empty text
  if (line1) {
    let clean = line1;
    if (line3) {
      const baseState = line3.replace(/\s*\([^)]*\)/g, "").trim();
      if (baseState) {
        const re = new RegExp(`[,\\s]+(?:${line3.replace(/[-\/\\^$*+?.()|[\]{}]/g, "\\$&")}|${baseState.replace(/[-\/\\^$*+?.()|[\]{}]/g, "\\$&")})(?:\\s+STATE)?$`, "i");
        const testClean = clean.replace(re, "").trim();
        if (testClean.length > 0) clean = testClean;
      }
    }
    if (line2) {
      const baseLga = line2.replace(/\s*\([^)]*\)/g, "").trim();
      if (baseLga) {
        const re = new RegExp(`[,\\s]+(?:${line2.replace(/[-\/\\^$*+?.()|[\]{}]/g, "\\$&")}|${baseLga.replace(/[-\/\\^$*+?.()|[\]{}]/g, "\\$&")})(?:\\s+LGA)?$`, "i");
        const testClean = clean.replace(re, "").trim();
        if (testClean.length > 0) clean = testClean;
      }
    }
    line1 = clean;
  }

  // Prevent duplicate line1 if line1 is exactly identical to line2 or line3 when those are already present
  if (line1 && ((line2 && line1.toUpperCase() === line2.toUpperCase()) || (line3 && line1.toUpperCase() === line3.toUpperCase()))) {
    line1 = "";
  }

  return {
    line1: line1.toUpperCase(),
    line2: line2.toUpperCase(),
    line3: line3.toUpperCase(),
  };
}

/**
 * Extracts official tracking ID returned by provider.
 * If not provided by the identity provider, returns empty string (no reference generation or fallback hash).
 */
export function getOrCreateTrackingId(data: IdentitySlipData): string {
  const candidate = (
    data.trackingId ||
    (data as any).tracking_id ||
    (data as any).trackingID ||
    (data.rawFields as any)?.trackingId ||
    (data.rawFields as any)?.tracking_id ||
    (data.rawFields as any)?.trackingID ||
    ""
  ).toString().trim().replace(/[^a-zA-Z0-9_-]/g, "").toUpperCase();

  // ONLY return tracking ID if authentic provider-returned value exists
  return candidate;
}

/**
 * Overlays returned data onto the authentic Regular Slip PDF template.
 * Uses exact locked coordinates matching NIMC specifications:
 * - Tracking ID: x=89.86, y=718.07, size=11.34
 * - NIN: x=89.86, y=689.42, size=11.34
 * - Surname: x=293.14, y=718.07, size=11.34
 * - First Name: x=293.14, y=689.42, size=11.34
 * - Middle Name: x=293.14, y=661.67, size=11.34
 * - Gender: x=293.14, y=633.91, size=11.34
 * - Address: line 1 at x=351.64, y=694.82; line 2 at x=351.64, y=661.67; line 3 at x=351.64, y=634.27
 * - Applicant Photo: x=483.47, y=627.08, w=85.68, h=107.10
 */
export async function generateRegularSlipPdf(
  templatePdfBytes: Uint8Array | ArrayBuffer,
  data: IdentitySlipData
): Promise<Uint8Array> {
  const pdfDoc = await PDFDocument.load(templatePdfBytes);
  const page = pdfDoc.getPages()[0];
  const fontRegular = await pdfDoc.embedFont(StandardFonts.Helvetica);

  // 1. Applicant Photo
  const candidatePhoto = (
    data.photoUrl ||
    data.photo ||
    data.rawPhoto ||
    data.image ||
    data.base64Image ||
    (data as any)?.picture ||
    (data as any)?.avatar ||
    (data as any)?.applicant_photo ||
    (data as any)?.photo_url ||
    ""
  ).toString().trim();

  if (candidatePhoto) {
    try {
      const image = await embedProviderImage(pdfDoc, candidatePhoto);
      drawImageCover(page, image, REGULAR_SLIP_CONFIG.photo);
    } catch (err) {
      console.error("[identitySlipPdfOverlay] Failed to embed photo on Regular Slip:", err);
    }
  }

  // 2. Names Extraction
  let rawFirstName = (data.firstName || "").trim();
  let rawLastName = (data.lastName || data.surname || "").trim();
  let rawMiddleName = (
    data.middleName ||
    data.otherName ||
    data.otherNames ||
    (data as any).middle_name ||
    (data as any).middlename ||
    ""
  ).trim();
  const rawFullName = (data.fullName || "").trim();

  if ((!rawLastName || (rawFirstName && rawLastName.toLowerCase() === rawFirstName.toLowerCase())) && rawFullName) {
    const parts = rawFullName.split(/\s+/).filter(Boolean);
    if (parts.length >= 2) {
      const distinct = parts.filter((p) => !rawFirstName || p.toLowerCase() !== rawFirstName.toLowerCase());
      if (distinct.length > 0) {
        rawLastName = distinct[0];
        if (!rawMiddleName && distinct.length > 1) {
          rawMiddleName = distinct.slice(1).join(" ");
        }
      } else {
        rawLastName = parts[1] || parts[0];
      }
    }
  }

  if (!rawFirstName && rawFullName) {
    const parts = rawFullName.split(/\s+/).filter(Boolean);
    if (parts.length >= 2) {
      rawLastName = parts[0];
      rawFirstName = parts[1];
      if (!rawMiddleName && parts.length > 2) {
        rawMiddleName = parts.slice(2).join(" ");
      }
    } else {
      rawFirstName = parts[0] || "";
    }
  }

  const surname = (rawLastName || rawFirstName || "").trim().toUpperCase();
  const firstName = (rawFirstName || rawLastName || "").trim().toUpperCase();
  const middleName = rawMiddleName.trim().toUpperCase();

  // 3. Tracking ID (Only draw if authentic tracking ID returned by provider; otherwise leave slot empty)
  const trackingId = getOrCreateTrackingId(data);
  if (trackingId) {
    safeDrawText(page, trackingId, {
      x: REGULAR_SLIP_CONFIG.trackingId.x,
      y: REGULAR_SLIP_CONFIG.trackingId.y,
      size: REGULAR_SLIP_CONFIG.trackingId.size,
      font: fontRegular,
      color: REGULAR_SLIP_CONFIG.trackingId.color,
    });
  }

  // 4. NIN (11 digits unmasked)
  const rawNin = (data.nin || data.idNumber || "").toString().replace(/\D/g, "");
  if (rawNin) {
    safeDrawText(page, rawNin, {
      x: REGULAR_SLIP_CONFIG.nin.x,
      y: REGULAR_SLIP_CONFIG.nin.y,
      size: REGULAR_SLIP_CONFIG.nin.size,
      font: fontRegular,
      color: REGULAR_SLIP_CONFIG.nin.color,
    });
  }

  // 4b. Date of Birth
  const rawDob = (
    data.dateOfBirth ||
    (data as any).dob ||
    (data as any).birth_date ||
    (data as any).birthDate ||
    (data as any).rawFields?.dateOfBirth ||
    (data as any).rawFields?.dob ||
    (data as any).holderData?.dateOfBirth ||
    (data as any).holderData?.dob ||
    ""
  ).toString().trim();
  const formattedDob = formatDobForSlip(rawDob);
  if (formattedDob) {
    safeDrawText(page, formattedDob, {
      x: REGULAR_SLIP_CONFIG.dateOfBirth.x,
      y: REGULAR_SLIP_CONFIG.dateOfBirth.y,
      size: REGULAR_SLIP_CONFIG.dateOfBirth.size,
      font: fontRegular,
      color: REGULAR_SLIP_CONFIG.dateOfBirth.color,
    });
  }

  // 5. Surname
  if (surname) {
    safeDrawText(page, surname, {
      x: REGULAR_SLIP_CONFIG.surname.x,
      y: REGULAR_SLIP_CONFIG.surname.y,
      size: REGULAR_SLIP_CONFIG.surname.size,
      font: fontRegular,
      color: REGULAR_SLIP_CONFIG.surname.color,
    });
  }

  // 6. First Name
  if (firstName) {
    safeDrawText(page, firstName, {
      x: REGULAR_SLIP_CONFIG.firstName.x,
      y: REGULAR_SLIP_CONFIG.firstName.y,
      size: REGULAR_SLIP_CONFIG.firstName.size,
      font: fontRegular,
      color: REGULAR_SLIP_CONFIG.firstName.color,
    });
  }

  // 7. Middle Name (if present)
  if (middleName) {
    safeDrawText(page, middleName, {
      x: REGULAR_SLIP_CONFIG.middleName.x,
      y: REGULAR_SLIP_CONFIG.middleName.y,
      size: REGULAR_SLIP_CONFIG.middleName.size,
      font: fontRegular,
      color: REGULAR_SLIP_CONFIG.middleName.color,
    });
  }

  // 8. Gender (e.g. "M" or "F")
  const rawGender = (data.gender || "M").toString().trim();
  const cleanGender = rawGender.toLowerCase().startsWith("f") ? "F" : "M";
  safeDrawText(page, cleanGender, {
    x: REGULAR_SLIP_CONFIG.gender.x,
    y: REGULAR_SLIP_CONFIG.gender.y,
    size: REGULAR_SLIP_CONFIG.gender.size,
    font: fontRegular,
    color: REGULAR_SLIP_CONFIG.gender.color,
  });

  // 9. Address (3 lines: Street, LGA, State)
  const addr = splitRegularSlipAddress(data);

  const drawFittedAddressLine = (text: string, x: number, y: number, defaultSize: number, maxW = 125, color = rgb(0, 0, 0)) => {
    const cleanText = sanitizeWinAnsiText(text);
    if (!cleanText) return;
    let size = defaultSize;
    let textW = safeTextWidth(fontRegular, cleanText, size);
    if (textW > maxW && textW > 0) {
      size = Math.max(6.5, (maxW / textW) * size);
    }
    safeDrawText(page, cleanText, {
      x,
      y,
      size,
      font: fontRegular,
      color,
    });
  };

  if (addr.line1) {
    drawFittedAddressLine(addr.line1, REGULAR_SLIP_CONFIG.addressLine1.x, REGULAR_SLIP_CONFIG.addressLine1.y, REGULAR_SLIP_CONFIG.addressLine1.size, 125, REGULAR_SLIP_CONFIG.addressLine1.color);
  }
  if (addr.line2) {
    drawFittedAddressLine(addr.line2, REGULAR_SLIP_CONFIG.addressLine2.x, REGULAR_SLIP_CONFIG.addressLine2.y, REGULAR_SLIP_CONFIG.addressLine2.size, 125, REGULAR_SLIP_CONFIG.addressLine2.color);
  }
  if (addr.line3) {
    drawFittedAddressLine(addr.line3, REGULAR_SLIP_CONFIG.addressLine3.x, REGULAR_SLIP_CONFIG.addressLine3.y, REGULAR_SLIP_CONFIG.addressLine3.size, 125, REGULAR_SLIP_CONFIG.addressLine3.color);
  }

  return pdfDoc.save();
}

/**
 * Overlays BVN verification data onto the authentic BVN Card PDF template.
 * Uses exact measured coordinates matching the template specifications:
 * - Photo: [x=208.35, y=593.29, w=50.46, h=62.36] pt ([x=73.50mm, y_bottom=209.30mm, w=17.80mm, h=22.00mm])
 * - Surname (Line 1): x=267.31, y=644.58, size=9.0, Bold (x=94.30mm, y_bottom=227.39mm)
 * - First & Other Names (Line 2): x=267.31, y=624.74, size=9.0, Bold (x=94.30mm, y_bottom=220.39mm)
 * - Date of Birth: x=267.31, y=603.89, size=8.0 (x=94.30mm, y_bottom=213.04mm)
 * - Gender: x=325.98, y=603.48, size=9.0 (x=115.00mm, y_bottom=212.89mm)
 * - Issue Date: x=369.92, y=612.08, size=6.0 (x=130.50mm, y_bottom=215.93mm)
 * - BVN Number (Bold 4-3-4): x=260.79, y=572.10, size=15.0, Bold (x=92.00mm, y_bottom=201.82mm)
 */
export async function generateBvnCardPdf(
  templatePdfBytes: Uint8Array | ArrayBuffer,
  data: IdentitySlipData
): Promise<Uint8Array> {
  const pdfDoc = await PDFDocument.load(templatePdfBytes);
  const page = pdfDoc.getPages()[0];

  const fontBold = await pdfDoc.embedFont(StandardFonts.HelveticaBold);
  const fontRegular = await pdfDoc.embedFont(StandardFonts.Helvetica);

  // 1. Photo
  const candidatePhoto = (
    data.photoUrl ||
    data.photo ||
    data.rawPhoto ||
    data.image ||
    data.base64Image ||
    (data as any)?.picture ||
    (data as any)?.avatar ||
    (data as any)?.applicant_photo ||
    (data as any)?.photo_url ||
    ""
  ).toString().trim();

  if (candidatePhoto) {
    try {
      const image = await embedProviderImage(pdfDoc, candidatePhoto);
      drawImageCover(page, image, BVN_CARD_CONFIG.photo);
    } catch (err) {
      console.error("[identitySlipPdfOverlay] Failed to embed photo on BVN Card:", err);
    }
  }

  // 2. Names Extraction (Surname and First + Other Names)
  let rawFirstName = (data.firstName || "").trim();
  let rawLastName = (data.lastName || data.surname || "").trim();
  let rawMiddleName = (
    data.middleName ||
    data.otherName ||
    data.otherNames ||
    (data as any).middle_name ||
    (data as any).middlename ||
    ""
  ).trim();
  const rawFullName = (data.fullName || "").trim();

  if ((!rawLastName || (rawFirstName && rawLastName.toLowerCase() === rawFirstName.toLowerCase())) && rawFullName) {
    const parts = rawFullName.split(/\s+/).filter(Boolean);
    if (parts.length >= 2) {
      const distinct = parts.filter((p) => !rawFirstName || p.toLowerCase() !== rawFirstName.toLowerCase());
      if (distinct.length > 0) {
        rawLastName = distinct[0];
        if (!rawMiddleName && distinct.length > 1) {
          rawMiddleName = distinct.slice(1).join(" ");
        }
      } else {
        rawLastName = parts[1] || parts[0];
      }
    }
  }

  if (!rawFirstName && rawFullName) {
    const parts = rawFullName.split(/\s+/).filter(Boolean);
    if (parts.length >= 2) {
      rawLastName = parts[0];
      rawFirstName = parts[1];
      if (!rawMiddleName && parts.length > 2) {
        rawMiddleName = parts.slice(2).join(" ");
      }
    } else {
      rawFirstName = parts[0] || "";
    }
  }

  const surname = (rawLastName || rawFirstName || "").trim().toUpperCase();
  const rawCleanFirstName = (rawFirstName || "").trim().toUpperCase();
  const rawCleanMiddleName = rawMiddleName.trim().toUpperCase();

  // Draw Surname (Line 1) - Regular font (not bold)
  if (surname) {
    let size: number = BVN_CARD_CONFIG.surname.size;
    const textWidth = safeTextWidth(fontRegular, surname, size);
    const maxWidth = 135;
    if (textWidth > maxWidth && textWidth > 0) {
      size = Math.max(6.0, (maxWidth / textWidth) * size);
    }

    safeDrawText(page, surname, {
      x: BVN_CARD_CONFIG.surname.x,
      y: BVN_CARD_CONFIG.surname.y,
      size,
      font: fontRegular,
      color: BVN_CARD_CONFIG.surname.color,
    });
  }

  // Draw First & Other Names (Line 2) - Regular font (not bold), strictly deduplicated
  const surnameTokens = surname.split(/[\s,]+/).map((t) => t.trim().toUpperCase()).filter(Boolean);
  const firstTokens = rawCleanFirstName
    .split(/[\s,]+/)
    .map((t) => t.trim().toUpperCase())
    .filter((t) => Boolean(t) && !surnameTokens.includes(t));

  const middleTokens = rawCleanMiddleName
    .split(/[\s,]+/)
    .map((t) => t.trim().toUpperCase())
    .filter((t) => Boolean(t) && !surnameTokens.includes(t) && !firstTokens.includes(t));

  let firstOtherNames = "";
  if (firstTokens.length > 0 && middleTokens.length > 0) {
    firstOtherNames = `${firstTokens.join(" ")}, ${middleTokens.join(" ")}`;
  } else if (firstTokens.length > 0) {
    firstOtherNames = firstTokens.join(" ");
  } else if (middleTokens.length > 0) {
    firstOtherNames = middleTokens.join(" ");
  } else if (rawFullName) {
    const fullTokens = rawFullName
      .split(/[\s,]+/)
      .map((t) => t.trim().toUpperCase())
      .filter((t) => Boolean(t) && !surnameTokens.includes(t));
    if (fullTokens.length > 0) {
      firstOtherNames = fullTokens.length > 1 ? `${fullTokens[0]}, ${fullTokens.slice(1).join(" ")}` : fullTokens[0];
    }
  }

  if (firstOtherNames) {
    let size: number = BVN_CARD_CONFIG.firstOtherNames.size;
    const textWidth = safeTextWidth(fontRegular, firstOtherNames, size);
    const maxWidth = 135;
    if (textWidth > maxWidth && textWidth > 0) {
      size = Math.max(6.0, (maxWidth / textWidth) * size);
    }

    safeDrawText(page, firstOtherNames, {
      x: BVN_CARD_CONFIG.firstOtherNames.x,
      y: BVN_CARD_CONFIG.firstOtherNames.y,
      size,
      font: fontRegular,
      color: BVN_CARD_CONFIG.firstOtherNames.color,
    });
  }

  // 3. Date of Birth
  const rawDob =
    data.dateOfBirth ||
    data.dob ||
    data.birthdate ||
    data.birthDate ||
    (data as any)?.date_of_birth ||
    (data as any)?.birth_date ||
    "";
  const formattedDob = formatDateLikeTemplate(rawDob);

  if (formattedDob) {
    safeDrawText(page, formattedDob, {
      x: BVN_CARD_CONFIG.dateOfBirth.x,
      y: BVN_CARD_CONFIG.dateOfBirth.y,
      size: BVN_CARD_CONFIG.dateOfBirth.size,
      font: fontRegular,
      color: BVN_CARD_CONFIG.dateOfBirth.color,
    });
  }

  // 4. Gender (e.g. "M" or "F")
  const rawGender = (data.gender || "M").toString().trim();
  const cleanGender = rawGender.toLowerCase().startsWith("f") ? "F" : "M";

  safeDrawText(page, cleanGender, {
    x: BVN_CARD_CONFIG.gender.x,
    y: BVN_CARD_CONFIG.gender.y,
    size: BVN_CARD_CONFIG.gender.size,
    font: fontRegular,
    color: BVN_CARD_CONFIG.gender.color,
  });

  // 5. Issue Date (e.g. "25 Sep 2026")
  const formattedIssueDate = formatDateLikeTemplate(data.verificationDate || new Date());
  if (formattedIssueDate) {
    safeDrawText(page, formattedIssueDate, {
      x: BVN_CARD_CONFIG.issueDate.x,
      y: BVN_CARD_CONFIG.issueDate.y,
      size: BVN_CARD_CONFIG.issueDate.size,
      font: fontRegular,
      color: BVN_CARD_CONFIG.issueDate.color,
    });
  }

  // 6. BVN Number (Big & bold formatted 4-3-4: "XXXX XXX XXXX")
  const rawBvn = (data.bvn || data.idNumber || (data as any)?.bvnNumber || "").toString().replace(/\D/g, "");
  if (rawBvn) {
    const formattedBvn =
      rawBvn.length === 11
        ? `${rawBvn.slice(0, 4)} ${rawBvn.slice(4, 7)} ${rawBvn.slice(7, 11)}`
        : rawBvn;

    safeDrawText(page, formattedBvn, {
      x: BVN_CARD_CONFIG.bvnNumber.x,
      y: BVN_CARD_CONFIG.bvnNumber.y,
      size: BVN_CARD_CONFIG.bvnNumber.size,
      font: fontRegular,
      color: BVN_CARD_CONFIG.bvnNumber.color,
    });
  }

  return pdfDoc.save();
}

/**
 * Overlays returned BVN verification data onto the official BVN Slip PDF template.
 * Uses exact point coordinates measured from the authentic BVN SLIP.pdf:
 * - Applicant Photo: [x=109.68, y=438.72, w=179.52, h=151.20] pt
 * - Header Date: x=395.00, y=616.30 pt
 * - Table rows (x=225.05 pt):
 *   BVN (y=394.85), First Name (y=373.61), Middle Name (y=352.49), Last Name (y=331.25),
 *   Date of Birth (y=310.01), Gender (y=288.89), Marital Status (y=267.62), Phone Number (y=246.38),
 *   Enrolment Institution (y=225.26), Enrolment Branch (y=204.02), Origin State (y=182.78),
 *   Origin LGA (y=161.66), Residence State (y=140.42), Residence LGA (y=119.18), Residential Address (y=98.04)
 */
export async function generateBvnSlipPdf(
  templatePdfBytes: Uint8Array | ArrayBuffer,
  data: IdentitySlipData
): Promise<Uint8Array> {
  const pdfDoc = await PDFDocument.load(templatePdfBytes);
  const page = pdfDoc.getPages()[0];

  const fontRegular = await pdfDoc.embedFont(StandardFonts.Helvetica);
  const fontBold = await pdfDoc.embedFont(StandardFonts.HelveticaBold);

  // 1. Applicant Photo
  const candidatePhoto = (
    data.photoUrl ||
    data.photo ||
    data.rawPhoto ||
    data.image ||
    data.base64Image ||
    (data as any)?.picture ||
    (data as any)?.avatar ||
    (data as any)?.applicant_photo ||
    (data as any)?.photo_url ||
    ""
  ).toString().trim();

  if (candidatePhoto) {
    try {
      const image = await embedProviderImage(pdfDoc, candidatePhoto);
      drawImageCover(page, image, BVN_SLIP_CONFIG.photo);
    } catch (err) {
      console.error("[identitySlipPdfOverlay] Failed to embed photo on BVN Slip:", err);
    }
  }

  // 2. Header Date with Time (e.g. "25 Sep, 2026. 10:00pm")
  const rawDate = data.verificationDate || new Date();
  const formattedHeaderDate = formatBvnSlipDateTime(rawDate);
  if (formattedHeaderDate) {
    safeDrawText(page, formattedHeaderDate, {
      x: BVN_SLIP_CONFIG.headerDate.x,
      y: BVN_SLIP_CONFIG.headerDate.y,
      size: BVN_SLIP_CONFIG.headerDate.size,
      font: fontRegular,
      color: BVN_SLIP_CONFIG.headerDate.color,
    });
  }

  // 3. Helper to draw text fitted within the right table column
  function drawTableCell(text: string, y: number, isBold = false) {
    const cleanText = sanitizeWinAnsiText(text);
    if (!cleanText) return;
    let size: number = BVN_SLIP_CONFIG.table.fontSize;
    const font = isBold ? fontBold : fontRegular;
    const maxWidth = BVN_SLIP_CONFIG.table.maxWidth;
    const width = safeTextWidth(font, cleanText, size);
    if (width > maxWidth && width > 0) {
      size = Math.max(6.0, (maxWidth / width) * size);
    }
    safeDrawText(page, cleanText, {
      x: BVN_SLIP_CONFIG.table.valueX,
      y,
      size,
      font,
      color: BVN_SLIP_CONFIG.table.color,
    });
  }

  // 4. Data Extraction
  const rawBvn = (data.bvn || data.idNumber || (data as any)?.bvnNumber || "").toString().trim();
  let rawFirstName = (data.firstName || "").toString().trim().toUpperCase();
  let rawMiddleName = (data.middleName || data.otherName || data.otherNames || (data as any)?.middle_name || "").toString().trim().toUpperCase();
  let rawLastName = (data.lastName || data.surname || "").toString().trim().toUpperCase();
  const rawFullName = (data.fullName || "").toString().trim();

  // Name disambiguation if split from full name
  if ((!rawLastName || (rawFirstName && rawLastName.toLowerCase() === rawFirstName.toLowerCase())) && rawFullName) {
    const parts = rawFullName.split(/\s+/).filter(Boolean);
    if (parts.length >= 2) {
      rawLastName = parts[0].toUpperCase();
      rawFirstName = parts[1].toUpperCase();
      if (!rawMiddleName && parts.length > 2) {
        rawMiddleName = parts.slice(2).join(" ").toUpperCase();
      }
    }
  }

  const rawDob =
    data.dateOfBirth ||
    data.dob ||
    data.birthdate ||
    data.birthDate ||
    (data as any)?.date_of_birth ||
    (data as any)?.birth_date ||
    "";
  const formattedDob = formatDateLikeTemplate(rawDob);

  const rawGender = (data.gender || "M").toString().trim();
  const gender = rawGender.toLowerCase().startsWith("f") ? "FEMALE" : "MALE";

  const maritalStatus = (
    (data as any)?.maritalStatus ||
    (data as any)?.marital_status ||
    (data as any)?.rawFields?.maritalStatus ||
    (data as any)?.rawFields?.marital_status ||
    "Single"
  ).toString().trim();

  const phoneNumber = (
    data.phoneNumber ||
    data.phone ||
    data.telephone ||
    data.mobile ||
    (data as any)?.mobileNumber ||
    (data as any)?.phone_number ||
    (data as any)?.mobile_number ||
    (data as any)?.phoneNo ||
    (data as any)?.phone_no ||
    (data as any)?.phoneNumber1 ||
    (data as any)?.telephoneno ||
    (data as any)?.telephone_number ||
    (data as any)?.customerPhone ||
    (data as any)?.userPhone ||
    (data as any)?.user_phone ||
    (data as any)?.rawFields?.phoneNumber ||
    (data as any)?.rawFields?.phone ||
    (data as any)?.rawFields?.phone_number ||
    (data as any)?.rawFields?.telephone ||
    (data as any)?.rawFields?.mobile ||
    (data as any)?.rawFields?.mobile_number ||
    (data as any)?.rawFields?.phoneNo ||
    (data as any)?.rawFields?.phoneNumber1 ||
    (data as any)?.rawFields?.telephoneno ||
    (data as any)?.rawFields?.telephone_number ||
    (data as any)?.holderData?.phoneNumber ||
    (data as any)?.holderData?.phone ||
    (data as any)?.holderData?.phone_number ||
    (data as any)?.holderData?.mobile ||
    ""
  ).toString().trim();

  const enrolmentInstitution = (
    (data as any)?.enrolmentInstitution ||
    (data as any)?.institution ||
    (data as any)?.bank ||
    (data as any)?.enrolment_institution ||
    (data as any)?.rawFields?.enrolmentInstitution ||
    (data as any)?.rawFields?.institution ||
    "NIBSS"
  ).toString().trim().toUpperCase();

  const enrolmentBranch = (
    (data as any)?.enrolmentBranch ||
    (data as any)?.branch ||
    (data as any)?.enrolment_branch ||
    (data as any)?.rawFields?.enrolmentBranch ||
    (data as any)?.rawFields?.branch ||
    "HEAD OFFICE"
  ).toString().trim().toUpperCase();

  const originState = (
    (data as any)?.originState ||
    (data as any)?.stateOfOrigin ||
    (data as any)?.state_of_origin ||
    (data as any)?.origin_state ||
    data.state ||
    (data as any)?.rawFields?.originState ||
    (data as any)?.rawFields?.stateOfOrigin ||
    ""
  ).toString().trim().toUpperCase();

  const originLga = (
    (data as any)?.originLga ||
    (data as any)?.lgaOfOrigin ||
    (data as any)?.lga_of_origin ||
    (data as any)?.origin_lga ||
    data.lga ||
    (data as any)?.rawFields?.originLga ||
    (data as any)?.rawFields?.lgaOfOrigin ||
    ""
  ).toString().trim().toUpperCase();

  const residenceState = (
    (data as any)?.residenceState ||
    (data as any)?.stateOfResidence ||
    (data as any)?.residence_state ||
    (data as any)?.state_of_residence ||
    data.state ||
    (data as any)?.rawFields?.residenceState ||
    ""
  ).toString().trim().toUpperCase();

  const residenceLga = (
    (data as any)?.residenceLga ||
    (data as any)?.lgaOfResidence ||
    (data as any)?.residence_lga ||
    (data as any)?.lga_of_residence ||
    data.lga ||
    (data as any)?.rawFields?.residenceLga ||
    ""
  ).toString().trim().toUpperCase();

  const residentialAddress = (
    (data as any)?.address ||
    (data as any)?.residence_address ||
    (data as any)?.residential_address ||
    (data as any)?.addressLine1 ||
    (data as any)?.street ||
    ""
  ).toString().trim().toUpperCase();

  // 5. Draw rows matching BVN SLIP.pdf exact baseline coordinates
  drawTableCell(rawBvn, BVN_SLIP_CONFIG.table.rows.bvn.y, BVN_SLIP_CONFIG.table.rows.bvn.isBold);
  drawTableCell(rawFirstName, BVN_SLIP_CONFIG.table.rows.firstName.y);
  drawTableCell(rawMiddleName, BVN_SLIP_CONFIG.table.rows.middleName.y);
  drawTableCell(rawLastName, BVN_SLIP_CONFIG.table.rows.lastName.y);
  drawTableCell(formattedDob, BVN_SLIP_CONFIG.table.rows.dateOfBirth.y);
  drawTableCell(gender, BVN_SLIP_CONFIG.table.rows.gender.y);
  drawTableCell(maritalStatus, BVN_SLIP_CONFIG.table.rows.maritalStatus.y);
  drawTableCell(phoneNumber, BVN_SLIP_CONFIG.table.rows.phoneNumber.y);
  drawTableCell(enrolmentInstitution, BVN_SLIP_CONFIG.table.rows.enrolmentInstitution.y);
  drawTableCell(enrolmentBranch, BVN_SLIP_CONFIG.table.rows.enrolmentBranch.y);
  drawTableCell(originState, BVN_SLIP_CONFIG.table.rows.originState.y);
  drawTableCell(originLga, BVN_SLIP_CONFIG.table.rows.originLga.y);
  drawTableCell(residenceState, BVN_SLIP_CONFIG.table.rows.residenceState.y);
  drawTableCell(residenceLga, BVN_SLIP_CONFIG.table.rows.residenceLga.y);
  drawTableCell(residentialAddress, BVN_SLIP_CONFIG.table.rows.residentialAddress.y);

  return pdfDoc.save();
}

/**
 * Self-contained pure-vector PDF Certificate/Slip generator using pdf-lib.
 * Requires NO external PDF template file, so it acts both as the primary PDF builder
 * for non-template verification services (Bank Account, TIN, Voter Card, Driver License, etc.)
 * and as an unbreakable fallback if any template fetch fails.
 */
export async function generateUniversalCertificatePdf(
  data: IdentitySlipData & {
    serviceTitle?: string;
    service?: string;
    reference?: string;
    receiptNumber?: string;
    providerName?: string;
    verifiedId?: string;
    maskedId?: string;
    fields?: Array<{ label: string; value: string }>;
  }
): Promise<Uint8Array> {
  const pdfDoc = await PDFDocument.create();
  const page = pdfDoc.addPage([PAGE.width, PAGE.height]);
  const fontBold = await pdfDoc.embedFont(StandardFonts.HelveticaBold);
  const fontRegular = await pdfDoc.embedFont(StandardFonts.Helvetica);

  const navy = rgb(15 / 255, 45 / 255, 92 / 255);
  const emerald = rgb(5 / 255, 150 / 255, 105 / 255);
  const slateDark = rgb(17 / 255, 24 / 255, 39 / 255);
  const slateMuted = rgb(107 / 255, 114 / 255, 128 / 255);
  const lightBg = rgb(245 / 255, 247 / 255, 250 / 255);
  const borderCol = rgb(229 / 255, 231 / 255, 235 / 255);

  // Top Header Banner
  page.drawRectangle({
    x: 0,
    y: PAGE.height - 96,
    width: PAGE.width,
    height: 96,
    color: navy,
  });

  safeDrawText(page, "SMARTLINK NG", {
    x: 40,
    y: PAGE.height - 42,
    size: 18,
    font: fontBold,
    color: rgb(1, 1, 1),
  });

  const subtitle = data.serviceTitle
    ? `${data.serviceTitle} - Official Digital Verification Record`
    : "Official Digital Identity & Compliance Verification Record";
  safeDrawText(page, subtitle, {
    x: 40,
    y: PAGE.height - 62,
    size: 10,
    font: fontRegular,
    color: rgb(0.85, 0.9, 0.98),
  });

  safeDrawText(page, "VERIFIED", {
    x: PAGE.width - 110,
    y: PAGE.height - 52,
    size: 12,
    font: fontBold,
    color: rgb(0.45, 0.95, 0.72),
  });

  // Meta Info Box
  let cursorY = PAGE.height - 135;
  page.drawRectangle({
    x: 40,
    y: cursorY - 38,
    width: PAGE.width - 80,
    height: 50,
    color: lightBg,
    borderColor: borderCol,
    borderWidth: 1,
  });

  const refText = sanitizeWinAnsiText(data.providerReference || data.reference || data.engineTransactionId || "N/A");
  const dateText = formatBvnSlipDateTime(data.verificationDate || new Date());
  const portalText = sanitizeWinAnsiText(data.providerName || "SmartLink National Verification Gateway");

  safeDrawText(page, `Reference: ${refText}`, {
    x: 52,
    y: cursorY - 4,
    size: 9,
    font: fontBold,
    color: slateDark,
  });
  safeDrawText(page, `Issued: ${dateText}`, {
    x: 52,
    y: cursorY - 22,
    size: 8.5,
    font: fontRegular,
    color: slateMuted,
  });
  safeDrawText(page, `Gateway: ${portalText}`, {
    x: 310,
    y: cursorY - 13,
    size: 8.5,
    font: fontRegular,
    color: emerald,
  });

  // Optional photo + QR section
  cursorY -= 62;
  let embeddedPhoto: PDFImage | null = null;
  const candidatePhoto = (data.photoUrl || data.photo || data.rawPhoto || data.image || "").toString().trim();
  if (candidatePhoto) {
    try {
      embeddedPhoto = await embedProviderImage(pdfDoc, candidatePhoto);
    } catch {
      embeddedPhoto = null;
    }
  }

  let qrImage: PDFImage | null = null;
  try {
    const qrPayload = generateIdentitySlipQrPayload({
      firstName: data.firstName || data.fullName || "",
      lastName: data.lastName || data.surname || "",
      dateOfBirth: data.dateOfBirth || data.dob || "",
      nin: data.nin || data.bvn || data.idNumber || data.verifiedId || refText,
      customPayload: data.qrPayload,
    });
    const qrUrl = await QRCode.toDataURL(qrPayload, { margin: 0, width: 260 });
    const { bytes } = decodeBase64Image(qrUrl);
    qrImage = await pdfDoc.embedPng(bytes);
  } catch {
    qrImage = null;
  }

  if (embeddedPhoto || qrImage) {
    if (embeddedPhoto) {
      drawImageCover(page, embeddedPhoto, { x: 40, y: cursorY - 82, width: 72, height: 82 });
    }
    if (qrImage) {
      page.drawImage(qrImage, {
        x: PAGE.width - 40 - 78,
        y: cursorY - 82,
        width: 78,
        height: 78,
      });
    }
    const nameTitle = sanitizeWinAnsiText(
      data.fullName || [data.lastName || data.surname, data.firstName, data.middleName].filter(Boolean).join(" ") || data.verifiedId || "Verified Record"
    );
    safeDrawText(page, nameTitle.toUpperCase(), {
      x: embeddedPhoto ? 128 : 40,
      y: cursorY - 26,
      size: 13,
      font: fontBold,
      color: slateDark,
    });
    const idSub = sanitizeWinAnsiText(data.nin || data.bvn || data.idNumber || data.verifiedId || data.maskedId || "");
    if (idSub) {
      safeDrawText(page, `ID / Reference: ${idSub}`, {
        x: embeddedPhoto ? 128 : 40,
        y: cursorY - 46,
        size: 10,
        font: fontRegular,
        color: navy,
      });
    }
    cursorY -= 104;
  }

  // Build normalized rows
  const rows: Array<{ label: string; value: string }> = [];
  if (Array.isArray(data.fields) && data.fields.length > 0) {
    for (const f of data.fields) {
      const val = sanitizeWinAnsiText(f.value);
      if (val) rows.push({ label: sanitizeWinAnsiText(f.label), value: val });
    }
  } else {
    const pushIf = (label: string, val: unknown) => {
      const clean = sanitizeWinAnsiText(val);
      if (clean) rows.push({ label, value: clean });
    };
    pushIf("Full Name", data.fullName || [data.firstName, data.middleName, data.lastName || data.surname].filter(Boolean).join(" "));
    pushIf("First Name", data.firstName);
    pushIf("Middle Name", data.middleName);
    pushIf("Surname / Last Name", data.lastName || data.surname);
    pushIf("National ID (NIN)", data.nin);
    pushIf("BVN", data.bvn);
    pushIf("Verification ID", data.idNumber || data.verifiedId);
    pushIf("Date of Birth", formatDateLikeTemplate(data.dateOfBirth || data.dob));
    pushIf("Gender", data.gender);
    pushIf("Phone Number", data.phoneNumber || data.phone);
    pushIf("Tracking ID", data.trackingId);
    pushIf("Address", data.address || data.addressLine1);
    pushIf("LGA", data.residenceLga || data.lga || data.originLga);
    pushIf("State", data.residenceState || data.state || data.originState);
  }

  safeDrawText(page, "VERIFIED RECORD ATTRIBUTES", {
    x: 40,
    y: cursorY,
    size: 10,
    font: fontBold,
    color: navy,
  });
  cursorY -= 14;

  const rowHeight = 22;
  for (let i = 0; i < rows.length && cursorY > 75; i++) {
    const row = rows[i];
    if (i % 2 === 0) {
      page.drawRectangle({
        x: 40,
        y: cursorY - rowHeight + 6,
        width: PAGE.width - 80,
        height: rowHeight,
        color: lightBg,
      });
    }
    safeDrawText(page, row.label, {
      x: 50,
      y: cursorY - 9,
      size: 8.5,
      font: fontBold,
      color: slateMuted,
    });

    let valText = row.value;
    let valSize = 9;
    const maxValWidth = PAGE.width - 250;
    const measured = safeTextWidth(fontRegular, valText, valSize);
    if (measured > maxValWidth && measured > 0) {
      valSize = Math.max(7, (maxValWidth / measured) * valSize);
      if (safeTextWidth(fontRegular, valText, valSize) > maxValWidth) {
        valText = valText.slice(0, 72) + "...";
      }
    }
    safeDrawText(page, valText, {
      x: 210,
      y: cursorY - 9,
      size: valSize,
      font: fontRegular,
      color: slateDark,
    });

    cursorY -= rowHeight;
  }

  // Disclaimer Footer
  const disclaimer = "Generated via SmartLink NG Verification Portal. Verify authenticity using the reference & QR code above.";
  const dw = safeTextWidth(fontRegular, disclaimer, 7.5);
  safeDrawText(page, disclaimer, {
    x: Math.max(20, (PAGE.width - dw) / 2),
    y: 28,
    size: 7.5,
    font: fontRegular,
    color: slateMuted,
  });

  return pdfDoc.save();
}

/**
 * Universal Identity Slip PDF generator. Dispatches automatically to
 * generateBvnSlipPdf, generateBvnCardPdf, generateRegularSlipPdf, or generatePremiumCardPdf based on slipType.
 */
export async function generateIdentitySlipPdf(
  templatePdfBytes: Uint8Array | ArrayBuffer,
  data: IdentitySlipData
): Promise<Uint8Array> {
  const slipType = (data.slipType || "").toString().toUpperCase();

  const isBvnSlip =
    slipType === "BVN_SLIP" ||
    slipType === "BVN_SLIP_1" ||
    slipType.includes("BVN_SLIP") ||
    slipType === "BVN_STANDARD";

  if (isBvnSlip) {
    return generateBvnSlipPdf(templatePdfBytes, data);
  }

  const isBvnCard =
    slipType === "BVN_CARD" ||
    slipType.includes("BVN_CARD") ||
    slipType === "BVN" ||
    slipType === "BVN_PLASTIC";

  if (isBvnCard) {
    return generateBvnCardPdf(templatePdfBytes, data);
  }

  const isRegular =
    slipType === "REGULAR" ||
    slipType === "NIN_REGULAR" ||
    slipType.includes("REGULAR");

  if (isRegular) {
    return generateRegularSlipPdf(templatePdfBytes, data);
  }

  return generatePremiumCardPdf(templatePdfBytes, data);
}

// ---------------------------------------------------------------
// 5. Example usage — wiring it to your existing LumiID adapter
// ---------------------------------------------------------------
/*
import fs from "fs";
import { LumiIDAdapter } from "./services/providers/lumiidAdapter";
import { generateIdentitySlipPdf } from "./identitySlipPdfOverlay";

const adapter = new LumiIDAdapter();
const result = await adapter.verifyIdentity("BVN", "12645678910", {}, providerConfig);

if (result.success && result.data) {
  const templateBytes = fs.readFileSync("./templates/bvn-slip-template.pdf");

  const pdfBytes = await generateIdentitySlipPdf(templateBytes, {
    ...result.data,                          // firstName, lastName, dob, gender, photoUrl, bvn, etc.
    providerReference: result.providerReference,
    engineTransactionId: result.transactionId,
    verificationDate: new Date(),
  });

  fs.writeFileSync("./output/verification-slip.pdf", pdfBytes);
  // or, in an Express route:
  // res.setHeader("Content-Type", "application/pdf");
  // res.send(Buffer.from(pdfBytes));
}
*/
