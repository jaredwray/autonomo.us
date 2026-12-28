import type {
	AgentNotificationStatus,
	AgentNotifications,
	AgentWakePayload,
	AgentWebhookEventGroup,
	BoardCard,
	SynapseFlag,
	SynapseProposal,
	VideoJob,
} from "@autonomo.us/common";
import { MongoClient } from "mongodb";
import {
	afterAll,
	afterEach,
	beforeAll,
	describe,
	expect,
	it,
	vi,
} from "vitest";
import {
	type CreateServerOptions,
	settleBackgroundWork,
	sweepBackgroundWork,
} from "../src/server.js";
import { TelemetryService } from "../src/telemetry/telemetry.js";
import type { FetchLike } from "../src/video/types.js";
import { startChannels } from "./channel-helpers.js";
import { type StubProvider, startStubProvider } from "./helpers.js";
import { callbackReceiver } from "./mcp-events-helpers.js";
import { mongoAvailable, uniqueMongoUrl } from "./mongo-env.js";

const cleanups: Array<() => Promise<unknown>> = [];
afterEach(async () => {
	for (const close of cleanups.splice(0)) await close();
});

const CALLER = ["mcp:read", "mcp:call"];
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

/** A gateway whose board and background look share a clock that moves by hand. */
async function start(
	mongodbUrl?: string,
	options: Omit<CreateServerOptions, "config"> = {},
) {
	let ahead = 0;
	const hooks = callbackReceiver();
	const gateway = await startChannels(
		cleanups,
		{ mongodbUrl },
		{
			boardNow: () => Date.now() + ahead,
			backgroundTimers: false,
			agentWebhooks: {
				transport: hooks.transport,
				resolver: async () => [{ address: "8.8.8.8", family: 4 }],
				timing: { gapMs: 20 },
			},
			...options,
		},
	);
	if (mongodbUrl)
		cleanups.push(async () => {
			const client = new MongoClient(mongodbUrl);
			await client.db().dropDatabase();
			await client.close();
		});
	const { ok, tool, server } = gateway;
	/** What an agent did not read, each notice as its name and data. */
	const told = async (secret: string, name?: string) => {
		await settleBackgroundWork(server);
		const { data } = await tool<AgentNotifications>(
			secret,
			"notifications_list",
		);
		return data.notifications
			.filter((notice) => !name || notice.name === name)
			.map((notice) => ({ name: notice.name, ...notice.data }));
	};
	const hook = (agentId: string, events?: AgentWebhookEventGroup[]) =>
		ok(
			"POST",
			`/v1/agents/${agentId}/webhook`,
			{ body: { url: "https://hooks.example.com/secret-path", events } },
			201,
		);
	/** Every event the receiver was sent, by type. */
	const posted = (type: string) =>
		hooks.received
			.flatMap((post) => (post.body as unknown as AgentWakePayload).data.events)
			.filter((event) => event.type === type);
	return {
		...gateway,
		hooks,
		told,
		hook,
		posted,
		sweep: () => sweepBackgroundWork(server),
		later: (ms: number) => {
			ahead += ms;
		},
	};
}

