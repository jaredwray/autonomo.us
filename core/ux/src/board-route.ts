import { boardCardNumber, boardThreadNumber } from "@autonomo.us/common";

/** The tabs of an open card. */
export const CARD_TABS = [
	"overview",
	"code",
	"threads",
	"decisions",
	"loops",
] as const;
export type CardTab = (typeof CARD_TABS)[number];

/**
 * The board keeps the open card, a loop, or a decision in the URL fragment
 * after the workspace, so a reload or a shared link lands on it:
 *   #/w/<workspace id>/board                 the cards
 *   #/w/<workspace id>/board/B-12            the cards with card B-12 open
 *   #/w/<workspace id>/board/B-12/threads    card B-12 on one of its tabs
 *   #/w/<workspace id>/board/B-12/threads/T-7  thread T-7, opened in its card
 *   #/w/<workspace id>/board/loops/<loop>[/…]  one loop, on its own page
 *   #/w/<workspace id>/board/decisions/cases/<case>  one decision, made there
 * Anything else shows the cards.
 */
export function boardHash(workspace: string, card: string | null = null) {
	const base = `#/w/${encodeURIComponent(workspace)}/board`;
	return card ? `${base}/${encodeURIComponent(card)}` : base;
}

/** An open card on one of its tabs, or one of its threads opened in it. */
export function boardCardHash(
	workspace: string,
	card: string,
	tab: CardTab = "overview",
	thread: string | null = null,
) {
	const base = boardHash(workspace, card);
	if (thread) return `${base}/threads/${encodeURIComponent(thread)}`;
	return tab === "overview" ? base : `${base}/${tab}`;
}

const decode = (segment: string) => {
	try {
		return decodeURIComponent(segment);
	} catch {
		return segment;
	}
};

/** What a route (what follows `/board`) shows. */
export function boardRoute(rest: string): {
	/** The open card, as `B-12`. */
	card: string | null;
	/** The open card's tab. */
	cardTab: CardTab;
	/** The thread opened in the open card, as `T-7`. */
	cardThread: string | null;
	/** The loop on its own page: what follows `/loops`, as `/<loop>/workflow`. */
	loop: string | null;
	/** The decision case on its own page. */
	decision: string | null;
} {
	const [, first = "", second = "", third = ""] = rest.split("/");
	const none = {
		card: null,
		cardTab: "overview",
		cardThread: null,
		loop: null,
		decision: null,
	} as const;
	if (first === "loops")
		return second ? { ...none, loop: rest.slice("/loops".length) } : none;
	if (first === "decisions")
		return second === "cases" && third
			? { ...none, decision: decode(third) }
			: none;
	const number = boardCardNumber(decode(first));
	if (number === null) return none;
	const cardTab = CARD_TABS.find((tab) => tab === second) ?? "overview";
	const thread =
		cardTab === "threads" ? boardThreadNumber(decode(third)) : null;
	return {
		...none,
		card: `B-${number}`,
		cardTab,
		cardThread: thread === null ? null : `T-${thread}`,
	};
}

/** The card a route names (what follows `/board`), as `B-12`, or null. */
export function boardRouteCard(rest: string): string | null {
	return boardRoute(rest).card;
}
