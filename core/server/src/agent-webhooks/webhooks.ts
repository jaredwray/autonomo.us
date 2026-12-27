import { randomUUID } from "node:crypto";
import {
	AGENT_WEBHOOK_EVENTS,
	AGENT_WEBHOOK_EVENTS_VERSION,
	AGENT_WEBHOOK_LIMITS,
	AGENT_WEBHOOK_SIGNATURE_STYLES,
	type AgentWakeEvent,
	type AgentWebhook,
	type AgentWebhookAttempt,
	type AgentWebhookDelivery,
	type AgentWebhookEventGroup,
	type AgentWebhookHeader,
	type AgentWebhookSecret,
	type AgentWebhookSignatureStyle,
	type AgentWebhookTestResult,
	type AgentWebhookWithheld,
	agentWakeEventGroup,
	agentWebhookAuthKeyProblem,
	agentWebhookHeaderProblem,
	agentWebhookHeaderValueProblem,
	agentWebhookSignatureStyle,
	agentWebhookUrlProblem,
	type CreateAgentWebhookRequest,
	currentAgentWebhookGroups,
	DEFAULT_AGENT_WEBHOOK_EVENTS,
	DEFAULT_AGENT_WEBHOOK_SIGNATURE_STYLE,
	isAgentWebhookSignatureStyle,
	orderedAgentWebhookGroups,
	type SynapseProposal,
	type UpdateAgentWebhookRequest,
} from "@autonomo.us/common";
import type { Resolver } from "../web/url-guard.js";
import {
	newSecret,
	type PostResult,
	post,
	type WebhookTransport,
	wakeBody,
} from "./delivery.js";
import {
	type AgentWebhookLog,
	type DeliveryRecord,
	loggedEvent,
	MemoryAgentWebhookLog,
} from "./delivery-log.js";
import { AgentWebhookError } from "./errors.js";
import {
	type AgentWebhookRepository,
	mutateWebhook,
	type StoredAgentWebhook,
	type StoredDelivery,
	type StoredReceipt,
} from "./repository.js";
import {
	type Claim,
	claimed,
	DEFAULT_TIMING,
	enqueued,
	finished,
	mayHear,
	newDeliveryId,
	type Outcome,
	publicWebhook,
	switched,
	type WebhookTiming,
	wants,
} from "./state.js";

/** What the gateway knows about an agent when it is about to wake it. */
export type WebhookAgent = {
	name: string;
	/** Null for an agent from before workspaces: it belongs to the default workspace. */
	workspaceId: string | null;
	status: "active" | "expired" | "revoked";
	/** The agent's grants, which decide what it may hear about. */
	permissions: readonly string[];
};

/**
 * An event for one agent, with the key that recognizes it when the same
 * thing is reported twice. `unless`: the key of a notice that says the same
 * and more. A webhook that queued that one is not sent this one too, and an
 * inbox that holds it does not keep this one; an MCP client that subscribes
 * to each event type apart is offered both. `addressed`: it went to the agent
 * by name, not to every agent that follows such events.
 */
export type AgentNotice = {
	event: AgentWakeEvent;
	key: string;
	unless?: string;
	addressed?: true;
};
/** The event to queue for an agent, or null to leave that agent alone. */
export type AgentNoticeFor = (
	agentId: string,
) => AgentNotice | null | Promise<AgentNotice | null>;

/**
 * Where else an agent's events go: its MCP clients, which listen whether or
 * not the agent has a webhook. Every event a webhook could report is offered
 * here too.
 */
export type AgentEventFeed = {
	publish(
		workspaceId: string,
		agentId: string,
		notice: AgentNotice,
	): Promise<void>;
	/** Agents with a client that listens: of one workspace, or of every workspace. */
	listeners(workspaceId: string | null): Promise<string[]>;
};

/** Where what is sent to an agent by name is kept until the agent reads it. */
export type AgentNoticeInbox = {
	record(
		workspaceId: string,
		agentId: string,
		notice: AgentNotice,
	): Promise<void>;
};

export type AgentWebhooksOptions = {
	/** MCP Events, where the deployment offers them. */
	feed?: AgentEventFeed;
	inbox?: AgentNoticeInbox;
	mayDeliverLoopAssignment?(
		workspaceId: string,
		agentId: string,
		event: Extract<AgentWakeEvent, { type: "loop.assigned" }>,
	): Promise<boolean>;
	/** Whether a notice about a card still holds when its POST is made up. */
	mayDeliverCard?(
		workspaceId: string,
		agentId: string,
		event: Extract<
			AgentWakeEvent,
			{
				type:
					| "card.assigned"
					| "card.answered"
					| "card.decided"
					| "card.returned"
					| "card.hold_ended"
					| "card.changed";
			}
		>,
	): Promise<boolean>;
	mayDeliverDecision?(
		workspaceId: string,
		agentId: string,
		event: Extract<
			AgentWakeEvent,
			{
				type:
					| "decision.assigned"
					| "decision.outcome"
					| "decision.reassigned"
					| "decision.waiting";
			}
		>,
	): Promise<boolean>;
	/** Whether a notice about a board thread still holds, such as a message still unread. */
	mayDeliverThread?(
		workspaceId: string,
		agentId: string,
		event: Extract<
			AgentWakeEvent,
			{ type: "thread.mentioned" | "thread.changed" }
		>,
	): Promise<boolean>;
	/** Whether any other event still holds. Without it, each one does. */
	mayDeliver?(
		workspaceId: string,
		agentId: string,
		event: AgentWakeEvent,
	): Promise<boolean>;
	repository: AgentWebhookRepository;
	/** Where deliveries are logged; in memory when left out. */
	deliveryLog?: AgentWebhookLog;
	/** An agent by id, or null when it is unknown or revoked. */
	agents: { find(agentId: string): Promise<WebhookAgent | null> };
	workspaces: {
		get(id: string): Promise<{ archivedAt: string | null } | null>;
		defaultWorkspaceId(): Promise<string>;
	};
	transport: WebhookTransport;
	/** Checks a host against private addresses before a pinned POST. */
	resolver?: Resolver;
	timing?: Partial<WebhookTiming>;
	timeoutMs?: number;
	/**
	 * A POST due within this long is sent by a timer in this process; a later
	 * one waits for a sweep. The Worker keeps it short, since a request's
	 * background work has about 30 seconds.
	 */
	maxTimerMs?: number;
	/** Least time between the sweeps `catchUp` starts. */
	catchUpIntervalMs?: number;
	now?: () => number;
	log?: (message: string, details: Record<string, unknown>) => void;
};

