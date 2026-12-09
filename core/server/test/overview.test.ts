import type {
	BotDetails,
	CreateBotRequest,
	WorkspaceOverview,
} from "@autonomo.us/common";
import { afterEach, describe, expect, it } from "vitest";
import { startChannels } from "./channel-helpers.js";
import { startOpenAIStub } from "./openai-stub.js";

const cleanups: Array<() => Promise<unknown>> = [];
afterEach(async () => {
	for (const close of cleanups.splice(0).reverse()) await close();
});

/** A gateway whose default workspace has one connection to a stub provider. */
async function start() {
	const stub = await startOpenAIStub();
	cleanups.push(stub.close);
	const api = await startChannels(cleanups, {
		providers: [
			{
				name: "stub",
				kind: "openai-compatible",
				baseURL: stub.url,
				models: ["chat-model", "broken-model"],
			},
		],
	});
	const bot = (input: Partial<CreateBotRequest> & { name: string }) =>
		api.ok<BotDetails>(
			"POST",
			"/v1/bots",
			{
				body: {
					instructions: "Answer briefly.",
					model: "stub/chat-model",
					...input,
				},
			},
			201,
		);
	const overview = (token?: string, query = "") =>
		api.ok<WorkspaceOverview>("GET", `/v1/overview${query}`, { token });
	return { ...api, bot, overview };
}

