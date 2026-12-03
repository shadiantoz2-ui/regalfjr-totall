import { createFileRoute } from "@tanstack/react-router";
import { canRoleEnterData, TEACHER_ENTRY_BLOCKED_MESSAGE } from "@/lib/firebase/domain";
import {
  resolveScopedMosqueId,
  resolveSession,
  verifySameOriginMutation,
} from "@/lib/server/auth.server";
import {
  addStudent,
  addStudentsBulk,
  deleteStudent,
  getTeacherEntryEnabled,
  listStudents,
  renameStudent,
} from "@/lib/server/data.server";

function jsonError(status: number, message: string) {
  return Response.json({ error: { message } }, { status });
}

export const Route = createFileRoute("/api/students")({
  server: {
    handlers: {
      GET: async ({ request }) => {
        try {
          const session = await resolveSession(request);
          if (!session) return jsonError(401, "انتهت الجلسة، سجّل الدخول أولاً");
          const scoped = await resolveScopedMosqueId(request, session);
          if (!scoped.ok) return jsonError(scoped.status, scoped.error);

          const students = await listStudents(scoped.mosqueId);
          return Response.json({ students }, { headers: { "cache-control": "no-store" } });
        } catch (error) {
          console.error("GET /api/students error:", error);
          return jsonError(500, error instanceof Error ? error.message : "تعذّر تحميل قائمة الطلاب");
        }
      },

      POST: async ({ request }) => {
        if (!verifySameOriginMutation(request)) {
          return jsonError(403, "طلب غير مصرّح به");
        }
        try {
          const session = await resolveSession(request);
          if (!session) return jsonError(401, "انتهت الجلسة، سجّل الدخول أولاً");

          let body: Record<string, unknown>;
          try {
            body = (await request.json()) as Record<string, unknown>;
          } catch {
            return jsonError(400, "بيانات الطلب غير صالحة");
          }

          const bodyMosqueId = typeof body["mosqueId"] === "string" ? body["mosqueId"] : null;
          const scoped = await resolveScopedMosqueId(request, session, bodyMosqueId);
          if (!scoped.ok) return jsonError(scoped.status, scoped.error);

          if (!canRoleEnterData(session.role, await getTeacherEntryEnabled(scoped.mosqueId))) {
            return jsonError(403, TEACHER_ENTRY_BLOCKED_MESSAGE);
          }

          if (body["mode"] === "bulk") {
            const rawNames = Array.isArray(body["names"])
              ? body["names"].filter((n): n is string => typeof n === "string").slice(0, 1000)
              : [];
            const result = await addStudentsBulk(scoped.mosqueId, rawNames, session.id);
            return Response.json(result, { status: result.created.length > 0 ? 201 : 200 });
          }

          const fullName = typeof body["fullName"] === "string" ? body["fullName"] : "";
          const result = await addStudent(scoped.mosqueId, fullName, session.id);
          return Response.json(result, { status: result.status === "created" ? 201 : 200 });
        } catch (error) {
          console.error("POST /api/students error:", error);
          return jsonError(500, error instanceof Error ? error.message : "تعذّر إضافة الطالب");
        }
      },

      PATCH: async ({ request }) => {
        if (!verifySameOriginMutation(request)) {
          return jsonError(403, "طلب غير مصرّح به");
        }
        try {
          const session = await resolveSession(request);
          if (!session) return jsonError(401, "انتهت الجلسة، سجّل الدخول أولاً");
          if (session.role !== "admin") return jsonError(403, "هذه العملية متاحة للمدير فقط");

          let body: Record<string, unknown>;
          try {
            body = (await request.json()) as Record<string, unknown>;
          } catch {
            return jsonError(400, "بيانات الطلب غير صالحة");
          }

          const bodyMosqueId = typeof body["mosqueId"] === "string" ? body["mosqueId"] : null;
          const scoped = await resolveScopedMosqueId(request, session, bodyMosqueId);
          if (!scoped.ok) return jsonError(scoped.status, scoped.error);

          const id = typeof body["id"] === "string" ? body["id"].trim() : "";
          const fullName = typeof body["fullName"] === "string" ? body["fullName"] : "";
          if (!id) return jsonError(400, "معرّف الطالب مطلوب");

          const result = await renameStudent(scoped.mosqueId, id, fullName);
          return Response.json(result);
        } catch (error) {
          console.error("PATCH /api/students error:", error);
          return jsonError(500, error instanceof Error ? error.message : "تعذّر تعديل اسم الطالب");
        }
      },

      DELETE: async ({ request }) => {
        if (!verifySameOriginMutation(request)) {
          return jsonError(403, "طلب غير مصرّح به");
        }
        try {
          const session = await resolveSession(request);
          if (!session) return jsonError(401, "انتهت الجلسة، سجّل الدخول أولاً");
          if (session.role !== "admin") return jsonError(403, "هذه العملية متاحة للمدير فقط");

          const url = new URL(request.url);
          let id = url.searchParams.get("id")?.trim() ?? "";
          let bodyMosqueId: string | null = null;
          if (!id) {
            try {
              const body = (await request.json()) as Record<string, unknown>;
              if (typeof body["id"] === "string") id = body["id"].trim();
              if (typeof body["mosqueId"] === "string") bodyMosqueId = body["mosqueId"];
            } catch {
              /* ignore */
            }
          }
          if (!id) return jsonError(400, "معرّف الطالب مطلوب");

          const scoped = await resolveScopedMosqueId(request, session, bodyMosqueId);
          if (!scoped.ok) return jsonError(scoped.status, scoped.error);

          const deleted = await deleteStudent(scoped.mosqueId, id);
          if (!deleted) return jsonError(404, "الطالب غير موجود");
          return Response.json({ ok: true });
        } catch (error) {
          console.error("DELETE /api/students error:", error);
          return jsonError(500, error instanceof Error ? error.message : "تعذّر حذف الطالب");
        }
      },
    },
  },
});
