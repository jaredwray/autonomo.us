/// <reference types="vite/client" />
import type {
	AcceptInviteRequest,
	AddModelRequest,
	AddTeamMemberRequest,
	AgentConnectionList,
	AgentList,
	AgentNotificationStatus,
	AgentToken,
	AgentTokenSecret,
	AgentTokenSettings,
	AgentWebhook,
	AgentWebhookDeliveries,
	AgentWebhookDetails,
	AgentWebhookSecret,
	AgentWebhookTestResult,
	AnalyticsQuery,
	AnswerBoardCardRequest,
	ApiToken,
	ApiTokenSecret,
	ApiTokenSettings,
	ApproveOAuthSignInRequest,
	AskBoardCardDecisionRequest,
	AuthSession,
	AuthStatus,
	Board,
	BoardAssignees,
	BoardCard,
	BoardCardDecisions,
	BoardCardDiff,
	BoardFile,
	BoardFiles,
	BoardThread,
	BoardThreadSummary,
	BoardThreads,
	BotDetails,
	BotList,
	BotWebRequest,
	BotWebRequestList,
	BudgetList,
	BudgetPolicyInput,
	BudgetPolicyView,
	CiteSynapseEvidenceRequest,
	CreateAgentTokenRequest,
	CreateAgentWebhookRequest,
	CreateApiTokenRequest,
	CreateBoardCardRequest,
	CreateBotRequest,
	CreateProxyRequest,
	CreateSynapseCommitmentRequest,
	CreateSynapseFlagRequest,
	CreateSynapseNoteRequest,
	CreateTeamInviteRequest,
	CreateVideoConnectionRequest,
	CreateWorkspaceRequest,
	CurrentSession,
	DecideBotWebRequest,
	DecideSynapseFindingsRequest,
	DecideSynapseProposalRequest,
	FailoverPolicy,
	GatewayResponse,
	InvitePreview,
	ModelInfo,
	MoveBoardCardRequest,
	OAuthSignIn,
	OAuthSignInDecision,
	OpenBoardThreadRequest,
	PersonNoticeGroup,
	PersonNotifications,
	PostBoardThreadMessageRequest,
	ProviderSettings,
	ProxyConnection,
	ProxyList,
	ProxyTestRequest,
	PushRegistration,
	PushRenewal,
	PushStatus,
	PushTestResult,
	ReadNotificationsRequest,
	ResolveSynapseFlagRequest,
	RollAgentTokenRequest,
	RollApiTokenRequest,
	RoutingConfig,
	RoutingSettings,
	SaveSynapseAnswerRequest,
	SetBoardCardCodeRequest,
	SetSynapseDecisionStatusRequest,
	SetupCheck,
	SetupRequest,
	SynapseCaptureRequest,
	SynapseCaptureResult,
	SynapseCategory,
	SynapseCommitment,
	SynapseCommitmentEvent,
	SynapseCommitmentList,
	SynapseCommitmentStatus,
	SynapseDaily,
	SynapseEvidence,
	SynapseExport,
	SynapseFlag,
	SynapseFlagList,
	SynapseFlagStatus,
	SynapseGraph,
	SynapseHistory,
	SynapseImportRequest,
	SynapseImportResult,
	SynapseMaintenanceBatch,
	SynapseMaintenanceView,
	SynapseNote,
	SynapseNoteList,
	SynapseNoteView,
	SynapseProposal,
	SynapseProposalList,
	SynapseProposalStatus,
	SynapseQuery,
	SynapseRetrieval,
	SynapseRetrieveRequest,
	SynapseRevision,
	SynapseSpaceList,
	SynapseTemplate,
	SynapseUnresolvedLink,
	TeamInvite,
	TeamInviteSecret,
	TeamMember,
	TeamSettings,
	UpdateAgentTokenRequest,
	UpdateAgentWebhookRequest,
	UpdateApiTokenRequest,
	UpdateBoardCardRequest,
	UpdateBotRequest,
	UpdateBudgetPolicyRequest,
	UpdateProxyRequest,
	UpdateSynapseNoteRequest,
	UpdateTeamMemberRequest,
	UpdateVideoConnectionRequest,
	UpdateVideoLimitRequest,
	UpdateVideoPolicyRequest,
	UpdateWebPolicyRequest,
	UpdateWorkspaceRequest,
	UsageAnalytics,
	VideoConnection,
	VideoLimit,
	VideoLimitInput,
	VideoPolicy,
	VideoSettings,
	WebFetchRequest,
	WebFetchResult,
	WebPolicy,
	WorkspaceDetails,
	WorkspaceList,
	WorkspaceMembers,
	WorkspaceOverview,
	WorkspaceRole,
} from "@autonomo.us/common";

export type SinkStatus = {
	configured: boolean;
	healthy: boolean;
};

export type ProviderInfo = {
	name: string;
	kind: string;
};

function apiBase(): string {
	return import.meta.env?.VITE_API_URL ?? "";
}
/** The address an MCP app is given to reach this gateway's agents. */
export function mcpAddress(): string {
	return `${apiBase() || window.location.origin}/mcp`;
}

/**
 * The workspace the dashboard is showing. Every workspace-scoped call goes to
 * `/v1/<id>/…`; the shell sets it before rendering a workspace view.
 */
let currentWorkspace: string | null = null;
export function setCurrentWorkspace(id: string | null) {
	currentWorkspace = id;
}
export function currentWorkspaceId(): string | null {
	return currentWorkspace;
}
function ws(path: string, workspace = currentWorkspace): string {
	if (!workspace) throw new Error("Choose a workspace first.");
	return `/v1/${encodeURIComponent(workspace)}${path}`;
}

/**
 * A team member's session is revocable and expires, so it is kept in
 * localStorage to survive reloads; signing out deletes it on the server and
 * in the browser. A SETUP_TOKEN, used only during first-run setup, stays in
 * this tab's memory.
 */
