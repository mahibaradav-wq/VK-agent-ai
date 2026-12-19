"use client";

import { useActionState, useState } from "react";

import { PostPreview } from "@/components/app/post-preview";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { StatusBanner } from "@/components/ui/status-banner";
import {
  enqueuePlatformDraft,
  regeneratePlatformDraft,
  savePlatformDraft,
  type StudioFormState,
} from "@/modules/studio/actions";
import type { PlatformDraftView } from "@/components/app/multi-platform-studio-hub";
import { studioPlatformMeta } from "@/modules/studio/platforms";

const idle: StudioFormState = { status: "idle", message: "" };

export function PlatformDraftPanel({
  workspaceId,
  projectId,
  ideaId,
  draft,
  canEdit,
}: {
  workspaceId: string;
  projectId: string;
  ideaId: string;
  draft: PlatformDraftView;
  canEdit: boolean;
}) {
  const [saveState, saveAction, savePending] = useActionState(savePlatformDraft, idle);
  const [title, setTitle] = useState(draft.title);
  const [subtitle, setSubtitle] = useState(draft.subtitle);
  const [body, setBody] = useState(draft.body);
  const [bodyJson, setBodyJson] = useState(draft.bodyJson);
  const meta = studioPlatformMeta(draft.platform);

  async function onRegenerate() {
    const form = new FormData();
    form.set("workspaceId", workspaceId);
    form.set("projectId", projectId);
    form.set("draftId", draft.id);
    form.set("ideaId", ideaId);
    await regeneratePlatformDraft(form);
    window.location.reload();
  }

  async function onEnqueue() {
    const form = new FormData();
    form.set("workspaceId", workspaceId);
    form.set("projectId", projectId);
    form.set("draftId", draft.id);
    form.set("ideaId", ideaId);
    await enqueuePlatformDraft(form);
    window.location.reload();
  }

  const previewPlatforms =
    draft.platform === "vk" || draft.platform === "telegram"
      ? [draft.platform]
      : draft.platform === "zen"
        ? ["vk"]
        : ["telegram"];

  return (
    <Card className="flex flex-col gap-3">
      <DraftPanelHeader
        draft={draft}
        metaLabel={meta?.label ?? draft.platform}
        integrationHint={draft.integrationHint}
      />
      {saveState.status === "invalid" ? <StatusBanner tone="warning">{saveState.message}</StatusBanner> : null}
      {saveState.status === "success" ? <StatusBanner tone="success">{saveState.message}</StatusBanner> : null}
      {canEdit ? (
        <form action={saveAction} className="flex flex-col gap-2">
          <input type="hidden" name="workspaceId" value={workspaceId} />
          <input type="hidden" name="projectId" value={projectId} />
          <input type="hidden" name="draftId" value={draft.id} />
          <input type="hidden" name="ideaId" value={ideaId} />
          <input type="hidden" name="bodyJson" value={bodyJson} />
          <label className="text-sm">
            Заголовок
            <input
              name="title"
              value={title}
              onChange={(event) => setTitle(event.target.value)}
              className="mt-1 w-full rounded-xl border border-ink/15 px-3 py-2"
            />
          </label>
          <label className="text-sm">
            Подзаголовок
            <input
              name="subtitle"
              value={subtitle}
              onChange={(event) => setSubtitle(event.target.value)}
              className="mt-1 w-full rounded-xl border border-ink/15 px-3 py-2"
            />
          </label>
          <label className="text-sm">
            Текст
            <textarea
              name="body"
              rows={6}
              value={body}
              onChange={(event) => setBody(event.target.value)}
              className="mt-1 w-full rounded-xl border border-ink/15 px-3 py-2 font-mono text-sm"
            />
          </label>
          <details className="text-xs text-ink/60">
            <summary>JSON площадки (v{draft.versionNumber})</summary>
            <textarea
              rows={4}
              value={bodyJson}
              onChange={(event) => setBodyJson(event.target.value)}
              className="mt-1 w-full rounded-lg border border-ink/10 p-2 font-mono"
            />
          </details>
          <DraftPanelActions
            savePending={savePending}
            onRegenerate={onRegenerate}
            onEnqueue={onEnqueue}
          />
        </form>
      ) : (
        <p className="text-sm text-ink/60">Только просмотр</p>
      )}
      <div className="rounded-2xl border border-ink/10 bg-ink/[0.02] p-3">
        <p className="mb-2 text-xs font-medium uppercase tracking-wide text-ink/50">Предпросмотр (упрощённый)</p>
        <PostPreview title={title} body={body} platforms={previewPlatforms} mediaUrls={[]} />
      </div>
    </Card>
  );
}

function DraftPanelHeader({
  draft,
  metaLabel,
  integrationHint,
}: {
  draft: PlatformDraftView;
  metaLabel: string;
  integrationHint: string;
}) {
  return (
    <div>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-lg font-semibold">{metaLabel}</h3>
        <span className="rounded-full bg-ink/10 px-2 py-0.5 text-xs">{draft.status}</span>
      </div>
      <p className="mt-1 text-xs text-ink/60">{integrationHint}</p>
      <p className="text-xs text-ink/40">Тип: {draft.contentType}</p>
    </div>
  );
}

function DraftPanelActions({
  savePending,
  onRegenerate,
  onEnqueue,
}: {
  savePending: boolean;
  onRegenerate: () => void;
  onEnqueue: () => void;
}) {
  return (
    <div className="flex flex-wrap gap-2 pt-1">
      <Button type="submit" variant="primary" disabled={savePending}>
        {savePending ? "Сохраняем…" : "Сохранить версию"}
      </Button>
      <Button type="button" variant="secondary" onClick={onRegenerate}>
        Пересобрать шаблон
      </Button>
      <Button type="button" variant="secondary" onClick={onEnqueue}>
        В тестовую очередь
      </Button>
    </div>
  );
}