import { createHmac } from "node:crypto";
import type {
	AgentTokenSettings,
	AgentWakePayload,
	AgentWebhook,
	AgentWebhookDeliveries,
	AgentWebhookDetails,
	AgentWebhookSecret,
	AgentWebhookTestResult,
	BoardCard,
	BotDetails,
} from "@autonomo.us/common";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
	WebhookRequest,
	WebhookResponse,
	WebhookTransport,
} from "../src/agent-webhooks/delivery.js";
import { settleBackgroundWork } from "../src/server.js";
import { startChannels } from "./channel-helpers.js";

const cleanups: Array<() => Promise<unknown>> = [];
afterEach(async () => {
	for (const close of cleanups.splice(0)) await close();
});

type Received = {
	url: string;
	headers: Record<string, string>;
	raw: string;
	body: AgentWakePayload;
};
type Answer = number | WebhookResponse;

/**
 * A receiver for every webhook of a test gateway. It records each POST and
 * answers with the next queued status, or 200 when none is queued.
 */
function receiver() {
	const received: Received[] = [];
	const answers: Answer[] = [];
	let during: (() => Promise<unknown>) | undefined;
	const transport: WebhookTransport = Object.assign(
		async (request: WebhookRequest): Promise<WebhookResponse> => {
			received.push({
				url: request.url.toString(),
				headers: request.headers,
				raw: request.body,
				body: JSON.parse(request.body) as AgentWakePayload,
			});
			const work = during;
			during = undefined;
			await work?.();
			const answer = answers.shift() ?? 200;
			return typeof answer === "number"
				? { status: answer, retryAfter: null }
				: answer;
		},
		{ pinsAddress: false as const },
	);
	return {
		transport,
		received,
		/** Queues the statuses the next POSTs get. */
		answer: (...next: Answer[]) => answers.push(...next),
		/** Runs `work` while the next POST waits for its answer. */
		during: (work: () => Promise<unknown>) => {
			during = work;
		},
		for: (url: string) => received.filter((post) => post.url === url),
	};
}

/** A gateway with short webhook timings and a receiver that records every POST. */
async function start(timing: Record<string, unknown> = {}) {
	const hooks = receiver();
	const gateway = await startChannels(
		cleanups,
		{},
		{
			agentWebhooks: {
				transport: hooks.transport,
				timing: {
					gapMs: 40,
					retryDelaysMs: [30, 30, 30, 30],
					minRetryAfterMs: 30,
					...timing,
				},
			},
		},
	);
	/** Waits until every timer and POST the gateway started has finished. */
	const settle = () => settleBackgroundWork(gateway.server);
	const hook = (agentId: string, body: object, token?: string) =>
		gateway.ok<AgentWebhookSecret>(
			"POST",
			`/v1/agents/${agentId}/webhook`,
			{ body, token },
			201,
		);
	return { ...gateway, hooks, settle, hook };
}

/** Approves one of the agent's proposals, which wakes a proposals webhook. */
async function decide(
	api: Awaited<ReturnType<typeof start>>,
	secret: string,
	title: string,
) {
	const proposed = await api.tool<{ id: string }>(secret, "synapse_propose", {
		action: "create",
		title,
		body: "A note.",
		reason: "Needed.",
	});
	await api.ok("POST", `/v1/synapse/proposals/${proposed.data.id}/decide`, {
		body: { decision: "approve" },
	});
}

const verify = (secret: string, post: Received) => {
	const key = Buffer.from(secret.slice("whsec_".length), "base64");
	const expected = createHmac("sha256", key)
		.update(
			`${post.headers["webhook-id"]}.${post.headers["webhook-timestamp"]}.${post.raw}`,
		)
		.digest("base64");
	return post.headers["webhook-signature"] === `v1,${expected}`;
};
/** Checks a GitHub-style signature: the hex HMAC of the body, keyed by the text. */
const verifyGitHub = (secret: string, post: Received) =>
	post.headers["x-hub-signature-256"] ===
	`sha256=${createHmac("sha256", secret).update(post.raw).digest("hex")}`;
/** Checks a Stripe-style signature as Stripe's constructEvent does. */
const verifyStripe = (secret: string, post: Received) => {
	const parts = Object.fromEntries(
		(post.headers["stripe-signature"] ?? "")
			.split(",")
			.map((part) => part.split("=", 2)),
	);
	const expected = createHmac("sha256", secret)
		.update(`${parts.t}.${post.raw}`)
		.digest("hex");
	return parts.t === post.headers["webhook-timestamp"] && parts.v1 === expected;
};

