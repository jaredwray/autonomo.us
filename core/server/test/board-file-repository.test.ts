import { randomUUID } from "node:crypto";
import { MongoClient } from "mongodb";
import { afterAll, describe, expect, it } from "vitest";
import {
	BOARD_FILES_COLLECTION,
	type BoardFileRepository,
	MemoryBoardFileRepository,
	MongoBoardFileRepository,
	type StoredFile,
} from "../src/board/file-repository.js";
import { MongoConnection } from "../src/mongo.js";
import { mongoAvailable, uniqueMongoUrl } from "./mongo-env.js";

const available = await mongoAvailable();
if (!available)
	console.warn(
		"[board-file-repository] no MongoDB — skipping the MongoDB half.",
	);
const mongoUrl = uniqueMongoUrl("files");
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
// The TTL index uses the real clock, so the tests use it too.
const now = new Date();
const later = (minutes: number) => new Date(now.getTime() + minutes * 60_000);
const waiting = { expiresAt: later(60) };
const place = { cardId: "B-1", threadId: "T-1" };

function file(
	workspaceId: string,
	number: number,
	extra: Partial<StoredFile> = {},
): StoredFile {
	return {
		workspaceId,
		number,
		id: `F-${number}`,
		name: `${number}.txt`,
		type: "text/plain",
		size: 3,
		kind: "text",
		by: founder,
		at: now.toISOString(),
		cardId: null,
		threadId: null,
		...extra,
	};
}
const data = Buffer.from([0, 255, 7]);

const backends: Array<[string, () => BoardFileRepository, boolean]> = [
	["memory", () => new MemoryBoardFileRepository(), true],
	["MongoDB", () => new MongoBoardFileRepository(connection), available],
];

describe.each(backends)("the file repository on %s", (_name, make, run) => {
	const test = run ? it : it.skip;

	test("keeps a file's bytes apart from what a list reads", async () => {
		const repository = make();
		const [one, other] = [randomUUID(), randomUUID()];
		await repository.insert(file(one, 1, { cardId: "B-1" }), data);
		await repository.insert(file(one, 2, place), data);
		await repository.insert(file(one, 3, waiting), data);
		await repository.insert(file(other, 1, { cardId: "B-1" }), data);
		expect(await repository.data(one, 1)).toEqual(data);
		expect(await repository.get(one, 1, now)).toEqual(
			file(one, 1, { cardId: "B-1" }),
		);
		const listed = async (threads: boolean) =>
			(await repository.ofCard(one, "B-1", threads, 10)).map((f) => f.id);
		expect(await listed(true)).toEqual(["F-2", "F-1"]);
		expect(await listed(false)).toEqual(["F-1"]);
		expect(await repository.countOnCard(one, "B-1")).toBe(1);
		expect(await repository.bytes(one)).toBe(9);
		await repository.deleteByCard(one, "B-1");
		expect(await repository.bytes(one)).toBe(3);
		expect(await repository.bytes(other)).toBe(3);
	});

	test("gives a waiting file to one post, and back only from that post", async () => {
		const repository = make();
		const workspace = randomUUID();
		await repository.insert(file(workspace, 1, waiting), data);
		await repository.insert(file(workspace, 2, waiting), data);
		const claim = (numbers: number[], id: string, by = founder, at = now) =>
			repository.claim(workspace, numbers, by, place, id, at);
		expect(await claim([1], "x", { ...founder, id: "u2" })).toBe(0);
		const taken = await Promise.all([claim([1], "one"), claim([1], "two")]);
		expect([...taken].sort()).toEqual([0, 1]);
		const [won, lost] = taken[0] ? ["one", "two"] : ["two", "one"];
		await repository.release(workspace, lost, later(60));
		// A delete that comes after the claim does not take the file away.
		expect(await repository.delete(workspace, 1)).toBe(false);
		expect(await repository.get(workspace, 1, now)).toMatchObject(place);
		await repository.release(workspace, won, later(60));
		expect(await repository.get(workspace, 1, now)).toEqual(
			file(workspace, 1, waiting),
		);
		expect(await claim([1, 2], "three")).toBe(2);
		await repository.insert(file(workspace, 4, waiting), data);
		expect(await repository.delete(workspace, 4)).toBe(true);
		expect(await claim([4], "late")).toBe(0);
		// A claim does not take an expired file. A file in a message stays.
		await repository.insert(file(workspace, 3, waiting), data);
		expect(await claim([3], "four", founder, later(60))).toBe(0);
		expect(await repository.get(workspace, 1, later(120))).toMatchObject(place);
	});

	test("opens a link until it expires, and replaces only the link it was asked to", async () => {
		const repository = make();
		const workspace = randomUUID();
		const [first, second] = [randomUUID(), randomUUID()];
		await repository.insert(file(workspace, 1, { cardId: "B-1" }), data);
		const set = (previous: string | null, token: string) =>
			repository.setLink(workspace, 1, previous, {
				token,
				expiresAt: later(15),
			});
		expect(await set(null, first)).toBe(true);
		// A second reader that saw no link does not replace the first link.
		expect(await set(null, second)).toBe(false);
		expect((await repository.byLink(first, now))?.id).toBe("F-1");
		expect(await repository.byLink(first, later(15))).toBeNull();
		expect(await set(first, second)).toBe(true);
		expect(await repository.byLink(first, now)).toBeNull();
	});
});

(available ? it : it.skip)(
	"has MongoDB delete the files whose message was never sent",
	async () => {
		const repository = new MongoBoardFileRepository(connection);
		await repository.insert(file(randomUUID(), 1, waiting), data);
		expect(
			await cleanup.db().collection(BOARD_FILES_COLLECTION).indexes(),
		).toContainEqual(
			expect.objectContaining({
				key: { expiresAt: 1 },
				expireAfterSeconds: 0,
			}),
		);
	},
);
