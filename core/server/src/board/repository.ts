import type { BoardAssigneeRef, BoardCard } from "@autonomo.us/common";
import { isDuplicateKey, type MongoConnection } from "../mongo.js";

export const BOARD_CARDS_COLLECTION = "workspace_board_cards";
export const BOARD_COUNTERS_COLLECTION = "workspace_board_counters";

/** `diff`: a coding card's diff, which is read on its own and never listed. */
export type StoredCard = BoardCard & { workspaceId: string; diff?: string };
/** A card without its brief, activity, and diff, as the board lists it. */
export type StoredSummary = Omit<StoredCard, "brief" | "activity" | "diff">;

export interface BoardRepository {
	readonly persistence: "mongodb" | "memory";
	/** The next card number in a workspace: 1, 2, 3, and never one given before. */
	nextNumber(workspaceId: string): Promise<number>;
	/**
	 * False when a card with that number is already there, or a card already
	 * follows the same loop run.
	 */
	insert(card: StoredCard): Promise<boolean>;
	/** The card that follows a loop run, or null. */
	byLoopRun(workspaceId: string, runId: string): Promise<StoredCard | null>;
	/**
	 * The cards of the loop runs about one piece of work: those whose
	 * `loop.workId` is `workId`. Latest first.
	 */
	aboutWork(
		workspaceId: string,
		workId: string,
		limit: number,
	): Promise<StoredSummary[]>;
	/** How many loop runs about one piece of work are in progress. */
	countActiveAboutWork(workspaceId: string, workId: string): Promise<number>;
	get(workspaceId: string, number: number): Promise<StoredCard | null>;
	/** Replaces the card while it still has revision `expected`. */
	save(card: StoredCard, expected: number): Promise<boolean>;
	delete(workspaceId: string, number: number): Promise<boolean>;
	/** Every card outside Done, by number. */
	open(workspaceId: string): Promise<StoredSummary[]>;
	countOpen(workspaceId: string): Promise<number>;
	/** The Done cards that entered Done last, latest first. */
	done(workspaceId: string, limit: number): Promise<StoredSummary[]>;
	countDone(workspaceId: string): Promise<number>;
	/**
	 * Cards of every workspace in Working that an agent held, whose hold ran out
	 * after `since` and no later than `until`, the latest first.
	 */
	holdsEnded(
		since: string,
		until: string,
		limit: number,
	): Promise<Array<StoredSummary & { workspaceId: string }>>;
	/** The cards outside Done given to one person or agent, by number. */
	assigned(
		workspaceId: string,
		assignee: BoardAssigneeRef,
	): Promise<StoredSummary[]>;
}

const key = (workspaceId: string, number: number) =>
	JSON.stringify([workspaceId, number]);
const summary = ({
	brief: _brief,
	activity: _activity,
	diff: _diff,
	...rest
}: StoredCard): StoredSummary => rest;
const byNumber = (a: StoredSummary, b: StoredSummary) => a.number - b.number;
const latestMoved = (a: StoredSummary, b: StoredSummary) =>
	b.movedAt.localeCompare(a.movedAt) || b.number - a.number;

const latestHold = (a: StoredSummary, b: StoredSummary) =>
	(b.claim?.expiresAt ?? "").localeCompare(a.claim?.expiresAt ?? "");

