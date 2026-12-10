import {
	type AgentWakeEvent,
	type AnswerBoardCardRequest,
	type AskBoardCardDecisionRequest,
	BOARD_COLUMNS,
	BOARD_LIMITS,
	type Board,
	type BoardActivity,
	type BoardActor,
	type BoardAssigneeRef,
	type BoardAssignees,
	type BoardCard,
	type BoardCardDecision,
	type BoardCardDecisions,
	type BoardCardLoop,
	type BoardCardLoopRuns,
	type BoardCardSummary,
	type BoardClaim,
	type BoardColumn,
	type BoardMember,
	boardCardId,
	boardCardNumber,
	boardClaimHeld,
	boardPreview,
	type CreateBoardCardRequest,
	type MoveBoardCardRequest,
	type UpdateBoardCardRequest,
	type VerifyBoardCardRequest,
} from "@autonomo.us/common";
import type { AgentNotice } from "../agent-webhooks/webhooks.js";
import { ServiceError } from "../service-error.js";
import type { BoardDirectory } from "./directory.js";
import type {
	BoardRepository,
	StoredCard,
	StoredSummary,
} from "./repository.js";

/** Who is acting on the board: a signed-in member, or an agent over MCP. */
export type BoardCaller = {
	workspaceId: string;
	actor: BoardMember;
	/** A person who administers the workspace: may delete anyone's card. */
	admin?: boolean;
};
export type CardWakeEvent = Extract<
	AgentWakeEvent,
	{
		type: "card.assigned" | "card.answered" | "card.decided" | "card.returned";
	}
>;
/** What the board needs of its threads: counts to show, and cleanup. */
export type BoardThreadHooks = {
	counts(
		caller: BoardCaller & { readsAll: boolean },
	): Promise<{ open: number; unread: number; perCard: Map<string, number> }>;
	deleteByCard(workspaceId: string, cardId: string): Promise<void>;
};
/**
 * What the board needs of the organization: the decisions asked from a card.
 * A decision is an organization case, which the organization routes, keeps,
 * and has decided.
 */
export type BoardDecisionHooks = {
	/** Opens the case. The same question on the same card revision returns it. */
	ask(
		caller: BoardCaller,
		card: { id: string; revision: number },
		input: {
			question: string;
			decisionKey?: string;
			requesterPositionId?: string;
		},
	): Promise<BoardCardDecision>;
	/** A card's decisions, latest first, as the caller may see them. */
	list(
		caller: BoardCaller,
		cardId: string,
		limit: number,
	): Promise<BoardCardDecision[]>;
	/** How many decisions wait for a reviewer, by card id; `cardId` for one card. */
	pending(workspaceId: string, cardId?: string): Promise<Map<string, number>>;
};
/** How a decision asked on a card was made, as the organization reports it. */
export type CardDecisionOutcome = {
	caseId: string;
	status: "approved" | "changes_requested";
	reason: string;
	by: BoardMember;
};
/** What a loop run looks like on its card, as `LoopCards` works it out. */
export type LoopCardState = {
	loop: BoardCardLoop;
	title: string;
	brief: string;
	column: BoardColumn;
	/** `undefined` keeps the card's assignee, as for a run that has ended. */
	assignee: BoardMember | null | undefined;
	claim: BoardClaim | null;
	/** Who moved the run: the actor of its latest event, or the gateway. */
	actor: BoardActor;
	/** The gateway, acting for the loop. */
	createdBy: BoardActor;
};
/** A loop step performed from its card. */
export type LoopStepCommand = {
	action: "claim" | "complete" | "pass" | "fail";
	/** The card's revision as the caller read it, when it named one. */
	expectedRevision?: number;
	evidence?: string;
	costCents?: number;
};
/** Performs the step a loop card shows, through the loop's own rules. */
export type BoardLoopSteps = {
	act(
		caller: BoardCaller,
		card: BoardCard,
		input: LoopStepCommand,
	): Promise<BoardCard>;
};
export type BoardServiceOptions = {
	/** Wakes an agent about a card. The card has already changed when it runs. */
	notify?(
		workspaceId: string,
		agentId: string,
		notice: AgentNotice,
	): Promise<void>;
	now?: () => number;
};

/** A change one caller makes without naming a revision is tried this often. */
const ATTEMPTS = 4;
const iso = (ms: number) => new Date(ms).toISOString();
const conflict = () =>
	new ServiceError("This card changed. Read it again and retry.", 409);
const notFound = () =>
	new ServiceError("No such card on this workspace's board.", 404);
const LOOP_MOVE =
	"This card follows a loop run. Claim it, then move it to in_review with evidence. Ask in a thread on the card when you are stuck.";
const loopOwned = () =>
	new ServiceError(
		"This card follows a loop run: the loop's workflow decides its column and assignee. Perform its step from the card.",
		409,
	);