describe("workspace overview", () => {
	it("starts empty, healthy, and tells an owner what they may do", async () => {
		const { overview } = await start();
		const empty = await overview();
		expect(empty).toMatchObject({
			can: {
				decideProposals: true,
				manageAgents: true,
				editProxies: true,
				manageTokens: true,
				manageTeam: true,
			},
			waiting: {
				proposals: 0,
				siteRequests: [],
				proxyProblems: [],
				expiringAgents: [],
				failingBots: [],
				botsAtLimit: [],
				invites: 0,
				expiringApiTokens: [],
			},
			budget: { spentUsd: 0, limitUsd: 25 },
			agents: [],
			runs: { pending: 0, running: 0, succeeded: 0, failed: 0, skipped: 0 },
			failedRuns: [],
			recentNotes: [],
			recentDecisions: [],
			unavailable: [],
			health: {
				persistence: "memory",
				telemetry: "none",
				webAvailable: true,
			},
		});
		expect(empty.budget?.month).toMatch(/^\d{4}-\d{2}$/);
	});

	it("gathers instruction agents and their limits", async () => {
		const { bot, overview } = await start();
		const hourly = await bot({ name: "Hourly", limits: { repliesPerHour: 1 } });
		await bot({ name: "Daily", limits: { tokensPerDay: 10 } });
		await bot({ name: "Broken", model: "stub/broken-model" });
		await bot({ name: "Paused", enabled: false });
		const seen = await overview();
		expect(seen.runs).toMatchObject({ succeeded: 0, failed: 0 });
		expect(seen.failedRuns).toEqual([]);
		expect(seen.waiting.failingBots).toEqual([]);
		expect(seen.waiting.botsAtLimit).toEqual([]);
		expect(seen.agents.map((agent) => [agent.name, agent.status])).toEqual([
			["Broken", "active"],
			["Daily", "active"],
			["Hourly", "active"],
			["Paused", "paused"],
		]);
		expect(seen.agents.find((agent) => agent.id === hourly.id)).toMatchObject({
			kind: "instructions",
			model: "stub/chat-model",
			replying: false,
			replies: { used: 0, limit: 1 },
			tokens: { used: 0, limit: 500_000 },
			expiresAt: null,
		});
	});

	it("shows only its own workspace", async () => {
		const { ok, call, bot, tool, agent, overview } = await start();
		await bot({ name: "Here" });
		const response = await call("POST", "/v1/workspaces", {
			body: { name: "Elsewhere" },
		});
		const other = (await response.json()) as { id: string };
		await ok(
			"POST",
			`/v1/${other.id}/bots`,
			{
				body: {
					name: "There",
					instructions: "Answer briefly.",
					model: "stub/chat-model",
				},
			},
			201,
		);
		const made = await ok<{ token: { id: string }; secret: string }>(
			"POST",
			`/v1/${other.id}/agent-tokens`,
			{
				body: {
					name: "Remote",
					description: "",
					ttlDays: 7,
					permissions: ["mcp:read", "mcp:call"],
				},
			},
			201,
		);
		await tool(made.secret, "synapse_propose", {
			action: "create",
			title: "Elsewhere only",
			body: "Not for the default workspace.",
			reason: "Isolation.",
		});
		await agent("Local");

		const here = await overview();
		expect(here.agents.map((item) => item.name)).toEqual(["Here", "Local"]);
		expect(here.waiting.proposals).toBe(0);
		expect(here.waiting.expiringAgents.map((item) => item.name)).toEqual([
			"Local",
		]);
		const there = await ok<WorkspaceOverview>(
			"GET",
			`/v1/${other.id}/overview`,
		);
		expect(there.agents.map((item) => item.name)).toEqual(["Remote", "There"]);
		expect(there.waiting.proposals).toBe(1);
	});

	it("tells a workspace admin what they may do, without org-level items", async () => {
		const { ok, join, overview } = await start();
		const admin = await join("wsadmin@example.com");
		await ok("PUT", `/v1/members/${admin.user.id}`, {
			body: { role: "admin" },
		});
		const seen = await overview(admin.token);
		expect(seen.can).toEqual({
			decideProposals: true,
			manageAgents: true,
			editProxies: true,
			manageTokens: false,
			manageTeam: false,
		});
		expect(seen.waiting.invites).toBeNull();
		expect(seen.waiting.expiringApiTokens).toBeNull();
		// The owner sees the team's unused invites, counted once for the team.
		await ok(
			"POST",
			"/v1/team/invites",
			{ body: { role: "member", ttlDays: 7 } },
			201,
		);
		expect((await overview()).waiting.invites).toBe(1);
	});

	it("shows proposals, notes, and expiring agents", async () => {
		const { agent, tool, ok, overview, apiToken, join } = await start();
		// Agent tokens made by the helper last 7 days, so they are expiring.
		const alice = await agent("Alice");
		await tool(alice.secret, "synapse_propose", {
			action: "create",
			title: "Tone checklist",
			body: "Short sentences.",
			reason: "Agents keep asking.",
		});
		const second = await tool<{ id: string }>(alice.secret, "synapse_propose", {
			action: "create",
			title: "Brand voice",
			body: "Warm and plain.",
			reason: "We need a canon.",
		});
		await ok("POST", `/v1/synapse/proposals/${second.data.id}/decide`, {
			body: { decision: "approve" },
		});
		await apiToken(["models:read"]);

		const seen = await overview();
		expect(seen.waiting.proposals).toBe(1);
		expect(seen.recentDecisions).toEqual([
			expect.objectContaining({
				id: second.data.id,
				action: "create",
				title: "Brand voice",
				status: "approved",
				author: "Alice",
				decidedBy: "Founder",
			}),
		]);
		expect(seen.recentNotes).toEqual([
			expect.objectContaining({ title: "Brand voice", global: false }),
		]);
		expect(seen.waiting.expiringAgents).toEqual([
			expect.objectContaining({ id: alice.id, name: "Alice" }),
		]);
		expect(seen.waiting.expiringApiTokens).toHaveLength(1);
		expect(seen.agents).toEqual([
			expect.objectContaining({
				id: alice.id,
				kind: "token",
				status: "active",
				replies: null,
				tokens: null,
				expiresAt: expect.any(String),
			}),
		]);

		// A member sees what is waiting, but not the org's tokens or invites.
		const member = await join("member@example.com");
		const theirs = await overview(member.token);
		expect(theirs.can).toEqual({
			decideProposals: false,
			manageAgents: false,
			editProxies: false,
			manageTokens: false,
			manageTeam: false,
		});
		expect(theirs.waiting).toMatchObject({
			proposals: 1,
			invites: null,
			expiringApiTokens: null,
		});
	});

	it("is for signed-in members and checks its window", async () => {
		const { apiToken, refused } = await start();
		const token = await apiToken(["telemetry:read", "models:read"]);
		expect((await refused("GET", "/v1/overview", { token })).status).toBe(403);
		expect(
			await refused(
				"GET",
				"/v1/overview?from=2026-01-02T00:00:00.000Z&to=2026-01-01T00:00:00.000Z",
			),
		).toEqual({
			status: 400,
			message: "Choose a valid time range of up to 90 days.",
		});
		expect(
			(
				await refused(
					"GET",
					"/v1/overview?from=2026-01-01T00:00:00.000Z&to=2026-06-01T00:00:00.000Z",
				)
			).status,
		).toBe(400);
	});
});
