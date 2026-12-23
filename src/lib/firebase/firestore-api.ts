import type { QueryClient } from "@tanstack/react-query";
import {
  collection,
  deleteDoc,
  doc,
  getCountFromServer,
  getDoc,
  getDocs,
  getDocsFromCache,
  getDocsFromServer,
  limit,
  orderBy,
  query,
  serverTimestamp,
  setDoc,
  Timestamp,
  updateDoc,
  where,
  writeBatch,
  type DocumentData,
  type Query,
  type QuerySnapshot,
} from "firebase/firestore";
import { toast } from "sonner";
import firebaseConfig from "../../../firebase-applet-config.json";
import { ApiError } from "@/lib/api-client";
import { auth, db, handleFirestoreError, OperationType } from "./client";
import {
  clearAuthSessionMetaCache,
  createManagedStaffAuthUser,
  deriveUsernameFromEmail,
  fetchBootstrapAdminUid,
  primeMosqueMetaCache,
} from "./auth";
import {
  clearCallerProfileCache,
  getCachedCallerProfile,
  getClientQueryClient,
  primeCallerProfileCache,
  type CachedCallerProfile,
} from "./session-cache";
import { commitLocalFirstWrite } from "./write-sync";
import {
  assistantChatDocId,
  attendanceDocId,
  canDeleteStaffAccount,
  canEditStaffAccount,
  canRoleEnterData,
  computePublicLeaderboard,
  emailDocKey,
  formatAttendanceRecorderLabel,
  normalizeEmail,
  normalizePastAttendanceDates,
  STAFF_LIMITS,
  TEACHER_ENTRY_BLOCKED_MESSAGE,
  usernameDocKey,
  validateMosqueInput,
  validateStaffAccountInput,
  validateStudentDisplayName,
  type StaffAccount,
  type StaffRole,
} from "./domain";
import { emailToLogin, loginToEmail } from "@/lib/login";
import type {
  AttendanceRow,
  Mosque,
  MosqueDayAttendanceItem,
  MosqueOverviewItem,
  PlatformOverviewResponse,
  PublicMosqueSummary,
  StaffAccountView,
  StaffRecordingItem,
  Student,
} from "@/lib/types";

export const CONCURRENT_WRITE_CHUNK_SIZE = 12;
export const DELETE_BATCH_LIMIT = 5;

const RETRYABLE_CODES = new Set([
  "aborted",
  "unavailable",
  "resource-exhausted",
  "deadline-exceeded",
  "network-request-failed",
]);

function extractErrorCode(err: unknown): string {
  if (typeof err === "object" && err !== null && "code" in err) {
    return String((err as { code?: unknown }).code ?? "").toLowerCase();
  }
  return "";
}

export async function runWithRetry<T>(fn: () => Promise<T>, maxAttempts = 4): Promise<T> {
  let lastError: unknown;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    try {
      return await fn();
    } catch (err) {
      lastError = err;
      const code = extractErrorCode(err).replace(/^firestore\//, "");
      const msg = (err instanceof Error ? err.message : String(err)).toLowerCase();
      const isRetryable =
        RETRYABLE_CODES.has(code) ||
        msg.includes("unavailable") ||
        msg.includes("aborted") ||
        msg.includes("resource-exhausted") ||
        msg.includes("network");
      if (!isRetryable || attempt + 1 >= maxAttempts) {
        throw err;
      }
      const jitter = Math.floor(Math.random() * 120);
      await new Promise((resolve) => setTimeout(resolve, 140 * Math.pow(2, attempt) + jitter));
    }
  }
  throw lastError;
}

export async function runInParallelChunks<T>(
  items: readonly T[],
  chunkSize: number,
  worker: (item: T) => Promise<void>,
): Promise<void> {
  for (let i = 0; i < items.length; i += chunkSize) {
    await Promise.all(items.slice(i, i + chunkSize).map((item) => worker(item)));
    if (i + chunkSize < items.length) {
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
  }
}

function toIsoString(val: unknown): string {
  if (val instanceof Timestamp) return val.toDate().toISOString();
  if (typeof val === "string" && val) return val;
  return new Date().toISOString();
}

function getCurrentStaffMeta() {
  const user = auth.currentUser;
  if (!user) throw new ApiError("انتهت الجلسة، سجّل الدخول أولاً", 401);
  const email = normalizeEmail(user.email ?? "");
  const name = (user.displayName?.trim() || emailToLogin(email) || "موظف").slice(
    0,
    STAFF_LIMITS.NAME_MAX,
  );
  return { uid: user.uid, email, name };
}

type CallerProfile = CachedCallerProfile;

const TEACHER_ENTRY_CACHE_TTL_MS = 30_000;

const teacherEntryCache = new Map<string, { fetchedAt: number; enabled: boolean }>();
const backgroundSyncInFlight = new Map<string, Promise<void>>();
const pendingLocalWrites = new Map<string, number>();

function markLocalMutationPending(key: string): void {
  pendingLocalWrites.set(key, (pendingLocalWrites.get(key) ?? 0) + 1);
}

function unmarkLocalMutationPending(key: string): void {
  const next = (pendingLocalWrites.get(key) ?? 0) - 1;
  if (next <= 0) pendingLocalWrites.delete(key);
  else pendingLocalWrites.set(key, next);
}

async function readQueryCacheFirstThenSync<TData, TDoc extends DocumentData = DocumentData>(opts: {
  syncKey: string;
  queryKey: readonly unknown[];
  firestoreQuery: Query<TDoc>;
  mapSnap: (snap: QuerySnapshot<TDoc>) => TData;
  cacheFirst?: boolean;
}): Promise<TData> {
  const { syncKey, queryKey, firestoreQuery, mapSnap, cacheFirst = true } = opts;
  if (typeof window === "undefined" || !cacheFirst) {
    const snap = await getDocs(firestoreQuery);
    return mapSnap(snap);
  }

  const cachedSnap = await getDocsFromCache(firestoreQuery).catch(() => null);
  if (cachedSnap && !cachedSnap.empty) {
    const cachedData = mapSnap(cachedSnap);
    if (!backgroundSyncInFlight.has(syncKey) && !pendingLocalWrites.has(syncKey)) {
      const syncPromise = getDocsFromServer(firestoreQuery)
        .then((freshSnap) => {
          if (pendingLocalWrites.has(syncKey)) return;
          const freshData = mapSnap(freshSnap);
          getClientQueryClient()?.setQueryData(queryKey, freshData);
        })
        .catch(() => {})
        .finally(() => {
          backgroundSyncInFlight.delete(syncKey);
        });
      backgroundSyncInFlight.set(syncKey, syncPromise);
    }
    return cachedData;
  }

  const snap = await getDocs(firestoreQuery);
  return mapSnap(snap);
}

export function clearFirestoreSessionCache(): void {
  clearCallerProfileCache();
  teacherEntryCache.clear();
  pendingLocalWrites.clear();
}

async function resolveCallerProfile(): Promise<CallerProfile> {
  const meta = getCurrentStaffMeta();
  const cached = getCachedCallerProfile(meta.uid);
  if (cached) {
    return cached;
  }
  const snap = await getDoc(doc(db, "staff_profiles", meta.uid));
  if (!snap.exists()) {
    throw new ApiError("انتهت الجلسة، سجّل الدخول أولاً", 401);
  }
  const d = snap.data();
  if (d["suspended"] === true) {
    throw new ApiError("تم إيقاف حسابك من قبل الإدارة، لا يمكنك تسجيل الحضور", 403);
  }
  const role: StaffRole = d["role"] === "admin" ? "admin" : "teacher";
  const isPrimaryAdmin = role === "admin" && d["isPrimaryAdmin"] === true;
  const mosqueId = typeof d["mosqueId"] === "string" && d["mosqueId"] ? d["mosqueId"] : null;
  const email =
    typeof d["email"] === "string" && d["email"] ? normalizeEmail(d["email"]) : meta.email;
  const name =
    typeof d["name"] === "string" && d["name"].trim()
      ? d["name"].trim().slice(0, STAFF_LIMITS.NAME_MAX)
      : meta.name;
  const username =
    typeof d["username"] === "string" && d["username"].trim()
      ? d["username"].trim()
      : deriveUsernameFromEmail(email);
  const profile: CallerProfile = {
    uid: meta.uid,
    email: email.slice(0, STAFF_LIMITS.EMAIL_MAX),
    name,
    username,
    role,
    isPrimaryAdmin,
    mosqueId: isPrimaryAdmin ? null : mosqueId,
  };
  primeCallerProfileCache(profile);
  return profile;
}

function buildMosqueSlug(name: string, id: string): string {
  const ascii = name
    .trim()
    .toLowerCase()
    .replace(/\s+/g, "-")
    .replace(/[^a-z0-9\u0600-\u06ff-]/g, "")
    .slice(0, 50);
  const base = ascii ? `${ascii}-${id.slice(0, 6)}` : `mosque-${id.slice(0, 8)}`;
  return base.slice(0, 120);
}

// --- Public REST fallback helpers ---

interface FirestoreRestValue {
  stringValue?: string;
  booleanValue?: boolean;
  integerValue?: string;
  doubleValue?: number;
  timestampValue?: string;
  arrayValue?: {
    values?: Array<{
      mapValue?: {
        fields?: Record<string, FirestoreRestValue>;
      };
    }>;
  };
}

interface FirestoreRestDocument {
  name?: string;
  fields?: Record<string, FirestoreRestValue>;
}

async function fetchPublicRestJson<T>(url: string): Promise<T | null> {
  const res = await fetch(url);
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`Public REST request failed: ${res.status}`);
  return (await res.json()) as T;
}

function parsePublicMosqueSummaryFromRest(docObj: FirestoreRestDocument): PublicMosqueSummary {
  const parts = (docObj.name ?? "").split("/");
  const docId = parts[parts.length - 1] ?? "";
  const f = docObj.fields ?? {};
  return {
    id: f["id"]?.stringValue ?? docId,
    name: f["name"]?.stringValue ?? "",
    slug: f["slug"]?.stringValue ?? docId,
    logoUrl: f["logoUrl"]?.stringValue ?? "",
    resultsPublic: Boolean(f["resultsPublic"]?.booleanValue),
    createdAt: f["createdAt"]?.timestampValue ?? new Date().toISOString(),
  };
}

// --- Mosques (Directory, CRUD, Overview, Export) ---

function mapPublicMosqueSnap(snap: QuerySnapshot<DocumentData>): PublicMosqueSummary[] {
  return snap.docs
    .map((d) => {
      const data = d.data();
      const name = String(data["name"] ?? "");
      const logoUrl = String(data["logoUrl"] ?? "");
      primeMosqueMetaCache(d.id, {
        mosqueName: name || null,
        mosqueLogoUrl: logoUrl || null,
      });
      return {
        id: d.id,
        name,
        slug: String(data["slug"] ?? d.id),
        logoUrl,
        resultsPublic: Boolean(data["resultsPublic"]),
        createdAt: toIsoString(data["createdAt"]),
      };
    })
    .sort((a, b) => a.name.localeCompare(b.name, "ar"));
}

export async function listPublicMosquesFirestore(): Promise<PublicMosqueSummary[]> {
  const path = "mosques";
  try {
    return await readQueryCacheFirstThenSync({
      syncKey: "mosques",
      queryKey: ["mosques"],
      firestoreQuery: collection(db, "mosques"),
      mapSnap: mapPublicMosqueSnap,
    });
  } catch (err) {
    const msg = (err instanceof Error ? err.message : String(err)).toLowerCase();
    if (msg.includes("offline") || msg.includes("unavailable")) {
      const dbId = encodeURIComponent(firebaseConfig.firestoreDatabaseId || "(default)");
      const url = `https://firestore.googleapis.com/v1/projects/${encodeURIComponent(firebaseConfig.projectId)}/databases/${dbId}/documents:runQuery`;
      const res = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          structuredQuery: {
            from: [{ collectionId: "mosques" }],
            limit: 300,
          },
        }),
      });
      if (!res.ok) throw new Error(`Public REST query failed: ${res.status}`);
      const rows = (await res.json()) as Array<{ document?: FirestoreRestDocument }>;
      return rows
        .map((row) => row.document)
        .filter((d): d is FirestoreRestDocument => Boolean(d))
        .map(parsePublicMosqueSummaryFromRest)
        .sort((a, b) => a.name.localeCompare(b.name, "ar"));
    }
    handleFirestoreError(err, OperationType.LIST, path);
  }
}

