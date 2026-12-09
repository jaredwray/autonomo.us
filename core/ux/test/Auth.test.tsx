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

const closers: Array<() => Promise<void>> = [];
afterEach(async () => {
	cleanup();
	clearCredential();
	for (const close of closers.splice(0)) await close();
	vi.unstubAllEnvs();
	vi.restoreAllMocks();
	window.history.replaceState(null, "", "/");
	window.localStorage.clear();
});
async function start(setupToken?: string) {
	const server = createServer({
		config: { providers: [], corsOrigins: ["*"], setupToken },
		logger: false,
	});
	const url = await server.listen({ host: "127.0.0.1", port: 0 });
	closers.push(() => stopServer(server));
	vi.stubEnv("VITE_API_URL", url);
	return { server, url };
}
function renderApp() {
	return render(
		<StrictMode>
			<App />
		</StrictMode>,
	);
}
const change = (label: string, value: string) =>
	changeControl(screen.getByLabelText(label), { target: { value } });

it("defaults a fresh gateway to first-run setup and keeps the owner signed in", async () => {
	await start();
	window.history.replaceState(null, "", "#/models");
	const rendered = renderApp();
	expect(
		await screen.findByRole("heading", { name: "Create your account" }),
	).toBeDefined();
	expect(screen.queryByRole("navigation")).toBeNull();
	expect(
		screen.getByText(/accounts last only until the API restarts/),
	).toBeDefined();
	change("Your name", "Ada Lovelace");
	change("Email", "ada@example.com");
	change("Password", "short");
	change("Confirm password", "short");
	fireEvent.click(screen.getByRole("button", { name: "Create account" }));
	expect((await screen.findByRole("alert")).textContent).toBe(
		"Use at least 12 characters.",
	);
	change("Password", PASSWORD);
	change("Confirm password", `${PASSWORD}!`);
	fireEvent.click(screen.getByRole("button", { name: "Create account" }));
	expect((await screen.findByRole("alert")).textContent).toBe(
		"The passwords don't match.",
	);
	change("Confirm password", PASSWORD);
	fireEvent.click(screen.getByRole("button", { name: "Create account" }));

	// Setup lands on Admin's Team tab, signed in as the first owner.
	expect(await screen.findByRole("heading", { name: "Team" })).toBeDefined();
	expect(
		screen.getByRole("tab", { name: "Team" }).getAttribute("aria-selected"),
	).toBe("true");
	const members = within(screen.getByRole("region", { name: "Members" }));
	const row = (await members.findByText("Ada Lovelace")).closest("tr");
	// The address names the workspace once the session has listed it.
	await waitFor(() =>
		expect(window.location.hash).toMatch(/^#\/w\/[0-9a-f-]{36}\/admin\/team$/),
	);
	// The rewrite does not load Team again: the row read before it is still shown.
	expect(row?.isConnected).toBe(true);
	expect(row?.textContent).toContain("You");
	expect(row?.textContent).toContain("Owner");
	expect(row?.textContent).toContain("Created the gateway");
	expect(JSON.stringify(window.localStorage)).not.toContain(PASSWORD);
	expect(window.localStorage.getItem("autonomous.session")).toMatch(/^ses_/);

	// A reload keeps the session.
	rendered.unmount();
	renderApp();
	expect(await screen.findByRole("heading", { name: "Team" })).toBeDefined();
	expect(screen.getByText("ada@example.com")).toBeDefined();

	fireEvent.click(screen.getByRole("button", { name: /Account menu for/ }));
	fireEvent.click(screen.getByRole("button", { name: "Sign out" }));
	expect(await screen.findByRole("heading", { name: "Sign in" })).toBeDefined();
	expect(window.localStorage.getItem("autonomous.session")).toBeNull();
	change("Email", "ada@example.com");
	change("Password", "not my password");
	fireEvent.click(screen.getByRole("button", { name: "Sign in" }));
	expect((await screen.findByRole("alert")).textContent).toBe(
		"Incorrect email or password.",
	);
	expect((screen.getByLabelText("Password") as HTMLInputElement).value).toBe(
		"",
	);
	change("Password", PASSWORD);
	fireEvent.click(screen.getByRole("button", { name: "Sign in" }));
	expect(await screen.findByRole("heading", { name: "Team" })).toBeDefined();
});

it("asks for SETUP_TOKEN before setup when it is configured", async () => {
	await start("setup-secret");
	renderApp();
	expect(
		await screen.findByRole("heading", { name: "Welcome to autonomo.us" }),
	).toBeDefined();
	expect(screen.getByText("Step 1 of 2")).toBeDefined();
	change("Setup token", "wrong");
	fireEvent.click(screen.getByRole("button", { name: "Continue" }));
	expect((await screen.findByRole("alert")).textContent).toBe(
		"Enter the SETUP_TOKEN configured on the API.",
	);
	change("Setup token", "setup-secret");
	fireEvent.click(screen.getByRole("button", { name: "Continue" }));
	expect(
		await screen.findByRole("heading", { name: "Create your account" }),
	).toBeDefined();
	change("Your name", "Grace");
	change("Email", "grace@example.com");
	change("Password", PASSWORD);
	change("Confirm password", PASSWORD);
	fireEvent.click(screen.getByRole("button", { name: "Create account" }));
	expect(await screen.findByRole("heading", { name: "Team" })).toBeDefined();
	expect(JSON.stringify(window.localStorage)).not.toContain("setup-secret");
	expect(screen.queryByRole("button", { name: /Lock dashboard/ })).toBeNull();
});

/**
 * A memory-only test gateway can't hold data before setup, so the check the
 * setup token unlocks is replaced with one for a gateway that has some. Every
 * other request reaches the real server.
 */
function gatewayWithData(canClear: boolean) {
	const realFetch = globalThis.fetch;
	const bodies: unknown[] = [];
	vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
		const url = String(input instanceof Request ? input.url : input);
		if (url.endsWith("/v1/setup") && init?.body)
			bodies.push(JSON.parse(String(init.body)));
		const response = await realFetch(input, init);
		if (!url.endsWith("/v1/setup/token") || !response.ok) return response;
		return new Response(
			JSON.stringify({
				existing: {
					accounts: 2,
					invites: 0,
					connections: 1,
					tokens: 0,
					workspaces: 0,
					notes: 1,
					messages: 0,
					usageEvents: 1200,
				},
				canClear,
			}),
			{ status: 200, headers: { "content-type": "application/json" } },
		);
	});
	return bodies;
}