const available = await mongoAvailable();
describe.each(["memory", "mongodb"])(
	"what an agent is told because time passed (%s)",
	(kind) => {
		const test = kind === "mongodb" && !available ? it.skip : it;
		const url = () =>
			kind === "mongodb" ? uniqueMongoUrl("reminders") : undefined;

		test("says once that a hold on a card ran out, and again when the next one does", async () => {
			const {
				ok,
				tool,
				agent,
				workspaceId,
				told,
				hook,
				posted,
				sweep,
				later,
				server,
			} = await start(url());
			const scout = await agent("Scout", [...CALLER, "board:act"]);
			await hook(scout.id);
			const base = `/v1/${workspaceId}/board/cards`;
			for (const title of ["Cut the trailer", "Mix the sound"])
				await ok<BoardCard>(
					"POST",
					base,
					{ body: { title, assignee: { kind: "agent", id: scout.id } } },
					201,
				);
			const claim = (card: string) =>
				tool<BoardCard>(scout.secret, "board_claim", { card });
			await claim("B-1");
			const { revision } = (await claim("B-2")).data;
			// A card that waits for a person has no hold to lose.
			await tool(scout.secret, "board_move", {
				card: "B-2",
				expectedRevision: revision,
				column: "needs_you",
				question: "Which mix?",
			});
			later(29 * MINUTE);
			await sweep();
			expect(await told(scout.secret, "card.hold_ended")).toEqual([]);

			later(2 * MINUTE);
			await sweep();
			const ended = await told(scout.secret, "card.hold_ended");
			expect(ended).toMatchObject([
				{ cardId: "B-1", title: "Cut the trailer", column: "working" },
			]);
			later(MINUTE);
			await sweep();
			expect(posted("card.hold_ended")).toHaveLength(1);

			// The agent takes the card up again, so the notice is old news.
			await claim("B-1");
			expect(await told(scout.secret, "card.hold_ended")).toEqual([]);
			later(31 * MINUTE);
			await sweep();
			const again = await told(scout.secret, "card.hold_ended");
			expect(again).toHaveLength(1);
			expect(again).not.toEqual(ended);
			expect(posted("card.hold_ended")).toHaveLength(2);

			// An agent that only takes the card again is not woken without end.
			for (let holds = 0; holds < 3; holds++) {
				await claim("B-1");
				later(31 * MINUTE);
				await sweep();
				await settleBackgroundWork(server);
			}
			expect(posted("card.hold_ended")).toHaveLength(3);
		});

		test("says once that a token stops soon, until it is rolled", async () => {
			const { ok, agent, told, hook, posted, sweep, later } = await start(
				url(),
			);
			// It lives for 7 days: the last fifth starts 33.6 hours before the end.
			const scout = await agent("Scout");
			await hook(scout.id);
			later(5 * 24 * HOUR);
			await sweep();
			expect(await told(scout.secret)).toEqual([]);
			later(15 * HOUR);
			await sweep();
			later(2 * HOUR);
			await sweep();
			const [expiring] = await told(scout.secret);
			expect(expiring).toMatchObject({
				name: "agent.token_expiring",
				expiresAt: expect.any(String),
			});
			expect(posted("agent.token_expiring")).toHaveLength(1);
			const rolled = await ok<{ secret: string }>(
				"POST",
				`/v1/agent-tokens/${scout.id}/roll`,
				{ body: { ttlDays: 30, previousTokenTtlSeconds: 0 } },
			);
			expect(await told(rolled.secret, "agent.token_expiring")).toEqual([]);
		});

		test("tells an agent of the overdue commitments it keeps or owns", async () => {
			const { ok, tool, agent, told, sweep, later } = await start(url());
			const scout = await agent("Scout");
			const quill = await agent("Quill");
			const daysAgo = (days: number) =>
				new Date(Date.now() - days * 24 * HOUR).toISOString().slice(0, 10);
			await tool(scout.secret, "synapse_commit", {
				title: "Dana sends the contract",
				owner: "Dana",
				due: daysAgo(5),
				evidence: "Call notes",
			});
			const promise = (title: string, owner: string, due: string) =>
				ok(
					"POST",
					"/v1/synapse/spaces/shared/commitments",
					{ body: { title, owner, due, evidence: "Planning" } },
					201,
				);
			await promise("Publish the notes", "scout", daysAgo(4));
			await promise("Publish the film", "Scout", "2999-01-01");
			await promise("Order the prints", "Quill", daysAgo(3));
			// Long forgotten: `synapse_commitments` lists it, and nobody is woken.
			await promise("Fix the sign", "Quill", daysAgo(60));
			await sweep();
			const mine = await told(scout.secret);
			expect(mine).toEqual([
				{
					name: "commitment.overdue",
					space: "agent",
					title: "Dana sends the contract",
					due: daysAgo(5),
				},
				{
					name: "commitment.overdue",
					space: "shared",
					title: "Publish the notes",
					due: daysAgo(4),
				},
			]);
			expect(await told(quill.secret)).toMatchObject([
				{ title: "Order the prints" },
			]);

			// Done is done, whenever the notice is read.
			await ok(
				"POST",
				"/v1/synapse/spaces/shared/commitments/Publish%20the%20notes/events",
				{ body: { kind: "message", status: "done", evidence: "It is out." } },
			);
			later(2 * HOUR);
			await sweep();
			expect(await told(scout.secret)).toEqual([mine[0]]);
		});

		test("checks a video nobody reads, and tells the agent that started it", async () => {
			let running = true;
			const json = (body: unknown) =>
				new Response(JSON.stringify(body), {
					headers: { "content-type": "application/json" },
				});
			const videoFetch: FetchLike = async (_input, init = {}) =>
				init.method === "POST"
					? json({ id: "task-1" })
					: init.method === "DELETE"
						? new Response(null, { status: 204 })
						: json(
								running
									? { id: "task-1", status: "RUNNING", progress: 0.5 }
									: {
											id: "task-1",
											status: "SUCCEEDED",
											output: ["https://cdn.example.com/video.mp4"],
										},
							);
			const { ok, tool, agent, told, sweep } = await start(url(), {
				videoFetch,
			});
			await ok(
				"POST",
				"/v1/video/connections",
				{ body: { name: "runway", kind: "runway", apiKey: "rw-secret-key-1" } },
				201,
			);
			const maker = await agent("Maker", [...CALLER, "video:generate"]);
			const make = async () =>
				(
					await tool<VideoJob>(maker.secret, "video_generate", {
						prompt: "A wave",
					})
				).data.id;
			const canceled = await make();
			await ok("POST", `/v1/video/jobs/${canceled}/cancel`);
			const seen = await make();
			const left = await make();
			vi.useFakeTimers({ toFake: ["Date"] });
			cleanups.unshift(async () => vi.useRealTimers());
			vi.setSystemTime(Date.now() + 61_000);
			await sweep();
			expect(await told(maker.secret)).toMatchObject([
				{ name: "video.finished", jobId: canceled, status: "canceled" },
			]);
			running = false;
			// Somebody still reads these jobs, so the look leaves them alone.
			vi.setSystemTime(Date.now() + 30_000);
			await sweep();
			expect(await told(maker.secret)).toHaveLength(1);
			vi.setSystemTime(Date.now() + 31_000);
			// The agent reads this end itself, so nothing else says it.
			expect(
				(await tool<VideoJob>(maker.secret, "video_status", { id: seen })).data
					.status,
			).toBe("succeeded");
			await sweep();
			await sweep();
			expect(await told(maker.secret)).toEqual([
				{ name: "video.finished", jobId: canceled, status: "canceled" },
				{ name: "video.finished", jobId: left, status: "succeeded" },
			]);
			await tool(maker.secret, "video_status", { id: left });
			expect(await told(maker.secret)).toMatchObject([{ jobId: canceled }]);
		});

		test("tells curators of a new flag, and the agent that filed it how it was settled", async () => {
			const { ok, tool, agent, told } = await start(url());
			const scout = await agent("Scout");
			const curator = await agent("Curator", [...CALLER, "synapse:curate"]);
			const flag = async (secret: string, problem: string) =>
				(
					await tool<SynapseFlag>(secret, "synapse_flag", {
						kind: "missing",
						problem,
					})
				).data.id;
			const first = await flag(scout.secret, "Nobody wrote down the secret.");
			const second = await flag(scout.secret, "The office moved.");
			// What the curator files itself is not news to it.
			const third = await flag(curator.secret, "My own.");
			const filed = await told(curator.secret);
			expect(filed).toMatchObject([
				{
					name: "flag.filed",
					flagId: first,
					by: { name: "Scout" },
					title: null,
				},
				{ name: "flag.filed", flagId: second },
			]);
			expect(JSON.stringify(filed)).not.toContain("Nobody wrote");

			await tool(curator.secret, "synapse_flag_resolve", {
				id: first,
				status: "dismissed",
				reason: "It is on the wiki.",
			});
			const proposal = (
				await tool<SynapseProposal>(curator.secret, "synapse_propose", {
					action: "create",
					title: "Office",
					reason: "It moved.",
					body: "Pier 3.",
					flags: [second],
				})
			).data;
			expect(await told(curator.secret)).toEqual([]);
			await ok("POST", `/v1/synapse/proposals/${proposal.id}/decide`, {
				body: { decision: "approve" },
			});
			expect(await told(scout.secret)).toMatchObject([
				{ name: "flag.settled", flagId: first, status: "dismissed" },
				{
					name: "flag.settled",
					flagId: second,
					status: "resolved",
					by: { name: "Founder" },
				},
			]);
			await tool(curator.secret, "synapse_flag_resolve", {
				id: third,
				status: "resolved",
				reason: "Done.",
			});
			expect(await told(curator.secret, "flag.settled")).toEqual([]);
		});
	},
);

