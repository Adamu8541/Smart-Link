/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */
import express from "express";
import path from "path";
import fs from "fs";
import helmet from "helmet";
import compression from "compression";
import rateLimit, { ipKeyGenerator } from "express-rate-limit";
import { createServer as createViteServer } from "vite";
import dotenv from "dotenv";

import { readDB, writeDB, initializeDB } from "./server/db";
import { maintenanceMiddleware, isMaintenanceModeActive, getMaintenanceDetails, sanitizePublicSettings, seedModule7SettingsIfEmpty, getValueByJsonPath } from "./server/middleware/maintenance";
import { verifyUserOrAdminSession } from "./server/middleware/auth";
import { getAI } from "./server/services/ai";

import { resolveSEOMetadata, injectSEOTags, generateSitemapXml, generateRobotsTxt } from "./server/services/seo.service";

// Import modular route handlers
import publicRoutes from "./server/routes/public.routes";
import authRoutes from "./server/routes/auth.routes";
import adminAuthRoutes from "./server/routes/adminAuth.routes";
import adminUsersRoutes from "./server/routes/adminUsers.routes";
import walletsRoutes from "./server/routes/wallets.routes";
import transactionsRoutes from "./server/routes/transactions.routes";
import providersRoutes from "./server/routes/providers.routes";
import servicesCatalogRoutes from "./server/routes/servicesCatalog.routes";
import billsRoutes from "./server/routes/bills.routes";
import verificationRoutes from "./server/routes/verification.routes";
import notificationsRoutes from "./server/routes/notifications.routes";
import settingsRoutes from "./server/routes/settings.routes";
import aiRoutes from "./server/routes/ai.routes";
import storageRoutes from "./server/routes/storage.routes";
import webhooksRoutes from "./server/routes/webhooks.routes";
import legalRoutes from "./server/routes/legal.routes";
import marketplaceRoutes from "./server/routes/marketplace.routes";
import virtualAccountRoutes from "./server/routes/virtualAccount.routes";
import manualServicesRoutes from "./server/routes/manualServices.routes";
import tursoRoutes from "./server/routes/turso.routes";
import securityRoutes from "./server/routes/security.routes";
import apiBuilderRoutes from "./server/routes/apiBuilder.routes";
import developerApiRoutes from "./server/routes/developerApi.routes";
import emailCampaignsRoutes from "./server/routes/emailCampaigns.routes";
import { startReconciliationWorker } from "./server/services/reconciliationWorker";

// Re-export core helpers for backwards compatibility
export {
  readDB,
  writeDB,
  initializeDB,
  isMaintenanceModeActive,
  getMaintenanceDetails,
  sanitizePublicSettings,
  seedModule7SettingsIfEmpty,
  getValueByJsonPath,
  verifyUserOrAdminSession,
  getAI,
};

dotenv.config({ override: true });

const app = express();
app.set("trust proxy", 1);
app.disable("x-powered-by");
app.use(compression() as any);
const PORT = 3000;

const isProdEnv = process.env.NODE_ENV === "production";

// Security Headers: Hardened configuration while maintaining iFrame & TWA compatibility
app.use(helmet({
  frameguard: false, // Controlled via frameAncestors in CSP
  contentSecurityPolicy: isProdEnv ? {
    directives: {
      defaultSrc: ["'self'"],
      objectSrc: ["'none'"],
      baseUri: ["'self'"],
      formAction: ["'self'"],
      imgSrc: ["'self'", "data:", "blob:", "https:"],
      fontSrc: ["'self'", "https://fonts.gstatic.com", "data:"],
      styleSrc: ["'self'", "'unsafe-inline'", "https://fonts.googleapis.com"],
      scriptSrc: ["'self'", "'unsafe-inline'", "'unsafe-eval'", "https://accounts.google.com", "https://apis.google.com"],
      scriptSrcAttr: ["'unsafe-inline'"],
      connectSrc: ["'self'", "https:", "wss:"],
      frameAncestors: ["'self'", "https://aistudio.google.com", "https://*.googleusercontent.com", "https://*.google.com"],
    },
  } : false,
  crossOriginOpenerPolicy: false,
  crossOriginResourcePolicy: false,
  xContentTypeOptions: true,
  dnsPrefetchControl: { allow: false },
  referrerPolicy: { policy: "strict-origin-when-cross-origin" },
  hsts: isProdEnv ? {
    maxAge: 31536000,
    includeSubDomains: true,
    preload: true,
  } : false,
}));

