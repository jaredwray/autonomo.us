import type { BoardActor } from "./board.js";

/**
 * The files on a card or in a message of a thread.
 * People add them in the dashboard. People and agents read them.
 */
export const BOARD_FILE_LIMITS = {
	/** Bytes in one file. A file is one MongoDB document, which holds 16 MB. */
	bytes: 10_000_000,
	/** Characters of a file's name. */
	nameLength: 200,
	/** Files one message carries. */
	perMessage: 10,
	/** Files added to a card itself. */
	perCard: 50,
	/** Bytes of every file a workspace keeps. */
	workspaceBytes: 500_000_000,
	/** Files a card lists, latest first, with those of its threads. */
	listed: 200,
	/** How long a file waits for its message to be sent, in hours. */
	pendingHours: 24,
	/** Characters of text an agent reads at once. */
	readLength: 50_000,
	/** Bytes of an image shown to an agent. A larger one is a link only. */
	imageBytes: 3_750_000,
	/** How long a download link given to an agent works, in minutes. */
	linkMinutes: 15,
} as const;

/** What the gateway found in a file, whatever its name says. */
export type BoardFileKind = "text" | "image" | "other";

/** A file as a message carries it. */
export type BoardFileRef = {
	/** `F-3`: numbered per workspace, never reused. */
	id: string;
	name: string;
	/** Its media type, such as `text/markdown`. */
	type: string;
	/** Bytes. */
	size: number;
	kind: BoardFileKind;
};
export type BoardFile = BoardFileRef & {
	by: BoardActor;
	at: string;
	/** The card it is on, or the card its thread is about. */
	cardId: string | null;
	/** The thread whose message carries it; null for a file on the card itself. */
	threadId: string | null;
};
export type BoardFiles = { files: BoardFile[] };

/** A file as an agent reads it over MCP. */
export type BoardFileContent = {
	file: BoardFile;
	/** A text file: its characters from `offset`. */
	text?: string;
	offset?: number;
	/** Where the next read starts, when there is more text. */
	nextOffset?: number;
	/** Characters in the whole text. */
	length?: number;
	/** The whole file, for anyone who holds the link until it expires. */
	download?: { url: string; expiresAt: string };
};

const FILE_ID = /^F-([1-9]\d{0,8})$/i;
export function boardFileId(number: number): string {
	return `F-${number}`;
}
/** The number in a file id such as `F-3` or `f-3`, or null. */
export function boardFileNumber(id: string): number | null {
	const match = FILE_ID.exec(id.trim());
	return match ? Number(match[1]) : null;
}

/**
 * A file's name as the board keeps it. It has no folder and no hidden
 * characters. The result is "" when nothing stays.
 */
export function boardFileName(value: string): string {
	const name = (value.split(/[\\/]/).at(-1) ?? "")
		.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, "")
		.trim();
	// Count full characters. Do not cut one in half.
	const letters = [...name];
	if (letters.length <= BOARD_FILE_LIMITS.nameLength) return name;
	// Keep the end, because it tells what the file is.
	const end = /\.[A-Za-z0-9]{1,15}$/.exec(name)?.[0] ?? "";
	const kept = letters.slice(0, BOARD_FILE_LIMITS.nameLength - end.length - 1);
	return `${kept.join("").trimEnd()}…${end}`;
}

/** What a message says, or the names of its files when it has no words. */
export function boardMessageText(message: {
	text: string;
	files?: readonly { name: string }[];
}): string {
	if (message.text || !message.files?.length) return message.text;
	return `Attached ${message.files.map((file) => file.name).join(", ")}`;
}
