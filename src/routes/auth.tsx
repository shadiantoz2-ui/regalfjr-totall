import { createFileRoute, Link, useNavigate } from "@tanstack/react-router";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useState, type FormEvent } from "react";
import {
  ArrowRight,
  Eye,
  EyeOff,
  KeyRound,
  Loader2,
  LogIn,
  RefreshCw,
  ShieldCheck,
  UserCheck,
} from "lucide-react";
import { toast } from "sonner";
import { AppShell } from "@/components/AppShell";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  fetchAuthState,
  getPublicMosqueMeta,
  loginWithPassword,
  setupPrimaryAdminAccount,
} from "@/lib/data";
import { validateStaffAccountInput } from "@/lib/firebase/domain";
import { getActiveMosqueId, setActiveMosqueId } from "@/lib/mosque-context";
import type { StaffSessionUser } from "@/lib/types";

export const Route = createFileRoute("/auth")({
  validateSearch: (search: Record<string, unknown>): { mosqueId?: string } => {
    const raw = typeof search["mosqueId"] === "string" ? search["mosqueId"].trim() : "";
    return raw ? { mosqueId: raw } : {};
  },
  head: () => ({
    meta: [
      { title: "دخول الإدارة والمعلمين — رجال الفجر" },
      { name: "description", content: "تسجيل دخول الإدارة والمعلمين لتسجيل حضور طلاب رجال الفجر." },
      { property: "og:title", content: "دخول الإدارة والمعلمين — رجال الفجر" },
      {
        property: "og:description",
        content: "تسجيل دخول الإدارة والمعلمين لتسجيل حضور طلاب رجال الفجر.",
      },
      { property: "og:type", content: "website" },
      { name: "twitter:card", content: "summary_large_image" },
      { name: "robots", content: "noindex" },
    ],
  }),
  component: AuthPage,
});

function toSessionContext(user: StaffSessionUser) {
  return {
    uid: user.id,
    username: user.username,
    email: user.email ?? null,
    firebaseLinked: Boolean(user.firebaseLinked),
    role: user.role,
    userName: user.name,
    isPrimaryAdmin: user.isPrimaryAdmin,
    mosqueId: user.mosqueId ?? null,
    mosqueName: user.mosqueName ?? null,
    mosqueLogoUrl: user.mosqueLogoUrl ?? null,
  };
}

