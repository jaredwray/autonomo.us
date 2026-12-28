import type { BoardCard, PersonNotifications } from "@autonomo.us/common";
import { createServer } from "@autonomo.us/server";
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
import { clearCredential } from "../src/api.js";
import { setUpOwner, stopServer } from "./session.js";

vi.setConfig({ testTimeout: 30_000 });
configure({ asyncUtilTimeout: 5000 });

const closers: Array<() => Promise<unknown>> = [];
afterEach(async () => {
	cleanup();
	clearCredential();
	for (const close of closers.splice(0)) await close();
	vi.unstubAllEnvs();
	window.history.replaceState(null, "", "/");
	window.localStorage.clear();
	window.sessionStorage.clear();
});

/** A gateway whose agent asks the owner a question on each of its cards. */
async function boot(questions: number) {
	const server = createServer({
		config: { providers: [], corsOrigins: ["*"] },
		logger: false,
	});
	const url = await server.listen({ host: "127.0.0.1", port: 0 });
	closers.push(() => stopServer(server));
	vi.stubEnv("VITE_API_URL", url);
	const owner = await setUpOwner(url);
	const api = async <T,>(path: string, body?: object, token = owner) => {
		const response = await fetch(`${url}${path}`, {
			method: body ? "POST" : "GET",
			headers: {
				authorization: `Bearer ${token}`,
				...(body ? { "content-type": "application/json" } : {}),
			},
			body: body && JSON.stringify(body),
		});
		if (!response.ok) throw new Error(await response.text());
		return (await response.json()) as T;
	};
	const { workspaces } = await api<{ workspaces: [{ id: string }] }>(
		"/v1/workspaces",
	);
	const [{ id }] = workspaces;
	const { secret } = await api<{ secret: string }>(`/v1/${id}/agent-tokens`, {
		name: "Scout",
		description: "",
		ttlDays: 7,
		permissions: [
			"mcp:read",
			"mcp:call",
			"board:act",
			"board:read",
			"board:talk",
		],
	});
	const tool = async (name: string, args: object) => {
		const answer = await fetch(`${url}/mcp`, {
			method: "POST",
			headers: {
				authorization: `Bearer ${secret}`,
				"content-type": "application/json",
			},
			body: JSON.stringify({
				jsonrpc: "2.0",
				id: 1,
				method: "tools/call",
				params: { name, arguments: args },
			}),
		});
		if (!answer.ok) throw new Error(await answer.text());
	};
	for (let n = 1; n <= questions; n++) {
		await api<BoardCard>(`/v1/${id}/board/cards`, { title: `Card ${n}` });
		await tool("board_claim", { card: `B-${n}` });
		const { revision } = await api<BoardCard>(`/v1/${id}/board/cards/B-${n}`);
		await tool("board_move", {
			card: `B-${n}`,
			column: "needs_you",
			question: "May I?",
			expectedRevision: revision,
		});
	}
	const list = () => api<PersonNotifications>("/v1/notifications");
	await waitFor(async () => expect((await list()).unread).toBe(questions));
	return { base: `#/w/${id}`, list, tool, api };
}
const show = async () => {
	render(
		<StrictMode>
			<App />
		</StrictMode>,
	);
	return screen.findByRole("button", { name: "Notifications" });
};
const openList = (bell: HTMLElement) => {
	fireEvent.click(bell);
	return within(screen.getByRole("region", { name: "Recent notifications" }));
};

describe("the bell", () => {
	it("counts what is new, and opens it", async () => {
		const g = await boot(3);
		const bell = await show();
		expect(await within(bell).findByText("3")).toBeTruthy();
		const list = openList(bell);
		const links = list.getAllByRole("link");
		expect(links.map((link) => link.getAttribute("href"))).toEqual(
			[3, 2, 1].map((n) => `${g.base}/board/B-${n}`),
		);
		expect(links[0]?.textContent).toContain("B-3 needs you");

		fireEvent.click(links[0] as HTMLElement);
		expect(screen.queryByRole("region", { name: /Recent/ })).toBeNull();
		expect(await within(bell).findByText("2")).toBeTruthy();

		// The card is a dialog over the sidebar.
		fireEvent.click(await screen.findByRole("button", { name: "Close card" }));
		const again = openList(
			await screen.findByRole("button", { name: "Notifications" }),
		);
		fireEvent.click(again.getByRole("button", { name: "Mark all as read" }));
		await waitFor(() => expect(within(bell).queryByText("unread")).toBeNull());
		expect((await g.list()).unread).toBe(0);
		// What was read stays in the list.
		expect(again.getAllByRole("link")).toHaveLength(3);
		fireEvent.keyDown(document, { key: "Escape" });
		expect(screen.queryByRole("region", { name: /Recent/ })).toBeNull();
	});

	it("marks as read what the page on screen is about", async () => {
		const g = await boot(2);
		const { user } = await g.api<{ user: { id: string } }>("/v1/auth/session");
		await g.tool("board_thread_open", {
			subject: "Release plan",
			text: "Ready?",
			mention: [`user:${user.id}`],
		});
		await waitFor(async () => expect((await g.list()).unread).toBe(3));
		// The board is the address of that thread, and does not show it.
		window.location.hash = `${g.base}/board`;
		const bell = await show();
		expect(await within(bell).findByText("3")).toBeTruthy();
		// As a click on a browser notification does.
		window.location.hash = `${g.base}/board/B-1`;
		await waitFor(async () =>
			expect((await g.list()).notifications.map(({ read }) => read)).toEqual([
				false,
				false,
				true,
			]),
		);
	});
});
