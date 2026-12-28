import {
	type AgentWake,
	type AgentWakeEvent,
	WEB_LIMITS,
	type WebFetchResult,
} from "@autonomo.us/common";
import cors from "@fastify/cors";
import Fastify from "fastify";
import packageJson from "../package.json" with { type: "json" };
import { AppEvents } from "./agent-webhooks/app-events.js";
import {
	fetchWebhookTransport,
	nodeWebhookTransport,
	type WebhookTransport,
} from "./agent-webhooks/delivery.js";
import {
	MemoryAgentWebhookLog,
	MongoAgentWebhookLog,
} from "./agent-webhooks/delivery-log.js";
import {
	MemoryAgentWebhookRepository,
	MongoAgentWebhookRepository,
} from "./agent-webhooks/repository.js";
import {
	cardDecidedRef,
	type WebhookTiming,
	wants,
} from "./agent-webhooks/state.js";
import { AgentWebhooks } from "./agent-webhooks/webhooks.js";
import {
	registerApiAccess,
	requestWorkspace,
	requireRouteScopes,
} from "./auth/access.js";
import { AccountStore } from "./auth/accounts.js";
import { AgentTokenStore } from "./auth/agent-tokens.js";
import { ApiTokenStore } from "./auth/tokens.js";
import { BOARD_WORK_GRANTS, boardDirectory } from "./board/directory.js";
import {
	MemoryBoardFileRepository,
	MongoBoardFileRepository,
} from "./board/file-repository.js";
import { BoardFilesService } from "./board/files.js";
import { LoopCards } from "./board/loop-cards.js";
import { boardToolSet } from "./board/mcp.js";
import {
	MemoryBoardRepository,
	MongoBoardRepository,
} from "./board/repository.js";
import { type BoardCaller, BoardService } from "./board/service.js";
import {
	MemoryBoardThreadRepository,
	MongoBoardThreadRepository,
} from "./board/thread-repository.js";
import { BoardThreadsService } from "./board/threads.js";
import { BotService } from "./bots/bots.js";
import { MemoryBotRepository, MongoBotRepository } from "./bots/repository.js";
import { BotWebRequestStore } from "./bots/web-requests.js";
import { BudgetService } from "./budgets/service.js";
import { BudgetStore } from "./budgets/store.js";
import { type ApiConfig, configFromEnv } from "./config.js";
import { registerDashboard } from "./dashboard.js";
import { FailoverPolicyStore } from "./failover.js";
import { GatewayData } from "./gateway-data.js";
import { LoopsAssignments } from "./loops/assignments.js";
import { LoopsFeature } from "./loops/feature.js";
import { loopsToolSet } from "./loops/mcp.js";
import {
	MemoryLoopRepository,
	MongoLoopRepository,
} from "./loops/repository.js";
import { LoopsService } from "./loops/service.js";
import { registerMaintenanceRoutes } from "./maintenance-control.js";
import { mcpRoutes } from "./mcp/server.js";
import { Callback } from "./mcp-events/callback.js";
import { type EventsTiming, McpEvents } from "./mcp-events/events.js";
import {
	type FeedRepository,
	MemoryFeedRepository,
	MongoFeedRepository,
} from "./mcp-events/feed.js";
import {
	type EventRepository,
	MongoEventRepository,
} from "./mcp-events/repository.js";
import { ModelCatalogService } from "./model-catalog-service.js";
import { modelToolSet } from "./models/mcp.js";
import { controlPlaneConnection, mongoErrorDetails } from "./mongo.js";
import { AgentInbox, type InboxOwner } from "./notifications/inbox.js";
import {
	MemoryInboxRepository,
	MongoInboxRepository,
} from "./notifications/inbox-repository.js";
import { notificationsToolSet } from "./notifications/mcp.js";
import { OwnWebhook } from "./notifications/own-webhook.js";
import { Reminders } from "./notifications/reminders.js";
import { notificationStatus } from "./notifications/status.js";
import { AgentWatch } from "./notifications/watch.js";
import { type OAuthAgents, OAuthService } from "./oauth/oauth.js";
import { publicOrigin } from "./oauth/origin.js";
import {
	MemoryOAuthRepository,
	MongoOAuthRepository,
} from "./oauth/repository.js";
import { organizationDirectory } from "./organization/directory.js";
import { organizationToolSet } from "./organization/mcp.js";
import { OrganizationService } from "./organization/organization.js";
import {
	MemoryOrganizationRepository,
	MongoOrganizationRepository,
	type StoredCase,
} from "./organization/repository.js";
import { PeopleNotifier } from "./people/notifier.js";
import {
	MemoryPersonNoticeQueue,
	MongoPersonNoticeQueue,
} from "./people/queue.js";
import { PersonSettings } from "./people/settings.js";
import {
	type ProviderRegistry,
	registryFromConfig,
} from "./providers/registry.js";
import { ProviderSettingsStore } from "./providers/settings.js";
import { PushChannel } from "./push/channel.js";
import { VapidKeys } from "./push/keys.js";
import {
	MemoryPushSubscriptionRepository,
	MongoPushSubscriptionRepository,
} from "./push/subscriptions.js";
import { agentTokenRoutes } from "./routes/agent-tokens.js";
import { agentWebhookRoutes } from "./routes/agent-webhooks.js";
import { agentRoutes, oauthSignInRoutes } from "./routes/agents.js";
import { apiTokenRoutes } from "./routes/api-tokens.js";
import { authRoutes } from "./routes/auth.js";
import { boardRoutes } from "./routes/board.js";
import {
	boardFileDownloadRoutes,
	boardFileRoutes,
} from "./routes/board-files.js";
import { botRoutes } from "./routes/bots.js";
import { budgetRoutes } from "./routes/budgets.js";
import { chatRoutes } from "./routes/chat.js";
import { decisionsRoutes } from "./routes/decisions.js";
import { failoverRoutes } from "./routes/failover.js";
import { healthRoutes } from "./routes/health.js";
import { loopsRoutes } from "./routes/loops.js";
import { catalogRoutes, modelsRoutes } from "./routes/models.js";
import { notificationRoutes } from "./routes/notifications.js";
import { oauthRoutes } from "./routes/oauth.js";
import { organizationRoutes } from "./routes/organization.js";
import { overviewRoutes } from "./routes/overview.js";
import { pushRoutes } from "./routes/push.js";
import { routingRoutes } from "./routes/routing.js";
import { synapseRoutes } from "./routes/synapse.js";
import { teamRoutes } from "./routes/team.js";
import { telemetryRoutes } from "./routes/telemetry.js";
import {
	redactDownloadUrl,
	videoDownloadRoutes,
	videoRoutes,
} from "./routes/video.js";
import { webRoutes } from "./routes/web.js";
import { memberRoutes, workspaceRoutes } from "./routes/workspaces.js";
import { ModelRouter } from "./routing/router.js";
import { RoutingSettingsStore } from "./routing/settings.js";
import { synapseFeatures } from "./synapse/features.js";
import { synapseToolSet } from "./synapse/mcp.js";
import { MemorySynapseRepository } from "./synapse/memory-repository.js";
import { MongoSynapseRepository } from "./synapse/mongo-repository.js";
import {
	agentSpaceId,
	SynapseService,
	sharedSpaceId,
} from "./synapse/synapse.js";
import { MongoTelemetrySink } from "./telemetry/mongo.js";
import { TelemetryService } from "./telemetry/telemetry.js";
import { VideoJobStore } from "./video/jobs.js";
import { videoToolSet } from "./video/mcp.js";
import { VideoService } from "./video/service.js";
import { VideoStore } from "./video/store.js";
import {
	type DirectTransport,
	fetchTransport,
	nodeTransport,
} from "./web/direct.js";
import { webToolSet } from "./web/mcp.js";
import { WebService } from "./web/service.js";
import { ProxyStore } from "./web/store.js";
import type { FetchLike } from "./web/types.js";
import { type Resolver, systemResolver } from "./web/url-guard.js";
import { type WorkspaceRef, WorkspaceStore } from "./workspaces/store.js";

