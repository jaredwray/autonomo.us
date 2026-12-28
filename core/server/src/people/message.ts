import type { PersonMessage, PersonNotice } from "@autonomo.us/common";
import { line } from "../agent-webhooks/delivery.js";

const ACTIONS = {
	create: "create",
	update: "update",
	append: "append to",
	delete: "delete",
} as const;

/**
 * What a person reads about a notice, and where a click goes. A lock screen
 * can show it, so it has names and titles, and never the words of a question,
 * a message, a note or a reason.
 */
export function personMessage(
	workspaceId: string,
	notice: PersonNotice,
): PersonMessage {
	const base = `#/w/${encodeURIComponent(workspaceId)}`;
	const who = line(notice.by.name) || "Someone";
	switch (notice.type) {
		case "card.question":
		case "card.assigned": {
			const asks = notice.type === "card.question";
			const title = line(notice.title);
			return {
				title: `${notice.cardId} ${asks ? "needs you" : "is assigned to you"}`,
				body: asks
					? `${who} asks a question on "${title}".`
					: `${who} assigned you "${title}".`,
				url: `${base}/board/${notice.cardId}`,
				tag: `card:${workspaceId}:${notice.cardId}`,
				urgency: "high",
			};
		}
		case "thread.mentioned":
			return {
				title: `${who} mentioned you`,
				body: `In the thread "${line(notice.subject)}" on ${notice.cardId ?? "the board"}.`,
				url: notice.cardId
					? `${base}/board/${notice.cardId}/threads/${notice.threadId}`
					: `${base}/board`,
				tag: `thread:${workspaceId}:${notice.threadId}`,
				urgency: "high",
			};
		case "decision.assigned":
			return {
				title: "A decision waits for you",
				body: `${who} asks you to decide${notice.cardId ? ` on ${notice.cardId}` : ""}.`,
				url: `${base}/board/decisions/cases/${encodeURIComponent(notice.caseId)}`,
				tag: `case:${notice.caseId}`,
				urgency: "high",
			};
		case "proposal.waiting":
			return {
				title: "A proposal waits for an admin",
				body: `${who} proposes to ${ACTIONS[notice.action]} "${line(notice.title)}" in Synapse.`,
				url: `${base}/synapse/proposals`,
				tag: `proposals:${workspaceId}`,
				urgency: "normal",
			};
	}
}
