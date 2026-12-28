import { randomUUID } from "node:crypto";
import type {
	AgentWakeEvent,
	AgentWakePayload,
	AgentWebhookEventGroup,
} from "@autonomo.us/common";
import { afterEach, describe, expect, it } from "vitest";
import { AppEvents } from "../src/agent-webhooks/app-events.js";
import type { WebhookRequest } from "../src/agent-webhooks/delivery.js";
import { MemoryAgentWebhookRepository } from "../src/agent-webhooks/repository.js";
import {
	AgentWebhooks,
	type WebhookAgent,
} from "../src/agent-webhooks/webhooks.js";

const WORKSPACE = randomUUID();
const OTHER_WORKSPACE = randomUUID();
const AT = "2026-11-15T10:00:00.000Z";
const jared = { kind: "user" as const, id: "u1", name: "Jared" };

const closers: Array<() => Promise<void>> = [];
afterEach(async () => {
	for (const close of closers.splice(0)) await close();
});

/** Webhooks in memory, the events of the app, and what each agent was sent. */
function setUp() {
	const sent: WebhookRequest[] = [];
	const agents = new Map<string, WebhookAgent>();
	const repository = new MemoryAgentWebhookRepository();
	const find = async (id: string) => agents.get(id) ?? null;
	const webhooks = new AgentWebhooks({
		repository,
		agents: { find },
		workspaces: {
			get: async () => ({ archivedAt: null }),
			defaultWorkspaceId: async () => WORKSPACE,
		},
		transport: Object.assign(
			async (request: WebhookRequest) => {
				sent.push(request);
				return { status: 200, retryAfter: null };
			},
			{ pinsAddress: false as const },
		),
		timing: { gapMs: 25 },
		timeoutMs: 200,
	});
	closers.push(() => webhooks.close());
	const events = new AppEvents({
		webhooks,
		agents: { find },
		workspaces: { defaultWorkspaceId: async () => WORKSPACE },
		active: async () => [],
		now: () => Date.parse(AT),
	});
	/** An agent with a webhook that chose `groups`. */
	const agent = async (
		groups: AgentWebhookEventGroup[],
		{
			workspaceId = WORKSPACE,
			permissions = ["mcp:read", "mcp:call"],
		}: { workspaceId?: string; permissions?: string[] } = {},
	) => {
		const id = randomUUID();
		agents.set(id, {
			name: `Agent ${agents.size + 1}`,
			workspaceId,
			status: "active",
			permissions,
		});
		await webhooks.create(
			workspaceId,
			id,
			{ url: `https://hooks.example.com/${id}`, events: groups },
			"Founder",
		);
		return id;
	};
	/** Every event sent to an agent so far, once nothing is waiting. */
	const heard = async (agentId: string): Promise<AgentWakeEvent[]> => {
		await webhooks.idle();
		return sent
			.filter((request) => request.url.pathname === `/${agentId}`)
			.flatMap(
				(request) => (JSON.parse(request.body) as AgentWakePayload).data.events,
			);
	};
	const types = async (agentId: string) =>
		(await heard(agentId)).map((event) => event.type);
	/** Changes an agent's grants, as an admin's edit does. */
	const grant = (agentId: string, permissions: string[]) => {
		const current = agents.get(agentId);
		if (current) agents.set(agentId, { ...current, permissions });
	};
	return { events, agent, heard, types, grant, webhooks, repository };
}

