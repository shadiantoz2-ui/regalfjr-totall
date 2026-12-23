import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { VoiceNamePicker } from "@/components/VoiceNamePicker";
import type { Student } from "@/lib/types";

const mockStudents: Student[] = [
  { id: "1", full_name: "محمد أحمد العتيبي", created_at: "2026-01-01T00:00:00Z" },
  { id: "2", full_name: "خالد سعد القحطاني", created_at: "2026-01-01T00:00:00Z" },
];

const transcribeMocks = vi.hoisted(() => ({
  isServerTranscriptionConfigured: vi.fn<() => Promise<boolean>>(),
  isServerTranscriptionCoolingDown: vi.fn<() => boolean>(),
  transcribeAudio: vi.fn<(file: File) => Promise<string>>(),
}));

const recordMocks = vi.hoisted(() => ({
  recordWav: vi.fn(),
  queryMicPermissionState: vi.fn<() => Promise<PermissionState | "unknown">>(),
}));

vi.mock("@/lib/transcribe-client", () => transcribeMocks);
vi.mock("@/lib/record-wav", () => recordMocks);

type FakeSpeechEvent = {
  results: Array<Array<{ transcript: string }> & { isFinal: boolean }>;
};

class FakeSpeechRecognition {
  static lastInstance: FakeSpeechRecognition | null = null;
  lang = "ar-SA";
  interimResults = true;
  continuous = true;
  maxAlternatives = 5;
  onresult: ((event: FakeSpeechEvent) => void) | null = null;
  onerror: ((event: { error: string }) => void) | null = null;
  onend: (() => void) | null = null;
  started = false;

  constructor() {
    FakeSpeechRecognition.lastInstance = this;
  }

  start() {
    this.started = true;
  }

  stop() {
    this.onend?.();
  }

  abort() {
    this.onend?.();
  }
}

