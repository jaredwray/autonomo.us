import type { PersonNotice, PersonNoticeGroup } from "@autonomo.us/common";
import type { Filter } from "mongodb";
import { isDuplicateKey, type MongoConnection } from "../mongo.js";

export const PERSON_NOTICES_COLLECTION = "gateway_person_notices";
export const PERSON_SOUNDS_COLLECTION = "gateway_person_sounds";
const DAY_MS = 86_400_000;

/** One notice for one person. Times are ISO strings, except `purgeAt`. */
export type StoredPersonNotice = {
	/** `<user id>:<notice key>`: the person hears of each thing one time. */
	_id: string;
	userId: string;
	workspaceId: string;
	/** `direct`: told by name. `admin`: told as an admin of the workspace. */
	via: PersonNoticeGroup;
	notice: PersonNotice;
	/** The tag of the message, for `takeSound`. */
	tag: string;
	/** `listed`: no browser was on, so only the dashboard shows it. */
	status: "queued" | "sent" | "dropped" | "failed" | "listed";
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
	/** When the person read it. A record from before this field has none. */
	readAt?: string | null;
	/** A TTL index deletes the record then. */
	purgeAt: Date;
};
/** The workspaces that a person can open now, and those they are an admin of. */
export type NoticeScope = { workspaceIds: string[]; adminOf: string[] };
/** The notice that last took the sound of a tag, for one person. */
type StoredSound = {
	/** `<user id>:<tag>`. */
	_id: string;
	noticeId: string;
	at: string;
	/** A TTL index deletes the record then. */
	purgeAt: Date;
};
const soundOf = (
	{ _id, userId, tag }: StoredPersonNotice,
	now: string,
): StoredSound => ({
	_id: `${userId}:${tag}`,
	noticeId: _id,
	at: now,
	purgeAt: new Date(Date.parse(now) + DAY_MS),
});
export type NoticeResult = Pick<
	StoredPersonNotice,
	"status" | "dueAt" | "remaining" | "sentAt"
>;

/** The notices to read: some of them, or each one up to a time. */
export type NoticesToRead = { ids: string[] } | { upTo: string };

/** The most unread notices that a count looks at: a badge shows 99+. */
const UNREAD_LIMIT = 100;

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
	/**
	 * Whether this notice may make a sound. Of the notices with one tag for one
	 * person, only one gets it, until its last use is not after `since`. That
	 * notice keeps it for its retries.
	 */
	takeSound(
		notice: StoredPersonNotice,
		now: string,
		since: string,
	): Promise<boolean>;
	/** What a person was told, the newest first, until `purgeAt`. */
	list(
		userId: string,
		scope: NoticeScope,
		limit: number,
	): Promise<StoredPersonNotice[]>;
	/** How many of those they did not read, up to 100. */
	unread(userId: string, scope: NoticeScope): Promise<number>;
	/** A notice that was read before keeps its time. */
	markRead(userId: string, which: NoticesToRead, now: string): Promise<void>;
	/** Deletes all of a person who left the gateway. */
	removeUser(userId: string): Promise<void>;
}

/** Kept in process memory, until restart. */
export class MemoryPersonNoticeQueue implements PersonNoticeQueue {
	private readonly notices = new Map<string, StoredPersonNotice>();
	private readonly sounds = new Map<string, StoredSound>();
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
	async takeSound(notice: StoredPersonNotice, now: string, since: string) {
		for (const [id, { at }] of this.sounds)
			if (at <= since) this.sounds.delete(id);
		const sound = soundOf(notice, now);
		const last = this.sounds.get(sound._id);
		if (last && last.noticeId !== sound.noticeId) return false;
		this.sounds.set(sound._id, sound);
		return true;
	}
	private seen(userId: string, { workspaceIds, adminOf }: NoticeScope) {
		return [...this.notices.values()].filter(
			(notice) =>
				notice.userId === userId &&
				notice.purgeAt.getTime() > Date.now() &&
				(notice.via === "admin" ? adminOf : workspaceIds).includes(
					notice.workspaceId,
				),
		);
	}
	async list(userId: string, scope: NoticeScope, limit: number) {
		return this.seen(userId, scope)
			.sort((a, b) => b.createdAt.localeCompare(a.createdAt))
			.slice(0, limit)
			.map((notice) => structuredClone(notice));
	}
	async unread(userId: string, scope: NoticeScope) {
		const unread = this.seen(userId, scope).filter(({ readAt }) => !readAt);
		return Math.min(unread.length, UNREAD_LIMIT);
	}
	async markRead(userId: string, which: NoticesToRead, now: string) {
		for (const notice of this.notices.values())
			if (
				notice.userId === userId &&
				!notice.readAt &&
				("ids" in which
					? which.ids.includes(notice._id)
					: notice.createdAt <= which.upTo)
			)
				notice.readAt = now;
	}
	async removeUser(userId: string) {
		for (const [id, notice] of this.notices)
			if (notice.userId === userId) this.notices.delete(id);
	}
}

