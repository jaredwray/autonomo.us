import {
	AGENT_TOKEN_PERMISSIONS,
	type AgentTokenPermission,
	type Workspace,
} from "@autonomo.us/common";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { AgentTokenStore } from "../auth/agent-tokens.js";
import { ApiTokenError, type AuthenticatedToken } from "../auth/token-store.js";
import type { OAuthService } from "../oauth/oauth.js";
import { resolveCorsOrigin } from "../routes/chat.js";
import { resourceMetadataUrl } from "../routes/oauth.js";
import { ServiceError } from "../service-error.js";
import type { WorkspaceStore } from "../workspaces/store.js";

export const MCP_PROTOCOL_VERSIONS = [
	"2025-11-25",
	"2025-06-18",
	"2025-03-26",
] as const;
const LATEST_PROTOCOL = MCP_PROTOCOL_VERSIONS[0];

/** JSON-RPC 2.0 error codes, plus MCP's -32001 for missing grants. */
export const RPC = {
	parse: -32700,
	invalidRequest: -32600,
	methodNotFound: -32601,
	invalidParams: -32602,
	internal: -32603,
	forbidden: -32001,
} as const;

export type JsonSchema = {
	type: "object";
	properties: Record<string, PropertySchema>;
	required?: string[];
	additionalProperties: false;
};
export type PropertySchema = {
	type: "string" | "integer" | "number" | "object" | "boolean" | "array";
	description: string;
	/** array: what each item is. Items are checked by the tool, not here. */
	items?: { type: "object" | "string" };
	maxItems?: number;
	enum?: readonly string[];
	minimum?: number;
	maximum?: number;
	minLength?: number;
	maxLength?: number;
	pattern?: string;
};

export const schema = (
	props: Record<string, PropertySchema>,
	required: string[] = [],
): JsonSchema => ({
	type: "object",
	properties: props,
	...(required.length ? { required } : {}),
	additionalProperties: false,
});

export type McpToolDefinition = {
	name: string;
	description: string;
	inputSchema: JsonSchema;
};
export type McpArgs = Record<string, unknown>;
/**
 * What a call may take: a signal that ends it (the MCP request closing, or a
 * bot's run budget) and a deadline. Tools that wait on the network use it.
 */
export type McpCallContext = {
	signal?: AbortSignal;
	/** Epoch milliseconds. */
	deadline?: number;
	/** A paid proxy step starts only with at least this much time left. */
	minProxyMs?: number;
	/** A bot's own daily limit on proxied requests. */
	proxyRequestsPerDay?: number;
	/** A bot's web scope: a reason to refuse a host, or null. */
	allowHost?: (host: string) => string | null;
	/**
	 * A web page has entered this reply. A tool that both reads the web and
	 * writes must then do no more than keep what it read.
	 */
	untrusted?: boolean;
	/** The address the request reached the gateway at, for links a tool hands back. */
	origin?: string;
};
/** The agent a request authenticated as, in its workspace. */
export type McpAgent = {
	/** OAuth connection identity, never an access token. */
	grantId?: string;
	/** An agent that uses MCP, or the identity of one the gateway runs. */
	token: Pick<
		AuthenticatedToken<AgentTokenPermission>,
		"id" | "name" | "permissions"
	> & {
		/** What the agent is for, as its record says. */
		description?: string;
	};
	actor: { kind: "agent"; id: string; name: string };
	workspace: Workspace;
};
/**
 * Tools one part of the gateway offers to agents. `text` may give a tool's
 * result a readable text form; without it the text is the JSON result.
 */
export type McpToolSet = {
	instructions: string;
	tools: McpToolDefinition[];
	handlers: Record<
		string,
		(
			agent: McpAgent,
			args: McpArgs,
			context?: McpCallContext,
		) => Promise<unknown>
	>;
	text?: (name: string, result: unknown) => string | undefined;
	/**
	 * Whether a tool's result carries words written outside the team, such
	 * as a captured page. Whoever runs a model on the result decides what it
	 * may still do afterwards.
	 */
	outside?: (name: string, result: unknown) => boolean;
	/**
	 * Whether the set is offered to this agent. A set that says no is left
	 * out of `initialize` and `tools/list`; `tools/call` still reaches its
	 * handlers, which answer for themselves.
	 */
	available?: (agent: McpAgent) => boolean | Promise<boolean>;
};

