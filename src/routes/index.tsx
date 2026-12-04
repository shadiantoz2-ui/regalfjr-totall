import { createFileRoute, Link } from "@tanstack/react-router";
import { useQuery } from "@tanstack/react-query";
import { ArrowLeft, Building2, Lock, Search, Trophy, X } from "lucide-react";
import { useMemo, useState } from "react";
import { AlGhufranLogo } from "@/components/AlGhufranLogo";
import { AppShell } from "@/components/AppShell";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { normalizeName } from "@/lib/arabic";
import { fetchSignedInSessionUser, publicMosquesQuery } from "@/lib/data";

export const Route = createFileRoute("/")({
  head: () => ({
    meta: [
      { title: "رجال الفجر — المساجد المشاركة" },
      { name: "description", content: "اختر المسجد للاطلاع على نتائج حضور طلاب رجال الفجر." },
      { property: "og:title", content: "رجال الفجر — المساجد المشاركة" },
      {
        property: "og:description",
        content: "اختر المسجد للاطلاع على نتائج حضور طلاب رجال الفجر.",
      },
      { property: "og:type", content: "website" },
      { name: "twitter:card", content: "summary_large_image" },
    ],
  }),
  component: MosqueDirectoryPage,
});

function MosqueDirectoryPage() {
  const [search, setSearch] = useState("");
  const mosquesQuery = useQuery(publicMosquesQuery());
  const authQuery = useQuery({
    queryKey: ["public-auth-check"],
    queryFn: fetchSignedInSessionUser,
    retry: false,
    staleTime: 60_000,
  });

  const sessionUser = authQuery.data ?? null;
  const mosques = useMemo(() => mosquesQuery.data ?? [], [mosquesQuery.data]);
  const filtered = useMemo(() => {
    const q = normalizeName(search);
    if (!q) return mosques;
    return mosques.filter((m) => normalizeName(m.name).includes(q));
  }, [mosques, search]);

  return (
    <AppShell
      role={sessionUser?.role ?? null}
      userName={sessionUser?.name}
      isPrimaryAdmin={sessionUser?.isPrimaryAdmin ?? false}
      mosqueId={sessionUser?.mosqueId ?? null}
      mosqueName={null}
      mosqueLogoUrl={null}
      hideWorkspaceSwitcher
    >
      <section className="rounded-[2rem] p-5 surface sm:p-6">
        <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
          <div>
            <h2 className="font-display flex items-center gap-2 text-2xl text-foreground">
              <Building2 className="size-6 text-primary" /> المساجد المسجلة
            </h2>
            <p className="mt-1 text-sm text-muted-foreground">
              اختر المسجد لعرض لوحة نتائج الحضور الخاصة به
            </p>
          </div>
          {sessionUser && (
            <Button asChild variant="gold" className="rounded-xl">
              <Link to={sessionUser.isPrimaryAdmin ? "/overview" : "/checkin"}>
                {sessionUser.isPrimaryAdmin ? "لوحة المدير الأساسي" : "دخول لوحة المسجد"}
              </Link>
            </Button>
          )}
        </div>

        <div className="relative mt-4">
          <Search className="pointer-events-none absolute top-1/2 right-3.5 size-4 -translate-y-1/2 text-muted-foreground" />
          <Input
            type="search"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="ابحث عن اسم المسجد..."
            aria-label="ابحث عن اسم المسجد"
            className="h-12 rounded-2xl bg-background/45 pr-10 pl-10 text-base"
          />
          {search && (
            <button
              type="button"
              onClick={() => setSearch("")}
              aria-label="مسح البحث"
              className="absolute top-1/2 left-3 -translate-y-1/2 cursor-pointer rounded-md p-1 text-muted-foreground hover:text-foreground"
            >
              <X className="size-4" />
            </button>
          )}
        </div>

        {mosquesQuery.isLoading ? (
          <div className="mt-6 grid grid-cols-2 gap-4 sm:grid-cols-3">
            {[1, 2, 3].map((n) => (
              <div
                key={n}
                className="aspect-square animate-pulse rounded-[1.75rem] bg-secondary/40"
              />
            ))}
          </div>
        ) : mosquesQuery.isError ? (
          <div className="mt-6 rounded-2xl border border-destructive/40 bg-destructive/10 p-6 text-center text-sm text-destructive">
            تعذّر تحميل قائمة المساجد حالياً، حاول تحديث الصفحة.
          </div>
        ) : mosques.length === 0 ? (
          <div className="mt-6 rounded-[1.75rem] border border-primary/25 bg-background/30 px-6 py-10 text-center">
            <div className="mx-auto grid size-14 place-items-center rounded-2xl border border-primary/35 bg-primary/10 text-primary">
              <Building2 className="size-7" />
            </div>
            <h3 className="font-display mt-4 text-2xl text-foreground">لا توجد مساجد مسجلة بعد</h3>
            <p className="mx-auto mt-2 max-w-md text-sm text-muted-foreground">
              يقوم المدير الأساسي بتسجيل الدخول وإضافة المساجد وشعاراتها لتظهر هنا للطلاب والزوار.
            </p>
            <Button asChild variant="gold" size="lg" className="mt-5 rounded-xl">
              <Link to={sessionUser?.isPrimaryAdmin ? "/overview" : "/auth"}>
                {sessionUser?.isPrimaryAdmin ? "إضافة أول مسجد" : "دخول الإدارة"}
              </Link>
            </Button>
          </div>
        ) : filtered.length === 0 ? (
          <div className="mt-6 rounded-2xl border border-border bg-background/30 px-6 py-8 text-center">
            <p className="text-base text-muted-foreground">
              لا يوجد مسجد مطابق للبحث «{search.trim()}»
            </p>
            <Button
              type="button"
              variant="glass"
              size="sm"
              onClick={() => setSearch("")}
              className="mt-3 rounded-xl"
            >
              عرض جميع المساجد
            </Button>
          </div>
        ) : (
          <div className="mt-6 grid grid-cols-2 gap-4 sm:grid-cols-3">
            {filtered.map((m) => (
              <Link
                key={m.id}
                to="/mosque/$mosqueId"
                params={{ mosqueId: m.id }}
                className="group relative flex aspect-square flex-col items-center justify-between rounded-[1.75rem] border border-primary/25 bg-background/35 p-4 text-center shadow-[0_14px_34px_-16px_rgba(0,0,0,0.65)] transition-all duration-300 hover:-translate-y-1 hover:border-primary/65 hover:bg-primary/10"
              >
                <div className="flex flex-1 items-center justify-center pt-1">
                  <AlGhufranLogo
                    src={m.logoUrl}
                    alt={m.name}
                    size="md"
                    className="transition-transform duration-300 group-hover:scale-105"
                  />
                </div>
                <div className="w-full space-y-1.5 pt-2">
                  <h3 className="font-display line-clamp-2 text-lg leading-snug font-semibold text-foreground sm:text-xl">
                    {m.name}
                  </h3>
                  <p className="flex items-center justify-center gap-1 text-xs font-medium text-primary/90">
                    {m.resultsPublic ? (
                      <>
                        <Trophy className="size-3.5" />
                        <span>لوحة النتائج</span>
                      </>
                    ) : (
                      <>
                        <Lock className="size-3.5 text-muted-foreground" />
                        <span className="text-muted-foreground">صفحة المسجد</span>
                      </>
                    )}
                    <ArrowLeft className="size-3.5 transition-transform group-hover:-translate-x-0.5" />
                  </p>
                </div>
              </Link>
            ))}
          </div>
        )}
      </section>
    </AppShell>
  );
}
