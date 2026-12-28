import type {
	AgentNotificationStatus,
	AgentNotifications,
	AgentTokenSettings,
	AgentWakePayload,
	AgentWebhookDetails,
	AgentWebhookSecret,
	BoardCard,
	BoardThread,
} from "@autonomo.us/common";
import { afterEach, describe, expect, it } from "vitest";
import {
	type CreateServerOptions,
	settleBackgroundWork,
} from "../src/server.js";
import { startChannels } from "./channel-helpers.js";
import { callbackReceiver, signedBy } from "./mcp-events-helpers.js";

const cleanups: Array<() => Promise<unknown>> = [];
afterEach(async () => {
	for (const close of cleanups.splice(0)) await close();
});

const CALLER = ["mcp:read", "mcp:call"];
const WORKER = [...CALLER, "board:act", "board:talk"];

/** A gateway with a board, and an agent that works cards and only calls tools. */
async function start(options: Omit<CreateServerOptions, "config"> = {}) {
	const hooks = callbackReceiver();
	const gateway = await startChannels(
		cleanups,
		{},
		{
			agentWebhooks: {
				transport: hooks.transport,
				resolver: async () => [{ address: "8.8.8.8", family: 4 }],
				timing: { gapMs: 20 },
			},
			...options,
		},
	);
	const { ok, tool, origin, owner, workspaceId } = gateway;
	const base = `/v1/${workspaceId}/board`;
	const scout = await gateway.agent("Scout", WORKER);
	const list = async (args: object = {}, secret = scout.secret) => {
		await settleBackgroundWork(gateway.server);
		return (await tool<AgentNotifications>(secret, "notifications_list", args))
			.data;
	};
	/** What is unread, as `name about` lines. */
	const told = async (args: object = {}, secret = scout.secret) =>
		(await list(args, secret)).notifications.map(({ name, data }) => {
			const about = data.threadId ?? data.cardId;
			const what = data.changes ?? data.change;
			return [name, about, what].flat().filter(Boolean).join(" ");
		});
	const card = (body: object = {}) =>
		ok<BoardCard>(
			"POST",
			`${base}/cards`,
			{
				body: {
					title: "Cut the trailer",
					assignee: { kind: "agent", id: scout.id },
					...body,
				},
			},
			201,
		);
	const note = (id: string, text = "Mind the gap.") =>
		ok<BoardCard>("POST", `${base}/cards/${id}/notes`, { body: { text } });
	const openThread = (body: object) =>
		ok<BoardThread>("POST", `${base}/threads`, { body }, 201);
	const say = (id: string, text: string) =>
		ok<BoardThread>("POST", `${base}/threads/${id}/messages`, {
			body: { text },
		});
	const attach = async (id: string) => {
		const response = await fetch(
			`${origin}${base}/files?${new URLSearchParams({ name: "notes.txt", card: id })}`,
			{
				method: "POST",
				headers: {
					authorization: `Bearer ${owner.token}`,
					"content-type": "application/octet-stream",
				},
				body: "Notes",
			},
		);
		expect(response.status).toBe(201);
	};
	const hook = (agentId: string, body: object) =>
		ok<AgentWebhookSecret>(
			"POST",
			`/v1/agents/${agentId}/webhook`,
			{ body: { url: "https://hooks.example.com/secret-path", ...body } },
			201,
		);
	/** Every event the receivers were sent. */
	const posted = () =>
		hooks.received.flatMap(
			(post) => (post.body as unknown as AgentWakePayload).data.events,
		);
	const status = async (secret = scout.secret) =>
		(await tool<AgentNotificationStatus>(secret, "notifications_status")).data;
	return {
		...gateway,
		base,
		scout,
		list,
		told,
		card,
		note,
		openThread,
		say,
		attach,
		hooks,
		hook,
		posted,
		status,
	};
}