const SWEEP_BATCH = 50;

/** One webhook per agent, so a repeated name is a mistake worth saying. */
function checkedEvents(
	events: readonly AgentWebhookEventGroup[] | undefined,
): AgentWebhookEventGroup[] {
	const list = events ?? DEFAULT_AGENT_WEBHOOK_EVENTS;
	if (!list.length)
		throw new AgentWebhookError(
			"Choose at least one event that wakes the agent.",
		);
	for (const event of list)
		if (!Object.hasOwn(AGENT_WEBHOOK_EVENTS, event))
			throw new AgentWebhookError(`${event} is not a webhook event.`);
	return orderedAgentWebhookGroups(list);
}
function checkedStyle(style: unknown): AgentWebhookSignatureStyle {
	if (!isAgentWebhookSignatureStyle(style))
		throw new AgentWebhookError(
			`${String(style)} is not a signature style. Choose ${Object.keys(AGENT_WEBHOOK_SIGNATURE_STYLES).join(", ")}.`,
		);
	return style;
}
function checkedUrl(url: string): string {
	const problem = agentWebhookUrlProblem(url);
	if (problem) throw new AgentWebhookError(problem);
	return url.trim();
}
function checkedAuthKey(authKey: string): string {
	const problem = agentWebhookAuthKeyProblem(authKey);
	if (problem) throw new AgentWebhookError(problem);
	return authKey;
}
function checkedHeaders(
	headers: readonly AgentWebhookHeader[],
	withAuthKey: boolean,
): AgentWebhookHeader[] {
	if (headers.length > AGENT_WEBHOOK_LIMITS.headers)
		throw new AgentWebhookError(
			`A webhook sends at most ${AGENT_WEBHOOK_LIMITS.headers} custom headers.`,
		);
	const seen = new Set<string>();
	return headers.map(({ name, value }) => {
		const trimmed = { name: name.trim(), value: value.trim() };
		const problem =
			agentWebhookHeaderProblem(trimmed.name, withAuthKey) ??
			agentWebhookHeaderValueProblem(trimmed.value);
		if (problem) throw new AgentWebhookError(problem);
		const key = trimmed.name.toLowerCase();
		if (seen.has(key))
			throw new AgentWebhookError(`The header ${trimmed.name} is set twice.`);
		seen.add(key);
		return trimmed;
	});
}
const notFound = () => new AgentWebhookError("This agent has no webhook.", 404);

/** Why a POST was not accepted, as the log and a test name it; null when it was. */
function resultError(result: PostResult): string | null {
	switch (result.kind) {
		case "ok":
			return null;
		case "failed":
			return result.error;
		case "cancelled":
			return "cancelled";
		default:
			return `http_${result.status}`;
	}
}

/** The settings of a webhook that the log shows for a delivery. */
type LogTarget = Pick<StoredAgentWebhook, "url" | "signatureStyle">;
/** What became of one attempt, and what the log needs to say about it. */
type Attempted = {
	outcome: Outcome;
	/** Why an event of the delivery was left out of the POST. */
	withheld: Map<AgentWakeEvent, AgentWebhookWithheld>;
	/** The POST, when one went out. */
	post: AgentWebhookAttempt | null;
	/** Where it went, and how it was signed: the settings can change meanwhile. */
	target: LogTarget;
};

/**
 * Agent webhooks: the settings workspace admins keep for each agent, the
 * events that wake an agent, and the signed POSTs that tell it. Events join
 * the agent's queue; a POST goes out one gap after the first of them, with
 * every event since. A failed POST is tried again with backoff, and a
 * receiver that keeps failing is switched off.
 */
