/**
 * Agent webhooks: a URL outside the gateway that it POSTs to when something
 * happens that an agent should act on, so the agent wakes within seconds.
 * A Claude Code routine
 * with an API trigger is the usual receiver.
 *
 * Each agent that uses MCP (a token or an OAuth sign-in) can have one.
 * Agents with instructions need none: the gateway runs them itself. A POST is
 * a notice. It says what happened and where, and holds no message text or
 * note body: the agent reads those over MCP with its own credential.
 */
import type { AgentTokenPermission } from "./agent-tokens.js";
import type { BoardActivity, BoardColumn } from "./board.js";
import type { BudgetCovers, BudgetPeriod } from "./budgets.js";
import type {
	SynapseActor,
	SynapseFlagKind,
	SynapseProposalAction,
} from "./synapse.js";

/** Where in the app an event comes from, as the dashboard heads each list. */
export const AGENT_WEBHOOK_AREAS = {
	synapse: "Synapse",
	agent: "This agent",
	workspace: "Workspace",
} as const;
export type AgentWebhookArea = keyof typeof AGENT_WEBHOOK_AREAS;

/** What an agent needs to read anything over MCP: to list tools, and to call one. */
const MCP_GRANTS = ["mcp:read", "mcp:call"] as const;

/**
 * Everything that can wake an agent, across the app, in the order the
 * dashboard lists it. A webhook chooses groups; `types` are the events each
 * group sends. An agent only hears what its own credential could read over
 * MCP, or what happened to the agent itself: `grants` are what it must hold
 * to be sent the group, checked when an event is queued and before each POST.
 */
export const AGENT_WEBHOOK_EVENT_GROUPS = {
	organization: {
		area: "workspace",
		label: "Decisions",
		hint: "A case needs this agent's review, or is taken from it because the time ran out. Its own blocked work received an outcome, or waits because no reviewer is left. Retrieve the case to read it.",
		types: [
			"decision.assigned",
			"decision.outcome",
			"decision.reassigned",
			"decision.waiting",
		],
		grants: MCP_GRANTS,
	},
	loops: {
		area: "workspace",
		label: "Loop assignments (legacy)",
		hint: "A loop workflow step is ready for this agent to perform or verify. Sent only to an agent without the Board: Work cards grant: choose Board cards instead, where loop steps arrive as cards.",
		types: ["loop.assigned"],
		grants: [...MCP_GRANTS, "loops:act"],
	},
	board: {
		area: "workspace",
		label: "Board cards",
		hint: "A card is assigned to this agent, a person answers its question, a decision asked on its card is made, a person sends its card back for more work, or its hold on a card runs out. Only an agent with the Board: Work cards grant is woken.",
		types: [
			"card.assigned",
			"card.answered",
			"card.decided",
			"card.returned",
			"card.hold_ended",
		],
		grants: [...MCP_GRANTS, "board:act"],
	},
	"card-changes": {
		area: "workspace",
		label: "Every change to its cards",
		hint: "Someone else changes a card this agent is on in any way: its text, column, assignee, notes, decisions, loop runs, pull request, diff, or files, or deletes it. The agent is on a card when it is assigned to it, or when it is in an open thread on it and has the Board: Read grant. Only an agent with the Board: Work cards grant is woken.",
		types: ["card.changed"],
		grants: [...MCP_GRANTS, "board:act"],
	},
	threads: {
		area: "workspace",
		label: "Board threads",
		hint: "Someone mentions this agent in a board thread. Only an agent with the Board: Talk in threads grant is woken.",
		types: ["thread.mentioned"],
		grants: [...MCP_GRANTS, "board:talk"],
	},
	"thread-changes": {
		area: "workspace",
		label: "Every change to its threads",
		hint: "Someone else writes in, resolves, or reopens a board thread this agent is in, or one on a card it is on, with or without a mention. Only an agent with the Board: Talk in threads grant is woken.",
		types: ["thread.changed"],
		grants: [...MCP_GRANTS, "board:talk"],
	},
	"board-changes": {
		area: "workspace",
		label: "The whole board",
		hint: "Someone else changes any card or thread on the workspace's board. A busy board sends many POSTs. Only an agent with the Board: Read grant is woken, and only one that also has Board: Talk in threads hears of threads.",
		types: ["card.changed", "thread.changed"],
		grants: [...MCP_GRANTS, "board:read"],
	},
	proposals: {
		area: "synapse",
		label: "Proposal decisions",
		hint: "A workspace admin approves or rejects one of the agent's Synapse proposals.",
		types: ["proposal.decided"],
		grants: [],
	},
	flags: {
		area: "synapse",
		label: "Flags",
		hint: "A curator settles a flag that this agent filed. An agent with the Synapse: Curate flags grant also hears of each new flag that someone else files.",
		types: ["flag.settled", "flag.filed"],
		grants: MCP_GRANTS,
	},
	commitments: {
		area: "synapse",
		label: "Overdue commitments",
		hint: "A commitment in the agent's own Synapse space passes its due date, or one in the shared Synapse that names this agent as its owner.",
		types: ["commitment.overdue"],
		grants: MCP_GRANTS,
	},
	"shared-notes": {
		area: "synapse",
		label: "Shared notes",
		hint: "Someone creates, changes, deletes, or imports notes in the workspace's shared Synapse, or in the global Synapse it inherits.",
		types: [
			"synapse.note_created",
			"synapse.note_updated",
			"synapse.note_deleted",
			"synapse.imported",
		],
		grants: MCP_GRANTS,
	},
	"own-notes": {
		area: "synapse",
		label: "Its own notes",
		hint: "Someone other than the agent creates, changes, deletes, or imports notes in the agent's private Synapse space.",
		types: [
			"synapse.note_created",
			"synapse.note_updated",
			"synapse.note_deleted",
			"synapse.imported",
		],
		grants: MCP_GRANTS,
	},
	agent: {
		area: "agent",
		label: "Agent settings",
		hint: "A workspace admin renames the agent, changes its description or grants, or rolls its token, or its token stops soon.",
		types: [
			"agent.updated",
			"agent.permissions_changed",
			"agent.token_rolled",
			"agent.token_expiring",
		],
		grants: [],
	},
	connections: {
		area: "agent",
		label: "App sign-ins",
		hint: "An app signs in to the agent with OAuth, or is disconnected from it.",
		types: ["agent.app_connected", "agent.app_disconnected"],
		grants: [],
	},
	videos: {
		area: "workspace",
		label: "Its videos",
		hint: "A video this agent started is ready, failed, or was canceled by someone else. Only an agent with the Video: Generate grant is woken.",
		types: ["video.finished"],
		grants: [...MCP_GRANTS, "video:generate"],
	},
	budgets: {
		area: "workspace",
		label: "Budgets",
		hint: "A budget that limits this agent is 80% used, or used up. Only an agent with a grant for the models that the budget covers is woken.",
		types: ["budget.reached"],
		grants: MCP_GRANTS,
	},
	models: {
		area: "workspace",
		label: "Models",
		hint: "The workspace's models, routing, or failover change. Only an agent with the Models: Chat grant is woken.",
		types: ["models.changed"],
		grants: [...MCP_GRANTS, "models:chat"],
	},
	web: {
		area: "workspace",
		label: "Web access",
		hint: "The workspace's web policy or proxies change. Only an agent with the Web: Fetch grant is woken.",
		types: ["web.changed"],
		grants: [...MCP_GRANTS, "web:fetch"],
	},
} as const satisfies Record<
	string,
	{
		area: AgentWebhookArea;
		label: string;
		hint: string;
		types: readonly AgentWakeEvent["type"][];
		grants: readonly AgentTokenPermission[];
	}
