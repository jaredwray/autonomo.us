import { randomUUID } from "node:crypto";
import type {
	AgentWakeActor,
	AgentWakeEvent,
	AgentWakeScope,
	AgentWakeSpace,
} from "@autonomo.us/common";
import type { BudgetReached } from "../budgets/service.js";
import type { SynapseChange, SynapseFlagChange } from "../synapse/synapse.js";
import type { VideoJobRecord } from "../video/jobs.js";
import { mayHear } from "./state.js";
import type {
	AgentNotice,
	AgentNoticeFor,
	AgentWebhooks,
	WebhookAgent,
} from "./webhooks.js";

export type AppEventsOptions = {
	webhooks: Pick<AgentWebhooks, "notify" | "broadcast" | "onReminder">;
	/** An agent by id, or null when it is unknown or revoked. */
	agents: { find(agentId: string): Promise<WebhookAgent | null> };
	workspaces: { defaultWorkspaceId(): Promise<string> };
	/** A workspace's agents whose tokens work now. */
	active(
		workspaceId: string,
	): Promise<Array<{ id: string; permissions: readonly string[] }>>;
	now?: () => number;
};

/** What an agent's settings hold that an edit can change. */
export type AgentSettings = {
	name: string;
	description: string;
	permissions: readonly string[];
};
/**
 * A change to a card or a thread, as the board reports it: what those who
 * follow the whole board are told, and the agents it concerns directly.
 */
export type BoardChange = {
	event: BoardChangeEvent;
	key: string;
	own: ReadonlyArray<{
		agentId: string;
		/** What this agent is told instead of `event`. */
		event?: BoardChangeEvent;
		/** The key of the notice that already asked it to act on this change. */
		asked?: string;
	}>;
};
export type BoardChangeEvent = Unscoped<
	Extract<AgentWakeEvent, { type: "card.changed" | "thread.changed" }>
>;
type Unscoped<T> = T extends unknown ? Omit<T, "scope"> : never;
/** An event without its time, which `AppEvents` adds. */
type Timeless<T> = T extends unknown ? Omit<T, "at"> : never;
type Draft = Timeless<AgentWakeEvent>;

/** The default workspace's shared space; another's is `shared-<workspace id>`. */
const SHARED = "shared";
const sameActor = (
	actor: { kind: string; id: string },
	agentId: string,
): boolean => actor.kind === "agent" && actor.id === agentId;

/**
 * Everything in the app that an agent's webhook can report, besides proposal
 * decisions (see `AgentWebhooks`): each method takes what a service says
 * changed and tells the agents it concerns. An agent is never told about its
 * own doing. What happens in Synapse and the workspace reaches only agents
 * whose grants let them read it over MCP
 * (`readers`), so a webhook never tells an agent more than its credential
 * could; what happens to the agent itself reaches it whatever its grants.
 * Nothing here throws, since the change it reports has already happened. What
 * the caller tells again after a failure is the exception (`owed`).
 */
export class AppEvents {
	private readonly now: () => number;
	constructor(private readonly options: AppEventsOptions) {
		this.now = options.now ?? Date.now;
	}
	private at() {
		return new Date(this.now()).toISOString();
	}
	/** An event that happens once: nothing reports it a second time. */
	private once(event: Draft, at = this.at()) {
		return {
			event: { ...event, at } as AgentWakeEvent,
			key: `${event.type}:${randomUUID()}`,
		};
	}
	/**
	 * `notice`, for the agents whose grants let them hear the event it makes
	 * (`mayHear`). An agent that could not read what happened is not told,
	 * whatever its webhook chose.
	 */
	private readers(notice: AgentNoticeFor): AgentNoticeFor {
		return async (agentId) => {
			const made = await notice(agentId);
			if (!made) return null;
			const grants =
				(await this.options.agents.find(agentId))?.permissions ?? [];
			return mayHear(made.event, grants) ? made : null;
		};
	}
	/**
	 * Tells each agent, and throws when one could not be told. The caller tells
	 * them all again then, and those that were told ignore the same key.
	 */
	private async owed(
		workspaceId: string,
		agentIds: readonly string[],
		notice: AgentNoticeFor,
	): Promise<void> {
		const results = await Promise.allSettled(
			agentIds.map(async (agentId) => {
				const made = await notice(agentId);
				if (made)
					await this.options.webhooks.onReminder(workspaceId, agentId, made);
			}),
		);
		for (const result of results)
			if (result.status === "rejected") throw result.reason;
	}
	private async quietly(work: () => Promise<void>): Promise<void> {
		try {
			await work();
		} catch {
			// The change stands; a webhook that cannot hear of it must not undo it.
		}
	}

	// Synapse.