/** Why `args` do not satisfy `schema`, or null when they do. */
export function argumentProblem(
	schema: JsonSchema,
	args: unknown,
): string | null {
	if (args === undefined) args = {};
	if (args === null || typeof args !== "object" || Array.isArray(args))
		return "arguments must be an object";
	const input = args as Record<string, unknown>;
	for (const key of schema.required ?? [])
		if (input[key] === undefined) return `${key} is required`;
	for (const [key, value] of Object.entries(input)) {
		if (value === undefined) continue;
		// Own keys only: "constructor" or "__proto__" must not pass as known.
		const rule = Object.hasOwn(schema.properties, key)
			? schema.properties[key]
			: undefined;
		if (!rule) return `unknown argument "${key}"`;
		if (rule.type === "string") {
			if (typeof value !== "string") return `${key} must be a string`;
			if (rule.enum && !rule.enum.includes(value))
				return `${key} must be one of ${rule.enum.join(", ")}`;
			if (rule.minLength !== undefined && value.length < rule.minLength)
				return `${key} must not be empty`;
			if (rule.maxLength !== undefined && value.length > rule.maxLength)
				return `${key} is at most ${rule.maxLength} characters`;
			if (rule.pattern && !new RegExp(rule.pattern).test(value))
				return `${key} must match ${rule.pattern}`;
		} else if (rule.type === "integer") {
			if (typeof value !== "number" || !Number.isInteger(value))
				return `${key} must be an integer`;
			if (rule.minimum !== undefined && value < rule.minimum)
				return `${key} must be at least ${rule.minimum}`;
			if (rule.maximum !== undefined && value > rule.maximum)
				return `${key} must be at most ${rule.maximum}`;
		} else if (rule.type === "number") {
			if (typeof value !== "number" || !Number.isFinite(value))
				return `${key} must be a number`;
			if (rule.minimum !== undefined && value < rule.minimum)
				return `${key} must be at least ${rule.minimum}`;
			if (rule.maximum !== undefined && value > rule.maximum)
				return `${key} must be at most ${rule.maximum}`;
		} else if (rule.type === "boolean") {
			if (typeof value !== "boolean") return `${key} must be true or false`;
		} else if (rule.type === "array") {
			if (!Array.isArray(value)) return `${key} must be a list`;
			if (rule.maxItems !== undefined && value.length > rule.maxItems)
				return `${key} holds at most ${rule.maxItems} items`;
			const item = rule.items?.type;
			if (
				item &&
				value.some((entry) =>
					item === "string"
						? typeof entry !== "string"
						: entry === null ||
							typeof entry !== "object" ||
							Array.isArray(entry),
				)
			)
				return `${key} must be a list of ${item}s`;
		} else if (
			value === null ||
			typeof value !== "object" ||
			Array.isArray(value)
		)
			return `${key} must be an object`;
	}
	return null;
}

export class RpcError extends Error {
	constructor(
		readonly code: number,
		message: string,
		readonly data?: { reason: string },
	) {
		super(message);
	}
}

/** Refuses a tool call when the agent's token lacks `permission`. */
export function requireGrant(
	agent: McpAgent,
	permission: AgentTokenPermission,
) {
	if (!agent.token.permissions.includes(permission))
		throw new RpcError(
			RPC.forbidden,
			`This agent token lacks the ${AGENT_TOKEN_PERMISSIONS[permission]} grant (${permission}).`,
		);
}

export type McpRouteOptions = {
	toolSets: McpToolSet[];
	events?: {
		handle(agent: McpAgent, method: string, params: unknown): Promise<unknown>;
	};
	agentTokens: AgentTokenStore;
	/** Access tokens of apps that signed in to an agent with OAuth. */
	oauth: Pick<OAuthService, "authenticate">;
	/** The address the request reached the gateway at, without a path. */
	origin(request: FastifyRequest): string;
	/** An agent works only while its workspace exists and is not archived. */
	workspaces: Pick<WorkspaceStore, "get" | "defaultWorkspaceId">;
	/** Browser origins allowed by CORS_ORIGIN; `["*"]` allows any. */
	corsOrigins: string[];
	version: string;
};

/**
 * Streamable HTTP MCP in stateless mode on POST /mcp: one JSON-RPC message
 * per request, one JSON response. See docs/SYNAPSE.md §9. Each part of the
 * gateway that agents can use contributes a tool set.
 */
