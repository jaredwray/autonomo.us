import type { PersonNoticeGroup } from "./person-notices.js";

export const PUSH_LIMITS = {
	endpointLength: 2000,
	/** Browsers of one person that can be on at the same time. */
	subscriptions: 10,
	/** How long a gateway process keeps the VAPID key in memory. */
	keyCacheSeconds: 60,
	/** The wait before each retry of a notice. */
	retryDelaysSeconds: [10, 60, 300, 1800],
	/** The longest wait that a push service can ask for. */
	maxRetryAfterSeconds: 3600,
	/** One request to a push service. */
	timeoutSeconds: 10,
	/** A second notice about the same thing in this time makes no sound. */
	quietSeconds: 60,
	/** How long a push service keeps a notice for a browser that is off. */
	ttlSeconds: 86_400,
	/** How long a notice stays on record, so it is not sent two times. */
	keepDays: 7,
	/** How long a browser stays on record after its session ends. */
	graceDays: 30,
} as const;

/** A browser's push subscription, as the dashboard registers it. */
export type PushRegistration = {
	endpoint: string;
	keys: { p256dh: string; auth: string };
	/** The key that the browser subscribed with. 409 when it is not the current key. */
	applicationServerKey: string;
};
/** The same browser at a later load. `previousEndpoint`: the one it had before. */
export type PushRenewal = PushRegistration & { previousEndpoint?: string };

export type PushSubscriptionView = {
	id: string;
	/** Such as "Chrome on macOS". */
	label: string;
	/** True for the subscription of the session that asks. */
	current: boolean;
	createdAt: string;
	lastSentAt: string | null;
	/** Why the last notice did not go out, as the delivery log names it. */
	lastError: string | null;
};
export type PushStatus = {
	/** False when this deployment cannot send browser push. */
	available: boolean;
	/** The VAPID public key, base64url. Null when `available` is false. */
	publicKey: string | null;
	subscriptions: PushSubscriptionView[];
	/** The groups that the person turned off. */
	muted: PersonNoticeGroup[];
	/** The person is an admin of a workspace, and can get the `admin` group. */
	admin: boolean;
};
export type UpdatePushSettingsRequest = { muted: PersonNoticeGroup[] };
export type PushTestResult = { ok: boolean; error: string | null };
/** What the service worker gets. `renotify` false: replace, and make no sound. */
export type PushPayload = {
	v: 1;
	title: string;
	body: string;
	tag: string;
	url: string;
	renotify: boolean;
};
