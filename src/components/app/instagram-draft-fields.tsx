"use client";

import type { InstagramDraftBody } from "@/modules/studio/body-json";

const formats: InstagramDraftBody["format"][] = ["post", "carousel", "reels", "stories"];

const formatLabels: Record<InstagramDraftBody["format"], string> = {
  post: "Пост",
  carousel: "Карусель",
  reels: "Reels",
  stories: "Stories",
};

export function InstagramDraftFields({
  bodyJson,
  onChange,
}: {
  bodyJson: InstagramDraftBody;
  onChange: (next: InstagramDraftBody) => void;
}) {
  return (
    <div className="grid gap-2 rounded-xl border border-dashed border-ink/15 p-3 text-sm">
      <p className="text-xs font-semibold text-ink/60">Instagram — Graph API требует бизнес-аккаунт; публикация часто вручную</p>
      <label className="grid gap-1">
        Тип материала
        <select
          value={bodyJson.format}
          onChange={(event) => onChange({ ...bodyJson, format: event.target.value as InstagramDraftBody["format"] })}
          className="rounded-lg border border-ink/15 px-2 py-1"
        >
          {formats.map((format) => (
            <option key={format} value={format}>
              {formatLabels[format]}
            </option>
          ))}
        </select>
      </label>
      <label className="grid gap-1">
        Подпись
        <textarea
          rows={4}
          value={bodyJson.caption}
          onChange={(event) => onChange({ ...bodyJson, caption: event.target.value })}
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
        Alt обложки / превью
        <input
          value={bodyJson.coverAlt}
          onChange={(event) => onChange({ ...bodyJson, coverAlt: event.target.value })}
          className="rounded-lg border border-ink/15 px-2 py-1"
        />
      </label>
    </div>
  );
}