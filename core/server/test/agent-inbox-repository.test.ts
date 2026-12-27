import { randomUUID } from "node:crypto";
import type { AgentWakeEvent } from "@autonomo.us/common";
import { MongoClient } from "mongodb";
import { afterAll, describe, expect, it } from "vitest";
import {
	type InboxItem,
	type InboxQuery,
	type InboxRepository,
	MemoryInboxRepository,
	MongoInboxRepository,
} from "../src/notifications/inbox-repository.js";
import { mongoAvailable, uniqueMongoUrl } from "./mongo-env.js";

const available = await mongoAvailable();
if (!available)
	console.warn("[agent-inbox-repository] no MongoDB — skipping its half.");
const mongoUrl = uniqueMongoUrl("inboxrepo");
const cleanup = new MongoClient(mongoUrl, { serverSelectionTimeoutMS: 1500 });
afterAll(async () => {
	if (available) await cleanup.db().dropDatabase();
	await cleanup.close();
});

const contracts: Array<[string, () => InboxRepository]> = [
	["memory", () => new MemoryInboxRepository()],
];
if (available)
	contracts.push(["mongodb", () => new MongoInboxRepository(mongoUrl)]);

const by = { kind: "user", id: "u1", name: "Founder" } as const;
const at = "2026-12-27T10:00:00.000Z";
const T0 = Date.parse(at);
const card = (cardId: string): AgentWakeEvent => ({
	type: "card.changed",
	at,
	scope: "own",
	cardId,
	title: "Ship it",
	column: "todo",
	revision: 2,
	changes: ["note"],
	by,
});
const thread = (threadId: string, cardId: string): AgentWakeEvent => ({
	type: "thread.changed",
	at,
	scope: "own",
	threadId,
	cardId,
	subject: "A question",
	change: "message",
	seq: 2,
	by,
});

describe.each(contracts)("%s agent inbox repository", (_name, make) => {
	/** Three notices, inserted out of order, and one of another agent. */
	const filled = async () => {
		const repository = make();
		const agentId = randomUUID();
		const item = (
			eventId: string,
			event: AgentWakeEvent,
			after: number,
			owner = agentId,
		): InboxItem => ({
			workspaceId: "w1",
			agentId: owner,
			eventId,
			event,
			recordedAt: T0 + after,
			readAt: null,
		});
		const first = item("e1", card("B-1"), 1);
		const second = item("e2", thread("T-1", "B-1"), 2);
		const third = item("e3", card("B-2"), 3);
		for (const each of [third, first, second])
			expect(await repository.insert(each)).toBe(true);
		const other = item("e1", card("B-1"), 1, randomUUID());
		await repository.insert(other);
		const ids = async (query: Partial<InboxQuery>) =>
			(
				await repository.list(agentId, { unread: true, limit: 10, ...query })
			).map((found) => found.eventId);
		return { repository, agentId, first, second, item, other, ids };
	};

	it("keeps an event once, and lists what is unread oldest first", async () => {
		const { repository, agentId, first, other, ids } = await filled();

		expect(await repository.insert({ ...first, recordedAt: T0 + 99 })).toBe(
			false,
		);

		expect(await ids({})).toEqual(["e1", "e2", "e3"]);
		expect(await ids({ limit: 2 })).toEqual(["e1", "e2"]);
		expect(await ids({ unread: false, limit: 2 })).toEqual(["e3", "e2"]);
		expect(
			await repository.list(agentId, { unread: true, limit: 1 }),
		).toStrictEqual([first]);
		expect(await repository.unread(agentId)).toEqual({
			count: 3,
			oldest: T0 + 1,
		});
		expect(await repository.has(agentId, "e3")).toBe(true);
		expect(await repository.has(other.agentId, "e3")).toBe(false);
	});

	it("goes on after an item, in either order, through items of one time", async () => {
		const { repository, second, item, ids } = await filled();
		await repository.insert(item("e2b", card("B-1"), 2));

		expect(await ids({ after: second })).toEqual(["e2b", "e3"]);
		expect(await ids({ after: second, unread: false })).toEqual(["e1"]);
	});

	it("marks as read by id, card, thread, and time, for one agent", async () => {
		const { repository, agentId, other, ids } = await filled();
		const mark = (filter: Parameters<InboxRepository["markRead"]>[1]) =>
			repository.markRead(agentId, filter, T0 + 100);

		// A thread on the card is not the card.
		expect(await mark({ cardId: "B-1", before: T0 })).toBe(0);
		expect(await mark({ cardId: "B-1", before: T0 + 1 })).toBe(1);
		expect(await ids({})).toEqual(["e2", "e3"]);
		expect(await mark({ threadId: "T-1" })).toBe(1);
		expect(await mark({ ids: ["e1", "e3", "unknown"] })).toBe(1);

		expect(await ids({})).toEqual([]);
		expect(await ids({ unread: false })).toEqual(["e3", "e2", "e1"]);
		expect(await repository.unread(agentId)).toEqual({
			count: 0,
			oldest: null,
		});
		expect((await repository.unread(other.agentId)).count).toBe(1);
		const [latest] = await repository.list(agentId, {
			unread: false,
			cardId: "B-1",
			limit: 5,
		});
		expect(latest).toMatchObject({ eventId: "e1", readAt: T0 + 100 });
	});
});
