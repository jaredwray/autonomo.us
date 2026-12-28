import {
	controlPlaneConnection,
	isDuplicateKey,
	type MongoConnection,
} from "../mongo.js";

export const REMINDERS_COLLECTION = "gateway_agent_reminders";
type Document = { _id: string; purgeAt: Date };

/**
 * What the gateway already told agents of the things it finds by looking,
 * such as a hold that ran out. A thing found again on the next look is not
 * told again. In memory without a database, until restart.
 */
export class Reminders {
	private readonly memory = new Map<string, number>();
	private readonly mongo?: MongoConnection;
	private indexed?: Promise<unknown>;
	constructor(
		mongo?: string | MongoConnection,
		private readonly now: () => number = Date.now,
	) {
		this.mongo =
			typeof mongo === "string" ? controlPlaneConnection(mongo) : mongo;
	}

	private async items(mongo: MongoConnection) {
		const items = mongo.collection<Document>(REMINDERS_COLLECTION);
		this.indexed ??= items
			.createIndex({ purgeAt: 1 }, { expireAfterSeconds: 0 })
			.catch((error) => {
				this.indexed = undefined;
				throw error;
			});
		await this.indexed;
		return items;
	}
	private kept(key: string) {
		return (this.memory.get(key) ?? 0) > this.now();
	}

	/** Those of `keys` that nobody marked yet. */
	async unmarked(keys: readonly string[]): Promise<Set<string>> {
		const left = new Set(keys);
		if (!left.size) return left;
		if (!this.mongo) return new Set([...left].filter((key) => !this.kept(key)));
		const found = await (await this.items(this.mongo))
			.find({ _id: { $in: [...left] } })
			.toArray();
		for (const { _id } of found) left.delete(_id);
		return left;
	}

	/** Marks a key until `until`. False when it is marked already. */
	async mark(key: string, until: number): Promise<boolean> {
		if (!this.mongo) {
			if (this.kept(key)) return false;
			for (const [old, ends] of this.memory)
				if (ends <= this.now()) this.memory.delete(old);
			this.memory.set(key, until);
			return true;
		}
		try {
			await (await this.items(this.mongo)).insertOne({
				_id: key,
				purgeAt: new Date(until),
			});
			return true;
		} catch (error) {
			if (isDuplicateKey(error)) return false;
			throw error;
		}
	}

	async unmark(key: string): Promise<void> {
		if (!this.mongo) this.memory.delete(key);
		else await (await this.items(this.mongo)).deleteOne({ _id: { $eq: key } });
	}
}
