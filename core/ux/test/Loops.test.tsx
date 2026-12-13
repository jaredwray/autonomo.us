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
} from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { seedRustboy } from "../../server/scripts/fixtures/rustboy.js";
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

/** Turns loops on for the fixture's workspace, as its admin would. */
async function turnOnLoops(
	server: ReturnType<typeof createServer>,
	studio: Awaited<ReturnType<typeof seedRustboy>>,
) {
	const result = await server.inject({
		method: "PUT",
		url: `/v1/workspaces/${studio.workspaceId}/features`,
		headers: { authorization: `Bearer ${studio.owner.token}` },
		payload: { loops: true },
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

it("opens a loop on its own page and preserves the workflow version for an active run", async () => {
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
	window.location.hash = `#/w/${studio.workspaceId}/loops/${loop.id}`;
	render(<App />);
	await screen.findByRole("heading", { name: "Shot continuity" });
	// The former address opens the loop on the board, without a Loops item in
	// the sidebar, and the board has no tabs of its own.
	expect(window.location.hash).toBe(
		`#/w/${studio.workspaceId}/board/loops/${loop.id}`,
	);
	expect(screen.queryByRole("link", { name: "Loops" })).toBeNull();
	expect(screen.queryByRole("tablist", { name: "Board views" })).toBeNull();
	expect(screen.getByText("72%")).toBeTruthy();
	expect(screen.getByText("Target ≥ 80%")).toBeTruthy();
	fireEvent.click(screen.getByText("Inspect metric samples"));
	await screen.findByLabelText("Measurement day (UTC)");
	await screen.findByRole("columnheader", { name: "Contribution" });
	fireEvent.click(screen.getByRole("tab", { name: "Workflow" }));
	fireEvent.click(await screen.findByRole("tab", { name: "Activity" }));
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
	fireEvent.click(screen.getByRole("tab", { name: "Overview" }));
	await screen.findByText("Target ≥ 76%");
	// The way back is to the board's cards, where the run's card waits.
	fireEvent.click(screen.getByRole("link", { name: "Back to the board" }));
	await screen.findByRole("heading", { name: "Board" });
	expect(window.location.hash).toBe(`#/w/${studio.workspaceId}/board`);
});

it("shows the cards at a loop's address while loops are off", async () => {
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
	window.location.hash = `#/w/${studio.workspaceId}/loops/some-loop`;
	render(<App />);
	await screen.findByRole("heading", { name: "Board" });
	expect(window.location.hash).toBe(
		`#/w/${studio.workspaceId}/board/loops/some-loop`,
	);
	expect(screen.queryByText("Loading loop…")).toBeNull();
	expect(screen.queryByRole("tab", { name: "Loops" })).toBeNull();
});

it("opens a decision on its own page, and goes back to the board", async () => {
	gateway = createServer({
		config: { providers: [], corsOrigins: ["*"] },
		logger: false,
	});
	const studio = await seedRustboy(gateway);
	vi.stubEnv(
		"VITE_API_URL",
		await gateway.listen({ host: "127.0.0.1", port: 0 }),
	);
	const record = await studio.open();
	setSessionToken(studio.owner.token);
	// The decision inbox's former address opens the case on the board.
	window.location.hash = `#/w/${studio.workspaceId}/decision-inbox/cases/${record.id}`;
	render(<App />);
	await screen.findByRole("heading", { name: record.question });
	expect(window.location.hash).toBe(
		`#/w/${studio.workspaceId}/board/decisions/cases/${record.id}`,
	);
	// The board's former queues are gone: the case is the page.
	expect(screen.queryByRole("tablist", { name: "Decision queues" })).toBeNull();
	expect(
		screen.queryByRole("button", { name: "Request a decision" }),
	).toBeNull();
	fireEvent.click(screen.getByRole("link", { name: "Back to the board" }));
	await screen.findByRole("heading", { name: "Board" });
	expect(window.location.hash).toBe(`#/w/${studio.workspaceId}/board`);
	// Anything else under decisions is the cards.
	window.location.hash = `#/w/${studio.workspaceId}/board/decisions`;
	await screen.findByRole("heading", { name: "Board" });
	expect(screen.queryByRole("heading", { name: record.question })).toBeNull();
});
