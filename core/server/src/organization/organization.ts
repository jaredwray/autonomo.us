import { createHash, randomUUID } from "node:crypto";
import {
	type ActOnDecision,
	BOARD_DECISION_KEY,
	type BoardCardDecision,
	type BoardMember,
	type DecisionCase,
	type DecisionCasePage,
	type DecisionEvidence,
	type DecisionHistoryEntry,
	type DecisionOutcome,
	type OpenDecisionCase,
	type OrgActorRef,
	type OrgIdentity,
	type OrgPosition,
	type OrgPositionDetail,
} from "@autonomo.us/common";
import { ServiceError } from "../service-error.js";
import {
	boundedText,
	conflict,
	decisionKey,
	forbidden,
	missingPosition,
	OrganizationChart,
	type OrgCaller,
	pageLimit,
} from "./chart.js";
import type { OrganizationDirectory, OrgPrincipal } from "./directory.js";
import {
	type CaseFilter,
	type CaseNotice,
	type CaseTask,
	type OrganizationRepository,
	type OrgGraph,
	type StoredCase,
	sameActor,
} from "./repository.js";

const notFound = () =>
	new ServiceError("Decision case not found in this workspace.", 404);
const iso = (ms: number) => new Date(ms).toISOString();
const RECHECK_MS = 60_000;
/** A note kept in a case's history, for those who may open the case. */
const CASE_NOTE = 2000;
const member = ({ kind, id, name }: OrgIdentity): BoardMember => ({
	kind,
	id,
	name,
});
/** Where a case comes from, when not from the organization tools themselves. */
type CaseOrigin = {
	/** A loop opened it for an executable run. */
	loop?: true;
	/** It was asked from this board card. */
	cardId?: string;
};
type CaseListQuery = {
	view?: "assigned" | "requested" | "triage" | "pending";
	limit?: number;
	after?: string;
};
export class OrganizationService extends OrganizationChart {
	private now: () => number;
	constructor(
		repo: OrganizationRepository,
		directory: OrganizationDirectory,
		private readonly options: {
			now?: () => number;
			/** The case remains the inbox. This optional adapter enqueues a metadata-only wakeup. */
			notify?: (
				workspaceId: string,
				caseId: string,
				notice: CaseNotice,
			) => Promise<void>;
			/** Tells a person that a case waits for their decision. It never fails. */
			tellPerson?: (
				workspaceId: string,
				row: Pick<StoredCase, "id" | "cardId" | "requester">,
				notice: CaseNotice,
			) => void;
			/** Tells the admins that nobody can decide a case. It never fails. */
			tellAdmins?: (
				workspaceId: string,
				row: Pick<StoredCase, "id" | "cardId" | "requester">,
				notice: CaseTask,
			) => void;
			/**
			 * Tells the board that a case asked from one of its cards was
			 * decided. The case has already changed when it runs. A failure
			 * here does not undo the decision: it is tried again on each sweep
			 * until it succeeds, so it must be safe to repeat.
			 */
			cardDecided?: (
				workspaceId: string,
				cardId: string,
				outcome: DecisionOutcome,
			) => Promise<void>;
		} = {},
	) {
		super(repo, directory);
		this.now = options.now ?? Date.now;
	}
	private event(
		row: StoredCase,
		event: DecisionHistoryEntry["event"],
		reason: string,
		by: OrgIdentity | null = null,
		positionId = row.assigneePositionId,
		assignee = row.assignee,
		/** For the case alone: nothing outside the case's history shows it. */
		note = "",
	) {
		const at = iso(this.now());
		row.history.push({
			event,
			reason,
			...(note ? { note } : {}),
			by,
			positionId,
			assignee,
			at,
		});
		row.updatedAt = at;
	}
	private notice(
		row: StoredCase,
		type: CaseNotice["type"],
		recipient: OrgIdentity,
		by: OrgIdentity | null = null,
	) {
		const told =
			recipient.kind === "user"
				? // A person hears only of a decision that someone else asks for.
					!!this.options.tellPerson &&
					type === "decision.assigned" &&
					!sameActor(row.requester, recipient) &&
					!sameActor(by, recipient)
				: !!this.options.notify && recipient.type !== "instructions";
		if (!told) return;
		row.notices.push({
			key: `${row.id}:${row.history.length}:${type}`,
			type,
			recipient: { kind: recipient.kind, id: recipient.id },
			at: row.updatedAt,
			outcomeId: row.outcome?.id ?? null,
		});
	}
	private assign(
		row: StoredCase,
		position: OrgPosition,
		identity: OrgIdentity,
		index: number,
		reason: string,
		by: OrgIdentity | null = null,
	) {
		row.stepIndex = index;
		row.status = "open";
		row.assignee = identity;
		row.assigneePositionId = position.id;
		const now = this.now();
		row.deadline = iso(now + row.route.deadlineMinutes * 60_000);
		row.checkAt = iso(Math.min(Date.parse(row.deadline), now + RECHECK_MS));
		this.event(row, "assigned", reason, by);
		this.notice(row, "decision.assigned", identity, by);
	}
	private async advance(
		row: StoredCase,
		graph: OrgGraph,
		start: number,
		by: OrgIdentity | null = null,
	) {
		for (let i = start; i < row.route.steps.length; i++) {
			const step = row.route.steps[i],
				p = graph.positions.find((x) => x.id === step.position.id);
			const who = await this.eligible(row.workspaceId, p, step.humanOnly);
			if (who && p) {
				this.assign(row, p, who, i, step.reason, by);
				return;
			}
			this.event(
				row,
				"skipped",
				`${step.position.title} is vacant, archived or lacks a currently authorized reviewer.`,
				by,
				step.position.id,
				p?.occupant ?? null,
			);
		}
		row.assignee = null;
		row.assigneePositionId = null;
		row.deadline = null;
		row.checkAt = null;
		row.status = "triage";
		row.stepIndex = row.route.steps.length;
		this.event(
			row,
			"triage",
			"No eligible position remains. A workspace admin can assign a reviewer.",
			by,
		);
		if (this.options.tellAdmins)
			row.notices.push({
				key: `${row.id}:${row.history.length}:decision.unassigned`,
				type: "decision.unassigned",
				at: row.updatedAt,
			});
	}
	private graphFor(row: StoredCase) {
		return this.repo.select(row.workspaceId, {
			ids: [
				...row.route.steps.map((s) => s.position.id),
				...(row.assigneePositionId ? [row.assigneePositionId] : []),
			],
		});
	}
	private async store(
		row: StoredCase,
		previous: number,
		graphRevision: number,
	) {
		row.revision = previous + 1;
		row.changeIds.push(randomUUID());
		return this.repo.saveCase(row, previous, graphRevision);
	}
	/** Revalidate metadata-only push when enqueuing and when sending a retry. */
	async mayNotify(
		workspaceId: string,
		actor: OrgActorRef,
		event: {
			type: CaseNotice["type"];
			caseId: string;
			outcomeId: string | null;
		},
	) {
		if (!(await this.directory.active(workspaceId))) return false;
		const principal = await this.directory.resolve(workspaceId, actor);
		if (!principal?.use) return false;
		const row = await this.repo.getCase(workspaceId, event.caseId);
		if (!row) return false;
		if (event.type === "decision.outcome")
			return (
				sameActor(row.requester, actor) &&
				!!row.outcome &&
				row.outcome.id === event.outcomeId
			);
		if (event.type === "decision.waiting")
			return sameActor(row.requester, actor) && row.status === "triage";
		// It can hold the case again since, by a handoff or a new occupant.
		if (event.type === "decision.reassigned")
			return !(row.status === "open" && sameActor(row.assignee, actor));
		if (
			!principal.decide ||
			row.status !== "open" ||
			!sameActor(row.assignee, actor) ||
			!row.assigneePositionId ||
			!row.deadline ||
			Date.parse(row.deadline) <= this.now()
		)
			return false;
		const graph = await this.repo.select(workspaceId, {
			ids: [row.assigneePositionId],
			active: true,
		});
		return sameActor(graph.positions[0]?.occupant, actor);
	}
	/** Whether a case still waits for an admin to choose who decides. */
	async unassigned(workspaceId: string, caseId: string): Promise<boolean> {
		return (await this.repo.getCase(workspaceId, caseId))?.status === "triage";
	}
	private async deliver(row: StoredCase) {
		const { notify, tellPerson, tellAdmins, cardDecided } = this.options;
		for (const n of row.notices) {
			if (n.type === "card.decided") {
				if (!cardDecided) continue;
				if (row.cardId && row.outcome)
					await cardDecided(row.workspaceId, row.cardId, row.outcome);
			} else if (n.type === "decision.unassigned") {
				if (!tellAdmins) continue;
				tellAdmins(row.workspaceId, row, n);
			} else {
				// An inbox-only process leaves any previously queued push for a capable worker.
				const person = n.recipient.kind === "user";
				if (person ? !tellPerson : !notify) continue;
				if (
					await this.mayNotify(row.workspaceId, n.recipient, {
						...n,
						caseId: row.id,
					})
				) {
					if (person) tellPerson?.(row.workspaceId, row, n);
					else await notify?.(row.workspaceId, row.id, n);
				}
			}
			await this.repo.acknowledge(row, n.key);
		}
	}
	private async wake(row: StoredCase) {
		// If enqueuing fails, or the board cannot be told, what is owed
		// survives in the case for the next sweep.
		await this.deliver(row).catch(() => {});
	}
	private async reconcile(initial: StoredCase): Promise<StoredCase> {
		let row = initial;
		for (let attempt = 0; attempt < 12; attempt++) {
			if (row.status !== "open") return row;
			const g = await this.graphFor(row);
			const p = g.positions.find((x) => x.id === row.assigneePositionId);
			const qualified = await this.eligible(
				row.workspaceId,
				p,
				row.route.steps[row.stepIndex]?.humanOnly,
			);
			const now = this.now(),
				expired = !row.deadline || Date.parse(row.deadline) <= now;
			if (!expired && sameActor(qualified, row.assignee)) {
				const next = iso(
					Math.min(Date.parse(row.deadline as string), now + RECHECK_MS),
				);
				if ((row.checkAt ?? "") <= iso(now))
					await this.repo.checkLater(row, next);
				return row;
			}
			const previous = row.revision;
			const reviewer = row.assignee;
			if (expired) this.event(row, "timeout", "The response deadline passed.");
			else
				this.event(
					row,
					"skipped",
					"The assigned reviewer no longer holds this position or the required workspace permission.",
				);
			if (!expired && qualified && p)
				this.assign(
					row,
					p,
					qualified,
					row.stepIndex,
					"The position has a new eligible occupant.",
				);
			else await this.advance(row, g, row.stepIndex + 1);
			// Who handed a case off, or opened it, knows where it went. Who lost
			// it to the clock, or waits for it, does not.
			if (reviewer && !sameActor(reviewer, row.assignee))
				this.notice(row, "decision.reassigned", reviewer);
			if (row.assignee === null)
				this.notice(row, "decision.waiting", row.requester);
			if (await this.store(row, previous, g.revision)) {
				await this.wake(row);
				return row;
			}
			const current = await this.repo.getCase(row.workspaceId, row.id);
			if (!current) throw notFound();
			row = current;
		}
		throw conflict();
	}
	private visible(row: StoredCase, who: OrgPrincipal) {
		return (
			who.manage ||
			sameActor(row.requester, who.identity) ||
			sameActor(row.assignee, who.identity) ||
			sameActor(row.outcome?.by, who.identity)
		);
	}
	private async present(
		row: StoredCase,
		who: OrgPrincipal,
		acceptedHandoff = false,
	): Promise<DecisionCase> {
		// The authorized reviewer receives a receipt for their successful handoff.
		// Later reads and mutations always recheck the new assignment.
		if (!acceptedHandoff && !this.visible(row, who)) throw notFound();
		const {
			workspaceId,
			stepIndex,
			checkAt,
			notices,
			changeIds,
			loopOwned,
			...result
		} = row;
		const permitted = await Promise.all(
			result.evidence.map((e) =>
				this.directory.evidence(workspaceId, who.identity, e),
			),
		);
		const canAct =
			row.status === "open" &&
			who.decide &&
			sameActor(who.identity, row.assignee);
		return {
			...result,
			evidence: result.evidence.filter((_, i) => permitted[i]),
			canAct,
			canHandoff:
				(row.status === "triage" && who.manage) ||
				(canAct && stepIndex < row.route.steps.length - 1),
		};
	}
	open(c: OrgCaller, input: OpenDecisionCase): Promise<DecisionCase> {
		return this.openCase(c, input);
	}
	/** Only Loops may bind a case to an executable run. */
	openLoopCase(c: OrgCaller, input: OpenDecisionCase): Promise<DecisionCase> {
		return this.openCase(c, input, { loop: true });
	}
	/** A case as its board card shows it, to everyone who reads the card. */
	private cardDecision(
		row: Pick<
			StoredCase,
			| "id"
			| "status"
			| "decisionKey"
			| "question"
			| "requester"
			| "createdAt"
			| "assignee"
			| "deadline"
			| "outcome"
		>,
		canAct: boolean,
		canOpen: boolean,
	): BoardCardDecision {
		const open = row.status === "open";
		return {
			caseId: row.id,
			status: row.status,
			decisionKey: row.decisionKey,
			question: row.question,
			askedBy: member(row.requester),
			askedAt: row.createdAt,
			waitsOn: open && row.assignee ? member(row.assignee) : null,
			deadline: open ? row.deadline : null,
			outcome: row.outcome && {
				status: row.outcome.status,
				reason: row.outcome.reason,
				by: member(row.outcome.by),
				at: row.outcome.at,
			},
			canAct,
			canOpen,
		};
	}
	/**
	 * Opens the case a board card asks for. The board has checked that the
	 * caller may ask on this card. The case is routed like any other, and
	 * everyone who reads the card sees its question and its outcome. Asking
	 * again on the same card revision with the same question returns the case.
	 */
	async askFromCard(
		c: OrgCaller,
		card: { id: string; revision: number },
		input: {
			question: string;
			decisionKey?: string;
			requesterPositionId?: string;
			/** Kept in the case: the card shows the question, never this. */
			note?: string;
		},
	): Promise<BoardCardDecision> {
		const opened = await this.openCase(
			c,
			{
				decisionKey: input.decisionKey ?? BOARD_DECISION_KEY,
				...(input.requesterPositionId
					? { requesterPositionId: input.requesterPositionId }
					: {}),
				sourceWorkId: card.id,
				sourceRevision: `r${card.revision}`,
				question: input.question,
				...(input.note ? { note: input.note } : {}),
			},
			{ cardId: card.id },
		);
		return this.cardDecision(opened, opened.canAct, true);
	}
	/** The decisions asked from a board card, latest first, for whoever reads the card. */
	async cardDecisions(
		c: OrgCaller,
		cardId: string,
		limit: number,
	): Promise<BoardCardDecision[]> {
		const who = await this.directory
			.resolve(c.workspaceId, c.actor)
			.catch(() => null);
		const decisions: BoardCardDecision[] = [];
		for (const row of await this.repo.cardCases(c.workspaceId, cardId, limit)) {
			// A deadline that passed moves the case on before it is shown.
			const live = await this.reconcile(row).catch(() => row);
			decisions.push(
				this.cardDecision(
					live,
					!!who?.decide &&
						live.status === "open" &&
						sameActor(who.identity, live.assignee),
					!!who && this.visible(live, who),
				),
			);
		}
		return decisions;
	}
	/** How many decisions asked from each board card wait for a reviewer. */
	pendingCardDecisions(workspaceId: string, cardId?: string) {
		return this.repo.pendingCardCases(workspaceId, cardId);
	}
	private async openCase(
		c: OrgCaller,
		input: OpenDecisionCase,
		origin: CaseOrigin = {},
	): Promise<DecisionCase> {
		const fromLoop = origin.loop === true;
		const sourceWorkId = boundedText(input.sourceWorkId, "Source work ID", 200),
			sourceRevision = boundedText(
				input.sourceRevision,
				"Source revision",
				120,
			);
		const key = decisionKey(input.decisionKey),
			question = boundedText(input.question, "Question", 3000),
			note = boundedText(input.note ?? "", "Case note", CASE_NOTE, true);
		const reserved = sourceWorkId.startsWith("loop-run:");
		if (fromLoop && !reserved)
			throw new ServiceError(
				"This work ID is reserved for loop workflow runs.",
			);
		const id = createHash("sha256")
			.update(
				JSON.stringify([c.workspaceId, sourceWorkId, sourceRevision, key]),
			)
			.digest("hex");
		if (
			!Array.isArray(input.evidence ?? []) ||
			(input.evidence?.length ?? 0) > 12
		)
			throw new ServiceError("Attach at most 12 evidence references.");
		const evidence: DecisionEvidence[] = (input.evidence ?? []).map((e) => ({
			label: boundedText(e?.label, "Evidence label", 160),
			ref: boundedText(e?.ref, "Evidence reference", 400),
		}));
		for (let attempt = 0; attempt < 12; attempt++) {
			const who = await this.principal(c);
			const existing = await this.repo.getCase(c.workspaceId, id);
			// Older organization callers may already have used this prefix. Allow
			// them to replay their original case, never to create or advance a loop case.
			if (
				reserved &&
				(existing ? (existing.loopOwned === true) !== fromLoop : !fromLoop)
			)
				throw new ServiceError(
					"This work ID is reserved for loop workflow runs.",
				);
			if (existing) {
				if (
					!sameActor(c.actor, existing.requester) ||
					existing.question !== question ||
					(existing.history[0]?.note ?? "") !== note ||
					JSON.stringify(existing.evidence) !== JSON.stringify(evidence) ||
					existing.cardId !== origin.cardId ||
					(input.requesterPositionId &&
						existing.route.requesterPosition?.id !== input.requesterPositionId)
				)
					throw new ServiceError(
						"This work revision already has a case for this decision with another request.",
						409,
					);
				return this.present(await this.reconcile(existing), who);
			}
			for (const e of evidence)
				if (!(await this.directory.evidence(c.workspaceId, c.actor, e)))
					throw new ServiceError(
						"One or more evidence references are invalid or inaccessible.",
						403,
					);
			const { route, graphRevision } = await this.routing(c, who, input);
			const at = iso(this.now());
			const row: StoredCase = {
				...(fromLoop ? { loopOwned: true as const } : {}),
				...(origin.cardId ? { cardId: origin.cardId } : {}),
				id,
				workspaceId: c.workspaceId,
				revision: 0,
				status: "open",
				decisionKey: key,
				sourceWorkId,
				sourceRevision,
				question,
				requester: who.identity,
				evidence,
				route,
				assignee: null,
				assigneePositionId: null,
				deadline: null,
				createdAt: at,
				updatedAt: at,
				history: [],
				outcome: null,
				notices: [],
				changeIds: [],
				checkAt: null,
				stepIndex: -1,
			};
			this.event(
				row,
				"opened",
				"The requester is blocked on this work revision.",
				who.identity,
				route.requesterPosition?.id ?? null,
				null,
				note,
			);
			const graph = await this.graphFor(row);
			if (graph.revision !== graphRevision) continue;
			await this.advance(row, graph, 0);
			if (await this.store(row, 0, graph.revision)) {
				await this.wake(row);
				return this.present(row, who);
			}
		}
		throw conflict();
	}
	private async accessible(c: OrgCaller, who: OrgPrincipal, id: string) {
		const row = await this.repo.getCase(c.workspaceId, id);
		if (!row) throw notFound();
		if (!this.visible(row, who)) {
			// A new occupant may be the first person to open a reassigned case.
			if (row.status !== "open" || !row.assigneePositionId) throw notFound();
			const g = await this.repo.select(c.workspaceId, {
				ids: [row.assigneePositionId],
				active: true,
			});
			if (!who.decide || !sameActor(g.positions[0]?.occupant, c.actor))
				throw notFound();
		}
		return this.reconcile(row);
	}
	async read(c: OrgCaller, id: string) {
		const who = await this.principal(c);
		return this.present(await this.accessible(c, who, id), who);
	}
	async act(
		c: OrgCaller,
		id: string,
		input: ActOnDecision,
	): Promise<DecisionCase> {
		const who = await this.principal(c);
		if (!Number.isInteger(input.expectedRevision) || input.expectedRevision < 1)
			throw new ServiceError("Include the case revision you reviewed.");
		if (!["approve", "request_changes", "handoff"].includes(input.action))
			throw new ServiceError("Choose a supported decision action.");
		const reason = boundedText(
			input.reason ?? "",
			"Reason",
			2000,
			input.action !== "request_changes",
		);
		const note = boundedText(input.note ?? "", "Case note", CASE_NOTE, true);
		const row = await this.accessible(c, who, id);
		if (!this.visible(row, who)) throw notFound();
		if (row.revision !== input.expectedRevision) throw conflict();
		const triage =
			row.status === "triage" && who.manage && input.action === "handoff";
		const g = await this.graphFor(row);
		if (!triage) {
			if (row.status !== "open") throw conflict();
			const pos = g.positions.find((p) => p.id === row.assigneePositionId);
			if (
				!who.decide ||
				!sameActor(row.assignee, c.actor) ||
				!sameActor(
					await this.eligible(
						c.workspaceId,
						pos,
						row.route.steps[row.stepIndex]?.humanOnly,
					),
					c.actor,
				)
			)
				throw forbidden();
			if (!row.deadline || Date.parse(row.deadline) <= this.now()) {
				await this.reconcile(row);
				throw conflict();
			}
		}
		if (input.action === "handoff") {
			const index = input.targetPositionId
				? row.route.steps.findIndex(
						(s) => s.position.id === input.targetPositionId,
					)
				: row.stepIndex + 1;
			if (triage && !input.targetPositionId)
				throw new ServiceError(
					"Choose a position to receive this triage case.",
				);
			if (
				!triage &&
				(index <= row.stepIndex || index >= row.route.steps.length)
			)
				throw new ServiceError(
					"Choose a later position in the recorded route.",
					403,
				);
			const targetId =
				input.targetPositionId ?? row.route.steps[index]?.position.id;
			const target = await this.repo.select(c.workspaceId, { ids: [targetId] });
			if (g.revision !== target.revision) throw conflict();
			const position = target.positions[0],
				person = await this.eligible(
					c.workspaceId,
					position,
					!triage && row.route.steps[index]?.humanOnly,
				);
			if (!position || !person)
				throw new ServiceError("This position has no eligible reviewer.", 409);
			this.event(
				row,
				"handoff",
				reason || "The reviewer handed off the decision.",
				who.identity,
				undefined,
				undefined,
				note,
			);
			this.assign(
				row,
				position,
				person,
				triage ? row.route.steps.length : index,
				triage
					? "Assigned by a workspace admin from human triage."
					: "An authorized handoff along the recorded route.",
				who.identity,
			);
		} else {
			const status =
				input.action === "approve" ? "approved" : "changes_requested";
			this.event(
				row,
				status,
				reason || "Approved the requested change for this work revision.",
				who.identity,
				undefined,
				undefined,
				note,
			);
			row.status = status;
			row.deadline = null;
			row.checkAt = null;
			row.outcome = {
				id: randomUUID(),
				caseId: id,
				sourceWorkId: row.sourceWorkId,
				sourceRevision: row.sourceRevision,
				decisionKey: row.decisionKey,
				status,
				reason,
				by: who.identity,
				at: row.updatedAt,
			};
			this.notice(row, "decision.outcome", row.requester);
			// The card the case was asked from says how it was decided. This is
			// stored with the outcome, so the card is told even if telling it
			// fails the first time.
			if (row.cardId && this.options.cardDecided)
				row.notices.push({
					key: `${row.id}:card.decided`,
					type: "card.decided",
					at: row.updatedAt,
				});
		}
		if (!(await this.store(row, input.expectedRevision, g.revision)))
			throw conflict();
		await this.wake(row);
		return this.present(row, who, input.action === "handoff");
	}
	private async page(
		c: OrgCaller,
		who: OrgPrincipal,
		q: CaseFilter,
	): Promise<DecisionCasePage> {
		const candidates = await this.repo.listCases(c.workspaceId, {
			...q,
			limit: q.limit + 1,
		});
		const cases: DecisionCase[] = [];
		for (const row of candidates.slice(0, q.limit)) {
			const current = await this.reconcile(row);
			if (!this.visible(current, who)) continue;
			if (
				q.view === "pending" &&
				current.status !== "open" &&
				current.status !== "triage"
			)
				continue;
			if (
				q.view === "assigned" &&
				(current.status !== "open" || !sameActor(current.assignee, c.actor))
			)
				continue;
			cases.push(await this.present(current, who));
		}
		return {
			cases,
			next: candidates.length > q.limit ? candidates[q.limit - 1].id : null,
		};
	}
	async list(c: OrgCaller, q: CaseListQuery = {}): Promise<DecisionCasePage> {
		const who = await this.principal(c),
			view = q.view ?? "assigned";
		if (!["assigned", "requested", "triage", "pending"].includes(view))
			throw new ServiceError("Choose pending, assigned, requested or triage.");
		if (view === "triage" && !who.manage) throw forbidden();
		const own =
			view === "assigned" || (view === "pending" && !who.manage)
				? (await this.repo.occupied(c.workspaceId, c.actor)).positionIds
				: [];
		return this.page(c, who, {
			view,
			actor: c.actor,
			admin: who.manage,
			assignedPositions: own,
			limit: pageLimit(q.limit),
			after: q.after,
		});
	}
	/** Count the same live, visible pending cases as the paged queue. */
	async pendingCount(c: OrgCaller): Promise<number> {
		const principal = await this.principal(c);
		if (principal.manage) return this.repo.countPendingCases(c.workspaceId);
		const assignedPositions = (await this.repo.occupied(c.workspaceId, c.actor))
			.positionIds;
		let after: string | undefined;
		// Requester visibility survives routing changes. Only assigned cases need a fresh authority check.
		let count = await this.repo.countPendingCases(c.workspaceId, c.actor);
		for (;;) {
			const rows = await this.repo.listCases(c.workspaceId, {
				view: "assigned",
				actor: c.actor,
				admin: principal.manage,
				assignedPositions,
				limit: 100,
				after,
			});
			for (const row of rows) {
				if (sameActor(row.requester, c.actor)) continue;
				const live = await this.reconcile(row);
				if (
					(live.status === "open" || live.status === "triage") &&
					this.visible(live, principal)
				)
					count++;
			}
			if (rows.length < 100) return count;
			after = rows[rows.length - 1].id;
		}
	}
	async detail(c: OrgCaller, id: string): Promise<OrgPositionDetail> {
		const who = await this.principal(c),
			g = await this.repo.select(c.workspaceId, { ids: [id] });
		const position = g.positions[0];
		if (!position) throw missingPosition();
		const settings = await this.repo.select(c.workspaceId, {
			ids: [position.managerId, g.humanFallbackPositionId].filter(
				(v): v is string => !!v,
			),
		});
		const cases = await this.page(c, who, {
			actor: c.actor,
			admin: who.manage,
			positionId: id,
			limit: 10,
		});
		return {
			position,
			manager:
				settings.positions.find((p) => p.id === position.managerId) ?? null,
			fallback:
				settings.positions.find((p) => p.id === g.humanFallbackPositionId) ??
				null,
			cases: cases.cases,
		};
	}
	async sweep(limit = 50) {
		await this.repo.recover();
		for (const row of await this.repo.due(iso(this.now()), limit)) {
			if (await this.directory.active(row.workspaceId))
				await this.reconcile(row);
			else await this.repo.checkLater(row, iso(this.now() + RECHECK_MS));
		}
		if (this.options.notify || this.options.cardDecided)
			for (const row of await this.repo.undelivered(limit))
				await this.wake(row);
	}
}
