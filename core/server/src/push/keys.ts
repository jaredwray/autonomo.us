import { PUSH_LIMITS } from "@autonomo.us/common";
import { isDuplicateKey, type MongoConnection } from "../mongo.js";
import { newVapidKeys, type VapidKeyPair } from "./crypto.js";

export const PUSH_KEYS_COLLECTION = "gateway_push_keys";
type Document = VapidKeyPair & { _id: string; createdAt: string };
const ID = "vapid";

/**
 * The key pair that names this gateway to the push services. The first call
 * makes it. Without a database it lives until the process stops. To rotate
 * it, an operator deletes the document: each replica reads it again within
 * `PUSH_LIMITS.keyCacheSeconds`.
 */
export class VapidKeys {
	private kept?: { pair: VapidKeyPair; until: number };
	private pending?: Promise<VapidKeyPair>;
	constructor(
		private readonly mongo?: MongoConnection,
		private readonly now: () => number = Date.now,
	) {}

	async current(): Promise<VapidKeyPair> {
		if (this.kept && this.kept.until > this.now()) return this.kept.pair;
		this.pending ??= this.load().finally(() => {
			this.pending = undefined;
		});
		return this.pending;
	}

	private async load() {
		const pair = await this.read();
		this.kept = {
			pair,
			until: this.mongo
				? this.now() + PUSH_LIMITS.keyCacheSeconds * 1000
				: Number.POSITIVE_INFINITY,
		};
		return pair;
	}

	private async read(): Promise<VapidKeyPair> {
		if (!this.mongo) return newVapidKeys();
		const keys = this.mongo.collection<Document>(PUSH_KEYS_COLLECTION);
		const saved = await keys.findOne({ _id: ID });
		if (saved) return pairOf(saved);
		const made = newVapidKeys();
		try {
			await keys.insertOne({
				_id: ID,
				...made,
				createdAt: new Date(this.now()).toISOString(),
			});
			return made;
		} catch (error) {
			if (!isDuplicateKey(error)) throw error;
			// A different replica made the key first: use that one.
			const winner = await keys.findOne({ _id: ID });
			if (!winner) throw error;
			return pairOf(winner);
		}
	}

	/** Drops the copy in memory, after setup cleared the data. */
	forget(): void {
		this.kept = undefined;
	}
}

const pairOf = ({ publicKey, privateKey }: Document): VapidKeyPair => ({
	publicKey,
	privateKey,
});
