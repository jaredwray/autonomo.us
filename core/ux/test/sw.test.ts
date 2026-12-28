import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";

// The service worker is not bundled: the browser gets this file as it is.
const SOURCE = readFileSync(
	resolve(import.meta.dirname, "../public/sw.js"),
	"utf8",
);
const SCOPE = "https://gateway.example.com/";
type Tab = { url: string; visibilityState: string };

/** Runs the real worker in a service worker scope that records what it does. */
function start(tabs: Tab[] = []) {
	const listeners = new Map<string, (event: object) => void>();
	const shown: Array<{ title: string; options: Record<string, unknown> }> = [];
	const open = tabs.map((tab) => ({
		...tab,
		focus: vi.fn(async () => {}),
		postMessage: vi.fn(),
	}));
	const scope = {
		addEventListener: (type: string, listener: (event: object) => void) =>
			listeners.set(type, listener),
		skipWaiting: vi.fn(),
		clients: {
			claim: vi.fn(async () => {}),
			matchAll: vi.fn(async () => open),
			openWindow: vi.fn(async () => null),
		},
		registration: {
			scope: SCOPE,
			showNotification: async (
				title: string,
				options: Record<string, unknown>,
			) => {
				shown.push({ title, options });
			},
			pushManager: { subscribe: vi.fn(async () => ({})) },
		},
	};
	new Function("self", SOURCE)(scope);
	const send = async (type: string, event: object = {}) => {
		const work: unknown[] = [];
		listeners.get(type)?.({
			...event,
			waitUntil: (promise: unknown) => work.push(promise),
		});
		await Promise.all(work);
	};
	const push = (json: () => unknown) => send("push", { data: { json } });
	const click = async (url: unknown) => {
		const close = vi.fn();
		await send("notificationclick", { notification: { close, data: { url } } });
		expect(close).toHaveBeenCalled();
	};
	return { scope, listeners, shown, open, push, send, click };
}

describe("the service worker", () => {
	it("shows a push as the gateway wrote it", async () => {
		const worker = start();
		await worker.push(() => ({
			v: 1,
			title: "B-12 needs you",
			body: "Scout asks a question.",
			tag: "card:w:B-12",
			url: "#/w/w/board/B-12",
			renotify: false,
		}));
		expect(worker.shown).toEqual([
			{
				title: "B-12 needs you",
				options: {
					body: "Scout asks a question.",
					tag: "card:w:B-12",
					renotify: false,
					icon: "icon-192.png",
					data: { url: "#/w/w/board/B-12" },
				},
			},
		]);
	});

	it("shows something for a push that it cannot read, so the browser keeps the subscription", async () => {
		const worker = start();
		await worker.push(() => {
			throw new SyntaxError("Not JSON");
		});
		await worker.send("push", { data: null });
		await worker.push(() => null);
		expect(worker.shown).toHaveLength(3);
		for (const { title, options } of worker.shown) {
			expect(title).toBe("autonomo.us");
			expect(options).toMatchObject({
				body: "Something needs you.",
				data: { url: "#/" },
			});
			// `renotify` without a tag is an error in a browser.
			expect(options.tag).toBeTruthy();
		}
	});

	it("opens the route in the tab that the person sees", async () => {
		const worker = start([
			{ url: "https://other.example.com/", visibilityState: "visible" },
			{ url: `${SCOPE}#/profile`, visibilityState: "hidden" },
			{ url: `${SCOPE}#/w/w/board`, visibilityState: "visible" },
		]);
		await worker.click("#/w/w/board/B-12");
		const [other, hidden, visible] = worker.open;
		expect(visible.postMessage).toHaveBeenCalledWith({
			type: "autonomous:navigate",
			url: "#/w/w/board/B-12",
		});
		expect(visible.focus).toHaveBeenCalled();
		for (const tab of [other, hidden]) {
			expect(tab.focus).not.toHaveBeenCalled();
			expect(tab.postMessage).not.toHaveBeenCalled();
		}
		expect(worker.scope.clients.openWindow).not.toHaveBeenCalled();
	});

	it("opens a new tab when none is open, and never another site", async () => {
		const worker = start();
		await worker.click("#/w/w/synapse/proposals");
		await worker.click("https://evil.example.com/");
		await worker.click("//evil.example.com/#/");
		await worker.click(undefined);
		expect(
			worker.scope.clients.openWindow.mock.calls.map(([url]) => url),
		).toEqual([
			`${SCOPE}#/w/w/synapse/proposals`,
			`${SCOPE}#/`,
			`${SCOPE}#/`,
			`${SCOPE}#/`,
		]);
	});

	it("subscribes again when the browser replaces its subscription", async () => {
		const worker = start();
		const options = { userVisibleOnly: true, applicationServerKey: "key" };
		await worker.send("pushsubscriptionchange", {
			oldSubscription: { options },
		});
		expect(
			worker.scope.registration.pushManager.subscribe,
		).toHaveBeenCalledWith(options);
	});

	it("never comes between the dashboard and the network", () => {
		expect(start().listeners.has("fetch")).toBe(false);
	});
});
