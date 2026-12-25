import { PassThrough } from "node:stream";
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

/**
 * Versions whose every request says its own version and capabilities in
 * `_meta`: there is no handshake and no session.
 */
export const MCP_MODERN_VERSIONS = ["2026-07-28"] as const;
/** Versions that open with `initialize`. */
export const MCP_LEGACY_VERSIONS = [
	"2025-11-25",
	"2025-06-18",
	"2025-03-26",
] as const;
export const MCP_PROTOCOL_VERSIONS = [
	...MCP_MODERN_VERSIONS,
	...MCP_LEGACY_VERSIONS,
] as const;
const LATEST_LEGACY = MCP_LEGACY_VERSIONS[0];
const isModern = (version: unknown) =>
	(MCP_MODERN_VERSIONS as readonly unknown[]).includes(version);

/** The `_meta` keys the protocol reserves. */
export const MCP_META = {
	protocolVersion: "io.modelcontextprotocol/protocolVersion",
	clientCapabilities: "io.modelcontextprotocol/clientCapabilities",
	serverInfo: "io.modelcontextprotocol/serverInfo",
	subscriptionId: "io.modelcontextprotocol/subscriptionId",
} as const;
/** The Events extension, as capabilities name it. */
export const EVENTS_EXTENSION = "io.modelcontextprotocol/events";
/** Requests whose `params.name` is mirrored in the `Mcp-Name` header. */
const NAMED_METHODS = new Set([
	"tools/call",
	"events/poll",
	"events/stream",
	"events/subscribe",
	"events/unsubscribe",
]);
/** Frames a stream holds for a client that is not reading, before it is cut off. */
const STREAM_BACKLOG_BYTES = 1024 * 1024;
/** How long a client may keep a list before asking again. */
const LIST_TTL_MS = 60_000;

/**
 * JSON-RPC 2.0 error codes; -32001 for a missing grant, which earlier
 * versions used; and the codes 2026-07-28 and its Events extension define.
 */
export const RPC = {
	parse: -32700,
	invalidRequest: -32600,
	methodNotFound: -32601,
	invalidParams: -32602,
	internal: -32603,
	forbidden: -32001,
	headerMismatch: -32020,
	unsupportedVersion: -32022,
	notFound: -32023,
	denied: -32024,
	exhausted: -32025,
	unsupported: -32026,
	callback: -32027,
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
/** An image as a tool result carries it: base64 with its media type. */
export type McpImage = { type: "image"; data: string; mimeType: string };
/**
 * A tool result that carries more than its JSON: `data` is the structured
 * result, and `images` follow its text.
 */
export class McpContent {
	constructor(
		readonly data: unknown,
		readonly images: McpImage[],
	) {}
}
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
		readonly data?: Record<string, unknown>,
	) {
		super(message);
	}
}

/** What a reply that stays open writes to. */
export type McpStreamOut = {
	/** Sends one notification on the stream. */
	notify(method: string, params: Record<string, unknown>): void;
	/** Aborts when the client hangs up. */
	signal: AbortSignal;
};
/**
 * A reply that stays open: `run` sends notifications, and what it resolves
 * with is the result that ends the stream.
 */
