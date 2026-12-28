import { createHash } from "node:crypto";
import { PUSH_LIMITS } from "@autonomo.us/common";
import { isDuplicateKey, type MongoConnection } from "../mongo.js";

export const PUSH_SUBSCRIPTIONS_COLLECTION = "gateway_push_subscriptions";

/** One browser that a person turned notifications on in. */
export type StoredPushSubscription = {
	/** `endpointHash` of the endpoint: one record for each endpoint. */
	_id: string;
	/** The public id that the dashboard uses. */
	id: string;
	userId: string;
	/** The session that owns it. Nothing is sent after that session ends. */
	sessionId: string;
	/** A secret: whoever has it can send to this browser. */
	endpoint: string;
	p256dh: string;
	auth: string;
	/** The VAPID public key that the browser subscribed with. */
	vapidKey: string;
	/** "Chrome on macOS". */
	label: string;
	/** The origin of the gateway in the request that made it. */
	origin: string;
	createdAt: string;
	seenAt: string;
	lastSentAt: string | null;
	lastError: string | null;
	/** A TTL index deletes the record then. */
	purgeAt: Date;
};

export const endpointHash = (endpoint: string) =>
	createHash("sha256").update(endpoint).digest("hex");

/**
 * Storage for push subscriptions. The memory and MongoDB implementations
 * satisfy one contract (test/push-subscriptions.test.ts).
 */
export interface PushSubscriptionRepository {
	/**
	 * Writes the record in place of any other with its endpoint, its session or
	 * its public id, and keeps the newest `PUSH_LIMITS.subscriptions` of the
	 * person.
	 */
	put(subscription: StoredPushSubscription): Promise<void>;
	byEndpoint(hash: string): Promise<StoredPushSubscription | null>;
	/** Oldest first. */
	forUser(userId: string): Promise<StoredPushSubscription[]>;
	forSession(sessionId: string): Promise<StoredPushSubscription | null>;
	/** By public id, only for its owner. False when there is none. */
	remove(userId: string, id: string): Promise<boolean>;
	/** Deletes a record that a push service or its browser gave up. */
	removeByEndpoint(hash: string): Promise<void>;
	removeUser(userId: string): Promise<void>;
	/** Records how the last send went. */
	sent(hash: string, at: string, error: string | null): Promise<void>;
}

const newestFirst = (a: StoredPushSubscription, b: StoredPushSubscription) =>
	b.seenAt.localeCompare(a.seenAt) || b._id.localeCompare(a._id);
const oldestFirst = (a: StoredPushSubscription, b: StoredPushSubscription) =>
	a.createdAt.localeCompare(b.createdAt) || a._id.localeCompare(b._id);

/** Kept in process memory, until restart. */
export class MemoryPushSubscriptionRepository
	implements PushSubscriptionRepository
{
	private readonly records = new Map<string, StoredPushSubscription>();
	private find(match: (record: StoredPushSubscription) => boolean) {
		return [...this.records.values()]
			.filter(match)
			.map((record) => structuredClone(record));
	}
	async put(subscription: StoredPushSubscription) {
		const { _id, id, sessionId, userId } = subscription;
		for (const other of this.find(
			(each) => each.sessionId === sessionId || each.id === id,
		))
			this.records.delete(other._id);
		this.records.set(_id, structuredClone(subscription));
		for (const extra of this.find((each) => each.userId === userId)
			.sort(newestFirst)
			.slice(PUSH_LIMITS.subscriptions))
			this.records.delete(extra._id);
	}
	async byEndpoint(hash: string) {
		return this.find((each) => each._id === hash)[0] ?? null;
	}
	async forUser(userId: string) {
		return this.find((each) => each.userId === userId).sort(oldestFirst);
	}
	async forSession(sessionId: string) {
		return this.find((each) => each.sessionId === sessionId)[0] ?? null;
	}
	async remove(userId: string, id: string) {
		const found = this.find(
			(each) => each.userId === userId && each.id === id,
		)[0];
		return !!found && this.records.delete(found._id);
	}
	async removeByEndpoint(hash: string) {
		this.records.delete(hash);
	}
	async removeUser(userId: string) {
		for (const { _id } of this.find((each) => each.userId === userId))
			this.records.delete(_id);
	}
	async sent(hash: string, at: string, error: string | null) {
		const record = this.records.get(hash);
		if (!record) return;
		record.lastError = error;
		if (!error) record.lastSentAt = at;
	}
}

export class MongoPushSubscriptionRepository
	implements PushSubscriptionRepository
{
	private indexed?: Promise<unknown>;
	constructor(private readonly mongo: MongoConnection) {}

	private async items() {
		const items = this.mongo.collection<StoredPushSubscription>(
			PUSH_SUBSCRIPTIONS_COLLECTION,
		);
		this.indexed ??= items
			.createIndexes([
				{ key: { id: 1 }, name: "public_id", unique: true },
				{ key: { sessionId: 1 }, name: "session", unique: true },
				{ key: { userId: 1 }, name: "person" },
				{ key: { purgeAt: 1 }, name: "purge", expireAfterSeconds: 0 },
			])
			.catch((error) => {
				this.indexed = undefined;
				throw error;
			});
		await this.indexed;
		return items;
	}
	async put(subscription: StoredPushSubscription) {
		const items = await this.items();
		const { _id, id, sessionId, userId } = subscription;
		for (let attempt = 0; ; attempt++) {
			await items.deleteMany({
				_id: { $ne: _id },
				$or: [{ sessionId: { $eq: sessionId } }, { id: { $eq: id } }],
			});
			try {
				await items.replaceOne({ _id: { $eq: _id } }, subscription, {
					upsert: true,
				});
				break;
			} catch (error) {
				// Two requests of one session at the same time: the later one wins.
				if (!isDuplicateKey(error) || attempt >= 2) throw error;
			}
		}
		const extra = await items
			.find({ userId: { $eq: userId } }, { projection: { _id: 1 } })
			.sort({ seenAt: -1, _id: -1 })
			.skip(PUSH_LIMITS.subscriptions)
			.toArray();
		if (extra.length)
			await items.deleteMany({ _id: { $in: extra.map((each) => each._id) } });
	}
	async byEndpoint(hash: string) {
		return (await this.items()).findOne({ _id: { $eq: hash } });
	}
	async forUser(userId: string) {
		return (await this.items())
			.find({ userId: { $eq: userId } })
			.sort({ createdAt: 1, _id: 1 })
			.toArray();
	}
	async forSession(sessionId: string) {
		return (await this.items()).findOne({ sessionId: { $eq: sessionId } });
	}
	async remove(userId: string, id: string) {
		const { deletedCount } = await (await this.items()).deleteOne({
			userId: { $eq: userId },
			id: { $eq: id },
		});
		return deletedCount > 0;
	}
	async removeByEndpoint(hash: string) {
		await (await this.items()).deleteOne({ _id: { $eq: hash } });
	}
	async removeUser(userId: string) {
		await (await this.items()).deleteMany({ userId: { $eq: userId } });
	}
	async sent(hash: string, at: string, error: string | null) {
		await (await this.items()).updateOne(
			{ _id: { $eq: hash } },
			{ $set: { lastError: error, ...(error ? {} : { lastSentAt: at }) } },
		);
	}
}