// CORS setup: Strict explicit allowlist (no broad wildcard suffixes in production)
const configuredOrigins = new Set<string>([
  "https://smartlinkng.com.ng",
  "https://www.smartlinkng.com.ng",
  "http://smartlinkng.com.ng",
  "http://www.smartlinkng.com.ng",
]);
if (process.env.APP_URL) {
  try {
    configuredOrigins.add(new URL(process.env.APP_URL.trim()).origin);
  } catch {}
}
if (process.env.ALLOWED_ORIGINS) {
  for (const entry of process.env.ALLOWED_ORIGINS.split(",")) {
    const trimmed = entry.trim();
    if (!trimmed) continue;
    try {
      configuredOrigins.add(new URL(trimmed).origin);
    } catch {
      configuredOrigins.add(trimmed);
    }
  }
}

app.use((req, res, next) => {
  const origin = req.headers.origin;
  if (origin) {
    let isDevOrigin = false;
    if (!isProdEnv) {
      try {
        const parsed = new URL(origin);
        isDevOrigin = parsed.hostname === "localhost" || parsed.hostname === "127.0.0.1";
      } catch {}
    }

    if (configuredOrigins.has(origin) || isDevOrigin) {
      res.setHeader("Access-Control-Allow-Origin", origin);
      res.setHeader("Vary", "Origin");
    }
  }
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, PUT, DELETE, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization, X-Requested-With, X-Idempotency-Key, Accept, x-admin-token, x-internal-secret");
  if (req.method === "OPTIONS") {
    return res.sendStatus(204);
  }
  next();
});

// Tiered Rate Limiters for DDoS, Brute-Force, and Abuse Protection
const generalApiLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  max: 500, // 500 requests per 15 minutes per IP
  standardHeaders: true,
  legacyHeaders: false,
  validate: { trustProxy: false },
  message: {
    success: false,
    error: "Too many requests. Please slow down and try again shortly.",
    errorCode: "RATE_LIMIT_EXCEEDED"
  }
});

const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  max: 20, // 20 attempts per 15 minutes
  standardHeaders: true,
  legacyHeaders: false,
  validate: { trustProxy: false },
  message: {
    success: false,
    error: "Too many authentication attempts. Please try again after 15 minutes.",
    errorCode: "AUTH_RATE_LIMIT_EXCEEDED"
  }
});

const aiLimiter = rateLimit({
  windowMs: 10 * 60 * 1000, // 10 minutes
  max: 30, // 30 queries per 10 minutes
  standardHeaders: true,
  legacyHeaders: false,
  validate: { trustProxy: false },
  message: {
    success: false,
    error: "AI service rate limit reached. Please wait a few minutes before sending more messages.",
    errorCode: "AI_RATE_LIMIT_EXCEEDED"
  }
});

const transactionLimiter = rateLimit({
  windowMs: 60 * 1000, // 1 minute
  max: 60, // 60 transactions/verifications per minute
  standardHeaders: true,
  legacyHeaders: false,
  validate: { trustProxy: false },
  message: {
    success: false,
    error: "Transaction rate limit reached. Please wait a moment before trying again.",
    errorCode: "TX_RATE_LIMIT_EXCEEDED"
  }
});

const EXACT_WEBHOOK_PATHS = new Set([
  "/api/webhooks/aspfiy",
  "/api/webhooks/paystack",
  "/api/webhooks/monnify",
  "/api/webhooks/flutterwave",
  "/api/webhooks/provider",
]);

