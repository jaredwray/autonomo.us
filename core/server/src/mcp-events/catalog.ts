import { createHash } from "node:crypto";
import {
	type AgentWakeEvent,
	BUDGET_MARKS,
	BUDGET_PERIODS,
	SYNAPSE_FLAG_KINDS,
} from "@autonomo.us/common";
import { mayHear } from "../agent-webhooks/state.js";
import { type JsonSchema, type PropertySchema, schema } from "../mcp/server.js";
import type { FeedEvent, FeedNote } from "./feed.js";

/** How an event type can reach a client: all three modes of the extension. */
export const DELIVERY_MODES = ["webhook", "push", "poll"] as const;
export type DeliveryMode = (typeof DELIVERY_MODES)[number];

/** An event type as `events/list` describes it. */
export type EventDefinition = {
	name: string;
	description: string;
	delivery: readonly DeliveryMode[];
	inputSchema: JsonSchema;
	payloadSchema: Record<string, unknown>;
};

/** Subscription arguments: flat strings, each an exact-match filter. */
export type EventArguments = Record<string, string>;

/**
 * One event as a client receives it. `data` is the event without its name
 * and time, and holds what a webhook POST lists for the same event: where to
 * look, never a note's body or a message's text.
 */
export type EventOccurrence = {
	eventId: string;
	name: string;
	timestamp: string;
	data: Record<string, unknown>;
};

/** An event that an agent's webhook can report and that MCP Events offers. */
export type CatalogEvent = Exclude<AgentWakeEvent, { type: "webhook.test" }>;

type Json = Record<string, unknown>;
const string = { type: "string" };
const nullableString = { type: ["string", "null"] };
const actor = {
	type: "object",
	description: "Who did it.",
	properties: {
		kind: { type: "string", enum: ["user", "api-token", "agent", "system"] },
		id: string,
		name: string,
	},
	required: ["kind", "id", "name"],
};
const payload = (properties: Json, optional: Json = {}): Json => ({
	type: "object",
	properties: { ...properties, ...optional },
	required: Object.keys(properties),
});
const filter = (
	description: string,
	choices?: readonly string[],
): PropertySchema => ({
	type: "string",
	description,
	minLength: 1,
	maxLength: 200,
	...(choices ? { enum: choices } : {}),
});

const cardPayload = payload({
	cardId: { type: "string", description: "As board_read takes it." },
	title: string,
	column: string,
	revision: { type: "integer" },
	by: actor,
});
const cardFilter = {
	cardId: filter("Only this card, such as B-12."),
};
const scope = {
	type: "string",
	enum: ["own", "board"],
	description:
		"own: this agent is on the card (it is assigned to it, or it is in an open thread on it and reads the whole board), or it is in the thread. board: it reads the whole board.",
};
const reader = {
	reader: {
		type: "boolean",
		description:
			"True when this agent hears of it because it is in an open thread on the card and reads the whole board. The card is not assigned to it.",
	},
};
const scopeFilter = {
	scope: filter(
		"own: only cards this agent is on, and the threads it is in or that are on those cards. board: only the rest of the board, for an agent that reads all of it.",
		["own", "board"],
	),
};
const notePayload = payload({
	space: { type: "string", enum: ["shared", "global", "agent"] },
	title: string,
	previousTitle: nullableString,
	by: actor,
});
const spaceFilter = {
	space: filter(
		"Only notes in this space: shared, global, or agent (its own).",
		["shared", "global", "agent"],
	),
};
const flagKind = { type: "string", enum: SYNAPSE_FLAG_KINDS };
const decisionPayload = payload({ caseId: string, outcomeId: nullableString });
const caseFilter = { caseId: filter("Only this case.") };

/**
 * What each event type is, which arguments narrow it (a key of the payload,
 * matched exactly), and the payload it delivers.
 */
const TYPES: Record<
	CatalogEvent["type"],
	{
		description: string;
		filters?: Record<string, PropertySchema>;
		payload: Json;
	}
