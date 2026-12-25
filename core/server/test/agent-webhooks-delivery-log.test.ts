import { randomUUID } from "node:crypto";
import { AGENT_WEBHOOK_LIMITS } from "@autonomo.us/common";
import { MongoClient } from "mongodb";
import { afterAll, describe, expect, it } from "vitest";
import {
	AGENT_WEBHOOK_DELIVERIES_COLLECTION,
	type AgentWebhookLog,
	ATTEMPTS_LOGGED,
	type DeliveryRecord,
	MemoryAgentWebhookLog,
	MongoAgentWebhookLog,
} from "../src/agent-webhooks/delivery-log.js";
import { MongoConnection } from "../src/mongo.js";
import { mongoAvailable, uniqueMongoUrl } from "./mongo-env.js";

const available = await mongoAvailable();
if (!available)
	console.warn(
		"[agent-webhooks-delivery-log] no MongoDB — skipping the MongoDB half.",
	);
const mongoUrl = uniqueMongoUrl("hook_log");
const cleanup = new MongoClient(mongoUrl, { serverSelectionTimeoutMS: 1500 });
const connection = new MongoConnection(
	mongoUrl,
	(url) => new MongoClient(url, { serverSelectionTimeoutMS: 1500 }),
);
afterAll(async () => {
	if (available) await cleanup.db().dropDatabase();
	await cleanup.close();
	await connection.close();
});

/** The time of delivery `n`. MongoDB deletes old rows, so they are recent. */
const START = Date.now();
const at = (n: number) => new Date(START + n * 1000).toISOString();
const row = (
	workspaceId: string,
	agentId: string,
	n: number,
	extra: Partial<DeliveryRecord> = {},
): DeliveryRecord => ({
	id: `${agentId}-${String(n).padStart(4, "0")}`,
	workspaceId,
	agentId,
	kind: "events",
	status: "delivered",
	reason: null,
	createdAt: at(n),
	updatedAt: at(n),
	host: "hooks.example.com",
	signatureStyle: "standard",
	events: [{ type: "card.assigned", summary: "A card.", withheld: null }],
	omitted: 0,
	nextAttemptAt: null,
	...extra,
});
const attempt = (n: number, error: string | null = null) => ({
	at: at(n),
	status: error ? null : 200,
	error,
	durationMs: 5,
});

const backends: Array<[string, () => AgentWebhookLog, boolean]> = [
	["memory", () => new MemoryAgentWebhookLog(), true],
	["MongoDB", () => new MongoAgentWebhookLog(connection), available],
];
describe.each(backends)("the delivery log on %s", (_name, make, run) => {
	it.runIf(run)(
		"keeps one row per delivery, with each attempt, latest first",
		async () => {
			const log = make();
			const [workspace, agent, other] = [
				randomUUID(),
				randomUUID(),
				randomUUID(),
			];
			const retrying = row(workspace, agent, 1, {
				status: "retrying",
				nextAttemptAt: at(9),
			});
			await log.record(retrying, attempt(1, "timeout"));
			await log.record(row(workspace, agent, 2), attempt(2));
			await log.record(row(workspace, other, 3), attempt(3));
			await log.record(
				row(workspace, agent, 1, { updatedAt: at(9) }),
				attempt(9),
			);
			expect(await log.list(workspace, agent, 10)).toEqual([
				{ ...row(workspace, agent, 2), attempts: [attempt(2)] },
				{
					...row(workspace, agent, 1, { updatedAt: at(9) }),
					attempts: [attempt(1, "timeout"), attempt(9)],
				},
			]);
			expect(await log.list(workspace, agent, 1)).toHaveLength(1);
			expect(await log.list(randomUUID(), agent, 10)).toEqual([]);

			await log.clear(workspace, agent);
			expect(await log.list(workspace, agent, 10)).toEqual([]);
			expect(await log.list(workspace, other, 10)).toHaveLength(1);
		},
	);

	it.runIf(run)(
		"drops the oldest deliveries and attempts over its limits",
		async () => {
			const log = make();
			const [workspace, agent] = [randomUUID(), randomUUID()];
			const kept = AGENT_WEBHOOK_LIMITS.deliveriesLogged;
			for (let n = 1; n <= kept + 2; n++)
				await log.record(row(workspace, agent, n), null);
			const rows = await log.list(workspace, agent, kept + 10);
			expect(rows).toHaveLength(kept);
			expect(rows.at(-1)?.createdAt).toBe(at(3));

			for (let n = 1; n <= ATTEMPTS_LOGGED + 1; n++)
				await log.record(
					row(workspace, agent, kept + 2),
					attempt(n, "http_429"),
				);
			const [latest] = await log.list(workspace, agent, 1);
			expect(latest.attempts).toHaveLength(ATTEMPTS_LOGGED);
			expect(latest.attempts[0].at).toBe(at(2));
		},
	);
});

it.runIf(available)("lets MongoDB delete a delivery 30 days on", async () => {
	const log = new MongoAgentWebhookLog(connection);
	const [workspace, agent] = [randomUUID(), randomUUID()];
	await log.record(row(workspace, agent, 1), null);
	const rows = cleanup.db().collection(AGENT_WEBHOOK_DELIVERIES_COLLECTION);
	expect((await rows.findOne({ agentId: agent }))?.purgeAt).toEqual(
		new Date(
			Date.parse(at(1)) + AGENT_WEBHOOK_LIMITS.deliveryLogDays * 86_400_000,
		),
	);
	expect(await rows.indexes()).toContainEqual(
		expect.objectContaining({ key: { purgeAt: 1 }, expireAfterSeconds: 0 }),
	);
});
