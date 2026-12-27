import type { AgentNotifications, AgentWakePayload } from "@autonomo.us/common";
import { MongoClient } from "mongodb";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
	WebhookRequest,
	WebhookTransport,
} from "../src/agent-webhooks/delivery.js";
import { MongoFeedRepository } from "../src/mcp-events/feed.js";
import { MongoEventRepository } from "../src/mcp-events/repository.js";
import { controlPlaneConnection } from "../src/mongo.js";
import { settleBackgroundWork } from "../src/server.js";
import {
	callbackSecret,
	SERVER_INFO,
	SUBSCRIPTION_ID,
	signedBy,
	startEvents,
} from "./mcp-events-helpers.js";
import { mongoAvailable, uniqueMongoUrl } from "./mongo-env.js";

const mongoIsAvailable = await mongoAvailable();

const cleanups: Array<() => Promise<unknown>> = [];
afterEach(async () => {
	for (const close of cleanups.splice(0)) await close();
});

type Occurrence = {
	eventId: string;
	name: string;
	timestamp: string;
	data: Record<string, unknown>;
	cursor?: string;
};
type Polled = {
	events: Occurrence[];
	cursor: string;
	truncated: boolean;
	hasMore: boolean;
	nextPollMs: number;
};
type Subscribed = {
	id: string;
	refreshBefore: string;
	cursor: string;
	truncated: boolean;
	deliveryStatus?: {
		active: boolean;
		lastDeliveryAt: string | null;
		lastError: string | null;
		failedSince?: string;
	};
};
const waitFor = (assertion: () => void | Promise<void>) =>
	vi.waitFor(assertion, { timeout: 5000, interval: 20 });

/** A gateway, an agent, and a way to make something happen to that agent. */
async function start(timing = {}, permissions = ["mcp:read", "mcp:call"]) {
	const gateway = await startEvents(cleanups, timing);
	const scout = await gateway.agent("Scout", permissions);
	let renamed = 0;
	/** Renames the agent, which it is told of as `agent.updated`. */
	const rename = async () => {
		renamed += 1;
		await gateway.ok("PATCH", `/v1/agent-tokens/${scout.id}`, {
			body: { name: `Scout ${renamed}`, description: "", permissions },
		});
		await settleBackgroundWork(gateway.server);
	};
	const poll = (params: Record<string, unknown>) =>
		gateway.result<Polled>(scout.secret, "events/poll", params);
	return { ...gateway, scout, rename, poll };
}

describe("MCP Events: events/list", () => {
	it("offers the events the agent's grants let it hear", async () => {
		const { agent, result } = await startEvents(cleanups);
		const reader = await agent("Reader", ["mcp:read"]);
		expect(await result(reader.secret, "events/list")).toMatchObject({
			events: [],
		});
		const scout = await agent("Scout");
		const listed = await result<{ events: Array<Record<string, unknown>> }>(
			scout.secret,
			"events/list",
		);
		expect(listed.events.map((event) => event.name)).toEqual([
			"decision.outcome",
			"decision.reassigned",
			"decision.waiting",
			"proposal.decided",
			"flag.settled",
			"commitment.overdue",
			"synapse.note_created",
			"synapse.note_updated",
			"synapse.note_deleted",
			"synapse.imported",
			"agent.updated",
			"agent.permissions_changed",
			"agent.token_rolled",
			"agent.token_expiring",
			"webhook.stopped",
			"agent.app_connected",
			"agent.app_disconnected",
			"agent.notified",
		]);
		expect(listed.events[6]).toEqual({
			name: "synapse.note_created",
			description: expect.any(String),
			delivery: ["webhook", "push", "poll"],
			inputSchema: expect.objectContaining({
				type: "object",
				properties: {
					space: expect.objectContaining({
						type: "string",
						enum: ["shared", "global", "agent"],
					}),
				},
			}),
			payloadSchema: expect.objectContaining({ type: "object" }),
		});
		const worker = await agent("Worker", [
			"mcp:read",
			"mcp:call",
			"board:act",
			"board:talk",
			"loops:act",
			"models:chat",
			"web:fetch",
			"organization:decide",
			"synapse:curate",
			"video:generate",
		]);
		const all = await result<{ events: Array<{ name: string }> }>(
			worker.secret,
			"events/list",
		);
		expect(all.events).toHaveLength(33);
		expect(all.events.map((event) => event.name)).toEqual(
			expect.arrayContaining([
				"decision.assigned",
				"loop.assigned",
				"card.assigned",
				"card.changed",
				"thread.changed",
				"thread.mentioned",
				"models.changed",
				"web.changed",
			]),
		);
	});
});