type Ref = { kind: string; id: string } | null | undefined;
const same = (a: Ref, b: Ref) => a?.kind === b?.kind && a?.id === b?.id;
const isColumn = (value: unknown): value is BoardColumn =>
	typeof value === "string" && Object.hasOwn(BOARD_COLUMNS, value);

/** Text a caller wrote, trimmed and within its limit; "" when left out. */
function words(value: unknown, max: number, label: string): string {
	if (value === undefined || value === null) return "";
	if (typeof value !== "string")
		throw new ServiceError(`${label} must be text.`);
	const text = value.trim();
	if (text.length > max)
		throw new ServiceError(`${label} is at most ${max} characters.`);
	return text;
}
function required(value: unknown, max: number, label: string, why: string) {
	const text = words(value, max, label);
	if (!text) throw new ServiceError(why);
	return text;
}
const title = (value: unknown) =>
	required(
		typeof value === "string" ? value.replace(/\s+/g, " ") : value,
		BOARD_LIMITS.titleLength,
		"A title",
		"Give the card a title.",
	);

/**
 * A loop card's execution key is for the actor that holds its step's claim:
 * it is the provider's idempotency key for paid work.
 */
function keyFor<T extends BoardCardSummary>(card: T, viewer?: Ref): T {
	if (!card.loop?.executionKey) return card;
	if (viewer && card.claim && same(card.claim.by, viewer)) return card;
	const { executionKey: _key, ...loop } = card.loop;
	return { ...card, loop };
}
function summaryOf(
	{ workspaceId: _workspaceId, ...card }: StoredSummary,
	viewer?: Ref,
): BoardCardSummary {
	return keyFor(card, viewer);
}
function cardOf(
	{ workspaceId: _workspaceId, ...card }: StoredCard,
	viewer?: Ref,
): BoardCard {
	return keyFor(card, viewer);
}

/** What a change did besides changing the card: the agents to wake. */
type Wake = { agentId: string; type: CardWakeEvent["type"] };

export class BoardService {
	private readonly now: () => number;
	private threads?: BoardThreadHooks;
	private loopSteps?: BoardLoopSteps;
	private decisionHooks?: BoardDecisionHooks;
	constructor(
		private readonly repository: BoardRepository,
		private readonly directory: BoardDirectory,
		private readonly options: BoardServiceOptions = {},
	) {
		this.now = options.now ?? Date.now;
	}

	/** The threads, which read cards through this service, so they come after it. */
	useThreads(threads: BoardThreadHooks) {
		this.threads = threads;
	}

	/** Loop steps, which read cards through this service, so they come after it. */
	useLoopSteps(loopSteps: BoardLoopSteps) {
		this.loopSteps = loopSteps;
	}

	/** Decisions, which the organization keeps, so they come after it. */
	useDecisions(decisions: BoardDecisionHooks) {
		this.decisionHooks = decisions;
	}

	private asked(): BoardDecisionHooks {
		if (!this.decisionHooks)
			throw new ServiceError("Decisions are not available here.", 409);
		return this.decisionHooks;
	}

	/**
	 * Adds what is counted when one card is read: the decisions that wait on
	 * it, and the loop runs in progress about it. A count that cannot be read
	 * is left out: the card itself is right either way.
	 */
	private async counted<T extends BoardCardSummary>(
		workspaceId: string,
		card: T,
	): Promise<T> {
		const [pending, runs] = await Promise.all([
			this.decisionHooks
				?.pending(workspaceId, card.id)
				.then((counts) => counts.get(card.id) ?? 0)
				.catch(() => 0) ?? 0,
			this.repository
				.aboutWork(workspaceId, card.id, BOARD_LIMITS.loopRunsListed)
				.then(
					(cards) =>
						cards.filter((run) => run.loop?.status === "active").length,
				)
				.catch(() => 0),
		]);
		return {
			...card,
			...(pending ? { pendingDecisions: pending } : {}),
			...(runs ? { loopRuns: runs } : {}),
		};
	}

	private steps(): BoardLoopSteps {
		if (!this.loopSteps)
			throw new ServiceError("Loop steps are not available here.", 409);
		return this.loopSteps;
	}

	/** Refuses one more card outside Done on a board that is full. */
	private async room(workspaceId: string) {
		if (
			(await this.repository.countOpen(workspaceId)) >= BOARD_LIMITS.openCards
		)
			throw new ServiceError(
				`A board holds ${BOARD_LIMITS.openCards} cards outside Done. Finish or delete some first.`,
				409,
			);
	}

	private lease() {
		return iso(this.now() + BOARD_LIMITS.claimMinutes * 60_000);
	}

	private async load(workspaceId: string, id: string): Promise<StoredCard> {
		const number = typeof id === "string" ? boardCardNumber(id) : null;
		const card =
			number === null ? null : await this.repository.get(workspaceId, number);
		if (!card) throw notFound();
		return card;
	}

