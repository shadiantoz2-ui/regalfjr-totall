import { createFileRoute, Link, redirect, useNavigate } from "@tanstack/react-router";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useRef, useState, type ChangeEvent, type FormEvent } from "react";
import {
  Building2,
  CalendarDays,
  ChevronDown,
  ChevronUp,
  Database,
  ExternalLink,
  FileSpreadsheet,
  History,
  ImagePlus,
  Loader2,
  Pencil,
  Plus,
  ShieldCheck,
  Trash2,
  UserCog,
  Users,
  X,
} from "lucide-react";
import { toast } from "sonner";
import { AlGhufranLogo } from "@/components/AlGhufranLogo";
import { AppShell } from "@/components/AppShell";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { formatDateLong, localDateKey } from "@/lib/arabic";
import {
  createMosqueApi,
  deleteMosqueApi,
  exportMultiMosqueAttendanceApi,
  exportUnifiedDatabaseApi,
  platformOverviewQuery,
  restoreFromLegacyDatabaseApi,
  updateMosqueApi,
} from "@/lib/data";
import { downloadMultiMosqueAttendanceExcel } from "@/lib/export-excel";
import { MOSQUE_LIMITS, validateMosqueInput } from "@/lib/firebase/domain";
import { setActiveMosqueId } from "@/lib/mosque-context";
import type { MosqueOverviewItem } from "@/lib/types";

export const Route = createFileRoute("/_authenticated/overview")({
  head: () => ({
    meta: [
      { title: "لوحة المدير الأساسي — جميع المساجد" },
      {
        name: "description",
        content: "متابعة جميع المساجد وطلابها ومعلميها وحضورها اليومي وإضافة مساجد جديدة.",
      },
    ],
  }),
  beforeLoad: ({ context }) => {
    if (!context.isPrimaryAdmin) throw redirect({ to: "/checkin" });
  },
  component: PrimaryAdminOverviewPage,
});

async function compressLogoFileToDataUrl(file: File): Promise<string> {
  if (!/^image\/(png|jpeg|jpg|webp)$/i.test(file.type)) {
    throw new Error("اختر صورة بصيغة PNG أو JPG أو WebP");
  }
  if (file.size > 8 * 1024 * 1024) {
    throw new Error("حجم الصورة كبير جداً (الحد الأقصى 8 ميجابايت قبل الضغط)");
  }

  const objectUrl = URL.createObjectURL(file);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error("تعذّر قراءة الصورة"));
      el.src = objectUrl;
    });

    const maxSide = 360;
    const scale = Math.min(1, maxSide / Math.max(img.width || 1, img.height || 1));
    const width = Math.max(1, Math.round(img.width * scale));
    const height = Math.max(1, Math.round(img.height * scale));

    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext("2d");
    if (!ctx) throw new Error("تعذّر معالجة الصورة");
    ctx.drawImage(img, 0, 0, width, height);

    let dataUrl = canvas.toDataURL("image/webp", 0.85);
    if (!dataUrl.startsWith("data:image/webp")) {
      dataUrl = canvas.toDataURL("image/png");
    }
    if (dataUrl.length > MOSQUE_LIMITS.LOGO_MAX_LENGTH) {
      dataUrl = canvas.toDataURL("image/jpeg", 0.72);
    }
    if (dataUrl.length > MOSQUE_LIMITS.LOGO_MAX_LENGTH) {
      throw new Error("حجم الشعار بعد الضغط ما زال كبيراً، اختر صورة أصغر");
    }
    return dataUrl;
  } finally {
    URL.revokeObjectURL(objectUrl);
  }
}

