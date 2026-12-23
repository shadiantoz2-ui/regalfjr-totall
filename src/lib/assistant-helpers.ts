import type { UIMessage } from "ai";
import { nameSimilarity, normalizeName } from "./arabic";
import { emailToLogin } from "./login";

export interface AssistantConversationSummary {
  id: string;
  title: string;
  messageCount: number;
  lastMessagePreview: string;
  createdAt: string;
  updatedAt: string;
}

export interface AssistantNoteItem {
  id: string;
  title: string;
  content: string;
  createdAt: string;
  updatedAt: string;
}

export interface AssistantDbStats {
  conversations: number;
  messages: number;
  notes: number;
  toolRuns: number;
}

export function extractMessageText(parts: unknown): string {
  if (!Array.isArray(parts)) return "";
  const chunks: string[] = [];
  for (const part of parts) {
    if (
      typeof part === "object" &&
      part !== null &&
      "type" in part &&
      (part as { type?: unknown }).type === "text" &&
      "text" in part &&
      typeof (part as { text?: unknown }).text === "string"
    ) {
      const text = (part as { text: string }).text.trim();
      if (text) chunks.push(text);
    }
  }
  return chunks.join("\n").trim();
}

export function truncateArabicText(text: string, maxLen: number): string {
  const clean = text.replace(/\s+/g, " ").trim();
  if (!clean) return "";
  if (clean.length <= maxLen) return clean;
  return `${clean.slice(0, Math.max(1, maxLen - 1)).trimEnd()}…`;
}

export function deriveConversationTitle(messages: readonly UIMessage[]): string {
  for (const m of messages) {
    if (m.role !== "user") continue;
    const txt = extractMessageText(m.parts);
    if (txt) return truncateArabicText(txt, 60);
  }
  return "محادثة جديدة";
}

export function deriveLastMessagePreview(messages: readonly UIMessage[]): string {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const m = messages[i];
    if (!m) continue;
    const txt = extractMessageText(m.parts);
    if (txt) return truncateArabicText(txt, 110);
  }
  return "";
}

export function validateAssistantNoteInput(input: {
  title: string;
  content: string;
}): { ok: true; title: string; content: string } | { ok: false; error: string } {
  const title = input.title.replace(/\s+/g, " ").trim();
  const content = input.content.trim();
  if (title.length < 2 || title.length > 80) {
    return { ok: false, error: "اكتب عنوان الملاحظة بين حرفين و80 حرفاً" };
  }
  if (content.length < 2 || content.length > 1000) {
    return { ok: false, error: "اكتب نص الملاحظة بين حرفين و1000 حرف" };
  }
  return { ok: true, title, content };
}

export function normalizeStoredMessageRows(
  rows: ReadonlyArray<{ id: string; role: string; partsJson: string; textContent: string }>,
): UIMessage[] {
  const out: UIMessage[] = [];
  for (const row of rows) {
    const role: UIMessage["role"] =
      row.role === "assistant" ? "assistant" : row.role === "system" ? "system" : "user";
    let parts: UIMessage["parts"] = [];
    try {
      const parsed = JSON.parse(row.partsJson) as unknown;
      if (Array.isArray(parsed)) {
        parts = parsed as UIMessage["parts"];
      }
    } catch {
      parts = row.textContent ? [{ type: "text", text: row.textContent }] : [];
    }
    if (parts.length === 0 && row.textContent) {
      parts = [{ type: "text", text: row.textContent }];
    }
    out.push({
      id: row.id,
      role,
      parts,
    });
  }
  return out;
}

export interface StaffAccountSummaryInput {
  id: string;
  uid: string;
  name: string;
  username: string;
  email: string;
  role: "admin" | "teacher";
  isPrimaryAdmin: boolean;
}

export interface StaffAttendanceSummaryInput {
  attended_on: string;
  recorded_by_uid: string;
  recorded_by_name: string;
  recorded_by_email: string;
}

export interface StaffRecordingCountItem {
  name: string;
  username: string;
  role: "admin" | "teacher" | "other";
  role_label: string;
  recordings_count: number;
  active_days: number;
  first_day: string | null;
  last_day: string | null;
}

export interface StaffRecordingCountsResult {
  from: string | null;
  to: string | null;
  role_filter: "all" | "teacher" | "admin";
  total_in_range: number;
  total_recordings: number;
  staff_count: number;
  teachers_count: number;
  admins_count: number;
  staff: StaffRecordingCountItem[];
}