describe("MCP Events: events/poll", () => {
	it("returns what happened after the cursor, once", async () => {
		const { poll, rename, scout, ok, tool } = await start();
		const first = await poll({ name: "agent.updated" });
		expect(first).toMatchObject({
			resultType: "complete",
			events: [],
			cursor: expect.any(String),
			truncated: false,
			hasMore: false,
			nextPollMs: 30_000,
		});
		await rename();
		// Another kind of event on the same feed is not this subscription's.
		await ok("PATCH", `/v1/agent-tokens/${scout.id}`, {
			body: {
				name: "Scout 1",
				description: "",
				permissions: ["mcp:read", "mcp:call", "web:fetch"],
			},
		});
		const second = await poll({ name: "agent.updated", cursor: first.cursor });
		expect(second.events).toEqual([
			{
				eventId: expect.stringMatching(/^evt_[0-9a-f]{40}$/),
				name: "agent.updated",
				timestamp: expect.stringMatching(/^\d{4}-\d\d-\d\dT/),
				data: {
					changes: ["name"],
					previousName: "Scout",
					by: expect.objectContaining({ kind: "user", name: "Founder" }),
				},
			},
		]);
		expect(second.truncated).toBe(false);
		// The agent's inbox gives the same occurrence the same id.
		const { data } = await tool<AgentNotifications>(
			scout.secret,
			"notifications_list",
		);
		expect(data.notifications[0]).toMatchObject({
			id: second.events[0].eventId,
			name: "agent.updated",
		});
		// The same cursor reads the same events again; the new one reads none.
		expect(
			(await poll({ name: "agent.updated", cursor: first.cursor })).events,
		).toEqual(second.events);
		expect(
			(await poll({ name: "agent.updated", cursor: second.cursor })).events,
		).toEqual([]);
		// Without a cursor a poll starts from now.
		expect((await poll({ name: "agent.updated" })).events).toEqual([]);
		const changed = await poll({
			name: "agent.permissions_changed",
			cursor: first.cursor,
		});
		expect(changed.events.map((event) => event.data)).toEqual([
			expect.objectContaining({ added: ["web:fetch"], removed: [] }),
		]);
	});

	it("pages with maxEvents and says when a cursor cannot be resumed", async () => {
		const { poll, rename } = await start();
		const { cursor } = await poll({ name: "agent.updated" });
		await rename();
		await rename();
		await rename();
		const page = await poll({ name: "agent.updated", cursor, maxEvents: 2 });
		expect(page.events.map((event) => event.data.previousName)).toEqual([
			"Scout",
			"Scout 1",
		]);
		expect(page.hasMore).toBe(true);
		const rest = await poll({ name: "agent.updated", cursor: page.cursor });
		expect(rest.events.map((event) => event.data.previousName)).toEqual([
			"Scout 2",
		]);
		expect(rest.hasMore).toBe(false);
		// Only what is recent enough, when the client says how far back it cares.
		await new Promise((resolve) => setTimeout(resolve, 30));
		const recent = await poll({ name: "agent.updated", cursor, maxAgeMs: 1 });
		expect(recent).toMatchObject({ events: [], truncated: true });
		// A cursor of a feed that started over: nothing to replay, and said so.
		const foreign = Buffer.from("1.someotherfeed.3").toString("base64url");
		expect(
			await poll({ name: "agent.updated", cursor: foreign }),
		).toMatchObject({ events: [], truncated: true, hasMore: false });
	});

	it("narrows an event type by its arguments", async () => {
		const { poll, ok, scout } = await start();
		const everywhere = await poll({ name: "synapse.note_created" });
		const shared = await poll({
			name: "synapse.note_created",
			arguments: { space: "shared" },
		});
		await ok(
			"POST",
			"/v1/synapse/spaces/shared/notes",
			{ body: { title: "Ada Lovelace", body: "Wrote the first program." } },
			201,
		);
		await ok(
			"POST",
			`/v1/synapse/spaces/agent-${scout.id}/notes`,
			{ body: { title: "From a person" } },
			201,
		);
		await waitFor(async () =>
			expect(
				(
					await poll({
						name: "synapse.note_created",
						cursor: everywhere.cursor,
					})
				).events.map((event) => [event.data.space, event.data.title]),
			).toEqual([
				["shared", "Ada Lovelace"],
				["agent", "From a person"],
			]),
		);
		expect(
			(
				await poll({
					name: "synapse.note_created",
					arguments: { space: "shared" },
					cursor: shared.cursor,
				})
			).events.map((event) => event.data.title),
		).toEqual(["Ada Lovelace"]);
	});

	it("refuses what it cannot serve, in the numbering of the client's version", async () => {
		const { modern, rpc, scout, agent, callbacks } = await start();
		const codes = async (method: string, params: Record<string, unknown>) => [
			(await modern(scout.secret, method, params)).body.error?.code,
			(await rpc(scout.secret, method, params)).error?.code,
		];
		// [2026-07-28, a client that opened with initialize]
		expect(await codes("events/poll", { name: "no.such.event" })).toEqual([
			-32023, -32602,
		]);
		expect(await codes("events/poll", { name: "card.assigned" })).toEqual([
			-32024, -32001,
		]);
		expect(
			await codes("events/poll", {
				name: "synapse.note_created",
				arguments: { space: "nowhere" },
			}),
		).toEqual([-32602, -32602]);
		expect(
			await codes("events/poll", { name: "agent.updated", cursor: "???" }),
		).toEqual([-32602, -32602]);
		expect(
			await codes("events/poll", { name: "agent.updated", maxEvents: 0 }),
		).toEqual([-32602, -32602]);
		const delivery = {
			mode: "webhook",
			url: "http://receiver.example.com/events",
			secret: callbackSecret(),
		};
		expect(
			await codes("events/subscribe", { name: "agent.updated", delivery }),
		).toEqual([-32602, -32015]);
		callbacks.failChallenge();
		const unverified = {
			name: "agent.updated",
			delivery: { ...delivery, url: "https://receiver.example.com/events" },
		};
		const refused = await modern(scout.secret, "events/subscribe", unverified);
		expect(refused.body.error).toMatchObject({
			code: -32027,
			data: { reason: "challenge_failed" },
		});
		expect(
			(await rpc(scout.secret, "events/subscribe", unverified)).error?.code,
		).toBe(-32015);
		// Listing is reading; everything else needs the grant to call.
		const reader = await agent("Reader", ["mcp:read"]);
		expect(
			(await modern(reader.secret, "events/poll", { name: "agent.updated" }))
				.body.error?.code,
		).toBe(-32024);
	});
});