/** Lasts until the API restarts. */
export class MemoryBoardRepository implements BoardRepository {
	readonly persistence = "memory" as const;
	private readonly cards = new Map<string, StoredCard>();
	private readonly counters = new Map<string, number>();
	async nextNumber(workspaceId: string) {
		const next = (this.counters.get(workspaceId) ?? 0) + 1;
		this.counters.set(workspaceId, next);
		return next;
	}
	async insert(card: StoredCard) {
		const id = key(card.workspaceId, card.number);
		if (this.cards.has(id)) return false;
		// Checked with no await before the write: two projections of one run
		// at once must not both get a card.
		const runId = card.loop?.runId;
		if (runId !== undefined)
			for (const other of this.cards.values())
				if (
					other.workspaceId === card.workspaceId &&
					other.loop?.runId === runId
				)
					return false;
		this.cards.set(id, structuredClone(card));
		return true;
	}
	async get(workspaceId: string, number: number) {
		return structuredClone(this.cards.get(key(workspaceId, number)) ?? null);
	}
	async byLoopRun(workspaceId: string, runId: string) {
		const found = [...this.cards.values()].find(
			(card) => card.workspaceId === workspaceId && card.loop?.runId === runId,
		);
		return structuredClone(found ?? null);
	}
	async aboutWork(workspaceId: string, workId: string, limit: number) {
		return [...this.cards.values()]
			.filter(
				(card) =>
					card.workspaceId === workspaceId && card.loop?.workId === workId,
			)
			.sort((a, b) => b.number - a.number)
			.slice(0, limit)
			.map((card) => structuredClone(summary(card)));
	}
	async countActiveAboutWork(workspaceId: string, workId: string) {
		return [...this.cards.values()].filter(
			(card) =>
				card.workspaceId === workspaceId &&
				card.loop?.workId === workId &&
				card.loop.status === "active",
		).length;
	}
	async save(card: StoredCard, expected: number) {
		const id = key(card.workspaceId, card.number);
		if (this.cards.get(id)?.revision !== expected) return false;
		this.cards.set(id, structuredClone(card));
		return true;
	}
	async delete(workspaceId: string, number: number) {
		return this.cards.delete(key(workspaceId, number));
	}
	private stored(workspaceId: string, done: boolean) {
		return [...this.cards.values()].filter(
			(card) =>
				card.workspaceId === workspaceId && (card.column === "done") === done,
		);
	}
	private in(workspaceId: string, done: boolean) {
		return this.stored(workspaceId, done).map((card) =>
			structuredClone(summary(card)),
		);
	}
	async open(workspaceId: string) {
		return this.in(workspaceId, false).sort(byNumber);
	}
	async countOpen(workspaceId: string) {
		return this.stored(workspaceId, false).length;
	}
	async done(workspaceId: string, limit: number) {
		return this.in(workspaceId, true).sort(latestMoved).slice(0, limit);
	}
	async countDone(workspaceId: string) {
		return this.stored(workspaceId, true).length;
	}
	async holdsEnded(since: string, until: string, limit: number) {
		return [...this.cards.values()]
			.filter(
				({ column, claim }) =>
					column === "working" &&
					claim?.by.kind === "agent" &&
					!!claim.expiresAt &&
					claim.expiresAt > since &&
					claim.expiresAt <= until,
			)
			.map((card) => structuredClone(summary(card)))
			.sort(latestHold)
			.slice(0, limit);
	}
	async assigned(workspaceId: string, assignee: BoardAssigneeRef) {
		return (await this.open(workspaceId)).filter(
			(card) =>
				card.assignee?.kind === assignee.kind &&
				card.assignee.id === assignee.id,
		);
	}
}

type CardDocument = StoredCard & { _id: string };
const SUMMARY = { _id: 0, brief: 0, activity: 0, diff: 0 } as const;

