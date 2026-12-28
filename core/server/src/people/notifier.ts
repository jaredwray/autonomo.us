import { randomUUID } from "node:crypto";
import {
	type PersonMessage,
	type PersonNotice,
	type PersonNoticeGroup,
	PUSH_LIMITS,
} from "@autonomo.us/common";
import { personMessage } from "./message.js";
import type { PersonNoticeQueue } from "./queue.js";
import type { PersonSettings } from "./settings.js";

/** A way to reach people outside the dashboard, such as browser push. */
export type PersonChannel = {
	readonly id: string;
	/** Whether the person has a destination on this channel now. */
	reaches(userId: string): Promise<boolean>;
	/**
	 * Sends to each destination, or only to `targets` on a retry. `retry`: the
	 * destinations to try again. `quiet`: replace the last message without a
	 * sound.
	 */
	send(
		userId: string,
		message: PersonMessage,
		options: { targets: string[] | null; quiet: boolean; signal: AbortSignal },
	): Promise<{ sent: number; retry: string[]; retryAfterMs: number | null }>;
};

/** Reports something to people, by name or as the admins of the workspace. */
export type TellPeople = (
	workspaceId: string,
	to: readonly string[] | "admins",
	notice: PersonNotice & {
		/** The same for each report of the same thing: a person hears of it once. */
		key: string;
	},
) => void;

export type PeopleNotifierOptions = {
	/** False on a deployment that cannot send: then the list has each notice. */
	available: boolean;
	queue: PersonNoticeQueue;
	settings: PersonSettings;
	channel: PersonChannel;
	/** The people who are admins of a workspace, as they are now. */
	admins(workspaceId: string): Promise<string[]>;
	/** Whether the person may still hear of this, and it is still true. */
	holds(
		workspaceId: string,
		userId: string,
		notice: PersonNotice,
		via: PersonNoticeGroup,
	): Promise<boolean>;
	now?: () => number;
	log?: (message: string, details: Record<string, unknown>) => void;
};

const DAY_MS = 86_400_000;
/** Longer than one request to each browser, and the reads before it. */
const LEASE_MS = 45_000;
const SWEEP_BATCH = 50;
const RETRY_MS = PUSH_LIMITS.retryDelaysSeconds.map((each) => each * 1000);

/**
 * Tells people of what waits for them: in the list of the dashboard, and in
 * each browser that is on. The work that causes a notice never waits for it and
 * never fails with it: `tell` returns at once. A notice is in a durable queue
 * before it is sent, so a sweep sends what a stopped process or a failed push
 * service left.
 */
export class PeopleNotifier {
	private readonly now: () => number;
	private readonly working = new Set<Promise<void>>();
	private readonly stop = new AbortController();
	constructor(private readonly options: PeopleNotifierOptions) {
		this.now = options.now ?? Date.now;
	}
	private at(offsetMs = 0) {
		return new Date(this.now() + offsetMs).toISOString();
	}

	/** Runs `work` in the background, where `idle` and `close` can wait for it. */
	private track(work: Promise<void>, details: Record<string, unknown>) {
		const tracked = work
			.catch((error) =>
				this.options.log?.("people.notice_failed", { ...details, error }),
			)
			.finally(() => this.working.delete(tracked));
		this.working.add(tracked);
		return tracked;
	}

	readonly tell: TellPeople = (workspaceId, to, notice) => {
		void this.track(this.enqueue(workspaceId, to, notice), {
			type: notice.type,
		});
	};

	private async enqueue(
		workspaceId: string,
		to: readonly string[] | "admins",
		{ key, ...notice }: PersonNotice & { key: string },
	) {
		const via =
			to === "admins"
				? "admin"
				: notice.type === "thread.replied"
					? "threads"
					: "direct";
		const people =
			to === "admins" ? await this.options.admins(workspaceId) : to;
		await Promise.all(
			[...new Set(people)]
				// Nobody hears of what they did.
				.filter((id) => !(notice.by.kind === "user" && notice.by.id === id))
				.map((userId) =>
					// One person's trouble does not stop the others.
					this.track(
						this.queueFor(
							userId,
							workspaceId,
							via,
							notice as PersonNotice,
							key,
						),
						{ type: notice.type },
					),
				),
		);
	}

