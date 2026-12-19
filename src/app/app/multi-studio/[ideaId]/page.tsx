import { cookies } from "next/headers";
import { notFound } from "next/navigation";

import { auth } from "@/auth";
import { MultiStudioIdeaWorkspace, type PlatformDraftView } from "@/components/app/multi-platform-studio-hub";
import { PageHeader } from "@/components/marketing/page-header";
import { Container } from "@/components/ui/container";
import { StatusBanner } from "@/components/ui/status-banner";
import { createPageMetadata } from "@/lib/metadata";
import { getAppContext } from "@/modules/access/app-context";
import { hasPermission } from "@/modules/access/permissions";
import { createContentIdeaService } from "@/modules/studio/content-idea-service";
import { parseTimezone, TIMEZONE_COOKIE, utcToLocalInput } from "@/modules/calendar/timezone";
import { studioPlatformMeta } from "@/modules/studio/platforms";
import { prisma } from "@/server/db/prisma";

export async function generateMetadata({ params }: { params: Promise<{ ideaId: string }> }) {
  return createPageMetadata({
    title: "Мульти-студия — идея",
    description: "Пять независимых материалов по одной идее.",
    path: `/app/multi-studio/${(await params).ideaId}`,
  });
}

export default async function MultiStudioIdeaPage({ params }: { params: Promise<{ ideaId: string }> }) {
  const session = await auth();
  if (!session?.user?.id) {
    return null;
  }
  const { ideaId } = await params;
  const { activeMembership, activeProject } = await getAppContext(session.user.id);
  if (!activeMembership || !activeProject) {
    return <StatusBanner tone="warning">Выберите проект.</StatusBanner>;
  }
  const timezone = parseTimezone((await cookies()).get(TIMEZONE_COOKIE)?.value || "Europe/Moscow");

  const studio = createContentIdeaService(prisma);
  let idea;
  try {
    idea = await studio.getIdea(session.user.id, activeMembership.workspaceId, activeProject.id, ideaId);
  } catch {
    notFound();
  }

  const drafts: PlatformDraftView[] = idea.drafts.map((draft) => {
    const version = studio.getCurrentVersion(draft) ?? draft.versions[0];
    const meta = studioPlatformMeta(draft.platform);
    return {
      id: draft.id,
      platform: draft.platform,
      status: draft.status,
      contentType: draft.contentType,
      title: version?.title ?? "",
      subtitle: version?.subtitle ?? "",
      body: version?.body ?? "",
      bodyJson: version?.bodyJson ?? "{}",
      versionNumber: version?.number ?? 0,
      integrationHint: meta?.hint ?? "",
      media: draft.media.map((row) => ({
        id: row.media.id,
        mimeType: row.media.mimeType,
        filename: row.media.originalName,
      })),
      versions: draft.versions.map((row) => ({
        number: row.number,
        promptKind: row.promptKind,
        createdAt: row.createdAt.toISOString(),
      })),
      scheduledAtLocal: draft.scheduledAt ? utcToLocalInput(draft.scheduledAt, timezone) : "",
      lastJobStatus: draft.publishJobs[0]?.status ?? "",
    };
  });

  const canEdit = hasPermission(activeMembership.role, "post.update");

  return (
    <Container className="py-8">
      <PageHeader
        eyebrow="Мульти-студия"
        title="Пять материалов"
        description="Каждая площадка хранит собственные версии и очередь."
      />
      <div className="mt-8">
        <MultiStudioIdeaWorkspace
          workspaceId={activeMembership.workspaceId}
          projectId={activeProject.id}
          ideaId={idea.id}
          ideaTitle={idea.title}
          ideaBrief={idea.brief}
          drafts={drafts}
          canEdit={canEdit}
          timezone={timezone}
        />
      </div>
    </Container>
  );
}