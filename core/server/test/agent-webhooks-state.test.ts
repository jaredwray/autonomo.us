import { randomUUID } from "node:crypto";
import {
	type AgentWakeEvent,
	agentWebhookHeaderProblem,
	agentWebhookUrlProblem,
	isClaudeRoutineUrl,
} from "@autonomo.us/common";
import { describe, expect, it } from "vitest";
import {
	type PostTarget,
	post,
	retryAfterMs,
	signature,
	signDelivery,
	type WebhookTransport,
	wakeText,
} from "../src/agent-webhooks/delivery.js";
import type { StoredAgentWebhook } from "../src/agent-webhooks/repository.js";
import {
	cardDecidedRef,
	claimed,
	enqueued,
	finished,
	mayHear,
	publicWebhook,
	switched,
	type WebhookTiming,
} from "../src/agent-webhooks/state.js";

// Build fake signing secrets at runtime so fixtures do not resemble leaked credentials.
const TEST_SECRET = `whsec_${Buffer.from("test-only-webhook-signing-key").toString("base64")}`;

const NOW = Date.parse("2026-11-15T10:00:00.000Z");
const timing: WebhookTiming = {
	gapMs: 5_000,
	leaseMs: 60_000,
	retryDelaysMs: [10_000, 60_000],
	failuresBeforeDisable: 2,
	minRetryAfterMs: 10_000,
	maxRetryAfterMs: 3_600_000,
	eventsPerDelivery: 3,
};
const iso = (ms: number) => new Date(ms).toISOString();

function stored(extra: Partial<StoredAgentWebhook> = {}): StoredAgentWebhook {
	return {
		agentId: randomUUID(),
		workspaceId: randomUUID(),
		url: "https://hooks.example.com/agent",
		secret: TEST_SECRET,
		authKey: null,
		headers: [],
		events: ["proposals"],
		status: "active",
		disabledReason: null,
		consecutiveFailures: 0,
		lastDeliveryAt: null,
		lastFailureAt: null,
		lastError: null,
		createdAt: iso(NOW),
		createdBy: "Founder",
		updatedAt: iso(NOW),
		queue: [],
		omitted: 0,
		delivery: null,
		dueAt: null,
		leaseId: null,
		leaseUntil: null,
		recentKeys: [],
		channelSeqs: {},
		version: 1,
		...extra,
	};
}
const decision = (n: number): AgentWakeEvent => ({
	type: "proposal.decided",
	at: iso(NOW),
	proposalId: `p${n}`,
	action: "update",
	title: "Note",
	status: "approved",
	decidedBy: "Jared",
});
const note = (
	title: string,
	type:
		| "synapse.note_created"
		| "synapse.note_updated"
		| "synapse.note_deleted" = "synapse.note_updated",
): AgentWakeEvent => ({
	type,
	at: iso(NOW),
	space: "shared",
	title,
	previousTitle: null,
	by: { kind: "user", id: "u1", name: "Jared" },
});

