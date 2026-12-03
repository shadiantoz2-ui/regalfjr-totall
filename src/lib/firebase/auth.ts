import { getApps, initializeApp } from "firebase/app";
import {
  createUserWithEmailAndPassword,
  getAuth,
  GoogleAuthProvider,
  onAuthStateChanged,
  signInWithEmailAndPassword,
  signInWithPopup,
  signOut as firebaseSignOut,
  updateProfile,
  type User,
} from "firebase/auth";
import { doc, getDoc, serverTimestamp, writeBatch } from "firebase/firestore";
import firebaseConfig from "../../../firebase-applet-config.json";
import { emailToLogin, loginToEmail } from "@/lib/login";
import type { StaffSessionUser } from "@/lib/types";
import { auth, db, handleFirestoreError, OperationType } from "./client";
import {
  emailDocKey,
  normalizeEmail,
  resolveStaffProfileForAccount,
  validateStaffAccountInput,
} from "./domain";

export type ResolvedStaffSession =
  | {
      status: "authorized";
      user: StaffSessionUser;
      bootstrapped?: boolean;
    }
  | {
      status: "unauthorized";
      reason: "unauthenticated" | "not_staff" | "wrong_mosque" | "unverified_email";
      email?: string;
      message?: string;
    };

function getSecondaryCreatorAuth() {
  const creatorApp =
    getApps().find((a) => a.name === "staff-creator") ??
    initializeApp(firebaseConfig, "staff-creator");
  return getAuth(creatorApp);
}

export function deriveUsernameFromEmail(email: string): string {
  const normalized = normalizeEmail(email);
  if (normalized.endsWith("@rijal-alfajr.app")) {
    return emailToLogin(normalized);
  }
  const local = (normalized.split("@")[0] ?? "user").replace(/[^a-z0-9._-]/g, "");
  return local.length >= 2 ? local.slice(0, 48) : normalized;
}

export function waitForFirebaseUser(): Promise<User | null> {
  if (typeof window === "undefined") return Promise.resolve(null);
  if (auth.currentUser) return Promise.resolve(auth.currentUser);
  return new Promise((resolve) => {
    const timer = window.setTimeout(() => {
      unsub();
      resolve(auth.currentUser);
    }, 5_000);
    const unsub = onAuthStateChanged(auth, (user) => {
      window.clearTimeout(timer);
      unsub();
      resolve(user);
    });
  });
}

export async function getFirebaseIdToken(forceRefresh = false): Promise<string | undefined> {
  const user = auth.currentUser ?? (await waitForFirebaseUser());
  if (!user) return undefined;
  return user.getIdToken(forceRefresh);
}

export async function getQuickFirebaseIdToken(): Promise<string | undefined> {
  if (!auth.currentUser) return undefined;
  return auth.currentUser.getIdToken();
}

async function readBootstrapDocViaRest(): Promise<{
  initialized: boolean;
  adminUid: string | null;
} | null> {
  const dbId = encodeURIComponent(firebaseConfig.firestoreDatabaseId || "(default)");
  const url = `https://firestore.googleapis.com/v1/projects/${encodeURIComponent(firebaseConfig.projectId)}/databases/${dbId}/documents/app_settings/bootstrap`;
  const res = await fetch(url);
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`Bootstrap check failed: ${res.status}`);
  const payload = (await res.json()) as {
    fields?: {
      initialized?: { booleanValue?: boolean };
      adminUid?: { stringValue?: string };
    };
  };
  return {
    initialized: Boolean(payload.fields?.initialized?.booleanValue),
    adminUid: payload.fields?.adminUid?.stringValue ?? null,
  };
}

export async function isBootstrapInitialized(): Promise<boolean> {
  try {
    const snap = await getDoc(doc(db, "app_settings", "bootstrap"));
    if (!snap.exists()) return false;
    return Boolean(snap.data()["initialized"]);
  } catch (err) {
    const msg = (err instanceof Error ? err.message : String(err)).toLowerCase();
    if (msg.includes("offline") || msg.includes("unavailable")) {
      const rest = await readBootstrapDocViaRest();
      return Boolean(rest?.initialized);
    }
    throw err;
  }
}

