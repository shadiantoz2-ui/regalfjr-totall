import { getApps, initializeApp } from "firebase/app";
import { getAuth, GoogleAuthProvider, signInWithPopup, signOut } from "firebase/auth";
import {
  collection,
  doc,
  getDoc,
  getDocs,
  getFirestore,
  initializeFirestore,
  serverTimestamp,
  setDoc,
  type Firestore,
} from "firebase/firestore";
import firebaseConfig from "../../../firebase-applet-config.json";
import { ApiError } from "@/lib/api-client";
import { cleanDisplayName, normalizeName } from "@/lib/arabic";
import { auth, db, handleFirestoreError, OperationType } from "./client";
import { deriveUsernameFromEmail } from "./auth";
import {
  attendanceDocId,
  computePublicLeaderboard,
  emailDocKey,
  isSafeMosqueLogoUrl,
  isValidStaffEmail,
  MOSQUE_LIMITS,
  normalizeEmail,
  STAFF_LIMITS,
  validateStudentDisplayName,
} from "./domain";
import { CONCURRENT_WRITE_CHUNK_SIZE, runInParallelChunks, runWithRetry } from "./firestore-api";

const LEGACY_FIREBASE_CONFIG = {
  projectId: "gen-lang-client-0680698300",
  appId: "1:582596750735:web:c153f0786357e174c0affa",
  apiKey: "AIzaSyB6RTc5Gozh2NimR6jW_1V3fmqjL8Fk4E8",
  authDomain: "gen-lang-client-0680698300.firebaseapp.com",
  firestoreDatabaseId: "ai-studio-regalfjrtotal-c54b8dab-c363-4824-9836-729474eec81f",
  storageBucket: "gen-lang-client-0680698300.firebasestorage.app",
  messagingSenderId: "582596750735",
} as const;

export type LegacyRecoverySummary = {
  mosquesRestored: number;
  mosquesSkipped: number;
  studentsRestored: number;
  attendanceRestored: number;
  staffRestored: number;
  passwordAccountsSkipped: number;
};

function getLegacyRecoveryClients(): {
  legacyAuth: ReturnType<typeof getAuth>;
  legacyDb: Firestore;
} {
  const existing = getApps().find((a) => a.name === "legacy-recovery");
  const legacyApp = existing ?? initializeApp(LEGACY_FIREBASE_CONFIG, "legacy-recovery");
  try {
    initializeFirestore(
      legacyApp,
      { experimentalForceLongPolling: true },
      LEGACY_FIREBASE_CONFIG.firestoreDatabaseId,
    );
  } catch {
    /* already initialized */
  }
  return {
    legacyAuth: getAuth(legacyApp),
    legacyDb: getFirestore(legacyApp, LEGACY_FIREBASE_CONFIG.firestoreDatabaseId),
  };
}

function mapLegacyAuthError(err: unknown): string {
  const code = typeof err === "object" && err !== null && "code" in err ? String(err.code) : "";
  if (code === "auth/popup-closed-by-user") {
    return "تم إغلاق نافذة التحقق من Google قبل إتمام استعادة البيانات";
  }
  if (code === "auth/popup-blocked") {
    return "حجب المتصفح النافذة المنبثقة، اسمح بالنوافذ المنبثقة ثم حاول مجدداً";
  }
  if (code === "auth/cancelled-popup-request") {
    return "تم إلغاء طلب التحقق، حاول مجدداً";
  }
  if (code === "auth/unauthorized-domain") {
    return "النطاق الحالي غير مصرح به لقراءة القاعدة السابقة";
  }
  return err instanceof Error && err.message ? err.message : "تعذّر الاتصال بقاعدة البيانات السابقة";
}

function sanitizeMosqueSlug(rawSlug: unknown, name: string, id: string): string {
  const str = typeof rawSlug === "string" ? rawSlug.trim() : "";
  if (str.length >= 1 && str.length <= 120) return str;
  const ascii = name
    .trim()
    .toLowerCase()
    .replace(/\s+/g, "-")
    .replace(/[^a-z0-9\u0600-\u06ff-]/g, "")
    .slice(0, 50);
  return (ascii ? `${ascii}-${id.slice(0, 6)}` : `mosque-${id.slice(0, 8)}`).slice(0, 120);
}

