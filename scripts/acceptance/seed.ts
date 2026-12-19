import { prisma } from "../../src/server/db/prisma";
import { createAuthService } from "../../src/modules/auth/auth-service";
import { createContentIdeaService } from "../../src/modules/studio/content-idea-service";
import { createProjectService } from "../../src/modules/projects/project-service";
import { assertAcceptanceEnvironment } from "../../src/server/acceptance/env-guard";

export const ACCEPTANCE_OWNER_EMAIL = "p28.owner@example.test";
export const ACCEPTANCE_OWNER_PASSWORD = "password123";
export const ACCEPTANCE_PROJECT_NAME = "P2.8 Acceptance";
export const ACCEPTANCE_IDEA_TITLE = "P2.8 deterministic idea";

async function main() {
  assertAcceptanceEnvironment(process.env);
  process.env.AUTH_ALLOW_PUBLIC_REGISTRATION = "true";
  process.env.AUTH_DEV_MAILBOX = "true";

  const auth = createAuthService(prisma, process.env.AUTH_URL ?? "http://127.0.0.1:3000");
  const projects = createProjectService(prisma);
  const ideas = createContentIdeaService(prisma);

  let user = await prisma.user.findUnique({
    where: { email: ACCEPTANCE_OWNER_EMAIL },
    include: { memberships: true },
  });

  if (!user) {
    const registered = await auth.register(ACCEPTANCE_OWNER_EMAIL, ACCEPTANCE_OWNER_PASSWORD);
    if (!registered.ok) {
      throw new Error(registered.message);
    }
    user = await prisma.user.findUniqueOrThrow({
      where: { email: ACCEPTANCE_OWNER_EMAIL },
      include: { memberships: true },
    });
  }

  if (!user.emailVerified) {
    await prisma.user.update({
      where: { id: user.id },
      data: { emailVerified: new Date() },
    });
  }

  const workspaceId = user.memberships[0]?.workspaceId;
  if (!workspaceId) {
    throw new Error("Acceptance owner has no workspace.");
  }

  let project = await prisma.project.findFirst({
    where: { workspaceId, name: ACCEPTANCE_PROJECT_NAME, archivedAt: null },
  });
  if (!project) {
    project = await projects.create(user.id, workspaceId, { name: ACCEPTANCE_PROJECT_NAME });
  }

  const existingIdea = await prisma.contentIdea.findFirst({
    where: { workspaceId, projectId: project.id, title: ACCEPTANCE_IDEA_TITLE },
    include: { drafts: true },
  });
  const idea =
    existingIdea ??
    (await ideas.createIdea(user.id, workspaceId, project.id, {
      title: ACCEPTANCE_IDEA_TITLE,
      brief: "Deterministic seed for operator acceptance. No live publish.",
    }));

  const draftCount = idea.drafts.length;
  console.log("ACCEPTANCE SEED: PASS");
  console.log(`email=${ACCEPTANCE_OWNER_EMAIL}`);
  console.log(`workspaceId=${workspaceId}`);
  console.log(`projectId=${project.id}`);
  console.log(`ideaId=${idea.id}`);
  console.log(`drafts=${draftCount}`);
}

main()
  .catch((error) => {
    console.error("ACCEPTANCE SEED: FAIL");
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
