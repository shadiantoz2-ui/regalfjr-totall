import type { UIMessage } from "ai";
import firebaseConfig from "../../../firebase-applet-config.json";
import {
  deriveConversationTitle,
  deriveLastMessagePreview,
  extractMessageText,
  normalizeStoredMessageRows,
  validateAssistantNoteInput,
  type AssistantConversationSummary,
  type AssistantDbStats,
  type AssistantNoteItem,
} from "../assistant-helpers";
import { emailToLogin } from "../login";
import type { StaffSessionUser } from "../types";
import {
  assistantChatDocId,
  normalizeEmail,
  resolveStaffProfileForAccount,
  STAFF_LIMITS,
} from "./domain";

export type VerifiedTokenUser = {
  uid: string;
  email: string;
  emailVerified: boolean;
  idToken: string;
};

type FirestoreValue =
  | { stringValue: string }
  | { integerValue: string }
  | { doubleValue: number }
  | { booleanValue: boolean }
  | { timestampValue: string }
  | { nullValue: null }
  | { arrayValue: { values?: FirestoreValue[] } }
  | { mapValue: { fields?: Record<string, FirestoreValue> } };

type FirestoreDoc = {
  name?: string;
  fields?: Record<string, FirestoreValue>;
};

export interface StoredAssistantMessageRow {
  id: string;
  role: string;
  textContent: string;
  partsJson: string;
}

export interface StoredAssistantConversation extends AssistantConversationSummary {
  messages: StoredAssistantMessageRow[];
}

export interface AssistantChatDocState {
  conversations: StoredAssistantConversation[];
  notes: AssistantNoteItem[];
  toolRuns: number;
}

const MAX_STORED_CONVERSATIONS = 25;
const MAX_MESSAGES_PER_CONVERSATION = 60;
const MAX_STORED_NOTES = 80;

export function extractBearerToken(request: Request): string | null {
  const auth = request.headers.get("authorization") ?? "";
  const token = auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";
  return token.split(".").length === 3 ? token : null;
}

export function verifySameOriginMutation(request: Request): boolean {
  if (extractBearerToken(request)) {
    return true;
  }
  if (request.headers.get("x-requested-with") === "rijal-client") {
    return true;
  }
  const origin = request.headers.get("origin");
  const expectedHost =
    request.headers.get("x-forwarded-host")?.split(",")[0]?.trim().toLowerCase() ||
    request.headers.get("host")?.trim().toLowerCase() ||
    (() => {
      try {
        return new URL(request.url).host.toLowerCase();
      } catch {
        return "";
      }
    })();

  if (origin) {
    try {
      const originHost = new URL(origin).host.toLowerCase();
      return Boolean(expectedHost) && originHost === expectedHost;
    } catch {
      return false;
    }
  }

  return false;
}

/** Verifies a Firebase ID token using Firebase Auth Identity Toolkit (no IAM required). */
export async function verifyFirebaseIdToken(idToken: string): Promise<VerifiedTokenUser | null> {
  try {
    const res = await fetch(
      `https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=${encodeURIComponent(firebaseConfig.apiKey)}`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ idToken }),
      },
    );
    if (!res.ok) return null;
    const data = (await res.json()) as {
      users?: Array<{
        localId?: string;
        email?: string;
        emailVerified?: boolean;
        disabled?: boolean;
      }>;
    };
    const u = data.users?.[0];
    if (!u?.localId || !u.email || u.disabled === true) return null;
    return {
      uid: u.localId,
      email: normalizeEmail(u.email),
      emailVerified: Boolean(u.emailVerified),
      idToken,
    };
  } catch {
    return null;
  }
}

function firestoreDocBaseUrl(): string {
  const dbId = encodeURIComponent(firebaseConfig.firestoreDatabaseId || "(default)");
  return `https://firestore.googleapis.com/v1/projects/${encodeURIComponent(firebaseConfig.projectId)}/databases/${dbId}/documents`;
}