const releases = new WeakMap<ReturnType<typeof Fastify>, () => Promise<void>>();
const backgrounds = new WeakMap<
	ReturnType<typeof Fastify>,
	{
		settle(): Promise<void>;
		sweep(maxMcpEvents?: number): Promise<void>;
		catchUp(): void;
	}
>();
const BOT_SWEEP_INTERVAL_MS = 30_000;
type PersistenceErrorHandler = (
	store: "providers" | "routing",
	error: unknown,
) => void;
const initializers = new WeakMap<
	ReturnType<typeof Fastify>,
	(onError?: PersistenceErrorHandler) => Promise<boolean>
>();

export type CreateServerOptions = {
	/** Clock for organization response deadlines and loop measurements. */
	organizationNow?: () => number;
	/** The board's clock, which decides when a claim on a card lapses. */
	boardNow?: () => number;
	/** Enables dedicated-token internal maintenance routes on this server. */
	maintenanceToken?: string;
	/** Containers use durable platform invocations instead of detached interval sweeps. */
	backgroundTimers?: boolean;
	/** Explicit adapters for event integration tests. Production requires durable MongoDB and pinned HTTPS. */
	mcpEvents?: {
		repository: EventRepository;
		/** Where each agent's recent events are kept. In memory when left out. */
		feeds?: FeedRepository;
		transport: WebhookTransport;
		resolver?: Resolver;
		timing?: Partial<EventsTiming>;
	};
	config?: ApiConfig;
	registry?: ProviderRegistry;
	telemetry?: TelemetryService;
	failover?: FailoverPolicyStore;
	/**
	 * Runtime model catalog. The default instance serves the bundled
	 * models.json until someone calls `start()` on it — the production
	 * entrypoint (start.ts) does, so tests never hit the network.
	 */
	modelCatalog?: ModelCatalogService;
	logger?: boolean;
	/**
	 * Workers cannot reuse a MongoDB socket across requests. The Worker
	 * entry closes clients after each request and flushes telemetry immediately.
	 */
	releaseMongoPerRequest?: boolean;
	/**
	 * Avvio's per-plugin timer. `0` disables it. The Worker sets that because
	 * a pending timer there keeps `process.nextTick` from finishing boot.
	 */
	pluginTimeout?: number;
	/** Workers compile routes at module startup, before database I/O is allowed. */
	deferPersistence?: boolean;
	/**
	 * How long a new MongoDB client may take to find the primary. The default
	 * suits a nearby database; a cold container with a fraction of a CPU needs
	 * longer for its first TLS connections to a remote one.
	 */
	mongoSelectionTimeoutMs?: number;
	/**
	 * How `web_fetch` makes a plain request. Node pins the address it checked;
	 * the Worker uses `fetch`, which cannot, and gives bot replies less time.
	 */
	webTransport?: "node" | "fetch";
	/** Replaces the transport and resolver, for tests. */
	webDirect?: { transport: DirectTransport; resolver?: Resolver };
	/** How provider APIs are called, for tests. */
	webFetch?: FetchLike;
	/** How video provider APIs are called, for tests. */
	videoFetch?: FetchLike;
	/**
	 * How agent webhooks are sent and paced, for tests. The transport
	 * defaults to Node's HTTPS client, or `fetch` with `webTransport: "fetch"`.
	 */
	agentWebhooks?: {
		transport?: WebhookTransport;
		resolver?: Resolver;
		timing?: Partial<WebhookTiming>;
		timeoutMs?: number;
	};
	/** How browser push is sent, and its clock, for tests. */
	push?: {
		transport?: WebhookTransport;
		resolver?: Resolver;
		now?: () => number;
	};
	/**
	 * The runtime ends TLS before the server sees a request, as Workers do, so
	 * an address taken from a request is HTTPS unless it is on localhost.
	 */
	assumeHttps?: boolean;
	/**
	 * Built dashboard directory (`core/ux/dist`). When set, this instance serves
	 * it beside the API so one process runs both. The Worker leaves it unset and
	 * serves the same files as Workers static assets instead.
	 */
	dashboardDir?: string;
};

/** Who does what no person or agent does, as people are told of it. */
const GATEWAY = {
	kind: "system",
	id: "gateway",
	name: "The gateway",
} as const;