export function summarizeStaffAttendanceRecordings(opts: {
  staffAccounts: readonly StaffAccountSummaryInput[];
  attendance: readonly StaffAttendanceSummaryInput[];
  from?: string | null;
  to?: string | null;
  roleFilter?: "all" | "teacher" | "admin";
  staffNameQuery?: string | null;
}): StaffRecordingCountsResult {
  const from = opts.from ?? null;
  const to = opts.to ?? null;
  const roleFilter = opts.roleFilter ?? "all";
  const staffNameQuery = opts.staffNameQuery?.trim() || null;

  interface Bucket {
    key: string;
    name: string;
    username: string;
    role: "admin" | "teacher" | "other";
    roleLabel: string;
    recordingsCount: number;
    days: Set<string>;
  }

  const buckets: Bucket[] = [];
  const byUid = new Map<string, Bucket>();
  const byEmail = new Map<string, Bucket>();
  const byExactNormName = new Map<string, Bucket | "ambiguous">();

  for (const s of opts.staffAccounts) {
    const roleLabel = s.isPrimaryAdmin ? "مدير أساسي" : s.role === "admin" ? "مدير" : "معلم";
    const bucket: Bucket = {
      key: `account:${s.id}`,
      name: s.name.trim() || s.username || "موظف",
      username: s.username.trim(),
      role: s.role,
      roleLabel,
      recordingsCount: 0,
      days: new Set<string>(),
    };
    buckets.push(bucket);
    if (s.uid.trim()) byUid.set(s.uid.trim(), bucket);
    const email = s.email.trim().toLowerCase();
    if (email) byEmail.set(email, bucket);
    const normName = normalizeName(bucket.name);
    if (normName) {
      byExactNormName.set(normName, byExactNormName.has(normName) ? "ambiguous" : bucket);
    }
  }

  const fallbackBuckets = new Map<string, Bucket>();
  let totalInRange = 0;

  for (const row of opts.attendance) {
    if ((from && row.attended_on < from) || (to && row.attended_on > to)) {
      continue;
    }
    totalInRange += 1;

    const uid = row.recorded_by_uid.trim();
    const email = row.recorded_by_email.trim().toLowerCase();
    const rawName = row.recorded_by_name.trim();
    const normName = normalizeName(rawName);

    let bucket = (uid && byUid.get(uid)) || (email && byEmail.get(email)) || undefined;
    if (!bucket && normName) {
      const byNameMatch = byExactNormName.get(normName);
      if (byNameMatch && byNameMatch !== "ambiguous") {
        bucket = byNameMatch;
      }
    }

    if (!bucket) {
      const fbKey = uid ? `uid:${uid}` : email ? `email:${email}` : `name:${normName || "unknown"}`;
      bucket = fallbackBuckets.get(fbKey);
      if (!bucket) {
        const username = email ? emailToLogin(email) : "";
        const displayName = rawName || username || "غير معروف";
        bucket = {
          key: fbKey,
          name: displayName,
          username,
          role: "other",
          roleLabel: "مدير / حساب آخر",
          recordingsCount: 0,
          days: new Set<string>(),
        };
        fallbackBuckets.set(fbKey, bucket);
        buckets.push(bucket);
      }
    }

    bucket.recordingsCount += 1;
    if (row.attended_on) {
      bucket.days.add(row.attended_on);
    }
  }

  const normalizedQuery = staffNameQuery ? normalizeName(staffNameQuery) : "";
  const filtered = buckets.filter((b) => {
    if (roleFilter === "teacher" && b.role !== "teacher") return false;
    if (roleFilter === "admin" && b.role !== "admin") return false;
    if (normalizedQuery) {
      const normBucket = normalizeName(b.name);
      const normUsername = normalizeName(b.username);
      const exactSub =
        normBucket.includes(normalizedQuery) ||
        (normUsername.length > 0 && normUsername.includes(normalizedQuery));
      if (!exactSub && nameSimilarity(staffNameQuery!, b.name) < 0.45) {
        return false;
      }
    }
    return true;
  });

  filtered.sort(
    (a, b) =>
      b.recordingsCount - a.recordingsCount ||
      b.days.size - a.days.size ||
      a.name.localeCompare(b.name, "ar"),
  );

  const staff: StaffRecordingCountItem[] = filtered.map((b) => {
    const sortedDays = [...b.days].sort();
    return {
      name: b.name,
      username: b.username,
      role: b.role,
      role_label: b.roleLabel,
      recordings_count: b.recordingsCount,
      active_days: sortedDays.length,
      first_day: sortedDays[0] ?? null,
      last_day: sortedDays.at(-1) ?? null,
    };
  });

  return {
    from,
    to,
    role_filter: roleFilter,
    total_in_range: totalInRange,
    total_recordings: staff.reduce((sum, s) => sum + s.recordings_count, 0),
    staff_count: staff.length,
    teachers_count: staff.filter((s) => s.role === "teacher").length,
    admins_count: staff.filter((s) => s.role === "admin").length,
    staff,
  };
}
