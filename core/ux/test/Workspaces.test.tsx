import { createServer } from "@autonomo.us/server";
import {
	cleanup,
	fireEvent,
	render,
	screen,
	waitFor,
	within,
} from "@testing-library/react";
import { StrictMode } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { App } from "../src/App.js";
import { clearCredential } from "../src/api.js";
import { changeControl, openAdmin } from "./controls.js";
import {
	defaultWorkspaceId,
	PASSWORD,
	setUpOwner,
	stopServer,
} from "./session.js";

const closers: Array<() => Promise<unknown>> = [];
afterEach(async () => {
	cleanup();
	clearCredential();
	for (const close of closers.splice(0)) await close();
	vi.unstubAllEnvs();
	window.localStorage.clear();
	window.history.replaceState(null, "", "/");
});

async function start(hash: string) {
	const server = createServer({
		config: {
			providers: [
				{
					kind: "openai-compatible",
					name: "envstub",
					baseURL: "http://127.0.0.1:1/v1",
					models: ["chat-model"],
				},
			],
			corsOrigins: ["*"],
		},
		logger: false,
	});
	const url = await server.listen({ host: "127.0.0.1", port: 0 });
	closers.push(() => stopServer(server));
	vi.stubEnv("VITE_API_URL", url);
	const token = await setUpOwner(url);
	const defaultId = await defaultWorkspaceId(url, token);
	window.history.replaceState(null, "", hash);
	render(
		<StrictMode>
			<App />
		</StrictMode>,
	);
	return { url, token, defaultId };
}