describe("MCP Events: events/stream", () => {
	const timing = {
		heartbeatMs: 40,
		minHeartbeatMs: 20,
		rereadMs: 25,
		streamMs: 700,
	};

	it("pushes events as they happen, heartbeats, and ends with a result", async () => {
		const { stream, rename, scout } = await start(timing);
		const opened = await stream(scout.secret, "events/stream", {
			name: "agent.updated",
		});
		const tagged = { [SUBSCRIPTION_ID]: "stream-1" };
		const active = await opened.next();
		expect(active).toEqual({
			jsonrpc: "2.0",
			method: "notifications/events/active",
			params: {
				cursor: expect.any(String),
				truncated: false,
				heartbeatMs: 40,
				_meta: tagged,
			},
		});
		await rename();
		const event = await opened.until("notifications/events/event");
		expect(event.params).toEqual({
			eventId: expect.stringMatching(/^evt_/),
			name: "agent.updated",
			timestamp: expect.any(String),
			data: expect.objectContaining({ previousName: "Scout" }),
			cursor: expect.any(String),
			_meta: tagged,
		});
		const heartbeat = await opened.until("notifications/events/heartbeat");
		expect(heartbeat.params).toEqual({
			// Nothing else happened: the heartbeat stands where the event left off.
			cursor: event.params?.cursor,
			_meta: tagged,
		});
		const frames = await opened.rest();
		expect(frames.at(-1)).toEqual({
			jsonrpc: "2.0",
			id: "stream-1",
			result: {
				resultType: "complete",
				_meta: { ...tagged, [SERVER_INFO]: expect.any(Object) },
			},
		});
		expect(
			frames
				.slice(0, -1)
				.every((frame) => frame.method === "notifications/events/heartbeat"),
		).toBe(true);

		// What happened while no stream was open is replayed from the cursor.
		await rename();
		const resumed = await stream(scout.secret, "events/stream", {
			name: "agent.updated",
			cursor: event.params?.cursor,
			heartbeatMs: 30,
		});
		expect((await resumed.next())?.params).toMatchObject({
			truncated: false,
			heartbeatMs: 30,
		});
		expect((await resumed.next())?.params).toMatchObject({
			name: "agent.updated",
			data: { previousName: "Scout 1" },
		});
		resumed.hangUp();
	});

	it("ends a stream when the agent is revoked", async () => {
		const { stream, scout, ok } = await start(timing);
		const opened = await stream(scout.secret, "events/stream", {
			name: "agent.updated",
		});
		await opened.until("notifications/events/active");
		await ok("DELETE", `/v1/agent-tokens/${scout.id}`);
		const terminated = await opened.until("notifications/events/terminated");
		expect(terminated.params?.error).toEqual({
			code: -32024,
			message: "Forbidden",
			data: { reason: "Access revoked" },
		});
		expect((await opened.rest()).at(-1)).toMatchObject({ id: "stream-1" });
	});

	it("bounds the streams one agent holds open", async () => {
		const { stream, modern, scout } = await start({
			...timing,
			streamMs: 60_000,
		});
		const streams = await Promise.all(
			Array.from({ length: 20 }, (_, index) =>
				stream(
					scout.secret,
					"events/stream",
					{ name: "agent.updated" },
					`stream-${index}`,
				),
			),
		);
		await Promise.all(streams.map((opened) => opened.next()));
		const refused = await modern(scout.secret, "events/stream", {
			name: "agent.updated",
		});
		expect(refused.body.error).toMatchObject({
			code: -32025,
			data: { limit: "streams", max: 20 },
		});
		// Closing the gateway ends the streams that are still open.
		for (const opened of streams.slice(0, 10)) opened.hangUp();
	});
});

