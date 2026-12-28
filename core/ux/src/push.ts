import type {
	PushRegistration,
	PushStatus,
	PushTestResult,
} from "@autonomo.us/common";
import {
	fetchPushStatus,
	registerPush,
	removePush,
	renewPush,
	testPush,
} from "./api.js";

/** The endpoint that the gateway knows this browser by. */
const ENDPOINT_KEY = "autonomous.push.endpoint";
const HINT_KEY = "autonomous.push.hint";
const read = (key: string) => {
	try {
		return window.localStorage.getItem(key);
	} catch {
		return null;
	}
};
const write = (key: string, value: string | null) => {
	try {
		if (value === null) window.localStorage.removeItem(key);
		else window.localStorage.setItem(key, value);
	} catch {}
};

/** `needs-install`: an iPhone or iPad where the app is not on the Home Screen. */
export type PushSupport = "supported" | "unsupported" | "needs-install";
export function pushSupport(): PushSupport {
	const { userAgent, platform, maxTouchPoints } = navigator;
	// An iPad says that it is a Mac, but a Mac has no touch screen.
	const appleMobile =
		/iPad|iPhone|iPod/.test(userAgent) ||
		(platform === "MacIntel" && maxTouchPoints > 1);
	if (appleMobile && !window.matchMedia?.("(display-mode: standalone)").matches)
		return "needs-install";
	return window.isSecureContext &&
		"serviceWorker" in navigator &&
		"PushManager" in window &&
		"Notification" in window
		? "supported"
		: "unsupported";
}
/** Whether the person let this browser show notifications, without asking. */
export function pushPermission(): NotificationPermission {
	return "Notification" in window ? Notification.permission : "default";
}

const toBase64Url = (bytes: ArrayBuffer) =>
	btoa(String.fromCharCode(...new Uint8Array(bytes)))
		.replaceAll("+", "-")
		.replaceAll("/", "_")
		.replace(/=+$/, "");
const fromBase64Url = (value: string) =>
	Uint8Array.from(
		atob(value.replaceAll("-", "+").replaceAll("_", "/")),
		(char) => char.charCodeAt(0),
	);

const keyOf = (subscription: PushSubscription) => {
	const key = subscription.options.applicationServerKey;
	return key ? toBase64Url(key) : null;
};
/** This browser's subscription, without a service worker for one that has none. */
const existing = async () =>
	(await (
		await navigator.serviceWorker.getRegistration()
	)?.pushManager.getSubscription()) ?? null;

async function subscribe(publicKey: string): Promise<PushSubscription> {
	await navigator.serviceWorker.register(`${import.meta.env.BASE_URL}sw.js`);
	const { pushManager } = await navigator.serviceWorker.ready;
	const old = await pushManager.getSubscription();
	if (old && keyOf(old) === publicKey) return old;
	// A browser refuses a second key while it has a subscription.
	await old?.unsubscribe();
	return pushManager.subscribe({
		userVisibleOnly: true,
		applicationServerKey: fromBase64Url(publicKey),
	});
}

function registrationOf(
	subscription: PushSubscription,
	applicationServerKey: string,
): PushRegistration {
	const { endpoint, keys } = subscription.toJSON();
	return {
		endpoint: endpoint ?? subscription.endpoint,
		keys: { p256dh: keys?.p256dh ?? "", auth: keys?.auth ?? "" },
		applicationServerKey,
	};
}

/**
 * Asks the person for permission, turns this browser on, and sends it a test.
 * Call it from a click, before anything else: Safari asks only then. Null
 * when the person did not allow it.
 */
export async function turnOnPush(
	publicKey: string,
): Promise<PushTestResult | null> {
	if ((await Notification.requestPermission()) !== "granted") return null;
	const subscription = await subscribe(publicKey);
	try {
		await registerPush(registrationOf(subscription, publicKey));
	} catch (error) {
		// Off in both places, or on in both.
		await subscription.unsubscribe().catch(() => {});
		throw error;
	}
	write(ENDPOINT_KEY, subscription.endpoint);
	return testPush();
}

/** Turns this browser off here and on the gateway. It never fails. */
export async function turnOffPush(): Promise<void> {
	if (pushSupport() !== "supported") return;
	try {
		const subscription = await existing();
		if (!subscription && !read(ENDPOINT_KEY)) return;
		await Promise.allSettled([removePush(), subscription?.unsubscribe()]);
	} catch {}
	write(ENDPOINT_KEY, null);
}

let syncing: Promise<PushStatus | null> | undefined;
/**
 * Brings this browser and the gateway together, at each load: a new session,
 * a new key of the gateway, a new or lost endpoint, or a browser that someone
 * turned off. It never asks the person, and never turns on a browser that was
 * off. The status, or
 * null for a browser that has nothing to bring together.
 */
export function syncPush(): Promise<PushStatus | null> {
	// The shell and Profile settings can both ask at the same time.
	syncing ??= sync().finally(() => {
		syncing = undefined;
	});
	return syncing;
}
async function sync(): Promise<PushStatus | null> {
	if (pushSupport() !== "supported") return null;
	const known = read(ENDPOINT_KEY);
	let subscription = await existing();
	if (!subscription && !known) return null;
	const status = await fetchPushStatus();
	if (!status.available || !status.publicKey) return status;
	if (pushPermission() !== "granted") {
		// The person took the permission back.
		await turnOffPush();
		return fetchPushStatus();
	}
	const previousEndpoint = known ?? subscription?.endpoint;
	// A browser can also drop its subscription while no tab is open. It was on,
	// and the person did not turn it off.
	if (!subscription || keyOf(subscription) !== status.publicKey)
		subscription = await subscribe(status.publicKey);
	const renewed = await renewPush({
		...registrationOf(subscription, status.publicKey),
		...(previousEndpoint === subscription.endpoint ? {} : { previousEndpoint }),
	});
	if (!renewed) {
		// Turned off from another browser, or it was on for another person.
		await subscription.unsubscribe();
		write(ENDPOINT_KEY, null);
		return status;
	}
	write(ENDPOINT_KEY, subscription.endpoint);
	return renewed;
}

/** What the service worker sends to the tab that a notification opens. */
export function isNavigation(data: unknown): data is { url: string } {
	const message = data as { type?: unknown; url?: unknown } | null;
	return (
		message?.type === "autonomous:navigate" &&
		typeof message.url === "string" &&
		message.url.startsWith("#/")
	);
}

/** Whether to offer notifications to someone who never decided on them here. */
export function offersPush(): boolean {
	return (
		pushSupport() === "supported" &&
		pushPermission() === "default" &&
		!read(HINT_KEY)
	);
}
export function dismissPushOffer() {
	write(HINT_KEY, "dismissed");
}
