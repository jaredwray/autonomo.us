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
} as const;

/** A person or an agent, with the name it had when it acted. */
export type BoardActor = { kind: "user" | "agent"; id: string; name: string };
export type BoardAssigneeRef = Pick<BoardActor, "kind" | "id">;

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
		| "answer";
	/** `moved`: where from and to. */
	from?: BoardColumn;
	to?: BoardColumn;
	/** `assigned`: to whom. */
	assignee?: BoardActor;
	/** `note`, `question`, `answer`, and a move's note: the words. */
	text?: string;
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
	assignee: BoardActor | null;
	claim: BoardClaim | null;
	question: BoardQuestion | null;
	createdBy: BoardActor;
	createdAt: string;
	updatedAt: string;
	/** When the card entered its column. */
	movedAt: string;
	/** Goes up with every change. A change names the revision it was made on. */
	revision: number;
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
};

/** Someone a card can be given to. */
export type BoardAssignee = BoardActor & {
	/**
	 * False for an agent that lacks the grants to work a card (`mcp:read`,
	 * `mcp:call`, and `board:act`): it cannot be assigned one.
	 */
	canAct: boolean;
};
export type BoardAssignees = { assignees: BoardAssignee[] };

export type CreateBoardCardRequest = {
	title: string;
	brief?: string;
	assignee?: BoardAssigneeRef | null;
};
/** Changes the fields named and keeps the rest. `assignee: null` unassigns. */
export type UpdateBoardCardRequest = {
	expectedRevision: number;
	title?: string;
	brief?: string;
	assignee?: BoardAssigneeRef | null;
};
export type MoveBoardCardRequest = {
	expectedRevision: number;
	column: BoardColumn;
	/** Why, for whoever reads the card next. */
	note?: string;
	/** An agent moving its card to Needs you: what it needs to know. */
	question?: string;
};
export type AnswerBoardCardRequest = {
	expectedRevision: number;
	answer: string;
};
export type NoteBoardCardRequest = { text: string };

const CARD_ID = /^B-([1-9]\d{0,8})$/i;
export function boardCardId(number: number): string {
	return `B-${number}`;
}
/** The number in a card id such as `B-12` or `b-12`, or null. */
export function boardCardNumber(id: string): number | null {
	const match = CARD_ID.exec(id.trim());
	return match ? Number(match[1]) : null;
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