export async function getPublicMosqueFirestore(mosqueId: string): Promise<PublicMosqueSummary> {
  const path = `mosques/${mosqueId}`;
  try {
    const snap = await getDoc(doc(db, "mosques", mosqueId));
    if (!snap.exists()) {
      throw new ApiError("المسجد غير موجود", 404);
    }
    const data = snap.data();
    return {
      id: snap.id,
      name: String(data["name"] ?? ""),
      slug: String(data["slug"] ?? snap.id),
      logoUrl: String(data["logoUrl"] ?? ""),
      resultsPublic: Boolean(data["resultsPublic"]),
      createdAt: toIsoString(data["createdAt"]),
    };
  } catch (err) {
    if (err instanceof ApiError) throw err;
    const msg = (err instanceof Error ? err.message : String(err)).toLowerCase();
    if (msg.includes("offline") || msg.includes("unavailable")) {
      const dbId = encodeURIComponent(firebaseConfig.firestoreDatabaseId || "(default)");
      const url = `https://firestore.googleapis.com/v1/projects/${encodeURIComponent(firebaseConfig.projectId)}/databases/${dbId}/documents/mosques/${encodeURIComponent(mosqueId)}`;
      const docObj = await fetchPublicRestJson<FirestoreRestDocument>(url);
      if (!docObj) throw new ApiError("المسجد غير موجود", 404);
      return parsePublicMosqueSummaryFromRest(docObj);
    }
    handleFirestoreError(err, OperationType.GET, path);
  }
}

export async function createMosqueFirestore(input: {
  name: string;
  logoUrl?: string;
}): Promise<Mosque> {
  const caller = await resolveCallerProfile();
  if (!caller.isPrimaryAdmin) {
    throw new ApiError("إضافة المساجد متاحة للمدير الأساسي فقط", 403);
  }

  const check = validateMosqueInput(input);
  if (!check.ok) {
    throw new Error(check.error);
  }

  const path = "mosques";
  try {
    const existing = await getDocs(
      query(collection(db, "mosques"), where("normalizedName", "==", check.normalizedName)),
    );
    if (!existing.empty) {
      throw new Error(`يوجد مسجد مسجل مسبقاً باسم «${String(existing.docs[0]!.data()["name"])}»`);
    }

    const ref = doc(collection(db, "mosques"));
    const slug = buildMosqueSlug(check.name, ref.id);
    const batch = writeBatch(db);
    batch.set(ref, {
      id: ref.id,
      name: check.name,
      normalizedName: check.normalizedName,
      slug,
      logoUrl: check.logoUrl,
      resultsPublic: false,
      teacherEntryEnabled: true,
      createdByUid: caller.uid,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });
    batch.set(doc(db, "mosques", ref.id, "public_results", "latest"), {
      mosqueId: ref.id,
      results_public: false,
      rows: [],
      updatedAt: serverTimestamp(),
      updatedByUid: caller.uid,
    });
    await runWithRetry(() => batch.commit());

    const nowIso = new Date().toISOString();
    return {
      id: ref.id,
      name: check.name,
      slug,
      logoUrl: check.logoUrl,
      createdAt: nowIso,
      updatedAt: nowIso,
    };
  } catch (err) {
    if (err instanceof ApiError || (err instanceof Error && err.message.includes("مسجل مسبقاً"))) {
      throw err;
    }
    handleFirestoreError(err, OperationType.CREATE, path);
  }
}

export async function updateMosqueFirestore(
  mosqueId: string,
  patch: { name?: string; logoUrl?: string },
): Promise<Mosque> {
  const caller = await resolveCallerProfile();
  if (!caller.isPrimaryAdmin) {
    throw new ApiError("تعديل بيانات المسجد متاح للمدير الأساسي فقط", 403);
  }

  const path = `mosques/${mosqueId}`;
  try {
    const snap = await getDoc(doc(db, "mosques", mosqueId));
    if (!snap.exists()) {
      throw new ApiError("المسجد غير موجود", 404);
    }
    const existingData = snap.data();
    const check = validateMosqueInput({
      name: patch.name !== undefined ? patch.name : String(existingData["name"] ?? ""),
      logoUrl: patch.logoUrl !== undefined ? patch.logoUrl : String(existingData["logoUrl"] ?? ""),
    });
    if (!check.ok) {
      throw new Error(check.error);
    }

    const dupSnap = await getDocs(
      query(collection(db, "mosques"), where("normalizedName", "==", check.normalizedName)),
    );
    if (dupSnap.docs.some((d) => d.id !== mosqueId)) {
      throw new Error("يوجد مسجد آخر بهذا الاسم مسبقاً");
    }

    await runWithRetry(() =>
      updateDoc(doc(db, "mosques", mosqueId), {
        name: check.name,
        normalizedName: check.normalizedName,
        logoUrl: check.logoUrl,
        updatedAt: serverTimestamp(),
      }),
    );
    primeMosqueMetaCache(mosqueId, {
      mosqueName: check.name,
      mosqueLogoUrl: check.logoUrl || null,
    });

    const nowIso = new Date().toISOString();
    return {
      id: mosqueId,
      name: check.name,
      slug: String(existingData["slug"] ?? mosqueId),
      logoUrl: check.logoUrl,
      createdAt: toIsoString(existingData["createdAt"]),
      updatedAt: nowIso,
    };
  } catch (err) {
    if (err instanceof ApiError || (err instanceof Error && err.message.includes("مسجد آخر"))) {
      throw err;
    }
    handleFirestoreError(err, OperationType.UPDATE, path);
  }
}

export async function deleteMosqueFirestore(mosqueId: string): Promise<void> {
  const caller = await resolveCallerProfile();
  if (!caller.isPrimaryAdmin) {
    throw new ApiError("حذف المسجد متاح للمدير الأساسي فقط", 403);
  }

  const path = `mosques/${mosqueId}`;
  try {
    const [attSnap, studentsSnap, staffSnap] = await Promise.all([
      getDocs(collection(db, "mosques", mosqueId, "attendance")),
      getDocs(collection(db, "mosques", mosqueId, "students")),
      getDocs(query(collection(db, "staff_accounts"), where("mosqueId", "==", mosqueId))),
    ]);

    for (let i = 0; i < attSnap.docs.length; i += DELETE_BATCH_LIMIT) {
      const batch = writeBatch(db);
      for (const d of attSnap.docs.slice(i, i + DELETE_BATCH_LIMIT)) {
        batch.delete(d.ref);
      }
      await runWithRetry(() => batch.commit());
    }

    for (let i = 0; i < studentsSnap.docs.length; i += DELETE_BATCH_LIMIT) {
      const batch = writeBatch(db);
      for (const d of studentsSnap.docs.slice(i, i + DELETE_BATCH_LIMIT)) {
        batch.delete(d.ref);
      }
      await runWithRetry(() => batch.commit());
    }

    for (const staffDoc of staffSnap.docs) {
      const d = staffDoc.data();
      if (d["isPrimaryAdmin"] === true) continue;
      const uid = typeof d["uid"] === "string" ? d["uid"] : "";
      const email = String(d["email"] ?? "");
      const username = String(d["username"] ?? "") || deriveUsernameFromEmail(email);
      const aliasKey = usernameDocKey(username);
      const aliasRef = aliasKey ? doc(db, "login_aliases", aliasKey) : null;
      const chatRef = uid ? doc(db, "assistant_chats", assistantChatDocId(uid, mosqueId)) : null;

      const [profileSnap, aliasSnap, chatSnap] = await Promise.all([
        uid && uid !== caller.uid ? getDoc(doc(db, "staff_profiles", uid)).catch(() => null) : null,
        aliasRef ? getDoc(aliasRef).catch(() => null) : null,
        chatRef ? getDoc(chatRef).catch(() => null) : null,
      ]);

      const batch = writeBatch(db);
      batch.delete(staffDoc.ref);
      if (profileSnap?.exists()) {
        batch.delete(profileSnap.ref);
      }
      if (aliasSnap?.exists() && aliasRef) {
        batch.delete(aliasRef);
      }
      if (chatSnap?.exists() && chatRef) {
        batch.delete(chatRef);
      }
      await runWithRetry(() => batch.commit());
    }

    await deleteDoc(doc(db, "mosques", mosqueId, "public_results", "latest")).catch(() => {});
    await deleteDoc(doc(db, "mosques", mosqueId));
    clearAuthSessionMetaCache();
  } catch (err) {
    handleFirestoreError(err, OperationType.DELETE, path);
  }
}

export async function getPlatformOverviewForDateFirestore(
  date: string,
): Promise<PlatformOverviewResponse> {
  const caller = await resolveCallerProfile();
  if (!caller.isPrimaryAdmin) {
    throw new ApiError("لوحة جميع المساجد متاحة للمدير الأساسي فقط", 403);
  }

  try {
    const [mosquesSnap, staffSnap] = await Promise.all([
      getDocs(collection(db, "mosques")),
      getDocs(collection(db, "staff_accounts")),
    ]);

    const staffByMosque = new Map<string, { teachers: number; subAdmins: number }>();
    for (const sDoc of staffSnap.docs) {
      const d = sDoc.data();
      const mId = typeof d["mosqueId"] === "string" ? d["mosqueId"] : null;
      if (!mId || d["isPrimaryAdmin"] === true) continue;
      const bucket = staffByMosque.get(mId) ?? { teachers: 0, subAdmins: 0 };
      if (d["role"] === "admin") bucket.subAdmins += 1;
      else bucket.teachers += 1;
      staffByMosque.set(mId, bucket);
    }

    const sortedMosques = mosquesSnap.docs
      .map((d) => ({ id: d.id, data: d.data() }))
      .sort((a, b) =>
        String(a.data["name"] ?? "").localeCompare(String(b.data["name"] ?? ""), "ar"),
      );

    const mosqueItems: MosqueOverviewItem[] = new Array(sortedMosques.length);
    await runInParallelChunks(
      sortedMosques.map((entry, idx) => ({ entry, idx })),
      8,
      async ({ entry, idx }) => {
        const [countSnap, dayAttSnap] = await Promise.all([
          getCountFromServer(collection(db, "mosques", entry.id, "students")),
          getDocs(
            query(
              collection(db, "mosques", entry.id, "attendance"),
              where("attended_on", "==", date),
            ),
          ),
        ]);

        const attendanceOnDate: MosqueDayAttendanceItem[] = dayAttSnap.docs
          .map((d) => {
            const ad = d.data();
            return {
              id: d.id,
              studentId: String(ad["student_id"] ?? ""),
              studentName: String(ad["student_name"] ?? ""),
              recordedByName: String(ad["recorded_by_name"] ?? "غير معروف"),
              createdAt: toIsoString(ad["createdAt"]),
            };
          })
          .sort((a, b) => b.createdAt.localeCompare(a.createdAt));

        const staffCounts = staffByMosque.get(entry.id) ?? { teachers: 0, subAdmins: 0 };
        mosqueItems[idx] = {
          mosque: {
            id: entry.id,
            name: String(entry.data["name"] ?? ""),
            slug: String(entry.data["slug"] ?? entry.id),
            logoUrl: String(entry.data["logoUrl"] ?? ""),
            resultsPublic: Boolean(entry.data["resultsPublic"]),
            teacherEntryEnabled: entry.data["teacherEntryEnabled"] !== false,
            createdAt: toIsoString(entry.data["createdAt"]),
            updatedAt: toIsoString(entry.data["updatedAt"]),
          },
          studentsCount: countSnap.data().count,
          teachersCount: staffCounts.teachers,
          subAdminsCount: staffCounts.subAdmins,
          attendanceCountOnDate: attendanceOnDate.length,
          attendanceOnDate,
        };
      },
    );

    const totals = mosqueItems.reduce(
      (acc, item) => ({
        mosquesCount: acc.mosquesCount + 1,
        studentsCount: acc.studentsCount + item.studentsCount,
        teachersCount: acc.teachersCount + item.teachersCount,
        subAdminsCount: acc.subAdminsCount + item.subAdminsCount,
        attendanceOnDateCount: acc.attendanceOnDateCount + item.attendanceCountOnDate,
      }),
      {
        mosquesCount: 0,
        studentsCount: 0,
        teachersCount: 0,
        subAdminsCount: 0,
        attendanceOnDateCount: 0,
      },
    );

    return { date, totals, mosques: mosqueItems };
  } catch (err) {
    handleFirestoreError(err, OperationType.LIST, "mosques");
  }
}

