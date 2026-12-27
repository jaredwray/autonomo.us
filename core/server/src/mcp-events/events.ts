import { createHash, randomBytes, randomUUID } from "node:crypto";
import type { AgentWakeEvent } from "@autonomo.us/common";
import { mayHear } from "../agent-webhooks/state.js";
import type { AgentNotice } from "../agent-webhooks/webhooks.js";
import {
	argumentProblem,
	type McpAgent,
	McpStream,
	type McpStreamOut,
	RPC,
	RpcError,
	requireGrant,
} from "../mcp/server.js";
import { type Callback, callbackUrl, validSecret } from "./callback.js";
import {
	EVENT_DEFINITIONS,
	type EventArguments,
	type EventDefinition,
	eventDefinition,
	eventId,
	isCatalogEvent,
	matches,
	mayHearType,
	occurrenceAs,
	wakeEvent,
} from "./catalog.js";
import {
	appended,
	cursorOf,
	FEED_SIZE,
	type Feed,
	type FeedEvent,
	type FeedRepository,
	head,
	mutateFeed,
	newFeed,
	type Position,
	positionOf,
	type Scan,
	scan,
} from "./feed.js";
import {
	type DeliveryError,
	type EventRepository,
	mutate,
	type Pending,
	type Subscription,
} from "./repository.js";

export { EVENT_DEFINITIONS } from "./catalog.js";

const invalid = (message = "Invalid MCP event parameters.") =>
	new RpcError(RPC.invalidParams, message);
const revoked = () =>
	new RpcError(RPC.denied, "Forbidden", { reason: "Access revoked" });
function object(value: unknown): Record<string, unknown> {
	if (!value || typeof value !== "object" || Array.isArray(value))
		throw invalid();
	return value as Record<string, unknown>;
}
/** A count of milliseconds a client may leave out. */
function milliseconds(value: unknown, least: number): number | undefined {
	if (value === undefined) return undefined;
	if (
		typeof value !== "number" ||
		!Number.isSafeInteger(value) ||
		value < least
	)
		throw invalid();
	return value;
}
/** All arguments are flat, validated scalar values; sorted keys give canonical JSON. */
export function subscriptionId(
	agent: Pick<McpAgent, "token" | "workspace" | "grantId">,
	url: string,
	name: string,
	args: Record<string, unknown>,
) {
	return `sub_${createHash("sha256")
		.update(
			JSON.stringify([
				agent.workspace.id,
				agent.token.id,
				agent.grantId ?? null,
				url,
				name,
				Object.fromEntries(
					Object.keys(args)
						.sort()
						.map((key) => [key, args[key]]),
				),
			]),
		)
		.digest("hex")}`;
}

/** Whose subscription it is: the agent, and the OAuth connection when there is one. */
type Owner = Pick<Subscription, "workspaceId" | "agentId" | "grantId">;

/** How push streams and polls are paced. Tests shorten these. */
export type EventsTiming = {
	/** A stream's heartbeat when the client suggests none, and its bounds. */
	heartbeatMs: number;
	minHeartbeatMs: number;
	maxHeartbeatMs: number;
	/** How often an idle stream looks at storage, for events another process recorded. */
	rereadMs: number;
	/** A stream ends after this long; the client opens another with its cursor. */
	streamMs: number;
	/** What a poll result recommends before the next poll. */
	pollMs: number;
};
export const DEFAULT_EVENTS_TIMING: EventsTiming = {
	heartbeatMs: 30_000,
	minHeartbeatMs: 5_000,
	maxHeartbeatMs: 60_000,
	rereadMs: 15_000,
	streamMs: 15 * 60_000,
	pollMs: 30_000,
};

export type EventsOptions = {
	repository: EventRepository;
	feeds: FeedRepository;
	callback: Callback;
	/** Reads current token, OAuth connection, and workspace access. */
	authorized(owner: Owner): Promise<boolean>;
	/** The grants an agent holds now, or null when it is gone. */
	permissions(agentId: string): Promise<readonly string[] | null>;
	/**
	 * Whether an event still holds when it is about to be delivered: a card
	 * still assigned, a mention still unread. Without it every event holds.
	 */
	mayDeliver?(
		workspaceId: string,
		agentId: string,
		event: AgentWakeEvent,
	): Promise<boolean>;
	timing?: Partial<EventsTiming>;
	now?: () => number;
};
const HOUR = 60 * 60 * 1000;
const LIFETIME = 24 * HOUR;
/** A poll or an open stream keeps the agent's feed this long. */
const LISTEN = 24 * HOUR;
const VERIFY_CACHE = 5 * 60 * 1000;
const ROTATION = 5 * 60 * 1000;
const BACKOFF = [1000, 5000, 30000, 120000, 600000];
const QUEUE_SIZE = 1000;
/** Webhook subscriptions one agent holds at a time, and streams it has open. */
const MAX_SUBSCRIPTIONS = 100;
const MAX_STREAMS = 20;
const POLL_EVENTS = 100;