>;
export type AgentWebhookEventGroup = keyof typeof AGENT_WEBHOOK_EVENT_GROUPS;

const groupTexts = (field: "label" | "hint") =>
	Object.fromEntries(
		Object.entries(AGENT_WEBHOOK_EVENT_GROUPS).map(([id, group]) => [
			id,
			group[field],
		]),
	) as Record<AgentWebhookEventGroup, string>;
/** What wakes an agent, as the dashboard names it. */
export const AGENT_WEBHOOK_EVENTS = groupTexts("label");
/** What each group sends, in a sentence. */
export const AGENT_WEBHOOK_EVENT_HINTS = groupTexts("hint");
/**
 * The groups a new webhook starts with: what asks the agent to act, every
 * change to the cards and threads it is in, and what becomes of its own work,
 * settings, and limits. The rest report changes around it, and are chosen per
 * webhook.
 */
export const DEFAULT_AGENT_WEBHOOK_EVENTS: readonly AgentWebhookEventGroup[] = [
	"organization",
	"board",
	"card-changes",
	"threads",
	"thread-changes",
	"proposals",
	"flags",
	"commitments",
	"agent",
	"videos",
	"budgets",
];

/** Which groups a stored webhook could choose from when it was last saved. */
export const AGENT_WEBHOOK_EVENTS_VERSION = 2;
/**
 * The groups of a stored webhook as they are read now. One saved before the
 * groups for every change existed (no version) chose cards or mentions when
 * those were all there was to hear of a card or a thread, so it also hears
 * every change to them. Saving it keeps the result, and a group cleared after
 * that stays cleared.
 */
