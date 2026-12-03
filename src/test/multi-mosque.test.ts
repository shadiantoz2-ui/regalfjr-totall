import { beforeEach, describe, expect, it } from "vitest";
import { validateMosqueInput } from "@/lib/firebase/domain";
import {
  clearSessionUserCache,
  createStaffAccount,
  listStaffAccounts,
  resolveScopedMosqueId,
  setupPrimaryAdmin,
} from "@/lib/server/auth.server";
import {
  addStudent,
  createMosque,
  deleteMosque,
  exportUnifiedMosquesDatabase,
  getPlatformOverviewForDate,
  getPublicLeaderboard,
  getResultsPublic,
  getTeacherEntryEnabled,
  listDayAttendance,
  listStudents,
  recordAttendance,
  setResultsPublic,
  setTeacherEntryEnabled,
} from "@/lib/server/data.server";
import { resetMemoryStoreForTesting } from "@/lib/server/memory-db.server";
import type { StaffSessionUser } from "@/lib/types";

describe("Multi-mosque architecture, isolation, and overview", () => {
  beforeEach(() => {
    resetMemoryStoreForTesting();
    clearSessionUserCache();
  });

  it("validates mosque names and safe logo URLs while rejecting unsafe URLs and duplicate names", async () => {
    expect(validateMosqueInput({ name: "مسجد النور", logoUrl: "javascript:alert(1)" }).ok).toBe(
      false,
    );
    expect(
      validateMosqueInput({
        name: "مسجد النور",
        logoUrl: "data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=",
      }).ok,
    ).toBe(false);
    expect(
      validateMosqueInput({
        name: "مسجد النور",
        logoUrl: "data:image/png;base64,iVBORw0KGgo=",
      }).ok,
    ).toBe(true);

    const adminSetup = await setupPrimaryAdmin({
      name: "المدير الأساسي",
      username: "main_admin",
      password: "Password123!",
    });
    expect(adminSetup.ok).toBe(true);
    if (!adminSetup.ok) return;

    const first = await createMosque({ name: "مسجد الغفران" }, adminSetup.user.id);
    expect(first.ok).toBe(true);

    const dup = await createMosque({ name: "مسجد ألغفران" }, adminSetup.user.id);
    expect(dup.ok).toBe(false);
    if (!dup.ok) {
      expect(dup.status).toBe(409);
    }
  });

  it("isolates students, attendance, settings, staff, and leaderboard strictly per mosque", async () => {
    const adminSetup = await setupPrimaryAdmin({
      name: "المدير الأساسي",
      username: "super_admin",
      password: "Password123!",
    });
    if (!adminSetup.ok) throw new Error("Expected primary admin setup to succeed");
    const primaryAdmin = adminSetup.user;

    const m1Res = await createMosque({ name: "مسجد الفتح" }, primaryAdmin.id);
    const m2Res = await createMosque({ name: "مسجد التقوى" }, primaryAdmin.id);
    if (!m1Res.ok || !m2Res.ok) throw new Error("Expected mosques to be created");
    const mosque1 = m1Res.mosque;
    const mosque2 = m2Res.mosque;

    // Create sub-admin and teacher in Mosque 1, and a teacher in Mosque 2
    const subAdmin1 = await createStaffAccount(primaryAdmin.id, {
      mosqueId: mosque1.id,
      name: "مدير الفتح",
      username: "sub_fath",
      password: "Password123!",
      role: "admin",
    });
    const teacher1 = await createStaffAccount(primaryAdmin.id, {
      mosqueId: mosque1.id,
      name: "معلم الفتح",
      username: "teacher_fath",
      password: "Password123!",
      role: "teacher",
    });
    const teacher2 = await createStaffAccount(primaryAdmin.id, {
      mosqueId: mosque2.id,
      name: "معلم التقوى",
      username: "teacher_taqwa",
      password: "Password123!",
      role: "teacher",
    });

    expect(subAdmin1.ok && teacher1.ok && teacher2.ok).toBe(true);
    if (!subAdmin1.ok || !teacher1.ok || !teacher2.ok) return;

    // Non-primary staff can access their own mosque, but get 403 for another mosque
    const teacher1Session: StaffSessionUser = {
      id: teacher1.account.id,
      name: teacher1.account.name,
      username: teacher1.account.username,
      role: "teacher",
      isPrimaryAdmin: false,
      mosqueId: mosque1.id,
    };

    const allowedScope = await resolveScopedMosqueId(
      new Request("http://127.0.0.1:3000/api/students"),
      teacher1Session,
    );
    expect(allowedScope).toEqual({ ok: true, mosqueId: mosque1.id });

    const forbiddenScope = await resolveScopedMosqueId(
      new Request(`http://127.0.0.1:3000/api/students?mosqueId=${mosque2.id}`),
      teacher1Session,
    );
    expect(forbiddenScope.ok).toBe(false);
    if (!forbiddenScope.ok) {
      expect(forbiddenScope.status).toBe(403);
    }

    // Primary admin must specify a valid mosqueId for single-mosque APIs
    const missingForPrimary = await resolveScopedMosqueId(
      new Request("http://127.0.0.1:3000/api/students"),
      primaryAdmin,
    );
    expect(missingForPrimary.ok).toBe(false);
    if (!missingForPrimary.ok) {
      expect(missingForPrimary.status).toBe(400);
    }

    // Staff lists are isolated per mosque
    const staffM1 = await listStaffAccounts(mosque1.id);
    const staffM2 = await listStaffAccounts(mosque2.id);
    expect(staffM1.map((s) => s.username).sort()).toEqual(["sub_fath", "teacher_fath"]);
    expect(staffM2.map((s) => s.username)).toEqual(["teacher_taqwa"]);

    // Adding the same student name in two different mosques succeeds independently
    const s1 = await addStudent(mosque1.id, "أحمد العلي", primaryAdmin.id);
    const s2 = await addStudent(mosque2.id, "أحمد العلي", primaryAdmin.id);
    expect(s1.status).toBe("created");
    expect(s2.status).toBe("created");
    if (s1.status !== "created" || s2.status !== "created") return;

    const s1Extra = await addStudent(mosque1.id, "بلال الشامي", primaryAdmin.id);
    expect(s1Extra.status).toBe("created");

    expect(await listStudents(mosque1.id)).toHaveLength(2);
    expect(await listStudents(mosque2.id)).toHaveLength(1);

    // Attendance recorded in mosque1 never leaks to mosque2
    const date = "2026-12-02";
    const rec1 = await recordAttendance(mosque1.id, s1.student.id, date, teacher1Session);
    expect(rec1.status).toBe("recorded");

    const dayM1 = await listDayAttendance(mosque1.id, date);
    const dayM2 = await listDayAttendance(mosque2.id, date);
    expect(dayM1).toHaveLength(1);
    expect(dayM1[0]?.full_name).toBe("أحمد العلي");
    expect(dayM2).toHaveLength(0);

    // Settings & public leaderboards are completely isolated
    await setResultsPublic(mosque1.id, true, primaryAdmin.id);
    await setTeacherEntryEnabled(mosque1.id, false, primaryAdmin.id);
    expect(await getResultsPublic(mosque1.id)).toBe(true);
    expect(await getResultsPublic(mosque2.id)).toBe(false);
    expect(await getTeacherEntryEnabled(mosque1.id)).toBe(false);
    expect(await getTeacherEntryEnabled(mosque2.id)).toBe(true);

    const boardM1 = await getPublicLeaderboard(mosque1.id);
    const boardM2 = await getPublicLeaderboard(mosque2.id);
    expect(boardM1?.open).toBe(true);
    expect(boardM1?.rows).toEqual([
      { full_name: "أحمد العلي", days: 1 },
      { full_name: "بلال الشامي", days: 0 },
    ]);
    expect(boardM2?.open).toBe(false);
    expect(boardM2?.rows).toEqual([]);

    // Primary admin overview returns each mosque separately with accurate counts
    const overview = await getPlatformOverviewForDate(date);
    expect(overview.totals).toEqual({
      mosquesCount: 2,
      studentsCount: 3,
      teachersCount: 2,
      subAdminsCount: 1,
      attendanceOnDateCount: 1,
    });
    const ov1 = overview.mosques.find((m) => m.mosque.id === mosque1.id);
    const ov2 = overview.mosques.find((m) => m.mosque.id === mosque2.id);
    expect(ov1?.studentsCount).toBe(2);
    expect(ov1?.teachersCount).toBe(1);
    expect(ov1?.subAdminsCount).toBe(1);
    expect(ov1?.attendanceCountOnDate).toBe(1);
    expect(ov1?.attendanceOnDate[0]?.studentName).toBe("أحمد العلي");

    expect(ov2?.studentsCount).toBe(1);
    expect(ov2?.teachersCount).toBe(1);
    expect(ov2?.subAdminsCount).toBe(0);
    expect(ov2?.attendanceCountOnDate).toBe(0);

    // Unified database export captures all mosques & their separate records
    const exported = await exportUnifiedMosquesDatabase();
    expect(exported.mosquesCount).toBe(2);
    expect(exported.mosques.find((m) => m.id === mosque1.id)?.attendance).toHaveLength(1);
    expect(exported.mosques.find((m) => m.id === mosque2.id)?.students).toHaveLength(1);

    // Deleting mosque1 removes its data without touching mosque2
    expect(await deleteMosque(mosque1.id)).toBe(true);
    const afterDelete = await getPlatformOverviewForDate(date);
    expect(afterDelete.totals.mosquesCount).toBe(1);
    expect(afterDelete.mosques[0]?.mosque.id).toBe(mosque2.id);
  });
});
