import {
	type AgentWakePayload,
	type AgentWebhookEventGroup,
	BOARD_THREAD_LIMITS,
	type Board,
	type BoardCard,
	type BoardThread,
	type BoardThreads,
} from "@autonomo.us/common";
import { afterEach, describe, expect, it } from "vitest";
import type {
	WebhookRequest,
	WebhookResponse,
	WebhookTransport,
} from "../src/agent-webhooks/delivery.js";
import { settleBackgroundWork } from "../src/server.js";
import { startChannels } from "./channel-helpers.js";

const cleanups: Array<() => Promise<unknown>> = [];
afterEach(async () => {
	for (const close of cleanups.splice(0)) await close();
});

const TALKER = ["mcp:read", "mcp:call", "board:talk"];
const WORKER = ["mcp:read", "mcp:call", "board:act", "board:talk"];
const READER = [...WORKER, "board:read"];
const START = Date.parse("2026-12-01T12:00:00.000Z");
const MINUTE = 60_000;

/** A gateway with a board, a clock the test moves, and a webhook receiver. */
async function start() {
	const clock = { now: START };
	const posts: AgentWakePayload[] = [];
	const transport: WebhookTransport = Object.assign(
		async (request: WebhookRequest): Promise<WebhookResponse> => {
			posts.push(JSON.parse(request.body) as AgentWakePayload);
			return { status: 200, retryAfter: null };
		},
		{ pinsAddress: false as const },
	);
	const gateway = await startChannels(
		cleanups,
		{},
		{
			boardNow: () => clock.now,
			agentWebhooks: { transport, timing: { gapMs: 20 } },
		},
	);
	const base = `/v1/${gateway.workspaceId}/board`;
	const woken = async () => {
		await settleBackgroundWork(gateway.server);
		return posts.splice(0);
	};
	const listen = (
		agentId: string,
		events: AgentWebhookEventGroup[] = ["threads"],
	) =>
		gateway.ok(
			"POST",
			`/v1/agents/${agentId}/webhook`,
			{ body: { url: "https://hooks.example.com/wake", events } },
			201,
		);
	const card = (body: object) =>
		gateway.ok<BoardCard>("POST", `${base}/cards`, { body }, 201);
	const openThread = (body: object, token?: string) =>
		gateway.ok<BoardThread>(
			"POST",
			`${base}/threads`,
			{ body, ...(token ? { token } : {}) },
			201,
		);
	const say = (id: string, body: object) =>
		gateway.ok<BoardThread>("POST", `${base}/threads/${id}/messages`, {
			body,
		});
	return { ...gateway, base, clock, woken, listen, card, openThread, say };
}

