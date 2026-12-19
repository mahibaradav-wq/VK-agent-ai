"use client";

import { useActionState } from "react";

import { PlatformDraftPanel } from "@/components/app/platform-draft-panel";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { StatusBanner } from "@/components/ui/status-banner";
import { createMultiStudioIdea, type StudioFormState } from "@/modules/studio/actions";
import { studioPlatforms } from "@/modules/studio/platforms";

const idle: StudioFormState = { status: "idle", message: "" };

export type MultiStudioIdeaListItem = {
  id: string;
  title: string;
  createdAt: string;
  draftStatuses: Array<{ platform: string; status: string }>;
};

export function MultiStudioIdeaForm({
  workspaceId,
  projectId,
  canCreate,
}: {
  workspaceId: string;
  projectId: string;
  canCreate: boolean;
}) {
  const [state, action, pending] = useActionState(createMultiStudioIdea, idle);
  if (!canCreate) {
    return <StatusBanner tone="warning">Нужна роль с правом создания постов.</StatusBanner>;
  }
  return (
    <Card>
      <h2 className="text-lg font-semibold">Новая идея → 5 площадок</h2>
      <p className="mt-2 text-sm text-ink/70">
        Одна идея порождает пять независимых материалов: VK, Telegram, Дзен, TikTok и Instagram.
      </p>
      {state.status === "invalid" ? <StatusBanner tone="warning">{state.message}</StatusBanner> : null}
      <form action={action} className="mt-4 flex flex-col gap-3">
        <input type="hidden" name="workspaceId" value={workspaceId} />
        <input type="hidden" name="projectId" value={projectId} />
        <label className="flex flex-col gap-1 text-sm">
          Заголовок идеи
          <input
            name="title"
            required
            className="rounded-xl border border-ink/15 px-3 py-2"
            placeholder="Тема публикации"
          />
        </label>
        <label className="flex flex-col gap-1 text-sm">
          Бриф
          <textarea
            name="brief"
            required
            rows={4}
            className="rounded-xl border border-ink/15 px-3 py-2"
            placeholder="Факты, тон, цель"
          />
        </label>
        <Button type="submit" disabled={pending}>
          {pending ? "Создаём…" : "Создать 5 материалов"}
        </Button>
      </form>
    </Card>
  );
}

export function MultiStudioIdeaList({ ideas }: { ideas: MultiStudioIdeaListItem[] }) {
  if (ideas.length === 0) {
    return <p className="text-sm text-ink/60">Пока нет идей в мульти-студии.</p>;
  }
  return (
    <ul className="flex flex-col gap-3">
      {ideas.map((idea) => (
        <li key={idea.id}>
          <Card className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
            <div>
              <a href={`/app/multi-studio/${idea.id}`} className="font-medium text-ink hover:underline">
                {idea.title}
              </a>
              <p className="text-xs text-ink/50">{new Date(idea.createdAt).toLocaleString("ru-RU")}</p>
            </div>
            <DraftStatusStrip statuses={idea.draftStatuses} />
          </Card>
        </li>
      ))}
    </ul>
  );
}

function DraftStatusStrip({ statuses }: { statuses: Array<{ platform: string; status: string }> }) {
  return (
    <div className="flex flex-wrap gap-1">
      {studioPlatforms.map((meta) => {
        const row = statuses.find((item) => item.platform === meta.id);
        return (
          <span
            key={meta.id}
            className="rounded-full bg-ink/5 px-2 py-0.5 text-xs text-ink/70"
            title={row?.status ?? "нет"}
          >
            {meta.label}: {row?.status ?? "—"}
          </span>
        );
      })}
    </div>
  );
}

export type PlatformDraftView = {
  id: string;
  platform: string;
  status: string;
  contentType: string;
  title: string;
  subtitle: string;
  body: string;
  bodyJson: string;
  versionNumber: number;
  integrationHint: string;
  media: Array<{ id: string; mimeType: string; filename: string }>;
  versions: Array<{ number: number; promptKind: string; createdAt: string }>;
  scheduledAtLocal: string;
  lastJobStatus: string;
};

export function MultiStudioIdeaWorkspace({
  workspaceId,
  projectId,
  ideaId,
  ideaTitle,
  ideaBrief,
  drafts,
  canEdit,
  timezone,
}: {
  workspaceId: string;
  projectId: string;
  ideaId: string;
  ideaTitle: string;
  ideaBrief: string;
  drafts: PlatformDraftView[];
  canEdit: boolean;
  timezone: string;
}) {
  return (
    <div className="flex flex-col gap-6">
      <Card>
        <h2 className="text-xl font-semibold">{ideaTitle}</h2>
        <p className="mt-2 whitespace-pre-wrap text-sm text-ink/80">{ideaBrief}</p>
      </Card>
      <div className="grid gap-4 lg:grid-cols-2">
        {drafts.map((draft) => (
          <PlatformDraftPanel
            key={draft.id}
            workspaceId={workspaceId}
            projectId={projectId}
            ideaId={ideaId}
            draft={draft}
            canEdit={canEdit}
            timezone={timezone}
          />
        ))}
      </div>
    </div>
  );
}