function AuthPage() {
  const { mosqueId } = Route.useSearch();
  const navigate = useNavigate();
  const qc = useQueryClient();

  const targetMosqueQuery = useQuery({
    queryKey: ["public-mosque-meta", mosqueId ?? ""],
    enabled: Boolean(mosqueId),
    queryFn: () => getPublicMosqueMeta(mosqueId ?? ""),
    retry: false,
  });

  const [checking, setChecking] = useState(true);
  const [needsSetup, setNeedsSetup] = useState<boolean | null>(null);
  const [initError, setInitError] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const [fullName, setFullName] = useState("");
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [showPassword, setShowPassword] = useState(false);

  const navigateAfterAuth = useCallback(
    (user: StaffSessionUser) => {
      if (user.isPrimaryAdmin) {
        if (mosqueId) {
          setActiveMosqueId(mosqueId);
          navigate({ to: "/checkin", replace: true });
        } else {
          navigate({ to: "/overview", replace: true });
        }
        return;
      }
      setActiveMosqueId(user.mosqueId ?? null);
      navigate({ to: "/checkin", replace: true });
    },
    [mosqueId, navigate],
  );

  const loadAuthState = useCallback(async () => {
    const cachedSession = qc.getQueryData<ReturnType<typeof toSessionContext>>(["staff-session"]);
    if (cachedSession) {
      if (cachedSession.isPrimaryAdmin) {
        if (mosqueId) {
          setActiveMosqueId(mosqueId);
          navigate({ to: "/checkin", replace: true });
        } else if (getActiveMosqueId()) {
          navigate({ to: "/checkin", replace: true });
        } else {
          navigate({ to: "/overview", replace: true });
        }
      } else {
        setActiveMosqueId(cachedSession.mosqueId ?? null);
        navigate({ to: "/checkin", replace: true });
      }
      return;
    }

    setChecking(true);
    setInitError("");
    setError("");
    try {
      const state = await fetchAuthState();
      if (state.user) {
        qc.setQueryData(["staff-session"], toSessionContext(state.user));
        if (state.user.isPrimaryAdmin) {
          if (mosqueId) {
            setActiveMosqueId(mosqueId);
            navigate({ to: "/checkin", replace: true });
          } else if (getActiveMosqueId()) {
            navigate({ to: "/checkin", replace: true });
          } else {
            navigate({ to: "/overview", replace: true });
          }
        } else {
          setActiveMosqueId(state.user.mosqueId ?? null);
          navigate({ to: "/checkin", replace: true });
        }
        return;
      }
      setNeedsSetup(state.needsSetup);
    } catch {
      setInitError("تعذّر التحقق من حالة النظام حالياً، حاول مجدداً");
    } finally {
      setChecking(false);
    }
  }, [mosqueId, navigate, qc]);

  useEffect(() => {
    void loadAuthState();
  }, [loadAuthState]);

  const handleBootstrapSubmit = async (e: FormEvent) => {
    e.preventDefault();
    setError("");

    const check = validateStaffAccountInput({
      name: fullName,
      username,
      password,
      role: "admin",
      requirePassword: true,
    });
    if (!check.ok) {
      setError(check.error);
      return;
    }
    if (password !== confirmPassword) {
      setError("كلمتا المرور غير متطابقتين");
      return;
    }

    setBusy(true);
    try {
      const user = await setupPrimaryAdminAccount({
        name: fullName,
        username,
        password,
      });
      qc.removeQueries({ queryKey: ["staff-session"] });
      qc.setQueryData(["staff-session"], toSessionContext(user));
      toast.success(`تم إنشاء حساب المدير الأساسي بنجاح، أهلاً بك يا ${user.name}`);
      navigate({ to: "/overview", replace: true });
    } catch (err) {
      setError(err instanceof Error && err.message ? err.message : "تعذّر إنشاء حساب المدير");
    } finally {
      setBusy(false);
    }
  };

  const handleSignInSubmit = async (e: FormEvent) => {
    e.preventDefault();
    setError("");

    const cleanLogin = username.trim();
    if (!cleanLogin || !password) {
      setError("أدخل اسم المستخدم وكلمة المرور");
      return;
    }

    setBusy(true);
    try {
      const user = await loginWithPassword({
        username: cleanLogin,
        password,
        ...(mosqueId ? { mosqueId } : {}),
      });
      qc.removeQueries({ queryKey: ["staff-session"] });
      qc.setQueryData(["staff-session"], toSessionContext(user));
      toast.success(`أهلاً وسهلاً بالأستاذ ${user.name}`);
      navigateAfterAuth(user);
    } catch (err) {
      setError(
        err instanceof Error && err.message ? err.message : "اسم المستخدم أو كلمة المرور غير صحيحة",
      );
    } finally {
      setBusy(false);
    }
  };

  const isSetupMode = needsSetup === true;
  const targetMosque = targetMosqueQuery.data;
  const anyBusy = busy;

  return (
    <AppShell
      compact
      mosqueName={targetMosque?.name ?? null}
      mosqueLogoUrl={targetMosque?.logoUrl ?? null}
      showBackToMosques
    >
      <div className="mx-auto max-w-md rounded-[2rem] p-6 surface">
        <div className="flex flex-col items-center text-center">
          <div className="grid size-12 place-items-center rounded-2xl border border-primary/35 bg-primary/10 text-primary">
            {isSetupMode ? <UserCheck className="size-6" /> : <ShieldCheck className="size-6" />}
          </div>
          <h2 className="font-display mt-3 text-2xl">
            {isSetupMode ? "إعداد حساب المدير الأساسي" : "دخول الإدارة والمعلمين"}
          </h2>
          <p className="mt-1.5 text-xs leading-relaxed text-muted-foreground sm:text-sm">
            {isSetupMode
              ? "أنشئ حساب المدير الأساسي باسم المستخدم وكلمة المرور لبدء إدارة المساجد والطلاب"
              : targetMosque
                ? `تسجيل الدخول لإدارة ومعلمي «${targetMosque.name}» أو المدير الأساسي`
                : "سجّل الدخول باسم المستخدم وكلمة المرور للدخول إلى لوحة الإدارة أو المسجد"}
          </p>
        </div>

        {checking ? (
          <div className="mt-8 flex flex-col items-center gap-3 py-6 text-muted-foreground">
            <Loader2 className="size-7 animate-spin text-primary" />
            <span className="text-sm">جارِ التحقق من حالة النظام…</span>
          </div>
        ) : initError ? (
          <div className="mt-6 space-y-4">
            <p
              role="alert"
              className="rounded-xl border border-destructive bg-destructive/15 px-4 py-3 text-center text-sm text-destructive"
            >
              {initError}
            </p>
            <Button
              type="button"
              variant="gold"
              size="xl"
              className="w-full"
              onClick={() => void loadAuthState()}
            >
              <RefreshCw className="size-5" />
              إعادة المحاولة
            </Button>
          </div>
        ) : (
          <div className="mt-5 space-y-4">
            {error && (
              <p
                role="alert"
                className="rounded-xl border border-destructive bg-destructive/15 px-4 py-3 text-center text-sm text-destructive"
              >
                {error}
              </p>
            )}

            {isSetupMode ? (
              <form onSubmit={handleBootstrapSubmit} className="grid gap-3">
                <div className="grid gap-1">
                  <Label htmlFor="admin-setup-name" className="text-muted-foreground">
                    اسم المدير الأساسي
                  </Label>
                  <Input
                    id="admin-setup-name"
                    value={fullName}
                    onChange={(e) => setFullName(e.target.value)}
                    placeholder="مثال: محمد العبدالله"
                    className="h-11 rounded-xl bg-background/40"
                    autoComplete="name"
                    required
                  />
                </div>
                <div className="grid gap-1">
                  <Label htmlFor="admin-setup-username" className="text-muted-foreground">
                    اسم المستخدم (للدخول لاحقاً)
                  </Label>
                  <Input
                    id="admin-setup-username"
                    value={username}
                    onChange={(e) => setUsername(e.target.value)}
                    placeholder="admin"
                    dir="ltr"
                    autoComplete="username"
                    className="h-11 rounded-xl bg-background/40"
                    required
                  />
                  <span className="text-[11px] text-muted-foreground">
                    حروف إنجليزية أو أرقام أو (. _ -) بدون مسافات
                  </span>
                </div>
                <div className="grid gap-1">
                  <Label htmlFor="admin-setup-password" className="text-muted-foreground">
                    كلمة المرور
                  </Label>
                  <div className="relative" dir="ltr">
                    <Input
                      id="admin-setup-password"
                      type={showPassword ? "text" : "password"}
                      value={password}
                      onChange={(e) => setPassword(e.target.value)}
                      placeholder="••••••"
                      autoComplete="new-password"
                      minLength={6}
                      className="h-11 rounded-xl bg-background/40 pe-11"
                      required
                    />
                    <button
                      type="button"
                      onClick={() => setShowPassword((v) => !v)}
                      aria-label={showPassword ? "إخفاء كلمة المرور" : "إظهار كلمة المرور"}
                      className="absolute inset-y-0 end-0 grid w-11 place-items-center text-muted-foreground hover:text-foreground"
                    >
                      {showPassword ? <EyeOff className="size-4" /> : <Eye className="size-4" />}
                    </button>
                  </div>
                </div>
                <div className="grid gap-1">
                  <Label htmlFor="admin-setup-confirm" className="text-muted-foreground">
                    تأكيد كلمة المرور
                  </Label>
                  <Input
                    id="admin-setup-confirm"
                    type={showPassword ? "text" : "password"}
                    value={confirmPassword}
                    onChange={(e) => setConfirmPassword(e.target.value)}
                    placeholder="••••••"
                    dir="ltr"
                    autoComplete="new-password"
                    minLength={6}
                    className="h-11 rounded-xl bg-background/40"
                    required
                  />
                </div>
                <Button
                  type="submit"
                  variant="gold"
                  size="xl"
                  className="mt-1 w-full"
                  disabled={anyBusy}
                >
                  {busy ? (
                    <Loader2 className="size-5 animate-spin" />
                  ) : (
                    <KeyRound className="size-5" />
                  )}
                  إنشاء حساب المدير الأساسي والدخول
                </Button>
              </form>
            ) : (
              <form onSubmit={handleSignInSubmit} className="grid gap-3.5">
                <div className="grid gap-1.5">
                  <Label htmlFor="login-username" className="text-muted-foreground">
                    اسم المستخدم
                  </Label>
                  <Input
                    id="login-username"
                    value={username}
                    onChange={(e) => setUsername(e.target.value)}
                    placeholder="admin"
                    dir="ltr"
                    autoComplete="username"
                    className="h-12 rounded-xl bg-background/40"
                    required
                  />
                </div>
                <div className="grid gap-1.5">
                  <Label htmlFor="login-password" className="text-muted-foreground">
                    كلمة المرور
                  </Label>
                  <div className="relative" dir="ltr">
                    <Input
                      id="login-password"
                      type={showPassword ? "text" : "password"}
                      value={password}
                      onChange={(e) => setPassword(e.target.value)}
                      placeholder="••••••••"
                      autoComplete="current-password"
                      className="h-12 rounded-xl bg-background/40 pe-11"
                      required
                    />
                    <button
                      type="button"
                      onClick={() => setShowPassword((v) => !v)}
                      aria-label={showPassword ? "إخفاء كلمة المرور" : "إظهار كلمة المرور"}
                      className="absolute inset-y-0 end-0 grid w-11 place-items-center text-muted-foreground hover:text-foreground"
                    >
                      {showPassword ? <EyeOff className="size-4" /> : <Eye className="size-4" />}
                    </button>
                  </div>
                </div>
                <Button
                  type="submit"
                  variant="gold"
                  size="xl"
                  className="mt-1 w-full"
                  disabled={anyBusy}
                >
                  {busy ? (
                    <Loader2 className="size-5 animate-spin" />
                  ) : (
                    <LogIn className="size-5" />
                  )}
                  دخول بكلمة المرور
                </Button>
                <div className="mt-1 flex flex-col items-center gap-2 text-center text-xs text-muted-foreground">
                  <p>
                    يُنشئ المدير حسابات المعلمين والمديرين الفرعيين من صفحة «الإدارة» داخل المسجد
                  </p>
                  <Link
                    to="/"
                    className="inline-flex items-center gap-1 text-primary hover:underline"
                  >
                    <ArrowRight className="size-3.5" /> العودة إلى صفحة المساجد
                  </Link>
                </div>
              </form>
            )}
          </div>
        )}
      </div>
    </AppShell>
  );
}