export class AgentWebhooks {
	private readonly now: () => number;
	private readonly timing: WebhookTiming;
	private readonly timeoutMs: number;
	private readonly maxTimerMs: number;
	private readonly catchUpIntervalMs: number;
	private readonly working = new Set<Promise<void>>();
	private readonly timers = new Map<
		string,
		{ at: number; timer: ReturnType<typeof setTimeout>; done: () => void }
	>();
	/** POSTs in flight, so `close` can stop them. */
	private readonly sending = new Set<AbortController>();
	private closing = false;
	private lastCatchUp = Number.NEGATIVE_INFINITY;
	private readonly deliveryLog: AgentWebhookLog;
	constructor(private readonly options: AgentWebhooksOptions) {
		this.deliveryLog = options.deliveryLog ?? new MemoryAgentWebhookLog();
		this.now = options.now ?? Date.now;
		this.timing = { ...DEFAULT_TIMING, ...options.timing };
		this.timeoutMs =
			options.timeoutMs ?? AGENT_WEBHOOK_LIMITS.timeoutSeconds * 1000;
		this.maxTimerMs = options.maxTimerMs ?? 60_000;
		this.catchUpIntervalMs = options.catchUpIntervalMs ?? 15_000;
	}
	private at() {
		return new Date(this.now()).toISOString();
	}

	// Settings, for workspace admins.

	async get(
		workspaceId: string,
		agentId: string,
	): Promise<AgentWebhook | null> {
		const stored = await this.options.repository.get(workspaceId, agentId);
		return stored ? publicWebhook(stored) : null;
	}

	/** A new webhook without its receiver: active, with nothing to send. */
	private fresh(
		workspaceId: string,
		agentId: string,
		createdBy: string,
	): Omit<StoredAgentWebhook, "url" | "secret" | "events"> {
		const at = this.at();
		return {
			agentId,
			workspaceId,
			signatureStyle: DEFAULT_AGENT_WEBHOOK_SIGNATURE_STYLE,
			authKey: null,
			headers: [],
			eventsVersion: AGENT_WEBHOOK_EVENTS_VERSION,
			status: "active",
			disabledReason: null,
			consecutiveFailures: 0,
			lastDeliveryAt: null,
			lastFailureAt: null,
			lastError: null,
			createdAt: at,
			createdBy,
			updatedAt: at,
			queue: [],
			omitted: 0,
			delivery: null,
			dueAt: null,
			leaseId: null,
			leaseUntil: null,
			recentKeys: [],
			channelSeqs: {},
			version: 1,
		};
	}

	async create(
		workspaceId: string,
		agentId: string,
		input: CreateAgentWebhookRequest,
		createdBy: string,
	): Promise<AgentWebhookSecret> {
		const authKey =
			input.authKey === undefined ? null : checkedAuthKey(input.authKey);
		const webhook: StoredAgentWebhook = {
			...this.fresh(workspaceId, agentId, createdBy),
			url: checkedUrl(input.url),
			secret: newSecret(),
			signatureStyle:
				input.signatureStyle === undefined
					? DEFAULT_AGENT_WEBHOOK_SIGNATURE_STYLE
					: checkedStyle(input.signatureStyle),
			authKey,
			headers: checkedHeaders(input.headers ?? [], authKey !== null),
			events: checkedEvents(input.events),
		};
		if (!(await this.options.repository.insert(webhook)))
			throw new AgentWebhookError(
				"This agent already has a webhook. Change it or delete it first.",
				409,
			);
		return { webhook: publicWebhook(webhook), secret: webhook.secret };
	}

	async update(
		workspaceId: string,
		agentId: string,
		input: UpdateAgentWebhookRequest,
	): Promise<AgentWebhook> {
		const url = input.url === undefined ? undefined : checkedUrl(input.url);
		const events =
			input.events === undefined ? undefined : checkedEvents(input.events);
		const authKey =
			input.authKey === undefined || input.authKey === null
				? input.authKey
				: checkedAuthKey(input.authKey);
		const signatureStyle =
			input.signatureStyle === undefined
				? undefined
				: checkedStyle(input.signatureStyle);
		const updated = await mutateWebhook(
			this.options.repository,
			workspaceId,
			agentId,
			(current) => {
				// A person who gives a credential names the receiver that gets it.
				// The agent can have moved the webhook after the person read it.
				if (
					current.managedByAgent &&
					url === undefined &&
					(typeof authKey === "string" || input.headers?.length)
				)
					throw new AgentWebhookError(
						"The agent set the URL of this webhook. Read the webhook again, then give its URL with the auth key or the headers.",
						409,
					);
				const nextKey = authKey === undefined ? current.authKey : authKey;
				let next: StoredAgentWebhook = {
					...current,
					url: url ?? current.url,
					// Whoever chose the URL last answers for it.
					...(url === undefined ? {} : { managedByAgent: false }),
					events:
						events ??
						currentAgentWebhookGroups(current.events, current.eventsVersion),
					eventsVersion: AGENT_WEBHOOK_EVENTS_VERSION,
					authKey: nextKey,
					// Saved headers are checked again only when they can have
					// become invalid, so one a newer rule reserves (the gateway's
					// own headers overwrite it) never blocks a pause.
					headers:
						input.headers === undefined && authKey === undefined
							? current.headers
							: checkedHeaders(
									input.headers === undefined
										? current.headers
										: (input.headers ?? []),
									nextKey !== null,
								),
					updatedAt: this.at(),
				};
				if (signatureStyle !== undefined) next.signatureStyle = signatureStyle;
				if (input.enabled !== undefined) next = switched(next, input.enabled);
				return next;
			},
		);
		if (!updated) throw notFound();
		return publicWebhook(updated);
	}