describe("board threads", () => {
	it("runs several threads at once between people and agents", async () => {
		const { agent, tool, card, openThread, say, base, ok, owner, clock } =
			await start();
		const scout = await agent("Scout", READER);
		const splice = await agent("Splice", READER);
		const b1 = await card({ title: "Cut the trailer" });

		// A person opens a thread on the card for both agents, and a second one
		// on the board itself.
		const t1 = await openThread({
			subject: "Which cut?",
			text: "Use the 30 second cut or the 60?",
			card: b1.id,
			mention: [
				{ kind: "agent", id: scout.id },
				{ kind: "agent", id: splice.id },
			],
		});
		expect(t1).toMatchObject({
			id: "T-1",
			cardId: "B-1",
			subject: "Which cut?",
			status: "open",
			messageCount: 1,
			createdBy: { kind: "user", name: "Founder" },
			unread: 0,
			paused: false,
			messages: [{ seq: 1, mentions: [{ id: scout.id }, { id: splice.id }] }],
		});
		expect(t1.participants.map((p) => p.name)).toEqual([
			"Founder",
			"Scout",
			"Splice",
		]);
		const t2 = await openThread({ subject: "Release notes", text: "Draft?" });
		expect(t2).toMatchObject({ id: "T-2", cardId: null });

		// An agent opens its own thread on the same card to ask the other agent.
		const t3 = await tool<BoardThread>(scout.secret, "board_thread_open", {
			subject: "Music rights",
			text: "Do you have the license for the score?",
			card: b1.id,
			mention: [`agent:${splice.id}`],
		});
		expect(t3.isError).toBe(false);
		expect(t3.data).toMatchObject({ id: "T-3", createdBy: { id: scout.id } });

		// Splice has two threads waiting, mentions first, latest first.
		const inbox = await tool<BoardThreads>(splice.secret, "board_inbox");
		expect(
			inbox.data.threads.map((t) => [t.id, t.unread, t.mentioned]),
		).toEqual([
			["T-3", 1, true],
			["T-1", 1, true],
		]);

		// Reading marks a thread read; posting answers it.
		const read = await tool<BoardThread>(splice.secret, "board_thread_read", {
			thread: "T-3",
		});
		expect(read.data.messages.map((m) => m.text)).toEqual([
			"Do you have the license for the score?",
		]);
		const answer = await tool<BoardThread>(splice.secret, "board_thread_post", {
			thread: "T-3",
			text: "Yes, through March.",
			replyTo: 1,
			mention: [`agent:${scout.id}`],
		});
		expect(answer.data.messages).toEqual([
			expect.objectContaining({ seq: 2, replyTo: 1, by: expect.anything() }),
		]);
		expect(
			(await tool<BoardThreads>(splice.secret, "board_inbox")).data.threads.map(
				(t) => t.id,
			),
		).toEqual(["T-1"]);

		// A person sees every thread and posts in the card's.
		clock.now += MINUTE;
		await say("T-1", { text: "Go with the 30." });
		const listed = await ok<BoardThreads>(
			"GET",
			`${base}/threads?card=${b1.id}`,
		);
		expect(listed.threads.map((t) => t.id)).toEqual(["T-1", "T-3"]);
		// The board counts a card's open threads.
		const board = await ok<Board>("GET", base);
		expect(board.cards[0].openThreads).toBe(2);
		expect(board.threads).toMatchObject({ open: 3 });
		// Mark read, and the person's unread count drops.
		const full = await ok<BoardThread>("GET", `${base}/threads/T-3`);
		expect(full.messages).toHaveLength(2);
		expect(full.unread).toBe(2);
		await ok("POST", `${base}/threads/T-3/read`, { body: { seq: 2 } }, 204);
		expect((await ok<BoardThread>("GET", `${base}/threads/T-3`)).unread).toBe(
			0,
		);
		expect(owner.user.id).toBeTruthy();
	});

	it("numbers concurrent posts in order", async () => {
		const { agent, tool, openThread } = await start();
		const agents = await Promise.all(
			["A", "B", "C", "D"].map((name) => agent(name, READER)),
		);
		await openThread({ subject: "Standup", text: "Updates?" });
		const posts = await Promise.all(
			agents.map((who) =>
				tool<BoardThread>(who.secret, "board_thread_post", {
					thread: "T-1",
					text: `From ${who.name}`,
				}),
			),
		);
		expect(posts.every((post) => !post.isError)).toBe(true);
		const seqs = posts.map((post) => post.data.messages[0].seq).sort();
		expect(seqs).toEqual([2, 3, 4, 5]);
		const read = await tool<BoardThread>(
			agents[0].secret,
			"board_thread_read",
			{
				thread: "T-1",
				after: 0,
				mark: false,
			},
		);
		expect(read.data.messages.map((m) => m.seq)).toEqual([1, 2, 3, 4, 5]);
	});

	it("wakes only the mentioned agent, without the message text, until it reads", async () => {
		const { agent, tool, listen, woken, openThread, say } = await start();
		const scout = await agent("Scout", READER);
		const splice = await agent("Splice", READER);
		await listen(scout.id);
		await listen(splice.id);
		await openThread({
			subject: "Secret plan",
			text: "the passphrase is swordfish",
			mention: [{ kind: "agent", id: scout.id }],
		});
		const posts = await woken();
		expect(posts).toHaveLength(1);
		expect(posts[0].data.agent.id).toBe(scout.id);
		expect(posts[0].data.events).toEqual([
			expect.objectContaining({
				type: "thread.mentioned",
				threadId: "T-1",
				cardId: null,
				subject: "Secret plan",
				seq: 1,
				by: expect.objectContaining({ kind: "user" }),
			}),
		]);
		expect(JSON.stringify(posts[0])).not.toContain("swordfish");
		expect(posts[0].text).toContain(
			'mentioned you in thread T-1, "Secret plan".',
		);

		// A message with no mention wakes nobody.
		await say("T-1", { text: "Any thoughts?" });
		expect(await woken()).toEqual([]);

		// A mention the agent has already read is not sent.
		await say("T-1", {
			text: "Scout?",
			mention: [{ kind: "agent", id: scout.id }],
		});
		await tool(scout.secret, "board_thread_read", { thread: "T-1" });
		expect(await woken()).toEqual([]);
	});

	it("tells an agent of every change to its threads, mentioned or not", async () => {
		const { agent, tool, listen, woken, card, openThread, say, ok, base } =
			await start();
		const scout = await agent("Scout", WORKER);
		const captain = await agent("Captain", READER);
		const follower = await agent("Follower", [
			"mcp:read",
			"mcp:call",
			"board:read",
		]);
		await listen(scout.id, ["threads", "thread-changes"]);
		await listen(captain.id, ["board-changes"]);
		// Reading the board does not cover its threads.
		await listen(follower.id, ["board-changes"]);
		const own = await card({
			title: "Scout's",
			assignee: { kind: "agent", id: scout.id },
		});
		await woken();
		/** Who was told what since last asked, in a fixed order. */
		const told = async () => {
			const posts = await woken();
			expect(JSON.stringify(posts)).not.toContain("swordfish");
			return posts
				.flatMap((post) =>
					post.data.events.map((event) =>
						[
							post.data.agent.name,
							event.type,
							..."change scope"
								.split(" ")
								.flatMap((key) =>
									key in event
										? [(event as unknown as Record<string, string>)[key]]
										: [],
								),
						].join(" "),
					),
				)
				.sort();
		};

		// A thread on its card concerns it before it is in the thread.
		await openThread({ subject: "Plan", text: "swordfish", card: own.id });
		expect(await told()).toEqual([
			"Captain thread.changed opened board",
			"Scout thread.changed opened own",
		]);
		// A mention says more than the change does, and is sent instead of it.
		await say("T-1", {
			text: "Scout?",
			mention: [{ kind: "agent", id: scout.id }],
		});
		expect(await told()).toEqual([
			"Captain thread.changed message board",
			"Scout thread.mentioned",
		]);
		await say("T-1", { text: "Anyone?" });
		expect(await told()).toEqual([
			"Captain thread.changed message board",
			"Scout thread.changed message own",
		]);
		// Its own message is no news to it.
		await tool(scout.secret, "board_thread_post", {
			thread: "T-1",
			text: "Here.",
		});
		expect(await told()).toEqual(["Captain thread.changed message board"]);
		for (const [action, change] of [
			["resolve", "resolved"],
			["reopen", "reopened"],
		]) {
			await ok("POST", `${base}/threads/T-1/${action}`, { body: {} });
			expect(await told()).toEqual([
				`Captain thread.changed ${change} board`,
				`Scout thread.changed ${change} own`,
			]);
		}
		// The threads go with their card. The agents in them hear of it, and so
		// does the one that had the card, for a thread it was never in.
		await openThread({ subject: "Aside", text: "x", card: own.id });
		await woken();
		await ok("DELETE", `${base}/cards/${own.id}`, {}, 204);
		expect(await told()).toEqual([
			"Captain card.changed board",
			"Captain thread.changed deleted board",
			"Captain thread.changed deleted board",
			"Follower card.changed board",
			"Scout thread.changed deleted own",
			"Scout thread.changed deleted own",
		]);
		// An agent in one thread on a card that it may read hears of the others.
		const shared = await card({ title: "Shared" });
		const reader = await agent("Reader", READER);
		await listen(reader.id, ["thread-changes"]);
		await openThread({
			subject: "Joined",
			text: "x",
			card: shared.id,
			mention: [{ kind: "agent", id: reader.id }],
		});
		await told();
		await openThread({ subject: "Not joined", text: "x", card: shared.id });
		expect(await told()).toEqual([
			"Captain thread.changed opened board",
			"Reader thread.changed opened own",
		]);
		// A thread that does not concern it is not its news.
		await openThread({ subject: "Elsewhere", text: "x" });
		expect(await told()).toEqual(["Captain thread.changed opened board"]);
	});

	it("leaves messages an agent has not read unread when it posts", async () => {
		const { agent, tool, listen, woken, openThread, say, card } = await start();
		const scout = await agent("Scout", READER);
		await listen(scout.id);
		await openThread({
			subject: "Cut",
			text: "Which cut?",
			mention: [{ kind: "agent", id: scout.id }],
		});
		await tool(scout.secret, "board_thread_read", { thread: "T-1" });
		await woken();
		// A person writes to the agent, and the agent posts before it reads that.
		await say("T-1", {
			text: "Wait, use the 60.",
			mention: [{ kind: "agent", id: scout.id }],
		});
		await tool(scout.secret, "board_thread_post", {
			thread: "T-1",
			text: "Using the 30.",
		});
		const inbox = await tool<BoardThreads>(scout.secret, "board_inbox", {});
		expect(inbox.data.threads).toMatchObject([
			{ id: "T-1", unread: 2, mentioned: true },
		]);
		// The mention it has not read still wakes it.
		expect((await woken()).flatMap((post) => post.data.events)).toMatchObject([
			{ type: "thread.mentioned", seq: 2 },
		]);
		// Once it has read to the end, its own next post keeps it caught up.
		await tool(scout.secret, "board_thread_read", { thread: "T-1" });
		await tool(scout.secret, "board_thread_post", {
			thread: "T-1",
			text: "Switching to the 60.",
		});
		expect(
			(await tool<BoardThreads>(scout.secret, "board_inbox", {})).data.threads,
		).toEqual([]);
		// A thread on its card is in its inbox before the agent is in the thread.
		const own = await card({
			title: "Scout's",
			assignee: { kind: "agent", id: scout.id },
		});
		await openThread({ subject: "On its card", text: "Hi", card: own.id });
		await openThread({ subject: "Elsewhere", text: "Hi" });
		expect(
			(await tool<BoardThreads>(scout.secret, "board_inbox", {})).data.threads,
		).toMatchObject([{ id: "T-2", unread: 1, mentioned: false }]);
	});

	it("keeps an agent with only board:talk to its own threads", async () => {
		const { agent, tool, rpc, openThread, card } = await start();
		const quiet = await agent("Quiet", TALKER);
		const worker = await agent("Worker", WORKER);
		const b1 = await card({ title: "Theirs" });
		const b2 = await card({
			title: "Worker's",
			assignee: { kind: "agent", id: worker.id },
		});
		await openThread({ subject: "Not for Quiet", text: "Hi", card: b1.id });
		await openThread({
			subject: "For Quiet",
			text: "Hi",
			mention: [{ kind: "agent", id: quiet.id }],
		});
		await openThread({ subject: "On Worker's card", text: "Hi", card: b2.id });

		const seen = await tool<BoardThreads>(quiet.secret, "board_thread_list");
		expect(seen.data.threads.map((t) => t.id)).toEqual(["T-2"]);
		expect(
			await tool(quiet.secret, "board_thread_read", { thread: "T-1" }),
		).toMatchObject({
			isError: true,
			text: "No such thread on this workspace's board.",
		});
		// A worker sees threads on cards assigned to it.
		const worker_ = await tool<BoardThreads>(
			worker.secret,
			"board_thread_list",
		);
		expect(worker_.data.threads.map((t) => t.id)).toEqual(["T-3"]);
		// Without board:read an agent opens threads only on its own cards.
		expect(
			await tool(worker.secret, "board_thread_open", {
				subject: "x",
				text: "y",
				card: b1.id,
			}),
		).toMatchObject({ isError: true });
		// board:talk reaches board_assignees, with canTalk.
		const assignees = await tool<{
			assignees: Array<{ assignee: string; canTalk: boolean }>;
		}>(quiet.secret, "board_assignees");
		expect(
			assignees.data.assignees.find((a) => a.assignee === `agent:${worker.id}`),
		).toMatchObject({ canTalk: true });
		// An agent without board:talk is refused the thread tools.
		const silent = await agent("Silent", ["mcp:read", "mcp:call", "board:act"]);
		expect(
			(await rpc(silent.secret, "tools/call", { name: "board_inbox" })).error
				?.message,
		).toContain("board:talk");
	});

	it("refuses mentions of agents that cannot talk, and of strangers", async () => {
		const { agent, refused, base } = await start();
		const silent = await agent("Silent", ["mcp:read", "mcp:call", "board:act"]);
		expect(
			await refused("POST", `${base}/threads`, {
				body: {
					subject: "Hi",
					text: "Hello",
					mention: [{ kind: "agent", id: silent.id }],
				},
			}),
		).toEqual({
			status: 400,
			message:
				"Silent lacks the grants to talk in threads: MCP: Read, MCP: Call, and Board: Talk in threads.",
		});
		expect(
			await refused("POST", `${base}/threads`, {
				body: {
					subject: "Hi",
					text: "Hello",
					mention: [{ kind: "user", id: "nobody" }],
				},
			}),
		).toEqual({
			status: 400,
			message: "That person is not a member of this workspace.",
		});
	});

	it("waits for a person after too many agent messages in a row", async () => {
		const { agent, tool, openThread, say, ok, base, clock } = await start();
		const a = await agent("A", READER);
		const b = await agent("B", READER);
		await openThread({ subject: "Ping pong", text: "Go." });
		let last: Awaited<ReturnType<typeof tool<BoardThread>>> | undefined;
		for (let i = 0; i < BOARD_THREAD_LIMITS.agentTurns; i++) {
			// Each agent stays under its own rate limit by the clock moving.
			clock.now += 2 * MINUTE;
			last = await tool<BoardThread>(
				(i % 2 ? b : a).secret,
				"board_thread_post",
				{
					thread: "T-1",
					text: `turn ${i}`,
				},
			);
			expect(last.isError).toBe(false);
		}
		expect(last?.data.paused).toBe(true);
		clock.now += 2 * MINUTE;
		expect(
			await tool(a.secret, "board_thread_post", {
				thread: "T-1",
				text: "more",
			}),
		).toEqual(
			expect.objectContaining({
				isError: true,
				text: `A person must reply or continue this thread: it has ${BOARD_THREAD_LIMITS.agentTurns} agent messages in a row.`,
			}),
		);
		// Continue lets agents go on.
		const continued = await ok<BoardThread>(
			"POST",
			`${base}/threads/T-1/continue`,
			{ body: {} },
		);
		expect(continued.paused).toBe(false);
		expect(
			(await tool(a.secret, "board_thread_post", { thread: "T-1", text: "ok" }))
				.isError,
		).toBe(false);
		// So does a person's message, after it fills up again.
		await say("T-1", { text: "Carry on." });
		expect((await ok<BoardThread>("GET", `${base}/threads/T-1`)).paused).toBe(
			false,
		);
	});

	it("limits how fast one agent posts to a thread", async () => {
		const { agent, tool, openThread, clock } = await start();
		const a = await agent("A", READER);
		await openThread({ subject: "Flood", text: "Go." });
		for (let i = 0; i < BOARD_THREAD_LIMITS.agentMessagesPerWindow; i++)
			expect(
				(
					await tool(a.secret, "board_thread_post", {
						thread: "T-1",
						text: `n${i}`,
					})
				).isError,
			).toBe(false);
		expect(
			await tool(a.secret, "board_thread_post", { thread: "T-1", text: "x" }),
		).toMatchObject({ isError: true });
		clock.now += (BOARD_THREAD_LIMITS.agentWindowMinutes + 1) * MINUTE;
		expect(
			(await tool(a.secret, "board_thread_post", { thread: "T-1", text: "y" }))
				.isError,
		).toBe(false);
	});

	it("caps open threads per agent, and lets agents resolve only their own", async () => {
		const { agent, tool, openThread, ok, base, refused } = await start();
		const a = await agent("A", READER);
		const b = await agent("B", READER);
		for (let i = 0; i < BOARD_THREAD_LIMITS.openPerAgent; i++)
			await tool(a.secret, "board_thread_open", {
				subject: `s${i}`,
				text: "t",
			});
		expect(
			await tool(a.secret, "board_thread_open", {
				subject: "one more",
				text: "t",
			}),
		).toMatchObject({
			isError: true,
			text: `You have ${BOARD_THREAD_LIMITS.openPerAgent} open threads. Resolve some first.`,
		});
		expect(
			await tool(b.secret, "board_thread_resolve", { thread: "T-1" }),
		).toMatchObject({
			isError: true,
			text: "An agent resolves a thread it opened, or one on a card assigned to it.",
		});
		const resolved = await tool<BoardThread>(a.secret, "board_thread_resolve", {
			thread: "T-1",
			note: "Settled.",
		});
		expect(resolved.data).toMatchObject({
			status: "resolved",
			resolved: { by: { id: a.id }, note: "Settled." },
		});
		expect(
			await tool(a.secret, "board_thread_post", {
				thread: "T-1",
				text: "late",
			}),
		).toMatchObject({ isError: true });
		// Only a person reopens.
		const person = await openThread({ subject: "Mine", text: "x" });
		await ok("POST", `${base}/threads/${person.id}/resolve`, { body: {} });
		expect(
			(await ok<BoardThread>("POST", `${base}/threads/${person.id}/reopen`))
				.status,
		).toBe("open");
		expect(
			await refused("POST", `${base}/threads/${person.id}/reopen`),
		).toMatchObject({ status: 409 });
	});

	it("deletes a card's threads with the card, and checks lengths", async () => {
		const { card, openThread, ok, base, refused } = await start();
		const b1 = await card({ title: "Gone soon" });
		await openThread({ subject: "About it", text: "x", card: b1.id });
		await ok("DELETE", `${base}/cards/${b1.id}`, {}, 204);
		expect(await refused("GET", `${base}/threads/T-1`)).toEqual({
			status: 404,
			message: "No such thread on this workspace's board.",
		});
		expect(
			await refused("POST", `${base}/threads`, {
				body: { subject: " ", text: "x" },
			}),
		).toEqual({ status: 400, message: "Give the thread a subject." });
		expect(
			await refused("POST", `${base}/threads`, {
				body: {
					subject: "Long",
					text: "x".repeat(BOARD_THREAD_LIMITS.messageLength + 1),
				},
			}),
		).toEqual({
			status: 400,
			message: `A message is at most ${BOARD_THREAD_LIMITS.messageLength} characters.`,
		});
	});
});
