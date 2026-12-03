import { randomBytes } from "node:crypto";
import { eq } from "drizzle-orm";
import { db, isDatabaseConfigured, type AppDatabase } from "../../db/index.ts";
import { appSettings, systemConfig } from "../../db/schema.ts";
import {
  createMosqueDatabaseBucket,
  getMemoryStore,
  persistMemoryStore,
} from "./memory-db.server.ts";

let cachedSessionSecret: string | null = null;
let seededPromise: Promise<void> | null = null;

export function getDb(): AppDatabase {
  return db;
}

export function getInMemoryFallbackSecret(): string {
  if (!cachedSessionSecret) {
    cachedSessionSecret = randomBytes(32).toString("hex");
  }
  return cachedSessionSecret;
}

export async function getOrCreateSessionSecret(): Promise<string> {
  const envSecret = process.env["SESSION_SECRET"]?.trim();
  if (envSecret && envSecret.length >= 16) {
    return envSecret;
  }
  if (cachedSessionSecret && cachedSessionSecret.length >= 32) {
    return cachedSessionSecret;
  }

  if (!isDatabaseConfigured()) {
    const mem = getMemoryStore();
    const existing = mem.systemConfig.get("session_secret");
    if (existing && existing.length >= 32) {
      cachedSessionSecret = existing;
      return existing;
    }
    const generated = randomBytes(32).toString("hex");
    mem.systemConfig.set("session_secret", generated);
    persistMemoryStore();
    cachedSessionSecret = generated;
    return generated;
  }

  try {
    const existing = await db
      .select({ value: systemConfig.value })
      .from(systemConfig)
      .where(eq(systemConfig.key, "session_secret"))
      .limit(1);

    const stored = existing[0]?.value;
    if (stored && stored.length >= 32) {
      cachedSessionSecret = stored;
      return stored;
    }

    const generated = randomBytes(32).toString("hex");
    await db
      .insert(systemConfig)
      .values({ key: "session_secret", value: generated })
      .onConflictDoNothing({ target: systemConfig.key });

    const confirmed = await db
      .select({ value: systemConfig.value })
      .from(systemConfig)
      .where(eq(systemConfig.key, "session_secret"))
      .limit(1);

    const finalSecret = confirmed[0]?.value || generated;
    cachedSessionSecret = finalSecret;
    return finalSecret;
  } catch (error) {
    console.error("Failed to load session secret from PostgreSQL:", error);
    throw new Error("تعذّر التحقق من إعدادات الجلسة في قاعدة البيانات", { cause: error });
  }
}

export async function ensureMosqueDefaultSettings(
  mosqueId: string,
  actorId: string | null = null,
): Promise<void> {
  if (!isDatabaseConfigured()) {
    const mem = getMemoryStore();
    createMosqueDatabaseBucket(mem, mosqueId, actorId);
    return;
  }
  const nowIso = new Date().toISOString();
  await db
    .insert(appSettings)
    .values([
      {
        id: `${mosqueId}:results_public`,
        mosqueId,
        key: "results_public",
        value: "false",
        updatedAt: nowIso,
        updatedById: actorId,
      },
      {
        id: `${mosqueId}:teacher_entry_enabled`,
        mosqueId,
        key: "teacher_entry_enabled",
        value: "true",
        updatedAt: nowIso,
        updatedById: actorId,
      },
    ])
    .onConflictDoNothing({ target: appSettings.id });
}

export async function ensureInitialDataSeeded(): Promise<void> {
  if (seededPromise) {
    return seededPromise;
  }
  seededPromise = Promise.resolve();
  return seededPromise;
}

export function resetSeedCacheForTesting(): void {
  seededPromise = null;
}
