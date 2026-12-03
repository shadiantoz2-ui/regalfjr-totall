import { randomUUID } from "node:crypto";
import { and, asc, desc, eq, gte, inArray, lte, type SQL } from "drizzle-orm";
import {
  computePublicLeaderboard,
  normalizePastAttendanceDates,
  STAFF_LIMITS,
  validateMosqueInput,
  validateStudentDisplayName,
} from "@/lib/firebase/domain";
import type {
  AttendanceRow,
  Mosque,
  MosqueDayAttendanceItem,
  MosqueOverviewItem,
  PlatformOverviewResponse,
  PublicMosqueSummary,
  StaffRecordingItem,
  StaffSessionUser,
  Student,
} from "@/lib/types";
import { isDatabaseConfigured } from "../../db/index.ts";
import {
  appSettings,
  assistantConversations,
  assistantNotes,
  assistantToolLogs,
  attendance,
  mosques,
  staffAccounts,
  students,
} from "../../db/schema.ts";
import { clearSessionUserCache } from "./auth.server.ts";
import { ensureInitialDataSeeded, ensureMosqueDefaultSettings, getDb } from "./db.server.ts";
import {
  createMosqueDatabaseBucket,
  getMemoryStore,
  getMosqueDatabase,
  persistMemoryStore,
} from "./memory-db.server.ts";
import { createSingleflight, TtlCache } from "./request-cache.ts";

const dataSf = createSingleflight();
const leaderboardCache = new TtlCache<{
  mosque: PublicMosqueSummary;
  open: boolean;
  rows: { full_name: string; days: number }[];
}>(10_000, 64);
const settingsPublicCache = new TtlCache<boolean>(10_000, 64);
const settingsEntryCache = new TtlCache<boolean>(2_000, 64);

function invalidateLeaderboardCaches(mosqueId?: string) {
  if (mosqueId) {
    leaderboardCache.delete(mosqueId);
  } else {
    leaderboardCache.clear();
  }
}

export type DayRow = {
  id: string;
  student_id: string;
  full_name: string;
  created_at: string;
  recorded_by_name: string;
  recorded_by_username: string;
};

function makeMosqueSlug(name: string): string {
  const ascii = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  const suffix = randomUUID().slice(0, 6);
  return ascii ? `${ascii.slice(0, 24)}-${suffix}` : `mosque-${suffix}`;
}

export async function listPublicMosques(): Promise<PublicMosqueSummary[]> {
  await ensureInitialDataSeeded();
  if (!isDatabaseConfigured()) {
    const mem = getMemoryStore();
    return Array.from(mem.mosques.values())
      .map((m) => {
        const bucket = mem.mosqueDatabases.get(m.id);
        const resultsPublic = bucket?.appSettings.get("results_public")?.value === "true";
        return {
          id: m.id,
          name: m.name,
          slug: m.slug,
          logoUrl: m.logoUrl,
          resultsPublic,
          createdAt: m.createdAt,
        };
      })
      .sort((a, b) => a.name.localeCompare(b.name, "ar"));
  }

  try {
    const db = getDb();
    const [mosqueRows, settingRows] = await Promise.all([
      db
        .select({
          id: mosques.id,
          name: mosques.name,
          slug: mosques.slug,
          logoUrl: mosques.logoUrl,
          createdAt: mosques.createdAt,
        })
        .from(mosques),
      db
        .select({ mosqueId: appSettings.mosqueId, value: appSettings.value })
        .from(appSettings)
        .where(eq(appSettings.key, "results_public")),
    ]);

    const publicMap = new Map(settingRows.map((s) => [s.mosqueId, s.value === "true"]));
    return mosqueRows
      .map((m) => ({
        id: m.id,
        name: m.name,
        slug: m.slug,
        logoUrl: m.logoUrl,
        resultsPublic: publicMap.get(m.id) ?? false,
        createdAt: m.createdAt,
      }))
      .sort((a, b) => a.name.localeCompare(b.name, "ar"));
  } catch (error) {
    console.error("Failed to list mosques:", error);
    throw new Error("تعذّر تحميل قائمة المساجد", { cause: error });
  }
}

export async function getPublicMosqueById(mosqueId: string): Promise<PublicMosqueSummary | null> {
  if (!mosqueId) return null;
  if (!isDatabaseConfigured()) {
    const mem = getMemoryStore();
    const m = mem.mosques.get(mosqueId);
    if (!m) return null;
    const bucket = mem.mosqueDatabases.get(m.id);
    const resultsPublic = bucket?.appSettings.get("results_public")?.value === "true";
    return {
      id: m.id,
      name: m.name,
      slug: m.slug,
      logoUrl: m.logoUrl,
      resultsPublic,
      createdAt: m.createdAt,
    };
  }

  try {
    const db = getDb();
    const rows = await db
      .select({
        id: mosques.id,
        name: mosques.name,
        slug: mosques.slug,
        logoUrl: mosques.logoUrl,
        createdAt: mosques.createdAt,
      })
      .from(mosques)
      .where(eq(mosques.id, mosqueId))
      .limit(1);
    const m = rows[0];
    if (!m) return null;
    const open = await getResultsPublic(m.id);
    return {
      id: m.id,
      name: m.name,
      slug: m.slug,
      logoUrl: m.logoUrl,
      resultsPublic: open,
      createdAt: m.createdAt,
    };
  } catch (error) {
    console.error("Failed to get mosque:", error);
    throw new Error("تعذّر تحميل بيانات المسجد", { cause: error });
  }
}

export async function createMosque(
  input: { name: string; logoUrl?: string },
  actorId: string,
): Promise<{ ok: true; mosque: Mosque } | { ok: false; error: string; status: number }> {
  const validated = validateMosqueInput(input);
  if (!validated.ok) {
    return { ok: false, error: validated.error, status: 400 };
  }

  const nowIso = new Date().toISOString();
  const id = randomUUID();
  const slug = makeMosqueSlug(validated.name);

  if (!isDatabaseConfigured()) {
    const mem = getMemoryStore();
    const dup = Array.from(mem.mosques.values()).find(
      (m) => m.normalizedName === validated.normalizedName,
    );
    if (dup) {
      return { ok: false, error: `يوجد مسجد مسجل باسم «${dup.name}» مسبقاً`, status: 409 };
    }
    const mosqueRecord = {
      id,
      name: validated.name,
      normalizedName: validated.normalizedName,
      slug,
      logoUrl: validated.logoUrl,
      createdById: actorId,
      createdAt: nowIso,
      updatedAt: nowIso,
    };
    mem.mosques.set(id, mosqueRecord);
    createMosqueDatabaseBucket(mem, id, actorId);
    persistMemoryStore();
    return {
      ok: true,
      mosque: {
        id,
        name: validated.name,
        slug,
        logoUrl: validated.logoUrl,
        createdAt: nowIso,
        updatedAt: nowIso,
      },
    };
  }

  try {
    const db = getDb();
    const existing = await db
      .select({ id: mosques.id, name: mosques.name })
      .from(mosques)
      .where(eq(mosques.normalizedName, validated.normalizedName))
      .limit(1);
    if (existing[0]) {
      return { ok: false, error: `يوجد مسجد مسجل باسم «${existing[0].name}» مسبقاً`, status: 409 };
    }

    await db.insert(mosques).values({
      id,
      name: validated.name,
      normalizedName: validated.normalizedName,
      slug,
      logoUrl: validated.logoUrl,
      createdById: actorId,
      createdAt: nowIso,
      updatedAt: nowIso,
    });
    await ensureMosqueDefaultSettings(id, actorId);

    return {
      ok: true,
      mosque: {
        id,
        name: validated.name,
        slug,
        logoUrl: validated.logoUrl,
        createdAt: nowIso,
        updatedAt: nowIso,
      },
    };
  } catch (error) {
    console.error("Failed to create mosque:", error);
    throw new Error("تعذّر إنشاء المسجد", { cause: error });
  }
}