function PrimaryAdminOverviewPage() {
  const { role, userName, isPrimaryAdmin } = Route.useRouteContext();
  const qc = useQueryClient();
  const navigate = useNavigate();

  const today = localDateKey();
  const [selectedDate, setSelectedDate] = useState(today);

  // Add mosque form
  const [newName, setNewName] = useState("");
  const [newLogoUrl, setNewLogoUrl] = useState("");
  const [creating, setCreating] = useState(false);
  const [processingLogo, setProcessingLogo] = useState(false);
  const addFileRef = useRef<HTMLInputElement | null>(null);

  // Edit mosque modal
  const [editingMosque, setEditingMosque] = useState<MosqueOverviewItem | null>(null);
  const [editName, setEditName] = useState("");
  const [editLogoUrl, setEditLogoUrl] = useState("");
  const [savingEdit, setSavingEdit] = useState(false);
  const editFileRef = useRef<HTMLInputElement | null>(null);

  // Delete mosque confirm
  const [deletingMosque, setDeletingMosque] = useState<MosqueOverviewItem | null>(null);
  const [deletingBusy, setDeletingBusy] = useState(false);

  // Expanded attendance lists per mosque
  const [expandedAttendanceIds, setExpandedAttendanceIds] = useState<Record<string, boolean>>({});
  const [exportingDb, setExportingDb] = useState(false);
  const [restoringLegacy, setRestoringLegacy] = useState(false);

  // Multi-mosque attendance Excel export
  const [exportExcelModalOpen, setExportExcelModalOpen] = useState(false);
  const [excelStartDate, setExcelStartDate] = useState(() => {
    const d = new Date();
    d.setDate(d.getDate() - 30);
    return d.toISOString().split("T")[0]!;
  });
  const [excelEndDate, setExcelEndDate] = useState(today);
  const [excelSelectedMosques, setExcelSelectedMosques] = useState<Record<string, boolean>>({});
  const [exportingExcel, setExportingExcel] = useState(false);

  const openExcelExportModal = () => {
    const all: Record<string, boolean> = {};
    overview?.mosques.forEach((m) => {
      all[m.mosque.id] = true;
    });
    setExcelSelectedMosques(all);
    setExportExcelModalOpen(true);
  };

  const handleExportExcel = async () => {
    if (excelStartDate > excelEndDate) {
      toast.error("تاريخ البداية يجب أن يكون قبل تاريخ النهاية");
      return;
    }
    const selectedIds = Object.entries(excelSelectedMosques)
      .filter(([_, v]) => v)
      .map(([id]) => id);

    if (selectedIds.length === 0) {
      toast.error("اختر مسجداً واحداً على الأقل");
      return;
    }

    setExportingExcel(true);
    try {
      const reports = await exportMultiMosqueAttendanceApi(
        selectedIds,
        excelStartDate,
        excelEndDate,
      );
      if (reports.length === 0) {
        toast.error("لا توجد بيانات حضور للمساجد المحددة في هذه الفترة");
        return;
      }
      await downloadMultiMosqueAttendanceExcel(reports, excelStartDate, excelEndDate);
      toast.success("تم تنزيل تقرير الحضور بنجاح");
      setExportExcelModalOpen(false);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "تعذّر تنزيل تقرير الحضور");
    } finally {
      setExportingExcel(false);
    }
  };

  const overviewQuery = useQuery(platformOverviewQuery(selectedDate));
  const overview = overviewQuery.data;

  const handleAddLogoChange = async (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    setProcessingLogo(true);
    try {
      const dataUrl = await compressLogoFileToDataUrl(file);
      setNewLogoUrl(dataUrl);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "تعذّر رفع الشعار");
    } finally {
      setProcessingLogo(false);
      if (addFileRef.current) addFileRef.current.value = "";
    }
  };

  const handleEditLogoChange = async (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    setProcessingLogo(true);
    try {
      const dataUrl = await compressLogoFileToDataUrl(file);
      setEditLogoUrl(dataUrl);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "تعذّر رفع الشعار");
    } finally {
      setProcessingLogo(false);
      if (editFileRef.current) editFileRef.current.value = "";
    }
  };

  const handleCreateMosque = async (e: FormEvent) => {
    e.preventDefault();
    const check = validateMosqueInput({ name: newName, logoUrl: newLogoUrl });
    if (!check.ok) {
      toast.error(check.error);
      return;
    }

    setCreating(true);
    try {
      const created = await createMosqueApi({
        name: check.name,
        logoUrl: check.logoUrl,
      });
      setActiveMosqueId(created.id);
      setNewName("");
      setNewLogoUrl("");
      toast.success(`تم إنشاء مسجد «${created.name}» وقاعدة بياناته الخاصة`);
      await Promise.all([
        qc.invalidateQueries({ queryKey: ["mosques"] }),
        qc.invalidateQueries({ queryKey: ["platform-overview"] }),
      ]);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "تعذّر إنشاء المسجد");
    } finally {
      setCreating(false);
    }
  };

  const openEditDialog = (item: MosqueOverviewItem) => {
    setEditingMosque(item);
    setEditName(item.mosque.name);
    setEditLogoUrl(item.mosque.logoUrl);
  };

  const handleSaveEdit = async (e: FormEvent) => {
    e.preventDefault();
    if (!editingMosque) return;
    const check = validateMosqueInput({ name: editName, logoUrl: editLogoUrl });
    if (!check.ok) {
      toast.error(check.error);
      return;
    }
    setSavingEdit(true);
    try {
      await updateMosqueApi(editingMosque.mosque.id, {
        name: check.name,
        logoUrl: check.logoUrl,
      });
      toast.success("تم تحديث بيانات المسجد");
      setEditingMosque(null);
      await Promise.all([
        qc.invalidateQueries({ queryKey: ["mosques"] }),
        qc.invalidateQueries({ queryKey: ["platform-overview"] }),
        qc.invalidateQueries({ queryKey: ["public-results"] }),
      ]);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "تعذّر تحديث المسجد");
    } finally {
      setSavingEdit(false);
    }
  };

  const handleDeleteMosque = async () => {
    if (!deletingMosque) return;
    setDeletingBusy(true);
    try {
      await deleteMosqueApi(deletingMosque.mosque.id);
      toast.success(`تم حذف مسجد «${deletingMosque.mosque.name}»`);
      setDeletingMosque(null);
      await Promise.all([
        qc.invalidateQueries({ queryKey: ["mosques"] }),
        qc.invalidateQueries({ queryKey: ["platform-overview"] }),
        qc.invalidateQueries({ queryKey: ["public-results"] }),
      ]);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "تعذّر حذف المسجد");
    } finally {
      setDeletingBusy(false);
    }
  };

  const enterMosqueWorkspace = (
    mosqueId: string,
    to: "/checkin" | "/admin" | "/students" | "/records",
  ) => {
    setActiveMosqueId(mosqueId);
    void navigate({ to });
  };

  const handleExportDatabase = async () => {
    setExportingDb(true);
    try {
      const dump = await exportUnifiedDatabaseApi();
      const blob = new Blob([JSON.stringify(dump, null, 2)], { type: "application/json" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `mosques-database-${selectedDate}.json`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
      toast.success("تم تحميل قاعدة بيانات المساجد الموحدة");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "تعذّر تصدير قاعدة البيانات");
    } finally {
      setExportingDb(false);
    }
  };

  const handleRestoreFromLegacyDatabase = async () => {
    setRestoringLegacy(true);
    try {
      const summary = await restoreFromLegacyDatabaseApi();
      await Promise.all([
        qc.invalidateQueries({ queryKey: ["mosques"] }),
        qc.invalidateQueries({ queryKey: ["platform-overview"] }),
        qc.invalidateQueries({ queryKey: ["public-results"] }),
        qc.invalidateQueries({ queryKey: ["students"] }),
        qc.invalidateQueries({ queryKey: ["attendance"] }),
        qc.invalidateQueries({ queryKey: ["staff-accounts"] }),
      ]);
      const parts = [
        summary.mosquesRestored > 0 ? `${summary.mosquesRestored} مسجد` : null,
        summary.studentsRestored > 0 ? `${summary.studentsRestored} طالب` : null,
        summary.attendanceRestored > 0 ? `${summary.attendanceRestored} سجل حضور` : null,
        summary.staffRestored > 0 ? `${summary.staffRestored} حساب معلم/مدير` : null,
      ].filter(Boolean);
      if (parts.length > 0) {
        toast.success(`تمت استعادة البيانات بنجاح: ${parts.join(" · ")}`);
      } else {
        toast.success("جميع بيانات القاعدة السابقة موجودة بالفعل في القاعدة الحالية");
      }
      if (summary.passwordAccountsSkipped > 0) {
        toast.info(
          `توجد ${summary.passwordAccountsSkipped} حسابات بكلمة مرور، يمكنك إعادة إنشائها من صفحة الإدارة لكل مسجد`,
        );
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "تعذّر استعادة البيانات من القاعدة السابقة");
    } finally {
      setRestoringLegacy(false);
    }
  };

  const toggleAttendanceExpand = (mosqueId: string) => {
    setExpandedAttendanceIds((prev) => ({
      ...prev,
      [mosqueId]: !prev[mosqueId],
    }));
  };

  return (
    <AppShell
      compact
      role={role}
      userName={userName}
      isPrimaryAdmin={isPrimaryAdmin}
      mosqueName={null}
      mosqueLogoUrl={null}
      hideWorkspaceSwitcher
    >
      {overview && overview.mosques.length === 0 && (
        <section className="mb-6 rounded-[2rem] border border-primary/45 bg-primary/10 p-6 surface">
          <div className="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
            <div className="space-y-1">
              <h2 className="font-display flex items-center gap-2 text-2xl text-gradient-gold">
                <History className="size-6 text-primary" /> استعادة بيانات اليوم من القاعدة السابقة
              </h2>
              <p className="text-sm text-foreground/90">
                يمكنك نقل المساجد التي أُنشئت اليوم (مثل مسجد الكبير ومسجد الغفران ومسجد سعد بن
                الربيع) مع جميع الطلاب وسجلات الحضور إلى قاعدة البيانات الجديدة بنقرة واحدة.
              </p>
            </div>
            <Button
              type="button"
              variant="gold"
              size="lg"
              disabled={restoringLegacy}
              onClick={() => void handleRestoreFromLegacyDatabase()}
              className="shrink-0 rounded-xl px-6"
            >
              {restoringLegacy ? (
                <Loader2 className="size-4 animate-spin" />
              ) : (
                <History className="size-4" />
              )}
              {restoringLegacy ? "جارِ استعادة البيانات..." : "استعادة بيانات اليوم الآن"}
            </Button>
          </div>
        </section>
      )}

      {/* Create Mosque Section */}
      <section className="rounded-[2rem] border border-primary/25 p-6 surface">
        <h2 className="font-display flex items-center gap-2 text-2xl text-foreground">
          <Plus className="size-6 text-primary" /> إضافة مسجد جديد
        </h2>
        <p className="mt-1 text-sm text-muted-foreground">
          أدخل اسم المسجد واختر شعاره ليتم إنشاء صفحة عامة خاصة به وقاعدة بيانات مستقلة تماماً.
        </p>

        <form onSubmit={handleCreateMosque} className="mt-5 grid gap-4 sm:grid-cols-[auto_1fr]">
          <div className="flex flex-col items-center gap-2">
            <AlGhufranLogo src={newLogoUrl || null} alt={newName || "شعار المسجد"} size="md" />
            <input
              ref={addFileRef}
              type="file"
              accept="image/png,image/jpeg,image/webp"
              onChange={handleAddLogoChange}
              className="sr-only"
            />
            <div className="flex items-center gap-1.5">
              <Button
                type="button"
                variant="glass"
                size="sm"
                disabled={processingLogo || creating}
                onClick={() => addFileRef.current?.click()}
                className="h-8 gap-1.5 rounded-xl text-xs"
              >
                {processingLogo ? (
                  <Loader2 className="size-3.5 animate-spin" />
                ) : (
                  <ImagePlus className="size-3.5 text-primary" />
                )}
                {newLogoUrl ? "تغيير الشعار" : "رفع الشعار"}
              </Button>
              {newLogoUrl && (
                <button
                  type="button"
                  onClick={() => setNewLogoUrl("")}
                  aria-label="إزالة الشعار"
                  className="cursor-pointer rounded-lg p-1 text-muted-foreground hover:text-destructive"
                >
                  <X className="size-4" />
                </button>
              )}
            </div>
          </div>

          <div className="flex flex-col justify-between gap-3">
            <div className="grid gap-1.5">
              <Label htmlFor="new-mosque-name" className="text-muted-foreground">
                اسم المسجد
              </Label>
              <Input
                id="new-mosque-name"
                value={newName}
                onChange={(e) => setNewName(e.target.value)}
                placeholder="مثال: جامع سعد بن الربيع"
                className="h-12 rounded-xl bg-background/45 text-base"
                maxLength={MOSQUE_LIMITS.NAME_MAX}
                required
              />
            </div>

            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="text-xs text-muted-foreground">
                يدعم PNG أو JPG أو WebP (يمكن ترك الشعار فارغاً لاستخدام الشعار الافتراضي)
              </span>
              <Button
                type="submit"
                variant="gold"
                size="lg"
                disabled={creating || processingLogo}
                className="rounded-xl px-6"
              >
                {creating ? (
                  <Loader2 className="size-4 animate-spin" />
                ) : (
                  <Plus className="size-4" />
                )}
                إنشاء المسجد والصفحة
              </Button>
            </div>
          </div>
        </form>
      </section>

      {/* Date Filter & Platform Totals */}
      <section className="mt-6 rounded-[2rem] p-6 surface">
        <div className="flex flex-col gap-4 sm:flex-row sm:items-end sm:justify-between">
          <div>
            <h2 className="font-display flex items-center gap-2 text-2xl text-foreground">
              <Building2 className="size-6 text-primary" /> متابعة جميع المساجد
            </h2>
            <p className="mt-1 text-sm text-muted-foreground">
              اعرض إحصائيات كل مسجد على حدة وحضوره في أي يوم تختاره
            </p>
          </div>

          <div className="flex flex-wrap items-end gap-2.5">
            <div className="grid gap-1">
              <Label htmlFor="overview-date-picker" className="text-xs text-muted-foreground">
                اختر اليوم لعرض الحضور
              </Label>
              <Input
                id="overview-date-picker"
                type="date"
                dir="ltr"
                lang="en"
                max={today}
                value={selectedDate}
                onChange={(e) => setSelectedDate(e.target.value || today)}
                className="h-11 rounded-xl bg-background/45 text-center"
              />
            </div>
            <Button
              type="button"
              variant="glass"
              size="lg"
              disabled={exportingDb}
              onClick={() => void handleExportDatabase()}
              className="h-11 gap-2 rounded-xl"
            >
              {exportingDb ? (
                <Loader2 className="size-4 animate-spin" />
              ) : (
                <Database className="size-4 text-primary" />
              )}
              تصدير قاعدة البيانات الموحدة
            </Button>
            <Button
              type="button"
              variant="glass"
              size="lg"
              disabled={exportingExcel}
              onClick={openExcelExportModal}
              className="h-11 gap-2 rounded-xl"
            >
              <FileSpreadsheet className="size-4 text-primary" />
              تنزيل تقرير الحضور (Excel)
            </Button>
            <Button
              type="button"
              variant="glass"
              size="lg"
              disabled={restoringLegacy}
              onClick={() => void handleRestoreFromLegacyDatabase()}
              className="h-11 gap-2 rounded-xl"
            >
              {restoringLegacy ? (
                <Loader2 className="size-4 animate-spin" />
              ) : (
                <History className="size-4 text-primary" />
              )}
              استعادة من القاعدة السابقة
            </Button>
          </div>
        </div>

        <p className="mt-3 text-xs font-medium text-primary">
          <CalendarDays className="me-1 inline size-3.5" />
          التاريخ المحدد: {formatDateLong(selectedDate)}
        </p>

        {overview && (
          <div className="mt-4 grid grid-cols-2 gap-2.5 sm:grid-cols-5">
            <div className="rounded-2xl border border-border bg-background/35 px-3 py-3 text-center">
              <p className="text-xs text-muted-foreground">المساجد</p>
              <p className="mt-1 text-2xl font-bold text-foreground tabular-nums">
                {overview.totals.mosquesCount}
              </p>
            </div>
            <div className="rounded-2xl border border-border bg-background/35 px-3 py-3 text-center">
              <p className="text-xs text-muted-foreground">إجمالي الطلاب</p>
              <p className="mt-1 text-2xl font-bold text-foreground tabular-nums">
                {overview.totals.studentsCount}
              </p>
            </div>
            <div className="rounded-2xl border border-border bg-background/35 px-3 py-3 text-center">
              <p className="text-xs text-muted-foreground">إجمالي المعلمين</p>
              <p className="mt-1 text-2xl font-bold text-foreground tabular-nums">
                {overview.totals.teachersCount}
              </p>
            </div>
            <div className="rounded-2xl border border-border bg-background/35 px-3 py-3 text-center">
              <p className="text-xs text-muted-foreground">المدراء الفرعيون</p>
              <p className="mt-1 text-2xl font-bold text-foreground tabular-nums">
                {overview.totals.subAdminsCount}
              </p>
            </div>
            <div className="col-span-2 rounded-2xl border border-primary/35 bg-primary/10 px-3 py-3 text-center sm:col-span-1">
              <p className="text-xs text-primary">حضور اليوم</p>
              <p className="mt-1 text-2xl font-bold text-primary tabular-nums">
                {overview.totals.attendanceOnDateCount}
              </p>
            </div>
          </div>
        )}
      </section>

      {/* Individual Mosque Cards */}
      <div className="mt-6 space-y-5">
        {overviewQuery.isLoading ? (
          <div className="h-48 animate-pulse rounded-[2rem] surface" />
        ) : overviewQuery.isError ? (
          <div className="rounded-[2rem] border border-destructive/40 bg-destructive/10 p-6 text-center text-sm text-destructive">
            تعذّر تحميل بيانات المساجد، حاول تحديث الصفحة.
          </div>
        ) : !overview || overview.mosques.length === 0 ? (
          <div className="rounded-[2rem] p-8 text-center surface">
            <p className="font-display text-xl text-foreground">لم يتم إضافة أي مسجد بعد</p>
            <p className="mt-1 text-sm text-muted-foreground">
              أضف أول مسجد من النموذج في الأعلى لبدء إدارة طلابه ومعلميه وحضوره.
            </p>
          </div>
        ) : (
          overview.mosques.map((item) => {
            const m = item.mosque;
            const isExpanded =
              expandedAttendanceIds[m.id] ??
              (item.attendanceCountOnDate > 0 && item.attendanceCountOnDate <= 10);

            return (
              <section
                key={m.id}
                className="rounded-[2rem] border border-primary/25 p-5 surface sm:p-6"
              >
                <div className="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
                  <div className="flex min-w-0 items-center gap-3.5">
                    <AlGhufranLogo src={m.logoUrl} alt={m.name} size="sm" />
                    <div className="min-w-0">
                      <h3 className="font-display truncate text-xl font-bold text-foreground sm:text-2xl">
                        {m.name}
                      </h3>
                      <p className="mt-0.5 text-xs text-muted-foreground">
                        النتائج العامة: {m.resultsPublic ? "مفتوحة" : "مغلقة"} · إدخال المعلمين:{" "}
                        {m.teacherEntryEnabled ? "مفعّل" : "موقوف"}
                      </p>
                    </div>
                  </div>

                  <div className="flex flex-wrap items-center gap-1.5">
                    <Button
                      type="button"
                      variant="gold"
                      size="sm"
                      onClick={() => enterMosqueWorkspace(m.id, "/checkin")}
                      className="rounded-xl"
                    >
                      لوحة المسجد
                    </Button>
                    <Button
                      type="button"
                      variant="glass"
                      size="sm"
                      onClick={() => enterMosqueWorkspace(m.id, "/admin")}
                      className="rounded-xl"
                    >
                      الطاقم والإعدادات
                    </Button>
                    <Button asChild variant="ghost" size="sm" className="rounded-xl">
                      <Link to="/mosque/$mosqueId" params={{ mosqueId: m.id }}>
                        <ExternalLink className="size-3.5" />
                        <span className="hidden sm:inline">الصفحة العامة</span>
                      </Link>
                    </Button>
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon"
                      aria-label={`تعديل ${m.name}`}
                      onClick={() => openEditDialog(item)}
                      className="text-muted-foreground hover:text-primary"
                    >
                      <Pencil className="size-4" />
                    </Button>
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon"
                      aria-label={`حذف ${m.name}`}
                      onClick={() => setDeletingMosque(item)}
                      className="text-muted-foreground hover:text-destructive"
                    >
                      <Trash2 className="size-4" />
                    </Button>
                  </div>
                </div>

                {/* Per-mosque separate metrics */}
                <div className="mt-4 grid grid-cols-2 gap-2.5 sm:grid-cols-4">
                  <div className="rounded-2xl border border-border bg-background/35 px-3.5 py-3">
                    <div className="flex items-center gap-1.5 text-xs text-muted-foreground">
                      <Users className="size-3.5 text-primary" />
                      <span>الطلاب</span>
                    </div>
                    <p className="mt-1 text-2xl font-bold text-foreground tabular-nums">
                      {item.studentsCount}
                    </p>
                  </div>
                  <div className="rounded-2xl border border-border bg-background/35 px-3.5 py-3">
                    <div className="flex items-center gap-1.5 text-xs text-muted-foreground">
                      <UserCog className="size-3.5 text-primary" />
                      <span>المعلمون</span>
                    </div>
                    <p className="mt-1 text-2xl font-bold text-foreground tabular-nums">
                      {item.teachersCount}
                    </p>
                  </div>
                  <div className="rounded-2xl border border-border bg-background/35 px-3.5 py-3">
                    <div className="flex items-center gap-1.5 text-xs text-muted-foreground">
                      <ShieldCheck className="size-3.5 text-primary" />
                      <span>المدراء الفرعيون</span>
                    </div>
                    <p className="mt-1 text-2xl font-bold text-foreground tabular-nums">
                      {item.subAdminsCount}
                    </p>
                  </div>
                  <div className="rounded-2xl border border-primary/35 bg-primary/10 px-3.5 py-3">
                    <div className="flex items-center gap-1.5 text-xs text-primary">
                      <CalendarDays className="size-3.5" />
                      <span>حضور {selectedDate}</span>
                    </div>
                    <p className="mt-1 text-2xl font-bold text-primary tabular-nums">
                      {item.attendanceCountOnDate}
                    </p>
                  </div>
                </div>

                {/* Attendance list on selected date for THIS mosque */}
                <div className="mt-4 rounded-2xl border border-border bg-background/30 px-4 py-3">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-sm font-medium text-foreground">
                      سجل الحضور في هذا المسجد ليوم {formatDateLong(selectedDate)}
                    </span>
                    {item.attendanceCountOnDate > 0 && (
                      <button
                        type="button"
                        onClick={() => toggleAttendanceExpand(m.id)}
                        className="inline-flex cursor-pointer items-center gap-1 text-xs font-medium text-primary hover:underline"
                      >
                        {isExpanded ? (
                          <>
                            إخفاء الأسماء <ChevronUp className="size-3.5" />
                          </>
                        ) : (
                          <>
                            عرض الأسماء ({item.attendanceCountOnDate}){" "}
                            <ChevronDown className="size-3.5" />
                          </>
                        )}
                      </button>
                    )}
                  </div>

                  {item.attendanceCountOnDate === 0 ? (
                    <p className="mt-2 text-xs text-muted-foreground">
                      لا يوجد حضور مسجّل في هذا المسجد بتاريخ {selectedDate}.
                    </p>
                  ) : (
                    isExpanded && (
                      <ul className="mt-3 max-h-60 divide-y divide-border/70 overflow-y-auto text-sm">
                        {item.attendanceOnDate.map((att, idx) => (
                          <li key={att.id} className="flex items-center justify-between gap-2 py-2">
                            <span className="flex min-w-0 items-center gap-2">
                              <span className="w-6 shrink-0 text-xs text-muted-foreground tabular-nums">
                                {idx + 1}
                              </span>
                              <span className="truncate font-medium text-foreground">
                                {att.studentName}
                              </span>
                            </span>
                            <span className="shrink-0 text-xs text-muted-foreground">
                              سجّله: {att.recordedByName}
                            </span>
                          </li>
                        ))}
                      </ul>
                    )
                  )}
                </div>
              </section>
            );
          })
        )}
      </div>

      {/* Edit Mosque Dialog */}
      <Dialog
        open={!!editingMosque}
        onOpenChange={(open) => !open && !savingEdit && setEditingMosque(null)}
      >
        <DialogContent dir="rtl" className="rounded-[2rem] border-border surface sm:max-w-md">
          <DialogHeader className="pe-8 text-right sm:text-right">
            <DialogTitle className="font-display text-2xl text-gradient-gold">
              تعديل بيانات المسجد
            </DialogTitle>
            <DialogDescription>حدّث اسم المسجد أو شعاره</DialogDescription>
          </DialogHeader>
          <form onSubmit={handleSaveEdit} className="grid gap-4">
            <div className="flex flex-col items-center gap-2">
              <AlGhufranLogo src={editLogoUrl || null} alt={editName || "شعار المسجد"} size="md" />
              <input
                ref={editFileRef}
                type="file"
                accept="image/png,image/jpeg,image/webp"
                onChange={handleEditLogoChange}
                className="sr-only"
              />
              <div className="flex items-center gap-2">
                <Button
                  type="button"
                  variant="glass"
                  size="sm"
                  disabled={processingLogo || savingEdit}
                  onClick={() => editFileRef.current?.click()}
                  className="rounded-xl text-xs"
                >
                  <ImagePlus className="size-3.5 text-primary" />
                  {editLogoUrl ? "تغيير الشعار" : "اختيار شعار"}
                </Button>
                {editLogoUrl && (
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    disabled={savingEdit}
                    onClick={() => setEditLogoUrl("")}
                    className="rounded-xl text-xs text-destructive"
                  >
                    إزالة الشعار
                  </Button>
                )}
              </div>
            </div>

            <div className="grid gap-1.5">
              <Label htmlFor="edit-mosque-name" className="text-muted-foreground">
                اسم المسجد
              </Label>
              <Input
                id="edit-mosque-name"
                value={editName}
                onChange={(e) => setEditName(e.target.value)}
                className="h-11 rounded-xl bg-background/40"
                maxLength={MOSQUE_LIMITS.NAME_MAX}
                required
              />
            </div>

            <DialogFooter className="gap-2 sm:justify-start">
              <Button type="submit" variant="gold" disabled={savingEdit || processingLogo}>
                {savingEdit ? <Loader2 className="size-4 animate-spin" /> : null}
                حفظ التعديلات
              </Button>
              <Button
                type="button"
                variant="glass"
                disabled={savingEdit}
                onClick={() => setEditingMosque(null)}
              >
                إلغاء
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      {/* Delete Mosque Confirmation */}
      <AlertDialog
        open={!!deletingMosque}
        onOpenChange={(open) => !open && !deletingBusy && setDeletingMosque(null)}
      >
        <AlertDialogContent dir="rtl">
          <AlertDialogHeader className="text-right sm:text-right">
            <AlertDialogTitle>حذف مسجد {deletingMosque?.mosque.name}؟</AlertDialogTitle>
            <AlertDialogDescription>
              سيؤدي حذف المسجد إلى حذف قاعدة بياناته بالكامل (الطلاب، سجلات الحضور، وحسابات المعلمين
              والمديرين الفرعيين المرتبطة به). لا يمكن التراجع عن هذه العملية.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter className="gap-2">
            <AlertDialogCancel disabled={deletingBusy}>إلغاء</AlertDialogCancel>
            <AlertDialogAction
              disabled={deletingBusy}
              className="bg-destructive text-destructive-foreground hover:bg-destructive/90"
              onClick={(e) => {
                e.preventDefault();
                void handleDeleteMosque();
              }}
            >
              {deletingBusy ? <Loader2 className="size-4 animate-spin" /> : null}
              حذف المسجد نهائياً
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      {/* Multi-Mosque Attendance Excel Export Dialog */}
      <Dialog
        open={exportExcelModalOpen}
        onOpenChange={(open) => !open && !exportingExcel && setExportExcelModalOpen(false)}
      >
        <DialogContent dir="rtl" className="rounded-[2rem] border-border surface sm:max-w-lg">
          <DialogHeader className="pe-8 text-right sm:text-right">
            <DialogTitle className="font-display flex items-center gap-2 text-2xl text-gradient-gold">
              <FileSpreadsheet className="size-6 text-primary" /> تنزيل تقرير حضور المساجد (Excel)
            </DialogTitle>
            <DialogDescription>
              اختر فترة زمنية والمساجد المطلوبة لتصدير تقرير الحضور كملف إكسل مخصص.
            </DialogDescription>
          </DialogHeader>

          <div className="grid gap-4 py-2">
            <div className="grid grid-cols-2 gap-3">
              <div className="grid gap-1.5">
                <Label htmlFor="excel-start-date" className="text-muted-foreground">
                  تاريخ البداية
                </Label>
                <Input
                  id="excel-start-date"
                  type="date"
                  dir="ltr"
                  lang="en"
                  max={today}
                  value={excelStartDate}
                  onChange={(e) => setExcelStartDate(e.target.value)}
                  className="h-11 rounded-xl bg-background/40 text-center"
                />
              </div>
              <div className="grid gap-1.5">
                <Label htmlFor="excel-end-date" className="text-muted-foreground">
                  تاريخ النهاية
                </Label>
                <Input
                  id="excel-end-date"
                  type="date"
                  dir="ltr"
                  lang="en"
                  max={today}
                  value={excelEndDate}
                  onChange={(e) => setExcelEndDate(e.target.value)}
                  className="h-11 rounded-xl bg-background/40 text-center"
                />
              </div>
            </div>

            <div className="space-y-2">
              <div className="flex items-center justify-between">
                <Label className="text-muted-foreground">اختر المساجد المطلوبة</Label>
                <div className="flex gap-2">
                  <button
                    type="button"
                    onClick={() => {
                      const all: Record<string, boolean> = {};
                      overview?.mosques.forEach((m) => {
                        all[m.mosque.id] = true;
                      });
                      setExcelSelectedMosques(all);
                    }}
                    className="cursor-pointer text-xs text-primary hover:underline"
                  >
                    تحديد الكل
                  </button>
                  <span className="text-muted-foreground">·</span>
                  <button
                    type="button"
                    onClick={() => setExcelSelectedMosques({})}
                    className="cursor-pointer text-xs text-muted-foreground hover:underline"
                  >
                    إلغاء التحديد
                  </button>
                </div>
              </div>

              <div className="max-h-56 divide-y divide-border/70 overflow-y-auto rounded-xl border border-border bg-background/30 p-2">
                {overview?.mosques.length === 0 ? (
                  <p className="p-4 text-center text-xs text-muted-foreground">
                    لا توجد مساجد متاحة
                  </p>
                ) : (
                  overview?.mosques.map((item) => {
                    const mId = item.mosque.id;
                    const checked = excelSelectedMosques[mId] ?? true;
                    return (
                      <label
                        key={mId}
                        className="flex cursor-pointer items-center justify-between gap-2 rounded-lg px-3 py-2.5 hover:bg-muted/30"
                      >
                        <span className="truncate text-sm font-medium text-foreground">
                          {item.mosque.name}
                        </span>
                        <input
                          type="checkbox"
                          checked={checked}
                          onChange={(e) =>
                            setExcelSelectedMosques((prev) => ({
                              ...prev,
                              [mId]: e.target.checked,
                            }))
                          }
                          className="size-4 cursor-pointer rounded border-border accent-primary"
                        />
                      </label>
                    );
                  })
                )}
              </div>
            </div>
          </div>

          <DialogFooter className="gap-2 sm:justify-start">
            <Button
              type="button"
              variant="gold"
              disabled={exportingExcel || !overview?.mosques.length}
              onClick={() => void handleExportExcel()}
            >
              {exportingExcel ? (
                <Loader2 className="size-4 animate-spin" />
              ) : (
                <FileSpreadsheet className="size-4" />
              )}
              تنزيل ملف الإكسل
            </Button>
            <Button
              type="button"
              variant="glass"
              disabled={exportingExcel}
              onClick={() => setExportExcelModalOpen(false)}
            >
              إلغاء
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </AppShell>
  );
}
