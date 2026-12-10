import type {
	CreateLoop,
	LoopDetail,
	LoopObservationInput,
} from "@autonomo.us/common";
import {
	cleanup,
	configure,
	fireEvent,
	render,
	screen,
	waitFor,
	within,
} from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import {
	continuityRequest,
	seedRustboy,
} from "../../server/scripts/fixtures/rustboy.js";
import { createServer } from "../../server/src/server.js";
import { App } from "../src/App.js";
import { clearCredential, setSessionToken } from "../src/api.js";
import { stopServer } from "./session.js";

// The suite runs its files side by side, each with a real server, so a wait
// that takes milliseconds alone can take more than the default second.
vi.setConfig({ testTimeout: 30_000 });
configure({ asyncUtilTimeout: 5000 });

let gateway: ReturnType<typeof createServer> | undefined;
afterEach(async () => {
	cleanup();
	clearCredential();
	window.history.replaceState(null, "", "/");
	vi.unstubAllEnvs();
	if (gateway) await stopServer(gateway);
});

/** Turns loops on for the fixture's workspace, as its admin would on the board. */
async function turnOnLoops(
	server: ReturnType<typeof createServer>,
	studio: Awaited<ReturnType<typeof seedRustboy>>,
	loops = true,
) {
	const result = await server.inject({
		method: "PUT",
		url: `/v1/workspaces/${studio.workspaceId}/features`,
		headers: { authorization: `Bearer ${studio.owner.token}` },
		payload: { loops },
	});
	expect(result.statusCode, result.body).toBe(200);
}

async function seedLoopStudio(server: ReturnType<typeof createServer>) {
	const studio = await seedRustboy(server);
	await turnOnLoops(server, studio);
	for (const agent of [studio.editor, studio.artist]) {
		const result = await server.inject({
			method: "PATCH",
			url: `/v1/${studio.workspaceId}/agent-tokens/${agent.identity.id}`,
			headers: { authorization: `Bearer ${studio.owner.token}` },
			payload: {
				name: agent === studio.artist ? "Iris" : "Splice",
				description: "Studio fixture",
				permissions: [
					"mcp:read",
					"mcp:call",
					"loops:read",
					"loops:act",
					...(agent === studio.artist ? ["organization:decide"] : []),
				],
			},
		});
		expect(result.statusCode, result.body).toBe(200);
	}
	return studio;
}

