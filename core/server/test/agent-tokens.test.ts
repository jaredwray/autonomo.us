import { randomUUID } from "node:crypto";
import type { AgentTokenSecret } from "@autonomo.us/common";
import { afterEach, expect, it } from "vitest";
import { AgentTokenStore } from "../src/auth/agent-tokens.js";
import { ApiTokenStore, tokenHash } from "../src/auth/tokens.js";
import { createServer as createGatewayServer } from "../src/server.js";
import { completeSetup, routeToDefaultWorkspace } from "./auth-helpers.js";

/** Servers here exercise the default workspace through pre-workspace paths. */
const createServer = (options?: Parameters<typeof createGatewayServer>[0]) =>
	routeToDefaultWorkspace(createGatewayServer(options));

/** Store-level suites run in one workspace: the default, which also owns records saved before workspaces. */
const WS = { id: "00000000-0000-4000-8000-000000000000", isDefault: true };

/** The signed-in owner's session, set by start(). */
let headers: Record<string, string> = {};
const input = {
	name: "Research agent",
	description: "MCP connection",
	ttlDays: 30 as const,
};
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
	for (const close of cleanups.splice(0)) await close();
});
async function start() {
	const server = createServer({
		config: { providers: [], corsOrigins: [] },
		logger: false,
	});
	cleanups.push(() => server.close());
	headers = { authorization: `Bearer ${(await completeSetup(server)).token}` };
	return server;
}

it("drops retired channel grants when reading a stored token and rejects them on a new one", async () => {
	const api = new ApiTokenStore();
	const agents = new AgentTokenStore();
	const issued = await api.create(
		WS,
		{ ...input, permissions: ["models:read", "inference:run"] },
		"owner",
	);
	const agent = await agents.create(
		WS,
		{ ...input, permissions: ["mcp:read", "mcp:call"] },
		"owner",
	);
	const grant = (store: object, id: string, permissions: string[]) => {
		const records = (
			store as unknown as { records: Map<string, { permissions: string[] }> }
		).records;
		const record = records.get(id);
		if (!record) throw new Error(`Missing token ${id}.`);
		record.permissions = permissions;
	};
	grant(api, issued.token.id, [
		"models:read",
		"inference:run",
		"channels:read",
		"channels:edit",
	]);
	grant(agents, agent.token.id, ["mcp:read", "mcp:call", "channels:manage"]);
	expect((await api.settings(WS, true)).tokens[0]?.permissions).toEqual([
		"models:read",
		"inference:run",
	]);
	expect((await api.authenticate(issued.secret))?.permissions).toEqual([
		"models:read",
		"inference:run",
	]);
	expect((await agents.settings(WS, true)).tokens[0]?.permissions).toEqual([
		"mcp:read",
		"mcp:call",
	]);
	expect((await agents.authenticate(agent.secret))?.permissions).toEqual([
		"mcp:read",
		"mcp:call",
	]);
	await api.update(WS, issued.token.id, { ...input }, "owner");
	expect(
		(
			api as unknown as { records: Map<string, { permissions: string[] }> }
		).records.get(issued.token.id)?.permissions,
	).toEqual(["models:read", "inference:run"]);
	await expect(
		api.create(
			WS,
			{
				...input,
				permissions: ["channels:read"] as unknown as ["models:read"],
			},
			"owner",
		),
	).rejects.toThrow("Choose valid, unique token permissions.");
	await expect(
		agents.create(
			WS,
			{
				...input,
				permissions: ["channels:manage"] as unknown as ["mcp:read"],
			},
			"owner",
		),
	).rejects.toThrow("Choose valid, unique token permissions.");
});