function decodeFirestoreValue(val: FirestoreValue | undefined): unknown {
  if (!val) return undefined;
  if ("stringValue" in val) return val.stringValue;
  if ("booleanValue" in val) return val.booleanValue;
  if ("integerValue" in val) return Number(val.integerValue);
  if ("doubleValue" in val) return val.doubleValue;
  if ("timestampValue" in val) return val.timestampValue;
  if ("nullValue" in val) return null;
  if ("arrayValue" in val) return (val.arrayValue.values ?? []).map((v) => decodeFirestoreValue(v));
  if ("mapValue" in val) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(val.mapValue.fields ?? {})) {
      out[k] = decodeFirestoreValue(v);
    }
    return out;
  }
  return undefined;
}

function decodeFirestoreDoc(doc: FirestoreDoc): Record<string, unknown> & { id: string } {
  const nameParts = (doc.name ?? "").split("/");
  const id = nameParts[nameParts.length - 1] ?? "";
  const out: Record<string, unknown> & { id: string } = { id };
  for (const [k, v] of Object.entries(doc.fields ?? {})) {
    out[k] = decodeFirestoreValue(v);
  }
  return out;
}

function encodeFirestoreValue(val: unknown): FirestoreValue {
  if (val === null || val === undefined) return { nullValue: null };
  if (typeof val === "string") return { stringValue: val };
  if (typeof val === "boolean") return { booleanValue: val };
  if (typeof val === "number") {
    return Number.isInteger(val) ? { integerValue: String(val) } : { doubleValue: val };
  }
  if (val instanceof Date) return { timestampValue: val.toISOString() };
  if (Array.isArray(val)) {
    return {
      arrayValue: {
        values: val.map((v) =>
          Array.isArray(v)
            ? { mapValue: { fields: { items: encodeFirestoreValue(v) } } }
            : encodeFirestoreValue(v),
        ),
      },
    };
  }
  if (typeof val === "object") {
    const fields: Record<string, FirestoreValue> = {};
    for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
      if (v !== undefined) fields[k] = encodeFirestoreValue(v);
    }
    return { mapValue: { fields } };
  }
  return { stringValue: String(val) };
}

export async function getFirestoreDocRest(
  idToken: string,
  path: string,
): Promise<(Record<string, unknown> & { id: string }) | null> {
  const res = await fetch(`${firestoreDocBaseUrl()}/${path}`, {
    headers: { Authorization: `Bearer ${idToken}` },
  });
  if (res.status === 404) return null;
  if (!res.ok) {
    const detail = await res.text().catch(() => "");
    console.error(`Firestore REST GET ${path} failed (${res.status}):`, detail);
    throw new Error(`Firestore REST GET ${path} failed: ${res.status}`);
  }
  const doc = (await res.json()) as FirestoreDoc;
  return decodeFirestoreDoc(doc);
}

export function buildRunQueryEndpoint(collectionPath: string): {
  url: string;
  collectionId: string;
} {
  const segments = collectionPath.split("/").filter(Boolean);
  const collectionIdRaw = segments.pop() ?? "";
  let collectionId = collectionIdRaw;
  try {
    collectionId = decodeURIComponent(collectionIdRaw);
  } catch {
    collectionId = collectionIdRaw;
  }
  const encodedParents = segments.map((segment) => {
    try {
      return encodeURIComponent(decodeURIComponent(segment));
    } catch {
      return encodeURIComponent(segment);
    }
  });
  const base = firestoreDocBaseUrl();
  const url =
    encodedParents.length > 0 ? `${base}/${encodedParents.join("/")}:runQuery` : `${base}:runQuery`;
  return { url, collectionId };
}