export async function fetchBootstrapAdminUid(): Promise<string | null> {
  try {
    const snap = await getDoc(doc(db, "app_settings", "bootstrap"));
    if (!snap.exists()) return null;
    const uid = snap.data()["adminUid"];
    return typeof uid === "string" && uid ? uid : null;
  } catch {
    return null;
  }
}

async function fetchMosqueMetaForSession(mosqueId: string | null): Promise<{
  mosqueName: string | null;
  mosqueLogoUrl: string | null;
}> {
  if (!mosqueId) return { mosqueName: null, mosqueLogoUrl: null };
  try {
    const snap = await getDoc(doc(db, "mosques", mosqueId));
    if (!snap.exists()) return { mosqueName: null, mosqueLogoUrl: null };
    const data = snap.data();
    return {
      mosqueName: typeof data["name"] === "string" ? data["name"] : null,
      mosqueLogoUrl: typeof data["logoUrl"] === "string" ? data["logoUrl"] : null,
    };
  } catch {
    return { mosqueName: null, mosqueLogoUrl: null };
  }
}

function mapFirebaseAuthError(err: unknown, fallback: string): string {
  const code = typeof err === "object" && err !== null && "code" in err ? String(err.code) : "";
  if (
    code === "auth/invalid-credential" ||
    code === "auth/wrong-password" ||
    code === "auth/user-not-found"
  ) {
    return "اسم المستخدم أو كلمة المرور غير صحيحة";
  }
  if (code === "auth/too-many-requests") {
    return "تم تجاوز الحد المسموح لمحاولات الدخول، انتظر قليلاً ثم حاول مجدداً";
  }
  if (code === "auth/operation-not-allowed") {
    return "الدخول باسم المستخدم وكلمة المرور غير مفعّل في Firebase؛ فعّل مزود Email/Password من إعدادات Firebase";
  }
  if (code === "auth/email-already-in-use") {
    return "هذا الاسم أو البريد مسجّل مسبقاً";
  }
  if (code === "auth/weak-password") {
    return "كلمة المرور ضعيفة، استخدم 6 أحرف على الأقل";
  }
  if (code === "auth/popup-closed-by-user") {
    return "تم إغلاق نافذة تسجيل الدخول عبر Google قبل إتمام العملية";
  }
  if (code === "auth/cancelled-popup-request") {
    return "تم إلغاء نافذة تسجيل الدخول، حاول مجدداً";
  }
  if (code === "auth/popup-blocked") {
    return "حجب المتصفح نافذة تسجيل الدخول، اسمح بالنوافذ المنبثقة ثم حاول مجدداً";
  }
  if (code === "auth/account-exists-with-different-credential") {
    return "هذا البريد الإلكتروني مسجّل بطريقة دخول مختلفة";
  }
  return fallback;
}

function createGoogleAuthProvider(): GoogleAuthProvider {
  const provider = new GoogleAuthProvider();
  provider.setCustomParameters({ prompt: "select_account" });
  return provider;
}

