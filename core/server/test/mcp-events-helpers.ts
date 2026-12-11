import { createHmac, randomBytes } from "node:crypto";
import type {
	WebhookRequest,
	WebhookResponse,
	WebhookTransport,
} from "../src/agent-webhooks/delivery.js";
import type { EventsTiming } from "../src/mcp-events/events.js";
import type { FeedRepository } from "../src/mcp-events/feed.js";
import {
	type EventRepository,
	MemoryEventRepository,
} from "../src/mcp-events/repository.js";
import type { CreateServerOptions } from "../src/server.js";
import { startChannels } from "./channel-helpers.js";

export const MODERN = "2026-07-28";
const VERSION = "io.modelcontextprotocol/protocolVersion";
const CAPABILITIES = "io.modelcontextprotocol/clientCapabilities";
export const SERVER_INFO = "io.modelcontextprotocol/serverInfo";
export const SUBSCRIPTION_ID = "io.modelcontextprotocol/subscriptionId";

export type RpcBody = {
	jsonrpc: "2.0";
	id?: unknown;
	method?: string;
	params?: Record<string, unknown>;
	result?: Record<string, unknown>;
	error?: { code: number; message: string; data?: Record<string, unknown> };
};
export type Posted = {
	url: string;
	headers: Record<string, string>;
	raw: string;
	body: Record<string, unknown>;
};

/** A callback secret as the extension asks for it: `whsec_` and 32 random bytes. */
export const callbackSecret = () =>
	`whsec_${randomBytes(32).toString("base64")}`;

/** Whether a callback POST carries the Standard Webhooks signature of `secret`. */
export function signedBy(secret: string, post: Posted): boolean {
	const key = Buffer.from(secret.slice("whsec_".length), "base64");
	const expected = createHmac("sha256", key)
		.update(
			`${post.headers["webhook-id"]}.${post.headers["webhook-timestamp"]}.${post.raw}`,
		)
		.digest("base64");
	return post.headers["webhook-signature"]
		.split(" ")
		.includes(`v1,${expected}`);
}

/**
 * The receiver of every callback URL of a test gateway. It answers a
 * verification challenge as a receiver must, records every other POST, and
 * answers it with the next queued status, or 200.
 */
export function callbackReceiver() {
	const received: Posted[] = [];
	const challenges: Posted[] = [];
	const answers: number[] = [];
	let echo = true;
	const transport: WebhookTransport = Object.assign(
		async (request: WebhookRequest): Promise<WebhookResponse> => {
			const post: Posted = {
				url: request.url.toString(),
				headers: request.headers,
				raw: request.body,
				body: JSON.parse(request.body) as Record<string, unknown>,
			};
			if (post.body.type === "verification") {
				challenges.push(post);
				return {
					status: 200,
					retryAfter: null,
					body: JSON.stringify({
						challenge: echo ? post.body.challenge : "something else",
					}),
				};
			}
			received.push(post);
			return { status: answers.shift() ?? 200, retryAfter: null };
		},
		{ pinsAddress: true as const },
	);
	return {
		transport,
		received,
		challenges,
		/** Queues the statuses the next event POSTs get. */
		answer: (...next: number[]) => answers.push(...next),
		/** Makes the receiver fail the verification challenge from now on. */
		failChallenge: () => {
			echo = false;
		},
	};
}

/**
 * A gateway that offers MCP Events, with a recording receiver. Subscriptions
 * and feeds are kept in memory unless `storage` says where.
 */
export async function startEvents(
	cleanups: Array<() => Promise<unknown>>,
	timing: Partial<EventsTiming> = {},
	options: Omit<CreateServerOptions, "config" | "mcpEvents"> = {},
	storage: { repository?: EventRepository; feeds?: FeedRepository } = {},
) {
	const callbacks = callbackReceiver();
	const gateway = await startChannels(
		cleanups,
		{},
		{
			...options,
			mcpEvents: {
				repository: storage.repository ?? new MemoryEventRepository(),
				feeds: storage.feeds,
				transport: callbacks.transport,
				resolver: async () => [{ address: "8.8.8.8", family: 4 }],
				timing,
			},
		},
	);
	return { ...gateway, callbacks, ...modernClient(gateway.origin) };
}

