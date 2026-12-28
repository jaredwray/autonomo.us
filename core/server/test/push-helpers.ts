import {
	createDecipheriv,
	createECDH,
	createPublicKey,
	hkdfSync,
	randomBytes,
	randomUUID,
	verify,
} from "node:crypto";
import type {
	PushPayload,
	PushRegistration,
	PushStatus,
} from "@autonomo.us/common";
import type {
	WebhookRequest,
	WebhookResponse,
	WebhookTransport,
} from "../src/agent-webhooks/delivery.js";
import {
	type CreateServerOptions,
	settleBackgroundWork,
	sweepBackgroundWork,
} from "../src/server.js";
import type { ResolvedAddress } from "../src/web/url-guard.js";
import { startChannels } from "./channel-helpers.js";

/**
 * Opens one `aes128gcm` record of RFC 8291, as a browser does. It shares no
 * code with `src/push/crypto.ts`.
 */
export function openRecord(
	record: Uint8Array,
	receiver: { privateKey: Buffer; publicKey: Buffer; auth: Buffer },
): Buffer {
	const bytes = Buffer.from(record);
	const salt = bytes.subarray(0, 16);
	const idLength = bytes[20];
	const sender = bytes.subarray(21, 21 + idLength);
	const sealed = bytes.subarray(21 + idLength);
	const pair = createECDH("prime256v1");
	pair.setPrivateKey(receiver.privateKey);
	const hkdf = (key: Buffer, by: Buffer, info: Buffer, length: number) =>
		Buffer.from(hkdfSync("sha256", key, by, info, length));
	const ikm = hkdf(
		pair.computeSecret(sender),
		receiver.auth,
		Buffer.concat([Buffer.from("WebPush: info\0"), receiver.publicKey, sender]),
		32,
	);
	const info = (name: string) => Buffer.from(`Content-Encoding: ${name}\0`);
	const decipher = createDecipheriv(
		"aes-128-gcm",
		hkdf(ikm, salt, info("aes128gcm"), 16),
		hkdf(ikm, salt, info("nonce"), 12),
	);
	decipher.setAuthTag(sealed.subarray(-16));
	const open = Buffer.concat([
		decipher.update(sealed.subarray(0, -16)),
		decipher.final(),
	]);
	// Zeros can follow the delimiter of the last record.
	const end = open.lastIndexOf(2);
	if (end < 0) throw new Error("The record has no delimiter.");
	return open.subarray(0, end);
}

export type FakeBrowser = ReturnType<typeof fakeBrowser>;
/** A browser that subscribed at a push service. */
export function fakeBrowser() {
	const pair = createECDH("prime256v1");
	const publicKey = pair.generateKeys();
	const auth = randomBytes(16);
	const endpoint = `https://push.example.com/send/${randomUUID()}`;
	return {
		endpoint,
		registration: (applicationServerKey: string): PushRegistration => ({
			endpoint,
			keys: {
				p256dh: publicKey.toString("base64url"),
				auth: auth.toString("base64url"),
			},
			applicationServerKey,
		}),
		open: (record: Uint8Array) =>
			openRecord(record, {
				privateKey: pair.getPrivateKey(),
				publicKey,
				auth,
			}),
	};
}

export type PushClaims = { aud: string; exp: number; sub: string };
/** Reads a VAPID header, and refuses a signature that its own key did not make. */
export function vapidClaims(authorization: string): {
	claims: PushClaims;
	key: string;
} {
	const parts = /^vapid t=([\w-]+)\.([\w-]+)\.([\w-]+), k=([\w-]+)$/.exec(
		authorization,
	);
	if (!parts) throw new Error(`Not a VAPID header: ${authorization}`);
	const [, header, claims, signature, key] = parts;
	const point = Buffer.from(key, "base64url");
	const valid = verify(
		"sha256",
		Buffer.from(`${header}.${claims}`),
		{
			key: createPublicKey({
				format: "jwk",
				key: {
					kty: "EC",
					crv: "P-256",
					x: point.subarray(1, 33).toString("base64url"),
					y: point.subarray(33).toString("base64url"),
				},
			}),
			dsaEncoding: "ieee-p1363",
		},
		Buffer.from(signature, "base64url"),
	);
	if (!valid) throw new Error("The VAPID signature is not valid.");
	return {
		claims: JSON.parse(Buffer.from(claims, "base64url").toString()),
		key,
	};
}