export async function registerInitialAdmin(input: {
  name: string;
  username: string;
  password: string;
}): Promise<StaffSessionUser> {
  const validated = validateStaffAccountInput({
    name: input.name,
    username: input.username,
    password: input.password,
    role: "admin",
    requirePassword: true,
  });
  if (!validated.ok) {
    throw new Error(validated.error);
  }

  const alreadyInitialized = await isBootstrapInitialized();
  if (alreadyInitialized) {
    throw new Error("تم إعداد حساب المدير الأساسي مسبقاً، سجّل الدخول بحسابك");
  }

  let cred;
  try {
    cred = await createUserWithEmailAndPassword(auth, validated.email, input.password);
  } catch (err) {
    throw new Error(mapFirebaseAuthError(err, "تعذّر إنشاء حساب المدير الأساسي"));
  }

  try {
    await updateProfile(cred.user, { displayName: validated.name });

    const accountKey = emailDocKey(validated.email);
    const batch = writeBatch(db);
    batch.set(doc(db, "app_settings", "bootstrap"), {
      initialized: true,
      adminUid: cred.user.uid,
      adminEmail: validated.email,
      createdAt: serverTimestamp(),
    });
    batch.set(doc(db, "staff_accounts", accountKey), {
      name: validated.name,
      email: validated.email,
      username: validated.username,
      role: "admin",
      isPrimaryAdmin: true,
      mosqueId: null,
      uid: cred.user.uid,
      status: "active",
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
      createdByUid: cred.user.uid,
    });
    batch.set(doc(db, "staff_profiles", cred.user.uid), {
      uid: cred.user.uid,
      email: validated.email,
      username: validated.username,
      name: validated.name,
      role: "admin",
      isPrimaryAdmin: true,
      mosqueId: null,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });
    await batch.commit();
  } catch (err) {
    await cred.user.delete().catch(() => {});
    await firebaseSignOut(auth).catch(() => {});
    throw err;
  }

  return {
    id: cred.user.uid,
    name: validated.name,
    username: validated.username,
    email: validated.email,
    firebaseLinked: true,
    role: "admin",
    isPrimaryAdmin: true,
    mosqueId: null,
    mosqueName: null,
    mosqueLogoUrl: null,
  };
}

export async function registerInitialAdminWithGoogle(): Promise<StaffSessionUser> {
  const alreadyInitialized = await isBootstrapInitialized();
  if (alreadyInitialized) {
    throw new Error("تم إعداد حساب المدير الأساسي مسبقاً، سجّل الدخول بحسابك");
  }

  let cred;
  try {
    cred = await signInWithPopup(auth, createGoogleAuthProvider());
  } catch (err) {
    throw new Error(mapFirebaseAuthError(err, "تعذّر تسجيل الدخول عبر Google"));
  }

  const email = cred.user.email ? normalizeEmail(cred.user.email) : "";
  if (!email) {
    await firebaseSignOut(auth).catch(() => {});
    throw new Error("الحساب لا يحتوي على بريد إلكتروني صالح");
  }
  if (!cred.user.emailVerified) {
    await firebaseSignOut(auth).catch(() => {});
    throw new Error("يرجى تأكيد بريدك الإلكتروني في Google قبل المتابعة");
  }

  const initializedAfterPopup = await isBootstrapInitialized();
  if (initializedAfterPopup) {
    const resolved = await resolveAndSyncStaffSession(cred.user);
    if (resolved.status === "authorized") {
      return resolved.user;
    }
    await firebaseSignOut(auth).catch(() => {});
    throw new Error(resolved.message ?? "تم إعداد حساب المدير الأساسي مسبقاً، سجّل الدخول بحسابك");
  }

  const displayName = (cred.user.displayName ?? "").trim() || deriveUsernameFromEmail(email);
  const username = deriveUsernameFromEmail(email);

  try {
    const accountKey = emailDocKey(email);
    const batch = writeBatch(db);
    batch.set(doc(db, "app_settings", "bootstrap"), {
      initialized: true,
      adminUid: cred.user.uid,
      adminEmail: email,
      createdAt: serverTimestamp(),
    });
    batch.set(doc(db, "staff_accounts", accountKey), {
      name: displayName,
      email,
      username,
      role: "admin",
      isPrimaryAdmin: true,
      mosqueId: null,
      uid: cred.user.uid,
      status: "active",
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
      createdByUid: cred.user.uid,
    });
    batch.set(doc(db, "staff_profiles", cred.user.uid), {
      uid: cred.user.uid,
      email,
      username,
      name: displayName,
      role: "admin",
      isPrimaryAdmin: true,
      mosqueId: null,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });
    await batch.commit();
  } catch (err) {
    await firebaseSignOut(auth).catch(() => {});
    throw err;
  }

  return {
    id: cred.user.uid,
    name: displayName,
    username,
    email,
    firebaseLinked: true,
    role: "admin",
    isPrimaryAdmin: true,
    mosqueId: null,
    mosqueName: null,
    mosqueLogoUrl: null,
  };
}

