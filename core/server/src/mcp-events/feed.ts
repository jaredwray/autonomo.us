import { randomBytes } from "node:crypto";
import type { AgentWakeEvent } from "@autonomo.us/common";
import type { MongoConnection } from "../mongo.js";
import { isDuplicateKey } from "../mongo.js";

/** One event in an agent's feed, at its position. */
export type FeedEvent = {
	seq: number;
	eventId: string;
	event: AgentWakeEvent;
} & FeedNote;
/** How an event reached the feed, for the event that covers all the others. */
export type FeedNote = {
	/** It went to the agent by name, not to every agent that follows such events. */
	addressed?: true;
	/** The id of an event that says the same and more. */
	unless?: string;
};

/**
 * What happened to one agent lately, for the MCP clients that listen for it.
 * A feed exists while some client listens: a poll, an open stream, or a
 * webhook subscription keeps it until `listenUntil`. Events are numbered from
 * 1 in the order they were recorded, and the oldest are dropped once the feed
 * is full. `epoch` changes when a feed starts over, so a position from an
 * earlier feed is recognized as one that cannot be resumed.
 */
export type Feed = {
	agentId: string;
	workspaceId: string;
	epoch: string;
	/** The number the next event gets. */
	next: number;
	events: FeedEvent[];
	/** Ids of recent events, to recognize one that is reported twice. */
	seen: string[];
	/** Epoch milliseconds. */
	listenUntil: number;
	version: number;
};

/** Events a feed keeps. A client further behind is told that it missed some. */
export const FEED_SIZE = 256;
const SEEN = 1000;

export interface FeedRepository {
	get(agentId: string): Promise<Feed | null>;
	insert(feed: Feed): Promise<boolean>;
	replace(feed: Feed, version: number): Promise<boolean>;
	/** Agents with a feed someone listens to: of one workspace, or of all. */
	listening(workspaceId: string | null, now: number): Promise<string[]>;
}

/** Test adapter; production offers events only with MongoDB. */
export class MemoryFeedRepository implements FeedRepository {
	private rows = new Map<string, Feed>();
	async get(agentId: string) {
		return structuredClone(this.rows.get(agentId) ?? null);
	}
	async insert(feed: Feed) {
		if (this.rows.has(feed.agentId)) return false;
		this.rows.set(feed.agentId, structuredClone(feed));
		return true;
	}
	async replace(feed: Feed, version: number) {
		if (this.rows.get(feed.agentId)?.version !== version) return false;
		this.rows.set(feed.agentId, structuredClone(feed));
		return true;
	}
	async listening(workspaceId: string | null, now: number) {
		return [...this.rows.values()]
			.filter(
				(feed) =>
					feed.listenUntil > now &&
					(workspaceId === null || feed.workspaceId === workspaceId),
			)
			.map((feed) => feed.agentId);
	}
}

export const FEEDS_COLLECTION = "gateway_mcp_event_feeds";
type Document = Feed & { _id: string; purgeAt: Date };
/** A feed nobody listens to is deleted a day after it lapsed. */
const purgeAt = (feed: Feed) => new Date(feed.listenUntil + 86_400_000);
export class MongoFeedRepository implements FeedRepository {
	private indexed?: Promise<unknown>;
	constructor(private readonly mongo: MongoConnection) {}
	private async collection() {
		const collection = this.mongo.collection<Document>(FEEDS_COLLECTION);
		this.indexed ??= collection
			.createIndexes([
				{ key: { purgeAt: 1 }, name: "expiry_cleanup", expireAfterSeconds: 0 },
				{ key: { workspaceId: 1, listenUntil: 1 }, name: "listening" },
			])
			.catch((error) => {
				this.indexed = undefined;
				throw error;
			});
		await this.indexed;
		return collection;
	}
	async get(agentId: string) {
		const document = await (await this.collection()).findOne({
			_id: { $eq: agentId },
		});
		return document ? feed(document) : null;
	}
	async insert(value: Feed) {
		try {
			await (await this.collection()).insertOne({
				...value,
				_id: value.agentId,
				purgeAt: purgeAt(value),
			});
			return true;
		} catch (error) {
			if (isDuplicateKey(error)) return false;
			throw error;
		}
	}
	async replace(value: Feed, version: number) {
		return (
			(
				await (
					await this.collection()
				).replaceOne(
					{ _id: { $eq: value.agentId }, version },
					{ ...value, purgeAt: purgeAt(value) },
				)
			).matchedCount > 0
		);
	}
	async listening(workspaceId: string | null, now: number) {
		return (
			await (
				await this.collection()
			)
				.find(
					{
						...(workspaceId === null
							? {}
							: { workspaceId: { $eq: workspaceId } }),
						listenUntil: { $gt: now },
					},
					{ projection: { _id: 1 } },
				)
				.toArray()
		).map((document) => document._id);
	}
}
function feed({ _id, purgeAt: _purgeAt, ...value }: Document): Feed {
	return value;
}