	/**
	 * What the agent itself may change: where its events go, which groups it
	 * hears, and whether the webhook runs. `verify` proves that a new URL
	 * agrees to be sent them before anything is stored. A new URL gets a new
	 * secret, which is returned, and none of the credentials a person gave the
	 * webhook for the receiver it had.
	 */
	async setByAgent(
		workspaceId: string,
		agent: { id: string; name: string },
		input: Pick<UpdateAgentWebhookRequest, "url" | "events" | "enabled">,
		verify: (url: string, secret: string) => Promise<void>,
	): Promise<{ webhook: AgentWebhook; secret?: string }> {
		const { repository } = this.options;
		const url = input.url === undefined ? undefined : checkedUrl(input.url);
		const events =
			input.events === undefined ? undefined : checkedEvents(input.events);
		const current = await repository.get(workspaceId, agent.id);
		if (!current && url === undefined)
			throw new AgentWebhookError(
				"You have no webhook. Give the https URL of your receiver.",
			);
		if (current && (url === undefined || url === current.url))
			return {
				webhook: await this.update(workspaceId, agent.id, {
					events,
					enabled: input.enabled,
				}),
			};
		const target = url as string;
		const secret = newSecret();
		await verify(target, secret);
		if (!current) {
			const webhook: StoredAgentWebhook = {
				...this.fresh(workspaceId, agent.id, `${agent.name} (agent)`),
				url: target,
				secret,
				events: events ?? checkedEvents(undefined),
				managedByAgent: true,
			};
			const made = switched(webhook, input.enabled ?? true);
			if (!(await repository.insert(made)))
				throw new AgentWebhookError(
					"Someone else added a webhook for you. Call notifications_status, then try again.",
					409,
				);
			return { webhook: publicWebhook(made), secret };
		}
		const updated = await mutateWebhook(
			repository,
			workspaceId,
			agent.id,
			(stored) =>
				switched(
					{
						...stored,
						url: target,
						secret,
						signatureStyle: DEFAULT_AGENT_WEBHOOK_SIGNATURE_STYLE,
						authKey: null,
						headers: [],
						events:
							events ??
							currentAgentWebhookGroups(stored.events, stored.eventsVersion),
						eventsVersion: AGENT_WEBHOOK_EVENTS_VERSION,
						managedByAgent: true,
						consecutiveFailures: 0,
						updatedAt: this.at(),
					},
					input.enabled ?? true,
				),
		);
		if (!updated) throw notFound();
		return { webhook: publicWebhook(updated), secret };
	}

	/** A new signing secret. The old one stops at once. */
	async rotateSecret(
		workspaceId: string,
		agentId: string,
	): Promise<AgentWebhookSecret> {
		const secret = newSecret();
		const updated = await mutateWebhook(
			this.options.repository,
			workspaceId,
			agentId,
			(current) => ({ ...current, secret, updatedAt: this.at() }),
		);
		if (!updated) throw notFound();
		return { webhook: publicWebhook(updated), secret };
	}

	/** Deletes the webhook, and its log with it. */
	async remove(workspaceId: string, agentId: string): Promise<boolean> {
		const removed = await this.options.repository.delete(workspaceId, agentId);
		await this.logging(() => this.deliveryLog.clear(workspaceId, agentId));
		return removed;
	}

	/** The webhook's latest deliveries, tests included, latest first. */
	async deliveries(
		workspaceId: string,
		agentId: string,
		limit: number,
	): Promise<AgentWebhookDelivery[]> {
		const [webhook, rows] = await Promise.all([
			this.options.repository.get(workspaceId, agentId),
			this.deliveryLog.list(workspaceId, agentId, limit),
		]);
		if (!webhook) return [];
		return rows.map(({ workspaceId: _w, agentId: _a, ...row }) =>
			// A pause, or a stop, drops the delivery that waited for its retry.
			row.status === "retrying" && webhook.delivery?.id !== row.id
				? { ...row, status: "dropped", reason: "stopped", nextAttemptAt: null }
				: row,
		);
	}

	/** The log never fails what it reports. */
	private async logging(work: () => Promise<void>): Promise<void> {
		try {
			await work();
		} catch (error) {
			this.options.log?.("An agent webhook delivery could not be logged.", {
				error,
			});
		}
	}

	private record(
		webhook: StoredAgentWebhook,
		delivery: Pick<StoredDelivery, "id" | "createdAt" | "omitted">,
		row: Pick<DeliveryRecord, "status" | "events"> &
			Partial<Pick<DeliveryRecord, "kind" | "reason" | "nextAttemptAt">>,
		attempt: AgentWebhookAttempt | null,
		target: LogTarget = webhook,
	): Promise<void> {
		return this.logging(() =>
			this.deliveryLog.record(
				{
					id: delivery.id,
					workspaceId: webhook.workspaceId,
					agentId: webhook.agentId,
					kind: "events",
					reason: null,
					nextAttemptAt: null,
					createdAt: delivery.createdAt,
					updatedAt: this.at(),
					// The path can carry a secret, so only the host is kept.
					host: new URL(target.url).host,
					signatureStyle: agentWebhookSignatureStyle(target.signatureStyle),
					omitted: delivery.omitted,
					...row,
				},
				attempt,
			),
		);
	}