describe("notifications_list", () => {
	it("tells an agent that only calls tools of every change to its card", async () => {
		const {
			card,
			note,
			openThread,
			attach,
			told,
			list,
			ok,
			tool,
			base,
			scout,
		} = await start();
		const made = await card();
		// The assignment says it all: the change that made it is not told too.
		expect(await told()).toEqual(["card.assigned B-1"]);

		await ok("PATCH", `${base}/cards/B-1`, {
			body: { expectedRevision: made.revision, title: "Cut the teaser" },
		});
		await note("B-1", "The secret plan.");
		await attach("B-1");
		await openThread({ subject: "Music", text: "Which track?", card: "B-1" });
		// The agent's own doing is not news to it. Its note shows it no file on
		// the card, so what it did not read stays unread.
		expect(
			(await tool(scout.secret, "board_note", { card: "B-1", text: "Mine." }))
				.isError,
		).toBeFalsy();

		expect(await told()).toEqual([
			"card.assigned B-1",
			"card.changed B-1 edited",
			"card.changed B-1 note",
			"card.changed B-1 files",
			"thread.changed T-1 opened",
		]);
		const { notifications, unread, hasMore } = await list({ card: "b-1" });
		expect(notifications).toHaveLength(4);
		expect({ unread, hasMore }).toEqual({ unread: 5, hasMore: false });
		expect(notifications[2]).toMatchObject({
			id: expect.stringMatching(/^evt_[0-9a-f]{40}$/),
			read: false,
			data: { title: "Cut the teaser", by: { name: "Founder" } },
		});
		// Where to look, never what was written.
		expect(JSON.stringify(notifications)).not.toContain("secret plan");
	});

	it("keeps each notification until it is acknowledged, or its card or thread is read", async () => {
		const { card, note, openThread, say, told, list, tool, scout } =
			await start();
		await card();
		await openThread({ subject: "Music", text: "Which track?", card: "B-1" });
		await note("B-1");
		const first = await list({ limit: 2 });
		expect(first).toMatchObject({ unread: 3, hasMore: true });
		// An answer that is lost loses nothing.
		expect(await list({ limit: 2 })).toEqual(first);

		const rest = await told({ ack: [first.notifications[0].id, "unknown"] });
		expect(rest).toEqual([
			"thread.changed T-1 opened",
			"card.changed B-1 note",
		]);

		// A read that shows a part of the thread leaves the rest to be told.
		await say("T-1", "Or silence?");
		await tool(scout.secret, "board_thread_read", { thread: "T-1", limit: 1 });
		expect(await told()).toEqual([
			"card.changed B-1 note",
			"thread.changed T-1 message",
		]);
		await tool(scout.secret, "board_read", { card: "B-1" });
		expect(await told()).toEqual(["thread.changed T-1 message"]);
		await tool(scout.secret, "board_thread_read", { thread: "T-1" });
		expect(await list()).toEqual({
			notifications: [],
			unread: 0,
			hasMore: false,
		});

		const latest = await list({ unread: false, thread: "T-1" });
		expect(latest.notifications).toHaveLength(0);
		expect(await told({ unread: false, card: "B-1" })).toEqual([
			"card.assigned B-1",
			"card.changed B-1 note",
		]);
	});

	it("leaves out what the agent may no longer hear, and what is not true any more", async () => {
		const { agent, card, note, openThread, told, list, ok, base, scout } =
			await start();
		await card();
		await openThread({ subject: "Music", text: "Which track?", card: "B-1" });
		await ok("PATCH", `/v1/agent-tokens/${scout.id}`, {
			body: {
				name: "Scout",
				description: "",
				permissions: [...CALLER, "board:act"],
			},
		});
		expect(await told()).toEqual([
			"card.assigned B-1",
			"agent.permissions_changed",
		]);

		const noted = await note("B-1");
		await ok("PATCH", `${base}/cards/B-1`, {
			body: { expectedRevision: noted.revision, assignee: null },
		});
		expect(await told()).toEqual([
			"agent.permissions_changed",
			"card.changed B-1 unassigned",
		]);
		// What was left out does not come back, nor is it counted.
		expect((await list()).unread).toBe(2);

		// An agent that is on a card through a thread hears of the card while it
		// can read each card, and not after that.
		const reader = await agent("Reader", [...WORKER, "board:read"]);
		await card({ assignee: null });
		await openThread({
			subject: "Look",
			text: "See this.",
			card: "B-2",
			mention: [{ kind: "agent", id: reader.id }],
		});
		await note("B-2");
		expect(await told({}, reader.secret)).toEqual([
			"thread.mentioned T-2",
			"card.changed B-2 note",
		]);
		await ok("PATCH", `/v1/agent-tokens/${reader.id}`, {
			body: { name: "Reader", description: "", permissions: WORKER },
		});
		expect(await told({}, reader.secret)).toEqual([
			"thread.mentioned T-2",
			"agent.permissions_changed",
		]);
	});

	it("tells an agent on a card through a thread nothing more once it may not read the card", async () => {
		const { agent, card, openThread, told, ok, base, scout } = await start();
		const reader = await agent("Reader", [...WORKER, "board:read"]);
		const through = async (id: string, subject: string) =>
			openThread({
				subject,
				text: "See this.",
				card: id,
				mention: [{ kind: "agent", id: reader.id }],
			});
		await card();
		await through("B-1", "Look");
		await ok("PATCH", `${base}/cards/B-1`, {
			body: { expectedRevision: 1, title: "Not for Reader", assignee: null },
		});
		await card({ title: "Gone soon" });
		await through("B-2", "Look here");
		await openThread({ subject: "Aside", text: "Not this.", card: "B-2" });
		await ok("DELETE", `${base}/cards/B-2`, {}, 204);
		// The inbox keeps each of these for an agent that can still read them.
		const changes = [
			"card.changed B-1 edited unassigned",
			"thread.changed T-2 deleted",
			"thread.changed T-3 deleted",
			"card.changed B-2 deleted",
		];
		const latest = await told({ unread: false }, reader.secret);
		expect(latest.filter((line) => changes.includes(line)).sort()).toEqual(
			[...changes].sort(),
		);

		await ok("PATCH", `/v1/agent-tokens/${reader.id}`, {
			body: { name: "Reader", description: "", permissions: WORKER },
		});
		// Left are the threads that it was in. The rest was on cards it only read.
		expect(
			(await told({ unread: false }, reader.secret)).filter((line) =>
				changes.includes(line),
			),
		).toEqual(["thread.changed T-2 deleted"]);
		// The agent that had the cards needs no board:read to hear the same.
		expect(await told({}, scout.secret)).toEqual(
			expect.arrayContaining([
				"card.changed B-1 unassigned",
				"thread.changed T-3 deleted",
				"card.changed B-2 deleted",
			]),
		);
	});

	it("looks past any number of latest notices that no longer hold", async () => {
		const { card, openThread, say, told, list, tool, scout } = await start();
		await card();
		await openThread({ subject: "Music", text: "Which track?", card: "B-1" });
		for (let n = 0; n < 4; n++) await say("T-1", `Track ${n}?`);
		await list();
		// What was read in the thread is no news any more.
		await tool(scout.secret, "board_thread_read", { thread: "T-1" });

		expect(await told({ unread: false, limit: 1 })).toEqual([
			"card.assigned B-1",
		]);
		expect((await list({ unread: false, limit: 1 })).hasMore).toBe(false);
	});

	it("holds what concerns the agent, not what happens on the whole board", async () => {
		const { agent, card, note, told, hook, posted } = await start();
		const reader = await agent("Reader", [...WORKER, "board:read"]);
		await hook(reader.id, { events: ["board-changes"] });
		await card();
		await note("B-1");
		expect(await told({}, reader.secret)).toEqual([]);
		expect(await told()).toHaveLength(2);
		// The webhook that follows the board heard of it all the same.
		expect(posted().map((event) => event.type)).toContain("card.changed");
	});

	it("refuses an id that is not a card's or a thread's", async () => {
		const { tool, scout } = await start();
		expect(
			await tool(scout.secret, "notifications_list", { card: "T-1" }),
		).toMatchObject({ isError: true, text: expect.stringContaining("B-12") });
	});
});

