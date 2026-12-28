import type {
	ApiToken,
	ApiTokenAction,
	ApiTokenSecret,
	ApiTokenSettings,
	ApiTokenTtl,
	CreateApiTokenRequest,
	RollApiTokenRequest,
	UpdateApiTokenRequest,
} from "./api-tokens.js";

export { API_TOKEN_TTLS as AGENT_TOKEN_TTLS } from "./api-tokens.js";
/**
 * Reserved for the MCP gateway; these grants never authorize REST API access.
 * `web:fetch` lets an agent read web pages through the gateway, including
 * through the workspace's paid proxies, within the workspace's limits.
 * `models:chat` lets an agent call the workspace's models with
 * `models_chat`, on the workspace's connections, routing, and failover.
 * It is not the API token grant `inference:run`, which agents cannot hold.
 * `video:generate` lets an agent start videos on the workspace's video
 * providers, and read and cancel its own, within the workspace's limits.
 * `synapse:curate` makes an agent a curator of its workspace's shared
 * Synapse: it reads every flag filed there, not only its own, answers them
 * with proposals, and resolves or dismisses them. It still changes the
 * shared notes only through proposals a person approves.
 * `board:read` lets an agent read every card on its workspace's board.
 * `board:act` lets it be given cards and work them: read the cards assigned
 * to it, claim, move, and create cards, and add notes. It also performs the
 * loop steps assigned to it, from the cards that follow loop runs.
 * `board:talk` lets it talk in the board's threads: open them, post, and be
 * mentioned by people and other agents. Without `board:read` it sees only
 * the threads it is in and those on cards assigned to it.
 * `notifications:manage` lets it set, pause, and test its own webhook. Every
 * agent reads its own notifications without it.
 */
export const AGENT_TOKEN_PERMISSIONS = {
	"mcp:read": "MCP: Read",
	"mcp:call": "MCP: Call",
	"web:fetch": "Web: Fetch",
	"models:chat": "Models: Chat",
	"video:generate": "Video: Generate",
	"loops:read": "Loops: Read",
	"loops:report": "Loops: Report observations",
	"loops:act": "Loops: Perform assigned steps",
	"board:read": "Board: Read",
	"board:act": "Board: Work cards",
	"board:talk": "Board: Talk in threads",
	"organization:decide": "Organization: Decide assigned cases",
	"synapse:curate": "Synapse: Curate flags",
	"notifications:manage": "Notifications: Manage its webhook",
} as const;
export const LOOP_AGENT_PERMISSIONS = [
	"loops:read",
	"loops:report",
	"loops:act",
] as const satisfies readonly (keyof typeof AGENT_TOKEN_PERMISSIONS)[];
export const BOARD_AGENT_PERMISSIONS = [
	"board:read",
	"board:act",
	"board:talk",
] as const satisfies readonly (keyof typeof AGENT_TOKEN_PERMISSIONS)[];
export type AgentTokenPermission = keyof typeof AGENT_TOKEN_PERMISSIONS;
export const DEFAULT_AGENT_TOKEN_PERMISSIONS: readonly AgentTokenPermission[] =
	[];
/**
 * What an agent needs to be given cards, and to hear of them and of the
 * threads it is in. The dashboard selects them for a new agent; the API
 * gives a new agent no grants unless the request names them.
 */
export const RECOMMENDED_AGENT_PERMISSIONS = [
	"mcp:read",
	"mcp:call",
	"board:act",
	"board:talk",
] as const satisfies readonly AgentTokenPermission[];
export type AgentToken = ApiToken<AgentTokenPermission>;
export type AgentTokenTtl = ApiTokenTtl;
export type AgentTokenAction = ApiTokenAction;
export type AgentTokenSecret = ApiTokenSecret<AgentTokenPermission>;
export type AgentTokenSettings = ApiTokenSettings<AgentTokenPermission>;
export type CreateAgentTokenRequest =
	CreateApiTokenRequest<AgentTokenPermission>;
export type UpdateAgentTokenRequest =
	UpdateApiTokenRequest<AgentTokenPermission>;
export type RollAgentTokenRequest = RollApiTokenRequest;
