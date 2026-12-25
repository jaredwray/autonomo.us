import type { BoardFile } from "@autonomo.us/common";
import type { Binary } from "mongodb";
import type { MongoConnection } from "../mongo.js";
import { BOARD_COUNTERS_COLLECTION } from "./repository.js";
import { actorKey } from "./thread-repository.js";

export const BOARD_FILES_COLLECTION = "workspace_board_files";

/** A link that opens a file without a credential, until it expires. */
export type FileLink = { token: string; expiresAt: Date };
/** A file as it is stored, without its bytes. */
export type StoredFile = BoardFile & {
	workspaceId: string;
	number: number;
	/** Set while the file waits for its message: it is deleted after this. */
	expiresAt?: Date;
	/** The one post that took the file, so only that post gives it back. */
	claim?: string;
	link?: FileLink;
};
/** The message that takes a file: its thread, and the card of the thread. */
export type FilePlace = { cardId: string | null; threadId: string };

export interface BoardFileRepository {
	/** The next file number in a workspace. It never gives a number again. */
	nextNumber(workspaceId: string): Promise<number>;
	insert(file: StoredFile, data: Buffer): Promise<void>;
	/** A file that is still kept at `now`, or null. */
	get(
		workspaceId: string,
		number: number,
		now: Date,
	): Promise<StoredFile | null>;
	data(workspaceId: string, number: number): Promise<Buffer | null>;
	/**
	 * Takes the files that wait and that `by` added, for one post. Returns the
	 * count. Another post can take some of them first.
	 */
	claim(
		workspaceId: string,
		numbers: number[],
		by: { kind: string; id: string },
		place: FilePlace,
		claim: string,
		now: Date,
	): Promise<number>;
	/** Gives back what `claim` took: the files wait again until `expiresAt`. */
	release(workspaceId: string, claim: string, expiresAt: Date): Promise<void>;
	/** A card's files, latest first. Those of its threads only with `threads`. */
	ofCard(
		workspaceId: string,
		cardId: string,
		threads: boolean,
		limit: number,
	): Promise<StoredFile[]>;
	/** Files on the card itself. */
	countOnCard(workspaceId: string, cardId: string): Promise<number>;
	/** Bytes of every file the workspace keeps. */
	bytes(workspaceId: string): Promise<number>;
	/**
	 * Gives a file a new link if its link is still `previous`. Returns false if
	 * the file has a different link.
	 */
	setLink(
		workspaceId: string,
		number: number,
		previous: string | null,
		link: FileLink,
	): Promise<boolean>;
	/** The file a link opens at `now`, or null. */
	byLink(token: string, now: Date): Promise<StoredFile | null>;
	/**
	 * Deletes a file that is not in a message. Returns false if a message has
	 * it, or if there is no such file.
	 */
	delete(workspaceId: string, number: number): Promise<boolean>;
	/** Deletes a card's files and those of its threads. */
	deleteByCard(workspaceId: string, cardId: string): Promise<void>;
}

const key = (workspaceId: string, number: number) =>
	JSON.stringify([workspaceId, number]);
const counterKey = (workspaceId: string) =>
	JSON.stringify(["files", workspaceId]);

