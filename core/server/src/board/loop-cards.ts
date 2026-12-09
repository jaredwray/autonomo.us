import {
	BOARD_LIMITS,
	type BoardActor,
	type BoardCard,
	type BoardCardLoop,
	type BoardColumn,
	type BoardMember,
	type LoopRunCommand,
	type OrgActorRef,
} from "@autonomo.us/common";
import { loopExecutionKey } from "../loops/assignments.js";
import type { LoopRepository, RunRecord } from "../loops/repository.js";
import type { LoopsService } from "../loops/service.js";
import type { OrganizationDirectory } from "../organization/directory.js";
import { ServiceError } from "../service-error.js";
import type {
	BoardCaller,
	BoardLoopSteps,
	BoardService,
	LoopCardState,
	LoopStepCommand,
} from "./service.js";

const STEP_KIND = {
	decision: "decision",
	action: "action",
	task: "task",
	verify: "verification",
} as const;
const conflict = () =>
	new ServiceError("This card changed. Read it again and retry.", 409);
const sameActor = (
	a: { kind: string; id: string } | null,
	b: { kind: string; id: string } | null,
) => !!a && !!b && a.kind === b.kind && a.id === b.id;
const clip = (text: string, max: number) =>
	text.length > max ? `${text.slice(0, max - 1)}…` : text;

/**
 * Loop runs on the board. Each run has one card that follows it: the run is
 * the source of truth, and every saved transition is projected onto the
 * card. A step performed from the card goes through `LoopsService.command`,
 * so there is one set of rules whichever tool reaches a step.
 */
export class LoopCards implements BoardLoopSteps {
	constructor(
		private readonly loops: Pick<LoopRepository, "get" | "run">,
		private readonly board: Pick<BoardService, "syncLoopCard" | "read">,
		private readonly names: Pick<OrganizationDirectory, "resolve">,
		private readonly command: LoopsService["command"],
	) {}

	private async member(
		workspaceId: string,
		ref: OrgActorRef,
	): Promise<BoardMember> {
		const found = await this.names.resolve(workspaceId, ref).catch(() => null);
		return { kind: ref.kind, id: ref.id, name: found?.identity.name ?? ref.id };
	}

	/** What the card shows for this run. */
	async state(record: RunRecord): Promise<LoopCardState> {
		const { run, workspaceId } = record;
		const definition = await this.loops.get(workspaceId, run.loopId);
		const loopName = definition?.name ?? "Loop";
		const steps = run.workflow.steps;
		const step = run.status === "active" ? steps[run.stepIndex] : null;
		const evidence = run.events.findLast((event) => event.evidence)?.evidence;
		const system: BoardActor = {
			kind: "system",
			id: `loop:${run.loopId}`,
			name: loopName,
		};
		const last = run.events.at(-1)?.actor;
		const actor: BoardActor =
			last && (last.kind === "user" || last.kind === "agent")
				? await this.member(workspaceId, last)
				: system;
		let column: BoardColumn = "done";
		let assignee: BoardMember | null | undefined;
		let claim: LoopCardState["claim"] = null;
		if (step) {
			if (step.kind === "decision") {
				column = "needs_you";
				assignee = null;
			} else {
				assignee = step.assignee
					? await this.member(workspaceId, step.assignee)
					: null;
				if (step.kind === "verify") column = "in_review";
				else if (run.claimedBy) {
					column = "working";
					const claimEvent = run.events.findLast((event) =>
						sameActor(run.claimedBy, event.actor),
					);
					claim = {
						by: await this.member(workspaceId, run.claimedBy),
						at: claimEvent?.at ?? record.createdAt,
						// A loop claim does not lapse: an execution key depends on it.
						expiresAt: null,
					};
				} else column = "todo";
			}
		}
		const loop: BoardCardLoop = {
			loopId: run.loopId,
			loopName,
			runId: run.id,
			workId: run.workId,
			workRevision: run.workRevision,
			runRevision: run.revision,
			status: run.status,
			step: step && {
				id: step.id,
				kind: step.kind,
				name: step.name,
				index: run.stepIndex + 1,
				of: steps.length,
				...(step.maxCostCents === undefined
					? {}
					: { maxCostCents: step.maxCostCents }),
			},
			caseId: run.caseId,
			...(evidence ? { evidence } : {}),
			...(step && run.claimedBy ? { executionKey: loopExecutionKey(run) } : {}),
		};
		const outcome = {
			active: "",
			completed: "The run is complete: the verifier passed the work.",
			failed: "The run ended: the verifier failed the work.",
			changes_requested: "The run ended: the decision asked for changes.",
		}[run.status];
		const brief = clip(
			[
				definition?.goal ?? "",
				`Work ${JSON.stringify(run.workId)}, revision ${JSON.stringify(run.workRevision)}.`,
				"Steps:",
				...steps.map(
					(s, i) =>
						`${i + 1}. ${s.name} (${STEP_KIND[s.kind]}${s.maxCostCents === undefined ? "" : `, at most ${s.maxCostCents} USD cents`})${step && i === run.stepIndex ? " ← now" : ""}`,
				),
				...(evidence ? [`Latest evidence: ${evidence}.`] : []),
				outcome ||
					(step?.kind === "decision"
						? "Waiting on the decision. The card moves on its own when it is decided."
						: step?.kind === "verify"
							? "The verifier checks the work and records pass or fail with board_verify and a work: evidence reference."
							: "The assignee claims the step with board_claim, does the work, and moves the card to in_review with a work: evidence reference."),
			]
				.filter(Boolean)
				.join("\n"),
			BOARD_LIMITS.briefLength,
		);
		return {
			loop,
			title: clip(
				`${loopName}: ${run.workId} ${run.workRevision}`,
				BOARD_LIMITS.titleLength,
			),
			brief,
			column,
			assignee,
			claim,
			actor,
			createdBy: system,
		};
	}

