import { randomUUID } from "node:crypto";
import type { AgentWakeEvent } from "@autonomo.us/common";
import { MongoClient } from "mongodb";
import { afterAll, describe, expect, it } from "vitest";
import type { McpAgent } from "../src/mcp/server.js";
import type { Callback } from "../src/mcp-events/callback.js";
import { eventId, matches, mayHearType } from "../src/mcp-events/catalog.js";
import { McpEvents } from "../src/mcp-events/events.js";
import {
	appended,
	cursorOf,
	FEED_SIZE,
	type Feed,
	type FeedRepository,
	head,
	MemoryFeedRepository,
	MongoFeedRepository,
	mutateFeed,
	newFeed,
	positionOf,
	scan,
} from "../src/mcp-events/feed.js";
import { MemoryEventRepository } from "../src/mcp-events/repository.js";
import { controlPlaneConnection } from "../src/mongo.js";
import { mongoAvailable, uniqueMongoUrl } from "./mongo-env.js";

const available = await mongoAvailable();
const url = uniqueMongoUrl("mcpfeeds");
const mongo = controlPlaneConnection(url);
afterAll(async () => {
	await mongo.close();
	if (available) {
		const cleanup = new MongoClient(url);
		try {
			await cleanup.db().dropDatabase();
		} finally {
			await cleanup.close();
		}
	}
});

const renamed = (index: number, at = "2026-07-28T00:00:00.000Z") =>
	({
		type: "agent.updated",
		at,
		changes: ["name"],
		previousName: `Name ${index}`,
		by: { kind: "user", id: "user", name: "Founder" },
	}) as AgentWakeEvent;
const noted = (space: "shared" | "agent") =>
	({
		type: "synapse.note_created",
		at: "2026-07-28T00:00:00.000Z",
		space,
		title: "A note",
		previousTitle: null,
		by: { kind: "user", id: "user", name: "Founder" },
	}) as AgentWakeEvent;
/** A feed holding `count` renames, numbered from 1. */
function filled(count: number): Feed {
	let feed = newFeed("agent", "workspace", Date.now() + 60_000);
	for (let index = 1; index <= count; index++)
		feed = appended(feed, `evt_${index}`, renamed(index)) as Feed;
	return feed;
}
const any = () => true;

describe("an agent's event feed", () => {
	it("numbers events, records one reported twice once, and keeps the newest", () => {
		const feed = filled(3);
		expect(feed.events.map((entry) => entry.seq)).toEqual([1, 2, 3]);
		expect(head(feed)).toEqual({ epoch: feed.epoch, seq: 3 });
		expect(appended(feed, "evt_2", renamed(2))).toBeNull();
		const full = filled(FEED_SIZE + 10);
		expect(full.events).toHaveLength(FEED_SIZE);
		expect(full.events[0].seq).toBe(11);
		expect(full.next).toBe(FEED_SIZE + 11);
	});

	it("round-trips cursors and refuses what is not one", () => {
		const position = { epoch: "aBc_-123", seq: 42 };
		expect(positionOf(cursorOf(position))).toEqual(position);
		for (const cursor of ["", "???", "not-a-cursor", `${cursorOf(position)}x`])
			expect(positionOf(cursor)).toBeNull();
		expect(
			positionOf(Buffer.from("2.epoch.1").toString("base64url")),
		).toBeNull();
	});

	it("reads from a position, in pages, and says what was skipped", () => {
		const feed = filled(5);
		const at = (seq: number) => ({ epoch: feed.epoch, seq });
		// No position: from now.
		expect(scan(feed, null, any, 10)).toEqual({
			start: at(5),
			events: [],
			position: at(5),
			truncated: false,
			hasMore: false,
		});
		const page = scan(feed, at(1), any, 2);
		expect(page.events.map((entry) => entry.seq)).toEqual([2, 3]);
		expect(page).toMatchObject({
			start: at(1),
			position: at(3),
			truncated: false,
			hasMore: true,
		});
		expect(scan(feed, page.position, any, 2)).toMatchObject({
			events: [{ seq: 4 }, { seq: 5 }],
			position: at(5),
			hasMore: false,
		});
		// Events of another kind are passed over without ending the read early.
		expect(
			scan(feed, at(0), ({ event }) => event.type === "web.changed", 2),
		).toMatchObject({ events: [], position: at(5), hasMore: false });
		// A position of another feed, or ahead of this one, cannot be resumed.
		for (const from of [{ epoch: "other", seq: 2 }, at(9)])
			expect(scan(feed, from, any, 10)).toMatchObject({
				events: [],
				position: at(5),
				truncated: true,
			});
		// Events the feed dropped are a gap; the read goes on after it.
		const full = filled(FEED_SIZE + 10);
		const behind = scan(full, { epoch: full.epoch, seq: 3 }, any, 2);
		expect(behind).toMatchObject({
			start: { seq: 10 },
			events: [{ seq: 11 }, { seq: 12 }],
			truncated: true,
			hasMore: true,
		});
		expect(scan(full, { epoch: full.epoch, seq: 10 }, any, 1).truncated).toBe(
			false,
		);
		// Events older than the floor are left out, and said to be.
		const old = appended(
			feed,
			"evt_new",
			renamed(6, "2026-07-29T00:00:00.000Z"),
		) as Feed;
		expect(
			scan(old, at(0), any, 10, Date.parse("2026-07-28T12:00:00.000Z")),
		).toMatchObject({ events: [{ seq: 6 }], truncated: true });
	});
});