> = {
	"loop.assigned": {
		description:
			"A loop step is ready for this agent to perform or verify. Read it with loops_assignments.",
		filters: { loopId: filter("Only this loop.") },
		payload: payload({
			loopId: string,
			runId: string,
			stepIndex: { type: "integer" },
		}),
	},
	"card.assigned": {
		description:
			"A board card was given to this agent. Read it with board_read.",
		filters: cardFilter,
		payload: cardPayload,
	},
	"card.answered": {
		description: "A person answered the question this agent asked on a card.",
		filters: cardFilter,
		payload: cardPayload,
	},
	"card.decided": {
		description: "A decision asked on this agent's card was made.",
		filters: cardFilter,
		payload: {
			...cardPayload,
			properties: {
				...(cardPayload.properties as Json),
				// Not required: a decision made without an organization case has none.
				caseId: {
					type: "string",
					description: "The organization case that was decided, when known.",
				},
			},
		},
	},
	"card.returned": {
		description: "A person sent this agent's card back for more work.",
		filters: cardFilter,
		payload: cardPayload,
	},
	"card.hold_ended": {
		description:
			"This agent's hold on a card ran out before it wrote on the card again. The card is still its own.",
		filters: cardFilter,
		payload: payload({
			cardId: { type: "string", description: "As board_read takes it." },
			title: string,
			column: string,
			revision: { type: "integer" },
			heldUntil: { type: "string", format: "date-time" },
		}),
	},
	"card.changed": {
		description:
			"Someone else changed a card this agent is on or, for an agent that reads the whole board, any card. A card is one it is on when it is assigned to it, or when it is in an open thread on it and reads the whole board. It carries no note or brief: read the card with board_read.",
		filters: { ...cardFilter, ...scopeFilter },
		payload: payload(
			{
				scope,
				cardId: { type: "string", description: "As board_read takes it." },
				title: string,
				column: string,
				revision: { type: "integer" },
				changes: {
					type: "array",
					items: string,
					description:
						"What was done: the entries the card's activity gained, files, loop (a loop run about the card started or ended), or deleted.",
				},
				by: actor,
			},
			reader,
		),
	},
	"thread.mentioned": {
		description:
			"Someone mentioned this agent in a board thread. It carries no message text: read the thread with board_thread_read.",
		filters: { threadId: filter("Only this thread, such as T-7.") },
		payload: payload({
			threadId: string,
			cardId: nullableString,
			subject: string,
			seq: { type: "integer" },
			by: actor,
		}),
	},
	"thread.changed": {
		description:
			"Someone else wrote in, resolved, reopened, or deleted a thread this agent is in or that is on a card it is on or, for an agent that reads the whole board, any thread. It carries no message text: read the thread with board_thread_read.",
		filters: {
			threadId: filter("Only this thread, such as T-7."),
			cardId: filter("Only threads on this card, such as B-12."),
			...scopeFilter,
		},
		payload: payload(
			{
				scope,
				threadId: string,
				cardId: nullableString,
				subject: string,
				change: {
					type: "string",
					enum: [
						"opened",
						"message",
						"resolved",
						"reopened",
						"continued",
						"deleted",
					],
				},
				seq: { type: "integer" },
				by: actor,
			},
			reader,
		),
	},
	"decision.assigned": {
		description: "A case needs this agent's review. Retrieve the case.",
		filters: caseFilter,
		payload: decisionPayload,
	},
	"decision.outcome": {
		description: "This agent's blocked work received an outcome.",
		filters: caseFilter,
		payload: decisionPayload,
	},
	"decision.reassigned": {
		description:
			"A case this agent was to review was taken from it, because its time ran out or it no longer holds the position.",
		filters: caseFilter,
		payload: decisionPayload,
	},
	"decision.waiting": {
		description:
			"No reviewer is left for a case this agent opened. It waits for a workspace admin.",
		filters: caseFilter,
		payload: decisionPayload,
	},
	"proposal.decided": {
		description:
			"A workspace admin approved or rejected one of this agent's Synapse proposals.",
		payload: payload({
			proposalId: string,
			action: {
				type: "string",
				enum: ["create", "update", "append", "delete"],
			},
			title: string,
			status: { type: "string", enum: ["approved", "rejected"] },
			decidedBy: string,
		}),
	},
	"flag.filed": {
		description:
			"Someone else filed a flag about the shared Synapse, for this agent to curate. It carries no text of the flag: read it with synapse_flags.",
		filters: { kind: filter("Only flags of this kind.", SYNAPSE_FLAG_KINDS) },
		payload: payload({
			flagId: string,
			kind: flagKind,
			title: nullableString,
			by: actor,
		}),
	},
	"flag.settled": {
		description: "Someone else settled a flag this agent filed.",
		payload: payload({
			flagId: string,
			kind: flagKind,
			title: nullableString,
			status: { type: "string", enum: ["resolved", "dismissed"] },
			by: actor,
		}),
	},
	"commitment.overdue": {
		description:
			"A commitment in this agent's own Synapse space, or one that names it as an owner, passed its due date and is still open or blocked.",
		filters: spaceFilter,
		payload: payload({
			space: { type: "string", enum: ["shared", "global", "agent"] },
			title: string,
			due: { type: "string", format: "date" },
		}),
	},
	"synapse.note_created": {
		description:
			"Someone else created a note in a Synapse space this agent reads.",
		filters: spaceFilter,
		payload: notePayload,
	},
	"synapse.note_updated": {
		description:
			"Someone else changed a note in a Synapse space this agent reads.",
		filters: spaceFilter,
		payload: notePayload,
	},
	"synapse.note_deleted": {
		description:
			"Someone else deleted a note in a Synapse space this agent reads.",
		filters: spaceFilter,
		payload: notePayload,
	},
	"synapse.imported": {
		description:
			"Notes were imported into a Synapse space this agent reads, reported as one event.",
		filters: spaceFilter,
		payload: payload({
			space: { type: "string", enum: ["shared", "global", "agent"] },
			created: { type: "integer" },
			updated: { type: "integer" },
			by: actor,
		}),
	},
	"agent.updated": {
		description:
			"A workspace admin renamed this agent or changed its description.",
		payload: payload({
			changes: {
				type: "array",
				items: { type: "string", enum: ["name", "description"] },
			},
			previousName: nullableString,
			by: actor,
		}),
	},
	"agent.permissions_changed": {
		description: "A workspace admin changed this agent's grants.",
		payload: payload({
			added: { type: "array", items: string },
			removed: { type: "array", items: string },
			by: actor,
		}),
	},
	"agent.token_rolled": {
		description:
			"This agent's token was rolled: whatever holds the old one must change it.",
		payload: payload({
			previousValidUntil: { type: "string", format: "date-time" },
			by: actor,
		}),
	},
	"agent.token_expiring": {
		description:
			"This agent's token stops soon, and nobody rolled it yet. A workspace admin rolls it.",
		payload: payload({ expiresAt: { type: "string", format: "date-time" } }),
	},
	"webhook.stopped": {
		description:
			"The gateway stopped this agent's webhook: too many POSTs in a row failed, or the receiver answered 410 Gone. The webhook itself cannot report this.",
		payload: payload({
			reason: { type: "string", enum: ["failures", "gone"] },
		}),
	},
	"video.finished": {
		description:
			"A video this agent started is ready, failed, or was canceled by someone else. Get its link with video_status.",
		filters: { jobId: filter("Only this job.") },
		payload: payload({
			jobId: string,
			status: { type: "string", enum: ["succeeded", "failed", "canceled"] },
		}),
	},
	"budget.reached": {
		description:
			"A budget that limits this agent is nearly or fully used. Calls that a used-up budget covers are refused until it starts again.",
		payload: payload({
			budgetId: string,
			covers: {
				type: "string",
				enum: ["all", "llm", "video", "llm-model", "video-model"],
			},
			model: nullableString,
			limitUsd: { type: "number" },
			period: { type: "string", enum: BUDGET_PERIODS },
			percent: { type: "integer", enum: BUDGET_MARKS },
			resetsAt: { type: "string", format: "date-time" },
		}),
	},
	"agent.app_connected": {
		description: "An app signed in to this agent with OAuth.",
		payload: payload({ app: string, approvedBy: nullableString }),
	},
	"agent.app_disconnected": {
		description: "An app was disconnected from this agent.",
		payload: payload({ app: string, reason: string, by: nullableString }),
	},
	"models.changed": {
		description: "The workspace's models, routing, or failover changed.",
		payload: payload({
			change: { type: "string", enum: ["models", "routing", "failover"] },
			by: actor,
		}),
	},
	"web.changed": {
		description: "The workspace's web policy or proxies changed.",
		payload: payload({
			change: { type: "string", enum: ["policy", "proxies"] },
			by: actor,
		}),
	},
};

