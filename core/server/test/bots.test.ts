import type {
	BotDetails,
	BotList,
	CreateBotRequest,
} from "@autonomo.us/common";
import { afterEach, describe, expect, it } from "vitest";
import { startChannels } from "./channel-helpers.js";
import { startOpenAIStub } from "./openai-stub.js";

const cleanups: Array<() => Promise<unknown>> = [];
afterEach(async () => {
	for (const close of cleanups.splice(0).reverse()) await close();
});

/** A gateway whose default workspace has one connection: a real stub provider. */
async function start() {
	const stub = await startOpenAIStub();
	cleanups.push(stub.close);
	const api = await startChannels(cleanups, {
		providers: [
			{
				name: "stub",
				kind: "openai-compatible",
				baseURL: stub.url,
				models: [
					"chat-model",
					"echo-model",
					"mention-model",
					"tool-model",
					"decision-review-model",
					"broken-model",
					"slow-model",
				],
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
	return { ...api, bot };
}

describe("bots the gateway runs", () => {
	it("lets workspace admins create, change, pause, and delete bots", async () => {
		const { ok, refused, bot, apiToken, join } = await start();
		const created = await bot({ name: "Helper" });
		expect(created).toMatchObject({
			name: "Helper",
			model: "stub/chat-model",
			enabled: true,
			agentHops: 0,
			tools: false,
			limits: {
				repliesPerHour: 30,
				tokensPerDay: 500_000,
				maxOutputTokens: 1500,
				contextMessages: 30,
			},
			createdBy: "Founder",
			revision: 1,
			repliesLastHour: 0,
			tokensToday: 0,
			runs: [],
		});
		// Names tell bots apart in mentions.
		expect(
			(
				await refused("POST", "/v1/bots", {
					body: { name: "helper", model: "x" },
				})
			).status,
		).toBe(409);
		for (const body of [
			{ name: "", model: "stub/chat-model" },
			{ name: "No model", model: " " },
			{ name: "Hops", model: "m", agentHops: 9 },
			{ name: "Limits", model: "m", limits: { repliesPerHour: 0 } },
			{ name: "Long", model: "m", instructions: "x".repeat(20_001) },
		])
			expect((await refused("POST", "/v1/bots", { body })).status).toBe(400);

		const paused = await ok<BotDetails>("PATCH", `/v1/bots/${created.id}`, {
			body: { enabled: false, limits: { repliesPerHour: 5 }, revision: 1 },
		});
		expect(paused).toMatchObject({
			enabled: false,
			revision: 2,
			limits: { repliesPerHour: 5, tokensPerDay: 500_000 },
		});
		expect(
			(
				await refused("PATCH", `/v1/bots/${created.id}`, {
					body: { name: "Late", revision: 1 },
				})
			).status,
		).toBe(409);

		// Members see bots; changing one spends keys, so it needs an admin.
		const member = await join("member@example.com");
		expect(
			(await ok<BotList>("GET", "/v1/bots", { token: member.token })).bots,
		).toHaveLength(1);
		for (const [method, path, body] of [
			["POST", "/v1/bots", { name: "Mine", model: "m" }],
			["PATCH", `/v1/bots/${created.id}`, { enabled: true }],
			["DELETE", `/v1/bots/${created.id}`, undefined],
		] as const)
			expect(
				(await refused(method, path, { token: member.token, body })).status,
			).toBe(403);
		const script = await apiToken(["synapse:read", "inference:run"]);
		expect(await refused("GET", "/v1/bots", { token: script })).toEqual({
			status: 403,
			message: "Sign in to the dashboard for this action.",
		});

		await ok("DELETE", `/v1/bots/${created.id}`, {}, 204);
		expect((await refused("GET", `/v1/bots/${created.id}`)).status).toBe(404);
	});
});