export function currentAgentWebhookGroups(
	events: readonly AgentWebhookEventGroup[],
	eventsVersion: number | undefined,
): AgentWebhookEventGroup[] {
	if ((eventsVersion ?? 1) >= AGENT_WEBHOOK_EVENTS_VERSION)
		return orderedAgentWebhookGroups(events);
	return orderedAgentWebhookGroups([
		...events,
		...(events.includes("board") ? (["card-changes"] as const) : []),
		...(events.includes("threads") ? (["thread-changes"] as const) : []),
	]);
}

/** The grants an agent lacks to be sent a group's events; empty when it may be. */
export function missingAgentWebhookGrants(
	group: AgentWebhookEventGroup,
	permissions: readonly string[],
): AgentTokenPermission[] {
	const grants: readonly AgentTokenPermission[] =
		AGENT_WEBHOOK_EVENT_GROUPS[group].grants;
	const missing = grants.filter((grant) => !permissions.includes(grant));
	// A budget covers language models, video models, or both: one is enough.
	return group === "budgets" &&
		!permissions.includes("models:chat") &&
		!permissions.includes("video:generate")
		? [...missing, "models:chat"]
		: missing;
}

/** The groups of one area, in the dashboard's order. */
export function agentWebhookGroupsIn(
	area: AgentWebhookArea,
): AgentWebhookEventGroup[] {
	return (
		Object.keys(AGENT_WEBHOOK_EVENT_GROUPS) as AgentWebhookEventGroup[]
	).filter((group) => AGENT_WEBHOOK_EVENT_GROUPS[group].area === area);
}

/** `groups` without repeats, in the dashboard's order. */
export function orderedAgentWebhookGroups(
	groups: Iterable<AgentWebhookEventGroup>,
): AgentWebhookEventGroup[] {
	const chosen = new Set(groups);
	return (
		Object.keys(AGENT_WEBHOOK_EVENT_GROUPS) as AgentWebhookEventGroup[]
	).filter((group) => chosen.has(group));
}

/**
 * The group a webhook must have chosen to be sent this event, or null for an
 * event no group sends: a test, or the end of the webhook itself. A Synapse event belongs to the group of the
 * space it happened in, and a change on the board to the group of its scope.
 */
export function agentWakeEventGroup(
	event: AgentWakeEvent,
): AgentWebhookEventGroup | null {
	switch (event.type) {
		case "loop.assigned":
			return "loops";
		case "card.assigned":
		case "card.answered":
		case "card.decided":
		case "card.returned":
		case "card.hold_ended":
			return "board";
		case "card.changed":
			return event.scope === "board" ? "board-changes" : "card-changes";
		case "thread.mentioned":
			return "threads";
		case "thread.changed":
			return event.scope === "board" ? "board-changes" : "thread-changes";
		case "decision.assigned":
		case "decision.outcome":
		case "decision.reassigned":
		case "decision.waiting":
			return "organization";
		case "proposal.decided":
			return "proposals";
		case "flag.filed":
		case "flag.settled":
			return "flags";
		case "commitment.overdue":
			return "commitments";
		case "video.finished":
			return "videos";
		case "budget.reached":
			return "budgets";
		case "synapse.note_created":
		case "synapse.note_updated":
		case "synapse.note_deleted":
		case "synapse.imported":
			return event.space === "agent" ? "own-notes" : "shared-notes";
		case "agent.updated":
		case "agent.permissions_changed":
		case "agent.token_rolled":
		case "agent.token_expiring":
			return "agent";
		case "agent.app_connected":
		case "agent.app_disconnected":
			return "connections";
		case "models.changed":
			return "models";
		case "web.changed":
			return "web";
		default:
			return null;
	}
}

export const AGENT_WEBHOOK_LIMITS = {
	urlLength: 2000,
	authKeyLength: 1024,
	headers: 3,
	headerNameLength: 64,
	headerValueLength: 2048,
	/**
	 * A POST waits this long after the event that opens it, and every event
	 * in between goes with it, so a burst wakes the agent once.
	 */
	gapSeconds: 5,
	/** Events one POST lists; any more are counted in `omitted`. */
	eventsPerDelivery: 50,
	/** POST attempts of one delivery. */
	attempts: 5,
	/** Seconds before attempts 2, 3, 4, and 5. */
	retryDelaysSeconds: [10, 60, 300, 1800],
	/** Deliveries in a row whose last attempt failed, after which the webhook is disabled. */
	failedDeliveriesBeforeDisable: 5,
	/** How long the receiver has to answer one POST. */
	timeoutSeconds: 10,
	/** The longest `retry-after` a 429 can ask for; a longer one waits this long. */
	maxRetryAfterSeconds: 3600,
	/** Deliveries a webhook's log keeps; the oldest make room for new ones. */
	deliveriesLogged: 200,
	/** How long the log keeps a delivery. */
	deliveryLogDays: 30,
} as const;