	/** Someone a card can be given to, or the reason it cannot. */
	private async assignable(
		workspaceId: string,
		ref: BoardAssigneeRef,
	): Promise<BoardMember> {
		if (
			!ref ||
			(ref.kind !== "user" && ref.kind !== "agent") ||
			typeof ref.id !== "string"
		)
			throw new ServiceError("Name a person or an agent to give the card to.");
		const found = await this.directory.find(workspaceId, ref);
		if (!found)
			throw new ServiceError(
				ref.kind === "agent"
					? "That agent is not an active agent of this workspace that uses MCP."
					: "That person is not a member of this workspace.",
			);
		if (!found.canAct)
			throw new ServiceError(
				`${found.name} lacks the grants to work a card: MCP: Read, MCP: Call, and Board: Work cards.`,
			);
		return { kind: found.kind, id: found.id, name: found.name };
	}

	private log(
		card: StoredCard,
		by: BoardActor,
		entry: Omit<BoardActivity, "at" | "by">,
	) {
		card.activity.push({ at: iso(this.now()), by, ...entry });
		const extra = card.activity.length - BOARD_LIMITS.activity;
		if (extra > 0) {
			card.activity.splice(0, extra);
			card.activityOmitted += extra;
		}
	}

	private enter(card: StoredCard, column: BoardColumn) {
		if (card.column === column) return;
		card.column = column;
		card.movedAt = iso(this.now());
	}

	/**
	 * Reads the card, applies `apply`, and saves it if nobody changed it
	 * meanwhile. `expected` is the revision the caller looked at: a card that
	 * moved on since is a conflict. Without one the change is tried again on
	 * the newer card. `apply` returns null when there is nothing to save.
	 */
	private async change(
		workspaceId: string,
		id: string,
		expected: number | null,
		apply: (card: StoredCard) => Wake[] | null | Promise<Wake[] | null>,
		viewer?: Ref,
	): Promise<BoardCard> {
		for (let attempt = 0; attempt < ATTEMPTS; attempt++) {
			const card = await this.load(workspaceId, id);
			if (expected !== null && card.revision !== expected) throw conflict();
			const before = card.revision;
			const wakes = await apply(card);
			if (!wakes) return this.counted(workspaceId, cardOf(card, viewer));
			card.revision = before + 1;
			card.updatedAt = iso(this.now());
			card.preview = boardPreview(card.brief);
			if (await this.repository.save(card, before)) {
				await this.wake(card, wakes);
				return this.counted(workspaceId, cardOf(card, viewer));
			}
			if (expected !== null) break;
		}
		throw conflict();
	}

	private async wake(card: StoredCard, wakes: Wake[]) {
		const notify = this.options.notify;
		const by = card.activity.at(-1)?.by;
		if (!notify || !by) return;
		await Promise.all(
			wakes.map(({ agentId, type }) =>
				notify(card.workspaceId, agentId, {
					// One notice per change to a card, however often it is reported.
					key: `card:${type}:${card.workspaceId}:${card.number}:${card.revision}`,
					event: {
						type,
						at: card.updatedAt,
						cardId: card.id,
						title: card.title,
						column: card.column,
						revision: card.revision,
						by,
					},
					// The card has changed whether or not the agent hears of it; it
					// finds the card with board_assignments either way.
				}).catch(() => {}),
			),
		);
	}

	/** The whole board, for a person or an agent that reads all of it. */
	async board(caller: BoardCaller): Promise<Board> {
		const { workspaceId } = caller;
		const [open, done, doneCount, threads, pending] = await Promise.all([
			this.repository.open(workspaceId),
			this.repository.done(workspaceId, BOARD_LIMITS.doneShown),
			this.repository.countDone(workspaceId),
			this.threads?.counts({ ...caller, readsAll: true }),
			this.decisionHooks?.pending(workspaceId),
		]);
		// A run in progress has its card outside Done, so these are all of them.
		const runs = new Map<string, number>();
		for (const card of open)
			if (card.loop?.status === "active")
				runs.set(card.loop.workId, (runs.get(card.loop.workId) ?? 0) + 1);
		return {
			cards: [...open, ...done].map((card) => {
				const threadCount = threads?.perCard.get(card.id);
				const pendingCount = pending?.get(card.id);
				const runCount = runs.get(card.id);
				return {
					...summaryOf(card, caller.actor),
					...(threadCount ? { openThreads: threadCount } : {}),
					...(pendingCount ? { pendingDecisions: pendingCount } : {}),
					...(runCount ? { loopRuns: runCount } : {}),
				};
			}),
			doneOmitted: Math.max(0, doneCount - done.length),
			persistence: this.repository.persistence,
			...(threads
				? { threads: { open: threads.open, unread: threads.unread } }
				: {}),
		};
	}