export async function listFirestoreCollectionRest(
  idToken: string,
  collectionPath: string,
  whereFilter?: Record<string, unknown>,
): Promise<(Record<string, unknown> & { id: string })[]> {
  const { url, collectionId } = buildRunQueryEndpoint(collectionPath);
  if (!collectionId) return [];

  const pageSize = 1000;
  const all: (Record<string, unknown> & { id: string })[] = [];
  let lastDocName: string | null = null;

  for (;;) {
    const structuredQuery: Record<string, unknown> = {
      from: [{ collectionId }],
      limit: pageSize,
    };
    if (whereFilter) {
      structuredQuery["where"] = whereFilter;
    } else {
      structuredQuery["orderBy"] = [{ field: { fieldPath: "__name__" }, direction: "ASCENDING" }];
    }
    if (lastDocName && !whereFilter) {
      structuredQuery["startAt"] = {
        values: [{ referenceValue: lastDocName }],
        before: false,
      };
    }

    const res = await fetch(url, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${idToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ structuredQuery }),
    });
    if (!res.ok) {
      const detail = await res.text().catch(() => "");
      console.error(`Firestore REST LIST ${collectionPath} failed (${res.status}):`, detail);
      throw new Error(`Firestore REST LIST ${collectionPath} failed: ${res.status}`);
    }

    const rows = (await res.json()) as Array<{ document?: FirestoreDoc }>;
    const docs = Array.isArray(rows)
      ? rows.map((row) => row.document).filter((d): d is FirestoreDoc => Boolean(d))
      : [];
    for (const d of docs) {
      all.push(decodeFirestoreDoc(d));
    }
    if (whereFilter || docs.length < pageSize) break;
    const lastDoc = docs[docs.length - 1];
    if (!lastDoc?.name || lastDoc.name === lastDocName) break;
    lastDocName = lastDoc.name;
  }

  return all;
}

export async function resolveSessionRest(request: Request): Promise<{
  user: VerifiedTokenUser;
  session: StaffSessionUser;
} | null> {
  const token = extractBearerToken(request);
  if (!token) return null;
  const user = await verifyFirebaseIdToken(token);
  if (!user) return null;

  try {
    const profile = await getFirestoreDocRest(
      token,
      `staff_profiles/${encodeURIComponent(user.uid)}`,
    );
    const parsed = resolveStaffProfileForAccount(user.uid, user.email, profile);
    if (!parsed) return null;

    let mosqueName: string | null = null;
    let mosqueLogoUrl: string | null = null;
    if (parsed.mosqueId) {
      const mosqueDoc = await getFirestoreDocRest(
        token,
        `mosques/${encodeURIComponent(parsed.mosqueId)}`,
      ).catch(() => null);
      if (mosqueDoc) {
        mosqueName = typeof mosqueDoc["name"] === "string" ? mosqueDoc["name"] : null;
        mosqueLogoUrl = typeof mosqueDoc["logoUrl"] === "string" ? mosqueDoc["logoUrl"] : null;
      }
    }

    return {
      user,
      session: {
        id: user.uid,
        name: parsed.name,
        username: parsed.username,
        email: user.email,
        firebaseLinked: true,
        role: parsed.role,
        isPrimaryAdmin: parsed.isPrimaryAdmin,
        mosqueId: parsed.mosqueId,
        mosqueName,
        mosqueLogoUrl,
      },
    };
  } catch {
    return null;
  }
}

export async function resolveScopedMosqueRest(
  request: Request,
  resolved: { user: VerifiedTokenUser; session: StaffSessionUser },
  explicitBodyMosqueId?: string | null,
): Promise<
  { ok: true; mosqueId: string; mosqueName: string } | { ok: false; status: number; error: string }
