import { randomUUID } from "node:crypto";
import { BOARD_THREAD_LIMITS } from "@autonomo.us/common";
import { MongoClient } from "mongodb";
import { afterAll, describe, expect, it } from "vitest";
import {
	type BoardThreadRepository,
	MemoryBoardThreadRepository,
	MongoBoardThreadRepository,
	type StoredThread,
} from "../src/board/thread-repository.js";
import { BoardThreadsService } from "../src/board/threads.js";
import { MongoConnection } from "../src/mongo.js";
import { mongoAvailable, uniqueMongoUrl } from "./mongo-env.js";

const available = await mongoAvailable();
if (!available)
	console.warn(
		"[board-thread-repository] no MongoDB — skipping the MongoDB half.",
	);
const mongoUrl = uniqueMongoUrl("threads");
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

function thread(
	workspaceId: string,
	number: number,
	extra: Partial<StoredThread> = {},
): StoredThread {
	const at = `2026-12-01T10:${String(number).padStart(2, "0")}:00.000Z`;
	return {
		workspaceId,
		id: `T-${number}`,
		number,
		cardId: null,
		subject: `Thread ${number}`,
		status: "open",
		createdBy: founder,
		createdAt: at,
		updatedAt: at,
		resolved: null,
		participants: [{ ...founder, mentionedSeq: 0 }],
		participantKeys: ["user:u1"],
		messages: [{ seq: 1, at, by: founder, text: "Hello", mentions: [] }],
		messageCount: 1,
		lastMessage: { seq: 1, at, by: founder, preview: "Hello" },
		paused: false,
		continuedSeq: 0,
		revision: 1,
		...extra,
	};
}

const backends: Array<[string, () => BoardThreadRepository, boolean]> = [
	["memory", () => new MemoryBoardThreadRepository(), true],
	["MongoDB", () => new MongoBoardThreadRepository(connection), available],
];

describe.each(backends)("the thread repository on %s", (_name, make, run) => {
	const test = run ? it : it.skip;

	test("numbers threads per workspace and never twice", async () => {
		const repository = make();
		const [one, other] = [randomUUID(), randomUUID()];
		const numbers = await Promise.all(
			Array.from({ length: 4 }, () => repository.nextNumber(one)),
		);
		expect(numbers.sort((a, b) => a - b)).toEqual([1, 2, 3, 4]);
		expect(await repository.nextNumber(other)).toBe(1);
	});

	test("saves on the revision read, and lists without messages", async () => {
		const repository = make();
		const workspace = randomUUID();
		const first = thread(workspace, 1, { cardId: "B-3" });
		expect(await repository.insert(first)).toBe(true);
		expect(await repository.insert(first)).toBe(false);
		await repository.insert(
			thread(workspace, 2, {
				createdBy: scout,
				participantKeys: ["agent:a1"],
			}),
		);
		expect(await repository.get(workspace, 1)).toEqual(first);
		const changed = { ...first, subject: "Changed", revision: 2 };
		expect(await repository.save(changed, 1)).toBe(true);
		expect(await repository.save({ ...changed, revision: 3 }, 1)).toBe(false);

		const listed = await repository.list(workspace, {});
		expect(listed.map((t) => t.id)).toEqual(["T-2", "T-1"]);
		expect(listed[0]).not.toHaveProperty("messages");
		expect(
			(await repository.list(workspace, { cardId: "B-3" })).map((t) => t.id),
		).toEqual(["T-1"]);
		expect(
			(await repository.list(workspace, { participant: "agent:a1" })).map(
				(t) => t.id,
			),
		).toEqual(["T-2"]);
		expect(await repository.countOpen(workspace, {})).toBe(2);
		expect(await repository.countOpen(workspace, { cardId: "B-3" })).toBe(1);
		expect(
			await repository.countOpen(workspace, { createdBy: "agent:a1" }),
		).toBe(1);
		await repository.save({ ...changed, status: "resolved", revision: 3 }, 2);
		expect(
			(await repository.list(workspace, { status: "open" })).map((t) => t.id),
		).toEqual(["T-2"]);

		await repository.deleteByCard(workspace, "B-3");
		expect(await repository.get(workspace, 1)).toBeNull();
		expect(await repository.get(workspace, 2)).not.toBeNull();
	});

	test("lists up to a limit, and reports every thread that goes with its card", async () => {
		const repository = make();
		const workspace = randomUUID();
		const total = BOARD_THREAD_LIMITS.listed + 1;
		for (let number = 1; number <= total; number++)
			await repository.insert(thread(workspace, number, { cardId: "B-3" }));
		const count = async (limit?: number | null) =>
			(await repository.list(workspace, { cardId: "B-3" }, limit)).length;
		expect(await count()).toBe(BOARD_THREAD_LIMITS.listed);
		expect(await count(2)).toBe(2);
		expect(await count(null)).toBe(total);

		const told = new Set<string>();
		const threads = new BoardThreadsService(
			repository,
			{} as never,
			{} as never,
			{ changed: async (_workspace, change) => void told.add(change.key) },
		);
		await threads.deleteByCard(
			workspace,
			{ id: "B-3", assignee: null },
			founder,
		);
		expect(told.size).toBe(total);
		expect(await count(null)).toBe(0);
	});

	test("moves a read cursor forward only", async () => {
		const repository = make();
		const workspace = randomUUID();
		expect(await repository.cursors(workspace, "agent:a1", [1, 2])).toEqual(
			new Map([
				[1, 0],
				[2, 0],
			]),
		);
		await Promise.all([
			repository.markRead(workspace, "agent:a1", 1, 4),
			repository.markRead(workspace, "agent:a1", 1, 2),
		]);
		await repository.markRead(workspace, "agent:a1", 1, 3);
		expect((await repository.cursors(workspace, "agent:a1", [1])).get(1)).toBe(
			4,
		);
		expect((await repository.cursors(workspace, "user:u1", [1])).get(1)).toBe(
			0,
		);
	});
});
