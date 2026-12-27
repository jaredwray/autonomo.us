import {
	AGENT_NOTIFICATION_LIMITS,
	type AgentNotification,
	type AgentNotifications,
	type AgentWakeEvent,
} from "@autonomo.us/common";
import { mayHear } from "../agent-webhooks/state.js";
import type { AgentNotice } from "../agent-webhooks/webhooks.js";
import { eventId, isCatalogEvent, occurrence } from "../mcp-events/catalog.js";
import type {
	InboxAbout,
	InboxFilter,
	InboxItem,
	InboxRepository,
} from "./inbox-repository.js";

/** Whose inbox it is, with the grants the agent holds now. */
export type InboxOwner = {
	workspaceId: string;
	agentId: string;
	permissions: readonly string[];
};
export type InboxOptions = {
	repository: InboxRepository;
	/** Whether a notice still holds when it is read. Without it, each one does. */
	mayDeliver?(
		workspaceId: string,
		agentId: string,
		event: AgentWakeEvent,
	): Promise<boolean>;
	now?: () => number;
};

const L = AGENT_NOTIFICATION_LIMITS;
/** Notices that no longer hold are skipped, so a read looks past a page. */
const LOOK_AHEAD = 3;

/**
 * What was sent to each agent by name, kept until the agent reads it. It is
 * the same for an agent with a webhook, one with an MCP client that listens,
 * and one with neither. A read checks each notice again, as a webhook does
 * before a POST: the agent's grants, and whether what it says is still true.
 */
export class AgentInbox {
	private readonly now: () => number;
	constructor(private readonly options: InboxOptions) {
		this.now = options.now ?? Date.now;
	}

	/**
	 * Keeps a notice, once. One whose `unless` is in the inbox says nothing
	 * new, and a webhook's test is not about anything.
	 */
	async record(
		workspaceId: string,
		agentId: string,
		{ event, key, unless }: AgentNotice,
	): Promise<void> {
		if (!isCatalogEvent(event)) return;
		const { repository } = this.options;
		if (unless && (await repository.has(agentId, eventId(agentId, unless))))
			return;
		await repository.insert({
			workspaceId,
			agentId,
			eventId: eventId(agentId, key),
			event,
			recordedAt: this.now(),
			readAt: null,
		});
	}

	private async holds(owner: InboxOwner, item: InboxItem): Promise<boolean> {
		return (
			item.workspaceId === owner.workspaceId &&
			mayHear(item.event, owner.permissions) &&
			((await this.options.mayDeliver?.(
				owner.workspaceId,
				owner.agentId,
				item.event,
			)) ??
				true)
		);
	}

	/**
	 * Marks the notices in `ack` as read, then returns the ones the agent did
	 * not read, oldest first; or, with `unread` false, the latest ones. What
	 * is returned stays unread, so an answer that is lost loses nothing.
	 */
	async list(
		owner: InboxOwner,
		query: InboxAbout & {
			ack?: readonly string[];
			unread?: boolean;
			limit?: number;
		},
	): Promise<AgentNotifications> {
		const { repository } = this.options;
		const { agentId } = owner;
		const { ack, cardId, threadId } = query;
		if (ack?.length)
			await repository.markRead(
				agentId,
				{ ids: ack.slice(0, L.ack) },
				this.now(),
			);
		const unread = query.unread ?? true;
		const limit = Math.min(Math.max(1, query.limit ?? L.page), L.maxPage);
		const found = await repository.list(agentId, {
			unread,
			cardId,
			threadId,
			limit: limit * LOOK_AHEAD,
		});
		const kept: InboxItem[] = [];
		const stale: string[] = [];
		let looked = 0;
		// A page and one more at a time, since each check can read the board.
		while (looked < found.length && kept.length <= limit) {
			const next = found.slice(looked, looked + limit + 1);
			const checks = await Promise.all(
				next.map((item) => this.holds(owner, item)),
			);
			next.forEach((item, index) => {
				if (checks[index]) kept.push(item);
				else if (item.readAt === null) stale.push(item.eventId);
			});
			looked += next.length;
		}
		if (stale.length)
			await repository.markRead(agentId, { ids: stale }, this.now());
		const page = kept.slice(0, limit);
		if (!unread) page.reverse();
		return {
			notifications: page.map(({ eventId: id, event, readAt }) => {
				const { name, timestamp, data } = occurrence(id, event);
				return {
					id,
					name: name as AgentNotification["name"],
					timestamp,
					data,
					read: readAt !== null,
				};
			}),
			unread: (await repository.unread(agentId)).count,
			hasMore: kept.length > limit || found.length === limit * LOOK_AHEAD,
		};
	}

	/** Marks what the agent has seen another way, such as by reading the card. */
	async markRead(agentId: string, filter: InboxFilter): Promise<void> {
		await this.options.repository.markRead(agentId, filter, this.now());
	}

	unread(agentId: string): Promise<{ count: number; oldest: number | null }> {
		return this.options.repository.unread(agentId);
	}
}
