import {
	type ApiConfig,
	createServer,
	TelemetryService,
} from "@autonomo.us/server";
import {
	cleanup,
	fireEvent,
	render,
	screen,
	waitFor,
	within,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { App } from "../src/App.js";
import { clearCredential } from "../src/api.js";
import { changeControl } from "./controls.js";
import { defaultWorkspaceId, setUpOwner, stopServer } from "./session.js";

// The dashboard renders against a real gateway API server (no fetch mocks):
// each test boots @autonomo.us/server on an ephemeral port, completes first-run
// setup as the owner, seeds telemetry through the public TelemetryService API,
// and points VITE_API_URL at it.

const BASE_CONFIG: ApiConfig = {
	providers: [
		{
			kind: "openai-compatible",
			name: "local",
			baseURL: "http://127.0.0.1:9/v1",
			models: ["llama3.3", "qwen3"],
		},
	],
	corsOrigins: ["*"],
};

type RunningApp = {
	telemetry: TelemetryService;
	url: string;
	/** Headers for direct API calls as the signed-in owner. */
	headers: Record<string, string>;
	/** The default workspace, where these suites run. */
	workspaceId: string;
	close(): Promise<void>;
};

const running: RunningApp[] = [];

async function startApp(config: ApiConfig = BASE_CONFIG): Promise<RunningApp> {
	const telemetry = new TelemetryService();
	const server = createServer({ config, telemetry, logger: false });
	const url = await server.listen({ port: 0, host: "127.0.0.1" });
	vi.stubEnv("VITE_API_URL", url);
	const app: RunningApp = {
		telemetry,
		url,
		headers: {},
		workspaceId: "",
		close: () => stopServer(server),
	};
	running.push(app);
	const token = await setUpOwner(url);
	app.headers = { authorization: `Bearer ${token}` };
	app.workspaceId = await defaultWorkspaceId(url, token);
	return app;
}

function seedTraffic(telemetry: TelemetryService) {
	telemetry.recordChat({
		model: "local/llama3.3",
		provider: "local",
		usage: { promptTokens: 60000, completionTokens: 20000, totalTokens: 80000 },
		latencyMs: 100,
	});
	telemetry.recordChat({
		model: "local/qwen3",
		provider: "local",
		usage: { promptTokens: 60000, completionTokens: 20000, totalTokens: 80000 },
		latencyMs: 184,
	});
	telemetry.recordChat({
		model: "local/llama3.3",
		provider: "local",
		usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
		latencyMs: 40,
		error: "connection refused",
	});
}

/** Opens the dashboard's Usage tab, where the full analytics are. */
async function openUsage() {
	fireEvent.click(await screen.findByRole("tab", { name: "Usage" }));
}

describe("App", () => {
	it("adds a second connection of the same provider and reuses only the selected connection", async () => {
		const app = await startApp({
			...BASE_CONFIG,
			providers: [
				{
					kind: "openai",
					name: "openai",
					apiKey: "default-secret",
					models: ["gpt-test"],
				},
			],
		});
		window.history.replaceState(null, "", "#/models");
		render(<App />);
		await screen.findByText("openai/gpt-test");
		fireEvent.click(screen.getByRole("button", { name: "Add model" }));
		changeControl(screen.getByLabelText("Provider"), {
			target: { value: "openai" },
		});
		expect(screen.getByLabelText("Connection").textContent).toBe("openai");
		changeControl(screen.getByLabelText("Connection"), {
			target: { value: "" },
		});
		changeControl(screen.getByLabelText("Connection name"), {
			target: { value: "openai-work" },
		});
		changeControl(screen.getByLabelText("Model"), {
			target: { value: "gpt-test" },
		});
		const submit = () =>
			within(screen.getByRole("region", { name: "Add a model" })).getByRole(
				"button",
				{ name: "Add model" },
			);
		expect((submit() as HTMLButtonElement).disabled).toBe(true);
		changeControl(screen.getByLabelText("API key"), {
			target: { value: "work-secret" },
		});
		fireEvent.click(submit());
		await screen.findByText("openai-work/gpt-test is now active.");
		await waitFor(() =>
			expect(screen.getByRole("button", { name: "Refresh" })).toBeDefined(),
		);
		expect(screen.getByText("openai/gpt-test")).toBeDefined();
		fireEvent.click(screen.getByRole("button", { name: "Add model" }));
		changeControl(screen.getByLabelText("Provider"), {
			target: { value: "openai" },
		});
		changeControl(screen.getByLabelText("Connection"), {
			target: { value: "openai-work" },
		});
		expect((screen.getByLabelText(/API key/) as HTMLInputElement).value).toBe(
			"",
		);
		changeControl(screen.getByLabelText("Model"), {
			target: { value: "second-model" },
		});
		fireEvent.click(submit());
		await screen.findByText("openai-work/second-model is now active.");
		await waitFor(() =>
			expect(screen.getByRole("button", { name: "Refresh" })).toBeDefined(),
		);
		const models = await (
			await fetch(`${app.url}/v1/${app.workspaceId}/models`, {
				headers: app.headers,
			})
		).json();
		expect(models.models.map((item: { id: string }) => item.id)).toEqual([
			"openai/gpt-test",
			"openai-work/gpt-test",
			"openai-work/second-model",
		]);
		changeControl(screen.getByRole("searchbox"), {
			target: { value: "openai-work" },
		});
		expect(screen.queryByText("openai/gpt-test")).toBeNull();
		expect(screen.getByText("openai-work/gpt-test")).toBeDefined();
		expect(JSON.stringify(window.localStorage)).not.toContain("work-secret");
	});
	afterEach(async () => {
		cleanup();
		clearCredential();
		window.history.replaceState(null, "", "/");
		window.localStorage.clear();
		vi.unstubAllEnvs();
		vi.restoreAllMocks();
		while (running.length > 0) {
			await running.pop()?.close();
		}
	});

	it("renders the dashboard heading, brand, overview, and gateway health", async () => {
		await startApp();
		render(<App />);
		expect(
			await screen.findByRole("heading", { name: "Dashboard" }),
		).toBeDefined();
		expect(
			screen.getByRole("link", { name: "autonomo.us home" }),
		).toBeDefined();
		const needs = await screen.findByRole("region", { name: "Needs you" });
		expect(needs.textContent).toContain("Nothing needs you.");
		// These suites run without MongoDB, and the header says so.
		expect(await screen.findByText("Not saved to a database")).toBeDefined();
		expect(
			screen
				.getByRole("tab", { name: "Overview" })
				.getAttribute("aria-selected"),
		).toBe("true");
	});

	it("counts proposals and expiring agents in the sidebar and the overview", async () => {
		const app = await startApp();
		const base = `${app.url}/v1/${app.workspaceId}`;
		const created = await fetch(`${base}/agent-tokens`, {
			method: "POST",
			headers: { ...app.headers, "content-type": "application/json" },
			body: JSON.stringify({
				name: "Alice",
				description: "",
				ttlDays: 7,
				permissions: ["mcp:read", "mcp:call"],
			}),
		});
		const { secret } = (await created.json()) as { secret: string };
		const proposed = await fetch(`${app.url}/mcp`, {
			method: "POST",
			headers: {
				"content-type": "application/json",
				authorization: `Bearer ${secret}`,
			},
			body: JSON.stringify({
				jsonrpc: "2.0",
				id: 1,
				method: "tools/call",
				params: {
					name: "synapse_propose",
					arguments: {
						action: "create",
						title: "Tone checklist",
						body: "Short sentences.",
						reason: "Agents keep asking.",
					},
				},
			}),
		});
		expect(proposed.status).toBe(200);
		render(<App />);
		const needs = await screen.findByRole("region", { name: "Needs you" });
		await waitFor(() =>
			expect(needs.textContent).toContain("1 Synapse proposal to review"),
		);
		expect(needs.textContent).toMatch(/Alice's token expires/);
		expect(
			within(needs)
				.getByRole("link", { name: /Synapse proposal to review/ })
				.getAttribute("href"),
		).toBe(`#/w/${app.workspaceId}/synapse/proposals`);
		const synapse = screen.getByRole("link", { name: "Synapse" });
		await waitFor(() =>
			expect(synapse.textContent).toContain("1 Synapse proposal to review"),
		);
		const agents = screen.getByRole("region", { name: "Agents" });
		expect(within(agents).getByRole("link", { name: "Alice" })).toBeDefined();
	});

	it("collapses navigation, keeps accessible icon links, and remembers the preference", async () => {
		await startApp();
		const rendered = render(<App />);
		fireEvent.click(
			await screen.findByRole("button", { name: "Collapse sidebar" }),
		);
		expect(
			screen
				.getByRole("button", { name: "Expand sidebar" })
				.getAttribute("aria-expanded"),
		).toBe("false");
		expect(
			screen.getByRole("link", { name: "Gateway" }).querySelector("svg"),
		).not.toBeNull();
		expect(window.localStorage.getItem("autonomous.sidebar.collapsed")).toBe(
			"true",
		);
		rendered.unmount();
		render(<App />);
		expect(
			await screen.findByRole("button", { name: "Expand sidebar" }),
		).toBeDefined();
		fireEvent.click(screen.getByRole("link", { name: "Gateway" }));
		expect(
			await screen.findByRole("heading", { name: "Models" }),
		).toBeDefined();
		expect(
			screen
				.getByRole("link", { name: "Gateway" })
				.getAttribute("aria-current"),
		).toBe("page");
		fireEvent.click(screen.getByRole("link", { name: "Dashboard" }));
		expect(
			await screen.findByRole("heading", { name: "Dashboard" }),
		).toBeDefined();
	});

	it("opens profile settings from the account menu and dismisses it with Escape", async () => {
		await startApp();
		render(<App />);
		const account = await screen.findByRole("button", {
			name: /Account menu for/,
		});
		expect(screen.queryByRole("button", { name: "Sign out" })).toBeNull();
		fireEvent.click(account);
		expect(screen.getByRole("button", { name: "Sign out" })).toBeDefined();
		fireEvent.keyDown(document, { key: "Escape" });
		expect(screen.queryByRole("link", { name: "Profile settings" })).toBeNull();
		fireEvent.click(account);
		fireEvent.click(screen.getByRole("link", { name: "Profile settings" }));
		expect(
			await screen.findByRole("heading", { name: "Profile settings" }),
		).toBeDefined();
		expect(
			screen.getByText("founder@example.com", { selector: "dd" }),
		).toBeDefined();
		expect(screen.getByLabelText("Current password")).toBeDefined();
		expect(account.getAttribute("aria-expanded")).toBe("false");
	});

	it("opens the Models deep link and filters active models", async () => {
		await startApp();
		window.history.replaceState(null, "", "#/models");
		render(<App />);
		expect(await screen.findByText("local/llama3.3")).toBeDefined();
		changeControl(screen.getByRole("searchbox"), {
			target: { value: "qwen" },
		});
		expect(screen.getByText("local/qwen3")).toBeDefined();
		expect(screen.queryByText("local/llama3.3")).toBeNull();
		changeControl(screen.getByRole("searchbox"), {
			target: { value: "missing" },
		});
		expect(screen.getByText("No matching models")).toBeDefined();
		fireEvent.click(screen.getByRole("button", { name: "Clear search" }));
		expect(screen.getByText("local/llama3.3")).toBeDefined();
	});

	for (const provider of [
		"google",
		"xai",
		"openai",
		"groq",
		"mistral",
		"deepseek",
		"openrouter",
		"cloudflare",
		"typesafe",
	]) {
		it(`adds a ${provider} model through the real API and reuses the saved key`, async () => {
			const app = await startApp({ ...BASE_CONFIG, providers: [] });
			window.history.replaceState(null, "", "#/models");
			render(<App />);
			expect(await screen.findByText("No active models yet")).toBeDefined();
			fireEvent.click(
				screen.getByRole("button", { name: "Add your first model" }),
			);
			changeControl(screen.getByLabelText("Provider"), {
				target: { value: provider },
			});
			changeControl(screen.getByLabelText("Model"), {
				target: { value: "test-model" },
			});
			if (provider === "cloudflare")
				changeControl(screen.getByLabelText("Cloudflare Account ID"), {
					target: { value: "a".repeat(32) },
				});
			changeControl(
				screen.getByLabelText(
					provider === "cloudflare" ? "API token" : "API key",
				),
				{
					target: { value: "test-secret-key" },
				},
			);
			fireEvent.click(
				within(screen.getByRole("region", { name: "Add a model" })).getByRole(
					"button",
					{ name: "Add model" },
				),
			);
			expect(
				await screen.findByText(`${provider}/test-model is now active.`),
			).toBeDefined();
			expect(screen.getByText(`${provider}/test-model`)).toBeDefined();
			await waitFor(() =>
				expect(screen.getByRole("button", { name: "Refresh" })).toBeDefined(),
			);
			fireEvent.click(screen.getByRole("button", { name: "Add model" }));
			changeControl(screen.getByLabelText("Provider"), {
				target: { value: provider },
			});
			expect(
				(screen.getByLabelText(/API (key|token)/) as HTMLInputElement).value,
			).toBe("");
			changeControl(screen.getByLabelText("Model"), {
				target: { value: "second-model" },
			});
			fireEvent.click(
				within(screen.getByRole("region", { name: "Add a model" })).getByRole(
					"button",
					{ name: "Add model" },
				),
			);
			expect(
				await screen.findByText(`${provider}/second-model is now active.`),
			).toBeDefined();
			const response = await fetch(`${app.url}/v1/${app.workspaceId}/models`, {
				headers: app.headers,
			});
			const text = await response.text();
			expect(text).toContain(`${provider}/second-model`);
			expect(text).not.toContain("test-secret-key");
			expect(JSON.stringify(window.localStorage)).not.toContain(
				"test-secret-key",
			);
		});
	}

	it("renders usage, reliability and estimated spending without configuration controls", async () => {
		const app = await startApp();
		seedTraffic(app.telemetry);
		render(<App />);
		await openUsage();
		const totals = await screen.findByRole("region", { name: "Usage totals" });
		expect(within(totals).getByText("160K")).toBeDefined();
		expect(within(totals).getByText("142 ms")).toBeDefined();
		expect(within(totals).getByText("66.7%")).toBeDefined();
		expect(
			within(totals).getByText("120K prompt · 40K completion"),
		).toBeDefined();
		expect(
			within(totals).getByText("0 of 3 calls priced · partial"),
		).toBeDefined();
		expect(
			screen.getByRole("heading", { name: "Users & callers" }),
		).toBeDefined();
		expect(screen.queryByText("Failover policy")).toBeNull();
		expect(screen.queryByText("Available models")).toBeNull();
		expect(screen.queryByLabelText("Enable failover")).toBeNull();
	});

	it("filters every breakdown by model and caller, then clears the filters", async () => {
		const app = await startApp();
		seedTraffic(app.telemetry);
		app.telemetry.recordChat({
			model: "local/qwen3",
			provider: "local",
			agentId: "support-agent",
			usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15 },
			latencyMs: 20,
		});
		render(<App />);
		await openUsage();
		await screen.findByRole("region", { name: "Usage totals" });
		changeControl(screen.getByLabelText("Caller"), {
			target: { value: "agent:support-agent" },
		});
		await waitFor(() =>
			expect(
				screen.getByRole("region", { name: "Usage totals" }).textContent,
			).toContain("15"),
		);
		expect(
			screen.getByRole("region", { name: "Usage by model" }).textContent,
		).not.toContain("local/llama3.3");
		fireEvent.click(screen.getByRole("button", { name: "Clear filters" }));
		await waitFor(() =>
			expect(
				screen.getByRole("region", { name: "Usage by model" }).textContent,
			).toContain("local/llama3.3"),
		);
		changeControl(screen.getByLabelText("Model"), {
			target: { value: "local/llama3.3" },
		});
		await waitFor(() =>
			expect(
				screen.getByRole("region", { name: "Usage totals" }).textContent,
			).toContain("80K"),
		);
		expect(
			screen.getByRole("region", { name: "Usage by model" }).textContent,
		).not.toContain("local/qwen3");
	});

	it("uses date ranges to include older retained events and supports chart metrics", async () => {
		const app = await startApp();
		app.telemetry.record({
			id: "old",
			type: "gateway.chat",
			timestamp: new Date(Date.now() - 3 * 86400000).toISOString(),
			agentId: "older-agent",
			data: {
				model: "local/old-model",
				provider: "local",
				promptTokens: 50,
				completionTokens: 10,
				totalTokens: 60,
				latencyMs: 10,
			},
		});
		render(<App />);
		await openUsage();
		await screen.findByRole("heading", { name: "No activity in this period" });
		changeControl(screen.getByLabelText("Period"), {
			target: { value: "7d" },
		});
		await waitFor(() =>
			expect(
				screen.getByRole("region", { name: "Usage by model" }).textContent,
			).toContain("local/old-model"),
		);
		fireEvent.click(screen.getByRole("button", { name: "Spend", exact: true }));
		expect(
			screen
				.getByRole("button", { name: "Spend", exact: true })
				.getAttribute("aria-pressed"),
		).toBe("true");
		expect(screen.getByText(/Unpriced calls are excluded/)).toBeDefined();
	});

	it("shows unknown costs separately from genuinely free model calls", async () => {
		const app = await startApp();
		app.telemetry.setPricingResolver((model) =>
			model === "local/llama3.3" ? { input: 0, output: 0 } : undefined,
		);
		seedTraffic(app.telemetry);
		render(<App />);
		await openUsage();
		const models = await screen.findByRole("region", {
			name: "Usage by model",
		});
		const free = within(models)
			.getByRole("button", { name: "local/llama3.3" })
			.closest("tr");
		const unknown = within(models)
			.getByRole("button", { name: "local/qwen3" })
			.closest("tr");
		expect(free?.textContent).toContain("$0.00");
		expect(unknown?.textContent).toContain("1 unpriced");
	});

	it("shows a retryable error without inventing zero usage when analytics fail", async () => {
		const app = await startApp();
		// Sign-in works, but every analytics report fails on the server.
		app.telemetry.analytics = async () => {
			throw new Error("analytics store unavailable");
		};
		render(<App />);
		await openUsage();
		expect(await screen.findByText("Analytics unavailable")).toBeDefined();
		expect(screen.getByRole("alert").textContent).toContain(
			"No report is available",
		);
		expect(screen.queryByRole("region", { name: "Usage totals" })).toBeNull();
		expect(screen.getByRole("button", { name: "Retry" })).toBeDefined();
	});

	it("counts site requests on Admin in the sidebar and on its Agents tab", async () => {
		const app = await startApp();
		// The gateway's own overview, with two site requests waiting on an agent.
		const gatewayFetch = globalThis.fetch;
		vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
			const response = await gatewayFetch(input, init);
			const url = input instanceof Request ? input.url : String(input);
			if (!new URL(url).pathname.endsWith("/overview") || !response.ok)
				return response;
			const overview = await response.json();
			overview.waiting.siteRequests = [
				{
					botId: "33333333-3333-4333-8333-333333333333",
					name: "Scout",
					count: 2,
				},
			];
			return new Response(JSON.stringify(overview), {
				status: 200,
				headers: { "content-type": "application/json" },
			});
		});
		render(<App />);
		const admin = await screen.findByRole("link", { name: "Admin" });
		await waitFor(() =>
			expect(admin.textContent).toContain("2 site requests to decide"),
		);
		expect(admin.getAttribute("aria-describedby")).toBe("admin-attention");
		expect(document.getElementById("admin-attention")?.textContent).toBe(
			"2 site requests to decide",
		);
		expect(admin.getAttribute("href")).toBe(`#/w/${app.workspaceId}/admin`);
		fireEvent.click(admin);
		const agents = await screen.findByRole("tab", { name: "Agents" });
		expect(agents.getAttribute("aria-selected")).toBe("true");
		expect(agents.getAttribute("aria-describedby")).toBe(
			"admin-tab-agents-attention",
		);
		expect(
			document.getElementById("admin-tab-agents-attention")?.textContent,
		).toBe("2 site requests to decide");
		for (const name of ["Service Accounts", "Team", "Workspaces"])
			expect(
				screen.getByRole("tab", { name }).getAttribute("aria-describedby"),
			).toBeNull();
		// Admin opens on its first tab and the address says which.
		await waitFor(() =>
			expect(window.location.hash).toBe(`#/w/${app.workspaceId}/admin/agents`),
		);
		// The count stays on both while another tab is open.
		fireEvent.click(screen.getByRole("tab", { name: "Team" }));
		await screen.findByRole("heading", { name: "Team" });
		expect(window.location.hash).toBe(`#/w/${app.workspaceId}/admin/team`);
		expect(screen.getByRole("tab", { name: "Agents" }).textContent).toContain(
			"2 site requests to decide",
		);
		expect(screen.getByRole("link", { name: "Admin" }).textContent).toContain(
			"2 site requests to decide",
		);
	});
});
