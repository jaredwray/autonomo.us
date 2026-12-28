import {
	type AgentWakeCardChange,
	type AgentWakeEvent,
	type AnswerBoardCardRequest,
	type AskBoardCardDecisionRequest,
	BOARD_CARD_KINDS,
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
	type BoardCardDiff,
	type BoardCardHandoff,
	type BoardCardKind,
	type BoardCardLoop,
	type BoardCardLoopRuns,
	type BoardCardSummary,
	type BoardClaim,
	type BoardColumn,
	type BoardMember,
	type BoardPullRequest,
	boardCardId,
	boardCardNumber,
	boardClaimHeld,
	boardDiffStats,
	boardDiffSummary,
	boardPreview,
	boardPullRequest,
	boardPullRequestProblem,
	boardRunProblem,
	boardTags,
	type CreateBoardCardRequest,
	type MoveBoardCardRequest,
	type PersonNotice,
	parseBoardDiff,
	type SetBoardCardCodeRequest,
	type UpdateBoardCardRequest,
	type VerifyBoardCardRequest,
} from "@autonomo.us/common";
import type { BoardChange } from "../agent-webhooks/app-events.js";
import type { AgentNotice } from "../agent-webhooks/webhooks.js";
import type { TellPeople } from "../people/notifier.js";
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
		type:
			| "card.assigned"
			| "card.answered"
			| "card.decided"
			| "card.returned"
			| "card.hold_ended"
			| "card.changed";
	}
>;
/**
 * An agent on a card. `reader`: the card is not assigned to it. It is in an
 * open thread on the card, and may read every card.
 */
export type AgentOnCard = { agentId: string; reader: boolean };
/** What the board needs of its threads: counts to show, and cleanup. */
export type BoardThreadHooks = {
	counts(
		caller: BoardCaller & { readsAll: boolean },
	): Promise<{ open: number; unread: number; perCard: Map<string, number> }>;
	/** The agents in the open threads on a card. */
	agentsIn(workspaceId: string, cardId: string): Promise<string[]>;
	/** `agents`: those on the card before it was deleted, who are told. */
	deleteByCard(
		workspaceId: string,
		cardId: string,
		agents: readonly AgentOnCard[],
		by: BoardActor,
	): Promise<void>;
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
			/** For the case alone: the card never shows it. */
			note?: string;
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
	/** Reports every change to a card. The card has already changed when it runs. */
	changed?(workspaceId: string, change: BoardChange): Promise<void>;
	/** Tells people of what waits for them on a card. It never fails and never waits. */
	people?: TellPeople;
	/**
	 * How telling an agent about the decisions made on its card went, by case
	 * id. A case without a notice on record is left out.
	 */
	noticed?(
		workspaceId: string,
		agentId: string,
		caseIds: readonly string[],
	): Promise<
		Map<string, { status: "queued" | "delivered" | "failed"; at: string }>
	>;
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

/**
 * The people of a card that `by` works on: the person who made it, and the
 * person who last gave it to `by`. An agent waits for a person, so with no
 * such person the admins hear of its card.
 */
function peopleOf(card: StoredCard, by: BoardActor): string[] | "admins" {
	const gave = card.activity.findLast(
		(entry) =>
			entry.type === "assigned" &&
			entry.by.kind === "user" &&
			same(entry.assignee, by),
	);
	const people = [card.createdBy, gave?.by]
		.filter((each) => each?.kind === "user")
		.map((each) => (each as BoardActor).id);
	return people.length || by.kind !== "agent" ? [...new Set(people)] : "admins";
}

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

/** The tags a caller gave, as the board keeps them; undefined when left out. */
function tagsOf(value: unknown): string[] | undefined {
	if (value === undefined) return undefined;
	const result = boardTags(value);
	if ("problem" in result) throw new ServiceError(result.problem);
	return result.tags;
}
const sameTags = (a: string[] | undefined, b: string[]) =>
	(a ?? []).length === b.length && b.every((tag, index) => a?.[index] === tag);
/** Sets a card's tags, leaving the field out when there are none. */
function tag(card: StoredCard, tags: string[]) {
	if (tags.length) card.tags = tags;
	else delete card.tags;
}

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
	{ workspaceId: _workspaceId, diff: _diff, ...card }: StoredCard,
	viewer?: Ref,
): BoardCard {
	return keyFor(card, viewer);
}

