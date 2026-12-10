import { randomUUID } from "node:crypto";
import { MongoClient } from "mongodb";
import { afterAll, describe, expect, it } from "vitest";
import {
	type BoardRepository,
	MemoryBoardRepository,
	MongoBoardRepository,
	type StoredCard,
} from "../src/board/repository.js";
import { MongoConnection } from "../src/mongo.js";
import { mongoAvailable, uniqueMongoUrl } from "./mongo-env.js";

const available = await mongoAvailable();
if (!available)
	console.warn("[board-repository] no MongoDB — skipping the MongoDB half.");
const mongoUrl = uniqueMongoUrl("board");
const cleanup = new MongoClient(mongoUrl, { serverSelectionTimeoutMS: 1500 });
const connection = new MongoConnection(
	mongoUrl,
	(url) => new MongoClient(url, { serverSelectionTimeoutMS: 1500 }),
);
afterAll(async () => {
	if (available) await cleanup.db().dropDatabase();
	await cleanup.close();
	await connection.close();
});

const founder = { kind: "user" as const, id: "u1", name: "Founder" };
const scout = { kind: "agent" as const, id: "a1", name: "Scout" };

function card(
	workspaceId: string,
	number: number,
	extra: Partial<StoredCard> = {},
): StoredCard {
	const at = `2026-11-28T10:${String(number).padStart(2, "0")}:00.000Z`;
	return {
		workspaceId,
		id: `B-${number}`,
		number,
		title: `Card ${number}`,
		brief: "A long brief.",
		preview: "A long brief.",
		column: "todo",
		assignee: null,
		claim: null,
		question: null,
		createdBy: founder,
		createdAt: at,
		updatedAt: at,
		movedAt: at,
		revision: 1,
		activity: [{ at, by: founder, type: "created" }],
		activityOmitted: 0,
		...extra,
	};
}

const backends: Array<[string, () => BoardRepository, boolean]> = [
	["memory", () => new MemoryBoardRepository(), true],
	["MongoDB", () => new MongoBoardRepository(connection), available],
];

