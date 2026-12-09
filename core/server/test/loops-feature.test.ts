import type {
	BoardCard,
	CreateLoop,
	DecisionCase,
	LoopDetail,
	LoopRun,
	OrgPosition,
	WorkspaceDetails,
} from "@autonomo.us/common";
import { afterEach, describe, expect, it } from "vitest";
import { LoopsAssignments } from "../src/loops/assignments.js";
import { LOOPS_OFF_MESSAGE, LoopsFeature } from "../src/loops/feature.js";
import {
	type Definition,
	MemoryLoopRepository,
} from "../src/loops/repository.js";
import { sweepBackgroundWork } from "../src/server.js";
import { startChannels } from "./channel-helpers.js";

const cleanups: Array<() => Promise<unknown>> = [];
afterEach(async () => {
	for (const close of cleanups.splice(0).reverse()) await close();
});

const LOOP_TOOLS = [
	"loops_assignments",
	"loops_list",
	"loops_read",
	"loops_samples",
	"loops_observe",
	"loops_run_action",
];

/** A gateway whose workspace starts with loops off, and a loop-shaped config. */
async function start() {
	const g = await startChannels(cleanups, {}, { loops: false });
	const base = `/v1/${g.workspaceId}`;
	const reviewer = await g.join("reviewer@loops.example");
	const position = (title: string, occupant: object) =>
		g.ok<OrgPosition>(
			"POST",
			`${base}/organization/positions`,
			{ body: { title, occupant } },
			201,
		);
	const owner = await position("Studio director", {
		kind: "user",
		id: g.owner.user.id,
	});
	const review = await position("Reviewer", {
		kind: "user",
		id: reviewer.user.id,
	});
	await g.ok("PUT", `${base}/organization/rules/continuity`, {
		body: {
			ownerPositionId: review.id,
			fallbackPositionIds: [],
			deadlineMinutes: 30,
			expectedVersion: 0,
		},
	});
	const renderer = await g.agent("Splice", [
		"mcp:read",
		"mcp:call",
		"board:act",
		"loops:act",
	]);
	const verifier = await g.agent("QC", ["mcp:read", "mcp:call", "board:act"]);
	const reader = await g.agent("Reader", [
		"mcp:read",
		"mcp:call",
		"loops:read",
		"loops:report",
		"loops:act",
	]);
	const config: CreateLoop = {
		name: "Shot continuity",
		goal: "Accept the first render",
		ownerPositionId: owner.id,
		metric: { direction: "at_least", target: 80 },
		workflow: {
			decisionKey: "continuity",
			actor: { kind: "agent", id: renderer.id },
			verifier: { kind: "agent", id: verifier.id },
		},
	};
	const source = await g.apiToken(["loops:report"]);
	const observation = (workRevision: string) => ({
		eventId: `qc:${workRevision}`,
		workId: "shot-014",
		workRevision,
		observedAt: new Date(Date.now() - 1000).toISOString(),
		numerator: 0,
		denominator: 1,
		trigger: true,
		evidence: "work:qc/shot-014",
	});
	const setLoops = (loops: boolean, token?: string) =>
		g.call("PUT", `/v1/workspaces/${g.workspaceId}/features`, {
			token,
			body: { loops },
		});
	const toolNames = async (secret: string) =>
		(
			(await g.rpc(secret, "tools/list")).result as {
				tools: { name: string }[];
			}
		).tools.map((t) => t.name);
	const instructions = async (secret: string) =>
		(
			(await g.rpc(secret, "initialize", { protocolVersion: "2025-06-18" }))
				.result as { instructions: string }
		).instructions;
	return {
		...g,
		base,
		reviewer,
		renderer,
		verifier,
		reader,
		config,
		source,
		observation,
		setLoops,
		toolNames,
		instructions,
	};
}