describe("webhook state", () => {
	it("opens a POST one gap after the first event and folds later ones in", () => {
		let webhook = stored();
		webhook = enqueued(webhook, decision(1), "k1", NOW, timing) ?? webhook;
		expect(webhook.dueAt).toBe(iso(NOW + 5_000));
		webhook =
			enqueued(webhook, decision(2), "k2", NOW + 3_000, timing) ?? webhook;
		expect(webhook.dueAt).toBe(iso(NOW + 5_000));
		expect(webhook.queue).toHaveLength(2);
		// The same event again changes nothing.
		expect(enqueued(webhook, decision(2), "k2", NOW, timing)).toBeNull();
		expect(
			enqueued(switched(webhook, false), decision(3), "k3", NOW, timing),
		).toBeNull();
	});

	it("remembers a recent event and accepts it again once it falls out of memory", () => {
		const wide = { ...timing, eventsPerDelivery: 1000 };
		const add = (webhook: StoredAgentWebhook, n: number) =>
			enqueued(webhook, decision(n), `proposal:p${n}`, NOW, wide);
		let webhook = add(stored(), 0);
		if (!webhook) throw new Error("not enqueued");
		for (let n = 1; n <= 200; n++) webhook = add(webhook, n) ?? webhook;
		expect(webhook.recentKeys).not.toContain("proposal:p0");
		expect(webhook.recentKeys).toContain("proposal:p1");
		expect(webhook.channelSeqs).toEqual({});
		// The first event's key aged out, so the same decision is new again.
		expect(add(webhook, 0)).not.toBeNull();
		// A key still remembered is the same event.
		expect(add(webhook, 200)).toBeNull();
	});

	it("keeps an asking event when the queue is full, counting what it drops", () => {
		let webhook = stored({ events: ["proposals", "shared-notes"] });
		for (const title of ["One", "Two", "Three"])
			webhook =
				enqueued(webhook, note(title), `n-${title}`, NOW, timing) ?? webhook;
		webhook = enqueued(webhook, note("Four"), "n-Four", NOW, timing) ?? webhook;
		expect(
			webhook.queue.map((event) => "title" in event && event.title),
		).toEqual(["One", "Two", "Three"]);
		webhook = enqueued(webhook, decision(5), "k5", NOW, timing) ?? webhook;
		expect(webhook.queue.map((event) => event.type)).toEqual([
			"synapse.note_updated",
			"synapse.note_updated",
			"proposal.decided",
		]);
		expect(webhook.omitted).toBe(2);
		expect(publicWebhook(webhook).pendingEvents).toBe(5);
	});

	it("queues only the events of the groups a webhook chose", () => {
		const note: AgentWakeEvent = {
			type: "synapse.note_updated",
			at: iso(NOW),
			space: "shared",
			title: "Ada Lovelace",
			previousTitle: null,
			by: { kind: "user", id: "u1", name: "Jared" },
		};
		const own: AgentWakeEvent = { ...note, space: "agent" };
		// A webhook from before these groups existed hears none of them.
		expect(enqueued(stored(), note, "n1", NOW, timing)).toBeNull();
		const chosen = stored({ events: ["shared-notes"] });
		expect(enqueued(chosen, note, "n1", NOW, timing)?.queue).toEqual([note]);
		// The same event in the agent's own space is another group's.
		expect(enqueued(chosen, own, "n2", NOW, timing)).toBeNull();
		expect(enqueued(chosen, decision(1), "k1", NOW, timing)).toBeNull();
		expect(
			enqueued(
				chosen,
				{ type: "webhook.test", at: iso(NOW), requestedBy: "Jared" },
				"t1",
				NOW,
				timing,
			),
		).toBeNull();
		expect(
			publicWebhook(stored({ events: ["web", "proposals"] })).events,
		).toEqual(["proposals", "web"]);
	});

	it("drops a bulk event, not one that asks something, when the queue is full", () => {
		let webhook = stored({ events: ["proposals", "shared-notes"] });
		for (const key of ["e1", "e2", "n1"])
			webhook =
				enqueued(
					webhook,
					note("Ada", "synapse.note_created"),
					key,
					NOW,
					timing,
				) ?? webhook;
		expect(webhook.queue).toHaveLength(3);
		const asks = decision(1);
		webhook = enqueued(webhook, asks, "d1", NOW, timing) ?? webhook;
		webhook = enqueued(webhook, note("Later"), "n2", NOW, timing) ?? webhook;
		expect(webhook.queue.at(-1)).toEqual(asks);
		expect(
			webhook.queue.filter((event) => event.type === "proposal.decided"),
		).toEqual([asks]);
		expect(webhook.omitted).toBe(2);
	});

	it("makes up a POST from the events the agent's grants still let it hear", () => {
		const by = { kind: "user", id: "u1", name: "Jared" } as const;
		const at = iso(NOW);
		const web: AgentWakeEvent = {
			type: "web.changed",
			at,
			change: "policy",
			by,
		};
		const shared = note("Ada");
		const renamed: AgentWakeEvent = {
			type: "agent.updated",
			at,
			changes: ["name"],
			previousName: "Scout",
			by,
		};
		const mcp = ["mcp:read", "mcp:call"];
		// A proposal and the agent's own events need no grant. Shared notes need MCP.
		for (const event of [decision(1), renamed])
			expect(mayHear(event, [])).toBe(true);
		expect(mayHear(shared, ["mcp:read"])).toBe(false);
		expect(mayHear(shared, mcp)).toBe(true);
		expect(mayHear(web, mcp)).toBe(false);
		expect(mayHear(web, [...mcp, "web:fetch"])).toBe(true);

		let webhook = stored({
			events: ["shared-notes", "web", "agent"],
		});
		for (const [key, event] of Object.entries({ web, shared, renamed }))
			webhook = enqueued(webhook, event, key, NOW, timing) ?? webhook;
		const due = NOW + 5_000;
		// With its grants, everything goes; with the web grant gone, the rest.
		expect(
			claimed(webhook, "l1", due, timing, "Scout", [...mcp, "web:fetch"])
				?.delivery?.events,
		).toEqual([web, shared, renamed]);
		const narrowed = claimed(webhook, "l1", due, timing, "Scout", mcp);
		expect(narrowed?.delivery?.events).toEqual([shared, renamed]);
		expect(narrowed?.webhook.queue).toEqual([]);
		// With nothing left to say, nothing is sent and nothing waits.
		const only = enqueued(stored({ events: ["web"] }), web, "w", NOW, timing);
		if (!only) throw new Error("not enqueued");
		expect(claimed(only, "l1", due, timing, "Scout", mcp)).toMatchObject({
			delivery: null,
			webhook: { queue: [], dueAt: null },
		});
		// A caller that does not know the grants sends what is queued.
		expect(claimed(only, "l1", due, timing)?.delivery?.events).toEqual([web]);
	});

	it("claims under a lease, retries with backoff, and gives up after the last attempt", () => {
		const queued =
			enqueued(stored(), decision(1), "k1", NOW, timing) ?? stored();
		expect(claimed(queued, "early", NOW, timing)).toBeNull();
		const first = claimed(queued, "a", NOW + 5_000, timing);
		expect(first?.delivery).toMatchObject({ attempts: 1, omitted: 0 });
		expect(first?.webhook).toMatchObject({
			queue: [],
			leaseId: "a",
			dueAt: iso(NOW + 65_000),
		});
		// Nobody else takes it while the lease holds, and a stale holder cannot finish it.
		expect(
			claimed(first?.webhook as StoredAgentWebhook, "b", NOW + 6_000, timing),
		).toBeNull();
		expect(
			finished(
				first?.webhook as StoredAgentWebhook,
				"b",
				{ kind: "ok" },
				NOW,
				timing,
			),
		).toBeNull();

		const failed = finished(
			first?.webhook as StoredAgentWebhook,
			"a",
			{ kind: "failed", error: "http_500" },
			NOW + 6_000,
			timing,
		) as StoredAgentWebhook;
		expect(failed).toMatchObject({
			dueAt: iso(NOW + 16_000),
			lastError: "http_500",
			leaseId: null,
		});
		const second = claimed(failed, "c", NOW + 16_000, timing);
		expect(second?.delivery?.id).toBe(first?.delivery?.id);
		expect(second?.delivery?.attempts).toBe(2);
		const third = claimed(
			finished(
				second?.webhook as StoredAgentWebhook,
				"c",
				{ kind: "failed", error: "timeout" },
				NOW + 17_000,
				timing,
			) as StoredAgentWebhook,
			"d",
			NOW + 77_000,
			timing,
		);
		expect(third?.delivery?.attempts).toBe(3);
		const gaveUp = finished(
			third?.webhook as StoredAgentWebhook,
			"d",
			{ kind: "failed", error: "network" },
			NOW + 78_000,
			timing,
		);
		expect(gaveUp).toMatchObject({
			delivery: null,
			dueAt: null,
			consecutiveFailures: 1,
			status: "active",
		});
	});

	it("keeps a receipt of a decision made on the agent's card: queued, then delivered or failed", () => {
		const decided = (caseId: string): AgentWakeEvent => ({
			type: "card.decided",
			at: iso(NOW),
			cardId: "B-1",
			title: "Pick a vendor",
			column: "working",
			revision: 4,
			by: { kind: "user", id: "u1", name: "Jared" },
			caseId,
		});
		const receipt = (webhook: StoredAgentWebhook | null, caseId: string) =>
			webhook?.receipts?.find((r) => r.ref === cardDecidedRef(caseId));
		const board = stored({ events: ["board", "proposals"] });
		// An event nobody follows leaves none.
		expect(
			enqueued(board, decision(1), "k0", NOW, timing)?.receipts,
		).toBeUndefined();

		const queued = enqueued(board, decided("c1"), "k1", NOW, timing);
		expect(receipt(queued, "c1")).toEqual({
			ref: "card.decided:c1",
			status: "queued",
			at: iso(NOW),
		});
		// It waits through a failed attempt that will be tried again.
		const first = claimed(
			queued as StoredAgentWebhook,
			"a",
			NOW + 5_000,
			timing,
		);
		const retrying = finished(
			first?.webhook as StoredAgentWebhook,
			"a",
			{ kind: "failed", error: "http_500" },
			NOW + 6_000,
			timing,
		);
		expect(receipt(retrying, "c1")?.status).toBe("queued");
		// The receiver accepts it: delivered, and when.
		const second = claimed(
			retrying as StoredAgentWebhook,
			"b",
			NOW + 16_000,
			timing,
		);
		const delivered = finished(
			second?.webhook as StoredAgentWebhook,
			"b",
			{ kind: "ok", sent: second?.delivery?.events },
			NOW + 17_000,
			timing,
		) as StoredAgentWebhook;
		expect(receipt(delivered, "c1")).toMatchObject({
			status: "delivered",
			at: iso(NOW + 17_000),
		});

		// A POST that went out without the event did not deliver it.
		const again = claimed(
			enqueued(delivered, decided("c2"), "k2", NOW + 20_000, timing) ??
				delivered,
			"c",
			NOW + 30_000,
			timing,
		);
		const leftOut = finished(
			again?.webhook as StoredAgentWebhook,
			"c",
			{ kind: "ok", sent: [] },
			NOW + 31_000,
			timing,
		) as StoredAgentWebhook;
		expect(receipt(leftOut, "c2")).toMatchObject({
			status: "failed",
			at: iso(NOW + 31_000),
		});
		expect(receipt(leftOut, "c1")?.status).toBe("delivered");

		// Neither did a delivery that was given up on, or a webhook paused
		// while the event waited.
		let failing = enqueued(leftOut, decided("c3"), "k3", NOW + 40_000, timing);
		for (const [lease, at] of [
			["d", NOW + 50_000],
			["e", NOW + 70_000],
			["f", NOW + 140_000],
		] as const) {
			const attempt = claimed(failing as StoredAgentWebhook, lease, at, timing);
			failing = finished(
				attempt?.webhook as StoredAgentWebhook,
				lease,
				{ kind: "failed", error: "timeout" },
				at + 1_000,
				timing,
			);
		}
		expect(failing?.delivery).toBeNull();
		expect(receipt(failing, "c3")?.status).toBe("failed");
		const paused = switched(
			enqueued(
				failing as StoredAgentWebhook,
				decided("c4"),
				"k4",
				NOW + 200_000,
				timing,
			) as StoredAgentWebhook,
			false,
		);
		expect(receipt(paused, "c4")?.status).toBe("failed");
		expect(receipt(paused, "c1")?.status).toBe("delivered");
	});

	it("keeps the agent's name from the first attempt for every retry", () => {
		const queued = enqueued(stored(), decision(1), "k1", NOW, timing);
		if (!queued) throw new Error("not enqueued");
		const first = claimed(queued, "a", NOW + 5_000, timing, "Scout");
		expect(first?.delivery?.agentName).toBe("Scout");
		const failed = finished(
			first?.webhook as StoredAgentWebhook,
			"a",
			{ kind: "failed", error: "http_500" },
			NOW + 6_000,
			timing,
		) as StoredAgentWebhook;
		const retry = claimed(failed, "b", NOW + 16_000, timing, "Renamed");
		expect(retry?.delivery).toMatchObject({ agentName: "Scout", attempts: 2 });
	});

	it("gives up on a delivery whose last attempt crashed, and disables after repeated failures", () => {
		const crashed = stored({
			consecutiveFailures: 1,
			delivery: {
				id: "msg_1",
				createdAt: iso(NOW),
				events: [decision(1)],
				omitted: 0,
				attempts: 3,
			},
			leaseId: "gone",
			leaseUntil: iso(NOW - 1),
			dueAt: iso(NOW - 1),
		});
		const claim = claimed(crashed, "new", NOW, timing);
		expect(claim?.delivery).toBeNull();
		expect(claim?.webhook).toMatchObject({
			status: "disabled",
			disabledReason: "failures",
			lastError: "interrupted",
			consecutiveFailures: 2,
		});
	});

	it("waits as a 429 asks, hands back a POST stopped for shutdown, and stops on 410", () => {
		const queued = enqueued(
			stored(),
			decision(1),
			"k1",
			NOW,
			timing,
		) as StoredAgentWebhook;
		const claim = claimed(queued, "a", NOW + 5_000, timing);
		const held = claim?.webhook as StoredAgentWebhook;
		const throttled = finished(
			held,
			"a",
			{ kind: "throttled", retryAfterMs: 120_000 },
			NOW + 6_000,
			timing,
		);
		expect(throttled).toMatchObject({
			dueAt: iso(NOW + 126_000),
			lastError: "http_429",
			delivery: { attempts: 0 },
		});
		const capped = finished(
			held,
			"a",
			{ kind: "throttled", retryAfterMs: 99_999_999 },
			NOW,
			timing,
		);
		expect(capped?.dueAt).toBe(iso(NOW + 3_600_000));
		const released = finished(
			held,
			"a",
			{ kind: "released" },
			NOW + 7_000,
			timing,
		);
		expect(released).toMatchObject({
			dueAt: iso(NOW + 7_000),
			delivery: { attempts: 0 },
			leaseId: null,
		});
		expect(finished(held, "a", { kind: "gone" }, NOW, timing)).toMatchObject({
			status: "disabled",
			disabledReason: "gone",
			delivery: null,
		});
		expect(finished(held, "a", { kind: "revoked" }, NOW, timing)).toMatchObject(
			{ status: "disabled", disabledReason: "agent-revoked" },
		);
		// Paused while the POST was out: nothing is rescheduled.
		expect(
			finished(switched(held, false), "a", { kind: "ok" }, NOW, timing),
		).toMatchObject({ status: "paused", dueAt: null, delivery: null });
	});
});