for (const kind of ["memory", "mongodb"] as const) {
	describe.skipIf(kind === "mongodb" && !available)(
		`${kind} feed repository`,
		() => {
			const feeds: FeedRepository =
				kind === "memory"
					? new MemoryFeedRepository()
					: new MongoFeedRepository(mongo);
			it("keeps one feed per agent and changes it with compare-and-set", async () => {
				const agentId = randomUUID();
				const workspaceId = randomUUID();
				expect(await mutateFeed(feeds, agentId, (feed) => feed)).toBeNull();
				const feed = newFeed(agentId, workspaceId, 1000);
				expect(await feeds.insert(feed)).toBe(true);
				expect(await feeds.insert(feed)).toBe(false);
				expect(await feeds.get(agentId)).toEqual(feed);
				await Promise.all(
					[1, 2, 3].map((index) =>
						mutateFeed(feeds, agentId, (current) =>
							appended(current, `evt_${index}`, renamed(index)),
						),
					),
				);
				const stored = await feeds.get(agentId);
				expect(stored?.events.map((entry) => entry.seq)).toEqual([1, 2, 3]);
				expect(stored?.version).toBe(3);
				expect(await feeds.replace({ ...feed, version: 9 }, 0)).toBe(false);
				expect(await feeds.listening(workspaceId, 999)).toEqual([agentId]);
				expect(await feeds.listening(workspaceId, 1000)).toEqual([]);
				expect(await feeds.listening(randomUUID(), 0)).toEqual([]);
				expect(await feeds.listening(null, 0)).toContain(agentId);
			});
		},
	);
}

describe("the event catalog", () => {
	it("matches an event by type and by each argument", () => {
		expect(
			matches("synapse.note_created", {}, { event: noted("shared") }),
		).toBe(true);
		expect(
			matches(
				"synapse.note_created",
				{ space: "agent" },
				{ event: noted("shared") },
			),
		).toBe(false);
		expect(
			matches("synapse.note_updated", {}, { event: noted("shared") }),
		).toBe(false);
	});

	it("offers a type only to an agent whose grants could ever hear it", () => {
		const reads = ["mcp:read", "mcp:call"];
		expect(mayHearType("agent.updated", {}, [])).toBe(true);
		expect(mayHearType("synapse.note_created", {}, [])).toBe(false);
		expect(mayHearType("synapse.note_created", {}, reads)).toBe(true);
		expect(mayHearType("card.assigned", {}, reads)).toBe(false);
		expect(mayHearType("card.assigned", {}, [...reads, "board:act"])).toBe(
			true,
		);
	});

	it("gives one occurrence the same id for one agent only", () => {
		expect(eventId("a", "key")).toBe(eventId("a", "key"));
		expect(eventId("a", "key")).not.toBe(eventId("b", "key"));
		expect(eventId("a", "key")).toMatch(/^evt_[0-9a-f]{40}$/);
	});
});