export class MongoBoardRepository implements BoardRepository {
	readonly persistence = "mongodb" as const;
	constructor(private readonly mongo: MongoConnection) {}
	private cards() {
		return this.mongo.collection<CardDocument>(BOARD_CARDS_COLLECTION);
	}
	private counters() {
		return this.mongo.collection<{ _id: string; next: number }>(
			BOARD_COUNTERS_COLLECTION,
		);
	}
	private indexes?: Promise<unknown>;
	private ready() {
		this.indexes ??= Promise.all([
			this.cards().createIndex({ workspaceId: 1, column: 1, number: 1 }),
			this.cards().createIndex({
				workspaceId: 1,
				column: 1,
				movedAt: -1,
				number: -1,
			}),
			this.cards().createIndex({
				workspaceId: 1,
				"assignee.kind": 1,
				"assignee.id": 1,
				column: 1,
				number: 1,
			}),
			// One card per loop run, whichever gateway projects it first.
			this.cards().createIndex(
				{ workspaceId: 1, "loop.runId": 1 },
				{
					unique: true,
					partialFilterExpression: { "loop.runId": { $type: "string" } },
				},
			),
			// The holds that ran out, whatever the workspace.
			this.cards().createIndex(
				{ "claim.expiresAt": -1 },
				{
					partialFilterExpression: { "claim.expiresAt": { $type: "string" } },
				},
			),
			// The loop runs about one piece of work, such as a card.
			this.cards().createIndex(
				{ workspaceId: 1, "loop.workId": 1, number: -1 },
				{ partialFilterExpression: { "loop.workId": { $type: "string" } } },
			),
		]).catch((error) => {
			this.indexes = undefined;
			throw error;
		});
		return this.indexes;
	}
	async nextNumber(workspaceId: string) {
		const counter = await this.counters().findOneAndUpdate(
			{ _id: { $eq: workspaceId } },
			{ $inc: { next: 1 } },
			{ upsert: true, returnDocument: "after" },
		);
		if (!counter) throw new Error("The board could not number a card.");
		return counter.next;
	}
	async insert(card: StoredCard) {
		await this.ready();
		try {
			await this.cards().insertOne({
				...card,
				_id: key(card.workspaceId, card.number),
			});
			return true;
		} catch (error) {
			if (isDuplicateKey(error)) return false;
			throw error;
		}
	}
	async get(workspaceId: string, number: number) {
		return this.cards().findOne(
			{
				_id: { $eq: key(workspaceId, number) },
				workspaceId: { $eq: workspaceId },
			},
			{ projection: { _id: 0 } },
		);
	}
	async byLoopRun(workspaceId: string, runId: string) {
		await this.ready();
		return this.cards().findOne(
			{ workspaceId: { $eq: workspaceId }, "loop.runId": { $eq: runId } },
			{ projection: { _id: 0 } },
		);
	}
	async aboutWork(workspaceId: string, workId: string, limit: number) {
		await this.ready();
		return this.cards()
			.find<StoredSummary>(
				{ workspaceId: { $eq: workspaceId }, "loop.workId": { $eq: workId } },
				{ projection: SUMMARY },
			)
			.sort({ number: -1 })
			.limit(limit)
			.toArray();
	}
	async countActiveAboutWork(workspaceId: string, workId: string) {
		await this.ready();
		return this.cards().countDocuments({
			workspaceId: { $eq: workspaceId },
			"loop.workId": { $eq: workId },
			"loop.status": { $eq: "active" },
		});
	}
	async save(card: StoredCard, expected: number) {
		const result = await this.cards().replaceOne(
			{
				_id: { $eq: key(card.workspaceId, card.number) },
				workspaceId: { $eq: card.workspaceId },
				revision: { $eq: expected },
			},
			card,
		);
		return result.matchedCount === 1;
	}
	async delete(workspaceId: string, number: number) {
		const result = await this.cards().deleteOne({
			_id: { $eq: key(workspaceId, number) },
			workspaceId: { $eq: workspaceId },
		});
		return result.deletedCount === 1;
	}
	async open(workspaceId: string) {
		await this.ready();
		return this.cards()
			.find<StoredSummary>(
				{ workspaceId: { $eq: workspaceId }, column: { $ne: "done" } },
				{ projection: SUMMARY },
			)
			.sort({ number: 1 })
			.toArray();
	}
	async countOpen(workspaceId: string) {
		await this.ready();
		return this.cards().countDocuments({
			workspaceId: { $eq: workspaceId },
			column: { $ne: "done" },
		});
	}
	async done(workspaceId: string, limit: number) {
		await this.ready();
		return this.cards()
			.find<StoredSummary>(
				{ workspaceId: { $eq: workspaceId }, column: { $eq: "done" } },
				{ projection: SUMMARY },
			)
			.sort({ movedAt: -1, number: -1 })
			.limit(limit)
			.toArray();
	}
	async countDone(workspaceId: string) {
		await this.ready();
		return this.cards().countDocuments({
			workspaceId: { $eq: workspaceId },
			column: { $eq: "done" },
		});
	}
	async holdsEnded(since: string, until: string, limit: number) {
		await this.ready();
		return this.cards()
			.find<StoredSummary>(
				{
					"claim.expiresAt": { $type: "string", $gt: since, $lte: until },
					"claim.by.kind": { $eq: "agent" },
					column: { $eq: "working" },
				},
				{ projection: SUMMARY },
			)
			.sort({ "claim.expiresAt": -1 })
			.limit(limit)
			.toArray();
	}
	async assigned(workspaceId: string, assignee: BoardAssigneeRef) {
		await this.ready();
		return this.cards()
			.find<StoredSummary>(
				{
					workspaceId: { $eq: workspaceId },
					"assignee.kind": { $eq: assignee.kind },
					"assignee.id": { $eq: assignee.id },
					column: { $ne: "done" },
				},
				{ projection: SUMMARY },
			)
			.sort({ number: 1 })
			.toArray();
	}
}
