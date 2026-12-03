import { Link, useNavigate } from "@tanstack/react-router";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import type { ReactNode } from "react";
import {
  Building2,
  CalendarClock,
  Home,
  LogIn,
  LogOut,
  MessageCircleQuestion,
  Mic,
  ShieldCheck,
  Trophy,
  UserPlus,
  Users,
} from "lucide-react";
import { AlGhufranLogo } from "@/components/AlGhufranLogo";
import { PWAInstallButton } from "@/components/PWAInstallButton";
import { logoutSession, publicMosquesQuery } from "@/lib/data";
import { setActiveMosqueId, useActiveMosqueId } from "@/lib/mosque-context";
import { cn } from "@/lib/utils";

type Role = "admin" | "teacher" | null;

const WORKSPACE_NAV = [
  { to: "/checkin", label: "الحضور", icon: Mic, roles: ["admin", "teacher"] },
  { to: "/students", label: "الطلاب", icon: Users, roles: ["admin", "teacher"] },
  { to: "/records", label: "السجل", icon: CalendarClock, roles: ["admin"] },
  { to: "/assistant", label: "المساعد", icon: MessageCircleQuestion, roles: ["admin"] },
  { to: "/admin", label: "الإدارة", icon: ShieldCheck, roles: ["admin"] },
] as const;