const SESSION_KEY = "autonomous.session";
type Credential = { kind: "setup" | "session"; value: string };
let credential: Credential | null | undefined;
function current(): Credential | null {
	if (credential === undefined) {
		credential = null;
		try {
			const value = window.localStorage.getItem(SESSION_KEY);
			if (value) credential = { kind: "session", value };
		} catch {}
	}
	return credential;
}
export function clearCredential() {
	credential = null;
	try {
		window.localStorage.removeItem(SESSION_KEY);
	} catch {}
}
export function credentialKind(): Credential["kind"] | null {
	return current()?.kind ?? null;
}
export function setSessionToken(token: string) {
	credential = { kind: "session", value: token };
	try {
		window.localStorage.setItem(SESSION_KEY, token);
	} catch {}
}
/** Checks a setup token and returns what setup would keep or clear. */
export async function verifySetupToken(value: string): Promise<SetupCheck> {
	const response = await fetch(`${apiBase()}/v1/setup/token`, {
		headers: {
			accept: "application/json",
			authorization: `Bearer ${value}`,
		},
	});
	if (!response.ok)
		throw new Error(
			response.status === 401
				? "Enter the SETUP_TOKEN configured on the API."
				: await errorMessage(
						response,
						"Could not reach the API. Please retry.",
					),
		);
	const check = (await response.json()) as SetupCheck;
	clearCredential();
	credential = { kind: "setup", value };
	return check;
}
function authorize(headers: Headers) {
	const active = current();
	if (active) headers.set("authorization", `Bearer ${active.value}`);
	return active;
}
async function apiFetch(path: string, options: RequestInit = {}) {
	const headers = new Headers(options.headers);
	const active = authorize(headers);
	const response = await fetch(path, { ...options, headers });
	if (response.status === 401 && active === credential) {
		clearCredential();
		window.dispatchEvent(new Event("autonomous:authentication-required"));
	}
	return response;
}

async function errorMessage(response: Response, fallback: string) {
	try {
		const body = await response.json();
		return body.error?.message ?? body.message ?? fallback;
	} catch {
		return fallback;
	}
}

/** Sign-in calls report errors inline instead of resetting the dashboard. */
async function authRequest<T>(
	path: string,
	method: string,
	body?: unknown,
): Promise<T> {
	const headers = new Headers({ accept: "application/json" });
	if (body !== undefined) headers.set("content-type", "application/json");
	authorize(headers);
	const response = await fetch(`${apiBase()}${path}`, {
		method,
		headers,
		body: body === undefined ? undefined : JSON.stringify(body),
	});
	if (!response.ok)
		throw new Error(
			await errorMessage(response, `Request failed (${response.status})`),
		);
	return (response.status === 204 ? undefined : await response.json()) as T;
}

export async function fetchAuthStatus(): Promise<AuthStatus> {
	const response = await fetch(`${apiBase()}/v1/auth/status`, {
		headers: { accept: "application/json" },
	});
	if (!response.ok)
		throw new Error(
			await errorMessage(
				response,
				`The gateway did not respond (${response.status}).`,
			),
		);
	return response.json();
}
export async function completeSetup(input: SetupRequest) {
	const session = await authRequest<AuthSession>("/v1/setup", "POST", input);
	setSessionToken(session.token);
	return session;
}
export async function signIn(email: string, password: string) {
	const session = await authRequest<AuthSession>("/v1/auth/session", "POST", {
		email,
		password,
	});
	setSessionToken(session.token);
	return session;
}
export function previewInvite(token: string) {
	return authRequest<InvitePreview>("/v1/invites/preview", "POST", { token });
}
export async function acceptInvite(input: AcceptInviteRequest) {
	const session = await authRequest<AuthSession>(
		"/v1/invites/accept",
		"POST",
		input,
	);
	setSessionToken(session.token);
	return session;
}
export function changePassword(currentPassword: string, newPassword: string) {
	return authRequest<void>("/v1/auth/password", "PUT", {
		currentPassword,
		newPassword,
	});
}
export function fetchCurrentSession(): Promise<CurrentSession> {
	return getJson("/v1/auth/session");
}
/** Ends the session on the server when possible; the browser forgets it either way. */
export async function signOut() {
	if (current()?.kind === "session")
		await authRequest("/v1/auth/session", "DELETE").catch(() => {});
	clearCredential();
}

/** A person's own browser notifications: which browsers are on. */
export function fetchPushStatus(): Promise<PushStatus> {
	return getJson("/v1/push");
}
/** Turns this browser on for the session. Only after the person asked for it. */
export function registerPush(input: PushRegistration) {
	return authRequest<PushStatus>("/v1/push/subscriptions", "POST", input);
}
/** Null: this browser is not on for this person. */
export async function renewPush(
	input: PushRenewal,
): Promise<PushStatus | null> {
	const response = await apiFetch(`${apiBase()}${THIS_BROWSER}`, {
		method: "PUT",
		headers: { "content-type": "application/json" },
		body: JSON.stringify(input),
	});
	if (response.status === 404) return null;
	if (!response.ok)
		throw new Error(
			await errorMessage(response, `Request failed (${response.status})`),
		);
	return response.json();
}
const THIS_BROWSER = "/v1/push/subscriptions/current";
/** Turns off a browser by its id, or this one. */
export function removePush(id = "current") {
	return authRequest<void>(
		`/v1/push/subscriptions/${encodeURIComponent(id)}`,
		"DELETE",
	);
}
export function setMutedNotices(muted: PersonNoticeGroup[]) {
	return authRequest<PushStatus>("/v1/push/settings", "PUT", { muted });
}
export function testPush() {
	return authRequest<PushTestResult>("/v1/push/test", "POST");
}

export function fetchNotifications() {
	return authRequest<PersonNotifications>("/v1/notifications", "GET");
}
export function readNotifications(which: ReadNotificationsRequest) {
	return authRequest<PersonNotifications>(
		"/v1/notifications/read",
		"POST",
		which,
	);
}

async function getJson<T>(path: string): Promise<T> {
	const response = await apiFetch(`${apiBase()}${path}`, {
		headers: { accept: "application/json" },
	});
	if (!response.ok) {
		throw new Error(`GET ${path} failed with ${response.status}`);
	}
	return (await response.json()) as T;
}

export type ModelsData = {
	models: ModelInfo[];
	providers: ProviderInfo[];
};

