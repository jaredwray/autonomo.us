import { boardCardNumber, boardThreadNumber } from "@autonomo.us/common";

export type BoardTab = "cards" | "threads" | "loops" | "decisions";
/** The tabs of an open card. */
export const CARD_TABS = ["overview", "threads", "decisions", "loops"] as const;
export type CardTab = (typeof CARD_TABS)[number];

/**
 * The board keeps its tab, and the open card or thread, in the URL fragment
 * after the workspace, so a reload or a shared link lands on it:
 *   #/w/<workspace id>/board                 the cards
 *   #/w/<workspace id>/board/B-12            the cards with card B-12 open
 *   #/w/<workspace id>/board/B-12/threads    card B-12 on one of its tabs
 *   #/w/<workspace id>/board/B-12/threads/T-7  thread T-7, opened in its card
 *   #/w/<workspace id>/board/threads         the threads
 *   #/w/<workspace id>/board/threads/T-7     the threads with T-7 open
 *   #/w/<workspace id>/board/loops[/…]       loops, or one loop
 *   #/w/<workspace id>/board/decisions[/…]   decisions waiting on people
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

/** A board tab, or a thread on the Threads tab. */
export function boardTabHash(
	workspace: string,
	tab: BoardTab,
	thread: string | null = null,
) {
	const base = boardHash(workspace);
	if (tab === "cards") return base;
	return thread
		? `${base}/threads/${encodeURIComponent(thread)}`
		: `${base}/${tab}`;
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
	tab: BoardTab;
	/** The open card, as `B-12`. */
	card: string | null;
	/** The open card's tab. */
	cardTab: CardTab;
	/** The thread opened in the open card, as `T-7`. */
	cardThread: string | null;
	/** The open thread, as `T-7`. */
	thread: string | null;
	/** For Loops and Decisions: what follows the tab's name. */
	tail: string;
} {
	const [, first = "", second = "", third = ""] = rest.split("/");
	const none = { card: null, cardTab: "overview", cardThread: null } as const;
	const threadId = (segment: string) => {
		const number = boardThreadNumber(decode(segment));
		return number === null ? null : `T-${number}`;
	};
	if (first === "loops" || first === "decisions")
		return {
			...none,
			tab: first,
			thread: null,
			tail: rest.slice(first.length + 1),
		};
	if (first === "threads")
		return { ...none, tab: "threads", thread: threadId(second), tail: "" };
	const number = boardCardNumber(decode(first));
	if (number === null) return { ...none, tab: "cards", thread: null, tail: "" };
	const cardTab = CARD_TABS.find((tab) => tab === second) ?? "overview";
	return {
		tab: "cards",
		card: `B-${number}`,
		cardTab,
		cardThread: cardTab === "threads" ? threadId(third) : null,
		thread: null,
		tail: "",
	};
}

/** The card a route names (what follows `/board`), as `B-12`, or null. */
export function boardRouteCard(rest: string): string | null {
	return boardRoute(rest).card;
}
