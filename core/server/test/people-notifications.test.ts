import {
	type BoardCard,
	type BoardThread,
	type OrgPosition,
	PUSH_LIMITS,
	type SynapseProposal,
} from "@autonomo.us/common";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MemoryPersonNoticeQueue } from "../src/people/queue.js";
import type { CreateServerOptions } from "../src/server.js";
import { TelemetryService } from "../src/telemetry/telemetry.js";
import { startStubProvider } from "./helpers.js";
import { startPush } from "./push-helpers.js";

const cleanups: Array<() => Promise<unknown>> = [];
afterEach(async () => {
	vi.restoreAllMocks();
	for (const close of cleanups.splice(0).reverse()) await close();
});

const WORKER = [
	"mcp:read",
	"mcp:call",
	"board:act",
	"board:read",
	"board:talk",
	"synapse:curate",
];
/** Paths below the workspace: `ok` of `start` puts its id in. */
const CARD = "/w/board/cards";

/** A gateway with an agent, an owner and a member, whose browsers are on. */
async function start(options: Omit<CreateServerOptions, "config"> = {}) {
	const g = await startPush(cleanups, options);
	const ok: typeof g.ok = (method, path, ...rest) =>
		g.ok(method, path.replace(/^\/w\//, `/v1/${g.workspaceId}/`), ...rest);
	const member = await g.join("member@push.example");
	const agent = await g.agent("Scout", WORKER);
	const ownerBrowser = await g.turnOn();
	const memberBrowser = await g.turnOn(member.token);
	const create = (body: object, token = g.owner.token) =>
		ok<BoardCard>("POST", CARD, { token, body }, 201);
	const edit = async (id: string, change: object, token = g.owner.token) => {
		const { revision } = await ok<BoardCard>("GET", `${CARD}/${id}`);
		return ok<BoardCard>("PATCH", `${CARD}/${id}`, {
			token,
			body: { ...change, expectedRevision: revision },
		});
	};
	const tool = async <T = BoardCard>(name: string, args: object) => {
		const result = await g.tool<T>(agent.secret, name, args);
		if (result.isError) throw new Error(result.text);
		return result.data;
	};
	/** The agent takes the card up and asks what it needs to know. */
	const ask = async (card: string, question = "May I drop the old table?") => {
		const { revision } = await tool("board_claim", { card });
		return tool("board_move", {
			card,
			column: "needs_you",
			question,
			expectedRevision: revision,
		});
	};
	return {
		...g,
		ok,
		base: `#/w/${g.workspaceId}`,
		member,
		agent: { kind: "agent" as const, id: agent.id },
		secret: agent.secret,
		ownerBrowser,
		memberBrowser,
		create,
		edit,
		agentTool: tool,
		ask,
		toOwner: () => g.got(ownerBrowser),
		toMember: () => g.got(memberBrowser),
	};
}
const user = (person: { user: { id: string } }) => ({
	kind: "user" as const,
	id: person.user.id,
});

describe("what people hear of", () => {
	it("a question on a card, for who made it and who gave it to the agent", async () => {
		const g = await start();
		await g.create({ title: "Fix the login page" }, g.member.token);
		await g.edit("B-1", { assignee: g.agent });
		await g.ask("B-1", "Is the password hunter2?");
		const message = {
			v: 1,
			title: "B-1 needs you",
			body: 'Scout asks a question on "Fix the login page".',
			url: `${g.base}/board/B-1`,
			tag: `card:${g.workspaceId}:B-1`,
			renotify: true,
		};
		// The words of the question are for the dashboard only.
		expect(await g.toOwner()).toEqual([message]);
		expect(await g.toMember()).toEqual([message]);
	});

	it("a question on a card that no person made or gave, for the admins", async () => {
		const g = await start();
		const admin = await g.join("admin@push.example", "admin");
		const adminBrowser = await g.turnOn(admin.token);
		await g.agentTool("board_create", { title: "Rotate the logs" });
		await g.ask("B-1");
		for (const browser of [g.ownerBrowser, adminBrowser])
			expect(await g.got(browser)).toMatchObject([{ title: "B-1 needs you" }]);
		expect(await g.toMember()).toEqual([]);
	});

	it("a card that is ready for review", async () => {
		const g = await start();
		await g.create({ title: "Fix the login page" }, g.member.token);
		await g.edit("B-1", { assignee: g.agent });
		const review = async (card: string) => {
			const { revision } = await g.agentTool("board_claim", { card });
			await g.agentTool("board_move", {
				card,
				column: "in_review",
				note: "The secret is out of the log.",
				expectedRevision: revision,
			});
		};
		await review("B-1");
		const message = {
			v: 1,
			title: "B-1 is ready for review",
			body: 'Scout moved "Fix the login page" to In review.',
			url: `${g.base}/board/B-1`,
			tag: `card:${g.workspaceId}:B-1`,
			renotify: true,
		};
		expect(await g.toOwner()).toEqual([message]);
		expect(await g.toMember()).toEqual([message]);

		// An agent's own card has no person, so the admins review it.
		await g.agentTool("board_create", { title: "Rotate the logs" });
		await review("B-2");
		expect(await g.toOwner()).toMatchObject([
			{ title: "B-2 is ready for review" },
		]);
		// A person who moves their own card knows.
		await g.create({ title: "Mine" });
		await g.ok("POST", `${CARD}/B-3/move`, {
			body: { column: "in_review", expectedRevision: 1 },
		});
		expect(await g.toOwner()).toEqual([]);
		expect(await g.toMember()).toEqual([]);
	});

	it("a card that someone else gave them, from the start or later", async () => {
		const g = await start();
		await g.create({ title: "Write the post", assignee: user(g.member) });
		expect(await g.toMember()).toEqual([
			{
				v: 1,
				title: "B-1 is assigned to you",
				body: 'Founder assigned you "Write the post".',
				url: `${g.base}/board/B-1`,
				tag: `card:${g.workspaceId}:B-1`,
				renotify: true,
			},
		]);
		await g.create({ title: "Book a room" });
		await g.edit("B-2", { assignee: user(g.member) });
		expect(await g.toMember()).toMatchObject([
			{ title: "B-2 is assigned to you" },
		]);
		// Other changes, and what a person does to their own card, are no news.
		await g.edit("B-2", { title: "Book the large room" });
		await g.edit("B-2", { assignee: user(g.owner) });
		expect(await g.toMember()).toEqual([]);
		expect(await g.toOwner()).toEqual([]);
	});

	it("a mention in a thread, on a card and on the board", async () => {
		const g = await start();
		await g.create({ title: "Ship it" });
		const mention = [`user:${g.member.user.id}`];
		const thread = await g.agentTool<{ id: string }>("board_thread_open", {
			card: "B-1",
			subject: "Release plan",
			text: "The key is in the vault.",
			mention,
		});
		expect(await g.toMember()).toEqual([
			{
				v: 1,
				title: "Scout mentioned you",
				body: 'In the thread "Release plan" on B-1.',
				url: `${g.base}/board/B-1/threads/${thread.id}`,
				tag: `thread:${g.workspaceId}:${thread.id}`,
				renotify: true,
			},
		]);
		await g.agentTool("board_thread_open", {
			subject: "Lunch",
			text: "Who is in?",
			mention,
		});
		expect(await g.toMember()).toMatchObject([
			{
				body: 'In the thread "Lunch" on the board.',
				url: `${g.base}/board`,
			},
		]);
		// A message without a mention, though the person is in the thread.
		await g.agentTool("board_thread_post", {
			thread: thread.id,
			text: "Still here.",
		});
		expect(await g.toMember()).toEqual([]);
		expect(await g.toOwner()).toEqual([]);
	});

	it("each reply in their threads, only if they ask for that", async () => {
		const g = await start();
		await g.create({ title: "Ship it" });
		const thread = await g.agentTool<{ id: string }>("board_thread_open", {
			card: "B-1",
			subject: "Release plan",
			text: "Ready?",
			mention: [`user:${g.member.user.id}`, `user:${g.owner.user.id}`],
		});
		await Promise.all([g.toMember(), g.toOwner()]);
		await g.ok("PUT", "/v1/push/settings", {
			token: g.member.token,
			body: { muted: [] },
		});
		await g.later(PUSH_LIMITS.quietSeconds + 1);
		const post = (text: string, mention: string[] = []) =>
			g.agentTool("board_thread_post", { thread: thread.id, text, mention });
		await post("The password is hunter2.");
		expect(await g.toMember()).toEqual([
			{
				v: 1,
				title: "Scout replied",
				body: 'In the thread "Release plan" on B-1.',
				url: `${g.base}/board/B-1/threads/${thread.id}`,
				tag: `thread:${g.workspaceId}:${thread.id}`,
				renotify: true,
			},
		]);
		expect(await g.toOwner()).toEqual([]);
		// A mention is told one time, and an own message not at all.
		await post("You first.", [`user:${g.member.user.id}`]);
		expect(await g.toMember()).toMatchObject([
			{ title: "Scout mentioned you" },
		]);
		await g.ok("POST", `/w/board/threads/${thread.id}/messages`, {
			token: g.member.token,
			body: { text: "On it." },
		});
		expect(await g.toMember()).toEqual([]);
	});

	it("a decision that nobody can make, for the admins", async () => {
		const g = await start();
		await g.create({ title: "Cut the trailer" });
		g.service.answers.push({ status: 503 });
		const { activity } = await g.ok<BoardCard>(
			"POST",
			`${CARD}/B-1/decisions`,
			{
				token: g.member.token,
				body: { question: "May I use the track?", expectedRevision: 1 },
			},
			201,
		);
		const { caseId } = activity.at(-1) as { caseId: string };
		expect(await g.toOwner()).toEqual([]);
		await g.later(10);
		expect(await g.toOwner()).toEqual([
			{
				v: 1,
				title: "A decision waits for an admin",
				body: "member asks for a decision on B-1, and nobody can make it. Choose who decides.",
				url: `${g.base}/board/decisions/cases/${caseId}`,
				tag: `case:${caseId}`,
				renotify: true,
			},
		]);
		expect(await g.toMember()).toEqual([]);
	});

	it("a budget that is used up, for the admins", async () => {
		const provider = await startStubProvider();
		cleanups.push(() => provider.close());
		const telemetry = new TelemetryService();
		const g = await start({ registry: provider.registry, telemetry });
		// $1 per token: the stub's 10 in and 5 out cost $15 a call.
		telemetry.setPricingResolver(() => ({
			input: 1_000_000,
			output: 1_000_000,
		}));
		const { id } = await g.ok<{ id: string }>(
			"POST",
			"/w/budgets",
			{
				body: {
					appliesTo: { kind: "everyone" },
					covers: { kind: "llm" },
					limitUsd: 35,
					period: "month",
				},
			},
			201,
		);
		const chat = () =>
			g.ok("POST", "/w/chat", {
				body: {
					model: "stub/chat-model",
					messages: [{ role: "user", content: "Hi" }],
				},
			});
		await chat();
		// 86% is no news for a person.
		await chat();
		expect(await g.toOwner()).toEqual([]);
		await chat();
		expect(await g.toOwner()).toEqual([
			{
				v: 1,
				title: "A budget is used up",
				body: expect.stringMatching(
					/^All language models: \$35\.00 a month\. It starts again at \d{4}-\d\d-01 00:00 UTC\.$/,
				),
				url: `${g.base}/models/policies`,
				tag: `budget:${id}`,
				renotify: true,
			},
		]);
		expect(await g.toMember()).toEqual([]);
	});

	it("an agent token that ends soon, for the admins", async () => {
		let ahead = 0;
		const g = await start({ boardNow: () => Date.now() + ahead });
		await g.later(0);
		expect(await g.toOwner()).toEqual([]);
		// The token lives for 7 days: its last fifth starts after 5.6 days.
		ahead = 6 * 24 * 3_600_000;
		await g.later(0);
		expect(await g.toOwner()).toEqual([
			{
				v: 1,
				title: "An agent token ends soon",
				body: expect.stringMatching(
					/^The token of Scout stops at \d{4}-\d\d-\d\d \d\d:\d\d UTC\.$/,
				),
				url: `${g.base}/admin/agents/${g.agent.id}`,
				tag: `token:${g.agent.id}`,
				renotify: true,
			},
		]);
		expect(await g.toMember()).toEqual([]);
	});

	it("a decision that waits for them, when someone else asks for it", async () => {
		const g = await start();
		const position = (title: string, occupant: object, managerId?: string) =>
			g.ok<OrgPosition>(
				"POST",
				"/w/organization/positions",
				{ body: { title, occupant, ...(managerId ? { managerId } : {}) } },
				201,
			);
		const director = await position("Director", user(g.owner));
		await position("Editor", user(g.member), director.id);
		await g.create({ title: "Cut the trailer" });
		const decide = (token: string) =>
			g.ok<BoardCard>(
				"POST",
				`${CARD}/B-1/decisions`,
				{
					token,
					body: {
						question: "May I use the licensed track?",
						expectedRevision: 1,
					},
				},
				201,
			);
		const { activity } = await decide(g.member.token);
		const { caseId } = activity.at(-1) as { caseId: string };
		expect(await g.toOwner()).toEqual([
			{
				v: 1,
				title: "A decision waits for you",
				body: "member asks you to decide on B-1.",
				url: `${g.base}/board/decisions/cases/${caseId}`,
				tag: `case:${caseId}`,
				renotify: true,
			},
		]);
		expect(await g.toMember()).toEqual([]);
	});

	it("a proposal for an admin, unless the person turned that off", async () => {
		const g = await start();
		const propose = (title: string) =>
			g.agentTool<SynapseProposal>("synapse_propose", {
				action: "create",
				title,
				body: "Pier 3.",
				reason: "It moved.",
			});
		await propose("Office");
		expect(await g.toOwner()).toEqual([
			{
				v: 1,
				title: "A proposal waits for an admin",
				body: 'Scout proposes to create "Office" in Synapse.',
				url: `${g.base}/synapse/proposals`,
				tag: `proposals:${g.workspaceId}`,
				renotify: true,
			},
		]);
		expect(await g.toMember()).toEqual([]);

		await g.ok("PUT", "/v1/push/settings", { body: { muted: ["admin"] } });
		await propose("Warehouse");
		await g.create({ title: "Mine", assignee: g.agent });
		await g.ask("B-1");
		expect(await g.toOwner()).toMatchObject([{ title: "B-1 needs you" }]);
	});
});

describe("what people do not hear of any more", () => {
	/** The push service is away while the notice is sent the first time. */
	const missed = async (g: Awaited<ReturnType<typeof start>>) => {
		g.service.answers.push({ status: 503 });
		await g.create({ title: "Write the post", assignee: user(g.member) });
		expect(await g.toMember()).toEqual([]);
	};

	it("after they sign out, or an admin resets their password", async () => {
		for (const end of ["sign-out", "reset"] as const) {
			const g = await start();
			await missed(g);
			if (end === "sign-out")
				await g.ok(
					"DELETE",
					"/v1/auth/session",
					{ token: g.member.token },
					204,
				);
			else
				await g.ok("PUT", `/v1/team/${g.member.user.id}/password`, {
					body: { password: "another long password" },
				});
			await g.later(60);
			expect(await g.toMember(), end).toEqual([]);
		}
	});

	it("after they lose the card, the workspace or the team", async () => {
		for (const [name, end] of [
			[
				"card",
				(g: Awaited<ReturnType<typeof start>>) =>
					g.edit("B-1", { assignee: null }),
			],
			[
				"workspace",
				(g: Awaited<ReturnType<typeof start>>) =>
					g.ok("DELETE", `/w/members/${g.member.user.id}`),
			],
			[
				"team",
				(g: Awaited<ReturnType<typeof start>>) =>
					g.ok("DELETE", `/v1/team/${g.member.user.id}`),
			],
		] as const) {
			const g = await start();
			await missed(g);
			await end(g);
			await g.later(60);
			expect(await g.toMember(), name).toEqual([]);
		}
	});

	it("after someone answered the question, or they read the thread", async () => {
		const g = await start();
		await g.create({ title: "Mine", assignee: g.agent });
		g.service.answers.push({ status: 503 }, { status: 503 });
		await g.ask("B-1");
		const { id } = await g.agentTool<BoardThread>("board_thread_open", {
			card: "B-1",
			subject: "Release plan",
			text: "Ready?",
			mention: [`user:${g.owner.user.id}`],
		});
		expect(await g.toOwner()).toEqual([]);
		const { revision } = await g.ok<BoardCard>("GET", `${CARD}/B-1`);
		await g.ok("POST", `${CARD}/B-1/answer`, {
			body: { answer: "Yes.", expectedRevision: revision },
		});
		await g.ok(
			"POST",
			`/w/board/threads/${id}/read`,
			{ body: { seq: 1 } },
			204,
		);
		await g.later(60);
		expect(await g.toOwner()).toEqual([]);
	});

	it("after the review, the decision or the token is done", async () => {
		let ahead = 0;
		const g = await start({ boardNow: () => Date.now() + ahead });
		g.service.answers.push(...Array(3).fill({ status: 503 }));
		await g.agentTool("board_create", { title: "Rotate the logs" });
		const { revision } = await g.agentTool("board_claim", { card: "B-1" });
		await g.agentTool("board_move", {
			card: "B-1",
			column: "in_review",
			expectedRevision: revision,
		});
		expect(await g.toOwner()).toEqual([]);
		const card = await g.ok<BoardCard>("GET", `${CARD}/B-1`);
		await g.ok("POST", `${CARD}/B-1/move`, {
			body: { column: "done", expectedRevision: card.revision },
		});

		await g.create({ title: "Cut the trailer" });
		const { activity } = await g.ok<BoardCard>(
			"POST",
			`${CARD}/B-2/decisions`,
			{
				token: g.member.token,
				body: { question: "May I?", expectedRevision: 1 },
			},
			201,
		);
		expect(await g.toOwner()).toEqual([]);
		const { caseId } = activity.at(-1) as { caseId: string };
		const position = await g.ok<OrgPosition>(
			"POST",
			"/w/organization/positions",
			{ body: { title: "Editor", occupant: user(g.member) } },
			201,
		);
		const waiting = await g.ok<{ revision: number }>(
			"GET",
			`/w/organization/cases/${caseId}`,
		);
		await g.ok("POST", `/w/organization/cases/${caseId}/act`, {
			body: {
				action: "handoff",
				targetPositionId: position.id,
				expectedRevision: waiting.revision,
			},
		});

		ahead = 6 * 24 * 3_600_000;
		await g.later(0);
		expect(await g.toOwner()).toEqual([]);
		expect(g.service.requests).toHaveLength(3);
		await g.ok("DELETE", `/w/agent-tokens/${g.agent.id}`);
		await g.later(60);
		expect(await g.toOwner()).toEqual([]);
	});

	it("after an admin became a member", async () => {
		const g = await start();
		const role = (role: string) =>
			g.ok("PUT", `/w/members/${g.member.user.id}`, { body: { role } });
		await role("admin");
		await g.ok("PUT", "/v1/push/settings", { body: { muted: ["admin"] } });
		g.service.answers.push({ status: 503 });
		await g.agentTool("synapse_propose", {
			action: "create",
			title: "Office",
			body: "Pier 3.",
			reason: "It moved.",
		});
		expect(await g.toMember()).toEqual([]);
		expect(g.service.requests).toHaveLength(1);
		await role("member");
		await g.later(60);
		expect(await g.toMember()).toEqual([]);
	});
});

describe("how a notice arrives", () => {
	it("tries again when the push service fails, and waits as long as it asks", async () => {
		const g = await start();
		g.service.answers.push(
			{ status: 500 },
			{ status: 429, retryAfter: "600" },
			"network",
		);
		await g.create({ title: "Write the post", assignee: user(g.member) });
		expect(await g.toMember()).toEqual([]);
		expect((await g.status(g.member.token)).subscriptions).toMatchObject([
			{ lastError: "http_500" },
		]);
		const tries = () => g.service.requests.length;
		expect(tries()).toBe(1);
		await g.later(5);
		expect(tries()).toBe(1);
		await g.later(5);
		expect(tries()).toBe(2);
		// The next delay is 60 seconds, but the service asked for 10 minutes.
		await g.later(599);
		expect(tries()).toBe(2);
		await g.later(1);
		expect(tries()).toBe(3);
		await g.later(300);
		expect(await g.toMember()).toMatchObject([
			{ title: "B-1 is assigned to you" },
		]);
		await g.later(3600);
		expect(tries()).toBe(4);
	});

	it("gives up after the last retry, and on a request that can never succeed", async () => {
		const g = await start();
		const assign = (title: string) =>
			g.create({ title, assignee: user(g.member) });
		g.service.answers.push({ status: 400 });
		await assign("One");
		await g.toMember();
		await g.later(4000);
		expect(g.service.requests).toHaveLength(1);

		const all = PUSH_LIMITS.retryDelaysSeconds.length + 1;
		g.service.answers.push(...Array(all).fill({ status: 500 }));
		await assign("Two");
		await g.toMember();
		for (let i = 0; i < all + 2; i++) await g.later(3600);
		expect(g.service.requests).toHaveLength(1 + all);
	});

	it("sends again after a process stopped before it saved the result, but not forever", async () => {
		const g = await start();
		// The result never gets to the database, as when the process stops.
		const finish = vi
			.spyOn(MemoryPersonNoticeQueue.prototype, "finish")
			.mockRejectedValue(new Error("The process stopped."));
		await g.create({ title: "Write the post", assignee: user(g.member) });
		expect(await g.toMember()).toHaveLength(1);
		// A process that still works on it has 45 seconds.
		await g.later(44);
		expect(await g.toMember()).toEqual([]);
		await g.later(2);
		expect(await g.toMember()).toHaveLength(1);
		for (let i = 0; i < 10; i++) await g.later(60);
		expect(g.service.requests).toHaveLength(
			PUSH_LIMITS.retryDelaysSeconds.length + 1,
		);
		finish.mockRestore();
	});

	it("reaches each browser one time, though one of them needs a retry", async () => {
		const g = await start();
		const { token } = await g.ok<{ token: string }>(
			"POST",
			"/v1/auth/session",
			{
				token: "",
				body: {
					email: "member@push.example",
					password: "correct horse battery",
				},
			},
			201,
		);
		const second = await g.turnOn(token);
		g.service.answers.push({ status: 503 });
		await g.create({ title: "Write the post", assignee: user(g.member) });
		const first = [await g.toMember(), await g.got(second)];
		expect(first.flat()).toHaveLength(1);
		await g.later(10);
		const then = [await g.toMember(), await g.got(second)];
		expect(first.map((each, i) => each.length + then[i].length)).toEqual([
			1, 1,
		]);
		// It is the first time that this browser hears of it.
		expect(then.flat()).toMatchObject([{ renotify: true }]);
	});

	it("forgets a browser that the push service says is gone", async () => {
		const g = await start();
		g.service.answers.push({ status: 410 });
		await g.create({ title: "Write the post", assignee: user(g.member) });
		expect(await g.toMember()).toEqual([]);
		expect((await g.status(g.member.token)).subscriptions).toEqual([]);
		await g.later(60);
		expect(g.service.requests).toHaveLength(1);
	});

	it("makes no second sound about the same thing within a minute", async () => {
		const g = await start();
		await g.create({ title: "Write the post", assignee: user(g.member) });
		const hand = async () => {
			await g.edit("B-1", { assignee: null });
			await g.edit("B-1", { assignee: user(g.member) });
			return (await g.toMember()).map((each) => each.renotify);
		};
		expect((await g.toMember()).map((each) => each.renotify)).toEqual([true]);
		expect(await hand()).toEqual([false]);
		await g.later(PUSH_LIMITS.quietSeconds + 1);
		expect(await hand()).toEqual([true]);
		// Two that are sent at the same time.
		await g.later(PUSH_LIMITS.quietSeconds + 1);
		await g.edit("B-1", { title: "Write the long post" });
		g.service.answers.push({ status: 503 }, { status: 503 });
		await hand();
		await hand();
		await g.later(60);
		expect((await g.toMember()).map((each) => each.renotify).sort()).toEqual([
			false,
			true,
		]);
	});

	it("never stops the change that it tells of", async () => {
		const g = await start();
		vi.spyOn(MemoryPersonNoticeQueue.prototype, "insert").mockRejectedValue(
			new Error("The database is away."),
		);
		await g.create({ title: "Write the post", assignee: user(g.member) });
		expect(await g.ok("GET", `${CARD}/B-1`)).toMatchObject({
			assignee: user(g.member),
		});
		expect(await g.toMember()).toEqual([]);
	});
});
