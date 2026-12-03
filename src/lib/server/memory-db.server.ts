import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import type { AssistantConversationSummary, AssistantNoteItem } from "@/lib/assistant-helpers";

export type MemoryMosque = {
  id: string;
  name: string;
  normalizedName: string;
  slug: string;
  logoUrl: string;
  createdById: string | null;
  createdAt: string;
  updatedAt: string;
};

export type MemoryStaffAccount = {
  id: string;
  mosqueId: string | null;
  name: string;
  username: string;
  email?: string | null;
  firebaseUid?: string | null;
  passwordHash: string;
  passwordSalt: string;
  role: string;
  isPrimaryAdmin: boolean;
  createdById: string | null;
  createdAt: string;
  updatedAt: string;
};

export type MemoryStudent = {
  id: string;
  mosqueId: string;
  fullName: string;
  normalizedName: string;
  createdById: string | null;
  createdAt: string;
  updatedAt: string;
};

export type MemoryAttendance = {
  id: string;
  mosqueId: string;
  studentId: string;
  studentName: string;
  attendedOn: string;
  recordedById: string;
  recordedByName: string;
  recordedByUsername: string;
  createdAt: string;
};

export type MemoryAppSetting = {
  id: string;
  mosqueId: string;
  key: string;
  value: string;
  updatedAt: string;
  updatedById: string | null;
};

export type MemoryMosqueDatabase = {
  mosqueId: string;
  students: Map<string, MemoryStudent>;
  attendance: Map<string, MemoryAttendance>;
  appSettings: Map<string, MemoryAppSetting>;
};

export type MemoryAssistantMessage = {
  id: string;
  conversationId: string;
  userId: string;
  role: string;
  textContent: string;
  partsJson: string;
  position: number;
  createdAt: string;
};

export type MemoryAssistantConversation = AssistantConversationSummary & {
  userId: string;
  mosqueId: string | null;
};

export type MemoryAssistantToolLog = {
  id: string;
  conversationId: string | null;
  userId: string;
  mosqueId: string | null;
  toolName: string;
  inputJson: string;
  status: string;
  durationMs: number;
  createdAt: string;
};

export type MemoryAssistantNote = AssistantNoteItem & {
  userId: string;
  mosqueId: string | null;
};

export type MemoryStore = {
  mosques: Map<string, MemoryMosque>;
  mosqueDatabases: Map<string, MemoryMosqueDatabase>;
  staffAccounts: Map<string, MemoryStaffAccount>;
  systemConfig: Map<string, string>;
  assistantChats: Map<string, { userId: string; messages: string; updatedAt: string }>;
  assistantConversations: Map<string, MemoryAssistantConversation>;
  assistantMessages: Map<string, MemoryAssistantMessage[]>;
  assistantToolLogs: MemoryAssistantToolLog[];
  assistantNotes: Map<string, MemoryAssistantNote>;
};

declare global {
  var _rijalMemoryStore: MemoryStore | undefined;
}

const DB_FILE_PATH = resolve(process.cwd(), ".data", "mosques-db.json");

function isDiskPersistenceEnabled(): boolean {
  if (process.env["VITEST"] || process.env["NODE_ENV"] === "test") return false;
  return true;
}

type SerializedMosqueDatabase = {
  mosqueId: string;
  students: Array<[string, MemoryStudent]>;
  attendance: Array<[string, MemoryAttendance]>;
  appSettings: Array<[string, MemoryAppSetting]>;
};

type SerializedStore = {
  version: number;
  mosques: Array<[string, MemoryMosque]>;
  mosqueDatabases: Array<[string, SerializedMosqueDatabase]>;
  staffAccounts: Array<[string, MemoryStaffAccount]>;
  systemConfig: Array<[string, string]>;
  assistantChats: Array<[string, { userId: string; messages: string; updatedAt: string }]>;
  assistantConversations: Array<[string, MemoryAssistantConversation]>;
  assistantMessages: Array<[string, MemoryAssistantMessage[]]>;
  assistantToolLogs: MemoryAssistantToolLog[];
  assistantNotes: Array<[string, MemoryAssistantNote]>;
};

function createEmptyStore(): MemoryStore {
  return {
    mosques: new Map(),
    mosqueDatabases: new Map(),
    staffAccounts: new Map(),
    systemConfig: new Map(),
    assistantChats: new Map(),
    assistantConversations: new Map(),
    assistantMessages: new Map(),
    assistantToolLogs: [],
    assistantNotes: new Map(),
  };
}

