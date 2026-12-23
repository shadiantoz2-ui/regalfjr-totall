import { createFileRoute } from "@tanstack/react-router";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { Download, Loader2, Lock, Sunrise, Trash2 } from "lucide-react";
import { toast } from "sonner";
import { AppShell } from "@/components/AppShell";
import { NoMosqueSelectedCard } from "@/components/NoMosqueSelectedCard";
import { VoiceNamePicker } from "@/components/VoiceNamePicker";
import { Button } from "@/components/ui/button";
import { ApiError } from "@/lib/api-client";
import { cleanDisplayName, formatDateLong, localDateKey } from "@/lib/arabic";
import {
  addStudentAndRecordAttendance,
  dayAttendanceQuery,
  deleteAttendance,
  myDayRecordingsQuery,
  recordAttendance,
  renameStudent,
  studentsQuery,
  teacherEntryQuery,
  type DayRow,
} from "@/lib/data";
import { getActiveMosqueId, useActiveMosqueId } from "@/lib/mosque-context";
import type { StaffRecordingItem, Student } from "@/lib/types";

export const Route = createFileRoute("/_authenticated/checkin")({
  head: () => ({
    meta: [
      { title: "تسجيل الحضور بالصوت — رجال الفجر" },
      { name: "description", content: "يقول الطالب اسمه وكنيته ليُسجَّل حضوره في رجال الفجر." },
      { property: "og:title", content: "تسجيل الحضور بالصوت — رجال الفجر" },
      { property: "og:description", content: "يقول الطالب اسمه وكنيته ليُسجَّل حضوره في رجال الفجر." },
      { property: "og:type", content: "website" },
      { name: "twitter:card", content: "summary_large_image" },
    ],
  }),
  loader: ({ context }) => {
    const mId = getActiveMosqueId() ?? context.mosqueId;
    if (!mId) return;
    if (context.role === "admin") {
      void context.queryClient.prefetchQuery(dayAttendanceQuery(localDateKey(), mId));
    } else {
      void context.queryClient.prefetchQuery(teacherEntryQuery(mId));
      void context.queryClient.prefetchQuery(myDayRecordingsQuery(localDateKey(), mId));
    }
    void context.queryClient.prefetchQuery(studentsQuery(mId));
  },
  component: CheckIn,
});

function useToday() {
  const [today, setToday] = useState(() => localDateKey());
  useEffect(() => {
    const t = window.setInterval(() => setToday(localDateKey()), 60_000);
    return () => window.clearInterval(t);
  }, []);
  return today;
}

