import {
	BOARD_COLUMN_ORDER,
	type BoardCardSummary,
	type BoardColumn,
} from "@autonomo.us/common";

/**
 * A card waiting on a person stays with the work in progress: the board has no
 * column for it. It shows in Working with its question, and the "Needs
 * attention" toggle narrows the board to such cards.
 */
export const shownColumn = (
	card: Pick<BoardCardSummary, "column">,
): BoardColumn => (card.column === "needs_you" ? "working" : card.column);
/** The board's columns from left to right. */
export const BOARD_VIEW_COLUMNS = BOARD_COLUMN_ORDER.filter(
	(column) => column !== "needs_you",
);
/**
 * The decisions a card waits on: those asked on it, and the one its loop run
 * waits for.
 */
export const decisionsWaiting = (
	card: Pick<BoardCardSummary, "pendingDecisions" | "loop">,
) =>
	(card.pendingDecisions ?? 0) +
	(card.loop?.status === "active" && card.loop.step?.kind === "decision"
		? 1
		: 0);
/**
 * Whether a card waits on a person: its agent asked a question, or a decision
 * asked on it has not been made. The second leaves the card in its column.
 */
export const needsAttention = (
	card: Pick<BoardCardSummary, "column" | "pendingDecisions">,
) => card.column === "needs_you" || (card.pendingDecisions ?? 0) > 0;