export async function restoreFromLegacyDatabaseFirestore(): Promise<LegacyRecoverySummary> {
  if (
    firebaseConfig.projectId === LEGACY_FIREBASE_CONFIG.projectId &&
    firebaseConfig.firestoreDatabaseId === LEGACY_FIREBASE_CONFIG.firestoreDatabaseId
  ) {
    throw new ApiError("التطبيق متصل بالفعل بهذه القاعدة", 400);
  }

  const currentUser = auth.currentUser;
  if (!currentUser) {
    throw new ApiError("سجّل الدخول بحساب المدير الأساسي أولاً", 401);
  }
  const callerEmail = normalizeEmail(currentUser.email ?? "");
  const callerName = (
    currentUser.displayName?.trim() ||
    deriveUsernameFromEmail(callerEmail) ||
    "المدير الأساسي"
  ).slice(0, STAFF_LIMITS.NAME_MAX);

  // Trigger popup immediately inside the user click gesture to prevent browser popup blocking.
  const { legacyAuth, legacyDb } = getLegacyRecoveryClients();
  const provider = new GoogleAuthProvider();
  provider.setCustomParameters({
    prompt: "select_account",
    ...(callerEmail.includes("@") ? { login_hint: callerEmail } : {}),
  });

  try {
    await signInWithPopup(legacyAuth, provider);
  } catch (err) {
    throw new ApiError(mapLegacyAuthError(err), 401);
  }

  try {
    const profileSnap = await getDoc(doc(db, "staff_profiles", currentUser.uid));
    if (
      !profileSnap.exists() ||
      profileSnap.data()["role"] !== "admin" ||
      profileSnap.data()["isPrimaryAdmin"] !== true
    ) {
      throw new ApiError("استعادة البيانات متاحة للمدير الأساسي فقط", 403);
    }

    const [legacyMosquesSnap, legacyStaffSnap] = await Promise.all([
      getDocs(collection(legacyDb, "mosques")),
      getDocs(collection(legacyDb, "staff_accounts")),
    ]);

    if (legacyMosquesSnap.empty) {
      throw new ApiError(
        "لم يتم العثور على مساجد في القاعدة السابقة لهذا الحساب؛ تأكد من اختيار البريد الذي أدخلت به البيانات",
        404,
      );
    }

    let mosquesRestored = 0;
    let mosquesSkipped = 0;
    let studentsRestored = 0;
    let attendanceRestored = 0;
    let staffRestored = 0;
    let passwordAccountsSkipped = 0;

    const validTargetMosqueIds = new Set<string>();

    for (const mDoc of legacyMosquesSnap.docs) {
      const mosqueId = mDoc.id;
      if (!STAFF_LIMITS.ID_PATTERN.test(mosqueId)) continue;

      const mData = mDoc.data();
      const rawName = cleanDisplayName(String(mData["name"] ?? "")).slice(
        0,
        MOSQUE_LIMITS.NAME_MAX,
      );
      const name =
        rawName.length >= MOSQUE_LIMITS.NAME_MIN ? rawName : `مسجد ${mosqueId.slice(0, 6)}`;
      const rawNorm = normalizeName(String(mData["normalizedName"] ?? name)).slice(
        0,
        MOSQUE_LIMITS.NAME_MAX,
      );
      const normalizedName =
        rawNorm.length >= MOSQUE_LIMITS.NAME_MIN ? rawNorm : normalizeName(name);
      const slug = sanitizeMosqueSlug(mData["slug"], name, mosqueId);
      const rawLogo = typeof mData["logoUrl"] === "string" ? mData["logoUrl"].trim() : "";
      const logoUrl = rawLogo && isSafeMosqueLogoUrl(rawLogo) ? rawLogo : "";
      const resultsPublic = Boolean(mData["resultsPublic"]);
      const teacherEntryEnabled = mData["teacherEntryEnabled"] !== false;

      const targetMosqueRef = doc(db, "mosques", mosqueId);
      const existingMosque = await getDoc(targetMosqueRef);
      if (!existingMosque.exists()) {
        try {
          await runWithRetry(() =>
            setDoc(targetMosqueRef, {
              id: mosqueId,
              name,
              normalizedName,
              slug,
              logoUrl,
              resultsPublic,
              teacherEntryEnabled,
              createdByUid: currentUser.uid,
              createdAt: serverTimestamp(),
              updatedAt: serverTimestamp(),
            }),
          );
          mosquesRestored += 1;
        } catch (err) {
          handleFirestoreError(err, OperationType.CREATE, `mosques/${mosqueId}`);
        }
      } else {
        mosquesSkipped += 1;
      }
      validTargetMosqueIds.add(mosqueId);

      // Read legacy students & attendance for this mosque
      const [legacyStudentsSnap, legacyAttSnap, targetStudentsSnap, targetAttSnap] =
        await Promise.all([
          getDocs(collection(legacyDb, "mosques", mosqueId, "students")),
          getDocs(collection(legacyDb, "mosques", mosqueId, "attendance")),
          getDocs(collection(db, "mosques", mosqueId, "students")),
          getDocs(collection(db, "mosques", mosqueId, "attendance")),
        ]);

      const knownStudentMap = new Map<string, string>();
      for (const s of targetStudentsSnap.docs) {
        knownStudentMap.set(s.id, String(s.data()["full_name"] ?? ""));
      }

      const studentsToCreate: Array<{
        id: string;
        full_name: string;
        normalized_name: string;
      }> = [];

      for (const sDoc of legacyStudentsSnap.docs) {
        if (!STAFF_LIMITS.ID_PATTERN.test(sDoc.id)) continue;
        const sData = sDoc.data();
        const checked = validateStudentDisplayName(String(sData["full_name"] ?? ""));
        if (!checked.valid) continue;

        if (!knownStudentMap.has(sDoc.id)) {
          knownStudentMap.set(sDoc.id, checked.full_name);
          studentsToCreate.push({
            id: sDoc.id,
            full_name: checked.full_name,
            normalized_name: checked.normalized_name,
          });
        }
      }

      if (studentsToCreate.length > 0) {
        try {
          await runInParallelChunks(studentsToCreate, CONCURRENT_WRITE_CHUNK_SIZE, (s) =>
            runWithRetry(() =>
              setDoc(doc(db, "mosques", mosqueId, "students", s.id), {
                mosqueId,
                full_name: s.full_name,
                normalized_name: s.normalized_name,
                createdAt: serverTimestamp(),
                updatedAt: serverTimestamp(),
                createdByUid: currentUser.uid,
              }),
            ),
          );
          studentsRestored += studentsToCreate.length;
        } catch (err) {
          handleFirestoreError(err, OperationType.CREATE, `mosques/${mosqueId}/students`);
        }
      }

      const existingAttendanceIds = new Set(targetAttSnap.docs.map((a) => a.id));
      const attendanceToCreate: Array<{
        id: string;
        student_id: string;
        student_name: string;
        attended_on: string;
        recorded_by_name: string;
        recorded_by_email: string;
      }> = [];

      for (const aDoc of legacyAttSnap.docs) {
        const aData = aDoc.data();
        const studentId = String(aData["student_id"] ?? "").trim();
        const attendedOn = String(aData["attended_on"] ?? "").trim();
        if (!STAFF_LIMITS.ID_PATTERN.test(studentId)) continue;
        if (!STAFF_LIMITS.DATE_PATTERN.test(attendedOn)) continue;
        const fallbackStudentName = knownStudentMap.get(studentId);
        if (!fallbackStudentName) continue;

        const docId = attendanceDocId(attendedOn, studentId);
        if (existingAttendanceIds.has(docId)) continue;
        existingAttendanceIds.add(docId);

        const rawStudentName = cleanDisplayName(String(aData["student_name"] ?? "")).slice(
          0,
          STAFF_LIMITS.STUDENT_NAME_MAX,
        );
        const studentName =
          rawStudentName.length >= STAFF_LIMITS.STUDENT_NAME_MIN
            ? rawStudentName
            : fallbackStudentName.slice(0, STAFF_LIMITS.STUDENT_NAME_MAX);

        const recNameRaw = cleanDisplayName(String(aData["recorded_by_name"] ?? "")).slice(
          0,
          STAFF_LIMITS.NAME_MAX,
        );
        const recordedByName = recNameRaw || callerName;

        const recEmailRaw = normalizeEmail(String(aData["recorded_by_email"] ?? "")).slice(
          0,
          STAFF_LIMITS.EMAIL_MAX,
        );
        const recordedByEmail = recEmailRaw.length >= 3 ? recEmailRaw : callerEmail;

        attendanceToCreate.push({
          id: docId,
          student_id: studentId,
          student_name: studentName,
          attended_on: attendedOn,
          recorded_by_name: recordedByName,
          recorded_by_email: recordedByEmail,
        });
      }

      if (attendanceToCreate.length > 0) {
        try {
          await runInParallelChunks(attendanceToCreate, CONCURRENT_WRITE_CHUNK_SIZE, (a) =>
            runWithRetry(() =>
              setDoc(doc(db, "mosques", mosqueId, "attendance", a.id), {
                mosqueId,
                student_id: a.student_id,
                student_name: a.student_name,
                attended_on: a.attended_on,
                recorded_by_uid: currentUser.uid,
                recorded_by_name: a.recorded_by_name,
                recorded_by_email: a.recorded_by_email,
                createdAt: serverTimestamp(),
              }),
            ),
          );
          attendanceRestored += attendanceToCreate.length;
        } catch (err) {
          handleFirestoreError(err, OperationType.CREATE, `mosques/${mosqueId}/attendance`);
        }
      }

      // Sync public_results/latest snapshot for this mosque
      const allStudents = Array.from(knownStudentMap.entries()).map(([id, full_name]) => ({
        id,
        full_name,
      }));
      const allAttendance = [
        ...targetAttSnap.docs.map((d) => ({
          student_id: String(d.data()["student_id"] ?? ""),
        })),
        ...attendanceToCreate.map((a) => ({ student_id: a.student_id })),
      ];
      const rows = computePublicLeaderboard(allStudents, allAttendance);
      await runWithRetry(() =>
        setDoc(doc(db, "mosques", mosqueId, "public_results", "latest"), {
          mosqueId,
          results_public: resultsPublic,
          rows,
          updatedAt: serverTimestamp(),
          updatedByUid: currentUser.uid,
        }),
      ).catch(() => undefined);
    }

    // Restore invited Google staff accounts (non-primary) as pending invites so they activate seamlessly
    for (const accDoc of legacyStaffSnap.docs) {
      const d = accDoc.data();
      if (d["isPrimaryAdmin"] === true) continue;
      const mosqueId = typeof d["mosqueId"] === "string" ? d["mosqueId"].trim() : "";
      if (!mosqueId || !validTargetMosqueIds.has(mosqueId)) continue;

      const email = normalizeEmail(String(d["email"] ?? ""));
      if (!isValidStaffEmail(email)) continue;
      if (email.endsWith("@rijal-alfajr.app")) {
        passwordAccountsSkipped += 1;
        continue;
      }

      const role = d["role"] === "admin" ? "admin" : d["role"] === "teacher" ? "teacher" : null;
      if (!role) continue;

      const name = cleanDisplayName(String(d["name"] ?? "")).slice(0, STAFF_LIMITS.NAME_MAX);
      if (name.length < STAFF_LIMITS.NAME_MIN) continue;

      const username =
        typeof d["username"] === "string" && d["username"].trim().length >= 2
          ? d["username"].trim().slice(0, 64)
          : deriveUsernameFromEmail(email);

      const accountKey = emailDocKey(email);
      const targetAccountRef = doc(db, "staff_accounts", accountKey);
      const existingAcc = await getDoc(targetAccountRef);
      if (existingAcc.exists()) continue;

      try {
        await runWithRetry(() =>
          setDoc(targetAccountRef, {
            name,
            email,
            username,
            role,
            isPrimaryAdmin: false,
            mosqueId,
            uid: "",
            status: "pending",
            createdAt: serverTimestamp(),
            updatedAt: serverTimestamp(),
            createdByUid: currentUser.uid,
          }),
        );
        staffRestored += 1;
      } catch {
        /* continue restoring remaining staff accounts */
      }
    }

    return {
      mosquesRestored,
      mosquesSkipped,
      studentsRestored,
      attendanceRestored,
      staffRestored,
      passwordAccountsSkipped,
    };
  } finally {
    await signOut(legacyAuth).catch(() => {});
  }
}