export type ModelCatalog = {
	providers: Record<
		string,
		{
			name: string;
			models: Array<{
				id: string;
				name: string;
				released?: string;
				pricing?: { input: number; output: number };
			}>;
		}
	>;
};

export function fetchModels(): Promise<ModelsData> {
	return getJson<ModelsData>(ws("/models"));
}

export function fetchProviderSettings(): Promise<ProviderSettings> {
	return getJson<ProviderSettings>(ws("/providers"));
}

export function fetchModelCatalog(): Promise<ModelCatalog> {
	return getJson<ModelCatalog>("/v1/models/catalog");
}

export async function addModel(input: AddModelRequest): Promise<ModelInfo> {
	const response = await apiFetch(`${apiBase()}${ws("/models")}`, {
		method: "POST",
		headers: { "content-type": "application/json", accept: "application/json" },
		body: JSON.stringify(input),
	});
	if (!response.ok) {
		let message = "Could not add the model. Please try again.";
		try {
			const body = await response.json();
			message =
				typeof body.error?.message === "string" ? body.error.message : message;
		} catch {}
		throw new Error(message);
	}
	return response.json();
}

export async function fetchFailoverPolicy(): Promise<FailoverPolicy> {
	return getJson<FailoverPolicy>(ws("/failover"));
}

export function fetchRouting(): Promise<RoutingSettings> {
	return getJson<RoutingSettings>(ws("/routing"));
}

async function postJson<T>(
	path: string,
	method: string,
	body: unknown,
): Promise<T> {
	const response = await apiFetch(`${apiBase()}${path}`, {
		method,
		headers: { "content-type": "application/json", accept: "application/json" },
		body: JSON.stringify(body),
	});
	if (!response.ok)
		throw new Error(
			await errorMessage(response, `Request failed (${response.status})`),
		);
	return (await response.json()) as T;
}

export function updateRouting(config: RoutingConfig): Promise<RoutingSettings> {
	return postJson(ws("/routing"), "PUT", config);
}

export function sendChat(
	model: string,
	content: string,
): Promise<GatewayResponse> {
	return postJson(ws("/chat"), "POST", {
		model,
		messages: [{ role: "user", content }],
	});
}

export async function updateFailoverPolicy(
	policy: FailoverPolicy,
): Promise<FailoverPolicy> {
	const response = await apiFetch(`${apiBase()}${ws("/failover")}`, {
		method: "PUT",
		headers: { "content-type": "application/json", accept: "application/json" },
		body: JSON.stringify(policy),
	});
	if (!response.ok) {
		// Surface the API's own message (e.g. which target is unknown).
		let message = `PUT failover failed with ${response.status}`;
		try {
			const body = (await response.json()) as {
				error?: { message?: string };
			};
			message = body.error?.message ?? message;
		} catch {}
		throw new Error(message);
	}
	return (await response.json()) as FailoverPolicy;
}

export async function fetchDashboardData(
	query: AnalyticsQuery,
	signal?: AbortSignal,
): Promise<UsageAnalytics> {
	const params = new URLSearchParams();
	for (const [key, value] of Object.entries(query))
		if (value) params.set(key, value);
	const response = await apiFetch(
		`${apiBase()}${ws("/telemetry/analytics")}?${params}`,
		{
			signal: signal
				? AbortSignal.any([signal, AbortSignal.timeout(15000)])
				: AbortSignal.timeout(15000),
			headers: { accept: "application/json" },
		},
	);
	if (!response.ok)
		throw new Error(`Analytics request failed (${response.status})`);
	return response.json();
}

/**
 * The workspace's home page in one request: what is waiting, its agents,
 * the proxy budget, and health. `from`/`to` set the window bot replies are
 * counted in (the last day by default). `workspace` defaults to the one shown.
 */
export async function fetchWorkspaceOverview(
	query: { from?: string; to?: string } = {},
	signal?: AbortSignal,
	workspace = currentWorkspace,
): Promise<WorkspaceOverview> {
	const params = new URLSearchParams();
	for (const [key, value] of Object.entries(query))
		if (value) params.set(key, value);
	const response = await apiFetch(
		`${apiBase()}${ws("/overview", workspace)}${params.toString() ? `?${params}` : ""}`,
		{
			signal: signal
				? AbortSignal.any([signal, AbortSignal.timeout(15000)])
				: AbortSignal.timeout(15000),
			headers: { accept: "application/json" },
		},
	);
	if (!response.ok)
		throw new Error(
			await errorMessage(
				response,
				`The overview could not be loaded (${response.status}).`,
			),
		);
	return response.json();
}

export function fetchApiTokens(): Promise<ApiTokenSettings> {
	return getJson(ws("/api-tokens"));
}
export function createApiToken(
	input: CreateApiTokenRequest,
): Promise<ApiTokenSecret> {
	return postJson(ws("/api-tokens"), "POST", input);
}
export function updateApiToken(
	id: string,
	input: UpdateApiTokenRequest,
): Promise<ApiToken> {
	return postJson(ws(`/api-tokens/${encodeURIComponent(id)}`), "PATCH", input);
}
export function rollApiToken(
	id: string,
	input: RollApiTokenRequest,
): Promise<ApiTokenSecret> {
	return postJson(
		ws(`/api-tokens/${encodeURIComponent(id)}/roll`),
		"POST",
		input,
	);
}
export function revokeApiToken(id: string): Promise<ApiToken> {
	return postJson(ws(`/api-tokens/${encodeURIComponent(id)}`), "DELETE", {});
}

export function fetchAgentTokens(): Promise<AgentTokenSettings> {
	return getJson(ws("/agent-tokens"));
}
export function createAgentToken(
	input: CreateAgentTokenRequest,
): Promise<AgentTokenSecret> {
	return postJson(ws("/agent-tokens"), "POST", input);
}
export function updateAgentToken(
	id: string,
	input: UpdateAgentTokenRequest,
): Promise<AgentToken> {
	return postJson(
		ws(`/agent-tokens/${encodeURIComponent(id)}`),
		"PATCH",
		input,
	);
}
export function rollAgentToken(
	id: string,
	input: RollAgentTokenRequest,
): Promise<AgentTokenSecret> {
	return postJson(
		ws(`/agent-tokens/${encodeURIComponent(id)}/roll`),
		"POST",
		input,
	);
}
export function revokeAgentToken(id: string): Promise<AgentToken> {
	return postJson(ws(`/agent-tokens/${encodeURIComponent(id)}`), "DELETE", {});
}

