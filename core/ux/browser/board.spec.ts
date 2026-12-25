import { expect, test } from "@playwright/test";
import { createServer } from "../../server/src/server.js";

const owner = {
	email: "founder@board.example",
	name: "Founder",
	password: "correct horse battery",
};

test("a card is dragged between columns, opens over the whole screen, and fits a phone", async ({
	page,
}) => {
	const gateway = createServer({
		config: { providers: [], corsOrigins: [] },
		logger: false,
	});
	try {
		const setup = await gateway.inject({
			method: "POST",
			url: "/v1/setup",
			payload: owner,
		});
		expect(setup.statusCode, setup.body).toBe(201);
		const authorization = `Bearer ${setup.json().token}`;
		const workspaces = await gateway.inject({
			url: "/v1/workspaces",
			headers: { authorization },
		});
		const workspaceId = workspaces.json().workspaces[0].id as string;
		for (const title of ["Draft the plan", "Review the budget"]) {
			const made = await gateway.inject({
				method: "POST",
				url: `/v1/${workspaceId}/board/cards`,
				headers: { authorization },
				payload: { title, brief: "A long enough brief to wrap on a card." },
			});
			expect(made.statusCode, made.body).toBe(201);
		}
		const api = await gateway.listen({ host: "127.0.0.1", port: 0 });
		// Vite serves the actual dashboard. Forward its same-origin API requests to the fixture gateway.
		await page.route("**/v1/**", async (route) => {
			const url = new URL(route.request().url());
			// A route cannot read the body of a file, so the browser sends it.
			if (url.pathname.endsWith("/board/files"))
				return route.continue({ url: api + url.pathname + url.search });
			const response = await route.fetch({
				url: api + url.pathname + url.search,
			});
			await route.fulfill({ response });
		});
		await page.setViewportSize({ width: 1440, height: 900 });
		await page.goto(`/#/w/${workspaceId}/board`);
		await page.getByLabel("Email", { exact: true }).fill(owner.email);
		await page.getByLabel("Password", { exact: true }).fill(owner.password);
		await page.getByRole("button", { name: "Sign in", exact: true }).click();

		const column = (name: string) => page.getByRole("region", { name });
		const card = column("To do").locator("article", {
			hasText: "Draft the plan",
		});
		await expect(card).toBeVisible();
		await card.dragTo(column("In review"));
		await expect(
			column("In review").getByRole("link", { name: "Draft the plan" }),
		).toBeVisible();
		await expect(column("To do").locator("article")).toHaveCount(1);
		const moved = await gateway.inject({
			url: `/v1/${workspaceId}/board/cards/B-1`,
			headers: { authorization },
		});
		expect(moved.json().column).toBe("in_review");

		// A click anywhere on a card opens it over the whole screen.
		await column("To do")
			.locator("article", { hasText: "Review the budget" })
			.click({ position: { x: 12, y: 12 } });
		const dialog = page.getByRole("dialog", { name: "Card B-2" });
		await expect(
			dialog.getByRole("heading", { name: "Review the budget" }),
		).toBeFocused();
		// Measured against the page's own width, which leaves out any scrollbar.
		const width = () =>
			page.evaluate(() => document.documentElement.clientWidth);
		const fills = async (height: number) => {
			const box = await dialog.boundingBox();
			if (!box) return false;
			const edges = [box.x, box.y, box.width, box.height].map(Math.round);
			return edges.join() === [0, 0, await width(), height].join();
		};
		await expect.poll(() => fills(900)).toBe(true);

		// Every card has three views. Each has its own address, and the arrow
		// keys move between them.
		const tab = (name: string) => dialog.getByRole("tab", { name });
		for (const name of ["Overview", "Threads", "Decisions"])
			await expect(tab(name)).toBeVisible();
		await expect(tab("Overview")).toHaveAttribute("aria-selected", "true");
		await tab("Overview").focus();
		await page.keyboard.press("ArrowRight");
		await expect(tab("Threads")).toHaveAttribute("aria-selected", "true");
		await expect(tab("Threads")).toBeFocused();
		await expect(page).toHaveURL(/\/board\/B-2\/threads$/);

		// A decision asked here is listed on the card, counted on its tab, and
		// counted on its face.
		await tab("Decisions").click();
		await expect(page).toHaveURL(/\/board\/B-2\/decisions$/);
		const decisions = dialog.getByRole("tabpanel", { name: "Decisions" });
		await decisions.getByRole("button", { name: "Ask for a decision" }).click();
		const question = decisions.getByLabel("What needs deciding");
		await expect(question).toBeFocused();
		await question.fill("Move the reshoot into this quarter's budget?");
		await decisions.getByRole("button", { name: "Ask", exact: true }).click();
		await expect(
			decisions
				.getByRole("list", { name: "Decisions on B-2" })
				.getByRole("listitem"),
		).toContainText("Move the reshoot into this quarter's budget?");
		await expect(tab("Decisions")).toContainText("1 decision waiting");
		await expect(dialog.getByText("Needs attention")).toBeVisible();
		await page.keyboard.press("Escape");
		await expect(dialog).toBeHidden();
		await expect(page).toHaveURL(/\/board$/);
		await expect(
			column("To do")
				.locator("article", { hasText: "Review the budget" })
				.getByText("1 decision"),
		).toBeVisible();

		// A thread opens inside its card, over the whole screen too, with its
		// subject on top and the way back to the card.
		const opened = await gateway.inject({
			method: "POST",
			url: `/v1/${workspaceId}/board/threads`,
			headers: { authorization },
			payload: {
				subject: "Which budget line covers the reshoot?",
				text: "A long enough first message to wrap on a phone screen, twice over.",
				card: "B-2",
			},
		});
		expect(opened.statusCode, opened.body).toBe(201);
		await column("To do")
			.locator("article", { hasText: "Review the budget" })
			.click({ position: { x: 12, y: 12 } });
		await tab("Threads").click();
		await dialog
			.getByRole("link", { name: "Which budget line covers the reshoot?" })
			.click();
		const inCard = dialog.getByRole("region", { name: "Thread T-1" });
		await expect(
			inCard.getByRole("heading", {
				name: "Which budget line covers the reshoot?",
			}),
		).toBeFocused();
		await expect(page).toHaveURL(/\/board\/B-2\/threads\/T-1$/);
		await expect(tab("Threads")).toBeHidden();
		// It slides in, so it is measured once it has settled.
		await expect
			.poll(async () => {
				const box = await inCard.boundingBox();
				return box && [box.x, box.y, box.height].map(Math.round).join();
			})
			.toBe("0,0,900");
		const message = inCard.getByLabel("Message", { exact: true });
		// Shift+Enter starts a new line, and Enter sends the message.
		await message.fill("The production line,");
		await message.press("Shift+Enter");
		await message.pressSequentially("under contingency.");
		await expect(message).toHaveValue(
			"The production line,\nunder contingency.",
		);
		// A send that fails gives the message back.
		await page.route("**/messages", (route) => route.abort(), { times: 1 });
		await message.press("Enter");
		await expect(inCard.getByRole("alert")).toBeVisible();
		await expect(message).toHaveValue(
			"The production line,\nunder contingency.",
		);
		await message.press("Enter");
		const messages = inCard.getByRole("list", { name: "Messages" });
		const items = messages.getByRole("listitem");
		await expect(items).toHaveCount(2);
		await expect(items.last()).toContainText(
			"The production line,\nunder contingency.",
			{ useInnerText: true },
		);
		await expect(message).toHaveValue("");

		// A drop anywhere on the thread adds the file to the next message.
		const dragged = await page.evaluateHandle(() => {
			const data = new DataTransfer();
			data.items.add(
				new File(["# Budget lines"], "budget.md", { type: "text/markdown" }),
			);
			return data;
		});
		await messages.dispatchEvent("dragover", { dataTransfer: dragged });
		await expect(
			inCard.getByText("Drop files to add them to your message"),
		).toBeVisible();
		await messages.dispatchEvent("drop", { dataTransfer: dragged });
		await expect(
			inCard.getByRole("list", { name: "Files to add" }),
		).toContainText("14 B");
		await inCard.getByRole("button", { name: "Send" }).click();
		const saving = page.waitForEvent("download");
		await messages.getByRole("button", { name: "Download budget.md" }).click();
		expect((await saving).suggestedFilename()).toBe("budget.md");
		// Escape leaves the thread for its card, and the card for the board.
		await page.keyboard.press("Escape");
		await expect(inCard).toBeHidden();
		await expect(tab("Threads")).toHaveAttribute("aria-selected", "true");
		await expect(
			dialog.getByRole("link", {
				name: "Which budget line covers the reshoot?",
			}),
		).toBeFocused();
		await page.keyboard.press("Escape");
		await expect(dialog).toBeHidden();

		// Four columns do not fit a phone: they scroll inside the board, and the
		// page itself stays as wide as the screen, with a card open or not.
		await page.setViewportSize({ width: 390, height: 844 });
		const fits = () =>
			page.evaluate(
				() => document.documentElement.scrollWidth <= window.innerWidth,
			);
		await expect(column("To do")).toBeVisible();
		// The sidebar takes a moment to fold away after the resize.
		await expect.poll(fits).toBe(true);
		// The open sidebar lies over the first column at this width, so the
		// card is opened by its address, as a shared link opens it.
		await page.goto(`/#/w/${workspaceId}/board/B-2`);
		await expect(
			dialog.getByRole("heading", { name: "Review the budget" }),
		).toBeFocused();
		await expect.poll(fits).toBe(true);
		await expect.poll(() => fills(844)).toBe(true);
		// The three tabs fit the phone, and so does a thread opened by its address.
		await expect(tab("Decisions")).toBeInViewport();
		await page.goto(`/#/w/${workspaceId}/board/B-2/threads/T-1`);
		await expect(
			inCard.getByRole("heading", {
				name: "Which budget line covers the reshoot?",
			}),
		).toBeFocused();
		await expect(message).toBeVisible();
		await expect.poll(fits).toBe(true);
		await inCard.getByRole("link", { name: "Back to card B-2" }).click();
		await expect(inCard).toBeHidden();
		await expect(tab("Threads")).toHaveAttribute("aria-selected", "true");
		await page.keyboard.press("Escape");
		await expect(dialog).toBeHidden();

		// The board itself has no tabs: threads and decisions are on each
		// card's.
		await expect(
			page.getByRole("tablist", { name: "Board views" }),
		).toHaveCount(0);
		await expect(column("To do")).toBeVisible();
	} finally {
		// A request the dashboard still has in flight is answered after the
		// browser context starts to close, when its response is gone.
		await page.unrouteAll({ behavior: "ignoreErrors" });
		gateway.server.closeAllConnections();
		await gateway.close();
	}
});
