import type {
	AgentWakePayload,
	Board,
	BoardCard,
	CreateLoop,
	DecisionCase,
	LoopDetail,
	OrgPosition,
} from "@autonomo.us/common";
import { afterEach, describe, expect, it } from "vitest";
import type {
	WebhookRequest,
	WebhookResponse,
	WebhookTransport,
} from "../src/agent-webhooks/delivery.js";
import { settleBackgroundWork, sweepBackgroundWork } from "../src/server.js";
import { startChannels } from "./channel-helpers.js";

const cleanups: Array<() => Promise<unknown>> = [];
afterEach(async () => {
	for (const close of cleanups.splice(0).reverse()) await close();
});

/** Works the board, and nothing from loops:*. */
const BOARD_WORKER = ["mcp:read", "mcp:call", "board:act"];

/** A gateway with a loop whose action and verification are agents' cards. */
async function start() {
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
		{ agentWebhooks: { transport, timing: { gapMs: 20 } } },
	);
	const base = `/v1/${gateway.workspaceId}`;
	const reviewer = await gateway.join("reviewer@loops.example");
	const position = (title: string, occupant: object) =>
		gateway.ok<OrgPosition>(
			"POST",
			`${base}/organization/positions`,
			{ body: { title, occupant } },
			201,
		);
	const owner = await position("Studio director", {
		kind: "user",
		id: gateway.owner.user.id,
	});
	const review = await position("Reviewer", {
		kind: "user",
		id: reviewer.user.id,
	});
	await gateway.ok("PUT", `${base}/organization/rules/continuity`, {
		body: {
			ownerPositionId: review.id,
			fallbackPositionIds: [],
			deadlineMinutes: 30,
			expectedVersion: 0,
		},
	});
	const renderer = await gateway.agent("Splice", BOARD_WORKER);
	const verifier = await gateway.agent("QC", BOARD_WORKER);
	for (const who of [renderer, verifier])
		await gateway.ok(
			"POST",
			`/v1/agents/${who.id}/webhook`,
			{ body: { url: "https://hooks.example.com/wake", events: ["board"] } },
			201,
		);
	const config: CreateLoop = {
		name: "Shot continuity",
		goal: "Accept the first render",
		ownerPositionId: owner.id,
		metric: {
			name: "First-pass acceptance",
			source: "QC",
			direction: "at_least",
			target: 80,
			staleAfterMinutes: 1440,
		},
		workflow: {
			triggerCount: 1,
			decisionKey: "continuity",
			steps: [
				{ id: "review", kind: "decision", name: "Retry?", assignee: null },
				{
					id: "retry",
					kind: "action",
					name: "Render one retry",
					assignee: { kind: "agent", id: renderer.id },
					maxCostCents: 80,
				},
				{
					id: "verify",
					kind: "verify",
					name: "Check screen direction",
					assignee: { kind: "agent", id: verifier.id },
				},
			],
		},
	};
	const loop = await gateway.ok<LoopDetail>(
		"POST",
		`${base}/loops`,
		{ body: config },
		201,
	);
	const source = await gateway.apiToken(["loops:report"]);
	const observe = (workRevision: string, workId = "shot-014") =>
		gateway.ok<{ runId: string | null }>(
			"POST",
			`${base}/loops/${loop.id}/observations`,
			{
				token: source,
				body: {
					eventId: `qc:${workRevision}`,
					workId,
					workRevision,
					observedAt: new Date(Date.now() - 1000).toISOString(),
					numerator: 0,
					denominator: 1,
					trigger: true,
					evidence: "work:qc/shot-014",
				},
			},
		);
	const card = (id: string) =>
		gateway.ok<BoardCard>("GET", `${base}/board/cards/${id}`);
	/** The reviewer approves the run's decision, and the sweep picks it up. */
	const approve = async (caseId: string) => {
		const decision = await gateway.ok<DecisionCase>(
			"GET",
			`${base}/organization/cases/${caseId}`,
			{ token: reviewer.token },
		);
		await gateway.ok("POST", `${base}/organization/cases/${caseId}/act`, {
			token: reviewer.token,
			body: { expectedRevision: decision.revision, action: "approve" },
		});
		await sweepBackgroundWork(gateway.server);
	};
	const woken = async () => {
		await settleBackgroundWork(gateway.server);
		return posts
			.splice(0)
			.flatMap((post) =>
				post.data.events.map((event) => ({ to: post.data.agent.name, event })),
			);
	};
	return {
		...gateway,
		base,
		loop,
		ownerPosition: owner,
		reviewer,
		renderer,
		verifier,
		observe,
		card,
		approve,
		woken,
	};
}