export class McpStream {
	constructor(
		readonly run: (out: McpStreamOut) => Promise<Record<string, unknown>>,
	) {}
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
		/** `modern`: the request carried its own version, 2026-07-28 or later. */
		handle(
			agent: McpAgent,
			method: string,
			params: unknown,
			modern: boolean,
		): Promise<unknown>;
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
 * Streamable HTTP MCP on POST /mcp: one JSON-RPC message per request, and one
 * JSON response or one stream. It serves 2026-07-28, where every request
 * carries its version in `_meta`, and the versions that open with
 * `initialize`; neither keeps a session. See docs/SYNAPSE.md §9. Each part of
 * the gateway that agents can use contributes a tool set.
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
			const returned = await set.handlers[definition.name](
				agent,
				(args ?? {}) as McpArgs,
				context,
			);
			const { data: result, images } =
				returned instanceof McpContent
					? returned
					: { data: returned, images: [] };
			return {
				content: [
					{
						type: "text",
						text: set.text?.(definition.name, result) ?? JSON.stringify(result),
					},
					...images,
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

	const serverInfo = { name: "autonomo.us", version: options.version };
	const instructions = async (agent: McpAgent) =>
		(await offered(agent)).map((set) => set.instructions).join("\n");
	/** A result as 2026-07-28 shapes it: its type, and who answered. */
	const complete = (result: Record<string, unknown>) => ({
		resultType: "complete",
		...result,
		_meta: {
			...(result._meta as Record<string, unknown> | undefined),
			[MCP_META.serverInfo]: serverInfo,
		},
	});

	/**
	 * `subscriptions/listen` opens a stream of list-change notifications. The
	 * tools and event types here change only with a deployment, so none is
	 * honored: the stream says so in its acknowledgement and ends.
	 */
	const listen = (params: unknown) => {
		const filter = (params as { notifications?: unknown } | undefined)
			?.notifications;
		if (
			filter !== undefined &&
			(filter === null || typeof filter !== "object" || Array.isArray(filter))
		)
			throw new RpcError(RPC.invalidParams, "notifications must be an object.");
		return new McpStream(async (out) => {
			out.notify("notifications/subscriptions/acknowledged", {
				notifications: {},
			});
			return {};
		});
	};

	const dispatch = async (
		agent: McpAgent,
		method: string,
		params: unknown,
		context: McpCallContext,
		modern: boolean,
	): Promise<unknown> => {
		switch (method) {
			case "initialize": {
				const requested = (params as { protocolVersion?: unknown } | undefined)
					?.protocolVersion;
				return {
					protocolVersion: (MCP_LEGACY_VERSIONS as readonly unknown[]).includes(
						requested,
					)
						? requested
						: LATEST_LEGACY,
					capabilities: {
						tools: { listChanged: false },
						...(options.events ? { events: {} } : {}),
					},
					serverInfo,
					instructions: await instructions(agent),
				};
			}
			case "server/discover":
				return {
					supportedVersions: [...MCP_PROTOCOL_VERSIONS],
					capabilities: {
						tools: {},
						...(options.events
							? {
									extensions: { [EVENTS_EXTENSION]: {} },
									// The key the extension's design sketch used, which
									// deployed clients still read.
									events: {},
								}
							: {}),
					},
					instructions: await instructions(agent),
					// The tool sets offered depend on the agent.
					ttlMs: LIST_TTL_MS,
					cacheScope: "private",
				};
			case "subscriptions/listen":
				return listen(params);
			case "events/list":
			case "events/poll":
			case "events/stream":
			case "events/subscribe":
			case "events/unsubscribe":
				if (!options.events)
					throw new RpcError(
						RPC.methodNotFound,
						"Events are unavailable on this deployment.",
					);
				return options.events.handle(agent, method, params, modern);
			case "ping":
				// 2026-07-28 has no ping: every request stands alone.
				if (modern) break;
				return {};
			case "tools/list":
				requireGrant(agent, "mcp:read");
				return {
					tools: (await offered(agent)).flatMap((set) => set.tools),
					...(modern ? { ttlMs: LIST_TTL_MS, cacheScope: "private" } : {}),
				};
			case "tools/call":
				requireGrant(agent, "mcp:call");
				return callTool(agent, params, context);
		}
		throw new RpcError(RPC.methodNotFound, `Method not found: ${method}`);
	};

	/**
	 * Why a 2026-07-28 request is malformed, or null. Its version and
	 * capabilities are in `_meta`, and the headers that mirror the body for
	 * intermediaries must say the same as the body.
	 */
	const modernProblem = (
		request: FastifyRequest,
		message: Record<string, unknown>,
	): { code: number; message: string } | null => {
		const { id, method } = message;
		const params = (message.params ?? {}) as Record<string, unknown>;
		const meta = (
			params && typeof params === "object" ? params._meta : undefined
		) as Record<string, unknown> | undefined;
		const invalid = (text: string) => ({
			code: RPC.invalidParams,
			message: text,
		});
		const mismatch = (text: string) => ({
			code: RPC.headerMismatch,
			message: `Header mismatch: ${text}`,
		});
		if (id === null)
			return { code: RPC.invalidRequest, message: "Invalid Request: bad id." };
		const version = meta?.[MCP_META.protocolVersion];
		if (typeof version !== "string")
			return invalid(`_meta["${MCP_META.protocolVersion}"] is required.`);
		const capabilities = meta?.[MCP_META.clientCapabilities];
		if (
			!capabilities ||
			typeof capabilities !== "object" ||
			Array.isArray(capabilities)
		)
			return invalid(`_meta["${MCP_META.clientCapabilities}"] is required.`);
		if (request.headers["mcp-protocol-version"] !== version)
			return mismatch(
				"the MCP-Protocol-Version header must match the version in _meta.",
			);
		if (request.headers["mcp-method"] !== method)
			return mismatch("the Mcp-Method header must match the method.");
		if (NAMED_METHODS.has(method as string)) {
			const header = request.headers["mcp-name"];
			const name = typeof header === "string" ? headerValue(header) : undefined;
			if (
				name === undefined ||
				(typeof params.name === "string" && params.name !== name)
			)
				return mismatch("the Mcp-Name header must match params.name.");
		}
		return null;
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
		data?: Record<string, unknown>,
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
		// The version a request asks for is in its `_meta`; a client that opened
		// with `initialize` names it in a header, or not at all. `initialize`
		// itself negotiates in its params.
		const meta =
			params && typeof params === "object"
				? (params as { _meta?: unknown })._meta
				: undefined;
		const asked =
			(meta && typeof meta === "object"
				? (meta as Record<string, unknown>)[MCP_META.protocolVersion]
				: undefined) ?? request.headers["mcp-protocol-version"];
		const modern =
			method !== "initialize" &&
			(isModern(asked) ||
				method === "server/discover" ||
				method === "subscriptions/listen");
		if (
			method !== "initialize" &&
			typeof asked === "string" &&
			!(MCP_PROTOCOL_VERSIONS as readonly string[]).includes(asked)
		)
			return rpcError(
				reply,
				400,
				id,
				RPC.unsupportedVersion,
				"Unsupported protocol version",
				{
					supported: [...MCP_PROTOCOL_VERSIONS],
					requested: asked.slice(0, 64),
				},
			);
		if (modern) {
			const problem = modernProblem(
				request,
				message as Record<string, unknown>,
			);
			if (problem)
				return rpcError(reply, 400, id, problem.code, problem.message);
		}
		// A client that hangs up stops a tool that is still waiting on the network.
		const closed = new AbortController();
		reply.raw.once("close", () => {
			if (!reply.raw.writableFinished) closed.abort();
		});
		try {
			const result = await dispatch(
				agent,
				method,
				params,
				{ signal: closed.signal, origin: options.origin(request) },
				modern,
			);
			if (!(result instanceof McpStream))
				return reply.send({
					jsonrpc: "2.0",
					id,
					result: modern ? complete(result as Record<string, unknown>) : result,
				});
			// A stream: each notification names the request that opened it, and
			// the result that ends it is the request's response.
			const body = new PassThrough();
			const tag = (value: Record<string, unknown>) => ({
				...value,
				_meta: {
					...(value._meta as Record<string, unknown> | undefined),
					[MCP_META.subscriptionId]: id,
				},
			});
			const write = (frame: Record<string, unknown>) => {
				if (closed.signal.aborted || body.writableEnded) return;
				// A client that reads slower than frames are written is cut off
				// rather than buffered for: it opens another stream with its cursor.
				if (body.writableLength + body.readableLength > STREAM_BACKLOG_BYTES) {
					closed.abort();
					body.destroy();
					return;
				}
				body.write(
					`event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", ...frame })}\n\n`,
				);
			};
			void result
				.run({
					signal: closed.signal,
					notify: (name, value) => write({ method: name, params: tag(value) }),
				})
				.then(
					(last) => write({ id, result: tag(modern ? complete(last) : last) }),
					(error) => request.log.error(error),
				)
				.finally(() => {
					if (!body.destroyed) body.end();
				});
			return (
				reply
					.header("content-type", "text/event-stream")
					// Keeps a proxy from holding events back in a buffer.
					.header("x-accel-buffering", "no")
					// A stream's connection is not kept for another request: one that
					// ends while the gateway shuts down would hold the shutdown up.
					.header("connection", "close")
					.send(body)
			);
		} catch (error) {
			// 2026-07-28 answers an unknown method with 404, so a client can tell
			// this endpoint from one that speaks an earlier version.
			const status =
				modern && error instanceof RpcError && error.code === RPC.methodNotFound
					? 404
					: 200;
			if (error instanceof RpcError)
				return rpcError(
					reply,
					status,
					id,
					error.code,
					error.message,
					error.data,
				);
			if (error instanceof ServiceError)
				return rpcError(reply, 200, id, RPC.internal, error.message);
			request.log.error(error);
			return rpcError(reply, 200, id, RPC.internal, "Internal error.");
		}
	});
}

/**
 * A mirrored header's value: as it is, or decoded when it was sent as
 * `=?base64?…?=` because it does not fit a header.
 */
function headerValue(raw: string): string {
	const match = /^=\?base64\?([A-Za-z0-9+/]*={0,2})\?=$/.exec(raw);
	return match ? Buffer.from(match[1], "base64").toString("utf8") : raw;
}