/** What a subscription listens for, as a request names it. */
type Wanted = {
	definition: EventDefinition;
	args: EventArguments;
	/** Where to start, or null for now. */
	from: Position | null;
	maxAgeMs: number | undefined;
};
/** A feed read for one subscription, with where delivery starts. */
type Read = Scan & { epoch: string };

/**
 * The Events extension (`io.modelcontextprotocol/events`): what happens to an
 * agent, offered to its MCP clients by poll, by an open stream, or by signed
 * POSTs to a callback URL. The events are the ones an agent's webhook can
 * report; `publish` receives each of them.
 */
export class McpEvents {
	private now: () => number;
	private readonly timing: EventsTiming;
	private working = new Set<Promise<void>>();
	private streaming = new Set<Promise<unknown>>();
	/** Open streams by agent, to bound them. */
	private open = new Map<string, number>();
	/** Streams waiting for an agent's next event, and how often it was woken. */
	private waiters = new Map<string, Set<() => void>>();
	private pulses = new Map<string, number>();
	private readonly stopping = new AbortController();
	private closing = false;
	private verification = new Map<string, number>();
	constructor(private readonly options: EventsOptions) {
		this.now = options.now ?? Date.now;
		this.timing = { ...DEFAULT_EVENTS_TIMING, ...options.timing };
	}

	/**
	 * Answers an `events/*` request. `modern` says the request came with
	 * per-request metadata (2026-07-28 or later) and gets the extension's error
	 * codes; a client that opened with `initialize` gets the codes the design
	 * sketch used, which deployed clients still read.
	 */
	async handle(
		agent: McpAgent,
		method: string,
		raw: unknown,
		modern = false,
	): Promise<unknown> {
		try {
			return await this.dispatch(agent, method, raw);
		} catch (error) {
			if (error instanceof RpcError) throw eraError(error, modern);
			// Storage/transport exceptions can contain credentials. Never forward or log them.
			throw new RpcError(
				RPC.internal,
				"MCP Events is temporarily unavailable.",
			);
		}
	}

	private async dispatch(agent: McpAgent, method: string, raw: unknown) {
		requireGrant(agent, "mcp:read");
		// Per-request metadata belongs to the protocol, not to the method.
		const { _meta, ...params } = object(raw ?? {});
		if (method === "events/list") {
			if (
				Object.keys(params).some((key) => key !== "cursor") ||
				(params.cursor !== undefined && params.cursor !== null)
			)
				throw invalid();
			const { permissions } = agent.token;
			return {
				events: permissions.includes("mcp:call")
					? EVENT_DEFINITIONS.filter((definition) =>
							mayHearType(definition.name, {}, permissions),
						)
					: [],
			};
		}
		requireGrant(agent, "mcp:call");
		switch (method) {
			case "events/poll":
				return this.poll(agent, params);
			case "events/stream":
				return this.stream(agent, params);
			case "events/subscribe":
				return this.subscribe(agent, params);
			case "events/unsubscribe":
				return this.unsubscribe(agent, params);
			default:
				throw new RpcError(RPC.methodNotFound, "Unknown event method.");
		}
	}

	/** Checks what every subscribing method shares: the event, its filters, and where to start. */
	private wanted(
		agent: McpAgent,
		params: Record<string, unknown>,
		also: readonly string[],
	): Wanted {
		const known = ["name", "arguments", "cursor", "maxAgeMs", ...also];
		if (Object.keys(params).some((key) => !known.includes(key)))
			throw invalid();
		if (typeof params.name !== "string") throw invalid();
		const definition = eventDefinition(params.name);
		if (!definition)
			throw new RpcError(RPC.notFound, "Unknown event.", { kind: "event" });
		const problem = argumentProblem(definition.inputSchema, params.arguments);
		if (problem) throw invalid(`Invalid arguments: ${problem}`);
		const args = (params.arguments ?? {}) as EventArguments;
		if (!mayHearType(definition.name, args, agent.token.permissions))
			throw new RpcError(
				RPC.denied,
				"This agent's grants do not cover that event.",
			);
		let from: Position | null = null;
		if (params.cursor !== undefined && params.cursor !== null) {
			if (typeof params.cursor !== "string" || params.cursor.length > 200)
				throw invalid();
			from = positionOf(params.cursor);
			if (!from) throw invalid("Invalid cursor.");
		}
		return {
			definition,
			args,
			from,
			maxAgeMs: milliseconds(params.maxAgeMs, 0),
		};
	}