export async function updateMosque(
  mosqueId: string,
  patch: { name?: string; logoUrl?: string },
): Promise<{ ok: true; mosque: Mosque } | { ok: false; error: string; status: number }> {
  if (!mosqueId) return { ok: false, error: "معرّف المسجد مطلوب", status: 400 };

  if (!isDatabaseConfigured()) {
    const mem = getMemoryStore();
    const current = mem.mosques.get(mosqueId);
    if (!current) return { ok: false, error: "المسجد غير موجود", status: 404 };

    const validated = validateMosqueInput({
      name: patch.name !== undefined ? patch.name : current.name,
      logoUrl: patch.logoUrl !== undefined ? patch.logoUrl : current.logoUrl,
    });
    if (!validated.ok) return { ok: false, error: validated.error, status: 400 };

    const dup = Array.from(mem.mosques.values()).find(
      (m) => m.id !== mosqueId && m.normalizedName === validated.normalizedName,
    );
    if (dup) {
      return { ok: false, error: `يوجد مسجد مسجل باسم «${dup.name}» مسبقاً`, status: 409 };
    }

    const nowIso = new Date().toISOString();
    const updated = {
      ...current,
      name: validated.name,
      normalizedName: validated.normalizedName,
      logoUrl: validated.logoUrl,
      updatedAt: nowIso,
    };
    mem.mosques.set(mosqueId, updated);
    persistMemoryStore();
    clearSessionUserCache();
    invalidateLeaderboardCaches(mosqueId);
    return {
      ok: true,
      mosque: {
        id: updated.id,
        name: updated.name,
        slug: updated.slug,
        logoUrl: updated.logoUrl,
        createdAt: updated.createdAt,
        updatedAt: updated.updatedAt,
      },
    };
  }

  try {
    const db = getDb();
    const currentRows = await db.select().from(mosques).where(eq(mosques.id, mosqueId)).limit(1);
    const current = currentRows[0];
    if (!current) return { ok: false, error: "المسجد غير موجود", status: 404 };

    const validated = validateMosqueInput({
      name: patch.name !== undefined ? patch.name : current.name,
      logoUrl: patch.logoUrl !== undefined ? patch.logoUrl : current.logoUrl,
    });
    if (!validated.ok) return { ok: false, error: validated.error, status: 400 };

    const dup = await db
      .select({ id: mosques.id, name: mosques.name })
      .from(mosques)
      .where(eq(mosques.normalizedName, validated.normalizedName))
      .limit(1);
    if (dup[0] && dup[0].id !== mosqueId) {
      return { ok: false, error: `يوجد مسجد مسجل باسم «${dup[0].name}» مسبقاً`, status: 409 };
    }

    const nowIso = new Date().toISOString();
    await db
      .update(mosques)
      .set({
        name: validated.name,
        normalizedName: validated.normalizedName,
        logoUrl: validated.logoUrl,
        updatedAt: nowIso,
      })
      .where(eq(mosques.id, mosqueId));

    clearSessionUserCache();
    invalidateLeaderboardCaches(mosqueId);
    return {
      ok: true,
      mosque: {
        id: current.id,
        name: validated.name,
        slug: current.slug,
        logoUrl: validated.logoUrl,
        createdAt: current.createdAt,
        updatedAt: nowIso,
      },
    };
  } catch (error) {
    console.error("Failed to update mosque:", error);
    throw new Error("تعذّر تحديث بيانات المسجد", { cause: error });
  }
}

export async function deleteMosque(mosqueId: string): Promise<boolean> {
  if (!mosqueId) return false;
  if (!isDatabaseConfigured()) {
    const mem = getMemoryStore();
    const existed = mem.mosques.delete(mosqueId);
    if (!existed) return false;
    mem.mosqueDatabases.delete(mosqueId);
    for (const [id, acc] of mem.staffAccounts.entries()) {
      if (acc.mosqueId === mosqueId) mem.staffAccounts.delete(id);
    }
    for (const [convId, conv] of mem.assistantConversations.entries()) {
      if (conv.mosqueId === mosqueId) {
        mem.assistantConversations.delete(convId);
        mem.assistantMessages.delete(convId);
      }
    }
    for (const [noteId, note] of mem.assistantNotes.entries()) {
      if (note.mosqueId === mosqueId) mem.assistantNotes.delete(noteId);
    }
    persistMemoryStore();
    clearSessionUserCache();
    settingsPublicCache.delete(mosqueId);
    settingsEntryCache.delete(mosqueId);
    invalidateLeaderboardCaches(mosqueId);
    return true;
  }

  try {
    const db = getDb();
    const deleted = await db
      .delete(mosques)
      .where(eq(mosques.id, mosqueId))
      .returning({ id: mosques.id });
    if (deleted.length > 0) {
      clearSessionUserCache();
      settingsPublicCache.delete(mosqueId);
      settingsEntryCache.delete(mosqueId);
      invalidateLeaderboardCaches(mosqueId);
    }
    return deleted.length > 0;
  } catch (error) {
    console.error("Failed to delete mosque:", error);
    throw new Error("تعذّر حذف المسجد", { cause: error });
  }
}

export async function getPlatformOverviewForDate(date: string): Promise<PlatformOverviewResponse> {
  if (!STAFF_LIMITS.DATE_PATTERN.test(date)) {
    throw new Error("تاريخ غير صالح");
  }

  if (!isDatabaseConfigured()) {
    const mem = getMemoryStore();
    const mosqueList = Array.from(mem.mosques.values()).sort((a, b) =>
      a.name.localeCompare(b.name, "ar"),
    );

    const items: MosqueOverviewItem[] = [];
    let totalStudents = 0;
    let totalTeachers = 0;
    let totalSubAdmins = 0;
    let totalAttendanceOnDate = 0;

    for (const m of mosqueList) {
      const bucket = createMosqueDatabaseBucket(mem, m.id, null);
      const resultsPublic = bucket.appSettings.get("results_public")?.value === "true";
      const teacherEntryEnabled =
        bucket.appSettings.get("teacher_entry_enabled")?.value !== "false";
      const studentsCount = bucket.students.size;

      let teachersCount = 0;
      let subAdminsCount = 0;
      for (const acc of mem.staffAccounts.values()) {
        if (acc.mosqueId !== m.id || acc.isPrimaryAdmin) continue;
        if (acc.role === "admin") subAdminsCount += 1;
        else teachersCount += 1;
      }

      const attendanceOnDate: MosqueDayAttendanceItem[] = Array.from(bucket.attendance.values())
        .filter((a) => a.attendedOn === date)
        .map((a) => {
          const staff = mem.staffAccounts.get(a.recordedById);
          return {
            id: a.id,
            studentId: a.studentId,
            studentName: a.studentName,
            recordedByName: staff?.name ?? a.recordedByName,
            createdAt: a.createdAt,
          };
        })
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt));

      totalStudents += studentsCount;
      totalTeachers += teachersCount;
      totalSubAdmins += subAdminsCount;
      totalAttendanceOnDate += attendanceOnDate.length;

      items.push({
        mosque: {
          id: m.id,
          name: m.name,
          slug: m.slug,
          logoUrl: m.logoUrl,
          resultsPublic,
          teacherEntryEnabled,
          createdAt: m.createdAt,
          updatedAt: m.updatedAt,
        },
        studentsCount,
        teachersCount,
        subAdminsCount,
        attendanceCountOnDate: attendanceOnDate.length,
        attendanceOnDate,
      });
    }

    return {
      date,
      totals: {
        mosquesCount: items.length,
        studentsCount: totalStudents,
        teachersCount: totalTeachers,
        subAdminsCount: totalSubAdmins,
        attendanceOnDateCount: totalAttendanceOnDate,
      },
      mosques: items,
    };
  }

  try {
    const db = getDb();
    const [mosqueRows, studentRows, staffRows, settingRows, dayAttendanceRows] = await Promise.all([
      db.select().from(mosques),
      db.select({ id: students.id, mosqueId: students.mosqueId }).from(students),
      db
        .select({
          id: staffAccounts.id,
          mosqueId: staffAccounts.mosqueId,
          name: staffAccounts.name,
          role: staffAccounts.role,
          isPrimaryAdmin: staffAccounts.isPrimaryAdmin,
        })
        .from(staffAccounts),
      db.select().from(appSettings),
      db
        .select({
          id: attendance.id,
          mosqueId: attendance.mosqueId,
          studentId: attendance.studentId,
          studentName: attendance.studentName,
          recordedById: attendance.recordedById,
          recordedByName: attendance.recordedByName,
          createdAt: attendance.createdAt,
        })
        .from(attendance)
        .where(eq(attendance.attendedOn, date))
        .orderBy(desc(attendance.createdAt)),
    ]);

    const staffNameMap = new Map(staffRows.map((s) => [s.id, s.name]));
    const items: MosqueOverviewItem[] = [];
    let totalStudents = 0;
    let totalTeachers = 0;
    let totalSubAdmins = 0;
    let totalAttendanceOnDate = 0;

    const sortedMosques = [...mosqueRows].sort((a, b) => a.name.localeCompare(b.name, "ar"));
    for (const m of sortedMosques) {
      const mSettings = settingRows.filter((s) => s.mosqueId === m.id);
      const resultsPublic = mSettings.find((s) => s.key === "results_public")?.value === "true";
      const teacherEntryEnabled =
        mSettings.find((s) => s.key === "teacher_entry_enabled")?.value !== "false";

      const studentsCount = studentRows.filter((s) => s.mosqueId === m.id).length;
      const mStaff = staffRows.filter((a) => a.mosqueId === m.id && !a.isPrimaryAdmin);
      const subAdminsCount = mStaff.filter((a) => a.role === "admin").length;
      const teachersCount = mStaff.filter((a) => a.role !== "admin").length;
      const attendanceOnDate: MosqueDayAttendanceItem[] = dayAttendanceRows
        .filter((a) => a.mosqueId === m.id)
        .map((a) => ({
          id: a.id,
          studentId: a.studentId,
          studentName: a.studentName,
          recordedByName: staffNameMap.get(a.recordedById) ?? a.recordedByName,
          createdAt: a.createdAt,
        }));

      totalStudents += studentsCount;
      totalTeachers += teachersCount;
      totalSubAdmins += subAdminsCount;
      totalAttendanceOnDate += attendanceOnDate.length;

      items.push({
        mosque: {
          id: m.id,
          name: m.name,
          slug: m.slug,
          logoUrl: m.logoUrl,
          resultsPublic,
          teacherEntryEnabled,
          createdAt: m.createdAt,
          updatedAt: m.updatedAt,
        },
        studentsCount,
        teachersCount,
        subAdminsCount,
        attendanceCountOnDate: attendanceOnDate.length,
        attendanceOnDate,
      });
    }

    return {
      date,
      totals: {
        mosquesCount: items.length,
        studentsCount: totalStudents,
        teachersCount: totalTeachers,
        subAdminsCount: totalSubAdmins,
        attendanceOnDateCount: totalAttendanceOnDate,
      },
      mosques: items,
    };
  } catch (error) {
    console.error("Failed to load platform overview:", error);
    throw new Error("تعذّر تحميل إحصائيات المساجد", { cause: error });
  }
}