/** The header a Claude Code routine's `/fire` endpoint requires besides the token. */
export const CLAUDE_ROUTINE_HEADER = {
	name: "anthropic-version",
	value: "2023-06-01",
} as const;

/**
 * How each POST is signed with the webhook's secret, in the order the
 * dashboard lists them. Every style signs the same body and sends
 * `webhook-id` and `webhook-timestamp`; only the signature header differs.
 * Standard Webhooks keys the HMAC with the bytes of the base64 after
 * `whsec_`. GitHub and Stripe key it with the whole secret as text, as their
 * libraries do, so the secret is pasted into them as shown.
 */
export const AGENT_WEBHOOK_SIGNATURE_STYLES = {
	standard: {
		label: "Standard Webhooks",
		header: "webhook-signature",
		hint: "Sends webhook-signature: v1,<base64> over <webhook-id>.<webhook-timestamp>.<body>, keyed by the bytes of the base64 after whsec_. Standard Webhooks and Svix libraries verify it.",
	},
	github: {
		label: "GitHub",
		header: "X-Hub-Signature-256",
		hint: "Sends X-Hub-Signature-256: sha256=<hex> over the raw body, keyed by the whole secret as text, whsec_ included. GitHub webhook libraries verify it. Only the body is signed: no timestamp, and not the delivery id, so a captured POST can be sent again. Choose Stripe or Standard Webhooks when replays matter.",
	},
	stripe: {
		label: "Stripe",
		header: "Stripe-Signature",
		hint: "Sends Stripe-Signature: t=<seconds>,v1=<hex> over <t>.<body>, keyed by the whole secret as text, whsec_ included. Stripe's constructEvent verifies it.",
	},
} as const satisfies Record<
	string,
	{ label: string; header: string; hint: string }
>;
export type AgentWebhookSignatureStyle =
	keyof typeof AGENT_WEBHOOK_SIGNATURE_STYLES;
/** The style of a new webhook, and of one from before styles existed. */
export const DEFAULT_AGENT_WEBHOOK_SIGNATURE_STYLE: AgentWebhookSignatureStyle =
	"standard";

/** Whether a value names a signature style. */
export function isAgentWebhookSignatureStyle(
	value: unknown,
): value is AgentWebhookSignatureStyle {
	return (
		typeof value === "string" &&
		Object.hasOwn(AGENT_WEBHOOK_SIGNATURE_STYLES, value)
	);
}

/** The style a stored value names; anything else, or none, is the default. */
export function agentWebhookSignatureStyle(
	value: unknown,
): AgentWebhookSignatureStyle {
	return isAgentWebhookSignatureStyle(value)
		? value
		: DEFAULT_AGENT_WEBHOOK_SIGNATURE_STYLE;
}

/** Whether a URL is a Claude Code routine's API trigger (`…/routines/trig_…/fire`). */
export function isClaudeRoutineUrl(value: string): boolean {
	try {
		const url = new URL(value);
		return (
			url.hostname === "api.anthropic.com" &&
			/^\/v1\/claude_code\/routines\/[^/]+\/fire$/.test(url.pathname)
		);
	} catch {
		return false;
	}
}

/**
 * Header names a webhook cannot set: the gateway sets them itself, the HTTP
 * layer owns them, or they claim a client address or another method. A name
 * that starts with one of `AGENT_WEBHOOK_RESERVED_HEADER_PREFIXES` is refused
 * too.
 */
export const AGENT_WEBHOOK_RESERVED_HEADERS = [
	"accept-encoding",
	"cdn-loop",
	"connection",
	"content-encoding",
	"content-length",
	"content-type",
	"cookie",
	"expect",
	"forwarded",
	"host",
	"keep-alive",
	"stripe-signature",
	"te",
	"trailer",
	"transfer-encoding",
	"true-client-ip",
	"upgrade",
	"user-agent",
	"via",
	"x-client-ip",
	"x-cluster-client-ip",
	"x-http-method-override",
	"x-method-override",
	"x-real-ip",
] as const;
export const AGENT_WEBHOOK_RESERVED_HEADER_PREFIXES = [
	"cf-",
	"proxy-",
	"sec-",
	"webhook-",
	"x-forwarded-",
	"x-github-",
	"x-hub-",
] as const;

const HEADER_NAME = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;
const PRINTABLE = /^[\x20-\x7E]+$/;
const TOKEN = /^[\x21-\x7E]+$/;
/** Host names that only mean something inside a private network. */
const PRIVATE_SUFFIXES = [
	".localhost",
	".local",
	".localdomain",
	".internal",
	".lan",
	".home.arpa",
	".invalid",
];

/**
 * Whether the gateway keeps a header name for itself: one of
 * `AGENT_WEBHOOK_RESERVED_HEADERS`, or one that starts with a reserved prefix.
 */