describe("agent webhook settings", () => {
	it("lets a workspace admin set one up, change it, and read it without secrets", async () => {
		const { agent, ok, hook, refused } = await start();
		const scout = await agent("Scout");
		const created = await hook(scout.id, {
			url: "https://api.anthropic.com/v1/claude_code/routines/trig_01ABC/fire",
			authKey: "sk-ant-oat01-routine",
			headers: [{ name: "anthropic-version", value: "2023-06-01" }],
		});
		expect(created.secret).toMatch(/^whsec_[A-Za-z0-9+/]{43}=$/);
		expect(created.webhook).toMatchObject({
			agentId: scout.id,
			status: "active",
			events: [
				"organization",
				"board",
				"card-changes",
				"threads",
				"thread-changes",
				"proposals",
				"flags",
				"commitments",
				"agent",
				"videos",
				"budgets",
			],
			hasAuthKey: true,
			headerNames: ["anthropic-version"],
			signatureStyle: "standard",
			secretPrefix: `${created.secret.slice(0, 10)}…`,
			pendingEvents: 0,
		});
		const read = await ok<AgentWebhookDetails>(
			"GET",
			`/v1/agents/${scout.id}/webhook`,
		);
		expect(read.webhook).toEqual(created.webhook);
		expect(JSON.stringify(read)).not.toContain("sk-ant-oat01-routine");
		expect(JSON.stringify(read)).not.toContain(created.secret);
		expect(
			await refused("POST", `/v1/agents/${scout.id}/webhook`, {
				body: { url: "https://hooks.example.com/again" },
			}),
		).toMatchObject({ status: 409 });

		const changed = await ok<AgentWebhook>(
			"PATCH",
			`/v1/agents/${scout.id}/webhook`,
			{ body: { events: ["board"], authKey: null, enabled: false } },
		);
		expect(changed).toMatchObject({
			events: ["board"],
			hasAuthKey: false,
			headerNames: ["anthropic-version"],
			status: "paused",
		});
		const rotated = await ok<AgentWebhookSecret>(
			"POST",
			`/v1/agents/${scout.id}/webhook/secret`,
		);
		expect(rotated.secret).not.toBe(created.secret);

		// Every change is in the agent's history, without any secret.
		const history = (
			await ok<AgentTokenSettings>("GET", "/v1/agent-tokens")
		).actions
			.filter((action) => action.tokenId === scout.id)
			.map((action) => action.detail);
		expect(history).toEqual(
			expect.arrayContaining([
				"Webhook added: POSTs to api.anthropic.com on decisions, board cards, every change to its cards, board threads, every change to its threads, proposal decisions, flags, overdue commitments, agent settings, its videos, budgets.",
				"Webhook changed: wakes on board cards; auth key removed; paused.",
				"Webhook signing secret replaced. The old one no longer verifies.",
			]),
		);
		expect(history.join(" ")).not.toContain("routines/trig_01ABC");

		await ok("DELETE", `/v1/agents/${scout.id}/webhook`, {}, 204);
		expect(
			(await ok<AgentWebhookDetails>("GET", `/v1/agents/${scout.id}/webhook`))
				.webhook,
		).toBeNull();
	});

	it("refuses URLs, headers, and keys that could reach the wrong place", async () => {
		const { agent, refused } = await start();
		const scout = await agent("Scout");
		const create = (body: object) =>
			refused("POST", `/v1/agents/${scout.id}/webhook`, { body });
		const cases: Array<[object, string]> = [
			[{ url: "http://hooks.example.com/x" }, "must use https"],
			[{ url: "https://localhost/x" }, "full host name"],
			[{ url: "https://hooks.internal/x" }, "public host name"],
			[{ url: "https://10.0.0.8/x" }, "not an IP address"],
			[{ url: "https://[::1]/x" }, "not an IP address"],
			[{ url: "https://hooks.example.com:8443/x" }, "default https port"],
			[{ url: "https://user:pw@hooks.example.com/x" }, "user name"],
			[{ url: "https://hooks.example.com/x#frag" }, "fragment"],
			[
				{
					url: "https://hooks.example.com/x",
					headers: [{ name: "Host", value: "evil.example" }],
				},
				"sets Host itself",
			],
			[
				{
					url: "https://hooks.example.com/x",
					headers: [{ name: "Webhook-Signature", value: "v1,forged" }],
				},
				"sets Webhook-Signature itself",
			],
			[
				{
					url: "https://hooks.example.com/x",
					headers: [{ name: "Stripe-Signature", value: "t=1,v1=forged" }],
				},
				"sets Stripe-Signature itself",
			],
			[
				{
					url: "https://hooks.example.com/x",
					headers: [{ name: "X-Hub-Signature-256", value: "sha256=forged" }],
				},
				"sets X-Hub-Signature-256 itself",
			],
			[
				{
					url: "https://hooks.example.com/x",
					authKey: "key",
					headers: [{ name: "Authorization", value: "Bearer other" }],
				},
				"not both",
			],
			[
				{
					url: "https://hooks.example.com/x",
					headers: [{ name: "X-Note", value: "line\r\nX-Injected: 1" }],
				},
				"one line",
			],
			[
				{
					url: "https://hooks.example.com/x",
					headers: [
						{ name: "X-Key", value: "a" },
						{ name: "x-key", value: "b" },
					],
				},
				"set twice",
			],
			[{ url: "https://hooks.example.com/x", authKey: "has space" }, "spaces"],
		];
		for (const [body, message] of cases) {
			const result = await create(body);
			expect(result.status, JSON.stringify(body)).toBe(400);
			expect(result.message, JSON.stringify(body)).toContain(message);
		}
		expect(
			await create({ url: "https://hooks.example.com/x", events: [] }),
		).toMatchObject({ status: 400 });
		expect(
			await create({
				url: "https://hooks.example.com/x",
				signatureStyle: "sha1",
			}),
		).toMatchObject({ status: 400 });
	});

	it("signs in the style the receiver's library checks, and keeps the secret when it changes", async () => {
		const { agent, ok, hook, hooks, refused } = await start();
		const scout = await agent("Scout");
		const created = await hook(scout.id, {
			url: "https://hooks.example.com/scout",
			signatureStyle: "github",
			events: ["proposals"],
		});
		expect(created.secret).toMatch(/^whsec_/);
		expect(created.webhook.signatureStyle).toBe("github");
		expect(
			(await ok<AgentWebhookDetails>("GET", `/v1/agents/${scout.id}/webhook`))
				.webhook?.signatureStyle,
		).toBe("github");

		await ok("POST", `/v1/agents/${scout.id}/webhook/test`);
		const github = hooks.received[0];
		expect(verifyGitHub(created.secret, github)).toBe(true);
		expect(github.headers["x-github-event"]).toBe("agent.wake");
		expect(github.headers["x-github-delivery"]).toBe(
			github.headers["webhook-id"],
		);
		expect(github.headers["webhook-signature"]).toBeUndefined();
		expect(github.headers["stripe-signature"]).toBeUndefined();

		const changed = await ok<AgentWebhook>(
			"PATCH",
			`/v1/agents/${scout.id}/webhook`,
			{ body: { signatureStyle: "stripe" } },
		);
		expect(changed).toMatchObject({
			signatureStyle: "stripe",
			secretPrefix: created.webhook.secretPrefix,
		});
		await ok("POST", `/v1/agents/${scout.id}/webhook/test`);
		const stripe = hooks.received[1];
		expect(verifyStripe(created.secret, stripe)).toBe(true);
		expect(stripe.headers["webhook-signature"]).toBeUndefined();
		expect(stripe.headers["x-hub-signature-256"]).toBeUndefined();

		await ok("PATCH", `/v1/agents/${scout.id}/webhook`, {
			body: { signatureStyle: "standard" },
		});
		await ok("POST", `/v1/agents/${scout.id}/webhook/test`);
		expect(verify(created.secret, hooks.received[2])).toBe(true);

		for (const signatureStyle of [null, "sha1"])
			expect(
				await refused("PATCH", `/v1/agents/${scout.id}/webhook`, {
					body: { signatureStyle },
				}),
			).toMatchObject({ status: 400 });

		const history = (
			await ok<AgentTokenSettings>("GET", "/v1/agent-tokens")
		).actions
			.filter((action) => action.tokenId === scout.id)
			.map((action) => action.detail);
		expect(history).toEqual(
			expect.arrayContaining([
				"Webhook added: POSTs to hooks.example.com on proposal decisions. Signed as GitHub.",
				"Webhook changed: signed as Stripe.",
				"Webhook changed: signed as Standard Webhooks.",
			]),
		);
	});

	it("is for workspace admins, and only for agents that use MCP", async () => {
		const { agent, ok, refused, join, apiToken, hook } = await start();
		const scout = await agent("Scout");
		const member = await join("member@example.com");
		expect(
			await refused("GET", `/v1/agents/${scout.id}/webhook`, {
				token: member.token,
			}),
		).toMatchObject({ status: 403 });
		expect(
			await refused("POST", `/v1/agents/${scout.id}/webhook`, {
				token: member.token,
				body: { url: "https://hooks.example.com/x" },
			}),
		).toMatchObject({ status: 403 });
		const token = await apiToken(["synapse:read", "synapse:edit"]);
		expect(
			(
				await refused("GET", `/v1/agents/${scout.id}/webhook`, {
					token,
				})
			).status,
		).toBeGreaterThanOrEqual(401);
		// The log is for the same people.
		expect(
			await refused("GET", `/v1/agents/${scout.id}/webhook/deliveries`, {
				token: member.token,
			}),
		).toMatchObject({ status: 403 });
		// An agent's own credential reaches no REST route.
		expect(
			await refused("GET", `/v1/agents/${scout.id}/webhook`, {
				token: scout.secret,
			}),
		).toMatchObject({ status: 401 });

		const bot = await ok<BotDetails>(
			"POST",
			"/v1/bots",
			{ body: { name: "Helper", instructions: "Help.", model: "auto" } },
			201,
		);
		expect(
			await refused("POST", `/v1/agents/${bot.id}/webhook`, {
				body: { url: "https://hooks.example.com/x" },
			}),
		).toMatchObject({
			status: 409,
			message: expect.stringContaining("no webhook"),
		});
		expect(
			await refused(
				"POST",
				"/v1/agents/00000000-0000-4000-8000-000000000001/webhook",
				{ body: { url: "https://hooks.example.com/x" } },
			),
		).toMatchObject({ status: 404 });

		// Revoking an agent deletes its webhook and the receiver's credentials.
		await hook(scout.id, { url: "https://hooks.example.com/x", authKey: "k" });
		await ok("DELETE", `/v1/agent-tokens/${scout.id}`);
		expect(
			(await ok<AgentWebhookDetails>("GET", `/v1/agents/${scout.id}/webhook`))
				.webhook,
		).toBeNull();
		expect(
			await refused("POST", `/v1/agents/${scout.id}/webhook`, {
				body: { url: "https://hooks.example.com/x" },
			}),
		).toMatchObject({ status: 409, message: "This agent has been revoked." });
	});
});