export class MongoPersonNoticeQueue implements PersonNoticeQueue {
	private indexed?: Promise<unknown>;
	private soundsIndexed?: Promise<unknown>;
	constructor(private readonly mongo: MongoConnection) {}

	private async items() {
		const items = this.mongo.collection<StoredPersonNotice>(
			PERSON_NOTICES_COLLECTION,
		);
		this.indexed ??= items
			.createIndexes([
				{ key: { status: 1, dueAt: 1 }, name: "due" },
				{ key: { userId: 1, createdAt: -1 }, name: "person" },
				{ key: { purgeAt: 1 }, name: "purge", expireAfterSeconds: 0 },
			])
			.catch((error) => {
				this.indexed = undefined;
				throw error;
			});
		await this.indexed;
		return items;
	}
	private async sounds() {
		const sounds = this.mongo.collection<StoredSound>(PERSON_SOUNDS_COLLECTION);
		this.soundsIndexed ??= sounds
			.createIndex({ purgeAt: 1 }, { name: "purge", expireAfterSeconds: 0 })
			.catch((error) => {
				this.soundsIndexed = undefined;
				throw error;
			});
		await this.soundsIndexed;
		return sounds;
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
	async takeSound(notice: StoredPersonNotice, now: string, since: string) {
		const { _id, ...sound } = soundOf(notice, now);
		try {
			await (await this.sounds()).updateOne(
				{
					_id: { $eq: _id },
					$or: [{ noticeId: { $eq: sound.noticeId } }, { at: { $lte: since } }],
				},
				{ $set: sound },
				{ upsert: true },
			);
			return true;
		} catch (error) {
			// A different notice has it: the insert found its record.
			if (isDuplicateKey(error)) return false;
			throw error;
		}
	}
	private static seen(
		userId: string,
		{ workspaceIds, adminOf }: NoticeScope,
	): Filter<StoredPersonNotice> {
		return {
			userId: { $eq: userId },
			purgeAt: { $gt: new Date() },
			$or: [
				{ via: { $ne: "admin" }, workspaceId: { $in: workspaceIds } },
				{ via: "admin", workspaceId: { $in: adminOf } },
			],
		};
	}
	async list(userId: string, scope: NoticeScope, limit: number) {
		return (await this.items())
			.find(MongoPersonNoticeQueue.seen(userId, scope))
			.sort({ createdAt: -1 })
			.limit(limit)
			.toArray();
	}
	async unread(userId: string, scope: NoticeScope) {
		return (await this.items()).countDocuments(
			{ ...MongoPersonNoticeQueue.seen(userId, scope), readAt: null },
			{ limit: UNREAD_LIMIT },
		);
	}
	async markRead(userId: string, which: NoticesToRead, now: string) {
		await (await this.items()).updateMany(
			{
				userId: { $eq: userId },
				readAt: null,
				...("ids" in which
					? { _id: { $in: which.ids } }
					: { createdAt: { $lte: which.upTo } }),
			},
			{ $set: { readAt: now } },
		);
	}
	async removeUser(userId: string) {
		await (await this.items()).deleteMany({ userId: { $eq: userId } });
	}
}
