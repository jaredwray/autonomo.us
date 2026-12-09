import { adminHash } from "./admin-route.js";

/**
 * Agents is a tab of Admin. It keeps the open agent in the URL fragment,
 * after the tab:
 *   #/w/<workspace id>/admin/agents               the list
 *   #/w/<workspace id>/admin/agents/<agent id>    one agent
 * A link from when Agents was a view of its own (`.../agents/<id>`), or from
 * before the views were merged (`.../bots/<id>`), names the same agent.
 */
export type AgentsRoute = { id: string | null };

const ID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

export function parseAgentsRoute(hash: string): AgentsRoute {
	const parts = hash
		.replace(/^#\/?/, "")
		.replace(/^w\/[^/]+\//, "")
		.split("/");
	if (parts[0] === "admin") parts.shift();
	return {
		id:
			(parts[0] === "agents" || parts[0] === "bots") && ID.test(parts[1] ?? "")
				? parts[1].toLowerCase()
				: null,
	};
}

export function agentsHash(id: string | null): string {
	const base = adminHash("agents");
	return id ? `${base}/${encodeURIComponent(id)}` : base;
}

/** The fragment of an app's sign-in that waits for a decision, or null. */
export function signInRequestId(hash: string): string | null {
	return /^#\/authorize\/([A-Za-z0-9_-]{43})$/.exec(hash)?.[1] ?? null;
}
