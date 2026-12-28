import type { AgentWakeEvent } from "@autonomo.us/common";
import { AGENT_NOTIFICATION_LIMITS } from "@autonomo.us/common";
import type { Filter } from "mongodb";
import {
	controlPlaneConnection,
	isDuplicateKey,
	type MongoConnection,
} from "../mongo.js";

/** One notice kept for one agent. Times are epoch milliseconds. */
export type InboxItem = {
	workspaceId: string;
	agentId: string;
	/** The id of the event, which MCP Events gives it too. */
	eventId: string;
	event: AgentWakeEvent;
	recordedAt: number;
	/** When the agent read it, or null while it did not. */
	readAt: number | null;
};
/** What an event is about: a `card.*` event its card, a `thread.*` event its thread. */
export type InboxAbout = { cardId?: string; threadId?: string };
/** Which unread notices a read marker covers; every condition holds at once. */
export type InboxFilter = InboxAbout & {
	ids?: readonly string[];
	/** Only what was recorded up to this time. */
	before?: number;
};
export type InboxQuery = InboxAbout & {
	unread: boolean;
	limit: number;
	/** Only what comes after this item in the order of the list. */
	after?: Pick<InboxItem, "recordedAt" | "eventId">;
};

export interface InboxRepository {
	/** False when the agent already has this event. */
	insert(item: InboxItem): Promise<boolean>;
	has(agentId: string, eventId: string): Promise<boolean>;
	/** The unread notices, oldest first; or all of them, newest first. */
	list(agentId: string, query: InboxQuery): Promise<InboxItem[]>;
	/** Marks the unread notices that match as read, and says how many. */
	markRead(agentId: string, filter: InboxFilter, at: number): Promise<number>;
	unread(agentId: string): Promise<{ count: number; oldest: number | null }>;
}

/** Notices the memory repository keeps for one agent. */
const MEMORY_KEPT = 1000;

const about = (event: AgentWakeEvent, { cardId, threadId }: InboxAbout) =>
	(cardId === undefined ||
		(event.type.startsWith("card.") &&
			(event as { cardId?: string }).cardId === cardId)) &&
	(threadId === undefined ||
		(event.type.startsWith("thread.") &&
			(event as { threadId?: string }).threadId === threadId));
const oldestFirst = (
	a: Pick<InboxItem, "recordedAt" | "eventId">,
	b: Pick<InboxItem, "recordedAt" | "eventId">,
) =>
	a.recordedAt - b.recordedAt ||
	(a.eventId < b.eventId ? -1 : a.eventId > b.eventId ? 1 : 0);

/** Kept in process memory, until restart. */
export class MemoryInboxRepository implements InboxRepository {
	private readonly agents = new Map<string, Map<string, InboxItem>>();
	private of(agentId: string) {
		return [...(this.agents.get(agentId)?.values() ?? [])];
	}
	async insert(item: InboxItem) {
		const items = this.agents.get(item.agentId) ?? new Map<string, InboxItem>();
		if (items.has(item.eventId)) return false;
		items.set(item.eventId, structuredClone(item));
		this.agents.set(item.agentId, items);
		for (const id of [...items.keys()].slice(0, -MEMORY_KEPT)) items.delete(id);
		return true;
	}
	async has(agentId: string, eventId: string) {
		return this.agents.get(agentId)?.has(eventId) ?? false;
	}
	async list(agentId: string, { unread, limit, after, ...which }: InboxQuery) {
		const order = unread ? 1 : -1;
		const found = this.of(agentId)
			.filter(
				(item) =>
					(!unread || item.readAt === null) &&
					(!after || oldestFirst(item, after) * order > 0) &&
					about(item.event, which),
			)
			.sort((a, b) => oldestFirst(a, b) * order);
		return structuredClone(found.slice(0, limit));
	}
	async markRead(
		agentId: string,
		{ ids, before, ...which }: InboxFilter,
		at: number,
	) {
		let marked = 0;
		for (const item of this.of(agentId))
			if (
				item.readAt === null &&
				(!ids || ids.includes(item.eventId)) &&
				(before === undefined || item.recordedAt <= before) &&
				about(item.event, which)
			) {
				item.readAt = at;
				marked++;
			}
		return marked;
	}
	async unread(agentId: string) {
		const items = this.of(agentId).filter((item) => item.readAt === null);
		return {
			count: items.length,
			oldest: items.length
				? Math.min(...items.map((item) => item.recordedAt))
				: null,
		};
	}
}