	/** The cards outside Done that are assigned to the caller. */
	async assignments({ workspaceId, actor }: BoardCaller) {
		const [cards, pending] = await Promise.all([
			this.repository.assigned(workspaceId, actor),
			this.decisionHooks?.pending(workspaceId),
		]);
		return {
			cards: cards.map((card) => {
				const waiting = pending?.get(card.id);
				return {
					...summaryOf(card, actor),
					...(waiting ? { pendingDecisions: waiting } : {}),
				};
			}),
		};
	}

	async assignees({ workspaceId }: BoardCaller): Promise<BoardAssignees> {
		return { assignees: await this.directory.list(workspaceId) };
	}

	/** `own`: only a card assigned to the caller, as if no other existed. */
	async read(
		{ workspaceId, actor }: BoardCaller,
		id: string,
		own = false,
	): Promise<BoardCard> {
		const card = await this.load(workspaceId, id);
		if (own && !same(card.assignee, actor)) throw notFound();
		return this.counted(workspaceId, cardOf(card, actor));
	}

	/** `own`: only for a card assigned to the caller. */
	async decisions(
		{ workspaceId, actor }: BoardCaller,
		id: string,
		own = false,
	): Promise<BoardCardDecisions> {
		const card = await this.load(workspaceId, id);
		if (own && !same(card.assignee, actor)) throw notFound();
		const decisions = await this.asked().list(
			{ workspaceId, actor },
			card.id,
			BOARD_LIMITS.decisionsListed,
		);
		await this.catchUp(card, decisions);
		return { decisions };
	}

	/**
	 * A decision is told to its card after its case is stored, so a failure
	 * between the two leaves the card without the outcome: its agent asleep,
	 * its hold paused. The card catches up when its decisions are next read,
	 * by a person opening it or an agent reading it.
	 */
	private async catchUp(card: StoredCard, decisions: BoardCardDecision[]) {
		const logged = (type: BoardActivity["type"], caseId: string) =>
			card.activity.some(
				(entry) => entry.type === type && entry.caseId === caseId,
			);
		for (const { caseId, outcome } of decisions) {
			if (!outcome || logged("decided", caseId)) continue;
			// Activity drops its oldest entries: an outcome is missing only if
			// none were dropped, or the asking it would follow is still kept.
			if (card.activityOmitted > 0 && !logged("decision", caseId)) continue;
			await this.decided(card.workspaceId, card.id, {
				caseId,
				status: outcome.status,
				reason: outcome.reason,
				by: outcome.by,
			}).catch(() => {});
		}
	}

	/**
	 * The cards of the loop runs about a card: those whose work id is the
	 * card's id. `own`: only for a card assigned to the caller.
	 */
	async loopRuns(
		{ workspaceId, actor }: BoardCaller,
		id: string,
		own = false,
	): Promise<BoardCardLoopRuns> {
		const card = await this.load(workspaceId, id);
		if (own && !same(card.assignee, actor)) throw notFound();
		const runs = await this.repository.aboutWork(
			workspaceId,
			card.id,
			BOARD_LIMITS.loopRunsListed,
		);
		return { runs: runs.map((run) => summaryOf(run, actor)) };
	}

	/**
	 * Asks for a decision on a card. The organization routes it to whoever
	 * decides for the caller, and the card says it was asked. The card stays
	 * in its column: the decisions that wait on it are counted when it is
	 * read. `own`: only on a card assigned to the caller.
	 */
	async askDecision(
		{ workspaceId, actor }: BoardCaller,
		id: string,
		input: AskBoardCardDecisionRequest,
		own = false,
	): Promise<BoardCard> {
		const hooks = this.asked();
		const question = required(
			input?.question,
			BOARD_LIMITS.decisionQuestionLength,
			"A question",
			"Say what needs deciding.",
		);
		const card = await this.load(workspaceId, id);
		if (own && !same(card.assignee, actor)) throw notFound();
		if (card.revision !== input.expectedRevision) throw conflict();
		const waiting =
			(await hooks.pending(workspaceId, card.id)).get(card.id) ?? 0;
		if (waiting >= BOARD_LIMITS.pendingDecisions)
			throw new ServiceError(
				`A card has at most ${BOARD_LIMITS.pendingDecisions} decisions waiting. Ask again once one is made.`,
				409,
			);
		// The case is opened on this revision of the card, so asking again
		// after a lost response returns it and opens no second one.
		const decision = await hooks.ask(
			{ workspaceId, actor },
			{ id: card.id, revision: card.revision },
			{
				question,
				...(input.decisionKey === undefined
					? {}
					: { decisionKey: input.decisionKey }),
				...(input.requesterPositionId
					? { requesterPositionId: input.requesterPositionId }
					: {}),
			},
		);
		return this.change(
			workspaceId,
			card.id,
			null,
			(current) => {
				if (
					current.activity.some(
						(entry) =>
							entry.type === "decision" && entry.caseId === decision.caseId,
					)
				)
					return null;
				this.log(current, actor, {
					type: "decision",
					text: question,
					caseId: decision.caseId,
				});
				// The agent keeps the card for the time the decision takes.
				if (
					!current.loop &&
					current.column === "working" &&
					current.claim &&
					same(current.claim.by, actor)
				)
					current.claim.expiresAt = null;
				return [];
			},
			actor,
		);
	}