// Mount Rate Limiters (only exact POST webhook receivers are exempted from client rate limits)
app.use((req, res, next) => {
  const p = req.path.toLowerCase();
  if (req.method === "POST" && EXACT_WEBHOOK_PATHS.has(p)) {
    return next();
  }
  return generalApiLimiter(req, res, next);
});
app.use([
  "/api/auth/login",
  "/api/auth/register",
  "/api/auth/otp",
  "/api/auth/forgot-password",
  "/api/auth/reset-password",
  "/api/admin/auth/login"
], authLimiter);
app.use("/api/ai", aiLimiter);
const developerApiLimiter = rateLimit({
  windowMs: 60 * 1000, // 1 minute
  max: 120, // 120 API calls per minute per IP/key
  standardHeaders: true,
  legacyHeaders: false,
  validate: { trustProxy: false },
  keyGenerator: (req) => {
    const auth = String(req.headers["authorization"] || "");
    if (auth.toLowerCase().startsWith("bearer ") && auth.length > 16) {
      return `key:${auth.slice(7, 24)}`;
    }
    return req.ip ? ipKeyGenerator(req.ip) : "unknown";
  },
  message: {
    status: "error",
    code: 429,
    error: "Developer API rate limit exceeded. Maximum 120 requests per minute.",
    errorCode: "RATE_LIMIT_EXCEEDED"
  }
});

app.use("/api/v1", developerApiLimiter);
app.use([
  "/api/bills/pay",
  "/api/services/vtu",
  "/api/services/bill",
  "/api/transaction/execute",
  "/api/verify"
], transactionLimiter);

const jsonVerify = (req: any, _res: any, buf: Buffer) => {
  req.rawBody = buf ? buf.toString("utf8") : "";
  req.rawBodyBuffer = buf;
};

// Higher payload limit strictly scoped to file upload & PDF endpoints
app.use(
  [
    "/api/storage/upload",
    "/api/manual-services/submit",
    "/api/slips/generate-overlay-pdf",
    "/api/verification/send-email-slip",
    "/api/ai/ocr",
    "/api/admin/emails/send",
    "/api/admin/emails/campaigns",
    "/api/admin/emails/dispatch",
  ],
  express.json({ limit: "25mb", verify: jsonVerify })
);

// Tight default payload limits for standard JSON and form API routes
app.use(express.json({ limit: "2mb", verify: jsonVerify }));

app.use(
  express.urlencoded({
    limit: "2mb",
    extended: true,
  })
);

// Body parser error handler: Ensure API requests never receive raw HTML 413 or 400 error pages
app.use((err: any, req: express.Request, res: express.Response, next: express.NextFunction) => {
  if (err) {
    const p = req.path.toLowerCase();
    if (req.method === "POST" && EXACT_WEBHOOK_PATHS.has(p)) {
      console.warn(`[Webhook Body Error] ${req.method} ${req.path}:`, err.message || err);
      return res.status(400).json({
        success: false,
        error: "Invalid webhook payload.",
      });
    }

    if (req.path.startsWith("/api/")) {
      console.warn(`[API Body Error] ${req.method} ${req.path}:`, err.message || err);
      if (err.type === "entity.too.large" || err.status === 413) {
        return res.status(413).json({
          success: false,
          error: "The uploaded file(s) or submission payload is too large. Please upload smaller documents or photos.",
        });
      }
      return res.status(err.status || 400).json({
        success: false,
        error: isProdEnv ? "Invalid submission payload." : (err.message || "Invalid submission payload."),
      });
    }
  }
  next(err);
});

// Search Engine Crawler & Privacy Directives Middleware
const PUBLIC_DISCOVERY_API_PATHS = new Set([
  "/api/v1/services",
  "/api/v1/providers/status",
  "/api/v1/openapi.json",
  "/api/v1/postman.json",
  "/api/v1/vtu/data/plans",
  "/api/v1/bills/cable/plans",
  "/api/health",
]);

app.use((req, res, next) => {
  const p = req.path.toLowerCase().replace(/\/+$/, "") || "/";
  // Strictly target private backend/session endpoints while allowing public read-only discovery specs/catalogs
  const isPrivateApi = (p === "/api" || p.startsWith("/api/")) && !PUBLIC_DISCOVERY_API_PATHS.has(p);
  const isPrivateAdmin = p === "/admin" || p.startsWith("/admin/");
  const isPrivateDashboard = p === "/dashboard" || p.startsWith("/dashboard/");
  const isPrivateWallet = p === "/wallet" || (p.startsWith("/wallet/") && !p.startsWith("/wallet-terms"));
  const isPrivateAuthFlow =
    p.startsWith("/reset-password") ||
    p.startsWith("/verify-email") ||
    p.startsWith("/auth/action") ||
    p.startsWith("/__/auth");

  if (isPrivateApi || isPrivateAdmin || isPrivateDashboard || isPrivateWallet || isPrivateAuthFlow) {
    res.setHeader("X-Robots-Tag", "noindex, nofollow, noarchive");
  }
  next();
});

