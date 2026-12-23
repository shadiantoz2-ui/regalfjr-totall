import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  assistantChatDocId,
  attendanceDocId,
  canDeleteStaffAccount,
  canEditStaffAccount,
  emailDocKey,
  resolveRoleForAccount,
  resolveStaffProfileForAccount,
  STAFF_LIMITS,
  usernameDocKey,
  validateMosqueInput,
  validateStaffAccountInput,
} from "./src/lib/firebase/domain.ts";

const rules = readFileSync(resolve(process.cwd(), "firestore.rules"), "utf8");
const blueprint = JSON.parse(
  readFileSync(resolve(process.cwd(), "firebase-blueprint.json"), "utf8"),
) as {
  entities: Record<string, { properties: Record<string, unknown>; required: string[] }>;
  firestore: Record<string, { entity?: string; schema?: { $ref: string } }>;
};

test("denies all access by default with an explicit global catch-all", () => {
  assert.match(rules, /match \/\{document=\*\*\} \{\s*allow read, write: if false;\s*\}/);
});

test("enforces one-time atomic first-admin bootstrap without any hardcoded email", () => {
  assert.ok(!rules.includes("shadiantoz171@gmail.com"));
  assert.ok(rules.includes("isInitialAdminBootstrap()"));
  assert.ok(rules.includes("!exists(/databases/$(database)/documents/app_settings/bootstrap)"));
  assert.ok(rules.includes("existsAfter(/databases/$(database)/documents/app_settings/bootstrap)"));
  assert.ok(
    rules.includes(
      "getAfter(/databases/$(database)/documents/app_settings/bootstrap).data.adminUid == request.auth.uid",
    ),
  );
  assert.ok(rules.includes("isValidBootstrapConfig(incoming())"));
});

test("blocks privilege escalation and ghost fields across all multi-mosque entities", () => {
  for (const fn of [
    "isValidMosque",
    "isValidStaffAccount",
    "isValidStaffProfile",
    "isValidBootstrapConfig",
    "isValidLoginAlias",
    "isValidStudent",
    "isValidAttendance",
    "isValidPublicResults",
    "isValidAssistantChat",
  ]) {
    assert.ok(rules.includes(fn), `missing validator ${fn}`);
  }
  assert.ok(rules.includes(".keys().hasAll("));
  assert.ok(rules.includes(".keys().hasOnly("));
  assert.ok(rules.includes("affectedKeys().hasOnly("));
});

test("protects primary admin and current admin from self-deletion or demotion", () => {
  assert.ok(rules.includes("isPrimaryBootstrapAdmin("));
  assert.ok(rules.includes("isPrimaryAdmin()"));
  assert.ok(rules.includes("existing().uid != request.auth.uid"));
  assert.ok(rules.includes("userId != request.auth.uid"));
  assert.ok(rules.includes("existing().isPrimaryAdmin == false"));
});