	/**
	 * A decision asked on a card was made. The card's activity says how, the
	 * agent that waited on it holds the card for a full lease again, and the
	 * card's agent is told. A card deleted meanwhile is left alone.
	 */
	async decided(
		workspaceId: string,
		cardId: string,
		outcome: CardDecisionOutcome,
	): Promise<void> {
		try {
			await this.change(workspaceId, cardId, null, async (card) => {
				if (
					card.activity.some(
						(entry) =>
							entry.type === "decided" && entry.caseId === outcome.caseId,
					)
				)
					return null;
				this.log(card, outcome.by, {
					type: "decided",
					outcome: outcome.status,
					caseId: outcome.caseId,
					...(outcome.reason ? { text: outcome.reason } : {}),
				});
				if (
					!card.loop &&
					card.column === "working" &&
					card.claim?.expiresAt === null
				) {
					const waiting =
						(await this.decisionHooks?.pending(workspaceId, card.id))?.get(
							card.id,
						) ?? 0;
					if (!waiting) card.claim.expiresAt = this.lease();
				}
				const assignee = card.assignee;
				return assignee?.kind === "agent" &&
					card.column !== "done" &&
					!same(assignee, outcome.by)
					? [{ agentId: assignee.id, type: "card.decided" }]
					: [];
			});
		} catch (error) {
			if (!(error instanceof ServiceError && error.statusCode === 404))
				throw error;
		}
	}

	async create(
		{ workspaceId, actor }: BoardCaller,
		input: CreateBoardCardRequest,
	): Promise<BoardCard> {
		const cardTitle = title(input?.title);
		const brief = words(input.brief, BOARD_LIMITS.briefLength, "A brief");
		const assignee = input.assignee
			? await this.assignable(workspaceId, input.assignee)
			: null;
		await this.room(workspaceId);
		const number = await this.repository.nextNumber(workspaceId);
		const at = iso(this.now());
		const card: StoredCard = {
			workspaceId,
			id: boardCardId(number),
			number,
			title: cardTitle,
			brief,
			preview: boardPreview(brief),
			column: "todo",
			assignee,
			claim: null,
			question: null,
			createdBy: actor,
			createdAt: at,
			updatedAt: at,
			movedAt: at,
			revision: 1,
			activity: [],
			activityOmitted: 0,
		};
		this.log(card, actor, { type: "created" });
		if (assignee) this.log(card, actor, { type: "assigned", assignee });
		if (!(await this.repository.insert(card)))
			throw new Error(`Card ${card.id} was numbered twice.`);
		if (assignee?.kind === "agent" && !same(assignee, actor))
			await this.wake(card, [{ agentId: assignee.id, type: "card.assigned" }]);
		return cardOf(card);
	}

	/** A person changes a card's title, brief, or who it is assigned to. */
	async update(
		{ workspaceId, actor }: BoardCaller,
		id: string,
		input: UpdateBoardCardRequest,
	): Promise<BoardCard> {
		const next = {
			title: input.title === undefined ? undefined : title(input.title),
			brief:
				input.brief === undefined
					? undefined
					: words(input.brief, BOARD_LIMITS.briefLength, "A brief"),
			assignee:
				input.assignee === undefined
					? undefined
					: input.assignee === null
						? null
						: await this.assignable(workspaceId, input.assignee),
		};
		return this.change(workspaceId, id, input.expectedRevision, (card) => {
			if (card.loop) throw loopOwned();
			const wakes: Wake[] = [];
			const edited: string[] = [];
			if (next.title !== undefined && next.title !== card.title) {
				card.title = next.title;
				edited.push("title");
			}
			if (next.brief !== undefined && next.brief !== card.brief) {
				card.brief = next.brief;
				edited.push("brief");
			}
			if (edited.length)
				this.log(card, actor, { type: "edited", text: edited.join(", ") });
			let reassigned = false;
			if (next.assignee !== undefined && !same(next.assignee, card.assignee)) {
				reassigned = true;
				const from = card.column;
				card.assignee = next.assignee;
				// Whoever held the card no longer does, and nobody has started on
				// it again: its claim and its open question go with them.
				card.claim = null;
				card.question = null;
				if (next.assignee)
					this.log(card, actor, { type: "assigned", assignee: next.assignee });
				else this.log(card, actor, { type: "unassigned" });
				if (from === "working" || from === "needs_you") {
					this.enter(card, "todo");
					this.log(card, actor, { type: "moved", from, to: "todo" });
				}
				if (
					next.assignee?.kind === "agent" &&
					card.column !== "done" &&
					!same(next.assignee, actor)
				)
					wakes.push({ agentId: next.assignee.id, type: "card.assigned" });
			}
			return edited.length || reassigned ? wakes : null;
		});
	}