> {
  const url = new URL(request.url);
  const queryMosqueId = url.searchParams.get("mosqueId")?.trim() || null;
  const headerMosqueId = request.headers.get("x-mosque-id")?.trim() || null;
  const bodyMosqueId = explicitBodyMosqueId?.trim() || null;
  const requestedMosqueId = bodyMosqueId ?? queryMosqueId ?? headerMosqueId;

  const { session, user } = resolved;

  if (!session.isPrimaryAdmin) {
    if (!session.mosqueId) {
      return { ok: false, status: 403, error: "هذا الحساب غير مرتبط بمسجد" };
    }
    if (requestedMosqueId && requestedMosqueId !== session.mosqueId) {
      return { ok: false, status: 403, error: "لا تملك صلاحية الوصول إلى بيانات مسجد آخر" };
    }
    if (!STAFF_LIMITS.ID_PATTERN.test(session.mosqueId)) {
      return { ok: false, status: 404, error: "المسجد المرتبط بهذا الحساب غير موجود" };
    }
    const mosqueDoc = await getFirestoreDocRest(
      user.idToken,
      `mosques/${encodeURIComponent(session.mosqueId)}`,
    );
    if (!mosqueDoc) {
      return { ok: false, status: 404, error: "المسجد المرتبط بهذا الحساب غير موجود" };
    }
    return {
      ok: true,
      mosqueId: session.mosqueId,
      mosqueName: String(mosqueDoc["name"] ?? "المسجد"),
    };
  }

  if (!requestedMosqueId) {
    return { ok: false, status: 400, error: "اختر المسجد أولاً" };
  }
  if (!STAFF_LIMITS.ID_PATTERN.test(requestedMosqueId)) {
    return { ok: false, status: 404, error: "المسجد غير موجود" };
  }
  const mosqueDoc = await getFirestoreDocRest(
    user.idToken,
    `mosques/${encodeURIComponent(requestedMosqueId)}`,
  );
  if (!mosqueDoc) {
    return { ok: false, status: 404, error: "المسجد غير موجود" };
  }
  return {
    ok: true,
    mosqueId: requestedMosqueId,
    mosqueName: String(mosqueDoc["name"] ?? "المسجد"),
  };
}

export async function listMosqueStudentsRest(
  idToken: string,
  mosqueId: string,
): Promise<Array<{ id: string; full_name: string; created_at: string }>> {
  const docs = await listFirestoreCollectionRest(
    idToken,
    `mosques/${encodeURIComponent(mosqueId)}/students`,
  );
  return docs
    .map((d) => ({
      id: d.id,
      full_name: String(d["full_name"] ?? ""),
      created_at: String(d["createdAt"] ?? new Date().toISOString()),
    }))
    .sort((a, b) => a.full_name.localeCompare(b.full_name, "ar"));
}

export interface RestAttendanceDoc {
  id: string;
  student_id: string;
  attended_on: string;
  created_at: string;
  recorded_by_uid: string;
  recorded_by_name: string;
  recorded_by_email: string;
}

export async function listMosqueAttendanceRest(
  idToken: string,
  mosqueId: string,
): Promise<RestAttendanceDoc[]> {
  const docs = await listFirestoreCollectionRest(
    idToken,
    `mosques/${encodeURIComponent(mosqueId)}/attendance`,
  );
  return docs.map((d) => ({
    id: d.id,
    student_id: String(d["student_id"] ?? ""),
    attended_on: String(d["attended_on"] ?? ""),
    created_at: String(d["createdAt"] ?? new Date().toISOString()),
    recorded_by_uid: String(d["recorded_by_uid"] ?? ""),
    recorded_by_name: String(d["recorded_by_name"] ?? ""),
    recorded_by_email: normalizeEmail(String(d["recorded_by_email"] ?? "")),
  }));
}

export interface RestStaffAccountDoc {
  id: string;
  uid: string;
  name: string;
  username: string;
  email: string;
  role: "admin" | "teacher";
  isPrimaryAdmin: boolean;
}

function mapRestStaffAccountDoc(d: Record<string, unknown> & { id: string }): RestStaffAccountDoc {
  const email = normalizeEmail(String(d["email"] ?? ""));
  const rawUsername = String(d["username"] ?? "").trim();
  const username = rawUsername || (email ? emailToLogin(email) : "");
  const role: "admin" | "teacher" = d["role"] === "admin" ? "admin" : "teacher";
  const isPrimaryAdmin = role === "admin" && d["isPrimaryAdmin"] === true;
  return {
    id: d.id,
    uid: String(d["uid"] ?? ""),
    name: String(d["name"] ?? "").trim() || username || "موظف",
    username,
    email,
    role,
    isPrimaryAdmin,
  };
}

