import { createECDH, randomBytes, randomUUID } from "node:crypto";
import type { AuthSession, PushStatus } from "@autonomo.us/common";
import { type CreateServerOptions, createServer } from "@autonomo.us/server";
import {
	cleanup,
	configure,
	fireEvent,
	render,
	screen,
	waitFor,
	within,
} from "@testing-library/react";
import { StrictMode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { App } from "../src/App.js";
import { clearCredential, setSessionToken } from "../src/api.js";
import { PASSWORD, setUpOwner, stopServer } from "./session.js";

// The dashboard runs against a real gateway, in a browser whose push parts
// are fakes. The push service is a transport that records what it gets.

vi.setConfig({ testTimeout: 30_000 });
configure({ asyncUtilTimeout: 5000 });

type Transport = NonNullable<
	NonNullable<CreateServerOptions["push"]>["transport"]
>;
const EMAIL = "founder@example.com";
const closers: Array<() => Promise<unknown>> = [];
afterEach(async () => {
	cleanup();
	clearCredential();
	for (const close of closers.splice(0)) await close();
	vi.unstubAllEnvs();
	vi.unstubAllGlobals();
	window.history.replaceState(null, "", "/");
	window.localStorage.clear();
	window.sessionStorage.clear();
});

/** What a browser gives a page for push, with a person who answers `answer`. */
function installBrowser(answer: NotificationPermission = "granted") {
	const notification = {
		permission: "default" as NotificationPermission,
		requestPermission: vi.fn(async () => {
			notification.permission = answer;
			return answer;
		}),
	};
	type Subscription = {
		endpoint: string;
		options: { applicationServerKey: ArrayBuffer };
		toJSON(): object;
		unsubscribe(): Promise<boolean>;
	};
	const state: { subscription: Subscription | null } = { subscription: null };
	const pushManager = {
		getSubscription: async () => state.subscription,
		subscribe: vi.fn(
			async (options: { applicationServerKey: Uint8Array<ArrayBuffer> }) => {
				if (state.subscription) throw new Error("It has a subscription.");
				const pair = createECDH("prime256v1");
				const keys = {
					p256dh: pair.generateKeys("base64url"),
					auth: randomBytes(16).toString("base64url"),
				};
				const endpoint = `https://push.example.com/send/${randomUUID()}`;
				state.subscription = {
					endpoint,
					options: {
						applicationServerKey: options.applicationServerKey.slice().buffer,
					},
					toJSON: () => ({ endpoint, keys }),
					unsubscribe: async () => {
						state.subscription = null;
						return true;
					},
				};
				return state.subscription;
			},
		),
	};
	let registration: { pushManager: typeof pushManager } | undefined;
	class Worker extends EventTarget {
		register = vi.fn(async () => {
			registration = { pushManager };
			return registration;
		});
		getRegistration = async () => registration;
		get ready() {
			return Promise.resolve(registration);
		}
	}
	const worker = new Worker();
	vi.stubGlobal("Notification", notification);
	vi.stubGlobal("PushManager", class {});
	vi.stubGlobal("isSecureContext", true);
	vi.stubGlobal(
		"navigator",
		new Proxy(window.navigator, {
			has: (target, key) => key === "serviceWorker" || key in target,
			get: (target, key) =>
				key === "serviceWorker" ? worker : Reflect.get(target, key),
		}),
	);
	return { notification, state, worker, pushManager };
}

async function boot({ available = true } = {}) {
	const sent: string[] = [];
	const answers: number[] = [];
	const transport: Transport = Object.assign(
		async ({ url }: { url: URL }) => {
			sent.push(url.href);
			return { status: answers.shift() ?? 201, retryAfter: null };
		},
		{ pinsAddress: available },
	);
	const server = createServer({
		config: { providers: [], corsOrigins: ["*"] },
		logger: false,
		push: {
			transport,
			resolver: async () => [{ address: "93.184.215.14", family: 4 }],
		},
	});
	const url = await server.listen({ host: "127.0.0.1", port: 0 });
	closers.push(() => stopServer(server));
	vi.stubEnv("VITE_API_URL", url);
	const owner = await setUpOwner(url);
	const api = async <T,>(
		method: string,
		path: string,
		{ token = owner, body }: { token?: string; body?: object } = {},
	): Promise<T> => {
		const response = await fetch(`${url}${path}`, {
			method,
			headers: {
				...(token ? { authorization: `Bearer ${token}` } : {}),
				...(body ? { "content-type": "application/json" } : {}),
			},
			body: body && JSON.stringify(body),
		});
		if (!response.ok) throw new Error(await response.text());
		return response.status === 204 ? (undefined as T) : response.json();
	};
	const status = (token = owner) =>
		api<PushStatus>("GET", "/v1/push", { token });
	const signIn = async () =>
		(
			await api<AuthSession>("POST", "/v1/auth/session", {
				token: "",
				body: { email: EMAIL, password: PASSWORD },
			})
		).token;
	return { sent, answers, owner, api, status, signIn };
}

const show = () =>
	render(
		<StrictMode>
			<App />
		</StrictMode>,
	);
async function openCard() {
	window.location.hash = "#/profile";
	show();
	return within(await screen.findByRole("region", { name: "Notifications" }));
}
const ON = "Turn on notifications";

describe("notifications in Profile settings", () => {
	it("turn on with one click, and off with another", async () => {
		const browser = installBrowser();
		const g = await boot();
		const card = await openCard();
		const turnOn = await card.findByRole("button", { name: ON });
		// Nothing asks before the person does.
		expect(browser.notification.requestPermission).not.toHaveBeenCalled();
		expect(browser.worker.register).not.toHaveBeenCalled();

		fireEvent.click(turnOn);
		// Safari asks only in the click itself.
		expect(browser.notification.requestPermission).toHaveBeenCalledTimes(1);
		expect(
			await card.findByText(
				"Notifications are on for this browser. We sent a test notification.",
			),
		).toBeTruthy();
		expect(g.sent).toEqual([browser.state.subscription?.endpoint]);
		expect((await g.status()).subscriptions).toMatchObject([{ current: true }]);
		// The button is gone, so the focus is on the card.
		expect(document.activeElement).toBe(
			card.getByRole("heading", { name: "Notifications" }),
		);

		g.answers.push(403);
		fireEvent.click(card.getByRole("button", { name: "Send a test" }));
		expect(await card.findByText(/refused the test \(http_403\)/)).toBeTruthy();

		fireEvent.click(await card.findByRole("button", { name: "Turn off" }));
		expect(await card.findByRole("button", { name: ON })).toBeTruthy();
		expect(browser.state.subscription).toBeNull();
		expect((await g.status()).subscriptions).toEqual([]);
	});

	it("say why this browser cannot turn them on", async () => {
		const g = await boot();
		// This browser has no push at all.
		let card = await openCard();
		expect(await card.findByText(/This browser cannot show/)).toBeTruthy();
		cleanup();

		// The person closes the question, and can choose again.
		installBrowser("default");
		card = await openCard();
		fireEvent.click(await card.findByRole("button", { name: ON }));
		expect(await card.findByText(/You did not allow/)).toBeTruthy();
		expect(await card.findByRole("button", { name: ON })).toBeTruthy();
		cleanup();

		installBrowser("denied");
		card = await openCard();
		fireEvent.click(await card.findByRole("button", { name: ON }));
		expect(await card.findByText(/This browser blocks/)).toBeTruthy();
		expect(card.queryByRole("button", { name: ON })).toBeNull();
		expect((await g.status()).subscriptions).toEqual([]);
		cleanup();

		vi.stubGlobal("navigator", {
			userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 19_2 like Mac OS X)",
		});
		card = await openCard();
		expect(
			await card.findByText(/add autonomo.us to the Home Screen/),
		).toBeTruthy();
	});

	it("say when the gateway cannot send them", async () => {
		installBrowser();
		await boot({ available: false });
		const card = await openCard();
		expect(await card.findByText(/This deployment cannot send/)).toBeTruthy();
		expect(card.queryByRole("button")).toBeNull();
		// They also decide what the list of the sidebar has.
		expect(card.getAllByRole("checkbox")).toHaveLength(2);
	});

	it("leave no half of a subscription when the gateway refuses it", async () => {
		const browser = installBrowser();
		await boot();
		browser.pushManager.subscribe.mockImplementationOnce(async () => {
			browser.state.subscription = {
				endpoint: "https://10.0.0.7/send",
				options: { applicationServerKey: new ArrayBuffer(65) },
				toJSON: () => ({
					endpoint: "https://10.0.0.7/send",
					keys: { p256dh: "B".repeat(87), auth: "A".repeat(22) },
				}),
				unsubscribe: async () => {
					browser.state.subscription = null;
					return true;
				},
			};
			return browser.state.subscription;
		});
		const card = await openCard();
		fireEvent.click(await card.findByRole("button", { name: ON }));
		expect((await card.findByRole("alert")).textContent).toBe(
			"That is not a push service address.",
		);
		expect(browser.state.subscription).toBeNull();
	});

	it("show the person's other browsers, and mute what is for admins", async () => {
		installBrowser();
		const g = await boot();
		const { publicKey } = await g.status();
		const pair = createECDH("prime256v1");
		await g.api("POST", "/v1/push/subscriptions", {
			token: await g.signIn(),
			body: {
				endpoint: "https://push.example.com/send/laptop",
				keys: {
					p256dh: pair.generateKeys("base64url"),
					auth: randomBytes(16).toString("base64url"),
				},
				applicationServerKey: publicKey,
			},
		});
		const card = await openCard();
		fireEvent.click(await card.findByRole("button", { name: /^Remove / }));
		await waitFor(() =>
			expect(
				card.queryByRole("heading", { name: "Other browsers" }),
			).toBeNull(),
		);
		expect((await g.status()).subscriptions).toEqual([]);

		const admin = card.getByRole("checkbox", { name: /Synapse proposal/ });
		expect(admin).toHaveProperty("checked", true);
		fireEvent.click(admin);
		await waitFor(async () =>
			expect((await g.status()).muted.sort()).toEqual(["admin", "threads"]),
		);
		await waitFor(() => expect(admin).toHaveProperty("checked", false));

		const replies = card.getByRole("checkbox", { name: /each reply/ });
		expect(replies).toHaveProperty("checked", false);
		fireEvent.click(replies);
		await waitFor(async () =>
			expect((await g.status()).muted).toEqual(["admin"]),
		);
	});
});

