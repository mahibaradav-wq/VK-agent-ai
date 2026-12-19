export type StudioBannerState = {
  status: "idle" | "invalid" | "success";
  message: string;
  completedAt?: number;
};

export function stampStudioState(
  status: StudioBannerState["status"],
  message: string,
): StudioBannerState {
  return { status, message, completedAt: Date.now() };
}

/** Prefer the most recently completed server action so older banners cannot hide a newer result. */
export function latestStudioBanner(states: StudioBannerState[]): StudioBannerState {
  let latest: StudioBannerState = { status: "idle", message: "" };
  for (const state of states) {
    if (!state.message || state.status === "idle" || !state.completedAt) {
      continue;
    }
    if (!latest.completedAt || state.completedAt >= latest.completedAt) {
      latest = state;
    }
  }
  return latest;
}