describe("MCP Events: events/subscribe", () => {
	const delivery = (secret = callbackSecret()) => ({
		mode: "webhook",
		url: "https://receiver.example.com/events",
		secret,
	});

	it("filters a board change by the scope it is sent with", async () => {
		const gateway = await startEvents(cleanups);
		const { result, ok, callbacks, workspaceId } = gateway;
		const scout = await gateway.agent("Scout", [
			"mcp:read",
			"mcp:call",
			"board:read",
			"board:act",
		]);
		await result<Subscribed>(scout.secret, "events/subscribe", {
			name: "card.changed",
			arguments: { scope: "board" },
			delivery: delivery(),
		});
		const make = (title: string, assignee: object | null) =>
			ok(
				"POST",
				`/v1/${workspaceId}/board/cards`,
				{ body: { title, assignee } },
				201,
			);
		// Its own card is told to it once, as its own, and never as the board's.
		await make("Scout's own", { kind: "agent", id: scout.id });
		await make("Someone's", null);
		await settleBackgroundWork(gateway.server);
		await waitFor(() => expect(callbacks.received.length).toBeGreaterThan(0));
		expect(callbacks.received.map((post) => post.body.data)).toEqual([
			expect.objectContaining({ scope: "board", title: "Someone's" }),
		]);
	});

	it("verifies the receiver, then POSTs each event to it, signed", async () => {
		const { result, rename, scout, callbacks, poll } = await start();
		const to = delivery();
		const subscribed = await result<Subscribed>(
			scout.secret,
			"events/subscribe",
			{ name: "agent.updated", delivery: to },
		);
		expect(subscribed).toMatchObject({
			id: expect.stringMatching(/^sub_[0-9a-f]{64}$/),
			refreshBefore: expect.stringMatching(/^\d{4}-\d\d-\d\dT/),
			cursor: expect.any(String),
			truncated: false,
		});
		expect(subscribed.deliveryStatus).toBeUndefined();
		expect(Date.parse(subscribed.refreshBefore) - Date.now()).toBeGreaterThan(
			23 * 3_600_000,
		);
		expect(callbacks.challenges).toHaveLength(1);
		expect(signedBy(to.secret, callbacks.challenges[0])).toBe(true);
		expect(callbacks.challenges[0].headers["X-MCP-Subscription-Id"]).toBe(
			subscribed.id,
		);

		await rename();
		await waitFor(() => expect(callbacks.received).toHaveLength(1));
		const [post] = callbacks.received;
		expect(post.url).toBe(to.url);
		expect(signedBy(to.secret, post)).toBe(true);
		expect(post.headers["X-MCP-Subscription-Id"]).toBe(subscribed.id);
		expect(post.body).toEqual({
			eventId: post.headers["webhook-id"],
			name: "agent.updated",
			timestamp: expect.any(String),
			data: expect.objectContaining({ previousName: "Scout" }),
			cursor: expect.any(String),
		});
		// A poll from where the subscription began reads the same occurrence.
		const polled = await poll({
			name: "agent.updated",
			cursor: subscribed.cursor,
		});
		expect(polled.events.map((event) => event.eventId)).toEqual([
			post.body.eventId,
		]);

		// A refresh keeps the subscription, without asking the receiver again.
		const refreshed = await result<Subscribed>(
			scout.secret,
			"events/subscribe",
			{ name: "agent.updated", delivery: to },
		);
		expect(refreshed.id).toBe(subscribed.id);
		expect(refreshed.cursor).toBe(post.body.cursor);
		expect(refreshed.deliveryStatus).toEqual({
			active: true,
			lastDeliveryAt: expect.any(String),
			lastError: null,
		});
		expect(callbacks.challenges).toHaveLength(1);
		expect(callbacks.received).toHaveLength(1);
	});

	it("drops one refused event and goes on; unsubscribe ends it", async () => {
		const { result, rename, scout, callbacks, server } = await start();
		const to = delivery();
		const params = { name: "agent.updated", delivery: to };
		await result(scout.secret, "events/subscribe", params);
		// 410 refuses this event alone.
		callbacks.answer(410);
		await rename();
		await waitFor(() => expect(callbacks.received).toHaveLength(1));
		await settleBackgroundWork(server);
		expect(
			(await result<Subscribed>(scout.secret, "events/subscribe", params))
				.deliveryStatus,
		).toEqual({
			active: true,
			lastDeliveryAt: null,
			lastError: "http_4xx",
			failedSince: expect.any(String),
		});
		await rename();
		await waitFor(() => expect(callbacks.received).toHaveLength(2));
		expect(callbacks.received[1].body.data).toMatchObject({
			previousName: "Scout 1",
		});
		await settleBackgroundWork(server);
		expect(
			(await result<Subscribed>(scout.secret, "events/subscribe", params))
				.deliveryStatus,
		).toEqual({
			active: true,
			lastDeliveryAt: expect.any(String),
			lastError: null,
		});

		expect(
			await result(scout.secret, "events/unsubscribe", {
				name: "agent.updated",
				delivery: { url: to.url },
			}),
		).toMatchObject({ resultType: "complete" });
		await rename();
		await settleBackgroundWork(server);
		expect(callbacks.received).toHaveLength(2);
		// Ending a subscription that has ended is not an error.
		expect(
			await result(scout.secret, "events/unsubscribe", {
				name: "agent.updated",
				delivery: { mode: "webhook", url: to.url },
			}),
		).toMatchObject({ resultType: "complete" });
	});

	it("replays from a cursor when a subscription starts", async () => {
		const { result, rename, scout, callbacks, poll } = await start();
		const { cursor } = await poll({ name: "agent.updated" });
		await rename();
		await rename();
		const subscribed = await result<Subscribed>(
			scout.secret,
			"events/subscribe",
			{ name: "agent.updated", delivery: delivery(), cursor },
		);
		expect(subscribed.truncated).toBe(false);
		// Nothing was accepted yet: the subscription stands where the client did.
		expect(subscribed.cursor).toBe(cursor);
		await waitFor(() => expect(callbacks.received).toHaveLength(2));
		expect(callbacks.received.map((post) => post.body.data)).toMatchObject([
			{ previousName: "Scout" },
			{ previousName: "Scout 1" },
		]);
	});
});

