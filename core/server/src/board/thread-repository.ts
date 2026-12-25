import {
	BOARD_THREAD_LIMITS,
	type BoardActor,
	type BoardThreadMessage,
	type BoardThreadParticipant,
} from "@autonomo.us/common";
import { isDuplicateKey, type MongoConnection } from "../mongo.js";
import { BOARD_COUNTERS_COLLECTION } from "./repository.js";

export const BOARD_THREADS_COLLECTION = "workspace_board_threads";
export const BOARD_THREAD_READS_COLLECTION = "workspace_board_thread_reads";

/**
 * A thread as it is stored: its messages embedded, oldest first, and what
 * the board lists worked out when it is saved, so a list needs no messages.
 */
export type StoredThread = {
	workspaceId: string;
	id: string;
	number: number;
	cardId: string | null;
	subject: string;
	status: "open" | "resolved";
	createdBy: BoardActor;
	createdAt: string;
	updatedAt: string;
	resolved: { by: BoardActor; at: string; note?: string } | null;
	participants: BoardThreadParticipant[];
	/** `agent:<id>` and `user:<id>` of the participants, for queries. */
	participantKeys: string[];
	messages: BoardThreadMessage[];
	messageCount: number;
	lastMessage: {
		seq: number;
		at: string;
		by: BoardActor;
		preview: string;
	} | null;
	/** Agents wait for a person: see `BOARD_THREAD_LIMITS.agentTurns`. */
	paused: boolean;
	/** The seq a person continued the thread at; agent turns count from it. */
	continuedSeq: number;
	revision: number;
};
/** A thread without its messages, as a list shows it. */
export type StoredThreadSummary = Omit<StoredThread, "messages">;
export type ThreadFilter = {
	status?: "open" | "resolved";
	cardId?: string;
	/** `agent:<id>` or `user:<id>`: only threads they are in. */
	participant?: string;
};

export interface BoardThreadRepository {
	/** The next thread number in a workspace: 1, 2, 3, and never one given before. */
	nextNumber(workspaceId: string): Promise<number>;
	/** False when a thread with that number is already there. */
	insert(thread: StoredThread): Promise<boolean>;
	get(workspaceId: string, number: number): Promise<StoredThread | null>;
	/** Replaces the thread while it still has revision `expected`. */
	save(thread: StoredThread, expected: number): Promise<boolean>;
	/** Latest first, at most `limit`; null lists them all. */
	list(
		workspaceId: string,
		filter: ThreadFilter,
		limit?: number | null,
	): Promise<StoredThreadSummary[]>;
	countOpen(
		workspaceId: string,
		filter: { cardId?: string; createdBy?: string },
	): Promise<number>;
	deleteByCard(workspaceId: string, cardId: string): Promise<void>;
	/** The latest seq `reader` has read in each thread; a missing one is 0. */
	cursors(
		workspaceId: string,
		reader: string,
		numbers: number[],
	): Promise<Map<number, number>>;
	/** Moves `reader`'s cursor forward to `seq`; never back. */
	markRead(
		workspaceId: string,
		reader: string,
		number: number,
		seq: number,
	): Promise<void>;
}

/** `agent:<id>` or `user:<id>`: how a participant or a reader is keyed. */
export const actorKey = (actor: { kind: string; id: string }) =>
	`${actor.kind}:${actor.id}`;
const key = (workspaceId: string, number: number) =>
	JSON.stringify([workspaceId, number]);
const readKey = (workspaceId: string, reader: string, number: number) =>
	JSON.stringify([workspaceId, reader, number]);
const counterKey = (workspaceId: string) =>
	JSON.stringify(["threads", workspaceId]);
const summary = ({
	messages: _messages,
	...rest
}: StoredThread): StoredThreadSummary => rest;
const latest = (a: StoredThreadSummary, b: StoredThreadSummary) =>
	b.updatedAt.localeCompare(a.updatedAt) || b.number - a.number;
const creatorKey = (thread: StoredThreadSummary) => actorKey(thread.createdBy);

