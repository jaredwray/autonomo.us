import type { AgentWakeEvent, SynapseSpaceId } from "@autonomo.us/common";
import type { AgentNotice } from "../agent-webhooks/webhooks.js";
import type { OverdueCommitment } from "../synapse/commitments.js";
import { titleKey } from "../synapse/markdown.js";
import type { Reminders } from "./reminders.js";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
/** How far back a hold that ran out is still told, after the gateway was down. */
const HOLD_LOOKBACK = DAY;
const HOLDS = 200;
/** A token is reported in the last fifth of its life, a week before at most. */
const TOKEN_LEAD = 7 * DAY;
const TOKEN_SHARE = 5;
/** How long a thing told once is remembered, when it has no end of its own. */
const REMEMBERED = 90 * DAY;

export type WatchedAgent = {
	id: string;
	name: string;
	workspaceId: string;
	expiresAt: string | null;
	/** The life of its token in days, or `never`. */
	ttlDays: number | "never";
};
export type AgentWatchOptions = {
	reminders: Reminders;
	/** Throws when the agent could not be told, so that the next look tries again. */
	tell(
		workspaceId: string,
		agentId: string,
		notice: AgentNotice,
	): Promise<void>;
	agents(): Promise<WatchedAgent[]>;
	holdsEnded(
		since: number,
		limit: number,
	): Promise<
		Array<{
			workspaceId: string;
			agentId: string;
			event: Extract<AgentWakeEvent, { type: "card.hold_ended" }>;
		}>
	>;
	spaces(): Promise<SynapseSpaceId[]>;
	overdue(space: SynapseSpaceId): Promise<OverdueCommitment[]>;
	/** The workspace a shared space belongs to; null for the global space. */
	workspaceOf(space: SynapseSpaceId): Promise<string | null>;
	/** Checks the videos nobody reads. */
	videos(): Promise<void>;
	now?: () => number;
	log?: (message: string, details: Record<string, unknown>) => void;
};

/**
 * Looks for what no change reports, because only time passes: a hold that ran
 * out, a token that stops soon, a commitment past its due date, a video that
 * its provider finished. Called from the gateway's background sweep. Each
 * thing is told first and marked after, so one that could not be told is
 * found again on the next look.
 */
export class AgentWatch {
	private readonly now: () => number;
	private running?: Promise<void>;
	constructor(private readonly options: AgentWatchOptions) {
		this.now = options.now ?? Date.now;
	}

	/** One look at a time in this process. It never throws. */
	sweep(): Promise<void> {
		this.running ??= Promise.all([
			this.quietly("videos", () => this.options.videos()),
			this.quietly("holds", () => this.holds()),
			this.quietly("reminders", () => this.hourly()),
		])
			.then(() => {})
			.finally(() => {
				this.running = undefined;
			});
		return this.running;
	}
	async idle(): Promise<void> {
		await this.running;
	}

	private async quietly(what: string, work: () => Promise<void>) {
		try {
			await work();
		} catch (error) {
			this.options.log?.("The gateway could not look for agent reminders.", {
				what,
				error,
			});
		}
	}

	private async tell(
		found: Array<{
			workspaceId: string;
			agentId: string;
			event: AgentWakeEvent;
			key: string;
			until: number;
		}>,
	) {
		const { reminders, log } = this.options;
		const left = await reminders.unmarked(found.map(({ key }) => key));
		for (const { workspaceId, agentId, event, key, until } of found) {
			if (!left.has(key)) continue;
			// One agent's trouble never keeps the others from being told.
			try {
				await this.options.tell(workspaceId, agentId, { event, key });
				await reminders.mark(key, until);
			} catch (error) {
				log?.("An agent could not be reminded.", { error, agentId });
			}
		}
	}

	private async holds() {
		const now = this.now();
		const ended = await this.options.holdsEnded(now - HOLD_LOOKBACK, HOLDS);
		await this.tell(
			ended.map((hold) => ({
				...hold,
				key: `hold:${hold.workspaceId}:${hold.event.cardId}:${hold.event.heldUntil}`,
				until: now + 2 * HOLD_LOOKBACK,
			})),
		);
	}

	/** Reads every agent and every commitment, so one gateway does it an hour. */
	private async hourly() {
		const { reminders } = this.options;
		const now = this.now();
		const turn = `watch:${Math.floor(now / HOUR)}`;
		if (!(await reminders.mark(turn, now + 2 * HOUR))) return;
		try {
			const agents = await this.options.agents();
			await this.tokens(agents);
			await this.commitments(agents);
		} catch (error) {
			await reminders.unmark(turn).catch(() => {});
			throw error;
		}
	}

	private async tokens(agents: WatchedAgent[]) {
		const now = this.now();
		const at = new Date(now).toISOString();
		await this.tell(
			agents.flatMap(({ id, workspaceId, expiresAt, ttlDays }) => {
				if (!expiresAt || ttlDays === "never") return [];
				const ends = Date.parse(expiresAt);
				const lead = Math.min(TOKEN_LEAD, (ttlDays * DAY) / TOKEN_SHARE);
				if (ends <= now || ends - now > lead) return [];
				return [
					{
						workspaceId,
						agentId: id,
						event: { type: "agent.token_expiring", at, expiresAt },
						key: `token:${id}:${expiresAt}`,
						until: ends + DAY,
					},
				];
			}),
		);
	}

	/**
	 * An agent hears of every overdue commitment in its own space, and of one
	 * in a shared space that names it as an owner.
	 */
	private async commitments(agents: WatchedAgent[]) {
		const now = this.now();
		const at = new Date(now).toISOString();
		for (const space of await this.options.spaces()) {
			const own = space.startsWith("agent-")
				? agents.find((agent) => space === `agent-${agent.id}`)
				: undefined;
			if (space.startsWith("agent-") && !own) continue;
			const overdue = await this.options.overdue(space);
			if (!overdue.length) continue;
			const workspaceId = own ? null : await this.options.workspaceOf(space);
			const readers = own
				? [own]
				: agents.filter(
						(agent) =>
							workspaceId === null || agent.workspaceId === workspaceId,
					);
			await this.tell(
				overdue.flatMap(({ noteId, title, owner, due }) => {
					const owners = new Set(owner.map(titleKey));
					return readers
						.filter((agent) => own || owners.has(titleKey(agent.name)))
						.map((agent) => ({
							workspaceId: agent.workspaceId,
							agentId: agent.id,
							event: {
								type: "commitment.overdue" as const,
								at,
								space: own
									? ("agent" as const)
									: workspaceId === null
										? ("global" as const)
										: ("shared" as const),
								title,
								due,
							},
							key: `commitment:${noteId}:${due}:${agent.id}`,
							until: now + REMEMBERED,
						}));
				}),
			);
		}
	}
}
