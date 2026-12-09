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
import { changeControl, dropdownOptions, openAdmin } from "./controls.js";
import {
	defaultWorkspaceId,
	PASSWORD,
	routeToWorkspace,
	setUpOwner,
	stopServer,
} from "./session.js";

// The token lifecycle is one long flow against a real gateway. It takes about
// five seconds when the other test files run beside it.
vi.setConfig({ testTimeout: 30_000 });

const closers: Array<() => Promise<void>> = [];
afterEach(async () => {
	cleanup();
	clearCredential();
	for (const close of closers.splice(0)) await close();
	vi.unstubAllEnvs();
	window.history.replaceState(null, "", "/");
	window.localStorage.clear();
	window.sessionStorage.clear();
});
async function start({ signIn = true } = {}) {
	const server = createServer({
		config: { providers: [], corsOrigins: ["*"] },
		logger: false,
	});
	const url = await server.listen({ host: "127.0.0.1", port: 0 });
	closers.push(() => stopServer(server));
	vi.stubEnv("VITE_API_URL", url);
	const owner = await setUpOwner(url, { signIn });
	// Direct API calls below use pre-workspace paths for the default workspace.
	routeToWorkspace(server, await defaultWorkspaceId(url, owner));
	window.history.replaceState(null, "", "#/api-tokens");
	render(
		<StrictMode>
			<App />
		</StrictMode>,
	);
	return server;
}
const change = (label: string, value: string) =>
	changeControl(screen.getByLabelText(label), { target: { value } });

