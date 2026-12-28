import { randomUUID } from "node:crypto";
import { MongoClient } from "mongodb";
import { afterAll, describe, expect, it } from "vitest";
import { controlPlaneConnection } from "../src/mongo.js";
import {
	MemoryPersonNoticeQueue,
	MongoPersonNoticeQueue,
	type PersonNoticeQueue,
	type StoredPersonNotice,
} from "../src/people/queue.js";
import { mongoAvailable, uniqueMongoUrl } from "./mongo-env.js";

const available = await mongoAvailable();
if (!available) console.warn("[people-queue] no MongoDB — skipping its half.");
const mongoUrl = uniqueMongoUrl("people");
const mongo = controlPlaneConnection(mongoUrl);
const cleanup = new MongoClient(mongoUrl, { serverSelectionTimeoutMS: 1500 });
afterAll(async () => {
	if (available) await cleanup.db().dropDatabase();
	await cleanup.close();
	await mongo.close();
});

const contracts: Array<[string, () => PersonNoticeQueue]> = [
	["memory", () => new MemoryPersonNoticeQueue()],
];
if (available)
	contracts.push(["mongodb", () => new MongoPersonNoticeQueue(mongo)]);

const T0 = Date.parse("2026-12-28T10:00:00.000Z");
const at = (seconds: number) => new Date(T0 + seconds * 1000).toISOString();
function notice(change: Partial<StoredPersonNotice> = {}): StoredPersonNotice {
	return {
		_id: randomUUID(),
		userId: randomUUID(),
		workspaceId: "w",
		via: "direct",
		notice: {
			type: "card.assigned",
			at: at(0),
			cardId: "B-1",
			revision: 1,
			title: "Ship it",
			by: { kind: "user", id: "u", name: "Ada" },
		},
		tag: "card:w:B-1",
		status: "queued",
		createdAt: at(0),
		dueAt: at(0),
		attempts: 0,
		leaseId: null,
		leaseUntil: null,
		remaining: null,
		sentAt: null,
		purgeAt: new Date(Date.now() + 86_400_000),
		...change,
	};
}

describe.each(contracts)("%s notices of people", (_name, make) => {
	it("take each thing one time", async () => {
		const queue = make();
		const one = notice();
		expect(await queue.insert(one)).toBe(true);
		expect(await queue.insert({ ...one, attempts: 3 })).toBe(false);
		expect(await queue.claim(one._id, "a", at(0), at(45))).toEqual({
			...one,
			attempts: 1,
			leaseId: "a",
			leaseUntil: at(45),
		});
	});

	it("give a notice to one sender, and to another when its lease ends", async () => {
		const queue = make();
		const one = notice();
		await queue.insert(one);
		const claims = await Promise.all(
			["a", "b"].map((lease) => queue.claim(one._id, lease, at(0), at(45))),
		);
		expect(claims.filter(Boolean)).toHaveLength(1);
		expect(await queue.claim(one._id, "c", at(44), at(90))).toBeNull();
		expect(await queue.claim(one._id, "c", at(45), at(90))).toMatchObject({
			attempts: 2,
		});

		// The first sender comes back too late to say how it went.
		const first = claims[0] ? "a" : "b";
		const sent = {
			status: "sent",
			dueAt: null,
			remaining: null,
			sentAt: at(50),
		} as const;
		await queue.finish(one._id, first, sent);
		expect(await queue.due(at(1000), 500)).toContain(one._id);
		await queue.finish(one._id, "c", sent);
		expect(await queue.due(at(1000), 500)).not.toContain(one._id);
		expect(await queue.claim(one._id, "d", at(1000), at(1045))).toBeNull();
	});

	it("wait for the next try with what is left, the longest due first", async () => {
		const queue = make();
		const [early, late] = [
			notice({ dueAt: at(-100_000) }),
			notice({ dueAt: at(-90_000) }),
		];
		await queue.insert(late);
		await queue.insert(early);
		expect(await queue.due(at(-80_000), 1)).toEqual([early._id]);
		expect(await queue.due(at(-80_000), 5)).toEqual([early._id, late._id]);

		await queue.claim(early._id, "a", at(-80_000), at(-79_955));
		await queue.finish(early._id, "a", {
			status: "queued",
			dueAt: at(-79_990),
			remaining: ["one"],
			sentAt: at(-80_000),
		});
		expect(await queue.due(at(-79_991), 5)).toEqual([late._id]);
		expect(
			await queue.claim(early._id, "b", at(-79_990), at(-79_900)),
		).toMatchObject({ attempts: 2, remaining: ["one"], sentAt: at(-80_000) });
	});

	it("let one notice about the same thing make a sound", async () => {
		const queue = make();
		const userId = randomUUID();
		const [a, b] = [notice({ userId }), notice({ userId })];
		const take = (one: StoredPersonNotice, now: number) =>
			queue.takeSound(one, at(now), at(now - 60));
		// They arrive at the same time, in two processes.
		const got = await Promise.all([take(a, 0), take(b, 0)]);
		expect(got.filter(Boolean)).toHaveLength(1);
		const [first, second] = got[0] ? [a, b] : [b, a];
		// The first one keeps the sound for a retry.
		expect(await take(first, 10)).toBe(true);
		expect(await take(second, 69)).toBe(false);
		expect(await take(second, 70)).toBe(true);
		expect(await take(first, 71)).toBe(false);
		// Another person, and another thing.
		expect(await take(notice(), 71)).toBe(true);
		expect(await take(notice({ userId, tag: "card:w:B-2" }), 71)).toBe(true);
	});

	it("list a person's own notices, for what they can open now", async () => {
		const queue = make();
		const userId = randomUUID();
		const mine = [
			notice({ userId, createdAt: at(1) }),
			notice({ userId, createdAt: at(3), via: "admin" }),
			notice({ userId, createdAt: at(2), via: "threads", status: "listed" }),
			notice({ userId, createdAt: at(4), workspaceId: "gone" }),
			// Its time is over, and nothing deleted it yet.
			notice({ userId, createdAt: at(5), purgeAt: new Date(Date.now() - 1) }),
		];
		for (const each of [...mine, notice()]) await queue.insert(each);
		const [first, admin, last] = mine.map(({ _id }) => _id);
		const scope = { workspaceIds: ["w"], adminOf: ["w"] };
		const ids = async (limit = 10, within = scope) =>
			(await queue.list(userId, within, limit)).map(({ _id }) => _id);
		expect(await ids()).toEqual([admin, last, first]);
		expect(await ids(2)).toEqual([admin, last]);
		const member = { workspaceIds: ["w"], adminOf: [] };
		expect(await ids(10, member)).toEqual([last, first]);
		expect(await queue.unread(userId, member)).toBe(2);

		await queue.markRead(randomUUID(), { ids: [first as string] }, at(5));
		expect(await queue.unread(userId, scope)).toBe(3);
		await queue.markRead(userId, { ids: [first as string] }, at(5));
		await queue.markRead(userId, { upTo: at(2) }, at(6));
		expect(
			(await queue.list(userId, scope, 10)).map(({ readAt }) => readAt ?? null),
		).toEqual([null, at(6), at(5)]);
		expect(await queue.unread(userId, scope)).toBe(1);

		await queue.removeUser(userId);
		expect(await ids()).toEqual([]);
	});
});