/** The link an agent gave to its run, or undefined when it gave none. */
function runOf(value: unknown): string | undefined {
	if (value === undefined || value === null || value === "") return undefined;
	const problem = boardRunProblem(value);
	if (problem) throw new ServiceError(problem);
	return (value as string).trim();
}
const ran = (run: string | undefined) => (run ? { run } : {});

const PR_STATES = ["open", "draft", "merged", "closed"] as const;
type PullRequestState = NonNullable<BoardPullRequest["state"]>;

/** A card's kind as a caller gave it, or undefined when it gave none. */
function kindOf(value: unknown): BoardCardKind | undefined {
	if (value === undefined || value === null) return undefined;
	if (typeof value !== "string" || !Object.hasOwn(BOARD_CARD_KINDS, value))
		throw new ServiceError(
			`A kind is one of ${Object.keys(BOARD_CARD_KINDS).join(", ")}.`,
		);
	return value as BoardCardKind;
}

/** A pull request link as a card keeps it, or the reason it cannot be one. */
function pullRequestOf(value: unknown) {
	const problem = boardPullRequestProblem(value);
	if (problem) throw new ServiceError(problem);
	return boardPullRequest(value as string);
}

/** A unified diff and its counts, or the reason it cannot be a card's diff. */
function diffOf(value: unknown) {
	if (typeof value !== "string")
		throw new ServiceError("A diff is the text git diff prints.");
	if (value.length > BOARD_LIMITS.diffLength)
		throw new ServiceError(
			`A diff is at most ${BOARD_LIMITS.diffLength} characters. Attach the part a reviewer needs, and link the pull request for the rest.`,
		);
	if (value.includes("\0"))
		throw new ServiceError("A diff is text: it holds no NUL characters.");
	const files = parseBoardDiff(value);
	if (files.length === 0)
		throw new ServiceError(
			"That is not a unified diff, as git diff prints it.",
		);
	if (files.length > BOARD_LIMITS.diffFiles)
		throw new ServiceError(
			`A diff touches at most ${BOARD_LIMITS.diffFiles} files.`,
		);
	return { text: value, stats: boardDiffStats(files) };
}

/** What a change did besides changing the card: the agents to wake. */
type Wake = {
	agentId: string;
	type: Exclude<CardWakeEvent["type"], "card.changed" | "card.hold_ended">;
	/** `card.decided`: the case that was decided. */
	caseId?: string;
};

/** What a card was before a change, as far as reporting the change needs it. */
type Before = Pick<StoredCard, "title" | "assignee" | "diff"> & {
	/** Activity entries it ever had. */
	entries: number;
};
const entriesOf = (card: StoredCard) =>
	card.activityOmitted + card.activity.length;