it("opens the counted decision queue from a metric card and preserves the workflow version for an active run", async () => {
	gateway = createServer({
		config: { providers: [], corsOrigins: ["*"] },
		logger: false,
	});
	const studio = await seedLoopStudio(gateway);
	const input: CreateLoop = {
		name: "Shot continuity",
		goal: "Accept more shots on the first render.",
		ownerPositionId: studio.captain.id,
		metric: {
			name: "First-pass acceptance",
			source: "Studio QC",
			direction: "at_least",
			target: 80,
			staleAfterMinutes: 1440,
		},
		workflow: {
			decisionKey: "visual-continuity",
			triggerCount: 1,
			steps: [
				{
					id: "review",
					name: "Approve a new reference",
					kind: "decision",
					assignee: null,
				},
				{
					id: "render",
					name: "Render once",
					kind: "action",
					assignee: studio.editor.identity,
					maxCostCents: 80,
				},
				{
					id: "check",
					name: "Verify screen direction",
					kind: "verify",
					assignee: studio.artist.identity,
				},
			],
		},
	};
	const base = `/v1/${studio.workspaceId}/loops`;
	const headers = { authorization: `Bearer ${studio.owner.token}` };
	const created = await gateway.inject({
		method: "POST",
		url: base,
		headers,
		payload: input,
	});
	expect(created.statusCode, created.body).toBe(201);
	const loop = created.json<LoopDetail>();
	const measurement: LoopObservationInput = {
		eventId: "studio-1",
		workId: "Shot 014",
		workRevision: "cut-3",
		observedAt: new Date().toISOString(),
		numerator: 18,
		denominator: 25,
		trigger: true,
		evidence: "work:render-014",
	};
	const observation = await gateway.inject({
		method: "POST",
		url: `${base}/${loop.id}/observations`,
		headers,
		payload: measurement,
	});
	expect(observation.statusCode, observation.body).toBeLessThan(300);
	vi.stubEnv(
		"VITE_API_URL",
		await gateway.listen({ host: "127.0.0.1", port: 0 }),
	);
	setSessionToken(studio.owner.token);
	window.location.hash = `#/w/${studio.workspaceId}/loops`;
	render(<App />);
	const card = await screen.findByRole("article", { name: "Shot continuity" });
	// The former address lands on the board's Loops tab, without a Loops item in the sidebar.
	expect(window.location.hash).toBe(`#/w/${studio.workspaceId}/board/loops`);
	expect(screen.queryByRole("link", { name: "Loops" })).toBeNull();
	expect(within(card).getByText("72%")).toBeTruthy();
	expect(within(card).getByText("Target ≥ 80%")).toBeTruthy();
	fireEvent.click(
		within(card).getByRole("link", {
			name: "Inspect First-pass acceptance at 72%",
		}),
	);
	await screen.findByLabelText("Measurement day (UTC)");
	await screen.findByRole("columnheader", { name: "Contribution" });
	fireEvent.click(screen.getByRole("link", { name: "All loops" }));
	const updatedCard = await screen.findByRole("article", {
		name: "Shot continuity",
	});
	fireEvent.click(
		within(updatedCard).getByRole("link", { name: "1 pending decision" }),
	);
	// Loops and decisions are tabs of the board now.
	await waitFor(() =>
		expect(
			screen
				.getByRole("tab", { name: "Decisions" })
				.getAttribute("aria-selected"),
		).toBe("true"),
	);
	expect(window.location.hash).toBe(
		`#/w/${studio.workspaceId}/board/decisions`,
	);
	await waitFor(() =>
		expect(
			screen.getByRole("tab", { name: "Decisions" }).textContent,
		).toContain("1"),
	);
	fireEvent.click(
		await screen.findByRole("link", { name: "View workflow run" }),
	);
	await screen.findByRole("heading", { name: "Run activity" });
	fireEvent.click(screen.getByRole("tab", { name: "Design" }));
	fireEvent.click(await screen.findByRole("button", { name: "Edit workflow" }));
	fireEvent.change(screen.getByRole("textbox", { name: "Step name" }), {
		target: { value: "Review continuity evidence" },
	});
	fireEvent.change(screen.getByRole("spinbutton", { name: "Target (%)" }), {
		target: { value: "76" },
	});
	fireEvent.click(screen.getByRole("button", { name: "Publish workflow" }));
	await screen.findByText("Published v2");
	fireEvent.click(screen.getByRole("tab", { name: "Activity" }));
	await screen.findByText(/Workflow v1/);
	expect(screen.getByText("Approve a new reference")).toBeTruthy();
	fireEvent.click(screen.getByRole("link", { name: "All loops" }));
	await screen.findByText("Target ≥ 76%");
});

