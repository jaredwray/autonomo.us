import { randomUUID } from "node:crypto";
import {
	AGENT_WEBHOOK_LIMITS,
	type AgentWakeEvent,
	type AgentWebhook,
	type AgentWebhookDisabledReason,
	type AgentWebhookEventGroup,
	agentWakeEventGroup,
	agentWebhookSignatureStyle,
	currentAgentWebhookGroups,
	missingAgentWebhookGrants,
} from "@autonomo.us/common";
import type {
	StoredAgentWebhook,
	StoredDelivery,
	StoredReceipt,
} from "./repository.js";

/**
 * How a webhook's POSTs are spaced, retried, and given up on. The production
 * values come from `AGENT_WEBHOOK_LIMITS`; tests shorten them.
 */
export type WebhookTiming = {
	/** A POST waits this long after the event that opens it. */
	gapMs: number;
	/** How long a sender owns a delivery; a crashed send is retried after it. */
	leaseMs: number;
	/** Before attempts 2, 3, …; its length plus one is the number of attempts. */
	retryDelaysMs: readonly number[];
	failuresBeforeDisable: number;
	/** The shortest and longest wait a 429's `retry-after` can set. */
	minRetryAfterMs: number;
	maxRetryAfterMs: number;
	eventsPerDelivery: number;
};

export const DEFAULT_TIMING: WebhookTiming = {
	gapMs: AGENT_WEBHOOK_LIMITS.gapSeconds * 1000,
	// Longer than a POST's timeout and the access checks before it.
	leaseMs: (AGENT_WEBHOOK_LIMITS.timeoutSeconds + 50) * 1000,
	retryDelaysMs: AGENT_WEBHOOK_LIMITS.retryDelaysSeconds.map((s) => s * 1000),
	failuresBeforeDisable: AGENT_WEBHOOK_LIMITS.failedDeliveriesBeforeDisable,
	minRetryAfterMs: 10_000,
	maxRetryAfterMs: AGENT_WEBHOOK_LIMITS.maxRetryAfterSeconds * 1000,
	eventsPerDelivery: AGENT_WEBHOOK_LIMITS.eventsPerDelivery,
};

/** Keys kept to recognize an event that is reported twice. */
const RECENT_KEYS = 200;
/** Receipts one webhook keeps; the oldest make room for new ones. */
const RECEIPTS = 100;

/** The receipt of a decision made on the agent's card, by its case. */
export const cardDecidedRef = (caseId: string) => `card.decided:${caseId}`;

/**
 * What a receipt is kept under for this event, or null for an event nobody
 * follows after it happened. A decision made on a card is followed from the
 * card: it shows whether the card's agent was told.
 */
export function receiptRef(event: AgentWakeEvent): string | null {
	return event.type === "card.decided" && event.caseId
		? cardDecidedRef(event.caseId)
		: null;
}

/** Records how telling the agent about these events went. */
function noted(
	webhook: StoredAgentWebhook,
	events: readonly AgentWakeEvent[],
	status: StoredReceipt["status"],
	at: string,
): StoredAgentWebhook {
	const refs = new Set(
		events.map(receiptRef).filter((ref): ref is string => ref !== null),
	);
	if (!refs.size) return webhook;
	return {
		...webhook,
		receipts: [
			...(webhook.receipts ?? []).filter((receipt) => !refs.has(receipt.ref)),
			...[...refs].map((ref) => ({ ref, status, at })),
		].slice(-RECEIPTS),
	};
}

/**
 * A receipt says `queued` only while its event waits: one whose event is no
 * longer queued or in the delivery being tried was not sent, whatever dropped
 * it (a full queue, a pause, a lost grant, a delivery given up on).
 */
function settled(webhook: StoredAgentWebhook, at: string): StoredAgentWebhook {
	if (!webhook.receipts?.some((receipt) => receipt.status === "queued"))
		return webhook;
	const waiting = new Set(
		[...webhook.queue, ...(webhook.delivery?.events ?? [])].map(receiptRef),
	);
	return {
		...webhook,
		receipts: webhook.receipts.map((receipt) =>
			receipt.status === "queued" && !waiting.has(receipt.ref)
				? { ...receipt, status: "failed", at }
				: receipt,
		),
	};
}

/** Whether an active webhook chose this group of events. */
export function wants(
	webhook: Pick<StoredAgentWebhook, "status" | "events" | "eventsVersion">,
	group: AgentWebhookEventGroup | null,
): boolean {
	return (
		webhook.status === "active" &&
		group !== null &&
		currentAgentWebhookGroups(webhook.events, webhook.eventsVersion).includes(
			group,
		)
	);
}