/** Lasts until the API restarts. */
export class MemoryBoardFileRepository implements BoardFileRepository {
	private readonly files = new Map<
		string,
		{ file: StoredFile; data: Buffer }
	>();
	private readonly counters = new Map<string, number>();
	private in(workspaceId: string) {
		return [...this.files.values()]
			.map((entry) => entry.file)
			.filter((file) => file.workspaceId === workspaceId);
	}
	/** Drops the files whose message was never sent, as the TTL index does. */
	private expire(now: Date) {
		for (const [id, { file }] of this.files)
			if (file.expiresAt && file.expiresAt <= now) this.files.delete(id);
	}
	async nextNumber(workspaceId: string) {
		const next = (this.counters.get(workspaceId) ?? 0) + 1;
		this.counters.set(workspaceId, next);
		return next;
	}
	async insert(file: StoredFile, data: Buffer) {
		this.files.set(key(file.workspaceId, file.number), {
			file: structuredClone(file),
			data,
		});
	}
	async get(workspaceId: string, number: number, now: Date) {
		this.expire(now);
		const entry = this.files.get(key(workspaceId, number));
		return entry ? structuredClone(entry.file) : null;
	}
	async data(workspaceId: string, number: number) {
		return this.files.get(key(workspaceId, number))?.data ?? null;
	}
	async claim(
		workspaceId: string,
		numbers: number[],
		by: { kind: string; id: string },
		place: FilePlace,
		claim: string,
		now: Date,
	) {
		this.expire(now);
		const waiting = this.in(workspaceId).filter(
			(file) =>
				numbers.includes(file.number) &&
				file.expiresAt &&
				actorKey(file.by) === actorKey(by),
		);
		for (const file of waiting) {
			Object.assign(file, place, { claim });
			delete file.expiresAt;
		}
		return waiting.length;
	}
	async release(workspaceId: string, claim: string, expiresAt: Date) {
		for (const file of this.in(workspaceId))
			if (file.claim === claim) {
				Object.assign(file, { cardId: null, threadId: null, expiresAt });
				delete file.claim;
			}
	}
	async ofCard(
		workspaceId: string,
		cardId: string,
		threads: boolean,
		limit: number,
	) {
		return structuredClone(
			this.in(workspaceId)
				.filter(
					(file) =>
						file.cardId === cardId && (threads || file.threadId === null),
				)
				.sort((a, b) => b.number - a.number)
				.slice(0, limit),
		);
	}
	async countOnCard(workspaceId: string, cardId: string) {
		return this.in(workspaceId).filter(
			(file) => file.cardId === cardId && file.threadId === null,
		).length;
	}
	async bytes(workspaceId: string) {
		return this.in(workspaceId).reduce((sum, file) => sum + file.size, 0);
	}
	async setLink(
		workspaceId: string,
		number: number,
		previous: string | null,
		link: FileLink,
	) {
		const file = this.files.get(key(workspaceId, number))?.file;
		if (!file || (file.link?.token ?? null) !== previous) return false;
		file.link = link;
		return true;
	}
	async byLink(token: string, now: Date) {
		for (const { file } of this.files.values())
			if (file.link?.token === token && file.link.expiresAt > now)
				return structuredClone(file);
		return null;
	}
	async delete(workspaceId: string, number: number) {
		const id = key(workspaceId, number);
		if (this.files.get(id)?.file.threadId !== null) return false;
		return this.files.delete(id);
	}
	async deleteByCard(workspaceId: string, cardId: string) {
		for (const file of this.in(workspaceId))
			if (file.cardId === cardId)
				this.files.delete(key(workspaceId, file.number));
	}
}

type FileDocument = StoredFile & { _id: string; data: Buffer | Binary };
/** All the fields but the bytes. `data` reads those. */
const DETAILS = { _id: 0, data: 0 } as const;

