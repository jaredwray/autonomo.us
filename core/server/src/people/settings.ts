import type { PersonNoticeGroup } from "@autonomo.us/common";
import type { MongoConnection } from "../mongo.js";

export const PERSON_SETTINGS_COLLECTION = "gateway_person_settings";
type Document = {
	/** The id of the person. */
	_id: string;
	muted: PersonNoticeGroup[];
	updatedAt: string;
};

/**
 * What each person turned off, on every channel. Only the muted groups are
 * kept, so a new group starts on for everyone.
 */
export class PersonSettings {
	private readonly memory = new Map<string, PersonNoticeGroup[]>();
	constructor(
		private readonly mongo?: MongoConnection,
		private readonly now: () => number = Date.now,
	) {}
	private items(mongo: MongoConnection) {
		return mongo.collection<Document>(PERSON_SETTINGS_COLLECTION);
	}
	async muted(userId: string): Promise<PersonNoticeGroup[]> {
		if (!this.mongo) return [...(this.memory.get(userId) ?? [])];
		const saved = await this.items(this.mongo).findOne({
			_id: { $eq: userId },
		});
		return saved?.muted ?? [];
	}
	async setMuted(userId: string, muted: PersonNoticeGroup[]): Promise<void> {
		if (!this.mongo) {
			this.memory.set(userId, [...muted]);
			return;
		}
		await this.items(this.mongo).updateOne(
			{ _id: { $eq: userId } },
			{ $set: { muted, updatedAt: new Date(this.now()).toISOString() } },
			{ upsert: true },
		);
	}
	async remove(userId: string): Promise<void> {
		this.memory.delete(userId);
		if (this.mongo)
			await this.items(this.mongo).deleteOne({ _id: { $eq: userId } });
	}
}