	async move(
		{ workspaceId, actor }: BoardCaller,
		id: string,
		input: MoveBoardCardRequest,
	): Promise<BoardCard> {
		if (!isColumn(input?.column))
			throw new ServiceError(
				`A column is one of ${Object.keys(BOARD_COLUMNS).join(", ")}.`,
			);
		const to = input.column;
		const note = words(input.note, BOARD_LIMITS.noteLength, "A note");
		const question = words(
			input.question,
			BOARD_LIMITS.noteLength,
			"A question",
		);
		const agent = actor.kind === "agent";
		if (question && !(agent && to === "needs_you"))
			throw new ServiceError(
				"A question goes with an agent's move to Needs you.",
			);
		const loopCard = await this.load(workspaceId, id);
		if (loopCard.loop) {
			if (!agent) throw loopOwned();
			if (to !== "in_review") throw new ServiceError(LOOP_MOVE, 409);
			const done = await this.steps().act(
				{ workspaceId, actor },
				cardOf(loopCard, actor),
				{
					action: "complete",
					expectedRevision: input.expectedRevision,
					evidence: input.evidence,
					costCents: input.costCents,
				},
			);
			return note ? this.note({ workspaceId, actor }, done.id, note) : done;
		}
		return this.change(
			workspaceId,
			id,
			input.expectedRevision,
			async (card) => {
				const from = card.column;
				if (agent) return this.agentMove(card, actor, to, note, question);
				if (from === to)
					throw new ServiceError(
						`This card is already in ${BOARD_COLUMNS[to]}.`,
						409,
					);
				// A card that leaves Done counts against the board's limit again.
				if (from === "done") await this.room(workspaceId);
				this.enter(card, to);
				if (from === "needs_you") card.question = null;
				if (to === "todo" || to === "done") card.claim = null;
				else if (card.claim)
					card.claim.expiresAt = to === "working" ? this.lease() : null;
				this.log(card, actor, {
					type: "moved",
					from,
					to,
					...(note ? { text: note } : {}),
				});
				// Its card is back in its hands: the agent picks it up again.
				const returned =
					card.assignee?.kind === "agent" &&
					(to === "todo" || to === "working") &&
					from !== "todo" &&
					from !== "working";
				return returned && card.assignee
					? [{ agentId: card.assignee.id, type: "card.returned" }]
					: [];
			},
			actor,
		);
	}

	/** An agent moves the card it is assigned. It wakes nobody. */
	private agentMove(
		card: StoredCard,
		actor: BoardMember,
		to: BoardColumn,
		note: string,
		question: string,
	): Wake[] {
		const from = card.column;
		if (!same(card.assignee, actor))
			throw new ServiceError(
				card.assignee
					? `This card is assigned to ${card.assignee.name}.`
					: "This card is not assigned to you. Take it with board_claim first.",
				403,
			);
		if (to === "done")
			throw new ServiceError(
				"Hand the card over by moving it to in_review. A person moves it to Done.",
				403,
			);
		if (from === "done")
			throw new ServiceError(
				"This card is done. A person moves it back when it needs more work.",
				409,
			);
		if (from === to && to !== "working")
			throw new ServiceError(
				`This card is already in ${BOARD_COLUMNS[to]}.`,
				409,
			);
		if (to === "todo") {
			if (!note)
				throw new ServiceError(
					"Say in a note why you are giving the card back.",
				);
			this.enter(card, to);
			card.claim = null;
			card.question = null;
			card.assignee = null;
			this.log(card, actor, { type: "moved", from, to, text: note });
			this.log(card, actor, { type: "unassigned" });
			return [];
		}
		if (to === "needs_you" && !question)
			throw new ServiceError(
				"Say in a question what you need to know to go on.",
			);
		const at = iso(this.now());
		this.enter(card, to);
		card.claim = {
			by: actor,
			at: card.claim?.at ?? at,
			// The agent keeps the card while it waits on a person or a review.
			expiresAt: to === "working" ? this.lease() : null,
		};
		card.question =
			to === "needs_you" ? { text: question, by: actor, at } : null;
		if (from !== to || note)
			this.log(card, actor, {
				type: from === to ? "note" : "moved",
				...(from === to ? {} : { from, to }),
				...(note ? { text: note } : {}),
			});
		if (card.question)
			this.log(card, actor, { type: "question", text: question });
		return [];
	}

