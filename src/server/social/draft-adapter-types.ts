import type { PublishOutcome } from "@/server/social/types";

export type DraftPublishInput = {
  platform: string;
  workspaceId: string;
  projectId: string;
  draftId: string;
  draftVersionId: string;
  title: string;
  body: string;
  bodyJson: string;
  mediaKeys: string[];
};

export type DraftPublishAdapter = {
  platform: string;
  integrationMode: "live" | "simulated" | "manual_export";
  publishDraft: (input: DraftPublishInput) => Promise<PublishOutcome>;
};

export type DraftAdapterRegistry = {
  get: (platform: string) => DraftPublishAdapter;
};