export function fetchTeam(): Promise<TeamSettings> {
	return getJson("/v1/team");
}
export function addTeamMember(
	input: AddTeamMemberRequest,
): Promise<TeamMember> {
	return postJson("/v1/team", "POST", input);
}
export function updateTeamMember(
	id: string,
	input: UpdateTeamMemberRequest,
): Promise<TeamMember> {
	return postJson(`/v1/team/${encodeURIComponent(id)}`, "PATCH", input);
}
export async function resetTeamPassword(id: string, password: string) {
	return postJson<TeamMember>(
		`/v1/team/${encodeURIComponent(id)}/password`,
		"PUT",
		{ password },
	);
}
export function createTeamInvite(
	input: CreateTeamInviteRequest,
): Promise<TeamInviteSecret> {
	return postJson("/v1/team/invites", "POST", input);
}
export function revokeTeamInvite(id: string): Promise<TeamInvite> {
	return postJson(`/v1/team/invites/${encodeURIComponent(id)}`, "DELETE", {});
}
export function removeTeamMember(id: string): Promise<TeamMember> {
	return postJson(`/v1/team/${encodeURIComponent(id)}`, "DELETE", {});
}

export function fetchWorkspaces(): Promise<WorkspaceList> {
	return getJson("/v1/workspaces");
}
export function createWorkspace(
	input: CreateWorkspaceRequest,
): Promise<WorkspaceDetails> {
	return postJson("/v1/workspaces", "POST", input);
}
export function fetchWorkspace(id: string): Promise<WorkspaceDetails> {
	return getJson(`/v1/workspaces/${encodeURIComponent(id)}`);
}
export function updateWorkspace(
	id: string,
	input: UpdateWorkspaceRequest,
): Promise<WorkspaceDetails> {
	return postJson(`/v1/workspaces/${encodeURIComponent(id)}`, "PATCH", input);
}
export function setWorkspaceArchived(
	id: string,
	archived: boolean,
): Promise<WorkspaceDetails> {
	return postJson(
		`/v1/workspaces/${encodeURIComponent(id)}/${archived ? "archive" : "unarchive"}`,
		"POST",
		{},
	);
}
export function fetchWorkspaceMembers(id: string): Promise<WorkspaceMembers> {
	return getJson(`/v1/${encodeURIComponent(id)}/members`);
}
export function setWorkspaceMember(
	id: string,
	userId: string,
	role: WorkspaceRole,
): Promise<WorkspaceMembers> {
	return postJson(
		`/v1/${encodeURIComponent(id)}/members/${encodeURIComponent(userId)}`,
		"PUT",
		{ role },
	);
}
export function removeWorkspaceMember(
	id: string,
	userId: string,
): Promise<WorkspaceMembers> {
	return postJson(
		`/v1/${encodeURIComponent(id)}/members/${encodeURIComponent(userId)}`,
		"DELETE",
		{},
	);
}
/** A failed request whose HTTP status matters to the caller (404, 409). */
export class ApiError extends Error {
	readonly status: number;
	constructor(message: string, status: number) {
		super(message);
		this.name = "ApiError";
		this.status = status;
	}
}
async function apiRequest<T>(
	path: string,
	{
		method = "GET",
		body,
		signal,
	}: { method?: string; body?: unknown; signal?: AbortSignal } = {},
): Promise<T> {
	const headers = new Headers({ accept: "application/json" });
	if (body !== undefined) headers.set("content-type", "application/json");
	const response = await apiFetch(`${apiBase()}${path}`, {
		method,
		headers,
		body: body === undefined ? undefined : JSON.stringify(body),
		signal,
	});
	if (!response.ok)
		throw new ApiError(
			await errorMessage(response, `Request failed (${response.status})`),
			response.status,
		);
	return (response.status === 204 ? undefined : await response.json()) as T;
}
const spacePath = (space: string) =>
	ws(`/synapse/spaces/${encodeURIComponent(space)}`);
const notePath = (space: string, title: string) =>
	`${spacePath(space)}/notes/${encodeURIComponent(title)}`;

