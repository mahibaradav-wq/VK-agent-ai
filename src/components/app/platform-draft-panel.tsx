"use client";

import { useActionState, useEffect, useState } from "react";

import { InstagramDraftFields } from "@/components/app/instagram-draft-fields";
import type { PlatformDraftView } from "@/components/app/multi-platform-studio-hub";
import { PlatformDraftMediaField } from "@/components/app/platform-draft-media-field";
import { PostPreview } from "@/components/app/post-preview";
import { TikTokDraftFields } from "@/components/app/tiktok-draft-fields";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { StatusBanner } from "@/components/ui/status-banner";
import {
  enqueuePlatformDraft,
  generatePlatformDraftAi,
  restorePlatformDraftVersion,
  savePlatformDraft,
  schedulePlatformDraft,
  type StudioFormState,
} from "@/modules/studio/actions";
import {
  parseBodyJson,
  serializeBodyJson,
  type InstagramDraftBody,
  type TikTokDraftBody,
} from "@/modules/studio/body-json";
import { studioPlatformMeta } from "@/modules/studio/platforms";
import { latestStudioBanner } from "@/modules/studio/studio-banner";

const idle: StudioFormState = { status: "idle", message: "" };

export function PlatformDraftPanel({
  workspaceId,
  projectId,
  ideaId,
  draft,
  canEdit,
  timezone = "Europe/Moscow",
}: {
  workspaceId: string;
  projectId: string;
  ideaId: string;
  draft: PlatformDraftView;
  canEdit: boolean;
  timezone?: string;
}) {
  const [saveState, saveAction, savePending] = useActionState(savePlatformDraft, idle);
  const [scheduleState, scheduleAction, schedulePending] = useActionState(schedulePlatformDraft, idle);
  const [restoreState, restoreAction, restorePending] = useActionState(restorePlatformDraftVersion, idle);
  const [aiState, aiAction, aiPending] = useActionState(generatePlatformDraftAi, idle);
  const [title, setTitle] = useState(draft.title);
  const [subtitle, setSubtitle] = useState(draft.subtitle);
  const [body, setBody] = useState(draft.body);
  const [bodyJson, setBodyJson] = useState(draft.bodyJson);
  const [scheduleLocal, setScheduleLocal] = useState(draft.scheduledAtLocal);
  const meta = studioPlatformMeta(draft.platform);
  const parsedBody = parseBodyJson(bodyJson, draft.platform);

  useEffect(() => {
    setTitle(draft.title);
    setSubtitle(draft.subtitle);
    setBody(draft.body);
    setBodyJson(draft.bodyJson);
    setScheduleLocal(draft.scheduledAtLocal);
  }, [draft.id, draft.versionNumber, draft.title, draft.subtitle, draft.body, draft.bodyJson, draft.scheduledAtLocal]);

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

  const mediaUrls = draft.media.map((item) => `/api/media/${item.id}`);
  const banner = latestStudioBanner([saveState, scheduleState, restoreState, aiState]);

  return (
    <Card id={`draft-${draft.id}`} className="flex flex-col gap-3">
      <DraftPanelHeader draft={draft} metaLabel={meta?.label ?? draft.platform} integrationHint={draft.integrationHint} />
      {banner.message ? (
        <StatusBanner tone={banner.status === "success" ? "success" : "warning"}>{banner.message}</StatusBanner>
      ) : null}
      <PlatformDraftMediaField
        workspaceId={workspaceId}
        projectId={projectId}
        ideaId={ideaId}
        draftId={draft.id}
        media={draft.media}
        canEdit={canEdit}
      />
      {canEdit ? (
        <>
          <form action={saveAction} className="flex flex-col gap-2">
            <input type="hidden" name="workspaceId" value={workspaceId} />
            <input type="hidden" name="projectId" value={projectId} />
            <input type="hidden" name="draftId" value={draft.id} />
            <input type="hidden" name="ideaId" value={ideaId} />
            <input type="hidden" name="platform" value={draft.platform} />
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
              Текст / экспорт
              <textarea
                name="body"
                rows={6}
                value={body}
                onChange={(event) => setBody(event.target.value)}
                className="mt-1 w-full rounded-xl border border-ink/15 px-3 py-2 font-mono text-sm"
              />
            </label>
            {draft.platform === "tiktok" && parsedBody.kind === "tiktok_short" ? (
              <TikTokDraftFields
                bodyJson={parsedBody as TikTokDraftBody}
                onChange={(next) => setBodyJson(serializeBodyJson(next))}
              />
            ) : null}
            {draft.platform === "instagram" && parsedBody.kind === "instagram" ? (
              <InstagramDraftFields
                bodyJson={parsedBody as InstagramDraftBody}
                onChange={(next) => setBodyJson(serializeBodyJson(next))}
              />
            ) : null}
            <div className="flex flex-wrap gap-2 pt-1">
              <Button type="submit" variant="primary" disabled={savePending}>
                {savePending ? "Сохраняем…" : "Сохранить версию"}
              </Button>
              <Button type="button" variant="secondary" onClick={onEnqueue}>
                В тестовую очередь
              </Button>
            </div>
          </form>
          <form action={aiAction} className="flex flex-wrap gap-2">
            <input type="hidden" name="workspaceId" value={workspaceId} />
            <input type="hidden" name="projectId" value={projectId} />
            <input type="hidden" name="draftId" value={draft.id} />
            <input type="hidden" name="ideaId" value={ideaId} />
            <Button type="submit" variant="secondary" disabled={aiPending}>
              {aiPending ? "Генерация…" : "Сгенерировать (mock)"}
            </Button>
          </form>
          <form action={scheduleAction} className="flex flex-wrap items-end gap-2">
            <input type="hidden" name="workspaceId" value={workspaceId} />
            <input type="hidden" name="projectId" value={projectId} />
            <input type="hidden" name="draftId" value={draft.id} />
            <input type="hidden" name="ideaId" value={ideaId} />
            <input type="hidden" name="timezone" value={timezone} />
            <label className="text-sm">
              Слот календаря
              <input
                type="datetime-local"
                name="localDateTime"
                value={scheduleLocal}
                onChange={(event) => setScheduleLocal(event.target.value)}
                className="mt-1 block rounded-xl border border-ink/15 px-3 py-2"
              />
            </label>
            <Button type="submit" variant="secondary" disabled={schedulePending}>
              Запланировать
            </Button>
          </form>
          {draft.versions.length > 1 ? (
            <form action={restoreAction} className="flex flex-wrap items-end gap-2">
              <input type="hidden" name="workspaceId" value={workspaceId} />
              <input type="hidden" name="projectId" value={projectId} />
              <input type="hidden" name="draftId" value={draft.id} />
              <input type="hidden" name="ideaId" value={ideaId} />
              <label className="text-sm">
                Восстановить версию
                <select name="versionNumber" className="mt-1 block rounded-xl border border-ink/15 px-3 py-2">
                  {draft.versions.map((version) => (
                    <option key={version.number} value={version.number}>
                      v{version.number} · {version.promptKind || "ручная"}
                    </option>
                  ))}
                </select>
              </label>
              <Button type="submit" variant="secondary" disabled={restorePending}>
                Восстановить
              </Button>
            </form>
          ) : null}
        </>
      ) : (
        <p className="text-sm text-ink/60">Только просмотр</p>
      )}
      {draft.lastJobStatus ? (
        <p className="text-xs text-ink/50">Последняя очередь: {draft.lastJobStatus}</p>
      ) : null}
      <div className="rounded-2xl border border-ink/10 bg-ink/[0.02] p-3">
        <p className="mb-2 text-xs font-medium uppercase tracking-wide text-ink/50">Предпросмотр</p>
        <PostPreview title={title} body={body} platforms={previewPlatforms} mediaUrls={mediaUrls} />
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
      <p className="text-xs text-ink/40">
        Тип: {draft.contentType} · v{draft.versionNumber}
      </p>
    </div>
  );
}