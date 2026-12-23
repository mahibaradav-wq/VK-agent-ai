import { auth } from "@/auth";
import {
  MultiStudioIdeaForm,
  MultiStudioIdeaList,
  type MultiStudioIdeaListItem,
} from "@/components/app/multi-platform-studio-hub";
import { PageHeader } from "@/components/marketing/page-header";
import { Container } from "@/components/ui/container";
import { StatusBanner } from "@/components/ui/status-banner";
import { createPageMetadata } from "@/lib/metadata";
import { getAppContext } from "@/modules/access/app-context";
import { hasPermission } from "@/modules/access/permissions";
import { createContentIdeaService } from "@/modules/studio/content-idea-service";
import { prisma } from "@/server/db/prisma";

export const metadata = createPageMetadata({
  title: "Мульти-студия",
  description: "Одна идея — пять независимых материалов для VK, Telegram, Дзена, TikTok и Instagram.",
  path: "/app/multi-studio",
});

export default async function MultiStudioPage() {
  const session = await auth();
  if (!session?.user?.id) {
    return null;
  }
  const { activeMembership, activeProject } = await getAppContext(session.user.id);
  if (!activeMembership) {
    return <StatusBanner tone="warning">Нет рабочего пространства.</StatusBanner>;
  }
  if (!activeProject) {
    return <StatusBanner tone="warning">Выберите активный проект.</StatusBanner>;
  }

  const ideas = await createContentIdeaService(prisma).listIdeas(
    session.user.id,
    activeMembership.workspaceId,
    activeProject.id,
  );
  const list: MultiStudioIdeaListItem[] = ideas.map((idea) => ({
    id: idea.id,
    title: idea.title,
    createdAt: idea.createdAt.toISOString(),
    draftStatuses: idea.drafts.map((draft) => ({ platform: draft.platform, status: draft.status })),
  }));

  const canCreate = hasPermission(activeMembership.role, "post.create");
  const canView = hasPermission(activeMembership.role, "post.view");

  return (
    <Container className="py-8">
      <PageHeader
        eyebrow="POLKA Social"
        title="Мульти-студия"
        description="Независимая подготовка материалов для пяти площадок из одной идеи."
      />
      {canView ? (
        <div className="mt-8 flex flex-col gap-8">
          <MultiStudioIdeaForm
            workspaceId={activeMembership.workspaceId}
            projectId={activeProject.id}
            canCreate={canCreate}
          />
          <section>
            <h2 className="mb-3 text-lg font-semibold">Идеи проекта</h2>
            <MultiStudioIdeaList ideas={list} />
          </section>
        </div>
      ) : (
        <StatusBanner tone="warning">Недостаточно прав.</StatusBanner>
      )}
    </Container>
  );
}