function matches(thread: StoredThreadSummary, filter: ThreadFilter) {
	return (
		(!filter.status || thread.status === filter.status) &&
		(filter.cardId === undefined || thread.cardId === filter.cardId) &&
		(!filter.participant || thread.participantKeys.includes(filter.participant))
	);
}

/** Lasts until the API restarts. */
export class MemoryBoardThreadRepository implements BoardThreadRepository {
	private readonly threads = new Map<string, StoredThread>();
	private readonly counters = new Map<string, number>();
	private readonly reads = new Map<string, number>();
	async nextNumber(workspaceId: string) {
		const next = (this.counters.get(workspaceId) ?? 0) + 1;
		this.counters.set(workspaceId, next);
		return next;
	}
	async insert(thread: StoredThread) {
		const id = key(thread.workspaceId, thread.number);
		if (this.threads.has(id)) return false;
		this.threads.set(id, structuredClone(thread));
		return true;
	}
	async get(workspaceId: string, number: number) {
		return structuredClone(this.threads.get(key(workspaceId, number)) ?? null);
	}
	async save(thread: StoredThread, expected: number) {
		const id = key(thread.workspaceId, thread.number);
		if (this.threads.get(id)?.revision !== expected) return false;
		this.threads.set(id, structuredClone(thread));
		return true;
	}
	private in(workspaceId: string) {
		return [...this.threads.values()]
			.filter((thread) => thread.workspaceId === workspaceId)
			.map(summary);
	}
	async list(
		workspaceId: string,
		filter: ThreadFilter,
		limit: number | null = BOARD_THREAD_LIMITS.listed,
	) {
		return structuredClone(
			this.in(workspaceId)
				.filter((thread) => matches(thread, filter))
				.sort(latest)
				.slice(0, limit ?? undefined),
		);
	}
	async countOpen(
		workspaceId: string,
		filter: { cardId?: string; createdBy?: string },
	) {
		return this.in(workspaceId).filter(
			(thread) =>
				thread.status === "open" &&
				(filter.cardId === undefined || thread.cardId === filter.cardId) &&
				(!filter.createdBy || creatorKey(thread) === filter.createdBy),
		).length;
	}
	async deleteByCard(workspaceId: string, cardId: string) {
		for (const [id, thread] of this.threads)
			if (thread.workspaceId === workspaceId && thread.cardId === cardId)
				this.threads.delete(id);
	}
	async cursors(workspaceId: string, reader: string, numbers: number[]) {
		return new Map(
			numbers.map((number) => [
				number,
				this.reads.get(readKey(workspaceId, reader, number)) ?? 0,
			]),
		);
	}
	async markRead(
		workspaceId: string,
		reader: string,
		number: number,
		seq: number,
	) {
		const id = readKey(workspaceId, reader, number);
		this.reads.set(id, Math.max(this.reads.get(id) ?? 0, seq));
	}
}

type ThreadDocument = StoredThread & { _id: string };
type ReadDocument = {
	_id: string;
	workspaceId: string;
	reader: string;
	number: number;
	seq: number;
};