export function isReservedAgentWebhookHeader(name: string): boolean {
	const lower = name.toLowerCase();
	return (
		(AGENT_WEBHOOK_RESERVED_HEADERS as readonly string[]).includes(lower) ||
		AGENT_WEBHOOK_RESERVED_HEADER_PREFIXES.some((prefix) =>
			lower.startsWith(prefix),
		)
	);
}

/**
 * What is wrong with a custom header's name, or null. `withAuthKey`: the
 * webhook also has an auth key, which uses `Authorization`.
 */
export function agentWebhookHeaderProblem(
	name: string,
	withAuthKey: boolean,
): string | null {
	if (!name || name.length > AGENT_WEBHOOK_LIMITS.headerNameLength)
		return `A header name is 1–${AGENT_WEBHOOK_LIMITS.headerNameLength} characters.`;
	if (!HEADER_NAME.test(name))
		return `${name} is not a header name. Use letters, digits, and dashes, such as X-Api-Key.`;
	if (isReservedAgentWebhookHeader(name))
		return `The gateway sets ${name} itself, so a webhook cannot set it.`;
	if (withAuthKey && name.toLowerCase() === "authorization")
		return "The auth key is sent as the Authorization header. Use the auth key or an Authorization header, not both.";
	return null;
}

/** What is wrong with a custom header's value, or null. */
export function agentWebhookHeaderValueProblem(value: string): string | null {
	if (!value || value.length > AGENT_WEBHOOK_LIMITS.headerValueLength)
		return `A header value is 1–${AGENT_WEBHOOK_LIMITS.headerValueLength} characters.`;
	if (!PRINTABLE.test(value))
		return "A header value is printable ASCII on one line.";
	return null;
}

/** What is wrong with an auth key, or null. */
export function agentWebhookAuthKeyProblem(value: string): string | null {
	if (!value || value.length > AGENT_WEBHOOK_LIMITS.authKeyLength)
		return `An auth key is 1–${AGENT_WEBHOOK_LIMITS.authKeyLength} characters.`;
	if (!TOKEN.test(value))
		return "An auth key is printable ASCII without spaces.";
	return null;
}

/**
 * What is wrong with a webhook URL, or null. A webhook URL is an absolute
 * https URL on the default port with a public host name: no IP address, no
 * user name or password, and no fragment. On Node the gateway also checks,
 * before every POST, that the name resolves only to public addresses.
 */
export function agentWebhookUrlProblem(value: string): string | null {
	if (typeof value !== "string" || !value.trim())
		return "Enter the https URL to POST to.";
	if (value.length > AGENT_WEBHOOK_LIMITS.urlLength)
		return `A webhook URL is at most ${AGENT_WEBHOOK_LIMITS.urlLength} characters.`;
	let url: URL;
	try {
		url = new URL(value.trim());
	} catch {
		return "Enter an absolute URL, such as https://hooks.example.com/autonomous.";
	}
	if (url.protocol !== "https:") return "A webhook URL must use https.";
	if (url.username || url.password)
		return "A webhook URL must not contain a user name or password. Use the auth key or a header instead.";
	if (url.port) return "A webhook URL must use the default https port.";
	if (url.hash) return "A webhook URL must not contain a fragment (#).";
	const host = url.hostname.toLowerCase();
	// The URL parser writes every IPv4 form as dotted decimal and keeps IPv6 in brackets.
	if (host.startsWith("[") || /^[0-9.]+$/.test(host))
		return "A webhook URL must use a host name, not an IP address.";
	if (!host.includes(".") || host.endsWith("."))
		return "A webhook URL must use a full host name, such as hooks.example.com.";
	if (
		host === "localhost" ||
		PRIVATE_SUFFIXES.some((suffix) => host.endsWith(suffix))
	)
		return "A webhook URL must use a public host name.";
	return null;
}

export type AgentWebhookStatus = "active" | "paused" | "disabled";
/**
 * Why the gateway stopped a webhook. `failures`: too many deliveries in a row
 * failed. `gone`: the receiver answered 410. `agent-revoked`: the agent was
 * revoked.
 */
export type AgentWebhookDisabledReason = "failures" | "gone" | "agent-revoked";
export type AgentWebhookHeader = { name: string; value: string };