	/**
	 * The agent's feed, kept until at least `until`. A feed that lapsed, or
	 * that another workspace's agent left behind, starts over: nothing was
	 * recorded while nobody listened.
	 */
	private async listen(agent: Owner, until: number): Promise<Feed> {
		const { feeds } = this.options;
		for (let i = 0; i < 12; i++) {
			const current = await feeds.get(agent.agentId);
			// An hour to spare, so a client that asks often rarely writes.
			const fresh = newFeed(agent.agentId, agent.workspaceId, until + HOUR);
			if (!current) {
				if (await feeds.insert(fresh)) return fresh;
				continue;
			}
			if (
				current.workspaceId !== agent.workspaceId ||
				current.listenUntil <= this.now()
			) {
				fresh.version = current.version + 1;
				if (await feeds.replace(fresh, current.version)) return fresh;
				continue;
			}
			if (current.listenUntil >= until) return current;
			const kept = {
				...current,
				listenUntil: fresh.listenUntil,
				version: current.version + 1,
			};
			if (await feeds.replace(kept, current.version)) return kept;
		}
		throw new Error("MCP event storage contention");
	}

	/**
	 * Refuses a read when the connection behind the request has ended. The
	 * request's own credential was accepted, but an OAuth access token can
	 * outlive the connection it was issued for; a subscription and an open
	 * stream are held to the same check.
	 */
	private async stillAuthorized(owner: Owner) {
		if (!(await this.options.authorized(owner))) throw revoked();
	}

	/** Whether the agent may still be told of this event. */
	private async holds(
		owner: Owner,
		permissions: readonly string[],
		event: AgentWakeEvent,
	): Promise<boolean> {
		return (
			mayHear(event, permissions) &&
			((await this.options.mayDeliver?.(
				owner.workspaceId,
				owner.agentId,
				event,
			)) ??
				true)
		);
	}

	/** The events of a feed that a subscription asked for and may still be told. */
	private async read(
		owner: Owner,
		permissions: readonly string[],
		wanted: Pick<Wanted, "definition" | "args" | "maxAgeMs">,
		feed: Feed,
		from: Position | null,
		limit: number,
	): Promise<Read> {
		const found = scan(
			feed,
			from,
			(entry) =>
				matches(wanted.definition.name, wanted.args, entry, feed.seen) &&
				mayHear(entry.event, permissions),
			limit,
			wanted.maxAgeMs === undefined ? undefined : this.now() - wanted.maxAgeMs,
		);
		const kept = await Promise.all(
			found.events.map((entry) => this.holds(owner, permissions, entry.event)),
		);
		return {
			...found,
			events: found.events.filter((_, index) => kept[index]),
			epoch: feed.epoch,
		};
	}

	private async poll(agent: McpAgent, params: Record<string, unknown>) {
		const wanted = this.wanted(agent, params, ["maxEvents"]);
		const limit = Math.min(
			milliseconds(params.maxEvents, 1) ?? POLL_EVENTS,
			FEED_SIZE,
		);
		const owner = ownerOf(agent);
		await this.stillAuthorized(owner);
		const feed = await this.listen(owner, this.now() + LISTEN - HOUR);
		const found = await this.read(
			owner,
			agent.token.permissions,
			wanted,
			feed,
			wanted.from,
			limit,
		);
		return {
			events: found.events.map((entry) =>
				occurrenceAs(wanted.definition.name, entry.eventId, entry.event),
			),
			cursor: cursorOf(found.position),
			truncated: found.truncated,
			hasMore: found.hasMore,
			nextPollMs: this.timing.pollMs,
		};
	}

	private async stream(agent: McpAgent, params: Record<string, unknown>) {
		const wanted = this.wanted(agent, params, ["heartbeatMs"]);
		const heartbeatMs = Math.min(
			Math.max(
				milliseconds(params.heartbeatMs, 1) ?? this.timing.heartbeatMs,
				this.timing.minHeartbeatMs,
			),
			this.timing.maxHeartbeatMs,
		);
		const owner = ownerOf(agent);
		const { agentId } = owner;
		if ((this.open.get(agentId) ?? 0) >= MAX_STREAMS)
			throw new RpcError(RPC.exhausted, "Too many open event streams.", {
				limit: "streams",
				max: MAX_STREAMS,
			});
		// Counted from here, so an event recorded during the first read wakes it.
		this.open.set(agentId, (this.open.get(agentId) ?? 0) + 1);
		try {
			await this.stillAuthorized(owner);
			const pulse = this.pulses.get(agentId) ?? 0;
			// The first read happens before the stream opens, so a request that
			// cannot be served is answered with an error and no stream.
			const feed = await this.listen(owner, this.now() + LISTEN - HOUR);
			const first = await this.read(
				owner,
				agent.token.permissions,
				wanted,
				feed,
				wanted.from,
				FEED_SIZE,
			);
			return new McpStream((out) => {
				const work = this.push(owner, wanted, first, pulse, heartbeatMs, out);
				this.streaming.add(work);
				return work.finally(() => this.streaming.delete(work));
			});
		} catch (error) {
			this.release(agentId);
			throw error;
		}
	}