it("creates a workspace, switches to it, and scopes every view to it", async () => {
	const { defaultId } = await start("#/workspaces");
	// With one workspace the switcher shows its name without a menu.
	await screen.findByRole("heading", { name: "Workspaces" });
	expect(window.location.hash).toBe(`#/w/${defaultId}/admin/workspaces`);
	expect(
		screen.getByRole("link", { name: "Admin" }).getAttribute("aria-current"),
	).toBe("page");
	expect(
		screen
			.getByRole("tab", { name: "Workspaces" })
			.getAttribute("aria-selected"),
	).toBe("true");
	expect(screen.queryByRole("link", { name: "Workspaces" })).toBeNull();
	expect(screen.queryByRole("button", { name: /Switch workspace/ })).toBeNull();
	fireEvent.click(await screen.findByRole("button", { name: "New workspace" }));
	const form = within(
		screen.getByRole("region", { name: "Create a workspace" }),
	);
	changeControl(form.getByLabelText("Name"), {
		target: { value: "Hyphen" },
	});
	fireEvent.click(form.getByRole("button", { name: "Create workspace" }));
	expect((await screen.findByRole("status")).textContent).toContain(
		"Hyphen was created.",
	);
	const table = within(screen.getByRole("region", { name: "All workspaces" }));
	await table.findByText("Hyphen");

	// The switcher now lists both workspaces.
	const switcher = await screen.findByRole("button", {
		name: "Workspace: Default. Switch workspace",
	});
	fireEvent.click(switcher);
	fireEvent.click(screen.getByRole("link", { name: /Hyphen/ }));
	await screen.findByRole("button", {
		name: "Workspace: Hyphen. Switch workspace",
	});
	expect(window.location.hash).toMatch(/^#\/w\/[0-9a-f-]{36}\/dashboard$/);

	// Models in a new workspace start empty; environment keys stay in Default.
	window.location.hash = "#/models";
	expect(await screen.findByText("No active models yet")).toBeDefined();
	expect(
		screen.getByText(
			/Keys set as environment variables belong to the Default workspace/,
		),
	).toBeDefined();
	await waitFor(() => {
		expect(window.location.hash).toMatch(/^#\/w\/[0-9a-f-]{36}\/models$/);
		expect(window.location.hash).not.toContain(defaultId);
	});
	expect(
		screen.getByRole("button", { name: "Workspace: Hyphen. Switch workspace" }),
	).toBeDefined();

	// Service accounts name their workspace and its base path.
	await openAdmin("Service Accounts");
	await screen.findByRole("heading", { name: "Service Accounts" });
	const scope = await screen.findByText(/Service accounts in the/);
	expect(scope.textContent).toContain("Hyphen");
	expect(scope.textContent).not.toContain(defaultId);

	// Switching back to Default shows its environment model.
	fireEvent.click(
		screen.getByRole("button", { name: "Workspace: Hyphen. Switch workspace" }),
	);
	fireEvent.click(screen.getByRole("link", { name: /Default/ }));
	await screen.findByRole("button", {
		name: "Workspace: Default. Switch workspace",
	});
	expect(window.location.hash).toBe(`#/w/${defaultId}/admin/service-accounts`);
	expect(
		(await screen.findByText(/Service accounts in the/)).textContent,
	).toContain("Default");

	// The switcher's last link opens Admin's Workspaces tab.
	fireEvent.click(
		screen.getByRole("button", {
			name: "Workspace: Default. Switch workspace",
		}),
	);
	fireEvent.click(screen.getByRole("link", { name: "Manage workspaces" }));
	await screen.findByRole("heading", { name: "Workspaces" });
	expect(window.location.hash).toBe(`#/w/${defaultId}/admin/workspaces`);
	expect(
		screen
			.getByRole("tab", { name: "Workspaces" })
			.getAttribute("aria-selected"),
	).toBe("true");

	fireEvent.click(screen.getByRole("link", { name: "Gateway" }));
	expect(await screen.findByText("envstub/chat-model")).toBeDefined();
	expect(window.location.hash).toBe(`#/w/${defaultId}/models`);
});

it("adds a member to a workspace from Team and lists their access", async () => {
	const { url, token, defaultId } = await start("#/team");
	await screen.findByRole("heading", { name: "Team" });
	expect(window.location.hash).toBe(`#/w/${defaultId}/admin/team`);
	expect(
		screen.getByRole("tab", { name: "Team" }).getAttribute("aria-selected"),
	).toBe("true");
	const created = await fetch(`${url}/v1/workspaces`, {
		method: "POST",
		headers: {
			authorization: `Bearer ${token}`,
			"content-type": "application/json",
		},
		body: JSON.stringify({ name: "Film" }),
	});
	expect(created.status).toBe(201);
	fireEvent.click(await screen.findByRole("button", { name: "Add member" }));
	const form = within(screen.getByRole("region", { name: "Add a member" }));
	changeControl(form.getByLabelText("Email"), {
		target: { value: "grace@example.com" },
	});
	changeControl(form.getByLabelText("Name"), {
		target: { value: "Grace" },
	});
	// Members join the current workspace unless another is chosen.
	expect(form.getByLabelText("Workspace").textContent).not.toBe("");
	changeControl(form.getByLabelText("Workspace role"), {
		target: { value: "admin" },
	});
	for (const label of ["Initial password", "Confirm password"])
		changeControl(form.getByLabelText(label), {
			target: { value: PASSWORD },
		});
	fireEvent.click(form.getByRole("button", { name: "Add member" }));
	const members = within(
		await screen.findByRole("region", { name: "Members" }),
	);
	const row = (await members.findByText("Grace")).closest("tr");
	await waitFor(() => expect(row?.textContent).toContain("Default (Admin)"));
	expect(members.getByText("Founder").closest("tr")?.textContent).toContain(
		"All workspaces",
	);
});

it("shows what needs the owner in each workspace, without opening it", async () => {
	const { url, token, defaultId } = await start("#/workspaces");
	const headers = {
		authorization: `Bearer ${token}`,
		"content-type": "application/json",
	};
	const made = await fetch(`${url}/v1/workspaces`, {
		method: "POST",
		headers,
		body: JSON.stringify({ name: "Quiet" }),
	});
	const quiet = (await made.json()) as { id: string };
	// An invite waits for the whole team; the default workspace also has an
	// agent token that expires within a week.
	await fetch(`${url}/v1/team/invites`, {
		method: "POST",
		headers,
		body: JSON.stringify({ role: "member", ttlDays: 7 }),
	});
	await fetch(`${url}/v1/${defaultId}/agent-tokens`, {
		method: "POST",
		headers,
		body: JSON.stringify({
			name: "Alice",
			description: "",
			ttlDays: 7,
			permissions: ["mcp:read"],
		}),
	});
	fireEvent.click(await screen.findByRole("button", { name: "Refresh" }));
	const table = await screen.findByRole("region", { name: "All workspaces" });
	/** The row whose workspace name is `name` (the Default badge repeats it). */
	const row = async (name: string) =>
		[...table.querySelectorAll("tr")].find(
			(tr) => tr.querySelector("strong")?.textContent === name,
		) as HTMLElement;
	// The invite is the team's: listed once above the table, in no row.
	expect(
		(await screen.findByRole("list", { name: "For the whole team" }))
			.textContent,
	).toContain("1 invite link not used yet");
	await waitFor(async () =>
		expect((await row("Default")).textContent).toMatch(/Alice's token expires/),
	);
	expect((await row("Default")).textContent).not.toContain("invite");
	expect(
		within(await row("Default"))
			.getByRole("link", { name: /Alice's token expires/ })
			.getAttribute("href"),
	).toBe(`#/w/${defaultId}/dashboard`);
	await waitFor(async () =>
		expect((await row("Quiet")).textContent).toContain("Nothing"),
	);
	// Refresh reads what needs the owner again.
	await fetch(`${url}/v1/${quiet.id}/agent-tokens`, {
		method: "POST",
		headers,
		body: JSON.stringify({
			name: "Bob",
			description: "",
			ttlDays: 7,
			permissions: ["mcp:read"],
		}),
	});
	fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
	await waitFor(async () =>
		expect((await row("Quiet")).textContent).toMatch(/Bob's token expires/),
	);
	expect(quiet.id).toBeTruthy();
});

it("opens each former address on its Admin tab, and keeps the tab when the workspace cannot be opened", async () => {
	const { defaultId } = await start("#/api-tokens");
	await screen.findByText(/No service accounts yet/);
	const at = (tab: string) => `#/w/${defaultId}/admin/${tab}`;
	const shows = (address: string, tab: string) =>
		waitFor(() => {
			expect(window.location.hash).toBe(address);
			expect(
				screen.getByRole("tab", { name: tab }).getAttribute("aria-selected"),
			).toBe("true");
		});
	await shows(at("service-accounts"), "Service Accounts");
	for (const [former, tab, now] of [
		["#/team", "Team", at("team")],
		[`#/w/${defaultId}/team`, "Team", at("team")],
		["#/workspaces", "Workspaces", at("workspaces")],
		[`#/w/${defaultId}/workspaces`, "Workspaces", at("workspaces")],
		["#/agents", "Agents", at("agents")],
		[`#/w/${defaultId}/agents`, "Agents", at("agents")],
		["#/bots", "Agents", at("agents")],
		[`#/w/${defaultId}/bots`, "Agents", at("agents")],
		["#/agent-tokens", "Agents", at("agents")],
		[`#/w/${defaultId}/agent-tokens`, "Agents", at("agents")],
		["#/api-tokens", "Service Accounts", at("service-accounts")],
		[`#/w/${defaultId}/api-tokens`, "Service Accounts", at("service-accounts")],
		// Admin's own addresses, without a workspace or without a tab.
		["#/admin/team", "Team", at("team")],
		["#/admin/workspaces", "Workspaces", at("workspaces")],
		["#/admin/service-accounts", "Service Accounts", at("service-accounts")],
		["#/admin", "Agents", at("agents")],
		[`#/w/${defaultId}/admin/team`, "Team", at("team")],
		[`#/w/${defaultId}/admin`, "Agents", at("agents")],
		[`#/w/${defaultId}/admin/team`, "Team", at("team")],
		[`#/w/${defaultId}/admin/tokens`, "Agents", at("agents")],
	]) {
		window.location.hash = former;
		await shows(now, tab);
		expect(screen.queryByText(/That workspace isn't available/)).toBeNull();
		expect(screen.queryByText(/Only owners and admins can open/)).toBeNull();
	}
	// A workspace this person is not in: the tab is kept, an agent there is not.
	const other = "9b0a6d3e-58a1-4d0b-9d5a-0c1e2f3a4b5c";
	for (const [address, tab, now] of [
		[`#/w/${other}/admin/team`, "Team", at("team")],
		[`#/w/${other}/api-tokens`, "Service Accounts", at("service-accounts")],
		[`#/w/${other}/admin/agents/${other}`, "Agents", at("agents")],
		[`#/w/${other}/workspaces`, "Workspaces", at("workspaces")],
	]) {
		window.location.hash = address;
		await shows(now, tab);
		expect(
			screen.getByText("That workspace isn't available. Showing Default."),
		).toBeDefined();
	}
	expect(screen.queryByText("Agent not found")).toBeNull();
	// Navigating via the sidebar clears the unavailable-workspace banner.
	fireEvent.click(screen.getByRole("link", { name: "Gateway", exact: true }));
	await waitFor(() =>
		expect(window.location.hash).toBe(`#/w/${defaultId}/models`),
	);
	expect(screen.queryByText(/That workspace isn't available/)).toBeNull();
});
