import { expect, test } from "@playwright/test";
import { createServer } from "../../server/src/server.js";

const owner = {
	email: "founder@board.example",
	name: "Founder",
	password: "correct horse battery",
};

test("a card is dragged between columns, and the board fits a phone", async ({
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

		// A click anywhere on a card opens it, in a dialog centered on the screen.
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
		const centered = async () => {
			const box = await dialog.boundingBox();
			if (!box) return false;
			return Math.abs(box.x * 2 + box.width - (await width())) <= 2;
		};
		await expect.poll(centered).toBe(true);

		// Every card has its threads, loops, and decisions. A decision asked
		// here is listed on the card and counted on its face.
		for (const name of ["Threads", "Loops", "Decisions"])
			await expect(dialog.getByRole("heading", { name })).toBeVisible();
		await dialog.getByRole("button", { name: "Ask for a decision" }).click();
		const question = dialog.getByLabel("What needs deciding");
		await expect(question).toBeFocused();
		await question.fill("Move the reshoot into this quarter's budget?");
		await dialog.getByRole("button", { name: "Ask", exact: true }).click();
		await expect(
			dialog
				.getByRole("list", { name: "Decisions on B-2" })
				.getByRole("listitem"),
		).toContainText("Move the reshoot into this quarter's budget?");
		await expect(dialog.getByText("Needs attention")).toBeVisible();
		await page.keyboard.press("Escape");
		await expect(dialog).toBeHidden();
		await expect(
			column("To do")
				.locator("article", { hasText: "Review the budget" })
				.getByText("1 decision"),
		).toBeVisible();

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
		const panel = page.getByRole("dialog", { name: "Card B-2" });
		await expect(
			panel.getByRole("heading", { name: "Review the budget" }),
		).toBeFocused();
		await expect.poll(fits).toBe(true);
		// On a phone the open card takes the whole screen.
		const fills = async () => {
			const box = await panel.boundingBox();
			if (!box) return false;
			const edges = [box.x, box.y, box.width, box.height].map(Math.round);
			return edges.join() === [0, 0, await width(), 844].join();
		};
		await expect.poll(fills).toBe(true);
		await page.keyboard.press("Escape");
		await expect(panel).toBeHidden();

		// A thread opens beside its list the way a card does, and fits too.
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
		await page.goto(`/#/w/${workspaceId}/board/threads/T-1`);
		const thread = page.getByRole("complementary", { name: "Thread T-1" });
		await expect(
			thread.getByRole("heading", {
				name: "Which budget line covers the reshoot?",
			}),
		).toBeFocused();
		await expect(thread.getByLabel("Message", { exact: true })).toBeVisible();
		await expect.poll(fits).toBe(true);
	} finally {
		// A request the dashboard still has in flight is answered after the
		// browser context starts to close, when its response is gone.
		await page.unrouteAll({ behavior: "ignoreErrors" });
		gateway.server.closeAllConnections();
		await gateway.close();
	}
});
