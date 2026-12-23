import type { PostStatus, PrismaClient } from "@prisma/client";
import { DateTime } from "luxon";

import { AccessError, assertActiveProject, assertWorkspaceBound } from "@/modules/access/permissions";
import { createAccessService } from "@/modules/access/access-service";
import { localDateTimeToUtc, parseTimezone, utcToDisplay, utcToLocalInput } from "@/modules/calendar/timezone";
import { isLivePublishPlatform, parsePlatforms } from "@/modules/posts/platforms";
import { isStudioPlatform } from "@/modules/studio/platforms";
import { createPostService } from "@/modules/posts/post-service";
import { copyForPlatform } from "@/modules/posts/variants";
import { isVkManualPhoto } from "@/modules/social/vk-manual";
import { vkWallCopy } from "@/modules/social/vk-wall-text";

const postStatuses = [
  "draft",
  "pending_approval",
  "approved",
  "scheduled",
  "queued",
  "publishing",
  "published",
  "failed",
  "cancelled",
  "requires_manual_check",
] as const satisfies readonly PostStatus[];

const blockedScheduleStatuses: PostStatus[] = [
  "queued",
  "publishing",
  "published",
  "cancelled",
  "requires_manual_check",
];

function scopedDraftMediaIds(row: {
  id: string;
  workspaceId: string;
  projectId: string;
  media: Array<{
    draftId: string;
    mediaId: string;
    media: { id: string; workspaceId: string; projectId: string } | null;
  }>;
}) {
  const seen = new Set<string>();
  const ids: string[] = [];
  for (const link of row.media) {
    const asset = link.media;
    if (!asset) {
      continue;
    }
    if (link.draftId !== row.id) {
      continue;
    }
    if (asset.workspaceId !== row.workspaceId || asset.projectId !== row.projectId) {
      continue;
    }
    if (seen.has(asset.id)) {
      continue;
    }
    seen.add(asset.id);
    ids.push(asset.id);
  }
  return ids;
}

function parseStatus(value: string | undefined): PostStatus | undefined {
  if (!value) {
    return undefined;
  }
  if ((postStatuses as readonly string[]).includes(value)) {
    return value as PostStatus;
  }
  throw new AccessError(400, "Неизвестный статус публикации.");
}