it("creates, edits, rolls with custom overlap, and revokes a token with a bottom action log", async () => {
	const server = await start();
	await screen.findByText(/No service accounts yet/);
	expect(window.location.hash).toMatch(
		/^#\/w\/[0-9a-f-]{36}\/admin\/service-accounts$/,
	);
	expect(
		screen.getByRole("link", { name: "Admin" }).getAttribute("aria-current"),
	).toBe("page");
	expect(
		screen
			.getByRole("tab", { name: "Service Accounts" })
			.getAttribute("aria-selected"),
	).toBe("true");
	expect(
		screen.getByRole("heading", { name: "Service Accounts" }),
	).toBeDefined();
	expect(screen.queryByRole("link", { name: "API Tokens" })).toBeNull();
	expect(screen.queryByText(/API token/i)).toBeNull();
	expect(
		screen.getByText(/Service accounts and action history are temporary/),
	).toBeDefined();
	fireEvent.click(
		screen.getByRole("button", { name: "Create service account", exact: true }),
	);
	const form = within(
		screen.getByRole("region", { name: "Create service account" }),
	);
	expect(
		(
			form.getByRole("button", {
				name: "Create service account",
			}) as HTMLButtonElement
		).disabled,
	).toBe(true);
	expect(
		dropdownOptions(screen.getByLabelText("TTL")).map(
			(option) => option.textContent,
		),
	).toEqual(["1 day", "7 days", "30 days", "180 days", "Never"]);
	change("Name", "Production");
	change("Description", "My gateway client");
	fireEvent.click(screen.getByRole("checkbox", { name: "Models: Read" }));
	change("TTL", "never");
	fireEvent.click(form.getByRole("button", { name: "Create service account" }));
	const first = (
		(await screen.findByLabelText(
			"New service account token",
		)) as HTMLTextAreaElement
	).value;
	expect(first).toMatch(/^aut_/);
	expect(JSON.stringify(window.localStorage)).not.toContain(first);
	expect(JSON.stringify(window.sessionStorage)).not.toContain(first);
	fireEvent.click(
		screen.getByRole("button", { name: "I’ve saved this token" }),
	);
	expect(screen.queryByLabelText("New service account token")).toBeNull();
	await screen.findByRole("button", { name: "Edit Production" });
	fireEvent.click(screen.getByRole("button", { name: "Edit Production" }));
	change("Name", "Production app");
	change("Description", "Updated client");
	fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
	await screen.findByText("Service account updated.");
	fireEvent.click(
		await screen.findByRole("button", { name: "Roll Production app" }),
	);
	change("New token TTL", "7");
	change("Keep previous token alive for", "custom");
	change("Overlap (hours)", "2");
	fireEvent.click(
		screen.getByRole("button", { name: "Roll token", exact: true }),
	);
	const second = (
		(await screen.findByLabelText(
			"New service account token",
		)) as HTMLTextAreaElement
	).value;
	expect(second).not.toBe(first);
	for (const secret of [first, second])
		expect(
			(
				await server.inject({
					url: "/v1/models",
					headers: { authorization: `Bearer ${secret}` },
				})
			).statusCode,
		).toBe(200);
	fireEvent.click(
		screen.getByRole("button", { name: "I’ve saved this token" }),
	);
	await waitFor(() =>
		expect(
			screen.getByRole("region", { name: "Your service accounts" }).textContent,
		).toContain("Previous"),
	);
	fireEvent.click(
		screen.getByRole("button", { name: "Revoke Production app" }),
	);
	fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
	expect(
		(
			await server.inject({
				url: "/v1/models",
				headers: { authorization: `Bearer ${second}` },
			})
		).statusCode,
	).toBe(200);
	fireEvent.click(
		screen.getByRole("button", { name: "Revoke Production app" }),
	);
	fireEvent.click(
		screen.getByRole("button", { name: "Revoke service account", exact: true }),
	);
	await screen.findByText("Service account revoked.");
	await waitFor(() =>
		expect(
			(
				screen.getByRole("button", {
					name: "Roll Production app",
				}) as HTMLButtonElement
			).disabled,
		).toBe(true),
	);
	for (const secret of [first, second])
		expect(
			(
				await server.inject({
					url: "/v1/models",
					headers: { authorization: `Bearer ${secret}` },
				})
			).statusCode,
		).toBe(401);
	const log = within(
		screen.getByRole("region", { name: "Service account action log" }),
	);
	for (const action of ["created", "updated", "rolled", "revoked"])
		expect(log.getByText(action)).toBeDefined();
	expect(
		screen.getByRole("region", { name: "Service account action log" })
			.nextElementSibling,
	).toBeNull();
	expect(
		screen.getByRole("region", { name: "Service account action log" })
			.textContent,
	).not.toContain(first);
	fireEvent.click(screen.getByRole("link", { name: "Gateway", exact: true }));
	await openAdmin("Service Accounts");
	await screen.findByRole("button", { name: "Roll Production app" });
	expect(screen.queryByLabelText("New service account token")).toBeNull();
});

it("requires sign-in, keeps passwords out of storage, and clears access on sign out", async () => {
	await start({ signIn: false });
	await screen.findByRole("heading", { name: "Sign in" });
	change("Email", "founder@example.com");
	change("Password", "not the password");
	fireEvent.click(screen.getByRole("button", { name: "Sign in" }));
	expect((await screen.findByRole("alert")).textContent).toBe(
		"Incorrect email or password.",
	);
	change("Password", PASSWORD);
	fireEvent.click(screen.getByRole("button", { name: "Sign in" }));
	await screen.findByText(/No service accounts yet/);
	expect(screen.queryByText(/Authentication is disabled/)).toBeNull();
	for (const storage of [window.localStorage, window.sessionStorage])
		expect(JSON.stringify(storage)).not.toContain(PASSWORD);
	fireEvent.click(screen.getByRole("link", { name: "Gateway", exact: true }));
	fireEvent.click(await screen.findByRole("tab", { name: "Routing" }));
	await screen.findByLabelText("Enable Auto routing");
	fireEvent.click(screen.getByRole("button", { name: /Account menu for/ }));
	fireEvent.click(screen.getByRole("button", { name: "Sign out" }));
	await screen.findByRole("heading", { name: "Sign in" });
	expect((screen.getByLabelText("Password") as HTMLInputElement).value).toBe(
		"",
	);
	expect(window.localStorage.getItem("autonomous.session")).toBeNull();
});