describe("MCP Events beside an agent's webhook", () => {
	it("tells both of the same event", async () => {
		const posts: AgentWakePayload[] = [];
		const webhookTransport: WebhookTransport = Object.assign(
			async (request: WebhookRequest) => {
				posts.push(JSON.parse(request.body) as AgentWakePayload);
				return { status: 200, retryAfter: null };
			},
			{ pinsAddress: false as const },
		);
		const gateway = await startEvents(
			cleanups,
			{},
			{ agentWebhooks: { transport: webhookTransport, timing: { gapMs: 20 } } },
		);
		const scout = await gateway.agent("Scout");
		await gateway.ok(
			"POST",
			`/v1/agents/${scout.id}/webhook`,
			{
				body: { url: "https://hooks.example.com/scout", events: ["proposals"] },
			},
			201,
		);
		const { cursor } = await gateway.result<Polled>(
			scout.secret,
			"events/poll",
			{ name: "proposal.decided" },
		);
		const proposed = await gateway.tool<{ id: string }>(
			scout.secret,
			"synapse_propose",
			{ action: "create", title: "Ada", body: "A note.", reason: "Needed." },
		);
		await gateway.ok(
			"POST",
			`/v1/synapse/proposals/${proposed.data.id}/decide`,
			{ body: { decision: "approve" } },
		);
		await waitFor(() => expect(posts).toHaveLength(1));
		expect(posts[0].data.events).toEqual([
			expect.objectContaining({
				type: "proposal.decided",
				proposalId: proposed.data.id,
				status: "approved",
			}),
		]);
		const polled = await gateway.result<Polled>(scout.secret, "events/poll", {
			name: "proposal.decided",
			cursor,
		});
		expect(polled.events).toEqual([
			{
				eventId: expect.any(String),
				name: "proposal.decided",
				timestamp: posts[0].data.events[0].at,
				data: {
					proposalId: proposed.data.id,
					action: "create",
					title: "Ada",
					status: "approved",
					decidedBy: "Founder",
				},
			},
		]);
	});
});