export async function listMosqueStaffAccountsRest(
  idToken: string,
  mosqueId: string,
  includePrimaryAdmins = false,
): Promise<RestStaffAccountDoc[]> {
  const mosquePromise = listFirestoreCollectionRest(idToken, "staff_accounts", {
    fieldFilter: {
      field: { fieldPath: "mosqueId" },
      op: "EQUAL",
      value: { stringValue: mosqueId },
    },
  });
  const primaryPromise = includePrimaryAdmins
    ? listFirestoreCollectionRest(idToken, "staff_accounts", {
        fieldFilter: {
          field: { fieldPath: "isPrimaryAdmin" },
          op: "EQUAL",
          value: { booleanValue: true },
        },
      }).catch(() => [])
    : Promise.resolve([]);

  const [mosqueDocs, primaryDocs] = await Promise.all([mosquePromise, primaryPromise]);
  const byId = new Map<string, RestStaffAccountDoc>();
  for (const doc of [...primaryDocs, ...mosqueDocs]) {
    byId.set(doc.id, mapRestStaffAccountDoc(doc));
  }
  return Array.from(byId.values());
}

// --- Assistant Chats & Notes (/assistant_chats/{userId}_{mosqueId}) ---

function parseAssistantChatDoc(
  raw: (Record<string, unknown> & { id: string }) | null,
): AssistantChatDocState {
  if (!raw) {
    return { conversations: [], notes: [], toolRuns: 0 };
  }
  const rawConvs = Array.isArray(raw["conversations"]) ? raw["conversations"] : [];
  const conversations: StoredAssistantConversation[] = rawConvs
    .filter((c): c is Record<string, unknown> => typeof c === "object" && c !== null)
    .map((c) => {
      const rawMsgs = Array.isArray(c["messages"]) ? c["messages"] : [];
      const messages: StoredAssistantMessageRow[] = rawMsgs
        .filter((m): m is Record<string, unknown> => typeof m === "object" && m !== null)
        .map((m) => ({
          id: String(m["id"] ?? ""),
          role: String(m["role"] ?? "user"),
          textContent: String(m["textContent"] ?? ""),
          partsJson: String(m["partsJson"] ?? "[]"),
        }));
      return {
        id: String(c["id"] ?? ""),
        title: String(c["title"] ?? "محادثة جديدة"),
        messageCount: Number(c["messageCount"] ?? messages.length),
        lastMessagePreview: String(c["lastMessagePreview"] ?? ""),
        createdAt: String(c["createdAt"] ?? new Date().toISOString()),
        updatedAt: String(c["updatedAt"] ?? new Date().toISOString()),
        messages,
      };
    })
    .filter((c) => Boolean(c.id))
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));

  const rawNotes = Array.isArray(raw["notes"]) ? raw["notes"] : [];
  const notes: AssistantNoteItem[] = rawNotes
    .filter((n): n is Record<string, unknown> => typeof n === "object" && n !== null)
    .map((n) => ({
      id: String(n["id"] ?? ""),
      title: String(n["title"] ?? ""),
      content: String(n["content"] ?? ""),
      createdAt: String(n["createdAt"] ?? new Date().toISOString()),
      updatedAt: String(n["updatedAt"] ?? new Date().toISOString()),
    }))
    .filter((n) => Boolean(n.id && n.title))
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));

  const toolRuns =
    typeof raw["tool_runs"] === "number" && Number.isFinite(raw["tool_runs"])
      ? Math.max(0, Math.trunc(raw["tool_runs"]))
      : 0;

  return { conversations, notes, toolRuns };
}

export async function getAssistantChatStateRest(
  idToken: string,
  userId: string,
  mosqueId: string,
): Promise<AssistantChatDocState> {
  const chatKey = assistantChatDocId(userId, mosqueId);
  const raw = await getFirestoreDocRest(idToken, `assistant_chats/${encodeURIComponent(chatKey)}`);
  return parseAssistantChatDoc(raw);
}

