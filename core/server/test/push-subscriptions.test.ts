import { randomUUID } from "node:crypto";
import { PUSH_LIMITS } from "@autonomo.us/common";
import { MongoClient } from "mongodb";
import { afterAll, describe, expect, it } from "vitest";
import { controlPlaneConnection } from "../src/mongo.js";
import { VapidKeys } from "../src/push/keys.js";
import {
	endpointHash,
	MemoryPushSubscriptionRepository,
	MongoPushSubscriptionRepository,
	type PushSubscriptionRepository,
	type StoredPushSubscription,
} from "../src/push/subscriptions.js";
import { mongoAvailable, uniqueMongoUrl } from "./mongo-env.js";

const available = await mongoAvailable();
if (!available)
	console.warn("[push-subscriptions] no MongoDB — skipping its half.");
const mongoUrl = uniqueMongoUrl("pushsubs");
const mongo = controlPlaneConnection(mongoUrl);
const cleanup = new MongoClient(mongoUrl, { serverSelectionTimeoutMS: 1500 });
afterAll(async () => {
	if (available) await cleanup.db().dropDatabase();
	await cleanup.close();
	await mongo.close();
});

const contracts: Array<[string, () => PushSubscriptionRepository]> = [
	["memory", () => new MemoryPushSubscriptionRepository()],
];
if (available)
	contracts.push(["mongodb", () => new MongoPushSubscriptionRepository(mongo)]);

const T0 = Date.parse("2026-12-28T10:00:00.000Z");
const at = (minutes: number) => new Date(T0 + minutes * 60_000).toISOString();
function record(
	change: Partial<StoredPushSubscription> = {},
): StoredPushSubscription {
	const endpoint =
		change.endpoint ?? `https://push.example.com/${randomUUID()}`;
	return {
		_id: endpointHash(endpoint),
		id: randomUUID(),
		userId: "ada",
		sessionId: randomUUID(),
		endpoint,
		p256dh: "p",
		auth: "a",
		vapidKey: "v",
		label: "Chrome on macOS",
		origin: "https://gateway.example.com",
		createdAt: at(0),
		seenAt: at(0),
		lastSentAt: null,
		lastError: null,
		purgeAt: new Date(Date.now() + 86_400_000),
		...change,
	};
}

describe.each(contracts)("%s push subscriptions", (_name, make) => {
	it("keep one record for each endpoint, session and public id", async () => {
		const repository = make();
		const userId = randomUUID();
		const first = record({ userId });
		await repository.put(first);

		// The browser changed its endpoint in the same session.
		const moved = record({ userId, sessionId: first.sessionId });
		await repository.put(moved);
		expect(await repository.forUser(userId)).toEqual([moved]);
		expect(await repository.byEndpoint(first._id)).toBeNull();

		// The same subscription at a new endpoint and in a new session.
		const renewed = record({ userId, id: moved.id });
		await repository.put(renewed);
		expect(await repository.forUser(userId)).toEqual([renewed]);
		expect(await repository.forSession(renewed.sessionId)).toEqual(renewed);

		// Another person signs in in that browser.
		const taken = record({ userId: randomUUID(), endpoint: renewed.endpoint });
		await repository.put(taken);
		expect(await repository.forUser(userId)).toEqual([]);
		expect(await repository.byEndpoint(renewed._id)).toEqual(taken);
	});

	it("keep the browsers of a person that were seen last", async () => {
		const repository = make();
		const userId = randomUUID();
		const other = record({ userId: randomUUID() });
		await repository.put(other);
		const all = Array.from({ length: PUSH_LIMITS.subscriptions + 2 }, (_, i) =>
			record({ userId, createdAt: at(i), seenAt: at(i) }),
		);
		for (const each of all) await repository.put(each);
		expect(await repository.forUser(userId)).toEqual(all.slice(2));
		expect(await repository.forUser(other.userId)).toEqual([other]);
	});

	it("remove a record only for its owner, and all of a person", async () => {
		const repository = make();
		const [ada, bob] = [randomUUID(), randomUUID()];
		const mine = record({ userId: ada });
		await repository.put(mine);
		await repository.put(record({ userId: ada }));
		await repository.put(record({ userId: bob }));
		expect(await repository.remove(bob, mine.id)).toBe(false);
		expect(await repository.remove(ada, mine.id)).toBe(true);
		expect(await repository.remove(ada, mine.id)).toBe(false);
		await repository.removeUser(ada);
		expect(await repository.forUser(ada)).toEqual([]);
		const [left] = await repository.forUser(bob);
		await repository.removeByEndpoint(left._id);
		expect(await repository.forUser(bob)).toEqual([]);
	});

	it("record how the last send went, and keep when one last arrived", async () => {
		const repository = make();
		const one = record({ userId: randomUUID() });
		await repository.put(one);
		await repository.sent(one._id, at(1), null);
		await repository.sent(one._id, at(2), "http_500");
		expect(await repository.byEndpoint(one._id)).toMatchObject({
			lastSentAt: at(1),
			lastError: "http_500",
		});
		await repository.sent(one._id, at(3), null);
		expect(await repository.byEndpoint(one._id)).toMatchObject({
			lastSentAt: at(3),
			lastError: null,
		});
	});
});

describe.skipIf(!available)("the push key in MongoDB", () => {
	it("is one key for replicas that start at the same time, until an operator deletes it", async () => {
		const clock = { now: T0 };
		const replicas = Array.from(
			{ length: 5 },
			() => new VapidKeys(mongo, () => clock.now),
		);
		const made = await Promise.all(replicas.map((each) => each.current()));
		expect(new Set(made.map((each) => each.privateKey)).size).toBe(1);

		await cleanup.db().collection("gateway_push_keys").deleteMany({});
		// A replica keeps its copy for a minute, and then finds the new key.
		expect(await replicas[0].current()).toEqual(made[0]);
		clock.now += PUSH_LIMITS.keyCacheSeconds * 1000;
		const next = await replicas[0].current();
		expect(next.publicKey).not.toBe(made[0].publicKey);
		expect(await replicas[1].current()).toEqual(next);
	});
});