export function createServer(options: CreateServerOptions = {}) {
	const config = options.config ?? configFromEnv();
	// Environment providers, or a registry a caller injects: the default
	// workspace's overlay. The settings store copies it and never writes into it.
	const registry = options.registry ?? registryFromConfig(config);
	const mongo = config.mongodbUrl
		? controlPlaneConnection(config.mongodbUrl, options.mongoSelectionTimeoutMs)
		: undefined;
	const workspaces = new WorkspaceStore(mongo);
	const providers = new ProviderSettingsStore(config, registry, mongo);
	const routing = new RoutingSettingsStore(
		(options.failover ?? new FailoverPolicyStore(config.failover)).get(),
		mongo,
	);
	const modelCatalog = options.modelCatalog ?? new ModelCatalogService();
	const telemetry =
		options.telemetry ??
		new TelemetryService({
			sink: config.mongodbUrl
				? new MongoTelemetrySink(config.mongodbUrl)
				: undefined,
			flushIntervalMs: options.releaseMongoPerRequest ? 0 : undefined,
		});

	// Priced by the connection's implementation kind, which every call site
	// knows; custom OpenAI-compatible endpoints stay unpriced.
	telemetry.setPricingResolver((id, provider, kind) => {
		if (!kind || kind === "openai-compatible") return undefined;
		const model = id.startsWith(`${provider}/`)
			? id.slice(provider.length + 1)
			: id;
		return modelCatalog.getPricing(kind, model);
	});

	const router = new ModelRouter(telemetry);
	const tokens = new ApiTokenStore(mongo);
	const agentTokens = new AgentTokenStore(mongo);
	const accounts = new AccountStore({
		mongo,
		defaultWorkspaceId: () => workspaces.defaultWorkspaceId(),
		setupToken: config.setupToken,
	});
	const gatewayData = new GatewayData(
		config.mongodbUrl,
		options.mongoSelectionTimeoutMs,
	);
	const synapseRepository = config.mongodbUrl
		? new MongoSynapseRepository(
				config.mongodbUrl,
				(details) => {
					// Repository-level logging covers REST, MCP and health probes equally.
					if (options.releaseMongoPerRequest) {
						const log =
							details.event === "synapse.storage_failed"
								? console.error
								: console.info;
						log(details.event, details);
					} else if (details.event === "synapse.storage_failed")
						server.log.error(details, details.event);
					else server.log.info(details, details.event);
				},
				options.mongoSelectionTimeoutMs,
			)
		: new MemorySynapseRepository();
	const synapse = new SynapseService(synapseRepository, {
		timeZone: config.synapseTimeZone ?? "UTC",
		// Agents hear of notes that change around them through their webhooks.
		onChange: (change) => appEvents.onSynapseChanged(change),
		onFlag: (change) => appEvents.onFlag(change),
		onProposal: async (proposal) => {
			const workspaceId = await workspaceOfSpace(proposal.space);
			if (!workspaceId) return;
			const { id, name, kind } = proposal.author;
			people.tell(workspaceId, "admins", {
				key: `proposal:${proposal.id}`,
				type: "proposal.waiting",
				at: proposal.createdAt,
				proposalId: proposal.id,
				action: proposal.action,
				title: proposal.title,
				by: { id, name, kind: kind === "api-token" ? "system" : kind },
			});
		},
	});
	/** The workspace a shared space belongs to, or null for a space of no one workspace. */
	const workspaceOfSpace = async (space: string) =>
		space === "shared"
			? workspaces.defaultWorkspaceId()
			: space.startsWith("shared-")
				? space.slice("shared-".length)
				: null;
	// What is built on the notes: capture, retrieval, commitments, briefings,
	// and the maintenance job the background sweep runs.
	const knowledge = synapseFeatures(synapse, {
		maintenance: {
			log: (message, details) => server.log.error(details, message),
		},
	});
	const botRepository = mongo
		? new MongoBotRepository(mongo)
		: new MemoryBotRepository();
	const bots = new BotService(botRepository);
	const botWebRequests = new BotWebRequestStore(mongo);
	const agentWebhookRepository = mongo
		? new MongoAgentWebhookRepository(mongo)
		: new MemoryAgentWebhookRepository();
	const webhookTransport =
		options.agentWebhooks?.transport ??
		(options.webTransport === "fetch"
			? fetchWebhookTransport()
			: nodeWebhookTransport());
	const webhookAgents = {
		find: async (id: string) => {
			const agent = await agentTokens.find(id);
			return (
				agent && {
					name: agent.name,
					workspaceId: agent.workspaceId,
					status: agent.status,
					permissions: agent.permissions,
				}
			);
		},
	};
	/** Whether an agent is woken about its board cards. */
	const hearsCards = async (workspaceId: string, agentId: string) => {
		const permissions = (await agentTokens.find(agentId))?.permissions ?? [];
		return (
			BOARD_WORK_GRANTS.every((grant) => permissions.includes(grant)) &&
			(await agentWebhookRepository.active(workspaceId, [agentId])).some(
				(webhook) => webhook.events.includes("board"),
			)
		);
	};
	/**
	 * What a webhook checks before it tells an agent, its MCP clients and its
	 * inbox are held to as well: the card is still its own, the mention unread.
	 */
	const stillHolds = async (
		w: string,
		id: string,
		event: AgentWakeEvent,
	): Promise<boolean> => {
		switch (event.type) {
			case "loop.assigned":
				return (
					!!(await directory.resolve(w, { kind: "agent", id }))?.loopAct &&
					assignments.mayNotify(w, id, event)
				);
			case "card.assigned":
			case "card.answered":
			case "card.decided":
			case "card.returned":
			case "card.hold_ended":
			case "card.changed":
				return board.mayNotify(w, id, event);
			case "thread.mentioned":
			case "thread.changed":
				return threads.mayNotify(w, id, event);
			case "decision.assigned":
			case "decision.outcome":
			case "decision.reassigned":
			case "decision.waiting":
				return organization.mayNotify(w, { kind: "agent", id }, event);
			case "flag.filed":
				return (
					(await synapseRepository.getFlag(event.flagId))?.status === "open"
				);
			case "commitment.overdue": {
				const workspace = await workspaces.get(w);
				return (
					!!workspace &&
					knowledge.commitments.stillOverdue(
						event.space === "agent"
							? agentSpaceId(id)
							: event.space === "global"
								? event.space
								: sharedSpaceId(workspace),
						event.title,
						event.due,
					)
				);
			}
			case "agent.token_expiring":
				return (await agentTokens.find(id))?.expiresAt === event.expiresAt;
			case "webhook.stopped":
				return (await agentWebhookRepository.get(w, id))?.status === "disabled";
			case "budget.reached":
				return (
					Date.parse(event.resetsAt) > Date.now() && budgets.limits(w, event)
				);
			case "video.finished":
				return video.unseen(w, event.jobId);
			default:
				return true;
		}
	};
	// Browser push for people. The endpoint of a browser is a URL that a caller
	// names, so only a transport that pins the checked address may send to it.
	const pushTransport = options.push?.transport ?? webhookTransport;
	const pushAvailable = pushTransport.pinsAddress;
	const vapidKeys = new VapidKeys(mongo);
	const pushSubscriptions = mongo
		? new MongoPushSubscriptionRepository(mongo)
		: new MemoryPushSubscriptionRepository();
	const personSettings = new PersonSettings(mongo);
	const pushChannel = new PushChannel({
		subscriptions: pushSubscriptions,
		keys: vapidKeys,
		sessionsOf: (userId) => accounts.sessionsOf(userId),
		transport: pushTransport,
		resolver: options.push?.resolver ?? systemResolver,
		...(config.publicUrl ? { publicUrl: config.publicUrl } : {}),
	});
	const personNotices = mongo
		? new MongoPersonNoticeQueue(mongo)
		: new MemoryPersonNoticeQueue();
	const people: PeopleNotifier = new PeopleNotifier({
		available: pushAvailable,
		queue: personNotices,
		settings: personSettings,
		channel: pushChannel,
		admins: async (workspaceId) => {
			const workspace = await workspaces.get(workspaceId);
			if (!workspace) return [];
			return (await accounts.workspaceMembers(workspace)).members
				.filter((member) => member.role === "admin")
				.map((member) => member.id);
		},
		// Time passed since: the person can have left, or done it already.
		holds: async (w, userId, notice, via) => {
			const workspace = await workspaces.get(w);
			if (!workspace || workspace.archivedAt) return false;
			const member = await accounts.workspaceMember(w, userId);
			if (!member || (via === "admin" && member.role !== "admin")) return false;
			switch (notice.type) {
				case "card.question":
				case "card.review":
				case "card.assigned":
					return board.personNoticeHolds(w, userId, notice);
				case "thread.mentioned":
				case "thread.replied":
					return threads.messageUnread(w, userId, notice.threadId, notice.seq);
				case "decision.unassigned":
					return organization.unassigned(w, notice.caseId);
				case "budget.used_up":
					return (
						Date.parse(notice.resetsAt) > Date.now() &&
						budgets.limits(w, notice)
					);
				case "agent.token_expiring":
					return (
						(await agentTokens.find(notice.agentId))?.expiresAt ===
						notice.expiresAt
					);
				case "decision.assigned":
					return organization.mayNotify(
						w,
						{ kind: "user", id: userId },
						{ type: notice.type, caseId: notice.caseId, outcomeId: null },
					);
				case "proposal.waiting":
					return (
						(await synapseRepository.getProposal(notice.proposalId))?.status ===
						"pending"
					);
			}
		},
		...(options.push?.now ? { now: options.push.now } : {}),
		log: (message, details) =>
			server.log.error(
				details.error
					? { ...details, error: mongoErrorDetails(details.error) }
					: details,
				message,
			),
	});
	const inbox = new AgentInbox({
		repository: mongo
			? new MongoInboxRepository(mongo)
			: new MemoryInboxRepository(),
		mayDeliver: stillHolds,
	});
	const agentWebhooks: AgentWebhooks = new AgentWebhooks({
		inbox,
		// An agent's MCP clients are offered what its webhook can report.
		feed: {
			publish: async (w, id, notice) => mcpEvents?.publish(w, id, notice),
			listeners: async (w) => (await mcpEvents?.listeners(w)) ?? [],
		},
		// An agent that is woken about its cards hears of its loop steps as
		// card.assigned. One whose webhook did not choose Board cards still
		// gets loop.assigned, so a webhook set up before loop cards keeps waking.
		mayDeliverLoopAssignment: async (w, id, event) =>
			!(await hearsCards(w, id)) &&
			!!(await directory.resolve(w, { kind: "agent", id }))?.loopAct &&
			assignments.mayNotify(w, id, event),
		mayDeliverDecision: (w, id, event) =>
			organization.mayNotify(w, { kind: "agent", id }, event),
		mayDeliverCard: (w, id, event) => board.mayNotify(w, id, event),
		mayDeliverThread: (w, id, event) => threads.mayNotify(w, id, event),
		mayDeliver: stillHolds,
		repository: agentWebhookRepository,
		deliveryLog: mongo
			? new MongoAgentWebhookLog(mongo)
			: new MemoryAgentWebhookLog(),
		agents: webhookAgents,
		workspaces,
		transport: webhookTransport,
		resolver:
			options.agentWebhooks?.resolver ??
			(webhookTransport.pinsAddress ? systemResolver : undefined),
		timing: options.agentWebhooks?.timing,
		timeoutMs: options.agentWebhooks?.timeoutMs,
		// A Worker request's background work has about 30 seconds: it sends
		// the first POST, and its retries wait for a later request's sweep.
		maxTimerMs:
			options.webTransport === "fetch"
				? (options.agentWebhooks?.timing?.gapMs ?? 5_000) + 1_000
				: 60_000,
		log: (message, details) => server.log.error(details, message),
	});
	// What else happens in the app that an agent's webhook reports: Synapse,
	// the agent itself, and its workspace.
	const appEvents = new AppEvents({
		webhooks: agentWebhooks,
		agents: webhookAgents,
		workspaces,
		active: async (workspaceId) => {
			const workspace = await workspaces.get(workspaceId);
			return workspace ? agentTokens.active(workspace) : [];
		},
	});
	const reminders = new Reminders(mongo);
	// An app that signs in to an agent with OAuth is recorded in that agent's
	// history; the agent's own record decides what the app may do.
	const oauthAgents: OAuthAgents = {
		permissions: async (workspaceId, agentId) => {
			const agent = await agentTokens.find(agentId);
			if (!agent || agent.auth !== "oauth") return null;
			const own = agent.workspaceId ?? (await workspaces.defaultWorkspaceId());
			return own === workspaceId ? agent.permissions : null;
		},
		record: async (workspaceId, agentId, action, detail, actorName, app) => {
			const workspace = await workspaces.get(workspaceId);
			if (!workspace) return;
			await agentTokens.note(workspace, agentId, action, detail, actorName);
			if (app)
				await appEvents.onAgentApp(
					workspaceId,
					agentId,
					action === "connected"
						? {
								kind: "connected",
								app: app.name,
								approvedBy: actorName ?? null,
							}
						: {
								kind: "disconnected",
								app: app.name,
								reason: app.reason ?? "",
								by: actorName ?? null,
							},
				);
		},
	};
	const oauthRepository = mongo
		? new MongoOAuthRepository(mongo)
		: new MemoryOAuthRepository();
	const oauth = new OAuthService(oauthRepository, oauthAgents);
	const eventTransport = options.mcpEvents?.transport ?? webhookTransport;
	const eventResolver =
		options.mcpEvents?.resolver ??
		options.agentWebhooks?.resolver ??
		systemResolver;
	// POSTs to a URL that a client or an agent names, which it proves first.
	const callback = eventTransport.pinsAddress
		? new Callback(eventTransport, eventResolver)
		: undefined;
	const eventRepository =
		options.mcpEvents?.repository ??
		(mongo ? new MongoEventRepository(mongo) : undefined);
	const mcpEvents: McpEvents | undefined =
		eventRepository && callback
			? new McpEvents({
					repository: eventRepository,
					feeds:
						options.mcpEvents?.feeds ??
						(mongo
							? new MongoFeedRepository(mongo)
							: new MemoryFeedRepository()),
					timing: options.mcpEvents?.timing,
					permissions: async (agentId) => {
						const agent = await agentTokens.find(agentId);
						return agent?.status === "active" ? agent.permissions : null;
					},
					mayDeliver: stillHolds,
					callback,
					authorized: async (subscription) => {
						const agent = await agentTokens.find(subscription.agentId);
						if (
							!agent ||
							agent.status !== "active" ||
							!agent.permissions.includes("mcp:read") ||
							!agent.permissions.includes("mcp:call") ||
							(agent.workspaceId ?? (await workspaces.defaultWorkspaceId())) !==
								subscription.workspaceId
						)
							return false;
						const workspace = await workspaces.get(subscription.workspaceId);
						if (!workspace || workspace.archivedAt) return false;
						if (subscription.grantId) {
							const grant = await oauthRepository.getGrant(
								subscription.grantId,
							);
							if (
								!grant ||
								grant.agentId !== subscription.agentId ||
								grant.workspaceId !== subscription.workspaceId ||
								!grant.refresh ||
								Date.parse(grant.refresh.expiresAt) <= Date.now()
							)
								return false;
						}
						return true;
					},
				})
			: undefined;

	/**
	 * Whether decisions and loop steps report to agents: wherever MCP Events
	 * are offered, so every event type in their catalog has a source, and
	 * wherever webhooks have durable storage and a pinned transport.
	 */
	const noticeSources =
		!!mcpEvents || (!!eventRepository && webhookTransport.pinsAddress);

	const origin = (request: Parameters<typeof publicOrigin>[0]) =>
		publicOrigin(request, {
			publicUrl: config.publicUrl,
			assumeHttps: options.assumeHttps,
		});
	const proxies = new ProxyStore(config.web?.proxies ?? [], mongo);
	const web = new WebService({
		store: proxies,
		transport:
			options.webDirect?.transport ??
			(options.webTransport === "fetch" ? fetchTransport() : nodeTransport()),
		...(options.webDirect?.resolver
			? { resolver: options.webDirect.resolver }
			: {}),
		...(options.webFetch ? { fetchImpl: options.webFetch } : {}),
		telemetry,
		disabled: config.web?.disabled ?? false,
	});
	const webTools = web.available ? webToolSet(web) : undefined;
	const videoStore = new VideoStore(config.video?.connections ?? [], mongo);
	const videoJobs = new VideoJobStore(mongo);
	// A workspace's first budget is the monthly video budget it had before.
	const budgetStore = new BudgetStore(mongo, {
		seed: (workspaceId) => videoStore.budgetSeed(workspaceId),
	});
	const budgets = new BudgetService(budgetStore, {
		knownAgents: (workspace) => agentIds.ids(workspace),
		onChargeError: (error) =>
			console.error("gateway.budget_charge_failed", mongoErrorDetails(error)),
		// Every gateway process sees the spend pass a mark; one report is enough.
		onReached: async (reached) => {
			const key = `budget:${reached.key}`;
			if (!(await reminders.unmarked([key])).size) return;
			const { workspaceId, policy, percent, resetsAt } = reached;
			if (percent === 100)
				people.tell(workspaceId, "admins", {
					key,
					type: "budget.used_up",
					at: new Date().toISOString(),
					budgetId: policy.id,
					covers: policy.covers,
					limitUsd: policy.limitUsd,
					period: policy.period,
					resetsAt,
					by: GATEWAY,
				});
			await appEvents.onBudgetReached(reached);
			await reminders.mark(key, Date.parse(reached.resetsAt));
		},
	});
	// Every priced language model call counts on the budgets that cover it.
	telemetry.setSpendListener((spend) =>
		budgets.chargeLlm(
			spend.workspaceId,
			spend.caller,
			spend.model,
			spend.costUsd,
			spend.id,
		),
	);
	const video = new VideoService({
		store: videoStore,
		jobs: videoJobs,
		...(options.videoFetch ? { fetchImpl: options.videoFetch } : {}),
		telemetry,
		budgets,
		knownAgents: (workspace) => agentIds.ids(workspace),
		disabled: config.video?.disabled ?? false,
		onFinished: (job) => appEvents.onVideoFinished(job),
	});
	// The operator's off switch removes the tools, as it does `web_fetch`.
	const videoTools = video.available ? videoToolSet(video) : undefined;
	const orgRepository = mongo
		? new MongoOrganizationRepository(mongo)
		: new MemoryOrganizationRepository();
	const directory = organizationDirectory(
		workspaces,
		accounts,
		agentTokens,
		botRepository,
		oauth,
	);
	/** A case, and who asks for the decision, as people are told. */
	const askedFor = ({
		id,
		cardId,
		requester,
	}: Pick<StoredCase, "id" | "cardId" | "requester">) => ({
		caseId: id,
		cardId: cardId ?? null,
		by: { kind: requester.kind, id: requester.id, name: requester.name },
	});
	const organization: OrganizationService = new OrganizationService(
		orgRepository,
		directory,
		{
			now: options.organizationNow,
			// A decision asked from a board card is told to the card.
			cardDecided: (w, cardId, outcome) =>
				board.decided(w, cardId, {
					caseId: outcome.caseId,
					status: outcome.status,
					reason: outcome.reason,
					by: {
						kind: outcome.by.kind,
						id: outcome.by.id,
						name: outcome.by.name,
					},
				}),
			tellAdmins: (w, row, notice) =>
				people.tell(w, "admins", {
					key: notice.key,
					type: "decision.unassigned",
					at: notice.at,
					...askedFor(row),
				}),
			tellPerson: (w, row, notice) =>
				people.tell(w, [notice.recipient.id], {
					key: notice.key,
					type: "decision.assigned",
					at: notice.at,
					...askedFor(row),
				}),
			// Use the same durable-storage and pinned-transport capabilities as MCP push.
			...(noticeSources
				? {
						notify: (w, caseId, n) =>
							agentWebhooks.onOrganizationNotice(w, n.recipient.id, {
								key: n.key,
								event: {
									type: n.type,
									at: n.at,
									caseId,
									outcomeId: n.outcomeId,
								},
							}),
					}
				: {}),
		},
	);
	const loopRepo = mongo
		? new MongoLoopRepository(mongo)
		: new MemoryLoopRepository();
	const loopsFeature = new LoopsFeature(workspaces, loopRepo);
	const loops: LoopsService = new LoopsService(
		loopRepo,
		organization,
		directory,
		orgRepository,
		options.organizationNow,
		// Each run has a board card that follows it.
		{
			onRunSaved: async (record) => {
				await loopCards.project(record);
				await loopRepo.acknowledgeAssignment(record, "boardSyncAt");
			},
		},
	);
	const assignments: LoopsAssignments = new LoopsAssignments(
		loopRepo,
		(row) => loops.reconcileRun(row),
		noticeSources
			? (w, id, notice) => agentWebhooks.onLoopAssignment(w, id, notice)
			: undefined,
		undefined,
		(row) => loopCards.project(row),
		(workspaceId) => loopsFeature.enabled(workspaceId),
	);
	let orgSweep: Promise<void> | undefined;
	let nextOrgSweep = 0;
	const sweepOrganization = () => {
		orgSweep ??= organization
			.sweep()
			.then(() => assignments.sweep())
			.finally(() => {
				orgSweep = undefined;
			});
		return orgSweep;
	};
	const boardPeople = boardDirectory(
		workspaces,
		accounts,
		agentTokens,
		async (workspaceId, agentIds) => {
			const [webhooks, listeners] = await Promise.all([
				agentWebhookRepository.active(workspaceId, agentIds),
				mcpEvents ? mcpEvents.listeners(workspaceId) : ([] as string[]),
			]);
			// A webhook that did not choose the changes says nothing of them.
			const told = new Set(
				webhooks
					.filter((webhook) => wants(webhook, "card-changes"))
					.map((webhook) => webhook.agentId),
			);
			return new Map(
				agentIds.map((id): [string, AgentWake] => [
					id,
					told.has(id)
						? "webhook"
						: listeners.includes(id)
							? "listening"
							: "none",
				]),
			);
		},
	);
	const board: BoardService = new BoardService(
		mongo ? new MongoBoardRepository(mongo) : new MemoryBoardRepository(),
		boardPeople,
		{
			notify: (w, id, notice) => agentWebhooks.onBoardNotice(w, id, notice),
			changed: (w, change) => appEvents.onBoardChanged(w, change),
			people: people.tell,
			// Whether the card's agent was told of a decision, by its case.
			noticed: async (w, id, caseIds) => {
				const receipts = await agentWebhooks.receipts(
					w,
					id,
					caseIds.map(cardDecidedRef),
				);
				return new Map(
					caseIds.flatMap((caseId) => {
						const receipt = receipts.get(cardDecidedRef(caseId));
						return receipt ? [[caseId, receipt] as const] : [];
					}),
				);
			},
			now: options.boardNow,
		},
	);
	const threads: BoardThreadsService = new BoardThreadsService(
		mongo
			? new MongoBoardThreadRepository(mongo)
			: new MemoryBoardThreadRepository(),
		board,
		boardPeople,
		{
			notify: (w, id, notice) => agentWebhooks.onBoardNotice(w, id, notice),
			changed: (w, change) => appEvents.onBoardChanged(w, change),
			people: people.tell,
			now: options.boardNow,
		},
	);
	board.useThreads(threads);
	const files = new BoardFilesService(
		mongo
			? new MongoBoardFileRepository(mongo)
			: new MemoryBoardFileRepository(),
		board,
		threads,
		{ now: options.boardNow },
	);
	threads.useFiles(files);
	// What no change reports: only time passed.
	const watch = new AgentWatch({
		reminders,
		tell: async (w, id, { event, ...notice }) => {
			if (event.type === "agent.token_expiring")
				people.tell(w, "admins", {
					key: notice.key,
					type: event.type,
					at: event.at,
					agentId: id,
					name: (await agentTokens.find(id))?.name ?? "an agent",
					expiresAt: event.expiresAt,
					by: GATEWAY,
				});
			await agentWebhooks.onReminder(w, id, { ...notice, event });
		},
		agents: async () => {
			const home = await workspaces.defaultWorkspaceId();
			return (await agentTokens.active()).map((agent) => ({
				id: agent.id,
				name: agent.name,
				workspaceId: agent.workspaceId ?? home,
				expiresAt: agent.expiresAt,
				ttlDays: agent.ttlDays,
			}));
		},
		holdsEnded: (since, limit) => board.holdsEnded(since, limit),
		spaces: async () =>
			(await synapseRepository.listSpaceRecords()).map(({ id }) => id),
		overdue: (space, since) => knowledge.commitments.overdue(space, since),
		workspaceOf: workspaceOfSpace,
		videos: () => video.sweep(),
		now: options.boardNow,
		log: (message, details) => server.log.error(details, message),
	});
	// A decision asked on a card is an organization case about the card.
	const asker = ({ workspaceId, actor }: BoardCaller) => ({
		workspaceId,
		actor: { kind: actor.kind, id: actor.id },
	});
	board.useDecisions({
		ask: (caller, card, input) =>
			organization.askFromCard(asker(caller), card, input),
		list: (caller, cardId, limit) =>
			organization.cardDecisions(asker(caller), cardId, limit),
		pending: (workspaceId, cardId) =>
			organization.pendingCardDecisions(workspaceId, cardId),
	});
	const loopCards: LoopCards = new LoopCards(
		loopRepo,
		board,
		directory,
		(caller, id, runId, input) => loops.command(caller, id, runId, input),
	);
	board.useLoopSteps(loopCards);
	const ownWebhook =
		callback &&
		new OwnWebhook({
			webhooks: agentWebhooks,
			verify: (id, url, secret) =>
				callback.verify({ id, url, secret }, Date.now()),
			note: (agent, detail) =>
				agentTokens.note(
					agent.workspace,
					agent.actor.id,
					"updated",
					detail,
					`${agent.actor.name} (agent)`,
				),
		});
	/** How an agent hears of what concerns it, for its tool and the dashboard. */
	const statusOf = (agent: InboxOwner) =>
		notificationStatus(
			{
				webhooks: agentWebhooks,
				events: mcpEvents,
				inbox,
				selfService: !!ownWebhook,
			},
			agent,
		);
	const toolSets = [
		organizationToolSet(organization),
		loopsToolSet(loops, assignments, loopsFeature),
		boardToolSet(board, threads, files, {
			seen: (agent, about, before) =>
				inbox.markRead(agent.actor.id, { ...about, before }),
		}),
		notificationsToolSet(inbox, statusOf, ownWebhook),
		synapseToolSet(synapse, {
			features: knowledge,
			// A capture that names a page reads it as `web_fetch` would.
			...(webTools
				? {
						fetchPage: (agent, url, context) =>
							webTools.handlers.web_fetch(
								agent,
								{ url, maxChars: WEB_LIMITS.maxChars },
								context,
							) as Promise<WebFetchResult>,
					}
				: {}),
		}),
		modelToolSet({ providers, routing, router, telemetry, budgets }),
		// The operator's off switch removes the tool, not just its answers.
		...(webTools ? [webTools] : []),
		...(videoTools ? [videoTools] : []),
	];
	/** A bot has a Synapse space of its own, like an agent token. */
	const agentIds = {
		ids: async (workspace: WorkspaceRef) =>
			new Set([
				...(await agentTokens.ids(workspace)),
				...(await bots.bots(workspace.id)).map((bot) => bot.id),
			]),
	};
	let persistenceInitialized = false;
	const server = Fastify({
		pluginTimeout: options.pluginTimeout,
		logger:
			options.logger === false
				? false
				: {
						redact: ["req.headers.authorization"],
						// Fastify's own request fields, with the token of a video's or a
						// file's link masked: the token is the only credential for it.
						serializers: {
							req: (raw) => {
								// Fastify hands its own request, with `ip` and `host`.
								const request = raw as typeof raw & {
									ip?: string;
									host?: string;
								};
								const version = request.headers?.["accept-version"];
								return {
									method: request.method,
									url: redactDownloadUrl(request.url ?? ""),
									version: typeof version === "string" ? version : undefined,
									host: request.host,
									remoteAddress: request.ip,
									remotePort: request.socket?.remotePort,
								};
							},
						},
					},
	});

	const maintenance =
		options.maintenanceToken === undefined
			? undefined
			: registerMaintenanceRoutes(server, {
					token: options.maintenanceToken,
					ready: () => initializePersistence(server),
					sweep: () => sweepBackgroundWork(server, 1),
					drain: () => settleBackgroundWork(server),
				});

	// Before any route: a /v1 route without a declared scope fails to register.
	requireRouteScopes(server);
	server.register(cors, {
		origin: config.corsOrigins.includes("*") ? true : config.corsOrigins,
		methods: ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
	});
	// Install after CORS so browsers can read authentication failures too.
	server.after(() =>
		registerApiAccess(server, tokens, accounts, workspaces, config.setupToken),
	);
	server.register(healthRoutes, {
		config,
		persistenceInitialized: () => persistenceInitialized,
		synapseProbe:
			synapseRepository instanceof MongoSynapseRepository
				? () => synapseRepository.check()
				: undefined,
		// Worker clients belong to one request; never share pending I/O across them.
		synapseCacheMs: options.releaseMongoPerRequest ? 0 : 5000,
		pingTimeoutMs: options.mongoSelectionTimeoutMs,
	});
	server.register(authRoutes, {
		accounts,
		workspaces,
		data: gatewayData,
		clearData: async (fence) => {
			// Usage queued before the clear is written now if possible. The rest
			// is held aside: dropped once the data is deleted, so a later flush
			// can't restore it, and requeued if the clear fails.
			await telemetry.drain().catch(() => false);
			const held = telemetry.takePending();
			try {
				await gatewayData.clear(fence);
			} catch (error) {
				telemetry.restorePending(held);
				throw error;
			}
			workspaces.forgetDefault();
			vapidKeys.forget();
		},
	});
	server.register(notificationRoutes, {
		notices: personNotices,
		workspaces,
	});
	server.register(pushRoutes, {
		available: pushAvailable,
		keys: vapidKeys,
		subscriptions: pushSubscriptions,
		channel: pushChannel,
		settings: personSettings,
		origin,
	});
	server.register(teamRoutes, {
		accounts,
		workspaces,
		forget: (userId) =>
			Promise.all([
				pushSubscriptions.removeUser(userId),
				personSettings.remove(userId),
				personNotices.removeUser(userId),
			]),
	});
	server.register(workspaceRoutes, { workspaces });
	server.register(oauthSignInRoutes, { oauth });
	server.register(catalogRoutes, { catalog: modelCatalog });
	// Everything a workspace owns lives under its id. The access hook resolves
	// and authorizes `:workspace` before any of these handlers run.
	server.register(
		async (scoped) => {
			scoped.register(modelsRoutes, {
				providers,
				onChanged: (workspaceId, by) =>
					appEvents.onModelsChanged(workspaceId, "models", by),
			});
			scoped.register(failoverRoutes, {
				providers,
				routing,
				onChanged: (workspaceId, by) =>
					appEvents.onModelsChanged(workspaceId, "failover", by),
			});
			scoped.register(routingRoutes, {
				routing,
				providers,
				onChanged: (workspaceId, change, by) =>
					appEvents.onModelsChanged(workspaceId, change, by),
			});
			scoped.register(chatRoutes, {
				providers,
				routing,
				router,
				telemetry,
				budgets,
				corsOrigins: config.corsOrigins,
			});
			scoped.register(decisionsRoutes, { providers, telemetry, budgets });
			scoped.register(budgetRoutes, { budgets });
			scoped.register(telemetryRoutes, { telemetry });
			scoped.register(apiTokenRoutes, { tokens });
			scoped.register(agentTokenRoutes, {
				tokens: agentTokens,
				oauth,
				webhooks: agentWebhooks,
				events: appEvents,
			});
			scoped.register(agentRoutes, { agentTokens, bots, oauth });
			scoped.register(agentWebhookRoutes, {
				webhooks: agentWebhooks,
				agentTokens,
				bots,
				status: statusOf,
			});
			scoped.register(memberRoutes, { accounts });
			scoped.register(synapseRoutes, {
				synapse,
				features: knowledge,
				...(web.available
					? {
							fetchPage: (request, url, deadline) =>
								web.fetch(
									requestWorkspace(request),
									request.telemetryCaller ?? {
										id: "synapse:capture",
										name: "Synapse capture",
										kind: "user" as const,
									},
									{ url, maxChars: WEB_LIMITS.maxChars },
									{ deadline },
								),
						}
					: {}),
				agentTokens: agentIds,
				agentName: async (workspace, id) =>
					(await bots.bots(workspace.id)).find((bot) => bot.id === id)?.name ??
					(await agentTokens.find(id))?.name ??
					null,
				// The proposing agent hears the decision through its webhook.
				onProposalDecided: (workspaceId, proposal) =>
					agentWebhooks.onProposalDecided(workspaceId, proposal),
			});
			scoped.register(organizationRoutes, { organization });
			scoped.register(loopsRoutes, {
				loops,
				organization,
				assignments,
				feature: loopsFeature,
			});
			scoped.register(boardRoutes, { board, threads });
			scoped.register(boardFileRoutes, { files });
			scoped.register(botRoutes, { bots, webRequests: botWebRequests });
			scoped.register(webRoutes, {
				store: proxies,
				web,
				onChanged: (workspaceId, change, by) =>
					appEvents.onWebChanged(workspaceId, change, by),
			});
			scoped.register(videoRoutes, { store: videoStore, video, origin });
			scoped.register(overviewRoutes, {
				accounts,
				agentTokens,
				tokens,
				bots,
				botWebRequests,
				oauth,
				synapse,
				proxies,
				web,
				telemetry,
			});
		},
		{ prefix: "/v1/:workspace" },
	);
	// A finished video's link: the token in it is the capability.
	server.register(videoDownloadRoutes, { video });
	// The link an agent is given to a file on the board works the same way.
	server.register(boardFileDownloadRoutes, { files });
	// How an MCP app signs in to an agent without a token to copy.
	server.register(oauthRoutes, {
		oauth,
		origin,
		dashboardUrl: config.dashboardUrl,
	});
	// Agents reach their workspace through their token: one tool set per feature.
	server.register(mcpRoutes, {
		events: mcpEvents,
		toolSets,
		agentTokens,
		oauth,
		origin,
		workspaces,
		corsOrigins: config.corsOrigins,
		version: packageJson.version,
	});
	if (options.dashboardDir) registerDashboard(server, options.dashboardDir);

	const initialize = async (onError?: PersistenceErrorHandler) => {
		let initialized = true;
		let defaultWorkspace: WorkspaceRef | undefined;
		try {
			defaultWorkspace = await workspaces.defaultWorkspace();
			await Promise.all([
				providers.ensureIndexes(),
				tokens.ensureIndexes(),
				agentTokens.ensureIndexes(),
				proxies.ensureIndexes(),
				videoStore.ensureIndexes(),
				videoJobs.ensureIndexes(),
				budgetStore.ensureIndexes(),
			]);
			await providers.check(defaultWorkspace);
		} catch (error) {
			initialized = false;
			server.log.warn(
				mongoErrorDetails(error),
				"Saved model settings could not be loaded; environment providers remain available.",
			);
			onError?.("providers", error);
		}
		try {
			// Creates the default workspace's routing document when it is missing.
			await routing.config(
				defaultWorkspace ?? (await workspaces.defaultWorkspace()),
			);
		} catch (error) {
			initialized = false;
			server.log.warn(
				mongoErrorDetails(error),
				"Saved routing settings could not be initialized or loaded.",
			);
			onError?.("routing", error);
		}
		persistenceInitialized = initialized;
		return initialized;
	};
	initializers.set(server, initialize);
	if (!options.deferPersistence)
		server.addHook("onReady", async () => {
			await initialize();
		});

	const closeAll = async () => {
		// Every store drops its client even when another one fails to close;
		// a client left behind would be reused from a later request.
		const results = await Promise.allSettled([
			telemetry.close(),
			providers.close(),
			routing.close(),
			tokens.close(),
			agentTokens.close(),
			accounts.close(),
			workspaces.close(),
			gatewayData.close(),
			synapseRepository.close(),
			botRepository.close(),
			agentWebhookRepository.close(),
			oauthRepository.close(),
			proxies.close(),
			videoStore.close(),
			videoJobs.close(),
			budgetStore.close(),
		]);
		const failed = results.find(
			(result): result is PromiseRejectedResult => result.status === "rejected",
		);
		if (failed) throw failed.reason;
	};
	// A webhook POST whose retry waits longer than a timer is picked up here.
	// Workers have no timers between requests: webhook retries wait for the
	// sweep a later request starts (`catchUpBackgroundWork`).
	let sweeper: ReturnType<typeof setInterval> | undefined;
	if (!options.deferPersistence && options.backgroundTimers !== false)
		server.addHook("onReady", async () => {
			sweeper = setInterval(() => {
				sweepOrganization().catch(() => {});
				agentWebhooks.sweep().catch(() => {});
				knowledge.maintenance.sweep().catch(() => {});
				watch.sweep().catch(() => {});
				people.sweep().catch(() => {});
				mcpEvents?.catchUp();
			}, BOT_SWEEP_INTERVAL_MS);
			sweeper.unref();
		});
	backgrounds.set(server, {
		settle: async () => {
			await orgSweep;
			await agentWebhooks.idle();
			await mcpEvents?.idle();
			await knowledge.maintenance.idle();
			await watch.idle();
			await people.idle();
			// Budget charges for calls this request made.
			await budgets.idle();
		},
		sweep: async (maxMcpEvents = 50) => {
			await Promise.all([
				sweepOrganization(),
				agentWebhooks.sweep(),
				mcpEvents?.sweep(maxMcpEvents),
				knowledge.maintenance.sweep(),
				watch.sweep(),
				people.sweep(),
			]);
		},
		catchUp: () => {
			if (Date.now() >= nextOrgSweep) {
				nextOrgSweep = Date.now() + BOT_SWEEP_INTERVAL_MS;
				sweepOrganization().catch(() => {});
				watch.sweep().catch(() => {});
			}
			agentWebhooks.catchUp();
			mcpEvents?.catchUp();
		},
	});
	let backgroundClosing: Promise<PromiseSettledResult<void>[]> | undefined;
	const stopBackground = () => {
		backgroundClosing ??= Promise.allSettled([
			orgSweep,
			agentWebhooks.close(),
			mcpEvents?.close(),
			knowledge.maintenance.close(),
			watch.idle(),
			people.close(),
		]);
		return backgroundClosing;
	};
	server.addHook("preClose", async () => {
		clearInterval(sweeper);
		// Fastify waits for active HTTP handlers before onClose. Cancel producers
		// now so maintenance drains can finish and interrupted leases are handed back.
		// Await maintenance before closing the HTTP listener, including callers that
		// disconnected. allSettled observes failures; stores stay open until onClose.
		void stopBackground();
		await maintenance?.close();
	});
	server.addHook("onClose", async () => {
		const stopped = await stopBackground();
		modelCatalog.stop();
		await closeAll();
		const failed = stopped.find((result) => result.status === "rejected");
		if (failed?.status === "rejected") throw failed.reason;
	});

	if (options.releaseMongoPerRequest) releases.set(server, closeAll);

	return server;
}

