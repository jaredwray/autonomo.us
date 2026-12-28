import { randomUUID } from "node:crypto";
import type {
	PushRenewal,
	PushStatus,
	PushTestResult,
} from "@autonomo.us/common";
import { MongoClient } from "mongodb";
import { afterEach, describe, expect, it } from "vitest";
import { fetchWebhookTransport } from "../src/agent-webhooks/delivery.js";
import { startChannels } from "./channel-helpers.js";
import { mongoAvailable, uniqueMongoUrl } from "./mongo-env.js";
import { fakeBrowser, startPush, vapidClaims } from "./push-helpers.js";

const cleanups: Array<() => Promise<unknown>> = [];
afterEach(async () => {
	for (const close of cleanups.splice(0).reverse()) await close();
});

const mongo = await mongoAvailable();
const SUBSCRIPTIONS = "/v1/push/subscriptions";
const CURRENT = `${SUBSCRIPTIONS}/current`;
const EMAIL = "founder@example.com";

type Gateway = Awaited<ReturnType<typeof startPush>>;
/** Signs the same person in in one more browser. */
const signInAgain = async (g: Gateway, email = EMAIL) =>
	(
		await g.ok<{ token: string }>(
			"POST",
			"/v1/auth/session",
			{ token: "", body: { email, password: "correct horse battery" } },
			201,
		)
	).token;