test("enforces login_aliases atomicity, blocks alias listing, and restricts sub-admins to teacher edits/deletes", () => {
  const aliasBlock =
    rules.match(/match \/login_aliases\/\{aliasId\} \{[\s\S]*?\n {4}\}/)?.[0] ?? "";
  assert.ok(aliasBlock.includes("allow get: if isValidId(aliasId);"));
  assert.ok(aliasBlock.includes("allow list: if false;"));
  assert.ok(aliasBlock.includes("isValidLoginAlias(incoming(), aliasId)"));
  assert.ok(
    aliasBlock.includes(
      "getAfter(/databases/$(database)/documents/staff_profiles/$(incoming().uid)).data.email == incoming().authEmail",
    ),
  );
  assert.ok(
    aliasBlock.includes(
      "getAfter(/databases/$(database)/documents/staff_profiles/$(incoming().uid)).data.role == 'teacher'",
    ),
  );

  const staffAccountBlock =
    rules.match(/match \/staff_accounts\/\{accountId\} \{[\s\S]*?\n {4}\}/)?.[0] ?? "";
  assert.ok(
    staffAccountBlock.includes(
      "affectedKeys().hasOnly(['name', 'username', 'role', 'status', 'suspended', 'updatedAt'])",
    ),
  );
  assert.ok(
    staffAccountBlock.includes(
      "existing().role == 'teacher'\n            && incoming().role == 'teacher'",
    ),
  );
  assert.ok(
    staffAccountBlock.includes("existing().role == 'teacher' && existing().mosqueId is string"),
  );

  const staffProfileBlock =
    rules.match(/match \/staff_profiles\/\{userId\} \{[\s\S]*?\n {4}\}/)?.[0] ?? "";
  assert.ok(
    staffProfileBlock.includes(
      "affectedKeys().hasOnly(['name', 'username', 'role', 'suspended', 'updatedAt'])",
    ),
  );
  assert.ok(
    staffProfileBlock.includes(
      "existing().role == 'teacher'\n            && incoming().role == 'teacher'",
    ),
  );
  assert.ok(
    staffProfileBlock.includes("existing().role == 'teacher' && existing().mosqueId is string"),
  );

  const chatBlock =
    rules.match(/match \/assistant_chats\/\{chatKey\} \{[\s\S]*?\n {4}\}/)?.[0] ?? "";
  assert.ok(chatBlock.includes("allow delete:"));
  assert.ok(chatBlock.includes("isPrimaryAdmin()"));
});

test("scopes mosque staff, students, attendance, and teacher entry strictly by mosqueId", () => {
  assert.ok(rules.includes("function isMosqueAdmin(mosqueId)"));
  assert.ok(rules.includes("function isMosqueTeacher(mosqueId)"));
  assert.ok(rules.includes("function isMosqueStaff(mosqueId)"));
  assert.ok(rules.includes("function isTeacherEntryOpen(mosqueId)"));
  assert.ok(rules.includes("function studentExistsAfter(mosqueId, studentId)"));
  assert.ok(
    rules.includes(
      "existsAfter(/databases/$(database)/documents/mosques/$(mosqueId)/students/$(studentId))",
    ),
  );
  assert.ok(rules.includes("studentExistsAfter(mosqueId, incoming().student_id)"));
  assert.ok(
    rules.includes("attendanceId == (incoming().attended_on + '_' + incoming().student_id)"),
  );
  assert.ok(
    rules.includes("isMosqueTeacher(mosqueId) && existing().recorded_by_uid == request.auth.uid"),
  );
  assert.ok(rules.includes("function isStaffNotSuspended(uid)"));
  assert.ok(rules.includes("function isActiveMosqueTeacher(mosqueId)"));
  assert.ok(rules.includes("(!('suspended' in data) || data.suspended is bool)"));
  assert.ok(
    rules.includes(
      "isActiveMosqueTeacher(mosqueId) && isTeacherEntryOpen(mosqueId) && existing().recorded_by_uid == request.auth.uid",
    ),
  );
  assert.ok(rules.includes("allow update: if false;"));
});

test("disables self-service Google invite claiming so only admins or initial bootstrap create staff profiles", () => {
  assert.ok(!rules.includes("isClaimingOwnPendingInvite"));
  assert.ok(rules.includes("isInitialAdminBootstrap()"));
  assert.ok(rules.includes("incoming().isPrimaryAdmin == false"));
});

test("protects per-mosque public_results and assistant_chats against unauthorized access", () => {
  assert.ok(rules.includes("match /public_results/{docId}"));
  assert.ok(rules.includes("function mosqueExistsAfter(mosqueId)"));
  assert.ok(rules.includes("existsAfter(/databases/$(database)/documents/mosques/$(mosqueId))"));
  assert.ok(rules.includes("&& mosqueExistsAfter(mosqueId)"));
  assert.ok(rules.includes("(resource != null && existing().results_public == true)"));
  assert.ok(
    rules.includes(
      "incoming().results_public == get(/databases/$(database)/documents/mosques/$(mosqueId)).data.resultsPublic",
    ),
  );
  assert.ok(rules.includes("existing().mosqueId == getStaffProfile(request.auth.uid).mosqueId"));
  assert.ok(rules.includes("match /assistant_chats/{chatKey}"));
  assert.ok(rules.includes("chatKey == (data.user_id + '_' + data.mosque_id)"));
  assert.ok(rules.includes("isMosqueAdmin(incoming().mosque_id)"));
  assert.ok(rules.includes("allow list: if false;"));
});