describe.skipIf(!mongoIsAvailable)("MCP Events kept in MongoDB", () => {
	it("polls, streams and delivers from stored feeds and subscriptions", async () => {
		const url = uniqueMongoUrl("mcpe2e");
		const mongo = controlPlaneConnection(url);
		cleanups.push(async () => {
			await mongo.close();
			const cleanup = new MongoClient(url);
			try {
				await cleanup.db().dropDatabase();
			} finally {
				await cleanup.close();
			}
		});
		const feeds = new MongoFeedRepository(mongo);
		const gateway = await startEvents(
			cleanups,
			{ heartbeatMs: 40, minHeartbeatMs: 20, rereadMs: 25 },
			{},
			{ repository: new MongoEventRepository(mongo), feeds },
		);
		const scout = await gateway.agent("Scout");
		const { cursor } = await gateway.result<Polled>(
			scout.secret,
			"events/poll",
			{ name: "agent.updated" },
		);
		expect(await feeds.listening(gateway.workspaceId, Date.now())).toEqual([
			scout.id,
		]);
		const subscribed = await gateway.result<Subscribed>(
			scout.secret,
			"events/subscribe",
			{
				name: "agent.updated",
				delivery: {
					mode: "webhook",
					url: "https://receiver.example.com/events",
					secret: callbackSecret(),
				},
			},
		);
		const opened = await gateway.stream(scout.secret, "events/stream", {
			name: "agent.updated",
		});
		await opened.until("notifications/events/active");
		await gateway.ok("PATCH", `/v1/agent-tokens/${scout.id}`, {
			body: {
				name: "Scout 1",
				description: "",
				permissions: ["mcp:read", "mcp:call"],
			},
		});
		const pushed = await opened.until("notifications/events/event");
		opened.hangUp();
		await waitFor(() => expect(gateway.callbacks.received).toHaveLength(1));
		const [post] = gateway.callbacks.received;
		expect(post.headers["X-MCP-Subscription-Id"]).toBe(subscribed.id);
		const polled = await gateway.result<Polled>(scout.secret, "events/poll", {
			name: "agent.updated",
			cursor,
		});
		// One occurrence, whichever way it arrives.
		expect(polled.events.map((event) => event.eventId)).toEqual([
			post.body.eventId,
		]);
		expect(pushed.params?.eventId).toBe(post.body.eventId);
		expect(pushed.params?.cursor).toBe(polled.cursor);
	});
});