export class MongoBoardThreadRepository implements BoardThreadRepository {
	constructor(private readonly mongo: MongoConnection) {}
	private threads() {
		return this.mongo.collection<ThreadDocument>(BOARD_THREADS_COLLECTION);
	}
	private reads() {
		return this.mongo.collection<ReadDocument>(BOARD_THREAD_READS_COLLECTION);
	}
	private counters() {
		return this.mongo.collection<{ _id: string; next: number }>(
			BOARD_COUNTERS_COLLECTION,
		);
	}
	private indexes?: Promise<unknown>;
	private ready() {
		this.indexes ??= Promise.all([
			this.threads().createIndex({ workspaceId: 1, status: 1, updatedAt: -1 }),
			this.threads().createIndex({ workspaceId: 1, cardId: 1, status: 1 }),
			this.threads().createIndex({
				workspaceId: 1,
				participantKeys: 1,
				status: 1,
			}),
			this.reads().createIndex({ workspaceId: 1, reader: 1, number: 1 }),
		]).catch((error) => {
			this.indexes = undefined;
			throw error;
		});
		return this.indexes;
	}
	async nextNumber(workspaceId: string) {
		const counter = await this.counters().findOneAndUpdate(
			{ _id: { $eq: counterKey(workspaceId) } },
			{ $inc: { next: 1 } },
			{ upsert: true, returnDocument: "after" },
		);
		if (!counter) throw new Error("The board could not number a thread.");
		return counter.next;
	}
	async insert(thread: StoredThread) {
		await this.ready();
		try {
			await this.threads().insertOne({
				...thread,
				_id: key(thread.workspaceId, thread.number),
			});
			return true;
		} catch (error) {
			if (isDuplicateKey(error)) return false;
			throw error;
		}
	}
	async get(workspaceId: string, number: number) {
		return this.threads().findOne(
			{
				_id: { $eq: key(workspaceId, number) },
				workspaceId: { $eq: workspaceId },
			},
			{ projection: { _id: 0 } },
		);
	}
	async save(thread: StoredThread, expected: number) {
		const result = await this.threads().replaceOne(
			{
				_id: { $eq: key(thread.workspaceId, thread.number) },
				workspaceId: { $eq: thread.workspaceId },
				revision: { $eq: expected },
			},
			thread,
		);
		return result.matchedCount === 1;
	}
	async list(
		workspaceId: string,
		filter: ThreadFilter,
		limit: number | null = BOARD_THREAD_LIMITS.listed,
	) {
		await this.ready();
		return this.threads()
			.find<StoredThreadSummary>(
				{
					workspaceId: { $eq: workspaceId },
					...(filter.status ? { status: { $eq: filter.status } } : {}),
					...(filter.cardId === undefined
						? {}
						: { cardId: { $eq: filter.cardId } }),
					...(filter.participant
						? { participantKeys: { $eq: filter.participant } }
						: {}),
				},
				{ projection: { _id: 0, messages: 0 } },
			)
			.sort({ updatedAt: -1, number: -1 })
			.limit(limit ?? 0)
			.toArray();
	}
	async countOpen(
		workspaceId: string,
		filter: { cardId?: string; createdBy?: string },
	) {
		await this.ready();
		const creator = filter.createdBy
			? /^(agent|user|system):(.+)$/.exec(filter.createdBy)
			: null;
		return this.threads().countDocuments({
			workspaceId: { $eq: workspaceId },
			status: { $eq: "open" },
			...(filter.cardId === undefined
				? {}
				: { cardId: { $eq: filter.cardId } }),
			...(creator
				? {
						"createdBy.kind": { $eq: creator[1] },
						"createdBy.id": { $eq: creator[2] },
					}
				: {}),
		});
	}
	async deleteByCard(workspaceId: string, cardId: string) {
		await this.threads().deleteMany({
			workspaceId: { $eq: workspaceId },
			cardId: { $eq: cardId },
		});
	}
	async cursors(workspaceId: string, reader: string, numbers: number[]) {
		const found = numbers.length
			? await this.reads()
					.find({
						_id: { $in: numbers.map((n) => readKey(workspaceId, reader, n)) },
					})
					.toArray()
			: [];
		const seqs = new Map(found.map((row) => [row.number, row.seq]));
		return new Map(numbers.map((number) => [number, seqs.get(number) ?? 0]));
	}
	async markRead(
		workspaceId: string,
		reader: string,
		number: number,
		seq: number,
	) {
		await this.ready();
		const write = () =>
			this.reads().updateOne(
				{ _id: { $eq: readKey(workspaceId, reader, number) } },
				{
					$max: { seq },
					$setOnInsert: { workspaceId, reader, number },
				},
				{ upsert: true },
			);
		try {
			await write();
		} catch (error) {
			// Two first reads at once: one inserted, so the other now updates.
			if (!isDuplicateKey(error)) throw error;
			await write();
		}
	}
}
