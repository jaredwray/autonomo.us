import { randomBytes, randomUUID } from "node:crypto";
import {
	BOARD_FILE_LIMITS,
	type BoardFile,
	type BoardFileContent,
	type BoardFileKind,
	type BoardFileRef,
	type BoardFiles,
	boardFileId,
	boardFileName,
	boardFileNumber,
} from "@autonomo.us/common";
import { ServiceError } from "../service-error.js";
import type {
	BoardFileRepository,
	FileLink,
	FilePlace,
	StoredFile,
} from "./file-repository.js";
import type { BoardService } from "./service.js";
import type { BoardThreadsService, ThreadCaller } from "./threads.js";

/**
 * Who reads a file. A person has every grant. An agent can open a file on a
 * card if it can read the card. It can open a file in a thread if it can read
 * the thread.
 */
export type FileCaller = ThreadCaller & {
	/** May read cards: every one with `readsAll`, otherwise its own. */
	cards: boolean;
	/** May read threads. */
	talks: boolean;
};
/** The file that an agent gets: its content, and the bytes of an image. */
export type OpenedFile = {
	content: BoardFileContent;
	image?: { data: Buffer; type: string };
};

const L = BOARD_FILE_LIMITS;
const HOUR = 3_600_000;
const MINUTE = 60_000;
/** What a link's token looks like: 32 random bytes. */
export const FILE_TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/;
const notFound = () =>
	new ServiceError("No such file on this workspace's board.", 404);
const megabytes = (bytes: number) => `${bytes / 1_000_000} MB`;