export async function exportUnifiedMosquesDatabase(): Promise<{
  exportedAt: string;
  mosquesCount: number;
  mosques: Array<{
    id: string;
    name: string;
    slug: string;
    logoUrl: string;
    createdAt: string;
    updatedAt: string;
    settings: { results_public: boolean; teacher_entry_enabled: boolean };
    staff: Array<{
      id: string;
      name: string;
      username: string;
      role: string;
      createdAt: string;
    }>;
    students: Array<{ id: string; full_name: string; created_at: string }>;
    attendance: Array<{
      id: string;
      student_id: string;
      student_name: string;
      attended_on: string;
      recorded_by_name: string;
      created_at: string;
    }>;
  }>;
}> {
  const exportedAt = new Date().toISOString();
  if (!isDatabaseConfigured()) {
    const mem = getMemoryStore();
    const mosqueList = Array.from(mem.mosques.values()).sort((a, b) =>
      a.name.localeCompare(b.name, "ar"),
    );
    const out = mosqueList.map((m) => {
      const bucket = createMosqueDatabaseBucket(mem, m.id, null);
      const staff = Array.from(mem.staffAccounts.values())
        .filter((a) => a.mosqueId === m.id && !a.isPrimaryAdmin)
        .map((a) => ({
          id: a.id,
          name: a.name,
          username: a.username,
          role: a.role,
          createdAt: a.createdAt,
        }));
      const studentsArr = Array.from(bucket.students.values()).map((s) => ({
        id: s.id,
        full_name: s.fullName,
        created_at: s.createdAt,
      }));
      const attendanceArr = Array.from(bucket.attendance.values()).map((a) => ({
        id: a.id,
        student_id: a.studentId,
        student_name: a.studentName,
        attended_on: a.attendedOn,
        recorded_by_name: a.recordedByName,
        created_at: a.createdAt,
      }));
      return {
        id: m.id,
        name: m.name,
        slug: m.slug,
        logoUrl: m.logoUrl,
        createdAt: m.createdAt,
        updatedAt: m.updatedAt,
        settings: {
          results_public: bucket.appSettings.get("results_public")?.value === "true",
          teacher_entry_enabled: bucket.appSettings.get("teacher_entry_enabled")?.value !== "false",
        },
        staff,
        students: studentsArr,
        attendance: attendanceArr,
      };
    });
    return { exportedAt, mosquesCount: out.length, mosques: out };
  }

  const db = getDb();
  const [mosqueRows, staffRows, studentRows, attendanceRows, settingRows] = await Promise.all([
    db.select().from(mosques),
    db
      .select({
        id: staffAccounts.id,
        mosqueId: staffAccounts.mosqueId,
        name: staffAccounts.name,
        username: staffAccounts.username,
        role: staffAccounts.role,
        isPrimaryAdmin: staffAccounts.isPrimaryAdmin,
        createdAt: staffAccounts.createdAt,
      })
      .from(staffAccounts),
    db.select().from(students),
    db.select().from(attendance),
    db.select().from(appSettings),
  ]);

  const sortedMosques = [...mosqueRows].sort((a, b) => a.name.localeCompare(b.name, "ar"));
  const out = sortedMosques.map((m) => {
    const mSettings = settingRows.filter((s) => s.mosqueId === m.id);
    return {
      id: m.id,
      name: m.name,
      slug: m.slug,
      logoUrl: m.logoUrl,
      createdAt: m.createdAt,
      updatedAt: m.updatedAt,
      settings: {
        results_public: mSettings.find((s) => s.key === "results_public")?.value === "true",
        teacher_entry_enabled:
          mSettings.find((s) => s.key === "teacher_entry_enabled")?.value !== "false",
      },
      staff: staffRows
        .filter((a) => a.mosqueId === m.id && !a.isPrimaryAdmin)
        .map((a) => ({
          id: a.id,
          name: a.name,
          username: a.username,
          role: a.role,
          createdAt: a.createdAt,
        })),
      students: studentRows
        .filter((s) => s.mosqueId === m.id)
        .map((s) => ({
          id: s.id,
          full_name: s.fullName,
          created_at: s.createdAt,
        })),
      attendance: attendanceRows
        .filter((a) => a.mosqueId === m.id)
        .map((a) => ({
          id: a.id,
          student_id: a.studentId,
          student_name: a.studentName,
          attended_on: a.attendedOn,
          recorded_by_name: a.recordedByName,
          created_at: a.createdAt,
        })),
    };
  });
  return { exportedAt, mosquesCount: out.length, mosques: out };
}

export async function listStudents(mosqueId: string): Promise<Student[]> {
  return dataSf.run(`students:list:${mosqueId}`, async () => {
    await ensureInitialDataSeeded();
    if (!isDatabaseConfigured()) {
      const bucket = getMosqueDatabase(getMemoryStore(), mosqueId);
      return Array.from(bucket.students.values())
        .map((s) => ({
          id: s.id,
          full_name: s.fullName,
          created_at: s.createdAt,
        }))
        .sort((a, b) => a.full_name.localeCompare(b.full_name, "ar"));
    }
    try {
      const db = getDb();
      const rows = await db
        .select({
          id: students.id,
          full_name: students.fullName,
          created_at: students.createdAt,
        })
        .from(students)
        .where(eq(students.mosqueId, mosqueId));
      return rows.sort((a, b) => a.full_name.localeCompare(b.full_name, "ar"));
    } catch (error) {
      console.error("Failed to list students:", error);
      throw new Error("تعذّر تحميل قائمة الطلاب", { cause: error });
    }
  });
}

export async function addStudent(
  mosqueId: string,
  rawName: string,
  actorId: string,
): Promise<
  | { status: "created"; student: Student }
  | { status: "duplicate"; existing: string; student: Student }
  | { status: "invalid" }