	/** One stream of this agent's ended. */
	private release(agentId: string) {
		const left = (this.open.get(agentId) ?? 1) - 1;
		if (left > 0) this.open.set(agentId, left);
		else {
			this.open.delete(agentId);
			this.pulses.delete(agentId);
		}
	}

	/**
	 * One open stream: says where delivery starts, then sends each event as it
	 * is recorded and a heartbeat when nothing else was sent. It ends when the
	 * client hangs up, the agent loses access, the server stops, or the stream
	 * has been open long enough that the client should open another.
	 */
	private async push(
		owner: Owner,
		wanted: Wanted,
		first: Read,
		/** How often the agent had been woken before the first read. */
		firstPulse: number,
		heartbeatMs: number,
		out: McpStreamOut,
	): Promise<Record<string, unknown>> {
		const { agentId } = owner;
		const stop = AbortSignal.any([out.signal, this.stopping.signal]);
		const deadline = this.now() + this.timing.streamMs;
		let last = this.now();
		const send = (method: string, params: Record<string, unknown>) => {
			out.notify(method, params);
			last = this.now();
		};
		const active = (read: Read) =>
			send("notifications/events/active", {
				cursor: cursorOf(read.start),
				truncated: read.truncated,
				heartbeatMs,
			});
		try {
			let read = first;
			let pulse = firstPulse;
			active(read);
			for (;;) {
				for (const entry of read.events)
					send("notifications/events/event", {
						...occurrenceAs(wanted.definition.name, entry.eventId, entry.event),
						cursor: cursorOf({ epoch: read.epoch, seq: entry.seq }),
					});
				const position = read.position;
				if (stop.aborted || this.now() >= deadline) break;
				if (!read.hasMore) {
					if (this.now() - last >= heartbeatMs)
						send("notifications/events/heartbeat", {
							cursor: cursorOf(position),
						});
					await this.pause(
						agentId,
						Math.min(heartbeatMs - (this.now() - last), this.timing.rereadMs),
						stop,
						pulse,
					);
					if (stop.aborted) break;
				}
				pulse = this.pulses.get(agentId) ?? 0;
				try {
					const permissions = await this.options.permissions(agentId);
					if (
						!permissions ||
						!(await this.options.authorized(owner)) ||
						!mayHearType(wanted.definition.name, wanted.args, permissions)
					) {
						const error = revoked();
						send("notifications/events/terminated", {
							error: {
								code: error.code,
								message: error.message,
								data: error.data,
							},
						});
						break;
					}
					const feed = await this.listen(owner, this.now() + LISTEN - HOUR);
					read = await this.read(
						owner,
						permissions,
						// Only the first read is bounded by age: after it the stream is live.
						{ ...wanted, maxAgeMs: undefined },
						feed,
						position,
						FEED_SIZE,
					);
					// A gap after the stream opened is said, and delivery goes on.
					if (read.truncated) active(read);
				} catch {
					// Storage is unavailable for now. Say so without its details and try again.
					send("notifications/events/error", {
						error: {
							code: RPC.internal,
							message: "MCP Events is temporarily unavailable.",
						},
					});
					read = { ...read, events: [], truncated: false, hasMore: false };
				}
			}
			return {};
		} finally {
			this.release(agentId);
		}
	}

	/**
	 * Waits until the agent has a new event, `ms` pass, or `signal` aborts.
	 * `pulse` is how often the agent had been woken before the last read: an
	 * event recorded since then ends the wait at once.
	 */
	private pause(
		agentId: string,
		ms: number,
		signal: AbortSignal,
		pulse: number,
	) {
		return new Promise<void>((resolve) => {
			const waiting = this.waiters.get(agentId) ?? new Set();
			this.waiters.set(agentId, waiting);
			const done = () => {
				clearTimeout(timer);
				signal.removeEventListener("abort", done);
				waiting.delete(done);
				if (!waiting.size && this.waiters.get(agentId) === waiting)
					this.waiters.delete(agentId);
				resolve();
			};
			const timer = setTimeout(done, Math.max(0, ms));
			signal.addEventListener("abort", done, { once: true });
			waiting.add(done);
			if (signal.aborted || (this.pulses.get(agentId) ?? 0) !== pulse) done();
		});
	}
	/** Tells the agent's open streams that it has a new event. */
	private wake(agentId: string) {
		if (!this.open.has(agentId)) return;
		this.pulses.set(agentId, (this.pulses.get(agentId) ?? 0) + 1);
		for (const done of [...(this.waiters.get(agentId) ?? [])]) done();
	}

