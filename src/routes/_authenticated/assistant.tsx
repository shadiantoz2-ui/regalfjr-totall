import { createFileRoute, redirect } from "@tanstack/react-router";
import { useQuery } from "@tanstack/react-query";
import { type ComponentType, useEffect, useState } from "react";
import { AppShell } from "@/components/AppShell";
import { NoMosqueSelectedCard } from "@/components/NoMosqueSelectedCard";
import { assistantChatQuery, type AssistantChatPayload } from "@/lib/assistant-chat";
import { publicMosquesQuery } from "@/lib/data";
import { getActiveMosqueId, useActiveMosqueId } from "@/lib/mosque-context";

type ChatWindowComponent = ComponentType<{
  initialData: AssistantChatPayload;
  mosqueName?: string | null;
  mosqueLogoUrl?: string | null;
}>;

const ChatSkeleton = () => (
  <div className="h-[calc(100dvh-15rem)] min-h-[26rem] animate-pulse rounded-[2rem] surface md:h-[calc(100dvh-17rem)]" />
);

export const Route = createFileRoute("/_authenticated/assistant")({
  head: () => ({
    meta: [
      { title: "المساعد الذكي — رجال الفجر" },
      { name: "description", content: "اسأل المساعد الذكي عن الطلاب وأيام الحضور في رجال الفجر." },
      { property: "og:title", content: "المساعد الذكي — رجال الفجر" },
      {
        property: "og:description",
        content: "اسأل المساعد الذكي عن الطلاب وأيام الحضور في رجال الفجر.",
      },
      { property: "og:type", content: "website" },
      { name: "twitter:card", content: "summary_large_image" },
    ],
  }),
  beforeLoad: ({ context }) => {
    if (context.role !== "admin") throw redirect({ to: "/checkin" });
  },
  loader: ({ context }) => {
    const mId = getActiveMosqueId() ?? context.mosqueId;
    if (!mId) return null;
    return context.queryClient.ensureQueryData(assistantChatQuery(null, mId));
  },
  component: AssistantPage,
});

function AssistantPage() {
  const {
    role,
    userName,
    isPrimaryAdmin,
    mosqueId: contextMosqueId,
    mosqueName,
    mosqueLogoUrl,
  } = Route.useRouteContext();
  const activeMosqueId = useActiveMosqueId() ?? contextMosqueId;
  const chatQuery = useQuery({
    ...assistantChatQuery(null, activeMosqueId),
    enabled: Boolean(activeMosqueId),
  });
  const mosquesQuery = useQuery({
    ...publicMosquesQuery(),
    enabled: isPrimaryAdmin,
  });
  const [ChatWindow, setChatWindow] = useState<ChatWindowComponent | null>(null);

  useEffect(() => {
    if (import.meta.env.SSR) return;
    let active = true;
    void import("@/components/AssistantChatWindow").then((mod) => {
      if (active) setChatWindow(() => mod.default);
    });
    return () => {
      active = false;
    };
  }, []);

  const matchedMosque = (mosquesQuery.data ?? []).find((m) => m.id === activeMosqueId);
  const resolvedMosqueName = mosqueName ?? matchedMosque?.name ?? null;
  const resolvedMosqueLogo = mosqueLogoUrl ?? matchedMosque?.logoUrl ?? null;

  return (
    <AppShell
      compact
      role={role}
      userName={userName}
      isPrimaryAdmin={isPrimaryAdmin}
      mosqueId={activeMosqueId}
      mosqueName={isPrimaryAdmin ? null : mosqueName}
      mosqueLogoUrl={isPrimaryAdmin ? null : mosqueLogoUrl}
    >
      {!activeMosqueId ? (
        <NoMosqueSelectedCard />
      ) : ChatWindow && chatQuery.data ? (
        <ChatWindow
          key={activeMosqueId}
          initialData={chatQuery.data}
          mosqueName={resolvedMosqueName}
          mosqueLogoUrl={resolvedMosqueLogo}
        />
      ) : (
        <ChatSkeleton />
      )}
    </AppShell>
  );
}