it("keeps existing data and adds an owner after the setup token", async () => {
	await start("setup-secret");
	const bodies = gatewayWithData(false);
	renderApp();
	await screen.findByLabelText("Setup token");
	change("Setup token", "setup-secret");
	fireEvent.click(screen.getByRole("button", { name: "Continue" }));
	expect(
		await screen.findByRole("heading", {
			name: "This gateway already has data",
		}),
	).toBeDefined();
	expect(screen.getByText("Step 2 of 3")).toBeDefined();
	expect(
		within(screen.getByRole("list"))
			.getAllByRole("listitem")
			.map((item) => item.textContent),
	).toEqual([
		"2 team accounts",
		"1 model connection",
		"1 Synapse note",
		"1,200 recorded requests",
	]);
	// Without MongoDB there is nothing setup could clear.
	expect(
		(
			screen.getByRole("radio", {
				name: /Delete it and start fresh/,
			}) as HTMLInputElement
		).disabled,
	).toBe(true);
	fireEvent.click(screen.getByRole("button", { name: "Continue" }));
	expect(
		await screen.findByRole("heading", { name: "Create an owner account" }),
	).toBeDefined();
	expect(screen.getByText("Step 3 of 3")).toBeDefined();
	change("Your name", "Grace");
	change("Email", "grace@example.com");
	change("Password", PASSWORD);
	change("Confirm password", PASSWORD);
	fireEvent.click(screen.getByRole("button", { name: "Create account" }));
	expect(await screen.findByRole("heading", { name: "Team" })).toBeDefined();
	expect(bodies).toEqual([
		expect.objectContaining({ email: "grace@example.com", data: "keep" }),
	]);
});

