import { boardCardNumber, boardThreadNumber } from "@autonomo.us/common";

export type BoardTab = "cards" | "threads" | "loops" | "decisions";

/**
 * The board keeps its tab, and the open card or thread, in the URL fragment
 * after the workspace, so a reload or a shared link lands on it:
 *   #/w/<workspace id>/board                 the cards
 *   #/w/<workspace id>/board/B-12            the cards with card B-12 open
 *   #/w/<workspace id>/board/threads         the threads
 *   #/w/<workspace id>/board/threads/T-7     the threads with T-7 open
 *   #/w/<workspace id>/board/loops[/…]       loops, or one loop
 *   #/w/<workspace id>/board/decisions[/…]   decisions waiting on people
 */
export function boardHash(workspace: string, card: string | null = null) {
	const base = `#/w/${encodeURIComponent(workspace)}/board`;
	return card ? `${base}/${encodeURIComponent(card)}` : base;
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
	/** The open thread, as `T-7`. */
	thread: string | null;
	/** For Loops and Decisions: what follows the tab's name. */
	tail: string;
} {
	const [, first = "", second = ""] = rest.split("/");
	if (first === "loops" || first === "decisions")
		return {
			tab: first,
			card: null,
			thread: null,
			tail: rest.slice(first.length + 1),
		};
	if (first === "threads") {
		const number = boardThreadNumber(decode(second));
		return {
			tab: "threads",
			card: null,
			thread: number === null ? null : `T-${number}`,
			tail: "",
		};
	}
	const number = boardCardNumber(decode(first));
	return {
		tab: "cards",
		card: number === null ? null : `B-${number}`,
		thread: null,
		tail: "",
	};
}

/** The card a route names (what follows `/board`), as `B-12`, or null. */
export function boardRouteCard(rest: string): string | null {
	return boardRoute(rest).card;
}
