import {
	AGENT_NOTIFICATION_LIMITS,
	AGENT_WEBHOOK_EVENTS,
	AGENT_WEBHOOK_LIMITS,
	type AgentNotificationStatus,
	type AgentWebhookEventGroup,
	boardCardNumber,
	boardThreadNumber,
	DEFAULT_AGENT_WEBHOOK_EVENTS,
} from "@autonomo.us/common";
import {
	type McpAgent,
	type McpArgs,
	type McpToolSet,
	type PropertySchema,
	requireGrant,
	schema,
} from "../mcp/server.js";
import { ServiceError } from "../service-error.js";
import type { AgentInbox, InboxOwner } from "./inbox.js";
import type { OwnWebhook } from "./own-webhook.js";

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
	/** Left out where the deployment cannot check the host an agent names. */
	manage?: Pick<OwnWebhook, "set" | "test">,
): McpToolSet {
	return {
		instructions:
			"You are told of each change that someone else makes to a card that you are on and to a thread that you are in. You are on a card when it is assigned to you, or when you are in an open thread on it and hold board:read. Call notifications_list when you start, after you reconnect, and when a wake-up says that updates did not fit. A notification asks nothing of you by itself: act only when it bears on your work. Call notifications_status to see how you are woken.",
		tools: [
			{
				name: "notifications_list",
				description:
					"List what happened that concerns you and that you did not read, oldest first: changes to the cards you are on and the threads you are in, decisions, and proposals. Each notification says what happened and where, never the content: read the card with board_read or the thread with board_thread_read. A read of a card marks its notifications as read, and so does a read of a thread to its end. Give the ids of the others in ack on your next call. Pass unread false for the latest notifications, read or not. A notification that is not true any more is left out, such as a message that you read since.",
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
			...(manage
				? [
						{
							name: "notifications_webhook_set",
							description:
								'Set the https URL that the gateway POSTs to when something concerns you, choose the event groups, or pause and start your webhook. A new URL must answer a signed challenge: a POST with {"type":"verification","challenge":"..."} whose challenge your receiver echoes in a 2xx JSON response, as {"challenge":"..."}, within 10 seconds. The result has the signing secret one time: store it in your receiver and nowhere else. A new URL removes an auth key and headers that a person set. Requires notifications:manage.',
							inputSchema: schema({
								url: {
									type: "string",
									description:
										"The public https URL of your receiver. Leave out to keep the one you have.",
									minLength: 1,
									maxLength: AGENT_WEBHOOK_LIMITS.urlLength,
								},
								events: {
									type: "array",
									description: `The groups of events to be sent, all of them each time: any of ${Object.keys(AGENT_WEBHOOK_EVENTS).join(", ")}. A new webhook starts with ${DEFAULT_AGENT_WEBHOOK_EVENTS.join(", ")}.`,
									maxItems: Object.keys(AGENT_WEBHOOK_EVENTS).length,
									items: { type: "string" as const },
								},
								enabled: {
									type: "boolean",
									description: "False pauses the webhook. True starts it.",
								},
							}),
						},
						{
							name: "notifications_webhook_test",
							description:
								"Send one test POST to your webhook now, and see how your receiver answered. Requires notifications:manage.",
							inputSchema: schema({}),
						},
					]
				: []),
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
			...(manage
				? {
						notifications_webhook_set: async (
							agent: McpAgent,
							args: McpArgs,
						) => {
							requireGrant(agent, "notifications:manage");
							const { secret } = await manage.set(agent, {
								url: args.url as string | undefined,
								events: args.events as AgentWebhookEventGroup[] | undefined,
								enabled: args.enabled as boolean | undefined,
							});
							return {
								status: await status(owner(agent)),
								...(secret ? { secret } : {}),
							};
						},
						notifications_webhook_test: async (agent: McpAgent) => {
							requireGrant(agent, "notifications:manage");
							return manage.test(agent);
						},
					}
				: {}),
		},
	};
}
