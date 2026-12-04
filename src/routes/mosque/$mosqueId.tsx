import { createFileRoute, Link } from "@tanstack/react-router";
import { useQuery } from "@tanstack/react-query";
import { ArrowRight, Building2, Lock, Trophy } from "lucide-react";
import { AppShell } from "@/components/AppShell";
import { Button } from "@/components/ui/button";
import { ApiError } from "@/lib/api-client";
import { fetchSignedInSessionUser, publicMosqueResultsQuery } from "@/lib/data";

export const Route = createFileRoute("/mosque/$mosqueId")({
  head: () => ({
    meta: [
      { title: "نتائج حضور المسجد — رجال الفجر" },
      { name: "description", content: "عدد أيام حضور كل طالب في المسجد ضمن برنامج رجال الفجر." },
      { property: "og:type", content: "website" },
    ],
  }),
  component: MosquePublicResultsPage,
});

function MosquePublicResultsPage() {
  const { mosqueId } = Route.useParams();
  const { data, isLoading, error } = useQuery(publicMosqueResultsQuery(mosqueId));
  const authQuery = useQuery({
    queryKey: ["public-auth-check"],
    queryFn: fetchSignedInSessionUser,
    retry: false,
    staleTime: 60_000,
  });

  const sessionUser = authQuery.data ?? null;
  const isNotFound = error instanceof ApiError && error.status === 404;

  return (
    <AppShell
      role={sessionUser?.role ?? null}
      userName={sessionUser?.name}
      isPrimaryAdmin={sessionUser?.isPrimaryAdmin ?? false}
      mosqueId={mosqueId}
      mosqueName={data?.mosque.name ?? null}
      mosqueLogoUrl={data?.mosque.logoUrl ?? null}
      loginMosqueId={mosqueId}
      showBackToMosques
    >
      {isLoading ? (
        <div className="h-44 animate-pulse rounded-[2rem] surface" />
      ) : isNotFound || !data ? (
        <section className="rounded-[2rem] p-8 text-center surface">
          <div className="mx-auto grid size-16 place-items-center rounded-2xl border border-primary/35 bg-primary/10 text-primary">
            <Building2 className="size-8" />
          </div>
          <h2 className="font-display mt-4 text-2xl text-foreground">المسجد غير موجود</h2>
          <p className="mt-2 text-sm text-muted-foreground">
            تأكد من اختيار المسجد الصحيح من الصفحة الرئيسية.
          </p>
          <Button asChild variant="gold" className="mt-5 rounded-xl">
            <Link to="/">
              <ArrowRight className="size-4" /> العودة إلى جميع المساجد
            </Link>
          </Button>
        </section>
      ) : !data.open ? (
        <section className="overflow-hidden rounded-[2rem] border border-primary/25 bg-[#0b1222] text-center shadow-[0_24px_60px_-20px_rgba(0,0,0,0.8)]">
          <div className="px-6 py-10">
            <div className="mx-auto grid size-16 place-items-center rounded-2xl border border-primary/35 bg-[#0e1629]/95 shadow-[0_12px_32px_rgba(0,0,0,0.6)]">
              <Lock className="size-7 text-primary" strokeWidth={1.9} />
            </div>
            <h2 className="font-display mt-5 text-3xl font-bold text-foreground sm:text-4xl">
              النتائج غير متاحة حالياً
            </h2>
            <p className="mx-auto mt-3 max-w-lg text-base leading-relaxed text-muted-foreground">
              {data.mosque.name} • تم إغلاق لوحة الشرف مؤقتاً من قِبل الإدارة وسيتم إتاحتها للجمهور
              والطلاب فور اعتماد النتائج.
            </p>
            <div className="mt-6 flex flex-wrap items-center justify-center gap-3">
              <Button asChild variant="glass" className="rounded-xl">
                <Link to="/">
                  <ArrowRight className="size-4" /> جميع المساجد
                </Link>
              </Button>
              {!sessionUser && (
                <Button asChild variant="gold" className="rounded-xl">
                  <Link to="/auth" search={{ mosqueId }}>
                    دخول الإدارة
                  </Link>
                </Button>
              )}
            </div>
          </div>
        </section>
      ) : (
        <section className="rounded-[2rem] p-6 surface">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <h2 className="font-display flex items-center gap-2 text-2xl">
              <Trophy className="size-6 text-primary" /> نتائج الحضور — {data.mosque.name}
            </h2>
            <Link
              to="/"
              className="inline-flex items-center gap-1.5 text-xs text-muted-foreground hover:text-primary"
            >
              <ArrowRight className="size-3.5" /> كل المساجد
            </Link>
          </div>
          {data.rows.length === 0 ? (
            <p className="mt-8 text-center text-muted-foreground">
              لا يوجد طلاب مسجلون في هذا المسجد بعد
            </p>
          ) : (
            <ul className="mt-4 divide-y divide-border">
              {data.rows.map((r, i) => (
                <li key={`${r.full_name}-${i}`} className="flex items-center gap-3 py-3">
                  <span className="w-8 text-center text-sm text-muted-foreground tabular-nums">
                    {i + 1}
                  </span>
                  <span className="flex-1 font-medium">{r.full_name}</span>
                  <span className="text-sm font-bold text-primary tabular-nums">
                    {Number(r.days)} يوم
                  </span>
                </li>
              ))}
            </ul>
          )}
        </section>
      )}
    </AppShell>
  );
}