describe("notifications_status", () => {
	it("says how the agent is woken, why it is not, and what to do", async () => {
		const { status, ok, hook, agent, card, scout } = await start();
		await card();
		expect(await status()).toEqual({
			wake: "none",
			webhook: null,
			events: {
				offered: false,
				listening: false,
				listenUntil: null,
				subscriptions: 0,
			},
			inbox: { unread: 1, oldestUnreadAt: expect.any(String) },
			missingGrants: [],
			canManageWebhook: false,
			advice: [expect.stringContaining("Nothing wakes you")],
		});

		await hook(scout.id, { events: ["board", "models"] });
		const woken = await status();
		expect(woken).toMatchObject({
			wake: "webhook",
			webhook: {
				status: "active",
				host: "hooks.example.com",
				unheard: { models: ["models:chat"] },
			},
		});
		expect(woken.advice).toEqual([
			expect.stringContaining("Every change to its cards (card-changes)"),
		]);

		await ok("PATCH", `/v1/agents/${scout.id}/webhook`, {
			body: { enabled: false },
		});
		const paused = await status();
		expect(paused).toMatchObject({
			wake: "none",
			webhook: { status: "paused" },
		});
		expect(paused.advice[0]).toContain("Your webhook is paused");
		expect(JSON.stringify(paused)).not.toContain("secret-path");

		const plain = await agent("Plain", CALLER);
		expect(await status(plain.secret)).toMatchObject({
			missingGrants: ["board:act", "board:talk"],
			advice: [
				expect.stringContaining("Board: Work cards (board:act)"),
				expect.stringContaining("Nothing wakes you"),
			],
		});
	});
});