	/**
	 * A note was written or deleted, or notes were imported. A change in a
	 * workspace's shared space wakes that workspace's agents, one in the
	 * global space wakes every workspace's, and one in an agent's own space
	 * wakes that agent, unless it made the change itself.
	 */
	onSynapseChanged(change: SynapseChange): Promise<void> {
		return this.quietly(async () => {
			const { webhooks } = this.options;
			const draft = (space: AgentWakeSpace): Draft =>
				change.kind === "imported"
					? {
							type: "synapse.imported",
							space,
							created: change.created,
							updated: change.updated,
							by: change.actor,
						}
					: {
							type: `synapse.note_${change.kind}`,
							space,
							title: change.note.title,
							previousTitle: change.previousTitle,
							by: change.actor,
						};
			const notice = (space: AgentWakeSpace) =>
				this.readers((agentId) =>
					sameActor(change.actor, agentId)
						? null
						: {
								event: { ...draft(space), at: change.at } as AgentWakeEvent,
								key:
									change.kind === "imported"
										? `import:${change.space}:${randomUUID()}`
										: `note:${change.note.id}:${change.note.revision}:${change.kind}`,
							},
				);
			if (change.space === "global")
				return webhooks.broadcast(null, "shared-notes", notice("global"));
			if (change.space.startsWith("agent-")) {
				const agentId = change.space.slice("agent-".length);
				if (sameActor(change.actor, agentId)) return;
				// A bot the gateway runs has a space too, and no webhook.
				const agent = await this.options.agents.find(agentId);
				if (!agent) return;
				return webhooks.notify(
					agent.workspaceId ??
						(await this.options.workspaces.defaultWorkspaceId()),
					[agentId],
					notice("agent"),
				);
			}
			return webhooks.broadcast(
				await this.workspaceOf(change.space),
				"shared-notes",
				notice("shared"),
			);
		});
	}

	/** The workspace whose shared space this is. */
	private async workspaceOf(space: string): Promise<string> {
		return space === SHARED
			? this.options.workspaces.defaultWorkspaceId()
			: space.slice(`${SHARED}-`.length);
	}

	/**
	 * A flag about a workspace's shared space was filed, which its curators
	 * hear of, or settled, which the agent that filed it hears of.
	 */
	onFlag({ kind, flag, actor, at }: SynapseFlagChange): Promise<void> {
		return this.quietly(async () => {
			const { status } = flag;
			const about = {
				at,
				flagId: flag.id,
				kind: flag.kind,
				title: flag.title ?? null,
				by: actor,
			};
			const workspaceId = await this.workspaceOf(flag.space);
			const agentIds =
				kind === "filed"
					? (await this.options.active(workspaceId))
							.filter((agent) => agent.permissions.includes("synapse:curate"))
							.map((agent) => agent.id)
					: flag.author.kind === "agent"
						? [flag.author.id]
						: [];
			await this.options.webhooks.notify(
				workspaceId,
				agentIds,
				this.readers((agentId) => {
					if (sameActor(actor, agentId)) return null;
					const key = `flag:${flag.id}:${kind}`;
					if (kind === "filed")
						return { event: { type: "flag.filed", ...about }, key };
					return status === "resolved" || status === "dismissed"
						? { event: { type: "flag.settled", ...about, status }, key }
						: null;
				}),
			);
		});
	}

	/**
	 * A video ended, and the agent that started it did not see it end. Throws
	 * when the agent could not be told.
	 */
	async onVideoFinished(job: VideoJobRecord): Promise<void> {
		const { status, createdBy } = job;
		if (
			createdBy.kind !== "agent" ||
			(status !== "succeeded" && status !== "failed" && status !== "canceled")
		)
			return;
		await this.owed(
			job.workspaceId,
			[createdBy.id.replace(/^agent:/, "")],
			this.readers(() => ({
				event: {
					type: "video.finished",
					at: this.at(),
					jobId: job._id,
					status,
				},
				key: `video:${job._id}`,
			})),
		);
	}

	/**
	 * A budget reached a mark. Each agent that it limits hears of it. Throws
	 * when one of them could not be told.
	 */
	async onBudgetReached({
		workspaceId,
		policy,
		percent,
		resetsAt,
		key,
	}: BudgetReached): Promise<void> {
		const { covers, appliesTo } = policy;
		const event = {
			type: "budget.reached" as const,
			at: this.at(),
			budgetId: policy.id,
			covers: covers.kind,
			model: "model" in covers ? covers.model : null,
			limitUsd: policy.limitUsd,
			period: policy.period,
			percent,
			resetsAt,
		};
		await this.owed(
			workspaceId,
			appliesTo.kind === "agents"
				? appliesTo.agentIds
				: (await this.options.active(workspaceId)).map((agent) => agent.id),
			this.readers(() => ({ event, key: `budget:${key}` })),
		);
	}