export function createCalendarService(db: PrismaClient) {
  const access = createAccessService(db);
  const posts = createPostService(db);

  async function loadBoundPost(workspaceId: string, postId: string) {
    const post = await db.post.findUnique({
      where: { id: postId },
      include: { schedule: true, targets: true, project: true },
    });
    assertWorkspaceBound(workspaceId, post, "Публикация");
    assertActiveProject(workspaceId, post.project);
    return post;
  }

  return {
    async list(
      userId: string,
      workspaceId: string,
      input: {
        from: Date;
        to: Date;
        projectId?: string;
        platform?: string;
        status?: string;
        query?: string;
        timezone: string;
      },
    ) {
      await access.requirePermission(userId, workspaceId, "post.view");
      const viewTimezone = parseTimezone(input.timezone);
      const platformFilter = input.platform?.trim();
      const livePlatform =
        platformFilter && isLivePublishPlatform(platformFilter) ? parsePlatforms([platformFilter])[0] : undefined;
      const studioPlatform = platformFilter && isStudioPlatform(platformFilter) ? platformFilter : undefined;
      const platform = livePlatform;
      const status = parseStatus(input.status);
      const query = input.query?.trim();

      const rows = await db.schedule.findMany({
        where: {
          workspaceId,
          startsAt: { gte: input.from, lt: input.to },
          post: {
            workspaceId,
            project: { is: { archivedAt: null } },
            projectId: input.projectId || undefined,
            status: status || undefined,
            targets: platform ? { some: { platform } } : undefined,
            versions: query
              ? {
                  some: {
                    supersededAt: null,
                    OR: [
                      { title: { contains: query, mode: "insensitive" } },
                      { body: { contains: query, mode: "insensitive" } },
                    ],
                  },
                }
              : undefined,
          },
        },
        include: {
          post: {
            include: {
              project: true,
              targets: true,
              media: { orderBy: { sortOrder: "asc" } },
              versions: { where: { supersededAt: null }, take: 1, orderBy: { number: "desc" } },
            },
          },
        },
        orderBy: { startsAt: "asc" },
      });

      const postEvents = rows.map((row) => {
        const version = row.post.versions[0];
        const vkCopy = version ? copyForPlatform(version, "vk") : { title: "", body: "" };
        const vkTarget = row.post.targets.find((target) => target.platform === "vk");
        const vkManual = Boolean(
          vkTarget &&
            (vkTarget.status === "requires_manual_check" || isVkManualPhoto(null, vkTarget.lastError)),
        );
        return {
          kind: "post" as const,
          id: row.id,
          postId: row.postId,
          workspaceId: row.workspaceId,
          startsAt: row.startsAt,
          timezone: row.timezone,
          localInput: utcToLocalInput(row.startsAt, row.timezone),
          viewDay: utcToLocalInput(row.startsAt, viewTimezone).slice(0, 10),
          displayTime: utcToDisplay(row.startsAt, viewTimezone),
          status: row.post.status,
          title: row.post.versions[0]?.title ?? "Без названия",
          projectId: row.post.projectId,
          projectName: row.post.project.name,
          projectColor: row.post.project.color,
          platforms: row.post.targets.map((target) => target.platform),
          mediaIds: row.post.media.map((item) => item.mediaId),
          vkManual,
          vkManualCopy: vkWallCopy(vkCopy.title, vkCopy.body),
        };
      });

      const draftRows =
        status && status !== "scheduled"
          ? []
          : await db.platformDraft.findMany({
        where: {
          workspaceId,
          projectId: input.projectId || undefined,
          scheduledAt: { gte: input.from, lt: input.to },
          platform: studioPlatform,
          project: { is: { archivedAt: null } },
          ...(status === "scheduled" ? { status: "scheduled" } : {}),
          ...(query
            ? {
                versions: {
                  some: {
                    supersededAt: null,
                    OR: [
                      { title: { contains: query, mode: "insensitive" } },
                      { body: { contains: query, mode: "insensitive" } },
                    ],
                  },
                },
              }
            : {}),
        },
        include: {
          project: true,
          versions: { where: { supersededAt: null }, take: 1, orderBy: { number: "desc" } },
          idea: true,
          media: { include: { media: true }, orderBy: { sortOrder: "asc" } },
        },
        orderBy: { scheduledAt: "asc" },
      });

      const draftEvents = draftRows
        .filter((row) => row.scheduledAt)
        .map((row) => {
          const startsAt = row.scheduledAt!;
          const version = row.versions[0];
          return {
            kind: "platform_draft" as const,
            id: `draft-${row.id}`,
            postId: "",
            draftId: row.id,
            ideaId: row.ideaId,
            workspaceId: row.workspaceId,
            startsAt,
            timezone: viewTimezone,
            localInput: utcToLocalInput(startsAt, viewTimezone),
            viewDay: utcToLocalInput(startsAt, viewTimezone).slice(0, 10),
            displayTime: utcToDisplay(startsAt, viewTimezone),
            status: row.status,
            title: version?.title ?? row.idea.title,
            projectId: row.projectId,
            projectName: row.project.name,
            projectColor: row.project.color,
            platforms: [row.platform],
            mediaIds: scopedDraftMediaIds(row),
            vkManual: false,
            vkManualCopy: "",
          };
        });

      let merged = [...postEvents, ...draftEvents];
      if (platformFilter) {
        merged = merged.filter((event) => event.platforms.includes(platformFilter));
      }
      return merged.sort((a, b) => a.startsAt.getTime() - b.startsAt.getTime());
    },

    async schedule(
      userId: string,
      workspaceId: string,
      postId: string,
      input: { localDateTime: string; timezone: string },
    ) {
      await access.requirePermission(userId, workspaceId, "post.update");
      const post = await loadBoundPost(workspaceId, postId);
      if (blockedScheduleStatuses.includes(post.status)) {
        throw new AccessError(403, "Нельзя менять расписание публикации в текущем статусе.");
      }

      const timezone = parseTimezone(input.timezone);
      const startsAt = localDateTimeToUtc(input.localDateTime, timezone);

      const schedule = await db.$transaction(async (tx) => {
        const saved = await tx.schedule.upsert({
          where: { postId: post.id },
          create: { postId: post.id, workspaceId, startsAt, timezone },
          update: { startsAt, timezone },
        });
        await tx.post.update({
          where: { id: post.id },
          data: { status: "scheduled" },
        });
        await tx.postTarget.updateMany({
          where: { postId: post.id, status: { in: ["draft", "pending_approval", "approved", "scheduled", "failed"] } },
          data: { status: "scheduled" },
        });
        await tx.auditLog.create({
          data: {
            action: "SCHEDULE_POST",
            entityType: "post",
            entityId: post.id,
            actorId: userId,
            details: startsAt.toISOString(),
          },
        });
        return saved;
      });

      return schedule;
    },

    async createOnDate(
      userId: string,
      workspaceId: string,
      projectId: string,
      input: { date: string; timezone: string; title?: string },
    ) {
      await access.requirePermission(userId, workspaceId, "post.create");
      const timezone = parseTimezone(input.timezone);
      const day = DateTime.fromISO(input.date, { zone: timezone });
      if (!day.isValid) {
        throw new AccessError(400, "Некорректная дата календаря.");
      }

      const post = await posts.create(userId, workspaceId, projectId, input.title);
      const localDateTime = `${day.toISODate()}T12:00`;
      await this.schedule(userId, workspaceId, post.id, { localDateTime, timezone });
      return post;
    },
  };
}