	private async subscribe(agent: McpAgent, params: Record<string, unknown>) {
		const wanted = this.wanted(agent, params, ["delivery", "ttlMs"]);
		const delivery = object(params.delivery);
		if (
			delivery.mode !== "webhook" ||
			Object.keys(delivery).some(
				(key) => !["mode", "url", "secret"].includes(key),
			)
		)
			throw invalid();
		const url = callbackUrl(delivery.url);
		const { name } = wanted.definition;
		const id = subscriptionId(agent, url, name, wanted.args);
		const repository = this.options.repository;
		if (!validSecret(delivery.secret)) throw invalid();
		const { secret } = delivery;
		const ttl =
			params.ttlMs === null ? undefined : milliseconds(params.ttlMs, 1);
		const owner = ownerOf(agent);
		if (!(await this.options.authorized(owner)))
			throw new RpcError(RPC.denied, "This agent cannot subscribe.");
		const current = await repository.get(id);
		const now = this.now();
		const live = !!current?.active && current.expiresAt > now;
		if (
			!live &&
			(await repository.agent(owner.agentId)).filter((x) => x.expiresAt > now)
				.length >= MAX_SUBSCRIPTIONS
		)
			throw new RpcError(RPC.exhausted, "Too many event subscriptions.", {
				limit: "subscriptions",
				max: MAX_SUBSCRIPTIONS,
			});
		const expiresAt = now + Math.min(ttl ?? LIFETIME, LIFETIME);
		// Include the secret hash to ensure a replacement key is also proven at the receiver.
		const cacheKey = createHash("sha256")
			.update(
				JSON.stringify([
					owner.workspaceId,
					owner.agentId,
					owner.grantId,
					url,
					secret,
				]),
			)
			.digest("hex");
		const cached = this.verification.get(cacheKey) ?? 0;
		let verifiedUntil =
			current?.active && current.secret === secret
				? Math.max(current.verifiedUntil, cached)
				: cached;
		if (verifiedUntil <= now) {
			await this.options.callback.verify({ id, url, secret }, now);
			// Bound the in-process cache; persistent per-subscription verification survives restarts.
			for (const [key, until] of this.verification)
				if (until <= now) this.verification.delete(key);
			if (this.verification.size >= 1000) this.verification.clear();
			verifiedUntil = now + VERIFY_CACHE;
			this.verification.set(cacheKey, verifiedUntil);
		}
		if (!(await this.options.authorized(owner)))
			throw new RpcError(RPC.denied, "Subscription access was revoked.");
		const feed = await this.listen(owner, expiresAt);
		// A live subscription goes on from where it is: the cursor is where the
		// client stands, at or behind it. A new or lapsed one starts from the
		// cursor, with what the feed still holds after it.
		const replay = live
			? undefined
			: await this.read(
					owner,
					agent.token.permissions,
					wanted,
					feed,
					wanted.from,
					FEED_SIZE,
				);
		const fresh: Subscription = {
			...owner,
			id,
			name,
			arguments: wanted.args,
			url,
			secret,
			expiresAt,
			verifiedUntil,
			active: true,
			queue: (replay?.events ?? []).map((entry) =>
				pending(name, feed.epoch, entry, now),
			),
			seen: (replay?.events ?? []).map((entry) => entry.eventId),
			leaseId: null,
			leaseUntil: 0,
			version: 0,
		};
		const refreshed = { expiresAt, verifiedUntil, secret, active: true };
		const stored = (await repository.insert(fresh))
			? fresh
			: await mutate(repository, id, (kept) =>
					kept.active && kept.expiresAt > now
						? {
								...kept,
								...refreshed,
								gap: false,
								...(kept.secret && kept.secret !== secret
									? {
											previousSecret: kept.secret,
											rotateUntil: now + ROTATION,
										}
									: {}),
							}
						: { ...fresh, version: kept.version },
				);
		// An event recorded after the feed was read and before the subscription
		// was stored reached neither the replay nor the subscription.
		const late =
			!live && stored
				? await this.caughtUp(owner, agent.token.permissions, wanted, feed, id)
				: null;
		const row = late?.row ?? stored;
		if (row?.queue.length) this.catchUp();
		const queue = row?.queue ?? [];
		return {
			id,
			refreshBefore: new Date(expiresAt).toISOString(),
			// Everything up to here was accepted by the receiver or given up on.
			cursor: cursorOf(
				queue.length
					? { epoch: feed.epoch, seq: queue[0].seq - 1 }
					: (replay?.position ?? head(feed)),
			),
			truncated:
				(replay?.truncated ?? false) ||
				(late?.truncated ?? false) ||
				(live && !!current?.gap),
			...(live && row
				? {
						deliveryStatus: {
							active: true,
							lastDeliveryAt: row.lastDeliveryAt
								? new Date(row.lastDeliveryAt).toISOString()
								: null,
							lastError: row.lastError ?? null,
							...(row.failedSince
								? { failedSince: new Date(row.failedSince).toISOString() }
								: {}),
						},
					}
				: {}),
		};
	}