describe("webhook delivery", () => {
	it("refuses a host that resolves to a private address before sending", async () => {
		let sent = 0;
		const transport: WebhookTransport = Object.assign(
			async () => {
				sent++;
				return { status: 200, retryAfter: null };
			},
			{ pinsAddress: true as const },
		);
		const target = {
			url: "https://hooks.example.com/x",
			secret: TEST_SECRET,
			authKey: null,
			headers: [],
		};
		const options = { transport, timeoutMs: 1000, now: () => NOW };
		expect(
			await post(target, "msg_1", "{}", {
				...options,
				resolver: async () => [{ address: "10.0.0.5", family: 4 }],
			}),
		).toMatchObject({ kind: "failed", error: "blocked" });
		expect(
			await post(target, "msg_1", "{}", {
				...options,
				resolver: async () => [
					{ address: "93.184.215.14", family: 4 },
					{ address: "169.254.169.254", family: 4 },
				],
			}),
		).toMatchObject({ kind: "failed", error: "blocked" });
		expect(sent).toBe(0);
		expect(
			await post(target, "msg_1", "{}", {
				...options,
				resolver: async () => [{ address: "93.184.215.14", family: 4 }],
			}),
		).toMatchObject({ kind: "ok" });
		expect(sent).toBe(1);
	});

	it("classifies answers and failures without reading the body", async () => {
		const answering = (status: number, retryAfter: string | null = null) =>
			Object.assign(async () => ({ status, retryAfter }), {
				pinsAddress: false as const,
			});
		const target = {
			url: "https://hooks.example.com/x",
			secret: TEST_SECRET,
			authKey: null,
			headers: [],
		};
		const send = (transport: WebhookTransport) =>
			post(target, "msg_1", "{}", { transport, timeoutMs: 50, now: () => NOW });
		expect(await send(answering(204))).toMatchObject({ kind: "ok" });
		expect(await send(answering(410))).toMatchObject({ kind: "gone" });
		expect(await send(answering(429, "30"))).toMatchObject({
			kind: "throttled",
			retryAfterMs: 30_000,
		});
		expect(await send(answering(302))).toMatchObject({ error: "redirect" });
		expect(await send(answering(503))).toMatchObject({ error: "http_503" });
		const hangs = Object.assign(
			(request: { signal: AbortSignal }) =>
				new Promise<never>((_resolve, reject) =>
					request.signal.addEventListener("abort", () =>
						reject(request.signal.reason),
					),
				),
			{ pinsAddress: false as const },
		);
		expect(await send(hangs)).toMatchObject({ error: "timeout" });
		const refuses = Object.assign(
			async () => {
				throw Object.assign(new Error("connect ECONNREFUSED"), {
					code: "ECONNREFUSED",
				});
			},
			{ pinsAddress: false as const },
		);
		expect(await send(refuses)).toMatchObject({ error: "network" });
	});

	it("reads retry-after as seconds or a date", () => {
		expect(retryAfterMs("120", NOW)).toBe(120_000);
		expect(retryAfterMs(new Date(NOW + 30_000).toUTCString(), NOW)).toBe(
			30_000,
		);
		expect(retryAfterMs("soon", NOW)).toBeNull();
		expect(retryAfterMs(null, NOW)).toBeNull();
	});

	it("signs as Standard Webhooks specifies", () => {
		// Public test vector from the Standard Webhooks specification.
		// Assemble the prefix at runtime to avoid a secret-scanning false positive.
		expect(
			signature(
				`whsec_${"MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw"}`,
				"msg_p5jXN8AQM9LWM0D4loKWxJek",
				"1614265330",
				'{"test": 2432232314}',
			),
		).toBe("v1,g0hM9SsE+OTPJTGt/tmIKtSyZlE3uFJELVlNIOLJ1OE=");
		expect(
			signDelivery(
				"standard",
				`whsec_${"MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw"}`,
				"msg_p5jXN8AQM9LWM0D4loKWxJek",
				"1614265330",
				'{"test": 2432232314}',
			),
		).toEqual({
			"webhook-signature": "v1,g0hM9SsE+OTPJTGt/tmIKtSyZlE3uFJELVlNIOLJ1OE=",
		});
	});

	it("signs as GitHub and Stripe libraries check, keyed by the secret as text", () => {
		// Public test vector from GitHub's webhook validation guide.
		expect(
			signDelivery(
				"github",
				"It's a Secret to Everybody",
				"msg_1",
				"1614265330",
				"Hello, World!",
			),
		).toEqual({
			"x-hub-signature-256":
				"sha256=757107ea0eb2509fc211221cce984b8a37570b6d7586c22c46f4379c8b043e17",
			"x-github-delivery": "msg_1",
			"x-github-event": "agent.wake",
		});
		const body = '{"type":"agent.wake","n":1}';
		expect(
			signDelivery("github", TEST_SECRET, "msg_1", "1614265330", body)[
				"x-hub-signature-256"
			],
		).toBe(
			"sha256=4617ab6236e7b7bc2b8f1f0d6eeb6283b4a903106bb0196744f654b69fd180ae",
		);
		expect(
			signDelivery("stripe", TEST_SECRET, "msg_1", "1614265330", body),
		).toEqual({
			"stripe-signature":
				"t=1614265330,v1=b003fc6127623146ff4113e1741edc8468ced4fc376c50f706a73e6164e5fd94",
		});
		expect(
			signDelivery("standard", TEST_SECRET, "msg_1", "1614265330", body),
		).toEqual({
			"webhook-signature": "v1,88w37jqtj+d0x2iWBU5+jKwSNTuuJwaZxYRWmCgXUK0=",
		});
	});

	it("sends one signature header in the webhook's style, over any custom header", async () => {
		const seen: Record<string, string>[] = [];
		const transport: WebhookTransport = Object.assign(
			async (request: { headers: Record<string, string> }) => {
				seen.push(request.headers);
				return { status: 200, retryAfter: null };
			},
			{ pinsAddress: false as const },
		);
		const target = (extra: Partial<PostTarget> = {}): PostTarget => ({
			url: "https://hooks.example.com/x",
			secret: TEST_SECRET,
			authKey: null,
			headers: [{ name: "X-Hub-Signature-256", value: "forged" }],
			...extra,
		});
		const send = (to: PostTarget, beforeSend?: PostTarget) =>
			post(to, "msg_1", "{}", {
				transport,
				timeoutMs: 1000,
				now: () => NOW,
				...(beforeSend ? { beforeSend: async () => beforeSend } : {}),
			});
		const timestamp = String(Math.floor(NOW / 1000));
		const signatures = [
			"webhook-signature",
			"x-hub-signature-256",
			"stripe-signature",
		];
		const only = (headers: Record<string, string>, name: string) => {
			expect(headers["webhook-id"]).toBe("msg_1");
			expect(headers["webhook-timestamp"]).toBe(timestamp);
			for (const other of signatures)
				expect(other in headers).toBe(other === name);
		};

		await send(target());
		only(seen[0], "webhook-signature");
		await send(target({ signatureStyle: "github" }));
		only(seen[1], "x-hub-signature-256");
		expect(seen[1]["x-hub-signature-256"]).toBe(
			signDelivery("github", TEST_SECRET, "msg_1", timestamp, "{}")[
				"x-hub-signature-256"
			],
		);
		await send(target({ signatureStyle: "stripe" }));
		only(seen[2], "stripe-signature");
		expect(seen[2]["stripe-signature"]).toMatch(
			new RegExp(`^t=${timestamp},v1=[0-9a-f]{64}$`),
		);
		// A style changed while the POST waited is the one used.
		await send(target(), target({ signatureStyle: "stripe" }));
		only(seen[3], "stripe-signature");
	});

	it("reads a webhook from before signature styles as Standard Webhooks", () => {
		expect(publicWebhook(stored()).signatureStyle).toBe("standard");
		expect(
			publicWebhook(stored({ signatureStyle: "github" })).signatureStyle,
		).toBe("github");
		expect(
			publicWebhook(stored({ signatureStyle: "sha1" as unknown as "github" }))
				.signatureStyle,
		).toBe("standard");
	});

	it("keeps every style's signature headers for the gateway", () => {
		for (const name of [
			"Stripe-Signature",
			"X-Hub-Signature-256",
			"X-Hub-Signature",
			"X-GitHub-Event",
			"X-GitHub-Delivery",
			"Webhook-Signature",
		])
			expect(agentWebhookHeaderProblem(name, false)).toContain("itself");
		expect(agentWebhookHeaderProblem("X-Api-Key", false)).toBeNull();
	});

	it("words a wake as names and places, one line each", () => {
		const text = wakeText(
			"Scout",
			[
				{
					type: "proposal.decided",
					at: iso(NOW),
					proposalId: "p1",
					action: "update",
					title: "Ada\nLovelace",
					status: "rejected",
					decidedBy: "Jared",
				},
				note("Brand", "synapse.note_created"),
			],
			2,
		);
		expect(text).toBe(
			[
				"autonomo.us woke Scout with 4 updates:",
				'- Jared rejected your proposal to update "Ada Lovelace" in the shared Synapse.',
				'- Jared (person) created "Brand" in the shared Synapse.',
				"- 2 more updates did not fit here. Call notifications_list for what concerns you; the board and Synapse show the rest.",
				"",
				"Call synapse_proposals to see each decision and its reason, and follow up on rejected ones.",
				'Read a note above with synapse_read (space "shared" for the shared and global Synapse) before relying on what you remember of it.',
			].join("\n"),
		);
	});

	it("words every kind of event, and says once what to do about each kind", () => {
		const by = { kind: "user", id: "u1", name: "Jared" } as const;
		const at = iso(NOW);
		const events: AgentWakeEvent[] = [
			{
				type: "loop.assigned",
				at,
				loopId: "loop-1",
				runId: "run-1",
				stepIndex: 2,
			},
			{
				type: "card.assigned",
				at,
				cardId: "B-12",
				title: "Cut the trailer",
				column: "working",
				revision: 3,
				by,
			},
			{
				type: "card.answered",
				at,
				cardId: "B-12",
				title: "Cut the trailer",
				column: "needs_you",
				revision: 4,
				by,
			},
			{
				type: "card.returned",
				at,
				cardId: "B-12",
				title: "Cut the trailer",
				column: "todo",
				revision: 5,
				by,
			},
			{
				type: "card.changed",
				at,
				scope: "own",
				cardId: "B-12",
				title: "Cut the trailer",
				column: "in_review",
				revision: 6,
				changes: ["moved", "note"],
				by,
			},
			{
				type: "card.changed",
				at,
				scope: "board",
				cardId: "B-13",
				title: "Old idea",
				column: "todo",
				revision: 2,
				changes: ["deleted"],
				by,
			},
			{
				type: "decision.assigned",
				at,
				caseId: "case-1",
				outcomeId: null,
			},
			{
				type: "decision.outcome",
				at,
				caseId: "case-1",
				outcomeId: "out-1",
			},
			{
				type: "thread.mentioned",
				at,
				threadId: "T-7",
				cardId: "B-12",
				subject: "Which cut?",
				seq: 3,
				by,
			},
			{
				type: "thread.changed",
				at,
				scope: "own",
				threadId: "T-8",
				cardId: null,
				subject: "Launch day",
				change: "message",
				seq: 4,
				by,
			},
			{
				type: "synapse.note_updated",
				at,
				space: "shared",
				title: "Ada Lovelace",
				previousTitle: "Ada",
				by,
			},
			{
				type: "synapse.note_deleted",
				at,
				space: "agent",
				title: "Scratch",
				previousTitle: null,
				by,
			},
			{
				type: "synapse.imported",
				at,
				space: "global",
				created: 12,
				updated: 3,
				by: { kind: "api-token", id: "t1", name: "CI" },
			},
			{
				type: "agent.updated",
				at,
				changes: ["name", "description"],
				previousName: "Scout\n1",
				by,
			},
			{
				type: "agent.permissions_changed",
				at,
				added: ["models:chat"],
				removed: ["web:fetch"],
				by,
			},
			{
				type: "agent.token_rolled",
				at,
				previousValidUntil: "2026-11-16T10:00:00.000Z",
				by,
			},
			{ type: "agent.app_connected", at, app: "Claude", approvedBy: "Jared" },
			{
				type: "agent.app_disconnected",
				at,
				app: "Cursor",
				reason: "The app signed out.",
				by: null,
			},
			{ type: "models.changed", at, change: "routing", by },
			{ type: "web.changed", at, change: "policy", by },
			{
				type: "card.hold_ended",
				at,
				cardId: "B-12",
				title: "Cut the trailer",
				column: "working",
				revision: 7,
				heldUntil: "2026-11-15T09:59:00.000Z",
			},
			{
				type: "decision.reassigned",
				at,
				caseId: "case-2",
				outcomeId: null,
			},
			{ type: "decision.waiting", at, caseId: "case-3", outcomeId: null },
			{
				type: "flag.filed",
				at,
				flagId: "flag-1",
				kind: "outdated",
				title: "Office",
				by,
			},
			{
				type: "flag.settled",
				at,
				flagId: "flag-2",
				kind: "missing",
				title: null,
				status: "dismissed",
				by,
			},
			{
				type: "commitment.overdue",
				at,
				space: "shared",
				title: "Publish the notes",
				due: "2026-11-01",
			},
			{
				type: "agent.token_expiring",
				at,
				expiresAt: "2026-11-20T10:00:00.000Z",
			},
			{
				type: "video.finished",
				at,
				jobId: "vid_1",
				status: "failed",
			},
			{
				type: "budget.reached",
				at,
				budgetId: "b1",
				covers: "all",
				model: null,
				limitUsd: 100,
				period: "month",
				percent: 80,
				resetsAt: "2026-12-01T00:00:00.000Z",
			},
			{
				type: "budget.reached",
				at,
				budgetId: "b2",
				covers: "llm-model",
				model: "stub/chat-model",
				limitUsd: 5,
				period: "day",
				percent: 100,
				resetsAt: "2026-11-16T00:00:00.000Z",
			},
		];
		expect(wakeText("Scout", events, 0).split("\n")).toEqual([
			"autonomo.us woke Scout with 30 updates:",
			"- A workflow step is ready in loop run run-1.",
			'- Jared (person) assigned you card B-12, "Cut the trailer".',
			'- Jared (person) answered your question on card B-12, "Cut the trailer".',
			'- Jared (person) sent card B-12, "Cut the trailer", back to To do.',
			'- Jared (person) changed a card you are on, B-12, "Cut the trailer": moved to In review, new note.',
			'- Jared (person) changed card B-13, "Old idea": deleted.',
			"- Decision case case-1 is assigned to you.",
			"- Decision case case-1 received outcome out-1.",
			'- Jared (person) mentioned you in thread T-7, "Which cut?" on card B-12.',
			'- Jared (person) wrote in thread T-8, "Launch day".',
			'- Jared (person) renamed "Ada" to "Ada Lovelace" in the shared Synapse.',
			'- Jared (person) deleted "Scratch" in your own Synapse space.',
			"- CI (token) imported notes into the global Synapse: 12 created, 3 changed.",
			'- Jared (person) renamed you from "Scout 1" and changed your description.',
			"- Jared (person) changed your grants: added models:chat; removed web:fetch.",
			"- Jared (person) rolled your agent token. The token it replaced works until 2026-11-16T10:00:00.000Z.",
			"- The app Claude signed in to you, approved by Jared.",
			"- The app Cursor was disconnected from you. The app signed out.",
			"- Jared (person) changed the workspace's models: its routing.",
			"- Jared (person) changed the workspace's web access: its policy.",
			'- Your hold on card B-12, "Cut the trailer", ran out at 2026-11-15T09:59:00.000Z. The card is still yours.',
			"- Decision case case-2 is no longer yours to review. Do not decide it.",
			"- Decision case case-3, which you opened, has no reviewer left. It waits for a workspace admin to assign one.",
			'- Jared (person) filed flag flag-1 (outdated) about "Office" in the shared Synapse.',
			"- Jared (person) dismissed your flag flag-2 (missing) in the shared Synapse.",
			'- The commitment "Publish the notes" in the shared Synapse was due 2026-11-01 and is still open.',
			"- Your agent token stops at 2026-11-20T10:00:00.000Z, and nobody rolled it yet.",
			"- Your video vid_1 failed.",
			"- 80% used: the budget of $100.00 a month for all models. It starts again at 2026-12-01T00:00:00.000Z.",
			"- Used up: the budget of $5.00 a day for stub/chat-model. It starts again at 2026-11-16T00:00:00.000Z.",
			"",
			"Call board_assignments (or loops_assignments) to retrieve your current loop steps.",
			"Read each card above with board_read. Take a card with board_claim before you work on it, and give the link to this run as run when it has one: the card then shows that you took the work up, and where.",
			"A change to a card asks nothing of you by itself. Read the card with board_read when the change bears on your work.",
			"Read each thread above with board_thread_read. Reply with board_thread_post only when you have something to add.",
			"Use organization_read_case with the case ID. Consume a work outcome once using its stable outcome ID.",
			"Take a card whose hold ran out again with board_claim if you still work on it. If you do not, move it back to todo with board_move so that nobody waits for it.",
			'Read a note above with synapse_read (space "shared" for the shared and global Synapse) before relying on what you remember of it.',
			"Your grants decide which tools you have: list your tools again before you rely on one.",
			"A workspace admin must roll your token on the Agents page before it stops. Tell a person now, for example in a thread on your card.",
			"Call synapse_flags to read each flag above and how it was settled. A curator answers an open one with synapse_propose, or settles it with synapse_flag_resolve.",
			"Read each commitment above with synapse_read. When it is done, or its date changed, record that with synapse_commitment_update.",
			"Call video_status with each job ID above for the link to the video, or for why it failed.",
			"Calls that a used-up budget covers are refused until it starts again. Save what is left for the work that matters most, and say so to a person when you cannot go on.",
			"Call models_list to see the models you can use now.",
		]);
	});
});

describe("webhook URLs", () => {
	it("accepts public https URLs and recognizes a Claude Code routine", () => {
		const routine =
			"https://api.anthropic.com/v1/claude_code/routines/trig_01ABCDEF/fire";
		expect(agentWebhookUrlProblem(routine)).toBeNull();
		expect(
			agentWebhookUrlProblem("https://hooks.example.com/a?b=c"),
		).toBeNull();
		expect(isClaudeRoutineUrl(routine)).toBe(true);
		expect(isClaudeRoutineUrl("https://hooks.example.com/fire")).toBe(false);
		expect(agentWebhookUrlProblem("https://0x7f.1/x")).toContain("IP address");
		expect(agentWebhookUrlProblem("ftp://hooks.example.com")).toContain(
			"https",
		);
		expect(
			agentWebhookUrlProblem(`https://a.example/${"x".repeat(2000)}`),
		).toContain("at most");
	});
});