describe("MCP Events: agent.notified", () => {
	const WORKER = [
		"mcp:read",
		"mcp:call",
		"board:act",
		"board:talk",
		"board:read",
	];
	/** An agent, and a person who works on its card and on one that is not its own. */
	const working = async () => {
		const gateway = await start({}, WORKER);
		const { ok, scout, workspaceId, server } = gateway;
		const base = `/v1/${workspaceId}/board`;
		const card = async (assignee: object | null) => {
			const body = { title: "Cut the trailer", assignee };
			await ok("POST", `${base}/cards`, { body }, 201);
		};
		const note = (id: string) =>
			ok("POST", `${base}/cards/${id}/notes`, { body: { text: "Mind it." } });
		const work = async () => {
			await card({ kind: "agent", id: scout.id });
			await card(null);
			await note("B-1");
			await note("B-2");
			const about = { subject: "Music", text: "Which track?", card: "B-1" };
			await ok("POST", `${base}/threads`, { body: about }, 201);
			await settleBackgroundWork(server);
		};
		return { ...gateway, base, work };
	};
	const said = (events: Occurrence[]) =>
		events.map(({ name, data }) => [name, data.type, data.cardId]);

	it("tells one subscription of all that concerns the agent, each once", async () => {
		const { poll, work, stream, scout } = await working();
		const { cursor } = await poll({ name: "agent.notified" });
		await work();

		const all = await poll({ name: "agent.notified", cursor });
		// Not that the assignment changed the card too, and nothing of B-2.
		expect(said(all.events)).toEqual([
			["agent.notified", "card.assigned", "B-1"],
			["agent.notified", "card.changed", "B-1"],
			["agent.notified", "thread.changed", "B-1"],
		]);
		const changes = await poll({ name: "card.changed", cursor });
		expect(changes.events).toHaveLength(4);
		// One occurrence has one id, under either name.
		expect(changes.events.map((event) => event.eventId)).toContain(
			all.events[1].eventId,
		);

		const open = await stream(scout.secret, "events/stream", {
			name: "agent.notified",
			cursor,
		});
		const { params } = await open.until("notifications/events/event");
		open.hangUp();
		expect(params).toMatchObject(all.events[0]);

		const filtered = async (args: object) =>
			said(
				(await poll({ name: "agent.notified", cursor, arguments: args }))
					.events,
			).map(([, type]) => type);
		expect(await filtered({ type: "card.changed" })).toEqual(["card.changed"]);
		expect(await filtered({ threadId: "T-1" })).toEqual(["thread.changed"]);
		expect(await filtered({ cardId: "B-2" })).toEqual([]);
	});

	it("sends them to a callback, and holds each to the agent's grants", async () => {
		const { result, scout, work, callbacks, ok, server, base } =
			await working();
		await result<Subscribed>(scout.secret, "events/subscribe", {
			name: "agent.notified",
			delivery: {
				mode: "webhook",
				url: "https://client.example.com/events",
				secret: callbackSecret(),
			},
		});
		await work();
		await waitFor(() => expect(callbacks.received).toHaveLength(3));
		expect(
			said(callbacks.received.map((post) => post.body as Occurrence)),
		).toEqual([
			["agent.notified", "card.assigned", "B-1"],
			["agent.notified", "card.changed", "B-1"],
			["agent.notified", "thread.changed", "B-1"],
		]);

		await ok("PATCH", `/v1/agent-tokens/${scout.id}`, {
			body: {
				name: "Scout",
				description: "",
				permissions: WORKER.filter((grant) => grant !== "board:talk"),
			},
		});
		await ok("POST", `${base}/threads/T-1/messages`, {
			body: { text: "Or silence?" },
		});
		await settleBackgroundWork(server);
		await waitFor(() => expect(callbacks.received).toHaveLength(4));
		expect(callbacks.received[3].body).toMatchObject({
			data: { type: "agent.permissions_changed" },
		});
	});
});