	/** Makes the run's card show `record`. Idempotent. */
	async project(record: RunRecord): Promise<void> {
		await this.board.syncLoopCard(record.workspaceId, await this.state(record));
	}

	/** board_claim, board_move to in_review, or board_verify on a loop card. */
	async act(
		caller: BoardCaller,
		card: BoardCard,
		input: LoopStepCommand,
	): Promise<BoardCard> {
		const loop = card.loop;
		if (!loop) throw new ServiceError("This card does not follow a loop run.");
		if (
			input.expectedRevision !== undefined &&
			input.expectedRevision !== card.revision
		)
			throw conflict();
		const record = await this.loops.run(
			caller.workspaceId,
			loop.loopId,
			loop.runId,
		);
		if (!record) throw new ServiceError("Loop run not found.", 404);
		const { run } = record;
		if (run.revision !== loop.runRevision) {
			// The card is behind the run: bring it up to date, and say so.
			await this.project(record);
			throw conflict();
		}
		const step = run.workflow.steps[run.stepIndex];
		// Claiming a step again returns its execution key, as the loop docs
		// say to do after a lost response.
		if (
			input.action === "claim" &&
			run.status === "active" &&
			(step.kind === "action" || step.kind === "task") &&
			sameActor(run.claimedBy, caller.actor)
		)
			return this.board.read(caller, card.id);
		const command: LoopRunCommand = {
			expectedRevision: run.revision,
			action: input.action,
			...(input.evidence === undefined ? {} : { evidence: input.evidence }),
			...(input.costCents === undefined ? {} : { costCents: input.costCents }),
		};
		if (input.action === "complete" && step.kind === "verify")
			throw new ServiceError(
				"This card is waiting on its verifier, who records the result with board_verify.",
				409,
			);
		if (
			(input.action === "pass" || input.action === "fail") &&
			step.kind !== "verify"
		)
			throw new ServiceError("This card is not waiting on verification.", 409);
		await this.command(
			{
				workspaceId: caller.workspaceId,
				actor: { kind: caller.actor.kind, id: caller.actor.id },
			},
			loop.loopId,
			loop.runId,
			command,
		);
		return this.board.read(caller, card.id);
	}
}