describe("a browser that is on", () => {
	/** Turns this browser on through the page, and closes the page. */
	const turnedOn = async () => {
		const browser = installBrowser();
		const g = await boot();
		const card = await openCard();
		fireEvent.click(await card.findByRole("button", { name: ON }));
		await card.findByText(/We sent a test/);
		cleanup();
		return { ...g, browser };
	};
	const settled = async (check: () => Promise<void> | void) => {
		show();
		await waitFor(check);
	};

	it("stays on for the next session of the same person", async () => {
		const g = await turnedOn();
		const token = await g.signIn();
		expect((await g.status(token)).subscriptions).toMatchObject([
			{ current: false },
		]);
		setSessionToken(token);
		await settled(async () =>
			expect((await g.status(token)).subscriptions).toMatchObject([
				{ current: true },
			]),
		);
		expect(g.browser.notification.requestPermission).toHaveBeenCalledTimes(1);
	});

	it("follows a new endpoint of the browser", async () => {
		const g = await turnedOn();
		const [{ id }] = (await g.status()).subscriptions;
		const old = g.browser.state.subscription?.endpoint;
		// As the service worker does when the browser replaces a subscription.
		const { publicKey } = await g.status();
		g.browser.state.subscription = null;
		await g.browser.pushManager.subscribe({
			applicationServerKey: new Uint8Array(
				Buffer.from(publicKey as string, "base64url"),
			),
		});
		await settled(async () => {
			await g.api("POST", "/v1/push/test");
			expect(g.sent.at(-1)).toBe(g.browser.state.subscription?.endpoint);
		});
		expect(g.sent.at(-1)).not.toBe(old);
		expect((await g.status()).subscriptions).toMatchObject([{ id }]);
	});

	it("subscribes again when it lost its subscription", async () => {
		const g = await turnedOn();
		const [{ id }] = (await g.status()).subscriptions;
		g.browser.state.subscription = null;
		await settled(async () => {
			await g.api("POST", "/v1/push/test");
			expect(g.sent.at(-1)).toBe(g.browser.state.subscription?.endpoint);
		});
		expect((await g.status()).subscriptions).toMatchObject([{ id }]);
	});

	it("subscribes again when the gateway has a new key", async () => {
		const g = await turnedOn();
		const old = g.browser.state.subscription;
		if (!old) throw new Error("The browser is off.");
		const { endpoint } = old;
		// The browser holds a subscription for a key that is not the gateway's.
		old.options.applicationServerKey = new ArrayBuffer(65);
		await settled(async () => {
			const now = g.browser.state.subscription;
			expect(now?.endpoint).not.toBe(endpoint);
			await g.api("POST", "/v1/push/test");
			expect(g.sent.at(-1)).toBe(now?.endpoint);
		});
	});

	it("turns itself off when someone turned it off elsewhere", async () => {
		const g = await turnedOn();
		const [{ id }] = (await g.status()).subscriptions;
		await g.api("DELETE", `/v1/push/subscriptions/${id}`);
		await settled(() => expect(g.browser.state.subscription).toBeNull());
		expect((await g.status()).subscriptions).toEqual([]);
	});

	it("tells the gateway when the person took the permission back", async () => {
		const g = await turnedOn();
		g.browser.notification.permission = "denied";
		await settled(async () =>
			expect((await g.status()).subscriptions).toEqual([]),
		);
	});

	it("goes off when the person signs out", async () => {
		const g = await turnedOn();
		const other = await g.signIn();
		show();
		fireEvent.click(await screen.findByRole("button", { name: /Founder/ }));
		fireEvent.click(await screen.findByRole("button", { name: "Sign out" }));
		await screen.findByRole("button", { name: "Sign in" });
		expect(g.browser.state.subscription).toBeNull();
		expect((await g.status(other)).subscriptions).toEqual([]);
	});

	it("opens the route of a notification, and nothing else", async () => {
		const g = await turnedOn();
		show();
		await screen.findByRole("heading", { name: "Profile settings" });
		const post = (data: unknown) =>
			g.browser.worker.dispatchEvent(new MessageEvent("message", { data }));
		post({ type: "autonomous:navigate", url: "https://evil.example.com/" });
		post({ type: "other", url: "#/admin" });
		expect(window.location.hash).toBe("#/profile");
		post({ type: "autonomous:navigate", url: "#/w/none/board" });
		expect(await screen.findByRole("heading", { name: "Board" })).toBeTruthy();
	});
});

describe("the offer on the dashboard", () => {
	it("shows until the person dismisses it, and asks for nothing itself", async () => {
		const browser = installBrowser();
		await boot();
		show();
		const link = await screen.findByRole("link", { name: ON });
		expect(link.getAttribute("href")).toBe("#/profile");
		fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
		expect(screen.queryByRole("link", { name: ON })).toBeNull();
		cleanup();
		show();
		await screen.findByRole("heading", { name: "Needs you" });
		expect(screen.queryByRole("link", { name: ON })).toBeNull();
		expect(browser.notification.requestPermission).not.toHaveBeenCalled();
	});
});