/** A webhook as the dashboard sees it. The secret, auth key, and header values are never returned. */
export type AgentWebhook = {
	agentId: string;
	workspaceId: string;
	url: string;
	events: AgentWebhookEventGroup[];
	/** `paused`: a workspace admin switched it off. `disabled`: the gateway did; see `disabledReason`. */
	status: AgentWebhookStatus;
	disabledReason: AgentWebhookDisabledReason | null;
	/** True when the gateway sends an auth key as `Authorization: Bearer`. */
	hasAuthKey: boolean;
	/** The custom headers sent with each POST, by name. */
	headerNames: string[];
	/** How each POST is signed with the secret. */
	signatureStyle: AgentWebhookSignatureStyle;
	/** The start of the signing secret, to tell which one a receiver holds. */
	secretPrefix: string;
	/** Deliveries in a row whose last attempt failed. A success sets it to 0. */
	consecutiveFailures: number;
	lastDeliveryAt: string | null;
	lastFailureAt: string | null;
	/**
	 * Why the last attempt failed: `http_<status>`, `redirect`, `timeout`,
	 * `network`, or `blocked` (the host resolved to a private address). The
	 * receiver's response body is never read.
	 */
	lastError: string | null;
	/** True when the agent set the URL itself, over MCP. */
	managedByAgent: boolean;
	/** Events waiting to be sent, including those of a delivery waiting to retry. */
	pendingEvents: number;
	/** When the next POST is due, if one is waiting. */
	nextAttemptAt: string | null;
	createdAt: string;
	createdBy: string;
	updatedAt: string;
};
export type AgentWebhookDetails = { webhook: AgentWebhook | null };
/** A new webhook, or a new secret. The secret is shown only here. */
export type AgentWebhookSecret = { webhook: AgentWebhook; secret: string };

export type CreateAgentWebhookRequest = {
	url: string;
	/** Defaults to `DEFAULT_AGENT_WEBHOOK_EVENTS`. */
	events?: AgentWebhookEventGroup[];
	/** Sent as `Authorization: Bearer <authKey>` with each POST. */
	authKey?: string;
	headers?: AgentWebhookHeader[];
	/** Defaults to `standard`. */
	signatureStyle?: AgentWebhookSignatureStyle;
};
/**
 * Changes the fields named and keeps the rest. `authKey: null` and
 * `headers: null` remove them; `headers` replaces the whole list. `enabled`
 * pauses the webhook, or starts it again after it was paused or disabled.
 * `signatureStyle` keeps the secret; the next POST is signed the new way.
 */
export type UpdateAgentWebhookRequest = {
	url?: string;
	events?: AgentWebhookEventGroup[];
	authKey?: string | null;
	headers?: AgentWebhookHeader[] | null;
	enabled?: boolean;
	signatureStyle?: AgentWebhookSignatureStyle;
};
/** The outcome of one test POST, sent at once and never retried. */
export type AgentWebhookTestResult = {
	ok: boolean;
	/** The receiver's HTTP status, when it answered. */
	status: number | null;
	error: string | null;
	durationMs: number;
};

/**
 * Why an event of a delivery was not sent. `grant`: the agent lacks a grant
 * the event needs. `stale`: it stopped being true before the POST, as for a
 * message the agent has read or a card that is no longer its own.
 */
export type AgentWebhookWithheld = "grant" | "stale";
/**
 * How a delivery stands. `retrying`: the last attempt failed and another is
 * due. `failed`: it was given up on. `dropped`: it was called off, for the
 * delivery's `reason`.
 */
export type AgentWebhookDeliveryStatus =
	| "delivered"
	| "retrying"
	| "failed"
	| "dropped";
/**
 * Why a delivery was dropped. `withheld`: none of its events could be sent
 * (see each event's `withheld`). `agent`: the agent was revoked or expired,
 * or its workspace archived. `stopped`: the webhook was paused or stopped
 * before another attempt.
 */
export type AgentWebhookDropReason = "withheld" | "agent" | "stopped";
/** One POST of a delivery. */
export type AgentWebhookAttempt = {
	at: string;
	/** The receiver's HTTP status, when it answered. */
	status: number | null;
	/** As `AgentWebhook.lastError`; null when the receiver accepted the POST. */
	error: string | null;
	durationMs: number;
};
/**
 * One delivery in a webhook's log. It holds what happened and where, as the
 * POST did, and never a secret, the auth key, a header's value, or the URL's
 * path.
 */
export type AgentWebhookDelivery = {
	/** The `webhook-id` header, the same on every attempt. */
	id: string;
	kind: "events" | "test";
	status: AgentWebhookDeliveryStatus;
	reason: AgentWebhookDropReason | null;
	createdAt: string;
	updatedAt: string;
	/** The host it was sent to. */
	host: string;
	signatureStyle: AgentWebhookSignatureStyle;
	events: Array<{
		type: AgentWakeEvent["type"];
		/** What happened, in the words of the payload's `text`. */
		summary: string;
		withheld: AgentWebhookWithheld | null;
	}>;
	/** Events that happened but did not fit in the POST. */
	omitted: number;
	/** The latest attempts, oldest first. */
	attempts: AgentWebhookAttempt[];
	/** `retrying`: when the next attempt is due. */
	nextAttemptAt: string | null;
};
/** A webhook's log, latest delivery first. */
export type AgentWebhookDeliveries = { deliveries: AgentWebhookDelivery[] };

