import { currentWorkspaceId } from "./api.js";

/**
 * Admin keeps its tab in the URL fragment, after the workspace, so reloads
 * and shared links land on the same tab:
 *   #/w/<workspace id>/admin/agents              the Agents tab
 *   #/w/<workspace id>/admin/agents/<agent id>   one agent (see agents-route.ts)
 *   #/w/<workspace id>/admin/service-accounts    the Service Accounts tab
 *   #/w/<workspace id>/admin/team                the Team tab
 *   #/w/<workspace id>/admin/workspaces          the Workspaces tab
 * Team and Workspaces are about the whole gateway. Their addresses name a
 * workspace all the same, the one the sidebar shows, as every view's does.
 * Someone with no workspace gets #/admin/team and #/admin/workspaces.
 * Each tab was a view of its own. App.tsx sends those addresses here.
 */
export const ADMIN_TABS = [
	"agents",
	"service-accounts",
	"team",
	"workspaces",
] as const;
export type AdminTab = (typeof ADMIN_TABS)[number];

/** Tabs about the selected workspace. The others are about the whole gateway. */
export const ADMIN_WORKSPACE_TABS: readonly AdminTab[] = [
	"agents",
	"service-accounts",
];

/** What decides which tabs a person can open. */
export type AdminAccess = {
	/** A workspace is selected. Without one only the gateway's tabs show. */
	workspace: boolean;
	/** Org owners and admins. Members do not see service accounts. */
	serviceAccounts: boolean;
};

/** The tabs a person can open, in the order they are shown. Never empty. */
export function adminTabs(access: AdminAccess): AdminTab[] {
	return ADMIN_TABS.filter(
		(tab) =>
			(access.workspace || !ADMIN_WORKSPACE_TABS.includes(tab)) &&
			(access.serviceAccounts || tab !== "service-accounts"),
	);
}

/**
 * The tab that what follows `/admin` names: `/team`, `/agents/<agent id>`.
 * Null for nothing, and for a tab that does not exist.
 */
export function requestedAdminTab(rest: string): AdminTab | null {
	const [, tab = ""] = rest.split("/");
	return (ADMIN_TABS as readonly string[]).includes(tab)
		? (tab as AdminTab)
		: null;
}

/** The tab to show: the one asked for when it can be opened, else the first. */
export function shownAdminTab(rest: string, access: AdminAccess): AdminTab {
	const tabs = adminTabs(access);
	const requested = requestedAdminTab(rest);
	return requested && tabs.includes(requested) ? requested : tabs[0];
}

/**
 * The tab an address names, as `requestedAdminTab` reads it. Null when the
 * address is not Admin's.
 */
export function parseAdminRoute(hash: string): { tab: AdminTab | null } | null {
	const path = hash.replace(/^#\/?/, "").replace(/^w\/[^/]+\//, "");
	if (path !== "admin" && !path.startsWith("admin/")) return null;
	return { tab: requestedAdminTab(path.slice("admin".length)) };
}

export function adminHash(
	tab: AdminTab,
	workspaceId: string | null = currentWorkspaceId(),
): string {
	const base = workspaceId
		? `#/w/${encodeURIComponent(workspaceId)}/admin`
		: "#/admin";
	return `${base}/${tab}`;
}

/**
 * What follows `/admin` without what a tab added after its name. An agent's
 * id names something in one workspace; the tab does not.
 */
export function adminTabRest(rest: string): string {
	return rest.split("/").slice(0, 2).join("/");
}