test("allows verified mosque staff to list students inside their mosque without unfiltered blockers", () => {
  const studentsBlock =
    rules.match(/match \/students\/\{studentId\} \{[\s\S]*?\n {6}\}/)?.[0] ?? "";
  assert.ok(
    studentsBlock.includes("allow list: if isValidId(mosqueId) && isMosqueStaff(mosqueId);"),
  );
  assert.ok(!studentsBlock.includes("existing().full_name"));
});

test("keeps firebase-blueprint.json multi-mosque collections aligned with firestore.rules", () => {
  const paths = Object.keys(blueprint.firestore);
  for (const expected of [
    "/mosques/{mosqueId}",
    "/mosques/{mosqueId}/students/{studentId}",
    "/mosques/{mosqueId}/attendance/{attendanceId}",
    "/mosques/{mosqueId}/public_results/{docId}",
    "/staff_accounts/{accountId}",
    "/staff_profiles/{userId}",
    "/app_settings/{settingId}",
    "/assistant_chats/{chatKey}",
    "/login_aliases/{aliasId}",
  ]) {
    assert.ok(paths.includes(expected), `missing blueprint path ${expected}`);
  }
  for (const entity of [
    "Mosque",
    "MosqueStudent",
    "MosqueAttendance",
    "MosquePublicResults",
    "StaffAccount",
    "StaffProfile",
    "BootstrapConfig",
    "AssistantChat",
    "LoginAlias",
  ]) {
    assert.ok(Boolean(blueprint.entities[entity]), `missing blueprint entity ${entity}`);
  }
  assert.ok("suspended" in blueprint.entities.StaffAccount.properties);
  assert.ok("suspended" in blueprint.entities.StaffProfile.properties);
  assert.ok(!blueprint.entities.StaffAccount.required.includes("suspended"));
  assert.ok(!blueprint.entities.StaffProfile.required.includes("suspended"));
});