describe("VoiceNamePicker", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    FakeSpeechRecognition.lastInstance = null;
    transcribeMocks.isServerTranscriptionConfigured.mockResolvedValue(false);
    transcribeMocks.isServerTranscriptionCoolingDown.mockReturnValue(false);
    recordMocks.queryMicPermissionState.mockResolvedValue("unknown");
    Object.defineProperty(navigator, "mediaDevices", {
      configurable: true,
      value: { getUserMedia: vi.fn() },
    });
    (
      window as unknown as { SpeechRecognition?: unknown; webkitSpeechRecognition?: unknown }
    ).SpeechRecognition = undefined;
    (window as unknown as { webkitSpeechRecognition?: unknown }).webkitSpeechRecognition =
      FakeSpeechRecognition;
  });

  it("always uses direct browser SpeechRecognition first even when server transcription is configured", async () => {
    transcribeMocks.isServerTranscriptionConfigured.mockResolvedValue(true);
    const onConfirm = vi.fn().mockResolvedValue("recorded");
    const onRegister = vi.fn();

    render(
      <VoiceNamePicker students={mockStudents} onConfirm={onConfirm} onRegister={onRegister} />,
    );

    fireEvent.click(screen.getByRole("button", { name: "ابدأ التسجيل" }));
    const rec = FakeSpeechRecognition.lastInstance;
    expect(rec?.started).toBe(true);
    expect(rec?.continuous).toBe(true);
    expect(recordMocks.recordWav).not.toHaveBeenCalled();
    expect(transcribeMocks.isServerTranscriptionConfigured).not.toHaveBeenCalled();

    const r1 = Object.assign([{ transcript: "خالد" }, { transcript: "خالد القحطاني" }], {
      isFinal: true,
    });
    const r2 = Object.assign([{ transcript: "خالد" }], { isFinal: false });
    rec?.onresult?.({ results: [r1, r2] });

    fireEvent.click(screen.getByRole("button", { name: "إيقاف التسجيل" }));

    await waitFor(() => {
      expect(screen.getByText("خالد سعد القحطاني")).toBeInTheDocument();
    });
  });

  it("recovers cleanly to typing when SpeechRecognition errors", async () => {
    render(<VoiceNamePicker students={mockStudents} onConfirm={vi.fn()} onRegister={vi.fn()} />);

    fireEvent.click(screen.getByRole("button", { name: "ابدأ التسجيل" }));
    const rec = FakeSpeechRecognition.lastInstance;
    rec?.onerror?.({ error: "network" });
    rec?.onend?.();

    await waitFor(() => {
      expect(screen.getByRole("button", { name: "كتابة الاسم" })).toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole("button", { name: "كتابة الاسم" }));
    expect(screen.getByPlaceholderText("الاسم والكنية")).toBeInTheDocument();
  });

  it("falls back to WAV recording + /api/transcribe when browser lacks SpeechRecognition and allows retrying on transient error", async () => {
    (window as unknown as { webkitSpeechRecognition?: unknown }).webkitSpeechRecognition =
      undefined;
    transcribeMocks.isServerTranscriptionConfigured.mockResolvedValue(true);
    const stopMock = vi
      .fn()
      .mockResolvedValue(new File([new Uint8Array(2048)], "name.wav", { type: "audio/wav" }));
    recordMocks.recordWav.mockResolvedValue({
      stop: stopMock,
      cancel: vi.fn(),
      level: () => 0.2,
    });
    transcribeMocks.transcribeAudio
      .mockRejectedValueOnce(new Error("تعذّر الاتصال بخدمة التعرف على الصوت"))
      .mockResolvedValueOnce("احمد ادم ال علي");

    render(<VoiceNamePicker students={mockStudents} onConfirm={vi.fn()} onRegister={vi.fn()} />);
    await waitFor(() => expect(transcribeMocks.isServerTranscriptionConfigured).toHaveBeenCalled());

    fireEvent.click(screen.getByRole("button", { name: "ابدأ التسجيل" }));
    await waitFor(() => expect(recordMocks.recordWav).toHaveBeenCalled());

    fireEvent.click(screen.getByRole("button", { name: "إيقاف التسجيل" }));
    await waitFor(() => {
      expect(
        screen.getByRole("button", { name: /إعادة المحاولة بنفس التسجيل/ }),
      ).toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole("button", { name: /إعادة المحاولة بنفس التسجيل/ }));
    await waitFor(() => {
      expect(screen.getByText("«أحمد آدم آل علي»")).toBeInTheDocument();
    });
    expect(stopMock).toHaveBeenCalledTimes(1);
    expect(transcribeMocks.transcribeAudio).toHaveBeenCalledTimes(2);
  });

  it("offers add and edit options for heard name even when a fuzzy match is found", async () => {
    const fuzzyStudents: Student[] = [
      { id: "9", full_name: "عدي علاوي", created_at: "2026-01-01T00:00:00Z" },
    ];
    const onConfirm = vi.fn().mockResolvedValue("recorded");
    const onRegister = vi.fn().mockResolvedValue({
      status: "created",
      student: { id: "10", full_name: "عدي علوى", created_at: "2026-01-01T00:00:00Z" },
    });

    render(
      <VoiceNamePicker students={fuzzyStudents} onConfirm={onConfirm} onRegister={onRegister} />,
    );

    fireEvent.click(screen.getByRole("button", { name: /اكتب الاسم/ }));
    fireEvent.change(screen.getByPlaceholderText("الاسم والكنية"), {
      target: { value: "عدي علوى" },
    });
    fireEvent.click(screen.getByRole("button", { name: "بحث" }));

    expect(screen.getByText("عدي علاوي")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "تعديل" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "إضافة جديدة" }));

    await waitFor(() => {
      expect(onRegister).toHaveBeenCalledWith("عدي علوى");
    });
    expect(onConfirm).toHaveBeenCalled();
  });

  it("deduplicates cumulative SpeechRecognition segments for a new student name", async () => {
    render(<VoiceNamePicker students={mockStudents} onConfirm={vi.fn()} onRegister={vi.fn()} />);

    fireEvent.click(screen.getByRole("button", { name: "ابدأ التسجيل" }));
    const rec = FakeSpeechRecognition.lastInstance;

    const r1 = Object.assign([{ transcript: "سالم" }], { isFinal: true });
    const r2 = Object.assign([{ transcript: "سالم يوسف" }], { isFinal: true });
    const r3 = Object.assign([{ transcript: "سالم يوسف الدوسري" }], { isFinal: true });
    const r4 = Object.assign([{ transcript: "سالم يوسف الدوسري سالم يوسف الدوسري" }], {
      isFinal: false,
    });
    rec?.onresult?.({ results: [r1, r2, r3, r4] });

    fireEvent.click(screen.getByRole("button", { name: "إيقاف التسجيل" }));

    await waitFor(() => {
      expect(screen.getByText("«سالم يوسف الدوسري»")).toBeInTheDocument();
    });
  });

  it("restores hamzas and maddas for spoken student names", async () => {
    render(<VoiceNamePicker students={mockStudents} onConfirm={vi.fn()} onRegister={vi.fn()} />);

    fireEvent.click(screen.getByRole("button", { name: "ابدأ التسجيل" }));
    const rec = FakeSpeechRecognition.lastInstance;
    const r1 = Object.assign([{ transcript: "احمد ادم فواد الاحمد" }], { isFinal: true });
    rec?.onresult?.({ results: [r1] });

    fireEvent.click(screen.getByRole("button", { name: "إيقاف التسجيل" }));

    await waitFor(() => {
      expect(screen.getByText("«أحمد آدم فؤاد الأحمد»")).toBeInTheDocument();
    });
  });

  it("offers server fallback on browser network error and allows returning to direct browser speech on 429 quota error", async () => {
    transcribeMocks.isServerTranscriptionConfigured.mockResolvedValue(true);
    transcribeMocks.isServerTranscriptionCoolingDown.mockReturnValue(false);
    const stopMock = vi
      .fn()
      .mockResolvedValue(new File([new Uint8Array(2048)], "name.wav", { type: "audio/wav" }));
    recordMocks.recordWav.mockResolvedValue({
      stop: stopMock,
      cancel: vi.fn(),
      level: () => 0.2,
    });
    transcribeMocks.transcribeAudio.mockRejectedValueOnce(
      Object.assign(new Error("تم بلوغ الحد المؤقت لخدمة الصوت بسبب الضغط العالي"), {
        status: 429,
        code: "QUOTA_EXCEEDED",
      }),
    );

    render(<VoiceNamePicker students={mockStudents} onConfirm={vi.fn()} onRegister={vi.fn()} />);

    fireEvent.click(screen.getByRole("button", { name: "ابدأ التسجيل" }));
    const firstRec = FakeSpeechRecognition.lastInstance;
    firstRec?.onerror?.({ error: "network" });
    firstRec?.onend?.();

    await waitFor(() => {
      expect(screen.getByRole("button", { name: /التسجيل عبر الخادم/ })).toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole("button", { name: /التسجيل عبر الخادم/ }));
    await waitFor(() => expect(recordMocks.recordWav).toHaveBeenCalledTimes(1));

    fireEvent.click(screen.getByRole("button", { name: "إيقاف التسجيل" }));
    await waitFor(() => {
      expect(
        screen.getByRole("button", { name: /التسجيل المباشر عبر المتصفح/ }),
      ).toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole("button", { name: /التسجيل المباشر عبر المتصفح/ }));
    const rec = FakeSpeechRecognition.lastInstance;
    expect(rec?.started).toBe(true);

    const r1 = Object.assign([{ transcript: "محمد احمد العتيبي" }], { isFinal: true });
    rec?.onresult?.({ results: [r1] });
    fireEvent.click(screen.getByRole("button", { name: "إيقاف التسجيل" }));

    await waitFor(() => {
      expect(screen.getByText("محمد أحمد العتيبي")).toBeInTheDocument();
    });
  });

  it("skips redundant confirm when onRegister returns attendanceRecorded: true and keeps Done visible until clicked", async () => {
    const onConfirm = vi.fn().mockResolvedValue("recorded");
    const onRegister = vi.fn().mockResolvedValue({
      status: "created",
      attendanceRecorded: true,
      student: { id: "55", full_name: "طارق سالم الحربي", created_at: "2026-01-01T00:00:00Z" },
    });

    render(
      <VoiceNamePicker students={mockStudents} onConfirm={onConfirm} onRegister={onRegister} />,
    );

    fireEvent.click(screen.getByRole("button", { name: /اكتب الاسم/ }));
    fireEvent.change(screen.getByPlaceholderText("الاسم والكنية"), {
      target: { value: "طارق سالم الحربي" },
    });
    fireEvent.click(screen.getByRole("button", { name: "بحث" }));
    fireEvent.click(screen.getByRole("button", { name: "إضافة" }));

    await waitFor(() => {
      expect(screen.getByText("تم ✓")).toBeInTheDocument();
    });

    expect(onRegister).toHaveBeenCalledWith("طارق سالم الحربي");
    expect(onConfirm).not.toHaveBeenCalled();

    // Should NOT auto-dismiss even after several seconds
    await new Promise((r) => setTimeout(r, 1500));
    expect(screen.getByText("تم ✓")).toBeInTheDocument();

    // Clicking on the Done button returns to idle
    fireEvent.click(screen.getByRole("button", { name: /تم —/ }));
    expect(screen.getByRole("button", { name: "ابدأ التسجيل" })).toBeInTheDocument();
  });

  it("auto-falls back to WAV recording when SpeechRecognition emits not-allowed despite granted mic permission", async () => {
    recordMocks.queryMicPermissionState.mockResolvedValue("granted");
    transcribeMocks.isServerTranscriptionConfigured.mockResolvedValue(true);
    transcribeMocks.isServerTranscriptionCoolingDown.mockReturnValue(false);
    const stopMock = vi
      .fn()
      .mockResolvedValue(new File([new Uint8Array(2048)], "name.wav", { type: "audio/wav" }));
    recordMocks.recordWav.mockResolvedValue({
      stop: stopMock,
      cancel: vi.fn(),
      level: () => 0.25,
    });
    transcribeMocks.transcribeAudio.mockResolvedValue("خالد سعد القحطاني");

    render(<VoiceNamePicker students={mockStudents} onConfirm={vi.fn()} onRegister={vi.fn()} />);

    fireEvent.click(screen.getByRole("button", { name: "ابدأ التسجيل" }));
    const rec = FakeSpeechRecognition.lastInstance;
    rec?.onerror?.({ error: "not-allowed" });
    rec?.onend?.();

    await waitFor(() => expect(recordMocks.recordWav).toHaveBeenCalledTimes(1));
    expect(screen.getByRole("button", { name: "إيقاف التسجيل" })).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "إيقاف التسجيل" }));
    await waitFor(() => {
      expect(screen.getByText("خالد سعد القحطاني")).toBeInTheDocument();
    });
  });

  it("reports accurate message when mic permission is already granted but browser speech fails without server", async () => {
    recordMocks.queryMicPermissionState.mockResolvedValue("granted");
    transcribeMocks.isServerTranscriptionConfigured.mockResolvedValue(false);

    render(<VoiceNamePicker students={mockStudents} onConfirm={vi.fn()} onRegister={vi.fn()} />);

    fireEvent.click(screen.getByRole("button", { name: "ابدأ التسجيل" }));
    const rec = FakeSpeechRecognition.lastInstance;
    rec?.onerror?.({ error: "not-allowed" });
    rec?.onend?.();

    await waitFor(() => {
      expect(screen.getByText(/إذن الميكروفون مفعّل للموقع/)).toBeInTheDocument();
    });
    expect(screen.queryByText(/اسمح للموقع باستخدامه/)).not.toBeInTheDocument();
  });

  it("surfaces exact hardware-busy error from recordWav instead of mislabeling it as permission denied", async () => {
    (window as unknown as { webkitSpeechRecognition?: unknown }).webkitSpeechRecognition =
      undefined;
    recordMocks.recordWav.mockRejectedValue(
      new Error("الميكروفون مشغول في تطبيق أو تبويب آخر أو تعذّر تشغيله"),
    );

    render(<VoiceNamePicker students={mockStudents} onConfirm={vi.fn()} onRegister={vi.fn()} />);

    fireEvent.click(screen.getByRole("button", { name: "ابدأ التسجيل" }));

    await waitFor(() => {
      expect(screen.getByText(/الميكروفون مشغول في تطبيق أو تبويب آخر/)).toBeInTheDocument();
    });
    expect(screen.queryByText(/اسمح للموقع باستخدامه/)).not.toBeInTheDocument();
  });

  it("shows a circular edit button on matched existing students and renames before confirming attendance", async () => {
    const onConfirm = vi.fn().mockResolvedValue("recorded");
    const onRenameStudent = vi.fn().mockResolvedValue({
      status: "renamed",
      student: { id: "1", full_name: "محمد أحمد علي العتيبي", created_at: "2026-01-01T00:00:00Z" },
    });

    render(
      <VoiceNamePicker
        students={mockStudents}
        onConfirm={onConfirm}
        onRegister={vi.fn()}
        onRenameStudent={onRenameStudent}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: /اكتب الاسم/ }));
    fireEvent.change(screen.getByPlaceholderText("الاسم والكنية"), {
      target: { value: "محمد أحمد العتيبي" },
    });
    fireEvent.click(screen.getByRole("button", { name: "بحث" }));

    const editBtn = screen.getByRole("button", { name: "تعديل اسم محمد أحمد العتيبي" });
    expect(editBtn).toHaveClass("rounded-full");
    expect(screen.queryByTitle("عدد أيام الحضور")).not.toBeInTheDocument();

    fireEvent.click(editBtn);
    const input = screen.getByLabelText("تعديل اسم الطالب الموجود قبل تسجيل الحضور");
    expect(input).toHaveValue("محمد أحمد العتيبي");

    fireEvent.change(input, { target: { value: "محمد أحمد علي العتيبي" } });
    fireEvent.click(screen.getByRole("button", { name: "حفظ الاسم" }));

    await waitFor(() => {
      expect(onRenameStudent).toHaveBeenCalledWith(mockStudents[0], "محمد أحمد علي العتيبي");
      expect(screen.getByText("محمد أحمد علي العتيبي")).toHaveClass("font-alexandria");
    });

    fireEvent.click(screen.getByRole("button", { name: "تسجيل الحضور" }));
    await waitFor(() => {
      expect(onConfirm).toHaveBeenCalledWith(
        expect.objectContaining({ id: "1", full_name: "محمد أحمد علي العتيبي" }),
      );
    });
  });

  it("displays duplicate error when renaming a matched student to an existing student name", async () => {
    const onRenameStudent = vi.fn().mockResolvedValue({
      status: "duplicate",
      existing: "خالد سعد القحطاني",
    });

    render(
      <VoiceNamePicker
        students={mockStudents}
        onConfirm={vi.fn()}
        onRegister={vi.fn()}
        onRenameStudent={onRenameStudent}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: /اكتب الاسم/ }));
    fireEvent.change(screen.getByPlaceholderText("الاسم والكنية"), {
      target: { value: "محمد أحمد العتيبي" },
    });
    fireEvent.click(screen.getByRole("button", { name: "بحث" }));

    fireEvent.click(screen.getByRole("button", { name: "تعديل اسم محمد أحمد العتيبي" }));
    fireEvent.change(screen.getByLabelText("تعديل اسم الطالب الموجود قبل تسجيل الحضور"), {
      target: { value: "خالد سعد القحطاني" },
    });
    fireEvent.click(screen.getByRole("button", { name: "حفظ الاسم" }));

    await waitFor(() => {
      expect(screen.getByRole("alert")).toHaveTextContent("خالد سعد القحطاني");
    });
    expect(screen.getByText("محمد أحمد العتيبي")).toBeInTheDocument();
  });

  it("displays the recording teacher name when a student's attendance is duplicate", async () => {
    const onConfirm = vi.fn().mockResolvedValue({
      status: "duplicate",
      recordedByName: "أحمد علي",
    });

    render(
      <VoiceNamePicker
        students={mockStudents}
        onConfirm={onConfirm}
        onRegister={vi.fn()}
        duplicateText={(n) => `${n} — تم تسجيل حضوره اليوم مسبقاً`}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: /اكتب الاسم/ }));
    fireEvent.change(screen.getByPlaceholderText("الاسم والكنية"), {
      target: { value: "محمد أحمد العتيبي" },
    });
    fireEvent.click(screen.getByRole("button", { name: "بحث" }));
    fireEvent.click(screen.getByRole("button", { name: "تسجيل الحضور" }));

    await waitFor(() => {
      const alert = screen.getByRole("alert");
      expect(alert).toHaveTextContent("محمد أحمد العتيبي — تم تسجيل حضوره اليوم مسبقاً");
      expect(alert).toHaveTextContent("سجّل له الحضور:");
      expect(alert).toHaveTextContent("أحمد علي");
    });
  });
});