/**
 * Whether an agent holding `permissions` may be sent this event, so that a
 * webhook never tells it more than its own credential could read. The grants
 * of each group are in `AGENT_WEBHOOK_EVENT_GROUPS`. What else must hold,
 * such as a card still being the agent's, is asked of the service that owns
 * it before each POST.
 */
export function mayHear(
	event: AgentWakeEvent,
	permissions: readonly string[],
): boolean {
	if (
		event.type === "decision.assigned" &&
		!permissions.includes("organization:decide")
	)
		return false;
	if (event.type === "flag.filed" && !permissions.includes("synapse:curate"))
		return false;
	// A budget is the business of an agent that can spend it.
	if (event.type === "budget.reached") {
		const spends = {
			llm: permissions.includes("models:chat"),
			video: permissions.includes("video:generate"),
		};
		const kind = event.covers?.split("-")[0];
		if (
			kind === "llm" || kind === "video"
				? !spends[kind]
				: !spends.llm && !spends.video
		)
			return false;
	}
	// Reading the whole board does not cover its threads.
	if (event.type === "thread.changed" && !permissions.includes("board:talk"))
		return false;
	const group = agentWakeEventGroup(event);
	return !group || missingAgentWebhookGrants(group, permissions).length === 0;
}

/**
 * Events that come in bulk and say little each: changes to notes, cards, and
 * threads. A full queue drops the oldest of them to keep an event that asks
 * something of the agent.
 */
const isBulk = (event: AgentWakeEvent) =>
	event.type === "card.changed" ||
	event.type === "thread.changed" ||
	event.type === "synapse.note_created" ||
	event.type === "synapse.note_updated" ||
	event.type === "synapse.note_deleted";

const iso = (ms: number) => new Date(ms).toISOString();
/** A delivery's `webhook-id`. */
export const newDeliveryId = () => `msg_${randomUUID().replaceAll("-", "")}`;

/**
 * Adds an event to the next POST, or null when the webhook is not active, did
 * not choose the event's group, or already has this event. The first event
 * sets when the POST is due; later ones join it. A full queue makes room for
 * an event that asks something of the agent by dropping its oldest bulk
 * event, and otherwise counts the new event as omitted. `unless`: the key of
 * an event that says the same and more; when it was queued, this one is not.
 */
export function enqueued(
	webhook: StoredAgentWebhook,
	event: AgentWakeEvent,
	key: string,
	now: number,
	timing: WebhookTiming,
	unless?: string,
): StoredAgentWebhook | null {
	if (
		!wants(webhook, agentWakeEventGroup(event)) ||
		webhook.recentKeys.includes(key) ||
		(unless !== undefined && webhook.recentKeys.includes(unless))
	)
		return null;
	let queue = webhook.queue;
	let omitted = webhook.omitted;
	if (queue.length < timing.eventsPerDelivery) queue = [...queue, event];
	else {
		const bulk = queue.findIndex(isBulk);
		if (!isBulk(event) && bulk >= 0)
			queue = [...queue.slice(0, bulk), ...queue.slice(bulk + 1), event];
		omitted += 1;
	}
	const at = iso(now);
	return settled(
		noted(
			{
				...webhook,
				queue,
				omitted,
				recentKeys: [...webhook.recentKeys, key].slice(-RECENT_KEYS),
				// A delivery that is waiting or being sent keeps its own time.
				dueAt: webhook.dueAt ?? iso(now + timing.gapMs),
			},
			[event],
			"queued",
			at,
		),
		at,
	);
}

/** Stops a webhook: nothing waits and nothing more is sent. */
function disabled(
	webhook: StoredAgentWebhook,
	reason: AgentWebhookDisabledReason,
): StoredAgentWebhook {
	return {
		...webhook,
		status: "disabled",
		disabledReason: reason,
		queue: [],
		omitted: 0,
		delivery: null,
		dueAt: null,
	};
}

/** After a delivery ends, the queued events go next, one gap later. */
function next(
	webhook: StoredAgentWebhook,
	now: number,
	timing: WebhookTiming,
): StoredAgentWebhook {
	return {
		...webhook,
		delivery: null,
		dueAt: webhook.queue.length ? iso(now + timing.gapMs) : null,
	};
}

/** A delivery whose last attempt failed: one more failure in a row. */
function gaveUp(
	webhook: StoredAgentWebhook,
	now: number,
	timing: WebhookTiming,
): StoredAgentWebhook {
	const failures = webhook.consecutiveFailures + 1;
	const counted = { ...webhook, consecutiveFailures: failures };
	return failures >= timing.failuresBeforeDisable
		? disabled(counted, "failures")
		: next(counted, now, timing);
}

