import crypto from "crypto";
import dns from "dns/promises";
import net from "net";

/**
 * Escapes HTML special characters to prevent HTML injection / XSS in emails and HTML templates.
 */
export function escapeHtml(value: unknown): string {
  if (value === null || value === undefined) return "";
  return String(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/**
 * Sanitizes URL for safe href/src embedding (allows only http: and https:).
 */
export function sanitizeHttpUrl(rawUrl: unknown, fallback = "#"): string {
  if (typeof rawUrl !== "string" || !rawUrl.trim()) return fallback;
  try {
    const parsed = new URL(rawUrl.trim());
    if (parsed.protocol === "http:" || parsed.protocol === "https:") {
      return parsed.toString();
    }
  } catch {}
  return fallback;
}

/**
 * Constant-time string comparison for secrets, signatures, and tokens.
 */
export function safeTimingCompare(a: string, b: string): boolean {
  if (typeof a !== "string" || typeof b !== "string" || !a || !b) return false;
  try {
    const bufA = Buffer.from(a, "utf8");
    const bufB = Buffer.from(b, "utf8");
    if (bufA.length !== bufB.length) return false;
    return crypto.timingSafeEqual(bufA, bufB);
  } catch {
    return false;
  }
}

/**
 * Generates cryptographically strong random IDs/references.
 */
export function secureRandomId(prefix: string, byteLength = 8): string {
  return `${prefix}${crypto.randomBytes(byteLength).toString("hex")}`;
}

/**
 * Checks whether an IPv4 or IPv6 address belongs to private, loopback, link-local, or reserved ranges.
 */
export function isPrivateOrReservedIp(ip: string): boolean {
  const cleanIp = ip.trim().toLowerCase().split("%")[0];

  // IPv6-mapped IPv4 (e.g., ::ffff:127.0.0.1 or ::ffff:7f00:1)
  if (cleanIp.startsWith("::ffff:")) {
    const mapped = cleanIp.slice(7);
    if (net.isIPv4(mapped)) {
      return isPrivateOrReservedIp(mapped);
    }
    const hexMatch = mapped.match(/^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i);
    if (hexMatch) {
      const hi = parseInt(hexMatch[1], 16);
      const lo = parseInt(hexMatch[2], 16);
      const ipv4 = `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
      return isPrivateOrReservedIp(ipv4);
    }
  }

  if (net.isIPv4(cleanIp)) {
    const parts = cleanIp.split(".").map(Number);
    if (parts.length !== 4 || parts.some((n) => isNaN(n) || n < 0 || n > 255)) return true;
    const [a, b] = parts;

    if (a === 0) return true; // 0.0.0.0/8 "this network"
    if (a === 10) return true; // 10.0.0.0/8 private
    if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 CGNAT / Alibaba metadata
    if (a === 127) return true; // 127.0.0.0/8 loopback
    if (a === 169 && b === 254) return true; // 169.254.0.0/16 link-local / AWS/GCP/Azure metadata
    if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12 private
    if (a === 192 && b === 0 && parts[2] === 0) return true; // 192.0.0.0/24
    if (a === 192 && b === 0 && parts[2] === 2) return true; // TEST-NET-1
    if (a === 192 && b === 168) return true; // 192.168.0.0/16 private
    if (a === 198 && (b === 18 || b === 19)) return true; // benchmarking
    if (a === 198 && b === 51 && parts[2] === 100) return true; // TEST-NET-2
    if (a === 203 && b === 0 && parts[2] === 113) return true; // TEST-NET-3
    if (a >= 224) return true; // multicast & reserved (224.0.0.0+)
    return false;
  }

  if (net.isIPv6(cleanIp)) {
    if (cleanIp === "::" || cleanIp === "::1") return true; // unspecified / loopback
    if (cleanIp.startsWith("fc") || cleanIp.startsWith("fd")) return true; // unique local fc00::/7
    if (cleanIp.startsWith("fe8") || cleanIp.startsWith("fe9") || cleanIp.startsWith("fea") || cleanIp.startsWith("feb")) {
      return true; // link-local fe80::/10
    }
    if (cleanIp.startsWith("ff")) return true; // multicast ff00::/8
    return false;
  }

  return true;
}

/**
 * Validates an outbound URL against SSRF attacks (scheme check, no credentials,
 * blocked internal/metadata hostnames, and DNS resolution IP validation).
 */
export async function validateExternalUrlSafe(
  rawUrl: string,
  options?: { allowHttp?: boolean; allowedHosts?: string[] }
): Promise<{ safe: boolean; url?: URL; reason?: string }> {
  if (!rawUrl || typeof rawUrl !== "string") {
    return { safe: false, reason: "Missing or invalid URL." };
  }

  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    return { safe: false, reason: "Malformed URL format." };
  }

  const allowedProtocols = options?.allowHttp ? ["http:", "https:"] : ["https:"];
  if (!allowedProtocols.includes(parsed.protocol)) {
    return { safe: false, reason: `Unsupported URL protocol (${parsed.protocol}).` };
  }

  if (parsed.username || parsed.password) {
    return { safe: false, reason: "Embedded credentials in URLs are not permitted." };
  }

  const hostname = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (!hostname) {
    return { safe: false, reason: "URL hostname is empty." };
  }

  const blockedHostnames = new Set([
    "localhost",
    "localhost.localdomain",
    "metadata.google.internal",
    "metadata.goog",
    "169.254.169.254",
    "0.0.0.0",
    "::1",
    "::",
  ]);

  if (blockedHostnames.has(hostname) || hostname.endsWith(".local") || hostname.endsWith(".internal")) {
    return { safe: false, reason: "Internal or local hostnames are blocked." };
  }

  if (options?.allowedHosts && options.allowedHosts.length > 0) {
    const isAllowed = options.allowedHosts.some(
      (allowed) => hostname === allowed.toLowerCase() || hostname.endsWith(`.${allowed.toLowerCase()}`)
    );
    if (!isAllowed) {
      return { safe: false, reason: `Host '${hostname}' is not in the permitted allowlist.` };
    }
  }

  // If hostname is already an IP literal (standard or non-standard), validate directly
  if (net.isIP(hostname)) {
    if (isPrivateOrReservedIp(hostname)) {
      return { safe: false, reason: "Private or reserved IP targets are blocked." };
    }
    return { safe: true, url: parsed };
  }

  // Resolve DNS records and reject if any resolved address is private/internal
  try {
    const records = await dns.lookup(hostname, { all: true });
    if (!records || records.length === 0) {
      return { safe: false, reason: "Unable to resolve target hostname." };
    }
    for (const rec of records) {
      if (isPrivateOrReservedIp(rec.address)) {
        return { safe: false, reason: "Target hostname resolves to a restricted internal IP address." };
      }
    }
  } catch {
    return { safe: false, reason: "Failed to resolve target hostname safely." };
  }

  return { safe: true, url: parsed };
}