/** Who did something. `system`: the gateway itself. */
export type AgentWakeActor = SynapseActor;

/**
 * Where a note lives, as the agent names it over MCP: `shared` is its
 * workspace's team canon, `global` the canon every workspace inherits, and
 * `agent` the agent's own private space.
 */
export type AgentWakeSpace = "shared" | "global" | "agent";

/**
 * Why an agent is told of a change on the board. `own`: it is on the card, or
 * in the thread. An agent is on a card that is assigned to it, and on one with
 * an open thread it is in when it may read every card. `board`: it follows the
 * whole board.
 */
export type AgentWakeScope = "own" | "board";
/**
 * What was done to a card: the entries its activity gained, its deletion,
 * `files`, when someone put a file on the card or removed one from it, or
 * `loop`, when a loop run about the card started or ended.
 */
export type AgentWakeCardChange =
	| BoardActivity["type"]
	| "deleted"
	| "files"
	| "loop";
/** What was done to a thread. `continued`: a person let agents post again. */
export type AgentWakeThreadChange =
	| "opened"
	| "message"
	| "resolved"
	| "reopened"
	| "continued"
	| "deleted";

/** How much of a budget is used when the agents it limits are told, in percent. */
export const BUDGET_MARKS = [80, 100] as const;
export type BudgetMark = (typeof BUDGET_MARKS)[number];