describe("loop runs on the board", () => {
	it("follows a run from its decision to Done, worked with board tools only", async () => {
		const g = await start();
		const { renderer, verifier, tool, card } = g;
		const { runId } = await g.observe("r3");
		expect(runId).toBeTruthy();

		// The run's card waits on the decision, unassigned.
		const waiting = await card("B-1");
		expect(waiting).toMatchObject({
			title: "Shot continuity: shot-014 r3",
			column: "needs_you",
			assignee: null,
			createdBy: { kind: "system", name: "Shot continuity" },
			loop: {
				runId,
				status: "active",
				step: { kind: "decision", index: 1, of: 3 },
			},
		});
		expect(waiting.loop?.caseId).toBeTruthy();
		expect(waiting.brief).toContain("1. Retry? (decision) ← now");

		// Approval moves it to To do for the action's agent, and wakes it.
		await g.approve(waiting.loop?.caseId as string);
		const ready = await card("B-1");
		expect(ready).toMatchObject({
			column: "todo",
			assignee: { kind: "agent", id: renderer.id, name: "Splice" },
			loop: { step: { kind: "action", maxCostCents: 80 } },
		});
		expect(await g.woken()).toEqual([
			{
				to: "Splice",
				event: expect.objectContaining({
					type: "card.assigned",
					cardId: "B-1",
				}),
			},
		]);
		const listed = await tool<{ cards: BoardCard[] }>(
			renderer.secret,
			"board_assignments",
		);
		expect(listed.data.cards.map((c) => c.id)).toEqual(["B-1"]);

		// Claiming returns the execution key, again on a repeat; nobody else sees it.
		// The run it names is kept on the card, though the loop logs the claim.
		const session = "https://runs.example.com/sessions/9";
		const claimed = await tool<BoardCard>(renderer.secret, "board_claim", {
			card: "B-1",
			run: session,
		});
		expect(claimed.isError).toBe(false);
		expect(claimed.data).toMatchObject({
			column: "working",
			claim: { by: { id: renderer.id }, expiresAt: null },
			loop: { executionKey: `${runId}:retry` },
		});
		expect(claimed.data.activity.at(-1)).toMatchObject({
			type: "claimed",
			by: { id: renderer.id },
			run: session,
		});
		const again = await tool<BoardCard>(renderer.secret, "board_claim", {
			card: "B-1",
			run: session,
		});
		expect(again.data.loop?.executionKey).toBe(`${runId}:retry`);
		expect(again.data.revision).toBe(claimed.data.revision);
		expect((await card("B-1")).loop).not.toHaveProperty("executionKey");

		// Handing over needs evidence, a cost within the ceiling, and in_review.
		const hand = (args: object) =>
			tool<BoardCard>(renderer.secret, "board_move", {
				card: "B-1",
				expectedRevision: claimed.data.revision,
				...args,
			});
		expect(await hand({ column: "in_review", costCents: 50 })).toMatchObject({
			isError: true,
			text: "Attach a work: reference for the completed step.",
		});
		expect(
			await hand({
				column: "in_review",
				evidence: "work:render/1",
				costCents: 100,
			}),
		).toMatchObject({
			isError: true,
			text: "Report the actual cost within the approved ceiling.",
		});
		expect(await hand({ column: "needs_you", question: "?" })).toMatchObject({
			isError: true,
			text: expect.stringContaining("This card follows a loop run."),
		});
		expect(
			await tool(renderer.secret, "board_move", {
				card: "B-1",
				expectedRevision: claimed.data.revision - 1,
				column: "in_review",
				evidence: "work:render/1",
				costCents: 50,
			}),
		).toMatchObject({
			isError: true,
			text: expect.stringContaining("changed"),
		});
		const handed = await hand({
			column: "in_review",
			evidence: "work:render/1",
			costCents: 50,
			note: "Rendered with the new reference.",
			run: session,
		});
		expect(handed.isError).toBe(false);
		expect(handed.data).toMatchObject({
			column: "in_review",
			assignee: { id: verifier.id },
			claim: null,
			loop: { step: { kind: "verify" }, evidence: "work:render/1" },
		});
		expect(handed.data.activity.at(-1)).toMatchObject({
			type: "note",
			text: "Rendered with the new reference.",
			run: session,
		});
		expect(await g.woken()).toEqual([
			{
				to: "QC",
				event: expect.objectContaining({
					type: "card.assigned",
					cardId: "B-1",
				}),
			},
		]);

		// The verifier passes it, and the run's card goes to Done.
		const verified = await tool<BoardCard>(verifier.secret, "board_verify", {
			card: "B-1",
			expectedRevision: handed.data.revision,
			result: "pass",
			evidence: "work:qc/shot-014/r3/check",
		});
		expect(verified.isError).toBe(false);
		expect(verified.data).toMatchObject({
			column: "done",
			assignee: { id: verifier.id },
			loop: { status: "completed", step: null },
		});
		const run = (await g.ok<LoopDetail>("GET", `${g.base}/loops/${g.loop.id}`))
			.runs[0];
		expect(run.status).toBe("completed");
		expect(run.events.map((e) => e.message)).toEqual([
			expect.stringContaining("Observation threshold reached"),
			"Decision approved.",
			"Claimed: Render one retry",
			"Completed: Render one retry",
			"Verified: Check screen direction",
		]);
		expect(run.events[3]).toMatchObject({ costCents: 50 });
	});

	it("tells the agent on a card of the runs that start and end about it", async () => {
		const g = await start();
		const { renderer, verifier, tool } = g;
		const owner = await g.agent("Owner", BOARD_WORKER);
		await g.ok(
			"POST",
			`/v1/agents/${owner.id}/webhook`,
			{
				body: {
					url: "https://hooks.example.com/wake",
					events: ["card-changes"],
				},
			},
			201,
		);
		const work = await g.ok<BoardCard>(
			"POST",
			`${g.base}/board/cards`,
			{
				body: {
					title: "Shot 14",
					assignee: { kind: "agent", id: owner.id },
				},
			},
			201,
		);
		const told = async () =>
			(await g.woken()).filter(({ to }) => to === "Owner");
		await told();
		await g.observe("r3", work.id);
		const loopChange = {
			to: "Owner",
			event: expect.objectContaining({
				type: "card.changed",
				scope: "own",
				cardId: work.id,
				changes: ["loop"],
			}),
		};
		expect(await told()).toEqual([loopChange]);

		const run = "B-2";
		await g.approve((await g.card(run)).loop?.caseId as string);
		// The steps between are the run's own card's news.
		expect(await told()).toEqual([]);
		const claimed = await tool<BoardCard>(renderer.secret, "board_claim", {
			card: run,
		});
		const handed = await tool<BoardCard>(renderer.secret, "board_move", {
			card: run,
			expectedRevision: claimed.data.revision,
			column: "in_review",
			evidence: "work:render/1",
			costCents: 50,
		});
		expect(await told()).toEqual([]);
		await tool(verifier.secret, "board_verify", {
			card: run,
			expectedRevision: handed.data.revision,
			result: "pass",
			evidence: "work:qc/shot-014/r3/check",
		});
		// Each sweep looks at the run again, and its end is told once.
		await sweepBackgroundWork(g.server);
		expect(await told()).toEqual([loopChange]);
	});

	it("keeps people's hands off a loop card, and ends it in Done when verification fails", async () => {
		const g = await start();
		const { base, refused, card, renderer, verifier, tool } = g;
		await g.observe("r4");
		const waiting = await card("B-1");
		for (const [method, path, body] of [
			[
				"POST",
				`${base}/board/cards/B-1/move`,
				{ expectedRevision: waiting.revision, column: "todo" },
			],
			[
				"PATCH",
				`${base}/board/cards/B-1`,
				{ expectedRevision: waiting.revision, title: "Mine" },
			],
			[
				"POST",
				`${base}/board/cards/B-1/answer`,
				{ expectedRevision: waiting.revision, answer: "Yes" },
			],
		] as const)
			expect(await refused(method, path, { body })).toEqual({
				status: 409,
				message: expect.stringContaining("This card follows a loop run"),
			});
		expect(await refused("DELETE", `${base}/board/cards/B-1`)).toMatchObject({
			status: 409,
		});
		// Its tags are the people's: the run decides the rest of the card.
		const tagged = await g.ok<BoardCard>("PATCH", `${base}/board/cards/B-1`, {
			body: { expectedRevision: waiting.revision, tags: ["Render", "qc"] },
		});
		expect(tagged).toMatchObject({
			tags: ["render", "qc"],
			revision: waiting.revision + 1,
		});
		expect(
			await refused("PATCH", `${base}/board/cards/B-1`, {
				body: {
					expectedRevision: tagged.revision,
					tags: ["render"],
					title: "Mine",
				},
			}),
		).toMatchObject({ status: 409 });

		await g.approve(waiting.loop?.caseId as string);
		// The run moving its card keeps the card's tags.
		expect((await card("B-1")).tags).toEqual(["render", "qc"]);
		const claimedByTool = await tool(renderer.secret, "board_claim", {
			card: "B-1",
		});
		expect(claimedByTool.isError).toBe(false);
		// A run named on claiming again goes on the claim, once. A note written
		// since is not what the run is put on, and the card stays as it is.
		const session = "https://runs.example.com/sessions/11";
		const named = await tool<BoardCard>(renderer.secret, "board_claim", {
			card: "B-1",
			run: session,
		});
		expect(named.data.activity.at(-1)).toMatchObject({
			type: "claimed",
			run: session,
		});
		const noted = await tool<BoardCard>(renderer.secret, "board_note", {
			card: "B-1",
			text: "Rendering the second pass.",
		});
		const repeated = await tool<BoardCard>(renderer.secret, "board_claim", {
			card: "B-1",
			run: "https://runs.example.com/sessions/12",
		});
		expect(repeated.data.revision).toBe(noted.data.revision);
		expect(repeated.data.activity.at(-1)).not.toHaveProperty("run");
		expect(repeated.data.activity.at(-2)).toMatchObject({ run: session });
		const working = await card("B-1");
		const done = await tool<BoardCard>(renderer.secret, "board_move", {
			card: "B-1",
			expectedRevision: working.revision,
			column: "in_review",
			evidence: "work:render/2",
			costCents: 10,
			run: session,
		});
		expect(done.isError).toBe(false);
		// The move names its run on what the step logged for the agent, and on
		// nothing it did before.
		const moves = done.data.activity.filter(
			(entry) => entry.type === "moved" && entry.by.id === renderer.id,
		);
		expect(moves.at(-1)).toMatchObject({ to: "in_review", run: session });
		expect(
			done.data.activity.find((entry) => entry.type === "note"),
		).not.toHaveProperty("run");
		// The verifier fails it: the run ends, and the card says how.
		const failed = await tool<BoardCard>(verifier.secret, "board_verify", {
			card: "B-1",
			expectedRevision: done.data.revision,
			result: "fail",
			evidence: "work:qc/fail",
			note: "Screen direction flipped.",
		});
		expect(failed.data).toMatchObject({
			column: "done",
			loop: { status: "failed" },
		});
		// Once the run has ended an admin may delete its card.
		await g.ok("DELETE", `${base}/board/cards/B-1`, {}, 204);
	});

	it("lets the step's person act through the loop's own route, and the card follows", async () => {
		const g = await start();
		const { base, card } = g;
		// A second loop whose action belongs to the founder.
		const owner = g.ownerPosition;
		const loop = await g.ok<LoopDetail>(
			"POST",
			`${base}/loops`,
			{
				body: {
					name: "People's loop",
					goal: "Check by hand",
					ownerPositionId: owner.id,
					metric: g.loop.metric,
					workflow: {
						triggerCount: 1,
						decisionKey: "continuity",
						steps: [
							{ id: "review", kind: "decision", name: "Go?", assignee: null },
							{
								id: "act",
								kind: "action",
								name: "Do it",
								assignee: { kind: "user", id: g.owner.user.id },
							},
							{
								id: "verify",
								kind: "verify",
								name: "Check",
								assignee: { kind: "agent", id: g.verifier.id },
							},
						],
					},
				},
			},
			201,
		);
		const source = await g.apiToken(["loops:report"]);
		await g.ok("POST", `${base}/loops/${loop.id}/observations`, {
			token: source,
			body: {
				eventId: "p1",
				workId: "doc",
				workRevision: "v1",
				observedAt: new Date(Date.now() - 1000).toISOString(),
				numerator: 0,
				denominator: 1,
				trigger: true,
			},
		});
		const board = await g.ok<Board>("GET", `${base}/board`);
		const mine = board.cards.find((c) => c.loop?.loopId === loop.id);
		expect(mine?.column).toBe("needs_you");
		await g.approve(mine?.loop?.caseId as string);
		const ready = await card(mine?.id as string);
		expect(ready).toMatchObject({
			column: "todo",
			assignee: { kind: "user", id: g.owner.user.id },
		});
		await g.ok(
			"POST",
			`${base}/loops/${loop.id}/runs/${ready.loop?.runId}/actions`,
			{
				body: {
					expectedRevision: ready.loop?.runRevision,
					action: "claim",
				},
			},
		);
		expect(await card(mine?.id as string)).toMatchObject({
			column: "working",
			claim: { by: { kind: "user", id: g.owner.user.id } },
		});
	});
});
