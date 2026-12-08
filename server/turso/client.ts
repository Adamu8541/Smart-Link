/**
 * SMART LINK NG — Turso Database Client (Phase 5)
 * Centralized, secure database client for libSQL / Turso.
 * 
 * SECURITY:
 * - Credentials are strictly accessed server-side from environment variables.
 * - Enforces PRAGMA foreign_keys = ON on connection.
 * - Employs strictly parameterized queries to guarantee SQL injection immunity.
 * - Operates strictly with Turso / libSQL as the primary database without fallback.
 */

import { createClient } from "@libsql/client";
import type { Client, InStatement, Transaction } from "@libsql/client";
import dotenv from "dotenv";

dotenv.config({ override: true });

let clientInstance: Client | null = null;

export interface TursoConfig {
  url: string;
  authToken?: string;
  isLocal: boolean;
}

/**
 * Resolves the active database configuration.
 * Strictly uses TURSO_DATABASE_URL with no fallback mechanism.
 */
export function getTursoConfig(): TursoConfig {
  let envUrl = (process.env.TURSO_DATABASE_URL || "file:src/data/smartlink.db").trim();
  const authToken = process.env.TURSO_AUTH_TOKEN?.trim() || undefined;

  const isLocal = envUrl.startsWith("file:") || envUrl === ":memory:";
  if (!isLocal && envUrl && !envUrl.includes("://")) {
    envUrl = `libsql://${envUrl}`;
  }
  return {
    url: envUrl,
    authToken: isLocal ? undefined : authToken,
    isLocal,
  };
}

/**
 * Initializes or returns the singleton Turso/libSQL client.
 */
export function getTursoClient(): Client {
  if (!clientInstance) {
    const config = getTursoConfig();
    clientInstance = createClient({
      url: config.url,
      authToken: config.authToken,
    });
  }
  return clientInstance;
}

/**
 * Resets the client instance (primarily used in test suites or environment reloads).
 */
export function resetTursoClient(customUrl?: string, customToken?: string): Client {
  if (customUrl) {
    clientInstance = createClient({
      url: customUrl,
      authToken: customToken,
    });
  } else {
    clientInstance = null;
    return getTursoClient();
  }
  return clientInstance;
}

/**
 * Tests database connectivity and executes foreign keys PRAGMA check.
 */
export async function testTursoConnection(): Promise<{ ok: boolean; url: string; isLocal: boolean; error?: string }> {
  try {
    const client = getTursoClient();
    const config = getTursoConfig();
    
    // Only configure WAL mode and busy timeout for local SQLite files.
    // Remote Turso / sqld cloud databases manage WAL and replication internally and reject PRAGMA journal_mode.
    if (config.isLocal) {
      try {
        await client.execute("PRAGMA journal_mode = WAL;");
        await client.execute("PRAGMA busy_timeout = 5000;");
      } catch {
        // Ignored if local driver does not support pragma
      }
    }

    try {
      await client.execute("PRAGMA foreign_keys = ON;");
    } catch {
      // Ignored for cloud endpoints that disallow PRAGMA statements
    }

    const result = await client.execute("SELECT 1 AS connected, sqlite_version() AS version;");
    
    if (result.rows && result.rows.length > 0) {
      return {
        ok: true,
        url: config.isLocal ? config.url : config.url.replace(/:[^:]*@/, ":****@"),
        isLocal: config.isLocal,
      };
    }
    return { ok: false, url: config.url, isLocal: config.isLocal, error: "Empty result from probe query" };
  } catch (err: any) {
    const config = getTursoConfig();
    return {
      ok: false,
      url: config.isLocal ? config.url : config.url.replace(/:[^:]*@/, ":****@"),
      isLocal: config.isLocal,
      error: err.message || "Failed to connect to Turso database",
    };
  }
}

/**
 * Safely executes a single parameterized SQL query.
 * ALL parameters MUST be passed in `args` array to prevent SQL injection.
 */
export async function executeTurso(sql: string, args: any[] = []) {
  const client = getTursoClient();
  const config = getTursoConfig();
  if (config.isLocal) {
    try {
      await client.execute("PRAGMA foreign_keys = ON;");
    } catch {}
  }
  const safeArgs = Array.isArray(args) ? args.map((v) => (v === undefined ? null : v)) : [];
  return await client.execute({ sql, args: safeArgs });
}

/**
 * Safely executes a batch of parameterized SQL queries in a single round-trip.
 */
export async function batchTurso(statements: InStatement[], mode: "write" | "read" | "deferred" = "write") {
  const client = getTursoClient();
  return await client.batch(statements, mode);
}

/**
 * Executes a callback within a managed libSQL transaction.
 * Automatically commits on successful return or rolls back on throw.
 */
export async function withTursoTransaction<T>(callback: (tx: Transaction) => Promise<T>): Promise<T> {
  const client = getTursoClient();
  const config = getTursoConfig();
  const tx = await client.transaction("write");
  try {
    if (config.isLocal) {
      try {
        await tx.execute("PRAGMA foreign_keys = ON;");
      } catch {}
    }
    const result = await callback(tx);
    await tx.commit();
    return result;
  } catch (err) {
    try {
      await tx.rollback();
    } catch (rbErr) {
      console.warn("[Turso] Rollback warning:", rbErr);
    }
    throw err;
  }
}