/** Speaks 2026-07-28 to a gateway: each request says its version itself. */
export function modernClient(origin: string) {
	const request = (
		secret: string,
		method: string,
		params: Record<string, unknown> = {},
		{
			id = 1,
			headers = {},
			signal,
		}: {
			id?: unknown;
			headers?: Record<string, string | undefined>;
			signal?: AbortSignal;
		} = {},
	) => {
		const sent: Record<string, string | undefined> = {
			"content-type": "application/json",
			accept: "application/json, text/event-stream",
			authorization: `Bearer ${secret}`,
			"mcp-protocol-version": MODERN,
			"mcp-method": method,
			...(typeof params.name === "string" ? { "mcp-name": params.name } : {}),
			...headers,
		};
		return fetch(`${origin}/mcp`, {
			method: "POST",
			signal,
			headers: Object.fromEntries(
				Object.entries(sent).filter(
					(entry): entry is [string, string] => entry[1] !== undefined,
				),
			),
			body: JSON.stringify({
				jsonrpc: "2.0",
				id,
				method,
				params: {
					...params,
					_meta: {
						[VERSION]: MODERN,
						[CAPABILITIES]: {},
						...(params._meta as Record<string, unknown> | undefined),
					},
				},
			}),
		});
	};
	/** One request and its JSON answer. */
	const modern = async (
		...args: Parameters<typeof request>
	): Promise<{ status: number; body: RpcBody }> => {
		const response = await request(...args);
		return {
			status: response.status,
			body: (await response.json()) as RpcBody,
		};
	};
	/** A result, or the test fails with the error the gateway gave. */
	const result = async <T = Record<string, unknown>>(
		...args: Parameters<typeof request>
	): Promise<T> => {
		const { body } = await modern(...args);
		if (!body.result) throw new Error(JSON.stringify(body.error ?? body));
		return body.result as T;
	};
	/** Opens a request that is answered with a stream, and reads its frames. */
	const stream = async (
		secret: string,
		method: string,
		params: Record<string, unknown> = {},
		id: unknown = "stream-1",
	) => {
		const hangUp = new AbortController();
		const response = await request(secret, method, params, {
			id,
			signal: hangUp.signal,
		});
		if (!response.headers.get("content-type")?.includes("text/event-stream"))
			throw new Error(`Not a stream: ${await response.text()}`);
		const reader = (response.body as ReadableStream<Uint8Array>).getReader();
		const decoder = new TextDecoder();
		let buffered = "";
		let ended = false;
		/** The next frame, or null once the stream has ended. */
		const next = async (): Promise<RpcBody | null> => {
			for (;;) {
				const end = buffered.indexOf("\n\n");
				if (end >= 0) {
					const frame = buffered.slice(0, end);
					buffered = buffered.slice(end + 2);
					const data = frame
						.split("\n")
						.filter((line) => line.startsWith("data: "))
						.map((line) => line.slice(6))
						.join("\n");
					if (data) return JSON.parse(data) as RpcBody;
					continue;
				}
				if (ended) return null;
				const chunk = await reader.read();
				if (chunk.done) ended = true;
				else buffered += decoder.decode(chunk.value, { stream: true });
			}
		};
		/** The next frame that is this notification, skipping heartbeats on the way. */
		const until = async (method: string): Promise<RpcBody> => {
			for (;;) {
				const frame = await next();
				if (!frame) throw new Error(`The stream ended before ${method}.`);
				if (frame.method === method) return frame;
			}
		};
		/** Every frame until the stream ends. */
		const rest = async (): Promise<RpcBody[]> => {
			const frames: RpcBody[] = [];
			for (let frame = await next(); frame; frame = await next())
				frames.push(frame);
			return frames;
		};
		return {
			status: response.status,
			next,
			until,
			rest,
			hangUp: () => hangUp.abort(),
		};
	};
	return { request, modern, result, stream };
}