function CheckIn() {
  const {
    role,
    userName,
    isPrimaryAdmin,
    mosqueId: contextMosqueId,
    mosqueName,
    mosqueLogoUrl,
  } = Route.useRouteContext();
  const activeMosqueId = useActiveMosqueId() ?? contextMosqueId;
  const studentsResult = useQuery({
    ...studentsQuery(activeMosqueId),
    enabled: Boolean(activeMosqueId),
  });
  const entrySetting = useQuery({
    ...teacherEntryQuery(activeMosqueId),
    enabled: Boolean(activeMosqueId) && role === "teacher",
  });
  const today = useToday();
  const qc = useQueryClient();

  const students = studentsResult.data ?? [];
  const showWelcome = role === "teacher" || (role === "admin" && Boolean(userName));
  const teacherEntryBlocked =
    role === "teacher" && entrySetting.data?.teacher_entry_enabled === false;

  return (
    <AppShell
      role={role}
      userName={userName}
      isPrimaryAdmin={isPrimaryAdmin}
      mosqueId={activeMosqueId}
      mosqueName={isPrimaryAdmin ? null : mosqueName}
      mosqueLogoUrl={isPrimaryAdmin ? null : mosqueLogoUrl}
    >
      {!activeMosqueId ? (
        <NoMosqueSelectedCard />
      ) : (
        <>
          {showWelcome && (
            <div className="mb-5 rounded-3xl border border-primary/30 bg-primary/10 px-5 py-3.5 text-center surface">
              <p className="font-display text-xl text-gradient-gold md:text-2xl">
                {userName ? `أهلاً وسهلاً بالأستاذ ${userName}` : "أهلاً وسهلاً بالأستاذ"}
              </p>
            </div>
          )}
          <div className="mb-5 flex items-center justify-center gap-2 text-muted-foreground">
            <Sunrise className="size-5 text-dawn" />
            <span className="text-base">{formatDateLong(today)}</span>
          </div>

          {studentsResult.isLoading ? (
            <div className="h-48 animate-pulse rounded-[2rem] surface" />
          ) : teacherEntryBlocked ? (
            <div
              role="status"
              className="rounded-[2rem] border border-destructive/40 p-8 text-center surface"
            >
              <div className="mx-auto grid size-16 place-items-center rounded-full border border-destructive/40 bg-destructive/15 text-destructive">
                <Lock className="size-8" />
              </div>
              <h2 className="font-display mt-4 text-2xl text-foreground">
                إدخال البيانات متوقف مؤقتاً
              </h2>
              <p className="mx-auto mt-2 max-w-md text-sm text-muted-foreground">
                أوقف المدير صلاحية تسجيل الحضور وإضافة الطلاب للمعلمين حالياً. يمكنك المتابعة بعد
                إعادة تفعيلها من الإدارة.
              </p>
            </div>
          ) : (
            <VoiceNamePicker
              students={students}
              onConfirm={async (s) => {
                try {
                  const date = localDateKey();
                  return await recordAttendance(qc, s, date);
                } catch (err) {
                  if (err instanceof ApiError && err.status === 403) {
                    void qc.invalidateQueries({ queryKey: ["teacher-entry"] });
                    toast.error(err.message);
                  }
                  throw err;
                }
              }}
              onRegister={async (name) => {
                try {
                  const date = localDateKey();
                  const res = await addStudentAndRecordAttendance(qc, name, date);
                  // students, attendance & my-day-recordings were optimistically updated in cache
                  void qc.invalidateQueries({ queryKey: ["students"], refetchType: "none" });
                  void qc.invalidateQueries({ queryKey: ["attendance"], refetchType: "none" });
                  void qc.invalidateQueries({
                    queryKey: ["my-day-recordings"],
                    refetchType: "none",
                  });
                  void qc.invalidateQueries({
                    queryKey: ["public-results"],
                    refetchType: "inactive",
                  });
                  void qc.invalidateQueries({
                    queryKey: ["platform-overview"],
                    refetchType: "inactive",
                  });
                  if (res.status === "invalid") throw new Error("invalid");
                  return res;
                } catch (err) {
                  if (err instanceof ApiError && err.status === 403) {
                    void qc.invalidateQueries({ queryKey: ["teacher-entry"] });
                    toast.error(err.message);
                  }
                  throw err;
                }
              }}
              onRenameStudent={async (student, nextName) => {
                try {
                  const res = await renameStudent(student.id, nextName, qc);
                  if (res.status !== "renamed") return res;
                  const updatedName = cleanDisplayName(nextName);
                  const updatedStudent: Student = { ...student, full_name: updatedName };
                  if (activeMosqueId) {
                    qc.setQueryData<Student[]>(["students", activeMosqueId], (old) =>
                      old
                        ? old.map((item) => (item.id === student.id ? updatedStudent : item))
                        : old,
                    );
                    qc.setQueryData<DayRow[]>(["attendance", activeMosqueId, today], (old) =>
                      old
                        ? old.map((row) =>
                            row.student_id === student.id
                              ? { ...row, full_name: updatedName }
                              : row,
                          )
                        : old,
                    );
                    qc.setQueryData<StaffRecordingItem[]>(
                      ["my-day-recordings", activeMosqueId, today],
                      (old) =>
                        old
                          ? old.map((row) =>
                              row.studentId === student.id
                                ? { ...row, studentName: updatedName }
                                : row,
                            )
                          : old,
                    );
                  }
                  void qc.invalidateQueries({
                    queryKey: ["student-attendance"],
                    refetchType: "inactive",
                  });
                  void qc.invalidateQueries({
                    queryKey: ["public-results"],
                    refetchType: "inactive",
                  });
                  void qc.invalidateQueries({
                    queryKey: ["platform-overview"],
                    refetchType: "inactive",
                  });
                  toast.success(`تم تعديل الاسم إلى ${updatedName}`);
                  return { status: "renamed", student: updatedStudent };
                } catch (err) {
                  if (err instanceof ApiError && err.status === 403) {
                    toast.error(err.message);
                  }
                  throw err;
                }
              }}
              duplicateText={(n) => `${n} — تم تسجيل حضوره اليوم مسبقاً`}
            />
          )}

          {role === "admin" && <TodayList date={today} mosqueId={activeMosqueId} />}

          {role === "teacher" && (
            <TeacherTodayList
              date={today}
              mosqueId={activeMosqueId}
              entryBlocked={teacherEntryBlocked}
            />
          )}
        </>
      )}
    </AppShell>
  );
}

