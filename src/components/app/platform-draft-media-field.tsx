"use client";

import { useActionState } from "react";

import { Button } from "@/components/ui/button";
import { StatusBanner } from "@/components/ui/status-banner";
import {
  detachPlatformDraftMedia,
  uploadPlatformDraftMedia,
  type StudioFormState,
} from "@/modules/studio/actions";
import { latestStudioBanner } from "@/modules/studio/studio-banner";

const idle: StudioFormState = { status: "idle", message: "" };

export function PlatformDraftMediaField({
  workspaceId,
  projectId,
  ideaId,
  draftId,
  media,
  canEdit,
}: {
  workspaceId: string;
  projectId: string;
  ideaId: string;
  draftId: string;
  media: Array<{ id: string; mimeType: string; filename: string }>;
  canEdit: boolean;
}) {
  const [uploadState, uploadAction, uploadPending] = useActionState(uploadPlatformDraftMedia, idle);
  const [detachState, detachAction, detachPending] = useActionState(detachPlatformDraftMedia, idle);
  const banner = latestStudioBanner([uploadState, detachState]);
  const message = banner.message;
  const tone = banner.status === "success" ? "success" : "warning";

  if (!canEdit) {
    return (
      <ul className="text-xs text-ink/60">
        {media.map((item) => (
          <li key={item.id}>
            <a href={`/api/media/${item.id}`} className="text-brand-dark">
              {item.filename}
            </a>
          </li>
        ))}
      </ul>
    );
  }

  return (
    <div className="grid gap-2 rounded-xl border border-ink/10 bg-ink/[0.02] p-3">
      <p className="text-xs font-semibold uppercase tracking-wide text-ink/50">Медиа черновика</p>
      {message ? <StatusBanner tone={tone}>{message}</StatusBanner> : null}
      <ul className="grid gap-1 text-sm">
        {media.map((item) => (
          <li key={item.id} className="flex items-center justify-between gap-2">
            <a href={`/api/media/${item.id}`} className="truncate text-brand-dark">
              {item.filename}
            </a>
            <form action={detachAction}>
              <input type="hidden" name="workspaceId" value={workspaceId} />
              <input type="hidden" name="projectId" value={projectId} />
              <input type="hidden" name="ideaId" value={ideaId} />
              <input type="hidden" name="draftId" value={draftId} />
              <input type="hidden" name="mediaId" value={item.id} />
              <Button type="submit" variant="secondary" disabled={detachPending}>
                Убрать
              </Button>
            </form>
          </li>
        ))}
      </ul>
      <form action={uploadAction} className="flex flex-wrap items-end gap-2">
        <input type="hidden" name="workspaceId" value={workspaceId} />
        <input type="hidden" name="projectId" value={projectId} />
        <input type="hidden" name="ideaId" value={ideaId} />
        <input type="hidden" name="draftId" value={draftId} />
        <input
          name="file"
          type="file"
          accept="image/jpeg,image/png,image/webp,image/gif,video/mp4"
          className="text-xs"
          required
        />
        <Button type="submit" disabled={uploadPending}>
          {uploadPending ? "Загрузка…" : "Прикрепить"}
        </Button>
      </form>
    </div>
  );
}