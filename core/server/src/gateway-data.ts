import type { SetupInventory } from "@autonomo.us/common";
import { MongoClient } from "mongodb";
import { AGENT_WEBHOOK_DELIVERIES_COLLECTION } from "./agent-webhooks/delivery-log.js";
import { AGENT_WEBHOOKS_COLLECTION } from "./agent-webhooks/repository.js";
import { BOARD_FILES_COLLECTION } from "./board/file-repository.js";
import {
	BOARD_CARDS_COLLECTION,
	BOARD_COUNTERS_COLLECTION,
} from "./board/repository.js";
import {
	BOARD_THREAD_READS_COLLECTION,
	BOARD_THREADS_COLLECTION,
} from "./board/thread-repository.js";
import { BOT_RUNS_COLLECTION, BOTS_COLLECTION } from "./bots/repository.js";
import {
	BUDGET_POLICIES_COLLECTION,
	BUDGET_USAGE_COLLECTION,
} from "./budgets/store.js";
import {
	LOOP_COLLECTION,
	LOOP_OBSERVATIONS_COLLECTION,
	LOOP_RUNS_COLLECTION,
} from "./loops/repository.js";
import { FEEDS_COLLECTION } from "./mcp-events/feed.js";
import { EVENTS_COLLECTION } from "./mcp-events/repository.js";
import {
	MONGO_SELECTION_TIMEOUT_MS,
	MongoConnection,
	mongoOperationDeadlines,
} from "./mongo.js";
import { AGENT_INBOX_COLLECTION } from "./notifications/inbox-repository.js";
import { REMINDERS_COLLECTION } from "./notifications/reminders.js";
import {
	OAUTH_CLIENTS_COLLECTION,
	OAUTH_GRANTS_COLLECTION,
	OAUTH_REQUESTS_COLLECTION,
} from "./oauth/repository.js";
import {
	WORKSPACE_DECISION_CASES_COLLECTION,
	WORKSPACE_ORGANIZATIONS_COLLECTION,
} from "./organization/repository.js";
import {
	PERSON_NOTICES_COLLECTION,
	PERSON_SOUNDS_COLLECTION,
} from "./people/queue.js";
import { PERSON_SETTINGS_COLLECTION } from "./people/settings.js";
import { PUSH_KEYS_COLLECTION } from "./push/keys.js";
import { PUSH_SUBSCRIPTIONS_COLLECTION } from "./push/subscriptions.js";
import {
	SYNAPSE_FLAGS_COLLECTION,
	SYNAPSE_MAINTENANCE_COLLECTION,
	SYNAPSE_NOTES_COLLECTION,
	SYNAPSE_PROPOSALS_COLLECTION,
	SYNAPSE_REVISIONS_COLLECTION,
	SYNAPSE_SPACES_COLLECTION,
} from "./synapse/mongo-repository.js";
import { TELEMETRY_COLLECTION } from "./telemetry/mongo.js";
import { VIDEO_JOBS_COLLECTION } from "./video/jobs.js";
import {
	VIDEO_CONNECTIONS_COLLECTION,
	VIDEO_LIMITS_COLLECTION,
	VIDEO_POLICY_COLLECTION,
	VIDEO_USAGE_COLLECTION,
} from "./video/store.js";

/**
 * Every collection the gateway writes except the setup marker
 * (`gateway_setup`), which setup rewrites itself. Clearing touches only these
 * names, because the database may hold other applications' data too.
 */