	/**
	 * Queues what the feed recorded since `snapshot` was read, for a
	 * subscription that has just been stored. An event `publish` queued in the
	 * meantime is recognized and not queued twice. `row` is null when nothing
	 * was added; `truncated` says the feed no longer held all of them.
	 */
	private async caughtUp(
		owner: Owner,
		permissions: readonly string[],
		wanted: Wanted,
		snapshot: Feed,
		id: string,
	): Promise<{ row: Subscription | null; truncated: boolean }> {
		const latest = await this.options.feeds.get(owner.agentId);
		// A feed that was replaced in the meantime may have lost what it held.
		if (!latest || latest.epoch !== snapshot.epoch)
			return { row: null, truncated: true };
		if (latest.next === snapshot.next) return { row: null, truncated: false };
		const missed = await this.read(
			owner,
			permissions,
			{ ...wanted, maxAgeMs: undefined },
			latest,
			head(snapshot),
			FEED_SIZE,
		);
		const { truncated } = missed;
		if (!missed.events.length) return { row: null, truncated };
		const now = this.now();
		const row = await mutate(this.options.repository, id, (stored) => {
			if (!stored.active) return null;
			const added = missed.events.filter(
				(entry) =>
					!stored.seen.includes(entry.eventId) &&
					!stored.queue.some((x) => x.event.eventId === entry.eventId),
			);
			if (!added.length) return null;
			return {
				...stored,
				seen: [...stored.seen, ...added.map((entry) => entry.eventId)].slice(
					-1000,
				),
				// In the feed's order, whichever of the two paths queued an event.
				queue: [
					...stored.queue,
					...added.map((entry) =>
						pending(wanted.definition.name, latest.epoch, entry, now),
					),
				].sort((a, b) => a.seq - b.seq),
			};
		});
		return { row, truncated };
	}

	private async unsubscribe(agent: McpAgent, params: Record<string, unknown>) {
		const known = ["name", "arguments", "delivery", "cursor", "ttlMs"];
		if (Object.keys(params).some((key) => !known.includes(key)))
			throw invalid();
		// An event the gateway no longer offers has no subscriptions left to end.
		if (typeof params.name !== "string" || !eventDefinition(params.name))
			throw new RpcError(RPC.notFound, "Unknown event.", { kind: "event" });
		const args = params.arguments ?? {};
		if (!args || typeof args !== "object" || Array.isArray(args))
			throw invalid();
		const delivery = object(params.delivery);
		if (
			(delivery.mode !== undefined && delivery.mode !== "webhook") ||
			Object.keys(delivery).some(
				(key) => !["mode", "url", "secret"].includes(key),
			)
		)
			throw invalid();
		const id = subscriptionId(
			agent,
			callbackUrl(delivery.url),
			params.name,
			args as Record<string, unknown>,
		);
		// Deterministic identity includes the principal; another connection cannot stop this one.
		await mutate(this.options.repository, id, (row) => ({
			...row,
			active: false,
			secret: "",
			previousSecret: undefined,
			rotateUntil: undefined,
			queue: [],
			leaseId: null,
			leaseUntil: 0,
		}));
		return {};
	}