it("builds a loop from six answers and requires an independent verifier", async () => {
	gateway = createServer({
		config: { providers: [], corsOrigins: ["*"] },
		logger: false,
	});
	const studio = await seedLoopStudio(gateway);
	vi.stubEnv(
		"VITE_API_URL",
		await gateway.listen({ host: "127.0.0.1", port: 0 }),
	);
	setSessionToken(studio.owner.token);
	window.location.hash = `#/w/${studio.workspaceId}/board/loops`;
	render(<App />);
	await screen.findByRole("heading", { name: "No loops yet" });
	fireEvent.click(screen.getByRole("button", { name: "New loop" }));
	const fill = (name: string, value: string) =>
		fireEvent.change(screen.getByLabelText(name), { target: { value } });
	fill("Loop name", "Render acceptance");
	fill("Goal", "Improve the shoot.");
	fill("Target (%)", "80");
	// Nothing else is asked up front.
	expect(screen.queryByLabelText("Metric name")).toBeNull();
	expect(screen.queryByLabelText("Decision rule key")).toBeNull();
	expect(
		screen.queryByRole("button", { name: "Accountable position" }),
	).toBeNull();
	fireEvent.click(screen.getByRole("button", { name: "Who does the work" }));
	fireEvent.click(
		await screen.findByRole("button", { name: /Splice · Token agent/ }),
	);
	fireEvent.click(screen.getByRole("button", { name: "Who verifies it" }));
	fireEvent.click(
		await screen.findByRole("button", { name: /Splice · Token agent/ }),
	);
	fireEvent.click(screen.getByRole("button", { name: "Create loop" }));
	await screen.findByText(
		"Choose a verifier other than the person or agent doing the work.",
	);
	fireEvent.click(screen.getByRole("button", { name: "Who verifies it" }));
	fireEvent.click(
		await screen.findByRole("button", { name: /Iris · Token agent/ }),
	);
	const fetch = vi.spyOn(globalThis, "fetch");
	try {
		fireEvent.click(screen.getByRole("button", { name: "Create loop" }));
		await screen.findByRole("heading", { name: "Render acceptance" });
		const sent = fetch.mock.calls.find(
			([url, init]) =>
				String(url).endsWith(`/v1/${studio.workspaceId}/loops`) &&
				init?.method === "POST",
		);
		const body = JSON.parse(String(sent?.[1]?.body));
		expect(body).toEqual({
			name: "Render acceptance",
			goal: "Improve the shoot.",
			metric: { direction: "at_least", target: 80 },
			workflow: {
				actor: studio.editor.identity,
				verifier: studio.artist.identity,
			},
		});
	} finally {
		fetch.mockRestore();
	}
	expect(screen.getByText("No data")).toBeTruthy();
	// The server filled the rest: the source and the three standard steps.
	expect(
		screen.getByText(
			"Waiting for the first observation from Reported observations.",
		),
	).toBeTruthy();
	expect(screen.getByText("Executive Producer")).toBeTruthy();
});

it("sends edited steps from Advanced in place of who does the work", async () => {
	gateway = createServer({
		config: { providers: [], corsOrigins: ["*"] },
		logger: false,
	});
	const studio = await seedLoopStudio(gateway);
	vi.stubEnv(
		"VITE_API_URL",
		await gateway.listen({ host: "127.0.0.1", port: 0 }),
	);
	setSessionToken(studio.owner.token);
	window.location.hash = `#/w/${studio.workspaceId}/board/loops`;
	render(<App />);
	fireEvent.click(await screen.findByRole("button", { name: "New loop" }));
	const fill = (name: string, value: string) =>
		fireEvent.change(screen.getByLabelText(name), { target: { value } });
	fill("Loop name", "Reference checks");
	fill("Goal", "Fewer reshoots.");
	fill("Target (%)", "5");
	fireEvent.click(screen.getByRole("button", { name: "Who does the work" }));
	fireEvent.click(
		await screen.findByRole("button", { name: /Splice · Token agent/ }),
	);
	fireEvent.click(screen.getByRole("button", { name: "Who verifies it" }));
	fireEvent.click(
		await screen.findByRole("button", { name: /Iris · Token agent/ }),
	);
	const advanced = screen.getByText("Advanced").closest("details");
	if (!advanced) throw new Error("Advanced is missing");
	advanced.open = true;
	fireEvent(advanced, new Event("toggle"));
	// The step editor starts from the two answers.
	fireEvent.click(await screen.findByRole("button", { name: /2 · action/ }));
	await screen
		.findByText(/Splice/, { selector: ".org-picker *" })
		.catch(() => {});
	fireEvent.change(screen.getByRole("textbox", { name: "Step name" }), {
		target: { value: "Re-render with the new reference" },
	});
	fill("Decision rule key", "visual-continuity");
	expect(
		screen.getByText("Who does the work and who verifies it: set in Advanced."),
	).toBeTruthy();
	const fetch = vi.spyOn(globalThis, "fetch");
	try {
		fireEvent.click(screen.getByRole("button", { name: "Create loop" }));
		await screen.findByRole("heading", { name: "Reference checks" });
		const sent = fetch.mock.calls.find(
			([url, init]) =>
				String(url).endsWith(`/v1/${studio.workspaceId}/loops`) &&
				init?.method === "POST",
		);
		const body = JSON.parse(String(sent?.[1]?.body));
		expect(body.workflow).not.toHaveProperty("actor");
		expect(body.workflow).not.toHaveProperty("verifier");
		expect(body.workflow.decisionKey).toBe("visual-continuity");
		expect(body.workflow.steps.map((s: { name: string }) => s.name)).toEqual([
			"Review the proposed change",
			"Re-render with the new reference",
			"Verify the outcome",
		]);
		expect(body.workflow.steps[1].assignee).toEqual(studio.editor.identity);
	} finally {
		fetch.mockRestore();
	}
});

