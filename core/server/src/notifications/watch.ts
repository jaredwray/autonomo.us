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
/**
 * How often in a day an agent hears that its hold on one card ran out. An agent
 * that only takes the card again each time it is woken is not woken forever.
 */
const HOLDS_A_DAY = 3;
/** A token is reported in the last fifth of its life, a week before at most. */
const TOKEN_LEAD = 7 * DAY;
const TOKEN_SHARE = 5;
/**
 * How long ago a commitment was due at most. What was forgotten long before is
 * no news, and `synapse_commitments` lists it.
 */
const COMMITMENT_LOOKBACK = 30 * DAY;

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
	/** The overdue commitments of a space that were due on `since` or later. */
	overdue(space: SynapseSpaceId, since: string): Promise<OverdueCommitment[]>;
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
	private readonly running = new Map<string, Promise<void>>();
	constructor(private readonly options: AgentWatchOptions) {
		this.now = options.now ?? Date.now;
	}

	/** One look of each kind at a time in this process. It never throws. */
	async sweep(): Promise<void> {
		await Promise.all([
			this.look("videos", () => this.options.videos()),
			this.look("holds", () => this.holds()),
			this.look("reminders", () => this.hourly()),
		]);
	}
	async idle(): Promise<void> {
		await Promise.all(this.running.values());
	}

	/** A slow look of one kind does not keep the others waiting. */
	private look(what: string, work: () => Promise<void>): Promise<void> {
		const running = this.running.get(what);
		if (running) return running;
		const looking = work()
			.catch((error) => {
				this.options.log?.("The gateway could not look for agent reminders.", {
					what,
					error,
				});
			})
			.finally(() => {
				this.running.delete(what);
			});
		this.running.set(what, looking);
		return looking;
	}

	private async tell(
		found: Array<{
			workspaceId: string;
			agentId: string;
			event: AgentWakeEvent;
			key: string;
			until: number;
			/** Marks of a day: the agent is told only while one is free. */
			turns?: string[];
		}>,
	) {
		const { reminders, log } = this.options;
		const left = await reminders.unmarked(found.map(({ key }) => key));
		for (const { workspaceId, agentId, event, key, until, turns } of found) {
			if (!left.has(key)) continue;
			// One agent's trouble never keeps the others from being told.
			try {
				const [turn] = turns ? await reminders.unmarked(turns) : [];
				if (turn || !turns)
					await this.options.tell(workspaceId, agentId, { event, key });
				await reminders.mark(key, until);
				if (turn) await reminders.mark(turn, this.now() + DAY);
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
				turns: Array.from(
					{ length: HOLDS_A_DAY },
					(_, turn) =>
						`hold-turn:${hold.workspaceId}:${hold.event.cardId}:${hold.agentId}:${turn}`,
				),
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
	 * An agent hears of each commitment that became overdue in its own space, and
	 * of one in a shared space that names it as an owner.
	 */
	private async commitments(agents: WatchedAgent[]) {
		const now = this.now();
		const at = new Date(now).toISOString();
		const since = new Date(now - COMMITMENT_LOOKBACK)
			.toISOString()
			.slice(0, "YYYY-MM-DD".length);
		const keepers = new Map<string, WatchedAgent>(
			agents.map((agent) => [`agent-${agent.id}`, agent]),
		);
		for (const space of await this.options.spaces()) {
			const own = keepers.get(space);
			if (space.startsWith("agent-") && !own) continue;
			const overdue = await this.options.overdue(space, since);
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
							until: now + 2 * COMMITMENT_LOOKBACK,
						}));
				}),
			);
		}
	}
}
