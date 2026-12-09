import type {
	ChannelSummary,
	CurrentSession,
	WorkspaceAccess,
} from "@autonomo.us/common";
import { useEffect } from "react";
import { AgentsView } from "./AgentsView.js";
import { ApiTokensView } from "./ApiTokensView.js";
import {
	ADMIN_WORKSPACE_TABS,
	type AdminTab,
	adminHash,
	adminTabs,
	parseAdminRoute,
	requestedAdminTab,
	shownAdminTab,
} from "./admin-route.js";
import { type Attention, PageTabs } from "./PageTabs.js";
import { TeamView } from "./TeamView.js";
import { WorkspacesView } from "./WorkspacesView.js";

const TAB_LABELS: Record<AdminTab, string> = {
	agents: "Agents",
	"service-accounts": "Service Accounts",
	team: "Team",
	workspaces: "Workspaces",
};

/**
 * Who and what can act on the gateway, as tabs: the selected workspace's
 * agents and service accounts, then the gateway's team and workspaces. Each
 * tab is the view that used to have its own place in the sidebar.
 */
export function AdminView({
	route,
	user,
	workspace,
	workspaces,
	channels,
	siteRequests,
	onWorkspacesChanged,
}: {
	/** What follows `/admin` in the address: `/team`, `/agents/<agent id>`. */
	route: string;
	user: CurrentSession["user"];
	/** The selected workspace, or null for someone who can open none. */
	workspace: WorkspaceAccess | null;
	workspaces: WorkspaceAccess[];
	/** The workspace's open channels, for the Agents tab. */
	channels: ChannelSummary[] | null;
	/** Site requests the person can decide, counted on the Agents tab. */
	siteRequests?: Attention;
	/** Called after a workspace is created, renamed, archived, or unarchived. */
	onWorkspacesChanged(): void;
}) {
	// Service accounts outlive their creator, so only owners and admins
	// manage them. A member does not get the tab.
	const access = {
		workspace: Boolean(workspace),
		serviceAccounts: user.role !== "member",
	};
	const requested = requestedAdminTab(route);
	const tab = shownAdminTab(route, access);
	// The address names the tab on screen: Admin alone, a tab that does not
	// exist, and a tab this person cannot open become the tab shown instead.
	// Only an address the route was read from is rewritten, so a tab the
	// person has just picked is never undone before the route follows it.
	useEffect(() => {
		const at = parseAdminRoute(window.location.hash);
		if (at && at.tab === requested && at.tab !== tab)
			window.history.replaceState(null, "", adminHash(tab));
	});
	const refused =
		requested && requested !== tab
			? ADMIN_WORKSPACE_TABS.includes(requested) && !workspace
				? "You don't have access to a workspace yet. Ask an owner or admin to add you to one."
				: `Only owners and admins can open Service Accounts. Showing ${TAB_LABELS[tab]}.`
			: "";
	return (
		<div className="dashboard admin-page">
			<header className="dashboard-header">
				<div>
					<p className="eyebrow">Gateway</p>
					<h1>Admin</h1>
					<p className="page-description">
						Who and what can act on this gateway, and the workspaces they work
						in.
					</p>
				</div>
			</header>
			{refused && (
				<p className="banner-warning" role="status">
					{refused}
				</p>
			)}
			<PageTabs
				label="Admin sections"
				idPrefix="admin"
				tabs={adminTabs(access).map((id) => ({
					id,
					label: TAB_LABELS[id],
					attention: id === "agents" ? siteRequests : undefined,
				}))}
				selected={tab}
				onSelect={(next) => {
					window.location.hash = adminHash(next);
				}}
			/>
			<div
				role="tabpanel"
				id="admin-panel"
				className="admin-panel"
				aria-labelledby={`admin-tab-${tab}`}
			>
				{/* One tab is mounted at a time, as one view was: leaving a tab
				    drops a token value shown once, and a tab reads only while it
				    is on screen. Keyed by workspace, so a response for the
				    previous workspace can never land here. */}
				{tab === "agents" && workspace ? (
					<AgentsView
						key={workspace.id}
						workspace={workspace}
						channels={channels}
					/>
				) : tab === "service-accounts" && workspace ? (
					<ApiTokensView key={workspace.id} workspace={workspace} />
				) : tab === "workspaces" ? (
					<WorkspacesView onChanged={onWorkspacesChanged} />
				) : (
					<TeamView
						workspaces={workspaces}
						currentWorkspaceId={workspace?.id ?? null}
					/>
				)}
			</div>
		</div>
	);
}
