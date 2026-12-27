import {
	AGENT_TOKEN_PERMISSIONS,
	AGENT_WEBHOOK_EVENTS,
	type AgentNotificationStatus,
	type AgentTokenPermission,
	type AgentWake,
	type AgentWebhook,
	DEFAULT_AGENT_WEBHOOK_EVENTS,
	missingAgentWebhookGrants,
	RECOMMENDED_AGENT_PERMISSIONS,
} from "@autonomo.us/common";
import type { AgentWebhooks } from "../agent-webhooks/webhooks.js";
import type { McpEvents } from "../mcp-events/events.js";
import type { AgentInbox, InboxOwner } from "./inbox.js";

export type StatusSources = {
	webhooks: Pick<AgentWebhooks, "get">;
	/** Left out where the deployment offers no MCP Events. */
	events?: Pick<McpEvents, "status">;
	inbox: Pick<AgentInbox, "unread">;
	/** Whether this deployment lets an agent manage its own webhook. */
	selfService: boolean;
};

const iso = (ms: number | null) =>
	ms === null ? null : new Date(ms).toISOString();
const sentenceList = (items: readonly string[]) =>
	items.length < 2
		? items.join("")
		: `${items.slice(0, -1).join(", ")} and ${items.at(-1)}`;

/** One of these, as a sentence. */
const sentenceOr = (items: readonly string[]) => {
	const text = items.join(", or ");
	return `${text[0].toUpperCase()}${text.slice(1)}.`;
};

/** What stopped a webhook, for the agent it wakes. */
function stopped({ status, disabledReason }: AgentWebhook): string {
	if (status === "paused") return "paused";
	switch (disabledReason) {
		case "failures":
			return "disabled: too many POSTs in a row failed";
		case "gone":
			return "disabled: its receiver answered 410 Gone";
		default:
			return "disabled";
	}
}

/**
 * How an agent hears of what concerns it, for the agent itself and for the
 * dashboard. It names the webhook's host only: a path can hold a secret.
 */
export async function notificationStatus(
	{ webhooks, events, inbox, selfService }: StatusSources,
	{ workspaceId, agentId, permissions }: InboxOwner,
): Promise<AgentNotificationStatus> {
	const [webhook, clients, { count, oldest }] = await Promise.all([
		webhooks.get(workspaceId, agentId),
		events?.status(agentId),
		inbox.unread(agentId),
	]);
	const listening =
		!!clients && (clients.listenUntil !== null || clients.subscriptions > 0);
	const wake: AgentWake =
		webhook?.status === "active" ? "webhook" : listening ? "listening" : "none";
	const missingGrants = RECOMMENDED_AGENT_PERMISSIONS.filter(
		(grant) => !permissions.includes(grant),
	);
	const canManageWebhook =
		selfService && permissions.includes("notifications:manage");
	const unheard: Partial<Record<string, AgentTokenPermission[]>> = {};
	for (const group of webhook?.events ?? []) {
		const missing = missingAgentWebhookGrants(group, permissions);
		if (missing.length) unheard[group] = missing;
	}
	const unchosen = webhook
		? DEFAULT_AGENT_WEBHOOK_EVENTS.filter(
				(group) =>
					!webhook.events.includes(group) &&
					!missingAgentWebhookGrants(group, permissions).length,
			)
		: [];

	const advice: string[] = [];
	if (missingGrants.length)
		advice.push(
			`You do not have ${sentenceList(missingGrants.map((grant) => `${AGENT_TOKEN_PERMISSIONS[grant]} (${grant})`))}. A workspace admin adds grants in Admin, Agents.`,
		);
	if (webhook && webhook.status !== "active")
		advice.push(
			`Your webhook is ${stopped(webhook)}. ${canManageWebhook ? "Call notifications_webhook_set with enabled true." : "A workspace admin starts it again in Admin, Agents."}`,
		);
	if (wake === "none")
		advice.push(
			`Nothing wakes you. You hear of changes only when you call notifications_list. ${sentenceOr(
				[
					...(events
						? ["open events/stream with the name agent.notified"]
						: []),
					canManageWebhook
						? "call notifications_webhook_set with the https URL of your receiver"
						: "ask a workspace admin to add a webhook",
				],
			)}`,
		);
	if (unchosen.length)
		advice.push(
			`Your webhook did not choose ${sentenceList(unchosen.map((group) => `${AGENT_WEBHOOK_EVENTS[group]} (${group})`))}.`,
		);

	return {
		wake,
		webhook: webhook && {
			status: webhook.status,
			disabledReason: webhook.disabledReason,
			host: new URL(webhook.url).host,
			events: webhook.events,
			unheard,
			lastDeliveryAt: webhook.lastDeliveryAt,
			lastError: webhook.lastError,
			pendingEvents: webhook.pendingEvents,
			managedByAgent: webhook.managedByAgent,
		},
		events: {
			offered: !!events,
			listening,
			listenUntil: iso(clients?.listenUntil ?? null),
			subscriptions: clients?.subscriptions ?? 0,
		},
		inbox: { unread: count, oldestUnreadAt: iso(oldest) },
		missingGrants,
		canManageWebhook,
		advice,
	};
}