test("pure domain helpers enforce Firestore ID safety, mosque validation, and staff edit/delete hierarchy", () => {
  assert.equal(emailDocKey("Teacher.One@rijal-alfajr.app "), "teacher_one_rijal_alfajr_app");
  assert.equal(usernameDocKey("Teacher.One "), "teacher_one");
  assert.match(attendanceDocId("2026-11-24", "stu_1"), STAFF_LIMITS.ID_PATTERN);
  assert.match(assistantChatDocId("uid_1", "mosque_1"), STAFF_LIMITS.ID_PATTERN);
  assert.equal(assistantChatDocId("uid_1", "mosque_1"), "uid_1_mosque_1");

  const primaryAdmin = {
    uid: "u_primary",
    role: "admin" as const,
    isPrimaryAdmin: true,
    mosqueId: null,
  };
  const subAdminA = {
    uid: "u_sub_a",
    role: "admin" as const,
    isPrimaryAdmin: false,
    mosqueId: "mosque_a",
  };
  const otherSubAdminA = {
    uid: "u_sub_a2",
    role: "admin" as const,
    isPrimaryAdmin: false,
    mosqueId: "mosque_a",
  };
  const teacherA = {
    uid: "u_teacher_a",
    role: "teacher" as const,
    isPrimaryAdmin: false,
    mosqueId: "mosque_a",
  };
  const teacherB = {
    uid: "u_teacher_b",
    role: "teacher" as const,
    isPrimaryAdmin: false,
    mosqueId: "mosque_b",
  };

  // Primary admin can edit teachers and sub-admins (and self name), delete teachers and sub-admins (not primary/self)
  assert.equal(canEditStaffAccount(primaryAdmin, teacherA), true);
  assert.equal(canEditStaffAccount(primaryAdmin, subAdminA), true);
  assert.equal(canEditStaffAccount(primaryAdmin, primaryAdmin), true);
  assert.equal(canDeleteStaffAccount(primaryAdmin, teacherA), true);
  assert.equal(canDeleteStaffAccount(primaryAdmin, subAdminA), true);
  assert.equal(canDeleteStaffAccount(primaryAdmin, primaryAdmin), false);

  // Sub-admin can edit/delete teachers in same mosque ONLY (cannot edit/delete sub-admins, primary, or other mosques)
  assert.equal(canEditStaffAccount(subAdminA, teacherA), true);
  assert.equal(canEditStaffAccount(subAdminA, otherSubAdminA), false);
  assert.equal(canEditStaffAccount(subAdminA, subAdminA), false);
  assert.equal(canEditStaffAccount(subAdminA, primaryAdmin), false);
  assert.equal(canEditStaffAccount(subAdminA, teacherB), false);

  assert.equal(canDeleteStaffAccount(subAdminA, teacherA), true);
  assert.equal(canDeleteStaffAccount(subAdminA, otherSubAdminA), false);
  assert.equal(canDeleteStaffAccount(subAdminA, subAdminA), false);
  assert.equal(canDeleteStaffAccount(subAdminA, primaryAdmin), false);
  assert.equal(canDeleteStaffAccount(subAdminA, teacherB), false);

  assert.equal(
    resolveRoleForAccount("u1", "admin@rijal-alfajr.app", {
      uid: "u1",
      email: "admin@rijal-alfajr.app",
      role: "admin",
    }),
    "admin",
  );
  assert.equal(
    resolveRoleForAccount("attacker-uid", "attacker@rijal-alfajr.app", {
      uid: "u1",
      email: "admin@rijal-alfajr.app",
      role: "admin",
    }),
    null,
  );
  assert.deepEqual(
    resolveStaffProfileForAccount("u2", "teacher@gmail.com", {
      uid: "u2",
      email: "teacher@gmail.com",
      role: "teacher",
      isPrimaryAdmin: false,
      mosqueId: "mosque_alpha",
      name: "أستاذ خالد",
      username: "teacher@gmail.com",
    }),
    {
      role: "teacher",
      isPrimaryAdmin: false,
      mosqueId: "mosque_alpha",
      name: "أستاذ خالد",
      username: "teacher@gmail.com",
    },
  );
  assert.equal(
    resolveStaffProfileForAccount("u3", "sub@gmail.com", {
      uid: "u3",
      email: "sub@gmail.com",
      role: "admin",
      isPrimaryAdmin: false,
      mosqueId: null,
    }),
    null,
  );

  assert.equal(validateMosqueInput({ name: "مسجد النور" }).ok, true);
  assert.equal(validateMosqueInput({ name: "أ" }).ok, false);
  assert.equal(
    validateMosqueInput({ name: "مسجد النور", logoUrl: "javascript:alert(1)" }).ok,
    false,
  );

  assert.equal(
    validateStaffAccountInput({
      name: "أحمد",
      username: "ahmad@gmail.com",
      role: "teacher",
      requirePassword: false,
    }).ok,
    true,
  );
});

test("bulk Firestore writers avoid the 20-lookup-per-batch limit and use bounded concurrency with retry", () => {
  const apiSource = readFileSync(
    resolve(process.cwd(), "src/lib/firebase/firestore-api.ts"),
    "utf8",
  );
  assert.ok(!apiSource.includes("BATCH_LIMIT = 400"));
  assert.ok(apiSource.includes("CONCURRENT_WRITE_CHUNK_SIZE = 12"));
  assert.ok(apiSource.includes("DELETE_BATCH_LIMIT = 5"));
  assert.ok(apiSource.includes("runInParallelChunks"));
  assert.ok(apiSource.includes("runWithRetry"));
});
