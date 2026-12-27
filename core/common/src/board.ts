import type { AgentWake } from "./agent-notifications.js";
import type { BoardFileRef } from "./board-files.js";

/**
 * The board: a workspace's cards of work in five fixed columns. People make
 * cards and give them to people or agents; an agent takes a card, works on
 * it, asks when it is stuck, and hands it over for review. The columns are
 * the same in every workspace, so people and agents mean the same thing by
 * each.
 */
export const BOARD_COLUMNS = {
	todo: "To do",
	working: "Working",
	needs_you: "Needs you",
	in_review: "In review",
	done: "Done",
} as const;
export type BoardColumn = keyof typeof BOARD_COLUMNS;
/**
 * The columns from left to right. An agent moves its card anywhere but Done:
 * it hands its work over for review, and a person says it is done.
 */
export const BOARD_COLUMN_ORDER = Object.keys(BOARD_COLUMNS) as BoardColumn[];

export const BOARD_LIMITS = {
	titleLength: 200,
	briefLength: 8000,
	/** A note, a question, or an answer. */
	noteLength: 4000,
	/** How much of a brief the board shows on a card. */
	previewLength: 240,
	/** Cards a board holds outside Done. */
	openCards: 500,
	/** Done cards the board lists, latest first. */
	doneShown: 50,
	/** Entries a card's activity keeps; the oldest make room for new ones. */
	activity: 200,
	/** How long a claim lasts after the agent that holds it last acted on the card. */
	claimMinutes: 30,
	/** What a card asks to have decided. */
	decisionQuestionLength: 3000,
	/** Decisions one card may have waiting at once. */
	pendingDecisions: 5,
	/** Decisions a card lists, latest first. */
	decisionsListed: 50,
	/** Loop runs about a card that it lists, latest first. */
	loopRunsListed: 50,
	/** A note kept in a decision's case, which the card never shows. */
	caseNoteLength: 2000,
	/** The link an agent gives to the run it works a card in. */
	runLength: 500,
	/** The link to a coding card's pull request. */
	prLength: 500,
	/** Characters of unified diff a coding card keeps. */
	diffLength: 200_000,
	/** Files one diff may touch. */
	diffFiles: 300,
	/** The dashboard starts a file with more lines than this collapsed. */
	diffFileLines: 400,
	/** Lines of diff the dashboard shows before it asks to show more. */
	diffShownLines: 2000,
	/** Tags one card may have. */
	tags: 10,
	/** One tag. */
	tagLength: 32,
} as const;
/** The decision key a card's decision is routed by when it names none. */
export const BOARD_DECISION_KEY = "card-decision";

/**
 * A person or an agent, with the name it had when it acted. `system` is the
 * gateway acting for a loop: it creates and moves loop cards, and is never an
 * assignee.
 */
export type BoardActor = {
	kind: "user" | "agent" | "system";
	id: string;
	name: string;
};
/** Someone a card can be given to, or a thread can mention. */
export type BoardAssigneeRef = { kind: "user" | "agent"; id: string };
/** A person or an agent: who can hold a card. */
export type BoardMember = BoardActor & { kind: "user" | "agent" };

/**
 * An agent's hold on a card it is working on, so two agents never work the
 * same card. `expiresAt` is null while the card waits on a person or a review:
 * the agent cannot lose a card for the time someone else takes.
 */
export type BoardClaim = {
	by: BoardActor;
	at: string;
	expiresAt: string | null;
};
/** What the agent working a card asked before it could go on. */
export type BoardQuestion = { text: string; by: BoardActor; at: string };

/**
 * Present on a card that follows a loop run. The run decides the card's
 * column, assignee, and claim: such a card is moved by the run, not by hand.
 */
export type BoardCardLoop = {
	loopId: string;
	loopName: string;
	runId: string;
	workId: string;
	workRevision: string;
	/** The run revision this card shows. A step command is made on it. */
	runRevision: number;
	status: "active" | "completed" | "failed" | "changes_requested";
	/** The current step; null once the run has ended. */
	step: {
		id: string;
		kind: "decision" | "action" | "task" | "verify";
		name: string;
		/** 1-based position, and the number of steps. */
		index: number;
		of: number;
		maxCostCents?: number;
	} | null;
	/** The organization case of the run's decision. */
	caseId: string | null;
	/** The latest `work:` evidence on the run, for the next step's assignee. */
	evidence?: string;
	/** Only to the actor that holds the step's claim: the provider idempotency key. */
	executionKey?: string;
};

