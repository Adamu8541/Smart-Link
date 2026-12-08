import crypto from "crypto";
import { safeTimingCompare } from "./securityUtils";

export interface QRPayload {
  nin: string;
  firstName: string;
  surname: string;
  middleName?: string;
  dob: string;
}

function computeQrDigest(payload: {
  nin: string;
  fn: string;
  sn: string;
  mn?: string;
  dob: string;
}): string {
  const rawString = `smartlink-qr-v1|${payload.nin}|${payload.fn}|${payload.sn}|${payload.mn || ""}|${payload.dob}`;
  return crypto.createHash("sha256").update(rawString).digest("hex").substring(0, 32);
}

export function signQRPayload(data: QRPayload): string {
  const payload = {
    nin: data.nin || "",
    fn: data.firstName || "",
    sn: data.surname || "",
    mn: data.middleName || "",
    dob: data.dob || "",
  };

  const signature = computeQrDigest(payload);

  return JSON.stringify({
    ...payload,
    sig: signature,
  });
}

export function verifyQRPayload(jsonStr: string): { valid: boolean; data?: QRPayload } {
  try {
    const payload = JSON.parse(jsonStr);
    const { nin, fn, sn, mn, dob, sig } = payload;

    if (!nin || !fn || !sn || !dob || !sig) return { valid: false };

    const expectedSig = computeQrDigest({ nin, fn, sn, mn, dob });

    if (safeTimingCompare(String(sig), expectedSig)) {
      return {
        valid: true,
        data: {
          nin,
          firstName: fn,
          surname: sn,
          middleName: mn,
          dob,
        },
      };
    }
    return { valid: false };
  } catch {
    return { valid: false };
  }
}
