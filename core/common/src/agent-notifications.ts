import type { AgentTokenPermission } from "./agent-tokens.js";
import type {
	AgentWakeEvent,
	AgentWebhookDisabledReason,
	AgentWebhookEventGroup,
	AgentWebhookStatus,
} from "./agent-webhooks.js";

/**
 * Agent notifications: what concerns an agent, kept for it whether or not
 * something wakes it. A webhook and an MCP client are told at once; the inbox
 * holds the same notices, and the agent reads them with `notifications_list`.
 */
export const AGENT_NOTIFICATION_LIMITS = {
	/** Notifications one read returns by default, and at most. */
	page: 50,
	maxPage: 100,
	/** Ids one call can mark as read. */
	ack: 100,
	/** How long the inbox keeps a notification. */
	retentionDays: 30,
} as const;

/**
 * How an agent is woken: by its webhook, or by an MCP client that listens for
 * its events. `none`: it hears only when it calls `notifications_list`.
 */
export type AgentWake = "webhook" | "listening" | "none";

/**
 * One notification. `data` is what a webhook POST lists for the same event:
 * where to look, never a message's text or a card's note.
 */
export type AgentNotification = {
	/** The same id that MCP Events gives the event. */
	id: string;
	name: AgentWakeEvent["type"];
	timestamp: string;
	data: Record<string, unknown>;
	read: boolean;
};

export type AgentNotifications = {
	notifications: AgentNotification[];
	/** How many the agent did not read, those in this answer included. */
	unread: number;
	hasMore: boolean;
};

/** How an agent hears of what concerns it, and what is missing. */
export type AgentNotificationStatus = {
	wake: AgentWake;
	webhook: null | {
		status: AgentWebhookStatus;
		disabledReason: AgentWebhookDisabledReason | null;
		/** Only the host: the path of a webhook URL can hold a secret. */
		host: string;
		events: AgentWebhookEventGroup[];
		/** The grants the agent lacks to be sent a group its webhook chose. */
		unheard: Partial<Record<AgentWebhookEventGroup, AgentTokenPermission[]>>;
		lastDeliveryAt: string | null;
		lastError: string | null;
		pendingEvents: number;
		/** True when the agent set the URL itself. */
		managedByAgent: boolean;
	};
	/** MCP Events. `offered` is false on a deployment without them. */
	events: {
		offered: boolean;
		listening: boolean;
		/** Until when the gateway records events for a client, or null. */
		listenUntil: string | null;
		/** Callback URLs that its MCP clients subscribed. */
		subscriptions: number;
	};
	inbox: { unread: number; oldestUnreadAt: string | null };
	/** Those of the grants for board work and threads that the agent lacks. */
	missingGrants: AgentTokenPermission[];
	/** Whether the agent can set, pause, and test its webhook itself. */
	canManageWebhook: boolean;
	/** What to do next, one sentence each. */
	advice: string[];
};
