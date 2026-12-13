import { loopsRequest } from "./api.js";
import { useOrgRead } from "./organization-state.js";

/**
 * A loop's page on the board: `#/w/<id>/board/loops/<loop>/…`, or a decision's
 * page, `#/w/<id>/board/decisions/cases/<case>`, when the first segment is
 * `decisions`.
 */
export function loopLink(workspace: string, ...segments: string[]) {
	const board = `#/w/${encodeURIComponent(workspace)}/board`;
	const [first, ...rest] = segments;
	if (first === "decisions")
		return [`${board}/decisions`, ...rest.map(encodeURIComponent)].join("/");
	return [`${board}/loops`, ...segments.map(encodeURIComponent)].join("/");
}

export function useLoopRead<T>(
	workspace: string,
	path: string | null,
	revision: number,
	live = false,
) {
	return useOrgRead<T>(workspace, path, revision, loopsRequest, live);
}

export const percentNumber = new Intl.NumberFormat(undefined, {
	maximumFractionDigits: 2,
});
export const countNumber = new Intl.NumberFormat();

export function observedTime(timestamp: string) {
	return new Date(timestamp).toLocaleString(undefined, {
		month: "short",
		day: "numeric",
		hour: "numeric",
		minute: "2-digit",
	});
}