export function fetchSynapseSpaces(): Promise<SynapseSpaceList> {
	return apiRequest(ws("/synapse/spaces"));
}
export function fetchSynapseTemplates(): Promise<{
	templates: SynapseTemplate[];
}> {
	return apiRequest(ws("/synapse/templates"));
}
export function fetchSynapseNotes(
	space: string,
	query: SynapseQuery = {},
): Promise<SynapseNoteList> {
	const params = new URLSearchParams();
	const { where, ...rest } = query;
	for (const [key, value] of Object.entries(rest))
		if (value !== undefined && value !== "") params.set(key, String(value));
	for (const [key, value] of Object.entries(where ?? {}))
		params.set(`where.${key}`, String(value));
	const search = params.toString();
	return apiRequest(`${spacePath(space)}/notes${search ? `?${search}` : ""}`);
}
export function createSynapseNote(
	space: string,
	input: CreateSynapseNoteRequest,
): Promise<SynapseNote> {
	return apiRequest(`${spacePath(space)}/notes`, {
		method: "POST",
		body: input,
	});
}
export function fetchSynapseNote(
	space: string,
	title: string,
): Promise<SynapseNoteView> {
	return apiRequest(notePath(space, title));
}
export function updateSynapseNote(
	space: string,
	title: string,
	input: UpdateSynapseNoteRequest,
): Promise<SynapseNote> {
	return apiRequest(notePath(space, title), {
		method: "PATCH",
		body: input,
	});
}
export function appendSynapseNote(
	space: string,
	title: string,
	text: string,
	template?: string,
): Promise<SynapseNote> {
	return apiRequest(`${notePath(space, title)}/append`, {
		method: "POST",
		body: { text, template },
	});
}
/** With `revision`, only that revision is deleted; a newer one answers 409. */
export function deleteSynapseNote(
	space: string,
	title: string,
	revision?: number,
): Promise<void> {
	const query = revision === undefined ? "" : `?revision=${revision}`;
	return apiRequest(`${notePath(space, title)}${query}`, {
		method: "DELETE",
	});
}
export function fetchSynapseUnresolved(
	space: string,
): Promise<{ links: SynapseUnresolvedLink[] }> {
	return apiRequest(`${spacePath(space)}/unresolved`);
}
export function fetchSynapseCategories(
	space: string,
): Promise<{ categories: SynapseCategory[] }> {
	return apiRequest(`${spacePath(space)}/categories`);
}
export function fetchSynapseGraph(space: string): Promise<SynapseGraph> {
	return apiRequest(`${spacePath(space)}/graph`);
}
export function fetchSynapseDaily(
	space: string,
	date: string,
): Promise<SynapseDaily> {
	return apiRequest(`${spacePath(space)}/daily/${encodeURIComponent(date)}`);
}
export function fetchSynapseExport(space: string): Promise<SynapseExport> {
	return apiRequest(`${spacePath(space)}/export`);
}
/** The space as an Obsidian-compatible zip, fetched with the session credential. */
export async function fetchSynapseExportZip(space: string): Promise<Blob> {
	const response = await apiFetch(
		`${apiBase()}${spacePath(space)}/export?format=zip`,
		{
			headers: { accept: "application/zip" },
		},
	);
	if (!response.ok)
		throw new ApiError(
			await errorMessage(response, `Export failed (${response.status})`),
			response.status,
		);
	return response.blob();
}
export function importSynapseNotes(
	space: string,
	input: SynapseImportRequest,
): Promise<SynapseImportResult> {
	return apiRequest(`${spacePath(space)}/import`, {
		method: "POST",
		body: input,
	});
}
/** A note's past revisions, newest first. A deleted note keeps its history. */
export function fetchSynapseHistory(
	space: string,
	title: string,
): Promise<SynapseHistory> {
	return apiRequest(`${notePath(space, title)}/history`);
}
export function fetchSynapseRevision(
	space: string,
	title: string,
	revision: number,
): Promise<SynapseRevision> {
	return apiRequest(`${notePath(space, title)}/history/${revision}`);
}
/** Writes a past revision back as the newest one. */
export function restoreSynapseRevision(
	space: string,
	title: string,
	revision: number,
	/** The note's revision as the page shows it (0: no note). A note that moved on is a 409. */
	expected: number,
): Promise<SynapseNote> {
	return apiRequest(
		`${notePath(space, title)}/history/${revision}/restore?expected=${expected}`,
		{ method: "POST" },
	);
}
/** Adds a line to the note's Evidence section; the passage must be in the source. */
export function citeSynapseEvidence(
	space: string,
	title: string,
	input: CiteSynapseEvidenceRequest,
): Promise<{ note: SynapseNote; evidence: SynapseEvidence }> {
	return apiRequest(`${notePath(space, title)}/evidence`, {
		method: "POST",
		body: input,
	});
}
export function setSynapseDecisionStatus(
	space: string,
	title: string,
	input: SetSynapseDecisionStatusRequest,
): Promise<SynapseNote> {
	return apiRequest(`${notePath(space, title)}/status`, {
		method: "POST",
		body: input,
	});
}
/** Makes a draft answer approved knowledge. Only a signed-in person may. */
export function approveSynapseAnswer(
	space: string,
	title: string,
): Promise<SynapseNote> {
	return apiRequest(`${notePath(space, title)}/approve`, { method: "POST" });
}
/** "Save to Synapse": keeps a page, text, or a document as a source note. */
export function captureToSynapse(
	space: string,
	input: SynapseCaptureRequest,
): Promise<SynapseCaptureResult> {
	return apiRequest(`${spacePath(space)}/capture`, {
		method: "POST",
		body: input,
	});
}
export function retrieveSynapse(
	space: string,
	{ question, limit }: SynapseRetrieveRequest,
): Promise<SynapseRetrieval> {
	const params = new URLSearchParams({ question });
	if (limit !== undefined) params.set("limit", String(limit));
	return apiRequest(`${spacePath(space)}/retrieve?${params}`);
}
/** Saves an answer as a draft note that cites its evidence. */
export function saveSynapseAnswer(
	space: string,
	input: SaveSynapseAnswerRequest,
): Promise<SynapseNote> {
	return apiRequest(`${spacePath(space)}/answers`, {
		method: "POST",
		body: input,
	});
}
export function fetchSynapseCommitments(
	space: string,
	filter: {
		status?: SynapseCommitmentStatus;
		owner?: string;
		project?: string;
		overdue?: boolean;
	} = {},
): Promise<SynapseCommitmentList> {
	const params = new URLSearchParams();
	for (const [key, value] of Object.entries(filter))
		if (value !== undefined && value !== "") params.set(key, String(value));
	const search = params.toString();
	return apiRequest(
		`${spacePath(space)}/commitments${search ? `?${search}` : ""}`,
	);
}
export function createSynapseCommitment(
	space: string,
	input: CreateSynapseCommitmentRequest,
): Promise<SynapseCommitment> {
	return apiRequest(`${spacePath(space)}/commitments`, {
		method: "POST",
		body: input,
	});
}
/** Records what happened to a commitment: a new status, a new due date. */
export function recordSynapseCommitmentEvent(
	space: string,
	title: string,
	event: SynapseCommitmentEvent,
): Promise<SynapseCommitment> {
	return apiRequest(
		`${spacePath(space)}/commitments/${encodeURIComponent(title)}/events`,
		{ method: "POST", body: event },
	);
}
export function fetchSynapseMaintenance(
	space: string,
): Promise<SynapseMaintenanceView> {
	return apiRequest(`${spacePath(space)}/maintenance`);
}
/** Runs maintenance now; answers 409 while another run holds the space. */
export function runSynapseMaintenance(
	space: string,
): Promise<{ batch: SynapseMaintenanceBatch | null }> {
	return apiRequest(`${spacePath(space)}/maintenance/run`, { method: "POST" });
}
/** Applies or dismisses findings; a stale `revision` answers 409. */
export function decideSynapseFindings(
	space: string,
	input: DecideSynapseFindingsRequest,
): Promise<SynapseMaintenanceBatch> {
	return apiRequest(`${spacePath(space)}/maintenance/decide`, {
		method: "POST",
		body: input,
	});
}
export function fetchSynapseProposals(
	status?: SynapseProposalStatus,
): Promise<SynapseProposalList> {
	return apiRequest(
		ws(
			`/synapse/proposals${status ? `?status=${encodeURIComponent(status)}` : ""}`,
		),
	);
}
export function decideSynapseProposal(
	id: string,
	input: DecideSynapseProposalRequest,
	/** Defaults to the selected one; a batch keeps the one it began in. */
	workspace = currentWorkspace,
): Promise<SynapseProposal> {
	return apiRequest(
		ws(`/synapse/proposals/${encodeURIComponent(id)}/decide`, workspace),
		{ method: "POST", body: input },
	);
}
export function fetchSynapseFlags(
	options: { status?: SynapseFlagStatus; limit?: number; before?: string } = {},
): Promise<SynapseFlagList> {
	const query = new URLSearchParams();
	if (options.status) query.set("status", options.status);
	if (options.limit !== undefined) query.set("limit", String(options.limit));
	if (options.before) query.set("before", options.before);
	const search = query.toString();
	return apiRequest(ws(`/synapse/flags${search ? `?${search}` : ""}`));
}
export function createSynapseFlag(
	input: CreateSynapseFlagRequest,
): Promise<SynapseFlag> {
	return apiRequest(ws("/synapse/flags"), { method: "POST", body: input });
}
export function resolveSynapseFlag(
	id: string,
	input: ResolveSynapseFlagRequest,
): Promise<SynapseFlag> {
	return apiRequest(ws(`/synapse/flags/${encodeURIComponent(id)}/resolve`), {
		method: "POST",
		body: input,
	});
}