export function AppShell({
  children,
  compact = false,
  role = null,
  userName,
  isPrimaryAdmin = false,
  mosqueId = null,
  mosqueName = null,
  mosqueLogoUrl = null,
  loginMosqueId,
  showBackToMosques = false,
  hideWorkspaceSwitcher = false,
}: {
  children: ReactNode;
  compact?: boolean | undefined;
  role?: Role | undefined;
  userName?: string | null | undefined;
  isPrimaryAdmin?: boolean | undefined;
  mosqueId?: string | null | undefined;
  mosqueName?: string | null | undefined;
  mosqueLogoUrl?: string | null | undefined;
  loginMosqueId?: string | undefined;
  showBackToMosques?: boolean | undefined;
  hideWorkspaceSwitcher?: boolean | undefined;
}) {
  const navigate = useNavigate();
  const qc = useQueryClient();
  const activeMosqueId = useActiveMosqueId();

  const mosquesListQuery = useQuery({
    ...publicMosquesQuery(),
    enabled: Boolean(role && isPrimaryAdmin),
  });

  const resolvedMosqueId = mosqueId ?? activeMosqueId;
  const matchedMosque = (mosquesListQuery.data ?? []).find((m) => m.id === resolvedMosqueId);
  const displayMosqueName = mosqueName ?? matchedMosque?.name ?? null;
  const displayMosqueLogo = mosqueLogoUrl ?? matchedMosque?.logoUrl ?? null;

  const baseNav = role
    ? WORKSPACE_NAV.filter((n) => (n.roles as readonly string[]).includes(role)).map((item) =>
        item.to === "/students" && role === "teacher"
          ? { ...item, label: "إضافة طالب", icon: UserPlus }
          : item,
      )
    : [];

  const nav =
    role && isPrimaryAdmin
      ? [{ to: "/overview" as const, label: "المساجد", icon: Building2 }, ...baseNav]
      : baseNav;

  const signOut = async () => {
    await qc.cancelQueries();
    await logoutSession().catch(() => {});
    qc.clear();
    navigate({ to: "/auth", replace: true });
  };

  const handleMosqueSwitch = async (nextId: string) => {
    if (!nextId || nextId === resolvedMosqueId) return;
    setActiveMosqueId(nextId);
    await Promise.all([
      qc.invalidateQueries({ queryKey: ["students"] }),
      qc.invalidateQueries({ queryKey: ["attendance"] }),
      qc.invalidateQueries({ queryKey: ["settings"] }),
      qc.invalidateQueries({ queryKey: ["teacher-entry"] }),
      qc.invalidateQueries({ queryKey: ["staff-accounts"] }),
      qc.invalidateQueries({ queryKey: ["my-day-recordings"] }),
      qc.invalidateQueries({ queryKey: ["student-attendance"] }),
      qc.invalidateQueries({ queryKey: ["teacher-day-recordings"] }),
      qc.invalidateQueries({ queryKey: ["assistant-chat"] }),
    ]);
  };

  const allMosques = mosquesListQuery.data ?? [];

  return (
    <div
      className={cn(
        "relative min-h-dvh overflow-x-hidden pb-12",
        nav.length > 1 && "pb-28 md:pb-12",
      )}
    >
      <div aria-hidden className="stars pointer-events-none fixed inset-0 opacity-80" />

      <div className="relative mx-auto flex max-w-4xl flex-wrap items-center justify-between gap-2 px-4 pt-4 text-sm">
        {role ? (
          <>
            <div className="flex min-w-0 items-center gap-2">
              <span className="min-w-0 truncate text-muted-foreground">
                {isPrimaryAdmin ? "المدير الأساسي" : role === "admin" ? "المدير" : "المعلم"}
                {userName ? ` · ${userName}` : ""}
              </span>
              {isPrimaryAdmin && !hideWorkspaceSwitcher && allMosques.length > 0 && (
                <select
                  aria-label="اختيار المسجد النشط"
                  value={resolvedMosqueId ?? ""}
                  onChange={(e) => void handleMosqueSwitch(e.target.value)}
                  className="max-w-[11rem] rounded-xl border border-primary/35 bg-background/70 px-2.5 py-1 text-xs font-medium text-foreground focus:outline-none focus:ring-2 focus:ring-primary sm:max-w-[14rem]"
                >
                  {!resolvedMosqueId && <option value="">اختر مسجلاً...</option>}
                  {allMosques.map((m) => (
                    <option key={m.id} value={m.id}>
                      {m.name}
                    </option>
                  ))}
                </select>
              )}
            </div>
            <div className="flex shrink-0 items-center gap-1">
              <PWAInstallButton compact />
              {isPrimaryAdmin && (
                <Link
                  to="/overview"
                  className="flex items-center gap-1.5 rounded-full px-2.5 py-1.5 text-muted-foreground hover:text-primary sm:px-3"
                >
                  <Building2 className="size-4" />
                  <span className="hidden sm:inline">كل المساجد</span>
                </Link>
              )}
              {resolvedMosqueId ? (
                <Link
                  to="/mosque/$mosqueId"
                  params={{ mosqueId: resolvedMosqueId }}
                  className="flex items-center gap-1.5 rounded-full px-2.5 py-1.5 text-muted-foreground hover:text-primary sm:px-3"
                >
                  <Trophy className="size-4" />
                  <span className="hidden sm:inline">النتائج</span>
                </Link>
              ) : (
                <Link
                  to="/"
                  className="flex items-center gap-1.5 rounded-full px-2.5 py-1.5 text-muted-foreground hover:text-primary sm:px-3"
                >
                  <Home className="size-4" />
                  <span className="hidden sm:inline">الرئيسية</span>
                </Link>
              )}
              <button
                type="button"
                onClick={signOut}
                className="flex cursor-pointer items-center gap-1.5 rounded-full px-2.5 py-1.5 text-muted-foreground hover:text-destructive sm:px-3"
              >
                <LogOut className="size-4" /> خروج
              </button>
            </div>
          </>
        ) : (
          <>
            <div className="flex items-center gap-2">
              <PWAInstallButton />
              {showBackToMosques && (
                <Link
                  to="/"
                  className="flex items-center gap-1.5 rounded-full px-2.5 py-1.5 text-muted-foreground hover:text-primary"
                >
                  <Home className="size-4" />
                  <span>كل المساجد</span>
                </Link>
              )}
            </div>
            <Link
              to="/auth"
              search={loginMosqueId ? { mosqueId: loginMosqueId } : {}}
              className="flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-full border border-primary/35 bg-primary/10 px-3.5 py-1.5 font-medium text-primary transition-colors hover:bg-primary/20"
            >
              <LogIn className="size-4" /> دخول الإدارة
            </Link>
          </>
        )}
      </div>

      <header className="relative mx-auto flex max-w-4xl flex-col items-center px-5 pt-3 text-center">
        <Link to="/" className="group flex flex-col items-center">
          <AlGhufranLogo
            src={displayMosqueLogo || "/assets/aistudio/5803424054936015492_119_8c006c06.jpg"}
            alt={displayMosqueName ?? "رجال الفجر"}
            compact={compact}
            {...(!displayMosqueLogo ? { innerClassName: "bg-black p-[4%]" } : {})}
            className="transition-transform duration-500 group-hover:scale-[1.03]"
          />
          <h1
            className={cn(
              // Generous line height + bottom padding: gradient-clipped text otherwise cuts off the letters' tails.
              "font-display text-gradient-gold leading-[1.6] pb-1",
              compact ? "mt-1.5 text-3xl" : "mt-3 text-4xl md:text-5xl",
            )}
          >
            {displayMosqueName ?? "رجال الفجر"}
          </h1>
          {displayMosqueName && (
            <p className="-mt-1 text-xs font-medium text-muted-foreground">برنامج رجال الفجر</p>
          )}
        </Link>
        {nav.length > 1 && (
          <nav className="mt-5 hidden gap-1.5 rounded-full p-1.5 surface md:flex">
            {nav.map((item) => (
              <Link
                key={item.to}
                to={item.to}
                className="flex items-center gap-2 rounded-full px-4 py-2 text-sm text-muted-foreground transition-colors hover:text-foreground"
                activeProps={{
                  className: "!bg-gradient-gold !text-primary-foreground font-semibold shadow-gold",
                }}
              >
                <item.icon className="size-4" />
                {item.label}
              </Link>
            ))}
          </nav>
        )}
      </header>

      <main className="relative mx-auto mt-6 max-w-4xl px-4">{children}</main>

      {nav.length > 1 && (
        <nav
          className="fixed inset-x-3 bottom-3 z-40 grid gap-1 rounded-3xl p-1.5 surface md:hidden"
          style={{ gridTemplateColumns: `repeat(${nav.length}, minmax(0, 1fr))` }}
        >
          {nav.map((item) => (
            <Link
              key={item.to}
              to={item.to}
              className="flex flex-col items-center gap-1 rounded-2xl py-2 text-[10px] text-muted-foreground transition-colors sm:text-[11px]"
              activeProps={{
                className: "!bg-gradient-gold !text-primary-foreground font-semibold",
              }}
            >
              <item.icon className="size-4 sm:size-5" />
              {item.label}
            </Link>
          ))}
        </nav>
      )}
    </div>
  );
}
