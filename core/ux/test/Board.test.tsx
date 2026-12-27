import { File as NodeFile } from "node:buffer";
import type { BoardCard } from "@autonomo.us/common";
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
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "../src/App.js";
import { clearCredential } from "../src/api.js";
import { cardStatus } from "../src/BoardCards.js";
import { setBoardRefreshMs } from "../src/BoardView.js";
import {
	decisionsWaiting,
	needsAttention,
	shownColumn,
} from "../src/board-columns.js";
import {
	boardCardHash,
	boardHash,
	boardRoute,
	boardRouteCard,
} from "../src/board-route.js";
import { changeControl, dropdownOptions } from "./controls.js";
import { defaultWorkspaceId, setUpOwner, stopServer } from "./session.js";

// The Board view runs against a real gateway (no fetch mocks): each test
// boots @autonomo.us/server on an ephemeral port, signs the dashboard in as
// the owner, and plays an agent over MCP the way a real one would.

vi.setConfig({ testTimeout: 30_000 });
// The suite runs its files side by side, each with a real server, so a wait
// that takes milliseconds alone can take more than the default second.
configure({ asyncUtilTimeout: 5000 });

const closers: Array<() => Promise<unknown>> = [];
beforeEach(() => setBoardRefreshMs(100));
afterEach(async () => {
	cleanup();
	clearCredential();
	for (const close of closers.splice(0)) await close();
	setBoardRefreshMs(null);
	vi.unstubAllEnvs();
	window.history.replaceState(null, "", "/");
	window.localStorage.clear();
});

const WORKER = ["mcp:read", "mcp:call", "board:act"];

async function boot() {
	const server = createServer({
		config: { providers: [], corsOrigins: ["*"] },
		logger: false,
	});
	const url = await server.listen({ host: "127.0.0.1", port: 0 });
	closers.push(() => stopServer(server));
	vi.stubEnv("VITE_API_URL", url);
	const owner = await setUpOwner(url);
	const workspaceId = await defaultWorkspaceId(url, owner);
	const api = async <T,>(
		method: string,
		path: string,
		body?: unknown,
		token = owner,
	): Promise<T> => {
		const response = await fetch(`${url}${path}`, {
			method,
			headers: {
				authorization: `Bearer ${token}`,
				...(body === undefined ? {} : { "content-type": "application/json" }),
			},
			body: body === undefined ? undefined : JSON.stringify(body),
		});
		const text = await response.text();
		if (!response.ok) throw new Error(`${method} ${path}: ${text}`);
		return (text ? JSON.parse(text) : undefined) as T;
	};
	const base = `/v1/${workspaceId}`;
	const agent = async (name: string, permissions = WORKER) => {
		const made = await api<{ token: { id: string }; secret: string }>(
			"POST",
			`${base}/agent-tokens`,
			{ name, description: "", ttlDays: 7, permissions },
		);
		return { id: made.token.id, secret: made.secret };
	};
	const card = (title: string, extra: object = {}) =>
		api<BoardCard>("POST", `${base}/board/cards`, { title, ...extra });
	const read = (id: string) =>
		api<BoardCard>("GET", `${base}/board/cards/${id}`);
	/** One board tool, called the way an agent calls it. */
	const tool = async (secret: string, name: string, args: object) => {
		const reply = await api<{
			result?: { isError?: boolean; structuredContent: BoardCard };
		}>(
			"POST",
			"/mcp",
			{
				jsonrpc: "2.0",
				id: 1,
				method: "tools/call",
				params: { name, arguments: args },
			},
			secret,
		);
		if (!reply.result || reply.result.isError)
			throw new Error(`${name}: ${JSON.stringify(reply)}`);
		return reply.result.structuredContent;
	};
	const show = (cardId: string | null = null) => {
		window.location.hash = boardHash(workspaceId, cardId);
		return render(<App />);
	};
	/** Any MCP tool, as an agent calls it; returns its structured result. */
	const call = async <T,>(secret: string, name: string, args: object) => {
		const reply = await api<{
			result?: {
				isError?: boolean;
				structuredContent: T;
				content: { text: string }[];
			};
		}>(
			"POST",
			"/mcp",
			{
				jsonrpc: "2.0",
				id: 1,
				method: "tools/call",
				params: { name, arguments: args },
			},
			secret,
		);
		if (!reply.result || reply.result.isError)
			throw new Error(`${name}: ${JSON.stringify(reply)}`);
		return reply.result.structuredContent;
	};
	return { workspaceId, base, api, agent, card, read, tool, call, show };
}

// An open card is a modal dialog, which hides the board from assistive tech:
// the board behind it is still checked, as it changes with the card.
const column = (name: string) =>
	screen.findByRole("region", { name, hidden: true });
const tile = async (name: string, title: string) =>
	(
		await within(await column(name)).findByRole("link", {
			name: title,
			hidden: true,
		})
	).closest("article") as HTMLElement;
/** Opens one of the open card's tabs, and gives back what it shows. */
const cardTab = async (panel: HTMLElement, name: string) => {
	const tab = await within(panel).findByRole("tab", { name });
	fireEvent.click(tab);
	await waitFor(() => expect(tab.getAttribute("aria-selected")).toBe("true"));
	return within(panel).getByRole("tabpanel", { name });
};
/** A count on a card's face. The board shows it when it next reads. */
const faceCount = async (name: string, title: string, text: string) =>
	within(await tile(name, title)).findByText(text);