const botPath = (id?: string) =>
	ws(`/bots${id ? `/${encodeURIComponent(id)}` : ""}`);

export function fetchBots(): Promise<BotList> {
	return apiRequest(botPath());
}
/** A bot with its latest runs. */
export function fetchBot(id: string): Promise<BotDetails> {
	return apiRequest(botPath(id));
}
export function createBot(input: CreateBotRequest): Promise<BotDetails> {
	return apiRequest(botPath(), { method: "POST", body: input });
}
export function updateBot(
	id: string,
	input: UpdateBotRequest,
): Promise<BotDetails> {
	return apiRequest(botPath(id), { method: "PATCH", body: input });
}
export function deleteBot(id: string): Promise<void> {
	return apiRequest(botPath(id), { method: "DELETE" });
}
/** Sites a bot tried to fetch outside its web scope, and what was decided. */
export function fetchBotWebRequests(id: string): Promise<BotWebRequestList> {
	return apiRequest(`${botPath(id)}/web-requests`);
}
/** Approving also adds the site to the bot's approved sites. */
export function decideBotWebRequest(
	botId: string,
	requestId: string,
	approve: boolean,
): Promise<BotWebRequest> {
	return apiRequest(
		`${botPath(botId)}/web-requests/${encodeURIComponent(requestId)}/decide`,
		{ method: "POST", body: { approve } satisfies DecideBotWebRequest },
	);
}
const inWorkspace = (workspaceId: string | undefined, path: string) =>
	workspaceId ? `/v1/${encodeURIComponent(workspaceId)}${path}` : ws(path);
const agentPath = (id: string, rest = "") =>
	ws(`/agents/${encodeURIComponent(id)}${rest}`);

/**
 * Every agent of a workspace, whichever way it was made. The shown workspace
 * unless `workspaceId` names another, as approving a sign-in does.
 */
export function fetchAgents(workspaceId?: string): Promise<AgentList> {
	return apiRequest(inWorkspace(workspaceId, "/agents"));
}
/** The apps signed in to an OAuth agent. */
export function fetchAgentConnections(
	id: string,
): Promise<AgentConnectionList> {
	return apiRequest(agentPath(id, "/connections"));
}
export function disconnectAgentApp(
	id: string,
	connectionId: string,
): Promise<void> {
	return apiRequest(
		agentPath(id, `/connections/${encodeURIComponent(connectionId)}`),
		{ method: "DELETE" },
	);
}

/** An agent's webhook, or null; workspace admins only. */
export function fetchAgentWebhook(id: string): Promise<AgentWebhookDetails> {
	return apiRequest(agentPath(id, "/webhook"));
}
/** How the agent hears of what concerns it, and what is missing. */
export function fetchAgentNotifications(
	id: string,
): Promise<AgentNotificationStatus> {
	return apiRequest(agentPath(id, "/notifications"));
}
/** The webhook's latest deliveries, latest first, tests included. */
export function fetchAgentWebhookDeliveries(
	id: string,
	limit: number,
): Promise<AgentWebhookDeliveries> {
	return apiRequest(agentPath(id, `/webhook/deliveries?limit=${limit}`));
}
/** The signing secret is in the answer, and only there. */
export function createAgentWebhook(
	id: string,
	input: CreateAgentWebhookRequest,
): Promise<AgentWebhookSecret> {
	return apiRequest(agentPath(id, "/webhook"), { method: "POST", body: input });
}
/** Omitted fields are kept; `authKey: null` and `headers: null` remove them. */
export function updateAgentWebhook(
	id: string,
	input: UpdateAgentWebhookRequest,
): Promise<AgentWebhook> {
	return apiRequest(agentPath(id, "/webhook"), {
		method: "PATCH",
		body: input,
	});
}
export function deleteAgentWebhook(id: string): Promise<void> {
	return apiRequest(agentPath(id, "/webhook"), { method: "DELETE" });
}
export function rotateAgentWebhookSecret(
	id: string,
): Promise<AgentWebhookSecret> {
	return apiRequest(agentPath(id, "/webhook/secret"), { method: "POST" });
}
/** A real POST to the receiver, which may start a run there. */
export function testAgentWebhook(id: string): Promise<AgentWebhookTestResult> {
	return apiRequest(agentPath(id, "/webhook/test"), { method: "POST" });
}