	/**
	 * An agent takes a card that is assigned to it or to nobody, and holds it
	 * for `BOARD_LIMITS.claimMinutes`. Claiming a card it already holds
	 * renews that hold.
	 */
	async claim({ workspaceId, actor }: BoardCaller, id: string) {
		const loopCard = await this.load(workspaceId, id);
		if (loopCard.loop)
			return this.steps().act({ workspaceId, actor }, cardOf(loopCard, actor), {
				action: "claim",
			});
		return this.change(
			workspaceId,
			id,
			null,
			(card) => {
				if (card.assignee && !same(card.assignee, actor))
					throw new ServiceError(
						`This card is assigned to ${card.assignee.name}.`,
						403,
					);
				if (card.column !== "todo" && card.column !== "working")
					throw new ServiceError(
						card.column === "done"
							? "This card is done."
							: `This card waits in ${BOARD_COLUMNS[card.column]}. Move it to working with board_move when you take it up again.`,
						409,
					);
				const holds =
					card.column === "working" &&
					card.claim !== null &&
					same(card.claim.by, actor) &&
					boardClaimHeld(card.claim, this.now());
				const from = card.column;
				if (!card.assignee) {
					card.assignee = actor;
					this.log(card, actor, { type: "assigned", assignee: actor });
				}
				card.claim = {
					by: actor,
					at: holds && card.claim ? card.claim.at : iso(this.now()),
					expiresAt: this.lease(),
				};
				this.enter(card, "working");
				if (!holds)
					this.log(card, actor, {
						type: "claimed",
						...(from === "working" ? {} : { from, to: "working" }),
					});
				return [];
			},
			actor,
		);
	}

	/** A person answers the question a card waits on, and it goes back to Working. */
	async answer(
		{ workspaceId, actor }: BoardCaller,
		id: string,
		input: AnswerBoardCardRequest,
	) {
		const answer = required(
			input?.answer,
			BOARD_LIMITS.noteLength,
			"An answer",
			"Write an answer.",
		);
		return this.change(
			workspaceId,
			id,
			input.expectedRevision,
			(card) => {
				if (card.loop) throw loopOwned();
				const question = card.question;
				if (!question)
					throw new ServiceError("This card has no open question.", 409);
				const from = card.column;
				card.question = null;
				this.enter(card, "working");
				if (card.claim) card.claim.expiresAt = this.lease();
				this.log(card, actor, {
					type: "answer",
					text: answer,
					...(from === "working" ? {} : { from, to: "working" }),
				});
				return question.by.kind === "agent" && same(card.assignee, question.by)
					? [{ agentId: question.by.id, type: "card.answered" }]
					: [];
			},
			actor,
		);
	}

	/** `own`: only on a card assigned to the caller. */
	async note(
		{ workspaceId, actor }: BoardCaller,
		id: string,
		text: unknown,
		own = false,
	) {
		const note = required(
			text,
			BOARD_LIMITS.noteLength,
			"A note",
			"Write a note.",
		);
		return this.change(
			workspaceId,
			id,
			null,
			(card) => {
				if (own && !same(card.assignee, actor)) throw notFound();
				this.log(card, actor, { type: "note", text: note });
				// A note from the agent holding the card shows it is still at work.
				if (card.claim?.expiresAt && same(card.claim.by, actor))
					card.claim.expiresAt = this.lease();
				return [];
			},
			actor,
		);
	}

	/**
	 * The verifier of a loop card records whether the work passed. Either way
	 * the run ends and the card goes to Done: the loop's independent verifier
	 * is its acceptance.
	 */
	async verify(
		{ workspaceId, actor }: BoardCaller,
		id: string,
		input: VerifyBoardCardRequest,
	): Promise<BoardCard> {
		const note = words(input?.note, BOARD_LIMITS.noteLength, "A note");
		if (input?.result !== "pass" && input?.result !== "fail")
			throw new ServiceError("A result is pass or fail.");
		const card = await this.load(workspaceId, id);
		if (!card.loop)
			throw new ServiceError(
				"This card does not follow a loop run: hand it over in in_review and a person moves it to done.",
				409,
			);
		const done = await this.steps().act(
			{ workspaceId, actor },
			cardOf(card, actor),
			{
				action: input.result,
				expectedRevision: input.expectedRevision,
				evidence: input.evidence,
			},
		);
		return note ? this.note({ workspaceId, actor }, done.id, note) : done;
	}