describe("what wakes an agent", () => {
	it("tells the proposing agent when a workspace admin decides", async () => {
		const { agent, tool, ok, hook, hooks, settle } = await start();
		const scout = await agent("Scout");
		await hook(scout.id, {
			url: "https://hooks.example.com/scout",
			events: ["proposals"],
		});
		const propose = async (title: string) =>
			(
				await tool<{ id: string }>(scout.secret, "synapse_propose", {
					action: "create",
					title,
					body: "Fix the [[link]].",
					reason: "Broken links.",
				})
			).data.id;
		const kept = await propose("Ada Lovelace");
		const dropped = await propose("Charles Babbage");
		await ok("POST", `/v1/synapse/proposals/${kept}/decide`, {
			body: { decision: "approve" },
		});
		await ok("POST", `/v1/synapse/proposals/${dropped}/decide`, {
			body: { decision: "reject", reason: "Duplicate." },
		});
		await settle();
		// Two decisions in quick succession wake the agent once.
		expect(hooks.received).toHaveLength(1);
		expect(hooks.received[0].body.data.events).toEqual([
			expect.objectContaining({
				type: "proposal.decided",
				proposalId: kept,
				action: "create",
				title: "Ada Lovelace",
				status: "approved",
				decidedBy: "Founder",
			}),
			expect.objectContaining({ proposalId: dropped, status: "rejected" }),
		]);
		const text = hooks.received[0].body.text;
		expect(text).toContain(
			'Founder approved your proposal to create "Ada Lovelace"',
		);
		expect(text).toContain("synapse_proposals");
		expect(text).not.toContain("Duplicate.");
	});
});

