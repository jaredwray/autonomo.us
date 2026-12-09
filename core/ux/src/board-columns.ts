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
/** Whether a card waits on a person before its agent can go on. */
export const needsAttention = (card: Pick<BoardCardSummary, "column">) =>
	card.column === "needs_you";