> {
  await ensureInitialDataSeeded();
  const { valid, full_name, normalized_name } = validateStudentDisplayName(rawName);
  if (!valid) return { status: "invalid" };

  if (!isDatabaseConfigured()) {
    const mem = getMemoryStore();
    const bucket = getMosqueDatabase(mem, mosqueId);
    for (const s of bucket.students.values()) {
      if (s.normalizedName === normalized_name) {
        return {
          status: "duplicate",
          existing: s.fullName,
          student: { id: s.id, full_name: s.fullName, created_at: s.createdAt },
        };
      }
    }
    const id = randomUUID();
    const nowIso = new Date().toISOString();
    bucket.students.set(id, {
      id,
      mosqueId,
      fullName: full_name,
      normalizedName: normalized_name,
      createdById: actorId,
      createdAt: nowIso,
      updatedAt: nowIso,
    });
    persistMemoryStore();
    invalidateLeaderboardCaches(mosqueId);
    return { status: "created", student: { id, full_name, created_at: nowIso } };
  }

  try {
    const db = getDb();
    const existingRows = await db
      .select({
        id: students.id,
        full_name: students.fullName,
        created_at: students.createdAt,
      })
      .from(students)
      .where(and(eq(students.mosqueId, mosqueId), eq(students.normalizedName, normalized_name)))
      .limit(1);

    const existing = existingRows[0];
    if (existing) {
      return { status: "duplicate", existing: existing.full_name, student: existing };
    }

    const id = randomUUID();
    const nowIso = new Date().toISOString();
    await db.insert(students).values({
      id,
      mosqueId,
      fullName: full_name,
      normalizedName: normalized_name,
      createdById: actorId,
      createdAt: nowIso,
      updatedAt: nowIso,
    });

    invalidateLeaderboardCaches(mosqueId);
    return { status: "created", student: { id, full_name, created_at: nowIso } };
  } catch (error) {
    console.error("Failed to add student:", error);
    throw new Error("تعذّر إضافة الطالب", { cause: error });
  }
}

export async function addStudentsBulk(
  mosqueId: string,
  rawNames: readonly string[],
  actorId: string,
): Promise<{ created: Student[]; duplicates: string[] }> {
  await ensureInitialDataSeeded();
  const deduped = new Map<string, string>();
  for (const raw of rawNames) {
    const { valid, full_name, normalized_name } = validateStudentDisplayName(raw);
    if (!valid) continue;
    if (!deduped.has(normalized_name)) {
      deduped.set(normalized_name, full_name);
    }
  }
  if (deduped.size === 0) {
    return { created: [], duplicates: [] };
  }

  if (!isDatabaseConfigured()) {
    const mem = getMemoryStore();
    const bucket = getMosqueDatabase(mem, mosqueId);
    const existingSet = new Set(Array.from(bucket.students.values()).map((s) => s.normalizedName));
    const duplicates: string[] = [];
    const created: Student[] = [];
    const nowIso = new Date().toISOString();
    for (const [norm, fullName] of deduped.entries()) {
      if (existingSet.has(norm)) {
        duplicates.push(fullName);
        continue;
      }
      const id = randomUUID();
      bucket.students.set(id, {
        id,
        mosqueId,
        fullName,
        normalizedName: norm,
        createdById: actorId,
        createdAt: nowIso,
        updatedAt: nowIso,
      });
      created.push({ id, full_name: fullName, created_at: nowIso });
    }
    if (created.length > 0) {
      persistMemoryStore();
      invalidateLeaderboardCaches(mosqueId);
    }
    return { created, duplicates };
  }

  try {
    const db = getDb();
    const normKeys = Array.from(deduped.keys());
    const existingRows = await db
      .select({ normalizedName: students.normalizedName })
      .from(students)
      .where(and(eq(students.mosqueId, mosqueId), inArray(students.normalizedName, normKeys)));

    const existingSet = new Set(existingRows.map((r) => r.normalizedName));
    const duplicates: string[] = [];
    const toInsert: Array<typeof students.$inferInsert> = [];
    const createdStudents: Student[] = [];
    const nowIso = new Date().toISOString();

    for (const [norm, fullName] of deduped.entries()) {
      if (existingSet.has(norm)) {
        duplicates.push(fullName);
        continue;
      }
      const id = randomUUID();
      toInsert.push({
        id,
        mosqueId,
        fullName,
        normalizedName: norm,
        createdById: actorId,
        createdAt: nowIso,
        updatedAt: nowIso,
      });
      createdStudents.push({ id, full_name: fullName, created_at: nowIso });
    }

    if (toInsert.length > 0) {
      await db
        .insert(students)
        .values(toInsert)
        .onConflictDoNothing({
          target: [students.mosqueId, students.normalizedName],
        });
      invalidateLeaderboardCaches(mosqueId);
    }

    return { created: createdStudents, duplicates };
  } catch (error) {
    console.error("Failed to add students in bulk:", error);
    throw new Error("تعذّر إضافة قائمة الطلاب", { cause: error });
  }
}

export async function renameStudent(
  mosqueId: string,
  id: string,
  rawName: string,
): Promise<
  { status: "renamed" } | { status: "duplicate"; existing: string } | { status: "invalid" }
> {
  await ensureInitialDataSeeded();
  const { valid, full_name, normalized_name } = validateStudentDisplayName(rawName);
  if (!valid || !id) return { status: "invalid" };

  if (!isDatabaseConfigured()) {
    const mem = getMemoryStore();
    const bucket = getMosqueDatabase(mem, mosqueId);
    const target = bucket.students.get(id);
    if (!target) return { status: "invalid" };
    for (const s of bucket.students.values()) {
      if (s.normalizedName === normalized_name && s.id !== id) {
        return { status: "duplicate", existing: s.fullName };
      }
    }
    const nowIso = new Date().toISOString();
    bucket.students.set(id, {
      ...target,
      fullName: full_name,
      normalizedName: normalized_name,
      updatedAt: nowIso,
    });
    for (const att of bucket.attendance.values()) {
      if (att.studentId === id) {
        att.studentName = full_name;
      }
    }
    persistMemoryStore();
    invalidateLeaderboardCaches(mosqueId);
    return { status: "renamed" };
  }

  try {
    const db = getDb();
    const existingRows = await db
      .select({ id: students.id, full_name: students.fullName })
      .from(students)
      .where(and(eq(students.mosqueId, mosqueId), eq(students.normalizedName, normalized_name)))
      .limit(1);

    const existing = existingRows[0];
    if (existing && existing.id !== id) {
      return { status: "duplicate", existing: existing.full_name };
    }

    const target = await db
      .select({ id: students.id })
      .from(students)
      .where(and(eq(students.id, id), eq(students.mosqueId, mosqueId)))
      .limit(1);
    if (target.length === 0) return { status: "invalid" };

    const nowIso = new Date().toISOString();
    await db.transaction(async (tx) => {
      await tx
        .update(students)
        .set({
          fullName: full_name,
          normalizedName: normalized_name,
          updatedAt: nowIso,
        })
        .where(and(eq(students.id, id), eq(students.mosqueId, mosqueId)));

      await tx
        .update(attendance)
        .set({ studentName: full_name })
        .where(and(eq(attendance.studentId, id), eq(attendance.mosqueId, mosqueId)));
    });

    invalidateLeaderboardCaches(mosqueId);
    return { status: "renamed" };
  } catch (error) {
    console.error("Failed to rename student:", error);
    throw new Error("تعذّر تعديل اسم الطالب", { cause: error });
  }
}

export async function deleteStudent(mosqueId: string, id: string): Promise<boolean> {
  await ensureInitialDataSeeded();
  if (!isDatabaseConfigured()) {
    const mem = getMemoryStore();
    const bucket = getMosqueDatabase(mem, mosqueId);
    const existed = bucket.students.delete(id);
    if (existed) {
      for (const [attId, att] of bucket.attendance.entries()) {
        if (att.studentId === id) bucket.attendance.delete(attId);
      }
      persistMemoryStore();
      invalidateLeaderboardCaches(mosqueId);
    }
    return existed;
  }
  try {
    const db = getDb();
    const deleted = await db
      .delete(students)
      .where(and(eq(students.id, id), eq(students.mosqueId, mosqueId)))
      .returning({ id: students.id });
    if (deleted.length > 0) invalidateLeaderboardCaches(mosqueId);
    return deleted.length > 0;
  } catch (error) {
    console.error("Failed to delete student:", error);
    throw new Error("تعذّر حذف الطالب", { cause: error });
  }
}