export type BoardActivity = {
	at: string;
	by: BoardActor;
	type:
		| "created"
		| "edited"
		| "assigned"
		| "unassigned"
		| "claimed"
		| "moved"
		| "note"
		| "question"
		| "answer"
		/** Someone asked for a decision on the card. */
		| "decision"
		/** A decision asked on the card was made. */
		| "decided"
		/** A coding card's pull request was linked (`text` is its link) or unlinked. */
		| "linked"
		/** A coding card's diff was attached (`text` counts it) or removed. */
		| "diff";
	/** `moved`: where from and to. */
	from?: BoardColumn;
	to?: BoardColumn;
	/** `assigned`: to whom. */
	assignee?: BoardActor;
	/**
	 * `note`, `question`, `answer`, and a move's note: the words. `decision`:
	 * what was asked. `decided`: the reason given, when one was.
	 */
	text?: string;
	/** `decision` and `decided`: the organization case. */
	caseId?: string;
	/** `decided`: how it was decided. */
	outcome?: "approved" | "changes_requested";
	/**
	 * `decided`: the card's agent when the decision was made, which takes the
	 * card up again. Left out when no agent had the card, or the agent made
	 * the decision itself.
	 */
	handedTo?: BoardMember;
	/**
	 * The https link to the run the agent did this in, such as its session,
	 * when it named one.
	 */
	run?: string;
};

/** What a card is: any piece of work, or coding work that ends in a pull request. */
export const BOARD_CARD_KINDS = { task: "Task", code: "Coding task" } as const;
export type BoardCardKind = keyof typeof BOARD_CARD_KINDS;

/** A coding card's pull request, as whoever linked it gave it. */
export type BoardPullRequest = {
	/** An https link; a github.com pull request is normalised to its address. */
	url: string;
	/** `owner/name`, for a github.com pull request. */
	repo?: string;
	/** The pull request's number, for a github.com pull request. */
	number?: number;
	/** As reported by whoever linked it: the gateway never checks. */
	state?: "open" | "draft" | "merged" | "closed";
	/** Who linked it or last reported its state, and when. */
	by: BoardActor;
	at: string;
};
/** What a coding card's diff touches, counted when it was attached. */
export type BoardDiffStats = {
	files: number;
	additions: number;
	deletions: number;
	updatedAt: string;
	by: BoardActor;
};
/** A coding card's pull request and the counts of its diff. Never the diff. */
export type BoardCardCode = {
	pr: BoardPullRequest | null;
	diff: BoardDiffStats | null;
};
/** A coding card's diff, read on its own. */
export type BoardCardDiff = {
	diff: string;
	stats: BoardDiffStats;
	/** The card's revision the diff was read at. */
	revision: number;
};
/**
 * Links a coding card's pull request and attaches its diff. A field left out
 * is kept, and `null` clears it. `kind: "task"` makes it a card of any work
 * again, which clears both.
 */
export type SetBoardCardCodeRequest = {
	expectedRevision?: number;
	kind?: BoardCardKind;
	pr?: string | null;
	prState?: BoardPullRequest["state"] | null;
	/** A unified diff, as `git diff` prints it. */
	diff?: string | null;
	/** An agent: the https link to the run it does this in. */
	run?: string;
};

/** A card as the board lists it: everything but its brief and activity. */
export type BoardCardSummary = {
	/** `B-12`: the card's number in its workspace, which is never reused. */
	id: string;
	number: number;
	title: string;
	/** The start of the brief. */
	preview: string;
	column: BoardColumn;
	assignee: BoardMember | null;
	claim: BoardClaim | null;
	question: BoardQuestion | null;
	createdBy: BoardActor;
	createdAt: string;
	updatedAt: string;
	/** When the card entered its column. */
	movedAt: string;
	/** Goes up with every change. A change names the revision it was made on. */
	revision: number;
	/** The loop run the card follows, when it follows one. */
	loop?: BoardCardLoop;
	/** Left out on a card of any work: `task`. */
	kind?: BoardCardKind;
	/** A coding card's pull request and diff counts; only on one. */
	code?: BoardCardCode;
	/**
	 * Labels for finding the card, such as `bug` or `billing`, as
	 * `boardTags` writes them. Left out when the card has none.
	 */
	tags?: string[];
	/** Open threads about the card, counted when the board is read. */
	openThreads?: number;
	/**
	 * Decisions asked on the card that wait for their reviewer, counted when
	 * the card is read. The dashboard marks such a card as needing attention
	 * in whichever column it is.
	 */
	pendingDecisions?: number;
	/**
	 * Loop runs in progress about the card: those whose work id is the card's
	 * id. Counted when the card is read.
	 */
	loopRuns?: number;
};
export type BoardCard = BoardCardSummary & {
	brief: string;
	/** Oldest first. */
	activity: BoardActivity[];
	/** Earlier entries dropped to keep the latest `BOARD_LIMITS.activity`. */
	activityOmitted: number;
};