const signInPath = (id: string) => `/oauth/sign-ins/${encodeURIComponent(id)}`;
/** An app's sign-in that waits for a person to decide it. */
export function fetchOAuthSignIn(id: string): Promise<OAuthSignIn> {
	return apiRequest(`/v1${signInPath(id)}`);
}
export function approveOAuthSignIn(
	workspaceId: string,
	id: string,
	input: ApproveOAuthSignInRequest,
): Promise<OAuthSignInDecision> {
	return apiRequest(inWorkspace(workspaceId, `${signInPath(id)}/approve`), {
		method: "POST",
		body: input,
	});
}
export function denyOAuthSignIn(id: string): Promise<OAuthSignInDecision> {
	return apiRequest(`/v1${signInPath(id)}/deny`, { method: "POST" });
}

const proxyPath = (name?: string, rest = "") =>
	ws(`/proxies${name ? `/${encodeURIComponent(name)}` : ""}${rest}`);

/** The workspace's proxy connections, its web policy, and this month's spend. */
export function fetchProxies(): Promise<ProxyList> {
	return apiRequest(proxyPath());
}
export function createProxy(
	input: CreateProxyRequest,
): Promise<ProxyConnection> {
	return apiRequest(proxyPath(), { method: "POST", body: input });
}
/** Omitting `apiKey` keeps the saved key. */
export function updateProxy(
	name: string,
	input: UpdateProxyRequest,
): Promise<ProxyConnection> {
	return apiRequest(proxyPath(name), { method: "PATCH", body: input });
}
export function deleteProxy(name: string): Promise<void> {
	return apiRequest(proxyPath(name), { method: "DELETE" });
}
/** A real, billable request through one connection only. */
export function testProxy(
	name: string,
	input: ProxyTestRequest,
): Promise<WebFetchResult> {
	return apiRequest(proxyPath(name, "/test"), { method: "POST", body: input });
}
export function fetchWebPolicy(): Promise<WebPolicy> {
	return apiRequest(ws("/web/policy"));
}
/** A stale `revision` is refused with 409. */
export function updateWebPolicy(
	input: UpdateWebPolicyRequest,
): Promise<WebPolicy> {
	return apiRequest(ws("/web/policy"), { method: "PUT", body: input });
}
/** The fetch an agent gets: plain request first, then the ladder. Billable. */
export function webFetch(input: WebFetchRequest): Promise<WebFetchResult> {
	return apiRequest(ws("/web/fetch"), { method: "POST", body: input });
}

const videoPath = (rest = "") => ws(`/video${rest}`);

/** The workspace's video connections, policy, this month's spend, and whether video is on. */
export function fetchVideoSettings(): Promise<VideoSettings> {
	return apiRequest(videoPath());
}
export function createVideoConnection(
	input: CreateVideoConnectionRequest,
): Promise<VideoConnection> {
	return apiRequest(videoPath("/connections"), { method: "POST", body: input });
}
/** Omitting `apiKey` keeps the saved key; `defaultModel: ""` clears it. */
export function updateVideoConnection(
	name: string,
	input: UpdateVideoConnectionRequest,
): Promise<VideoConnection> {
	return apiRequest(videoPath(`/connections/${encodeURIComponent(name)}`), {
		method: "PATCH",
		body: input,
	});
}
export function deleteVideoConnection(name: string): Promise<void> {
	return apiRequest(videoPath(`/connections/${encodeURIComponent(name)}`), {
		method: "DELETE",
	});
}
/** A stale `revision` is refused with 409. */
export function updateVideoPolicy(
	input: UpdateVideoPolicyRequest,
): Promise<VideoPolicy> {
	return apiRequest(videoPath("/policy"), { method: "PUT", body: input });
}
const videoLimitPath = (id?: string) =>
	videoPath(`/limits${id ? `/${encodeURIComponent(id)}` : ""}`);
/** Adds a video limit for everyone or chosen agents, on every video model or one. */
export function createVideoLimit(input: VideoLimitInput): Promise<VideoLimit> {
	return apiRequest(videoLimitPath(), { method: "POST", body: input });
}
export function updateVideoLimit(
	id: string,
	input: UpdateVideoLimitRequest,
): Promise<VideoLimit> {
	return apiRequest(videoLimitPath(id), { method: "PATCH", body: input });
}
export function deleteVideoLimit(id: string): Promise<void> {
	return apiRequest(videoLimitPath(id), { method: "DELETE" });
}

const budgetPath = (id?: string) =>
	ws(`/budgets${id ? `/${encodeURIComponent(id)}` : ""}`);
/** The workspace's budgets, each with what it has spent in its period now. */
export function fetchBudgets(): Promise<BudgetList> {
	return apiRequest(budgetPath());
}
export function createBudget(
	input: BudgetPolicyInput,
): Promise<BudgetPolicyView> {
	return apiRequest(budgetPath(), { method: "POST", body: input });
}
export function updateBudget(
	id: string,
	input: UpdateBudgetPolicyRequest,
): Promise<BudgetPolicyView> {
	return apiRequest(budgetPath(id), { method: "PATCH", body: input });
}
export function deleteBudget(id: string): Promise<void> {
	return apiRequest(budgetPath(id), { method: "DELETE" });
}

/** Use an explicit workspace so asynchronous organization actions stay in their original scope. */
export function organizationRequest<T>(
	workspaceId: string,
	path: string,
	options?: Parameters<typeof apiRequest>[1],
): Promise<T> {
	return apiRequest(ws(`/organization${path}`, workspaceId), options);
}

const boardPath = (path = "") => ws(`/board${path}`);
const cardPath = (id: string, path = "") =>
	boardPath(`/cards/${encodeURIComponent(id)}${path}`);