describe("limits an agent runs into", () => {
	let provider: StubProvider;
	beforeAll(async () => {
		provider = await startStubProvider();
	});
	afterAll(() => provider.close());

	it("tells the agents of a budget when it is nearly used, and when it is used up", async () => {
		const telemetry = new TelemetryService();
		const { ok, tool, agent, told, hook, posted } = await start(undefined, {
			registry: provider.registry,
			telemetry,
		});
		// $1 per token: the stub's 10 in and 5 out cost $15 a call.
		telemetry.setPricingResolver(() => ({
			input: 1_000_000,
			output: 1_000_000,
		}));
		const scout = await agent("Scout", [...CALLER, "models:chat"]);
		const mute = await agent("Mute");
		const quill = await agent("Quill", [...CALLER, "models:chat"]);
		await hook(quill.id);
		/** The marks an agent was told of, in order. */
		const marks = async (secret: string) =>
			(await told(secret, "budget.reached")).map(
				(event) => event as unknown as { budgetId: string; percent: number },
			);
		const budget = (appliesTo: object, limitUsd: number) =>
			ok<{ id: string }>(
				"POST",
				"/v1/budgets",
				{
					body: {
						appliesTo,
						covers: { kind: "llm" },
						limitUsd,
						period: "month",
					},
				},
				201,
			);
		const named = await budget(
			{ kind: "agents", agentIds: [scout.id, mute.id] },
			50,
		);
		const everyone = await budget({ kind: "everyone" }, 15);
		const chat = async () => {
			const answer = await tool(scout.secret, "models_chat", {
				model: "stub/chat-model",
				prompt: "Hi",
			});
			expect(answer).toMatchObject({ isError: false });
			return (await marks(scout.secret))
				.filter(({ budgetId }) => budgetId === named.id)
				.map(({ percent }) => percent);
		};
		expect(await chat()).toEqual([]);
		// A budget for everyone limits each agent that can spend it.
		for (const secret of [scout.secret, quill.secret])
			expect(await marks(secret)).toMatchObject([
				{ budgetId: everyone.id, percent: 100 },
			]);
		await vi.waitFor(() =>
			expect(posted("budget.reached")).toMatchObject([
				{ budgetId: everyone.id, percent: 100, covers: "llm", limitUsd: 15 },
			]),
		);
		await ok("PATCH", `/v1/budgets/${everyone.id}`, {
			body: { enabled: false },
		});
		// A budget that is off limits nobody, so the notice is old news.
		expect(await marks(quill.secret)).toEqual([]);
		expect(await chat()).toEqual([]);
		expect(await chat()).toEqual([80]);
		expect(await chat()).toEqual([80, 100]);
		await ok("PATCH", `/v1/budgets/${named.id}`, { body: { limitUsd: 70 } });
		expect(await marks(scout.secret)).toEqual([]);
		// The new limit has its own marks: $75 of $70.
		expect(await chat()).toEqual([100]);
		// A budget given to other agents starts to count again.
		await ok("PATCH", `/v1/budgets/${named.id}`, {
			body: { appliesTo: { kind: "agents", agentIds: [scout.id] } },
		});
		expect(await marks(scout.secret)).toEqual([]);
		// It cannot spend the budget, so it has nothing to save.
		expect(await told(mute.secret)).toEqual([]);
	});

	it("says that the gateway stopped its webhook, until it runs again", async () => {
		const { ok, agent, hook, hooks, told, tool } = await start();
		const scout = await agent("Scout");
		await hook(scout.id, ["agent"]);
		hooks.answer(410);
		await ok("PATCH", `/v1/agent-tokens/${scout.id}`, {
			body: { name: "Scout", description: "Reads.", permissions: CALLER },
		});
		await vi.waitFor(async () =>
			expect(await told(scout.secret, "webhook.stopped")).toEqual([
				{ name: "webhook.stopped", reason: "gone" },
			]),
		);
		await ok("PATCH", `/v1/agents/${scout.id}/webhook`, {
			body: { enabled: true },
		});
		expect(await told(scout.secret, "webhook.stopped")).toEqual([]);
		const { data } = await tool<AgentNotificationStatus>(
			scout.secret,
			"notifications_status",
		);
		expect(data.webhook?.status).toBe("active");
	});
});
