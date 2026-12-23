/** Admin-only AI assistant: answers questions about students and attendance using read-only data tools scoped per mosque via Firebase Firestore REST. */
import { createOpenAI } from "@ai-sdk/openai";
import {
  GoogleGenAI,
  ThinkingLevel,
  Type,
  type Content,
  type FunctionDeclaration,
  type Part,
} from "@google/genai";
import {
  convertToModelMessages,
  createUIMessageStream,
  createUIMessageStreamResponse,
  generateId,
  isStepCount,
  streamText,
  tool,
  validateUIMessages,
  type UIMessage,
} from "ai";
import { z } from "zod/v4";
import { nameSimilarity } from "@/lib/arabic";
import {
  summarizeStaffAttendanceRecordings,
  type AssistantNoteItem,
} from "@/lib/assistant-helpers";
import {
  createAssistantNoteRest,
  getAssistantChatStateRest,
  listMosqueAttendanceRest,
  listMosqueStaffAccountsRest,
  listMosqueStudentsRest,
  resolveScopedMosqueRest,
  resolveSessionRest,
  saveAssistantConversationMessagesRest,
  verifySameOriginMutation,
  type RestStaffAccountDoc,
} from "@/lib/firebase/rest.server";
import {
  extractApiErrorStatus,
  extractErrorText,
  ModelCooldownTracker,
  shouldFallbackToNextModel,
  UpstreamTimeoutError,
  withTimeout,
} from "@/lib/server/transcribe-resilience";
import {
  createLovableAiGatewayRunIdFetch,
  getLovableAiGatewayRunId,
  withLovableAiGatewayRunIdHeader,
} from "./run-id.server";

const GATEWAY_URL = "https://ai.gateway.lovable.dev/v1";
const GATEWAY_MODEL = "openai/gpt-6-astra";
const GEMINI_ASSISTANT_MODELS = ["gemini-4-hydrogen", "gemini-3.5-flash-lite"] as const;
const ASSISTANT_ATTEMPT_TIMEOUT_MS = 20_000;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const MAX_TOOL_STEPS = 10;

const assistantModelCooldowns = new ModelCooldownTracker(GEMINI_ASSISTANT_MODELS);
let cachedGeminiKey: string | undefined;
let cachedGeminiClient: GoogleGenAI | undefined;

function getAssistantGeminiClient(apiKey: string): GoogleGenAI {
  if (cachedGeminiClient && cachedGeminiKey === apiKey) return cachedGeminiClient;
  cachedGeminiKey = apiKey;
  cachedGeminiClient = new GoogleGenAI({
    apiKey,
    apiVersion: "v1beta",
    httpOptions: { headers: { "User-Agent": "aistudio-build" } },
  });
  return cachedGeminiClient;
}

function thinkingLevelForAssistantModel(model: string): ThinkingLevel {
  return model === "gemini-3.5-flash-lite" ? ThinkingLevel.MINIMAL : ThinkingLevel.LOW;
}