// Global Maintenance Mode Middleware
app.use(maintenanceMiddleware);

// Mount modular route groups
app.use(publicRoutes);
app.use(webhooksRoutes);
app.use(authRoutes);
app.use(adminAuthRoutes);
app.use(adminUsersRoutes);
app.use(walletsRoutes);
app.use(transactionsRoutes);
app.use(providersRoutes);
app.use(servicesCatalogRoutes);
app.use(billsRoutes);
app.use(verificationRoutes);
app.use(notificationsRoutes);
app.use(settingsRoutes);
app.use(aiRoutes);
app.use(storageRoutes);
app.use(legalRoutes);
app.use(marketplaceRoutes);
app.use(virtualAccountRoutes);
app.use(manualServicesRoutes);
app.use(tursoRoutes);
app.use(securityRoutes);
app.use(apiBuilderRoutes);
app.use(developerApiRoutes);
app.use(emailCampaignsRoutes);

// Fallback 404 for all unhandled /api/* routes so they always return JSON and never HTML
app.all("/api/*", (req, res) => {
  res.status(404).json({
    success: false,
    error: `API route not found: ${req.method} ${req.originalUrl}`,
  });
});

// Global API Error Handler: Guarantees any unhandled error in /api routes returns JSON, never HTML or raw internal traces
app.use("/api", (err: any, req: express.Request, res: express.Response, next: express.NextFunction) => {
  console.error(`[API Unhandled Error] ${req.method} ${req.originalUrl}:`, err);
  if (res.headersSent) {
    return next(err);
  }
  const statusCode = typeof err.status === "number" ? err.status : typeof err.statusCode === "number" ? err.statusCode : 500;
  const exposeMessage = !isProdEnv || statusCode < 500;
  return res.status(statusCode).json({
    success: false,
    error: exposeMessage ? (err?.message || "Internal server error processing API request.") : "Internal server error processing API request.",
    errorCode: err?.code || "INTERNAL_API_ERROR",
  });
});

// Search Engine Directives: robots.txt and sitemap.xml
app.get("/robots.txt", (req, res) => {
  const host = req.headers["x-forwarded-host"] || req.headers.host || "smartlinkng.com.ng";
  const protocol = req.headers["x-forwarded-proto"] || req.protocol || "https";
  const origin = host.includes("localhost") || host.includes("127.0.0.1") || host.includes("ais-")
    ? `${protocol}://${host}`
    : "https://smartlinkng.com.ng";

  res.setHeader("Content-Type", "text/plain; charset=utf-8");
  res.setHeader("Cache-Control", "public, max-age=3600");
  res.send(generateRobotsTxt(origin));
});

app.get(["/sitemap.xml", "/sitemap_index.xml"], (req, res) => {
  const host = req.headers["x-forwarded-host"] || req.headers.host || "smartlinkng.com.ng";
  const protocol = req.headers["x-forwarded-proto"] || req.protocol || "https";
  const origin = host.includes("localhost") || host.includes("127.0.0.1") || host.includes("ais-")
    ? `${protocol}://${host}`
    : "https://smartlinkng.com.ng";

  res.setHeader("Content-Type", "application/xml; charset=utf-8");
  res.setHeader("Cache-Control", "public, max-age=3600");
  res.send(generateSitemapXml(origin));
});

app.get("/llms.txt", (_req, res) => {
  const filePath = path.join(process.cwd(), "public", "llms.txt");
  if (fs.existsSync(filePath)) {
    res.setHeader("Content-Type", "text/markdown; charset=utf-8");
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Cache-Control", "public, max-age=86400");
    return res.sendFile(filePath);
  }
  res.status(404).send("llms.txt not found");
});

app.get("/llms-full.txt", (_req, res) => {
  const filePath = path.join(process.cwd(), "public", "llms-full.txt");
  if (fs.existsSync(filePath)) {
    res.setHeader("Content-Type", "text/markdown; charset=utf-8");
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Cache-Control", "public, max-age=86400");
    return res.sendFile(filePath);
  }
  res.status(404).send("llms-full.txt not found");
});

