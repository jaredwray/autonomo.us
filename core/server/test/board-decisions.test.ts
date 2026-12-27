import {
	type AgentWakePayload,
	BOARD_DECISION_KEY,
	BOARD_LIMITS,
	type Board,
	type BoardCard,
	type BoardCardDecision,
	type BoardCardDecisions,
	type BoardCardLoopRuns,
	type BoardCardSummary,
	boardClaimHeld,
	type DecisionCase,
	type LoopDetail,
	type OrgPosition,
} from "@autonomo.us/common";
import { afterEach, describe, expect, it } from "vitest";
import type {
	WebhookRequest,
	WebhookResponse,
	WebhookTransport,
} from "../src/agent-webhooks/delivery.js";
import { MemoryBoardRepository } from "../src/board/repository.js";
import { BoardService } from "../src/board/service.js";
import { settleBackgroundWork, sweepBackgroundWork } from "../src/server.js";
import { startChannels } from "./channel-helpers.js";

const cleanups: Array<() => Promise<unknown>> = [];
afterEach(async () => {
	for (const close of cleanups.splice(0).reverse()) await close();
});

const WORKER = ["mcp:read", "mcp:call", "board:act"];
const START = Date.parse("2026-12-09T12:00:00.000Z");
const MINUTE = 60_000;
type AgentCard = BoardCard & {
	decisions: BoardCardDecision[];
	loopRuns: BoardCardSummary[];
};

/** A gateway with a board, an organization, a clock, and a webhook receiver. */
async function start() {
	const clock = { now: START, broken: false };
	/** How the receiver answers a POST. */
	const receiver = { status: 200 };
	const posts: AgentWakePayload[] = [];
	const transport: WebhookTransport = Object.assign(
		async (request: WebhookRequest): Promise<WebhookResponse> => {
			if (receiver.status === 200)
				posts.push(JSON.parse(request.body) as AgentWakePayload);
			return { status: receiver.status, retryAfter: null };
		},
		{ pinsAddress: false as const },
	);
	const gateway = await startChannels(
		cleanups,
		{},
		{
			boardNow: () => {
				// Stands in for a board write that fails.
				if (clock.broken) throw new Error("The board is unavailable.");
				return clock.now;
			},
			// A POST that fails is given up on at once.
			agentWebhooks: { transport, timing: { gapMs: 20, retryDelaysMs: [] } },
		},
	);
	const workspace = `/v1/${gateway.workspaceId}`;
	const base = `${workspace}/board`;
	type Options = { token?: string };
	const create = (body: object) =>
		gateway.ok<BoardCard>("POST", `${base}/cards`, { body }, 201);
	const read = (id: string, options: Options = {}) =>
		gateway.ok<BoardCard>("GET", `${base}/cards/${id}`, options);
	const ask = (id: string, body: object, options: Options = {}) =>
		gateway.ok<BoardCard>(
			"POST",
			`${base}/cards/${id}/decisions`,
			{ ...options, body },
			201,
		);
	const decisions = async (id: string, options: Options = {}) =>
		(
			await gateway.ok<BoardCardDecisions>(
				"GET",
				`${base}/cards/${id}/decisions`,
				options,
			)
		).decisions;
	const position = (
		title: string,
		occupant: { kind: "user" | "agent"; id: string },
		managerId?: string,
	) =>
		gateway.ok<OrgPosition>(
			"POST",
			`${workspace}/organization/positions`,
			{ body: { title, occupant, ...(managerId ? { managerId } : {}) } },
			201,
		);
	/** Whoever the case waits on decides it. */
	const decide = async (
		caseId: string,
		action: "approve" | "request_changes",
		reason: string,
		options: Options = {},
	) => {
		const found = await gateway.ok<DecisionCase>(
			"GET",
			`${workspace}/organization/cases/${caseId}`,
			options,
		);
		return gateway.ok<DecisionCase>(
			"POST",
			`${workspace}/organization/cases/${caseId}/act`,
			{
				...options,
				body: { expectedRevision: found.revision, action, reason },
			},
		);
	};
	const woken = async () => {
		await settleBackgroundWork(gateway.server);
		return posts.splice(0).flatMap((post) => post.data.events);
	};
	const listen = (agentId: string) =>
		gateway.ok(
			"POST",
			`/v1/agents/${agentId}/webhook`,
			{ body: { url: "https://hooks.example.com/wake", events: ["board"] } },
			201,
		);
	return {
		...gateway,
		workspace,
		base,
		clock,
		receiver,
		create,
		read,
		ask,
		decisions,
		position,
		decide,
		woken,
		listen,
	};
}

