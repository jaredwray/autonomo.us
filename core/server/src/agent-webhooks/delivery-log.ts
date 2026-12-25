import type {
	AgentWakeEvent,
	AgentWebhookAttempt,
	AgentWebhookDelivery,
	AgentWebhookWithheld,
} from "@autonomo.us/common";
import { AGENT_WEBHOOK_LIMITS } from "@autonomo.us/common";
import { controlPlaneConnection, type MongoConnection } from "../mongo.js";
import { eventLine } from "./delivery.js";

export const AGENT_WEBHOOK_DELIVERIES_COLLECTION =
	"gateway_agent_webhook_deliveries";

/** A delivery as the log keeps it, with whose it is. */
export type LoggedDelivery = AgentWebhookDelivery & {
	workspaceId: string;
	agentId: string;
};
/** What is known of a delivery now, without the attempts recorded before. */
export type DeliveryRecord = Omit<LoggedDelivery, "attempts">;

/**
 * The attempts one delivery lists. A receiver that answers 429 can be tried
 * any number of times, so the oldest make room for new ones.
 */
export const ATTEMPTS_LOGGED = 20;
const SUMMARY_LENGTH = 400;
const KEPT = AGENT_WEBHOOK_LIMITS.deliveriesLogged;
const KEPT_MS = AGENT_WEBHOOK_LIMITS.deliveryLogDays * 86_400_000;

/** An event as the log lists it: the line the payload's `text` has for it. */
export function loggedEvent(
	event: AgentWakeEvent,
	withheld: AgentWebhookWithheld | null = null,
): AgentWebhookDelivery["events"][number] {
	return {
		type: event.type,
		summary: eventLine(event).slice(0, SUMMARY_LENGTH),
		withheld,
	};
}

/**
 * The log of the POSTs each webhook sent, latest first. The memory and
 * MongoDB implementations satisfy one contract
 * (test/agent-webhooks-delivery-log.test.ts).
 */
export interface AgentWebhookLog {
	/** Adds a delivery, or brings it up to date, with the attempt just made. */
	record(
		delivery: DeliveryRecord,
		attempt: AgentWebhookAttempt | null,
	): Promise<void>;
	list(
		workspaceId: string,
		agentId: string,
		limit: number,
	): Promise<LoggedDelivery[]>;
	clear(workspaceId: string, agentId: string): Promise<void>;
}

const latest = (a: LoggedDelivery, b: LoggedDelivery) =>
	b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id);

/** Kept in process memory, until restart. */
export class MemoryAgentWebhookLog implements AgentWebhookLog {
	private readonly rows = new Map<string, LoggedDelivery>();
	private of(workspaceId: string, agentId: string) {
		return [...this.rows.values()]
			.filter(
				(row) => row.workspaceId === workspaceId && row.agentId === agentId,
			)
			.sort(latest);
	}
	async record(delivery: DeliveryRecord, attempt: AgentWebhookAttempt | null) {
		const attempts = [
			...(this.rows.get(delivery.id)?.attempts ?? []),
			...(attempt ? [attempt] : []),
		].slice(-ATTEMPTS_LOGGED);
		this.rows.set(delivery.id, structuredClone({ ...delivery, attempts }));
		for (const old of this.of(delivery.workspaceId, delivery.agentId).slice(
			KEPT,
		))
			this.rows.delete(old.id);
	}
	async list(workspaceId: string, agentId: string, limit: number) {
		return structuredClone(this.of(workspaceId, agentId).slice(0, limit));
	}
	async clear(workspaceId: string, agentId: string) {
		for (const row of this.of(workspaceId, agentId)) this.rows.delete(row.id);
	}
}

type LogDocument = Omit<LoggedDelivery, "id"> & { _id: string; purgeAt: Date };

/** On the shared control-plane connection. MongoDB deletes old rows itself. */
export class MongoAgentWebhookLog implements AgentWebhookLog {
	private readonly mongo: MongoConnection;
	private indexed?: Promise<unknown>;
	constructor(mongo: string | MongoConnection) {
		this.mongo =
			typeof mongo === "string" ? controlPlaneConnection(mongo) : mongo;
	}
	private async rows() {
		const rows = this.mongo.collection<LogDocument>(
			AGENT_WEBHOOK_DELIVERIES_COLLECTION,
		);
		this.indexed ??= rows
			.createIndexes([
				{
					key: { workspaceId: 1, agentId: 1, createdAt: -1, _id: -1 },
					name: "agent_latest",
				},
				{ key: { purgeAt: 1 }, name: "purge", expireAfterSeconds: 0 },
			])
			.catch((error) => {
				this.indexed = undefined;
				throw error;
			});
		await this.indexed;
		return rows;
	}
	async record(
		{ id, ...delivery }: DeliveryRecord,
		attempt: AgentWebhookAttempt | null,
	) {
		const rows = await this.rows();
		const result = await rows.updateOne(
			{ _id: { $eq: id } },
			{
				$set: {
					...delivery,
					purgeAt: new Date(Date.parse(delivery.createdAt) + KEPT_MS),
				},
				$push: {
					attempts: {
						$each: attempt ? [attempt] : [],
						$slice: -ATTEMPTS_LOGGED,
					},
				},
			},
			{ upsert: true },
		);
		if (!result.upsertedCount) return;
		const old = await rows
			.find(
				{
					workspaceId: { $eq: delivery.workspaceId },
					agentId: { $eq: delivery.agentId },
				},
				{ projection: { _id: 1 } },
			)
			.sort({ createdAt: -1, _id: -1 })
			.skip(KEPT)
			.toArray();
		if (old.length)
			await rows.deleteMany({ _id: { $in: old.map((row) => row._id) } });
	}
	async list(workspaceId: string, agentId: string, limit: number) {
		const found = await (await this.rows())
			.find({ workspaceId: { $eq: workspaceId }, agentId: { $eq: agentId } })
			.sort({ createdAt: -1, _id: -1 })
			.limit(limit)
			.toArray();
		return found.map(({ _id, purgeAt: _purgeAt, ...row }) => ({
			id: _id,
			...row,
		}));
	}
	async clear(workspaceId: string, agentId: string) {
		await (await this.rows()).deleteMany({
			workspaceId: { $eq: workspaceId },
			agentId: { $eq: agentId },
		});
	}
}
