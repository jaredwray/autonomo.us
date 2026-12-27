import type {
	AgentTokenPermission,
	AgentWake,
	BoardAssignee,
	BoardAssigneeRef,
} from "@autonomo.us/common";
import type { AccountStore } from "../auth/accounts.js";
import type { AgentTokenStore } from "../auth/agent-tokens.js";
import type { WorkspaceStore } from "../workspaces/store.js";

/** Who a card can be given to in a workspace. */
export type BoardDirectory = {
	/** A member or an agent of the workspace, or null when it is not one. */
	find(
		workspaceId: string,
		ref: BoardAssigneeRef,
	): Promise<BoardAssignee | null>;
	/** Its members and its agents that use MCP, by name. */
	list(workspaceId: string): Promise<BoardAssignee[]>;
};

/** What an agent needs to be woken about a card and to work it over MCP. */
export const BOARD_WORK_GRANTS = [
	"mcp:read",
	"mcp:call",
	"board:act",
] as const satisfies readonly AgentTokenPermission[];
const canWork = (permissions: readonly AgentTokenPermission[]) =>
	BOARD_WORK_GRANTS.every((grant) => permissions.includes(grant));
/** What an agent needs to talk in threads and be mentioned in one. */
export const BOARD_TALK_GRANTS = [
	"mcp:read",
	"mcp:call",
	"board:talk",
] as const satisfies readonly AgentTokenPermission[];
const canTalk = (permissions: readonly AgentTokenPermission[]) =>
	BOARD_TALK_GRANTS.every((grant) => permissions.includes(grant));
/** What an agent needs to read a card that is not assigned to it. */
export const BOARD_READ_GRANTS = [
	"mcp:read",
	"mcp:call",
	"board:read",
] as const satisfies readonly AgentTokenPermission[];
const canRead = (permissions: readonly AgentTokenPermission[]) =>
	BOARD_READ_GRANTS.every((grant) => permissions.includes(grant));

/**
 * People are the workspace's members. Agents are the ones that use MCP, by
 * token or OAuth sign-in: an agent with instructions is stored with a model and
 * has no board tools, so it is not listed.
 */
export function boardDirectory(
	workspaces: Pick<WorkspaceStore, "get" | "defaultWorkspaceId">,
	accounts: Pick<AccountStore, "workspaceMember" | "workspaceMembers">,
	tokens: Pick<AgentTokenStore, "find" | "settings">,
	/** What wakes each of these agents when a card it is on changes. */
	wake?: (
		workspaceId: string,
		agentIds: readonly string[],
	) => Promise<Map<string, AgentWake>>,
): BoardDirectory {
	return {
		async find(workspaceId, ref) {
			if (ref.kind === "user") {
				const member = await accounts.workspaceMember(workspaceId, ref.id);
				return member
					? {
							kind: "user",
							id: member.id,
							name: member.name || member.email,
							canAct: true,
							canTalk: true,
							canRead: true,
						}
					: null;
			}
			const agent = await tokens.find(ref.id);
			if (
				!agent ||
				agent.status !== "active" ||
				(agent.workspaceId ?? (await workspaces.defaultWorkspaceId())) !==
					workspaceId
			)
				return null;
			return {
				kind: "agent",
				id: agent.id,
				name: agent.name,
				canAct: canWork(agent.permissions),
				canTalk: canTalk(agent.permissions),
				canRead: canRead(agent.permissions),
			};
		},
		async list(workspaceId) {
			const workspace = await workspaces.get(workspaceId);
			if (!workspace) return [];
			const [people, agents] = await Promise.all([
				accounts.workspaceMembers(workspace),
				tokens.settings(workspace, true),
			]);
			const active = agents.tokens.filter((agent) => agent.status === "active");
			// Only a hint: the list is as good without it.
			const wakes = await wake?.(
				workspaceId,
				active.map((agent) => agent.id),
			).catch(() => undefined);
			const byName = (a: BoardAssignee, b: BoardAssignee) =>
				a.name.localeCompare(b.name) || a.id.localeCompare(b.id);
			return [
				...people.members
					.map(
						(member): BoardAssignee => ({
							kind: "user",
							id: member.id,
							name: member.name || member.email,
							canAct: true,
							canTalk: true,
							canRead: true,
						}),
					)
					.sort(byName),
				...active
					.map((agent): BoardAssignee => {
						const woken = wakes?.get(agent.id);
						return {
							kind: "agent",
							id: agent.id,
							name: agent.name,
							canAct: canWork(agent.permissions),
							canTalk: canTalk(agent.permissions),
							canRead: canRead(agent.permissions),
							...(woken ? { wake: woken } : {}),
						};
					})
					.sort(byName),
			];
		},
	};
}