describe("decisions on a board card", () => {
	it("asks from the card, shows the question to everyone who reads it, and records the outcome", async () => {
		const g = await start();
		const maker = await g.join("maker@board.example");
		const bystander = await g.join("bystander@board.example");
		const director = await g.position("Director", {
			kind: "user",
			id: g.owner.user.id,
		});
		await g.position(
			"Editor",
			{ kind: "user", id: maker.user.id },
			director.id,
		);
		await g.create({ title: "Cut the trailer" });

		const question = "May I use the licensed track?";
		const asked = await g.ask(
			"B-1",
			{ expectedRevision: 1, question: `  ${question}\n` },
			{ token: maker.token },
		);
		// The card stays where it is: what waits on it is counted when read.
		expect(asked).toMatchObject({
			id: "B-1",
			column: "todo",
			revision: 2,
			pendingDecisions: 1,
		});
		const entry = asked.activity.at(-1);
		expect(entry).toMatchObject({
			type: "decision",
			text: question,
			by: { kind: "user", id: maker.user.id },
		});
		const caseId = entry?.caseId as string;
		expect(caseId).toBeTruthy();
		const listed = (await g.ok<Board>("GET", g.base)).cards;
		expect(listed).toMatchObject([{ id: "B-1", pendingDecisions: 1 }]);
		expect((await g.read("B-1")).pendingDecisions).toBe(1);

		// Routed to the asker's manager. Anyone on the board sees the question;
		// only those the organization lets in may open the case itself.
		const open = {
			caseId,
			status: "open",
			decisionKey: BOARD_DECISION_KEY,
			question,
			askedBy: { kind: "user", id: maker.user.id },
			waitsOn: { kind: "user", id: g.owner.user.id, name: "Founder" },
			outcome: null,
		};
		expect(await g.decisions("B-1", { token: bystander.token })).toMatchObject([
			{ ...open, canAct: false, canOpen: false },
		]);
		expect(await g.decisions("B-1", { token: maker.token })).toMatchObject([
			{ ...open, canAct: false, canOpen: true },
		]);
		const [mine] = await g.decisions("B-1");
		expect(mine).toMatchObject({ ...open, canAct: true, canOpen: true });
		expect(mine.deadline).toBeTruthy();
		const stored = await g.ok<DecisionCase>(
			"GET",
			`${g.workspace}/organization/cases/${caseId}`,
		);
		expect(stored).toMatchObject({
			cardId: "B-1",
			sourceWorkId: "B-1",
			sourceRevision: "r1",
			question,
		});
		expect(
			await g.refused("GET", `${g.workspace}/organization/cases/${caseId}`, {
				token: bystander.token,
			}),
		).toMatchObject({ status: 404 });

		// A question is asked on the card as it was read.
		const url = `${g.base}/cards/B-1/decisions`;
		expect(
			await g.refused("POST", url, {
				body: { expectedRevision: 1, question: "Stale?" },
			}),
		).toEqual({
			status: 409,
			message: "This card changed. Read it again and retry.",
		});
		expect(
			await g.refused("POST", url, {
				body: { expectedRevision: 2, question: "  " },
			}),
		).toEqual({ status: 400, message: "Say what needs deciding." });
		expect(
			await g.refused("POST", url, {
				body: {
					expectedRevision: 2,
					question: "Fine?",
					decisionKey: "Bad Key",
				},
			}),
		).toMatchObject({ status: 400 });
		expect(
			await g.refused("POST", `${g.base}/cards/B-9/decisions`, {
				body: { expectedRevision: 1, question: "Anyone?" },
			}),
		).toMatchObject({ status: 404 });
		expect(
			await g.refused("GET", `${g.base}/cards/B-9/decisions`),
		).toMatchObject({ status: 404 });
		expect((await g.read("B-1")).revision).toBe(2);

		await g.decide(caseId, "approve", "Licensed through June.");
		const after = await g.read("B-1");
		expect(after.pendingDecisions).toBeUndefined();
		expect(after).toMatchObject({ column: "todo", revision: 3 });
		expect(after.activity.at(-1)).toMatchObject({
			type: "decided",
			outcome: "approved",
			text: "Licensed through June.",
			caseId,
			by: { kind: "user", id: g.owner.user.id, name: "Founder" },
		});
		expect(await g.decisions("B-1", { token: bystander.token })).toMatchObject([
			{
				caseId,
				status: "approved",
				waitsOn: null,
				deadline: null,
				outcome: {
					status: "approved",
					reason: "Licensed through June.",
					by: { kind: "user", id: g.owner.user.id },
				},
				canAct: false,
			},
		]);
		expect(
			(await g.ok<Board>("GET", g.base)).cards[0].pendingDecisions,
		).toBeUndefined();
	});

	it("lets the card's agent ask, holds the card while it waits, and wakes the agent with the outcome", async () => {
		const g = await start();
		const scout = await g.agent("Scout", WORKER);
		await g.listen(scout.id);
		const director = await g.position("Director", {
			kind: "user",
			id: g.owner.user.id,
		});
		await g.position(
			"Researcher",
			{ kind: "agent", id: scout.id },
			director.id,
		);
		await g.create({
			title: "Pick a vendor",
			assignee: { kind: "agent", id: scout.id },
		});
		await g.create({ title: "Someone else's" });
		const claimed = await g.tool<BoardCard>(scout.secret, "board_claim", {
			card: "B-1",
		});
		await g.woken();

		const question = "Approve the $400 plan?";
		const asked = await g.tool<AgentCard>(scout.secret, "board_ask_decision", {
			card: "B-1",
			expectedRevision: claimed.data.revision,
			question,
		});
		expect(asked.isError).toBe(false);
		expect(asked.data).toMatchObject({
			column: "working",
			pendingDecisions: 1,
			// The agent keeps the card for the time the decision takes.
			claim: { by: { id: scout.id }, expiresAt: null },
			decisions: [
				{
					status: "open",
					question,
					askedBy: { kind: "agent", id: scout.id, name: "Scout" },
					waitsOn: { kind: "user", id: g.owner.user.id },
					canOpen: true,
				},
			],
			loopRuns: [],
		});
		const { caseId } = asked.data.decisions[0];
		// Its answer was lost and it asks again: the card has moved on, and
		// reading it shows the decision it already asked for.
		const again = await g.tool(scout.secret, "board_ask_decision", {
			card: "B-1",
			expectedRevision: claimed.data.revision,
			question,
		});
		expect(again).toMatchObject({
			isError: true,
			text: "This card changed. Read it again and retry.",
		});
		expect(await g.decisions("B-1")).toHaveLength(1);
		// Only its own card.
		expect(
			await g.tool(scout.secret, "board_ask_decision", {
				card: "B-2",
				expectedRevision: 1,
				question,
			}),
		).toMatchObject({
			isError: true,
			text: "No such card on this workspace's board.",
		});
		const mine = await g.tool<{ cards: BoardCardSummary[] }>(
			scout.secret,
			"board_assignments",
		);
		expect(mine.data.cards).toMatchObject([{ id: "B-1", pendingDecisions: 1 }]);

		// The decision takes longer than a claim lasts.
		g.clock.now += 45 * MINUTE;
		expect(boardClaimHeld((await g.read("B-1")).claim, g.clock.now)).toBe(true);
		expect(await g.woken()).toEqual([]);

		await g.decide(caseId, "request_changes", "Get a second quote first.");
		expect(await g.woken()).toMatchObject([
			{
				type: "card.decided",
				cardId: "B-1",
				title: "Pick a vendor",
				column: "working",
				by: { kind: "user", id: g.owner.user.id },
			},
		]);
		const after = await g.tool<AgentCard>(scout.secret, "board_read", {
			card: "B-1",
		});
		expect(after.data.pendingDecisions).toBeUndefined();
		expect(after.data.decisions).toMatchObject([
			{
				caseId,
				status: "changes_requested",
				outcome: {
					status: "changes_requested",
					reason: "Get a second quote first.",
				},
			},
		]);
		expect(after.data.activity.at(-1)).toMatchObject({
			type: "decided",
			outcome: "changes_requested",
		});
		// The hold runs again from the decision.
		expect(after.data.claim?.expiresAt).toBe(
			new Date(g.clock.now + BOARD_LIMITS.claimMinutes * MINUTE).toISOString(),
		);
	});

	it("shows on the card how a decision got back to its agent: told, then taken up in a run", async () => {
		const g = await start();
		const bystander = await g.join("bystander@board.example");
		const scout = await g.agent("Scout", WORKER);
		await g.listen(scout.id);
		const director = await g.position("Director", {
			kind: "user",
			id: g.owner.user.id,
		});
		await g.position(
			"Researcher",
			{ kind: "agent", id: scout.id },
			director.id,
		);
		await g.create({
			title: "Pick a vendor",
			assignee: { kind: "agent", id: scout.id },
		});
		const claimed = await g.tool<BoardCard>(scout.secret, "board_claim", {
			card: "B-1",
		});
		const asked = await g.tool<AgentCard>(scout.secret, "board_ask_decision", {
			card: "B-1",
			expectedRevision: claimed.data.revision,
			question: "Approve the $400 plan?",
		});
		const { caseId } = asked.data.decisions[0];
		await g.woken();
		// Nothing is handed back until the decision is made.
		expect((await g.decisions("B-1"))[0].handoff).toBeUndefined();

		await g.decide(caseId, "approve", "Within budget.");
		expect(await g.woken()).toMatchObject([
			{ type: "card.decided", cardId: "B-1", caseId },
		]);
		// Its webhook took the notice. That is not the agent taking up the work.
		const told = (await g.decisions("B-1", { token: bystander.token }))[0];
		expect(told.handoff).toEqual({
			to: { kind: "agent", id: scout.id, name: "Scout" },
			notice: { status: "delivered", at: expect.any(String) },
			resumed: null,
		});

		// A run link is an https address, and nothing else.
		for (const run of ["session-42", "http://runs.example.com/42"])
			expect(
				await g.tool(scout.secret, "board_claim", { card: "B-1", run }),
			).toMatchObject({
				isError: true,
				text: "A run is the https link to it, such as the address of your session.",
			});
		expect((await g.decisions("B-1"))[0].handoff?.resumed).toBeNull();

		// The agent holds the card already: claiming it again after the
		// decision is how it says it took the card up, and in which run.
		g.clock.now += 2 * MINUTE;
		const run = "https://runs.example.com/sessions/42";
		const resumed = await g.tool<BoardCard>(scout.secret, "board_claim", {
			card: "B-1",
			run,
		});
		expect(resumed.data.activity.at(-1)).toMatchObject({
			type: "claimed",
			by: { kind: "agent", id: scout.id },
			run,
		});
		const receipt = {
			to: { kind: "agent", id: scout.id },
			notice: { status: "delivered" },
			resumed: {
				at: new Date(g.clock.now).toISOString(),
				action: "claimed",
				run,
			},
		};
		expect((await g.decisions("B-1"))[0].handoff).toMatchObject(receipt);
		const read = await g.tool<AgentCard>(scout.secret, "board_read", {
			card: "B-1",
		});
		expect(read.data.decisions[0].handoff).toMatchObject(receipt);

		// What it does later is not a second taking up, and a renewed hold
		// is not recorded again.
		const entries = resumed.data.activity.length;
		const renewed = await g.tool<BoardCard>(scout.secret, "board_claim", {
			card: "B-1",
		});
		expect(renewed.data.activity).toHaveLength(entries);
		await g.tool(scout.secret, "board_note", {
			card: "B-1",
			text: "Ordered.",
			run: "https://runs.example.com/sessions/43",
		});
		expect((await g.decisions("B-1"))[0].handoff).toMatchObject(receipt);
	});

	it("says when the card's agent was not told, and still shows that it took the card up", async () => {
		const g = await start();
		const scout = await g.agent("Scout", WORKER);
		const director = await g.position("Director", {
			kind: "user",
			id: g.owner.user.id,
		});
		await g.position(
			"Researcher",
			{ kind: "agent", id: scout.id },
			director.id,
		);
		const ask = async (title: string) => {
			const card = await g.create({
				title,
				assignee: { kind: "agent", id: scout.id },
			});
			const asked = await g.tool<AgentCard>(
				scout.secret,
				"board_ask_decision",
				{ card: card.id, expectedRevision: card.revision, question: title },
			);
			return { id: card.id, caseId: asked.data.decisions[0].caseId };
		};

		// No webhook: nothing is on record, and the agent finds the card itself.
		const first = await ask("Approve the plan?");
		await g.decide(first.caseId, "approve", "Go ahead.");
		expect(await g.woken()).toEqual([]);
		expect((await g.decisions(first.id))[0].handoff).toEqual({
			to: { kind: "agent", id: scout.id, name: "Scout" },
			notice: { status: "none", at: null },
			resumed: null,
		});
		const taken = await g.tool<BoardCard>(scout.secret, "board_claim", {
			card: first.id,
		});
		const at = taken.data.activity.at(-1)?.at;
		expect((await g.decisions(first.id))[0].handoff).toMatchObject({
			notice: { status: "none" },
			resumed: { at, action: "claimed", run: null },
		});
		// It named no run then: the run it names on renewing its hold is kept,
		// and when it took the card up stays as it was.
		g.clock.now += MINUTE;
		const run = "https://runs.example.com/sessions/7";
		const named = await g.tool<BoardCard>(scout.secret, "board_claim", {
			card: first.id,
			run,
		});
		expect(named.data.activity.at(-1)).toMatchObject({ type: "claimed", run });
		expect((await g.decisions(first.id))[0].handoff?.resumed).toEqual({
			at,
			action: "claimed",
			run,
		});

		// A receiver that refuses the POST: the notice failed.
		await g.listen(scout.id);
		g.receiver.status = 500;
		const second = await ask("Approve the budget?");
		await g.decide(second.caseId, "request_changes", "Too much.");
		expect(await g.woken()).toEqual([]);
		expect((await g.decisions(second.id))[0].handoff).toMatchObject({
			notice: { status: "failed", at: expect.any(String) },
			resumed: null,
		});
		// A note from the agent is taking the card up too.
		await g.tool(scout.secret, "board_note", {
			card: second.id,
			text: "Cutting the scope.",
		});
		expect((await g.decisions(second.id))[0].handoff).toMatchObject({
			notice: { status: "failed" },
			resumed: { action: "note", run: null },
		});
		// A move that only renews its hold names the run as well.
		const held = await g.tool<BoardCard>(scout.secret, "board_claim", {
			card: second.id,
		});
		const moved = await g.tool<BoardCard>(scout.secret, "board_move", {
			card: second.id,
			expectedRevision: held.data.revision,
			column: "working",
			run,
		});
		expect(moved.data.activity.at(-1)).toMatchObject({ type: "claimed", run });
		expect((await g.decisions(second.id))[0].handoff).toMatchObject({
			resumed: { action: "note", run },
		});
	});

	it("keeps a note for the case out of the card, on asking and on deciding", async () => {
		const g = await start();
		const maker = await g.join("maker@board.example");
		const bystander = await g.join("bystander@board.example");
		const director = await g.position("Director", {
			kind: "user",
			id: g.owner.user.id,
		});
		await g.position(
			"Editor",
			{ kind: "user", id: maker.user.id },
			director.id,
		);
		await g.create({ title: "Renew the contract" });
		const context = "Their last invoice was disputed.";
		const asked = await g.ask(
			"B-1",
			{
				expectedRevision: 1,
				question: "Renew with the same vendor?",
				note: ` ${context} `,
			},
			{ token: maker.token },
		);
		const caseId = asked.activity.at(-1)?.caseId as string;
		const reasoning = "Legal says the dispute is settled next week.";
		const decided = await g.ok<DecisionCase>(
			"POST",
			`${g.workspace}/organization/cases/${caseId}/act`,
			{
				body: {
					expectedRevision: 1,
					action: "approve",
					reason: "Renew for one year.",
					note: reasoning,
				},
			},
		);
		// The case keeps both notes, for those who may open it.
		expect(decided.history.map(({ event, note }) => [event, note])).toEqual([
			["opened", context],
			["assigned", undefined],
			["approved", reasoning],
		]);
		const requested = await g.ok<DecisionCase>(
			"GET",
			`${g.workspace}/organization/cases/${caseId}`,
			{ token: maker.token },
		);
		expect(requested.history.at(-1)?.note).toBe(reasoning);

		// The card shows the question and the outcome's reason, and neither note.
		const shown = JSON.stringify([
			await g.read("B-1", { token: bystander.token }),
			await g.decisions("B-1", { token: bystander.token }),
		]);
		expect(shown).toContain("Renew with the same vendor?");
		expect(shown).toContain("Renew for one year.");
		expect(shown).not.toContain(context);
		expect(shown).not.toContain(reasoning);
		// No agent has the card, so the decision is handed to nobody.
		expect((await g.decisions("B-1"))[0]).toMatchObject({
			outcome: { status: "approved" },
		});
		expect((await g.decisions("B-1"))[0].handoff).toBeUndefined();
		// And only those the organization lets in open the case.
		expect(
			(
				await g.refused("GET", `${g.workspace}/organization/cases/${caseId}`, {
					token: bystander.token,
				})
			).status,
		).toBe(404);
	});

	it("tells a card its outcome on a later sweep when the board could not be written to", async () => {
		const g = await start();
		const scout = await g.agent("Scout", WORKER);
		await g.listen(scout.id);
		const director = await g.position("Director", {
			kind: "user",
			id: g.owner.user.id,
		});
		await g.position(
			"Researcher",
			{ kind: "agent", id: scout.id },
			director.id,
		);
		await g.create({
			title: "Pick a vendor",
			assignee: { kind: "agent", id: scout.id },
		});
		const claimed = await g.tool<BoardCard>(scout.secret, "board_claim", {
			card: "B-1",
		});
		const asked = await g.tool<AgentCard>(scout.secret, "board_ask_decision", {
			card: "B-1",
			expectedRevision: claimed.data.revision,
			question: "Approve the $400 plan?",
		});
		const { caseId } = asked.data.decisions[0];
		await g.woken();

		// The case is decided, and the board cannot be written to just then.
		g.clock.broken = true;
		const decided = await g.decide(caseId, "approve", "Within budget.");
		expect(decided.status).toBe("approved");
		await sweepBackgroundWork(g.server);
		g.clock.broken = false;
		expect(await g.woken()).toEqual([]);
		const missed = await g.read("B-1");
		expect(missed.revision).toBe(asked.data.revision);
		expect(missed.claim?.expiresAt).toBeNull();

		// The outcome is still owed to the card: the next sweep delivers it.
		await sweepBackgroundWork(g.server);
		expect(await g.woken()).toMatchObject([
			{ type: "card.decided", cardId: "B-1" },
		]);
		const after = await g.read("B-1");
		expect(after.revision).toBe(asked.data.revision + 1);
		expect(after.activity.at(-1)).toMatchObject({
			type: "decided",
			outcome: "approved",
			text: "Within budget.",
			caseId,
			by: { kind: "user", id: g.owner.user.id },
		});
		expect(boardClaimHeld(after.claim, g.clock.now)).toBe(true);
		expect(after.claim?.expiresAt).not.toBeNull();
		// Once.
		await sweepBackgroundWork(g.server);
		expect((await g.read("B-1")).revision).toBe(after.revision);
		expect(await g.woken()).toEqual([]);
	});

	it("does not pause a hold for a decision that was made before the card heard of it", async () => {
		const scout = { kind: "agent" as const, id: "a1", name: "Scout" };
		const founder = { kind: "user" as const, id: "u1", name: "Founder" };
		const service = new BoardService(new MemoryBoardRepository(), {
			find: async () => ({
				...scout,
				canAct: true,
				canTalk: true,
				canRead: true,
			}),
			list: async () => [],
		});
		const workspaceId = "w1";
		let waiting = 0;
		const decision = (caseId: string): BoardCardDecision => ({
			caseId,
			status: "open",
			decisionKey: BOARD_DECISION_KEY,
			question: "Go?",
			askedBy: scout,
			askedAt: new Date(START).toISOString(),
			waitsOn: founder,
			deadline: null,
			outcome: null,
			canAct: false,
			canOpen: true,
		});
		let quick = true;
		service.useDecisions({
			// The reviewer is quicker than the card: the case is decided, and
			// the card told, before asking has written to the card.
			ask: async (_caller, card) => {
				const caseId = `case-${card.revision}`;
				if (quick)
					await service.decided(workspaceId, card.id, {
						caseId,
						status: "approved",
						reason: "Go.",
						by: founder,
					});
				else waiting = 1;
				return decision(caseId);
			},
			list: async () => [],
			pending: async (_w, cardId) =>
				new Map(waiting && cardId ? [[cardId, waiting]] : []),
		});
		const caller = { workspaceId, actor: scout };
		await service.create(
			{ workspaceId, actor: founder },
			{ title: "Pick a vendor", assignee: { kind: "agent", id: scout.id } },
		);
		const claimed = await service.claim(caller, "B-1");
		const asked = await service.askDecision(
			caller,
			"B-1",
			{ expectedRevision: claimed.revision, question: "Go?" },
			true,
		);
		expect(asked.activity.map((entry) => entry.type).slice(-2)).toEqual([
			"decided",
			"decision",
		]);
		// Nothing would end a pause, so the hold keeps running.
		expect(asked.claim?.expiresAt).not.toBeNull();
		// A decision that still waits pauses it.
		quick = false;
		const paused = await service.askDecision(
			caller,
			"B-1",
			{ expectedRevision: asked.revision, question: "And this?" },
			true,
		);
		expect(paused.claim?.expiresAt).toBeNull();
	});

	it("waits in triage when nobody decides for the asker, and limits what one card has waiting", async () => {
		const g = await start();
		await g.create({ title: "Rename the product" });
		let card = await g.ask("B-1", {
			expectedRevision: 1,
			question: "Question 1?",
		});
		// No position, no rule, no fallback: a workspace admin assigns a reviewer.
		expect(await g.decisions("B-1")).toMatchObject([
			{ status: "triage", waitsOn: null, deadline: null, canAct: false },
		]);
		for (let n = 2; n <= BOARD_LIMITS.pendingDecisions; n++)
			card = await g.ask("B-1", {
				expectedRevision: card.revision,
				question: `Question ${n}?`,
			});
		expect(card.pendingDecisions).toBe(BOARD_LIMITS.pendingDecisions);
		// Latest first.
		expect(
			(await g.decisions("B-1")).map((decision) => decision.question),
		).toEqual([
			"Question 5?",
			"Question 4?",
			"Question 3?",
			"Question 2?",
			"Question 1?",
		]);
		expect(
			await g.refused("POST", `${g.base}/cards/B-1/decisions`, {
				body: { expectedRevision: card.revision, question: "One more?" },
			}),
		).toEqual({
			status: 409,
			message:
				"A card has at most 5 decisions waiting. Ask again once one is made.",
		});
		// Deleting the card leaves its cases to the organization.
		await g.ok("DELETE", `${g.base}/cards/B-1`, {}, 204);
		expect(
			await g.ok<{ count: number }>(
				"GET",
				`${g.workspace}/organization/cases/pending-count`,
			),
		).toEqual({ count: BOARD_LIMITS.pendingDecisions });
	});
});