export async function signInStaffWithGoogle(targetMosqueId?: string): Promise<StaffSessionUser> {
  let cred;
  try {
    cred = await signInWithPopup(auth, createGoogleAuthProvider());
  } catch (err) {
    throw new Error(mapFirebaseAuthError(err, "تعذّر تسجيل الدخول عبر Google"));
  }

  const resolved = await resolveAndSyncStaffSession(
    cred.user,
    targetMosqueId ? { targetMosqueId } : undefined,
  );
  if (resolved.status !== "authorized") {
    await firebaseSignOut(auth).catch(() => {});
    throw new Error(resolved.message ?? "هذا الحساب غير مصرح له بالدخول");
  }
  return resolved.user;
}

export async function signInStaffWithCredentials(
  username: string,
  password: string,
  targetMosqueId?: string,
): Promise<StaffSessionUser> {
  const email = loginToEmail(username);
  let cred;
  try {
    cred = await signInWithEmailAndPassword(auth, email, password);
  } catch (err) {
    throw new Error(mapFirebaseAuthError(err, "اسم المستخدم أو كلمة المرور غير صحيحة"));
  }

  const resolved = await resolveAndSyncStaffSession(
    cred.user,
    targetMosqueId ? { targetMosqueId } : undefined,
  );
  if (resolved.status !== "authorized") {
    await firebaseSignOut(auth).catch(() => {});
    throw new Error(resolved.message ?? "هذا الحساب غير مصرح له بالدخول");
  }
  return resolved.user;
}

export async function createManagedStaffAuthUser(input: {
  email: string;
  password: string;
  name: string;
}): Promise<string> {
  const creatorAuth = getSecondaryCreatorAuth();
  try {
    const cred = await createUserWithEmailAndPassword(creatorAuth, input.email, input.password);
    await updateProfile(cred.user, { displayName: input.name }).catch(() => {});
    return cred.user.uid;
  } finally {
    await firebaseSignOut(creatorAuth).catch(() => {});
  }
}

export async function signOutFirebase(): Promise<void> {
  await firebaseSignOut(auth);
}

async function activatePendingGoogleInvite(
  user: User,
  email: string,
): Promise<Record<string, unknown> | null> {
  const accountKey = emailDocKey(email);
  const accountPath = `staff_accounts/${accountKey}`;
  let accountSnap;
  try {
    accountSnap = await getDoc(doc(db, "staff_accounts", accountKey));
  } catch {
    return null;
  }
  if (!accountSnap.exists()) return null;

  const acc = accountSnap.data();
  const status = String(acc["status"] ?? "");
  const uid = String(acc["uid"] ?? "");
  const isPrimaryAdmin = acc["isPrimaryAdmin"] === true;
  const docEmail = normalizeEmail(String(acc["email"] ?? ""));
  const role = acc["role"] === "admin" ? "admin" : acc["role"] === "teacher" ? "teacher" : null;
  const mosqueId =
    typeof acc["mosqueId"] === "string" && acc["mosqueId"].trim() ? acc["mosqueId"].trim() : null;

  if (
    status !== "pending" ||
    uid !== "" ||
    isPrimaryAdmin ||
    docEmail !== email ||
    !role ||
    !mosqueId
  ) {
    return null;
  }

  const name =
    typeof acc["name"] === "string" && acc["name"].trim()
      ? acc["name"].trim()
      : (user.displayName ?? "").trim() || deriveUsernameFromEmail(email);
  const username =
    typeof acc["username"] === "string" && acc["username"].trim()
      ? acc["username"].trim()
      : deriveUsernameFromEmail(email);

  try {
    const batch = writeBatch(db);
    batch.update(doc(db, "staff_accounts", accountKey), {
      uid: user.uid,
      status: "active",
      updatedAt: serverTimestamp(),
    });
    batch.set(doc(db, "staff_profiles", user.uid), {
      uid: user.uid,
      email,
      username,
      name,
      role,
      isPrimaryAdmin: false,
      mosqueId,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });
    await batch.commit();
  } catch (err) {
    handleFirestoreError(err, OperationType.WRITE, accountPath);
  }

  return {
    uid: user.uid,
    email,
    username,
    name,
    role,
    isPrimaryAdmin: false,
    mosqueId,
  };
}