it("keeps agent authentication separate, defaults to no grants, and applies permission edits to all values", async () => {
	const agents = new AgentTokenStore();
	const api = new ApiTokenStore();
	const agent = await agents.create(WS, input, "owner");
	const application = await api.create(WS, input, "owner");
	expect(agent.secret).toMatch(/^agt_/);
	expect(agent.token.permissions).toEqual([]);
	expect(await api.authenticate(agent.secret)).toBeNull();
	expect(await agents.authenticate(application.secret)).toBeNull();
	expect(
		await api.authenticate(agent.secret.replace(/^agt_/, "aut_")),
	).toBeNull();
	const rolled = await agents.roll(
		WS,
		agent.token.id,
		{ ttlDays: 7, previousTokenTtlSeconds: 3600 },
		"owner",
	);
	await agents.update(
		WS,
		agent.token.id,
		{ ...input, permissions: ["mcp:read", "mcp:call"] },
		"owner",
	);
	for (const secret of [agent.secret, rolled.secret])
		expect((await agents.authenticate(secret))?.permissions).toEqual([
			"mcp:read",
			"mcp:call",
		]);
	await agents.update(
		WS,
		agent.token.id,
		{ ...input, permissions: [] },
		"owner",
	);
	await agents.update(WS, agent.token.id, input, "owner");
	for (const secret of [agent.secret, rolled.secret])
		expect((await agents.authenticate(secret))?.permissions).toEqual([]);
	expect(
		(await agents.settings(WS, true)).actions.some((action) =>
			action.detail.includes("from MCP: Read, MCP: Call to None"),
		),
	).toBe(true);
});

it("provides an isolated member-managed lifecycle and never lists secrets or hashes", async () => {
	const server = await start();
	const created = await server.inject({
		method: "POST",
		url: "/v1/agent-tokens",
		headers,
		payload: { ...input, permissions: ["mcp:read", "mcp:call"] },
	});
	expect(created.statusCode).toBe(201);
	expect(created.headers["cache-control"]).toBe("no-store");
	const agent = created.json<AgentTokenSecret>();
	expect(
		(await server.inject({ url: "/v1/api-tokens", headers })).json().tokens,
	).toEqual([]);
	const apiToken = (
		await server.inject({
			method: "POST",
			url: "/v1/api-tokens",
			headers,
			payload: input,
		})
	).json();
	for (const [method, url, payload] of [
		["GET", "/v1/agent-tokens", undefined],
		["POST", "/v1/agent-tokens", input],
		["PATCH", `/v1/agent-tokens/${agent.token.id}`, input],
		[
			"POST",
			`/v1/agent-tokens/${agent.token.id}/roll`,
			{ ttlDays: 7, previousTokenTtlSeconds: 0 },
		],
		["DELETE", `/v1/agent-tokens/${agent.token.id}`, undefined],
	] as const) {
		expect((await server.inject({ method, url, payload })).statusCode).toBe(
			401,
		);
		expect(
			(
				await server.inject({
					method,
					url,
					payload,
					headers: { authorization: `Bearer ${apiToken.secret}` },
				})
			).statusCode,
		).toBe(403);
		expect(
			(
				await server.inject({
					method,
					url,
					payload,
					headers: { authorization: `Bearer ${agent.secret}` },
				})
			).statusCode,
		).toBe(401);
	}
	for (const url of [
		"/v1/models",
		"/v1/team",
		"/v1/api-tokens",
		"/v1/routing",
		"/v1/telemetry/events",
		`/%761/${server.workspaceId}/agent-tokens`,
	]) {
		expect(
			(
				await server.inject({
					url,
					headers: { authorization: `Bearer ${agent.secret}` },
				})
			).statusCode,
		).toBe(401);
	}
	expect(
		(
			await server.inject({
				method: "POST",
				url: "/v1/chat",
				headers: { authorization: `Bearer ${agent.secret}` },
				payload: {},
			})
		).statusCode,
	).toBe(401);
	for (const [collection, id] of [
		["agent-tokens", apiToken.token.id],
		["api-tokens", agent.token.id],
	]) {
		expect(
			(
				await server.inject({
					method: "DELETE",
					url: `/v1/${collection}/${id}`,
					headers,
				})
			).statusCode,
		).toBe(404);
	}
	expect(
		(
			await server.inject({
				method: "PATCH",
				url: `/v1/agent-tokens/${agent.token.id}`,
				headers,
				payload: {
					name: "Renamed agent",
					description: "Updated",
					permissions: [],
				},
			})
		).json().permissions,
	).toEqual([]);
	const rolled = (
		await server.inject({
			method: "POST",
			url: `/v1/agent-tokens/${agent.token.id}/roll`,
			headers,
			payload: { ttlDays: "never", previousTokenTtlSeconds: 3600 },
		})
	).json<AgentTokenSecret>();
	expect(rolled.token.previousTokens).toHaveLength(1);
	expect(rolled.token.permissions).toEqual([]);
	const revoked = await server.inject({
		method: "DELETE",
		url: `/v1/agent-tokens/${agent.token.id}`,
		headers,
	});
	expect(revoked.json()).toMatchObject({
		status: "revoked",
		previousTokens: [],
	});
	const listed = await server.inject({ url: "/v1/agent-tokens", headers });
	expect(listed.json().tokens).toHaveLength(1);
	expect(
		listed
			.json()
			.actions.map((action: { action: string }) => action.action)
			.sort(),
	).toEqual(["created", "revoked", "rolled", "updated"]);
	for (const secret of [agent.secret, rolled.secret]) {
		expect(listed.body).not.toContain(secret);
		expect(listed.body).not.toContain(tokenHash(secret));
	}
	expect(
		(await server.inject({ url: "/v1/api-tokens", headers })).json().tokens[0]
			.status,
	).toBe("active");
});