describe("browser push routes", () => {
	it("turn a browser on, and send it a test that it can read", async () => {
		const g = await startPush(
			cleanups,
			{},
			{ publicUrl: "https://gateway.example.com" },
		);
		const off = await g.status();
		expect(off).toEqual({
			available: true,
			publicKey: expect.stringMatching(/^[A-Za-z0-9_-]{87}$/),
			subscriptions: [],
			// Agents can write a lot in a thread: a person asks for replies.
			muted: ["threads"],
			admin: true,
		});
		expect((await g.refused("POST", "/v1/push/test")).status).toBe(409);

		const browser = fakeBrowser();
		const answer = await g.server.inject({
			method: "POST",
			url: SUBSCRIPTIONS,
			headers: {
				authorization: `Bearer ${g.owner.token}`,
				"user-agent":
					"Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36",
			},
			payload: browser.registration(off.publicKey as string),
		});
		expect(answer.statusCode).toBe(201);
		expect(answer.headers["cache-control"]).toBe("no-store");
		expect(answer.json<PushStatus>().subscriptions).toMatchObject([
			{
				label: "Chrome on macOS",
				current: true,
				lastSentAt: null,
				lastError: null,
			},
		]);

		expect(await g.ok<PushTestResult>("POST", "/v1/push/test")).toEqual({
			ok: true,
			error: null,
		});
		expect(g.service.take(browser)).toEqual([
			{
				v: 1,
				title: "Test from autonomo.us",
				body: "Notifications work on this browser.",
				tag: "test",
				url: "#/profile",
				renotify: true,
			},
		]);
		const [request] = g.service.requests;
		expect(request.address).toEqual({ address: "93.184.215.14", family: 4 });
		expect(request.headers).toMatchObject({
			ttl: "60",
			urgency: "high",
			"content-encoding": "aes128gcm",
			topic: expect.stringMatching(/^[A-Za-z0-9_-]{32}$/),
		});
		const { claims, key } = vapidClaims(request.headers.authorization);
		expect(key).toBe(off.publicKey);
		expect(claims.sub).toBe("https://gateway.example.com");

		// The endpoint is a secret: whoever has it can send to the browser.
		const status = await g.call("GET", "/v1/push");
		const text = await status.text();
		expect(text).not.toContain("push.example.com");
		expect(JSON.parse(text).subscriptions[0].lastSentAt).toBeTruthy();
	});

	it("say why a test did not arrive", async () => {
		const g = await startPush(cleanups);
		await g.turnOn();
		const test = () => g.ok<PushTestResult>("POST", "/v1/push/test");
		g.service.answers.push({ status: 403 });
		expect(await test()).toEqual({ ok: false, error: "http_403" });
		g.service.answers.push("network");
		expect(await test()).toEqual({ ok: false, error: "network" });
		// The name of the push service points into a private network since.
		g.dns.answer = [{ address: "10.0.0.7", family: 4 }];
		const before = g.service.requests.length;
		expect(await test()).toEqual({ ok: false, error: "blocked" });
		expect(g.service.requests).toHaveLength(before);
		expect((await g.status()).subscriptions).toMatchObject([
			{ lastError: "blocked" },
		]);

		// The push service forgot the browser, so the gateway does too.
		g.dns.answer = [{ address: "93.184.215.14", family: 4 }];
		g.service.answers.push({ status: 404 });
		expect(await test()).toEqual({ ok: false, error: "http_404" });
		expect((await g.status()).subscriptions).toEqual([]);
	});

	it("refuse a caller that is not a signed-in person", async () => {
		const g = await startPush(cleanups);
		const token = await g.apiToken(["models:read"]);
		for (const [method, path, body] of [
			["GET", "/v1/push", undefined],
			["POST", SUBSCRIPTIONS, {}],
			["PUT", CURRENT, {}],
			["DELETE", CURRENT, undefined],
			["PUT", "/v1/push/settings", { muted: [] }],
			["POST", "/v1/push/test", undefined],
		] as const)
			for (const [as, status] of [
				[token, 403],
				["", 401],
			] as const)
				expect(
					(await g.refused(method, path, { token: as, body })).status,
					`${method} ${path}`,
				).toBe(status);
	});

	it("refuse an endpoint that is not a public push service, and wrong keys", async () => {
		const g = await startPush(cleanups);
		const publicKey = (await g.status()).publicKey as string;
		const good = fakeBrowser().registration(publicKey);
		const register = (change: object) =>
			g.refused("POST", SUBSCRIPTIONS, { body: { ...good, ...change } });
		for (const endpoint of [
			"http://push.example.com/send/1",
			"https://127.0.0.1/send/1",
			"https://gateway.internal/send/1",
			"https://push.example.com:8443/send/1",
		])
			expect(await register({ endpoint }), endpoint).toEqual({
				status: 400,
				message: "That is not a push service address.",
			});
		expect(
			(
				await register({
					keys: { ...good.keys, p256dh: `B${"A".repeat(86)}` },
				})
			).status,
		).toBe(400);
		// It subscribed with a key that is not this gateway's any more.
		const { applicationServerKey } = fakeBrowser().registration(
			good.keys.p256dh,
		);
		expect((await register({ applicationServerKey })).status).toBe(409);
		expect((await g.status()).subscriptions).toEqual([]);
	});

	it("follow a browser to a new session and to a new endpoint, and never turn one on", async () => {
		const g = await startPush(cleanups);
		const publicKey = (await g.status()).publicKey as string;
		const browser = await g.turnOn();
		const [{ id }] = (await g.status()).subscriptions;
		const renew = (token: string, body: PushRenewal) =>
			g.call("PUT", CURRENT, { token, body });

		const again = await signInAgain(g);
		expect((await g.status(again)).subscriptions).toMatchObject([
			{ id, current: false },
		]);
		const renewed = await renew(again, browser.registration(publicKey));
		expect(renewed.status).toBe(200);
		expect(((await renewed.json()) as PushStatus).subscriptions).toMatchObject([
			{ id, current: true },
		]);

		const moved = fakeBrowser();
		const answer = await renew(again, {
			...moved.registration(publicKey),
			previousEndpoint: browser.endpoint,
		});
		expect(((await answer.json()) as PushStatus).subscriptions).toMatchObject([
			{ id, current: true },
		]);
		expect(
			(await g.ok<PushTestResult>("POST", "/v1/push/test", { token: again }))
				.ok,
		).toBe(true);
		expect(g.service.take(moved)).toHaveLength(1);

		// A browser that is off stays off, and so does one of another person.
		const member = await g.join("member@push.example");
		for (const body of [
			fakeBrowser().registration(publicKey),
			moved.registration(publicKey),
			{
				...fakeBrowser().registration(publicKey),
				previousEndpoint: moved.endpoint,
			},
		])
			expect((await renew(member.token, body)).status).toBe(404);
		expect((await g.status(again)).subscriptions).toMatchObject([{ id }]);
	});

	it("give a browser to the person who turned it on last", async () => {
		const g = await startPush(cleanups);
		const browser = await g.turnOn();
		const member = await g.join("member@push.example");
		await g.turnOn(member.token, browser);
		expect((await g.status()).subscriptions).toEqual([]);
		expect(await g.status(member.token)).toMatchObject({
			subscriptions: [{ current: true }],
			admin: false,
		});
	});

	it("turn off this browser, or another one of the same person", async () => {
		const g = await startPush(cleanups);
		await g.turnOn();
		const again = await signInAgain(g);
		await g.turnOn(again);
		const other = (await g.status(again)).subscriptions.find(
			(each) => !each.current,
		)?.id as string;

		const member = await g.join("member@push.example");
		const path = `${SUBSCRIPTIONS}/${other}`;
		expect(
			(await g.refused("DELETE", path, { token: member.token })).status,
		).toBe(404);
		expect((await g.call("DELETE", path, { token: again })).status).toBe(204);
		expect((await g.status(again)).subscriptions).toMatchObject([
			{ current: true },
		]);
		// Off stays off, however often it is said.
		for (const _ of [1, 2])
			expect((await g.call("DELETE", CURRENT, { token: again })).status).toBe(
				204,
			);
		expect((await g.status(again)).subscriptions).toEqual([]);
		expect(
			(await g.refused("DELETE", `${SUBSCRIPTIONS}/${randomUUID()}`)).status,
		).toBe(404);
	});

	it.skipIf(!mongo)(
		"leave nothing of a person who is removed from the team",
		async () => {
			const mongodbUrl = uniqueMongoUrl("pushgone");
			const client = new MongoClient(mongodbUrl);
			cleanups.push(async () => {
				await client.db().dropDatabase();
				await client.close();
			});
			const g = await startPush(cleanups, {}, { mongodbUrl });
			const member = await g.join("member@push.example");
			await g.turnOn();
			await g.turnOn(member.token);
			for (const token of [g.owner.token, member.token])
				await g.ok("PUT", "/v1/push/settings", {
					token,
					body: { muted: ["admin"] },
				});
			await g.ok("DELETE", `/v1/team/${member.user.id}`);
			const ids = async (name: string, field: string) =>
				(await client.db().collection(name).find().toArray()).map(
					(each) => each[field],
				);
			expect(await ids("gateway_push_subscriptions", "userId")).toEqual([
				g.owner.user.id,
			]);
			expect(await ids("gateway_person_settings", "_id")).toEqual([
				g.owner.user.id,
			]);
		},
	);

	it.skipIf(!mongo)(
		"keep replies off for a choice made before they existed",
		async () => {
			const mongodbUrl = uniqueMongoUrl("pusholdset");
			const client = new MongoClient(mongodbUrl);
			cleanups.push(async () => {
				await client.db().dropDatabase();
				await client.close();
			});
			const g = await startPush(cleanups, {}, { mongodbUrl });
			await client
				.db()
				.collection<{ _id: string }>("gateway_person_settings")
				.insertOne({ _id: g.owner.user.id, muted: ["admin"] } as never);
			expect((await g.status()).muted.sort()).toEqual(["admin", "threads"]);
			await g.ok("PUT", "/v1/push/settings", { body: { muted: ["admin"] } });
			expect((await g.status()).muted).toEqual(["admin"]);
		},
	);

	it("are off where the gateway cannot pin the address it checked", async () => {
		const g = await startChannels(
			cleanups,
			{},
			{ push: { transport: fetchWebhookTransport() } },
		);
		expect(await g.ok<PushStatus>("GET", "/v1/push")).toMatchObject({
			available: false,
			publicKey: null,
		});
		const key = fakeBrowser().registration("").keys.p256dh;
		expect(
			await g.refused("POST", SUBSCRIPTIONS, {
				body: fakeBrowser().registration(key),
			}),
		).toEqual({
			status: 409,
			message: "This deployment cannot send browser notifications.",
		});
	});
});