export async function listDayAttendance(mosqueId: string, date: string): Promise<DayRow[]> {
  if (!STAFF_LIMITS.DATE_PATTERN.test(date)) return [];
  return dataSf.run(`attendance:day:${mosqueId}:${date}`, async () => {
    await ensureInitialDataSeeded();
    if (!isDatabaseConfigured()) {
      const mem = getMemoryStore();
      const bucket = getMosqueDatabase(mem, mosqueId);
      return Array.from(bucket.attendance.values())
        .filter((a) => a.attendedOn === date)
        .map((a) => {
          const staff = mem.staffAccounts.get(a.recordedById);
          return {
            id: a.id,
            student_id: a.studentId,
            full_name: a.studentName,
            created_at: a.createdAt,
            recorded_by_name: staff?.name ?? a.recordedByName,
            recorded_by_username: staff?.username ?? a.recordedByUsername,
          };
        })
        .sort((a, b) => b.created_at.localeCompare(a.created_at));
    }
    try {
      const db = getDb();
      const rows = await db
        .select({
          id: attendance.id,
          student_id: attendance.studentId,
          full_name: attendance.studentName,
          created_at: attendance.createdAt,
          staffName: staffAccounts.name,
          staffUsername: staffAccounts.username,
          fallbackName: attendance.recordedByName,
          fallbackUsername: attendance.recordedByUsername,
        })
        .from(attendance)
        .leftJoin(staffAccounts, eq(attendance.recordedById, staffAccounts.id))
        .where(and(eq(attendance.mosqueId, mosqueId), eq(attendance.attendedOn, date)))
        .orderBy(desc(attendance.createdAt));

      return rows.map((row) => ({
        id: row.id,
        student_id: row.student_id,
        full_name: row.full_name,
        created_at: row.created_at,
        recorded_by_name: row.staffName ?? row.fallbackName,
        recorded_by_username: row.staffUsername ?? row.fallbackUsername,
      }));
    } catch (error) {
      console.error("Failed to list day attendance:", error);
      throw new Error("تعذّر تحميل حضور اليوم", { cause: error });
    }
  });
}

export async function listStudentAttendance(
  mosqueId: string,
  studentId: string,
): Promise<AttendanceRow[]> {
  if (!studentId) return [];
  await ensureInitialDataSeeded();
  if (!isDatabaseConfigured()) {
    const bucket = getMosqueDatabase(getMemoryStore(), mosqueId);
    return Array.from(bucket.attendance.values())
      .filter((a) => a.studentId === studentId)
      .map((a) => ({
        id: a.id,
        student_id: a.studentId,
        attended_on: a.attendedOn,
        created_at: a.createdAt,
      }))
      .sort((a, b) => b.attended_on.localeCompare(a.attended_on));
  }
  try {
    const db = getDb();
    return await db
      .select({
        id: attendance.id,
        student_id: attendance.studentId,
        attended_on: attendance.attendedOn,
        created_at: attendance.createdAt,
      })
      .from(attendance)
      .where(and(eq(attendance.mosqueId, mosqueId), eq(attendance.studentId, studentId)))
      .orderBy(desc(attendance.attendedOn));
  } catch (error) {
    console.error("Failed to list student attendance:", error);
    throw new Error("تعذّر تحميل سجل حضور الطالب", { cause: error });
  }
}

export async function listAllAttendance(
  mosqueId: string,
  from?: string,
  to?: string,
): Promise<AttendanceRow[]> {
  await ensureInitialDataSeeded();
  if (!isDatabaseConfigured()) {
    const bucket = getMosqueDatabase(getMemoryStore(), mosqueId);
    const hasFrom = Boolean(from && STAFF_LIMITS.DATE_PATTERN.test(from));
    const hasTo = Boolean(to && STAFF_LIMITS.DATE_PATTERN.test(to));
    return Array.from(bucket.attendance.values())
      .filter((a) => (!hasFrom || a.attendedOn >= from!) && (!hasTo || a.attendedOn <= to!))
      .map((a) => ({
        id: a.id,
        student_id: a.studentId,
        attended_on: a.attendedOn,
        created_at: a.createdAt,
      }))
      .sort(
        (a, b) =>
          a.attended_on.localeCompare(b.attended_on) || a.created_at.localeCompare(b.created_at),
      );
  }
  try {
    const db = getDb();
    const filters: SQL[] = [eq(attendance.mosqueId, mosqueId)];
    if (from && STAFF_LIMITS.DATE_PATTERN.test(from)) {
      filters.push(gte(attendance.attendedOn, from));
    }
    if (to && STAFF_LIMITS.DATE_PATTERN.test(to)) {
      filters.push(lte(attendance.attendedOn, to));
    }

    return await db
      .select({
        id: attendance.id,
        student_id: attendance.studentId,
        attended_on: attendance.attendedOn,
        created_at: attendance.createdAt,
      })
      .from(attendance)
      .where(and(...filters))
      .orderBy(asc(attendance.attendedOn), asc(attendance.createdAt));
  } catch (error) {
    console.error("Failed to list all attendance:", error);
    throw new Error("تعذّر تحميل سجلات الحضور", { cause: error });
  }
}

export async function listStaffDayRecordings(
  mosqueId: string,
  staffId: string,
  date: string,
): Promise<StaffRecordingItem[]> {
  if (!staffId || !STAFF_LIMITS.DATE_PATTERN.test(date)) return [];
  return dataSf.run(`attendance:staff:${mosqueId}:${staffId}:${date}`, async () => {
    await ensureInitialDataSeeded();
    if (!isDatabaseConfigured()) {
      const bucket = getMosqueDatabase(getMemoryStore(), mosqueId);
      return Array.from(bucket.attendance.values())
        .filter((a) => a.recordedById === staffId && a.attendedOn === date)
        .map((a) => ({
          id: a.id,
          teacherId: a.recordedById,
          teacherUsername: a.recordedByUsername,
          teacherName: a.recordedByName,
          studentId: a.studentId,
          studentName: a.studentName,
          attendedOn: a.attendedOn,
          recordedAt: a.createdAt,
        }))
        .sort((a, b) => b.recordedAt.localeCompare(a.recordedAt));
    }
    try {
      const db = getDb();
      return await db
        .select({
          id: attendance.id,
          teacherId: attendance.recordedById,
          teacherUsername: attendance.recordedByUsername,
          teacherName: attendance.recordedByName,
          studentId: attendance.studentId,
          studentName: attendance.studentName,
          attendedOn: attendance.attendedOn,
          recordedAt: attendance.createdAt,
        })
        .from(attendance)
        .where(
          and(
            eq(attendance.mosqueId, mosqueId),
            eq(attendance.recordedById, staffId),
            eq(attendance.attendedOn, date),
          ),
        )
        .orderBy(desc(attendance.createdAt));
    } catch (error) {
      console.error("Failed to list staff day recordings:", error);
      throw new Error("تعذّر تحميل تسجيلات الحضور", { cause: error });
    }
  });
}