export type Board = {
	/** Every card outside Done by number, then the latest Done cards. */
	cards: BoardCardSummary[];
	/** Done cards the list leaves out. */
	doneOmitted: number;
	persistence: "mongodb" | "memory";
	/** Open threads, and those with messages the caller has not read. */
	threads?: { open: number; unread: number };
};

/** Someone a card can be given to. */
export type BoardAssignee = BoardMember & {
	/**
	 * False for an agent that lacks the grants to work a card (`mcp:read`,
	 * `mcp:call`, and `board:act`): it cannot be assigned one.
	 */
	canAct: boolean;
	/**
	 * False for an agent that lacks the grants to talk in threads (`mcp:read`,
	 * `mcp:call`, and `board:talk`): it cannot be mentioned. Always true for a
	 * person.
	 */
	canTalk: boolean;
	/**
	 * False for an agent that lacks the grants to read every card (`mcp:read`,
	 * `mcp:call`, and `board:read`): it reads only the cards assigned to it.
	 * Always true for a person.
	 */
	canRead: boolean;
	/**
	 * For an agent in a list: what wakes it when a card it is on changes.
	 * `webhook`: its webhook is sent each change. `listening`: an MCP client
	 * of its listened lately. `none`: it finds changes when it next asks.
	 */
	wake?: AgentWake;
};
export type BoardAssignees = { assignees: BoardAssignee[] };

export type CreateBoardCardRequest = {
	title: string;
	brief?: string;
	assignee?: BoardAssigneeRef | null;
	/** Left out for a card of any work. */
	kind?: BoardCardKind;
	/** A coding card's pull request link. */
	pr?: string;
	tags?: string[];
};
/**
 * Changes the fields named and keeps the rest. `assignee: null` unassigns.
 * `tags` replaces the card's tags; `[]` removes them all.
 */
export type UpdateBoardCardRequest = {
	expectedRevision: number;
	title?: string;
	brief?: string;
	assignee?: BoardAssigneeRef | null;
	tags?: string[];
};
export type MoveBoardCardRequest = {
	expectedRevision: number;
	column: BoardColumn;
	/** Why, for whoever reads the card next. */
	note?: string;
	/** An agent: the https link to the run it does this in. */
	run?: string;
	/** An agent moving its card to Needs you: what it needs to know. */
	question?: string;
	/** A loop card moved to In review: the `work:` reference to what was done. */
	evidence?: string;
	/** A loop card's action moved to In review: what it cost, in USD cents. */
	costCents?: number;
};
/** The verifier of a loop card records whether the work passed. */
export type VerifyBoardCardRequest = {
	expectedRevision: number;
	result: "pass" | "fail";
	evidence: string;
	note?: string;
};
export type AnswerBoardCardRequest = {
	expectedRevision: number;
	answer: string;
};
export type NoteBoardCardRequest = { text: string };

/**
 * What came of a decision after it was made, when an agent had the card: the
 * receipt of the handoff back to it. A notice that was delivered shows that
 * the agent's webhook took it, not that the agent took the work up again:
 * `resumed` is what the agent itself did on the card afterwards.
 */
export type BoardCardHandoff = {
	/** The card's agent when the decision was made. */
	to: BoardMember;
	/**
	 * How telling the agent went. `queued`: the notice waits to be sent, or
	 * for another try. `delivered`: its webhook accepted the notice at `at`.
	 * `failed`: the notice was given up on or called off. `none`: no webhook
	 * notice is on record, as for an agent whose webhook does not send board
	 * cards; it finds the card with `board_assignments`.
	 */
	notice: {
		status: "queued" | "delivered" | "failed" | "none";
		at: string | null;
	};
	/**
	 * The first thing the agent did on the card after the decision, with its
	 * own credential, or null while it has done nothing. `run` is the link to
	 * the run it works the card in, when it named one.
	 */
	resumed: {
		at: string;
		action: BoardActivity["type"];
		run: string | null;
	} | null;
};