describe("delivery", () => {
	it("retries a failed POST with the same id, then records the success", async () => {
		const api = await start();
		const { agent, ok, hook, hooks, settle } = api;
		const scout = await agent("Scout");
		await hook(scout.id, { url: "https://hooks.example.com/scout" });
		hooks.answer(500, 503);
		await decide(api, scout.secret, "Retry me");
		await settle();
		expect(hooks.received).toHaveLength(3);
		const ids = new Set(
			hooks.received.map((wake) => wake.headers["webhook-id"]),
		);
		expect(ids.size).toBe(1);
		expect(new Set(hooks.received.map((wake) => wake.raw)).size).toBe(1);
		const { webhook } = await ok<AgentWebhookDetails>(
			"GET",
			`/v1/agents/${scout.id}/webhook`,
		);
		expect(webhook).toMatchObject({
			status: "active",
			consecutiveFailures: 0,
			lastError: null,
			pendingEvents: 0,
			nextAttemptAt: null,
		});
		expect(webhook?.lastDeliveryAt).not.toBeNull();
		expect(webhook?.lastFailureAt).not.toBeNull();
	});

	it("waits as a 429 asks without using up attempts, and stops on 410", async () => {
		const api = await start({ retryDelaysMs: [] });
		const { agent, ok, hook, hooks, settle } = api;
		const scout = await agent("Scout");
		await hook(scout.id, { url: "https://hooks.example.com/scout" });
		// One attempt per delivery, yet three 429s in a row still deliver.
		hooks.answer(429, { status: 429, retryAfter: "0" }, 429);
		await decide(api, scout.secret, "Busy receiver");
		await settle();
		expect(hooks.received).toHaveLength(4);
		let { webhook } = await ok<AgentWebhookDetails>(
			"GET",
			`/v1/agents/${scout.id}/webhook`,
		);
		expect(webhook).toMatchObject({ status: "active", lastError: null });

		hooks.answer(410);
		await decide(api, scout.secret, "Receiver gone");
		await settle();
		({ webhook } = await ok<AgentWebhookDetails>(
			"GET",
			`/v1/agents/${scout.id}/webhook`,
		));
		expect(webhook).toMatchObject({
			status: "disabled",
			disabledReason: "gone",
			lastError: "http_410",
		});
		const before = hooks.received.length;
		await decide(api, scout.secret, "Nobody listens");
		await settle();
		expect(hooks.received).toHaveLength(before);

		// Starting it again clears the failure.
		await ok("PATCH", `/v1/agents/${scout.id}/webhook`, {
			body: { enabled: true },
		});
		await decide(api, scout.secret, "Back again");
		await settle();
		expect(hooks.received).toHaveLength(before + 1);
	});

	it("switches a webhook off after five deliveries in a row fail", async () => {
		const api = await start({ retryDelaysMs: [] });
		const { agent, ok, hook, hooks, settle } = api;
		const scout = await agent("Scout");
		await hook(scout.id, { url: "https://hooks.example.com/scout" });
		hooks.answer(500, 500, 500, 500, 401);
		for (let round = 1; round <= 5; round++) {
			await decide(api, scout.secret, `Attempt ${round}`);
			await settle();
		}
		expect(hooks.received).toHaveLength(5);
		const { webhook } = await ok<AgentWebhookDetails>(
			"GET",
			`/v1/agents/${scout.id}/webhook`,
		);
		expect(webhook).toMatchObject({
			status: "disabled",
			disabledReason: "failures",
			consecutiveFailures: 5,
			lastError: "http_401",
		});
	});

	it("sends nothing while paused, and a test POST reports the receiver's answer", async () => {
		const api = await start();
		const { agent, ok, hook, hooks, settle } = api;
		const scout = await agent("Scout");
		const created = await hook(scout.id, {
			url: "https://hooks.example.com/scout",
		});
		await ok("PATCH", `/v1/agents/${scout.id}/webhook`, {
			body: { enabled: false },
		});
		await decide(api, scout.secret, "While paused");
		await settle();
		expect(hooks.received).toEqual([]);

		const passed = await ok<AgentWebhookTestResult>(
			"POST",
			`/v1/agents/${scout.id}/webhook/test`,
		);
		expect(passed).toMatchObject({ ok: true, status: 200, error: null });
		expect(hooks.received[0].body.data.events).toEqual([
			expect.objectContaining({ type: "webhook.test", requestedBy: "Founder" }),
		]);
		expect(hooks.received[0].body.text).toContain("nothing to do");
		expect(verify(created.secret, hooks.received[0])).toBe(true);

		hooks.answer(401);
		expect(
			await ok<AgentWebhookTestResult>(
				"POST",
				`/v1/agents/${scout.id}/webhook/test`,
			),
		).toMatchObject({ ok: false, status: 401, error: "http_401" });
		// A test changes nothing about the webhook's record.
		const { webhook } = await ok<AgentWebhookDetails>(
			"GET",
			`/v1/agents/${scout.id}/webhook`,
		);
		expect(webhook).toMatchObject({
			status: "paused",
			consecutiveFailures: 0,
			lastError: null,
		});
	});
});