	/**
	 * Something happened that this agent is told of. It is recorded when one
	 * of the agent's clients listens, which wakes its open streams, and queued
	 * for each of its webhook subscriptions that asked for it. An event
	 * reported twice under the same key is recorded once.
	 */
	async publish(
		workspaceId: string,
		agentId: string,
		notice: AgentNotice,
	): Promise<void> {
		if (this.closing || !isCatalogEvent(notice.event)) return;
		const now = this.now();
		const id = eventId(agentId, notice.key);
		const listening = (feed: Feed | null): feed is Feed =>
			!!feed && feed.workspaceId === workspaceId && feed.listenUntil > now;
		const added = await mutateFeed(this.options.feeds, agentId, (current) =>
			listening(current)
				? appended(current, id, notice.event, {
						addressed: notice.addressed,
						unless: notice.unless && eventId(agentId, notice.unless),
					})
				: null,
		);
		// An event reported again is already in the feed. Its subscriptions are
		// still looked at: the first report may have failed before reaching them.
		const feed = added ?? (await this.options.feeds.get(agentId));
		if (!listening(feed)) return;
		const recorded = feed.events.find((entry) => entry.eventId === id);
		if (!recorded) return;
		if (added) this.wake(agentId);
		// Filters apply to the event as it was recorded, which is what is sent:
		// a second report under the same key can word it otherwise.
		let queued = false;
		for (const row of await this.options.repository.agent(agentId)) {
			if (
				row.expiresAt <= now ||
				!matches(row.name, row.arguments, recorded, feed.seen)
			)
				continue;
			const entry = pending(row.name, feed.epoch, recorded, now);
			const updated = await mutate(
				this.options.repository,
				row.id,
				(current) => {
					if (
						!current.active ||
						current.expiresAt <= now ||
						current.seen.includes(id) ||
						current.queue.some((x) => x.event.eventId === id)
					)
						return null;
					// A full queue leaves the event out; the next refresh says so.
					if (current.queue.length >= QUEUE_SIZE)
						return current.gap ? null : { ...current, gap: true };
					return {
						...current,
						seen: [...current.seen, id].slice(-1000),
						queue: [...current.queue, entry],
					};
				},
			);
			queued ||= !!updated?.queue.length;
		}
		if (queued) this.catchUp();
	}

	/** Agents with a client that listens: of one workspace, or of every workspace. */
	listeners(workspaceId: string | null): Promise<string[]> {
		return this.options.feeds.listening(workspaceId, this.now());
	}

	/**
	 * Until when the agent's events are recorded for a client, or null when no
	 * client listened lately; and how many callback subscriptions it has.
	 */
	async status(
		agentId: string,
	): Promise<{ listenUntil: number | null; subscriptions: number }> {
		const now = this.now();
		const [feed, rows] = await Promise.all([
			this.options.feeds.get(agentId),
			this.options.repository.agent(agentId),
		]);
		return {
			listenUntil: feed && feed.listenUntil > now ? feed.listenUntil : null,
			subscriptions: rows.filter((row) => row.expiresAt > now).length,
		};
	}