/**
 * A decision asked on a card: an organization case about the card, routed to
 * whoever decides for the person or agent that asked. Everyone who reads the
 * card sees what was asked and how it was decided.
 */
export type BoardCardDecision = {
	/** The organization case, as `organization_read_case` and the Decisions tab take it. */
	caseId: string;
	/** `triage`: nobody is left to decide it until a workspace admin assigns a reviewer. */
	status: "open" | "triage" | "approved" | "changes_requested";
	decisionKey: string;
	question: string;
	askedBy: BoardMember;
	askedAt: string;
	/** Who it waits on; null in triage and once it is decided. */
	waitsOn: BoardMember | null;
	/** When it passes to the next reviewer on its route; null unless open. */
	deadline: string | null;
	outcome: {
		status: "approved" | "changes_requested";
		reason: string;
		by: BoardMember;
		at: string;
	} | null;
	/** For the caller: whether it is theirs to decide now. */
	canAct: boolean;
	/** For the caller: whether they may open the case itself, with its route and history. */
	canOpen: boolean;
	/** Once decided, when an agent had the card: how the card got back to it. */
	handoff?: BoardCardHandoff;
};
export type BoardCardDecisions = { decisions: BoardCardDecision[] };
export type AskBoardCardDecisionRequest = {
	expectedRevision: number;
	question: string;
	/** The organization rule that routes it. Default: `BOARD_DECISION_KEY`. */
	decisionKey?: string;
	/** Which of the asker's positions asks, when they hold several. */
	requesterPositionId?: string;
	/**
	 * What only those who may open the case should read. It is kept in the
	 * case and never shown on the card, unlike the question.
	 */
	note?: string;
};
/** The cards of the loop runs about a card, latest first. */
export type BoardCardLoopRuns = { runs: BoardCardSummary[] };

/**
 * Threads: conversations on the board between people and agents, about a
 * card or about the board itself. A card can have many, and anyone can be in
 * many at once.
 */
export const BOARD_THREAD_LIMITS = {
	subjectLength: 200,
	/** A message; the same as a note. */
	messageLength: 4000,
	/** Messages a thread holds. A full thread is resolved and a new one opened. */
	messages: 200,
	/** Open threads in a workspace, on one card, and opened by one agent. */
	openThreads: 200,
	openPerCard: 20,
	openPerAgent: 20,
	participants: 50,
	/** People and agents one message may mention. */
	mentions: 5,
	/** Agent messages in a row before a person must reply or continue the thread. */
	agentTurns: 20,
	/** Messages one agent may post to one thread in `agentWindowMinutes`. */
	agentMessagesPerWindow: 10,
	agentWindowMinutes: 10,
	/** How much of a message a thread list shows. */
	previewLength: 240,
	/** Messages one read returns at most. */
	readPage: 50,
	/** Threads one list returns at most, latest first. */
	listed: 300,
} as const;

export type BoardThreadMessage = {
	/** 1, 2, 3 within the thread. Order is by seq. */
	seq: number;
	at: string;
	by: BoardActor;
	text: string;
	/** Who the message is for. */
	mentions: BoardMember[];
	/** The seq this answers, for display. */
	replyTo?: number;
	/** The files sent with it. Left out when there are none. */
	files?: BoardFileRef[];
};
export type BoardThreadParticipant = BoardMember & {
	/** The latest seq that mentioned them; 0 when none has. */
	mentionedSeq: number;
};
export type BoardThreadSummary = {
	/** `T-7`: numbered per workspace, never reused. */
	id: string;
	number: number;
	/** The card it is about, or null for a thread on the board itself. */
	cardId: string | null;
	subject: string;
	status: "open" | "resolved";
	createdBy: BoardActor;
	createdAt: string;
	updatedAt: string;
	resolved: { by: BoardActor; at: string; note?: string } | null;
	participants: BoardThreadParticipant[];
	/** The seq of the latest message. */
	messageCount: number;
	lastMessage: {
		seq: number;
		at: string;
		by: BoardActor;
		preview: string;
	} | null;
	/** True when agents must wait for a person to reply or continue it. */
	paused: boolean;
	revision: number;
	/** For the caller: messages past its read cursor. */
	unread: number;
	/** For the caller: whether an unread message mentions it. */
	mentioned: boolean;
};
export type BoardThread = BoardThreadSummary & {
	/** Oldest first: every message, or the page a read asked for. */
	messages: BoardThreadMessage[];
};
export type BoardThreads = { threads: BoardThreadSummary[] };

