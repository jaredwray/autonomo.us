import type { PersonNotice, PersonNoticeGroup } from "@autonomo.us/common";
import type { Filter } from "mongodb";
import { isDuplicateKey, type MongoConnection } from "../mongo.js";

export const PERSON_NOTICES_COLLECTION = "gateway_person_notices";

/** One notice for one person. Times are ISO strings, except `purgeAt`. */
export type StoredPersonNotice = {
	/** `<user id>:<notice key>`: the person hears of each thing one time. */
	_id: string;
	userId: string;
	workspaceId: string;
	/** `direct`: told by name. `admin`: told as an admin of the workspace. */
	via: PersonNoticeGroup;
	notice: PersonNotice;
	/** The tag of the message, for the burst rule. */
	tag: string;
	status: "queued" | "sent" | "dropped" | "failed";
	createdAt: string;
	/** When the next attempt is due, while the status is `queued`. */
	dueAt: string | null;
	/** Attempts started so far, a crashed one included. */
	attempts: number;
	leaseId: string | null;
	/** While this is in the future, the holder of `leaseId` is sending. */
	leaseUntil: string | null;
	/** Subscriptions that still need a send. Null before the first attempt. */
	remaining: string[] | null;
	/** When a push service last accepted it. */
	sentAt: string | null;
	/** A TTL index deletes the record then. */
	purgeAt: Date;
};
export type NoticeResult = Pick<
	StoredPersonNotice,
	"status" | "dueAt" | "remaining" | "sentAt"
>;

/**
 * Storage for the notices of people. The memory and MongoDB implementations
 * satisfy one contract (test/people-queue.test.ts).
 */
export interface PersonNoticeQueue {
	/** False when the person was told of this already. */
	insert(notice: StoredPersonNotice): Promise<boolean>;
	/**
	 * Takes a queued notice that is due and that nobody sends, and adds one to
	 * `attempts`. Only one of two callers gets it.
	 */
	claim(
		id: string,
		leaseId: string,
		now: string,
		leaseUntil: string,
	): Promise<StoredPersonNotice | null>;
	/** Writes the result and ends the lease, only for its holder. */
	finish(id: string, leaseId: string, result: NoticeResult): Promise<void>;
	/** The notices to claim now, the longest due first. */
	due(now: string, limit: number): Promise<string[]>;
	/** Whether the person got a different notice with this tag after `since`. */
	sentSince(notice: StoredPersonNotice, since: string): Promise<boolean>;
}

/** Kept in process memory, until restart. */
export class MemoryPersonNoticeQueue implements PersonNoticeQueue {
	private readonly notices = new Map<string, StoredPersonNotice>();
	private static ready(notice: StoredPersonNotice, now: string) {
		return (
			notice.status === "queued" &&
			notice.dueAt !== null &&
			notice.dueAt <= now &&
			(notice.leaseUntil === null || notice.leaseUntil <= now)
		);
	}
	async insert(notice: StoredPersonNotice) {
		const now = Date.parse(notice.createdAt);
		for (const [id, old] of this.notices)
			if (old.purgeAt.getTime() <= now) this.notices.delete(id);
		if (this.notices.has(notice._id)) return false;
		this.notices.set(notice._id, structuredClone(notice));
		return true;
	}
	async claim(id: string, leaseId: string, now: string, leaseUntil: string) {
		const notice = this.notices.get(id);
		if (!notice || !MemoryPersonNoticeQueue.ready(notice, now)) return null;
		Object.assign(notice, {
			leaseId,
			leaseUntil,
			attempts: notice.attempts + 1,
		});
		return structuredClone(notice);
	}
	async finish(id: string, leaseId: string, result: NoticeResult) {
		const notice = this.notices.get(id);
		if (notice?.leaseId !== leaseId) return;
		Object.assign(notice, result, { leaseId: null, leaseUntil: null });
	}
	async due(now: string, limit: number) {
		return [...this.notices.values()]
			.filter((notice) => MemoryPersonNoticeQueue.ready(notice, now))
			.sort((a, b) => (a.dueAt ?? "").localeCompare(b.dueAt ?? ""))
			.slice(0, limit)
			.map((notice) => notice._id);
	}
	async sentSince({ _id, userId, tag }: StoredPersonNotice, since: string) {
		return [...this.notices.values()].some(
			(notice) =>
				notice._id !== _id &&
				notice.userId === userId &&
				notice.tag === tag &&
				notice.sentAt !== null &&
				notice.sentAt > since,
		);
	}
}

export class MongoPersonNoticeQueue implements PersonNoticeQueue {
	private indexed?: Promise<unknown>;
	constructor(private readonly mongo: MongoConnection) {}

	private async items() {
		const items = this.mongo.collection<StoredPersonNotice>(
			PERSON_NOTICES_COLLECTION,
		);
		this.indexed ??= items
			.createIndexes([
				{ key: { status: 1, dueAt: 1 }, name: "due" },
				{ key: { userId: 1, tag: 1, sentAt: 1 }, name: "person_tag" },
				{ key: { purgeAt: 1 }, name: "purge", expireAfterSeconds: 0 },
			])
			.catch((error) => {
				this.indexed = undefined;
				throw error;
			});
		await this.indexed;
		return items;
	}
	private static ready(now: string): Filter<StoredPersonNotice> {
		return {
			status: "queued",
			dueAt: { $ne: null, $lte: now },
			$or: [{ leaseUntil: null }, { leaseUntil: { $lte: now } }],
		};
	}
	async insert(notice: StoredPersonNotice) {
		try {
			await (await this.items()).insertOne(notice);
			return true;
		} catch (error) {
			if (isDuplicateKey(error)) return false;
			throw error;
		}
	}
	async claim(id: string, leaseId: string, now: string, leaseUntil: string) {
		return (await this.items()).findOneAndUpdate(
			{ _id: { $eq: id }, ...MongoPersonNoticeQueue.ready(now) },
			{ $set: { leaseId, leaseUntil }, $inc: { attempts: 1 } },
			{ returnDocument: "after" },
		);
	}
	async finish(id: string, leaseId: string, result: NoticeResult) {
		await (await this.items()).updateOne(
			{ _id: { $eq: id }, leaseId: { $eq: leaseId } },
			{ $set: { ...result, leaseId: null, leaseUntil: null } },
		);
	}
	async due(now: string, limit: number) {
		const found = await (await this.items())
			.find(MongoPersonNoticeQueue.ready(now), { projection: { _id: 1 } })
			.sort({ dueAt: 1 })
			.limit(limit)
			.toArray();
		return found.map(({ _id }) => _id);
	}
	async sentSince({ _id, userId, tag }: StoredPersonNotice, since: string) {
		return !!(await (
			await this.items()
		).findOne(
			{
				_id: { $ne: _id },
				userId: { $eq: userId },
				tag: { $eq: tag },
				sentAt: { $gt: since },
			},
			{ projection: { _id: 1 } },
		));
	}
}