function TeacherTodayList({
  date,
  mosqueId,
  entryBlocked,
}: {
  date: string;
  mosqueId: string;
  entryBlocked: boolean;
}) {
  const { data = [], isLoading } = useQuery(myDayRecordingsQuery(date, mosqueId));
  const qc = useQueryClient();
  const [downloading, setDownloading] = useState(false);
  const [deletingId, setDeletingId] = useState<string | null>(null);

  const handleDeleteRow = async (id: string, studentName: string) => {
    if (deletingId) return;
    setDeletingId(id);
    try {
      await deleteAttendance(id, qc);
      toast.success(`تم حذف حضور ${studentName}`);
    } catch (err) {
      if (err instanceof ApiError && err.status === 403) {
        void qc.invalidateQueries({ queryKey: ["teacher-entry"] });
        toast.error(err.message);
      } else {
        toast.error("تعذّر حذف الحضور، حاول مرة أخرى");
      }
    } finally {
      setDeletingId(null);
    }
  };

  const downloadMine = async () => {
    if (!data.length) return;
    setDownloading(true);
    try {
      const { downloadAttendanceExcel } = await import("@/lib/export-excel");
      const students = data.map((r) => ({
        id: r.studentId,
        full_name: r.studentName,
        created_at: r.recordedAt,
      }));
      const attendance = data.map((r) => ({
        id: r.id,
        student_id: r.studentId,
        attended_on: r.attendedOn,
        created_at: r.recordedAt,
      }));
      await downloadAttendanceExcel(students, attendance, `تسجيلاتي-${date}`);
      toast.success("تم تنزيل قائمة الطلاب الذين سجلتهم");
    } catch {
      toast.error("تعذّر تنزيل الأسماء");
    } finally {
      setDownloading(false);
    }
  };

  return (
    <section className="mt-8 rounded-[2rem] p-6 surface">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="font-display flex items-center gap-2 text-xl text-foreground">
            حضور اليوم
            <span className="rounded-full bg-gradient-gold px-3.5 py-0.5 text-base font-bold text-primary-foreground tabular-nums">
              {data.length}
            </span>
          </h2>
          <p className="mt-1 text-xs text-muted-foreground">الطلاب الذين قمت بتسجيلهم بحسابك فقط</p>
        </div>

        <Button
          type="button"
          variant="gold"
          size="sm"
          className="rounded-xl px-4"
          disabled={isLoading || data.length === 0 || downloading}
          onClick={downloadMine}
        >
          {downloading ? (
            <Loader2 className="size-4 animate-spin" />
          ) : (
            <Download className="size-4" />
          )}
          تنزيل الأسماء
        </Button>
      </div>

      {isLoading ? (
        <div className="mt-4 h-24 animate-pulse rounded-2xl bg-secondary/40" />
      ) : data.length === 0 ? (
        <p className="mt-4 text-center text-muted-foreground">لم تسجّل أي طالب بحسابك اليوم بعد</p>
      ) : (
        <ul className="mt-4 grid gap-2 sm:grid-cols-2">
          {data.map((r, i) => (
            <li
              key={r.id}
              className="flex animate-rise items-center gap-3 rounded-2xl bg-secondary/50 px-4 py-3"
            >
              <span className="grid size-7 shrink-0 place-items-center rounded-full bg-primary/15 text-xs font-bold text-primary tabular-nums">
                {data.length - i}
              </span>
              <span className="min-w-0 flex-1 truncate">{r.studentName}</span>
              <span className="text-xs text-muted-foreground tabular-nums" dir="ltr">
                {new Date(r.recordedAt).toLocaleTimeString("en-GB", {
                  hour: "2-digit",
                  minute: "2-digit",
                })}
              </span>
              {!entryBlocked && (
                <Button
                  type="button"
                  variant="ghost"
                  size="icon"
                  disabled={deletingId === r.id}
                  aria-label={`حذف حضور ${r.studentName}`}
                  title={`حذف حضور ${r.studentName}`}
                  className="size-8 shrink-0 text-muted-foreground hover:text-destructive"
                  onClick={() => void handleDeleteRow(r.id, r.studentName)}
                >
                  {deletingId === r.id ? (
                    <Loader2 className="size-4 animate-spin" />
                  ) : (
                    <Trash2 className="size-4" />
                  )}
                </Button>
              )}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

function TodayList({ date, mosqueId }: { date: string; mosqueId: string }) {
  const { data = [], isLoading } = useQuery(dayAttendanceQuery(date, mosqueId));
  const qc = useQueryClient();
  const [deletingId, setDeletingId] = useState<string | null>(null);

  const handleDeleteRow = async (id: string, fullName: string) => {
    if (deletingId) return;
    setDeletingId(id);
    try {
      await deleteAttendance(id, qc);
      toast.success(`تم حذف حضور ${fullName}`);
    } catch {
      toast.error("تعذّر حذف الحضور، حاول مرة أخرى");
    } finally {
      setDeletingId(null);
    }
  };

  return (
    <section className="mt-8 rounded-[2rem] p-6 surface">
      <div className="flex items-center justify-between">
        <h2 className="font-display flex items-center gap-2 text-xl text-foreground">
          حضور اليوم
          <span className="relative flex size-2.5" title="تحديث مباشر">
            <span className="absolute inline-flex size-full animate-ping rounded-full bg-success opacity-75" />
            <span className="relative inline-flex size-2.5 rounded-full bg-success" />
          </span>
        </h2>
        <span className="rounded-full bg-gradient-gold px-4 py-1 text-lg font-bold text-primary-foreground tabular-nums">
          {data.length}
        </span>
      </div>
      {isLoading ? (
        <div className="mt-4 h-24 animate-pulse rounded-2xl bg-secondary/40" />
      ) : data.length === 0 ? (
        <p className="mt-4 text-center text-muted-foreground">
          لم يُسجَّل أحد بعد. كن أول رجال الفجر اليوم 🌅
        </p>
      ) : (
        <ul className="mt-4 grid gap-2 sm:grid-cols-2">
          {data.map((r, i) => (
            <li
              key={r.id}
              className="flex animate-rise items-center gap-3 rounded-2xl bg-secondary/50 px-4 py-3"
            >
              <span className="grid size-7 shrink-0 place-items-center rounded-full bg-primary/15 text-xs font-bold text-primary tabular-nums">
                {data.length - i}
              </span>
              <span className="min-w-0 flex-1 truncate">{r.full_name}</span>
              <span className="text-xs text-muted-foreground tabular-nums" dir="ltr">
                {new Date(r.created_at).toLocaleTimeString("en-GB", {
                  hour: "2-digit",
                  minute: "2-digit",
                })}
              </span>
              <Button
                type="button"
                variant="ghost"
                size="icon"
                disabled={deletingId === r.id}
                aria-label={`حذف حضور ${r.full_name}`}
                title={`حذف حضور ${r.full_name}`}
                className="size-8 shrink-0 text-muted-foreground hover:text-destructive"
                onClick={() => void handleDeleteRow(r.id, r.full_name)}
              >
                {deletingId === r.id ? (
                  <Loader2 className="size-4 animate-spin" />
                ) : (
                  <Trash2 className="size-4" />
                )}
              </Button>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