	/**
	 * Sends one test POST now, whatever the webhook's status, and reports
	 * how the receiver answered. It is logged, not retried, and does not
	 * change the webhook.
	 */
	async test(
		workspaceId: string,
		agentId: string,
		requestedBy: string,
	): Promise<AgentWebhookTestResult> {
		const stored = await this.options.repository.get(workspaceId, agentId);
		if (!stored) throw notFound();
		const agent = await this.options.agents.find(agentId);
		const at = this.at();
		const delivery = {
			id: newDeliveryId(),
			createdAt: at,
			events: [{ type: "webhook.test" as const, at, requestedBy }],
			omitted: 0,
		};
		const started = this.now();
		const sentAt = this.at();
		const result = await this.send(
			stored,
			{ id: agentId, name: agent?.name ?? "this agent" },
			delivery,
		);
		const attempt = {
			status: result.status,
			error: resultError(result),
			durationMs: Math.max(0, this.now() - started),
		};
		await this.record(
			stored,
			delivery,
			{
				kind: "test",
				status: result.kind === "ok" ? "delivered" : "failed",
				events: delivery.events.map((event) => loggedEvent(event)),
			},
			{ at: sentAt, ...attempt },
		);
		return { ok: result.kind === "ok", ...attempt };
	}

	// Events: what wakes which agent.

	/** Source outboxes retry targeted wakeups if the webhook queue is unavailable. */
	private async targetedNotice(
		workspaceId: string,
		agentId: string,
		notice: AgentNotice,
	) {
		// Each way of telling the agent is tried whatever becomes of the others;
		// a failure of any is still the source's to retry.
		const results = await Promise.allSettled([
			(async () => {
				const [webhook] = await this.options.repository.active(workspaceId, [
					agentId,
				]);
				if (webhook && wants(webhook, agentWakeEventGroup(notice.event)))
					await this.enqueue(webhook, notice);
			})(),
			this.options.feed?.publish(workspaceId, agentId, {
				...notice,
				addressed: true,
			}),
			this.options.inbox?.record(workspaceId, agentId, notice),
		]);
		for (const result of results)
			if (result.status === "rejected") throw result.reason;
	}

	/**
	 * Offers an event to the MCP clients of these agents, or of every agent
	 * when none are named, where a client listens. One agent's trouble never
	 * keeps the event from the others, or from a webhook.
	 */
	private async feedFor(
		workspaceId: string | null,
		agentIds: readonly string[] | null,
		notice: AgentNoticeFor,
	): Promise<void> {
		const { feed } = this.options;
		if (!feed) return;
		let listening: string[];
		try {
			listening = await feed.listeners(workspaceId);
		} catch (error) {
			this.options.log?.("Agent events could not be recorded.", { error });
			return;
		}
		await Promise.all(
			listening
				.filter((agentId) => !agentIds || agentIds.includes(agentId))
				.map(async (agentId) => {
					try {
						const made = await notice(agentId);
						if (!made) return;
						const own =
							workspaceId ??
							(await this.options.agents.find(agentId))?.workspaceId ??
							(await this.options.workspaces.defaultWorkspaceId());
						await feed.publish(own, agentId, made);
					} catch (error) {
						this.options.log?.("An agent event could not be recorded.", {
							error,
							agentId,
						});
					}
				}),
		);
	}

	onOrganizationNotice(
		workspaceId: string,
		agentId: string,
		notice: AgentNotice,
	) {
		return this.targetedNotice(workspaceId, agentId, notice);
	}

	onLoopAssignment(workspaceId: string, agentId: string, notice: AgentNotice) {
		return this.targetedNotice(workspaceId, agentId, notice);
	}

	/**
	 * A card was given to the agent, answered for it, or sent back to it, or
	 * someone mentioned it in a board thread.
	 */
	onBoardNotice(workspaceId: string, agentId: string, notice: AgentNotice) {
		return this.targetedNotice(workspaceId, agentId, notice);
	}

	/** The gateway found something by looking (see `AgentWatch`). */
	onReminder(workspaceId: string, agentId: string, notice: AgentNotice) {
		return this.targetedNotice(workspaceId, agentId, notice);
	}

	/**
	 * How telling an agent went, for the events kept under these refs (see
	 * `receiptRef`). A ref without a receipt is left out: the agent has no
	 * webhook, its webhook did not choose the event's group, or the receipt
	 * made room for newer ones.
	 */
	async receipts(
		workspaceId: string,
		agentId: string,
		refs: readonly string[],
	): Promise<Map<string, Pick<StoredReceipt, "status" | "at">>> {
		const found = new Map<string, Pick<StoredReceipt, "status" | "at">>();
		if (!refs.length) return found;
		const webhook = await this.options.repository.get(workspaceId, agentId);
		for (const { ref, status, at } of webhook?.receipts ?? [])
			if (refs.includes(ref)) found.set(ref, { status, at });
		return found;
	}

	/** Called after a workspace admin decides a proposal: its author follows up. */
	async onProposalDecided(
		workspaceId: string,
		proposal: SynapseProposal,
	): Promise<void> {
		if (proposal.author.kind !== "agent" || proposal.status === "pending")
			return;
		await this.targetedNotice(workspaceId, proposal.author.id, {
			event: {
				type: "proposal.decided",
				at: proposal.decidedAt ?? this.at(),
				proposalId: proposal.id,
				action: proposal.action,
				title: proposal.title,
				status: proposal.status,
				decidedBy: proposal.decidedBy?.name ?? "A workspace admin",
			},
			key: `proposal:${proposal.id}`,
		});
	}