export async function exportUnifiedMosquesDatabaseFirestore(): Promise<unknown> {
  const caller = await resolveCallerProfile();
  if (!caller.isPrimaryAdmin) {
    throw new ApiError("تصدير قاعدة البيانات الموحدة متاح للمدير الأساسي فقط", 403);
  }

  try {
    const [mosquesSnap, staffSnap] = await Promise.all([
      getDocs(collection(db, "mosques")),
      getDocs(collection(db, "staff_accounts")),
    ]);

    const staffList = staffSnap.docs.map((d) => {
      const data = d.data();
      return {
        id: d.id,
        name: String(data["name"] ?? ""),
        username: String(data["username"] ?? ""),
        email: String(data["email"] ?? ""),
        role: data["role"] === "admin" ? "admin" : "teacher",
        isPrimaryAdmin: data["isPrimaryAdmin"] === true,
        mosqueId: typeof data["mosqueId"] === "string" ? data["mosqueId"] : null,
        status: data["status"] === "active" ? "active" : "pending",
        createdAt: toIsoString(data["createdAt"]),
        updatedAt: toIsoString(data["updatedAt"]),
      };
    });

    const mosquesData: Array<Record<string, unknown>> = new Array(mosquesSnap.docs.length);
    await runInParallelChunks(
      mosquesSnap.docs.map((mDoc, idx) => ({ mDoc, idx })),
      3,
      async ({ mDoc, idx }) => {
        const mData = mDoc.data();
        const [studentsSnap, attSnap] = await Promise.all([
          getDocs(query(collection(db, "mosques", mDoc.id, "students"), orderBy("full_name"))),
          getDocs(collection(db, "mosques", mDoc.id, "attendance")),
        ]);

        mosquesData[idx] = {
          mosque: {
            id: mDoc.id,
            name: String(mData["name"] ?? ""),
            slug: String(mData["slug"] ?? mDoc.id),
            logoUrl: String(mData["logoUrl"] ?? ""),
            resultsPublic: Boolean(mData["resultsPublic"]),
            teacherEntryEnabled: mData["teacherEntryEnabled"] !== false,
            createdAt: toIsoString(mData["createdAt"]),
            updatedAt: toIsoString(mData["updatedAt"]),
          },
          staff: staffList.filter((s) => s.mosqueId === mDoc.id),
          students: studentsSnap.docs.map((s) => ({
            id: s.id,
            full_name: String(s.data()["full_name"] ?? ""),
            created_at: toIsoString(s.data()["createdAt"]),
          })),
          attendance: attSnap.docs.map((a) => ({
            id: a.id,
            student_id: String(a.data()["student_id"] ?? ""),
            student_name: String(a.data()["student_name"] ?? ""),
            attended_on: String(a.data()["attended_on"] ?? ""),
            recorded_by_name: String(a.data()["recorded_by_name"] ?? ""),
            created_at: toIsoString(a.data()["createdAt"]),
          })),
        };
      },
    );

    return {
      exportedAt: new Date().toISOString(),
      platform: "رجال الفجر — قاعدة بيانات المساجد الموحدة (Firebase Firestore)",
      primaryAdmins: staffList.filter((s) => s.isPrimaryAdmin),
      mosquesCount: mosquesData.length,
      mosques: mosquesData,
    };
  } catch (err) {
    handleFirestoreError(err, OperationType.LIST, "mosques");
  }
}

export async function exportMultiMosqueAttendanceFirestore(
  mosqueIds: readonly string[],
  startDate: string,
  endDate: string,
): Promise<Array<{ mosqueName: string; students: Student[]; attendance: AttendanceRow[] }>> {
  const caller = await resolveCallerProfile();
  if (!caller.isPrimaryAdmin) {
    throw new ApiError("تصدير تقارير المساجد متاح للمدير الأساسي فقط", 403);
  }

  const results: Array<{ mosqueName: string; students: Student[]; attendance: AttendanceRow[] }> =
    [];
  await runInParallelChunks(mosqueIds, 4, async (mosqueId) => {
    try {
      const [mosqueSnap, students, attendance] = await Promise.all([
        getDoc(doc(db, "mosques", mosqueId)),
        fetchStudentsFirestore(mosqueId, { cacheFirst: false }),
        fetchAllAttendanceFirestore(mosqueId, startDate, endDate),
      ]);
      const mosqueName = mosqueSnap.exists()
        ? String(mosqueSnap.data()["name"] ?? mosqueId)
        : mosqueId;
      results.push({ mosqueName, students, attendance });
    } catch {
      // ignore individual mosque failures
    }
  });

  return results.sort((a, b) => a.mosqueName.localeCompare(b.mosqueName, "ar"));
}

// --- Staff Accounts (Scoped Per Mosque) ---

function mapStaffDocToView(
  d: { id: string; data: () => Record<string, unknown> },
  mosqueName: string | null,
): StaffAccountView {
  const data = d.data();
  const email = String(data["email"] ?? "");
  const uid = String(data["uid"] ?? "");
  const isPrimaryAdmin = data["isPrimaryAdmin"] === true;
  return {
    id: d.id,
    uid: uid || null,
    name: String(data["name"] ?? ""),
    username: String(data["username"] ?? "") || deriveUsernameFromEmail(email),
    email,
    firebaseLinked: Boolean(uid),
    role: data["role"] === "admin" ? "admin" : "teacher",
    isPrimaryAdmin,
    mosqueId: typeof data["mosqueId"] === "string" ? data["mosqueId"] : null,
    mosqueName,
    createdAt: toIsoString(data["createdAt"]),
    updatedAt: toIsoString(data["updatedAt"]),
    suspended: data["suspended"] === true,
  };
}

export async function listStaffAccountsFirestore(mosqueId: string): Promise<StaffAccountView[]> {
  const path = "staff_accounts";
  try {
    const caller = await resolveCallerProfile();
    const [mosqueSnap, mosqueStaffSnap] = await Promise.all([
      getDoc(doc(db, "mosques", mosqueId)),
      getDocs(query(collection(db, "staff_accounts"), where("mosqueId", "==", mosqueId))),
    ]);
    const mosqueName = mosqueSnap.exists() ? String(mosqueSnap.data()["name"] ?? "") : null;

    const views = mosqueStaffSnap.docs.map((d) => mapStaffDocToView(d, mosqueName));

    if (caller.isPrimaryAdmin) {
      const primarySnap = await getDocs(
        query(collection(db, "staff_accounts"), where("isPrimaryAdmin", "==", true)),
      );
      for (const pDoc of primarySnap.docs) {
        if (!views.some((v) => v.id === pDoc.id)) {
          views.push(mapStaffDocToView(pDoc, null));
        }
      }
    }

    return views.sort((a, b) => {
      if (a.isPrimaryAdmin !== b.isPrimaryAdmin) return a.isPrimaryAdmin ? -1 : 1;
      return a.name.localeCompare(b.name, "ar");
    });
  } catch (err) {
    handleFirestoreError(err, OperationType.LIST, path);
  }
}

function buildRotatedAuthEmail(username: string): string {
  const slug =
    username
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9._-]/g, "")
      .slice(0, 32) || "staff";
  const nonce = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  return `${slug}.${nonce}@rijal-alfajr.app`.slice(0, STAFF_LIMITS.EMAIL_MAX);
}

async function assertUsernameAvailable(
  username: string,
  mosqueId: string | null,
  options?: {
    excludeAccountId?: string;
    excludeUid?: string;
    isPrimaryCaller?: boolean;
  },
): Promise<void> {
  const aliasKey = usernameDocKey(username);
  if (aliasKey) {
    const aliasSnap = await getDoc(doc(db, "login_aliases", aliasKey)).catch(() => null);
    if (aliasSnap?.exists()) {
      const aliasUid = String(aliasSnap.data()["uid"] ?? "");
      if (!options?.excludeUid || aliasUid !== options.excludeUid) {
        throw new Error("اسم المستخدم مسجّل مسبقاً، اختر اسماً آخر");
      }
    }
  }

  const candidateKey = emailDocKey(loginToEmail(username));
  if (candidateKey && candidateKey !== options?.excludeAccountId) {
    try {
      const existing = await getDoc(doc(db, "staff_accounts", candidateKey));
      if (existing.exists()) {
        throw new Error("اسم المستخدم مسجّل مسبقاً، اختر اسماً آخر");
      }
    } catch (err) {
      if (err instanceof Error && err.message.includes("مسجّل مسبقاً")) throw err;
      const code = extractErrorCode(err);
      if (code.includes("permission-denied")) {
        throw new Error("اسم المستخدم هذا مسجّل مسبقاً في النظام");
      }
      handleFirestoreError(err, OperationType.GET, `staff_accounts/${candidateKey}`);
    }
  }

  if (options?.isPrimaryCaller) {
    const sameUsernameSnap = await getDocs(
      query(collection(db, "staff_accounts"), where("username", "==", username)),
    );
    if (sameUsernameSnap.docs.some((d) => d.id !== options?.excludeAccountId)) {
      throw new Error("اسم المستخدم مسجّل مسبقاً، اختر اسماً آخر");
    }
  } else if (mosqueId) {
    const mosqueStaffSnap = await getDocs(
      query(collection(db, "staff_accounts"), where("mosqueId", "==", mosqueId)),
    );
    if (
      mosqueStaffSnap.docs.some(
        (d) =>
          d.id !== options?.excludeAccountId &&
          normalizeEmail(String(d.data()["username"] ?? "")) === username,
      )
    ) {
      throw new Error("اسم المستخدم مسجّل مسبقاً، اختر اسماً آخر");
    }
  }
}