type Answer = Partial<WebhookResponse> | "network";
/**
 * The push service of every fake browser. As a real one, it refuses a request
 * without a valid VAPID header for it. It keeps what it accepted.
 */
export function fakePushService() {
	const accepted: WebhookRequest[] = [];
	/** What the next requests get, in order. Then each one is accepted. */
	const answers: Answer[] = [];
	const requests: WebhookRequest[] = [];
	const transport: WebhookTransport = Object.assign(
		async (request: WebhookRequest): Promise<WebhookResponse> => {
			requests.push(request);
			const { claims } = vapidClaims(request.headers.authorization);
			const seconds = claims.exp - Date.now() / 1000;
			if (
				claims.aud !== request.url.origin ||
				!/^https?:\/\//.test(claims.sub) ||
				seconds <= 0 ||
				seconds > 86_400
			)
				return { status: 403, retryAfter: null };
			const answer = answers.shift();
			if (answer === "network") throw new Error("connection reset");
			if (answer?.status && answer.status >= 300)
				return { status: answer.status, retryAfter: answer.retryAfter ?? null };
			accepted.push(request);
			return { status: 201, retryAfter: null };
		},
		{ pinsAddress: true as const },
	);
	return {
		transport,
		answers,
		requests,
		/** The messages that a browser got since the last call, opened. */
		take(browser: FakeBrowser): PushPayload[] {
			const own = accepted.filter(({ url }) => url.href === browser.endpoint);
			for (const request of own) accepted.splice(accepted.indexOf(request), 1);
			return own.map(({ bytes }) =>
				JSON.parse(browser.open(bytes as Uint8Array).toString()),
			);
		},
	};
}

/** A gateway whose people can turn notifications on, with a clock for retries. */
export async function startPush(
	cleanups: Array<() => Promise<unknown>>,
	options: Omit<CreateServerOptions, "config"> = {},
	config: Parameters<typeof startChannels>[1] = {},
) {
	const service = fakePushService();
	const clock = { ahead: 0 };
	/** What each host resolves to. */
	const dns: { answer: ResolvedAddress[] } = {
		answer: [{ address: "93.184.215.14", family: 4 }],
	};
	const gateway = await startChannels(cleanups, config, {
		...options,
		push: {
			transport: service.transport,
			resolver: async () => dns.answer,
			now: () => Date.now() + clock.ahead,
		},
	});
	const status = (token = gateway.owner.token) =>
		gateway.ok<PushStatus>("GET", "/v1/push", { token });
	/** Turns a browser on for a session. */
	const turnOn = async (
		token = gateway.owner.token,
		browser = fakeBrowser(),
	) => {
		const { publicKey } = await status(token);
		await gateway.ok(
			"POST",
			"/v1/push/subscriptions",
			{ token, body: browser.registration(publicKey as string) },
			201,
		);
		return browser;
	};
	/** The messages a browser got, once the gateway did its work. */
	const got = async (browser: FakeBrowser) => {
		await settleBackgroundWork(gateway.server);
		return service.take(browser);
	};
	/** Lets time pass for the queue, and runs the sweep that follows. */
	const later = async (seconds: number) => {
		clock.ahead += seconds * 1000;
		await sweepBackgroundWork(gateway.server);
		await settleBackgroundWork(gateway.server);
	};
	return { ...gateway, service, dns, status, turnOn, got, later };
}