/** An image's media type from its first bytes, or null. */
function imageType(data: Buffer): string | null {
	const starts = (bytes: number[], at = 0) =>
		bytes.every((byte, index) => data[at + index] === byte);
	if (starts([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
		return "image/png";
	if (starts([0xff, 0xd8, 0xff])) return "image/jpeg";
	if (starts([0x47, 0x49, 0x46, 0x38])) return "image/gif";
	if (starts([0x52, 0x49, 0x46, 0x46]) && starts([0x57, 0x45, 0x42, 0x50], 8))
		return "image/webp";
	return null;
}
/** The text in a file, or null when it is not UTF-8 text. */
function textOf(data: Buffer): string | null {
	if (data.includes(0)) return null;
	try {
		return new TextDecoder("utf-8", { fatal: true }).decode(data);
	} catch {
		return null;
	}
}
const MEDIA_TYPE = /^[a-z0-9][a-z0-9!#$&^_.+-]*\/[a-z0-9][a-z0-9!#$&^_.+-]*$/;
/**
 * What a file is. The bytes tell if it is text, an image, or a different
 * file. The type from the browser is only a name for text and other files.
 */
function identify(
	data: Buffer,
	given: string,
): { kind: BoardFileKind; type: string } {
	const image = imageType(data);
	if (image) return { kind: "image", type: image };
	const type = given.split(";")[0].trim().toLowerCase();
	const named = type.length <= 100 && MEDIA_TYPE.test(type) ? type : null;
	return textOf(data) === null
		? { kind: "other", type: named ?? "application/octet-stream" }
		: { kind: "text", type: named ?? "text/plain" };
}

const refOf = ({ id, name, type, size, kind }: BoardFile): BoardFileRef => ({
	id,
	name,
	type,
	size,
	kind,
});
const fileOf = (file: StoredFile): BoardFile => ({
	...refOf(file),
	by: file.by,
	at: file.at,
	cardId: file.cardId,
	threadId: file.threadId,
});
const same = (
	a: { kind: string; id: string },
	b: { kind: string; id: string },
) => a.kind === b.kind && a.id === b.id;

/**
 * The files on cards and in threads. A person adds a file first, and it waits.
 * The message that names the file takes it. A file with no message expires.
 */
export class BoardFilesService {
	private readonly now: () => number;
	constructor(
		private readonly repository: BoardFileRepository,
		private readonly board: Pick<BoardService, "read" | "filesChanged">,
		private readonly threads: Pick<BoardThreadsService, "canRead">,
		options: { now?: () => number } = {},
	) {
		this.now = options.now ?? Date.now;
	}

	private pendingUntil() {
		return new Date(this.now() + L.pendingHours * HOUR);
	}

	/** The file, or 404 when the caller may not read it. */
	private async visible(caller: FileCaller, id: unknown): Promise<StoredFile> {
		const number = typeof id === "string" ? boardFileNumber(id) : null;
		const file =
			number === null
				? null
				: await this.repository.get(
						caller.workspaceId,
						number,
						new Date(this.now()),
					);
		if (!file || !(await this.sees(caller, file))) throw notFound();
		return file;
	}

	private async sees(caller: FileCaller, file: StoredFile): Promise<boolean> {
		if (file.threadId)
			return caller.talks && this.threads.canRead(caller, file.threadId);
		if (file.cardId) return caller.cards && this.reads(caller, file.cardId);
		// It waits for its message. Only the person who added it can see it.
		return same(file.by, caller.actor);
	}

	private reads(caller: FileCaller, cardId: string): Promise<boolean> {
		return this.board.read(caller, cardId, !caller.readsAll).then(
			() => true,
			(error) => {
				if (error instanceof ServiceError && error.statusCode === 404)
					return false;
				throw error;
			},
		);
	}

	/** Refuses when `files` more files of `bytes` in total do not fit. */
	private async room(
		workspaceId: string,
		cardId: string | null,
		files: number,
		bytes: number,
	) {
		if (
			cardId &&
			(await this.repository.countOnCard(workspaceId, cardId)) + files >
				L.perCard
		)
			throw new ServiceError(
				`A card has at most ${L.perCard} files. Remove some first.`,
				409,
			);
		if ((await this.repository.bytes(workspaceId)) + bytes > L.workspaceBytes)
			throw new ServiceError(
				`This workspace's board keeps at most ${megabytes(L.workspaceBytes)} of files. Remove files from cards, or delete cards, first.`,
				409,
			);
	}

	/**
	 * Keeps a file. With `card`, the file is on the card. Without it, the file
	 * waits for a message.
	 */
	async add(
		caller: FileCaller,
		input: { name?: string; type?: string; card?: string },
		data: Buffer,
	): Promise<BoardFile> {
		const { workspaceId, actor } = caller;
		const name = boardFileName(input.name ?? "");
		if (!name) throw new ServiceError("Give the file a name.");
		if (data.length === 0) throw new ServiceError(`${name} is empty.`);
		if (data.length > L.bytes)
			throw new ServiceError(`A file is at most ${megabytes(L.bytes)}.`, 413);
		const cardId = input.card
			? (await this.board.read(caller, input.card)).id
			: null;
		await this.room(workspaceId, cardId, 1, data.length);
		const number = await this.repository.nextNumber(workspaceId);
		const file: StoredFile = {
			workspaceId,
			number,
			id: boardFileId(number),
			name,
			...identify(data, input.type ?? ""),
			size: data.length,
			by: actor,
			at: new Date(this.now()).toISOString(),
			cardId,
			threadId: null,
			...(cardId ? {} : { expiresAt: this.pendingUntil() }),
		};
		await this.repository.insert(file, data);
		try {
			// Other uploads can add files between the first check and this insert.
			await this.room(workspaceId, cardId, 0, 0);
			// A person can delete the card and its files before this insert.
			if (cardId && !(await this.reads(caller, cardId)))
				throw new ServiceError("No such card on this workspace's board.", 404);
		} catch (error) {
			await this.repository.delete(workspaceId, number);
			throw error;
		}
		if (cardId)
			await this.board.filesChanged(
				workspaceId,
				cardId,
				actor,
				`file:${file.id}:added`,
			);
		return fileOf(file);
	}

	/**
	 * Takes all the files that a message names, or none. `undo` gives them back
	 * if the server refuses the message. Then the person can send it again.
	 */
	async take(
		caller: Pick<FileCaller, "workspaceId" | "actor">,
		ids: unknown,
		place: FilePlace,
	): Promise<{ files: BoardFileRef[]; undo(): Promise<void> }> {
		const none = { files: [], undo: async () => {} };
		if (ids === undefined || ids === null) return none;
		if (!Array.isArray(ids))
			throw new ServiceError("files is a list of file ids, such as F-3.");
		const numbers = [
			...new Set(
				ids.map((id) => {
					const number = typeof id === "string" ? boardFileNumber(id) : null;
					if (number === null)
						throw new ServiceError("files is a list of file ids, such as F-3.");
					return number;
				}),
			),
		];
		if (numbers.length === 0) return none;
		if (numbers.length > L.perMessage)
			throw new ServiceError(
				`A message carries at most ${L.perMessage} files.`,
			);
		const { workspaceId, actor } = caller;
		const claim = randomUUID();
		const undo = () =>
			this.repository.release(workspaceId, claim, this.pendingUntil());
		const now = new Date(this.now());
		const taken = await this.repository.claim(
			workspaceId,
			numbers,
			actor,
			place,
			claim,
			now,
		);
		if (taken !== numbers.length) {
			await undo();
			throw new ServiceError(
				"A file is no longer waiting for this message. Remove it, and add it again.",
				409,
			);
		}
		const files = await Promise.all(
			numbers.map((number) => this.repository.get(workspaceId, number, now)),
		);
		return {
			files: files.flatMap((file) => (file ? [refOf(file)] : [])),
			undo,
		};
	}

	/** A card's files and, for a caller that may read them, its threads'. */
	async ofCard(caller: FileCaller, id: string): Promise<BoardFiles> {
		const card = await this.board.read(caller, id, !caller.readsAll);
		const files = await this.repository.ofCard(
			caller.workspaceId,
			card.id,
			caller.talks,
			L.listed,
		);
		return { files: files.map(fileOf) };
	}

	/** The file and its bytes, for a person's download. */
	async download(caller: FileCaller, id: string) {
		return this.bytes(await this.visible(caller, id));
	}

	private async bytes(file: StoredFile) {
		const data = await this.repository.data(file.workspaceId, file.number);
		if (!data) throw notFound();
		return { file: fileOf(file), data };
	}

	/** The file a link opens, or null. */
	async byLink(token: string) {
		if (!FILE_TOKEN_PATTERN.test(token)) return null;
		const file = await this.repository.byLink(token, new Date(this.now()));
		return file && this.bytes(file);
	}

	/**
	 * A link to the file. A file has one link at a time. A link with more than
	 * half of its time left stays, so that it works for each reader.
	 */
	private async link(file: StoredFile, origin: string) {
		const until = (link: FileLink) => ({
			url: `${origin.replace(/\/+$/, "")}/board/downloads/${link.token}`,
			expiresAt: link.expiresAt.toISOString(),
		});
		let current: StoredFile | null = file;
		for (let attempt = 0; current && attempt < 3; attempt++) {
			const now = this.now();
			const { link } = current;
			if (link && link.expiresAt.getTime() - now > (L.linkMinutes * MINUTE) / 2)
				return until(link);
			const next = {
				token: randomBytes(32).toString("base64url"),
				expiresAt: new Date(now + L.linkMinutes * MINUTE),
			};
			if (
				await this.repository.setLink(
					file.workspaceId,
					file.number,
					link?.token ?? null,
					next,
				)
			)
				return until(next);
			current = await this.repository.get(
				file.workspaceId,
				file.number,
				new Date(now),
			);
		}
		throw notFound();
	}

	/**
	 * A file as an agent reads it. Text comes in parts, and an image comes as an
	 * image. There is a link to the full file unless the text is complete.
	 */
	async open(
		caller: FileCaller,
		id: string,
		{ offset = 0, origin }: { offset?: number; origin?: string } = {},
	): Promise<OpenedFile> {
		const stored = await this.visible(caller, id);
		const file = fileOf(stored);
		const link = async () =>
			origin ? { download: await this.link(stored, origin) } : {};
		if (file.kind === "text") {
			const text = textOf((await this.bytes(stored)).data) ?? "";
			// Do not cut a character of two units in half.
			const edge = (at: number) =>
				/[\uDC00-\uDFFF]/.test(text[at] ?? "") &&
				/[\uD800-\uDBFF]/.test(text[at - 1] ?? "")
					? at - 1
					: at;
			const start = edge(Math.min(offset, text.length));
			const end = edge(Math.min(start + L.readLength, text.length));
			return {
				content: {
					file,
					text: text.slice(start, end),
					offset: start,
					length: text.length,
					...(end < text.length ? { nextOffset: end, ...(await link()) } : {}),
				},
			};
		}
		const content = { file, ...(await link()) };
		if (file.kind !== "image" || file.size > L.imageBytes) return { content };
		const { data } = await this.bytes(stored);
		return { content, image: { data, type: file.type } };
	}

	/**
	 * Deletes a file on a card, or one that waits for its message. A file in a
	 * message stays, as the message does.
	 */
	async remove(caller: FileCaller, id: string) {
		const file = await this.visible(caller, id);
		const sent = () =>
			new ServiceError(
				"This file was sent with a message. It is deleted with the thread's card.",
				409,
			);
		if (file.threadId) throw sent();
		if (!caller.admin && !same(file.by, caller.actor))
			throw new ServiceError(
				"The person who added a file, or a workspace admin, removes it.",
				403,
			);
		// A message can take the file after the read above.
		const removed = await this.repository.delete(
			caller.workspaceId,
			file.number,
		);
		if (
			!removed &&
			(await this.repository.get(
				caller.workspaceId,
				file.number,
				new Date(this.now()),
			))
		)
			throw sent();
		if (removed && file.cardId)
			await this.board.filesChanged(
				caller.workspaceId,
				file.cardId,
				caller.actor,
				`file:${file.id}:removed`,
			);
	}

	async deleteByCard(workspaceId: string, cardId: string) {
		await this.repository.deleteByCard(workspaceId, cardId);
	}
}