export async function recordAttendance(
  mosqueId: string,
  studentId: string,
  attendedOn: string,
  actor: StaffSessionUser,
): Promise<{ status: "recorded" | "duplicate" | "not_found" }> {
  if (!STAFF_LIMITS.DATE_PATTERN.test(attendedOn)) {
    throw new Error("تاريخ غير صالح");
  }
  await ensureInitialDataSeeded();

  if (!isDatabaseConfigured()) {
    const mem = getMemoryStore();
    const bucket = getMosqueDatabase(mem, mosqueId);
    const student = bucket.students.get(studentId);
    if (!student) return { status: "not_found" };
    const attId = `${mosqueId}_${attendedOn}_${student.id}`;
    if (bucket.attendance.has(attId)) return { status: "duplicate" };
    bucket.attendance.set(attId, {
      id: attId,
      mosqueId,
      studentId: student.id,
      studentName: student.fullName,
      attendedOn,
      recordedById: actor.id,
      recordedByName: actor.name,
      recordedByUsername: actor.username,
      createdAt: new Date().toISOString(),
    });
    persistMemoryStore();
    invalidateLeaderboardCaches(mosqueId);
    return { status: "recorded" };
  }

  try {
    const db = getDb();
    const foundStudents = await db
      .select({ id: students.id, fullName: students.fullName })
      .from(students)
      .where(and(eq(students.id, studentId), eq(students.mosqueId, mosqueId)))
      .limit(1);

    const target = foundStudents[0];
    if (!target) return { status: "not_found" };

    const nowIso = new Date().toISOString();
    const inserted = await db
      .insert(attendance)
      .values({
        id: `${mosqueId}_${attendedOn}_${target.id}`,
        mosqueId,
        studentId: target.id,
        studentName: target.fullName,
        attendedOn,
        recordedById: actor.id,
        recordedByName: actor.name,
        recordedByUsername: actor.username,
        createdAt: nowIso,
      })
      .onConflictDoNothing({
        target: [attendance.mosqueId, attendance.studentId, attendance.attendedOn],
      })
      .returning({ id: attendance.id });

    if (inserted.length > 0) {
      invalidateLeaderboardCaches(mosqueId);
      return { status: "recorded" };
    }
    return { status: "duplicate" };
  } catch (error) {
    console.error("Failed to record attendance:", error);
    throw new Error("تعذّر تسجيل الحضور", { cause: error });
  }
}

export async function recordAttendanceBulk(
  mosqueId: string,
  studentIds: readonly string[],
  attendedOn: string,
  actor: StaffSessionUser,
): Promise<{ recorded: number; skipped: number }> {
  if (!STAFF_LIMITS.DATE_PATTERN.test(attendedOn)) {
    throw new Error("تاريخ غير صالح");
  }
  const uniqueIds = Array.from(new Set(studentIds.filter(Boolean)));
  if (!uniqueIds.length) return { recorded: 0, skipped: 0 };

  await ensureInitialDataSeeded();

  if (!isDatabaseConfigured()) {
    const mem = getMemoryStore();
    const bucket = getMosqueDatabase(mem, mosqueId);
    const nowIso = new Date().toISOString();
    let recorded = 0;
    let skipped = 0;
    for (const studentId of uniqueIds) {
      const student = bucket.students.get(studentId);
      if (!student) {
        skipped += 1;
        continue;
      }
      const attId = `${mosqueId}_${attendedOn}_${student.id}`;
      if (bucket.attendance.has(attId)) {
        skipped += 1;
        continue;
      }
      bucket.attendance.set(attId, {
        id: attId,
        mosqueId,
        studentId: student.id,
        studentName: student.fullName,
        attendedOn,
        recordedById: actor.id,
        recordedByName: actor.name,
        recordedByUsername: actor.username,
        createdAt: nowIso,
      });
      recorded += 1;
    }
    if (recorded > 0) {
      persistMemoryStore();
      invalidateLeaderboardCaches(mosqueId);
    }
    return { recorded, skipped };
  }

  try {
    const db = getDb();
    const foundStudents = await db
      .select({ id: students.id, fullName: students.fullName })
      .from(students)
      .where(and(eq(students.mosqueId, mosqueId), inArray(students.id, uniqueIds)));

    const studentMap = new Map(foundStudents.map((s) => [s.id, s.fullName]));
    const nowIso = new Date().toISOString();

    const toInsert: Array<typeof attendance.$inferInsert> = [];
    let missingCount = 0;
    for (const studentId of uniqueIds) {
      const fullName = studentMap.get(studentId);
      if (!fullName) {
        missingCount += 1;
        continue;
      }
      toInsert.push({
        id: `${mosqueId}_${attendedOn}_${studentId}`,
        mosqueId,
        studentId,
        studentName: fullName,
        attendedOn,
        recordedById: actor.id,
        recordedByName: actor.name,
        recordedByUsername: actor.username,
        createdAt: nowIso,
      });
    }

    if (toInsert.length === 0) {
      return { recorded: 0, skipped: uniqueIds.length };
    }

    const inserted = await db
      .insert(attendance)
      .values(toInsert)
      .onConflictDoNothing()
      .returning({ id: attendance.id });

    const recorded = inserted.length;
    if (recorded > 0) invalidateLeaderboardCaches(mosqueId);
    const skipped = missingCount + (toInsert.length - recorded);
    return { recorded, skipped };
  } catch (error) {
    console.error("Failed to record bulk attendance:", error);
    throw new Error("تعذّر تسجيل الحضور الجماعي", { cause: error });
  }
}

export async function recordStudentPastDates(
  mosqueId: string,
  studentId: string,
  dates: readonly string[],
  maxDate: string,
  actor: StaffSessionUser,
): Promise<{ recorded: number; skipped: number }> {
  await ensureInitialDataSeeded();

  if (!isDatabaseConfigured()) {
    const mem = getMemoryStore();
    const bucket = getMosqueDatabase(mem, mosqueId);
    const student = bucket.students.get(studentId);
    if (!student) {
      throw new Error("الطالب غير موجود");
    }
    const existingSet = new Set(
      Array.from(bucket.attendance.values())
        .filter((a) => a.studentId === student.id)
        .map((a) => a.attendedOn),
    );
    const { validDates, skippedCount } = normalizePastAttendanceDates(dates, maxDate, existingSet);
    if (!validDates.length) return { recorded: 0, skipped: skippedCount };
    const nowIso = new Date().toISOString();
    let recorded = 0;
    for (const attendedOn of validDates) {
      const attId = `${mosqueId}_${attendedOn}_${student.id}`;
      if (bucket.attendance.has(attId)) continue;
      bucket.attendance.set(attId, {
        id: attId,
        mosqueId,
        studentId: student.id,
        studentName: student.fullName,
        attendedOn,
        recordedById: actor.id,
        recordedByName: actor.name,
        recordedByUsername: actor.username,
        createdAt: nowIso,
      });
      recorded += 1;
    }
    if (recorded > 0) {
      persistMemoryStore();
      invalidateLeaderboardCaches(mosqueId);
    }
    return { recorded, skipped: skippedCount + (validDates.length - recorded) };
  }

  try {
    const db = getDb();
    const studentRows = await db
      .select({ id: students.id, fullName: students.fullName })
      .from(students)
      .where(and(eq(students.id, studentId), eq(students.mosqueId, mosqueId)))
      .limit(1);

    const student = studentRows[0];
    if (!student) {
      throw new Error("الطالب غير موجود");
    }

    const existing = await db
      .select({ attendedOn: attendance.attendedOn })
      .from(attendance)
      .where(and(eq(attendance.mosqueId, mosqueId), eq(attendance.studentId, student.id)));

    const existingSet = new Set(existing.map((r) => r.attendedOn));
    const { validDates, skippedCount } = normalizePastAttendanceDates(dates, maxDate, existingSet);
    if (!validDates.length) return { recorded: 0, skipped: skippedCount };

    const nowIso = new Date().toISOString();
    const values: Array<typeof attendance.$inferInsert> = validDates.map((attendedOn) => ({
      id: `${mosqueId}_${attendedOn}_${student.id}`,
      mosqueId,
      studentId: student.id,
      studentName: student.fullName,
      attendedOn,
      recordedById: actor.id,
      recordedByName: actor.name,
      recordedByUsername: actor.username,
      createdAt: nowIso,
    }));

    const inserted = await db
      .insert(attendance)
      .values(values)
      .onConflictDoNothing()
      .returning({ id: attendance.id });

    if (inserted.length > 0) invalidateLeaderboardCaches(mosqueId);
    return { recorded: inserted.length, skipped: skippedCount + (values.length - inserted.length) };
  } catch (error) {
    if (error instanceof Error && error.message === "الطالب غير موجود") {
      throw error;
    }
    console.error("Failed to record student past dates:", error);
    throw new Error("تعذّر تسجيل الأيام السابقة", { cause: error });
  }
}

export type ExcelImportEntryInput = {
  fullName: string;
  dates: string[];
};

export type ExcelImportResult = {
  studentsCreated: number;
  studentsMatched: number;
  attendanceRecorded: number;
  attendanceSkipped: number;
};

