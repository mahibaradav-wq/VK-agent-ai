import type { PrismaClient } from "@prisma/client";

import { createAccessService } from "@/modules/access/access-service";
import { generateDraftFromIdeaTemplate } from "@/modules/studio/studio-template-generator";
import { promptKindFor, promptPackFor, type IdeaBrief } from "@/modules/studio/studio-ai-prompts";
import type { StudioPlatformId } from "@/modules/studio/platforms";
import { isStudioPlatform } from "@/modules/studio/platforms";
import type { AiGenerateOutput, AiProvider } from "@/server/ai/types";

export type StudioAiGenerateResult = {
  title: string;
  subtitle: string;
  body: string;
  bodyJson: string;
  promptKind: string;
  provider: "template" | "mock" | "live";
};

function templateFallback(platform: StudioPlatformId, idea: IdeaBrief): StudioAiGenerateResult {
  const generated = generateDraftFromIdeaTemplate(platform, idea);
  return { ...generated, provider: "template" };
}

export function createStudioAiService(db: PrismaClient, provider?: AiProvider | null) {
  const access = createAccessService(db);

  return {
    async generateForPlatform(
      userId: string,
      workspaceId: string,
      platform: string,
      idea: IdeaBrief,
    ): Promise<StudioAiGenerateResult> {
      await access.requirePermission(userId, workspaceId, "ai.generate");
      if (!isStudioPlatform(platform)) {
        throw new Error("unknown_platform");
      }
      const pack = promptPackFor(platform);
      const promptKind = promptKindFor(platform);

      const mockOnly = provider?.name === "scripted" || provider?.name === "mock";
      if (!mockOnly || !provider?.ready) {
        return { ...templateFallback(platform, idea), promptKind };
      }

      try {
        const output: AiGenerateOutput = await provider.generate({
          kind: "post",
          prompt: `${pack.system}\n\nИдея: ${idea.title}\n\nБриф:\n${idea.brief}`,
          tone: "neutral",
          length: "medium",
          platform,
        });
        const body = output.body.trim().slice(0, pack.maxBodyLength);
        const title = output.title.trim().slice(0, pack.maxTitleLength) || idea.title;
        const templated = generateDraftFromIdeaTemplate(platform, { title, brief: body });
        return {
          title,
          subtitle: templated.subtitle,
          body,
          bodyJson: templated.bodyJson,
          promptKind,
          provider: "mock",
        };
      } catch {
        return { ...templateFallback(platform, idea), promptKind };
      }
    },
  };
}