describe("the delivery log", () => {
	/** A gateway whose agent has a webhook, and a way to read its log. */
	async function logged(
		timing = {},
		body: object = {},
		permissions?: string[],
	) {
		const api = await start(timing);
		const scout = await api.agent("Scout", permissions);
		await api.hook(scout.id, {
			url: "https://hooks.example.com/secret-path",
			authKey: "sk-secret-key",
			...body,
		});
		const log = async (query = "") =>
			(
				await api.ok<AgentWebhookDeliveries>(
					"GET",
					`/v1/agents/${scout.id}/webhook/deliveries${query}`,
				)
			).deliveries;
		return { ...api, scout, log };
	}

	it("lists each delivery with its events, status, and attempts, latest first", async () => {
		const api = await logged({ retryDelaysMs: [30] });
		const { ok, hooks, settle, scout, log } = api;
		expect(await log()).toEqual([]);
		hooks.answer(500);
		await decide(api, scout.secret, "Second try");
		await settle();
		hooks.answer(500, 503);
		await decide(api, scout.secret, "Never works");
		await settle();
		hooks.answer(401);
		await ok("POST", `/v1/agents/${scout.id}/webhook/test`);

		const rows = await log();
		expect(rows).toMatchObject([
			{
				kind: "test",
				status: "failed",
				events: [{ type: "webhook.test" }],
				attempts: [{ status: 401, error: "http_401" }],
			},
			{
				kind: "events",
				status: "failed",
				attempts: [{ error: "http_500" }, { error: "http_503" }],
			},
			{
				id: hooks.received[0].headers["webhook-id"],
				kind: "events",
				status: "delivered",
				reason: null,
				host: "hooks.example.com",
				signatureStyle: "standard",
				nextAttemptAt: null,
				events: [
					{
						type: "proposal.decided",
						summary:
							'Founder approved your proposal to create "Second try" in the shared Synapse.',
						withheld: null,
					},
				],
				attempts: [
					{ status: 500, error: "http_500" },
					{ status: 200, error: null },
				],
			},
		]);
		expect(await log("?limit=1")).toHaveLength(1);
		// The URL's path can carry a secret, as the auth key does.
		expect(JSON.stringify(rows)).not.toMatch(/secret-path|sk-secret-key/);

		await ok("DELETE", `/v1/agents/${scout.id}/webhook`, {}, 204);
		expect(await log()).toEqual([]);
		await api.hook(scout.id, { url: "https://hooks.example.com/new" });
		expect(await log()).toEqual([]);
	});

	it("names the host and signature a POST had, not those saved while it was out", async () => {
		const api = await logged({}, { signatureStyle: "github" });
		const { ok, hooks, settle, scout, log } = api;
		hooks.during(() =>
			ok("PATCH", `/v1/agents/${scout.id}/webhook`, {
				body: { url: "https://new.example.com/x", signatureStyle: "stripe" },
			}),
		);
		await decide(api, scout.secret, "Moving house");
		await settle();
		expect(hooks.received[0].url).toContain("hooks.example.com");
		expect(await log()).toMatchObject([
			{
				status: "delivered",
				host: "hooks.example.com",
				signatureStyle: "github",
			},
		]);
	});

	it("shows a delivery that waits for its retry, and one a pause called off", async () => {
		const api = await logged({ retryDelaysMs: [60_000] });
		const { ok, hooks, scout, log } = api;
		hooks.answer(500);
		await decide(api, scout.secret, "Later");
		await vi.waitFor(async () =>
			expect(await log()).toMatchObject([
				{
					status: "retrying",
					nextAttemptAt: expect.any(String),
					attempts: [{ error: "http_500" }],
				},
			]),
		);
		await ok("PATCH", `/v1/agents/${scout.id}/webhook`, {
			body: { enabled: false },
		});
		expect(await log()).toMatchObject([
			{ status: "dropped", reason: "stopped", nextAttemptAt: null },
		]);
	});

	it("checks the grants again before a retry, and says what it withheld", async () => {
		const api = await logged(
			{ retryDelaysMs: [800] },
			{ events: ["shared-notes"] },
		);
		const { ok, hooks, settle, scout, log } = api;
		hooks.answer(500);
		await ok(
			"POST",
			"/v1/synapse/spaces/shared/notes",
			{ body: { title: "Ada Lovelace", body: "First." } },
			201,
		);
		await vi.waitFor(() => expect(hooks.received).toHaveLength(1));
		await ok("PATCH", `/v1/agent-tokens/${scout.id}`, {
			body: { name: "Scout", description: "", permissions: ["mcp:read"] },
		});
		await settle();
		expect(hooks.received).toHaveLength(1);
		expect(await log()).toMatchObject([
			{
				status: "dropped",
				reason: "withheld",
				events: [{ type: "synapse.note_created", withheld: "grant" }],
				attempts: [{ error: "http_500" }],
			},
		]);
	});

	it("says when a grant was taken away, or news went stale, before the first POST", async () => {
		// Without the agent's settings, which would tell it of the lost grant.
		const api = await logged(
			{ gapMs: 500 },
			{ events: ["board", "card-changes"] },
			["mcp:read", "mcp:call", "board:act"],
		);
		const { ok, hooks, settle, scout, log, workspaceId } = api;
		const base = `/v1/${workspaceId}/board/cards`;
		const give = (title: string) =>
			ok<BoardCard>(
				"POST",
				base,
				{ body: { title, assignee: { kind: "agent", id: scout.id } } },
				201,
			);
		const card = await give("Mine for a moment");
		await ok("DELETE", `${base}/${card.id}`, {}, 204);
		await settle();
		expect(hooks.received).toHaveLength(1);
		expect(await log()).toMatchObject([
			{
				status: "delivered",
				events: [
					{ type: "card.assigned", withheld: "stale" },
					{ type: "card.changed", withheld: null },
				],
			},
		]);

		await give("Not for long");
		await ok("PATCH", `/v1/agent-tokens/${scout.id}`, {
			body: {
				name: "Scout",
				description: "",
				permissions: ["mcp:read", "mcp:call"],
			},
		});
		await settle();
		expect(hooks.received).toHaveLength(1);
		expect((await log("?limit=1"))[0]).toMatchObject({
			status: "dropped",
			reason: "withheld",
			events: [{ type: "card.assigned", withheld: "grant" }],
			attempts: [],
		});
	});
});