app.get(["/openapi.json", "/.well-known/openapi.json"], (_req, res) => {
  const filePath = path.join(process.cwd(), "public", "openapi.json");
  if (fs.existsSync(filePath)) {
    res.setHeader("Content-Type", "application/json; charset=utf-8");
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Cache-Control", "public, max-age=3600");
    return res.sendFile(filePath);
  }
  res.status(404).json({ error: "openapi.json not found" });
});

app.get(["/mcp.json", "/.well-known/mcp.json"], (_req, res) => {
  const filePaths = [
    path.join(process.cwd(), "public", ".well-known", "mcp.json"),
    path.join(process.cwd(), "public", "mcp.json"),
  ];
  for (const fp of filePaths) {
    if (fs.existsSync(fp)) {
      res.setHeader("Content-Type", "application/json; charset=utf-8");
      res.setHeader("Access-Control-Allow-Origin", "*");
      res.setHeader("Cache-Control", "public, max-age=86400");
      return res.sendFile(fp);
    }
  }
  res.status(404).json({ error: "mcp.json not found" });
});

app.get(["/security.txt", "/.well-known/security.txt"], (_req, res) => {
  const filePath = path.join(process.cwd(), "public", ".well-known", "security.txt");
  if (fs.existsSync(filePath)) {
    res.setHeader("Content-Type", "text/plain; charset=utf-8");
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Cache-Control", "public, max-age=86400");
    return res.sendFile(filePath);
  }
  res.status(404).send("security.txt not found");
});

app.get("/humans.txt", (_req, res) => {
  const filePath = path.join(process.cwd(), "public", "humans.txt");
  if (fs.existsSync(filePath)) {
    res.setHeader("Content-Type", "text/plain; charset=utf-8");
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Cache-Control", "public, max-age=86400");
    return res.sendFile(filePath);
  }
  res.status(404).send("humans.txt not found");
});

app.get(["/ai-catalog.json", "/.well-known/ai-catalog.json"], (_req, res) => {
  const filePaths = [
    path.join(process.cwd(), "public", ".well-known", "ai-catalog.json"),
    path.join(process.cwd(), "public", "ai-catalog.json"),
  ];
  for (const fp of filePaths) {
    if (fs.existsSync(fp)) {
      res.setHeader("Content-Type", "application/json; charset=utf-8");
      res.setHeader("Access-Control-Allow-Origin", "*");
      res.setHeader("Cache-Control", "public, max-age=86400");
      return res.sendFile(fp);
    }
  }
  res.status(404).json({ error: "ai-catalog.json not found" });
});

app.get(["/ard.json", "/.well-known/ard.json"], (_req, res) => {
  const filePaths = [
    path.join(process.cwd(), "public", ".well-known", "ard.json"),
    path.join(process.cwd(), "public", "ard.json"),
  ];
  for (const fp of filePaths) {
    if (fs.existsSync(fp)) {
      res.setHeader("Content-Type", "application/json; charset=utf-8");
      res.setHeader("Access-Control-Allow-Origin", "*");
      res.setHeader("Cache-Control", "public, max-age=86400");
      return res.sendFile(fp);
    }
  }
  res.status(404).json({ error: "ard.json not found" });
});

app.get("/.well-known/ai-plugin.json", (_req, res) => {
  const filePath = path.join(process.cwd(), "public", ".well-known", "ai-plugin.json");
  if (fs.existsSync(filePath)) {
    res.setHeader("Content-Type", "application/json; charset=utf-8");
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Cache-Control", "public, max-age=86400");
    return res.sendFile(filePath);
  }
  res.status(404).json({ error: "ai-plugin.json not found" });
});

app.get("/.well-known/agent.json", (_req, res) => {
  const filePath = path.join(process.cwd(), "public", ".well-known", "agent.json");
  if (fs.existsSync(filePath)) {
    res.setHeader("Content-Type", "application/json; charset=utf-8");
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Cache-Control", "public, max-age=86400");
    return res.sendFile(filePath);
  }
  res.status(404).json({ error: "agent.json not found" });
});

// =========================================================================
// VITE MIDDLEWARE & SERVER STARTUP
// =========================================================================
let serverInstance: any = null;