export class MongoBoardFileRepository implements BoardFileRepository {
	constructor(private readonly mongo: MongoConnection) {}
	private files() {
		return this.mongo.collection<FileDocument>(BOARD_FILES_COLLECTION);
	}
	private indexes?: Promise<unknown>;
	private ready() {
		this.indexes ??= Promise.all([
			this.files().createIndex({ workspaceId: 1, cardId: 1, number: -1 }),
			// This index alone gives the sum of the bytes in a workspace.
			this.files().createIndex({ workspaceId: 1, size: 1 }),
			this.files().createIndex({ "link.token": 1 }, { sparse: true }),
			// Only a file that waits for its message has the field.
			this.files().createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 }),
		]).catch((error) => {
			this.indexes = undefined;
			throw error;
		});
		return this.indexes;
	}
	private one(workspaceId: string, number: number) {
		return {
			_id: { $eq: key(workspaceId, number) },
			workspaceId: { $eq: workspaceId },
		};
	}
	async nextNumber(workspaceId: string) {
		const counter = await this.mongo
			.collection<{ _id: string; next: number }>(BOARD_COUNTERS_COLLECTION)
			.findOneAndUpdate(
				{ _id: { $eq: counterKey(workspaceId) } },
				{ $inc: { next: 1 } },
				{ upsert: true, returnDocument: "after" },
			);
		if (!counter) throw new Error("The board could not number a file.");
		return counter.next;
	}
	async insert(file: StoredFile, data: Buffer) {
		await this.ready();
		await this.files().insertOne({
			...file,
			_id: key(file.workspaceId, file.number),
			data,
		});
	}
	async get(workspaceId: string, number: number, now: Date) {
		const file = await this.files().findOne<StoredFile>(
			this.one(workspaceId, number),
			{ projection: DETAILS },
		);
		// The TTL index deletes an expired file up to a minute late.
		return file?.expiresAt && file.expiresAt <= now ? null : file;
	}
	async data(workspaceId: string, number: number) {
		const found = await this.files().findOne<{ data: Binary }>(
			this.one(workspaceId, number),
			{ projection: { _id: 0, data: 1 } },
		);
		if (!found) return null;
		const { buffer, position } = found.data;
		return Buffer.from(buffer.buffer, buffer.byteOffset, position);
	}
	async claim(
		workspaceId: string,
		numbers: number[],
		by: { kind: string; id: string },
		place: FilePlace,
		claim: string,
		now: Date,
	) {
		const result = await this.files().updateMany(
			{
				_id: { $in: numbers.map((number) => key(workspaceId, number)) },
				workspaceId: { $eq: workspaceId },
				"by.kind": { $eq: by.kind as "user" | "agent" },
				"by.id": { $eq: by.id },
				expiresAt: { $gt: now },
			},
			{ $set: { ...place, claim }, $unset: { expiresAt: "" } },
		);
		return result.modifiedCount;
	}
	async release(workspaceId: string, claim: string, expiresAt: Date) {
		await this.files().updateMany(
			{ workspaceId: { $eq: workspaceId }, claim: { $eq: claim } },
			{
				$set: { cardId: null, threadId: null, expiresAt },
				$unset: { claim: "" },
			},
		);
	}
	async ofCard(
		workspaceId: string,
		cardId: string,
		threads: boolean,
		limit: number,
	) {
		await this.ready();
		return this.files()
			.find<StoredFile>(
				{
					workspaceId: { $eq: workspaceId },
					cardId: { $eq: cardId },
					...(threads ? {} : { threadId: { $eq: null } }),
				},
				{ projection: DETAILS },
			)
			.sort({ number: -1 })
			.limit(limit)
			.toArray();
	}
	async countOnCard(workspaceId: string, cardId: string) {
		await this.ready();
		return this.files().countDocuments({
			workspaceId: { $eq: workspaceId },
			cardId: { $eq: cardId },
			threadId: { $eq: null },
		});
	}
	async bytes(workspaceId: string) {
		await this.ready();
		const [sum] = await this.files()
			.aggregate<{ total: number }>([
				{ $match: { workspaceId: { $eq: workspaceId } } },
				{ $project: { _id: 0, workspaceId: 1, size: 1 } },
				{ $group: { _id: null, total: { $sum: "$size" } } },
			])
			.toArray();
		return sum?.total ?? 0;
	}
	async setLink(
		workspaceId: string,
		number: number,
		previous: string | null,
		link: FileLink,
	) {
		await this.ready();
		const result = await this.files().updateOne(
			{
				...this.one(workspaceId, number),
				"link.token":
					previous === null ? { $exists: false } : { $eq: previous },
			},
			{ $set: { link } },
		);
		return result.matchedCount === 1;
	}
	async byLink(token: string, now: Date) {
		return this.files().findOne<StoredFile>(
			{ "link.token": { $eq: token }, "link.expiresAt": { $gt: now } },
			{ projection: DETAILS },
		);
	}
	async delete(workspaceId: string, number: number) {
		const result = await this.files().deleteOne({
			...this.one(workspaceId, number),
			threadId: { $eq: null },
		});
		return result.deletedCount === 1;
	}
	async deleteByCard(workspaceId: string, cardId: string) {
		await this.files().deleteMany({
			workspaceId: { $eq: workspaceId },
			cardId: { $eq: cardId },
		});
	}
}