describe("Synapse events", () => {
	const note = { id: "n1", title: "Ada Lovelace", revision: 2 };

	it("tells a workspace's agents about its shared space, and everyone about global", async () => {
		const { events, agent, heard, types } = setUp();
		const scout = await agent(["shared-notes"]);
		const own = await agent(["own-notes"]);
		const abroad = await agent(["shared-notes"], {
			workspaceId: OTHER_WORKSPACE,
		});
		const actor = { kind: "user" as const, id: "u1", name: "Jared" };
		// The default workspace's shared space is stored as `shared`.
		await events.onSynapseChanged({
			space: "shared",
			actor,
			at: AT,
			kind: "updated",
			note,
			previousTitle: "Ada",
		});
		await events.onSynapseChanged({
			space: `shared-${OTHER_WORKSPACE}`,
			actor,
			at: AT,
			kind: "deleted",
			note,
			previousTitle: null,
		});
		await events.onSynapseChanged({
			space: "global",
			actor,
			at: AT,
			kind: "imported",
			created: 12,
			updated: 3,
		});
		expect(await heard(scout)).toEqual([
			{
				type: "synapse.note_updated",
				at: AT,
				space: "shared",
				title: "Ada Lovelace",
				previousTitle: "Ada",
				by: actor,
			},
			{
				type: "synapse.imported",
				at: AT,
				space: "global",
				created: 12,
				updated: 3,
				by: actor,
			},
		]);
		expect(await types(abroad)).toEqual([
			"synapse.note_deleted",
			"synapse.imported",
		]);
		expect(await types(own)).toEqual([]);
	});

	it("tells an agent when someone else writes in its own space", async () => {
		const { events, agent, heard, types } = setUp();
		const scout = await agent(["own-notes"]);
		const shared = await agent(["shared-notes"]);
		const write = (
			agentId: string,
			actor: { kind: "user"; id: string; name: string },
			revision: number,
		) =>
			events.onSynapseChanged({
				space: `agent-${agentId}`,
				actor,
				at: AT,
				kind: "created",
				note: { ...note, revision },
				previousTitle: null,
			});
		// What the agent writes itself is no news to it.
		await write(scout, { kind: "agent", id: scout, name: "Scout" }, 1);
		await write(scout, jared, 2);
		await write(shared, jared, 3);
		// A space with no agent behind it, such as a bot's, wakes nobody.
		await write(randomUUID(), jared, 4);
		expect(await heard(scout)).toEqual([
			expect.objectContaining({
				type: "synapse.note_created",
				space: "agent",
				by: jared,
			}),
		]);
		expect(await types(shared)).toEqual([]);
	});
});