export type Claim = {
	webhook: StoredAgentWebhook;
	/** The delivery to send, or null when the claim only tidied up. */
	delivery: StoredDelivery | null;
	/** Every queued event, when the agent's grants let it hear none of them. */
	withheld?: AgentWakeEvent[];
	/** A delivery given up on here: its last attempt started and never ended. */
	abandoned?: StoredDelivery;
};

/**
 * Takes the due POST under a lease: the delivery waiting for a retry, or a
 * new one made of the queued events. Null when nothing is due or someone
 * else holds the lease. `dueAt` moves to the end of the lease, so a sender
 * that crashes leaves the delivery for the sweep. A new delivery leaves out
 * the queued events the agent's grants no longer let it hear.
 */
export function claimed(
	webhook: StoredAgentWebhook,
	leaseId: string,
	now: number,
	timing: WebhookTiming,
	/** Recorded on a new delivery; its retries keep it. */
	agentName?: string,
	/** The agent's grants now; without them every queued event is sent. */
	permissions?: readonly string[],
): Claim | null {
	const claim = taken(webhook, leaseId, now, timing, agentName, permissions);
	return claim && { ...claim, webhook: settled(claim.webhook, iso(now)) };
}
function taken(
	webhook: StoredAgentWebhook,
	leaseId: string,
	now: number,
	timing: WebhookTiming,
	agentName?: string,
	permissions?: readonly string[],
): Claim | null {
	const at = iso(now);
	if (webhook.status !== "active" || !webhook.dueAt || webhook.dueAt > at)
		return null;
	if (webhook.leaseUntil && webhook.leaseUntil > at) return null;
	let current: StoredAgentWebhook = {
		...webhook,
		leaseId: null,
		leaseUntil: null,
	};
	// The last allowed attempt was started and never finished: a crash.
	const left: Pick<Claim, "abandoned"> = {};
	if (
		current.delivery &&
		current.delivery.attempts > timing.retryDelaysMs.length
	) {
		left.abandoned = current.delivery;
		current = gaveUp(
			{ ...current, lastError: "interrupted", lastFailureAt: at },
			now,
			timing,
		);
	}
	if (current.status !== "active")
		return { webhook: current, delivery: null, ...left };
	let delivery = current.delivery;
	if (!delivery) {
		// Grants taken away since an event was queued take the event with them.
		const hears = (event: AgentWakeEvent) =>
			!permissions || mayHear(event, permissions);
		const events = current.queue.filter(hears);
		const withheld = current.queue.filter((event) => !hears(event));
		if (!events.length)
			return {
				webhook: { ...current, queue: [], omitted: 0, dueAt: null },
				delivery: null,
				...(withheld.length ? { withheld } : {}),
				...left,
			};
		delivery = {
			id: newDeliveryId(),
			createdAt: at,
			events,
			omitted: current.omitted,
			...(agentName === undefined ? {} : { agentName }),
			...(withheld.length ? { withheld } : {}),
			attempts: 0,
		};
		current = { ...current, queue: [], omitted: 0 };
	}
	delivery = { ...delivery, attempts: delivery.attempts + 1 };
	const leaseUntil = iso(now + timing.leaseMs);
	return {
		webhook: { ...current, delivery, leaseId, leaseUntil, dueAt: leaseUntil },
		delivery,
		...left,
	};
}

/** How one attempt ended. */
export type Outcome =
	/** `sent`: the events the POST carried, when some of the delivery's were left out. */
	| { kind: "ok"; sent?: readonly AgentWakeEvent[] }
	/** 410 Gone: the receiver asks the sender to stop. */
	| { kind: "gone" }
	/** 429: the receiver is up but busy. The attempt does not count. */
	| { kind: "throttled"; retryAfterMs: number | null }
	| { kind: "failed"; error: string }
	/** The agent was revoked: the webhook stops. */
	| { kind: "revoked" }
	/** Nobody can act on it now (an archived workspace, an expired token): dropped. */
	| { kind: "skipped" }
	/** The sender stopped before an answer, for a shutdown: tried again soon. */
	| { kind: "released" };

/**
 * Records how an attempt ended, for the sender that still holds the lease;
 * null for one that lost it. Decides what is due next.
 */