it("rejects API grants and malformed agent grants without changing stored tokens or history", async () => {
	const server = await start();
	const issued = (
		await server.inject({
			method: "POST",
			url: "/v1/agent-tokens",
			headers,
			payload: input,
		})
	).json<AgentTokenSecret>();
	expect(issued.token.permissions).toEqual([]);
	for (const permissions of [
		["models:edit"],
		["inference:run"],
		["mcp:read", "mcp:read"],
		"mcp:call",
		null,
		[1],
	]) {
		for (const [method, url] of [
			["POST", "/v1/agent-tokens"],
			["PATCH", `/v1/agent-tokens/${issued.token.id}`],
		] as const) {
			expect(
				(
					await server.inject({
						method,
						url,
						headers,
						payload: { ...input, permissions },
					})
				).statusCode,
			).toBe(400);
		}
	}
	expect(
		(
			await server.inject({
				method: "POST",
				url: "/v1/api-tokens",
				headers,
				payload: { ...input, permissions: ["mcp:read"] },
			})
		).statusCode,
	).toBe(400);
	const settings = (
		await server.inject({ url: "/v1/agent-tokens", headers })
	).json();
	expect(settings.actions).toHaveLength(1);
	expect(settings.tokens[0].permissions).toEqual([]);
});

it("records the signed-in member and never accepts agent credentials for the API", async () => {
	const server = await start();
	expect((await server.inject("/v1/agent-tokens")).statusCode).toBe(401);
	const issued = (
		await server.inject({
			method: "POST",
			url: "/v1/agent-tokens",
			headers,
			payload: input,
		})
	).json<AgentTokenSecret>();
	const settings = (
		await server.inject({ url: "/v1/agent-tokens", headers })
	).json();
	expect(settings).toMatchObject({
		persistence: "memory",
		authenticationRequired: true,
	});
	expect(settings.actions[0]).toMatchObject({
		actor: "user",
		actorName: "Founder",
	});
	expect(
		(
			await server.inject({
				url: "/v1/models",
				headers: { authorization: `Bearer ${issued.secret}` },
			})
		).statusCode,
	).toBe(401);
});

it("fails closed when the agent token database is unavailable", async () => {
	const store = new AgentTokenStore("mongodb://127.0.0.1:1/unavailable");
	cleanups.push(() => store.close());
	await expect(store.settings(WS, true)).rejects.toMatchObject({
		statusCode: 503,
	});
	await expect(
		store.authenticate(`agt_${randomUUID()}_${"x".repeat(43)}`),
	).rejects.toMatchObject({ statusCode: 503 });
	await expect(store.create(WS, input, "owner")).rejects.toMatchObject({
		statusCode: 503,
	});
}, 10000);
