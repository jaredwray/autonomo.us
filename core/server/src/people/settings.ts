import {
	PERSON_NOTICE_GROUPS,
	PERSON_NOTICE_GROUPS_OFF,
	type PersonNoticeGroup,
} from "@autonomo.us/common";
import type { MongoConnection } from "../mongo.js";

export const PERSON_SETTINGS_COLLECTION = "gateway_person_settings";
type Document = {
	/** The id of the person. */
	_id: string;
	muted: PersonNoticeGroup[];
	/** The groups that were on. A record from before this field has none. */
	on?: PersonNoticeGroup[];
	updatedAt: string;
};
type Choice = Pick<Document, "muted" | "on">;

/** A group that the person did not choose about is as it starts. */
const mutedOf = ({ muted, on }: Choice): PersonNoticeGroup[] => [
	...muted,
	...PERSON_NOTICE_GROUPS_OFF.filter(
		(group) => !muted.includes(group) && !on?.includes(group),
	),
];

/** What each person turned off, on every channel. */
export class PersonSettings {
	private readonly memory = new Map<string, Choice>();
	constructor(
		private readonly mongo?: MongoConnection,
		private readonly now: () => number = Date.now,
	) {}
	private items(mongo: MongoConnection) {
		return mongo.collection<Document>(PERSON_SETTINGS_COLLECTION);
	}
	async muted(userId: string): Promise<PersonNoticeGroup[]> {
		const saved = this.mongo
			? await this.items(this.mongo).findOne({ _id: { $eq: userId } })
			: this.memory.get(userId);
		return mutedOf(saved ?? { muted: [] });
	}
	async setMuted(userId: string, muted: PersonNoticeGroup[]): Promise<void> {
		const groups = Object.keys(PERSON_NOTICE_GROUPS) as PersonNoticeGroup[];
		const on = groups.filter((group) => !muted.includes(group));
		if (!this.mongo) {
			this.memory.set(userId, { muted: [...muted], on });
			return;
		}
		await this.items(this.mongo).updateOne(
			{ _id: { $eq: userId } },
			{ $set: { muted, on, updatedAt: new Date(this.now()).toISOString() } },
			{ upsert: true },
		);
	}
	async remove(userId: string): Promise<void> {
		this.memory.delete(userId);
		if (this.mongo)
			await this.items(this.mongo).deleteOne({ _id: { $eq: userId } });
	}
}
