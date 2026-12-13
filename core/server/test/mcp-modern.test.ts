import { afterEach, describe, expect, it } from "vitest";
import { startChannels } from "./channel-helpers.js";
import {
	MODERN,
	modernClient,
	SERVER_INFO,
	SUBSCRIPTION_ID,
	startEvents,
} from "./mcp-events-helpers.js";

const cleanups: Array<() => Promise<unknown>> = [];
afterEach(async () => {
	for (const close of cleanups.splice(0)) await close();
});

const LEGACY = ["2025-11-25", "2025-06-18", "2025-03-26"];

describe("MCP 2026-07-28 on POST /mcp", () => {
	it("describes itself to server/discover without a handshake", async () => {
		const { agent, modern } = await startEvents(cleanups);
		const scout = await agent("Scout");
		const { status, body } = await modern(scout.secret, "server/discover");
		expect(status).toBe(200);
		expect(body.result).toEqual({
			resultType: "complete",
			supportedVersions: [MODERN, ...LEGACY],
			capabilities: {
				tools: {},
				extensions: { "io.modelcontextprotocol/events": {} },
				events: {},
			},
			instructions: expect.any(String),
			ttlMs: 60_000,
			cacheScope: "private",
			_meta: {
				[SERVER_INFO]: { name: "autonomo.us", version: expect.any(String) },
			},
		});
	});

	it("leaves events out of a deployment that cannot offer them", async () => {
		const gateway = await startChannels(cleanups);
		const { modern } = modernClient(gateway.origin);
		const scout = await gateway.agent("Scout");
		const discovered = await modern(scout.secret, "server/discover");
		expect(discovered.body.result?.capabilities).toEqual({ tools: {} });
		const listed = await modern(scout.secret, "events/list");
		expect(listed.status).toBe(404);
		expect(listed.body.error?.code).toBe(-32601);
	});

	it("shapes every result and marks lists as cacheable", async () => {
		const { agent, modern } = await startEvents(cleanups);
		const scout = await agent("Scout");
		const listed = await modern(scout.secret, "tools/list");
		expect(listed.status).toBe(200);
		expect(listed.body.result).toMatchObject({
			resultType: "complete",
			ttlMs: 60_000,
			cacheScope: "private",
			_meta: { [SERVER_INFO]: { name: "autonomo.us" } },
		});
		const tools = (listed.body.result?.tools ?? []) as Array<{ name: string }>;
		expect(tools.map((tool) => tool.name)).toContain("synapse_search");
		const called = await modern(scout.secret, "tools/call", {
			name: "synapse_search",
			arguments: { query: "anything" },
		});
		expect(called.status).toBe(200);
		expect(called.body.result).toMatchObject({
			resultType: "complete",
			content: [{ type: "text" }],
			_meta: { [SERVER_INFO]: { name: "autonomo.us" } },
		});
	});

	it("refuses a request that does not say its version and capabilities", async () => {
		const { agent, origin } = await startEvents(cleanups);
		const scout = await agent("Scout");
		const send = async (meta: Record<string, unknown> | undefined) => {
			const response = await fetch(`${origin}/mcp`, {
				method: "POST",
				headers: {
					"content-type": "application/json",
					authorization: `Bearer ${scout.secret}`,
					"mcp-protocol-version": MODERN,
					"mcp-method": "tools/list",
				},
				body: JSON.stringify({
					jsonrpc: "2.0",
					id: 7,
					method: "tools/list",
					params: meta ? { _meta: meta } : {},
				}),
			});
			return {
				status: response.status,
				body: (await response.json()) as {
					id: unknown;
					error: { code: number; message: string };
				},
			};
		};
		// The header alone asks for 2026-07-28; the body must say so too.
		const bare = await send(undefined);
		expect(bare.status).toBe(400);
		expect(bare.body).toMatchObject({ id: 7, error: { code: -32602 } });
		expect(bare.body.error.message).toContain("protocolVersion");
		const noCapabilities = await send({
			"io.modelcontextprotocol/protocolVersion": MODERN,
		});
		expect(noCapabilities.status).toBe(400);
		expect(noCapabilities.body.error.code).toBe(-32602);
		expect(noCapabilities.body.error.message).toContain("clientCapabilities");
	});

	it("refuses headers that disagree with the body", async () => {
		const { agent, modern } = await startEvents(cleanups);
		const scout = await agent("Scout");
		const call = { name: "synapse_search", arguments: { query: "x" } };
		const mismatched = async (headers: Record<string, string | undefined>) => {
			const { status, body } = await modern(scout.secret, "tools/call", call, {
				headers,
			});
			return { status, code: body.error?.code };
		};
		const refused = { status: 400, code: -32020 };
		expect(await mismatched({ "mcp-protocol-version": "2025-11-25" })).toEqual(
			refused,
		);
		expect(await mismatched({ "mcp-protocol-version": undefined })).toEqual(
			refused,
		);
		expect(await mismatched({ "mcp-method": "tools/list" })).toEqual(refused);
		expect(await mismatched({ "mcp-method": undefined })).toEqual(refused);
		expect(await mismatched({ "mcp-name": "synapse_read" })).toEqual(refused);
		expect(await mismatched({ "mcp-name": undefined })).toEqual(refused);
		// A name that does not fit a header travels as base64.
		const encoded = await modern(scout.secret, "tools/call", call, {
			headers: {
				"mcp-name": `=?base64?${Buffer.from(call.name).toString("base64")}?=`,
			},
		});
		expect(encoded.status).toBe(200);
		expect(encoded.body.result).toBeDefined();
	});

	it("names the versions it speaks when asked for another", async () => {
		const { agent, modern, rpc, origin } = await startEvents(cleanups);
		const scout = await agent("Scout");
		const { status, body } = await modern(
			scout.secret,
			"tools/list",
			{ _meta: { "io.modelcontextprotocol/protocolVersion": "2099-01-01" } },
			{ headers: { "mcp-protocol-version": "2099-01-01" } },
		);
		expect(status).toBe(400);
		expect(body.error).toEqual({
			code: -32022,
			message: "Unsupported protocol version",
			data: { supported: [MODERN, ...LEGACY], requested: "2099-01-01" },
		});
		// A client of an earlier version that names one nobody speaks is told the same.
		const legacy = await fetch(`${origin}/mcp`, {
			method: "POST",
			headers: {
				"content-type": "application/json",
				authorization: `Bearer ${scout.secret}`,
				"mcp-protocol-version": "1999-01-01",
			},
			body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
		});
		expect(legacy.status).toBe(400);
		expect(await rpc(scout.secret, "tools/list")).toHaveProperty("result");
	});

	it("answers an unknown method with 404, and has no ping", async () => {
		const { agent, modern } = await startEvents(cleanups);
		const scout = await agent("Scout");
		for (const method of ["resources/list", "ping", "initialized"]) {
			const { status, body } = await modern(scout.secret, method);
			expect(status).toBe(404);
			expect(body.error?.code).toBe(-32601);
		}
	});

	it("acknowledges subscriptions/listen with nothing to send, and ends it", async () => {
		const { agent, stream, modern } = await startEvents(cleanups);
		const scout = await agent("Scout");
		const opened = await stream(
			scout.secret,
			"subscriptions/listen",
			{ notifications: { toolsListChanged: true } },
			"listen-1",
		);
		expect(opened.status).toBe(200);
		expect(await opened.rest()).toEqual([
			{
				jsonrpc: "2.0",
				method: "notifications/subscriptions/acknowledged",
				params: {
					// The tools change only with a deployment: no filter is honored.
					notifications: {},
					_meta: { [SUBSCRIPTION_ID]: "listen-1" },
				},
			},
			{
				jsonrpc: "2.0",
				id: "listen-1",
				result: {
					resultType: "complete",
					_meta: {
						[SUBSCRIPTION_ID]: "listen-1",
						[SERVER_INFO]: { name: "autonomo.us", version: expect.any(String) },
					},
				},
			},
		]);
		const invalid = await modern(scout.secret, "subscriptions/listen", {
			notifications: "all",
		});
		expect(invalid.body.error?.code).toBe(-32602);
	});

	it("still serves clients that open with initialize", async () => {
		const { agent, rpc } = await startEvents(cleanups);
		const scout = await agent("Scout");
		const initialized = await rpc(scout.secret, "initialize", {
			protocolVersion: "2025-06-18",
			capabilities: {},
			clientInfo: { name: "test", version: "1" },
		});
		expect(initialized.result).toEqual({
			protocolVersion: "2025-06-18",
			capabilities: { tools: { listChanged: false }, events: {} },
			serverInfo: { name: "autonomo.us", version: expect.any(String) },
			instructions: expect.any(String),
		});
		// initialize negotiates only the versions that have a handshake.
		expect(
			(await rpc(scout.secret, "initialize", { protocolVersion: MODERN }))
				.result,
		).toMatchObject({ protocolVersion: "2025-11-25" });
		expect((await rpc(scout.secret, "ping")).result).toEqual({});
		const listed = (await rpc(scout.secret, "tools/list")).result as Record<
			string,
			unknown
		>;
		expect(Object.keys(listed)).toEqual(["tools"]);
		const unknown = await rpc(scout.secret, "resources/list");
		expect(unknown.error?.code).toBe(-32601);
	});
});