	catchUp() {
		if (this.closing || this.working.size) return;
		void this.sweep().catch(() => {});
	}
	async sweep(maxPerSubscription = 50) {
		if (this.closing) return;
		// Maintenance sweeps must drain before close() releases MongoDB too.
		const work = this.sweepBatch(maxPerSubscription);
		this.working.add(work);
		try {
			await work;
		} finally {
			this.working.delete(work);
		}
	}
	private async sweepBatch(maxPerSubscription: number) {
		const due = await this.options.repository.due(this.now());
		await Promise.all(
			due.map(async (row) => {
				for (
					let count = 0;
					count < maxPerSubscription && !this.closing;
					count++
				) {
					await this.deliver(row.id);
					const current = await this.options.repository.get(row.id);
					if (
						!current?.active ||
						!current.queue.length ||
						current.queue[0].dueAt > this.now() ||
						current.leaseUntil > this.now()
					)
						break;
				}
			}),
		);
	}
	private async deliver(id: string) {
		const leaseId = randomUUID();
		const held = await mutate(this.options.repository, id, (row) => {
			if (
				!row.active ||
				!row.queue.length ||
				row.queue[0].dueAt > this.now() ||
				row.leaseUntil > this.now()
			)
				return null;
			return {
				...row,
				leaseId,
				leaseUntil: this.now() + 60_000,
				queue: [
					{ ...row.queue[0], attempts: row.queue[0].attempts + 1 },
					...row.queue.slice(1),
				],
			};
		});
		if (!held) return;
		let status = 0;
		let failure: DeliveryError | null = null;
		let authorized: boolean | undefined;
		/** Whether the agent may still be told of this event. */
		let holds = true;
		const first = held.queue[0];
		/** The agent's grants now, and whether this event still holds for it. */
		const stillHolds = async () => {
			// An event queued by an earlier version, of a type no longer offered,
			// is dropped rather than sent in a shape nobody subscribed to.
			if (!eventDefinition(first.event.name)) return false;
			const permissions = await this.options.permissions(held.agentId);
			return (
				!!permissions &&
				(await this.holds(held, permissions, wakeEvent(first.event)))
			);
		};
		try {
			authorized =
				held.expiresAt > this.now() && (await this.options.authorized(held));
			if (authorized) holds = await stillHolds();
			if (authorized && holds && first.attempts <= BACKOFF.length + 1) {
				status = (
					await this.options.callback.post(
						held,
						first.event.eventId,
						JSON.stringify(first.event),
						this.now(),
						false,
						async () => {
							const current = await this.options.repository.get(id);
							return (
								!this.closing &&
								current?.active === true &&
								current.leaseId === leaseId &&
								current.expiresAt > this.now() &&
								current.secret === held.secret &&
								(await this.options.authorized(current))
							);
						},
					)
				).status;
			}
		} catch (error) {
			/* Only a category and the attempt count are persisted, never error text. */
			failure =
				error instanceof RpcError && error.data?.reason === "timeout"
					? "timeout"
					: "connection_refused";
		}
		if (status >= 500) failure = "http_5xx";
		else if (status >= 300) failure = "http_4xx";
		// Access was taken away while the subscription still ran: tell the
		// receiver once that it ended. Nothing else is owed to it.
		if (authorized === false && held.expiresAt > this.now())
			await this.terminated(held).catch(() => {});
		await mutate(this.options.repository, id, (row) => {
			if (row.leaseId !== leaseId) return null;
			const base = { ...row, leaseId: null, leaseUntil: 0 };
			if (authorized === false || row.expiresAt <= this.now())
				return {
					...base,
					active: false,
					secret: "",
					previousSecret: undefined,
					queue: [],
				};
			const noted: Subscription =
				status >= 200 && status < 300
					? {
							...base,
							lastDeliveryAt: this.now(),
							lastError: null,
							failedSince: undefined,
						}
					: failure
						? {
								...base,
								lastError: failure,
								failedSince: base.failedSince ?? this.now(),
							}
						: base;
			// 410 and 413 refuse this event alone, as every other answer that is
			// not worth another try does. The subscription goes on.
			const retry =
				holds &&
				(status === 0 || status === 408 || status === 429 || status >= 500);
			const delay = BACKOFF[first.attempts - 1];
			// By id, not by place: an earlier event may have been queued ahead of
			// this one while it was being sent.
			const sent = (x: Pending) => x.event.eventId === first.event.eventId;
			if (!retry || delay === undefined)
				return { ...noted, queue: row.queue.filter((x) => !sent(x)) };
			return {
				...noted,
				queue: row.queue.map((x) =>
					sent(x) ? { ...x, dueAt: this.now() + delay } : x,
				),
			};
		});
	}
	/** One signed POST that says the subscription ended. It is not retried. */
	private async terminated(subscription: Subscription) {
		const error = revoked();
		await this.options.callback.post(
			subscription,
			`msg_terminated_${randomBytes(16).toString("hex")}`,
			JSON.stringify({
				type: "terminated",
				error: { code: error.code, message: error.message, data: error.data },
			}),
			this.now(),
		);
	}
	async idle() {
		while (this.working.size) await Promise.allSettled([...this.working]);
	}
	/** Ends open streams, each with its last frame, and waits for deliveries. */
	async close() {
		this.closing = true;
		this.stopping.abort();
		await Promise.allSettled([...this.streaming]);
		await this.idle();
	}
}

const ownerOf = (agent: McpAgent): Owner => ({
	workspaceId: agent.workspace.id,
	agentId: agent.token.id,
	...(agent.grantId ? { grantId: agent.grantId } : {}),
});

/** An event as it waits in a subscription's queue, with the position after it. */
function pending(
	/** The event the subscription named. */
	name: string,
	epoch: string,
	{ seq, eventId: id, event }: FeedEvent,
	dueAt: number,
): Pending {
	return {
		event: {
			...occurrenceAs(name, id, event),
			cursor: cursorOf({ epoch, seq }),
		},
		seq,
		attempts: 0,
		dueAt,
	};
}

/** The callback failure codes of the design sketch, which `callback.ts` raises. */
const SKETCH_CALLBACK = -32015;
/**
 * An error in the numbering the client's protocol version expects. The
 * extension's codes belong to 2026-07-28; a client that opened with
 * `initialize` gets the JSON-RPC and sketch codes it already reads.
 */
function eraError(error: RpcError, modern: boolean): RpcError {
	const reason = error.data?.reason;
	if (modern) {
		if (error.code === RPC.forbidden)
			return new RpcError(RPC.denied, error.message, error.data);
		if (error.code !== SKETCH_CALLBACK) return error;
		if (reason === "invalid_url")
			return invalid("delivery.url must be a public https URL.");
		return new RpcError(RPC.callback, error.message, {
			reason:
				reason === "challenge_failed" || reason === "timeout"
					? reason
					: "connection_refused",
		});
	}
	switch (error.code) {
		case RPC.notFound:
		case RPC.unsupported:
			return new RpcError(RPC.invalidParams, error.message);
		case RPC.denied:
			return new RpcError(RPC.forbidden, error.message);
		case RPC.exhausted:
			return new RpcError(RPC.internal, error.message);
		default:
			return error;
	}
}