it("saves and edits resource permissions and enforces them on the issued credential", async () => {
	const server = await start();
	const permission = (label: string) =>
		screen.getByRole("checkbox", { name: label }) as HTMLInputElement;
	await screen.findByText(/No service accounts yet/);
	fireEvent.click(
		screen.getByRole("button", { name: "Create service account", exact: true }),
	);
	change("Name", "Observer");
	for (const checkbox of screen.getAllByRole("checkbox"))
		expect((checkbox as HTMLInputElement).checked).toBe(false);
	fireEvent.click(permission("Models: Read"));
	fireEvent.click(permission("Routing: Read"));
	fireEvent.click(permission("Telemetry: Read"));
	fireEvent.click(
		within(
			screen.getByRole("region", { name: "Create service account" }),
		).getByRole("button", { name: "Create service account" }),
	);
	const secret = (
		(await screen.findByLabelText(
			"New service account token",
		)) as HTMLTextAreaElement
	).value;
	const headers = { authorization: `Bearer ${secret}` };
	expect(
		(await server.inject({ url: "/v1/routing", headers })).statusCode,
	).toBe(200);
	expect(
		(await server.inject({ url: "/v1/telemetry/summary", headers })).statusCode,
	).toBe(200);
	expect(
		(
			await server.inject({
				method: "PUT",
				url: "/v1/failover",
				headers,
				payload: { enabled: false },
			})
		).statusCode,
	).toBe(403);
	expect(
		(
			await server.inject({
				method: "POST",
				url: "/v1/chat",
				headers,
				payload: {},
			})
		).statusCode,
	).toBe(403);
	fireEvent.click(
		screen.getByRole("button", { name: "I’ve saved this token" }),
	);
	await screen.findByText("Routing: Read");
	fireEvent.click(screen.getByRole("button", { name: "Edit Observer" }));
	expect(permission("Routing: Read").checked).toBe(true);
	expect(permission("Inference: Run").checked).toBe(false);
	fireEvent.click(permission("Routing: Edit"));
	expect(permission("Routing: Read").checked).toBe(true);
	expect(permission("Routing: Read").disabled).toBe(true);
	fireEvent.click(permission("Routing: Edit"));
	expect(permission("Routing: Read").checked).toBe(true);
	expect(permission("Routing: Read").disabled).toBe(false);
	fireEvent.click(permission("Routing: Edit"));
	fireEvent.click(permission("Telemetry: Read"));
	fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
	await screen.findByText("Service account updated.");
	expect(
		(
			await server.inject({
				method: "PUT",
				url: "/v1/failover",
				headers,
				payload: { enabled: false },
			})
		).statusCode,
	).toBe(200);
	expect(
		(await server.inject({ url: "/v1/routing", headers })).statusCode,
	).toBe(200);
	expect(
		(await server.inject({ url: "/v1/telemetry/summary", headers })).statusCode,
	).toBe(403);
	fireEvent.click(screen.getByRole("link", { name: "Gateway", exact: true }));
	await openAdmin("Service Accounts");
	await screen.findByText("Routing: Edit");
	fireEvent.click(screen.getByRole("button", { name: "Edit Observer" }));
	expect(permission("Routing: Edit").checked).toBe(true);
	expect(permission("Routing: Read").checked).toBe(true);
	expect(permission("Routing: Read").disabled).toBe(true);
	for (const label of ["Models: Read", "Routing: Edit", "Routing: Read"])
		fireEvent.click(permission(label));
	fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
	await screen.findByText("Service account updated.");
	expect((await server.inject({ url: "/v1/models", headers })).statusCode).toBe(
		403,
	);
	expect(
		(await server.inject({ url: "/v1/routing", headers })).statusCode,
	).toBe(403);
	await screen.findByRole("cell", { name: "None" });
});
