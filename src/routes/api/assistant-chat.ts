import { createFileRoute } from "@tanstack/react-router";
import { isAssistantConfigured } from "@/lib/ai/assistant.server";
import {
  clearAllAssistantConversationsRest,
  computeAssistantStats,
  createAssistantConversationRest,
  createAssistantNoteRest,
  deleteAssistantConversationRest,
  deleteAssistantNoteRest,
  extractAssistantConversationMessages,
  getAssistantChatStateRest,
  resolveScopedMosqueRest,
  resolveSessionRest,
  verifySameOriginMutation,
} from "@/lib/firebase/rest.server";

function jsonError(status: number, message: string) {
  return Response.json({ error: { message } }, { status });
}

export const Route = createFileRoute("/api/assistant-chat")({
  server: {
    handlers: {
      GET: async ({ request }) => {
        try {
          const resolved = await resolveSessionRest(request);
          if (!resolved) return jsonError(401, "انتهت الجلسة، سجّل الدخول أولاً");
          if (resolved.session.role !== "admin") return jsonError(403, "المساعد متاح للمدير فقط");

          const scoped = await resolveScopedMosqueRest(request, resolved);
          if (!scoped.ok) return jsonError(scoped.status, scoped.error);

          const url = new URL(request.url);
          const requestedConversationId = url.searchParams.get("conversationId");

          const state = await getAssistantChatStateRest(
            resolved.user.idToken,
            resolved.user.uid,
            scoped.mosqueId,
          );
          const convData = extractAssistantConversationMessages(state, requestedConversationId);
          const stats = computeAssistantStats(state);

          return Response.json(
            {
              conversations: convData.conversations,
              activeConversationId: convData.activeConversationId,
              messages: convData.messages,
              notes: state.notes,
              stats,
              configured: isAssistantConfigured(),
            },
            { headers: { "cache-control": "no-store" } },
          );
        } catch (error) {
          console.error("GET /api/assistant-chat error:", error);
          return jsonError(
            500,
            error instanceof Error ? error.message : "تعذّر تحميل بيانات المساعد",
          );
        }
      },

      POST: async ({ request }) => {
        if (!verifySameOriginMutation(request)) {
          return jsonError(403, "طلب غير مصرّح به");
        }
        try {
          const resolved = await resolveSessionRest(request);
          if (!resolved) return jsonError(401, "انتهت الجلسة، سجّل الدخول أولاً");
          if (resolved.session.role !== "admin") return jsonError(403, "المساعد متاح للمدير فقط");

          let body: Record<string, unknown>;
          try {
            body = (await request.json()) as Record<string, unknown>;
          } catch {
            return jsonError(400, "بيانات الطلب غير صالحة");
          }

          const bodyMosqueId = typeof body["mosqueId"] === "string" ? body["mosqueId"] : null;
          const scoped = await resolveScopedMosqueRest(request, resolved, bodyMosqueId);
          if (!scoped.ok) return jsonError(scoped.status, scoped.error);

          const action = typeof body["action"] === "string" ? body["action"] : "";

          if (action === "create_conversation") {
            const title = typeof body["title"] === "string" ? body["title"] : undefined;
            const res = await createAssistantConversationRest(
              resolved.user.idToken,
              resolved.user.uid,
              scoped.mosqueId,
              title,
            );
            return Response.json(
              { ok: true, conversation: res.conversation, stats: res.stats },
              { status: 201 },
            );
          }

          if (action === "add_note") {
            const title = typeof body["title"] === "string" ? body["title"] : "";
            const content = typeof body["content"] === "string" ? body["content"] : "";
            const res = await createAssistantNoteRest(
              resolved.user.idToken,
              resolved.user.uid,
              scoped.mosqueId,
              { title, content },
            );
            if (!res.ok) return jsonError(400, res.error);
            return Response.json({ ok: true, note: res.note, stats: res.stats }, { status: 201 });
          }

          return jsonError(400, "إجراء غير مدعوم");
        } catch (error) {
          console.error("POST /api/assistant-chat error:", error);
          return jsonError(500, error instanceof Error ? error.message : "تعذّر إتمام الطلب");
        }
      },

      DELETE: async ({ request }) => {
        if (!verifySameOriginMutation(request)) {
          return jsonError(403, "طلب غير مصرّح به");
        }
        try {
          const resolved = await resolveSessionRest(request);
          if (!resolved) return jsonError(401, "انتهت الجلسة، سجّل الدخول أولاً");
          if (resolved.session.role !== "admin") return jsonError(403, "المساعد متاح للمدير فقط");

          const scoped = await resolveScopedMosqueRest(request, resolved);
          if (!scoped.ok) return jsonError(scoped.status, scoped.error);

          const url = new URL(request.url);
          const noteId = url.searchParams.get("noteId");
          const conversationId = url.searchParams.get("conversationId");

          if (noteId) {
            const res = await deleteAssistantNoteRest(
              resolved.user.idToken,
              resolved.user.uid,
              scoped.mosqueId,
              noteId,
            );
            if (!res.deleted) return jsonError(404, "الملاحظة غير موجودة");
            return Response.json({ ok: true, stats: res.stats });
          }

          if (conversationId) {
            const stats = await deleteAssistantConversationRest(
              resolved.user.idToken,
              resolved.user.uid,
              scoped.mosqueId,
              conversationId,
            );
            return Response.json({ ok: true, stats });
          }

          const stats = await clearAllAssistantConversationsRest(
            resolved.user.idToken,
            resolved.user.uid,
            scoped.mosqueId,
          );
          return Response.json({ ok: true, stats });
        } catch (error) {
          console.error("DELETE /api/assistant-chat error:", error);
          return jsonError(500, error instanceof Error ? error.message : "تعذّر مسح بيانات المساعد");
        }
      },
    },
  },
});
