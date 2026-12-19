"use client";

import type { TikTokDraftBody } from "@/modules/studio/body-json";

export function TikTokDraftFields({
  bodyJson,
  onChange,
}: {
  bodyJson: TikTokDraftBody;
  onChange: (next: TikTokDraftBody) => void;
}) {
  return (
    <div className="grid gap-2 rounded-xl border border-dashed border-ink/15 p-3 text-sm">
      <p className="text-xs font-semibold text-ink/60">TikTok — сценарий и метаданные (ручной экспорт / Direct Post после одобрения API)</p>
      <label className="grid gap-1">
        Сценарий (15–45 с)
        <textarea
          rows={5}
          value={bodyJson.script}
          onChange={(event) => onChange({ ...bodyJson, script: event.target.value })}
          className="rounded-lg border border-ink/15 px-2 py-1 font-mono text-xs"
        />
      </label>
      <label className="grid gap-1">
        Описание
        <textarea
          rows={2}
          value={bodyJson.description}
          onChange={(event) => onChange({ ...bodyJson, description: event.target.value })}
          className="rounded-lg border border-ink/15 px-2 py-1"
        />
      </label>
      <label className="grid gap-1">
        Хештеги (через запятую)
        <input
          value={bodyJson.hashtags.join(", ")}
          onChange={(event) =>
            onChange({
              ...bodyJson,
              hashtags: event.target.value
                .split(/[,\s#]+/)
                .map((item) => item.trim())
                .filter(Boolean),
            })
          }
          className="rounded-lg border border-ink/15 px-2 py-1"
        />
      </label>
      <label className="grid gap-1">
        Alt обложки
        <input
          value={bodyJson.coverAlt}
          onChange={(event) => onChange({ ...bodyJson, coverAlt: event.target.value })}
          className="rounded-lg border border-ink/15 px-2 py-1"
        />
      </label>
    </div>
  );
}