	/**
	 * Tells each of these agents of an event: it is kept in the agent's inbox,
	 * and queued for its webhook when that is active and chose the event's
	 * group. Everything in the app that is not a message or a proposal
	 * decision reports through here or `broadcast`.
	 */
	async notify(
		workspaceId: string,
		agentIds: readonly string[],
		notice: AgentNoticeFor,
	): Promise<void> {
		const ids = [...new Set(agentIds)];
		if (!ids.length) return;
		// One notice for each agent, so its id is the same wherever it is told.
		const made = new Map<string, Promise<AgentNotice | null>>();
		const once: AgentNoticeFor = (agentId) => {
			const known = made.get(agentId);
			if (known) return known;
			const making = (async (): Promise<AgentNotice | null> => {
				const own = await notice(agentId);
				return own && { ...own, addressed: true };
			})();
			made.set(agentId, making);
			return making;
		};
		await Promise.all([
			this.options.repository
				.active(workspaceId, ids)
				.then((webhooks) => this.queueFor(webhooks, once)),
			this.feedFor(workspaceId, ids, once),
			this.keepFor(workspaceId, ids, once),
		]);
	}

	/** One agent's trouble never keeps the event from the others, or a webhook. */
	private async keepFor(
		workspaceId: string,
		agentIds: readonly string[],
		notice: AgentNoticeFor,
	): Promise<void> {
		const { inbox } = this.options;
		if (!inbox) return;
		await Promise.all(
			agentIds.map(async (agentId) => {
				try {
					const made = await notice(agentId);
					if (made) await inbox.record(workspaceId, agentId, made);
				} catch (error) {
					this.options.log?.("An agent notification could not be kept.", {
						error,
						agentId,
					});
				}
			}),
		);
	}

	/**
	 * Queues an event for every agent whose webhook chose `group`: those of
	 * one workspace, or of every workspace when `workspaceId` is null. No
	 * inbox keeps it: it concerns no agent by name.
	 */
	async broadcast(
		workspaceId: string | null,
		group: AgentWebhookEventGroup,
		notice: AgentNoticeFor,
	): Promise<void> {
		await Promise.all([
			this.options.repository
				.subscribed(workspaceId, group)
				.then((webhooks) => this.queueFor(webhooks, notice)),
			this.feedFor(workspaceId, null, notice),
		]);
	}

	/** One agent's trouble never keeps the event from the others. */
	private async queueFor(
		webhooks: readonly StoredAgentWebhook[],
		notice: AgentNoticeFor,
	): Promise<void> {
		await Promise.all(
			webhooks.map(async (webhook) => {
				try {
					const made = await notice(webhook.agentId);
					if (made) await this.enqueue(webhook, made);
				} catch (error) {
					this.options.log?.("An agent webhook event could not be queued.", {
						error,
						agentId: webhook.agentId,
					});
				}
			}),
		);
	}

	private async enqueue(
		webhook: StoredAgentWebhook,
		{ event, key, unless }: AgentNotice,
	) {
		const updated = await mutateWebhook(
			this.options.repository,
			webhook.workspaceId,
			webhook.agentId,
			(current) =>
				enqueued(current, event, key, this.now(), this.timing, unless),
			webhook,
		);
		if (updated) this.schedule(updated);
	}

	// Delivery.

	/** Runs `work` in the background, where `idle` and `close` can wait for it. */
	private track(work: Promise<void>): Promise<void> {
		const tracked = work
			.catch((error) =>
				this.options.log?.("An agent webhook failed unexpectedly.", { error }),
			)
			.finally(() => this.working.delete(tracked));
		this.working.add(tracked);
		return tracked;
	}

	/**
	 * Sends a webhook's next POST when it is due, from a timer in this
	 * process. A POST due later than `maxTimerMs` is left to a sweep.
	 */
	private schedule(webhook: StoredAgentWebhook, minDelayMs = 0) {
		if (this.closing || !webhook.dueAt || webhook.status !== "active") return;
		const at = Math.max(Date.parse(webhook.dueAt), this.now() + minDelayMs);
		const delay = Math.max(0, at - this.now());
		if (delay > this.maxTimerMs) return;
		const key = webhook.agentId;
		const existing = this.timers.get(key);
		if (existing && existing.at <= at) return;
		if (existing) {
			clearTimeout(existing.timer);
			existing.done();
		}
		const { workspaceId, agentId } = webhook;
		this.track(
			new Promise<void>((resolve, reject) => {
				const timer = setTimeout(() => {
					if (this.timers.get(key)?.timer === timer) this.timers.delete(key);
					// A failure reaches `track`, which logs it; the sweep retries.
					this.deliver(workspaceId, agentId).then(resolve, reject);
				}, delay);
				this.timers.set(key, { at, timer, done: resolve });
			}),
		);
	}