	private async queueFor(
		userId: string,
		workspaceId: string,
		via: PersonNoticeGroup,
		notice: PersonNotice,
		key: string,
	) {
		const { available, queue, settings, channel } = this.options;
		if ((await settings.muted(userId)).includes(via)) return;
		const send = available && (await channel.reaches(userId));
		const at = this.at();
		const id = `${userId}:${key}`;
		const added = await queue.insert({
			_id: id,
			userId,
			workspaceId,
			via,
			notice,
			tag: personMessage(workspaceId, notice).tag,
			status: send ? "queued" : "listed",
			createdAt: at,
			dueAt: send ? at : null,
			attempts: 0,
			leaseId: null,
			leaseUntil: null,
			remaining: null,
			sentAt: null,
			readAt: null,
			purgeAt: new Date(this.now() + PUSH_LIMITS.keepDays * DAY_MS),
		});
		if (added && send) await this.deliver(id);
	}

	private async deliver(id: string) {
		// It stays due, for the next sweep.
		if (this.stop.signal.aborted) return;
		const { queue, channel, settings, holds } = this.options;
		const leaseId = randomUUID();
		const claimed = await queue.claim(
			id,
			leaseId,
			this.at(),
			this.at(LEASE_MS),
		);
		if (!claimed) return;
		const { userId, workspaceId, notice, via, attempts, sentAt } = claimed;
		const end = (status: "sent" | "dropped" | "failed", at = sentAt) =>
			queue.finish(id, leaseId, {
				status,
				dueAt: null,
				remaining: null,
				sentAt: at,
			});
		const giveUp = (browsers: number | null, at = sentAt) => {
			this.options.log?.("people.notice_failed", {
				type: notice.type,
				notice: id,
				browsers,
			});
			return end("failed", at);
		};
		// Each try ended without a result, as when the process stops in it.
		if (attempts > RETRY_MS.length + 1) return giveUp(null);
		const muted = (await settings.muted(userId)).includes(via);
		if (muted || !(await holds(workspaceId, userId, notice, via)))
			return end(sentAt ? "sent" : "dropped");
		const { sent, retry, retryAfterMs } = await channel.send(
			userId,
			personMessage(workspaceId, notice),
			{
				targets: claimed.remaining,
				// One sound for a burst about the same thing.
				quiet: !(await queue.takeSound(
					claimed,
					this.at(),
					this.at(-PUSH_LIMITS.quietSeconds * 1000),
				)),
				signal: this.stop.signal,
			},
		);
		const last = sent ? this.at() : sentAt;
		if (!retry.length) return end(last ? "sent" : "dropped", last);
		// A stop of this process is not a failure of the push service.
		const stopped = this.stop.signal.aborted;
		const delay = stopped ? 0 : RETRY_MS[attempts - 1];
		if (delay === undefined) return giveUp(retry.length, last);
		await queue.finish(id, leaseId, {
			status: "queued",
			dueAt: this.at(Math.max(delay, retryAfterMs ?? 0)),
			remaining: retry,
			sentAt: last,
		});
	}

	/** Sends each notice that is due: retries, and what a stopped process left. */
	async sweep(): Promise<void> {
		if (!this.options.available || this.stop.signal.aborted) return;
		const due = await this.options.queue.due(this.at(), SWEEP_BATCH);
		await Promise.all(
			due.map((id) => this.track(this.deliver(id), { notice: id })),
		);
	}

	/** Settles when this process has nothing to queue or to send. */
	async idle(): Promise<void> {
		while (this.working.size) await Promise.all([...this.working]);
	}

	/** Stops for shutdown. What it does not send stays due for a sweep. */
	async close(): Promise<void> {
		this.stop.abort();
		await this.idle();
	}
}