function loadStoreFromDisk(): MemoryStore | null {
  if (!isDiskPersistenceEnabled()) return null;
  try {
    if (!existsSync(DB_FILE_PATH)) return null;
    const raw = readFileSync(DB_FILE_PATH, "utf8");
    const parsed = JSON.parse(raw) as Partial<SerializedStore>;
    const store = createEmptyStore();
    if (Array.isArray(parsed.mosques)) {
      store.mosques = new Map(parsed.mosques);
    }
    if (Array.isArray(parsed.mosqueDatabases)) {
      for (const [mosqueId, bucket] of parsed.mosqueDatabases) {
        if (!bucket || typeof mosqueId !== "string") continue;
        store.mosqueDatabases.set(mosqueId, {
          mosqueId,
          students: new Map(Array.isArray(bucket.students) ? bucket.students : []),
          attendance: new Map(Array.isArray(bucket.attendance) ? bucket.attendance : []),
          appSettings: new Map(Array.isArray(bucket.appSettings) ? bucket.appSettings : []),
        });
      }
    }
    if (Array.isArray(parsed.staffAccounts)) {
      store.staffAccounts = new Map(
        parsed.staffAccounts.map(([id, acc]) => [id, { ...acc, mosqueId: acc.mosqueId ?? null }]),
      );
    }
    if (Array.isArray(parsed.systemConfig)) {
      store.systemConfig = new Map(parsed.systemConfig);
    }
    if (Array.isArray(parsed.assistantChats)) {
      store.assistantChats = new Map(parsed.assistantChats);
    }
    if (Array.isArray(parsed.assistantConversations)) {
      store.assistantConversations = new Map(
        parsed.assistantConversations.map(([id, c]) => [
          id,
          { ...c, mosqueId: c.mosqueId ?? null },
        ]),
      );
    }
    if (Array.isArray(parsed.assistantMessages)) {
      store.assistantMessages = new Map(parsed.assistantMessages);
    }
    if (Array.isArray(parsed.assistantToolLogs)) {
      store.assistantToolLogs = parsed.assistantToolLogs;
    }
    if (Array.isArray(parsed.assistantNotes)) {
      store.assistantNotes = new Map(
        parsed.assistantNotes.map(([id, n]) => [id, { ...n, mosqueId: n.mosqueId ?? null }]),
      );
    }
    return store;
  } catch (error) {
    console.warn("Could not load .data/mosques-db.json, initializing fresh store:", error);
    return null;
  }
}

export function persistMemoryStore(): void {
  if (!isDiskPersistenceEnabled() || !global._rijalMemoryStore) return;
  try {
    const store = global._rijalMemoryStore;
    const dir = dirname(DB_FILE_PATH);
    if (!existsSync(dir)) {
      mkdirSync(dir, { recursive: true });
    }
    const serialized: SerializedStore = {
      version: 2,
      mosques: Array.from(store.mosques.entries()),
      mosqueDatabases: Array.from(store.mosqueDatabases.entries()).map(([mosqueId, bucket]) => [
        mosqueId,
        {
          mosqueId,
          students: Array.from(bucket.students.entries()),
          attendance: Array.from(bucket.attendance.entries()),
          appSettings: Array.from(bucket.appSettings.entries()),
        },
      ]),
      staffAccounts: Array.from(store.staffAccounts.entries()),
      systemConfig: Array.from(store.systemConfig.entries()),
      assistantChats: Array.from(store.assistantChats.entries()),
      assistantConversations: Array.from(store.assistantConversations.entries()),
      assistantMessages: Array.from(store.assistantMessages.entries()),
      assistantToolLogs: store.assistantToolLogs,
      assistantNotes: Array.from(store.assistantNotes.entries()),
    };
    const tmpPath = `${DB_FILE_PATH}.tmp`;
    writeFileSync(tmpPath, JSON.stringify(serialized), "utf8");
    renameSync(tmpPath, DB_FILE_PATH);
  } catch (error) {
    console.warn("Failed to persist mosques database to disk:", error);
  }
}

export function getMemoryStore(): MemoryStore {
  if (!global._rijalMemoryStore) {
    global._rijalMemoryStore = loadStoreFromDisk() ?? createEmptyStore();
  }
  return global._rijalMemoryStore;
}

export function createMosqueDatabaseBucket(
  store: MemoryStore,
  mosqueId: string,
  actorId: string | null,
): MemoryMosqueDatabase {
  const existing = store.mosqueDatabases.get(mosqueId);
  if (existing) return existing;
  const nowIso = new Date().toISOString();
  const appSettings = new Map<string, MemoryAppSetting>([
    [
      "results_public",
      {
        id: `${mosqueId}:results_public`,
        mosqueId,
        key: "results_public",
        value: "false",
        updatedAt: nowIso,
        updatedById: actorId,
      },
    ],
    [
      "teacher_entry_enabled",
      {
        id: `${mosqueId}:teacher_entry_enabled`,
        mosqueId,
        key: "teacher_entry_enabled",
        value: "true",
        updatedAt: nowIso,
        updatedById: actorId,
      },
    ],
  ]);
  const bucket: MemoryMosqueDatabase = {
    mosqueId,
    students: new Map(),
    attendance: new Map(),
    appSettings,
  };
  store.mosqueDatabases.set(mosqueId, bucket);
  return bucket;
}

export function getMosqueDatabase(store: MemoryStore, mosqueId: string): MemoryMosqueDatabase {
  if (!store.mosques.has(mosqueId)) {
    throw new Error("المسجد غير موجود");
  }
  return createMosqueDatabaseBucket(store, mosqueId, null);
}

export function resetMemoryStoreForTesting(): void {
  global._rijalMemoryStore = createEmptyStore();
}