async function saveAssistantChatStateRest(
  idToken: string,
  userId: string,
  mosqueId: string,
  state: AssistantChatDocState,
): Promise<void> {
  const chatKey = assistantChatDocId(userId, mosqueId);
  const dbRoot = `projects/${firebaseConfig.projectId}/databases/${firebaseConfig.firestoreDatabaseId || "(default)"}`;
  const docName = `${dbRoot}/documents/assistant_chats/${chatKey}`;

  const trimmedConvs = state.conversations.slice(0, MAX_STORED_CONVERSATIONS).map((c) => ({
    id: c.id,
    title: c.title,
    messageCount: c.messageCount,
    lastMessagePreview: c.lastMessagePreview,
    createdAt: c.createdAt,
    updatedAt: c.updatedAt,
    messages: c.messages.slice(-MAX_MESSAGES_PER_CONVERSATION),
  }));
  const trimmedNotes = state.notes.slice(0, MAX_STORED_NOTES);

  const res = await fetch(`https://firestore.googleapis.com/v1/${dbRoot}/documents:commit`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${idToken}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({
      writes: [
        {
          update: {
            name: docName,
            fields: {
              user_id: { stringValue: userId },
              mosque_id: { stringValue: mosqueId },
              conversations: encodeFirestoreValue(trimmedConvs),
              notes: encodeFirestoreValue(trimmedNotes),
              tool_runs: encodeFirestoreValue(Math.max(0, Math.trunc(state.toolRuns))),
            },
          },
          updateTransforms: [
            {
              fieldPath: "updatedAt",
              setToServerValue: "REQUEST_TIME",
            },
          ],
        },
      ],
    }),
  });
  if (!res.ok) {
    const detail = await res.text().catch(() => "");
    console.error(`Firestore REST commit assistant_chats failed (${res.status}):`, detail);
    throw new Error(`Firestore REST commit assistant_chats failed: ${res.status}`);
  }
}

export function computeAssistantStats(state: AssistantChatDocState): AssistantDbStats {
  const messages = state.conversations.reduce(
    (sum, conv) => sum + (conv.messages.length || conv.messageCount),
    0,
  );
  return {
    conversations: state.conversations.length,
    messages,
    notes: state.notes.length,
    toolRuns: state.toolRuns,
  };
}

export function extractAssistantConversationMessages(
  state: AssistantChatDocState,
  requestedConversationId?: string | null,
): {
  conversations: AssistantConversationSummary[];
  activeConversationId: string | null;
  messages: UIMessage[];
} {
  const summaries: AssistantConversationSummary[] = state.conversations.map(
    ({ messages: _m, ...summary }) => summary,
  );
  if (state.conversations.length === 0) {
    return { conversations: [], activeConversationId: null, messages: [] };
  }
  const active =
    (requestedConversationId &&
      state.conversations.find((c) => c.id === requestedConversationId)) ||
    state.conversations[0]!;
  return {
    conversations: summaries,
    activeConversationId: active.id,
    messages: normalizeStoredMessageRows(active.messages),
  };
}

