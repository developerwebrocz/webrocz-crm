// Dev team helpers shared by the project actions, sales onboarding and the dev pages.

// A project counts as gone live in either the current status set (COMPLETED) or the legacy one (LIVE).
export const LIVE_STATUSES = ["COMPLETED", "LIVE"];
export const isLiveStatus = (s: string) => LIVE_STATUSES.includes(s);

// Added automatically to every new website project; all must be ticked before it can go Live.
export const GO_LIVE_CHECKLIST = ["SSL working (https)", "Forms tested (enquiry reaches the client)", "Mobile view checked", "Speed 90+ (PageSpeed)", "Google Analytics added", "SEO meta (titles & descriptions)", "Backup taken"];

// What a project can be waiting on from the client.
export const WAIT_ITEMS = ["Content", "Logo", "Images / photos", "Domain access", "Hosting access", "Design approval", "Payment"];
export type WaitItem = { id: string; item: string; since: string; done: boolean; doneAt: string };
export function parseWaits(json: string | null | undefined): WaitItem[] {
  try {
    const v = JSON.parse(json || "[]");
    return Array.isArray(v) ? v.filter((w) => w && typeof w.item === "string") : [];
  } catch { return []; }
}
// whole days between two IST dates ("2026-12-01" → "2026-12-11" = 10)
export function daysBetween(from: string, to: string) {
  const a = Date.parse(from + "T00:00:00Z"), b = Date.parse(to + "T00:00:00Z");
  return Number.isNaN(a) || Number.isNaN(b) ? 0 : Math.max(0, Math.round((b - a) / 86400000));
}

// Website change requests
export const CHANGE_STATUS: Record<string, { label: string; tone: string }> = {
  NEW: { label: "New", tone: "rose" },
  ASSIGNED: { label: "Assigned", tone: "sky" },
  IN_PROGRESS: { label: "In progress", tone: "amber" },
  DONE: { label: "Done", tone: "emerald" },
};
export const CHANGE_STATUS_KEYS = Object.keys(CHANGE_STATUS);

// who works where
export const DEV_ROLES = ["DEV_HEAD", "WEB_DEV"];
// assign / manage dev work (the Sub Admin only raises change requests)
export const DEV_LEADS = ["SUPER_ADMIN", "DEV_HEAD"];
// may raise a website change request from the Change Requests page
export const REQUESTERS = ["SUPER_ADMIN", "SUB_ADMIN", "DEV_HEAD"];
export const ACCOUNT_TEAM = ["AM_HEAD", "ACCOUNT_MANAGER", "DM_EXEC"];