describe("loop runs about a board card", () => {
	it("lists the runs whose work id is the card, and counts those in progress", async () => {
		const g = await start();
		const maker = await g.agent("Splice", WORKER);
		const checker = await g.agent("QC", WORKER);
		const director = await g.position("Director", {
			kind: "user",
			id: g.owner.user.id,
		});
		await g.ok("PUT", `${g.workspace}/organization/rules/loop-change`, {
			body: {
				ownerPositionId: director.id,
				fallbackPositionIds: [],
				deadlineMinutes: 30,
				expectedVersion: 0,
			},
		});
		const loop = await g.ok<LoopDetail>(
			"POST",
			`${g.workspace}/loops`,
			{
				body: {
					name: "Review quality",
					goal: "Pass review the first time",
					metric: { direction: "at_least", target: 80 },
					workflow: {
						actor: { kind: "agent", id: maker.id },
						verifier: { kind: "agent", id: checker.id },
					},
				},
			},
			201,
		);
		const source = await g.apiToken(["loops:report"]);
		const observe = (workId: string, workRevision: string) =>
			g.ok<{ runId: string | null }>(
				"POST",
				`${g.workspace}/loops/${loop.id}/observations`,
				{
					token: source,
					body: {
						eventId: `review:${workId}:${workRevision}`,
						workId,
						workRevision,
						observedAt: new Date(Date.now() - 1000).toISOString(),
						numerator: 0,
						denominator: 1,
						trigger: true,
					},
				},
			);
		const runs = async (id: string) =>
			(await g.ok<BoardCardLoopRuns>("GET", `${g.base}/cards/${id}/loops`))
				.runs;

		await g.create({ title: "Draft the launch post" });
		expect(await runs("B-1")).toEqual([]);
		expect((await g.read("B-1")).loopRuns).toBeUndefined();

		// A review of the card's work misses: the loop starts a run about it.
		const first = await observe("B-1", "r2");
		await observe("shot-9", "r1");
		const second = await observe("B-1", "r3");
		expect(first.runId).toBeTruthy();
		expect(await runs("B-1")).toMatchObject([
			{
				id: "B-4",
				title: "Review quality: B-1 r3",
				loop: { runId: second.runId, workId: "B-1", status: "active" },
			},
			{
				id: "B-2",
				loop: { runId: first.runId, workId: "B-1", workRevision: "r2" },
			},
		]);
		// A run's own card is about the work, not about itself.
		expect(await runs("B-2")).toEqual([]);
		expect((await g.read("B-1")).loopRuns).toBe(2);
		const board = await g.ok<Board>("GET", g.base);
		expect(board.cards.map((card) => [card.id, card.loopRuns ?? 0])).toEqual([
			["B-1", 2],
			["B-2", 0],
			["B-3", 0],
			["B-4", 0],
		]);
		// An agent reads them with its card.
		await g.ok("PATCH", `${g.base}/cards/B-1`, {
			body: {
				expectedRevision: 1,
				assignee: { kind: "agent", id: maker.id },
			},
		});
		const read = await g.tool<AgentCard>(maker.secret, "board_read", {
			card: "B-1",
		});
		expect(read.data.loopRuns.map((run) => run.id)).toEqual(["B-4", "B-2"]);
		expect(read.data.decisions).toEqual([]);

		// A run that ended is still listed, and no longer counted.
		const waiting = await g.read("B-2");
		await g.decide(
			waiting.loop?.caseId as string,
			"request_changes",
			"Not worth a retry.",
		);
		await sweepBackgroundWork(g.server);
		expect(await runs("B-1")).toMatchObject([
			{ id: "B-4", loop: { status: "active" } },
			{ id: "B-2", column: "done", loop: { status: "changes_requested" } },
		]);
		expect((await g.read("B-1")).loopRuns).toBe(1);
		expect(await g.refused("GET", `${g.base}/cards/B-9/loops`)).toMatchObject({
			status: 404,
		});
	});
});