export async function createAssistantConversationRest(
  idToken: string,
  userId: string,
  mosqueId: string,
  title?: string,
): Promise<{ conversation: AssistantConversationSummary; stats: AssistantDbStats }> {
  const state = await getAssistantChatStateRest(idToken, userId, mosqueId);
  const nowIso = new Date().toISOString();
  const id = `conv_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  const cleanTitle = (title ?? "").replace(/\s+/g, " ").trim().slice(0, 60) || "محادثة جديدة";
  const created: StoredAssistantConversation = {
    id,
    title: cleanTitle,
    messageCount: 0,
    lastMessagePreview: "",
    createdAt: nowIso,
    updatedAt: nowIso,
    messages: [],
  };
  const nextState: AssistantChatDocState = {
    ...state,
    conversations: [created, ...state.conversations].slice(0, MAX_STORED_CONVERSATIONS),
  };
  await saveAssistantChatStateRest(idToken, userId, mosqueId, nextState);
  const { messages: _m, ...summary } = created;
  return { conversation: summary, stats: computeAssistantStats(nextState) };
}

export async function saveAssistantConversationMessagesRest(
  idToken: string,
  userId: string,
  mosqueId: string,
  conversationId: string | null,
  messages: readonly UIMessage[],
): Promise<void> {
  const state = await getAssistantChatStateRest(idToken, userId, mosqueId);
  const nowIso = new Date().toISOString();
  const targetId =
    conversationId && conversationId.trim()
      ? conversationId.trim()
      : `conv_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;

  const existing = state.conversations.find((c) => c.id === targetId);
  const derivedTitle = deriveConversationTitle(messages);
  const title =
    existing && existing.title && existing.title !== "محادثة جديدة" ? existing.title : derivedTitle;
  const preview = deriveLastMessagePreview(messages);
  const trimmed = messages.slice(-MAX_MESSAGES_PER_CONVERSATION);
  const rows: StoredAssistantMessageRow[] = trimmed.map((m) => ({
    id: m.id,
    role: m.role,
    textContent: extractMessageText(m.parts),
    partsJson: JSON.stringify(m.parts ?? []),
  }));

  const updatedConv: StoredAssistantConversation = {
    id: targetId,
    title,
    messageCount: rows.length,
    lastMessagePreview: preview,
    createdAt: existing?.createdAt ?? nowIso,
    updatedAt: nowIso,
    messages: rows,
  };

  const remaining = state.conversations.filter((c) => c.id !== targetId);
  const nextState: AssistantChatDocState = {
    ...state,
    conversations: [updatedConv, ...remaining].slice(0, MAX_STORED_CONVERSATIONS),
  };
  await saveAssistantChatStateRest(idToken, userId, mosqueId, nextState);
}

export async function deleteAssistantConversationRest(
  idToken: string,
  userId: string,
  mosqueId: string,
  conversationId: string,
): Promise<AssistantDbStats> {
  const state = await getAssistantChatStateRest(idToken, userId, mosqueId);
  const nextState: AssistantChatDocState = {
    ...state,
    conversations: state.conversations.filter((c) => c.id !== conversationId),
  };
  await saveAssistantChatStateRest(idToken, userId, mosqueId, nextState);
  return computeAssistantStats(nextState);
}

export async function clearAllAssistantConversationsRest(
  idToken: string,
  userId: string,
  mosqueId: string,
): Promise<AssistantDbStats> {
  const state = await getAssistantChatStateRest(idToken, userId, mosqueId);
  const nextState: AssistantChatDocState = {
    ...state,
    conversations: [],
  };
  await saveAssistantChatStateRest(idToken, userId, mosqueId, nextState);
  return computeAssistantStats(nextState);
}

export async function createAssistantNoteRest(
  idToken: string,
  userId: string,
  mosqueId: string,
  input: { title: string; content: string },
): Promise<
  { ok: true; note: AssistantNoteItem; stats: AssistantDbStats } | { ok: false; error: string }
> {
  const check = validateAssistantNoteInput(input);
  if (!check.ok) return { ok: false, error: check.error };

  const state = await getAssistantChatStateRest(idToken, userId, mosqueId);
  const nowIso = new Date().toISOString();
  const note: AssistantNoteItem = {
    id: `note_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
    title: check.title,
    content: check.content,
    createdAt: nowIso,
    updatedAt: nowIso,
  };
  const nextState: AssistantChatDocState = {
    ...state,
    notes: [note, ...state.notes].slice(0, MAX_STORED_NOTES),
  };
  await saveAssistantChatStateRest(idToken, userId, mosqueId, nextState);
  return { ok: true, note, stats: computeAssistantStats(nextState) };
}

export async function deleteAssistantNoteRest(
  idToken: string,
  userId: string,
  mosqueId: string,
  noteId: string,
): Promise<{ deleted: boolean; stats: AssistantDbStats }> {
  const state = await getAssistantChatStateRest(idToken, userId, mosqueId);
  const filtered = state.notes.filter((n) => n.id !== noteId);
  if (filtered.length === state.notes.length) {
    return { deleted: false, stats: computeAssistantStats(state) };
  }
  const nextState: AssistantChatDocState = {
    ...state,
    notes: filtered,
  };
  await saveAssistantChatStateRest(idToken, userId, mosqueId, nextState);
  return { deleted: true, stats: computeAssistantStats(nextState) };
}
