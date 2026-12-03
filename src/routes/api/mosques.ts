import { createFileRoute } from "@tanstack/react-router";
import { STAFF_LIMITS } from "@/lib/firebase/domain";
import { resolveSession, verifySameOriginMutation } from "@/lib/server/auth.server";
import {
  createMosque,
  deleteMosque,
  exportUnifiedMosquesDatabase,
  getPlatformOverviewForDate,
  getPublicLeaderboard,
  getPublicMosqueById,
  listPublicMosques,
  updateMosque,
} from "@/lib/server/data.server";

function jsonError(status: number, message: string) {
  return Response.json({ error: { message } }, { status });
}

export const Route = createFileRoute("/api/mosques")({
  server: {
    handlers: {
      GET: async ({ request }) => {
        try {
          const url = new URL(request.url);

          if (url.searchParams.get("overview") === "1") {
            const session = await resolveSession(request);
            if (!session) return jsonError(401, "انتهت الجلسة، سجّل الدخول أولاً");
            if (!session.isPrimaryAdmin) {
              return jsonError(403, "لوحة جميع المساجد متاحة للمدير الأساسي فقط");
            }
            const date =
              url.searchParams.get("date")?.trim() || new Date().toISOString().slice(0, 10);
            if (!STAFF_LIMITS.DATE_PATTERN.test(date)) {
              return jsonError(400, "تاريخ غير صالح");
            }
            const overview = await getPlatformOverviewForDate(date);
            return Response.json(overview, { headers: { "cache-control": "no-store" } });
          }

          if (url.searchParams.get("exportDb") === "1") {
            const session = await resolveSession(request);
            if (!session) return jsonError(401, "انتهت الجلسة، سجّل الدخول أولاً");
            if (!session.isPrimaryAdmin) {
              return jsonError(403, "تصدير قاعدة بيانات المساجد متاح للمدير الأساسي فقط");
            }
            const data = await exportUnifiedMosquesDatabase();
            const headers: Record<string, string> = { "cache-control": "no-store" };
            if (url.searchParams.get("download") === "1") {
              headers["content-disposition"] = 'attachment; filename="mosques-database.json"';
            }
            return Response.json(data, { headers });
          }

          const mosqueId = url.searchParams.get("mosqueId")?.trim();
          if (mosqueId) {
            if (url.searchParams.get("public") === "1") {
              const leaderboard = await getPublicLeaderboard(mosqueId);
              if (!leaderboard) return jsonError(404, "المسجد غير موجود");
              return Response.json(leaderboard, { headers: { "cache-control": "no-store" } });
            }
            const mosque = await getPublicMosqueById(mosqueId);
            if (!mosque) return jsonError(404, "المسجد غير موجود");
            return Response.json({ mosque }, { headers: { "cache-control": "no-store" } });
          }

          const mosques = await listPublicMosques();
          return Response.json({ mosques }, { headers: { "cache-control": "no-store" } });
        } catch (error) {
          console.error("GET /api/mosques error:", error);
          return jsonError(500, error instanceof Error ? error.message : "تعذّر تحميل المساجد");
        }
      },

      POST: async ({ request }) => {
        if (!verifySameOriginMutation(request)) {
          return jsonError(403, "طلب غير مصرّح به");
        }
        try {
          const session = await resolveSession(request);
          if (!session) return jsonError(401, "انتهت الجلسة، سجّل الدخول أولاً");
          if (!session.isPrimaryAdmin) {
            return jsonError(403, "إضافة المساجد متاحة للمدير الأساسي فقط");
          }

          let body: Record<string, unknown>;
          try {
            body = (await request.json()) as Record<string, unknown>;
          } catch {
            return jsonError(400, "بيانات الطلب غير صالحة");
          }

          const name = typeof body["name"] === "string" ? body["name"] : "";
          const logoUrl = typeof body["logoUrl"] === "string" ? body["logoUrl"] : "";

          const res = await createMosque({ name, logoUrl }, session.id);
          if (!res.ok) return jsonError(res.status, res.error);
          return Response.json({ ok: true, mosque: res.mosque }, { status: 201 });
        } catch (error) {
          console.error("POST /api/mosques error:", error);
          return jsonError(500, error instanceof Error ? error.message : "تعذّر إنشاء المسجد");
        }
      },

      PATCH: async ({ request }) => {
        if (!verifySameOriginMutation(request)) {
          return jsonError(403, "طلب غير مصرّح به");
        }
        try {
          const session = await resolveSession(request);
          if (!session) return jsonError(401, "انتهت الجلسة، سجّل الدخول أولاً");
          if (!session.isPrimaryAdmin) {
            return jsonError(403, "تعديل المساجد متاح للمدير الأساسي فقط");
          }

          let body: Record<string, unknown>;
          try {
            body = (await request.json()) as Record<string, unknown>;
          } catch {
            return jsonError(400, "بيانات الطلب غير صالحة");
          }

          const id = typeof body["id"] === "string" ? body["id"].trim() : "";
          if (!id) return jsonError(400, "معرّف المسجد مطلوب");

          const patch: { name?: string; logoUrl?: string } = {};
          if (typeof body["name"] === "string") patch.name = body["name"];
          if (typeof body["logoUrl"] === "string") patch.logoUrl = body["logoUrl"];

          const res = await updateMosque(id, patch);
          if (!res.ok) return jsonError(res.status, res.error);
          return Response.json({ ok: true, mosque: res.mosque });
        } catch (error) {
          console.error("PATCH /api/mosques error:", error);
          return jsonError(500, error instanceof Error ? error.message : "تعذّر تحديث المسجد");
        }
      },

      DELETE: async ({ request }) => {
        if (!verifySameOriginMutation(request)) {
          return jsonError(403, "طلب غير مصرّح به");
        }
        try {
          const session = await resolveSession(request);
          if (!session) return jsonError(401, "انتهت الجلسة، سجّل الدخول أولاً");
          if (!session.isPrimaryAdmin) {
            return jsonError(403, "حذف المساجد متاح للمدير الأساسي فقط");
          }

          const url = new URL(request.url);
          let id = url.searchParams.get("id")?.trim() ?? "";
          if (!id) {
            try {
              const body = (await request.json()) as Record<string, unknown>;
              if (typeof body["id"] === "string") id = body["id"].trim();
            } catch {
              /* ignore */
            }
          }
          if (!id) return jsonError(400, "معرّف المسجد مطلوب");

          const deleted = await deleteMosque(id);
          if (!deleted) return jsonError(404, "المسجد غير موجود");
          return Response.json({ ok: true });
        } catch (error) {
          console.error("DELETE /api/mosques error:", error);
          return jsonError(500, error instanceof Error ? error.message : "تعذّر حذف المسجد");
        }
      },
    },
  },
});