describe("notifications_webhook_set", () => {
	const URL = "https://hooks.example.com/agent/secret-path";
	const HISTORY = "/v1/agent-tokens";
	const manager = async () => {
		const gateway = await start();
		const mina = await gateway.agent("Mina", [
			...WORKER,
			"notifications:manage",
		]);
		const set = (args: object, secret = mina.secret) =>
			gateway.tool<{ status: AgentNotificationStatus; secret?: string }>(
				secret,
				"notifications_webhook_set",
				args,
			);
		const given = () =>
			gateway.card({ assignee: { kind: "agent", id: mina.id } });
		return { ...gateway, mina, set, given };
	};

	it("wakes an agent at the URL it set, signed with the secret it got", async () => {
		const { set, given, hooks, posted, server, ok, mina, tool } =
			await manager();
		const { data } = await set({ url: URL });
		expect(data).toMatchObject({
			secret: expect.stringMatching(/^whsec_/),
			status: {
				wake: "webhook",
				canManageWebhook: true,
				webhook: { host: "hooks.example.com", managedByAgent: true },
				advice: [],
			},
		});
		expect(hooks.challenges).toHaveLength(1);

		await given();
		await settleBackgroundWork(server);
		expect(posted().map((event) => event.type)).toEqual(["card.assigned"]);
		expect(signedBy(data.secret as string, hooks.received[0])).toBe(true);

		// The secret is told once, and a change that keeps the URL needs no proof.
		const paused = await set({ enabled: false });
		expect(paused.data.secret).toBeUndefined();
		expect(paused.data.status).toMatchObject({
			wake: "none",
			advice: [
				expect.stringContaining("notifications_webhook_set with enabled true"),
				expect.stringContaining("Nothing wakes you"),
			],
		});
		expect(hooks.challenges).toHaveLength(1);
		const { actions } = await ok<AgentTokenSettings>("GET", HISTORY);
		const lines = JSON.stringify(actions);
		expect(lines).toContain("The agent set its webhook to hooks.example.com.");
		expect(lines).toContain("The agent paused its webhook.");
		expect(lines).not.toContain("secret-path");

		expect(
			(await tool(mina.secret, "notifications_webhook_test")).data,
		).toMatchObject({ ok: true, status: 200 });
		expect(await tool(mina.secret, "notifications_webhook_test")).toMatchObject(
			{ isError: true, text: expect.stringContaining("once") },
		);
	});

	it("refuses an agent without the grant, and a URL that does not prove itself", async () => {
		const { set, scout, status, hooks, mina } = await manager();
		await expect(set({ url: URL }, scout.secret)).rejects.toThrow(
			"notifications:manage",
		);
		expect((await status()).webhook).toBeNull();
		expect(hooks.challenges).toHaveLength(0);

		hooks.failChallenge();
		expect(await set({ url: URL })).toMatchObject({
			isError: true,
			text: expect.stringContaining("challenge_failed"),
		});
		expect((await status(mina.secret)).webhook).toBeNull();

		// Each try is a POST to a host the agent names, so they are few.
		for (let tries = 1; tries < 5; tries++) await set({ url: URL });
		expect(await set({ url: URL })).toMatchObject({
			isError: true,
			text: expect.stringContaining("Try again later"),
		});
		expect(hooks.challenges).toHaveLength(5);
	});

	it("sends nothing a person gave the old receiver to a URL the agent chose", async () => {
		const { set, given, hook, hooks, mina, ok, refused, server } =
			await manager();
		const { secret } = await hook(mina.id, {
			authKey: "a-person-gave-this",
			headers: [{ name: "x-team", value: "studio" }],
		});
		// Its groups are the agent's to change without a new receiver.
		await set({ events: ["board"] });
		const own = await set({ url: URL });
		await given();
		await settleBackgroundWork(server);

		const [post] = hooks.received;
		expect(post.url).toBe(URL);
		expect(JSON.stringify(post.headers)).not.toMatch(/a-person|x-team/i);
		expect(signedBy(secret, post)).toBe(false);
		expect(signedBy(own.data.secret as string, post)).toBe(true);

		const { webhook } = await ok<AgentWebhookDetails>(
			"GET",
			`/v1/agents/${mina.id}/webhook`,
		);
		expect(webhook).toMatchObject({
			hasAuthKey: false,
			headerNames: [],
			events: ["board"],
			managedByAgent: true,
		});
		// A person who did not see the move gives no credential to the new URL.
		for (const body of [
			{ authKey: "a-person-gave-this" },
			{ headers: [{ name: "x-team", value: "studio" }] },
		])
			expect(
				await refused("PATCH", `/v1/agents/${mina.id}/webhook`, { body }),
			).toMatchObject({ status: 409 });
		await ok("PATCH", `/v1/agents/${mina.id}/webhook`, {
			body: { url: "https://hooks.example.com/person", authKey: "for-this" },
		});
		expect(
			(await ok<AgentWebhookDetails>("GET", `/v1/agents/${mina.id}/webhook`))
				.webhook,
		).toMatchObject({ managedByAgent: false, hasAuthKey: true });
	});
});
