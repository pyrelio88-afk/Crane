export interface QuotaPanelState {
  quotaOpen: boolean;
  quotaEntry?: "quotas" | "vault" | "gateway" | "subagent" | "usage";
}

export function quotaPanelUpdate(quotaEntry: NonNullable<QuotaPanelState["quotaEntry"]>) {
  return (s: QuotaPanelState & { openOverlayCount: number }) => ({
    quotaEntry,
    quotaOpen: true,
    openOverlayCount: s.openOverlayCount + (s.quotaOpen ? 0 : 1),
  });
}
