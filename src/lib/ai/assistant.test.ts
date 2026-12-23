import type { UIMessage } from "ai";
import { describe, expect, it } from "vitest";
import {
  deriveConversationTitle,
  deriveLastMessagePreview,
  extractMessageText,
  normalizeStoredMessageRows,
  summarizeStaffAttendanceRecordings,
  validateAssistantNoteInput,
} from "../assistant-helpers";
import { UpstreamTimeoutError } from "../server/transcribe-resilience";
import {
  convertUIMessagesToGeminiContents,
  handleAssistant,
  readableGeminiError,
} from "./assistant.server";

describe("Assistant Gemini adapter", () => {
  it("converts AI SDK UIMessages into Gemini Content turns while ignoring empty/non-text parts", () => {
    const messages: UIMessage[] = [
      {
        id: "m1",
        role: "user",
        parts: [{ type: "text", text: "من أكثر 10 طلاب حضوراً؟" }],
      },
      {
        id: "m2",
        role: "assistant",
        parts: [
          {
            type: "tool-ranking",
            toolCallId: "tc1",
            state: "output-available",
            input: { order: "most", limit: 10 },
            output: { rows: [] },
          } as unknown as UIMessage["parts"][number],
          { type: "text", text: "أكثر الطلاب حضوراً هم أويس جنيد وحمزة الغربي." },
        ],
      },
      {
        id: "m3",
        role: "user",
        parts: [{ type: "text", text: "كم يوماً حضر أويس؟" }],
      },
    ];

    expect(convertUIMessagesToGeminiContents(messages)).toEqual([
      { role: "user", parts: [{ text: "من أكثر 10 طلاب حضوراً؟" }] },
      { role: "model", parts: [{ text: "أكثر الطلاب حضوراً هم أويس جنيد وحمزة الغربي." }] },
      { role: "user", parts: [{ text: "كم يوماً حضر أويس؟" }] },
    ]);
  });

  it("rejects unauthenticated requests with 403 JSON before checking API keys", async () => {
    const req = new Request("http://localhost:3000/api/assistant", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ messages: [] }),
    });
    const res = await handleAssistant(req);
    expect(res.status).toBe(403);
    const body = (await res.json()) as { error?: { message?: string } };
    expect(body.error?.message).toBe("المساعد متاح للمدير فقط");
  });

  it("merges consecutive user turns when an intermediate assistant message has no text", () => {
    const messages: UIMessage[] = [
      { id: "u1", role: "user", parts: [{ type: "text", text: "السؤال الأول" }] },
      {
        id: "a1",
        role: "assistant",
        parts: [
          {
            type: "tool-overview",
            toolCallId: "t1",
            state: "output-available",
            input: {},
            output: { students: 72 },
          } as unknown as UIMessage["parts"][number],
        ],
      },
      { id: "u2", role: "user", parts: [{ type: "text", text: "السؤال الثاني" }] },
    ];
    expect(convertUIMessagesToGeminiContents(messages)).toEqual([
      { role: "user", parts: [{ text: "السؤال الأول" }, { text: "السؤال الثاني" }] },
    ]);
  });

  it("extracts text, derives conversation metadata, validates notes, and normalizes stored message rows", () => {
    const msgs: UIMessage[] = [
      { id: "m1", role: "user", parts: [{ type: "text", text: "من أكثر الطلاب حضوراً؟" }] },
      { id: "m2", role: "assistant", parts: [{ type: "text", text: "حمزة الغربي في الصدارة." }] },
    ];
    expect(extractMessageText(msgs[0]?.parts)).toBe("من أكثر الطلاب حضوراً؟");
    expect(deriveConversationTitle(msgs)).toBe("من أكثر الطلاب حضوراً؟");
    expect(deriveLastMessagePreview(msgs)).toBe("حمزة الغربي في الصدارة.");
    expect(validateAssistantNoteInput({ title: "أ", content: "ملاحظة" }).ok).toBe(false);
    expect(validateAssistantNoteInput({ title: "قاعدة", content: "تفاصيل القاعدة" })).toEqual({
      ok: true,
      title: "قاعدة",
      content: "تفاصيل القاعدة",
    });

    const normalized = normalizeStoredMessageRows([
      {
        id: "c1:m1",
        role: "user",
        textContent: "مرحبا",
        partsJson: JSON.stringify([{ type: "text", text: "مرحبا" }]),
      },
      {
        id: "c1:m2",
        role: "assistant",
        textContent: "أهلاً",
        partsJson: "corrupted",
      },
    ]);
    expect(normalized).toHaveLength(2);
    expect(normalized[1]?.parts).toEqual([{ type: "text", text: "أهلاً" }]);
  });

  it("summarizes attendance recording counts per teacher and admin including zero-count staff", () => {
    const staffAccounts = [
      {
        id: "acc1",
        uid: "u_primary",
        name: "الشيخ أحمد",
        username: "ahmad",
        email: "ahmad@rijal-alfajr.app",
        role: "admin" as const,
        isPrimaryAdmin: true,
      },
      {
        id: "acc2",
        uid: "u_teacher1",
        name: "أبو عمر",
        username: "abuomar",
        email: "abuomar@rijal-alfajr.app",
        role: "teacher" as const,
        isPrimaryAdmin: false,
      },
      {
        id: "acc3",
        uid: "u_teacher2",
        name: "أبو بكر",
        username: "abubakr",
        email: "abubakr@rijal-alfajr.app",
        role: "teacher" as const,
        isPrimaryAdmin: false,
      },
    ];

    const attendance = [
      // Matched by UID
      {
        attended_on: "2026-12-10",
        recorded_by_uid: "u_teacher1",
        recorded_by_name: "أبو عمر",
        recorded_by_email: "abuomar@rijal-alfajr.app",
      },
      // Matched by email even if UID differs
      {
        attended_on: "2026-12-10",
        recorded_by_uid: "",
        recorded_by_name: "",
        recorded_by_email: "ABUOMAR@rijal-alfajr.app",
      },
      // Matched by normalized Arabic name
      {
        attended_on: "2026-12-11",
        recorded_by_uid: "",
        recorded_by_name: "الشيخ احمد",
        recorded_by_email: "",
      },
      // Out-of-range record (excluded when filtered)
      {
        attended_on: "2026-12-01",
        recorded_by_uid: "u_teacher1",
        recorded_by_name: "أبو عمر",
        recorded_by_email: "abuomar@rijal-alfajr.app",
      },
      // Unmatched recorder (e.g., deleted staff or primary admin hidden from sub-admin)
      {
        attended_on: "2026-12-11",
        recorded_by_uid: "u_other",
        recorded_by_name: "مشرف سابق",
        recorded_by_email: "former@rijal-alfajr.app",
      },
    ];

    const full = summarizeStaffAttendanceRecordings({ staffAccounts, attendance });
    expect(full.total_in_range).toBe(5);
    expect(full.total_recordings).toBe(5);
    expect(full.teachers_count).toBe(2);
    expect(full.admins_count).toBe(1);
    expect(
      full.staff.map((s) => [s.name, s.role_label, s.recordings_count, s.active_days]),
    ).toEqual([
      ["أبو عمر", "معلم", 3, 2],
      ["الشيخ أحمد", "مدير أساسي", 1, 1],
      ["مشرف سابق", "مدير / حساب آخر", 1, 1],
      ["أبو بكر", "معلم", 0, 0],
    ]);

    const teachersOnly = summarizeStaffAttendanceRecordings({
      staffAccounts,
      attendance,
      from: "2026-12-10",
      to: "2026-12-11",
      roleFilter: "teacher",
    });
    expect(teachersOnly.total_in_range).toBe(4);
    expect(teachersOnly.total_recordings).toBe(2);
    expect(teachersOnly.staff.map((s) => [s.name, s.recordings_count])).toEqual([
      ["أبو عمر", 2],
      ["أبو بكر", 0],
    ]);

    const byName = summarizeStaffAttendanceRecordings({
      staffAccounts,
      attendance,
      staffNameQuery: "احمد",
    });
    expect(byName.staff).toHaveLength(1);
    expect(byName.staff[0]?.name).toBe("الشيخ أحمد");
    expect(byName.staff[0]?.recordings_count).toBe(1);
  });

  it("drops leading model turns when converting UIMessages for Gemini", () => {
    const messages: UIMessage[] = [
      { id: "a0", role: "assistant", parts: [{ type: "text", text: "رسالة سابقة" }] },
      { id: "u1", role: "user", parts: [{ type: "text", text: "من حضر اليوم؟" }] },
    ];
    expect(convertUIMessagesToGeminiContents(messages)).toEqual([
      { role: "user", parts: [{ text: "من حضر اليوم؟" }] },
    ]);
  });

  it("maps 503 high-demand, timeout, 429 quota, and network errors cleanly without duplicate re-mapping", () => {
    const highDemand503 = Object.assign(
      new Error(
        '{"error":{"code":503,"message":"This model is currently experiencing high demand.","status":"UNAVAILABLE"}}',
      ),
      { status: 503 },
    );
    expect(readableGeminiError(highDemand503)).toBe(
      "الخدمة مزدحمة مؤقتاً بسبب كثرة الطلبات، حاول مرة أخرى بعد لحظة.",
    );

    expect(readableGeminiError(new UpstreamTimeoutError())).toBe(
      "الخدمة مزدحمة مؤقتاً بسبب كثرة الطلبات، حاول مرة أخرى بعد لحظة.",
    );

    expect(
      readableGeminiError(Object.assign(new Error("RESOURCE_EXHAUSTED"), { status: 429 })),
    ).toBe("طلبات كثيرة، انتظر قليلاً ثم حاول مجدداً.");

    expect(readableGeminiError(new Error("fetch failed"))).toBe(
      "تعذّر الاتصال بخدمة المساعد الذكي، حاول مرة أخرى.",
    );

    const alreadyTranslated = new Error("تعذّر الحصول على إجابة، حاول مرة أخرى.");
    expect(readableGeminiError(alreadyTranslated)).toBe("تعذّر الحصول على إجابة، حاول مرة أخرى.");
  });
});