function sleepAbortable(ms: number, signal: AbortSignal): Promise<void> {
  if (ms <= 0 || signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

type Student = { id: string; full_name: string; created_at: string };
type Att = {
  student_id: string;
  attended_on: string;
  recorded_by_uid: string;
  recorded_by_name: string;
  recorded_by_email: string;
};
type AssistantData = {
  students: Student[];
  attendance: Att[];
  staffAccounts: RestStaffAccountDoc[];
};

export function isAssistantConfigured(): boolean {
  const geminiKey = process.env["GEMINI_API_KEY"]?.trim();
  const rawLovableKey = process.env["LOVABLE_API_KEY"]?.trim();
  const lovableKey = rawLovableKey && rawLovableKey.length >= 20 ? rawLovableKey : undefined;
  return Boolean(geminiKey || lovableKey);
}

function json(status: number, message: string) {
  return Response.json({ error: { message } }, { status });
}

function dataLoader(idToken: string, mosqueId: string, isPrimaryAdmin: boolean) {
  let cache: Promise<AssistantData> | null = null;
  const load = async (): Promise<AssistantData> => {
    const [rawStudents, rawAttendance, staffAccounts] = await Promise.all([
      listMosqueStudentsRest(idToken, mosqueId),
      listMosqueAttendanceRest(idToken, mosqueId),
      listMosqueStaffAccountsRest(idToken, mosqueId, isPrimaryAdmin).catch(() => []),
    ]);
    const students: Student[] = rawStudents.map((s) => ({
      id: s.id,
      full_name: s.full_name,
      created_at: s.created_at,
    }));
    const attendance: Att[] = rawAttendance.map((a) => ({
      student_id: a.student_id,
      attended_on: a.attended_on,
      recorded_by_uid: a.recorded_by_uid,
      recorded_by_name: a.recorded_by_name,
      recorded_by_email: a.recorded_by_email,
    }));
    return { students, attendance, staffAccounts };
  };
  return () => (cache ??= load());
}

function inRange(d: string, from: string | null, to: string | null) {
  return (!from || d >= from) && (!to || d <= to);
}

function buildToolExecutors(
  data: () => Promise<AssistantData>,
  context: { idToken: string; userId: string; mosqueId: string; conversationId: string | null },
) {
  return {
    overview: async () => {
      const { students, attendance } = await data();
      const perDay = new Map<string, number>();
      for (const a of attendance) perDay.set(a.attended_on, (perDay.get(a.attended_on) ?? 0) + 1);
      const days = [...perDay.entries()].sort((a, b) => a[0].localeCompare(b[0]));
      return {
        students: students.length,
        attendance_records: attendance.length,
        days_with_attendance: days.length,
        first_day: days[0]?.[0] ?? null,
        last_day: days.at(-1)?.[0] ?? null,
        average_per_day: days.length ? Math.round((attendance.length / days.length) * 10) / 10 : 0,
        busiest_days: [...days]
          .sort((a, b) => b[1] - a[1])
          .slice(0, 5)
          .map(([date, count]) => ({ date, count })),
      };
    },
    find_student: async ({ name }: { name: string }) => {
      const { students, attendance } = await data();
      const matches = students
        .map((s) => ({ s, score: nameSimilarity(name, s.full_name) }))
        .filter((m) => m.score >= 0.5)
        .sort((a, b) => b.score - a.score)
        .slice(0, 5);
      return matches.map(({ s }) => {
        const dates = attendance
          .filter((a) => a.student_id === s.id)
          .map((a) => a.attended_on)
          .sort();
        return {
          full_name: s.full_name,
          added_on: s.created_at.slice(0, 10),
          total_days: dates.length,
          first_day: dates[0] ?? null,
          last_day: dates.at(-1) ?? null,
          dates: dates.slice(-120),
        };
      });
    },
    attendance_on_date: async ({ date }: { date: string }) => {
      const { students, attendance } = await data();
      const present = new Set(
        attendance.filter((a) => a.attended_on === date).map((a) => a.student_id),
      );
      return {
        date,
        present_count: present.size,
        present: students.filter((s) => present.has(s.id)).map((s) => s.full_name),
        absent: students.filter((s) => !present.has(s.id)).map((s) => s.full_name),
      };
    },
    ranking: async ({
      from,
      to,
      order,
      limit,
    }: {
      from: string | null;
      to: string | null;
      order: "most" | "least";
      limit: number | null;
    }) => {
      const { students, attendance } = await data();
      const counts = new Map<string, number>();
      for (const a of attendance) {
        if (inRange(a.attended_on, from, to))
          counts.set(a.student_id, (counts.get(a.student_id) ?? 0) + 1);
      }
      const rows = students
        .map((s) => ({ full_name: s.full_name, days: counts.get(s.id) ?? 0 }))
        .sort(
          (a, b) =>
            (order === "most" ? b.days - a.days : a.days - b.days) ||
            a.full_name.localeCompare(b.full_name, "ar"),
        );
      return { from, to, total_students: rows.length, rows: rows.slice(0, limit ?? rows.length) };
    },
    daily_counts: async ({ from, to }: { from: string | null; to: string | null }) => {
      const { attendance } = await data();
      const perDay = new Map<string, number>();
      for (const a of attendance) {
        if (inRange(a.attended_on, from, to))
          perDay.set(a.attended_on, (perDay.get(a.attended_on) ?? 0) + 1);
      }
      return [...perDay.entries()]
        .sort((a, b) => a[0].localeCompare(b[0]))
        .map(([date, count]) => ({ date, count }));
    },
    staff_recording_counts: async ({
      from,
      to,
      role,
      staff_name,
    }: {
      from: string | null;
      to: string | null;
      role: "all" | "teacher" | "admin";
      staff_name: string | null;
    }) => {
      const { staffAccounts, attendance } = await data();
      return summarizeStaffAttendanceRecordings({
        staffAccounts,
        attendance,
        from,
        to,
        roleFilter: role,
        staffNameQuery: staff_name,
      });
    },
    list_notes: async () => {
      const state = await getAssistantChatStateRest(
        context.idToken,
        context.userId,
        context.mosqueId,
      );
      return state.notes.map((n) => ({
        id: n.id,
        title: n.title,
        content: n.content,
        updated_at: n.updatedAt,
      }));
    },
    save_note: async ({ title, content }: { title: string; content: string }) => {
      const res = await createAssistantNoteRest(context.idToken, context.userId, context.mosqueId, {
        title,
        content,
      });
      if (!res.ok) throw new Error(res.error);
      return {
        saved: true,
        id: res.note.id,
        title: res.note.title,
        content: res.note.content,
      };
    },
  };
}

const dateArg = z.string().regex(DATE_RE).nullable().describe("YYYY-MM-DD, or null for no limit");

function buildAiSdkTools(executors: ReturnType<typeof buildToolExecutors>) {
  return {
    overview: tool({
      description:
        "General numbers: student count, recorded days, first and last attendance date, busiest days.",
      inputSchema: z.object({}),
      execute: () => executors.overview(),
    }),
    find_student: tool({
      description:
        "Find students by (partial or approximate) name and return their attendance days.",
      inputSchema: z.object({ name: z.string().min(1) }),
      execute: (input) => executors.find_student(input),
    }),
    attendance_on_date: tool({
      description: "Who attended and who was absent on one date.",
      inputSchema: z.object({ date: z.string().regex(DATE_RE).describe("YYYY-MM-DD") }),
      execute: (input) => executors.attendance_on_date(input),
    }),
    ranking: tool({
      description:
        "Students ordered by number of attendance days within an optional date range (includes students with zero).",
      inputSchema: z.object({
        from: dateArg,
        to: dateArg,
        order: z.enum(["most", "least"]),
        limit: z.number().int().min(1).max(500).nullable().describe("null = all students"),
      }),
      execute: (input) => executors.ranking(input),
    }),
    daily_counts: tool({
      description: "Number of students present on each day within an optional date range.",
      inputSchema: z.object({ from: dateArg, to: dateArg }),
      execute: (input) => executors.daily_counts(input),
    }),
    staff_recording_counts: tool({
      description:
        "Count how many attendance records each teacher and admin recorded, optionally filtered by date range, role (all/teacher/admin), or staff name (includes staff with zero recordings).",
      inputSchema: z.object({
        from: dateArg,
        to: dateArg,
        role: z.enum(["all", "teacher", "admin"]).default("all"),
        staff_name: z
          .string()
          .nullable()
          .describe("Optional teacher or admin name filter, or null for all staff"),
      }),
      execute: (input) => executors.staff_recording_counts(input),
    }),
    list_notes: tool({
      description: "Read admin notes and reminders saved in the assistant database.",
      inputSchema: z.object({}),
      execute: () => executors.list_notes(),
    }),
    save_note: tool({
      description:
        "Save an admin note or rule into the assistant database when explicitly asked to remember something.",
      inputSchema: z.object({
        title: z.string().min(2).max(80),
        content: z.string().min(2).max(1000),
      }),
      execute: (input) => executors.save_note(input),
    }),
  };
}

const GEMINI_FUNCTION_DECLARATIONS: FunctionDeclaration[] = [
  {
    name: "overview",
    description:
      "General numbers: student count, recorded days, first and last attendance date, busiest days.",
  },
  {
    name: "find_student",
    description:
      "Find students by (partial or approximate) Arabic name and return their attendance days.",
    parameters: {
      type: Type.OBJECT,
      properties: {
        name: { type: Type.STRING, description: "Student name (partial or full)" },
      },
      required: ["name"],
    },
  },
  {
    name: "attendance_on_date",
    description: "Who attended and who was absent on one date.",
    parameters: {
      type: Type.OBJECT,
      properties: {
        date: { type: Type.STRING, description: "Date in YYYY-MM-DD format" },
      },
      required: ["date"],
    },
  },
  {
    name: "ranking",
    description:
      "Students ordered by number of attendance days within an optional date range (includes students with zero).",
    parameters: {
      type: Type.OBJECT,
      properties: {
        from: {
          type: Type.STRING,
          nullable: true,
          description: "Start date YYYY-MM-DD or null for no lower bound",
        },
        to: {
          type: Type.STRING,
          nullable: true,
          description: "End date YYYY-MM-DD or null for no upper bound",
        },
        order: { type: Type.STRING, enum: ["most", "least"], description: "Sort order" },
        limit: {
          type: Type.INTEGER,
          nullable: true,
          description: "Max rows to return or null for all",
        },
      },
      required: ["order"],
    },
  },
  {
    name: "daily_counts",
    description: "Number of students present on each day within an optional date range.",
    parameters: {
      type: Type.OBJECT,
      properties: {
        from: { type: Type.STRING, nullable: true, description: "Start date YYYY-MM-DD or null" },
        to: { type: Type.STRING, nullable: true, description: "End date YYYY-MM-DD or null" },
      },
    },
  },
  {
    name: "staff_recording_counts",
    description:
      "Count how many attendance records each teacher and admin recorded, optionally filtered by date range, role (all/teacher/admin), or staff name (includes staff with zero recordings).",
    parameters: {
      type: Type.OBJECT,
      properties: {
        from: { type: Type.STRING, nullable: true, description: "Start date YYYY-MM-DD or null" },
        to: { type: Type.STRING, nullable: true, description: "End date YYYY-MM-DD or null" },
        role: {
          type: Type.STRING,
          enum: ["all", "teacher", "admin"],
          description: "Filter by staff role: all, teacher, or admin",
        },
        staff_name: {
          type: Type.STRING,
          nullable: true,
          description: "Optional teacher or admin name filter, or null",
        },
      },
    },
  },
  {
    name: "list_notes",
    description: "Read saved notes and rules from the assistant database.",
  },
  {
    name: "save_note",
    description:
      "Save a new note or reminder into the assistant database when the admin asks you to remember something.",
    parameters: {
      type: Type.OBJECT,
      properties: {
        title: { type: Type.STRING, description: "Short title (2-80 chars)" },
        content: { type: Type.STRING, description: "Note content (2-1000 chars)" },
      },
      required: ["title", "content"],
    },
  },
];

function instructions(today: string, mosqueName: string, notes: readonly AssistantNoteItem[] = []) {
  const base = [
    `أنت «مساعد رجال الفجر»، مساعد ذكي لمدير تسجيل حضور طلاب صلاة الفجر في ${mosqueName}.`,
    `تاريخ اليوم: ${today}.`,
    "أجب بالعربية وباختصار ووضوح، واكتب كل الأرقام والتواريخ بالأرقام الإنجليزية (0-9).",
    "للإجابة عن أي سؤال عن الطلاب أو الحضور أو تسجيلات المعلمين والمدراء استخدم الأدوات المتاحة دائماً ولا تخمّن الأرقام.",
    "عند سؤالك عن عدد تسجيلات الحضور لكل معلم أو مدير (إجمالاً، أو ليوم معين مثل اليوم، أو خلال فترة، أو لشخص محدد) استدعِ أداة staff_recording_counts واعرض الاسم والدور (معلم / مدير / مدير أساسي) وعدد التسجيلات بوضوح بما فيهم من لديه 0 تسجيلات.",
    "عند ذكر قوائم طويلة استخدم القوائم أو الجداول بصيغة markdown.",
    "يُفضّل كتابة الاسم الثلاثي للطالب عند إضافته.",
    "معلومات عن الموقع: المعلم يسجل حضور اليوم بالصوت ويضيف طلاباً؛ المدير يدير الطلاب (إضافة، تعديل، حذف، وتسجيل عدة أيام حضور سابقة لكل طالب)، ويعرض سجل حضور الأيام ويحمّل ويرفع ملفات Excel، ويدير حسابات المعلمين، ويفتح أو يغلق صفحة النتائج العامة للمسجد.",
    "لديك قاعدة بيانات دائمة في Firebase Firestore للمحادثات والملاحظات؛ يمكنك حفظ ملاحظة للمدير عبر أداة save_note عند طلبه ذلك، أما بيانات الطلاب والحضور فهي للقراءة فقط وتُعدَّل من صفحاتها المخصصة.",
  ];

  if (notes.length > 0) {
    base.push(
      "ملاحظات المدير المحفوظة في قاعدة بيانات المساعد:",
      ...notes.slice(0, 15).map((n) => `- ${n.title}: ${n.content}`),
    );
  }

  return base.join("\n");
}

function toOptionalDate(value: unknown): string | null {
  return typeof value === "string" && DATE_RE.test(value) ? value : null;
}

async function runToolCall(
  executors: ReturnType<typeof buildToolExecutors>,
  name: string,
  rawArgs: Record<string, unknown>,
): Promise<unknown> {
  switch (name) {
    case "overview":
      return executors.overview();
    case "find_student": {
      const studentName = typeof rawArgs["name"] === "string" ? rawArgs["name"].trim() : "";
      if (!studentName) throw new Error("اسم الطالب مطلوب");
      return executors.find_student({ name: studentName });
    }
    case "attendance_on_date": {
      const date = toOptionalDate(rawArgs["date"]);
      if (!date) throw new Error("تاريخ غير صالح (YYYY-MM-DD)");
      return executors.attendance_on_date({ date });
    }
    case "ranking": {
      const order = rawArgs["order"] === "least" ? "least" : "most";
      const rawLimit =
        typeof rawArgs["limit"] === "number" && Number.isFinite(rawArgs["limit"])
          ? Math.trunc(rawArgs["limit"])
          : null;
      const limit = rawLimit !== null ? Math.min(500, Math.max(1, rawLimit)) : null;
      return executors.ranking({
        from: toOptionalDate(rawArgs["from"]),
        to: toOptionalDate(rawArgs["to"]),
        order,
        limit,
      });
    }
    case "daily_counts":
      return executors.daily_counts({
        from: toOptionalDate(rawArgs["from"]),
        to: toOptionalDate(rawArgs["to"]),
      });
    case "staff_recording_counts": {
      const roleRaw = rawArgs["role"];
      const role: "all" | "teacher" | "admin" =
        roleRaw === "teacher" || roleRaw === "admin" ? roleRaw : "all";
      const staffNameRaw =
        typeof rawArgs["staff_name"] === "string" ? rawArgs["staff_name"].trim() : "";
      return executors.staff_recording_counts({
        from: toOptionalDate(rawArgs["from"]),
        to: toOptionalDate(rawArgs["to"]),
        role,
        staff_name: staffNameRaw || null,
      });
    }
    case "list_notes":
      return executors.list_notes();
    case "save_note": {
      const title = typeof rawArgs["title"] === "string" ? rawArgs["title"].trim() : "";
      const content = typeof rawArgs["content"] === "string" ? rawArgs["content"].trim() : "";
      if (!title || !content) throw new Error("عنوان الملاحظة ومحتواها مطلوبان");
      return executors.save_note({ title, content });
    }
    default:
      throw new Error(`أداة غير معروفة: ${name}`);
  }
}

export function convertUIMessagesToGeminiContents(messages: readonly UIMessage[]): Content[] {
  const out: Content[] = [];
  for (const m of messages) {
    if (m.role !== "user" && m.role !== "assistant") continue;
    const text = m.parts
      .filter(
        (p): p is { type: "text"; text: string } =>
          p.type === "text" && typeof p.text === "string" && p.text.trim().length > 0,
      )
      .map((p) => p.text)
      .join("\n")
      .trim();
    if (!text) continue;
    const role: "user" | "model" = m.role === "assistant" ? "model" : "user";
    const prev = out.at(-1);
    if (prev && prev.role === role && prev.parts) {
      prev.parts.push({ text });
    } else {
      out.push({ role, parts: [{ text }] });
    }
  }
  while (out.length > 0 && out[0]?.role === "model") {
    out.shift();
  }
  return out;
}

const KNOWN_ASSISTANT_ERROR_MESSAGES = new Set([
  "تحقّق من مفتاح المساعد الذكي (GEMINI_API_KEY) في الإعدادات.",
  "تعذّر التحقق من صلاحية مفتاح المساعد الذكي (GEMINI_API_KEY).",
  "نموذج المساعد الذكي غير متاح حالياً، حاول مرة أخرى.",
  "انتهى رصيد الذكاء الاصطناعي في مساحة العمل.",
  "طلبات كثيرة، انتظر قليلاً ثم حاول مجدداً.",
  "الخدمة مزدحمة مؤقتاً بسبب كثرة الطلبات، حاول مرة أخرى بعد لحظة.",
  "تعذّر قراءة بيانات الطلاب والحضور من قاعدة البيانات.",
  "تعذّر الاتصال بخدمة المساعد الذكي، حاول مرة أخرى.",
  "تعذّر الحصول على إجابة، حاول مرة أخرى.",
]);

export function readableGeminiError(error: unknown): string {
  const status = extractApiErrorStatus(error);
  const msg = extractErrorText(error);
  if (KNOWN_ASSISTANT_ERROR_MESSAGES.has(msg)) {
    return msg;
  }
  if (status === 400 && /API_KEY_INVALID|api key/i.test(msg)) {
    return "تحقّق من مفتاح المساعد الذكي (GEMINI_API_KEY) في الإعدادات.";
  }
  if (status === 401 || status === 403 || /PERMISSION_DENIED/i.test(msg)) {
    return "تعذّر التحقق من صلاحية مفتاح المساعد الذكي (GEMINI_API_KEY).";
  }
  if (status === 404 || /NOT_FOUND/i.test(msg)) {
    return "نموذج المساعد الذكي غير متاح حالياً، حاول مرة أخرى.";
  }
  if (status === 402) return "انتهى رصيد الذكاء الاصطناعي في مساحة العمل.";
  if (status === 429 || /RESOURCE_EXHAUSTED|quota/i.test(msg)) {
    return "طلبات كثيرة، انتظر قليلاً ثم حاول مجدداً.";
  }
  if (
    error instanceof UpstreamTimeoutError ||
    status === 500 ||
    status === 502 ||
    status === 503 ||
    status === 504 ||
    /UNAVAILABLE|high demand|overloaded|timeout/i.test(msg)
  ) {
    return "الخدمة مزدحمة مؤقتاً بسبب كثرة الطلبات، حاول مرة أخرى بعد لحظة.";
  }
  if (/Firestore|قاعدة البيانات|ECONNREFUSED/i.test(msg)) {
    return "تعذّر قراءة بيانات الطلاب والحضور من قاعدة البيانات.";
  }
  if (/fetch failed|ECONNRESET|ETIMEDOUT|ENOTFOUND|network/i.test(msg)) {
    return "تعذّر الاتصال بخدمة المساعد الذكي، حاول مرة أخرى.";
  }
  return "تعذّر الحصول على إجابة، حاول مرة أخرى.";
}

function logAndFormatAssistantError(label: string, error: unknown): string {
  if (error instanceof Error && KNOWN_ASSISTANT_ERROR_MESSAGES.has(error.message)) {
    return error.message;
  }
  console.error(label, error);
  return readableGeminiError(error);
}

async function handleWithGemini(
  geminiKey: string,
  auth: {
    idToken: string;
    userId: string;
    mosqueId: string;
    mosqueName: string;
    isPrimaryAdmin: boolean;
  },
  conversationId: string | null,
  messages: UIMessage[],
  today: string,
  notes: readonly AssistantNoteItem[],
  signal: AbortSignal,
): Promise<Response> {
  const ai = getAssistantGeminiClient(geminiKey);
  const executors = buildToolExecutors(
    dataLoader(auth.idToken, auth.mosqueId, auth.isPrimaryAdmin),
    {
      idToken: auth.idToken,
      userId: auth.userId,
      mosqueId: auth.mosqueId,
      conversationId,
    },
  );
  const contents = convertUIMessagesToGeminiContents(messages);
  if (contents.length === 0) {
    return json(400, "الرسالة فارغة");
  }
  const systemInstruction = instructions(today, auth.mosqueName, notes);

  const stream = createUIMessageStream({
    originalMessages: messages,
    execute: async ({ writer }) => {
      writer.write({ type: "start" });

      for (let step = 0; step < MAX_TOOL_STEPS; step++) {
        writer.write({ type: "start-step" });

        const available = assistantModelCooldowns.getAvailableModels();
        const candidateModels: readonly string[] =
          available.length > 0 ? available : GEMINI_ASSISTANT_MODELS;

        let textId: string | null = null;
        const modelParts: Part[] = [];
        const pendingToolCalls: Array<{
          uiId: string;
          geminiId?: string | undefined;
          name: string;
          args: Record<string, unknown>;
        }> = [];

        let lastStepErr: unknown = null;
        let completedStepStream = false;

        for (let idx = 0; idx < candidateModels.length; idx++) {
          const model = candidateModels[idx]!;
          textId = null;
          modelParts.length = 0;
          pendingToolCalls.length = 0;

          try {
            const responseStream = await withTimeout(
              ai.models.generateContentStream({
                model,
                contents,
                config: {
                  systemInstruction,
                  tools: [{ functionDeclarations: GEMINI_FUNCTION_DECLARATIONS }],
                  thinkingConfig: { thinkingLevel: thinkingLevelForAssistantModel(model) },
                  abortSignal: signal,
                },
              }),
              ASSISTANT_ATTEMPT_TIMEOUT_MS,
            );

            for await (const chunk of responseStream) {
              const chunkParts = chunk.candidates?.[0]?.content?.parts ?? [];
              if (chunkParts.length > 0) {
                for (const part of chunkParts) {
                  modelParts.push(part);
                  if (part.functionCall?.name) {
                    const geminiId = part.functionCall.id || undefined;
                    pendingToolCalls.push({
                      uiId: geminiId || generateId(),
                      geminiId,
                      name: part.functionCall.name,
                      args: (part.functionCall.args ?? {}) as Record<string, unknown>,
                    });
                  } else if (
                    !part.thought &&
                    typeof part.text === "string" &&
                    part.text.length > 0
                  ) {
                    if (!textId) {
                      textId = generateId();
                      writer.write({ type: "text-start", id: textId });
                    }
                    writer.write({ type: "text-delta", id: textId, delta: part.text });
                  }
                }
              } else if (chunk.text) {
                if (!textId) {
                  textId = generateId();
                  writer.write({ type: "text-start", id: textId });
                }
                writer.write({ type: "text-delta", id: textId, delta: chunk.text });
                modelParts.push({ text: chunk.text });
              }
            }

            if (pendingToolCalls.length === 0 && !textId) {
              throw new Error("EMPTY_ASSISTANT_RESPONSE");
            }

            assistantModelCooldowns.clearModel(model);
            completedStepStream = true;
            break;
          } catch (attemptErr) {
            lastStepErr = attemptErr;
            if (signal.aborted || textId !== null) {
              throw attemptErr;
            }
            const status = extractApiErrorStatus(attemptErr);
            if (status === 429) {
              assistantModelCooldowns.markQuotaExceeded(model, attemptErr);
            } else if (status === 404) {
              assistantModelCooldowns.markModelUnsupported(model);
            } else if (
              attemptErr instanceof UpstreamTimeoutError ||
              (status !== undefined && status >= 500)
            ) {
              assistantModelCooldowns.markTransientFailure(model);
            }

            const isRetryableEmpty =
              attemptErr instanceof Error && attemptErr.message === "EMPTY_ASSISTANT_RESPONSE";
            const hasMoreModels = idx < candidateModels.length - 1;
            if (hasMoreModels && (isRetryableEmpty || shouldFallbackToNextModel(status))) {
              console.warn(
                `[assistant] switching from ${model} (status=${status ?? (isRetryableEmpty ? "empty" : "network")}) to fallback model`,
              );
              await sleepAbortable(300, signal);
              continue;
            }
            throw attemptErr;
          }
        }

        if (!completedStepStream) {
          throw lastStepErr ?? new Error("تعذّر الحصول على إجابة، حاول مرة أخرى.");
        }

        if (textId) {
          writer.write({ type: "text-end", id: textId });
        }

        if (pendingToolCalls.length === 0) {
          writer.write({ type: "finish-step" });
          writer.write({ type: "finish", finishReason: "stop" });
          return;
        }

        contents.push({ role: "model", parts: modelParts });

        const functionResponseParts: Part[] = [];
        for (const call of pendingToolCalls) {
          writer.write({
            type: "tool-input-available",
            toolCallId: call.uiId,
            toolName: call.name,
            input: call.args,
          });
          try {
            const output = await runToolCall(executors, call.name, call.args);
            writer.write({
              type: "tool-output-available",
              toolCallId: call.uiId,
              output,
            });
            functionResponseParts.push({
              functionResponse: {
                ...(call.geminiId ? { id: call.geminiId } : {}),
                name: call.name,
                response: { result: output },
              },
            });
          } catch (toolErr) {
            const errMsg = toolErr instanceof Error ? toolErr.message : "تعذّر تنفيذ الأداة";
            writer.write({
              type: "tool-output-error",
              toolCallId: call.uiId,
              errorText: errMsg,
            });
            functionResponseParts.push({
              functionResponse: {
                ...(call.geminiId ? { id: call.geminiId } : {}),
                name: call.name,
                response: { error: errMsg },
              },
            });
          }
        }

        contents.push({ role: "user", parts: functionResponseParts });
        writer.write({ type: "finish-step" });
      }

      writer.write({ type: "finish", finishReason: "stop" });
    },
    onFinish: async ({ messages: all }) => {
      if (all.length === 0 || all.at(-1)?.role !== "assistant") return;
      try {
        await saveAssistantConversationMessagesRest(
          auth.idToken,
          auth.userId,
          auth.mosqueId,
          conversationId,
          all,
        );
      } catch (error) {
        console.error("assistant: failed to save conversation", error);
      }
    },
    onError: (error) => logAndFormatAssistantError("assistant gemini error", error),
  });

  return createUIMessageStreamResponse({ stream });
}

export async function handleAssistant(request: Request): Promise<Response> {
  const resolved = await resolveSessionRest(request);
  if (!resolved || resolved.session.role !== "admin") return json(403, "المساعد متاح للمدير فقط");
  if (!verifySameOriginMutation(request)) {
    return json(403, "طلب غير مصرّح به");
  }

  const geminiKey = process.env["GEMINI_API_KEY"]?.trim();
  const rawLovableKey = process.env["LOVABLE_API_KEY"]?.trim();
  const lovableKey = rawLovableKey && rawLovableKey.length >= 20 ? rawLovableKey : undefined;

  if (!geminiKey && !lovableKey) {
    return json(
      503,
      "خدمة المساعد غير مفعّلة: أضف GEMINI_API_KEY في الإعدادات (Settings > Secrets)",
    );
  }

  let body: { messages?: unknown; today?: unknown; conversationId?: unknown; mosqueId?: unknown };
  try {
    body = await request.json();
  } catch {
    return json(400, "طلب غير صالح");
  }

  const bodyMosqueId = typeof body.mosqueId === "string" ? body.mosqueId : null;
  const scoped = await resolveScopedMosqueRest(request, resolved, bodyMosqueId);
  if (!scoped.ok) return json(scoped.status, scoped.error);

  let messages: UIMessage[];
  try {
    messages = await validateUIMessages({ messages: body.messages });
  } catch {
    return json(400, "رسائل غير صالحة");
  }
  const today =
    typeof body.today === "string" && DATE_RE.test(body.today)
      ? body.today
      : new Date().toISOString().slice(0, 10);
  const conversationId =
    typeof body.conversationId === "string" &&
    body.conversationId.trim().length > 0 &&
    body.conversationId.trim().length <= 128
      ? body.conversationId.trim()
      : null;

  const chatState = await getAssistantChatStateRest(
    resolved.user.idToken,
    resolved.user.uid,
    scoped.mosqueId,
  ).catch(() => ({ conversations: [], notes: [] as AssistantNoteItem[], toolRuns: 0 }));

  if (geminiKey) {
    return handleWithGemini(
      geminiKey,
      {
        idToken: resolved.user.idToken,
        userId: resolved.user.uid,
        mosqueId: scoped.mosqueId,
        mosqueName: scoped.mosqueName,
        isPrimaryAdmin: resolved.session.isPrimaryAdmin,
      },
      conversationId,
      messages,
      today,
      chatState.notes,
      request.signal,
    );
  }

  const runIdFetch = createLovableAiGatewayRunIdFetch(getLovableAiGatewayRunId(request));
  const provider = createOpenAI({
    baseURL: GATEWAY_URL,
    apiKey: lovableKey!,
    headers: { "Lovable-API-Key": lovableKey!, "X-Lovable-AIG-SDK": "vercel-ai-sdk" },
    fetch: runIdFetch.fetch,
  });

  const executors = buildToolExecutors(
    dataLoader(resolved.user.idToken, scoped.mosqueId, resolved.session.isPrimaryAdmin),
    {
      idToken: resolved.user.idToken,
      userId: resolved.user.uid,
      mosqueId: scoped.mosqueId,
      conversationId,
    },
  );
  const result = streamText({
    model: provider.responses(GATEWAY_MODEL),
    instructions: instructions(today, scoped.mosqueName, chatState.notes),
    messages: await convertToModelMessages(messages),
    tools: buildAiSdkTools(executors),
    stopWhen: isStepCount(20),
    abortSignal: request.signal,
    providerOptions: {
      openai: {
        forceReasoning: true,
        reasoningEffort: "low",
        reasoningSummary: "auto",
        store: false,
        include: ["reasoning.encrypted_content"],
      },
    },
  });

  return withLovableAiGatewayRunIdHeader(
    result.toUIMessageStreamResponse({
      originalMessages: messages,
      sendReasoning: true,
      onFinish: async ({ messages: all }) => {
        if (all.length === 0 || all.at(-1)?.role !== "assistant") return;
        try {
          await saveAssistantConversationMessagesRest(
            resolved.user.idToken,
            resolved.user.uid,
            scoped.mosqueId,
            conversationId,
            all,
          );
        } catch (error) {
          console.error("assistant: failed to save conversation", error);
        }
      },
      onError: (error) => logAndFormatAssistantError("assistant stream error", error),
    }),
    runIdFetch,
  );
}
