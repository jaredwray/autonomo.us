import {
	AGENT_NOTIFICATION_LIMITS,
	type AgentNotificationStatus,
	boardCardNumber,
	boardThreadNumber,
} from "@autonomo.us/common";
import {
	type McpAgent,
	type McpToolSet,
	type PropertySchema,
	requireGrant,
	schema,
} from "../mcp/server.js";
import { ServiceError } from "../service-error.js";
import type { AgentInbox, InboxOwner } from "./inbox.js";

const L = AGENT_NOTIFICATION_LIMITS;

const owner = (agent: McpAgent): InboxOwner => ({
	workspaceId: agent.workspace.id,
	agentId: agent.actor.id,
	permissions: agent.token.permissions,
});
const id = (description: string): PropertySchema => ({
	type: "string",
	description,
	minLength: 3,
	maxLength: 12,
});

/** The id as events write it, so `b-12` finds what `B-12` does. */
function named(
	value: unknown,
	prefix: "B" | "T",
	numberOf: (id: string) => number | null,
): string | undefined {
	if (value === undefined) return undefined;
	const number = numberOf(String(value));
	if (number === null)
		throw new ServiceError(
			prefix === "B"
				? "card is a card's id, such as B-12."
				: "thread is a thread's id, such as T-7.",
		);
	return `${prefix}-${number}`;
}

/**
 * An agent's own notifications. Every agent that may call a tool has these:
 * a notice that its grants do not cover is left out when it is read.
 */
export function notificationsToolSet(
	inbox: Pick<AgentInbox, "list">,
	status: (owner: InboxOwner) => Promise<AgentNotificationStatus>,
): McpToolSet {
	return {
		instructions:
			"You are told of each change that someone else makes to a card that you are on and to a thread that you are in. You are on a card when it is assigned to you, or when you are in an open thread on it and hold board:read. Call notifications_list when you start, after you reconnect, and when a wake-up says that updates did not fit. A notification asks nothing of you by itself: act only when it bears on your work. Call notifications_status to see how you are woken.",
		tools: [
			{
				name: "notifications_list",
				description:
					"List what happened that concerns you and that you did not read, oldest first: changes to the cards you are on and the threads you are in, decisions, and proposals. Each notification says what happened and where, never the content: read the card with board_read or the thread with board_thread_read. A read of a card marks its notifications as read, and so does a read of a thread to its end. Give the ids of the others in ack on your next call. Pass unread false for the latest notifications, read or not.",
				inputSchema: schema({
					ack: {
						type: "array",
						description:
							"Ids of notifications that you handled. They are marked as read before the list is made.",
						maxItems: L.ack,
						items: { type: "string" },
					},
					card: id("Only the notifications about this card, such as B-12."),
					thread: id("Only the notifications about this thread, such as T-7."),
					unread: {
						type: "boolean",
						description:
							"False lists the latest notifications, read or not. True by default.",
					},
					limit: {
						type: "integer",
						minimum: 1,
						maximum: L.maxPage,
						description: `At most this many notifications; ${L.page} by default.`,
					},
				}),
			},
			{
				name: "notifications_status",
				description:
					"See how you are woken: your webhook, your MCP event clients, the count of unread notifications, the grants you lack, and what to do next.",
				inputSchema: schema({}),
			},
		],
		handlers: {
			notifications_list: async (agent, args) => {
				requireGrant(agent, "mcp:read");
				return inbox.list(owner(agent), {
					ack: args.ack as string[] | undefined,
					cardId: named(args.card, "B", boardCardNumber),
					threadId: named(args.thread, "T", boardThreadNumber),
					unread: args.unread as boolean | undefined,
					limit: args.limit as number | undefined,
				});
			},
			notifications_status: async (agent) => {
				requireGrant(agent, "mcp:read");
				return status(owner(agent));
			},
		},
	};
}
