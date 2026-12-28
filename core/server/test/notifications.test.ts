import type {
	BoardCard,
	PersonNotifications,
	WorkspaceDetails,
} from "@autonomo.us/common";
import { afterEach, describe, expect, it } from "vitest";
import { fetchWebhookTransport } from "../src/agent-webhooks/delivery.js";
import {
	type CreateServerOptions,
	settleBackgroundWork,
} from "../src/server.js";
import { startChannels } from "./channel-helpers.js";

// Nobody here turns a browser on: the list is for each person.

const cleanups: Array<() => Promise<unknown>> = [];
afterEach(async () => {
	for (const close of cleanups.splice(0).reverse()) await close();
});

const LIST = "/v1/notifications";
const READ = "/v1/notifications/read";

async function start(options: Omit<CreateServerOptions, "config"> = {}) {
	const g = await startChannels(cleanups, {}, options);
	const member = await g.join("member@push.example");
	/** A card from the owner that the member gets. */
	const assign = (title: string, workspaceId = g.workspaceId) =>
		g.ok<BoardCard>(
			"POST",
			`/v1/${workspaceId}/board/cards`,
			{
				body: { title, assignee: { kind: "user", id: member.user.id } },
			},
			201,
		);
	const list = async (token = member.token) => {
		await settleBackgroundWork(g.server);
		return g.ok<PersonNotifications>("GET", LIST, { token });
	};
	const read = (body: object, token = member.token) =>
		g.ok<PersonNotifications>("POST", READ, { token, body });
	const titles = async (token?: string) =>
		(await list(token)).notifications.map(({ title }) => title);
	return { ...g, member, assign, list, read, titles };
}

describe("a person's list of notifications", () => {
	it("has what they were told, the newest first, until they read it", async () => {
		const g = await start();
		await g.assign("Ship it");
		await g.list();
		await g.assign("Write the notes");
		const { unread, notifications } = await g.list();
		expect(unread).toBe(2);
		expect(notifications).toEqual([
			{
				id: expect.any(String),
				at: expect.any(String),
				workspaceId: g.workspaceId,
				title: "B-2 is assigned to you",
				body: 'Founder assigned you "Write the notes".',
				url: `#/w/${g.workspaceId}/board/B-2`,
				read: false,
			},
			expect.objectContaining({ title: "B-1 is assigned to you" }),
		]);
		// Who did it knows, and reads only their own list.
		expect(await g.list(g.owner.token)).toEqual({
			unread: 0,
			notifications: [],
		});
		const [second, first] = notifications as [
			PersonNotifications["notifications"][number],
			PersonNotifications["notifications"][number],
		];
		await g.read({ ids: [first.id] }, g.owner.token);
		expect((await g.list()).unread).toBe(2);

		const state = ({ unread, notifications }: PersonNotifications) => [
			unread,
			notifications.map(({ read }) => read),
		];
		expect(state(await g.read({ ids: [second.id] }))).toEqual([
			1,
			[true, false],
		]);
		await g.assign("Tidy up");
		await g.list();
		// What came after the list that the person saw stays unread.
		expect(state(await g.read({ upTo: second.at }))).toEqual([
			1,
			[false, true, true],
		]);
	});

	it("follows the access and the choices of the person", async () => {
		const g = await start();
		const admin = await g.join("admin@push.example", "admin");
		const other = await g.ok<WorkspaceDetails>(
			"POST",
			"/v1/workspaces",
			{ body: { name: "Studio" } },
			201,
		);
		const role = (role: "admin" | "member") =>
			g.ok("PUT", `/v1/${other.id}/members/${g.member.user.id}`, {
				body: { role },
			});
		await g.ok("PUT", "/v1/push/settings", {
			token: admin.token,
			body: { muted: ["admin"] },
		});
		await role("admin");
		const card = await g.assign("Cut the trailer", other.id);
		await g.ok(
			"POST",
			`/v1/${other.id}/board/cards/B-1/decisions`,
			{
				body: { question: "May I?", expectedRevision: card.revision },
			},
			201,
		);
		await g.assign("Ship it");
		const scout = await g.agent("Scout", ["mcp:read", "mcp:call", "board:act"]);
		await g.tool(scout.secret, "board_create", { title: "Rotate the logs" });
		const claimed = await g.tool<BoardCard>(scout.secret, "board_claim", {
			card: "B-2",
		});
		await g.tool(scout.secret, "board_move", {
			card: "B-2",
			column: "in_review",
			expectedRevision: claimed.data.revision,
		});
		// It is for the admins, and one of them turned those off.
		expect(await g.titles(g.owner.token)).toEqual(["B-2 is ready for review"]);
		expect(await g.titles(admin.token)).toEqual([]);

		const assigned = ["B-1 is assigned to you", "B-1 is assigned to you"];
		expect((await g.titles()).sort()).toEqual([
			"A decision waits for an admin",
			...assigned,
		]);
		await role("member");
		expect((await g.list()).unread).toBe(2);
		expect(await g.titles()).toEqual(assigned);
		await g.ok("DELETE", `/v1/${other.id}/members/${g.member.user.id}`);
		expect(await g.list()).toMatchObject({
			unread: 1,
			notifications: [{ workspaceId: g.workspaceId }],
		});
	});

	it("is there on a deployment that cannot send to a browser", async () => {
		const g = await start({ push: { transport: fetchWebhookTransport() } });
		await g.assign("Ship it");
		expect(await g.titles()).toEqual(["B-1 is assigned to you"]);
	});

	it("is only for a signed-in person, and refuses a read of nothing", async () => {
		const g = await start();
		const token = await g.apiToken(["models:read"]);
		for (const [method, path, body] of [
			["GET", LIST, undefined],
			["POST", READ, { ids: ["one"] }],
		] as const)
			for (const [as, status] of [
				[token, 403],
				["", 401],
			] as const)
				expect(
					(await g.refused(method, path, { token: as, body })).status,
					`${method} ${path}`,
				).toBe(status);
		for (const body of [
			{},
			{ ids: [] },
			{ upTo: "later" },
			{ upTo: "2026-12-31T23:59:60Z" },
		])
			expect((await g.refused("POST", READ, { body })).status).toBe(400);
	});
});