/** One thing that happened, as a POST lists it. */
export type AgentWakeEvent =
	| {
			type: "loop.assigned";
			at: string;
			loopId: string;
			runId: string;
			stepIndex: number;
	  }
	| {
			/**
			 * `card.assigned`: the card was given to the agent.
			 * `card.answered`: a person answered the question the agent asked.
			 * `card.decided`: a decision asked on the agent's card was made.
			 * `card.returned`: a person sent the agent's card back to To do or
			 * Working, from a review or from Done.
			 */
			type:
				| "card.assigned"
				| "card.answered"
				| "card.decided"
				| "card.returned";
			at: string;
			/** `B-12`, as `board_read` takes it. */
			cardId: string;
			title: string;
			column: BoardColumn;
			/** The card's revision after the change. */
			revision: number;
			by: AgentWakeActor;
			/** `card.decided`: the organization case that was decided. */
			caseId?: string;
	  }
	| {
			/**
			 * The agent's hold on a card ran out before it wrote on the card
			 * again. The card is still its own.
			 */
			type: "card.hold_ended";
			at: string;
			cardId: string;
			title: string;
			column: BoardColumn;
			revision: number;
			/** When the hold ended. */
			heldUntil: string;
	  }
	| {
			/**
			 * Someone else changed a card. It carries no brief and no note: the
			 * agent reads those with `board_read`. An agent asked to act on the
			 * same change by one of the events above is not sent this one too.
			 */
			type: "card.changed";
			at: string;
			scope: AgentWakeScope;
			/**
			 * The agent is only on the card through a thread, and hears of this
			 * because it may read every card.
			 */
			reader?: true;
			cardId: string;
			title: string;
			column: BoardColumn;
			revision: number;
			/** `unassigned`, to the agent that had the card: it no longer does. */
			changes: AgentWakeCardChange[];
			by: AgentWakeActor;
	  }
	| {
			/** Someone else changed a board thread. It carries no message text. */
			type: "thread.changed";
			at: string;
			scope: AgentWakeScope;
			/**
			 * The agent is not in the thread, and hears of this because it is on
			 * the thread's card as a reader (see `card.changed`).
			 */
			reader?: true;
			threadId: string;
			cardId: string | null;
			subject: string;
			change: AgentWakeThreadChange;
			/** The thread's latest message. */
			seq: number;
			by: AgentWakeActor;
	  }
	| {
			/**
			 * Someone mentioned the agent in a board thread. It carries no message
			 * text: the agent reads the thread with `board_thread_read`.
			 */
			type: "thread.mentioned";
			at: string;
			/** `T-7`, as `board_thread_read` takes it. */
			threadId: string;
			/** The card the thread is about, or null for a board thread. */
			cardId: string | null;
			subject: string;
			/** The message that mentioned the agent. */
			seq: number;
			by: AgentWakeActor;
	  }
	| {
			/**
			 * `decision.reassigned`: a case the agent was to review went to
			 * someone else, or to nobody, because its time ran out or it no
			 * longer holds the position.
			 * `decision.waiting`: no reviewer is left for a case the agent
			 * opened, so it waits for a workspace admin.
			 */
			type:
				| "decision.assigned"
				| "decision.outcome"
				| "decision.reassigned"
				| "decision.waiting";
			at: string;
			caseId: string;
			outcomeId: string | null;
	  }
	| {
			type: "proposal.decided";
			at: string;
			proposalId: string;
			action: SynapseProposalAction;
			title: string;
			status: "approved" | "rejected";
			decidedBy: string;
	  }
	| {
			/**
			 * Someone filed a flag about the shared Synapse, which a curator
			 * settles. It carries no text of the flag.
			 */
			type: "flag.filed";
			at: string;
			flagId: string;
			kind: SynapseFlagKind;
			/** The note the flag is about, when it names one. */
			title: string | null;
			by: AgentWakeActor;
	  }
	| {
			/** Someone else settled a flag the agent filed. */
			type: "flag.settled";
			at: string;
			flagId: string;
			kind: SynapseFlagKind;
			title: string | null;
			status: "resolved" | "dismissed";
			by: AgentWakeActor;
	  }
	| {
			/** A commitment is past its due date, and still open or blocked. */
			type: "commitment.overdue";
			at: string;
			space: AgentWakeSpace;
			title: string;
			/** `YYYY-MM-DD`. */
			due: string;
	  }
	| {
			type:
				| "synapse.note_created"
				| "synapse.note_updated"
				| "synapse.note_deleted";
			at: string;
			space: AgentWakeSpace;
			title: string;
			/** The title before, when the note was renamed. */
			previousTitle: string | null;
			by: AgentWakeActor;
	  }
	| {
			/** Many notes at once, reported as one event. */
			type: "synapse.imported";
			at: string;
			space: AgentWakeSpace;
			created: number;
			updated: number;
			by: AgentWakeActor;
	  }
	| {
			type: "agent.updated";
			at: string;
			changes: Array<"name" | "description">;
			/** The name before, when the agent was renamed. */
			previousName: string | null;
			by: AgentWakeActor;
	  }
	| {
			type: "agent.permissions_changed";
			at: string;
			/** Grant ids, such as `models:chat`. */
			added: string[];
			removed: string[];
			by: AgentWakeActor;
	  }
	| {
			type: "agent.token_rolled";
			at: string;
			/** When the token it replaced stops working. */
			previousValidUntil: string;
			by: AgentWakeActor;
	  }
	| {
			/** The agent's token stops soon, and nobody rolled it yet. */
			type: "agent.token_expiring";
			at: string;
			expiresAt: string;
	  }
	| {
			/**
			 * The gateway stopped the agent's webhook. The webhook cannot say so
			 * itself: the inbox and MCP Events do.
			 */
			type: "webhook.stopped";
			at: string;
			reason: Exclude<AgentWebhookDisabledReason, "agent-revoked">;
	  }
	| {
			/** A video the agent started is ready, failed, or was canceled. */
			type: "video.finished";
			at: string;
			/** As `video_status` takes it. */
			jobId: string;
			status: "succeeded" | "failed" | "canceled";
	  }
	| {
			/** A budget that limits the agent is nearly or fully used. */
			type: "budget.reached";
			at: string;
			budgetId: string;
			covers: BudgetCovers["kind"];
			/** The one model it covers, for a budget of one model. */
			model: string | null;
			limitUsd: number;
			period: BudgetPeriod;
			percent: BudgetMark;
			/** When the budget starts again from zero. */
			resetsAt: string;
	  }
	| {
			type: "agent.app_connected";
			at: string;
			/** The app's name, which the app chose itself. */
			app: string;
			approvedBy: string | null;
	  }
	| {
			type: "agent.app_disconnected";
			at: string;
			app: string;
			reason: string;
			/** Who disconnected it; null when the app or the gateway did. */
			by: string | null;
	  }
	| {
			type: "models.changed";
			at: string;
			/** `models`: a model or connection. `routing` and `failover`: those settings. */
			change: "models" | "routing" | "failover";
			by: AgentWakeActor;
	  }
	| {
			type: "web.changed";
			at: string;
			change: "policy" | "proxies";
			by: AgentWakeActor;
	  }
	| {
			/** A workspace admin sent a test from the dashboard. */
			type: "webhook.test";
			at: string;
			requestedBy: string;
	  };

/**
 * The JSON body of a POST, shaped as Standard Webhooks recommends (type,
 * timestamp, data), whatever the signature style. `text` says the same in
 * words, for a receiver such as a Claude Code routine that passes only `text`
 * on to the run.
 */
export type AgentWakePayload = {
	type: "agent.wake";
	timestamp: string;
	data: {
		workspaceId: string;
		agent: { id: string; name: string };
		events: AgentWakeEvent[];
		/** Events that happened but did not fit in this POST. */
		omitted: number;
	};
	text: string;
};