export const GATEWAY_COLLECTIONS = [
	"gateway_users",
	"gateway_invites",
	"gateway_api_tokens",
	"gateway_agent_tokens",
	// An agent's webhook holds the receiver's credentials: it goes with the agent.
	AGENT_WEBHOOKS_COLLECTION,
	AGENT_WEBHOOK_DELIVERIES_COLLECTION,
	EVENTS_COLLECTION,
	FEEDS_COLLECTION,
	AGENT_INBOX_COLLECTION,
	REMINDERS_COLLECTION,
	PERSON_NOTICES_COLLECTION,
	PERSON_SETTINGS_COLLECTION,
	PERSON_SOUNDS_COLLECTION,
	PUSH_KEYS_COLLECTION,
	PUSH_SUBSCRIPTIONS_COLLECTION,
	"gateway_providers",
	"gateway_proxies",
	"gateway_bot_web_requests",
	"gateway_web_policy",
	"gateway_web_usage",
	"gateway_web_reservations",
	VIDEO_CONNECTIONS_COLLECTION,
	VIDEO_POLICY_COLLECTION,
	VIDEO_LIMITS_COLLECTION,
	VIDEO_USAGE_COLLECTION,
	VIDEO_JOBS_COLLECTION,
	BUDGET_POLICIES_COLLECTION,
	BUDGET_USAGE_COLLECTION,
	"gateway_routing",
	"gateway_workspaces",
	WORKSPACE_ORGANIZATIONS_COLLECTION,
	WORKSPACE_DECISION_CASES_COLLECTION,
	LOOP_COLLECTION,
	LOOP_OBSERVATIONS_COLLECTION,
	LOOP_RUNS_COLLECTION,
	BOARD_CARDS_COLLECTION,
	BOARD_COUNTERS_COLLECTION,
	BOARD_THREADS_COLLECTION,
	BOARD_THREAD_READS_COLLECTION,
	BOARD_FILES_COLLECTION,
	"gateway_instance",
	SYNAPSE_NOTES_COLLECTION,
	SYNAPSE_SPACES_COLLECTION,
	SYNAPSE_PROPOSALS_COLLECTION,
	SYNAPSE_FLAGS_COLLECTION,
	SYNAPSE_REVISIONS_COLLECTION,
	SYNAPSE_MAINTENANCE_COLLECTION,
	BOTS_COLLECTION,
	BOT_RUNS_COLLECTION,
	// Channels are gone. Setup still deletes the collections an older
	// installation wrote, including message bodies.
	"channels",
	"channel_messages",
	"channel_reads",
	OAUTH_CLIENTS_COLLECTION,
	OAUTH_REQUESTS_COLLECTION,
	OAUTH_GRANTS_COLLECTION,
	TELEMETRY_COLLECTION,
] as const;

/** Deleting a large telemetry collection outlasts the stores' 3 s deadline. */
export const CLEAR_TIMEOUT_MS = 120_000;

/**
 * The gateway's saved data as a whole, for setup with a setup token: what is
 * already there, and deleting all of it to start fresh. Only with MongoDB; a
 * memory-only API starts fresh on every restart.
 */
export class GatewayData {
	private readonly mongo?: MongoConnection;
	constructor(
		mongodbUrl?: string,
		selectionTimeoutMs = MONGO_SELECTION_TIMEOUT_MS,
	) {
		this.mongo = mongodbUrl
			? new MongoConnection(
					mongodbUrl,
					(url) =>
						new MongoClient(url, {
							serverSelectionTimeoutMS: selectionTimeoutMs,
							...mongoOperationDeadlines(CLEAR_TIMEOUT_MS),
							readPreference: "primary",
						}),
				)
			: undefined;
	}

	get canClear(): boolean {
		return Boolean(this.mongo);
	}

	/** Counts beyond team accounts and invites, which the account store reports. */
	async inventory(): Promise<Omit<SetupInventory, "accounts" | "invites">> {
		const mongo = this.mongo;
		if (!mongo)
			return {
				connections: 0,
				tokens: 0,
				workspaces: 0,
				notes: 0,
				usageEvents: 0,
			};
		const count = (name: string, filter = {}) =>
			mongo.collection(name).countDocuments(filter);
		const [
			connections,
			apiTokens,
			agentTokens,
			workspaces,
			notes,
			usageEvents,
		] = await Promise.all([
			count("gateway_providers"),
			count("gateway_api_tokens"),
			count("gateway_agent_tokens"),
			count("gateway_workspaces", { isDefault: { $ne: true } }),
			mongo.collection(SYNAPSE_NOTES_COLLECTION).estimatedDocumentCount(),
			mongo.collection(TELEMETRY_COLLECTION).estimatedDocumentCount(),
		]);
		return {
			connections,
			tokens: apiTokens + agentTokens,
			workspaces,
			notes,
			usageEvents,
		};
	}

	/**
	 * Deletes every document in the gateway's collections. Indexes stay, so
	 * stores that created theirs once keep the guarantees they rely on, such
	 * as unique emails. Safe to repeat after a partial failure. `fence` runs
	 * before each deletion and throws once the caller's setup claim is too
	 * close to expiring for another to finish inside it.
	 */
	async clear(fence: () => void = () => {}): Promise<void> {
		const mongo = this.mongo;
		if (!mongo) throw new Error("Clearing needs MongoDB.");
		for (const name of GATEWAY_COLLECTIONS) {
			fence();
			await mongo.collection(name).deleteMany({});
		}
	}

	async close(): Promise<void> {
		await this.mongo?.close();
	}
}