	/**
	 * Makes the card that follows a loop run show `state`, creating it the
	 * first time. A state from an older run revision than the card shows is
	 * ignored, so two gateways projecting out of order never move it back.
	 */
	async syncLoopCard(workspaceId: string, state: LoopCardState) {
		for (let attempt = 0; attempt < ATTEMPTS; attempt++) {
			const card = await this.repository.byLoopRun(
				workspaceId,
				state.loop.runId,
			);
			if (!card) {
				// A run must never fail to get its card, so this skips room().
				const number = await this.repository.nextNumber(workspaceId);
				const at = iso(this.now());
				const fresh: StoredCard = {
					workspaceId,
					id: boardCardId(number),
					number,
					title: state.title,
					brief: state.brief,
					preview: boardPreview(state.brief),
					column: state.column,
					assignee: state.assignee ?? null,
					claim: state.claim,
					question: null,
					createdBy: state.createdBy,
					createdAt: at,
					updatedAt: at,
					movedAt: at,
					revision: 1,
					activity: [],
					activityOmitted: 0,
					loop: state.loop,
				};
				this.log(fresh, state.createdBy, { type: "created" });
				if (fresh.assignee)
					this.log(fresh, state.actor, {
						type: "assigned",
						assignee: fresh.assignee,
					});
				if (await this.repository.insert(fresh)) {
					await this.wake(fresh, this.loopWakes(null, fresh, state));
					return;
				}
				// Another gateway made it first: change that one.
				continue;
			}
			if ((card.loop?.runRevision ?? 0) >= state.loop.runRevision) return;
			const before = structuredClone(card);
			const from = card.column;
			const to = state.column;
			const claimed =
				state.claim !== null &&
				!(card.claim && same(card.claim.by, state.claim.by));
			if (
				state.assignee !== undefined &&
				!same(state.assignee, card.assignee)
			) {
				card.assignee = state.assignee;
				if (state.assignee)
					this.log(card, state.actor, {
						type: "assigned",
						assignee: state.assignee,
					});
				else this.log(card, state.actor, { type: "unassigned" });
			}
			this.enter(card, to);
			if (claimed && state.claim)
				this.log(card, state.claim.by, {
					type: "claimed",
					...(from === to ? {} : { from, to }),
				});
			else if (from !== to)
				this.log(card, state.actor, { type: "moved", from, to });
			card.claim = state.claim;
			card.title = state.title;
			card.brief = state.brief;
			card.loop = state.loop;
			card.revision = before.revision + 1;
			card.updatedAt = iso(this.now());
			card.preview = boardPreview(card.brief);
			if (await this.repository.save(card, before.revision)) {
				await this.wake(card, this.loopWakes(before, card, state));
				return;
			}
		}
		throw conflict();
	}

	/** A loop step that became ready for an agent wakes it with card.assigned. */
	private loopWakes(
		before: StoredCard | null,
		card: StoredCard,
		state: LoopCardState,
	): Wake[] {
		const step = card.loop?.step;
		const assignee = card.assignee;
		const ready =
			card.loop?.status === "active" &&
			step &&
			(step.kind === "verify" || card.claim === null) &&
			step.kind !== "decision";
		if (!ready || assignee?.kind !== "agent") return [];
		// An agent that advanced the run from the card already has the card
		// back. One that decided the case did so elsewhere, so it is told.
		if (same(assignee, state.actor) && before?.loop?.step?.kind !== "decision")
			return [];
		const changed =
			!before ||
			before.loop?.step?.id !== step.id ||
			before.column !== card.column ||
			!same(before.assignee, assignee);
		return changed ? [{ agentId: assignee.id, type: "card.assigned" }] : [];
	}

	async remove({ workspaceId, actor, admin }: BoardCaller, id: string) {
		const card = await this.load(workspaceId, id);
		if (card.loop && (!admin || card.loop.status === "active"))
			throw new ServiceError(
				card.loop.status === "active"
					? "This card follows a loop run that is still going. It can be deleted once the run ends."
					: "A workspace admin deletes a card that followed a loop run.",
				admin ? 409 : 403,
			);
		if (!admin && !same(card.createdBy, actor))
			throw new ServiceError(
				"The person who created a card, or a workspace admin, deletes it.",
				403,
			);
		if (!(await this.repository.delete(workspaceId, card.number)))
			throw notFound();
		await this.threads?.deleteByCard(workspaceId, card.id);
	}

	/** Whether a queued notice still says something true when it is sent. */
	async mayNotify(
		workspaceId: string,
		agentId: string,
		event: CardWakeEvent,
	): Promise<boolean> {
		const number = boardCardNumber(event.cardId);
		const card =
			number === null ? null : await this.repository.get(workspaceId, number);
		if (!card || !same(card.assignee, { kind: "agent", id: agentId }))
			return false;
		if (event.type === "card.answered")
			return card.column === "working" && card.question === null;
		// How a decision went is news until the card is done, whoever holds it.
		if (event.type === "card.decided") return card.column !== "done";
		// A card can be given to an agent in any column but Done; one that was
		// sent back is news only while it is still back.
		if (
			event.type === "card.returned"
				? card.column !== "todo" && card.column !== "working"
				: card.column === "done"
		)
			return false;
		// A card the agent has taken since needs no notice that it is waiting.
		return !(
			card.claim !== null &&
			card.claim.by.id === agentId &&
			boardClaimHeld(card.claim, this.now()) &&
			card.revision > event.revision
		);
	}
}
