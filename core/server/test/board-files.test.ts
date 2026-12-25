import {
	BOARD_FILE_LIMITS,
	type BoardCard,
	type BoardFile,
	type BoardFileContent,
	type BoardFiles,
	type BoardThread,
	type BoardThreads,
} from "@autonomo.us/common";
import { afterEach, describe, expect, it } from "vitest";
import { MemoryBoardFileRepository } from "../src/board/file-repository.js";
import { BoardFilesService, type FileCaller } from "../src/board/files.js";
import { startChannels, type ToolResult } from "./channel-helpers.js";

const cleanups: Array<() => Promise<unknown>> = [];
afterEach(async () => {
	for (const close of cleanups.splice(0)) await close();
});

const TALKER = ["mcp:read", "mcp:call", "board:talk"];
const WORKER = ["mcp:read", "mcp:call", "board:act"];
const READER = [...WORKER, "board:talk", "board:read"];
const START = Date.parse("2026-12-01T12:00:00.000Z");
const MINUTE = 60_000;
const PNG = Buffer.from(
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
	"base64",
);

/** A gateway with a board and a clock the test moves. */
async function start() {
	const clock = { now: START };
	const gateway = await startChannels(
		cleanups,
		{},
		{ boardNow: () => clock.now },
	);
	const { ok, origin, owner, rpc } = gateway;
	const base = `/v1/${gateway.workspaceId}/board`;
	/** Sends a file the way the dashboard does. */
	const send = (
		query: Record<string, string>,
		body: string | Buffer,
		token = owner.token,
	) =>
		fetch(`${origin}${base}/files?${new URLSearchParams(query)}`, {
			method: "POST",
			headers: {
				authorization: `Bearer ${token}`,
				"content-type": "application/octet-stream",
			},
			body: new Uint8Array(Buffer.from(body)),
		});
	const upload = async (
		query: Record<string, string>,
		body: string | Buffer,
		token?: string,
	) => {
		const response = await send(query, body, token);
		expect(response.status).toBe(201);
		return (await response.json()) as BoardFile;
	};
	const card = (body: object) =>
		ok<BoardCard>("POST", `${base}/cards`, { body }, 201);
	const openThread = (body: object) =>
		ok<BoardThread>("POST", `${base}/threads`, { body }, 201);
	/** `board_file_read`, with every block of its result. */
	const open = async (secret: string, args: object) => {
		const { result } = await rpc(secret, "tools/call", {
			name: "board_file_read",
			arguments: args,
		});
		const { content, structuredContent, isError } = result as ToolResult;
		return { content, isError, data: structuredContent as BoardFileContent };
	};
	return { ...gateway, base, clock, send, upload, card, openThread, open };
}