/**
 * The event that covers all that concerns the agent, so one subscription is
 * enough: whatever went to it by name, once, with the type in `data`. It is no
 * type of its own: nothing is recorded under this name.
 */
export const NOTIFIED = "agent.notified";
const names = Object.keys(TYPES) as CatalogEvent["type"][];

/** Every event type, in the order `events/list` returns them. */
export const EVENT_DEFINITIONS: readonly EventDefinition[] = [
	...names.map((name) => ({
		name,
		description: TYPES[name].description,
		delivery: DELIVERY_MODES,
		inputSchema: schema(TYPES[name].filters ?? {}),
		payloadSchema: TYPES[name].payload,
	})),
	{
		name: NOTIFIED,
		description:
			"Something happened that concerns this agent: a change to a card it is on or a thread it is in, a decision, a proposal, its videos, budgets, or commitments, or its own settings. Subscribe to this one event to hear of all of them, each once. data.type names the event, and the rest of data is that event's payload.",
		delivery: DELIVERY_MODES,
		inputSchema: schema({
			type: filter("Only events of this type.", names),
			cardId: filter("Only this card and the threads on it, such as B-12."),
			threadId: filter("Only this thread, such as T-7."),
		}),
		payloadSchema: {
			type: "object",
			properties: {
				type: { type: "string", enum: names, description: "What happened." },
			},
			required: ["type"],
			additionalProperties: true,
		},
	},
];

