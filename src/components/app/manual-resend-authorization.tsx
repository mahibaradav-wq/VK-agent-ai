"use client";

import { useActionState, useEffect, useState } from "react";
import { useRouter } from "next/navigation";

import { Button } from "@/components/ui/button";
import { StatusBanner } from "@/components/ui/status-banner";
import { authorizeManualResendPost, type PublishFormState } from "@/modules/publishing/actions";

const idle: PublishFormState = { status: "idle", message: "" };

const platformLabel: Record<string, string> = {
  vk: "ВКонтакте",
  telegram: "Telegram",
};

export function ManualResendAuthorization({
  workspaceId,
  postId,
  targetId,
  platform,
  postTitle,
  unknownAttemptAt,
  publishAttemptId,
  canAuthorize,
}: {
  workspaceId: string;
  postId: string;
  targetId: string;
  platform: string;
  postTitle: string;
  unknownAttemptAt: string | null;
  publishAttemptId: string | null;
  canAuthorize: boolean;
}) {
  const router = useRouter();
  const [state, action, pending] = useActionState(authorizeManualResendPost, idle);
  const [open, setOpen] = useState(false);
  const [checkedAbsence, setCheckedAbsence] = useState(false);
  const [ackDuplicate, setAckDuplicate] = useState(false);

  useEffect(() => {
    if (state.status !== "success") {
      return;
    }
    setOpen(false);
    setCheckedAbsence(false);
    setAckDuplicate(false);
    router.refresh();
  }, [state.status, router]);

  if (!publishAttemptId) {
    return (
      <StatusBanner tone="warning">
        Не удалось найти unknown-попытку для {platformLabel[platform] ?? platform}. Обновите страницу или обратитесь к
        администратору.
      </StatusBanner>
    );
  }

  const label = platformLabel[platform] ?? platform;
  const attemptWhen = unknownAttemptAt
    ? new Date(unknownAttemptAt).toLocaleString("ru-RU", { timeZone: "Europe/Moscow" })
    : "неизвестно";

  return (
    <div className="grid gap-3 rounded-2xl border border-amber-200 bg-amber-50/80 p-4">
      <p className="text-sm font-semibold text-ink">
        {label}: неопределённый результат ({postTitle || "публикация"})
      </p>
      <p className="text-sm text-ink/80">
        Последняя попытка: {attemptWhen} (МСК). Ответ площадки не подтверждён — публикация могла пройти. Перед повтором
        откройте {label} и убедитесь, что поста нет.
      </p>
      {state.message ? (
        <StatusBanner tone={state.status === "success" ? "success" : "warning"}>{state.message}</StatusBanner>
      ) : null}
      {canAuthorize ? (
        <>
          {!open ? (
            <Button type="button" variant="secondary" onClick={() => setOpen(true)}>
              Проверить площадку и разрешить повтор
            </Button>
          ) : (
            <form
              className="grid gap-3"
              action={action}
              onSubmit={(event) => {
                if (!checkedAbsence || !ackDuplicate) {
                  event.preventDefault();
                }
              }}
            >
              <input type="hidden" name="workspaceId" value={workspaceId} />
              <input type="hidden" name="postId" value={postId} />
              <input type="hidden" name="targetId" value={targetId} />
              <input type="hidden" name="publishAttemptId" value={publishAttemptId} />
              <input type="hidden" name="checkedPlatformAbsence" value={checkedAbsence ? "1" : "0"} />
              <input type="hidden" name="acknowledgeDuplicateRisk" value={ackDuplicate ? "1" : "0"} />
              <StatusBanner tone="warning">
                Если пост уже есть на площадке, повтор создаст дубликат. Автоматическая отправка не начнётся, пока вы не
                поставите задачу в очередь отдельно.
              </StatusBanner>
              <label className="flex gap-2 text-sm text-ink">
                <input
                  type="checkbox"
                  checked={checkedAbsence}
                  onChange={(event) => setCheckedAbsence(event.target.checked)}
                />
                Я проверил(а) {label}: публикации там нет.
              </label>
              <label className="flex gap-2 text-sm text-ink">
                <input
                  type="checkbox"
                  checked={ackDuplicate}
                  onChange={(event) => setAckDuplicate(event.target.checked)}
                />
                Понимаю риск дубликата и разрешаю повтор только для {label}.
              </label>
              <div className="flex flex-wrap gap-2">
                <Button type="submit" disabled={pending || !checkedAbsence || !ackDuplicate}>
                  {pending ? "Сохраняем..." : "Подтвердить разрешение"}
                </Button>
                <Button
                  type="button"
                  variant="ghost"
                  onClick={() => {
                    setOpen(false);
                    setCheckedAbsence(false);
                    setAckDuplicate(false);
                  }}
                >
                  Отмена
                </Button>
              </div>
            </form>
          )}
        </>
      ) : (
        <p className="text-xs text-ink/60">Разрешить повтор могут Owner и Admin.</p>
      )}
    </div>
  );
}