describe("recording an event", () => {
	const owner = { workspaceId: "workspace", agentId: "agent" };
	const agent = {
		token: {
			id: "agent",
			name: "Scout",
			permissions: ["mcp:read", "mcp:call"],
		},
		actor: { kind: "agent", id: "agent", name: "Scout" },
		workspace: { id: "workspace" },
	} as unknown as McpAgent;
	const subscription = {
		name: "agent.updated",
		delivery: {
			mode: "webhook",
			url: "https://receiver.example.com/events",
			secret: `whsec_${Buffer.alloc(32, 7).toString("base64")}`,
		},
	};
	/** An events service whose clock, access checks and receiver the test steers. */
	function events(options: { now?: () => number } = {}) {
		const feeds = new MemoryFeedRepository();
		const repository = new MemoryEventRepository();
		const state = {
			authorized: true,
			mayDeliver: true,
			/** Statuses the receiver answers the next POSTs with; 200 after them. */
			answers: [] as number[],
			/** Runs while a POST is on its way. */
			onPost: async () => {},
		};
		const posted: Array<{ id: string; body: Record<string, unknown> }> = [];
		const service = new McpEvents({
			repository,
			feeds,
			now: options.now,
			authorized: async () => state.authorized,
			permissions: async () => ["mcp:read", "mcp:call"],
			mayDeliver: async () => state.mayDeliver,
			callback: {
				post: async (_subscription: unknown, id: string, body: string) => {
					posted.push({ id, body: JSON.parse(body) });
					await state.onPost();
					return { status: state.answers.shift() ?? 200 };
				},
				verify: async () => {},
			} as unknown as Callback,
		});
		const publish = (index: number) =>
			service.publish(owner.workspaceId, owner.agentId, {
				event: renamed(index),
				key: `rename:${index}`,
			});
		return { service, feeds, repository, state, posted, publish };
	}

	it("keeps nothing for an agent nobody listens to", async () => {
		const { service, feeds } = events();
		await service.publish("workspace", "agent", {
			event: renamed(1),
			key: "one",
		});
		expect(await feeds.get("agent")).toBeNull();
		expect(await service.listeners("workspace")).toEqual([]);
	});

	it("records for a listening agent, once per key, in its own workspace", async () => {
		const { service, feeds } = events();
		await feeds.insert(newFeed("agent", "workspace", Date.now() + 60_000));
		const notice = { event: renamed(1), key: "one" };
		await service.publish("workspace", "agent", notice);
		await service.publish("workspace", "agent", notice);
		await service.publish("elsewhere", "agent", {
			event: renamed(2),
			key: "two",
		});
		// A webhook's test event is not something that happened to the agent.
		await service.publish("workspace", "agent", {
			event: {
				type: "webhook.test",
				at: "2026-07-28T00:00:00.000Z",
				requestedBy: "Founder",
			} as AgentWakeEvent,
			key: "test",
		});
		expect((await feeds.get("agent"))?.events).toEqual([
			{ seq: 1, eventId: eventId("agent", "one"), event: renamed(1) },
		]);
		expect(await service.listeners(null)).toEqual(["agent"]);
	});

	it("stops recording once the feed's listeners have lapsed", async () => {
		let now = 1000;
		const { service, feeds } = events({ now: () => now });
		await feeds.insert(newFeed("agent", "workspace", 2000));
		await service.publish(owner.workspaceId, owner.agentId, {
			event: renamed(1),
			key: "one",
		});
		now = 2000;
		await service.publish(owner.workspaceId, owner.agentId, {
			event: renamed(2),
			key: "two",
		});
		expect((await feeds.get("agent"))?.events).toHaveLength(1);
	});

	it("retries a POST that failed, after a wait", async () => {
		let now = Date.parse("2026-07-28T00:00:00.000Z");
		const { service, state, posted, publish } = events({ now: () => now });
		await service.handle(agent, "events/subscribe", subscription, true);
		state.answers.push(500);
		await publish(1);
		await service.idle();
		expect(posted).toHaveLength(1);
		// Not yet due.
		await service.sweep();
		expect(posted).toHaveLength(1);
		now += 1000;
		await service.sweep();
		expect(posted.map((post) => post.id)).toEqual([
			eventId("agent", "rename:1"),
			eventId("agent", "rename:1"),
		]);
		expect(
			await service.handle(agent, "events/subscribe", subscription, true),
		).toMatchObject({
			deliveryStatus: {
				active: true,
				lastDeliveryAt: new Date(now).toISOString(),
				lastError: null,
			},
		});
		await service.sweep();
		expect(posted).toHaveLength(2);
	});

	it("leaves out an event that no longer holds when it is due", async () => {
		const { service, state, posted, publish } = events();
		await service.handle(agent, "events/subscribe", subscription, true);
		state.mayDeliver = false;
		await publish(1);
		await service.idle();
		expect(posted).toEqual([]);
		state.mayDeliver = true;
		await publish(2);
		await service.idle();
		expect(posted.map((post) => post.body.data)).toEqual([
			expect.objectContaining({ previousName: "Name 2" }),
		]);
		// A poll is held to the same rule.
		state.mayDeliver = false;
		const { cursor } = (await service.handle(
			agent,
			"events/poll",
			{ name: "agent.updated" },
			true,
		)) as { cursor: string };
		await publish(3);
		expect(
			await service.handle(
				agent,
				"events/poll",
				{ name: "agent.updated", cursor },
				true,
			),
		).toMatchObject({ events: [], truncated: false });
	});

	it("ends a subscription whose agent lost access, and tells the receiver once", async () => {
		const { service, state, posted, publish, repository } = events();
		const { id } = (await service.handle(
			agent,
			"events/subscribe",
			subscription,
			true,
		)) as { id: string };
		state.authorized = false;
		await publish(1);
		await service.idle();
		expect(posted).toEqual([
			{
				id: expect.stringMatching(/^msg_terminated_[0-9a-f]{32}$/),
				body: {
					type: "terminated",
					error: {
						code: -32024,
						message: "Forbidden",
						data: { reason: "Access revoked" },
					},
				},
			},
		]);
		expect(await repository.get(id)).toMatchObject({
			active: false,
			secret: "",
			queue: [],
		});
		await publish(2);
		await service.idle();
		expect(posted).toHaveLength(1);
	});

	it("reads nothing for a connection that has ended", async () => {
		const { service, state } = events();
		const poll = { name: "agent.updated" };
		await service.handle(agent, "events/poll", poll, true);
		state.authorized = false;
		for (const method of ["events/poll", "events/stream"]) {
			await expect(
				service.handle(agent, method, poll, true),
			).rejects.toMatchObject({
				code: -32024,
				data: { reason: "Access revoked" },
			});
			// A client that opened with initialize reads the code it knows.
			await expect(
				service.handle(agent, method, poll, false),
			).rejects.toMatchObject({ code: -32001 });
		}
		// The refused stream did not count against the agent's streams.
		state.authorized = true;
		await expect(
			service.handle(agent, "events/poll", poll, true),
		).resolves.toMatchObject({ events: [] });
	});

	it("queues an event recorded while the subscription was being stored", async () => {
		const { service, posted, publish, repository } = events();
		const insert = repository.insert.bind(repository);
		// After the feed was read for the replay, before the subscription exists.
		repository.insert = async (value) => {
			await publish(1);
			return insert(value);
		};
		const subscribed = (await service.handle(
			agent,
			"events/subscribe",
			subscription,
			true,
		)) as { cursor: string };
		await service.idle();
		expect(posted.map((post) => post.id)).toEqual([
			eventId("agent", "rename:1"),
		]);
		// The cursor the client was given is before that event, not after it.
		expect(positionOf(subscribed.cursor)?.seq).toBe(0);
		// Reported again, or queued by both paths, it is still sent once.
		await publish(1);
		await service.idle();
		expect(posted).toHaveLength(1);
	});

	it("says so when more was recorded during the storing than the feed holds", async () => {
		const { service, posted, publish, repository } = events();
		const insert = repository.insert.bind(repository);
		repository.insert = async (value) => {
			for (let n = 1; n <= FEED_SIZE + 1; n++) await publish(n);
			return insert(value);
		};
		const subscribed = (await service.handle(
			agent,
			"events/subscribe",
			subscription,
			true,
		)) as { id: string; truncated: boolean };
		// The first of them is gone from the feed, and the client is told.
		expect(subscribed.truncated).toBe(true);
		await service.idle();
		// Everything the feed still held is the subscription's, oldest first.
		expect((await repository.get(subscribed.id))?.seen).toHaveLength(FEED_SIZE);
		expect(posted[0].id).toBe(eventId("agent", "rename:2"));
	});

	it("completes the delivery it sent when an earlier event was queued ahead of it", async () => {
		const { service, posted, publish, repository, state } = events();
		const { id } = (await service.handle(
			agent,
			"events/subscribe",
			subscription,
			true,
		)) as { id: string };
		// While event 2 is being POSTed, event 1 is queued ahead of it.
		const send = state.onPost;
		state.onPost = async () => {
			state.onPost = send;
			const row = await repository.get(id);
			if (!row) throw new Error("no subscription");
			await repository.replace(
				{
					...row,
					version: row.version + 1,
					queue: [
						{
							seq: 0,
							attempts: 0,
							dueAt: 0,
							event: {
								eventId: "evt_earlier",
								name: "agent.updated",
								timestamp: "2026-07-28T00:00:00.000Z",
								cursor: null,
								data: { changes: ["name"], previousName: "Earlier" },
							},
						},
						...row.queue,
					],
				},
				row.version,
			);
		};
		await publish(2);
		await service.idle();
		await service.sweep();
		expect(posted.map((post) => post.id)).toEqual([
			eventId("agent", "rename:2"),
			"evt_earlier",
		]);
		expect((await repository.get(id))?.queue).toEqual([]);
	});

	it("drops a queued event of a type that is no longer offered", async () => {
		const { service, posted, repository } = events();
		const { id } = (await service.handle(
			agent,
			"events/subscribe",
			subscription,
			true,
		)) as { id: string };
		const row = await repository.get(id);
		if (!row) throw new Error("no subscription");
		// As a database upgraded from the channel events would hold it.
		await repository.replace(
			{
				...row,
				version: row.version + 1,
				queue: [
					{
						seq: 0,
						attempts: 0,
						dueAt: 0,
						event: {
							eventId: "legacy",
							name: "channel.message",
							timestamp: "2026-01-01T00:00:00.000Z",
							cursor: null,
							data: { channel_id: "c", message_id: "m" },
						},
					},
				],
			},
			row.version,
		);
		await service.sweep();
		expect(posted).toEqual([]);
		expect(await repository.get(id)).toMatchObject({ active: true, queue: [] });
	});

	it("reaches a subscription with a report that failed the first time", async () => {
		const { service, posted, publish, repository } = events();
		await service.handle(agent, "events/subscribe", subscription, true);
		const lookup = repository.agent.bind(repository);
		let failed = false;
		repository.agent = async (agentId) => {
			if (!failed) {
				failed = true;
				throw new Error("storage is away");
			}
			return lookup(agentId);
		};
		await expect(publish(1)).rejects.toThrow("storage is away");
		// The source reports it again; the feed already holds it.
		await publish(1);
		await service.idle();
		expect(posted.map((post) => post.id)).toEqual([
			eventId("agent", "rename:1"),
		]);
	});

	it("says in the next refresh that a full queue left events out", async () => {
		const { service, publish, repository } = events();
		const { id } = (await service.handle(
			agent,
			"events/subscribe",
			subscription,
			true,
		)) as { id: string };
		// A receiver that is down: its queue fills.
		const row = await repository.get(id);
		if (!row) throw new Error("no subscription");
		await repository.replace(
			{
				...row,
				version: row.version + 1,
				leaseUntil: Date.now() + 60_000,
				queue: Array.from({ length: 1000 }, (_, seq) => ({
					seq,
					attempts: 0,
					dueAt: 0,
					event: {
						eventId: `evt_${seq}`,
						name: "agent.updated",
						timestamp: "2026-07-28T00:00:00.000Z",
						cursor: null,
						data: {},
					},
				})),
			},
			row.version,
		);
		await publish(1);
		expect((await repository.get(id))?.gap).toBe(true);
		expect(
			await service.handle(agent, "events/subscribe", subscription, true),
		).toMatchObject({ truncated: true });
		expect((await repository.get(id))?.gap).toBe(false);
		await service.close();
	});
});