export async function mcpRoutes(
	server: FastifyInstance,
	options: McpRouteOptions,
) {
	const definitions = options.toolSets.flatMap((set) => set.tools);
	/** The tool sets offered to this agent. */
	const offered = async (agent: McpAgent) => {
		const shown = await Promise.all(
			options.toolSets.map(
				async (set) => !set.available || (await set.available(agent)),
			),
		);
		return options.toolSets.filter((_, index) => shown[index]);
	};
	const owners = new Map<string, McpToolSet>();
	for (const set of options.toolSets)
		for (const tool of set.tools) {
			if (owners.has(tool.name) || !set.handlers[tool.name])
				throw new Error(`MCP tool ${tool.name} is duplicated or unhandled.`);
			owners.set(tool.name, set);
		}

	// Malformed JSON must become a JSON-RPC parse error, not Fastify's 400.
	server.addContentTypeParser(
		"application/json",
		{ parseAs: "string" },
		(_request, payload, done) => done(null, payload),
	);
	server.addContentTypeParser(
		"*",
		{ parseAs: "string" },
		(_request, payload, done) => done(null, payload),
	);

	const callTool = async (
		agent: McpAgent,
		params: unknown,
		context: McpCallContext,
	) => {
		const { name, arguments: args } = (params ?? {}) as {
			name?: unknown;
			arguments?: unknown;
		};
		const set = typeof name === "string" ? owners.get(name) : undefined;
		const definition = definitions.find((tool) => tool.name === name);
		if (!set || !definition)
			throw new RpcError(RPC.invalidParams, `Unknown tool: ${String(name)}`);
		const problem = argumentProblem(definition.inputSchema, args);
		if (problem)
			throw new RpcError(
				RPC.invalidParams,
				`Invalid arguments for ${definition.name}: ${problem}`,
			);
		try {
			const result = await set.handlers[definition.name](
				agent,
				(args ?? {}) as McpArgs,
				context,
			);
			return {
				content: [
					{
						type: "text",
						text: set.text?.(definition.name, result) ?? JSON.stringify(result),
					},
				],
				structuredContent: result,
			};
		} catch (error) {
			if (error instanceof ServiceError)
				return {
					content: [{ type: "text", text: error.message }],
					isError: true,
				};
			throw error;
		}
	};

	const dispatch = async (
		agent: McpAgent,
		method: string,
		params: unknown,
		context: McpCallContext,
	) => {
		switch (method) {
			case "initialize": {
				const requested = (params as { protocolVersion?: unknown } | undefined)
					?.protocolVersion;
				return {
					protocolVersion: (
						MCP_PROTOCOL_VERSIONS as readonly unknown[]
					).includes(requested)
						? requested
						: LATEST_PROTOCOL,
					capabilities: {
						tools: { listChanged: false },
						...(options.events ? { events: {} } : {}),
					},
					serverInfo: { name: "autonomo.us", version: options.version },
					instructions: (await offered(agent))
						.map((set) => set.instructions)
						.join("\n"),
				};
			}
			case "events/list":
			case "events/subscribe":
			case "events/unsubscribe":
				if (!options.events)
					throw new RpcError(
						RPC.methodNotFound,
						"Events are unavailable on this deployment.",
					);
				return options.events.handle(agent, method, params);
			case "ping":
				return {};
			case "tools/list":
				requireGrant(agent, "mcp:read");
				return {
					tools: (await offered(agent)).flatMap((set) => set.tools),
				};
			case "tools/call":
				requireGrant(agent, "mcp:call");
				return callTool(agent, params, context);
			default:
				throw new RpcError(RPC.methodNotFound, `Method not found: ${method}`);
		}
	};

	/**
	 * Tells an MCP app where to sign in (RFC 9728): the metadata names this
	 * gateway as the authorization server for the endpoint.
	 */
	const unauthorized = (
		request: FastifyRequest,
		reply: FastifyReply,
		presented: boolean,
	) =>
		reply
			.code(401)
			.header(
				"www-authenticate",
				`Bearer ${presented ? 'error="invalid_token", ' : ""}resource_metadata="${resourceMetadataUrl(options.origin(request))}", scope="mcp:read mcp:call"`,
			)
			.send({
				error: {
					message: "Provide a valid agent token, or sign in with OAuth.",
				},
			});

	/** The agent an OAuth access token was issued for, while both still stand. */
	const signedIn = async (secret: string) => {
		const identity = await options.oauth.authenticate(secret);
		const agent = identity
			? await options.agentTokens.find(identity.agentId)
			: null;
		if (!identity || !agent || agent.auth !== "oauth") return null;
		const workspaceId =
			agent.workspaceId ?? (await options.workspaces.defaultWorkspaceId());
		return workspaceId === identity.workspaceId
			? { agent, grantId: identity.grantId }
			: null;
	};

	/**
	 * Agents speak MCP with an agent token or an OAuth access token; sessions,
	 * API tokens, and SETUP_TOKEN are refused.
	 */
	const authenticate = async (
		request: FastifyRequest,
		reply: FastifyReply,
	): Promise<McpAgent | undefined> => {
		const match = /^Bearer ((agt|oat)_\S+)$/i.exec(
			request.headers.authorization ?? "",
		);
		if (!match) {
			unauthorized(request, reply, false);
			return undefined;
		}
		let token: AuthenticatedToken<AgentTokenPermission> | null;
		let grantId: string | undefined;
		try {
			if (match[2].toLowerCase() === "oat") {
				const identity = await signedIn(match[1]);
				token = identity?.agent ?? null;
				grantId = identity?.grantId;
			} else token = await options.agentTokens.authenticate(match[1]);
		} catch (error) {
			if (!(error instanceof ApiTokenError || error instanceof ServiceError))
				throw error;
			reply.code(error.statusCode).send({ error: { message: error.message } });
			return undefined;
		}
		if (!token) {
			unauthorized(request, reply, true);
			return undefined;
		}
		// The same rule as REST: archiving a workspace refuses its tokens. A
		// token without a workspace predates workspaces and belongs to the default.
		const workspace = await options.workspaces.get(
			token.workspaceId ?? (await options.workspaces.defaultWorkspaceId()),
		);
		if (!workspace) {
			unauthorized(request, reply, true);
			return undefined;
		}
		if (workspace.archivedAt) {
			reply
				.code(409)
				.send({ error: { message: "This workspace is archived." } });
			return undefined;
		}
		return {
			token,
			...(grantId ? { grantId } : {}),
			actor: { kind: "agent", id: token.id, name: token.name },
			workspace,
		};
	};

	const rpcError = (
		reply: FastifyReply,
		status: number,
		id: unknown,
		code: number,
		message: string,
		data?: { reason: string },
	) =>
		reply.code(status).send({
			jsonrpc: "2.0",
			id: id ?? null,
			error: { code, message, ...(data ? { data } : {}) },
		});

	server.route({
		method: ["GET", "DELETE"],
		url: "/mcp",
		handler: (_request, reply) =>
			reply
				.code(405)
				.header("allow", "POST")
				.send({ error: { message: "The MCP endpoint accepts POST only." } }),
	});

	server.post<{ Body: string }>("/mcp", async (request, reply) => {
		reply.header("cache-control", "no-store");
		const origin = request.headers.origin;
		if (origin && !resolveCorsOrigin(origin, options.corsOrigins))
			return reply.code(403).send({
				error: { message: "This origin may not use the MCP endpoint." },
			});
		const agent = await authenticate(request, reply);
		if (!agent) return;
		let message: unknown;
		try {
			message = JSON.parse(
				typeof request.body === "string" ? request.body : "",
			);
		} catch {
			return rpcError(
				reply,
				400,
				null,
				RPC.parse,
				"Parse error: invalid JSON.",
			);
		}
		if (Array.isArray(message))
			return rpcError(
				reply,
				400,
				null,
				RPC.invalidRequest,
				"Batches are not supported; send one JSON-RPC message per request.",
			);
		if (message === null || typeof message !== "object")
			return rpcError(reply, 400, null, RPC.invalidRequest, "Invalid Request.");
		const { jsonrpc, id, method, params } = message as Record<string, unknown>;
		if (jsonrpc !== "2.0" || typeof method !== "string")
			return rpcError(
				reply,
				400,
				id,
				RPC.invalidRequest,
				'Invalid Request: expected jsonrpc "2.0" and a method.',
			);
		// Only notifications may omit the id. A request without one, such as a
		// tools/call, is refused so the client learns its write did not happen.
		if (id === undefined) {
			if (method.startsWith("notifications/")) return reply.code(202).send();
			return rpcError(
				reply,
				400,
				null,
				RPC.invalidRequest,
				`Invalid Request: ${method} needs an id; only notifications may omit it.`,
			);
		}
		if (typeof id !== "string" && typeof id !== "number" && id !== null)
			return rpcError(
				reply,
				400,
				null,
				RPC.invalidRequest,
				"Invalid Request: bad id.",
			);
		// A client that hangs up stops a tool that is still waiting on the network.
		const closed = new AbortController();
		reply.raw.once("close", () => {
			if (!reply.raw.writableFinished) closed.abort();
		});
		try {
			const result = await dispatch(agent, method, params, {
				signal: closed.signal,
				origin: options.origin(request),
			});
			return reply.send({ jsonrpc: "2.0", id, result });
		} catch (error) {
			if (error instanceof RpcError)
				return rpcError(reply, 200, id, error.code, error.message, error.data);
			if (error instanceof ServiceError)
				return rpcError(reply, 200, id, RPC.internal, error.message);
			request.log.error(error);
			return rpcError(reply, 200, id, RPC.internal, "Internal error.");
		}
	});
}
