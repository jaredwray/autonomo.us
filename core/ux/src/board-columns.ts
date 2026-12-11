import {
	BOARD_COLUMN_ORDER,
	type BoardCardSummary,
	type BoardColumn,
	boardClaimHeld,
} from "@autonomo.us/common";
import { ago } from "./dashboard-format.js";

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

/** Where a card stands, in the line under its assignee. */
export function cardStatus(card: BoardCardSummary, now: number): string {
	if (card.column === "needs_you")
		return card.question
			? `Asked ${ago(card.question.at, now)}`
			: `Waiting since ${ago(card.movedAt, now)}`;
	if (card.column === "in_review")
		return `In review since ${ago(card.movedAt, now)}`;
	if (card.column === "done")
		return card.loop?.status === "failed"
			? `Failed verification ${ago(card.movedAt, now)}`
			: `Done ${ago(card.movedAt, now)}`;
	if (card.column === "working") {
		if (!card.claim) return `Working since ${ago(card.movedAt, now)}`;
		return boardClaimHeld(card.claim, now) || !card.claim.expiresAt
			? `Claimed ${ago(card.claim.at, now)}`
			: `Hold lapsed ${ago(card.claim.expiresAt, now)}`;
	}
	return card.assignee?.kind === "agent"
		? "Assigned, not claimed yet"
		: `Added ${ago(card.createdAt, now)}`;
}
