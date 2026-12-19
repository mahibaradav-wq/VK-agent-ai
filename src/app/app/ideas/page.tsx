import { auth } from "@/auth";
import { WatchBoard } from "@/components/app/watch-board";
import { PageHeader } from "@/components/marketing/page-header";
import { Container } from "@/components/ui/container";
import { StatusBanner } from "@/components/ui/status-banner";
import { createPageMetadata } from "@/lib/metadata";
import { getAppContext } from "@/modules/access/app-context";
import { hasPermission } from "@/modules/access/permissions";
import { createAiService } from "@/modules/ai/ai-service";
import { createPostService } from "@/modules/posts/post-service";
import { createWatchService } from "@/modules/watch/watch-service";
import { prisma } from "@/server/db/prisma";

export const metadata = createPageMetadata({
  title: "Идеи",
  description: "Темы по стенам наблюдаемых сообществ клуба (ключ VK общий для рабочего пространства). Идеи привязаны к выбранному проекту.",
  path: "/app/ideas",
});

export default async function IdeasPage() {
  const session = await auth();
  if (!session?.user?.id) {
    return null;
  }

  const { activeMembership, activeProject } = await getAppContext(session.user.id);
  if (!activeMembership) {
    return <StatusBanner tone="warning">Нет рабочего пространства.</StatusBanner>;
  }

  const watch = createWatchService(prisma);
  const posts = createPostService(prisma);
  if (activeProject && hasPermission(activeMembership.role, "post.update")) {
    await posts.collapseStudioPile(session.user.id, activeMembership.workspaceId, activeProject.id);
  }
  const [credential, communities, ideas, aiStatus, studioCards] = await Promise.all([
    activeProject
      ? watch.credential(session.user.id, activeMembership.workspaceId, activeProject.id)
      : Promise.resolve({ connected: false, status: "requires_setup", lastError: null }),
    activeProject
      ? watch.listCommunities(session.user.id, activeMembership.workspaceId, activeProject.id)
      : Promise.resolve([]),
    watch.listIdeas(session.user.id, activeMembership.workspaceId, activeProject?.id ?? null),
    createAiService(prisma).workspaceStatus(session.user.id, activeMembership.workspaceId),
    posts.listStudioCards(session.user.id, activeMembership.workspaceId, activeProject?.id),
  ]);
  const studioBusy = studioCards.length > 0;

  return (
    <>
      <PageHeader
        eyebrow="Идеи"
        title="Темы для этого клуба"
        description="ChatGPT читает ваши сообщества. Ключ чтения стен — в Подключениях. Клик по теме открывает Студию."
      />
      <Container className="grid gap-6 pb-20">
        <WatchBoard
          workspaceId={activeMembership.workspaceId}
          projectId={activeProject?.id}
          projectName={activeProject?.name ?? "этого проекта"}
          canConnect={hasPermission(activeMembership.role, "social.connect")}
          canGenerate={hasPermission(activeMembership.role, "ai.generate")}
          canApply={hasPermission(activeMembership.role, "post.create")}
          credential={credential}
          aiProvider={aiStatus.ideasProvider}
          copyReady={aiStatus.copyReady}
          imageReady={aiStatus.imageReady && aiStatus.storageReady}
          studioBusy={studioBusy}
          communities={communities.map((item) => ({
            ...item,
            lastFetchedAt: item.lastFetchedAt?.toISOString() ?? null,
          }))}
          ideas={ideas.slice(0, 1).map((item) => ({
            ...item,
            createdAt: item.createdAt.toISOString(),
          }))}
        />
      </Container>
    </>
  );
}