describe.each(backends)("the board repository on %s", (_name, make, run) => {
	const test = run ? it : it.skip;

	test("numbers cards per workspace and never twice", async () => {
		const repository = make();
		const [one, other] = [randomUUID(), randomUUID()];
		const numbers = await Promise.all(
			Array.from({ length: 5 }, () => repository.nextNumber(one)),
		);
		expect(numbers.sort((a, b) => a - b)).toEqual([1, 2, 3, 4, 5]);
		expect(await repository.nextNumber(other)).toBe(1);
		expect(await repository.nextNumber(one)).toBe(6);
	});

	test("keeps a card whole, and replaces it only on the revision read", async () => {
		const repository = make();
		const workspace = randomUUID();
		const stored = card(workspace, 1);
		expect(await repository.insert(stored)).toBe(true);
		expect(await repository.insert(stored)).toBe(false);
		expect(await repository.get(workspace, 1)).toEqual(stored);
		expect(await repository.get(workspace, 2)).toBeNull();
		// Another workspace's card of the same number is another card.
		expect(await repository.get(randomUUID(), 1)).toBeNull();

		const next = { ...stored, title: "Renamed", revision: 2 };
		expect(await repository.save(next, 1)).toBe(true);
		// Two writers read revision 1: the second one loses.
		expect(await repository.save({ ...stored, revision: 2 }, 1)).toBe(false);
		expect((await repository.get(workspace, 1))?.title).toBe("Renamed");
		expect(await repository.save(card(workspace, 9), 1)).toBe(false);

		expect(await repository.delete(workspace, 1)).toBe(true);
		expect(await repository.delete(workspace, 1)).toBe(false);
		expect(await repository.get(workspace, 1)).toBeNull();
	});

	test("gives a loop run one card when two are inserted at once", async () => {
		const repository = make();
		const workspace = randomUUID();
		const loop = { runId: "run-1" } as StoredCard["loop"];
		const made = await Promise.all([
			repository.insert(card(workspace, 1, { loop })),
			repository.insert(card(workspace, 2, { loop })),
		]);
		expect(made.filter(Boolean)).toHaveLength(1);
		expect((await repository.open(workspace)).length).toBe(1);
		// Another workspace's run with the same id is its own.
		expect(await repository.insert(card(randomUUID(), 1, { loop }))).toBe(true);
	});

	test("finds the loop runs about one piece of work, latest first", async () => {
		const repository = make();
		const workspace = randomUUID();
		const about = (runId: string, workId: string, status = "active") =>
			({ runId, workId, status }) as StoredCard["loop"];
		await Promise.all([
			repository.insert(card(workspace, 1)),
			repository.insert(card(workspace, 2, { loop: about("run-1", "B-1") })),
			repository.insert(card(workspace, 3, { loop: about("run-2", "shot-9") })),
			repository.insert(
				card(workspace, 4, {
					loop: about("run-3", "B-1", "completed"),
					column: "done",
				}),
			),
			repository.insert(card(workspace, 5, { loop: about("run-4", "B-1") })),
			// Another workspace's card B-1 is another card.
			repository.insert(card(randomUUID(), 2, { loop: about("run-9", "B-1") })),
		]);
		const found = await repository.aboutWork(workspace, "B-1", 10);
		expect(found.map((item) => item.id)).toEqual(["B-5", "B-4", "B-2"]);
		// As the board lists a card: without its brief and activity.
		expect(found[0]).not.toHaveProperty("brief");
		expect(found[0]).not.toHaveProperty("activity");
		expect(found[0]).not.toHaveProperty("_id");
		expect(
			(await repository.aboutWork(workspace, "B-1", 2)).map((item) => item.id),
		).toEqual(["B-5", "B-4"]);
		expect(await repository.aboutWork(workspace, "B-2", 10)).toEqual([]);
		// Those in progress are counted whole, however many are listed.
		expect(await repository.countActiveAboutWork(workspace, "B-1")).toBe(2);
		expect(await repository.countActiveAboutWork(workspace, "shot-9")).toBe(1);
		expect(await repository.countActiveAboutWork(workspace, "B-2")).toBe(0);
	});

	test("lists open cards by number and Done by when it was reached", async () => {
		const repository = make();
		const workspace = randomUUID();
		await Promise.all([
			repository.insert(card(workspace, 3, { assignee: scout })),
			repository.insert(card(workspace, 1, { column: "working" })),
			repository.insert(
				card(workspace, 2, {
					column: "done",
					movedAt: "2026-11-28T12:00:00.000Z",
				}),
			),
			repository.insert(
				card(workspace, 4, {
					column: "done",
					assignee: scout,
					movedAt: "2026-11-28T13:00:00.000Z",
				}),
			),
			repository.insert(
				card(workspace, 5, { column: "needs_you", assignee: scout }),
			),
			repository.insert(card(randomUUID(), 1, { assignee: scout })),
		]);
		const open = await repository.open(workspace);
		expect(open.map((item) => item.number)).toEqual([1, 3, 5]);
		// The list carries no brief and no activity.
		expect(open[0]).not.toHaveProperty("brief");
		expect(open[0]).not.toHaveProperty("activity");
		expect(open[0]).not.toHaveProperty("_id");
		expect(open[0]).toMatchObject({
			title: "Card 1",
			preview: "A long brief.",
		});
		expect(await repository.countOpen(workspace)).toBe(3);
		expect(
			(await repository.done(workspace, 10)).map((item) => item.number),
		).toEqual([4, 2]);
		expect(
			(await repository.done(workspace, 1)).map((item) => item.number),
		).toEqual([4]);
		expect(await repository.countDone(workspace)).toBe(2);
		// What is assigned and not done, whoever it is.
		expect(
			(await repository.assigned(workspace, scout)).map((item) => item.number),
		).toEqual([3, 5]);
		expect(await repository.assigned(workspace, founder)).toEqual([]);
		expect(
			await repository.assigned(workspace, { kind: "user", id: scout.id }),
		).toEqual([]);
	});
});
