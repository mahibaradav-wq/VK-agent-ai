import type { Prisma, PrismaClient, PostStatus, PostTargetStatus } from "@prisma/client";

import { AccessError, assertActiveProject, assertWorkspaceBound } from "@/modules/access/permissions";
import { createAccessService } from "@/modules/access/access-service";
import { PERSONAL_CABINET_LIMITS } from "@/modules/cabinet/limits";
import { lockWorkspaceMetric, reserveUsage, USAGE_METRICS } from "@/modules/billing/usage";
import { invalidateApprovals } from "@/modules/collaboration/approval";
import { parsePlatforms } from "@/modules/posts/platforms";
import { serializeVariants, type PlatformVariants } from "@/modules/posts/variants";
import { lockMediaAssetsForMutation } from "@/modules/media/media-cleanup";
import { postHasPendingManualResend } from "@/modules/publishing/manual-resend";
import { lockPostById } from "@/modules/publishing/publish-job-lock";

const postInclude = {
  versions: { orderBy: { number: "desc" as const } },
  targets: { orderBy: { platform: "asc" as const } },
  media: { include: { media: true }, orderBy: { sortOrder: "asc" as const } },
  project: true,
  schedule: true,
} satisfies Prisma.PostInclude;

export type PostRecord = Prisma.PostGetPayload<{ include: typeof postInclude }>;

function currentVersion(post: PostRecord) {
  return post.versions.find((version) => !version.supersededAt) ?? post.versions[0] ?? null;
}

function fingerprint(input: {
  title: string;
  body: string;
  platforms: string[];
  mediaIds: string[];
  variantsJson?: string;
}) {
  return JSON.stringify({
    title: input.title.trim(),
    body: input.body.trim(),
    variantsJson: input.variantsJson ?? "{}",
    platforms: [...input.platforms].sort(),
    mediaIds: [...input.mediaIds].sort(),
  });
}

const approvalStatuses: Array<PostStatus | PostTargetStatus> = ["pending_approval", "approved"];
const studioClearableStatuses: PostStatus[] = ["draft", "pending_approval", "approved", "failed"];
const studioManualStatuses: PostStatus[] = ["requires_manual_check"];
const studioWorkingStatuses: PostStatus[] = [
  ...studioClearableStatuses,
  ...studioManualStatuses,
  "queued",
  "publishing",
];
const studioInFlightStatuses: PostStatus[] = ["queued", "publishing"];