export function eventDefinition(name: unknown): EventDefinition | undefined {
	return EVENT_DEFINITIONS.find((definition) => definition.name === name);
}

export function isCatalogEvent(event: AgentWakeEvent): event is CatalogEvent {
	return Object.hasOwn(TYPES, event.type);
}

/**
 * A stand-in event of this type that passes the given filters, to ask
 * `mayHear` about a type before any event exists. Only a note's space and a
 * board change's scope change which grants apply.
 */
function sample(name: string, space: string, scope: string): AgentWakeEvent {
	return { type: name, space, scope } as unknown as AgentWakeEvent;
}

/**
 * Whether an agent holding `permissions` could ever be sent this event type
 * with these filters. A note event is offered while either kind of space is
 * readable, and a board change while either scope is; each event is checked
 * again when it is delivered.
 */
export function mayHearType(
	name: string,
	args: EventArguments,
	permissions: readonly string[],
): boolean {
	const spaces = args.space ? [args.space] : ["shared", "agent"];
	const scopes = args.scope ? [args.scope] : ["own", "board"];
	return spaces.some((space) =>
		scopes.some((scope) => mayHear(sample(name, space, scope), permissions)),
	);
}

/**
 * Whether an event is one this subscription asked for. `seen`: the ids the
 * feed knows, so that `agent.notified` leaves out an event when one that says
 * the same and more is there.
 */
export function matches(
	name: string,
	args: EventArguments,
	{ event, addressed, unless }: Pick<FeedEvent, "event"> & FeedNote,
	seen: readonly string[] = [],
): boolean {
	if (name === NOTIFIED) {
		if (!addressed || (unless && seen.includes(unless))) return false;
	} else if (event.type !== name) return false;
	const fields = event as unknown as Record<string, unknown>;
	return Object.entries(args).every(([key, value]) => fields[key] === value);
}

/**
 * An id for one thing that happened to one agent, from the key that
 * recognizes it when it is reported twice.
 */
export function eventId(agentId: string, key: string): string {
	return `evt_${createHash("sha256")
		.update(JSON.stringify([agentId, key]))
		.digest("hex")
		.slice(0, 40)}`;
}

export function occurrence(id: string, event: AgentWakeEvent): EventOccurrence {
	const { type, at, ...data } = event;
	return { eventId: id, name: type, timestamp: at, data };
}

/** An event as a subscription to `name` is sent it. */
export function occurrenceAs(
	name: string,
	id: string,
	event: AgentWakeEvent,
): EventOccurrence {
	const own = occurrence(id, event);
	return name === NOTIFIED
		? { ...own, name, data: { type: own.name, ...own.data } }
		: own;
}

/** The event an occurrence was made from. */
export function wakeEvent({
	name,
	timestamp,
	data,
}: EventOccurrence): AgentWakeEvent {
	return {
		...data,
		type: name === NOTIFIED ? data.type : name,
		at: timestamp,
	} as unknown as AgentWakeEvent;
}
