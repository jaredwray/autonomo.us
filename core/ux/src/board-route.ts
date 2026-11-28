import { boardCardNumber } from "@autonomo.us/common";

/**
 * The board keeps the open card in the URL fragment, after the workspace, so
 * a reload or a shared link lands on it:
 *   #/w/<workspace id>/board          the board
 *   #/w/<workspace id>/board/B-12     the board with card B-12 open
 */
export function boardHash(workspace: string, card: string | null = null) {
	const base = `#/w/${encodeURIComponent(workspace)}/board`;
	return card ? `${base}/${encodeURIComponent(card)}` : base;
}

/** The card a route names (what follows `/board`), as `B-12`, or null. */
export function boardRouteCard(rest: string): string | null {
	const [, segment = ""] = rest.split("/");
	let id = segment;
	try {
		id = decodeURIComponent(segment);
	} catch {}
	const number = boardCardNumber(id);
	return number === null ? null : `B-${number}`;
}