export function createPostService(db: PrismaClient) {
  const access = createAccessService(db);

  function studioCardWhere(workspaceId: string, projectId: string, exceptPostId?: string) {
    return {
      workspaceId,
      projectId,
      status: { in: studioClearableStatuses },
      schedule: null,
      ...(exceptPostId ? { id: { not: exceptPostId } } : {}),
    };
  }

  async function cancelUnscheduledStudioCardsTx(
    tx: Prisma.TransactionClient,
    workspaceId: string,
    projectId: string,
    exceptPostId?: string,
  ): Promise<string[]> {
    const candidateIds = await tx.post.findMany({
      where: studioCardWhere(workspaceId, projectId, exceptPostId),
      select: { id: true },
    });
    if (candidateIds.length === 0) {
      return [];
    }

    const changed: string[] = [];
    for (const candidate of candidateIds) {
      const updated = await tx.post.updateMany({
        where: { ...studioCardWhere(workspaceId, projectId), id: candidate.id },
        data: { status: "cancelled" },
      });
      if (updated.count === 1) {
        changed.push(candidate.id);
      }
    }
    return changed;
  }

  async function writeClearStudioCardsAudit(
    tx: Prisma.TransactionClient,
    userId: string,
    projectId: string,
    cancelledIds: string[],
  ) {
    await tx.auditLog.create({
      data: {
        action: "CLEAR_STUDIO_CARDS",
        entityType: "project",
        entityId: projectId,
        actorId: userId,
        details: cancelledIds.join(","),
      },
    });
  }

  async function loadBoundProject(workspaceId: string, projectId: string) {
    const project = await db.project.findUnique({ where: { id: projectId } });
    assertActiveProject(workspaceId, project);
    return project;
  }

  async function loadBoundPost(workspaceId: string, postId: string) {
    const post = await db.post.findUnique({
      where: { id: postId },
      include: postInclude,
    });
    assertWorkspaceBound(workspaceId, post, "Публикация");
    assertActiveProject(workspaceId, post.project);
    return post;
  }

  return {
    currentVersion,

    async list(userId: string, workspaceId: string, projectId?: string) {
      await access.requirePermission(userId, workspaceId, "post.view");
      if (projectId) {
        await loadBoundProject(workspaceId, projectId);
      }
      return db.post.findMany({
        where: {
          workspaceId,
          projectId: projectId || undefined,
          project: { is: { archivedAt: null } },
        },
        include: postInclude,
        orderBy: { updatedAt: "desc" },
      });
    },

    async get(userId: string, workspaceId: string, postId: string) {
      await access.requirePermission(userId, workspaceId, "post.view");
      return loadBoundPost(workspaceId, postId);
    },

    studioCardWhere,

    async listStudioCards(userId: string, workspaceId: string, projectId?: string) {
      await access.requirePermission(userId, workspaceId, "post.view");
      if (!projectId) {
        return [];
      }
      await loadBoundProject(workspaceId, projectId);
      const inflight = await db.post.findMany({
        where: {
          workspaceId,
          projectId,
          status: { in: studioInFlightStatuses },
          schedule: null,
        },
        include: postInclude,
        orderBy: { updatedAt: "desc" },
        take: 1,
      });
      if (inflight.length) {
        return inflight;
      }
      const parked = await db.post.findMany({
        where: {
          workspaceId,
          projectId,
          status: { in: studioManualStatuses },
          schedule: null,
        },
        include: postInclude,
        orderBy: { updatedAt: "desc" },
        take: 1,
      });
      if (parked.length) {
        return parked;
      }
      return db.post.findMany({
        where: this.studioCardWhere(workspaceId, projectId),
        include: postInclude,
        orderBy: { updatedAt: "desc" },
        take: 1,
      });
    },

    async clearUnscheduledStudioCards(userId: string, workspaceId: string, projectId: string, exceptPostId?: string) {
      await access.requirePermission(userId, workspaceId, "post.update");
      await loadBoundProject(workspaceId, projectId);
      let cleared = 0;
      await db.$transaction(async (tx) => {
        const cancelledIds = await cancelUnscheduledStudioCardsTx(tx, workspaceId, projectId, exceptPostId);
        if (cancelledIds.length > 0) {
          await writeClearStudioCardsAudit(tx, userId, projectId, cancelledIds);
          cleared = cancelledIds.length;
        }
      });
      return cleared;
    },

    async finalizeAgentComposePersistence(
      userId: string,
      workspaceId: string,
      projectId: string,
      exceptPostId: string,
      audit: { aiRequestId: string; mediaIds: string[] },
    ) {
      await access.requirePermission(userId, workspaceId, "post.update");
      await loadBoundProject(workspaceId, projectId);
      await db.$transaction(async (tx) => {
        const cancelledIds = await cancelUnscheduledStudioCardsTx(tx, workspaceId, projectId, exceptPostId);
        if (cancelledIds.length > 0) {
          await writeClearStudioCardsAudit(tx, userId, projectId, cancelledIds);
        }
        await tx.auditLog.create({
          data: {
            action: "COMPOSE_AGENT_POST",
            entityType: "post",
            entityId: exceptPostId,
            actorId: userId,
            details: `${audit.aiRequestId}:${audit.mediaIds.join(",")}`,
          },
        });
      });
    },

    async collapseStudioPile(userId: string, workspaceId: string, projectId?: string) {
      if (!projectId) {
        return { cleared: 0 };
      }
      await access.requirePermission(userId, workspaceId, "post.update");
      await loadBoundProject(workspaceId, projectId);
      const leftover = await db.post.findMany({
        where: this.studioCardWhere(workspaceId, projectId),
        select: { id: true },
        orderBy: { updatedAt: "desc" },
      });
      if (leftover.length <= 1) {
        return { cleared: 0 };
      }
      return {
        cleared: await this.clearUnscheduledStudioCards(userId, workspaceId, projectId, leftover[0]!.id),
      };
    },

    async discardStudioCard(userId: string, workspaceId: string, postId: string) {
      await access.requirePermission(userId, workspaceId, "post.update");
      const post = await loadBoundPost(workspaceId, postId);
      if (post.schedule) {
        throw new AccessError(400, "Этот пост уже в календаре.");
      }
      if (!studioWorkingStatuses.includes(post.status)) {
        throw new AccessError(403, "Нельзя убрать публикацию в текущем статусе.");
      }
      await db.$transaction(async (tx) => {
        await tx.post.update({
          where: { id: post.id },
          data: { status: "cancelled" },
        });
        await tx.auditLog.create({
          data: {
            action: "DISCARD_STUDIO_CARD",
            entityType: "post",
            entityId: post.id,
            actorId: userId,
            details: post.status,
          },
        });
      });
    },

    async create(userId: string, workspaceId: string, projectId: string, title?: string) {
      await access.requirePermission(userId, workspaceId, "post.create");
      await loadBoundProject(workspaceId, projectId);

      const nextTitle = title?.trim() || "Черновик";
      const post = await db.$transaction(async (tx) => {
        await lockWorkspaceMetric(tx, workspaceId, USAGE_METRICS.posts);
        await reserveUsage(
          tx,
          workspaceId,
          USAGE_METRICS.posts,
          PERSONAL_CABINET_LIMITS.postsPerMonth,
          new Date(),
          `Лимит публикаций кабинета на месяц исчерпан (${PERSONAL_CABINET_LIMITS.postsPerMonth}).`,
        );
        const created = await tx.post.create({
          data: {
            workspaceId,
            projectId,
            authorId: userId,
            status: "draft",
            versions: {
              create: {
                number: 1,
                title: nextTitle,
                body: "",
                createdById: userId,
              },
            },
          },
        });
        await tx.auditLog.create({
          data: {
            action: "CREATE_POST",
            entityType: "post",
            entityId: created.id,
            actorId: userId,
            details: projectId,
          },
        });
        return created;
      });

      return loadBoundPost(workspaceId, post.id);
    },

    async saveDraft(
      userId: string,
      workspaceId: string,
      postId: string,
      input: {
        title: string;
        body: string;
        platforms: string[];
        mediaIds: string[];
        variants?: PlatformVariants;
        supplementalAudits?: Array<{ action: string; details: string }>;
      },
    ) {
      await access.requirePermission(userId, workspaceId, "post.update");
      const post = await loadBoundPost(workspaceId, postId);
      if (["queued", "publishing", "published", "cancelled"].includes(post.status)) {
        throw new AccessError(403, "Нельзя менять публикацию в текущем статусе.");
      }
      const title = input.title.trim();
      const body = input.body.trim();
      if (title.length < 2) {
        throw new AccessError(400, "Название черновика должно содержать минимум 2 символа.");
      }

      const platforms = parsePlatforms(input.platforms);
      if (!platforms.length) {
        throw new AccessError(400, "Отметьте хотя бы одну сеть: Telegram или ВКонтакте.");
      }
      const requestedMediaIds = [...new Set(input.mediaIds.filter(Boolean))];
      const media = requestedMediaIds.length
        ? await db.mediaAsset.findMany({ where: { id: { in: requestedMediaIds } } })
        : [];

      if (media.length !== requestedMediaIds.length) {
        throw new AccessError(404, "Медиафайл не найден.");
      }

      for (const asset of media) {
        assertWorkspaceBound(workspaceId, asset, "Медиафайл");
        if (asset.projectId !== post.projectId) {
          throw new AccessError(403, "Медиафайл принадлежит другому проекту.");
        }
      }

      const active = currentVersion(post);
      const variantsJson = serializeVariants(input.variants ?? {});
      const currentPrint = fingerprint({
        title: active?.title ?? "",
        body: active?.body ?? "",
        variantsJson: active?.variantsJson ?? "{}",
        platforms: post.targets.map((target) => target.platform),
        mediaIds: post.media.map((item) => item.mediaId),
      });
      const nextPrint = fingerprint({ title, body, platforms, mediaIds: requestedMediaIds, variantsJson });

      if (currentPrint === nextPrint && active) {
        return { post, version: active, changed: false };
      }

      const nextNumber = (post.versions[0]?.number ?? 0) + 1;
      const serializePostForManualResend =
        post.status === "requires_manual_check" || postHasPendingManualResend(post.targets);
      const updated = await db.$transaction(async (tx) => {
        if (serializePostForManualResend) {
          await lockPostById(tx, postId);
        }
        await lockMediaAssetsForMutation(tx, workspaceId, requestedMediaIds);
        if (active) {
          await tx.postVersion.update({
            where: { id: active.id },
            data: { supersededAt: new Date() },
          });
        }

        const version = await tx.postVersion.create({
          data: {
            postId: post.id,
            number: nextNumber,
            title,
            body,
            variantsJson,
            createdById: userId,
          },
        });

        await tx.postMedia.deleteMany({ where: { postId: post.id } });
        if (requestedMediaIds.length) {
          await tx.postMedia.createMany({
            data: requestedMediaIds.map((mediaId, index) => ({
              postId: post.id,
              mediaId,
              sortOrder: index,
            })),
          });
        }

        const existingPlatforms = new Set(post.targets.map((target) => target.platform));
        for (const platform of platforms) {
          const linked = await tx.socialAccount.findFirst({
            where: { workspaceId, platform, status: "connected", projectId: post.projectId },
            orderBy: { updatedAt: "desc" },
          });
          if (!existingPlatforms.has(platform)) {
            await tx.postTarget.create({
              data: { postId: post.id, workspaceId, platform, status: "draft", socialAccountId: linked?.id },
            });
          } else {
            await tx.postTarget.updateMany({
              where: {
                postId: post.id,
                platform,
                socialAccountId: { not: null },
                OR: [
                  { socialAccount: { is: { projectId: null } } },
                  { socialAccount: { is: { projectId: { not: post.projectId } } } },
                ],
              },
              data: { socialAccountId: null },
            });
            if (linked) {
              await tx.postTarget.updateMany({
                where: { postId: post.id, platform, socialAccountId: null },
                data: { socialAccountId: linked.id },
              });
            }
          }
        }
        await tx.postTarget.deleteMany({
          where: { postId: post.id, platform: { notIn: platforms } },
        });

        const shouldInvalidate = approvalStatuses.includes(post.status);
        await tx.post.update({
          where: { id: post.id },
          data: { status: shouldInvalidate ? "draft" : post.status },
        });
        if (shouldInvalidate) {
          await tx.postTarget.updateMany({
            where: { postId: post.id, status: { in: ["pending_approval", "approved"] } },
            data: { status: "draft" },
          });
          await invalidateApprovals(tx, post.id);
        }

        await tx.auditLog.create({
          data: {
            action: shouldInvalidate ? "INVALIDATE_POST_VERSION" : "SAVE_POST_DRAFT",
            entityType: "post",
            entityId: post.id,
            actorId: userId,
            details: `v${nextNumber}`,
          },
        });

        for (const entry of input.supplementalAudits ?? []) {
          await tx.auditLog.create({
            data: {
              action: entry.action,
              entityType: "post",
              entityId: post.id,
              actorId: userId,
              details: entry.details,
            },
          });
        }

        return version;
      });

      return { post: await loadBoundPost(workspaceId, post.id), version: updated, changed: true };
    },
  };
}