/** Closes MongoDB sockets opened while handling one Worker request. */
export async function releaseRequestResources(
	server: ReturnType<typeof Fastify>,
): Promise<void> {
	await releases.get(server)?.();
}

/**
 * Settles once work started by requests but finished after them is done.
 * The Worker entry keeps a request's database clients until then.
 */
export async function settleBackgroundWork(
	server: ReturnType<typeof Fastify>,
): Promise<void> {
	await backgrounds.get(server)?.settle();
}

/**
 * Starts a sweep of webhook POSTs that are due, unless one started in the last
 * few seconds. The Worker entry calls it after each request, since it has no
 * timers between requests; `settleBackgroundWork` then waits for it.
 */
export function catchUpBackgroundWork(server: ReturnType<typeof Fastify>) {
	backgrounds.get(server)?.catchUp();
}

/** Starts webhook POSTs that nobody is working on, then waits for them. */
export async function sweepBackgroundWork(
	server: ReturnType<typeof Fastify>,
	maxMcpEvents = 50,
): Promise<void> {
	const background = backgrounds.get(server);
	await background?.sweep(maxMcpEvents);
	await background?.settle();
}

/** Loads durable settings inside a Worker request, after routes are compiled. */
export async function initializePersistence(
	server: ReturnType<typeof Fastify>,
	onError?: PersistenceErrorHandler,
): Promise<boolean> {
	return (await initializers.get(server)?.(onError)) ?? false;
}