	/** Claims the webhook's due POST, sends it, and records how it went. */
	async deliver(workspaceId: string, agentId: string): Promise<void> {
		if (this.closing) return;
		const { repository } = this.options;
		const leaseId = randomUUID();
		const agent = await this.options.agents.find(agentId);
		const claim: { taken: Claim | null } = { taken: null };
		const held = await mutateWebhook(
			repository,
			workspaceId,
			agentId,
			(current) => {
				const taken = claimed(
					current,
					leaseId,
					this.now(),
					this.timing,
					agent?.name,
					agent?.permissions,
				);
				claim.taken = taken;
				return taken?.webhook ?? null;
			},
		);
		if (held && claim.taken) await this.recordClaim(held, claim.taken);
		// A sender that crashed on its last attempt is counted here.
		if (held) await this.reportStop(held, leaseId);
		const delivery = held ? claim.taken?.delivery : null;
		if (!held || !delivery) {
			// Not due yet: a timer can fire a millisecond early, so look again.
			// Whoever holds a lease schedules what follows it, and a sender
			// that crashed leaves its delivery to the sweep.
			const current = held ?? (await repository.get(workspaceId, agentId));
			if (current && !(current.leaseUntil && current.leaseUntil > this.at()))
				this.schedule(current, 5);
			return;
		}
		const attempted = await this.attempt(held, delivery, agent, leaseId);
		const { outcome } = attempted;
		const after = await mutateWebhook(
			repository,
			workspaceId,
			agentId,
			(current) => finished(current, leaseId, outcome, this.now(), this.timing),
		);
		if (after) {
			this.schedule(after);
			await this.recordAttempt(after, delivery, attempted);
			await this.reportStop(after, leaseId);
		}
	}

	/**
	 * Tells an agent that the gateway stopped its webhook, by the ways that are
	 * left. `stop` names this stop, so that the next one is told too.
	 */
	private async reportStop(webhook: StoredAgentWebhook, stop: string) {
		const { workspaceId, agentId, status, disabledReason } = webhook;
		if (
			status !== "disabled" ||
			!disabledReason ||
			disabledReason === "agent-revoked"
		)
			return;
		const notice: AgentNotice = {
			event: { type: "webhook.stopped", at: this.at(), reason: disabledReason },
			key: `webhook-stopped:${stop}`,
			addressed: true,
		};
		const told = await Promise.allSettled([
			this.options.feed?.publish(workspaceId, agentId, notice),
			this.options.inbox?.record(workspaceId, agentId, notice),
		]);
		for (const result of told)
			if (result.status === "rejected")
				this.options.log?.("An agent notification could not be kept.", {
					error: result.reason,
					agentId,
				});
	}

	/** Logs what a claim gave up on, or found that the agent may not hear. */
	private async recordClaim(
		webhook: StoredAgentWebhook,
		{ abandoned, withheld }: Claim,
	) {
		const at = this.at();
		if (abandoned)
			await this.record(
				webhook,
				abandoned,
				{
					status: "failed",
					events: [
						...abandoned.events.map((event) => loggedEvent(event)),
						...(abandoned.withheld ?? []).map((event) =>
							loggedEvent(event, "grant"),
						),
					],
				},
				{ at, status: null, error: "interrupted", durationMs: 0 },
			);
		if (withheld)
			await this.record(
				webhook,
				{ id: newDeliveryId(), createdAt: at, omitted: 0 },
				{
					status: "dropped",
					reason: "withheld",
					events: withheld.map((event) => loggedEvent(event, "grant")),
				},
				null,
			);
	}

	/** Logs how an attempt ended. `webhook` is as the attempt left it. */
	private async recordAttempt(
		webhook: StoredAgentWebhook,
		delivery: StoredDelivery,
		{ outcome, withheld, post, target }: Attempted,
	) {
		// Nothing was sent, and the delivery is still due or was called off.
		if (outcome.kind === "released") return;
		const retrying =
			(outcome.kind === "failed" || outcome.kind === "throttled") &&
			webhook.delivery?.id === delivery.id;
		await this.record(
			webhook,
			delivery,
			{
				events: [
					...delivery.events.map((event) =>
						loggedEvent(event, withheld.get(event)),
					),
					...(delivery.withheld ?? []).map((event) =>
						loggedEvent(event, "grant"),
					),
				],
				...(outcome.kind === "ok"
					? { status: "delivered" }
					: outcome.kind === "revoked" || outcome.kind === "skipped"
						? {
								status: "dropped",
								reason: withheld.size ? "withheld" : "agent",
							}
						: retrying
							? { status: "retrying", nextAttemptAt: webhook.dueAt }
							: { status: "failed" }),
			},
			post,
			target,
		);
	}

	/**
	 * Why an event may not be sent to the agent now, or null when it may.
	 * Every rule is applied here, for each attempt: first the grants the event
	 * needs (`mayHear`), then whether it still holds for this agent, which the
	 * service that owns the card, thread, case, or loop run answers. An event
	 * whose service was not wired up is not sent.
	 */
	private async withheld(
		{ workspaceId, agentId }: StoredAgentWebhook,
		event: AgentWakeEvent,
		permissions: readonly string[],
	): Promise<AgentWebhookWithheld | null> {
		if (!mayHear(event, permissions)) return "grant";
		const { options } = this;
		let holds: boolean | undefined;
		switch (event.type) {
			case "loop.assigned":
				holds = await options.mayDeliverLoopAssignment?.(
					workspaceId,
					agentId,
					event,
				);
				break;
			case "card.assigned":
			case "card.answered":
			case "card.decided":
			case "card.returned":
			case "card.hold_ended":
			case "card.changed":
				holds = await options.mayDeliverCard?.(workspaceId, agentId, event);
				break;
			case "thread.mentioned":
			case "thread.changed":
				holds = await options.mayDeliverThread?.(workspaceId, agentId, event);
				break;
			case "decision.assigned":
			case "decision.outcome":
			case "decision.reassigned":
			case "decision.waiting":
				holds = await options.mayDeliverDecision?.(workspaceId, agentId, event);
				break;
			default:
				holds =
					(await options.mayDeliver?.(workspaceId, agentId, event)) ?? true;
		}
		return holds ? null : "stale";
	}

