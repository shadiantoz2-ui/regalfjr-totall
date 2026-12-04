# Security Specification (Phase 0: Payload-First Security TDD)

## 1. Data Invariants

1. **Multi-Mosque Isolation & Hierarchy**:
   - Every mosque has an isolated data space under `/mosques/{mosqueId}` (`students`, `attendance`, `public_results`).
   - Only the **Primary Admin** (`isPrimaryAdmin == true` in `staff_profiles/{uid}`) can create, rename/update logo, or delete `/mosques/{mosqueId}`, and can access cross-mosque overviews and staff/student/attendance across all mosques.
   - **Mosque Admins** and **Teachers** are strictly bound to a single `mosqueId` in `staff_profiles/{uid}`. Cross-mosque reads or writes are denied (`PERMISSION_DENIED`).
   - **Mosque Admins (Sub-Admins)** can manage staff creation within their own `mosqueId` only, edit or delete **teacher** accounts (`role == 'teacher'`) inside their `mosqueId` (including updating name, username, and password credentials), manage students/attendance within their `mosqueId`, and toggle `resultsPublic` and `teacherEntryEnabled` on their own `/mosques/{mosqueId}` doc (cannot modify `name`, `slug`, `logoUrl`, and cannot edit, demote, or delete other sub-admins or promote teachers to admin).
   - **Primary Admin** can edit any non-primary teacher or sub-admin (name, username, password, role) across mosques and delete any non-primary teacher or sub-admin completely across `staff_accounts`, `staff_profiles`, `login_aliases`, and `assistant_chats`.
2. **Identity & Privilege Escalation Prevention**:
   - One-time atomic bootstrap: `/app_settings/bootstrap` can only be created when it does not already exist, and sets `adminUid == request.auth.uid`.
   - `/login_aliases/{aliasId}` maps normalized usernames to active Firebase Auth credentials; `allow list: if false` prevents username enumeration, while writes strictly bind via `getAfter(/staff_profiles/{uid})` and respect primary vs sub-admin (`teacher` only) authority.
   - Self-claiming `staff_profiles/{uid}` is impossible outside one-time atomic bootstrap.
   - A mosque admin can NEVER create a staff account with `isPrimaryAdmin == true` or for a different `mosqueId`, nor modify/delete the primary admin, other sub-admins, or themselves.
   - `staff_accounts` contains PII (`email`); teachers can only `get` their own email-keyed account and can never `list` `staff_accounts`.
3. **Relational & Referential Integrity + Teacher Entry Lock**:
   - Creating an attendance record `/mosques/{mosqueId}/attendance/{id}` requires `studentExistsAfter(mosqueId, student_id)` (`exists` or `existsAfter` in the same atomic batch), `attended_on + '_' + student_id == id`, `recorded_by_uid == request.auth.uid`, and `mosqueId` match.
   - Teachers can only create students or attendance inside their mosque when `get(/mosques/{mosqueId}).data.teacherEntryEnabled == true`, and can delete only attendance records they recorded while teacher entry is open. Admins bypass this lock.
   - Attendance records are immutable (`allow update: if false`). Mosque Admin or Primary Admin can delete students or any attendance record in the mosque.
4. **List Query Enforcement**:
   - Teachers can only `list` `/mosques/{mosqueId}/attendance` where `resource.data.recorded_by_uid == request.auth.uid`.
   - Admins of `mosqueId` and Primary Admin can `list` students and attendance for `mosqueId`.
   - `/mosques` is publicly readable (`get`, `list`) for the public directory; `/mosques/{mosqueId}/public_results/latest` allows `get` only when `results_public == true` or `isMosqueStaff(mosqueId)` and denies `list`.
5. **Temporal & Payload Integrity**:
   - All `createdAt` and `updatedAt` fields must equal `request.time`.
   - Document IDs must pass `isValidId()` (`^[a-zA-Z0-9_\-]+$`, max 128 chars).
   - Strict `hasAll` / `hasOnly` key checks on create and `affectedKeys().hasOnly(...)` on update block all shadow/ghost fields.

## 2. The "Dirty Dozen" Attack Payloads

1. **Privilege Escalation (Self-Primary-Admin)**: Non-admin user tries to create `/staff_profiles/{uid}` with `isPrimaryAdmin: true` after bootstrap exists. -> `PERMISSION_DENIED`.
2. **Invite Claim With Unverified Email**: Unverified Email/Password user tries to claim a pending Gmail invite in `staff_accounts` without `email_verified == true`. -> `PERMISSION_DENIED`.
3. **Cross-Mosque Student/Attendance Tampering**: Teacher or sub-admin of Mosque A tries to read/write `/mosques/mosqueB/students` or `/mosques/mosqueB/attendance`. -> `PERMISSION_DENIED`.
4. **Mosque Admin Creating Staff for Another Mosque or Escalating to Primary Admin**: Mosque A admin tries to create `staff_accounts` with `mosqueId: "mosqueB"` or `isPrimaryAdmin: true`. -> `PERMISSION_DENIED`.
5. **Teacher Bypassing Entry Lock**: Teacher tries to create a student or attendance doc when `teacherEntryEnabled == false` on `/mosques/{mosqueId}`. -> `PERMISSION_DENIED`.
6. **Shadow/Ghost Field Injection**: Attacker creates `/mosques/{id}` or `/staff_accounts/{id}` with extra field `isSuperUser: true`. -> `PERMISSION_DENIED`.
7. **PII Enumeration**: Teacher attempts `list` on `/staff_accounts` or `/staff_profiles`. -> `PERMISSION_DENIED`.
8. **Orphaned Attendance Record**: Staff attempts to create `/mosques/{mosqueId}/attendance/2026-11-24_missing` referencing nonexistent `student_id`. -> `PERMISSION_DENIED`.
9. **Teacher Forging or Snooping Another Teacher's Attendance**: Teacher A creates attendance with `recorded_by_uid: "other"` or runs unfiltered `list` on `/mosques/{mosqueId}/attendance`. -> `PERMISSION_DENIED`.
10. **Non-Primary Admin Creating/Renaming/Deleting a Mosque**: Mosque admin tries to `create` or `delete` `/mosques/{id}` or mutate `name`/`logoUrl`. -> `PERMISSION_DENIED`.
11. **Public Leaderboard Scraping When Closed**: Anonymous visitor attempts `get` on `/mosques/{mosqueId}/public_results/latest` when `results_public == false`. -> `PERMISSION_DENIED`.
12. **Resource Exhaustion / ID Poisoning**: Attacker creates `/mosques/{id}` with `logoUrl > 700KB`, or `/mosques/{id}/students/{bad_id}` with 200-char ID or `createdAt != request.time`. -> `PERMISSION_DENIED`.