export function fetchBoard(signal?: AbortSignal): Promise<Board> {
	return apiRequest(boardPath(), { signal });
}
export function fetchBoardAssignees(): Promise<BoardAssignees> {
	return apiRequest(boardPath("/assignees"));
}
export function fetchBoardCard(
	id: string,
	signal?: AbortSignal,
): Promise<BoardCard> {
	return apiRequest(cardPath(id), { signal });
}
export function createBoardCard(
	input: CreateBoardCardRequest,
): Promise<BoardCard> {
	return apiRequest(boardPath("/cards"), { method: "POST", body: input });
}
export function updateBoardCard(
	id: string,
	input: UpdateBoardCardRequest,
): Promise<BoardCard> {
	return apiRequest(cardPath(id), { method: "PATCH", body: input });
}
export function moveBoardCard(
	id: string,
	input: MoveBoardCardRequest,
): Promise<BoardCard> {
	return apiRequest(cardPath(id, "/move"), { method: "POST", body: input });
}
export function answerBoardCard(
	id: string,
	input: AnswerBoardCardRequest,
): Promise<BoardCard> {
	return apiRequest(cardPath(id, "/answer"), { method: "POST", body: input });
}
export function noteBoardCard(id: string, text: string): Promise<BoardCard> {
	return apiRequest(cardPath(id, "/notes"), {
		method: "POST",
		body: { text },
	});
}
/** The decisions asked on a card, latest first. */
export function fetchBoardCardDecisions(
	id: string,
	signal?: AbortSignal,
): Promise<BoardCardDecisions> {
	return apiRequest(cardPath(id, "/decisions"), { signal });
}
/** Asks for a decision on a card, and returns the card. */
export function askBoardCardDecision(
	id: string,
	input: AskBoardCardDecisionRequest,
): Promise<BoardCard> {
	return apiRequest(cardPath(id, "/decisions"), {
		method: "POST",
		body: input,
	});
}
/**
 * Makes a card a coding card or a card of any work, links its pull request,
 * and attaches its diff. Returns the card, without the diff.
 */
export function setBoardCardCode(
	id: string,
	input: SetBoardCardCodeRequest,
): Promise<BoardCard> {
	return apiRequest(cardPath(id, "/code"), { method: "PUT", body: input });
}
/** A coding card's diff. */
export function fetchBoardCardDiff(
	id: string,
	signal?: AbortSignal,
): Promise<BoardCardDiff> {
	return apiRequest(cardPath(id, "/diff"), { signal });
}
export function deleteBoardCard(id: string): Promise<void> {
	return apiRequest(cardPath(id), { method: "DELETE" });
}

/**
 * Adds a file to the board. With `card`, the file is on the card. Without it,
 * the file waits for a message.
 */
export async function uploadBoardFile(
	file: File,
	{ card, signal }: { card?: string; signal?: AbortSignal } = {},
): Promise<BoardFile> {
	const query = new URLSearchParams({ name: file.name });
	if (file.type) query.set("type", file.type);
	if (card) query.set("card", card);
	const response = await apiFetch(
		`${apiBase()}${boardPath(`/files?${query}`)}`,
		{
			method: "POST",
			headers: {
				accept: "application/json",
				"content-type": "application/octet-stream",
			},
			body: file,
			signal,
		},
	);
	if (!response.ok)
		throw new ApiError(
			await errorMessage(response, `Upload failed (${response.status})`),
			response.status,
		);
	return response.json();
}
/** A card's files and those of its threads, latest first. */
export function fetchBoardCardFiles(
	id: string,
	signal?: AbortSignal,
): Promise<BoardFiles> {
	return apiRequest(cardPath(id, "/files"), { signal });
}
/** Gets the bytes of a file with the session credential. */
export async function fetchBoardFileContent(
	id: string,
	signal?: AbortSignal,
): Promise<Blob> {
	const response = await apiFetch(
		`${apiBase()}${boardPath(`/files/${encodeURIComponent(id)}/content`)}`,
		{ signal },
	);
	if (!response.ok)
		throw new ApiError(
			await errorMessage(response, `Download failed (${response.status})`),
			response.status,
		);
	return response.blob();
}
export function deleteBoardFile(id: string): Promise<void> {
	return apiRequest(boardPath(`/files/${encodeURIComponent(id)}`), {
		method: "DELETE",
	});
}

const threadPath = (id: string, path = "") =>
	boardPath(`/threads/${encodeURIComponent(id)}${path}`);
export function fetchBoardThreads(
	filter: {
		card?: string;
		status?: "open" | "resolved" | "all";
		mine?: boolean;
	} = {},
	signal?: AbortSignal,
): Promise<BoardThreads> {
	const query = new URLSearchParams();
	if (filter.card) query.set("card", filter.card);
	if (filter.status) query.set("status", filter.status);
	if (filter.mine) query.set("mine", "true");
	const search = query.toString();
	return apiRequest(boardPath(`/threads${search ? `?${search}` : ""}`), {
		signal,
	});
}
export function fetchBoardThread(
	id: string,
	signal?: AbortSignal,
): Promise<BoardThread> {
	return apiRequest(threadPath(id), { signal });
}
export function openBoardThread(
	input: OpenBoardThreadRequest,
): Promise<BoardThread> {
	return apiRequest(boardPath("/threads"), { method: "POST", body: input });
}
export function postBoardThreadMessage(
	id: string,
	input: PostBoardThreadMessageRequest,
): Promise<BoardThread> {
	return apiRequest(threadPath(id, "/messages"), {
		method: "POST",
		body: input,
	});
}
export function markBoardThreadRead(id: string, seq: number): Promise<void> {
	return apiRequest(threadPath(id, "/read"), {
		method: "POST",
		body: { seq },
	});
}
export function changeBoardThread(
	id: string,
	action: "resolve" | "reopen" | "continue",
	note?: string,
): Promise<BoardThreadSummary> {
	return apiRequest(threadPath(id, `/${action}`), {
		method: "POST",
		body: note ? { note } : {},
	});
}

export function loopsRequest<T>(
	workspaceId: string,
	path: string,
	options?: Parameters<typeof apiRequest>[1],
): Promise<T> {
	return apiRequest(ws(`/loops${path}`, workspaceId), options);
}