describe("board files", () => {
	it("lets an agent read the files a person sent in a thread", async () => {
		const { agent, tool, upload, card, openThread, open, ok, base } =
			await start();
		const scout = await agent("Scout", READER);
		await card({ title: "Read the research" });
		const notes = await upload(
			{ name: "notes.md", type: "text/markdown" },
			"# Findings\n\nThe strait is open.",
		);
		const chart = await upload({ name: "chart.png", type: "text/plain" }, PNG);
		const thread = await openThread({
			subject: "Research",
			text: "",
			card: "B-1",
			files: [notes.id, chart.id],
			mention: [{ kind: "agent", id: scout.id }],
		});
		// The preview of a message with no text has the names of its files.
		expect(thread.lastMessage?.preview).toBe("Attached notes.md, chart.png");

		const { data: inbox } = await tool<BoardThreads>(
			scout.secret,
			"board_inbox",
		);
		const { data: read } = await tool<BoardThread>(
			scout.secret,
			"board_thread_read",
			{ thread: inbox.threads[0].id },
		);
		expect(read.messages[0].files).toEqual([
			{
				id: "F-1",
				name: "notes.md",
				type: "text/markdown",
				size: 31,
				kind: "text",
			},
			// The bytes tell the type, and not the sender.
			expect.objectContaining({ id: "F-2", type: "image/png", kind: "image" }),
		]);
		const text = await open(scout.secret, { file: "F-1" });
		expect(text.data).toMatchObject({
			text: "# Findings\n\nThe strait is open.",
			file: { cardId: "B-1", threadId: "T-1", by: { name: "Founder" } },
		});
		expect(text.data).not.toHaveProperty("nextOffset");
		const image = await open(scout.secret, { file: "F-2" });
		expect(image.content[1]).toEqual({
			type: "image",
			data: PNG.toString("base64"),
			mimeType: "image/png",
		});

		// The card lists the files in its threads. A later message can also have
		// files.
		const more = await upload({ name: "more.txt" }, "More");
		await ok("POST", `${base}/threads/T-1/messages`, {
			body: { text: "And this", files: [more.id] },
		});
		const { data: onCard } = await tool<BoardFiles>(
			scout.secret,
			"board_read",
			{ card: "B-1" },
		);
		expect(onCard.files.map((file) => [file.id, file.threadId])).toEqual([
			["F-3", "T-1"],
			["F-2", "T-1"],
			["F-1", "T-1"],
		]);
	});

	it("gives an agent a link to a file it cannot be shown, until the link expires", async () => {
		const { agent, upload, card, open, clock, origin } = await start();
		const scout = await agent("Scout", READER);
		await card({ title: "Read the report" });
		const pdf = Buffer.from([0x25, 0x50, 0x44, 0x46, 0, 0xff, 0xfe]);
		await upload(
			{ name: 'Q4 "été".pdf', type: "application/pdf", card: "B-1" },
			pdf,
		);
		const { content, data } = await open(scout.secret, { file: "F-1" });
		expect(content).toHaveLength(1);
		const url = data.download?.url ?? "";
		expect(url.startsWith(`${origin}/board/downloads/`)).toBe(true);
		const saved = await fetch(url);
		expect(Buffer.from(await saved.arrayBuffer())).toEqual(pdf);
		// A browser saves it, and does not open it on the origin of the dashboard.
		expect(saved.headers.get("content-disposition")).toBe(
			`attachment; filename="Q4 __t__.pdf"; filename*=UTF-8''Q4%20%22%C3%A9t%C3%A9%22.pdf`,
		);
		expect(saved.headers.get("content-security-policy")).toContain("sandbox");
		expect(saved.headers.get("x-content-type-options")).toBe("nosniff");

		// A second reader gets the same link, so the first link still works.
		expect((await open(scout.secret, { file: "F-1" })).data.download?.url).toBe(
			url,
		);
		clock.now += BOARD_FILE_LIMITS.linkMinutes * MINUTE;
		expect((await fetch(url)).status).toBe(404);
		const again = (await open(scout.secret, { file: "F-1" })).data.download;
		expect(again?.url).not.toBe(url);
		expect((await fetch(again?.url ?? "")).status).toBe(200);
	});

	it("reads a long text a page at a time without cutting a character", async () => {
		const { agent, upload, card, open } = await start();
		const scout = await agent("Scout", READER);
		await card({ title: "Read the log" });
		// The limit of the first part is in the middle of the emoji.
		const text = `${"a".repeat(BOARD_FILE_LIMITS.readLength - 1)}🌍 and the rest`;
		await upload({ name: "long.txt", card: "B-1" }, text);
		const first = (await open(scout.secret, { file: "F-1" })).data;
		expect(first).toMatchObject({
			nextOffset: BOARD_FILE_LIMITS.readLength - 1,
			length: text.length,
			download: { url: expect.any(String) },
		});
		const second = (
			await open(scout.secret, { file: "F-1", offset: first.nextOffset })
		).data;
		expect(second.text).toBe("🌍 and the rest");
		expect(`${first.text}${second.text}`).toBe(text);
	});

	it("opens a file only for who may read its card or thread", async () => {
		const { agent, upload, card, openThread, open, tool, call, base, join } =
			await start();
		const owns = await agent("Owns", WORKER);
		const talks = await agent("Talks", TALKER);
		const none = await agent("None");
		await card({ title: "Given", assignee: { kind: "agent", id: owns.id } });
		await card({ title: "Not given" });
		await upload({ name: "on-given.txt", card: "B-1" }, "one");
		await upload({ name: "on-other.txt", card: "B-2" }, "two");
		const sent = await upload({ name: "sent.txt" }, "three");
		await openThread({
			subject: "For Talks",
			text: "Here",
			card: "B-1",
			files: [sent.id],
			mention: [{ kind: "agent", id: talks.id }],
		});
		const waiting = await upload({ name: "waiting.txt" }, "four");
		const reads = async (secret: string) =>
			Promise.all(
				["F-1", "F-2", "F-3", waiting.id].map(
					async (file) => !(await open(secret, { file })).isError,
				),
			);
		// It reads only the file on its own card. It has no grant for threads.
		expect(await reads(owns.secret)).toEqual([true, false, false, false]);
		// It reads only the file in the thread that mentions it.
		expect(await reads(talks.secret)).toEqual([false, false, true, false]);
		await expect(
			tool(none.secret, "board_file_read", { file: "F-1" }),
		).rejects.toThrow(/board:talk/);
		// Its card does not list the thread's file for an agent that cannot open it.
		const { data } = await tool<BoardFiles>(owns.secret, "board_read", {
			card: "B-1",
		});
		expect(data.files.map((file) => file.id)).toEqual(["F-1"]);

		// Only the person who added a file can see it and send it while it waits.
		const member = await join("member@example.com");
		const asMember = { token: member.token };
		expect(
			(await call("GET", `${base}/files/${waiting.id}/content`, asMember))
				.status,
		).toBe(404);
		const taken = await call("POST", `${base}/threads/T-1/messages`, {
			...asMember,
			body: { text: "Mine?", files: [waiting.id] },
		});
		expect(taken.status).toBe(409);
	});

	it("keeps a file for one message, gives it back when the message is refused, and drops it after a day", async () => {
		const { upload, card, openThread, ok, refused, base, clock } =
			await start();
		await card({ title: "One" });
		await openThread({ subject: "Files", text: "Here", card: "B-1" });
		const post = (files: string[]) => ({
			body: { text: "With files", files },
		});
		const one = await upload({ name: "one.txt" }, "one");
		await ok("POST", `${base}/threads/T-1/resolve`, { body: {} });
		expect(
			(await refused("POST", `${base}/threads/T-1/messages`, post([one.id])))
				.status,
		).toBe(409);
		await ok("POST", `${base}/threads/T-1/reopen`);
		await ok("POST", `${base}/threads/T-1/messages`, post([one.id]));

		// A message takes all its files or none, so the second file still waits.
		const two = await upload({ name: "two.txt" }, "two");
		expect(
			(
				await refused(
					"POST",
					`${base}/threads/T-1/messages`,
					post([two.id, one.id]),
				)
			).status,
		).toBe(409);
		const kept = await ok<BoardThread>("GET", `${base}/threads/T-1`);
		expect(kept.messages.map((message) => message.files?.length)).toEqual([
			undefined,
			1,
		]);
		clock.now += BOARD_FILE_LIMITS.pendingHours * 60 * MINUTE - 1;
		await ok("GET", `${base}/cards/B-1/files`);
		clock.now += 1;
		expect(
			(await refused("POST", `${base}/threads/T-1/messages`, post([two.id])))
				.status,
		).toBe(409);
		// The file in a message stays after 24 hours.
		const { files } = await ok<BoardFiles>("GET", `${base}/cards/B-1/files`);
		expect(files.map((file) => file.id)).toEqual([one.id]);
	});

	it("lets who added a card's file or an admin remove it, and deletes files with the card", async () => {
		const { upload, card, openThread, ok, call, base, join } = await start();
		await card({ title: "One" });
		const member = await join("member@example.com");
		const mine = await upload({ name: "a.txt", card: "B-1" }, "a");
		const theirs = await upload(
			{ name: "b.txt", card: "B-1" },
			"b",
			member.token,
		);
		const sent = await upload({ name: "c.txt" }, "c");
		await openThread({
			subject: "Files",
			text: "Here",
			card: "B-1",
			files: [sent.id],
		});
		const remove = async (id: string, token?: string) =>
			(await call("DELETE", `${base}/files/${id}`, token ? { token } : {}))
				.status;
		expect(await remove(mine.id, member.token)).toBe(403);
		expect(await remove(theirs.id)).toBe(204);
		// A message keeps its files.
		expect(await remove(sent.id)).toBe(409);
		await ok("DELETE", `${base}/cards/B-1`, {}, 204);
		for (const { id } of [mine, sent])
			expect((await call("GET", `${base}/files/${id}/content`)).status).toBe(
				404,
			);
	});

	it("keeps a card within its limit when uploads come at the same time", async () => {
		// Each upload waits here, after the first check, until all are here.
		let waiting = 0;
		let release = () => {};
		const together = new Promise<void>((resolve) => {
			release = resolve;
		});
		const uploads = BOARD_FILE_LIMITS.perCard + 2;
		class Overlapped extends MemoryBoardFileRepository {
			async nextNumber(workspaceId: string) {
				if (++waiting === uploads) release();
				await together;
				return super.nextNumber(workspaceId);
			}
		}
		const files = new BoardFilesService(
			new Overlapped(),
			{
				read: async () => ({ id: "B-1" }) as BoardCard,
				filesChanged: async () => {},
			},
			{ canRead: async () => true },
		);
		const caller: FileCaller = {
			workspaceId: "w1",
			actor: { kind: "user", id: "u1", name: "Founder" },
			admin: false,
			readsAll: true,
			cards: true,
			talks: true,
		};
		const results = await Promise.allSettled(
			Array.from({ length: uploads }, (_, n) =>
				files.add(caller, { name: `${n}.txt`, card: "B-1" }, Buffer.from("a")),
			),
		);
		const kept = (await files.ofCard(caller, "B-1")).files;
		expect(kept.length).toBeLessThanOrEqual(BOARD_FILE_LIMITS.perCard);
		// The card has the files that the server accepted, and no other file.
		expect(kept.map((file) => file.id).sort()).toEqual(
			results
				.flatMap((r) => (r.status === "fulfilled" ? [r.value.id] : []))
				.sort(),
		);
	});

	it("refuses a file that is empty, too large, unnamed, or for no card", async () => {
		const { send } = await start();
		const status = async (query: Record<string, string>, body: string) =>
			(await send(query, body)).status;
		expect(await status({ name: "a.txt" }, "")).toBe(400);
		expect(
			await status({ name: "a.txt" }, "a".repeat(BOARD_FILE_LIMITS.bytes + 1)),
		).toBe(413);
		expect(await status({ name: "folder/" }, "a")).toBe(400);
		expect(await status({ name: "a.txt", card: "B-9" }, "a")).toBe(404);
	});
});