async function startServer() {
  const isProductionMode = process.env.NODE_ENV === "production";

  // Universal favicon and icon route handler with long-term 1-year immutable caching
  app.get([
    "/favicon.ico",
    "/favicon.svg",
    "/favicon.png",
    "/favicon.webp",
    "/favicon-16x16.png",
    "/favicon-32x32.png",
    "/favicon-48x48.png",
    "/favicon-96x96.png",
    "/apple-touch-icon.png",
    "/apple-touch-icon-precomposed.png",
    "/icon-192.png",
    "/icon-512.png",
    "/icon-maskable-192.png",
    "/icon-maskable-512.png"
  ], (req, res) => {
    const isWebp = req.path.endsWith(".webp");
    const isSvg = req.path.endsWith(".svg");
    const isIco = req.path.endsWith(".ico");
    const mime = isSvg ? "image/svg+xml" : isWebp ? "image/webp" : isIco ? "image/x-icon" : "image/png";
    
    const publicPath = path.join(process.cwd(), "public");
    const distPath = path.join(process.cwd(), "dist");

    const reqFile = path.basename(req.path);
    const favPublic = path.join(publicPath, reqFile);
    const favDist = path.join(distPath, reqFile);
    const favDefaultIco = path.join(publicPath, "favicon.ico");
    const favDefaultPng = path.join(publicPath, "favicon-48x48.png");

    res.setHeader("Content-Type", mime);
    res.setHeader("Cache-Control", "public, max-age=31536000, immutable");
    res.setHeader("CDN-Cache-Control", "public, max-age=31536000, immutable");
    res.setHeader("Cloudflare-CDN-Cache-Control", "public, max-age=31536000, immutable");

    if (fs.existsSync(favPublic)) return res.sendFile(favPublic);
    if (fs.existsSync(favDist)) return res.sendFile(favDist);
    if (isIco && fs.existsSync(favDefaultIco)) return res.sendFile(favDefaultIco);
    if (fs.existsSync(favDefaultPng)) return res.sendFile(favDefaultPng);
    return res.status(204).send();
  });

  // Universal logo route handler (works in both dev and production modes)
  app.get(["/logo.webp", "/assets/logo.webp", "/logo.png", "/assets/logo.png"], (req, res) => {
    const isWebp = req.path.endsWith(".webp");
    const ext = isWebp ? ".webp" : ".png";
    const mime = isWebp ? "image/webp" : "image/png";
    
    const publicPath = path.join(process.cwd(), "public");
    const distPath = path.join(process.cwd(), "dist");

    const primaryLogo = path.join(publicPath, `logo${ext}`);
    const altExt = isWebp ? ".png" : ".webp";
    const altLogo = path.join(publicPath, `logo${altExt}`);
    const distLogo = path.join(distPath, `logo${ext}`);
    const rootLogo = path.join(process.cwd(), `logo${ext}`);

    res.setHeader("Cache-Control", "public, max-age=31536000, immutable");
    res.setHeader("CDN-Cache-Control", "public, max-age=31536000, immutable");
    res.setHeader("Cloudflare-CDN-Cache-Control", "public, max-age=31536000, immutable");
    if (fs.existsSync(primaryLogo)) {
      res.setHeader("Content-Type", mime);
      return res.sendFile(primaryLogo);
    }
    if (fs.existsSync(altLogo)) {
      res.setHeader("Content-Type", isWebp ? "image/png" : "image/webp");
      return res.sendFile(altLogo);
    }
    if (fs.existsSync(distLogo)) {
      res.setHeader("Content-Type", mime);
      return res.sendFile(distLogo);
    }
    if (fs.existsSync(rootLogo)) {
      res.setHeader("Content-Type", mime);
      return res.sendFile(rootLogo);
    }
    return res.status(204).send();
  });

  // Universal Open Graph & Social Preview image route handler (works in both dev and production modes)
  app.get(["/og-image.png", "/assets/og-image.png", "/og-image.jpg", "/assets/og-image.jpg"], (req, res) => {
    const isJpg = req.path.endsWith(".jpg") || req.path.endsWith(".jpeg");
    const mime = isJpg ? "image/jpeg" : "image/png";
    const filename = isJpg ? "og-image.jpg" : "og-image.png";

    const publicPath = path.join(process.cwd(), "public");
    const distPath = path.join(process.cwd(), "dist");

    const primaryOg = path.join(publicPath, filename);
    const distOg = path.join(distPath, filename);
    const rootOg = path.join(process.cwd(), filename);
    const assetsOg = path.join(publicPath, "assets", filename);
    const fallbackPng = path.join(publicPath, "og-image.png");
    const fallbackLogo = path.join(publicPath, "logo.png");

    res.setHeader("Content-Type", mime);
    res.setHeader("Cache-Control", "public, max-age=86400, s-maxage=86400, stale-while-revalidate=604800");
    res.setHeader("CDN-Cache-Control", "public, max-age=86400");
    res.setHeader("Cloudflare-CDN-Cache-Control", "public, max-age=86400");
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Accept-Ranges", "bytes");

    if (fs.existsSync(primaryOg)) return res.sendFile(primaryOg);
    if (fs.existsSync(distOg)) return res.sendFile(distOg);
    if (fs.existsSync(rootOg)) return res.sendFile(rootOg);
    if (fs.existsSync(assetsOg)) return res.sendFile(assetsOg);
    if (fs.existsSync(fallbackPng)) {
      res.setHeader("Content-Type", "image/png");
      return res.sendFile(fallbackPng);
    }
    if (fs.existsSync(fallbackLogo)) {
      res.setHeader("Content-Type", "image/png");
      return res.sendFile(fallbackLogo);
    }
    return res.status(404).send("OG image not found");
  });

  if (!isProductionMode) {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: "spa",
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.join(process.cwd(), "dist");
    const publicPath = path.join(process.cwd(), "public");

    // Hashed Vite production assets - 1 Year Immutable Cache (Registered FIRST to avoid fallback interception)
    app.use("/assets", express.static(path.join(distPath, "assets"), {
      maxAge: "31536000s",
      immutable: true,
      setHeaders: (res, filePath) => {
        res.setHeader("Cache-Control", "public, max-age=31536000, immutable");
        res.setHeader("CDN-Cache-Control", "public, max-age=31536000, immutable");
        res.setHeader("Cloudflare-CDN-Cache-Control", "public, max-age=31536000, immutable");
      }
    }));

    // Dedicated fallback route for public/assets files (NIN slips, BVN cards, etc.) with path traversal guard
    app.get("/assets/:filename", (req, res, next) => {
      let decodedName = "";
      try {
        decodedName = decodeURIComponent(req.params.filename);
      } catch {
        return res.status(400).send("Invalid asset path.");
      }
      const filename = path.basename(decodedName);
      if (!filename || decodedName.includes("..") || decodedName.includes("/") || decodedName.includes("\\")) {
        return res.status(403).send("Invalid asset path.");
      }
      // Strictly skip any compiled Vite production asset extensions
      if (
        filename.endsWith(".js") ||
        filename.endsWith(".css") ||
        filename.endsWith(".mjs") ||
        filename.endsWith(".map") ||
        filename.endsWith(".woff2") ||
        filename.endsWith(".woff") ||
        filename.endsWith(".ttf")
      ) {
        return next();
      }

      const searchDirs = [
        path.resolve(publicPath, "assets"),
        path.resolve(process.cwd(), "public", "assets"),
        path.resolve(process.cwd(), "assets"),
      ];

      // 1. Exact match (strict directory containment)
      for (const dir of searchDirs) {
        const exactPath = path.resolve(dir, filename);
        if (exactPath.startsWith(dir + path.sep) && fs.existsSync(exactPath) && fs.statSync(exactPath).isFile()) {
          res.setHeader("Cache-Control", "no-cache, no-store, must-revalidate");
          return res.sendFile(exactPath);
        }
      }

      // 2. Case-insensitive match in searchDirs
      const lowerName = filename.toLowerCase();
      for (const dir of searchDirs) {
        if (fs.existsSync(dir)) {
          try {
            const files = fs.readdirSync(dir);
            const found = files.find(f => f.toLowerCase() === lowerName);
            if (found) {
              const fullPath = path.resolve(dir, found);
              if (fullPath.startsWith(dir + path.sep) && fs.statSync(fullPath).isFile()) {
                res.setHeader("Cache-Control", "no-cache, no-store, must-revalidate");
                return res.sendFile(fullPath);
              }
            }
          } catch {}
        }
      }

      next();
    });

    // Static public directory - 1 Year Cache for images, icons & assets with ETag support
    app.use(express.static(publicPath, {
      index: false,
      maxAge: "31536000s",
      immutable: true,
      setHeaders: (res, filePath) => {
        if (filePath.endsWith(".html") || filePath.endsWith("sw.js")) {
          res.setHeader("Cache-Control", "no-cache, no-store, must-revalidate");
        } else if (filePath.endsWith(".webp") || filePath.endsWith(".png") || filePath.endsWith(".ico") || filePath.endsWith(".svg") || filePath.endsWith(".jpg")) {
          res.setHeader("Cache-Control", "public, max-age=31536000, immutable");
          res.setHeader("CDN-Cache-Control", "public, max-age=31536000, immutable");
          res.setHeader("Cloudflare-CDN-Cache-Control", "public, max-age=31536000, immutable");
        }
      }
    }));

    app.use(express.static(distPath, {
      index: false,
      maxAge: "31536000s",
      immutable: true,
      setHeaders: (res, filePath) => {
        if (filePath.endsWith(".html") || filePath.endsWith("sw.js")) {
          res.setHeader("Cache-Control", "no-cache, no-store, must-revalidate");
        } else if (filePath.endsWith(".webp") || filePath.endsWith(".png") || filePath.endsWith(".ico") || filePath.endsWith(".svg") || filePath.endsWith(".jpg") || filePath.endsWith(".js") || filePath.endsWith(".css")) {
          res.setHeader("Cache-Control", "public, max-age=31536000, immutable");
          res.setHeader("CDN-Cache-Control", "public, max-age=31536000, immutable");
          res.setHeader("Cloudflare-CDN-Cache-Control", "public, max-age=31536000, immutable");
        }
      }
    }));

    // Dynamic Server-Side HTML Rendering with SEO, Open Graph & Twitter Card Meta Tags
    app.get("*", (req, res) => {
      if (/\.(pdf|png|jpg|jpeg|webp|svg|ico|woff2?|ttf|map)$/i.test(req.path)) {
        return res.status(404).send("Asset not found");
      }
      try {
        const indexPath = path.join(distPath, "index.html");
        if (fs.existsSync(indexPath)) {
          let rawHtml = fs.readFileSync(indexPath, "utf-8");
          // Eliminate render-blocking CSS penalty by transforming stylesheets into asynchronous preloads
          rawHtml = rawHtml.replace(
            /<link\s+([^>]*?\s+)?(?:rel=["']stylesheet["']\s+[^>]*?href=["']([^"']+\.css)["']|href=["']([^"']+\.css)["']\s+[^>]*?rel=["']stylesheet["'])[^>]*>/gi,
            (_match, _prefix, href1, href2) => {
              const href = href1 || href2;
              return `<link rel="preload" href="${href}" as="style" onload="this.onload=null;this.rel='stylesheet'"><noscript><link rel="stylesheet" href="${href}"></noscript>`;
            }
          );
          const seoMetadata = resolveSEOMetadata(req);
          if (seoMetadata.noIndex) {
            res.setHeader("X-Robots-Tag", "noindex, nofollow, noarchive");
          }
          const finalHtml = injectSEOTags(rawHtml, seoMetadata);
          res.setHeader("Content-Type", "text/html; charset=utf-8");
          res.setHeader("Cache-Control", "public, max-age=300");
          return res.send(finalHtml);
        }
        res.sendFile(indexPath);
      } catch (err) {
        res.sendFile(path.join(distPath, "index.html"));
      }
    });
  }

  serverInstance = app.listen(PORT, "0.0.0.0", () => {
    console.log(`[Server] SmartLink Core Server running on http://0.0.0.0:${PORT}`);
    startReconciliationWorker();
  });

  serverInstance.keepAliveTimeout = 65000;
  serverInstance.headersTimeout = 66000;

  return serverInstance;
}

// Render Free Tier Stability Guards: Prevent stray upstream network rejections from crashing the single Node worker
process.on("unhandledRejection", (reason) => {
  console.error("[Process Guard] Unhandled Promise Rejection:", reason);
});

process.on("uncaughtException", (err: any) => {
  console.error("[Process Guard] Uncaught Exception:", err?.stack || err);
  if (err?.code === "EADDRINUSE") {
    process.exit(1);
  }
});

startServer();

export default app;