describe("agent, models, and web events", () => {
	const by = { kind: "user" as const, id: "u1", name: "Jared" };

	it("tells an agent what changed in its settings", async () => {
		const { events, agent, heard } = setUp();
		const scout = await agent(["agent", "connections"]);
		const before = {
			name: "Scout",
			description: "",
			permissions: ["mcp:read", "web:fetch"],
		};
		await events.onAgentUpdated(WORKSPACE, scout, before, before, by);
		await events.onAgentUpdated(
			WORKSPACE,
			scout,
			before,
			{
				name: "Scout 2",
				description: "",
				permissions: ["mcp:read", "models:chat"],
			},
			by,
		);
		await events.onAgentTokenRolled(WORKSPACE, scout, AT, by);
		await events.onAgentApp(WORKSPACE, scout, {
			kind: "connected",
			app: "Claude",
			approvedBy: "Jared",
		});
		await events.onAgentApp(WORKSPACE, scout, {
			kind: "disconnected",
			app: "Claude",
			reason: "The app signed out.",
			by: null,
		});
		expect(await heard(scout)).toEqual([
			{
				type: "agent.updated",
				at: AT,
				changes: ["name"],
				previousName: "Scout",
				by,
			},
			{
				type: "agent.permissions_changed",
				at: AT,
				added: ["models:chat"],
				removed: ["web:fetch"],
				by,
			},
			{ type: "agent.token_rolled", at: AT, previousValidUntil: AT, by },
			{
				type: "agent.app_connected",
				at: AT,
				app: "Claude",
				approvedBy: "Jared",
			},
			{
				type: "agent.app_disconnected",
				at: AT,
				app: "Claude",
				reason: "The app signed out.",
				by: null,
			},
		]);
	});

	it("tells only agents that hold the grant about models and web access", async () => {
		const { events, agent, types } = setUp();
		const chats = await agent(["models", "web"], {
			permissions: ["mcp:read", "mcp:call", "models:chat"],
		});
		const fetches = await agent(["models", "web"], {
			permissions: ["mcp:read", "mcp:call", "web:fetch"],
		});
		await events.onModelsChanged(WORKSPACE, "routing", by);
		await events.onWebChanged(WORKSPACE, "proxies", by);
		expect(await types(chats)).toEqual(["models.changed"]);
		expect(await types(fetches)).toEqual(["web.changed"]);
	});

	it("tells an agent that cannot read over MCP only about itself", async () => {
		const { events, agent, types } = setUp();
		const everything: AgentWebhookEventGroup[] = [
			"shared-notes",
			"own-notes",
			"agent",
			"web",
		];
		// A new agent holds no grants; one with only a feature grant, or only
		// one of the MCP grants, can read nothing over MCP either.
		const blind = await agent(everything, { permissions: [] });
		const partial = await agent(everything, {
			permissions: ["mcp:read", "web:fetch"],
		});
		for (const space of ["shared", "global", `agent-${blind}`] as const)
			await events.onSynapseChanged({
				space,
				actor: by,
				at: AT,
				kind: "created",
				note: { id: `n-${space}`, title: "Ada Lovelace", revision: 1 },
				previousTitle: null,
			});
		await events.onWebChanged(WORKSPACE, "policy", by);
		// What happens to the agent itself is not the app's content.
		await events.onAgentUpdated(
			WORKSPACE,
			blind,
			{ name: "Scout", description: "", permissions: [] },
			{ name: "Scout", description: "", permissions: ["mcp:read"] },
			by,
		);
		expect(await types(blind)).toEqual(["agent.permissions_changed"]);
		expect(await types(partial)).toEqual([]);
	});

	it("leaves out what was queued when the agent's grants are taken away before it is sent", async () => {
		const { events, agent, heard, grant } = setUp();
		const scout = await agent(["shared-notes", "web", "agent"], {
			permissions: ["mcp:read", "mcp:call", "web:fetch"],
		});
		await events.onSynapseChanged({
			space: "shared",
			actor: by,
			at: AT,
			kind: "created",
			note: { id: "n1", title: "Ada Lovelace", revision: 1 },
			previousTitle: null,
		});
		await events.onWebChanged(WORKSPACE, "policy", by);
		// Both wait for the POST; meanwhile an admin takes the grants away.
		const before = {
			name: "Scout",
			description: "",
			permissions: ["mcp:read", "mcp:call", "web:fetch"],
		};
		grant(scout, []);
		await events.onAgentUpdated(
			WORKSPACE,
			scout,
			before,
			{ ...before, permissions: [] },
			by,
		);
		// Only what happened to the agent itself is still its to hear.
		expect(await heard(scout)).toEqual([
			expect.objectContaining({
				type: "agent.permissions_changed",
				removed: ["mcp:read", "mcp:call", "web:fetch"],
			}),
		]);
	});

	it("never fails the change it reports", async () => {
		const failing = {
			notify: async () => {
				throw new Error("storage is down");
			},
			broadcast: async () => {
				throw new Error("storage is down");
			},
			onReminder: async () => {
				throw new Error("storage is down");
			},
		};
		const events = new AppEvents({
			webhooks: failing,
			agents: { find: async () => null },
			workspaces: { defaultWorkspaceId: async () => WORKSPACE },
			active: async () => [],
		});
		await expect(
			events.onModelsChanged(WORKSPACE, "models", by),
		).resolves.toBeUndefined();
		await expect(
			events.onAgentTokenRolled(WORKSPACE, randomUUID(), AT, by),
		).resolves.toBeUndefined();
		await expect(
			events.onSynapseChanged({
				space: "shared",
				actor: by,
				at: AT,
				kind: "created",
				note: { id: "n1", title: "Ada Lovelace", revision: 1 },
				previousTitle: null,
			}),
		).resolves.toBeUndefined();
	});

	it("keeps one agent's failure from the others", async () => {
		const logged: string[] = [];
		const repository = new MemoryAgentWebhookRepository();
		const webhooks = new AgentWebhooks({
			repository,
			agents: { find: async () => null },
			workspaces: {
				get: async () => ({ archivedAt: null }),
				defaultWorkspaceId: async () => WORKSPACE,
			},
			transport: Object.assign(
				async () => ({ status: 200, retryAfter: null }),
				{ pinsAddress: false as const },
			),
			// Long enough that nothing is sent before the test reads the queue.
			timing: { gapMs: 60_000 },
			maxTimerMs: 0,
			log: (text) => logged.push(text),
		});
		closers.push(() => webhooks.close());
		const [first, second] = [randomUUID(), randomUUID()];
		for (const id of [first, second])
			await webhooks.create(
				WORKSPACE,
				id,
				{ url: "https://hooks.example.com/x", events: ["models"] },
				"Founder",
			);
		const event: AgentWakeEvent = {
			type: "models.changed",
			at: AT,
			change: "routing",
			by,
		};
		await webhooks.broadcast(WORKSPACE, "models", (agentId) => {
			if (agentId === first) throw new Error("no such agent");
			return { event, key: "k1" };
		});
		expect((await repository.get(WORKSPACE, first))?.queue).toEqual([]);
		expect((await repository.get(WORKSPACE, second))?.queue).toEqual([event]);
		expect(logged).toEqual(["An agent webhook event could not be queued."]);
		// An agent named twice is told once.
		await webhooks.notify(WORKSPACE, [second, second], () => ({
			event,
			key: "k2",
		}));
		expect((await repository.get(WORKSPACE, second))?.queue).toHaveLength(2);
	});
});
