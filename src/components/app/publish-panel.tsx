import { Card } from "@/components/ui/card";
import { EnqueueForm } from "@/components/app/enqueue-form";
import { ManualResendAuthorization } from "@/components/app/manual-resend-authorization";
import { VkManualFallback } from "@/components/app/vk-manual-fallback";
import { StatusBanner } from "@/components/ui/status-banner";
import { isManualResendQueuedTarget } from "@/modules/publishing/manual-resend";
import { isVkManualPhoto } from "@/modules/social/vk-manual";

export function PublishPanel({
  workspaceId,
  postId,
  postStatus,
  canEnqueue,
  canPublishNow,
  targets,
  job,
  vkManualCopy,
  mediaIds,
  canConfirmManualVk,
  postTitle,
  canAuthorizeManualResend,
}: {
  workspaceId: string;
  postId: string;
  postStatus: string;
  canEnqueue: boolean;
  canPublishNow: boolean;
  targets: Array<{
    id: string;
    platform: string;
    status: string;
    lastError: string | null;
    unknownAttemptId: string | null;
    unknownAttemptAt: string | null;
    unknownAttemptErrorCode?: string | null;
  }>;
  job: {
    status: string;
    attemptCount: number;
    maxAttempts: number;
    lastError: string | null;
    attempts: Array<{ platform: string; kind: string; attemptNumber: number; errorCode: string | null }>;
  } | null;
  vkManualCopy?: string;
  mediaIds?: string[];
  canConfirmManualVk?: boolean;
  postTitle?: string;
  canAuthorizeManualResend?: boolean;
}) {
  const vkTarget = targets.find((target) => target.platform === "vk");
  const vkManual = Boolean(
    vkTarget &&
      (vkTarget.status === "requires_manual_check" || isVkManualPhoto(null, vkTarget.lastError)),
  );

  return (
    <Card className="grid gap-3">
      <p className="text-xs font-bold uppercase tracking-[0.16em] text-brand-dark">Публикация</p>
      <p className="text-sm text-ink/70">
        Статус поста: {postStatus}. «Опубликовать сейчас» отправляет на отмеченные живые цели: Telegram и/или стену
        ВК. Без ключа сообщества ВК успех не имитируется.
      </p>
      {vkManual ? (
        <VkManualFallback
          workspaceId={workspaceId}
          postId={postId}
          copy={vkManualCopy ?? ""}
          mediaIds={mediaIds ?? []}
          canConfirm={Boolean(canConfirmManualVk)}
        />
      ) : null}
      {targets
        .filter(
          (target) =>
            target.status === "requires_manual_check" &&
            !isVkManualPhoto(null, target.lastError) &&
            target.unknownAttemptErrorCode !== "telegram_partial" &&
            !`${target.lastError ?? ""}`.includes("telegram_partial") &&
            !`${target.lastError ?? ""}`.startsWith("manual_resend_pending:") &&
            !`${target.lastError ?? ""}`.startsWith("manual_resend:"),
        )
        .map((target) => (
          <ManualResendAuthorization
            key={target.id}
            workspaceId={workspaceId}
            postId={postId}
            targetId={target.id}
            platform={target.platform}
            postTitle={postTitle ?? ""}
            unknownAttemptAt={target.unknownAttemptAt}
            publishAttemptId={target.unknownAttemptId}
            canAuthorize={Boolean(canAuthorizeManualResend)}
          />
        ))}
      {targets
        .filter((target) => `${target.lastError ?? ""}`.startsWith("manual_resend_pending:"))
        .map((target) => (
          <StatusBanner key={`pending-${target.id}`} tone="success">
            {target.platform}: повтор разрешён. Поставьте публикацию в очередь — до этого автоматическая отправка не
            начнётся.
          </StatusBanner>
        ))}
      {targets.filter(isManualResendQueuedTarget).map((target) => (
        <StatusBanner key={`queued-${target.id}`} tone="info">
          {target.platform}: повтор поставлен в очередь
          {job?.status === "pending"
            ? " — worker отправит разрешённую цель. Повторно нажимать «Поставить в очередь» не нужно."
            : job?.status === "claimed" || job?.status === "processing"
              ? " — задача сейчас обрабатывается."
              : "."}
        </StatusBanner>
      ))}
      <p className="text-sm text-ink/70">
        Цели: {targets.map((target) => `${target.platform}:${target.status}`).join(", ") || "не выбраны"}
      </p>
      {job ? (
        <div className="text-sm text-ink/70">
          <p>
            Задача: {job.status} · попытка {job.attemptCount}/{job.maxAttempts}
          </p>
          {job.lastError ? <p className="mt-1">{job.lastError}</p> : null}
          <ul className="mt-2 grid gap-1">
            {job.attempts.slice(0, 6).map((attempt, index) => (
              <li key={`${attempt.platform}-${attempt.attemptNumber}-${index}`}>
                #{attempt.attemptNumber} {attempt.platform}: {attempt.kind}
                {attempt.errorCode ? ` (${attempt.errorCode})` : ""}
              </li>
            ))}
          </ul>
        </div>
      ) : (
        <p className="text-sm text-ink/60">Задачи ещё нет. Очередь создаст PublishJob с уникальным ключом версии.</p>
      )}
      <p className="text-xs text-ink/60">
        Owner и Admin могут опубликовать сразу. Editor по-прежнему идёт через согласование. Без официальной интеграции
        адаптер не имитирует успех.
      </p>
      <EnqueueForm
        workspaceId={workspaceId}
        postId={postId}
        canEnqueue={canEnqueue}
        canPublishNow={canPublishNow}
        postStatus={postStatus}
      />
    </Card>
  );
}
