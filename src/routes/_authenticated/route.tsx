import {
  createFileRoute,
  Outlet,
  redirect,
  useNavigate,
  type ErrorComponentProps,
} from "@tanstack/react-router";
import { useQueryClient } from "@tanstack/react-query";
import { useEffect } from "react";
import { ApiError, setSessionBearerToken } from "@/lib/api-client";
import { fetchAuthState, publicMosquesQuery } from "@/lib/data";
import { getActiveMosqueId, setActiveMosqueId } from "@/lib/mosque-context";
import type { StaffRole } from "@/lib/types";

export type { StaffRole };

export const Route = createFileRoute("/_authenticated")({
  ssr: false,
  beforeLoad: async ({ context }) => {
    const session = await context.queryClient.ensureQueryData({
      queryKey: ["staff-session"],
      staleTime: 5 * 60_000,
      queryFn: async () => {
        const state = await fetchAuthState();
        if (!state.user) {
          throw redirect({ to: "/auth" });
        }
        return {
          uid: state.user.id,
          username: state.user.username,
          email: state.user.email ?? null,
          firebaseLinked: Boolean(state.user.firebaseLinked),
          role: state.user.role,
          userName: state.user.name,
          isPrimaryAdmin: state.user.isPrimaryAdmin,
          mosqueId: state.user.mosqueId ?? null,
          mosqueName: state.user.mosqueName ?? null,
          mosqueLogoUrl: state.user.mosqueLogoUrl ?? null,
        };
      },
    });

    if (!session.isPrimaryAdmin && session.mosqueId) {
      setActiveMosqueId(session.mosqueId);
    } else if (session.isPrimaryAdmin) {
      const currentActive = getActiveMosqueId();
      if (currentActive) {
        void context.queryClient
          .ensureQueryData(publicMosquesQuery())
          .then((mosques) => {
            if (!mosques.some((m) => m.id === currentActive)) {
              setActiveMosqueId(mosques[0]?.id ?? null);
            }
          })
          .catch(() => {});
      } else {
        const mosques = await context.queryClient
          .ensureQueryData(publicMosquesQuery())
          .catch(() => []);
        if (mosques[0]) {
          setActiveMosqueId(mosques[0].id);
        }
      }
    }

    return session;
  },
  errorComponent: StaffAuthErrorBoundary,
  component: StaffLayout,
});

const CHUNK_RELOAD_KEY = "rijal_chunk_reload_at";

function isDynamicImportError(error: unknown): boolean {
  const msg = error instanceof Error ? error.message : String(error ?? "");
  return /Failed to fetch dynamically imported module|Importing a module script failed|error loading dynamically imported module|Loading chunk/i.test(
    msg,
  );
}

function tryOneTimeReload(): boolean {
  if (typeof window === "undefined") return false;
  try {
    const last = Number(window.sessionStorage.getItem(CHUNK_RELOAD_KEY) ?? "0");
    if (Number.isFinite(last) && Date.now() - last < 15_000) {
      return false;
    }
    window.sessionStorage.setItem(CHUNK_RELOAD_KEY, String(Date.now()));
    window.location.reload();
    return true;
  } catch {
    return false;
  }
}

function StaffAuthErrorBoundary({ error, reset }: ErrorComponentProps) {
  const qc = useQueryClient();
  const navigate = useNavigate();
  const isAuthError = error instanceof ApiError && error.status === 401;
  const isChunkError = isDynamicImportError(error);

  useEffect(() => {
    if (isChunkError) {
      tryOneTimeReload();
      return;
    }
    if (!isAuthError) return;
    setSessionBearerToken(null);
    setActiveMosqueId(null);
    qc.removeQueries({ queryKey: ["staff-session"] });
    void navigate({ to: "/auth", replace: true });
  }, [isAuthError, isChunkError, navigate, qc]);

  if (isAuthError) {
    return null;
  }

  return (
    <div className="flex min-h-dvh items-center justify-center p-6 text-center">
      <div className="max-w-md rounded-3xl p-6 surface">
        <p className="font-display text-xl text-foreground">تعذّر تحميل الصفحة</p>
        <p className="mt-2 text-sm text-muted-foreground">
          {isChunkError
            ? "تم تحديث ملفات التطبيق أو انقطع الاتصال مؤقتاً، اضغط لتحديث الصفحة."
            : error instanceof Error
              ? error.message
              : "حدث خطأ غير متوقع، حاول مرة أخرى"}
        </p>
        <button
          type="button"
          onClick={() => {
            if (isChunkError && typeof window !== "undefined") {
              window.location.reload();
              return;
            }
            reset();
          }}
          className="mt-4 cursor-pointer rounded-xl bg-gradient-gold px-5 py-2 text-sm font-semibold text-primary-foreground"
        >
          {isChunkError ? "تحديث الصفحة" : "إعادة المحاولة"}
        </button>
      </div>
    </div>
  );
}

function StaffLayout() {
  const qc = useQueryClient();

  useEffect(() => {
    let lastFocusRefreshAt = 0;
    const onFocus = () => {
      const now = Date.now();
      if (now - lastFocusRefreshAt < 120_000) return;
      lastFocusRefreshAt = now;
      void qc.invalidateQueries({ queryKey: ["attendance"], refetchType: "active" });
      void qc.invalidateQueries({ queryKey: ["my-day-recordings"], refetchType: "active" });
      void qc.invalidateQueries({ queryKey: ["teacher-entry"], refetchType: "active" });
    };
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, [qc]);

  return <Outlet />;
}