export function newFeed(
	agentId: string,
	workspaceId: string,
	listenUntil: number,
): Feed {
	return {
		agentId,
		workspaceId,
		epoch: randomBytes(9).toString("base64url"),
		next: 1,
		events: [],
		seen: [],
		listenUntil,
		version: 0,
	};
}

/** Changes a feed with compare-and-set; null when it is gone or left alone. */
export async function mutateFeed(
	repository: FeedRepository,
	agentId: string,
	change: (feed: Feed) => Feed | null,
): Promise<Feed | null> {
	for (let i = 0; i < 12; i++) {
		const current = await repository.get(agentId);
		if (!current) return null;
		const next = change(current);
		if (!next) return null;
		next.version = current.version + 1;
		if (await repository.replace(next, current.version)) return next;
	}
	throw new Error("MCP event storage contention");
}

/** The feed with one more event, or null when it already holds that event. */
export function appended(
	feed: Feed,
	eventId: string,
	event: AgentWakeEvent,
	{ addressed, unless }: FeedNote = {},
): Feed | null {
	if (feed.seen.includes(eventId)) return null;
	return {
		...feed,
		next: feed.next + 1,
		events: [
			...feed.events,
			{
				seq: feed.next,
				eventId,
				event,
				...(addressed ? { addressed } : {}),
				...(unless ? { unless } : {}),
			},
		].slice(-FEED_SIZE),
		seen: [...feed.seen, eventId].slice(-SEEN),
	};
}

/** A place in a feed: everything up to and including `seq` was read. */
export type Position = { epoch: string; seq: number };

/** The opaque string a client keeps for a position. */
export function cursorOf(position: Position): string {
	return Buffer.from(`1.${position.epoch}.${position.seq}`).toString(
		"base64url",
	);
}

/** The position a cursor names, or null when it is not one of ours. */
export function positionOf(cursor: string): Position | null {
	const match = /^1\.([A-Za-z0-9_-]{1,32})\.(\d{1,15})$/.exec(
		Buffer.from(cursor, "base64url").toString(),
	);
	return match ? { epoch: match[1], seq: Number(match[2]) } : null;
}

/** The position after everything the feed holds now. */
export const head = (feed: Feed): Position => ({
	epoch: feed.epoch,
	seq: feed.next - 1,
});

export type Scan = {
	/** Where reading began: the position given, or the nearest one the feed can still serve. */
	start: Position;
	/** The events after the position that were asked for, oldest first. */
	events: FeedEvent[];
	/** Where the client stands after them. */
	position: Position;
	/** Events after the position were skipped: dropped, too old, or of a feed that started over. */
	truncated: boolean;
	/** The feed holds more that was asked for than `limit` allowed. */
	hasMore: boolean;
};

/**
 * Reads a feed from a position. `wanted` picks the events the subscription
 * asked for; `floor` leaves out the ones that happened before it (epoch
 * milliseconds). A null position, or one this feed cannot resume, starts from
 * now.
 */
export function scan(
	feed: Feed,
	from: Position | null,
	wanted: (entry: FeedEvent) => boolean,
	limit: number,
	floor = Number.NEGATIVE_INFINITY,
): Scan {
	const now = head(feed);
	if (!from || from.epoch !== feed.epoch || from.seq > now.seq)
		return {
			start: now,
			events: [],
			position: now,
			truncated: !!from,
			hasMore: false,
		};
	const oldest = feed.events[0]?.seq ?? feed.next;
	let truncated = from.seq + 1 < oldest;
	const start = { epoch: feed.epoch, seq: Math.max(from.seq, oldest - 1) };
	const events: FeedEvent[] = [];
	let seq = start.seq;
	for (const entry of feed.events) {
		if (entry.seq <= from.seq || !wanted(entry)) continue;
		if (Date.parse(entry.event.at) < floor) {
			truncated = true;
			continue;
		}
		if (events.length >= limit)
			return {
				start,
				events,
				position: { epoch: feed.epoch, seq },
				truncated,
				hasMore: true,
			};
		events.push(entry);
		seq = entry.seq;
	}
	return { start, events, position: now, truncated, hasMore: false };
}