	// The board.

	/**
	 * Someone changed a card or a thread. The agents it concerns hear of it as
	 * their own, and every agent that follows the whole board hears of it too,
	 * each once: both notices have one key. Who did it is not told.
	 */
	onBoardChanged(
		workspaceId: string,
		{ event, key, own }: BoardChange,
	): Promise<void> {
		const { webhooks } = this.options;
		const asked = new Map(own.map((agent) => [agent.agentId, agent.asked]));
		const notice = (
			agentId: string,
			scope: AgentWakeScope,
			told: BoardChangeEvent,
		): AgentNotice | null => {
			if (sameActor(told.by, agentId)) return null;
			const unless = asked.get(agentId);
			return {
				event: { ...told, scope } as AgentWakeEvent,
				key,
				...(unless ? { unless } : {}),
			};
		};
		return this.quietly(async () => {
			// First, so that an agent told both ways hears that it is its own.
			await Promise.all(
				own.map((agent) =>
					this.quietly(() =>
						webhooks.notify(
							workspaceId,
							[agent.agentId],
							this.readers((agentId) =>
								notice(agentId, "own", agent.event ?? event),
							),
						),
					),
				),
			);
			await webhooks.broadcast(
				workspaceId,
				"board-changes",
				this.readers((agentId) => notice(agentId, "board", event)),
			);
		});
	}

	// The agent itself.

	/** A workspace admin saved the agent's name, description, or grants. */
	onAgentUpdated(
		workspaceId: string,
		agentId: string,
		before: AgentSettings,
		after: AgentSettings,
		by: AgentWakeActor,
	): Promise<void> {
		return this.quietly(async () => {
			const changes: Array<"name" | "description"> = [];
			if (before.name !== after.name) changes.push("name");
			if (before.description !== after.description) changes.push("description");
			const added = after.permissions.filter(
				(id) => !before.permissions.includes(id),
			);
			const removed = before.permissions.filter(
				(id) => !after.permissions.includes(id),
			);
			const notify = (event: Draft) =>
				this.options.webhooks.notify(workspaceId, [agentId], () =>
					this.once(event),
				);
			if (changes.length)
				await notify({
					type: "agent.updated",
					changes,
					previousName: changes.includes("name") ? before.name : null,
					by,
				});
			if (added.length || removed.length)
				await notify({ type: "agent.permissions_changed", added, removed, by });
		});
	}

	/** The agent's token was rolled: whatever holds the old one must change it. */
	onAgentTokenRolled(
		workspaceId: string,
		agentId: string,
		previousValidUntil: string,
		by: AgentWakeActor,
	): Promise<void> {
		return this.quietly(() =>
			this.options.webhooks.notify(workspaceId, [agentId], () =>
				this.once({ type: "agent.token_rolled", previousValidUntil, by }),
			),
		);
	}

	/** An app signed in to the agent with OAuth, or was disconnected. */
	onAgentApp(
		workspaceId: string,
		agentId: string,
		change:
			| { kind: "connected"; app: string; approvedBy: string | null }
			| {
					kind: "disconnected";
					app: string;
					reason: string;
					by: string | null;
			  },
	): Promise<void> {
		return this.quietly(() =>
			this.options.webhooks.notify(workspaceId, [agentId], () =>
				this.once(
					change.kind === "connected"
						? {
								type: "agent.app_connected",
								app: change.app,
								approvedBy: change.approvedBy,
							}
						: {
								type: "agent.app_disconnected",
								app: change.app,
								reason: change.reason,
								by: change.by,
							},
				),
			),
		);
	}

	// The workspace.

	/**
	 * Tells every agent of the workspace that chose `group`, once each. Only
	 * agents that hold the grant to use what changed are told (`mayHear`).
	 */
	private toWorkspace(
		workspaceId: string,
		group: "models" | "web",
		event: Draft,
	): Promise<void> {
		const at = this.at();
		return this.quietly(() =>
			this.options.webhooks.broadcast(
				workspaceId,
				group,
				this.readers(() => this.once(event, at)),
			),
		);
	}

	/** The workspace's models, routing, or failover changed. */
	onModelsChanged(
		workspaceId: string,
		change: "models" | "routing" | "failover",
		by: AgentWakeActor,
	): Promise<void> {
		return this.toWorkspace(workspaceId, "models", {
			type: "models.changed",
			change,
			by,
		});
	}

	/** The workspace's web policy or proxies changed. */
	onWebChanged(
		workspaceId: string,
		change: "policy" | "proxies",
		by: AgentWakeActor,
	): Promise<void> {
		return this.toWorkspace(workspaceId, "web", {
			type: "web.changed",
			change,
			by,
		});
	}
}