it("keeps loops behind a setting that an admin turns on and off on the board", async () => {
	gateway = createServer({
		config: { providers: [], corsOrigins: ["*"] },
		logger: false,
	});
	const studio = await seedRustboy(gateway);
	vi.stubEnv(
		"VITE_API_URL",
		await gateway.listen({ host: "127.0.0.1", port: 0 }),
	);
	setSessionToken(studio.owner.token);
	window.location.hash = `#/w/${studio.workspaceId}/board/loops`;
	render(<App />);
	await screen.findByRole("heading", { name: "Loops are off" });
	fireEvent.click(screen.getByRole("button", { name: "Turn on loops" }));
	await screen.findByRole("heading", { name: "No loops yet" });
	fireEvent.click(screen.getByText("Loop settings"));
	fireEvent.click(screen.getByRole("button", { name: "Turn off loops" }));
	await screen.findByText(/No new runs start and sources are refused\. 0 runs/);
	fireEvent.click(screen.getByRole("button", { name: "Turn off loops" }));
	await screen.findByRole("heading", { name: "Loops are off" });
	// A loop's old address shows the setting while loops are off.
	window.location.hash = `#/w/${studio.workspaceId}/loops/some-loop`;
	await waitFor(() =>
		expect(
			screen.getByRole("tab", { name: "Loops" }).getAttribute("aria-selected"),
		).toBe("true"),
	);
	expect(screen.getByRole("heading", { name: "Loops are off" })).toBeTruthy();
	// Decisions stay: agents open them with or without loops.
	expect(screen.getByRole("tab", { name: "Decisions" })).toBeTruthy();
});

it("updates an open Decisions tab when an agent reports a case and preserves the selected case and draft", async () => {
	gateway = createServer({
		config: { providers: [], corsOrigins: ["*"] },
		logger: false,
	});
	const studio = await seedRustboy(gateway);
	await turnOnLoops(gateway, studio);
	vi.stubEnv(
		"VITE_API_URL",
		await gateway.listen({ host: "127.0.0.1", port: 0 }),
	);
	setSessionToken(studio.owner.token);
	window.location.hash = `#/w/${studio.workspaceId}/loops/decisions`;
	render(<App />);
	const decisions = () => screen.getByRole("tab", { name: "Decisions" });
	await screen.findByRole("tab", { name: "Decisions" });
	await screen.findByText("No decisions in this queue.");
	const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(true);
	try {
		const first = await studio.open();
		const fetch = vi.spyOn(globalThis, "fetch");
		try {
			fireEvent.focus(window);
			expect(fetch).not.toHaveBeenCalled();
		} finally {
			fetch.mockRestore();
		}
		hidden.mockReturnValue(false);
		fireEvent(document, new Event("visibilitychange"));
		await waitFor(() => expect(decisions().textContent).toContain("1"));
		await screen.findByRole("heading", { name: first.question });
		fireEvent.click(screen.getByRole("button", { name: "Request a decision" }));
		fireEvent.change(screen.getByLabelText("Question"), {
			target: { value: "My draft" },
		});
		const second = "May the next shot use the same reference?";
		await studio.tool(studio.editor.secret, "organization_open_case", {
			...continuityRequest,
			requesterPositionId: studio.splice.id,
			sourceWorkId: "rustboy/shot-015",
			question: second,
		});
		fireEvent.focus(window);
		await waitFor(() => expect(decisions().textContent).toContain("2"));
		expect(
			(screen.getByLabelText("Question") as HTMLTextAreaElement).value,
		).toBe("My draft");
		fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
		await screen.findByRole("link", { name: new RegExp(second.slice(0, -1)) });
		expect(screen.getByRole("heading", { name: first.question })).toBeTruthy();
	} finally {
		hidden.mockRestore();
	}
});