it("asks for confirmation before clearing data, and reports a refusal", async () => {
	await start("setup-secret");
	const bodies = gatewayWithData(true);
	renderApp();
	await screen.findByLabelText("Setup token");
	change("Setup token", "setup-secret");
	fireEvent.click(screen.getByRole("button", { name: "Continue" }));
	fireEvent.click(
		await screen.findByRole("radio", { name: /Delete it and start fresh/ }),
	);
	const next = screen.getByRole("button", { name: "Continue" });
	expect((next as HTMLButtonElement).disabled).toBe(true);
	fireEvent.click(
		screen.getByRole("checkbox", {
			name: "I understand this can't be undone.",
		}),
	);
	expect((next as HTMLButtonElement).disabled).toBe(false);
	fireEvent.click(next);
	expect(
		await screen.findByRole("heading", { name: "Create your account" }),
	).toBeDefined();
	// Back to the choice, and forward again.
	fireEvent.click(screen.getByRole("button", { name: "Back" }));
	expect(
		(await screen.findByRole("radio", {
			name: /Delete it and start fresh/,
		})) as HTMLInputElement,
	).toHaveProperty("checked", true);
	fireEvent.click(
		screen.getByRole("checkbox", {
			name: "I understand this can't be undone.",
		}),
	);
	fireEvent.click(screen.getByRole("button", { name: "Continue" }));
	await screen.findByLabelText("Your name");
	change("Your name", "Fresh");
	change("Email", "fresh@example.com");
	change("Password", PASSWORD);
	change("Confirm password", PASSWORD);
	fireEvent.click(
		screen.getByRole("button", { name: "Delete data and create account" }),
	);
	// This test gateway is memory-only, so the real server refuses to clear.
	expect((await screen.findByRole("alert")).textContent).toMatch(
		/Only a gateway with MongoDB can clear its data/,
	);
	expect(bodies).toEqual([
		expect.objectContaining({ email: "fresh@example.com", data: "clear" }),
	]);
});