describe("loops as a workspace option", () => {
	it("starts off, refuses every loop route and tool, and an admin turns it on", async () => {
		const g = await start();
		const { base, reader } = g;
		const detail = await g.ok<WorkspaceDetails>(
			"GET",
			`/v1/workspaces/${g.workspaceId}`,
		);
		expect(detail.features).toEqual({ loops: false });

		const off = { status: 409, message: LOOPS_OFF_MESSAGE };
		for (const [method, path, body] of [
			["GET", `${base}/loops`],
			["POST", `${base}/loops`, g.config],
			[
				"POST",
				`${base}/loops/preview`,
				{ workflow: g.config.workflow, observations: [] },
			],
			["GET", `${base}/loops/assignments`],
			["GET", `${base}/loops/missing`],
			["GET", `${base}/loops/missing/samples?day=2026-01-01`],
			[
				"PUT",
				`${base}/loops/missing/workflow`,
				{ expectedVersion: 1, workflow: g.config.workflow },
			],
		] as const)
			expect(await g.refused(method, path, { body })).toEqual(off);
		expect(
			await g.refused("POST", `${base}/loops/missing/observations`, {
				token: g.source,
				body: g.observation("r1"),
			}),
		).toEqual(off);
		// The run routes stay open: runs already started finish.
		expect(
			(await g.refused("GET", `${base}/loops/missing/runs/x`)).status,
		).toBe(404);

		for (const [name, args] of [
			["loops_list", {}],
			["loops_read", { loopId: "missing" }],
			["loops_samples", { loopId: "missing", day: "2026-01-01" }],
			["loops_assignments", {}],
			["loops_observe", { loopId: "missing", ...g.observation("r1") }],
		] as const)
			expect(await g.tool(reader.secret, name, args)).toMatchObject({
				isError: true,
				text: LOOPS_OFF_MESSAGE,
			});
		expect(
			(
				await g.tool(reader.secret, "loops_run_action", {
					loopId: "missing",
					runId: "missing",
					expectedRevision: 1,
					action: "claim",
				})
			).text,
		).not.toBe(LOOPS_OFF_MESSAGE);
		expect(await g.toolNames(reader.secret)).not.toEqual(
			expect.arrayContaining(["loops_list"]),
		);
		expect(
			(await g.toolNames(reader.secret)).filter((n) => n.startsWith("loops_")),
		).toEqual([]);
		expect(await g.instructions(reader.secret)).not.toContain("loops_list");

		// A member cannot change the setting; the owner can, and it is logged.
		const member = await g.join("member@loops.example");
		expect((await g.setLoops(true, member.token)).status).toBe(403);
		const on = await g.setLoops(true);
		expect(on.status).toBe(200);
		const turnedOn = (await on.json()) as WorkspaceDetails;
		expect(turnedOn.features).toEqual({ loops: true });
		expect(turnedOn.actions[0]).toMatchObject({
			action: "feature_enabled",
			detail: "Loops turned on.",
		});

		expect(
			(await g.toolNames(reader.secret)).filter((n) => n.startsWith("loops_")),
		).toEqual(expect.arrayContaining(LOOP_TOOLS));
		expect(await g.instructions(reader.secret)).toContain("loops_list");
		expect(await g.ok("GET", `${base}/loops`)).toEqual({
			loops: [],
			pendingDecisions: 0,
		});

		const off2 = (await (await g.setLoops(false)).json()) as WorkspaceDetails;
		expect(off2.actions[0]).toMatchObject({
			action: "feature_disabled",
			detail: "Loops turned off.",
		});
	});

	it("refuses an observation while off without storing it, and takes the same event once on", async () => {
		const g = await start();
		await g.setLoops(true);
		const loop = await g.ok<LoopDetail>(
			"POST",
			`${g.base}/loops`,
			{
				body: {
					...g.config,
					workflow: { ...g.config.workflow, triggerCount: 5 },
				},
			},
			201,
		);
		await g.setLoops(false);
		const path = `${g.base}/loops/${loop.id}/observations`;
		const body = { ...g.observation("r1"), trigger: false };
		expect(await g.refused("POST", path, { token: g.source, body })).toEqual({
			status: 409,
			message: LOOPS_OFF_MESSAGE,
		});
		await g.setLoops(true);
		expect(
			(await g.ok<LoopDetail>("GET", `${g.base}/loops/${loop.id}`))
				.observations,
		).toEqual([]);
		await g.ok("POST", path, { token: g.source, body });
		expect(
			(
				await g.ok<LoopDetail>("GET", `${g.base}/loops/${loop.id}`)
			).observations.map((o) => o.eventId),
		).toEqual(["qc:r1"]);
	});

	it("lets a run in progress finish after loops are turned off, and starts no new one", async () => {
		const g = await start();
		const { base, renderer, verifier, tool } = g;
		await g.setLoops(true);
		const loop = await g.ok<LoopDetail>(
			"POST",
			`${base}/loops`,
			{ body: g.config },
			201,
		);
		const { runId } = await g.ok<{ runId: string }>(
			"POST",
			`${base}/loops/${loop.id}/observations`,
			{ token: g.source, body: g.observation("r1") },
		);
		const caseId = (await g.ok<BoardCard>("GET", `${base}/board/cards/B-1`))
			.loop?.caseId as string;
		const decision = await g.ok<DecisionCase>(
			"GET",
			`${base}/organization/cases/${caseId}`,
			{ token: g.reviewer.token },
		);
		await g.ok("POST", `${base}/organization/cases/${caseId}/act`, {
			token: g.reviewer.token,
			body: { expectedRevision: decision.revision, action: "approve" },
		});
		await sweepBackgroundWork(g.server);

		await g.setLoops(false);
		expect(
			await g.refused("POST", `${base}/loops/${loop.id}/observations`, {
				token: g.source,
				body: g.observation("r2"),
			}),
		).toEqual({ status: 409, message: LOOPS_OFF_MESSAGE });

		// The run's own route and loops_run_action still work.
		const run = await g.ok<LoopRun>(
			"GET",
			`${base}/loops/${loop.id}/runs/${runId}`,
		);
		const claimed = await tool<LoopRun>(renderer.secret, "loops_run_action", {
			loopId: loop.id,
			runId,
			expectedRevision: run.revision,
			action: "claim",
		});
		expect(claimed.isError).toBe(false);
		await sweepBackgroundWork(g.server);
		const card = await g.ok<BoardCard>("GET", `${base}/board/cards/B-1`);
		expect(card).toMatchObject({ column: "working" });
		// …and the board path finishes it.
		const handed = await tool<BoardCard>(renderer.secret, "board_move", {
			card: "B-1",
			expectedRevision: card.revision,
			column: "in_review",
			evidence: "work:render/1",
		});
		expect(handed.isError).toBe(false);
		const verified = await tool<BoardCard>(verifier.secret, "board_verify", {
			card: "B-1",
			expectedRevision: handed.data.revision,
			result: "pass",
			evidence: "work:qc/1",
		});
		expect(verified.data).toMatchObject({
			column: "done",
			loop: { status: "completed" },
		});
		const cards = await g.ok<{ cards: BoardCard[] }>("GET", `${base}/board`);
		expect(cards.cards.filter((c) => c.loop)).toHaveLength(1);

		// Turning loops on again shows the loop and its history as they were.
		await g.setLoops(true);
		const again = await g.ok<LoopDetail>("GET", `${base}/loops/${loop.id}`);
		expect(again.runs.map((r) => [r.id, r.status])).toEqual([
			[runId, "completed"],
		]);
	});
});

