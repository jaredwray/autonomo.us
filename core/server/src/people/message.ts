import {
	budgetCoversText,
	budgetLimitText,
	type PersonMessage,
	type PersonNotice,
} from "@autonomo.us/common";
import { line } from "../agent-webhooks/delivery.js";

const ACTIONS = {
	create: "create",
	update: "update",
	append: "append to",
	delete: "delete",
} as const;

const utc = (at: string) => `${at.slice(0, 16).replace("T", " ")} UTC`;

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
		case "card.review":
		case "card.assigned": {
			const title = line(notice.title);
			const [state, body] = {
				"card.question": ["needs you", `${who} asks a question on "${title}".`],
				"card.review": [
					"is ready for review",
					`${who} moved "${title}" to In review.`,
				],
				"card.assigned": [
					"is assigned to you",
					`${who} assigned you "${title}".`,
				],
			}[notice.type];
			return {
				title: `${notice.cardId} ${state}`,
				body,
				url: `${base}/board/${notice.cardId}`,
				tag: `card:${workspaceId}:${notice.cardId}`,
				urgency: "high",
			};
		}
		case "thread.mentioned":
		case "thread.replied":
			return {
				title:
					notice.type === "thread.mentioned"
						? `${who} mentioned you`
						: `${who} replied`,
				body: `In the thread "${line(notice.subject)}" on ${notice.cardId ?? "the board"}.`,
				url: notice.cardId
					? `${base}/board/${notice.cardId}/threads/${notice.threadId}`
					: `${base}/board`,
				tag: `thread:${workspaceId}:${notice.threadId}`,
				urgency: "high",
			};
		case "decision.assigned":
		case "decision.unassigned": {
			const on = notice.cardId ? ` on ${notice.cardId}` : "";
			const mine = notice.type === "decision.assigned";
			return {
				title: `A decision waits for ${mine ? "you" : "an admin"}`,
				body: mine
					? `${who} asks you to decide${on}.`
					: `${who} asks for a decision${on}, and nobody can make it. Choose who decides.`,
				url: `${base}/board/decisions/cases/${encodeURIComponent(notice.caseId)}`,
				tag: `case:${notice.caseId}`,
				urgency: "high",
			};
		}
		case "proposal.waiting":
			return {
				title: "A proposal waits for an admin",
				body: `${who} proposes to ${ACTIONS[notice.action]} "${line(notice.title)}" in Synapse.`,
				url: `${base}/synapse/proposals`,
				tag: `proposals:${workspaceId}`,
				urgency: "normal",
			};
		case "budget.used_up":
			return {
				title: "A budget is used up",
				body: `${line(budgetCoversText(notice.covers))}: ${budgetLimitText(notice)}. It starts again at ${utc(notice.resetsAt)}.`,
				url: `${base}/models/policies`,
				tag: `budget:${notice.budgetId}`,
				urgency: "high",
			};
		case "agent.token_expiring":
			return {
				title: "An agent token ends soon",
				body: `The token of ${line(notice.name)} stops at ${utc(notice.expiresAt)}.`,
				url: `${base}/admin/agents/${encodeURIComponent(notice.agentId)}`,
				tag: `token:${notice.agentId}`,
				urgency: "normal",
			};
	}
}
