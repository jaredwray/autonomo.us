import { createHash } from "node:crypto";
import {
	type PersonMessage,
	PUSH_LIMITS,
	type PushPayload,
	type PushTestResult,
} from "@autonomo.us/common";
import {
	addressToPin,
	type PostResult,
	sendRequest,
	type WebhookTransport,
} from "../agent-webhooks/delivery.js";
import type { PersonChannel } from "../people/notifier.js";
import type { Resolver } from "../web/url-guard.js";
import { encryptPush, vapidAuthorization } from "./crypto.js";
import type { VapidKeys } from "./keys.js";
import type {
	PushSubscriptionRepository,
	StoredPushSubscription,
} from "./subscriptions.js";

const USER_AGENT = "autonomo.us-push/1";
const TEST_TTL_SECONDS = 60;
/** The least time to wait when a push service asks to slow down. */
const MIN_RETRY_AFTER_MS = 10_000;

const TEST: PersonMessage = {
	title: "Test from autonomo.us",
	body: "Notifications work on this browser.",
	tag: "test",
	url: "#/profile",
	urgency: "high",
};

export type PushChannelOptions = {
	subscriptions: PushSubscriptionRepository;
	keys: VapidKeys;
	/** The live sessions of a person, or null when the account does not exist. */
	sessionsOf(userId: string): Promise<Array<{ id: string }> | null>;
	transport: WebhookTransport;
	resolver: Resolver;
	/** PUBLIC_URL, which names the operator to the push services. */
	publicUrl?: string;
	now?: () => number;
};

/**
 * Sends a message to a person's browsers through the push services of those
 * browsers (RFC 8030, 8291 and 8292). A browser gets nothing after its session
 * ends: the sessions are read again for each message.
 */
export class PushChannel implements PersonChannel {
	readonly id = "push";
	private readonly now: () => number;
	constructor(private readonly options: PushChannelOptions) {
		this.now = options.now ?? Date.now;
	}

	/** The browsers that can get a message now. */
	private async live(userId: string): Promise<StoredPushSubscription[]> {
		const { subscriptions, sessionsOf, keys } = this.options;
		const saved = await subscriptions.forUser(userId);
		if (!saved.length) return [];
		const sessions = await sessionsOf(userId);
		if (!sessions) {
			await subscriptions.removeUser(userId);
			return [];
		}
		const ids = new Set(sessions.map((session) => session.id));
		const { publicKey } = await keys.current();
		return saved.filter(
			(each) => ids.has(each.sessionId) && each.vapidKey === publicKey,
		);
	}

	async reaches(userId: string): Promise<boolean> {
		return (await this.live(userId)).length > 0;
	}

	async send(
		userId: string,
		message: PersonMessage,
		{
			targets,
			quiet,
			signal,
		}: { targets: string[] | null; quiet: boolean; signal: AbortSignal },
	) {
		const to = (await this.live(userId)).filter(
			(each) => !targets || targets.includes(each.id),
		);
		const results = await Promise.all(
			to.map(async (each) => ({
				id: each.id,
				result: await this.post(each, message, { quiet, signal }),
			})),
		);
		const retry: string[] = [];
		let sent = 0;
		let retryAfterMs: number | null = null;
		for (const { id, result } of results) {
			if (result.kind === "ok") sent++;
			if (result.kind === "throttled") {
				retry.push(id);
				const asked = Math.min(
					Math.max(result.retryAfterMs ?? 0, MIN_RETRY_AFTER_MS),
					PUSH_LIMITS.maxRetryAfterSeconds * 1000,
				);
				retryAfterMs = Math.max(retryAfterMs ?? 0, asked);
			}
			if (result.kind === "failed" && mayPass(result)) retry.push(id);
		}
		return { sent, retry, retryAfterMs };
	}

	/** Sends the test message to the browser of one session, and waits. */
	async test(subscription: StoredPushSubscription): Promise<PushTestResult> {
		const result = await this.post(subscription, TEST, {
			quiet: false,
			ttlSeconds: TEST_TTL_SECONDS,
		});
		return result.kind === "ok"
			? { ok: true, error: null }
			: { ok: false, error: errorOf(result) };
	}

	private async post(
		to: StoredPushSubscription,
		message: PersonMessage,
		{
			quiet,
			signal: stop,
			ttlSeconds = PUSH_LIMITS.ttlSeconds,
		}: { quiet: boolean; signal?: AbortSignal; ttlSeconds?: number },
	): Promise<PostResult> {
		const { subscriptions, keys, transport, resolver } = this.options;
		const timeout = AbortSignal.timeout(PUSH_LIMITS.timeoutSeconds * 1000);
		const signal = stop ? AbortSignal.any([stop, timeout]) : timeout;
		const url = new URL(to.endpoint);
		const pin = await addressToPin(
			url.hostname,
			{ transport, resolver },
			signal,
		);
		const result: PostResult =
			"error" in pin
				? { kind: "failed", status: null, error: pin.error }
				: await sendRequest(
						transport,
						{
							url,
							address: pin.address,
							headers: {
								"content-type": "application/octet-stream",
								"content-encoding": "aes128gcm",
								"user-agent": USER_AGENT,
								ttl: String(ttlSeconds),
								urgency: message.urgency,
								topic: topicOf(message.tag),
								authorization: vapidAuthorization(
									await keys.current(),
									url.origin,
									this.options.publicUrl ?? to.origin,
									this.now(),
								),
							},
							body: "",
							bytes: encryptPush(to, payloadOf(message, !quiet)),
							signal,
						},
						this.now,
					);
		// 404: the endpoint does not exist. RFC 8030 lets a service use it for
		// a subscription that ended, as 410.
		if (result.kind === "gone" || result.status === 404)
			await subscriptions.removeByEndpoint(to._id);
		// A stop of this process says nothing of the push service.
		else if (!stop?.aborted)
			await subscriptions.sent(
				to._id,
				new Date(this.now()).toISOString(),
				result.kind === "ok" ? null : errorOf(result),
			);
		return result;
	}
}

/** Whether the same request can succeed later. */
const mayPass = ({
	status,
	error,
}: {
	status: number | null;
	error: string;
}) => (status === null ? error !== "blocked" : status >= 500);

const errorOf = (result: PostResult) =>
	result.kind === "failed" ? result.error : `http_${result.status}`;

/** At most 32 characters of base64url. A push service keeps the newest message of a topic. */
const topicOf = (tag: string) =>
	createHash("sha256").update(tag).digest("base64url").slice(0, 32);

const payloadOf = (
	{ title, body, tag, url }: PersonMessage,
	renotify: boolean,
): Uint8Array => {
	const payload: PushPayload = { v: 1, title, body, tag, url, renotify };
	return Buffer.from(JSON.stringify(payload));
};