describe("deciding the setting for a workspace from before it", () => {
	/** A workspace store that holds one workspace, stored without the setting. */
	const store = () => {
		let features: { loops?: boolean } = {};
		const actions: { detail?: string; actorName: string }[] = [];
		return {
			actions,
			features: async (id: string) => (id === "w1" ? { ...features } : null),
			setFeature: async (
				_id: string,
				_feature: "loops",
				enabled: boolean,
				actorName: string,
				options: { detail?: string; quiet?: boolean; undecided?: boolean } = {},
			) => {
				if (options.undecided && features.loops !== undefined)
					return { features: { loops: features.loops } } as never;
				features = { loops: enabled };
				if (!options.quiet) actions.push({ actorName, detail: options.detail });
				return { features: { loops: enabled } } as never;
			},
		};
	};
	const definition = (workspaceId: string): Definition => ({
		id: "loop-1",
		workspaceId,
		version: 1,
		name: "Loop",
		goal: "Goal",
		ownerPositionId: "p",
		ownerName: "Owner",
		metric: {
			name: "M",
			source: "S",
			direction: "at_least",
			target: 50,
			staleAfterMinutes: 60,
		},
		workflow: { triggerCount: 1, decisionKey: "k", steps: [] },
	});

	it("turns loops on for a workspace that had loops, and logs why", async () => {
		const workspaces = store();
		const loops = new MemoryLoopRepository();
		await loops.save(definition("w1"), 0);
		const feature = new LoopsFeature(workspaces, loops);
		expect(await feature.enabled("w1")).toBe(true);
		expect(workspaces.actions).toEqual([
			{
				actorName: "Gateway",
				detail: "Loops left on: this workspace already had loops.",
			},
		]);
		expect(await feature.enabled("w1")).toBe(true);
		expect(workspaces.actions).toHaveLength(1);
	});

	it("keeps an admin's choice made while the default was being decided", async () => {
		const workspaces = store();
		const loops = new MemoryLoopRepository();
		await loops.save(definition("w1"), 0);
		// The admin turns loops off between the read and the write.
		const racing = {
			...workspaces,
			features: async (id: string) => {
				const read = await workspaces.features(id);
				await workspaces.setFeature(id, "loops", false, "Founder");
				return read;
			},
		};
		expect(await new LoopsFeature(racing, loops).enabled("w1")).toBe(false);
		expect(await workspaces.features("w1")).toEqual({ loops: false });
	});

	it("turns loops off quietly for a workspace without loops", async () => {
		const workspaces = store();
		const feature = new LoopsFeature(workspaces, new MemoryLoopRepository());
		expect(await feature.enabled("w1")).toBe(false);
		expect(workspaces.actions).toEqual([]);
		expect(await workspaces.features("w1")).toEqual({ loops: false });
		expect(await feature.enabled("unknown")).toBe(false);
	});

	it("decides on the first sweep for every workspace that has loops", async () => {
		const workspaces = store();
		const loops = new MemoryLoopRepository();
		await loops.save(definition("w1"), 0);
		const feature = new LoopsFeature(workspaces, loops);
		const decided: string[] = [];
		const sweep = new LoopsAssignments(
			loops,
			async () => {},
			undefined,
			Date.now,
			undefined,
			async (id) => {
				decided.push(id);
				await feature.enabled(id);
			},
		);
		await sweep.sweep();
		await sweep.sweep();
		expect(decided).toEqual(["w1"]);
		expect(await workspaces.features("w1")).toEqual({ loops: true });
	});
});