export async function importAttendanceFromExcel(
  mosqueId: string,
  rawEntries: readonly ExcelImportEntryInput[],
  actor: StaffSessionUser,
): Promise<ExcelImportResult> {
  await ensureInitialDataSeeded();

  const dedupedByNorm = new Map<string, { fullName: string; dates: Set<string> }>();
  for (const item of rawEntries.slice(0, 5000)) {
    const { valid, full_name, normalized_name } = validateStudentDisplayName(item.fullName ?? "");
    if (!valid) continue;

    let entry = dedupedByNorm.get(normalized_name);
    if (!entry) {
      entry = { fullName: full_name, dates: new Set<string>() };
      dedupedByNorm.set(normalized_name, entry);
    }

    if (Array.isArray(item.dates)) {
      for (const d of item.dates) {
        const cleanDate = typeof d === "string" ? d.trim() : "";
        if (STAFF_LIMITS.DATE_PATTERN.test(cleanDate)) {
          entry.dates.add(cleanDate);
        }
      }
    }
  }

  if (dedupedByNorm.size === 0) {
    return {
      studentsCreated: 0,
      studentsMatched: 0,
      attendanceRecorded: 0,
      attendanceSkipped: 0,
    };
  }

  if (!isDatabaseConfigured()) {
    const mem = getMemoryStore();
    const bucket = getMosqueDatabase(mem, mosqueId);
    const nowIso = new Date().toISOString();
    const byNorm = new Map<string, { id: string; fullName: string }>();
    for (const s of bucket.students.values()) {
      byNorm.set(s.normalizedName, { id: s.id, fullName: s.fullName });
    }
    let studentsCreated = 0;
    let studentsMatched = 0;
    for (const [norm, entry] of dedupedByNorm.entries()) {
      if (byNorm.has(norm)) {
        studentsMatched += 1;
        continue;
      }
      const id = randomUUID();
      bucket.students.set(id, {
        id,
        mosqueId,
        fullName: entry.fullName,
        normalizedName: norm,
        createdById: actor.id,
        createdAt: nowIso,
        updatedAt: nowIso,
      });
      byNorm.set(norm, { id, fullName: entry.fullName });
      studentsCreated += 1;
    }

    let attendanceRecorded = 0;
    let attendanceSkipped = 0;
    for (const [norm, entry] of dedupedByNorm.entries()) {
      const studentRow = byNorm.get(norm);
      if (!studentRow) continue;
      for (const attendedOn of entry.dates) {
        const attId = `${mosqueId}_${attendedOn}_${studentRow.id}`;
        if (bucket.attendance.has(attId)) {
          attendanceSkipped += 1;
          continue;
        }
        bucket.attendance.set(attId, {
          id: attId,
          mosqueId,
          studentId: studentRow.id,
          studentName: studentRow.fullName,
          attendedOn,
          recordedById: actor.id,
          recordedByName: actor.name,
          recordedByUsername: actor.username,
          createdAt: nowIso,
        });
        attendanceRecorded += 1;
      }
    }
    if (studentsCreated > 0 || attendanceRecorded > 0) {
      persistMemoryStore();
      invalidateLeaderboardCaches(mosqueId);
    }
    return { studentsCreated, studentsMatched, attendanceRecorded, attendanceSkipped };
  }

  try {
    const db = getDb();
    const normKeys = Array.from(dedupedByNorm.keys());
    const nowIso = new Date().toISOString();

    const result = await db.transaction(async (tx) => {
      const existingStudents = new Map<string, { id: string; fullName: string }>();
      for (let i = 0; i < normKeys.length; i += 400) {
        const chunk = normKeys.slice(i, i + 400);
        const rows = await tx
          .select({
            id: students.id,
            fullName: students.fullName,
            normalizedName: students.normalizedName,
          })
          .from(students)
          .where(and(eq(students.mosqueId, mosqueId), inArray(students.normalizedName, chunk)));
        for (const r of rows) {
          existingStudents.set(r.normalizedName, { id: r.id, fullName: r.fullName });
        }
      }

      const toCreateStudents: Array<typeof students.$inferInsert> = [];
      let studentsMatched = 0;

      for (const [norm, entry] of dedupedByNorm.entries()) {
        if (existingStudents.has(norm)) {
          studentsMatched += 1;
          continue;
        }
        const id = randomUUID();
        toCreateStudents.push({
          id,
          mosqueId,
          fullName: entry.fullName,
          normalizedName: norm,
          createdById: actor.id,
          createdAt: nowIso,
          updatedAt: nowIso,
        });
      }

      let studentsCreated = 0;
      if (toCreateStudents.length > 0) {
        for (let i = 0; i < toCreateStudents.length; i += 200) {
          const chunk = toCreateStudents.slice(i, i + 200);
          const inserted = await tx
            .insert(students)
            .values(chunk)
            .onConflictDoNothing({ target: [students.mosqueId, students.normalizedName] })
            .returning({
              id: students.id,
              fullName: students.fullName,
              normalizedName: students.normalizedName,
            });
          studentsCreated += inserted.length;
          for (const r of inserted) {
            existingStudents.set(r.normalizedName, { id: r.id, fullName: r.fullName });
          }
        }

        const unresolvedNorms = normKeys.filter((k) => !existingStudents.has(k));
        for (let i = 0; i < unresolvedNorms.length; i += 400) {
          const chunk = unresolvedNorms.slice(i, i + 400);
          const rows = await tx
            .select({
              id: students.id,
              fullName: students.fullName,
              normalizedName: students.normalizedName,
            })
            .from(students)
            .where(and(eq(students.mosqueId, mosqueId), inArray(students.normalizedName, chunk)));
          for (const r of rows) {
            existingStudents.set(r.normalizedName, { id: r.id, fullName: r.fullName });
          }
        }
      }

      const attendanceValues: Array<typeof attendance.$inferInsert> = [];
      for (const [norm, entry] of dedupedByNorm.entries()) {
        const studentRow = existingStudents.get(norm);
        if (!studentRow) continue;
        for (const attendedOn of entry.dates) {
          attendanceValues.push({
            id: `${mosqueId}_${attendedOn}_${studentRow.id}`,
            mosqueId,
            studentId: studentRow.id,
            studentName: studentRow.fullName,
            attendedOn,
            recordedById: actor.id,
            recordedByName: actor.name,
            recordedByUsername: actor.username,
            createdAt: nowIso,
          });
        }
      }

      let attendanceRecorded = 0;
      if (attendanceValues.length > 0) {
        for (let i = 0; i < attendanceValues.length; i += 300) {
          const chunk = attendanceValues.slice(i, i + 300);
          const inserted = await tx
            .insert(attendance)
            .values(chunk)
            .onConflictDoNothing({
              target: [attendance.mosqueId, attendance.studentId, attendance.attendedOn],
            })
            .returning({ id: attendance.id });
          attendanceRecorded += inserted.length;
        }
      }

      const attendanceSkipped = attendanceValues.length - attendanceRecorded;
      return {
        studentsCreated,
        studentsMatched,
        attendanceRecorded,
        attendanceSkipped,
      };
    });

    if (result.studentsCreated > 0 || result.attendanceRecorded > 0) {
      invalidateLeaderboardCaches(mosqueId);
    }
    return result;
  } catch (error) {
    console.error("Failed to import Excel attendance:", error);
    throw new Error("تعذّر استيراد بيانات ملف الإكسل", { cause: error });
  }
}

export async function deleteAttendance(mosqueId: string, id: string): Promise<boolean> {
  await ensureInitialDataSeeded();
  if (!isDatabaseConfigured()) {
    const mem = getMemoryStore();
    const bucket = getMosqueDatabase(mem, mosqueId);
    const deleted = bucket.attendance.delete(id);
    if (deleted) {
      persistMemoryStore();
      invalidateLeaderboardCaches(mosqueId);
    }
    return deleted;
  }
  try {
    const db = getDb();
    const deleted = await db
      .delete(attendance)
      .where(and(eq(attendance.id, id), eq(attendance.mosqueId, mosqueId)))
      .returning({ id: attendance.id });
    if (deleted.length > 0) invalidateLeaderboardCaches(mosqueId);
    return deleted.length > 0;
  } catch (error) {
    console.error("Failed to delete attendance:", error);
    throw new Error("تعذّر إلغاء سجل الحضور", { cause: error });
  }
}