export async function createStaffAccountFirestore(input: {
  mosqueId: string;
  name: string;
  username?: string;
  password?: string;
  role: StaffRole;
  email?: string | null;
}): Promise<StaffAccountView> {
  const caller = await resolveCallerProfile();
  if (caller.role !== "admin") {
    throw new ApiError("إنشاء الحسابات متاح للمدير فقط", 403);
  }
  if (!caller.isPrimaryAdmin && caller.mosqueId !== input.mosqueId) {
    throw new ApiError("لا تملك صلاحية إضافة موظف لمسجد آخر", 403);
  }

  const loginSeed = (input.username ?? input.email ?? "").trim();
  const password = input.password ?? "";
  if (!password.trim()) {
    throw new Error("أدخل كلمة المرور (6 أحرف على الأقل)");
  }

  const validated = validateStaffAccountInput({
    name: input.name,
    username: loginSeed,
    password,
    role: input.role,
    requirePassword: true,
  });
  if (!validated.ok) {
    throw new Error(validated.error);
  }

  const finalUsername = validated.username;
  await assertUsernameAvailable(finalUsername, input.mosqueId, {
    isPrimaryCaller: caller.isPrimaryAdmin,
  });

  let actualAuthEmail = validated.email;
  let createdUid = "";
  const status: "pending" | "active" = "active";

  try {
    createdUid = await createManagedStaffAuthUser({
      email: actualAuthEmail,
      password,
      name: validated.name,
    });
  } catch (err) {
    const code = extractErrorCode(err);
    if (code === "auth/email-already-in-use") {
      try {
        actualAuthEmail = buildRotatedAuthEmail(finalUsername);
        createdUid = await createManagedStaffAuthUser({
          email: actualAuthEmail,
          password,
          name: validated.name,
        });
      } catch (retryErr) {
        const retryCode = extractErrorCode(retryErr);
        if (retryCode === "auth/operation-not-allowed") {
          throw new Error(
            "تسجيل الدخول بكلمة المرور غير مفعّل في Firebase؛ فعّل مزود Email/Password من إعدادات Firebase Console",
          );
        }
        if (retryCode === "auth/weak-password") {
          throw new Error("كلمة المرور ضعيفة، استخدم 6 أحرف على الأقل");
        }
        throw new Error("تعذّر إنشاء بيانات الدخول لهذا الحساب");
      }
    } else if (code === "auth/operation-not-allowed") {
      throw new Error(
        "تسجيل الدخول بكلمة المرور غير مفعّل في Firebase؛ فعّل مزود Email/Password من إعدادات Firebase Console",
      );
    } else if (code === "auth/weak-password") {
      throw new Error("كلمة المرور ضعيفة، استخدم 6 أحرف على الأقل");
    } else {
      throw new Error("تعذّر إنشاء بيانات الدخول لهذا الحساب");
    }
  }

  const key = emailDocKey(actualAuthEmail);
  const path = `staff_accounts/${key}`;

  try {
    const mosqueSnap = await getDoc(doc(db, "mosques", input.mosqueId));
    const mosqueName = mosqueSnap.exists() ? String(mosqueSnap.data()["name"] ?? "") : null;

    const batch = writeBatch(db);
    batch.set(doc(db, "staff_accounts", key), {
      name: validated.name,
      email: actualAuthEmail,
      username: finalUsername,
      role: validated.role,
      isPrimaryAdmin: false,
      mosqueId: input.mosqueId,
      uid: createdUid,
      status,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
      createdByUid: caller.uid,
    });
    if (createdUid) {
      batch.set(doc(db, "staff_profiles", createdUid), {
        uid: createdUid,
        email: actualAuthEmail,
        username: finalUsername,
        name: validated.name,
        role: validated.role,
        isPrimaryAdmin: false,
        mosqueId: input.mosqueId,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
      batch.set(doc(db, "login_aliases", usernameDocKey(finalUsername)), {
        username: finalUsername,
        authEmail: actualAuthEmail,
        uid: createdUid,
        mosqueId: input.mosqueId,
        isPrimaryAdmin: false,
        updatedAt: serverTimestamp(),
        updatedByUid: caller.uid,
      });
    }
    await runWithRetry(() => batch.commit());

    const nowIso = new Date().toISOString();
    return {
      id: key,
      name: validated.name,
      username: finalUsername,
      email: actualAuthEmail,
      firebaseLinked: Boolean(createdUid),
      role: validated.role,
      isPrimaryAdmin: false,
      mosqueId: input.mosqueId,
      mosqueName,
      createdAt: nowIso,
      updatedAt: nowIso,
    };
  } catch (err) {
    handleFirestoreError(err, OperationType.CREATE, path);
  }
}

export async function updateStaffAccountFirestore(
  accountId: string,
  patch: {
    name?: string;
    username?: string;
    password?: string;
    role?: StaffRole;
    suspended?: boolean;
  },
): Promise<StaffAccountView> {
  const caller = await resolveCallerProfile();
  if (caller.role !== "admin") {
    throw new ApiError("تعديل الحسابات متاح للمدير فقط", 403);
  }

  const path = `staff_accounts/${accountId}`;
  try {
    const accountSnap = await getDoc(doc(db, "staff_accounts", accountId));
    if (!accountSnap.exists()) {
      throw new ApiError("الحساب غير موجود", 404);
    }
    const data = accountSnap.data();
    const uid = String(data["uid"] ?? "");
    const email = String(data["email"] ?? "");
    const existingUsername = normalizeEmail(
      String(data["username"] ?? "") || deriveUsernameFromEmail(email),
    );
    const isPrimary = data["isPrimaryAdmin"] === true;
    const mosqueId = typeof data["mosqueId"] === "string" ? data["mosqueId"] : null;
    const existingRole: StaffRole = data["role"] === "admin" ? "admin" : "teacher";

    if (!canEditStaffAccount(caller, { role: existingRole, isPrimaryAdmin: isPrimary, mosqueId })) {
      throw new ApiError(
        !caller.isPrimaryAdmin && existingRole !== "teacher"
          ? "المدير الفرعي يمكنه تعديل حسابات المعلمين فقط"
          : "لا تملك صلاحية تعديل هذا الحساب",
        403,
      );
    }

    const nextName = patch.name !== undefined ? patch.name : String(data["name"] ?? "");
    const nextUsername =
      patch.username !== undefined ? normalizeEmail(patch.username) : existingUsername;
    const nextRole: StaffRole = patch.role !== undefined ? patch.role : existingRole;
    const nextSuspended =
      patch.suspended !== undefined ? patch.suspended : data["suspended"] === true;
    const newPassword = patch.password ?? "";
    const hasNewPassword = newPassword.length > 0;

    if (!caller.isPrimaryAdmin && nextRole !== existingRole) {
      throw new ApiError("تغيير الدور متاح للمدير الأساسي فقط", 403);
    }
    if (hasNewPassword && !newPassword.trim()) {
      throw new Error("كلمة المرور يجب أن تكون 6 أحرف على الأقل");
    }

    const validated = validateStaffAccountInput({
      name: nextName,
      username: nextUsername,
      ...(hasNewPassword ? { password: newPassword } : {}),
      role: nextRole,
      requirePassword: hasNewPassword,
    });
    if (!validated.ok) {
      throw new Error(validated.error);
    }

    const bootstrapAdminUid = await fetchBootstrapAdminUid();
    const isBootstrapTarget =
      isPrimary || Boolean(uid && bootstrapAdminUid && uid === bootstrapAdminUid);
    if (isBootstrapTarget) {
      if (validated.role !== "admin") {
        throw new Error("لا يمكن تغيير دور المدير الأساسي");
      }
      if (nextSuspended) {
        throw new Error("لا يمكن إيقاف حساب المدير الأساسي");
      }
      if (validated.username !== existingUsername || hasNewPassword) {
        throw new Error("لا يمكن تعديل اسم المستخدم أو كلمة المرور لحساب المدير الأساسي من هنا");
      }
    }
    if (uid && uid === caller.uid) {
      if (validated.role !== "admin") {
        throw new Error("لا يمكنك إلغاء صلاحية الإدارة عن حسابك الحالي");
      }
      if (nextSuspended) {
        throw new Error("لا يمكنك إيقاف حسابك الحالي");
      }
    }

    const usernameChanged = validated.username !== existingUsername;
    if (usernameChanged) {
      await assertUsernameAvailable(validated.username, mosqueId, {
        excludeAccountId: accountId,
        excludeUid: uid,
        isPrimaryCaller: caller.isPrimaryAdmin,
      });
    }

    const oldAliasKey = usernameDocKey(existingUsername);
    const newAliasKey = usernameDocKey(validated.username);

    if (hasNewPassword) {
      if (!mosqueId) {
        throw new ApiError("تعذّر تحديث كلمة المرور لحساب غير مرتبط بمسجد", 400);
      }

      const newAuthEmail = buildRotatedAuthEmail(validated.username);
      let newUid = "";
      try {
        newUid = await createManagedStaffAuthUser({
          email: newAuthEmail,
          password: newPassword,
          name: validated.name,
        });
      } catch (authErr) {
        const code = extractErrorCode(authErr);
        if (code === "auth/operation-not-allowed") {
          throw new Error(
            "تسجيل الدخول بكلمة المرور غير مفعّل في Firebase؛ فعّل مزود Email/Password من إعدادات Firebase Console",
          );
        }
        if (code === "auth/weak-password") {
          throw new Error("كلمة المرور ضعيفة، استخدم 6 أحرف على الأقل");
        }
        throw new Error("تعذّر تحديث كلمة المرور لهذا الحساب");
      }

      const newAccountId = emailDocKey(newAuthEmail);
      const [oldProfileSnap, oldAliasSnap] = await Promise.all([
        uid && uid !== newUid ? getDoc(doc(db, "staff_profiles", uid)).catch(() => null) : null,
        usernameChanged && oldAliasKey && oldAliasKey !== newAliasKey
          ? getDoc(doc(db, "login_aliases", oldAliasKey)).catch(() => null)
          : null,
      ]);

      const batch = writeBatch(db);
      batch.set(doc(db, "staff_accounts", newAccountId), {
        name: validated.name,
        email: newAuthEmail,
        username: validated.username,
        role: validated.role,
        isPrimaryAdmin: false,
        mosqueId,
        uid: newUid,
        status: "active",
        suspended: nextSuspended,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
        createdByUid: caller.uid,
      });
      batch.set(doc(db, "staff_profiles", newUid), {
        uid: newUid,
        email: newAuthEmail,
        username: validated.username,
        name: validated.name,
        role: validated.role,
        isPrimaryAdmin: false,
        mosqueId,
        suspended: nextSuspended,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
      batch.set(doc(db, "login_aliases", newAliasKey), {
        username: validated.username,
        authEmail: newAuthEmail,
        uid: newUid,
        mosqueId,
        isPrimaryAdmin: false,
        updatedAt: serverTimestamp(),
        updatedByUid: caller.uid,
      });
      batch.delete(doc(db, "staff_accounts", accountId));
      if (oldProfileSnap?.exists()) {
        batch.delete(oldProfileSnap.ref);
      }
      if (oldAliasSnap?.exists()) {
        batch.delete(oldAliasSnap.ref);
      }
      await runWithRetry(() => batch.commit());

      const nowIso = new Date().toISOString();
      return {
        id: newAccountId,
        name: validated.name,
        username: validated.username,
        email: newAuthEmail,
        firebaseLinked: true,
        role: validated.role,
        isPrimaryAdmin: false,
        mosqueId,
        createdAt: toIsoString(data["createdAt"]),
        updatedAt: nowIso,
        suspended: nextSuspended,
      };
    }

    const isOnlySuspendedPatch =
      patch.suspended !== undefined &&
      patch.name === undefined &&
      patch.username === undefined &&
      patch.role === undefined &&
      !hasNewPassword;

    const [profileSnap, oldAliasSnap] = await Promise.all([
      uid ? getDoc(doc(db, "staff_profiles", uid)).catch(() => null) : null,
      !isOnlySuspendedPatch && usernameChanged && oldAliasKey && oldAliasKey !== newAliasKey
        ? getDoc(doc(db, "login_aliases", oldAliasKey)).catch(() => null)
        : null,
    ]);

    const batch = writeBatch(db);
    if (isOnlySuspendedPatch) {
      batch.update(doc(db, "staff_accounts", accountId), {
        suspended: nextSuspended,
        updatedAt: serverTimestamp(),
      });
      if (profileSnap?.exists()) {
        batch.update(profileSnap.ref, {
          suspended: nextSuspended,
          updatedAt: serverTimestamp(),
        });
      }
    } else {
      batch.update(doc(db, "staff_accounts", accountId), {
        name: validated.name,
        username: validated.username,
        role: validated.role,
        suspended: nextSuspended,
        updatedAt: serverTimestamp(),
      });
      if (profileSnap?.exists()) {
        batch.update(profileSnap.ref, {
          name: validated.name,
          username: validated.username,
          role: validated.role,
          suspended: nextSuspended,
          updatedAt: serverTimestamp(),
        });
      }
      if (!isPrimary && mosqueId && uid) {
        batch.set(doc(db, "login_aliases", newAliasKey), {
          username: validated.username,
          authEmail: email,
          uid,
          mosqueId,
          isPrimaryAdmin: false,
          updatedAt: serverTimestamp(),
          updatedByUid: caller.uid,
        });
        if (oldAliasSnap?.exists()) {
          batch.delete(oldAliasSnap.ref);
        }
      }
    }
    await runWithRetry(() => batch.commit());

    const nowIso = new Date().toISOString();
    return {
      id: accountId,
      name: validated.name,
      username: validated.username,
      email,
      firebaseLinked: Boolean(uid),
      role: validated.role,
      isPrimaryAdmin: isPrimary,
      mosqueId,
      createdAt: toIsoString(data["createdAt"]),
      updatedAt: nowIso,
      suspended: nextSuspended,
    };
  } catch (err) {
    if (
      err instanceof ApiError ||
      (err instanceof Error &&
        (err.message.includes("المدير") ||
          err.message.includes("مسجّل") ||
          err.message.includes("كلمة المرور") ||
          err.message.includes("اسم المستخدم") ||
          err.message.includes("الاسم") ||
          err.message.includes("صلاحية") ||
          err.message.includes("إيقاف")))
    ) {
      throw err;
    }
    handleFirestoreError(err, OperationType.UPDATE, path);
  }
}

export async function deleteStaffAccountFirestore(accountId: string): Promise<void> {
  const caller = await resolveCallerProfile();
  if (caller.role !== "admin") {
    throw new ApiError("حذف الحسابات متاح للمدير فقط", 403);
  }

  const path = `staff_accounts/${accountId}`;
  try {
    const snap = await getDoc(doc(db, "staff_accounts", accountId));
    if (!snap.exists()) {
      throw new ApiError("الحساب غير موجود", 404);
    }
    const data = snap.data();
    const uid = String(data["uid"] ?? "");
    const email = String(data["email"] ?? "");
    const existingUsername = normalizeEmail(
      String(data["username"] ?? "") || deriveUsernameFromEmail(email),
    );
    const isPrimary = data["isPrimaryAdmin"] === true;
    const mosqueId = typeof data["mosqueId"] === "string" ? data["mosqueId"] : null;
    const existingRole: StaffRole = data["role"] === "admin" ? "admin" : "teacher";

    if (isPrimary) {
      throw new Error("لا يمكن حذف حساب المدير الأساسي");
    }
    if (uid && uid === caller.uid) {
      throw new Error("لا يمكنك حذف حسابك الحالي");
    }
    if (
      !canDeleteStaffAccount(caller, {
        uid,
        role: existingRole,
        isPrimaryAdmin: isPrimary,
        mosqueId,
      })
    ) {
      throw new ApiError(
        !caller.isPrimaryAdmin && existingRole !== "teacher"
          ? "المدير الفرعي يمكنه حذف حسابات المعلمين فقط"
          : "لا تملك صلاحية حذف هذا الحساب",
        403,
      );
    }

    const aliasKey = usernameDocKey(existingUsername);
    const aliasRef = aliasKey ? doc(db, "login_aliases", aliasKey) : null;
    const chatRef =
      uid && mosqueId ? doc(db, "assistant_chats", assistantChatDocId(uid, mosqueId)) : null;

    const [profileSnap, aliasSnap, chatSnap] = await Promise.all([
      uid ? getDoc(doc(db, "staff_profiles", uid)).catch(() => null) : null,
      aliasRef ? getDoc(aliasRef).catch(() => null) : null,
      chatRef ? getDoc(chatRef).catch(() => null) : null,
    ]);

    const batch = writeBatch(db);
    batch.delete(doc(db, "staff_accounts", accountId));
    if (profileSnap?.exists()) {
      batch.delete(profileSnap.ref);
    }
    if (aliasSnap?.exists() && aliasRef) {
      batch.delete(aliasRef);
    }
    if (chatSnap?.exists() && chatRef) {
      batch.delete(chatRef);
    }
    await runWithRetry(() => batch.commit());
  } catch (err) {
    if (
      err instanceof ApiError ||
      (err instanceof Error &&
        (err.message.includes("حسابك") || err.message.includes("المدير الأساسي")))
    ) {
      throw err;
    }
    handleFirestoreError(err, OperationType.DELETE, path);
  }
}

// --- Settings & Debounced Public Leaderboard Sync ---

async function assertMosqueTeacherEntryAllowed(
  mosqueId: string,
  role: StaffRole,
  qc?: QueryClient,
): Promise<void> {
  if (role === "admin") return;

  const queryCached = qc?.getQueryData<{ teacher_entry_enabled: boolean }>([
    "teacher-entry",
    mosqueId,
  ]);
  if (queryCached) {
    if (!canRoleEnterData(role, queryCached.teacher_entry_enabled)) {
      throw new ApiError(TEACHER_ENTRY_BLOCKED_MESSAGE, 403);
    }
    return;
  }

  const memCached = teacherEntryCache.get(mosqueId);
  if (memCached && Date.now() - memCached.fetchedAt < TEACHER_ENTRY_CACHE_TTL_MS) {
    if (!canRoleEnterData(role, memCached.enabled)) {
      throw new ApiError(TEACHER_ENTRY_BLOCKED_MESSAGE, 403);
    }
    return;
  }

  const settings = await fetchMosqueSettingsFirestore(mosqueId);
  if (!canRoleEnterData(role, settings.teacher_entry_enabled)) {
    throw new ApiError(TEACHER_ENTRY_BLOCKED_MESSAGE, 403);
  }
}

async function verifyTeacherEntryNotBlocked(mosqueId: string, role: StaffRole): Promise<void> {
  if (role === "admin") return;
  teacherEntryCache.delete(mosqueId);
  const settings = await fetchMosqueSettingsFirestore(mosqueId).catch(() => null);
  if (settings && !canRoleEnterData(role, settings.teacher_entry_enabled)) {
    throw new ApiError(TEACHER_ENTRY_BLOCKED_MESSAGE, 403);
  }
}

async function handleDeferredWriteFailure(
  qc: QueryClient | undefined,
  mosqueId: string,
  role: StaffRole,
  fallbackMessage: string,
): Promise<void> {
  if (role === "teacher") {
    teacherEntryCache.delete(mosqueId);
    const settings = await fetchMosqueSettingsFirestore(mosqueId).catch(() => null);
    if (settings && !canRoleEnterData(role, settings.teacher_entry_enabled)) {
      void qc?.invalidateQueries({ queryKey: ["teacher-entry"] });
      toast.error(TEACHER_ENTRY_BLOCKED_MESSAGE);
      return;
    }
  }
  toast.error(fallbackMessage);
}

export async function fetchMosqueSettingsFirestore(
  mosqueId: string,
): Promise<{ results_public: boolean; teacher_entry_enabled: boolean }> {
  const path = `mosques/${mosqueId}`;
  try {
    const snap = await getDoc(doc(db, "mosques", mosqueId));
    if (!snap.exists()) {
      return { results_public: false, teacher_entry_enabled: true };
    }
    const data = snap.data();
    const teacherEnabled = data["teacherEntryEnabled"] !== false;
    teacherEntryCache.set(mosqueId, { fetchedAt: Date.now(), enabled: teacherEnabled });
    return {
      results_public: Boolean(data["resultsPublic"]),
      teacher_entry_enabled: teacherEnabled,
    };
  } catch (err) {
    handleFirestoreError(err, OperationType.GET, path);
  }
}

export async function syncPublicResultsFirestore(
  mosqueId: string,
): Promise<{ count: number; updatedAt: string }> {
  const caller = await resolveCallerProfile();
  if (caller.role !== "admin") {
    throw new ApiError("مزامنة النتائج العامة متاحة للمدير فقط", 403);
  }
  const path = `mosques/${mosqueId}/public_results/latest`;
  try {
    const mosqueSnap = await getDoc(doc(db, "mosques", mosqueId));
    if (!mosqueSnap.exists()) {
      throw new ApiError("المسجد غير موجود", 404);
    }
    const isOpen = Boolean(mosqueSnap.data()["resultsPublic"]);
    const [students, attendance] = await Promise.all([
      fetchStudentsFirestore(mosqueId, { cacheFirst: false }),
      fetchAllAttendanceFirestore(mosqueId),
    ]);
    const rows = computePublicLeaderboard(students, attendance);
    await runWithRetry(() =>
      setDoc(doc(db, "mosques", mosqueId, "public_results", "latest"), {
        mosqueId,
        results_public: isOpen,
        rows,
        updatedAt: serverTimestamp(),
        updatedByUid: caller.uid,
      }),
    );
    return { count: rows.length, updatedAt: new Date().toISOString() };
  } catch (err) {
    if (err instanceof ApiError) throw err;
    handleFirestoreError(err, OperationType.WRITE, path);
  }
}

export async function setMosqueSettingsFirestore(
  mosqueId: string,
  patch: { results_public?: boolean; teacher_entry_enabled?: boolean },
): Promise<void> {
  const caller = await resolveCallerProfile();
  if (caller.role !== "admin") {
    throw new ApiError("تعديل الإعدادات متاح للمدير فقط", 403);
  }
  const path = `mosques/${mosqueId}`;
  try {
    const updates: Record<string, unknown> = { updatedAt: serverTimestamp() };
    if (patch.results_public !== undefined) {
      updates["resultsPublic"] = patch.results_public;
    }
    if (patch.teacher_entry_enabled !== undefined) {
      updates["teacherEntryEnabled"] = patch.teacher_entry_enabled;
    }
    await runWithRetry(() => updateDoc(doc(db, "mosques", mosqueId), updates));
    if (patch.teacher_entry_enabled !== undefined) {
      teacherEntryCache.set(mosqueId, {
        fetchedAt: Date.now(),
        enabled: patch.teacher_entry_enabled,
      });
    }

    if (patch.results_public !== undefined) {
      // Update only the visibility flag on existing snapshot doc (1 write, 0 collection reads).
      const pubRef = doc(db, "mosques", mosqueId, "public_results", "latest");
      await updateDoc(pubRef, {
        results_public: patch.results_public,
        updatedAt: serverTimestamp(),
        updatedByUid: caller.uid,
      }).catch(() => {
        /* Snapshot may not exist yet until the admin triggers manual sync */
      });
    }
  } catch (err) {
    handleFirestoreError(err, OperationType.UPDATE, path);
  }
}

export async function fetchPublicMosqueResultsFirestore(mosqueId: string): Promise<{
  mosque: PublicMosqueSummary;
  open: boolean;
  rows: { full_name: string; days: number }[];
}> {
  const mosque = await getPublicMosqueFirestore(mosqueId);
  if (!mosque.resultsPublic) {
    return { mosque, open: false, rows: [] };
  }

  const pubPath = `mosques/${mosqueId}/public_results/latest`;
  try {
    const pubSnap = await getDoc(doc(db, "mosques", mosqueId, "public_results", "latest"));
    if (!pubSnap.exists()) {
      return { mosque, open: true, rows: [] };
    }
    const rawRows = pubSnap.data()["rows"];
    const rows = Array.isArray(rawRows)
      ? rawRows.map((r) => ({
          full_name: String((r as { full_name?: unknown })?.full_name ?? ""),
          days: Number((r as { days?: unknown })?.days ?? 0),
        }))
      : [];
    return { mosque, open: true, rows };
  } catch (err) {
    const msg = (err instanceof Error ? err.message : String(err)).toLowerCase();
    if (msg.includes("offline") || msg.includes("unavailable")) {
      const dbId = encodeURIComponent(firebaseConfig.firestoreDatabaseId || "(default)");
      const url = `https://firestore.googleapis.com/v1/projects/${encodeURIComponent(firebaseConfig.projectId)}/databases/${dbId}/documents/mosques/${encodeURIComponent(mosqueId)}/public_results/latest`;
      const pubDoc = await fetchPublicRestJson<FirestoreRestDocument>(url);
      const rawValues = pubDoc?.fields?.["rows"]?.arrayValue?.values ?? [];
      const rows = rawValues.map((entry) => {
        const f = entry.mapValue?.fields;
        return {
          full_name: String(f?.["full_name"]?.stringValue ?? ""),
          days: Number(f?.["days"]?.integerValue ?? f?.["days"]?.doubleValue ?? 0),
        };
      });
      return { mosque, open: true, rows };
    }
    handleFirestoreError(err, OperationType.GET, pubPath);
  }
}

// --- Students (Scoped Per Mosque) ---

function mapStudentsSnap(snap: QuerySnapshot<DocumentData>): Student[] {
  return snap.docs.map((d) => ({
    id: d.id,
    full_name: String(d.data()["full_name"] ?? ""),
    created_at: toIsoString(d.data()["createdAt"]),
  }));
}

export async function fetchStudentsFirestore(
  mosqueId: string,
  options?: { cacheFirst?: boolean },
): Promise<Student[]> {
  const path = `mosques/${mosqueId}/students`;
  try {
    return await readQueryCacheFirstThenSync({
      syncKey: `students:${mosqueId}`,
      queryKey: ["students", mosqueId],
      firestoreQuery: query(collection(db, "mosques", mosqueId, "students"), orderBy("full_name")),
      mapSnap: mapStudentsSnap,
      cacheFirst: options?.cacheFirst !== false,
    });
  } catch (err) {
    handleFirestoreError(err, OperationType.LIST, path);
  }
}

export async function addStudentFirestore(
  mosqueId: string,
  rawName: string,
  qc?: QueryClient,
): Promise<
  | { status: "invalid" }
  | { status: "duplicate"; existing: string; student: Student | null }
  | { status: "created"; student: Student }
> {
  const { valid, full_name, normalized_name } = validateStudentDisplayName(rawName);
  if (!valid || full_name.split(" ").length < 2) return { status: "invalid" };

  const cachedStudents = qc?.getQueryData<Student[]>(["students", mosqueId]);
  const localMatch = cachedStudents?.find(
    (s) => validateStudentDisplayName(s.full_name).normalized_name === normalized_name,
  );
  if (localMatch) {
    return {
      status: "duplicate",
      existing: localMatch.full_name,
      student: localMatch,
    };
  }

  const path = `mosques/${mosqueId}/students`;
  // Only run a server duplicate lookup when the full roster is not already loaded in QueryClient.
  const dupPromise =
    cachedStudents === undefined
      ? getDocs(
          query(
            collection(db, "mosques", mosqueId, "students"),
            where("normalized_name", "==", normalized_name),
            limit(1),
          ),
        )
      : null;
  dupPromise?.catch(() => {});

  const caller = await resolveCallerProfile();
  await assertMosqueTeacherEntryAllowed(mosqueId, caller.role, qc);

  try {
    if (dupPromise) {
      const dupSnap = await dupPromise;
      if (!dupSnap.empty) {
        const first = dupSnap.docs[0]!;
        const existingName = String(first.data()["full_name"] ?? full_name);
        return {
          status: "duplicate",
          existing: existingName,
          student: {
            id: first.id,
            full_name: existingName,
            created_at: toIsoString(first.data()["createdAt"]),
          },
        };
      }
    }

    const newRef = doc(collection(db, "mosques", mosqueId, "students"));
    const createdStudent: Student = {
      id: newRef.id,
      full_name,
      created_at: new Date().toISOString(),
    };
    const syncKey = `students:${mosqueId}`;
    markLocalMutationPending(syncKey);

    try {
      const outcome = await commitLocalFirstWrite(
        () =>
          runWithRetry(
            () =>
              setDoc(newRef, {
                mosqueId,
                full_name,
                normalized_name,
                createdAt: serverTimestamp(),
                updatedAt: serverTimestamp(),
                createdByUid: caller.uid,
              }),
            2,
          ),
        {
          onDeferredSuccess: () => {
            unmarkLocalMutationPending(syncKey);
          },
          onDeferredError: () => {
            unmarkLocalMutationPending(syncKey);
            qc?.setQueryData<Student[]>(["students", mosqueId], (old) =>
              old ? old.filter((s) => s.id !== createdStudent.id) : old,
            );
            void handleDeferredWriteFailure(
              qc,
              mosqueId,
              caller.role,
              `تعذّر حفظ الطالب ${full_name} على الخادم، حاول مرة أخرى`,
            );
          },
        },
      );
      if (outcome.settled) {
        unmarkLocalMutationPending(syncKey);
      }
    } catch (writeErr) {
      unmarkLocalMutationPending(syncKey);
      throw writeErr;
    }

    qc?.setQueryData<Student[]>(["students", mosqueId], (old) =>
      old && !old.some((s) => s.id === createdStudent.id)
        ? [...old, createdStudent].sort((a, b) => a.full_name.localeCompare(b.full_name, "ar"))
        : old,
    );
    return {
      status: "created",
      student: createdStudent,
    };
  } catch (err) {
    if (err instanceof ApiError) throw err;
    await verifyTeacherEntryNotBlocked(mosqueId, caller.role);
    handleFirestoreError(err, OperationType.CREATE, path);
  }
}

export async function addStudentAndRecordAttendanceFirestore(
  qc: QueryClient,
  mosqueId: string,
  rawName: string,
  date: string,
): Promise<
  | { status: "invalid" }
  | { status: "duplicate"; existing: string; student: Student | null }
  | { status: "created"; student: Student; attendanceRecorded: true }
> {
  const { valid, full_name, normalized_name } = validateStudentDisplayName(rawName);
  if (!valid || full_name.split(" ").length < 2) return { status: "invalid" };

  const caller = await resolveCallerProfile();
  await assertMosqueTeacherEntryAllowed(mosqueId, caller.role, qc);

  const cachedStudents = qc.getQueryData<Student[]>(["students", mosqueId]);
  const localMatch = cachedStudents?.find(
    (s) => validateStudentDisplayName(s.full_name).normalized_name === normalized_name,
  );
  if (localMatch) {
    return {
      status: "duplicate",
      existing: localMatch.full_name,
      student: localMatch,
    };
  }

  const path = `mosques/${mosqueId}/students`;
  try {
    if (cachedStudents === undefined) {
      const dupSnap = await getDocs(
        query(
          collection(db, "mosques", mosqueId, "students"),
          where("normalized_name", "==", normalized_name),
          limit(1),
        ),
      );
      if (!dupSnap.empty) {
        const first = dupSnap.docs[0]!;
        const existingName = String(first.data()["full_name"] ?? full_name);
        return {
          status: "duplicate",
          existing: existingName,
          student: {
            id: first.id,
            full_name: existingName,
            created_at: toIsoString(first.data()["createdAt"]),
          },
        };
      }
    }

    const studentRef = doc(collection(db, "mosques", mosqueId, "students"));
    const attDocId = attendanceDocId(date, studentRef.id);
    const attRef = doc(db, "mosques", mosqueId, "attendance", attDocId);

    const batch = writeBatch(db);
    batch.set(studentRef, {
      mosqueId,
      full_name,
      normalized_name,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
      createdByUid: caller.uid,
    });
    batch.set(attRef, {
      mosqueId,
      student_id: studentRef.id,
      student_name: full_name.slice(0, STAFF_LIMITS.STUDENT_NAME_MAX),
      attended_on: date,
      recorded_by_uid: caller.uid,
      recorded_by_name: caller.name,
      recorded_by_email: caller.email,
      createdAt: serverTimestamp(),
    });

    const nowIso = new Date().toISOString();
    const createdStudent: Student = {
      id: studentRef.id,
      full_name,
      created_at: nowIso,
    };

    const studentsSyncKey = `students:${mosqueId}`;
    const attSyncKey = `attendance:${mosqueId}:${date}`;
    const mineSyncKey = `my-day-recordings:${mosqueId}:${date}:${caller.uid}`;
    const markAll = () => {
      markLocalMutationPending(studentsSyncKey);
      markLocalMutationPending(attSyncKey);
      markLocalMutationPending(mineSyncKey);
    };
    const unmarkAll = () => {
      unmarkLocalMutationPending(studentsSyncKey);
      unmarkLocalMutationPending(attSyncKey);
      unmarkLocalMutationPending(mineSyncKey);
    };

    markAll();
    try {
      const outcome = await commitLocalFirstWrite(() => runWithRetry(() => batch.commit(), 2), {
        onDeferredSuccess: () => {
          unmarkAll();
        },
        onDeferredError: () => {
          unmarkAll();
          qc.setQueryData<Student[]>(["students", mosqueId], (old) =>
            old ? old.filter((s) => s.id !== createdStudent.id) : old,
          );
          qc.setQueryData<DayRow[]>(["attendance", mosqueId, date], (old) =>
            old ? old.filter((r) => r.id !== attDocId) : old,
          );
          qc.setQueryData<StaffRecordingItem[]>(["my-day-recordings", mosqueId, date], (old) =>
            old ? old.filter((r) => r.id !== attDocId) : old,
          );
          void handleDeferredWriteFailure(
            qc,
            mosqueId,
            caller.role,
            `تعذّر مزامنة تسجيل ${full_name} مع الخادم، حاول مرة أخرى`,
          );
        },
      });
      if (outcome.settled) {
        unmarkAll();
      }
    } catch (writeErr) {
      unmarkAll();
      throw writeErr;
    }

    qc.setQueryData<Student[]>(["students", mosqueId], (old) =>
      old && !old.some((s) => s.id === createdStudent.id)
        ? [...old, createdStudent].sort((a, b) => a.full_name.localeCompare(b.full_name, "ar"))
        : old,
    );
    qc.setQueryData<DayRow[]>(["attendance", mosqueId, date], (old) =>
      old && !old.some((r) => r.id === attDocId)
        ? [
            {
              id: attDocId,
              student_id: createdStudent.id,
              full_name: createdStudent.full_name,
              created_at: nowIso,
              recorded_by_name: caller.name,
              recorded_by_username: caller.username,
            },
            ...old,
          ]
        : old,
    );
    qc.setQueryData<StaffRecordingItem[]>(["my-day-recordings", mosqueId, date], (old) =>
      old && !old.some((r) => r.id === attDocId)
        ? [
            {
              id: attDocId,
              teacherId: caller.uid,
              teacherUsername: caller.username,
              teacherName: caller.name,
              studentId: createdStudent.id,
              studentName: createdStudent.full_name,
              attendedOn: date,
              recordedAt: nowIso,
            },
            ...old,
          ]
        : old,
    );

    return {
      status: "created",
      student: createdStudent,
      attendanceRecorded: true,
    };
  } catch (err) {
    if (err instanceof ApiError) throw err;
    await verifyTeacherEntryNotBlocked(mosqueId, caller.role);
    handleFirestoreError(err, OperationType.CREATE, path);
  }
}

export async function addStudentsBulkFirestore(
  mosqueId: string,
  rawNames: readonly string[],
): Promise<{ created: Student[]; duplicates: string[] }> {
  const caller = await resolveCallerProfile();
  await assertMosqueTeacherEntryAllowed(mosqueId, caller.role);

  const path = `mosques/${mosqueId}/students`;
  try {
    const existingSnap = await getDocs(collection(db, "mosques", mosqueId, "students"));
    const existingSet = new Set<string>();
    for (const d of existingSnap.docs) {
      const norm =
        String(d.data()["normalized_name"] ?? "") ||
        validateStudentDisplayName(String(d.data()["full_name"] ?? "")).normalized_name;
      if (norm) existingSet.add(norm);
    }

    const pending: Array<{
      ref: ReturnType<typeof doc>;
      full_name: string;
      normalized_name: string;
    }> = [];
    const duplicates: string[] = [];

    for (const raw of rawNames) {
      const { valid, full_name, normalized_name } = validateStudentDisplayName(raw);
      if (!valid || full_name.split(" ").length < 2) continue;
      if (existingSet.has(normalized_name)) {
        duplicates.push(full_name);
        continue;
      }
      existingSet.add(normalized_name);
      pending.push({
        ref: doc(collection(db, "mosques", mosqueId, "students")),
        full_name,
        normalized_name,
      });
    }

    if (pending.length > 0) {
      await runInParallelChunks(pending, CONCURRENT_WRITE_CHUNK_SIZE, (item) =>
        runWithRetry(() =>
          setDoc(item.ref, {
            mosqueId,
            full_name: item.full_name,
            normalized_name: item.normalized_name,
            createdAt: serverTimestamp(),
            updatedAt: serverTimestamp(),
            createdByUid: caller.uid,
          }),
        ),
      );
    }

    const nowIso = new Date().toISOString();
    return {
      created: pending.map((p) => ({
        id: p.ref.id,
        full_name: p.full_name,
        created_at: nowIso,
      })),
      duplicates,
    };
  } catch (err) {
    handleFirestoreError(err, OperationType.CREATE, path);
  }
}

export async function renameStudentFirestore(
  mosqueId: string,
  id: string,
  rawName: string,
  qc?: QueryClient,
): Promise<{ status: "renamed" | "invalid" } | { status: "duplicate"; existing: string }> {
  const { valid, full_name, normalized_name } = validateStudentDisplayName(rawName);
  if (!valid || full_name.split(" ").length < 2) return { status: "invalid" };

  const cachedStudents = qc?.getQueryData<Student[]>(["students", mosqueId]);
  const localConflict = cachedStudents?.find(
    (s) =>
      s.id !== id && validateStudentDisplayName(s.full_name).normalized_name === normalized_name,
  );
  if (localConflict) {
    return { status: "duplicate", existing: localConflict.full_name };
  }

  const prevName = cachedStudents?.find((s) => s.id === id)?.full_name;
  const path = `mosques/${mosqueId}/students/${id}`;
  try {
    if (cachedStudents === undefined) {
      const dupSnap = await getDocs(
        query(
          collection(db, "mosques", mosqueId, "students"),
          where("normalized_name", "==", normalized_name),
          limit(2),
        ),
      );
      const conflict = dupSnap.docs.find((d) => d.id !== id);
      if (conflict) {
        return {
          status: "duplicate",
          existing: String(conflict.data()["full_name"] ?? full_name),
        };
      }
    }

    const syncKey = `students:${mosqueId}`;
    markLocalMutationPending(syncKey);

    try {
      const outcome = await commitLocalFirstWrite(
        () =>
          runWithRetry(
            () =>
              updateDoc(doc(db, "mosques", mosqueId, "students", id), {
                full_name,
                normalized_name,
                updatedAt: serverTimestamp(),
              }),
            2,
          ),
        {
          onDeferredSuccess: () => {
            unmarkLocalMutationPending(syncKey);
          },
          onDeferredError: () => {
            unmarkLocalMutationPending(syncKey);
            if (prevName && qc) {
              qc.setQueryData<Student[]>(["students", mosqueId], (old) =>
                old
                  ? old
                      .map((s) => (s.id === id ? { ...s, full_name: prevName } : s))
                      .sort((a, b) => a.full_name.localeCompare(b.full_name, "ar"))
                  : old,
              );
              qc.setQueriesData<DayRow[]>({ queryKey: ["attendance", mosqueId] }, (old) =>
                old
                  ? old.map((row) =>
                      row.student_id === id ? { ...row, full_name: prevName } : row,
                    )
                  : old,
              );
              qc.setQueriesData<StaffRecordingItem[]>(
                { queryKey: ["my-day-recordings", mosqueId] },
                (old) =>
                  old
                    ? old.map((row) =>
                        row.studentId === id ? { ...row, studentName: prevName } : row,
                      )
                    : old,
              );
            }
            toast.error(`تعذّر حفظ تعديل اسم ${full_name} على الخادم، حاول مرة أخرى`);
          },
        },
      );
      if (outcome.settled) {
        unmarkLocalMutationPending(syncKey);
      }
    } catch (writeErr) {
      unmarkLocalMutationPending(syncKey);
      throw writeErr;
    }

    if (qc) {
      qc.setQueryData<Student[]>(["students", mosqueId], (old) =>
        old
          ? old
              .map((s) => (s.id === id ? { ...s, full_name } : s))
              .sort((a, b) => a.full_name.localeCompare(b.full_name, "ar"))
          : old,
      );
      qc.setQueriesData<DayRow[]>({ queryKey: ["attendance", mosqueId] }, (old) =>
        old ? old.map((row) => (row.student_id === id ? { ...row, full_name } : row)) : old,
      );
      qc.setQueriesData<StaffRecordingItem[]>(
        { queryKey: ["my-day-recordings", mosqueId] },
        (old) =>
          old
            ? old.map((row) => (row.studentId === id ? { ...row, studentName: full_name } : row))
            : old,
      );
    }
    return { status: "renamed" };
  } catch (err) {
    handleFirestoreError(err, OperationType.UPDATE, path);
  }
}

export async function deleteStudentFirestore(mosqueId: string, id: string): Promise<void> {
  const caller = await resolveCallerProfile();
  if (caller.role !== "admin") {
    throw new ApiError("حذف الطلاب متاح للمدير فقط", 403);
  }
  const path = `mosques/${mosqueId}/students/${id}`;
  try {
    const attSnap = await getDocs(
      query(collection(db, "mosques", mosqueId, "attendance"), where("student_id", "==", id)),
    );
    for (let i = 0; i < attSnap.docs.length; i += DELETE_BATCH_LIMIT) {
      const batch = writeBatch(db);
      for (const attDoc of attSnap.docs.slice(i, i + DELETE_BATCH_LIMIT)) {
        batch.delete(attDoc.ref);
      }
      await runWithRetry(() => batch.commit());
    }
    await runWithRetry(() => deleteDoc(doc(db, "mosques", mosqueId, "students", id)));
  } catch (err) {
    handleFirestoreError(err, OperationType.DELETE, path);
  }
}

// --- Attendance (Scoped Per Mosque, Zero Contention) ---

export type DayRow = {
  id: string;
  student_id: string;
  full_name: string;
  created_at: string;
  recorded_by_name?: string;
  recorded_by_username?: string;
};

function mapDayAttendanceSnap(snap: QuerySnapshot<DocumentData>): DayRow[] {
  return snap.docs
    .map((d) => {
      const data = d.data();
      const email = String(data["recorded_by_email"] ?? "");
      return {
        id: d.id,
        student_id: String(data["student_id"] ?? ""),
        full_name: String(data["student_name"] ?? ""),
        created_at: toIsoString(data["createdAt"]),
        recorded_by_name: String(data["recorded_by_name"] ?? "غير معروف"),
        ...(email ? { recorded_by_username: deriveUsernameFromEmail(email) } : {}),
      };
    })
    .sort((a, b) => b.created_at.localeCompare(a.created_at));
}

export async function fetchDayAttendanceFirestore(
  mosqueId: string,
  date: string,
): Promise<DayRow[]> {
  const path = `mosques/${mosqueId}/attendance`;
  try {
    return await readQueryCacheFirstThenSync({
      syncKey: `attendance:${mosqueId}:${date}`,
      queryKey: ["attendance", mosqueId, date],
      firestoreQuery: query(
        collection(db, "mosques", mosqueId, "attendance"),
        where("attended_on", "==", date),
      ),
      mapSnap: mapDayAttendanceSnap,
    });
  } catch (err) {
    handleFirestoreError(err, OperationType.LIST, path);
  }
}

export async function fetchStudentAttendanceFirestore(
  mosqueId: string,
  studentId: string,
): Promise<AttendanceRow[]> {
  const path = `mosques/${mosqueId}/attendance`;
  try {
    const snap = await getDocs(
      query(
        collection(db, "mosques", mosqueId, "attendance"),
        where("student_id", "==", studentId),
      ),
    );
    return snap.docs
      .map((d) => {
        const data = d.data();
        return {
          id: d.id,
          student_id: String(data["student_id"] ?? studentId),
          attended_on: String(data["attended_on"] ?? ""),
          created_at: toIsoString(data["createdAt"]),
        };
      })
      .sort((a, b) => b.attended_on.localeCompare(a.attended_on));
  } catch (err) {
    handleFirestoreError(err, OperationType.LIST, path);
  }
}

export async function fetchAllAttendanceFirestore(
  mosqueId: string,
  from?: string,
  to?: string,
): Promise<AttendanceRow[]> {
  const path = `mosques/${mosqueId}/attendance`;
  try {
    const snap = await getDocs(
      query(collection(db, "mosques", mosqueId, "attendance"), orderBy("attended_on")),
    );
    return snap.docs
      .map((d) => {
        const data = d.data();
        return {
          id: d.id,
          student_id: String(data["student_id"] ?? ""),
          attended_on: String(data["attended_on"] ?? ""),
          created_at: toIsoString(data["createdAt"]),
        };
      })
      .filter((r) => (!from || r.attended_on >= from) && (!to || r.attended_on <= to));
  } catch (err) {
    handleFirestoreError(err, OperationType.LIST, path);
  }
}

export type RecordAttendanceResult =
  { status: "recorded" } | { status: "duplicate"; recordedByName: string };

export async function recordAttendanceFirestore(
  qc: QueryClient,
  mosqueId: string,
  student: Student,
  date: string,
): Promise<RecordAttendanceResult> {
  const caller = await resolveCallerProfile();
  await assertMosqueTeacherEntryAllowed(mosqueId, caller.role, qc);

  const docId = attendanceDocId(date, student.id);
  const path = `mosques/${mosqueId}/attendance/${docId}`;
  const ref = doc(db, "mosques", mosqueId, "attendance", docId);

  const cachedDay = qc.getQueryData<DayRow[]>(["attendance", mosqueId, date]);
  const cachedDayMatch = cachedDay?.find((r) => r.id === docId || r.student_id === student.id);
  if (cachedDayMatch) {
    if (cachedDayMatch.recorded_by_name?.trim()) {
      return {
        status: "duplicate",
        recordedByName: formatAttendanceRecorderLabel(cachedDayMatch.recorded_by_name),
      };
    }
    const existingSnap = await getDoc(ref).catch(() => null);
    return {
      status: "duplicate",
      recordedByName: formatAttendanceRecorderLabel(existingSnap?.data()?.["recorded_by_name"]),
    };
  }
  const cachedMine = qc.getQueryData<StaffRecordingItem[]>(["my-day-recordings", mosqueId, date]);
  const cachedMineMatch = cachedMine?.find((r) => r.id === docId || r.studentId === student.id);
  if (cachedMineMatch) {
    return {
      status: "duplicate",
      recordedByName: formatAttendanceRecorderLabel(cachedMineMatch.teacherName || caller.name),
    };
  }

  try {
    const nowIso = new Date().toISOString();
    const createdRow: DayRow = {
      id: docId,
      student_id: student.id,
      full_name: student.full_name,
      created_at: nowIso,
      recorded_by_name: caller.name,
      recorded_by_username: caller.username,
    };
    const createdMineRow: StaffRecordingItem = {
      id: docId,
      teacherId: caller.uid,
      teacherUsername: caller.username,
      teacherName: caller.name,
      studentId: student.id,
      studentName: student.full_name,
      attendedOn: date,
      recordedAt: nowIso,
    };

    const attSyncKey = `attendance:${mosqueId}:${date}`;
    const mineSyncKey = `my-day-recordings:${mosqueId}:${date}:${caller.uid}`;
    markLocalMutationPending(attSyncKey);
    markLocalMutationPending(mineSyncKey);

    try {
      const outcome = await commitLocalFirstWrite(
        () =>
          runWithRetry(
            () =>
              setDoc(ref, {
                mosqueId,
                student_id: student.id,
                student_name: student.full_name.slice(0, STAFF_LIMITS.STUDENT_NAME_MAX),
                attended_on: date,
                recorded_by_uid: caller.uid,
                recorded_by_name: caller.name,
                recorded_by_email: caller.email,
                createdAt: serverTimestamp(),
              }),
            2,
          ),
        {
          onDeferredSuccess: () => {
            unmarkLocalMutationPending(attSyncKey);
            unmarkLocalMutationPending(mineSyncKey);
          },
          onDeferredError: async () => {
            unmarkLocalMutationPending(attSyncKey);
            unmarkLocalMutationPending(mineSyncKey);
            const checkSnap = await getDoc(ref).catch(() => null);
            if (checkSnap?.exists()) {
              const snapData = checkSnap.data();
              const realRecorderName = formatAttendanceRecorderLabel(snapData["recorded_by_name"]);
              const realRecorderUid = String(snapData["recorded_by_uid"] ?? "");
              qc.setQueryData<DayRow[]>(["attendance", mosqueId, date], (old) =>
                old
                  ? old.map((row) =>
                      row.id === docId ? { ...row, recorded_by_name: realRecorderName } : row,
                    )
                  : old,
              );
              if (realRecorderUid !== caller.uid) {
                qc.setQueryData<StaffRecordingItem[]>(
                  ["my-day-recordings", mosqueId, date],
                  (old) => (old ? old.filter((row) => row.id !== docId) : old),
                );
              }
              toast.info(`${student.full_name} مسجّل حضوره اليوم مسبقاً (سجّله: ${realRecorderName})`);
              return;
            }
            qc.setQueryData<DayRow[]>(["attendance", mosqueId, date], (old) =>
              old ? old.filter((row) => row.id !== docId) : old,
            );
            qc.setQueryData<StaffRecordingItem[]>(["my-day-recordings", mosqueId, date], (old) =>
              old ? old.filter((row) => row.id !== docId) : old,
            );
            await handleDeferredWriteFailure(
              qc,
              mosqueId,
              caller.role,
              `تعذّر مزامنة حضور ${student.full_name} مع الخادم، حاول مرة أخرى`,
            );
          },
        },
      );
      if (outcome.settled) {
        unmarkLocalMutationPending(attSyncKey);
        unmarkLocalMutationPending(mineSyncKey);
      }
    } catch (writeErr) {
      unmarkLocalMutationPending(attSyncKey);
      unmarkLocalMutationPending(mineSyncKey);
      // Existing doc fails allow update: if false -> check if already recorded today
      const checkSnap = await getDoc(ref).catch(() => null);
      if (checkSnap?.exists()) {
        const recordedByName = formatAttendanceRecorderLabel(checkSnap.data()["recorded_by_name"]);
        return {
          status: "duplicate",
          recordedByName,
        };
      }
      await verifyTeacherEntryNotBlocked(mosqueId, caller.role);
      throw writeErr;
    }

    qc.setQueryData<DayRow[]>(["attendance", mosqueId, date], (old) =>
      old && !old.some((r) => r.id === docId) ? [createdRow, ...old] : old,
    );
    qc.setQueryData<StaffRecordingItem[]>(["my-day-recordings", mosqueId, date], (old) =>
      old && !old.some((r) => r.id === docId) ? [createdMineRow, ...old] : old,
    );
    return { status: "recorded" };
  } catch (err) {
    if (err instanceof ApiError) throw err;
    handleFirestoreError(err, OperationType.CREATE, path);
  }
}

export async function recordAttendanceBulkFirestore(
  qc: QueryClient,
  mosqueId: string,
  studentIds: readonly string[],
  date: string,
): Promise<{ recorded: number; skipped: number }> {
  const caller = await resolveCallerProfile();
  await assertMosqueTeacherEntryAllowed(mosqueId, caller.role);

  const uniqueIds = Array.from(new Set(studentIds.filter(Boolean)));
  if (!uniqueIds.length) return { recorded: 0, skipped: 0 };

  try {
    const cachedStudents = qc.getQueryData<Student[]>(["students", mosqueId]);
    const studentsList = cachedStudents ?? (await fetchStudentsFirestore(mosqueId));
    const studentsById = new Map(studentsList.map((s) => [s.id, s]));

    // Fetch existing attendance for THIS single day in 1 query (instead of N sequential getDocs)
    const daySnap = await getDocs(
      query(
        collection(db, "mosques", mosqueId, "attendance"),
        ...(caller.role === "admin"
          ? [where("attended_on", "==", date)]
          : [where("recorded_by_uid", "==", caller.uid), where("attended_on", "==", date)]),
      ),
    );
    const existingIds = new Set(daySnap.docs.map((d) => d.id));

    const pending: Student[] = [];
    for (const sid of uniqueIds) {
      const student = studentsById.get(sid);
      if (!student) continue;
      const docId = attendanceDocId(date, sid);
      if (!existingIds.has(docId)) {
        pending.push(student);
      }
    }

    let recorded = 0;
    if (pending.length > 0) {
      await runInParallelChunks(pending, CONCURRENT_WRITE_CHUNK_SIZE, async (student) => {
        const docId = attendanceDocId(date, student.id);
        const ref = doc(db, "mosques", mosqueId, "attendance", docId);
        try {
          await runWithRetry(() =>
            setDoc(ref, {
              mosqueId,
              student_id: student.id,
              student_name: student.full_name.slice(0, STAFF_LIMITS.STUDENT_NAME_MAX),
              attended_on: date,
              recorded_by_uid: caller.uid,
              recorded_by_name: caller.name,
              recorded_by_email: caller.email,
              createdAt: serverTimestamp(),
            }),
          );
          recorded += 1;
        } catch (err) {
          const checkSnap = await getDoc(ref).catch(() => null);
          if (!checkSnap?.exists()) throw err;
        }
      });
    }
    return { recorded, skipped: uniqueIds.length - recorded };
  } catch (err) {
    handleFirestoreError(err, OperationType.WRITE, `mosques/${mosqueId}/attendance`);
  }
}

export async function recordStudentPastDatesFirestore(
  mosqueId: string,
  student: Student,
  dates: readonly string[],
  maxDate: string,
): Promise<{ recorded: number; skipped: number }> {
  const caller = await resolveCallerProfile();
  if (caller.role !== "admin") {
    throw new ApiError("تسجيل عدة أيام سابقة متاح للمدير فقط", 403);
  }

  try {
    const existingRows = await fetchStudentAttendanceFirestore(mosqueId, student.id);
    const existingDates = new Set(existingRows.map((r) => r.attended_on));
    const { validDates, skippedCount } = normalizePastAttendanceDates(
      dates,
      maxDate,
      existingDates,
    );

    if (validDates.length > 0) {
      await runInParallelChunks(validDates, CONCURRENT_WRITE_CHUNK_SIZE, (date) => {
        const docId = attendanceDocId(date, student.id);
        return runWithRetry(() =>
          setDoc(doc(db, "mosques", mosqueId, "attendance", docId), {
            mosqueId,
            student_id: student.id,
            student_name: student.full_name.slice(0, STAFF_LIMITS.STUDENT_NAME_MAX),
            attended_on: date,
            recorded_by_uid: caller.uid,
            recorded_by_name: caller.name,
            recorded_by_email: caller.email,
            createdAt: serverTimestamp(),
          }),
        );
      });
    }

    return { recorded: validDates.length, skipped: skippedCount };
  } catch (err) {
    handleFirestoreError(err, OperationType.WRITE, `mosques/${mosqueId}/attendance`);
  }
}

export async function importAttendanceExcelFirestore(
  mosqueId: string,
  entries: ReadonlyArray<{ fullName: string; dates: string[] }>,
): Promise<{
  studentsCreated: number;
  studentsMatched: number;
  attendanceRecorded: number;
  attendanceSkipped: number;
}> {
  const caller = await resolveCallerProfile();
  if (caller.role !== "admin") {
    throw new ApiError("استيراد ملفات الإكسل متاح للمدير فقط", 403);
  }

  const [studentSnap, attendanceSnap] = await Promise.all([
    getDocs(collection(db, "mosques", mosqueId, "students")),
    getDocs(collection(db, "mosques", mosqueId, "attendance")),
  ]);

  const byNorm = new Map<string, { id: string; full_name: string }>();
  for (const d of studentSnap.docs) {
    const data = d.data();
    const fullName = String(data["full_name"] ?? "");
    const norm =
      String(data["normalized_name"] ?? "") || validateStudentDisplayName(fullName).normalized_name;
    if (norm) byNorm.set(norm, { id: d.id, full_name: fullName });
  }

  const existingAttendanceIds = new Set(attendanceSnap.docs.map((d) => d.id));
  const pendingStudents: Array<{
    ref: ReturnType<typeof doc>;
    full_name: string;
    normalized_name: string;
  }> = [];
  let studentsMatched = 0;

  for (const item of entries) {
    const checked = validateStudentDisplayName(item.fullName);
    if (!checked.valid) continue;
    if (byNorm.has(checked.normalized_name)) {
      studentsMatched += 1;
    } else {
      const ref = doc(collection(db, "mosques", mosqueId, "students"));
      byNorm.set(checked.normalized_name, { id: ref.id, full_name: checked.full_name });
      pendingStudents.push({
        ref,
        full_name: checked.full_name,
        normalized_name: checked.normalized_name,
      });
    }
  }

  // Phase 1: Commit all missing students first so exists(/students/...) succeeds in Phase 2
  if (pendingStudents.length > 0) {
    try {
      await runInParallelChunks(pendingStudents, CONCURRENT_WRITE_CHUNK_SIZE, (s) =>
        runWithRetry(() =>
          setDoc(s.ref, {
            mosqueId,
            full_name: s.full_name,
            normalized_name: s.normalized_name,
            createdAt: serverTimestamp(),
            updatedAt: serverTimestamp(),
            createdByUid: caller.uid,
          }),
        ),
      );
    } catch (err) {
      handleFirestoreError(err, OperationType.CREATE, `mosques/${mosqueId}/students`);
    }
  }

  // Phase 2: Commit missing attendance records in bounded parallel chunks with retry
  const pendingAttendance: Array<{
    ref: ReturnType<typeof doc>;
    student_id: string;
    student_name: string;
    attended_on: string;
  }> = [];
  let attendanceSkipped = 0;

  for (const item of entries) {
    const checked = validateStudentDisplayName(item.fullName);
    if (!checked.valid) continue;
    const student = byNorm.get(checked.normalized_name);
    if (!student) continue;

    for (const date of item.dates) {
      if (!STAFF_LIMITS.DATE_PATTERN.test(date)) continue;
      const docId = attendanceDocId(date, student.id);
      if (existingAttendanceIds.has(docId)) {
        attendanceSkipped += 1;
        continue;
      }
      existingAttendanceIds.add(docId);
      pendingAttendance.push({
        ref: doc(db, "mosques", mosqueId, "attendance", docId),
        student_id: student.id,
        student_name: student.full_name.slice(0, STAFF_LIMITS.STUDENT_NAME_MAX),
        attended_on: date,
      });
    }
  }

  if (pendingAttendance.length > 0) {
    try {
      await runInParallelChunks(pendingAttendance, CONCURRENT_WRITE_CHUNK_SIZE, (a) =>
        runWithRetry(() =>
          setDoc(a.ref, {
            mosqueId,
            student_id: a.student_id,
            student_name: a.student_name,
            attended_on: a.attended_on,
            recorded_by_uid: caller.uid,
            recorded_by_name: caller.name,
            recorded_by_email: caller.email,
            createdAt: serverTimestamp(),
          }),
        ),
      );
    } catch (err) {
      handleFirestoreError(err, OperationType.CREATE, `mosques/${mosqueId}/attendance`);
    }
  }

  return {
    studentsCreated: pendingStudents.length,
    studentsMatched,
    attendanceRecorded: pendingAttendance.length,
    attendanceSkipped,
  };
}

export async function deleteAttendanceFirestore(
  mosqueId: string,
  id: string,
  qc?: QueryClient,
): Promise<void> {
  const caller = await resolveCallerProfile();
  await assertMosqueTeacherEntryAllowed(mosqueId, caller.role, qc);
  const path = `mosques/${mosqueId}/attendance/${id}`;
  const prevAttendance = qc
    ? qc.getQueriesData<DayRow[]>({ queryKey: ["attendance", mosqueId] })
    : [];
  const prevMine = qc
    ? qc.getQueriesData<StaffRecordingItem[]>({ queryKey: ["my-day-recordings", mosqueId] })
    : [];
  const prevStudentAttendance = qc
    ? qc.getQueriesData<AttendanceRow[]>({ queryKey: ["student-attendance", mosqueId] })
    : [];

  try {
    await commitLocalFirstWrite(
      () => runWithRetry(() => deleteDoc(doc(db, "mosques", mosqueId, "attendance", id)), 2),
      {
        onDeferredSuccess: () => {},
        onDeferredError: () => {
          if (qc) {
            for (const [key, data] of prevAttendance) {
              qc.setQueryData(key, data);
            }
            for (const [key, data] of prevMine) {
              qc.setQueryData(key, data);
            }
            for (const [key, data] of prevStudentAttendance) {
              qc.setQueryData(key, data);
            }
          }
          void handleDeferredWriteFailure(
            qc,
            mosqueId,
            caller.role,
            "تعذّر حذف الحضور على الخادم، حاول مرة أخرى",
          );
        },
      },
    );
    if (qc) {
      qc.setQueriesData<DayRow[]>({ queryKey: ["attendance", mosqueId] }, (old) =>
        old ? old.filter((r) => r.id !== id) : old,
      );
      qc.setQueriesData<StaffRecordingItem[]>(
        { queryKey: ["my-day-recordings", mosqueId] },
        (old) => (old ? old.filter((r) => r.id !== id) : old),
      );
      qc.setQueriesData<AttendanceRow[]>({ queryKey: ["student-attendance", mosqueId] }, (old) =>
        old ? old.filter((r) => r.id !== id) : old,
      );
    }
  } catch (err) {
    if (err instanceof ApiError) throw err;
    await verifyTeacherEntryNotBlocked(mosqueId, caller.role);
    handleFirestoreError(err, OperationType.DELETE, path);
  }
}

export async function listMyDayRecordingsFirestore(
  mosqueId: string,
  date: string,
): Promise<StaffRecordingItem[]> {
  const caller = await resolveCallerProfile();
  const path = `mosques/${mosqueId}/attendance`;
  try {
    return await readQueryCacheFirstThenSync({
      syncKey: `my-day-recordings:${mosqueId}:${date}:${caller.uid}`,
      queryKey: ["my-day-recordings", mosqueId, date],
      firestoreQuery: query(
        collection(db, "mosques", mosqueId, "attendance"),
        where("recorded_by_uid", "==", caller.uid),
        where("attended_on", "==", date),
      ),
      mapSnap: (snap) =>
        snap.docs
          .map((d) => {
            const data = d.data();
            return {
              id: d.id,
              teacherId: String(data["recorded_by_uid"] ?? caller.uid),
              teacherUsername: deriveUsernameFromEmail(
                String(data["recorded_by_email"] ?? caller.email),
              ),
              teacherName: String(data["recorded_by_name"] ?? caller.name),
              studentId: String(data["student_id"] ?? ""),
              studentName: String(data["student_name"] ?? ""),
              attendedOn: String(data["attended_on"] ?? ""),
              recordedAt: toIsoString(data["createdAt"]),
            };
          })
          .filter((r) => r.attendedOn === date)
          .sort((a, b) => b.recordedAt.localeCompare(a.recordedAt)),
    });
  } catch (err) {
    handleFirestoreError(err, OperationType.LIST, path);
  }
}

export async function listTeacherDayRecordingsFirestore(
  mosqueId: string,
  staffAccountId: string,
  date: string,
): Promise<StaffRecordingItem[]> {
  const path = `mosques/${mosqueId}/attendance`;
  try {
    const [accountSnap, daySnap] = await Promise.all([
      getDoc(doc(db, "staff_accounts", staffAccountId)),
      getDocs(
        query(collection(db, "mosques", mosqueId, "attendance"), where("attended_on", "==", date)),
      ),
    ]);

    const accountData = accountSnap.exists() ? accountSnap.data() : {};
    const targetUid = String(accountData["uid"] ?? "");
    const targetEmail = normalizeEmail(String(accountData["email"] ?? ""));

    return daySnap.docs
      .map((d) => {
        const data = d.data();
        const email = normalizeEmail(String(data["recorded_by_email"] ?? ""));
        return {
          id: d.id,
          teacherId: String(data["recorded_by_uid"] ?? ""),
          teacherUsername: deriveUsernameFromEmail(email),
          teacherName: String(data["recorded_by_name"] ?? ""),
          studentId: String(data["student_id"] ?? ""),
          studentName: String(data["student_name"] ?? ""),
          attendedOn: String(data["attended_on"] ?? date),
          recordedAt: toIsoString(data["createdAt"]),
          _email: email,
        };
      })
      .filter(
        (r) =>
          (targetUid && r.teacherId === targetUid) ||
          (targetEmail && r._email === targetEmail) ||
          r.teacherId === staffAccountId,
      )
      .map(({ _email, ...rest }) => rest)
      .sort((a, b) => b.recordedAt.localeCompare(a.recordedAt));
  } catch (err) {
    handleFirestoreError(err, OperationType.LIST, path);
  }
}

export type { StaffAccount };