describe("the board in the dashboard", () => {
	it("lists cards by column and gives a new one to an agent that can work it", async () => {
		const { agent, card, read, show } = await boot();
		const scout = await agent("Scout");
		await agent("Idle", ["mcp:read", "mcp:call"]);
		await card("Export CSV", { brief: "From the analytics table." });
		show();

		const first = await tile("To do", "Export CSV");
		expect(first.textContent).toContain("B-1");
		expect(first.textContent).toContain("From the analytics table.");
		expect(first.textContent).toContain("Unassigned");
		for (const name of ["Working", "In review", "Done"])
			expect(within(await column(name)).queryByRole("article")).toBeNull();
		// Waiting on a person is a toggle, not a column.
		expect(screen.queryByRole("region", { name: "Needs you" })).toBeNull();
		// The count says what it counts to a screen reader.
		expect(
			(await column("To do")).querySelector(".board-count")?.textContent,
		).toBe("1 card");

		fireEvent.click(screen.getByRole("button", { name: "New card" }));
		const form = await screen.findByRole("region", { name: "New card" });
		const title = within(form).getByLabelText("Title");
		// Focus moves in an effect, which can run after the form is found.
		await waitFor(() => expect(document.activeElement).toBe(title));
		fireEvent.change(title, { target: { value: "Fix the invite 500" } });
		fireEvent.change(within(form).getByLabelText("Brief"), {
			target: { value: "It should return 404." },
		});
		const assignee = within(form).getByLabelText("Assignee");
		// An agent without the grants is listed, and cannot be chosen.
		const options = dropdownOptions(assignee);
		expect(options.map((option) => option.textContent)).toEqual([
			"Nobody",
			"Founder",
			"Idle (agent, needs the Board: Work cards grant)",
			"Scout (agent)",
		]);
		expect(options[2].getAttribute("aria-disabled")).toBe("true");
		changeControl(assignee, { target: { value: `agent:${scout.id}` } });
		fireEvent.click(within(form).getByRole("button", { name: "Create card" }));

		const made = await tile("To do", "Fix the invite 500");
		expect(made.textContent).toContain("Scout");
		expect(made.textContent).toContain("agent");
		expect(made.textContent).toContain("Assigned, not claimed yet");
		expect(screen.queryByRole("region", { name: "New card" })).toBeNull();
		expect(await read("B-2")).toMatchObject({
			brief: "It should return 404.",
			assignee: { kind: "agent", id: scout.id },
		});

		// The filter shows one assignee's cards, or the ones nobody has.
		changeControl(screen.getByLabelText("Show cards of"), {
			target: { value: "" },
		});
		await waitFor(() =>
			expect(
				screen.queryByRole("link", { name: "Fix the invite 500" }),
			).toBeNull(),
		);
		expect(screen.getByRole("link", { name: "Export CSV" })).toBeTruthy();
	});

	it("shows what an agent does, and sends a person's answer back to it", async () => {
		const { agent, card, read, tool, show } = await boot();
		const scout = await agent("Scout");
		const made = await card("Rename the collections", {
			brief: "Use the gateway_ prefix.",
			assignee: { kind: "agent", id: scout.id },
		});
		show();
		await tile("To do", "Rename the collections");

		// The agent takes the card and asks: the board follows without a reload.
		const claimed = await tool(scout.secret, "board_claim", { card: made.id });
		expect(
			(await tile("Working", "Rename the collections")).textContent,
		).toContain("Claimed just now");
		await tool(scout.secret, "board_move", {
			card: made.id,
			expectedRevision: claimed.revision,
			column: "needs_you",
			question: "Migrate in place?",
		});
		// A card that waits on a person stays in Working, marked by its question.
		const waiting = await within(await column("Working")).findByText(
			"Migrate in place?",
		);
		const tileWaiting = waiting.closest("article") as HTMLElement;
		expect(tileWaiting.textContent).toContain("Question");
		expect(tileWaiting.textContent).toContain("Asked just now");

		fireEvent.click(
			within(tileWaiting).getByRole("link", {
				name: "Rename the collections",
			}),
		);
		const panel = await screen.findByRole("dialog", {
			name: "Card B-1",
		});
		const heading = await within(panel).findByRole("heading", {
			name: "Rename the collections",
		});
		await waitFor(() => expect(document.activeElement).toBe(heading));
		expect(within(panel).getByText("Use the gateway_ prefix.")).toBeTruthy();
		expect(within(panel).getByText("Needs attention")).toBeTruthy();
		// Scout has no webhook and may not talk, which its card says.
		const hint = await within(panel).findByText(/^Nothing wakes Scout/);
		expect(hint.textContent).toContain("Scout lacks Board: Talk in threads");
		// The Column field offers the board's columns, with the card in Working.
		expect(
			dropdownOptions(within(panel).getByLabelText("Column")).map(
				(option) => option.textContent,
			),
		).toEqual(["To do", "Working", "In review", "Done"]);
		expect(
			within(panel).getByText(/Held by Scout .* The hold is paused/),
		).toBeTruthy();
		const question = within(panel).getByRole("form", { name: "Scout asks" });
		fireEvent.change(within(question).getByLabelText("Your answer"), {
			target: { value: "Yes, in place." },
		});
		fireEvent.click(
			within(question).getByRole("button", { name: "Answer and send back" }),
		);

		await tile("Working", "Rename the collections");
		await waitFor(() =>
			expect(
				within(panel).queryByRole("form", { name: "Scout asks" }),
			).toBeNull(),
		);
		const activity = within(panel).getByRole("list", { name: "Activity" });
		expect(within(activity).getAllByRole("listitem")[0].textContent).toContain(
			"Founder answeredYes, in place.",
		);
		expect(await read(made.id)).toMatchObject({
			column: "working",
			question: null,
		});
	});

	it("narrows the board to the cards that need attention", async () => {
		const { agent, card, tool, show } = await boot();
		const scout = await agent("Scout");
		await card("Export CSV");
		const asked = await card("Rename the collections", {
			assignee: { kind: "agent", id: scout.id },
		});
		const claimed = await tool(scout.secret, "board_claim", {
			card: asked.id,
		});
		await tool(scout.secret, "board_move", {
			card: asked.id,
			expectedRevision: claimed.revision,
			column: "needs_you",
			question: "Migrate in place?",
		});
		show();
		await tile("To do", "Export CSV");
		await tile("Working", "Rename the collections");

		const toggle = screen.getByRole("button", { name: /Needs attention/ });
		expect(toggle.getAttribute("aria-pressed")).toBe("false");
		expect(toggle.querySelector(".board-count")?.textContent).toBe("1 card");
		fireEvent.click(toggle);
		expect(toggle.getAttribute("aria-pressed")).toBe("true");
		await waitFor(() =>
			expect(screen.queryByRole("link", { name: "Export CSV" })).toBeNull(),
		);
		await tile("Working", "Rename the collections");

		// Once it is answered, nothing needs attention.
		fireEvent.click(
			screen.getByRole("link", { name: "Rename the collections" }),
		);
		const panel = await screen.findByRole("dialog", {
			name: "Card B-2",
		});
		const question = await within(panel).findByRole("form", {
			name: "Scout asks",
		});
		fireEvent.change(within(question).getByLabelText("Your answer"), {
			target: { value: "Yes." },
		});
		fireEvent.click(
			within(question).getByRole("button", { name: "Answer and send back" }),
		);
		await screen.findByText(/Nothing needs attention/);
		expect(toggle.querySelector(".board-count")?.textContent).toBe("0 cards");

		fireEvent.click(toggle);
		await tile("To do", "Export CSV");
		await tile("Working", "Rename the collections");
	});

	it("tags cards, and narrows the board to one tag", async () => {
		const { card, read, show } = await boot();
		await card("Export CSV", { tags: ["analytics"] });
		await card("Fix the invite 500", { tags: ["bug", "auth"] });
		await card("Rename the collections");
		show();
		const bug = await tile("To do", "Fix the invite 500");
		expect(
			within(bug)
				.getAllByRole("button", { hidden: true })
				.map((button) => button.textContent),
		).toEqual(["bug", "auth"]);

		// The filter lists the tags the board's cards have.
		const filter = screen.getByLabelText("Show cards tagged");
		expect(dropdownOptions(filter).map((option) => option.textContent)).toEqual(
			["All tags", "analytics", "auth", "bug"],
		);
		changeControl(filter, { target: { value: "bug" } });
		await waitFor(() =>
			expect(screen.queryByRole("link", { name: "Export CSV" })).toBeNull(),
		);
		expect(
			screen.queryByRole("link", { name: "Rename the collections" }),
		).toBeNull();
		await tile("To do", "Fix the invite 500");

		// A tag on a card filters to it, and a second click shows every card.
		const picked = within(await tile("To do", "Fix the invite 500")).getByRole(
			"button",
			{ name: "bug", hidden: true },
		);
		expect(picked.getAttribute("aria-pressed")).toBe("true");
		fireEvent.click(picked);
		await tile("To do", "Export CSV");
		fireEvent.click(
			within(await tile("To do", "Export CSV")).getByRole("button", {
				name: "analytics",
				hidden: true,
			}),
		);
		await waitFor(() =>
			expect(
				screen.queryByRole("link", { name: "Fix the invite 500" }),
			).toBeNull(),
		);
		fireEvent.click(
			within(await tile("To do", "Export CSV")).getByRole("button", {
				name: "analytics",
				hidden: true,
			}),
		);
		await tile("To do", "Rename the collections");

		// A new card takes its tags as they are typed, one Enter at a time.
		fireEvent.click(screen.getByRole("button", { name: "New card" }));
		const form = await screen.findByRole("region", { name: "New card" });
		fireEvent.change(within(form).getByLabelText("Title"), {
			target: { value: "Design the invite page" },
		});
		const tags = within(form).getByLabelText("Tags");
		fireEvent.change(tags, { target: { value: "Needs Design" } });
		fireEvent.keyDown(tags, { key: "Enter" });
		fireEvent.change(tags, { target: { value: "auth" } });
		fireEvent.keyDown(tags, { key: "Enter" });
		fireEvent.change(tags, { target: { value: "-nope" } });
		fireEvent.keyDown(tags, { key: "Enter" });
		expect(within(form).getByRole("alert").textContent).toContain(
			"A tag starts with a letter or digit",
		);
		fireEvent.change(tags, { target: { value: "" } });
		fireEvent.click(
			within(form).getByRole("button", { name: "Remove tag auth" }),
		);
		fireEvent.click(within(form).getByRole("button", { name: "Create card" }));
		await tile("To do", "Design the invite page");
		expect((await read("B-4")).tags).toEqual(["needs-design"]);

		// An open card's tags are saved as they change.
		fireEvent.click(screen.getByRole("link", { name: "Fix the invite 500" }));
		const panel = await screen.findByRole("dialog", { name: "Card B-2" });
		const field = await within(panel).findByLabelText("Tags");
		fireEvent.change(field, { target: { value: "P1" } });
		fireEvent.keyDown(field, { key: "Enter" });
		await waitFor(async () =>
			expect((await read("B-2")).tags).toEqual(["bug", "auth", "p1"]),
		);
		// Each change waits for the one before it to be saved.
		const remove = await within(panel).findByRole("button", {
			name: "Remove tag bug",
		});
		await waitFor(() =>
			expect((remove as HTMLButtonElement).disabled).toBe(false),
		);
		fireEvent.click(remove);
		await waitFor(async () =>
			expect((await read("B-2")).tags).toEqual(["auth", "p1"]),
		);
		const activity = within(panel).getByRole("list", { name: "Activity" });
		await waitFor(() =>
			expect(
				within(activity).getAllByRole("listitem")[0].textContent,
			).toContain("edited the tags"),
		);
	});

	it("sends a waiting card back to work without an answer", async () => {
		const { agent, card, read, tool, show } = await boot();
		const scout = await agent("Scout");
		const asked = await card("Rename the collections", {
			assignee: { kind: "agent", id: scout.id },
		});
		const claimed = await tool(scout.secret, "board_claim", {
			card: asked.id,
		});
		await tool(scout.secret, "board_move", {
			card: asked.id,
			expectedRevision: claimed.revision,
			column: "needs_you",
			question: "Migrate in place?",
		});
		show(asked.id);
		const panel = await screen.findByRole("dialog", {
			name: "Card B-1",
		});
		const question = await within(panel).findByRole("form", {
			name: "Scout asks",
		});
		fireEvent.click(
			within(question).getByRole("button", {
				name: "Send back without answering",
			}),
		);
		await waitFor(() =>
			expect(within(panel).queryByText("Needs attention")).toBeNull(),
		);
		expect(within(panel).getByText("sent the card back to work")).toBeTruthy();
		expect(await read(asked.id)).toMatchObject({
			column: "working",
			question: null,
		});
	});

	it("moves a card by dropping it and from its panel, and edits, notes, and deletes it", async () => {
		const { card, read, show, workspaceId } = await boot();
		await card("Draft the plan");
		show();

		const dragged = await tile("To do", "Draft the plan");
		const review = await column("In review");
		fireEvent.dragStart(dragged);
		fireEvent.dragOver(review);
		expect(review.classList.contains("over")).toBe(true);
		fireEvent.drop(review);
		await tile("In review", "Draft the plan");
		expect((await read("B-1")).column).toBe("in_review");

		fireEvent.click(screen.getByRole("link", { name: "Draft the plan" }));
		const panel = await screen.findByRole("dialog", {
			name: "Card B-1",
		});
		// The same move without a pointer: the panel's Column field.
		changeControl(await within(panel).findByLabelText("Column"), {
			target: { value: "done" },
		});
		expect((await tile("Done", "Draft the plan")).textContent).toContain(
			"Done just now",
		);

		fireEvent.click(within(panel).getByRole("button", { name: "Edit" }));
		fireEvent.change(within(panel).getByLabelText("Title"), {
			target: { value: "Write the plan" },
		});
		fireEvent.change(within(panel).getByLabelText("Brief"), {
			target: { value: "Two pages." },
		});
		fireEvent.click(within(panel).getByRole("button", { name: "Save" }));
		await tile("Done", "Write the plan");
		expect(await within(panel).findByText("Two pages.")).toBeTruthy();

		fireEvent.change(within(panel).getByLabelText("Add a note"), {
			target: { value: "Shared with the team." },
		});
		fireEvent.click(within(panel).getByRole("button", { name: "Add note" }));
		expect(
			await within(panel).findByText("Shared with the team."),
		).toBeTruthy();
		await waitFor(() =>
			expect(
				(within(panel).getByLabelText("Add a note") as HTMLTextAreaElement)
					.value,
			).toBe(""),
		);

		fireEvent.click(within(panel).getByRole("button", { name: "Delete card" }));
		expect(within(panel).getByText(/This can't be undone/)).toBeTruthy();
		fireEvent.click(
			within(panel).getByRole("button", { name: "Confirm delete" }),
		);
		// The open card hides the board, so its going is what shows the delete.
		await waitFor(() =>
			expect(screen.queryByRole("dialog", { name: "Card B-1" })).toBeNull(),
		);
		expect(screen.queryByRole("link", { name: "Write the plan" })).toBeNull();
		expect(window.location.hash).toBe(boardHash(workspaceId));
		expect(await screen.findByText(/No cards yet\. Create one/)).toBeTruthy();
	});

	it("does not replace what someone else wrote while a draft was open", async () => {
		const { card, read, show, workspaceId } = await boot();
		const made = await card("Plan", { brief: "First draft." });
		show(made.id);
		const panel = await screen.findByRole("dialog", {
			name: "Card B-1",
		});
		fireEvent.click(await within(panel).findByRole("button", { name: "Edit" }));
		fireEvent.change(within(panel).getByLabelText("Brief"), {
			target: { value: "My rewrite." },
		});
		// Someone else saves the brief meanwhile, and the open panel reads it.
		await fetch(
			`${import.meta.env.VITE_API_URL}/v1/${workspaceId}/board/cards/${made.id}`,
			{
				method: "PATCH",
				headers: {
					authorization: `Bearer ${window.localStorage.getItem("autonomous.session")}`,
					"content-type": "application/json",
				},
				body: JSON.stringify({ expectedRevision: 1, brief: "Their rewrite." }),
			},
		);
		expect(
			await within(panel).findByText("edited the brief", { exact: false }),
		).toBeTruthy();

		fireEvent.click(within(panel).getByRole("button", { name: "Save" }));
		expect((await within(panel).findByRole("alert")).textContent).toContain(
			"Someone changed this card's title or brief while you were editing.",
		);
		// Nothing was sent: theirs stands, and the draft is still here.
		expect((await read(made.id)).brief).toBe("Their rewrite.");
		expect(
			(within(panel).getByLabelText("Brief") as HTMLTextAreaElement).value,
		).toBe("My rewrite.");
		// Saving again is the decision to replace it.
		fireEvent.click(within(panel).getByRole("button", { name: "Save" }));
		// The draft's field holds the same words, so the form closing is what
		// tells that the save came back.
		await waitFor(() =>
			expect(within(panel).queryByRole("button", { name: "Save" })).toBeNull(),
		);
		expect(within(panel).getByText("My rewrite.")).toBeTruthy();
		expect((await read(made.id)).brief).toBe("My rewrite.");
	});

	it("says so when a change is refused, and shows the card as it is", async () => {
		const { agent, card, tool, show } = await boot();
		const scout = await agent("Scout");
		const made = await card("Taken", {
			assignee: { kind: "agent", id: scout.id },
		});
		setBoardRefreshMs(60_000);
		show(made.id);
		const panel = await screen.findByRole("dialog", {
			name: "Card B-1",
		});
		await within(panel).findByRole("heading", { name: "Taken" });
		// The agent takes the card after this page read it.
		await tool(scout.secret, "board_claim", { card: made.id });
		changeControl(within(panel).getByLabelText("Column"), {
			target: { value: "done" },
		});
		expect((await within(panel).findByRole("alert")).textContent).toBe(
			"This card changed. Read it again and retry.",
		);
		expect(await within(panel).findByText(/Held by Scout since/)).toBeTruthy();
	});
});

/** Sees the whole board, works cards, and talks in threads. */
const TALKER = [...WORKER, "board:read", "board:talk"];

describe("threads and loop cards on the board", () => {
	it("shows an agent's thread with its unread count, and a reply that notifies another agent", async () => {
		const { api, agent, card, call, show, workspaceId } = await boot();
		const me = await api<{ user: { id: string } }>("GET", "/v1/auth/session");
		const scout = await agent("Scout", TALKER);
		// Listed, and cannot be notified: it lacks the grant to talk.
		await agent("Quiet");
		const helper = await agent("Helper", TALKER);
		await card("Fix the invite bug");
		const opened = await call<{ id: string }>(
			scout.secret,
			"board_thread_open",
			{
				card: "B-1",
				subject: "Which invite flow?",
				text: "Is this the email flow or the link flow?",
				// Mentioning the person makes it theirs: it counts as unread for them.
				mention: [`user:${me.user.id}`],
			},
		);
		expect(opened.id).toBe("T-1");
		show();
		const bug = await tile("To do", "Fix the invite bug");
		expect(within(bug).getByText("1 thread")).toBeTruthy();
		// The board has no tabs of its own: threads are on their cards.
		expect(screen.queryByRole("tablist", { name: "Board views" })).toBeNull();
		fireEvent.click(
			within(bug).getByRole("link", { name: "Fix the invite bug" }),
		);
		const dialog = await screen.findByRole("dialog", { name: "Card B-1" });
		const threadsTab = await within(dialog).findByRole("tab", {
			name: "Threads",
		});
		await waitFor(() =>
			expect(threadsTab.textContent).toBe("Threads1 unread message"),
		);
		const threads = await cardTab(dialog, "Threads");
		fireEvent.click(
			await within(threads).findByRole("link", { name: "Which invite flow?" }),
		);
		const panel = await within(dialog).findByRole("region", {
			name: "Thread T-1",
		});
		await within(panel).findByText("Is this the email flow or the link flow?");
		fireEvent.change(within(panel).getByLabelText("Message"), {
			target: { value: "The link flow. Helper knows it." },
		});
		fireEvent.click(within(panel).getByText(/^Notify/));
		const quietOption = within(panel).getByLabelText(/^Quiet \(agent, needs/);
		expect((quietOption as HTMLInputElement).disabled).toBe(true);
		fireEvent.click(within(panel).getByLabelText("Helper (agent)"));
		fireEvent.click(within(panel).getByRole("button", { name: "Send" }));
		const messages = within(panel).getByRole("list", { name: "Messages" });
		await within(messages).findByText("The link flow. Helper knows it.");
		expect(within(messages).getByText("Notified Helper")).toBeTruthy();
		const inbox = await call<{ threads: { id: string; mentioned: boolean }[] }>(
			helper.secret,
			"board_inbox",
			{},
		);
		expect(inbox.threads).toEqual([
			expect.objectContaining({ id: "T-1", mentioned: true }),
		]);
		fireEvent.click(within(panel).getByRole("button", { name: "Resolve" }));
		await within(panel).findByRole("button", { name: "Reopen" });
		expect(window.location.hash).toBe(
			boardCardHash(workspaceId, "B-1", "threads", "T-1"),
		);
	});

	it("sends files dropped on a thread, which the agent then reads", async () => {
		const { agent, card, call, show } = await boot();
		const scout = await agent("Scout", TALKER);
		await card("Read the research");
		await call(scout.secret, "board_thread_open", {
			card: "B-1",
			subject: "Where is the research?",
			text: "Can you share it?",
		});
		show("B-1");
		const dialog = await screen.findByRole("dialog", { name: "Card B-1" });
		const threads = await cardTab(dialog, "Threads");
		fireEvent.click(
			await within(threads).findByRole("link", {
				name: "Where is the research?",
			}),
		);
		const panel = await within(dialog).findByRole("region", {
			name: "Thread T-1",
		});
		const messages = await within(panel).findByRole("list", {
			name: "Messages",
		});
		// The browser handles a drag of text.
		expect(
			fireEvent.dragOver(messages, { dataTransfer: { types: ["text/plain"] } }),
		).toBe(true);
		// Node sends these, and it does not know the File of jsdom.
		const files = [
			new NodeFile(["# Findings"], "findings.md", { type: "text/markdown" }),
			new NodeFile(["Left out"], "wrong.txt", { type: "text/plain" }),
			new NodeFile([""], "empty.txt"),
		];
		const dataTransfer = { types: ["Files"], files, items: [] };
		expect(fireEvent.dragOver(messages, { dataTransfer })).toBe(false);
		await within(panel).findByText("Drop files to add them to your message");
		fireEvent.drop(messages, { dataTransfer });
		const adding = within(panel).getByRole("list", { name: "Files to add" });
		// Enter during an upload waits, as Send does: it does not ask for text.
		expect(within(adding).getAllByText("Uploading…")).toHaveLength(2);
		const box = within(panel).getByLabelText("Message");
		const refused = vi.fn();
		box.addEventListener("invalid", refused);
		expect(fireEvent.keyDown(box, { key: "Enter" })).toBe(false);
		expect(refused).not.toHaveBeenCalled();
		await within(adding).findByText("This file is empty.");
		await waitFor(() =>
			expect(within(adding).queryByText("Uploading…")).toBeNull(),
		);
		fireEvent.click(
			within(adding).getByRole("button", { name: "Remove wrong.txt" }),
		);
		// Send the file with no text.
		fireEvent.click(within(panel).getByRole("button", { name: "Send" }));
		// A send clears the files, so a paste during it adds none.
		fireEvent.paste(box, {
			clipboardData: { files: [new NodeFile(["Late"], "late.txt")] },
		});
		expect(within(panel).queryByText("late.txt")).toBeNull();
		await within(messages).findByRole("button", {
			name: "Download findings.md",
		});
		await waitFor(() =>
			expect(within(panel).queryByText("empty.txt")).toBeNull(),
		);

		const thread = await call<{
			messages: { files?: { id: string; name: string }[] }[];
		}>(scout.secret, "board_thread_read", { thread: "T-1", after: 1 });
		const sent = thread.messages[0].files ?? [];
		expect(sent.map((file) => file.name)).toEqual(["findings.md"]);
		const read = await call<{ text: string }>(scout.secret, "board_file_read", {
			file: sent[0].id,
		});
		expect(read.text).toBe("# Findings");
	});

	it("adds files dropped on a card to it, and removes one", async () => {
		const { agent, card, call, show } = await boot();
		const scout = await agent("Scout");
		await card("Read the research", {
			assignee: { kind: "agent", id: scout.id },
		});
		show("B-1");
		const dialog = await screen.findByRole("dialog", { name: "Card B-1" });
		const threads = await cardTab(dialog, "Threads");
		// After a drop on a different tab, the card shows the tab with the files.
		fireEvent.drop(threads, {
			dataTransfer: {
				types: ["Files"],
				files: [
					new NodeFile(["one"], "one.md"),
					new NodeFile(["two"], "two.md"),
				],
				items: [],
			},
		});
		const list = await within(dialog).findByRole("list", {
			name: "Files on B-1",
		});
		await within(list).findByRole("button", { name: "Download one.md" });
		await within(list).findByRole("button", { name: "Download two.md" });
		fireEvent.click(
			within(list).getByRole("button", { name: "Remove one.md" }),
		);
		await waitFor(() => expect(within(list).queryByText("one.md")).toBeNull());
		const read = await call<{ files: { name: string }[] }>(
			scout.secret,
			"board_read",
			{ card: "B-1" },
		);
		expect(read.files.map((file) => file.name)).toEqual(["two.md"]);
	});

	it("says when agents wait for a person, and lets a person continue", async () => {
		const { agent, card, call, workspaceId } = await boot();
		const a = await agent("Ada", TALKER);
		const b = await agent("Bea", TALKER);
		await card("Name the screens");
		await call(a.secret, "board_thread_open", {
			card: "B-1",
			subject: "Naming",
			text: "Let us agree on names.",
		});
		// Twenty agent messages in a row, ten from each.
		for (let i = 0; i < 19; i++)
			await call(i % 2 ? a.secret : b.secret, "board_thread_post", {
				thread: "T-1",
				text: `Turn ${i + 2}`,
			});
		window.location.hash = boardCardHash(workspaceId, "B-1", "threads", "T-1");
		render(<App />);
		const panel = await screen.findByRole("region", { name: "Thread T-1" });
		await within(panel).findByText(/Agents are waiting for a person/);
		fireEvent.click(within(panel).getByRole("button", { name: "Continue" }));
		await waitFor(() =>
			expect(within(panel).queryByText(/Agents are waiting/)).toBeNull(),
		);
	});

	it("shows the cards at an address of the board's former tabs, and a thread about no card there too", async () => {
		const { agent, card, call, workspaceId } = await boot();
		const scout = await agent("Scout", TALKER);
		await card("Fix the invite bug");
		await call(scout.secret, "board_thread_open", {
			subject: "About the board",
			text: "Not about any card.",
		});
		for (const former of ["threads", "threads/T-1", "loops", "decisions"]) {
			window.location.hash = `${boardHash(workspaceId)}/${former}`;
			render(<App />);
			await tile("To do", "Fix the invite bug");
			expect(screen.queryByRole("tab", { name: /^Threads/ })).toBeNull();
			cleanup();
		}
		// A thread about no card, opened in a card, has nowhere to go but the board.
		window.location.hash = boardCardHash(workspaceId, "B-1", "threads", "T-1");
		render(<App />);
		await waitFor(() =>
			expect(window.location.hash).toBe(boardHash(workspaceId)),
		);
		await tile("To do", "Fix the invite bug");
	});

	it("shows a loop run's card with its step, and keeps people's hands off it", async () => {
		const { api, base, agent, show, workspaceId } = await boot();
		await api("PUT", `/v1/workspaces/${workspaceId}/features`, {
			loops: true,
		});
		const me = await api<{ user: { id: string } }>("GET", "/v1/auth/session");
		const position = await api<{ id: string }>(
			"POST",
			`${base}/organization/positions`,
			{ title: "Producer", occupant: { kind: "user", id: me.user.id } },
		);
		await api("PUT", `${base}/organization/rules/review`, {
			ownerPositionId: position.id,
			fallbackPositionIds: [],
			deadlineMinutes: 30,
			expectedVersion: 0,
		});
		const scout = await agent("Scout");
		const loop = await api<{ id: string }>("POST", `${base}/loops`, {
			name: "Render quality",
			goal: "Accept first renders",
			metric: { direction: "at_least", target: 80 },
			workflow: {
				decisionKey: "review",
				actor: { kind: "agent", id: scout.id },
				verifier: { kind: "user", id: me.user.id },
			},
		});
		await api("POST", `${base}/loops/${loop.id}/observations`, {
			eventId: "e1",
			workId: "shot-1",
			workRevision: "r1",
			observedAt: new Date(Date.now() - 1000).toISOString(),
			numerator: 0,
			denominator: 1,
			trigger: true,
		});
		show();
		// A run waiting for a decision shows in Working, and needs attention.
		const run = await tile("Working", "Render quality: shot-1 r1");
		expect(within(run).getByText("Loop")).toBeTruthy();
		expect(
			screen
				.getByRole("button", { name: /Needs attention/ })
				.querySelector(".board-count")?.textContent,
		).toBe("1 card");
		expect(
			within(run).getByText("Step 1 of 3: Review the proposed change"),
		).toBeTruthy();
		expect(run.getAttribute("draggable")).toBe("false");
		expect(
			dropdownOptions(
				screen.getByRole("combobox", { name: "Show cards of" }),
			).map((o) => o.textContent),
		).toContain("Loop runs");
		fireEvent.click(
			within(run).getByRole("link", { name: "Render quality: shot-1 r1" }),
		);
		const panel = await screen.findByRole("dialog", {
			name: "Card B-1",
		});
		await within(panel).findByRole("heading", { name: "Loop step" });
		expect(
			within(panel).getByRole("link", { name: "Render quality" }),
		).toBeTruthy();
		expect(within(panel).queryByText("Column")).toBeNull();
		// A loop card moves with its run: there is no way to send it back.
		expect(
			within(panel).queryByRole("button", {
				name: "Send back without answering",
			}),
		).toBeNull();
		expect(within(panel).queryByRole("button", { name: "Edit" })).toBeNull();
		// The decision its run waits for is on the Decisions tab, counted there.
		const decisionsTab = within(panel).getByRole("tab", { name: "Decisions" });
		await waitFor(() =>
			expect(decisionsTab.textContent).toBe("Decisions1 decision waiting"),
		);
		const decisions = await cardTab(panel, "Decisions");
		expect(
			within(decisions).getByRole("link", { name: "Open the decision" }),
		).toBeTruthy();
	});
});

describe("threads and decisions on every card", () => {
	it("shows a decision asked on a card, asks for another, and shows the outcome", async () => {
		const { api, base, agent, card, tool, call, show, workspaceId } =
			await boot();
		const me = await api<{ user: { id: string } }>("GET", "/v1/auth/session");
		const director = await api<{ id: string }>(
			"POST",
			`${base}/organization/positions`,
			{ title: "Director", occupant: { kind: "user", id: me.user.id } },
		);
		const scout = await agent("Scout");
		await api("POST", `${base}/organization/positions`, {
			title: "Researcher",
			occupant: { kind: "agent", id: scout.id },
			managerId: director.id,
		});
		const made = await card("Pick a vendor", {
			assignee: { kind: "agent", id: scout.id },
		});
		const claimed = await tool(scout.secret, "board_claim", { card: made.id });
		const asked = await call<{ decisions: { caseId: string }[] }>(
			scout.secret,
			"board_ask_decision",
			{
				card: made.id,
				expectedRevision: claimed.revision,
				question: "Approve the $400 plan?",
			},
		);
		const { caseId } = asked.decisions[0];

		show();
		// The card stays in its column, and counts what waits on it.
		const face = await tile("Working", "Pick a vendor");
		await within(face).findByText("1 decision");
		expect(
			screen
				.getByRole("button", { name: /Needs attention/ })
				.querySelector(".board-count")?.textContent,
		).toBe("1 card");

		fireEvent.click(within(face).getByRole("link", { name: "Pick a vendor" }));
		const panel = await screen.findByRole("dialog", { name: "Card B-1" });
		expect(
			(await within(panel).findAllByRole("tab")).map(
				(tab) => tab.getAttribute("aria-label") ?? tab.textContent,
			),
		).toEqual(["Overview", "Threads", "Decisions"]);
		expect(within(panel).getByText("Needs attention")).toBeTruthy();
		// A decision is not a question to answer on the card.
		expect(
			within(panel).queryByRole("button", {
				name: "Send back without answering",
			}),
		).toBeNull();
		// The tab says how many wait before it is opened.
		expect(
			within(panel).getByRole("tab", { name: "Decisions" }).textContent,
		).toBe("Decisions1 decision waiting");
		const decisions = await cardTab(panel, "Decisions");
		expect(window.location.hash).toBe(
			boardCardHash(workspaceId, "B-1", "decisions"),
		);
		const list = await within(decisions).findByRole("list", {
			name: "Decisions on B-1",
		});
		expect(within(list).getByText("Approve the $400 plan?")).toBeTruthy();
		expect(within(list).getByText("Waiting")).toBeTruthy();
		// Who asked, and who it waits on.
		const facts = within(list).getAllByRole("definition");
		expect(facts[0].textContent).toContain("Scout");
		expect(
			(within(list).getByText("Waits on").nextSibling as HTMLElement)
				.textContent,
		).toBe("FFounder");
		// Whoever it waits on decides it on the decision's own page.
		expect(
			within(list)
				.getByRole("link", { name: "Decide: Approve the $400 plan?" })
				.getAttribute("href"),
		).toContain(caseId);
		expect(
			within(panel).getByText("asked for a decision", { exact: false }),
		).toBeTruthy();

		// A person asks from the card. Nobody is above the Director.
		fireEvent.click(
			within(panel).getByRole("button", { name: "Ask for a decision" }),
		);
		const form = await within(panel).findByRole("form", {
			name: "Ask for a decision on B-1",
		});
		fireEvent.change(within(form).getByLabelText("What needs deciding"), {
			target: { value: "Extend the deadline a week?" },
		});
		// What is not for everyone goes in the case, and the form says so.
		expect(
			within(form).getByText(
				/Everyone who can read this card sees the\s+question/,
			),
		).toBeTruthy();
		fireEvent.change(
			within(form).getByLabelText("Note for the case (optional)"),
			{ target: { value: "The client has not paid yet." } },
		);
		fireEvent.click(within(form).getByRole("button", { name: "Ask" }));
		await waitFor(() =>
			expect(within(list).getAllByRole("listitem")).toHaveLength(2),
		);
		expect(
			within(panel).queryByRole("form", { name: "Ask for a decision on B-1" }),
		).toBeNull();
		expect(within(list).getAllByRole("listitem")[0].textContent).toContain(
			"Extend the deadline a week?",
		);
		await faceCount("Working", "Pick a vendor", "2 decisions");

		// The outcome shows on the card once the decision is made.
		const found = await api<{ revision: number }>(
			"GET",
			`${base}/organization/cases/${caseId}`,
		);
		await api("POST", `${base}/organization/cases/${caseId}/act`, {
			expectedRevision: found.revision,
			action: "approve",
			reason: "Within budget.",
		});
		// Its pill says how it went, and under it who decided and why.
		await within(list).findByText("Approved", { selector: ".board-state" });
		expect(within(list).getAllByText("Within budget.")).toHaveLength(1);
		expect(
			within(list).getByText("Approved", { selector: "strong" }).parentElement
				?.textContent,
		).toMatch(/^Approved by Founder /);
		// What still waits stays above what was decided.
		expect(
			[...list.children].map(
				(item) => item.querySelector(".board-state")?.textContent,
			),
		).toEqual(["Waiting", "Approved"]);
		await within(panel).findByText("approved a decision", { exact: false });
		await faceCount("Working", "Pick a vendor", "1 decision");
		// The note went to the case, and the card shows none of it.
		expect(within(panel).queryByText(/The client has not paid yet/)).toBeNull();
		const mine = await api<{ cases: { history: { note?: string }[] }[] }>(
			"GET",
			`${base}/organization/cases?view=requested`,
		);
		expect(mine.cases[0].history[0].note).toBe("The client has not paid yet.");

		// The receipt of the handoff: Scout has no webhook, and has done
		// nothing on the card since the decision.
		const receipt = await within(list).findByRole("list", {
			name: "Handoff of the decision to Scout",
		});
		const steps = () =>
			within(receipt)
				.getAllByRole("listitem")
				.map((step) => step.textContent);
		expect(steps()).toEqual([
			expect.stringMatching(/ approved$/),
			"No webhook notice",
			"Scout has not resumed",
		]);
		expect(
			within(list).getByText(/has no notice of this decision on record/),
		).toBeTruthy();
		// It takes the card up again in a run, and the last step leads there.
		const run = "https://runs.example.com/sessions/42";
		await tool(scout.secret, "board_claim", { card: made.id, run });
		const link = await within(receipt).findByRole("link", {
			name: "Open Scout's run on runs.example.com",
		});
		expect(link.getAttribute("href")).toBe(run);
		expect(link.getAttribute("rel")).toBe("noopener noreferrer");
		expect(steps()[2]).toMatch(/^Scout resumed /);
		expect(
			within(list).queryByText(/has no notice of this decision on record/),
		).toBeNull();
	});

	it("opens a card's thread over the card, with its subject on top and the way back", async () => {
		const { api, agent, card, call, show, workspaceId } = await boot();
		const me = await api<{ user: { id: string } }>("GET", "/v1/auth/session");
		const scout = await agent("Scout", TALKER);
		await card("Fix the invite bug");
		await card("Another card");
		await call(scout.secret, "board_thread_open", {
			card: "B-1",
			subject: "Which invite flow?",
			text: "Is this the email flow or the link flow?",
			mention: [`user:${me.user.id}`],
		});
		show("B-1");
		const panel = await screen.findByRole("dialog", { name: "Card B-1" });
		// The tab says what is unread before it is opened.
		const tab = await within(panel).findByRole("tab", { name: "Threads" });
		await waitFor(() =>
			expect(tab.textContent).toBe("Threads1 unread message"),
		);
		const threads = await cardTab(panel, "Threads");
		const open = within(threads).getByRole("list", { name: "Open threads" });
		expect(within(open).getByText("1 message")).toBeTruthy();
		const row = within(open).getByRole("link", { name: "Which invite flow?" });
		fireEvent.click(row);

		// The thread takes the card's place: its subject on top, the card behind.
		const thread = await within(panel).findByRole("region", {
			name: "Thread T-1",
		});
		expect(window.location.hash).toBe(
			boardCardHash(workspaceId, "B-1", "threads", "T-1"),
		);
		const subject = await within(thread).findByRole("heading", {
			name: "Which invite flow?",
		});
		await waitFor(() => expect(document.activeElement).toBe(subject));
		expect(within(panel).queryByRole("tab", { name: "Overview" })).toBeNull();
		const messages = within(thread).getByRole("list", { name: "Messages" });
		expect(
			within(messages).getByText("Is this the email flow or the link flow?"),
		).toBeTruthy();
		fireEvent.click(
			within(messages).getByRole("button", {
				name: "Reply to Scout, message 1",
			}),
		);
		const message = within(thread).getByLabelText("Message");
		await waitFor(() => expect(document.activeElement).toBe(message));
		// Enter in an empty box does nothing: it does not ask for text.
		const refused = vi.fn();
		message.addEventListener("invalid", refused);
		fireEvent.keyDown(message, { key: "Enter" });
		expect(refused).not.toHaveBeenCalled();
		fireEvent.change(message, { target: { value: "The link flow." } });
		// Enter that accepts an input method's text does not send the message.
		for (const accept of [{ isComposing: true }, { keyCode: 229 }])
			expect(fireEvent.keyDown(message, { key: "Enter", ...accept })).toBe(
				true,
			);
		// On a touch keyboard, Enter starts a new line.
		vi.stubGlobal("matchMedia", (query: string) => ({
			matches: query === "(hover: none) and (pointer: coarse)",
		}));
		expect(fireEvent.keyDown(message, { key: "Enter" })).toBe(true);
		vi.unstubAllGlobals();
		// A held Enter adds no line and sends nothing: Send stays ready.
		expect(fireEvent.keyDown(message, { key: "Enter", repeat: true })).toBe(
			false,
		);
		expect(
			within(thread).getByRole<HTMLButtonElement>("button", { name: "Send" })
				.disabled,
		).toBe(false);
		fireEvent.click(within(thread).getByRole("button", { name: "Send" }));
		// The next message can start during the send, and the send keeps it.
		expect(message).toHaveProperty("value", "");
		fireEvent.change(message, { target: { value: "Next." } });
		const sent = (await within(messages).findByText("The link flow.")).closest(
			"li",
		) as HTMLElement;
		await waitFor(() =>
			expect(
				within(thread).getByRole<HTMLButtonElement>("button", { name: "Send" })
					.disabled,
			).toBe(false),
		);
		expect(message).toHaveProperty("value", "Next.");
		expect(within(sent).getByText(/^Replying to Scout/)).toBeTruthy();

		// The way back names the card, and returns to the row that was opened.
		const back = within(thread).getByRole("link", {
			name: "Back to card B-1",
		});
		expect(back.textContent).toContain("Fix the invite bug");
		fireEvent.click(back);
		await waitFor(() =>
			expect(
				within(panel).queryByRole("region", { name: "Thread T-1" }),
			).toBeNull(),
		);
		expect(window.location.hash).toBe(
			boardCardHash(workspaceId, "B-1", "threads"),
		);
		expect(
			within(panel)
				.getByRole("tab", { name: "Threads" })
				.getAttribute("aria-selected"),
		).toBe("true");
		await waitFor(() => expect(document.activeElement).toBe(row));
		// Shown is read: the tab counts the open thread, not what is unread.
		await waitFor(() =>
			expect(
				within(panel).getByRole("tab", { name: "Threads" }).textContent,
			).toBe("Threads1 open thread"),
		);

		// An edit left open on the Overview does not hold the reader in a thread.
		const overview = await cardTab(panel, "Overview");
		fireEvent.click(within(overview).getByRole("button", { name: "Edit" }));
		await within(overview).findByLabelText("Title");
		await cardTab(panel, "Threads");

		// A thread started on the card opens the same way.
		fireEvent.click(
			within(threads).getByRole("button", { name: "Start a thread" }),
		);
		const form = await within(threads).findByRole("form", {
			name: "New thread on B-1",
		});
		fireEvent.change(within(form).getByLabelText("Subject"), {
			target: { value: "Error copy" },
		});
		fireEvent.change(within(form).getByLabelText("Message"), {
			target: { value: "Using the copy from the design doc." },
		});
		fireEvent.click(within(form).getByRole("button", { name: "Start thread" }));
		const second = await within(panel).findByRole("region", {
			name: "Thread T-2",
		});
		await within(second).findByRole("heading", { name: "Error copy" });
		// Resolving it is said where the composer was, with the way to reopen.
		fireEvent.click(within(second).getByRole("button", { name: "Resolve" }));
		await within(second).findByRole("button", { name: "Reopen" });
		expect(within(second).getByText(/^Resolved by Founder/)).toBeTruthy();
		expect(within(second).queryByLabelText("Message")).toBeNull();

		// Escape leaves the thread for its card, then the card for the board.
		fireEvent.keyDown(second, { key: "Escape" });
		await waitFor(() =>
			expect(window.location.hash).toBe(
				boardCardHash(workspaceId, "B-1", "threads"),
			),
		);
		expect(
			await within(threads).findByRole("list", { name: "Resolved threads" }),
		).toBeTruthy();
		// The edit is still open, and Escape does not close the card over it.
		fireEvent.keyDown(panel, { key: "Escape" });
		expect(window.location.hash).toBe(
			boardCardHash(workspaceId, "B-1", "threads"),
		);
		await cardTab(panel, "Overview");
		expect(within(overview).getByLabelText("Title")).toBeTruthy();
		fireEvent.click(within(overview).getByRole("button", { name: "Cancel" }));
		await within(overview).findByRole("button", { name: "Edit" });
		fireEvent.keyDown(panel, { key: "Escape" });
		await waitFor(() =>
			expect(screen.queryByRole("dialog", { name: "Card B-1" })).toBeNull(),
		);
		expect(window.location.hash).toBe(boardHash(workspaceId));

		// A thread opened in a card it is not about moves to the card it is about.
		window.location.hash = boardCardHash(workspaceId, "B-2", "threads", "T-1");
		await waitFor(() =>
			expect(window.location.hash).toBe(
				boardCardHash(workspaceId, "B-1", "threads", "T-1"),
			),
		);
		const moved = await screen.findByRole("dialog", { name: "Card B-1" });
		await within(moved).findByRole("heading", { name: "Which invite flow?" });
	});
});

const NAMES_DIFF = `diff --git a/src/names.ts b/src/names.ts
--- a/src/names.ts
+++ b/src/names.ts
@@ -1,2 +1,3 @@
-export const USERS = "users";
+export const USERS = "gateway_users";
+// <script>alert("not run")</script>
 export const KEYS = "keys";
`;

describe("coding cards on the board", () => {
	it("shows a coding card's pull request and diff, and reads a newer diff", async () => {
		const { agent, card, read, tool, show } = await boot();
		const scout = await agent("Scout");
		await card("Rename the collections", {
			kind: "code",
			assignee: { kind: "agent", id: scout.id },
		});
		await tool(scout.secret, "board_claim", { card: "B-1" });
		await tool(scout.secret, "board_code", {
			card: "B-1",
			pr: "https://github.com/acme/api/pull/7",
			prState: "open",
			diff: NAMES_DIFF,
		});
		show();

		const face = await tile("Working", "Rename the collections");
		expect(within(face).getByText("Code")).toBeTruthy();
		const chip = within(face).getByRole("link", {
			name: "Pull request acme/api#7, open (opens in a new tab)",
			hidden: true,
		});
		expect(chip.getAttribute("href")).toBe(
			"https://github.com/acme/api/pull/7",
		);
		expect(chip.getAttribute("target")).toBe("_blank");
		expect(
			within(face).getByRole("img", {
				name: "1 file changed, 2 additions, 1 deletion",
				hidden: true,
			}),
		).toBeTruthy();

		fireEvent.click(
			within(face).getByRole("link", {
				name: "Rename the collections",
				hidden: true,
			}),
		);
		const panel = await screen.findByRole("dialog", { name: "Card B-1" });
		// The dialog is there before its card is read.
		expect(await within(panel).findByText("Coding task")).toBeTruthy();
		const code = await cardTab(panel, "Code");
		const pr = within(code).getByRole("link", { name: /acme\/api#7/ });
		expect(pr.getAttribute("href")).toBe("https://github.com/acme/api/pull/7");
		expect(within(code).getByText("Open")).toBeTruthy();
		const names = await within(code).findByRole("region", {
			name: "Diff of src/names.ts",
		});
		// Lines are text: markup in a diff is shown, never run.
		expect(names.textContent).toContain('"gateway_users"');
		expect(names.textContent).toContain('<script>alert("not run")</script>');
		expect(names.querySelector("script")).toBeNull();
		expect(names.querySelectorAll("tr.add")).toHaveLength(2);
		expect(names.querySelectorAll("tr.del")).toHaveLength(1);
		expect(within(names).getAllByText("added:")).toHaveLength(2);

		// A newer diff from the agent is read while the tab is open.
		await tool(scout.secret, "board_code", {
			card: "B-1",
			diff: `${NAMES_DIFF}diff --git a/README.md b/README.md
new file mode 100644
--- /dev/null
+++ b/README.md
@@ -0,0 +1 @@
+# Names
`,
		});
		expect(
			await within(code).findByRole("region", { name: "Diff of README.md" }),
		).toBeTruthy();
		expect((await read("B-1")).code?.diff?.files).toBe(2);
	});

	it("creates a coding card, and turns a task into one and back", async () => {
		const { card, read, show, workspaceId } = await boot();
		await card("Write the notes");
		show();

		fireEvent.click(await screen.findByRole("button", { name: "New card" }));
		const form = await screen.findByRole("region", { name: "New card" });
		expect(within(form).queryByLabelText(/Pull request link/)).toBeNull();
		fireEvent.click(within(form).getByRole("radio", { name: /Coding task/ }));
		fireEvent.change(within(form).getByLabelText("Title"), {
			target: { value: "Fix the invite 500" },
		});
		const link = within(form).getByLabelText(/Pull request link/);
		fireEvent.change(link, {
			target: { value: "http://github.com/a/b/pull/1" },
		});
		expect(link.getAttribute("aria-invalid")).toBe("true");
		fireEvent.change(link, {
			target: { value: "https://github.com/acme/api/pull/12/files" },
		});
		expect(link.getAttribute("aria-invalid")).toBe("false");
		fireEvent.click(within(form).getByRole("button", { name: "Create card" }));
		await tile("To do", "Fix the invite 500");
		expect((await read("B-2")).code?.pr).toMatchObject({
			url: "https://github.com/acme/api/pull/12",
			number: 12,
		});

		// A task has no Code tab, even at its address.
		window.location.hash = boardCardHash(workspaceId, "B-1", "code");
		const panel = await screen.findByRole("dialog", { name: "Card B-1" });
		await within(panel).findByRole("tab", { name: "Overview" });
		expect(within(panel).queryByRole("tab", { name: "Code" })).toBeNull();
		expect(
			within(panel)
				.getByRole("tab", { name: "Overview" })
				.getAttribute("aria-selected"),
		).toBe("true");

		fireEvent.click(
			within(panel).getByRole("button", { name: "Make this a coding task" }),
		);
		const code = await within(panel).findByRole("tabpanel", { name: "Code" });
		expect(await within(code).findByText(/No diff yet/)).toBeTruthy();
		expect((await read("B-1")).kind).toBe("code");

		fireEvent.click(
			within(code).getByRole("button", { name: "Make this a generic task" }),
		);
		await waitFor(() =>
			expect(within(panel).queryByRole("tab", { name: "Code" })).toBeNull(),
		);
		expect((await read("B-1")).kind).toBeUndefined();
	});
});

describe("board helpers", () => {
	const now = Date.parse("2026-11-28T12:00:00.000Z");
	const at = (minutes: number) =>
		new Date(now - minutes * 60_000).toISOString();
	const scout = { kind: "agent" as const, id: "a1", name: "Scout" };
	const base = {
		id: "B-1",
		number: 1,
		title: "Card",
		preview: "",
		column: "todo" as const,
		assignee: null,
		claim: null,
		question: null,
		createdBy: { kind: "user" as const, id: "u1", name: "Founder" },
		createdAt: at(120),
		updatedAt: at(5),
		movedAt: at(5),
		revision: 1,
	};

	it("says where a card stands", () => {
		expect(cardStatus(base, now)).toBe("Added 2 hours ago");
		expect(cardStatus({ ...base, assignee: scout }, now)).toBe(
			"Assigned, not claimed yet",
		);
		const claim = { by: scout, at: at(4), expiresAt: at(-26) };
		expect(
			cardStatus({ ...base, column: "working", assignee: scout, claim }, now),
		).toBe("Claimed 4 minutes ago");
		expect(
			cardStatus(
				{
					...base,
					column: "working",
					assignee: scout,
					claim: { by: scout, at: at(50), expiresAt: at(20) },
				},
				now,
			),
		).toBe("Hold lapsed 20 minutes ago");
		expect(cardStatus({ ...base, column: "working" }, now)).toBe(
			"Working since 5 minutes ago",
		);
		expect(
			cardStatus(
				{
					...base,
					column: "needs_you",
					question: { text: "?", by: scout, at: at(12) },
				},
				now,
			),
		).toBe("Asked 12 minutes ago");
		expect(cardStatus({ ...base, column: "needs_you" }, now)).toBe(
			"Waiting since 5 minutes ago",
		);
		expect(cardStatus({ ...base, column: "in_review" }, now)).toBe(
			"In review since 5 minutes ago",
		);
		expect(cardStatus({ ...base, column: "done" }, now)).toBe(
			"Done 5 minutes ago",
		);
	});

	it("counts a decision asked on a card as waiting, wherever the card is", () => {
		const asked = { ...base, pendingDecisions: 2 };
		expect(needsAttention(base)).toBe(false);
		expect(needsAttention(asked)).toBe(true);
		expect(needsAttention({ ...base, column: "needs_you" })).toBe(true);
		// The card keeps its column and what it says of itself.
		expect(shownColumn(asked)).toBe("todo");
		expect(cardStatus(asked, now)).toBe("Added 2 hours ago");
		expect(decisionsWaiting(base)).toBe(0);
		expect(decisionsWaiting(asked)).toBe(2);
	});

	it("reads the open card from the address", () => {
		expect(boardRouteCard("")).toBeNull();
		expect(boardRouteCard("/B-12")).toBe("B-12");
		expect(boardRouteCard("/b-12/extra")).toBe("B-12");
		expect(boardRouteCard("/B-0")).toBeNull();
		expect(boardRouteCard("/%E0%A4%A")).toBeNull();
		expect(boardHash("w 1", "B-3")).toBe("#/w/w%201/board/B-3");
		expect(boardHash("w1")).toBe("#/w/w1/board");
	});

	it("reads the open card's tab, and the thread opened in it, from the address", () => {
		expect(boardRoute("/B-12")).toEqual({
			card: "B-12",
			cardTab: "overview",
			cardThread: null,
			loop: null,
			decision: null,
		});
		expect(boardRoute("/B-12/code")).toMatchObject({
			card: "B-12",
			cardTab: "code",
		});
		expect(boardRoute("/B-12/decisions")).toMatchObject({
			card: "B-12",
			cardTab: "decisions",
		});
		expect(boardRoute("/B-12/threads/t-7")).toMatchObject({
			card: "B-12",
			cardTab: "threads",
			cardThread: "T-7",
		});
		// A thread is opened from the Threads tab only, and an unknown tab is the overview.
		expect(boardRoute("/B-12/decisions/T-7")).toMatchObject({
			cardTab: "decisions",
			cardThread: null,
		});
		expect(boardRoute("/B-12/extra")).toMatchObject({
			card: "B-12",
			cardTab: "overview",
		});
	});

	it("reads a loop or a decision on its own page from the address, and anything else as the cards", () => {
		expect(boardRoute("/loops/l1/workflow/activity")).toMatchObject({
			card: null,
			loop: "/l1/workflow/activity",
			decision: null,
		});
		expect(boardRoute("/decisions/cases/c%201")).toMatchObject({
			card: null,
			loop: null,
			decision: "c 1",
		});
		// The board's former Threads, Loops, and Decisions tabs are the cards.
		for (const former of [
			"",
			"/threads",
			"/threads/T-7",
			"/loops",
			"/decisions",
			"/decisions/cases",
		])
			expect(boardRoute(former)).toEqual({
				card: null,
				cardTab: "overview",
				cardThread: null,
				loop: null,
				decision: null,
			});
	});

	it("builds the address of an open card", () => {
		expect(boardCardHash("w1", "B-3")).toBe("#/w/w1/board/B-3");
		expect(boardCardHash("w1", "B-3", "decisions")).toBe(
			"#/w/w1/board/B-3/decisions",
		);
		expect(boardCardHash("w 1", "B-3", "threads", "T-2")).toBe(
			"#/w/w%201/board/B-3/threads/T-2",
		);
	});
});