export async function resolveAndSyncStaffSession(
  user: User | null,
  options?: { targetMosqueId?: string },
): Promise<ResolvedStaffSession> {
  if (!user) {
    return { status: "unauthorized", reason: "unauthenticated" };
  }
  const email = user.email ? normalizeEmail(user.email) : "";
  if (!email) {
    return {
      status: "unauthorized",
      reason: "not_staff",
      message: "الحساب لا يحتوي على بريد إلكتروني صالح",
    };
  }

  const profilePath = `staff_profiles/${user.uid}`;
  let profileData: Record<string, unknown> | null = null;
  try {
    const profileSnap = await getDoc(doc(db, "staff_profiles", user.uid));
    if (profileSnap.exists()) {
      profileData = profileSnap.data();
    }
  } catch (err) {
    handleFirestoreError(err, OperationType.GET, profilePath);
  }

  if (!profileData) {
    if (user.emailVerified) {
      profileData = await activatePendingGoogleInvite(user, email);
    } else if (user.providerData.some((p) => p.providerId === "google.com")) {
      return {
        status: "unauthorized",
        reason: "unverified_email",
        email,
        message: "يرجى تأكيد بريدك الإلكتروني في Google قبل تسجيل الدخول",
      };
    }
  }

  const parsed = resolveStaffProfileForAccount(user.uid, email, profileData);
  if (!parsed) {
    return {
      status: "unauthorized",
      reason: "not_staff",
      email,
      message:
        "هذا الحساب غير مسجّل ضمن الطاقم المصرح له، اطلب من المدير إنشاء الحساب من صفحة الإدارة",
    };
  }

  if (
    options?.targetMosqueId &&
    !parsed.isPrimaryAdmin &&
    parsed.mosqueId !== options.targetMosqueId
  ) {
    return {
      status: "unauthorized",
      reason: "wrong_mosque",
      email,
      message: "هذا الحساب تابع لمسجد آخر، لا يمكنك الدخول إلى لوحة هذا المسجد",
    };
  }

  const mosqueMeta = await fetchMosqueMetaForSession(parsed.mosqueId);

  return {
    status: "authorized",
    user: {
      id: user.uid,
      name: parsed.name,
      username: parsed.username,
      email,
      firebaseLinked: true,
      role: parsed.role,
      isPrimaryAdmin: parsed.isPrimaryAdmin,
      mosqueId: parsed.mosqueId,
      mosqueName: mosqueMeta.mosqueName,
      mosqueLogoUrl: mosqueMeta.mosqueLogoUrl,
    },
  };
}

export async function fetchFirebaseAuthState(): Promise<{
  needsSetup: boolean;
  user: StaffSessionUser | null;
}> {
  const [needsSetup, currentUser] = await Promise.all([
    isBootstrapInitialized().then((initialized) => !initialized),
    waitForFirebaseUser(),
  ]);
  if (!currentUser) {
    return { needsSetup, user: null };
  }
  const resolved = await resolveAndSyncStaffSession(currentUser);
  if (resolved.status !== "authorized") {
    return { needsSetup, user: null };
  }
  return { needsSetup, user: resolved.user };
}