it("invites a member with a one-time link that creates their account", async () => {
	const { url } = await start();
	await setUpOwner(url);
	window.history.replaceState(null, "", "#/team");
	renderApp();
	fireEvent.click(await screen.findByRole("button", { name: "Invite member" }));
	const form = within(
		screen.getByRole("region", { name: "Create an invite link" }),
	);
	changeControl(form.getByLabelText("Role"), {
		target: { value: "admin" },
	});
	fireEvent.click(form.getByRole("button", { name: "Create link" }));
	const link = (
		(await screen.findByLabelText("Invite link")) as HTMLTextAreaElement
	).value;
	expect(link).toMatch(/#\/invite\/inv_[0-9a-f-]{36}_[\w-]{43}$/);
	fireEvent.click(screen.getByRole("button", { name: "Done" }));
	const invites = within(screen.getByRole("region", { name: "Invite links" }));
	await waitFor(() =>
		expect(invites.getByText("pending").closest("tr")?.textContent).toContain(
			"Admin",
		),
	);
	expect(document.body.textContent).not.toContain(link.split("/").at(-1));

	// The invitee opens the link in a fresh browser.
	fireEvent.click(screen.getByRole("button", { name: /Account menu for/ }));
	fireEvent.click(screen.getByRole("button", { name: "Sign out" }));
	await screen.findByRole("heading", { name: "Sign in" });
	cleanup();
	window.history.replaceState(null, "", link.slice(link.indexOf("#")));
	renderApp();
	expect(
		await screen.findByRole("heading", { name: "Join your team" }),
	).toBeDefined();
	await screen.findByLabelText("Your name (optional)");
	expect(
		screen.getByRole("region", { name: "Join your team" }).textContent,
	).toContain("Founder invited you to join as Admin");
	change("Your name (optional)", "Grace Hopper");
	change("Email", "founder@example.com");
	change("Password", PASSWORD);
	change("Confirm password", PASSWORD);
	fireEvent.click(screen.getByRole("button", { name: "Join team" }));
	expect((await screen.findByRole("alert")).textContent).toBe(
		"A team member with this email already exists.",
	);
	change("Email", "grace@example.com");
	fireEvent.click(screen.getByRole("button", { name: "Join team" }));
	expect(
		await screen.findByRole("heading", { name: "Dashboard" }),
	).toBeDefined();
	// Workspace views always name their workspace in the URL.
	expect(window.location.hash).toMatch(/^#\/w\/[0-9a-f-]{36}\/dashboard$/);
	await openAdmin("Team");
	const row = (
		await within(
			await screen.findByRole("region", { name: "Members" }),
		).findByText("Grace Hopper")
	).closest("tr");
	expect(row?.textContent).toContain("You");
	expect(row?.textContent).toContain("Admin");
	expect(row?.textContent).toContain("Invited by Founder");

	// The link works once.
	cleanup();
	window.history.replaceState(null, "", link.slice(link.indexOf("#")));
	renderApp();
	expect(
		await screen.findByRole("heading", { name: "Invite unavailable" }),
	).toBeDefined();
	fireEvent.click(screen.getByRole("button", { name: "Go to sign in" }));
	expect(
		await screen.findByRole("heading", { name: "Dashboard" }),
	).toBeDefined();
});

it("shows a replacement invite after an invalid link in the same tab", async () => {
	const { server, url } = await start();
	const owner = await setUpOwner(url, { signIn: false });
	const { token } = (
		await server.inject({
			method: "POST",
			url: "/v1/team/invites",
			headers: { authorization: `Bearer ${owner}` },
			payload: { role: "member", ttlDays: 1 },
		})
	).json();
	window.history.replaceState(null, "", "#/invite/inv_not-a-real-token");
	renderApp();
	expect(
		await screen.findByRole("heading", { name: "Invite unavailable" }),
	).toBeDefined();
	window.location.hash = `#/invite/${token}`;
	expect(
		await screen.findByRole("heading", { name: "Join your team" }),
	).toBeDefined();
	expect(await screen.findByLabelText("Your name (optional)")).toBeDefined();
	expect(screen.queryByRole("alert")).toBeNull();
});

it("adds, edits, resets, and removes members and changes your own password", async () => {
	const { server, url } = await start();
	await setUpOwner(url);
	window.history.replaceState(null, "", "#/team");
	renderApp();
	fireEvent.click(await screen.findByRole("button", { name: "Add member" }));
	let form = within(screen.getByRole("region", { name: "Add a member" }));
	changeControl(form.getByLabelText("Email"), {
		target: { value: "linus@example.com" },
	});
	changeControl(form.getByLabelText("Name"), { target: { value: "Linus" } });
	changeControl(form.getByLabelText("Initial password"), {
		target: { value: PASSWORD },
	});
	changeControl(form.getByLabelText("Confirm password"), {
		target: { value: PASSWORD },
	});
	fireEvent.click(form.getByRole("button", { name: "Add member" }));
	expect((await screen.findByRole("status")).textContent).toContain(
		"Linus was added.",
	);
	const members = within(screen.getByRole("region", { name: "Members" }));
	expect(
		(await members.findByText("Linus")).closest("tr")?.textContent,
	).toContain("Added by Founder");

	fireEvent.click(screen.getByRole("button", { name: "Edit Linus" }));
	form = within(screen.getByRole("region", { name: "Edit Linus" }));
	changeControl(form.getByLabelText("Role"), {
		target: { value: "admin" },
	});
	fireEvent.click(form.getByRole("button", { name: "Save changes" }));
	await screen.findByText("Member updated.");
	await waitFor(() =>
		expect(members.getByText("Linus").closest("tr")?.textContent).toContain(
			"Admin",
		),
	);

	fireEvent.click(
		screen.getByRole("button", { name: "Reset password for Linus" }),
	);
	form = within(
		screen.getByRole("region", { name: "Reset password for Linus" }),
	);
	changeControl(form.getByLabelText("New password"), {
		target: { value: "a reset passphrase" },
	});
	changeControl(form.getByLabelText("Confirm password"), {
		target: { value: "a reset passphrase" },
	});
	fireEvent.click(form.getByRole("button", { name: "Reset password" }));
	await screen.findByText(/Password reset for Linus/);
	const signIn = await server.inject({
		method: "POST",
		url: "/v1/auth/session",
		payload: { email: "linus@example.com", password: "a reset passphrase" },
	});
	expect(signIn.statusCode).toBe(201);

	fireEvent.click(screen.getByRole("button", { name: "Remove Linus" }));
	form = within(screen.getByRole("region", { name: "Remove Linus" }));
	fireEvent.click(form.getByRole("button", { name: "Remove member" }));
	await screen.findByText("Linus was removed.");
	await waitFor(() => expect(members.queryByText("Linus")).toBeNull());
	// The owner cannot remove or reset themselves from the table.
	expect(screen.queryByRole("button", { name: "Remove Founder" })).toBeNull();

	fireEvent.click(screen.getByRole("button", { name: "Change password" }));
	form = within(screen.getByRole("region", { name: "Change your password" }));
	changeControl(form.getByLabelText("Current password"), {
		target: { value: "wrong password" },
	});
	changeControl(form.getByLabelText("New password"), {
		target: { value: "my new passphrase" },
	});
	changeControl(form.getByLabelText("Confirm password"), {
		target: { value: "my new passphrase" },
	});
	fireEvent.click(form.getByRole("button", { name: "Change password" }));
	expect((await form.findByRole("alert")).textContent).toBe(
		"Your current password is incorrect.",
	);
	changeControl(form.getByLabelText("Current password"), {
		target: { value: PASSWORD },
	});
	fireEvent.click(form.getByRole("button", { name: "Change password" }));
	await screen.findByText(/Password changed/);
	expect(
		(
			await server.inject({
				method: "POST",
				url: "/v1/auth/session",
				payload: {
					email: "founder@example.com",
					password: "my new passphrase",
				},
			})
		).statusCode,
	).toBe(201);
});

it("shows members a read-only team and sends signed-out users back to sign in", async () => {
	const { server, url } = await start();
	const owner = await setUpOwner(url, { signIn: false });
	await server.inject({
		method: "POST",
		url: "/v1/team",
		headers: { authorization: `Bearer ${owner}` },
		payload: {
			email: "member@example.com",
			name: "Member",
			role: "member",
			password: PASSWORD,
		},
	});
	window.history.replaceState(null, "", "#/team");
	renderApp();
	await screen.findByRole("heading", { name: "Sign in" });
	change("Email", "member@example.com");
	change("Password", PASSWORD);
	fireEvent.click(screen.getByRole("button", { name: "Sign in" }));
	expect(await screen.findByRole("heading", { name: "Team" })).toBeDefined();
	expect(
		await screen.findByText("Only owners and admins can change the team."),
	).toBeDefined();
	expect(screen.queryByRole("button", { name: "Invite member" })).toBeNull();
	expect(screen.queryByRole("button", { name: "Add member" })).toBeNull();
	expect(screen.queryByRole("button", { name: "Edit Founder" })).toBeNull();
	expect(screen.getByRole("button", { name: "Change password" })).toBeDefined();
	// The old Team link opens Admin's Team tab. This member is in no
	// workspace, so the address names none.
	expect(window.location.hash).toBe("#/admin/team");
	expect(
		screen.getByRole("link", { name: "Admin" }).getAttribute("aria-current"),
	).toBe("page");
	// With no workspace, Admin has only the tabs about the whole gateway.
	expect(screen.getAllByRole("tab").map((tab) => tab.textContent)).toEqual([
		"Team",
		"Workspaces",
	]);
	for (const name of ["API Tokens", "Agents", "Team", "Workspaces"])
		expect(screen.queryByRole("link", { name })).toBeNull();
	// A link to a tab that needs a workspace opens Team and says why.
	for (const former of ["#/api-tokens", "#/agents"]) {
		window.location.hash = former;
		expect(
			await screen.findByText(
				"You don't have access to a workspace yet. Ask an owner or admin to add you to one.",
			),
		).toBeDefined();
		expect(
			screen.getByRole("tab", { name: "Team" }).getAttribute("aria-selected"),
		).toBe("true");
		await waitFor(() => expect(window.location.hash).toBe("#/admin/team"));
		fireEvent.click(screen.getByRole("tab", { name: "Workspaces" }));
		await screen.findByRole("heading", { name: "Workspaces" });
		expect(window.location.hash).toBe("#/admin/workspaces");
		expect(screen.queryByText(/You don't have access/)).toBeNull();
	}
	// An Admin link that names a workspace drops the unavailable workspace id.
	window.location.hash = "#/w/9b0a6d3e-58a1-4d0b-9d5a-0c1e2f3a4b5c/admin/team";
	await waitFor(() => expect(window.location.hash).toBe("#/admin/team"));
	await screen.findByRole("heading", { name: "Team" });

	// Removing the member ends their session on the next request.
	const team = (
		await server.inject({
			url: "/v1/team",
			headers: { authorization: `Bearer ${owner}` },
		})
	).json();
	const member = team.members.find(
		(item: { email: string }) => item.email === "member@example.com",
	);
	await server.inject({
		method: "DELETE",
		url: `/v1/team/${member.id}`,
		headers: { authorization: `Bearer ${owner}` },
	});
	fireEvent.click(await screen.findByRole("button", { name: "Refresh" }));
	expect(await screen.findByRole("heading", { name: "Sign in" })).toBeDefined();
});

it("gives members Admin without Service Accounts, and opens Agents for a link to them", async () => {
	const { server, url } = await start();
	const owner = await setUpOwner(url, { signIn: false });
	const workspaceId = await defaultWorkspaceId(url, owner);
	const added = await server.inject({
		method: "POST",
		url: "/v1/team",
		headers: { authorization: `Bearer ${owner}` },
		payload: {
			email: "member@example.com",
			name: "Member",
			role: "member",
			password: PASSWORD,
			workspace: { workspaceId, role: "member" },
		},
	});
	expect(added.statusCode, added.body).toBe(201);
	// The link from when Service Accounts was the API Tokens view.
	window.history.replaceState(null, "", "#/api-tokens");
	renderApp();
	await screen.findByRole("heading", { name: "Sign in" });
	change("Email", "member@example.com");
	change("Password", PASSWORD);
	fireEvent.click(screen.getByRole("button", { name: "Sign in" }));
	expect(await screen.findByRole("heading", { name: "Agents" })).toBeDefined();
	expect(
		screen.getByText(
			"Only owners and admins can open Service Accounts. Showing Agents.",
		),
	).toBeDefined();
	expect(window.location.hash).toBe(`#/w/${workspaceId}/admin/agents`);
	expect(
		screen.getByRole("link", { name: "Admin" }).getAttribute("aria-current"),
	).toBe("page");
	expect(screen.getAllByRole("tab").map((tab) => tab.textContent)).toEqual([
		"Agents",
		"Team",
		"Workspaces",
	]);
	expect(
		screen.getByRole("tab", { name: "Agents" }).getAttribute("aria-selected"),
	).toBe("true");
	expect(screen.queryByText(/No service accounts yet/)).toBeNull();
	// The new address is refused the same way, in a workspace or not.
	for (const address of [
		`#/w/${workspaceId}/admin/service-accounts`,
		"#/admin/service-accounts",
		`#/w/${workspaceId}/api-tokens`,
	]) {
		fireEvent.click(screen.getByRole("tab", { name: "Team" }));
		await screen.findByRole("heading", { name: "Team" });
		expect(screen.queryByText(/Only owners and admins can open/)).toBeNull();
		window.location.hash = address;
		await screen.findByText(
			"Only owners and admins can open Service Accounts. Showing Agents.",
		);
		await waitFor(() =>
			expect(window.location.hash).toBe(`#/w/${workspaceId}/admin/agents`),
		);
	}
});

it("explains when the gateway cannot be reached and retries", async () => {
	vi.stubEnv("VITE_API_URL", "http://127.0.0.1:9");
	renderApp();
	expect(
		await screen.findByRole("heading", { name: "Can't reach the gateway" }),
	).toBeDefined();
	expect(screen.getByRole("alert").textContent).toBe(
		"The gateway API could not be reached.",
	);
	const { url } = await start();
	vi.stubEnv("VITE_API_URL", url);
	fireEvent.click(screen.getByRole("button", { name: "Retry" }));
	expect(
		await screen.findByRole("heading", { name: "Create your account" }),
	).toBeDefined();
});