export const AGENT_INBOX_COLLECTION = "gateway_agent_inbox";
type Document = Omit<InboxItem, "recordedAt" | "readAt"> & {
	/** `<agentId>:<eventId>`, so an event is kept once however often it is reported. */
	_id: string;
	recordedAt: Date;
	readAt: Date | null;
	purgeAt: Date;
};
const KEPT_MS = AGENT_NOTIFICATION_LIMITS.retentionDays * 86_400_000;
const idOf = (agentId: string, eventId: string) => `${agentId}:${eventId}`;
/** The conditions of `about`, for a query. Values are matched as they are. */
const aboutQuery = ({ cardId, threadId }: InboxAbout): Filter<Document>[] => [
	...(cardId === undefined
		? []
		: [{ "event.type": /^card\./, "event.cardId": { $eq: cardId } }]),
	...(threadId === undefined
		? []
		: [{ "event.type": /^thread\./, "event.threadId": { $eq: threadId } }]),
];
const all = (...conditions: Filter<Document>[]): Filter<Document> => ({
	$and: conditions,
});

/** On the shared control-plane connection. MongoDB deletes old notices itself. */
export class MongoInboxRepository implements InboxRepository {
	private readonly mongo: MongoConnection;
	private indexed?: Promise<unknown>;
	constructor(mongo: string | MongoConnection) {
		this.mongo =
			typeof mongo === "string" ? controlPlaneConnection(mongo) : mongo;
	}
	private async items() {
		const items = this.mongo.collection<Document>(AGENT_INBOX_COLLECTION);
		this.indexed ??= items
			.createIndexes([
				{
					key: { agentId: 1, readAt: 1, recordedAt: 1, eventId: 1 },
					name: "agent_unread",
				},
				{
					key: { agentId: 1, recordedAt: -1, eventId: -1 },
					name: "agent_latest",
				},
				{ key: { purgeAt: 1 }, name: "purge", expireAfterSeconds: 0 },
			])
			.catch((error) => {
				this.indexed = undefined;
				throw error;
			});
		await this.indexed;
		return items;
	}
	async insert({ recordedAt, readAt, ...item }: InboxItem) {
		try {
			await (await this.items()).insertOne({
				...item,
				_id: idOf(item.agentId, item.eventId),
				recordedAt: new Date(recordedAt),
				readAt: readAt === null ? null : new Date(readAt),
				purgeAt: new Date(recordedAt + KEPT_MS),
			});
			return true;
		} catch (error) {
			if (isDuplicateKey(error)) return false;
			throw error;
		}
	}
	async has(agentId: string, eventId: string) {
		return !!(await (
			await this.items()
		).findOne(
			{ _id: { $eq: idOf(agentId, eventId) } },
			{ projection: { _id: 1 } },
		));
	}
	async list(agentId: string, { unread, limit, after, ...which }: InboxQuery) {
		const order = unread ? 1 : -1;
		const past = unread ? "$gt" : "$lt";
		const from = after && new Date(after.recordedAt);
		const found = await (await this.items())
			.find(
				all(
					{ agentId: { $eq: agentId } },
					...(unread ? [{ readAt: null }] : []),
					...(after && from
						? [
								{
									$or: [
										{ recordedAt: { [past]: from } },
										{ recordedAt: from, eventId: { [past]: after.eventId } },
									],
								} as Filter<Document>,
							]
						: []),
					...aboutQuery(which),
				),
			)
			.sort({ recordedAt: order, eventId: order })
			.limit(limit)
			.toArray();
		return found.map(
			({ _id, purgeAt: _purgeAt, recordedAt, readAt, ...item }): InboxItem => ({
				...item,
				recordedAt: recordedAt.getTime(),
				readAt: readAt?.getTime() ?? null,
			}),
		);
	}
	async markRead(
		agentId: string,
		{ ids, before, ...which }: InboxFilter,
		at: number,
	) {
		const { modifiedCount } = await (await this.items()).updateMany(
			all(
				{ agentId: { $eq: agentId }, readAt: null },
				...(ids ? [{ _id: { $in: ids.map((id) => idOf(agentId, id)) } }] : []),
				...(before === undefined
					? []
					: [{ recordedAt: { $lte: new Date(before) } }]),
				...aboutQuery(which),
			),
			{ $set: { readAt: new Date(at) } },
		);
		return modifiedCount;
	}
	async unread(agentId: string) {
		const items = await this.items();
		const which = { agentId: { $eq: agentId }, readAt: null };
		const [count, first] = await Promise.all([
			items.countDocuments(which),
			items.findOne(which, {
				sort: { recordedAt: 1 },
				projection: { recordedAt: 1 },
			}),
		]);
		return { count, oldest: first?.recordedAt.getTime() ?? null };
	}
}