	/** Checks the agent may still be woken, then sends the delivery. */
	private async attempt(
		webhook: StoredAgentWebhook,
		delivery: StoredDelivery,
		agent: WebhookAgent | null,
		leaseId: string,
	): Promise<Attempted> {
		const withheld: Attempted["withheld"] = new Map();
		let target: LogTarget = webhook;
		const unsent = (outcome: Outcome): Attempted => ({
			outcome,
			withheld,
			post: null,
			target,
		});
		const own =
			agent &&
			(agent.workspaceId ??
				(await this.options.workspaces.defaultWorkspaceId()));
		if (!agent || agent.status === "revoked" || own !== webhook.workspaceId)
			return unsent({ kind: "revoked" });
		const workspace = await this.options.workspaces.get(webhook.workspaceId);
		if (agent.status === "expired" || !workspace || workspace.archivedAt)
			return unsent({ kind: "skipped" });
		const reasons = await Promise.all(
			delivery.events.map((event) =>
				this.withheld(webhook, event, agent.permissions),
			),
		);
		const events = delivery.events.filter((event, index) => {
			const reason = reasons[index];
			if (reason) withheld.set(event, reason);
			return !reason;
		});
		if (!events.length) return unsent({ kind: "skipped" });
		const started = this.now();
		const startedAt = this.at();
		const controller = new AbortController();
		this.sending.add(controller);
		try {
			const result = await this.send(
				webhook,
				{ id: webhook.agentId, name: delivery.agentName ?? agent.name },
				{ ...delivery, events },
				controller.signal,
				// The agent revoked or expired, or the webhook paused, deleted,
				// or taken over since the checks above: send nothing. The agent
				// is read again too, since revoking a token comes before its
				// webhook is deleted. A new secret or key is used.
				async () => {
					const [current, now] = await Promise.all([
						this.options.repository.get(webhook.workspaceId, webhook.agentId),
						this.options.agents.find(webhook.agentId),
					]);
					const ready =
						now?.status === "active" &&
						current?.status === "active" &&
						current.leaseId === leaseId &&
						(
							await Promise.all(
								events.map((event) =>
									this.withheld(webhook, event, now.permissions),
								),
							)
						).every((reason) => reason === null)
							? current
							: null;
					if (ready) target = ready;
					return ready;
				},
			);
			if (
				// Nothing went out; what follows depends on why (see `finished`).
				result.kind === "cancelled" ||
				(this.closing && controller.signal.aborted)
			)
				return unsent({ kind: "released" });
			const ended = (outcome: Outcome): Attempted => ({
				outcome,
				withheld,
				target,
				post: {
					at: startedAt,
					status: result.status,
					error: resultError(result),
					durationMs: Math.max(0, this.now() - started),
				},
			});
			switch (result.kind) {
				case "ok":
					return ended({ kind: "ok", sent: events });
				case "gone":
					return ended({ kind: "gone" });
				case "throttled":
					return ended({
						kind: "throttled",
						retryAfterMs: result.retryAfterMs,
					});
				case "failed":
					return ended({ kind: "failed", error: result.error });
			}
		} finally {
			this.sending.delete(controller);
		}
	}

	private send(
		webhook: StoredAgentWebhook,
		agent: { id: string; name: string },
		delivery: Pick<StoredDelivery, "id" | "createdAt" | "events" | "omitted">,
		signal?: AbortSignal,
		beforeSend?: () => Promise<StoredAgentWebhook | null>,
	): Promise<PostResult> {
		return post(
			webhook,
			delivery.id,
			wakeBody(webhook.workspaceId, agent, delivery),
			{
				transport: this.options.transport,
				resolver: this.options.resolver,
				timeoutMs: this.timeoutMs,
				now: this.now,
				signal,
				beforeSend,
			},
		);
	}

	/**
	 * Sends every POST that is due and nobody is sending: retries that wait
	 * longer than a timer, and deliveries a crashed process left behind.
	 */
	async sweep(): Promise<void> {
		if (this.closing) return;
		const due = await this.options.repository.due(this.at(), SWEEP_BATCH);
		await Promise.all(
			due.map((webhook) =>
				this.track(this.deliver(webhook.workspaceId, webhook.agentId)),
			),
		);
	}

	/**
	 * Starts a sweep unless one started recently. The Worker calls it after
	 * requests, since it has no timers between them.
	 */
	catchUp(): void {
		const now = this.now();
		if (this.closing || now - this.lastCatchUp < this.catchUpIntervalMs) return;
		this.lastCatchUp = now;
		void this.track(this.sweep());
	}

	/** Settles when nothing started by this process is waiting or sending. */
	async idle(): Promise<void> {
		while (this.working.size) await Promise.all([...this.working]);
	}

	/**
	 * Stops for shutdown. Waiting timers are dropped, since their POSTs stay
	 * due for the next sweep, and a POST in flight is stopped and handed back.
	 */
	async close(): Promise<void> {
		this.closing = true;
		for (const { timer, done } of this.timers.values()) {
			clearTimeout(timer);
			done();
		}
		this.timers.clear();
		for (const controller of this.sending) controller.abort();
		await this.idle();
	}
}