describe("what else in the app wakes an agent", () => {
	/** The events an agent's receiver got, in order, once nothing is waiting. */
	const heard = (
		hooks: ReturnType<typeof receiver>,
		url = "https://hooks.example.com/scout",
	) => hooks.for(url).flatMap((wake) => wake.body.data.events);

	it("reports notes that change in the shared space and in the agent's own", async () => {
		const { agent, tool, ok, hook, hooks, settle } = await start();
		const scout = await agent("Scout");
		const quill = await agent("Quill");
		await hook(scout.id, {
			url: "https://hooks.example.com/scout",
			events: ["shared-notes", "own-notes"],
		});
		await hook(quill.id, {
			url: "https://hooks.example.com/quill",
			events: ["own-notes"],
		});
		await ok(
			"POST",
			"/v1/synapse/spaces/shared/notes",
			{ body: { title: "Ada Lovelace", body: "Wrote the first program." } },
			201,
		);
		await ok("PATCH", "/v1/synapse/spaces/shared/notes/Ada%20Lovelace", {
			body: { title: "Ada" },
		});
		await ok("POST", "/v1/synapse/spaces/shared/import", {
			body: {
				files: [
					{ path: "Grace.md", content: "One." },
					{ path: "Linus.md", content: "Two." },
				],
			},
		});
		// What the agent writes in its own space is no news to it; what a
		// person writes there is.
		await tool(scout.secret, "synapse_create", { title: "Scratch" });
		await ok(
			"POST",
			`/v1/synapse/spaces/agent-${scout.id}/notes`,
			{ body: { title: "From Jared" } },
			201,
		);
		await ok("DELETE", "/v1/synapse/spaces/shared/notes/Ada", {}, 204);
		await settle();

		const by = expect.objectContaining({ kind: "user", name: "Founder" });
		expect(heard(hooks)).toEqual([
			{
				type: "synapse.note_created",
				at: expect.any(String),
				space: "shared",
				title: "Ada Lovelace",
				previousTitle: null,
				by,
			},
			expect.objectContaining({
				type: "synapse.note_updated",
				title: "Ada",
				previousTitle: "Ada Lovelace",
			}),
			expect.objectContaining({
				type: "synapse.imported",
				space: "shared",
				created: 2,
				updated: 0,
			}),
			expect.objectContaining({
				type: "synapse.note_created",
				space: "agent",
				title: "From Jared",
			}),
			expect.objectContaining({ type: "synapse.note_deleted", title: "Ada" }),
		]);
		// Another agent's own space is nobody else's business.
		expect(heard(hooks, "https://hooks.example.com/quill")).toEqual([]);
		const sent = hooks.received.map((wake) => wake.raw).join("\n");
		expect(sent).not.toContain("first program");
	});

	it("tells an agent when its own settings change", async () => {
		const { agent, ok, hook, hooks, settle } = await start();
		const scout = await agent("Scout");
		await hook(scout.id, {
			url: "https://hooks.example.com/scout",
			events: ["agent"],
		});
		// Saving the same settings again is not a change.
		await ok("PATCH", `/v1/agent-tokens/${scout.id}`, {
			body: {
				name: "Scout",
				description: "",
				permissions: ["mcp:read", "mcp:call"],
			},
		});
		await ok("PATCH", `/v1/agent-tokens/${scout.id}`, {
			body: {
				name: "Scout 2",
				description: "",
				permissions: ["mcp:read", "mcp:call", "web:fetch"],
			},
		});
		await ok("POST", `/v1/agent-tokens/${scout.id}/roll`, {
			body: { ttlDays: 7, previousTokenTtlSeconds: 3600 },
		});
		await settle();
		const by = expect.objectContaining({ kind: "user", name: "Founder" });
		expect(heard(hooks)).toEqual([
			{
				type: "agent.updated",
				at: expect.any(String),
				changes: ["name"],
				previousName: "Scout",
				by,
			},
			{
				type: "agent.permissions_changed",
				at: expect.any(String),
				added: ["web:fetch"],
				removed: [],
				by,
			},
			{
				type: "agent.token_rolled",
				at: expect.any(String),
				previousValidUntil: expect.any(String),
				by,
			},
		]);
		// The delivery names the agent as it is now called.
		expect(hooks.received[0].body.text).toContain(
			'Founder (person) renamed you from "Scout".',
		);
	});

	it("reports web access and routing to agents that hold the grant to use them", async () => {
		const { agent, ok, hook, hooks, settle } = await start();
		const scout = await agent("Scout");
		const fetcher = await agent("Fetcher", [
			"mcp:read",
			"mcp:call",
			"web:fetch",
		]);
		const chatter = await agent("Chatter", [
			"mcp:read",
			"mcp:call",
			"models:chat",
		]);
		for (const [who, id] of [
			["scout", scout.id],
			["fetcher", fetcher.id],
			["chatter", chatter.id],
		])
			await hook(id, {
				url: `https://hooks.example.com/${who}`,
				events: ["models", "web"],
			});
		const policy = await ok<object>("GET", "/v1/web/policy");
		await ok("PUT", "/v1/web/policy", { body: policy });
		// The dashboard saves failover inside the routing settings: a save
		// that changes only failover says so, and one that changes nothing
		// says nothing.
		const { config } = await ok<{
			config: { failover: { timeoutMs: number } };
		}>("GET", "/v1/routing");
		await ok("PUT", "/v1/routing", { body: config });
		await ok("PUT", "/v1/routing", {
			body: {
				...config,
				failover: {
					...config.failover,
					timeoutMs: config.failover.timeoutMs + 100,
				},
			},
		});
		await settle();

		const by = expect.objectContaining({ kind: "user", name: "Founder" });
		expect(heard(hooks, "https://hooks.example.com/fetcher")).toEqual([
			{ type: "web.changed", at: expect.any(String), change: "policy", by },
		]);
		expect(heard(hooks, "https://hooks.example.com/chatter")).toEqual([
			{
				type: "models.changed",
				at: expect.any(String),
				change: "failover",
				by,
			},
		]);
		// Neither concerns an agent that can neither fetch nor chat.
		expect(heard(hooks)).toEqual([]);
	});

	it("refuses a group it does not know and lists a webhook's groups in order", async () => {
		const { agent, hook, refused } = await start();
		const scout = await agent("Scout");
		expect(
			(
				await refused("POST", `/v1/agents/${scout.id}/webhook`, {
					body: { url: "https://hooks.example.com/x", events: ["everything"] },
				})
			).status,
		).toBe(400);
		const created = await hook(scout.id, {
			url: "https://hooks.example.com/scout",
			events: ["web", "own-notes", "proposals", "board"],
		});
		expect(created.webhook.events).toEqual([
			"board",
			"proposals",
			"own-notes",
			"web",
		]);
	});
});