export type OpenBoardThreadRequest = {
	subject: string;
	text: string;
	/** The card it is about; left out for a thread on the board. */
	card?: string;
	mention?: BoardAssigneeRef[];
	/** Ids of files the caller added, to send with the first message. */
	files?: string[];
};
export type PostBoardThreadMessageRequest = {
	/** May be empty when the message carries files. */
	text: string;
	mention?: BoardAssigneeRef[];
	replyTo?: number;
	/** Ids of files the caller added, to send with the message. */
	files?: string[];
};
export type ResolveBoardThreadRequest = { note?: string };
export type ReadBoardThreadRequest = { seq: number };

const THREAD_ID = /^T-([1-9]\d{0,8})$/i;
export function boardThreadId(number: number): string {
	return `T-${number}`;
}
/** The number in a thread id such as `T-7` or `t-7`, or null. */
export function boardThreadNumber(id: string): number | null {
	const match = THREAD_ID.exec(id.trim());
	return match ? Number(match[1]) : null;
}
/** A message as one line, for a thread list. */
export function boardThreadPreview(text: string): string {
	const flat = text.replace(/\s+/g, " ").trim();
	return flat.length > BOARD_THREAD_LIMITS.previewLength
		? `${flat.slice(0, BOARD_THREAD_LIMITS.previewLength - 1)}…`
		: flat;
}

const CARD_ID = /^B-([1-9]\d{0,8})$/i;
export function boardCardId(number: number): string {
	return `B-${number}`;
}
/** The number in a card id such as `B-12` or `b-12`, or null. */
export function boardCardNumber(id: string): number | null {
	const match = CARD_ID.exec(id.trim());
	return match ? Number(match[1]) : null;
}

/**
 * What is wrong with the link an agent gives to its run, or null. A run link
 * is an absolute https URL without a user name or password, so the dashboard
 * can show it as a link.
 */
export function boardRunProblem(value: unknown): string | null {
	const problem =
		"A run is the https link to it, such as the address of your session.";
	if (typeof value !== "string" || !value.trim()) return problem;
	if (value.trim().length > BOARD_LIMITS.runLength)
		return `A run link is at most ${BOARD_LIMITS.runLength} characters.`;
	let url: URL;
	try {
		url = new URL(value.trim());
	} catch {
		return problem;
	}
	if (url.protocol !== "https:" || url.username || url.password) return problem;
	return null;
}

/**
 * A tag as the board keeps it: lower case, with each run of spaces made one
 * hyphen, so `Needs Design` and `needs-design` are the same tag.
 */
export function boardTag(value: string): string {
	return value.trim().toLowerCase().replace(/\s+/g, "-");
}
const TAG = /^[\p{L}\p{N}][\p{L}\p{N}._/-]*$/u;
/** What is wrong with one tag, as `boardTag` writes it, or null. */
export function boardTagProblem(tag: string): string | null {
	if (!tag) return "A tag cannot be empty.";
	if (tag.length > BOARD_LIMITS.tagLength)
		return `A tag is at most ${BOARD_LIMITS.tagLength} characters.`;
	if (!TAG.test(tag))
		return "A tag starts with a letter or digit, and has only letters, digits, and . _ / -";
	return null;
}
/**
 * A card's tags as the board keeps them, in the order given without
 * repeats, or what is wrong with them.
 */
export function boardTags(
	values: unknown,
): { tags: string[] } | { problem: string } {
	if (!Array.isArray(values)) return { problem: "Tags are a list of words." };
	const tags: string[] = [];
	for (const value of values) {
		if (typeof value !== "string") return { problem: "A tag is a word." };
		const tag = boardTag(value);
		const problem = boardTagProblem(tag);
		if (problem) return { problem };
		if (!tags.includes(tag)) tags.push(tag);
	}
	if (tags.length > BOARD_LIMITS.tags)
		return { problem: `A card has at most ${BOARD_LIMITS.tags} tags.` };
	return { tags };
}

/** Whether a claim still holds its card at `now` (epoch milliseconds). */
export function boardClaimHeld(claim: BoardClaim | null, now: number): boolean {
	return (
		claim !== null &&
		(claim.expiresAt === null || Date.parse(claim.expiresAt) > now)
	);
}

/** The start of a brief as one line, for a card on the board. */
export function boardPreview(brief: string): string {
	const flat = brief.replace(/\s+/g, " ").trim();
	return flat.length > BOARD_LIMITS.previewLength
		? `${flat.slice(0, BOARD_LIMITS.previewLength - 1)}…`
		: flat;
}