const beforeOf = (card: StoredCard): Before => ({
	title: card.title,
	assignee: card.assignee && { ...card.assignee },
	diff: card.diff,
	entries: entriesOf(card),
});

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
			this.repository.countActiveAboutWork(workspaceId, card.id).catch(() => 0),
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
			const was = beforeOf(card);
			const wakes = await apply(card);
			if (!wakes) return this.counted(workspaceId, cardOf(card, viewer));
			card.revision = before + 1;
			card.updatedAt = iso(this.now());
			card.preview = boardPreview(card.brief);
			if (await this.repository.save(card, before)) {
				await this.tell(card, wakes, was);
				return this.counted(workspaceId, cardOf(card, viewer));
			}
			if (expected !== null) break;
		}
		throw conflict();
	}

	/**
	 * Tells agents of a saved change: first those it asks to act, then all it
	 * concerns. `was`: the card before it, or null for a new card.
	 */
	private async tell(card: StoredCard, wakes: Wake[], was: Before | null) {
		await this.wake(card, wakes);
		const added = Math.min(
			entriesOf(card) - (was?.entries ?? 0),
			card.activity.length,
		);
		const entries = added > 0 ? card.activity.slice(-added) : [];
		this.tellPeople(card, entries);
		const changes = new Set<AgentWakeCardChange>(
			entries.map((entry) => entry.type),
		);
		// A diff attached again replaces its entry, and adds none.
		if (was && was.diff !== card.diff) changes.add("diff");
		const by = card.activity.at(-1)?.by;
		// Nothing people see changed, as when an agent renews its hold.
		if (!changes.size || !by) return;
		await this.report(card, [...changes], by, `${card.revision}`, {
			wakes,
			...(was ? { was } : {}),
		});
	}

	/** Tells people of a card that waits for them, and of a card they got. */
	private tellPeople(card: StoredCard, entries: BoardActivity[]) {
		const { people } = this.options;
		if (!people) return;
		const { workspaceId, id: cardId, revision, title, question } = card;
		const about = { cardId, revision, title };
		for (const { type, at, by, assignee, to } of entries) {
			// A loop gives its step in In review to who verifies it, by name.
			if (
				type === "moved" &&
				to === "in_review" &&
				card.column === to &&
				!card.loop
			)
				people(workspaceId, peopleOf(card, by), {
					...about,
					key: `card:review:${workspaceId}:${cardId}:${revision}`,
					type: "card.review",
					at: card.movedAt,
					by,
				});
			if (type === "question" && question)
				people(workspaceId, peopleOf(card, question.by), {
					...about,
					key: `card:question:${workspaceId}:${cardId}:${revision}`,
					type: "card.question",
					at: question.at,
					by,
				});
			if (
				type === "assigned" &&
				assignee?.kind === "user" &&
				same(assignee, card.assignee) &&
				card.column !== "done"
			)
				people(workspaceId, [assignee.id], {
					...about,
					key: `card:assigned:${workspaceId}:${cardId}:${revision}`,
					type: "card.assigned",
					at,
					by,
				});
		}
	}

	/** Whether what a person is told of a card is still true when it is sent. */
	async personNoticeHolds(
		workspaceId: string,
		userId: string,
		notice: Extract<PersonNotice, { cardId: string; revision: number }>,
	): Promise<boolean> {
		const number = boardCardNumber(notice.cardId);
		const card =
			number === null ? null : await this.repository.get(workspaceId, number);
		if (!card) return false;
		switch (notice.type) {
			case "card.question":
				return card.column === "needs_you" && card.question?.at === notice.at;
			case "card.review":
				return card.column === "in_review" && card.movedAt === notice.at;
			case "card.assigned":
				return (
					card.column !== "done" &&
					same(card.assignee, { kind: "user", id: userId })
				);
		}
	}

	/**
	 * The agents on a card, who hear of every change to it and to its threads:
	 * the one it is assigned to, and those in an open thread on it that may
	 * read every card.
	 */
	private async onCard(
		workspaceId: string,
		card: { id: string; assignee: BoardMember | null },
	): Promise<AgentOnCard[]> {
		const holder = card.assignee?.kind === "agent" ? card.assignee.id : null;
		const talking = (
			(await this.threads?.agentsIn(workspaceId, card.id)) ?? []
		).filter((id) => id !== holder);
		const may = await Promise.all(
			talking.map((id) => this.readsEveryCard(workspaceId, id)),
		);
		return [
			...(holder ? [{ agentId: holder, reader: false }] : []),
			...talking
				.filter((_, index) => may[index])
				.map((agentId) => ({ agentId, reader: true })),
		];
	}

	/** Whether the agent's grants let it read every card, as they are now. */
	async readsEveryCard(workspaceId: string, id: string): Promise<boolean> {
		const agent = await this.directory.find(workspaceId, { kind: "agent", id });
		return !!agent?.canRead;
	}

	/**
	 * `onCard` for a report of a change that is saved: when the threads cannot
	 * be read, the agent that has the card is still told.
	 */
	private audience(card: StoredCard): Promise<AgentOnCard[]> {
		return this.onCard(card.workspaceId, card).catch(() =>
			card.assignee?.kind === "agent"
				? [{ agentId: card.assignee.id, reader: false }]
				: [],
		);
	}

	/**
	 * Tells the agents on the card of a change to it. `agents`: who they are,
	 * for a card whose threads are gone.
	 */
	private async report(
		card: StoredCard,
		changes: AgentWakeCardChange[],
		by: BoardActor,
		keyed: string,
		{
			wakes = [],
			was,
			agents,
		}: {
			wakes?: Wake[];
			was?: Before;
			agents?: readonly AgentOnCard[];
		} = {},
	) {
		const { changed } = this.options;
		if (!changed) return;
		const event = {
			type: "card.changed" as const,
			at: card.updatedAt,
			cardId: card.id,
			title: card.title,
			column: card.column,
			revision: card.revision,
			changes,
			by,
		};
		// The agent that had the card hears that it lost it, and nothing that
		// changed with that: it may not be able to read the card any more.
		const lost =
			was?.assignee?.kind === "agent" && !same(was.assignee, card.assignee)
				? was.assignee.id
				: null;
		const own: Array<BoardChange["own"][number]> = [];
		for (const { agentId, reader } of agents ?? (await this.audience(card))) {
			if (agentId === lost) continue;
			const wake = wakes.find((each) => each.agentId === agentId);
			own.push({
				agentId,
				...(wake ? { asked: this.wakeKey(card, wake.type) } : {}),
				...(reader ? { event: { ...event, reader } } : {}),
			});
		}
		if (was && lost)
			own.push({
				agentId: lost,
				event: { ...event, title: was.title, changes: ["unassigned"] },
			});
		await changed(card.workspaceId, {
			key: `card:changed:${card.workspaceId}:${card.number}:${keyed}`,
			event,
			own,
		}).catch(() => {});
	}

	/** One notice per change to a card, however often it is reported. */
	private wakeKey(card: StoredCard, type: Wake["type"]) {
		return `card:${type}:${card.workspaceId}:${card.number}:${card.revision}`;
	}

	private async wake(card: StoredCard, wakes: Wake[]) {
		const notify = this.options.notify;
		const by = card.activity.at(-1)?.by;
		if (!notify || !by) return;
		await Promise.all(
			wakes.map(({ agentId, type, caseId }) =>
				notify(card.workspaceId, agentId, {
					key: this.wakeKey(card, type),
					event: {
						type,
						at: card.updatedAt,
						cardId: card.id,
						title: card.title,
						column: card.column,
						revision: card.revision,
						by,
						...(caseId ? { caseId } : {}),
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
		return {
			decisions: await this.handoffs(
				card,
				await this.asked().list(
					{ workspaceId, actor },
					card.id,
					BOARD_LIMITS.decisionsListed,
				),
			),
		};
	}

	/**
	 * Whether what `actor` does now belongs on the receipt of the decision
	 * that handed it the card: it has done nothing on the card since, so this
	 * takes the card up again, or it names a `run` and nothing it did since
	 * named one.
	 */
	private awaited(card: StoredCard, actor: Ref, run?: string): boolean {
		let acted = false;
		for (let index = card.activity.length - 1; index >= 0; index--) {
			const entry = card.activity[index];
			if (entry.type === "decided" && same(entry.handedTo, actor))
				return !acted || run !== undefined;
			if (!same(entry.by, actor)) continue;
			if (entry.run || run === undefined) return false;
			acted = true;
		}
		return false;
	}

	/**
	 * Adds to each decision that was handed to the card's agent what came of
	 * the handoff: whether the agent was told, from its webhook's receipts,
	 * and what it did on the card afterwards, from the card's activity. A
	 * receipt that cannot be read is shown as none on record.
	 */
	private async handoffs(
		card: StoredCard,
		decisions: BoardCardDecision[],
	): Promise<BoardCardDecision[]> {
		const handed = new Map<string, Pick<BoardCardHandoff, "to" | "resumed">>();
		card.activity.forEach((entry, index) => {
			const to = entry.handedTo;
			if (entry.type !== "decided" || !entry.caseId || !to) return;
			// What the agent did after this decision, up to the next one handed
			// to it once it had acted: that one has a receipt of its own.
			const own: BoardActivity[] = [];
			for (const later of card.activity.slice(index + 1)) {
				if (same(later.by, to)) own.push(later);
				else if (
					own.length &&
					later.type === "decided" &&
					same(later.handedTo, to)
				)
					break;
			}
			handed.set(entry.caseId, {
				to,
				resumed: own.length
					? {
							at: own[0].at,
							action: own[0].type,
							run: own.find((later) => later.run)?.run ?? null,
						}
					: null,
			});
		});
		if (!handed.size) return decisions;
		const cases = new Map<string, string[]>();
		for (const [caseId, { to }] of handed)
			cases.set(to.id, [...(cases.get(to.id) ?? []), caseId]);
		const notices = new Map<string, BoardCardHandoff["notice"]>();
		await Promise.all(
			[...cases].map(async ([agentId, caseIds]) => {
				const found = await this.options
					.noticed?.(card.workspaceId, agentId, caseIds)
					.catch(() => null);
				for (const [caseId, { status, at }] of found ?? [])
					notices.set(caseId, { status, at });
			}),
		);
		return decisions.map((decision) => {
			const handoff = handed.get(decision.caseId);
			return handoff && decision.outcome
				? {
						...decision,
						handoff: {
							to: handoff.to,
							notice: notices.get(decision.caseId) ?? {
								status: "none",
								at: null,
							},
							resumed: handoff.resumed,
						},
					}
				: decision;
		});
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
		// Kept in the case: the card shows the question, never this.
		const note = words(
			input.note,
			BOARD_LIMITS.caseNoteLength,
			"A note for the case",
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
				...(note ? { note } : {}),
			},
		);
		return this.change(
			workspaceId,
			card.id,
			null,
			async (current) => {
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
				// The agent keeps the card for the time the decision takes. A
				// decision made already has nothing left to end the pause, so
				// the hold is paused only while one still waits.
				if (
					!current.loop &&
					current.column === "working" &&
					current.claim &&
					same(current.claim.by, actor) &&
					(await hooks.pending(workspaceId, current.id)).get(current.id)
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
	 * card's agent is told. The activity names that agent, so the card can
	 * show whether it took the card up again. A card deleted meanwhile is
	 * left alone.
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
				// The agent that has the card takes it up again, unless it made
				// the decision itself or the card is done.
				const agent =
					card.assignee?.kind === "agent" &&
					card.column !== "done" &&
					!same(card.assignee, outcome.by)
						? card.assignee
						: null;
				this.log(card, outcome.by, {
					type: "decided",
					outcome: outcome.status,
					caseId: outcome.caseId,
					...(outcome.reason ? { text: outcome.reason } : {}),
					...(agent ? { handedTo: { ...agent } } : {}),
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
				return agent
					? [
							{
								agentId: agent.id,
								type: "card.decided",
								caseId: outcome.caseId,
							},
						]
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
		const kind = kindOf(input.kind) ?? "task";
		const pr =
			input.pr === undefined || input.pr === null || input.pr === ""
				? null
				: pullRequestOf(input.pr);
		if (pr && kind !== "code")
			throw new ServiceError(
				"A pull request goes with a coding card: give the card kind code.",
			);
		const tags = tagsOf(input.tags) ?? [];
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
			...(kind === "code"
				? {
						kind,
						code: { pr: pr ? { ...pr, by: actor, at } : null, diff: null },
					}
				: {}),
			...(tags.length ? { tags } : {}),
		};
		this.log(card, actor, { type: "created" });
		if (pr) this.log(card, actor, { type: "linked", text: pr.url });
		if (assignee) this.log(card, actor, { type: "assigned", assignee });
		if (!(await this.repository.insert(card)))
			throw new Error(`Card ${card.id} was numbered twice.`);
		await this.tell(
			card,
			assignee?.kind === "agent" && !same(assignee, actor)
				? [{ agentId: assignee.id, type: "card.assigned" }]
				: [],
			null,
		);
		return cardOf(card);
	}

	/**
	 * A person changes a card's title, brief, tags, or who it is assigned to.
	 * A loop card's run decides everything on it but its tags.
	 */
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
			tags: tagsOf(input.tags),
		};
		return this.change(workspaceId, id, input.expectedRevision, (card) => {
			if (
				card.loop &&
				(next.title !== undefined ||
					next.brief !== undefined ||
					next.assignee !== undefined)
			)
				throw loopOwned();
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
			if (next.tags !== undefined && !sameTags(card.tags, next.tags)) {
				tag(card, next.tags);
				edited.push("tags");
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
		const run = agent ? runOf(input.run) : undefined;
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
			if (note)
				return this.note({ workspaceId, actor }, done.id, note, false, run);
			// What the step logged for the agent: its entries since the move.
			const before = loopCard.activityOmitted + loopCard.activity.length;
			return this.named(workspaceId, done, actor, run, (card) => {
				const added = card.activityOmitted + card.activity.length - before;
				return added > 0
					? card.activity
							.slice(-added)
							.findLast((entry) => same(entry.by, actor))
					: undefined;
			});
		}
		return this.change(
			workspaceId,
			id,
			input.expectedRevision,
			async (card) => {
				const from = card.column;
				if (agent) return this.agentMove(card, actor, to, note, question, run);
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

	/** An agent moves the card it is assigned. That asks no agent to act. */
	private agentMove(
		card: StoredCard,
		actor: BoardMember,
		to: BoardColumn,
		note: string,
		question: string,
		run?: string,
	): Wake[] {
		const from = card.column;
		const resumes = this.awaited(card, actor, run);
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
			this.log(card, actor, {
				type: "moved",
				from,
				to,
				text: note,
				...ran(run),
			});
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
				...ran(run),
			});
		// Renewing its hold is how it takes the card up after a decision, and
		// how it names its run when it took the card up without one.
		else if (resumes) this.log(card, actor, { type: "claimed", ...ran(run) });
		if (card.question)
			this.log(card, actor, { type: "question", text: question });
		return [];
	}

	/**
	 * An agent takes a card that is assigned to it or to nobody, and holds it
	 * for `BOARD_LIMITS.claimMinutes`. Claiming a card it already holds
	 * renews that hold, and is recorded when a decision handed the card back
	 * to it: that is the agent taking the card up again, or naming the run it
	 * took the card up in. `run` is the link to the run it works the card in.
	 */
	async claim(
		{ workspaceId, actor }: BoardCaller,
		id: string,
		input: { run?: string } = {},
	) {
		const run = runOf(input.run);
		const loopCard = await this.load(workspaceId, id);
		if (loopCard.loop)
			return this.named(
				workspaceId,
				await this.steps().act(
					{ workspaceId, actor },
					cardOf(loopCard, actor),
					{ action: "claim" },
				),
				actor,
				run,
				// The claim the loop logged for it, on this call or an earlier one.
				(card) =>
					card.activity.findLast(
						(entry) => entry.type === "claimed" && same(entry.by, actor),
					),
			);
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
				const resumes = this.awaited(card, actor, run);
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
				if (!holds || resumes)
					this.log(card, actor, {
						type: "claimed",
						...(from === "working" ? {} : { from, to: "working" }),
						...ran(run),
					});
				return [];
			},
			actor,
		);
	}

	/**
	 * Puts the run an agent named on what a loop step logged for it. The
	 * loop's workflow writes that card's activity, and knows no runs, so the
	 * link is added once the step is done, to the entry `logged` finds. A card
	 * with no such entry, or whose entry names a run already, is left as it
	 * is: doing the step again changes nothing.
	 */
	private async named(
		workspaceId: string,
		card: BoardCard,
		actor: BoardMember,
		run: string | undefined,
		logged: (card: StoredCard) => BoardActivity | undefined,
	): Promise<BoardCard> {
		if (!run) return card;
		return this.change(
			workspaceId,
			card.id,
			null,
			(stored) => {
				const entry = logged(stored);
				if (!entry || entry.run) return null;
				entry.run = run;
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
		/** An agent: the link to the run it writes this from. */
		run?: unknown,
	) {
		const note = required(
			text,
			BOARD_LIMITS.noteLength,
			"A note",
			"Write a note.",
		);
		const from = actor.kind === "agent" ? runOf(run) : undefined;
		return this.change(
			workspaceId,
			id,
			null,
			(card) => {
				if (own && !same(card.assignee, actor)) throw notFound();
				this.log(card, actor, { type: "note", text: note, ...ran(from) });
				// A note from the agent holding the card shows it is still at work.
				if (card.claim?.expiresAt && same(card.claim.by, actor))
					card.claim.expiresAt = this.lease();
				return [];
			},
			actor,
		);
	}

	/**
	 * Makes a card a coding card or a card of any work, links its pull
	 * request, and attaches its diff. A field left out is kept, and null
	 * clears it; a card made a task again loses both. A person may do this on
	 * any card; an agent on a card assigned to it or that it holds, which
	 * renews its hold. It does not move a loop card's run, so it is allowed on
	 * one. A diff attached again by the one who attached the last replaces
	 * that entry in the activity, so progress does not crowd out the rest.
	 */
	async code(
		{ workspaceId, actor }: BoardCaller,
		id: string,
		input: SetBoardCardCodeRequest,
	): Promise<BoardCard> {
		const kind = kindOf(input?.kind);
		const pr =
			input.pr === undefined
				? undefined
				: input.pr === null
					? null
					: pullRequestOf(input.pr);
		const prState = input.prState;
		if (
			prState !== undefined &&
			prState !== null &&
			!PR_STATES.includes(prState as PullRequestState)
		)
			throw new ServiceError(
				`A pull request's state is one of ${PR_STATES.join(", ")}.`,
			);
		const diff =
			input.diff === undefined
				? undefined
				: input.diff === null
					? null
					: diffOf(input.diff);
		const agent = actor.kind === "agent";
		const run = agent ? runOf(input.run) : undefined;
		if (
			kind === undefined &&
			pr === undefined &&
			prState === undefined &&
			diff === undefined
		)
			throw new ServiceError("Say what to change: kind, pr, prState, or diff.");
		if (kind === "task" && (pr || prState || diff))
			throw new ServiceError(
				"A card of any work has no pull request or diff. Give it kind code.",
			);
		return this.change(
			workspaceId,
			id,
			input.expectedRevision ?? null,
			(card) => {
				if (
					agent &&
					!same(card.assignee, actor) &&
					!same(card.claim?.by, actor)
				)
					throw new ServiceError(
						card.assignee
							? `This card is assigned to ${card.assignee.name}.`
							: "This card is not assigned to you. Take it with board_claim first.",
						403,
					);
				const at = iso(this.now());
				let changed = false;
				if (kind !== undefined && kind !== (card.kind ?? "task")) {
					changed = true;
					if (kind === "code") {
						card.kind = "code";
						card.code = { pr: null, diff: null };
					} else {
						delete card.kind;
						delete card.code;
						delete card.diff;
					}
					this.log(card, actor, { type: "edited", text: "kind", ...ran(run) });
				}
				const code = card.kind === "code" ? card.code : undefined;
				if (!code && (pr || prState || diff))
					throw new ServiceError(
						"This card is not a coding card. Send kind code with the pull request or diff.",
					);
				if (code && pr !== undefined) {
					if (pr === null) {
						if (code.pr) {
							code.pr = null;
							changed = true;
							this.log(card, actor, { type: "linked", ...ran(run) });
						}
					} else if (code.pr?.url !== pr.url) {
						code.pr = { ...pr, by: actor, at };
						changed = true;
						this.log(card, actor, {
							type: "linked",
							text: pr.url,
							...ran(run),
						});
					}
				}
				if (code && prState !== undefined) {
					// Clearing the state of a link that is gone, or going, is done.
					if (!code.pr && prState !== null)
						throw new ServiceError(
							"Link the pull request before giving its state.",
						);
					if (code.pr && (code.pr.state ?? null) !== prState) {
						if (prState === null) delete code.pr.state;
						else code.pr.state = prState;
						code.pr.by = actor;
						code.pr.at = at;
						changed = true;
						this.log(card, actor, {
							type: "edited",
							text: "pull request state",
							...ran(run),
						});
					}
				}
				if (code && diff !== undefined) {
					if (diff === null) {
						if (card.diff !== undefined || code.diff) {
							delete card.diff;
							code.diff = null;
							changed = true;
							this.log(card, actor, { type: "diff", ...ran(run) });
						}
					} else if (diff.text !== card.diff) {
						card.diff = diff.text;
						code.diff = { ...diff.stats, updatedAt: at, by: actor };
						changed = true;
						const text = boardDiffSummary(diff.stats);
						const last = card.activity.at(-1);
						if (last?.type === "diff" && last.text && same(last.by, actor)) {
							last.at = at;
							last.text = text;
							if (run) last.run = run;
						} else this.log(card, actor, { type: "diff", text, ...ran(run) });
					}
				}
				if (!changed) return null;
				// Attaching work shows the agent holding the card is still at it.
				if (card.claim?.expiresAt && same(card.claim.by, actor))
					card.claim.expiresAt = this.lease();
				return [];
			},
			actor,
		);
	}

	/** A coding card's diff. `own`: only for a card assigned to the caller. */
	async diff(
		{ workspaceId, actor }: BoardCaller,
		id: string,
		own = false,
	): Promise<BoardCardDiff> {
		const card = await this.load(workspaceId, id);
		if (own && !same(card.assignee, actor)) throw notFound();
		if (card.diff === undefined || !card.code?.diff)
			throw new ServiceError("This card has no diff.", 404);
		return { diff: card.diff, stats: card.code.diff, revision: card.revision };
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
					await this.tell(fresh, this.loopWakes(null, fresh, state), null);
					await this.loopRunChanged(fresh, state);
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
				await this.tell(
					card,
					this.loopWakes(before, card, state),
					beforeOf(before),
				);
				if (before.loop?.status !== state.loop.status)
					await this.loopRunChanged(card, state);
				return;
			}
		}
		throw conflict();
	}

	/**
	 * A loop run started or ended: tells the agents on the card the run is
	 * about, which the run itself does not change. A work id that is not a
	 * card's is the common case, and a failure does not fail the run.
	 */
	private async loopRunChanged(
		{ workspaceId, id }: StoredCard,
		{ loop, actor }: LoopCardState,
	): Promise<void> {
		const number = boardCardNumber(loop.workId);
		if (number === null || loop.workId === id) return;
		const work = await this.repository
			.get(workspaceId, number)
			.catch(() => null);
		if (!work) return;
		await this.report(
			{ ...work, updatedAt: iso(this.now()) },
			["loop"],
			actor,
			`loop:${loop.runId}:${loop.status}`,
		);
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
		// Read first: the threads that say who is on the card go with it.
		const agents = await this.audience(card);
		if (!(await this.repository.delete(workspaceId, card.number)))
			throw notFound();
		await this.threads?.deleteByCard(workspaceId, card.id, agents, actor);
		await this.report(
			{ ...card, updatedAt: iso(this.now()) },
			["deleted"],
			actor,
			"deleted",
			{ agents },
		);
	}

	/**
	 * Someone put a file on a card, or removed one from it. The card keeps its
	 * revision, so `keyed` names the file and what was done to it. A failure
	 * here does not undo the change to the file.
	 */
	async filesChanged(
		workspaceId: string,
		id: string,
		by: BoardActor,
		keyed: string,
	): Promise<void> {
		const number = boardCardNumber(id);
		const card =
			number === null
				? null
				: await this.repository.get(workspaceId, number).catch(() => null);
		if (!card) return;
		await this.report(
			{ ...card, updatedAt: iso(this.now()) },
			["files"],
			by,
			keyed,
		);
	}

	/** The agents on a card (see `onCard`); none for a card that is not there. */
	async agentsOn(workspaceId: string, id: string): Promise<AgentOnCard[]> {
		const number = boardCardNumber(id);
		const card =
			number === null ? null : await this.repository.get(workspaceId, number);
		return card ? this.onCard(workspaceId, card) : [];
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
		const own = same(card?.assignee, { kind: "agent", id: agentId });
		if (event.type === "card.changed") {
			// It heard of the card by a grant that it can have lost since.
			if (
				event.reader &&
				!own &&
				!(await this.readsEveryCard(workspaceId, agentId))
			)
				return false;
			if (event.changes.includes("deleted")) return !card;
			if (!card) return false;
			// Whoever follows the whole board may read any card.
			if (event.scope === "board") return true;
			// The agent that lost the card is told that, and nothing else of it.
			if (event.changes.includes("unassigned") && !event.reader) return !own;
			return (
				own ||
				(await this.onCard(workspaceId, card)).some(
					(each) => each.agentId === agentId,
				)
			);
		}
		if (!card || !own) return false;
		// The agent can have written on the card since, which holds it again.
		if (event.type === "card.hold_ended")
			return (
				card.column === "working" && card.claim?.expiresAt === event.heldUntil
			);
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

	/** The holds of agents that ran out since `since`, each as what to tell. */
	async holdsEnded(since: number, limit: number) {
		const ended = await this.repository.holdsEnded(
			iso(since),
			iso(this.now()),
			limit,
		);
		return ended.flatMap((card) => {
			const { claim } = card;
			if (claim?.by.kind !== "agent" || !claim.expiresAt) return [];
			return [
				{
					workspaceId: card.workspaceId,
					agentId: claim.by.id,
					event: {
						type: "card.hold_ended" as const,
						at: iso(this.now()),
						cardId: card.id,
						title: card.title,
						column: card.column,
						revision: card.revision,
						heldUntil: claim.expiresAt,
					},
				},
			];
		});
	}
}