export function finished(
	webhook: StoredAgentWebhook,
	leaseId: string,
	outcome: Outcome,
	now: number,
	timing: WebhookTiming,
): StoredAgentWebhook | null {
	if (webhook.leaseId !== leaseId) return null;
	const at = iso(now);
	// What the receiver accepted was delivered, whatever happened to the
	// webhook while the POST was out.
	const told =
		outcome.kind === "ok"
			? noted(
					webhook,
					outcome.sent ?? webhook.delivery?.events ?? [],
					"delivered",
					at,
				)
			: webhook;
	return settled(ended(told, outcome, now, timing), at);
}
function ended(
	webhook: StoredAgentWebhook,
	outcome: Outcome,
	now: number,
	timing: WebhookTiming,
): StoredAgentWebhook {
	const at = iso(now);
	const base: StoredAgentWebhook = {
		...webhook,
		leaseId: null,
		leaseUntil: null,
	};
	const delivery = base.delivery;
	// Paused or disabled while the POST was out, which dropped the delivery:
	// release the lease and keep only what the POST learned.
	if (base.status !== "active" || !delivery) {
		const settled =
			base.status === "active"
				? next(base, now, timing)
				: { ...base, delivery: null, dueAt: null };
		return outcome.kind === "ok"
			? { ...settled, lastDeliveryAt: at, lastError: null }
			: settled;
	}
	switch (outcome.kind) {
		case "ok":
			return next(
				{
					...base,
					consecutiveFailures: 0,
					lastDeliveryAt: at,
					lastError: null,
				},
				now,
				timing,
			);
		case "gone":
			return disabled(
				{ ...base, lastError: "http_410", lastFailureAt: at },
				"gone",
			);
		case "revoked":
			return disabled(base, "agent-revoked");
		case "skipped":
			return next(base, now, timing);
		case "released":
			return {
				...base,
				delivery: { ...delivery, attempts: delivery.attempts - 1 },
				dueAt: at,
			};
		case "throttled": {
			const wait = Math.min(
				timing.maxRetryAfterMs,
				Math.max(timing.minRetryAfterMs, outcome.retryAfterMs ?? 0),
			);
			return {
				...base,
				delivery: { ...delivery, attempts: delivery.attempts - 1 },
				lastError: "http_429",
				lastFailureAt: at,
				dueAt: iso(now + wait),
			};
		}
		case "failed": {
			const failed = { ...base, lastError: outcome.error, lastFailureAt: at };
			const delay = timing.retryDelaysMs[delivery.attempts - 1];
			return delay === undefined
				? gaveUp(failed, now, timing)
				: { ...failed, dueAt: iso(now + delay) };
		}
	}
}

/**
 * Pauses or starts a webhook. Starting one clears its failures; pausing drops
 * whatever waits, since nothing would send it.
 */
export function switched(
	webhook: StoredAgentWebhook,
	enabled: boolean,
): StoredAgentWebhook {
	if (enabled)
		return webhook.status === "active"
			? webhook
			: {
					...webhook,
					status: "active",
					disabledReason: null,
					consecutiveFailures: 0,
				};
	return webhook.status === "paused"
		? webhook
		: settled(
				{
					...webhook,
					status: "paused",
					disabledReason: null,
					queue: [],
					omitted: 0,
					delivery: null,
					dueAt: null,
				},
				webhook.updatedAt,
			);
}

/** A webhook as the dashboard sees it: no secret, auth key, or header values. */
export function publicWebhook(webhook: StoredAgentWebhook): AgentWebhook {
	return {
		agentId: webhook.agentId,
		workspaceId: webhook.workspaceId,
		url: webhook.url,
		events: currentAgentWebhookGroups(webhook.events, webhook.eventsVersion),
		status: webhook.status,
		disabledReason: webhook.disabledReason,
		hasAuthKey: webhook.authKey !== null,
		headerNames: webhook.headers.map((header) => header.name),
		signatureStyle: agentWebhookSignatureStyle(webhook.signatureStyle),
		secretPrefix: `${webhook.secret.slice(0, 10)}…`,
		consecutiveFailures: webhook.consecutiveFailures,
		lastDeliveryAt: webhook.lastDeliveryAt,
		lastFailureAt: webhook.lastFailureAt,
		lastError: webhook.lastError,
		managedByAgent: webhook.managedByAgent ?? false,
		pendingEvents:
			webhook.queue.length +
			webhook.omitted +
			(webhook.delivery
				? webhook.delivery.events.length + webhook.delivery.omitted
				: 0),
		nextAttemptAt:
			webhook.leaseUntil && webhook.dueAt === webhook.leaseUntil
				? null
				: webhook.dueAt,
		createdAt: webhook.createdAt,
		createdBy: webhook.createdBy,
		updatedAt: webhook.updatedAt,
	};
}