export async function getResultsPublic(mosqueId: string): Promise<boolean> {
  const cached = settingsPublicCache.get(mosqueId);
  if (cached !== undefined) return cached;

  return dataSf.run(`settings:results_public:${mosqueId}`, async () => {
    await ensureInitialDataSeeded();
    if (!isDatabaseConfigured()) {
      const bucket = getMosqueDatabase(getMemoryStore(), mosqueId);
      const val = bucket.appSettings.get("results_public")?.value === "true";
      settingsPublicCache.set(mosqueId, val);
      return val;
    }
    try {
      const db = getDb();
      const rows = await db
        .select({ value: appSettings.value })
        .from(appSettings)
        .where(and(eq(appSettings.mosqueId, mosqueId), eq(appSettings.key, "results_public")))
        .limit(1);
      const val = rows[0]?.value === "true";
      settingsPublicCache.set(mosqueId, val);
      return val;
    } catch (error) {
      console.error("Failed to read results_public setting:", error);
      throw new Error("تعذّر قراءة إعدادات النتائج", { cause: error });
    }
  });
}

export async function setResultsPublic(
  mosqueId: string,
  value: boolean,
  actorId: string,
): Promise<void> {
  await ensureInitialDataSeeded();
  if (!isDatabaseConfigured()) {
    const mem = getMemoryStore();
    const bucket = getMosqueDatabase(mem, mosqueId);
    const nowIso = new Date().toISOString();
    bucket.appSettings.set("results_public", {
      id: `${mosqueId}:results_public`,
      mosqueId,
      key: "results_public",
      value: value ? "true" : "false",
      updatedAt: nowIso,
      updatedById: actorId,
    });
    persistMemoryStore();
    settingsPublicCache.set(mosqueId, value);
    invalidateLeaderboardCaches(mosqueId);
    return;
  }
  try {
    const db = getDb();
    const nowIso = new Date().toISOString();
    const serialized = value ? "true" : "false";
    await db
      .insert(appSettings)
      .values({
        id: `${mosqueId}:results_public`,
        mosqueId,
        key: "results_public",
        value: serialized,
        updatedAt: nowIso,
        updatedById: actorId,
      })
      .onConflictDoUpdate({
        target: appSettings.id,
        set: {
          value: serialized,
          updatedAt: nowIso,
          updatedById: actorId,
        },
      });
    settingsPublicCache.set(mosqueId, value);
    invalidateLeaderboardCaches(mosqueId);
  } catch (error) {
    console.error("Failed to update results_public setting:", error);
    throw new Error("تعذّر تحديث إعدادات النتائج", { cause: error });
  }
}

export async function getTeacherEntryEnabled(mosqueId: string): Promise<boolean> {
  const cached = settingsEntryCache.get(mosqueId);
  if (cached !== undefined) return cached;

  return dataSf.run(`settings:teacher_entry_enabled:${mosqueId}`, async () => {
    await ensureInitialDataSeeded();
    if (!isDatabaseConfigured()) {
      const bucket = getMosqueDatabase(getMemoryStore(), mosqueId);
      const val = bucket.appSettings.get("teacher_entry_enabled")?.value !== "false";
      settingsEntryCache.set(mosqueId, val);
      return val;
    }
    try {
      const db = getDb();
      const rows = await db
        .select({ value: appSettings.value })
        .from(appSettings)
        .where(
          and(eq(appSettings.mosqueId, mosqueId), eq(appSettings.key, "teacher_entry_enabled")),
        )
        .limit(1);
      const val = rows[0]?.value !== "false";
      settingsEntryCache.set(mosqueId, val);
      return val;
    } catch (error) {
      console.error("Failed to read teacher_entry_enabled setting:", error);
      throw new Error("تعذّر قراءة إعدادات إدخال المعلمين", { cause: error });
    }
  });
}

export async function setTeacherEntryEnabled(
  mosqueId: string,
  value: boolean,
  actorId: string,
): Promise<void> {
  await ensureInitialDataSeeded();
  if (!isDatabaseConfigured()) {
    const mem = getMemoryStore();
    const bucket = getMosqueDatabase(mem, mosqueId);
    const nowIso = new Date().toISOString();
    bucket.appSettings.set("teacher_entry_enabled", {
      id: `${mosqueId}:teacher_entry_enabled`,
      mosqueId,
      key: "teacher_entry_enabled",
      value: value ? "true" : "false",
      updatedAt: nowIso,
      updatedById: actorId,
    });
    persistMemoryStore();
    settingsEntryCache.set(mosqueId, value);
    return;
  }
  try {
    const db = getDb();
    const nowIso = new Date().toISOString();
    const serialized = value ? "true" : "false";
    await db
      .insert(appSettings)
      .values({
        id: `${mosqueId}:teacher_entry_enabled`,
        mosqueId,
        key: "teacher_entry_enabled",
        value: serialized,
        updatedAt: nowIso,
        updatedById: actorId,
      })
      .onConflictDoUpdate({
        target: appSettings.id,
        set: {
          value: serialized,
          updatedAt: nowIso,
          updatedById: actorId,
        },
      });
    settingsEntryCache.set(mosqueId, value);
  } catch (error) {
    console.error("Failed to update teacher_entry_enabled setting:", error);
    throw new Error("تعذّر تحديث إعدادات إدخال المعلمين", { cause: error });
  }
}

export async function getPublicLeaderboard(mosqueId: string): Promise<{
  mosque: PublicMosqueSummary;
  open: boolean;
  rows: { full_name: string; days: number }[];
} | null> {
  const cached = leaderboardCache.get(mosqueId);
  if (cached) return cached;

  return dataSf.run(`leaderboard:public:${mosqueId}`, async () => {
    const mosque = await getPublicMosqueById(mosqueId);
    if (!mosque) return null;

    const open = await getResultsPublic(mosqueId);
    if (!open) {
      const closed = { mosque, open: false, rows: [] };
      leaderboardCache.set(mosqueId, closed);
      return closed;
    }

    if (!isDatabaseConfigured()) {
      const bucket = getMosqueDatabase(getMemoryStore(), mosqueId);
      const studentRows = Array.from(bucket.students.values()).map((s) => ({
        id: s.id,
        full_name: s.fullName,
      }));
      const attendanceRows = Array.from(bucket.attendance.values()).map((a) => ({
        student_id: a.studentId,
      }));
      const payload = {
        mosque,
        open: true,
        rows: computePublicLeaderboard(studentRows, attendanceRows),
      };
      leaderboardCache.set(mosqueId, payload);
      return payload;
    }

    try {
      const db = getDb();
      const [studentRows, attendanceRows] = await Promise.all([
        db
          .select({ id: students.id, full_name: students.fullName })
          .from(students)
          .where(eq(students.mosqueId, mosqueId)),
        db
          .select({ student_id: attendance.studentId })
          .from(attendance)
          .where(eq(attendance.mosqueId, mosqueId)),
      ]);

      const payload = {
        mosque,
        open: true,
        rows: computePublicLeaderboard(studentRows, attendanceRows),
      };
      leaderboardCache.set(mosqueId, payload);
      return payload;
    } catch (error) {
      console.error("Failed to compute public leaderboard:", error);
      throw new Error("تعذّر تحميل لوحة النتائج", { cause: error });
    }
  });
}

export async function getAssistantChatMessages(
  userId: string,
  mosqueId?: string | null,
): Promise<unknown[]> {
  const { getAssistantConversationMessages } = await import("./assistant-db.server.ts");
  const res = await getAssistantConversationMessages(userId, undefined, mosqueId);
  return res.messages;
}

export async function upsertAssistantChatMessages(
  userId: string,
  messages: unknown[],
  conversationId?: string | null,
  mosqueId?: string | null,
): Promise<void> {
  const { saveAssistantConversationMessages } = await import("./assistant-db.server.ts");
  await saveAssistantConversationMessages(
    userId,
    conversationId,
    messages as never,
    undefined,
    mosqueId,
  );
}

export async function clearAssistantChatMessages(
  userId: string,
  mosqueId?: string | null,
): Promise<void> {
  const { clearAllAssistantConversations } = await import("./assistant-db.server.ts");
  await clearAllAssistantConversations(userId, mosqueId);
}

// Keep unused imports referenced for drizzle relations tree-shaking safety
void assistantConversations;
void assistantNotes;
void assistantToolLogs;
