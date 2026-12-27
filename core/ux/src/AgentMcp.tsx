import {
	AGENT_KINDS,
	AGENT_TOKEN_PERMISSIONS,
	type AgentConnection,
	type AgentSummary,
	type AgentToken,
	type AgentTokenAction,
	type AgentTokenPermission,
	type AgentTokenSecret,
	BOARD_AGENT_PERMISSIONS,
	RECOMMENDED_AGENT_PERMISSIONS,
} from "@autonomo.us/common";
import { useCallback, useEffect, useId, useRef, useState } from "react";
import { AgentReach } from "./AgentNotifications.js";
import {
	createAgentToken,
	disconnectAgentApp,
	fetchAgentConnections,
	fetchAgentTokens,
	mcpAddress,
	revokeAgentToken,
	rollAgentToken,
	updateAgentToken,
} from "./api.js";
import { ConfirmDialog } from "./Dialogs.js";
import {
	NewSecret,
	PermissionFields,
	TokenForm,
	type TokenPanel,
	type TokenViewConfig,
} from "./TokensView.js";

const date = (value: string | null) =>
	value ? new Date(value).toLocaleString() : "Never";
const errorText = (cause: unknown, fallback: string) =>
	cause instanceof Error ? cause.message : fallback;

const LOOPS_OFF_HINT =
	" Loops are off for this workspace, so these tools are hidden from the agent.";
/**
 * The agent token settings for a workspace with loops off: the loops grants
 * stay selectable and say that their tools are hidden.
 */
export function agentTokenConfigFor(
	loopsOn: boolean,
): TokenViewConfig<AgentTokenPermission> {
	return loopsOn ? agentTokenConfig : loopsOffConfig;
}

/** How agent tokens are created and changed, and what their grants mean. */
const agentTokenSettings: TokenViewConfig<AgentTokenPermission> = {
	title: "Agents",
	tokenLabel: "agent",
	description: "",
	namePlaceholder: "Research agent",
	emptyMessage: "",
	permissionHint:
		"MCP Read lists the available tools. MCP Call runs them, which is how an agent reads and writes its Synapse. Select both for a working agent. These grants give no REST API access.",
	permissions: AGENT_TOKEN_PERMISSIONS,
	defaultPermissions: RECOMMENDED_AGENT_PERMISSIONS,
	permissionGroups: [
		{ resource: "mcp", label: "MCP", choices: ["mcp:read", "mcp:call"] },
		{
			resource: "loops",
			label: "Loops",
			choices: ["loops:read", "loops:report", "loops:act"],
			hint: "Read loop activity, report measurements, or act on assigned workflow steps.",
		},
		{
			resource: "board",
			label: "Board",
			choices: [...BOARD_AGENT_PERMISSIONS],
			hint: "Read lets this agent see every card on the workspace's board. Work cards lets it be given cards, and claim, move, create, and note them; without Read it sees only the cards assigned to it. Talk in threads lets it open and answer threads, and be notified when someone mentions it.",
		},
		{
			resource: "models",
			label: "Models",
			choices: ["models:chat"],
			hint: "Lets this agent call the workspace's models with models_chat, on the workspace's keys, routing, and failover. Its usage is recorded under its name.",
		},
		{
			resource: "organization",
			label: "Organization",
			choices: ["organization:decide"],
			hint: "Lets this agent decide cases currently assigned to one of its positions.",
		},
		{
			resource: "synapse",
			label: "Synapse",
			choices: ["synapse:curate"],
			hint: "Makes this agent a curator: it reads every flag in the workspace, answers them with proposals, and resolves or dismisses them. It still changes shared notes only through proposals a person approves.",
		},
		{
			resource: "web",
			label: "Web",
			choices: ["web:fetch"],
			hint: "Lets this agent read web pages with web_fetch, through the workspace's paid proxies when a site blocks it, within the limits set in Proxies.",
		},
		{
			resource: "video",
			label: "Video",
			choices: ["video:generate"],
			hint: "Lets this agent start videos with video_generate on the workspace's video providers, within the workspace's daily and monthly limits, and follow its own.",
		},
		{
			resource: "notifications",
			label: "Notifications",
			choices: ["notifications:manage"],
			hint: "Lets this agent set, pause, and test its own webhook over MCP. A URL that the agent sets must answer a signed challenge. Each agent reads its notifications and its status without this grant.",
		},
	],
	api: {
		list: fetchAgentTokens,
		create: createAgentToken,
		update: updateAgentToken,
		roll: rollAgentToken,
		revoke: revokeAgentToken,
	},
};

/** An agent's MCP grants in words. */
export const agentTokenConfig = agentTokenSettings;
const loopsOffConfig: TokenViewConfig<AgentTokenPermission> = {
	...agentTokenSettings,
	permissionGroups: agentTokenSettings.permissionGroups.map((group) =>
		group.resource === "loops"
			? { ...group, hint: `${group.hint ?? ""}${LOOPS_OFF_HINT}` }
			: group,
	),
};

export function grantsText(permissions: readonly AgentTokenPermission[]) {
	return (
		permissions
			.map((permission) => AGENT_TOKEN_PERMISSIONS[permission])
			.join(", ") || "No grants"
	);
}

export function AgentChips({
	kind,
	status,
}: Pick<AgentSummary, "kind" | "status">) {
	return (
		<>
			<span className="bot-chip">{AGENT_KINDS[kind]}</span>
			{status !== "active" && (
				<span className={`bot-chip ${status}`}>{status}</span>
			)}
		</>
	);
}

/**
 * Asks before revoking an agent that uses MCP, then revokes it. The gateway
 * keeps a revoked agent in the list, so its history stays readable.
 */
export function RevokeAgentDialog({
	agent,
	open,
	onClose,
	onRevoked,
}: {
	agent: { id: string; name: string; kind: "oauth" | "token" };
	open: boolean;
	onClose(): void;
	onRevoked(name: string): void;
}) {
	return (
		<ConfirmDialog
			open={open}
			title={`Revoke ${agent.name}?`}
			confirmLabel="Revoke agent"
			busyLabel="Revoking…"
			onClose={onClose}
			onConfirm={async () => {
				await revokeAgentToken(agent.id);
				onRevoked(agent.name);
			}}
		>
			{agent.kind === "oauth" ? (
				<>
					Every app signed in to <strong>{agent.name}</strong> is signed out at
					once, and none can sign in to it again.
				</>
			) : (
				<>
					The token of <strong>{agent.name}</strong> and every previous value
					stop working immediately.
				</>
			)}{" "}
			This cannot be undone.
		</ConfirmDialog>
	);
}

/** An agent's history: what was done to it, and apps signing in and out. */
function History({ actions }: { actions: AgentTokenAction[] }) {
	const heading = useId();
	return (
		<section className="card agents-card" aria-labelledby={heading}>
			<h3 id={heading}>History</h3>
			<p className="card-note">
				What was done to this agent, newest first. Token values are never
				included.
			</p>
			{actions.length ? (
				<div className="table-scroll">
					<table className="token-log-table">
						<thead>
							<tr>
								<th>Time</th>
								<th>Action</th>
								<th>Actor</th>
								<th>Details</th>
							</tr>
						</thead>
						<tbody>
							{actions.map((action) => (
								<tr key={action.id}>
									<td>{date(action.timestamp)}</td>
									<td className="token-action-name">{action.action}</td>
									<td>
										{action.actor === "user"
											? (action.actorName ?? "Team member")
											: action.actor === "owner"
												? "Owner credential (before team accounts)"
												: "Local admin"}
									</td>
									<td>{action.detail}</td>
								</tr>
							))}
						</tbody>
					</table>
				</div>
			) : (
				<p className="card-note">Nothing yet.</p>
			)}
		</section>
	);
}

/** An agent that uses MCP, for someone who cannot manage it. */
export function McpAgentFacts({ agent }: { agent: AgentSummary }) {
	return (
		<section className="card agents-card" aria-label={agent.name}>
			<div className="bot-header">
				<h2>
					{agent.name}
					<AgentChips kind={agent.kind} status={agent.status} />
				</h2>
				<p className="card-note">Created {date(agent.createdAt)}</p>
			</div>
			<dl className="bot-facts">
				<dt>Connects with</dt>
				<dd>
					{agent.kind === "oauth"
						? "OAuth sign-in from an MCP app"
						: "An agent token"}
				</dd>
				<dt>Status</dt>
				<dd className="agent-status">{agent.status}</dd>
				<dt>Grants</dt>
				<dd>{grantsText(agent.permissions)}</dd>
				{agent.kind === "oauth" && (
					<>
						<dt>Apps signed in</dt>
						<dd>{agent.connections}</dd>
					</>
				)}
				<dt>Description</dt>
				<dd className="bot-instructions">
					{agent.description || "No description."}
				</dd>
			</dl>
		</section>
	);
}

/** An agent that holds an agent token: edit, roll, revoke, and its history. */
export function TokenAgent({
	token,
	actions,
	secret,
	startEditing = false,
	onSecret,
	onBusyChange,
	onHoldChange,
	onChanged,
	loopsOn = true,
}: {
	/** Whether the agent's workspace has loops on. */
	loopsOn?: boolean;
	token: AgentToken;
	actions: AgentTokenAction[];
	/** The token value made in this visit, shown once. */
	secret: AgentTokenSecret | null;
	/** Opens with the edit form showing, for someone who chose Edit. */
	startEditing?: boolean;
	onSecret(value: AgentTokenSecret | null): void;
	/** Told while a save or roll runs, so the drawer cannot close under it. */
	onBusyChange?(busy: boolean): void;
	/** Told while the webhook card holds a one-time secret. */
	onHoldChange?(hold: boolean): void;
	/** Something was saved: read the agents again and say so. */
	onChanged(message: string): void;
}) {
	const [panel, setPanel] = useState<TokenPanel<AgentTokenPermission> | null>(
		() =>
			startEditing && token.status !== "revoked"
				? { kind: "edit", token }
				: null,
	);
	const [revoking, setRevoking] = useState(false);
	const busy = Boolean(panel || secret);
	return (
		<>
			{secret && (
				<NewSecret
					config={agentTokenConfig}
					value={secret}
					onDismiss={() => onSecret(null)}
				/>
			)}
			{panel && (
				<TokenForm
					config={agentTokenConfigFor(loopsOn)}
					key={`${panel.kind}-${token.id}`}
					panel={panel}
					onBusyChange={onBusyChange}
					onClose={() => setPanel(null)}
					onSaved={(message, value) => {
						setPanel(null);
						onSecret(value ?? null);
						onChanged(message);
					}}
				/>
			)}
			<section className="card agents-card" aria-label={token.name}>
				<div className="bot-header">
					<h2>
						{token.name}
						<AgentChips kind="token" status={token.status} />
					</h2>
					<p className="card-note">Created {date(token.createdAt)}</p>
				</div>
				<dl className="bot-facts">
					<dt>Token</dt>
					<dd>
						<code>{token.prefix}</code>
						{token.previousTokens.map((previous) => (
							<small className="token-date" key={previous.prefix}>
								Previous {previous.prefix}: works until{" "}
								{date(previous.expiresAt)}
							</small>
						))}
					</dd>
					<dt>Expires</dt>
					<dd>{date(token.expiresAt)}</dd>
					<dt>Status</dt>
					<dd className="agent-status">{token.status}</dd>
					<dt>Grants</dt>
					<dd>{grantsText(token.permissions)}</dd>
					<dt>Description</dt>
					<dd className="bot-instructions">
						{token.description || "No description."}
					</dd>
				</dl>
				<p className="card-note">
					The agent connects to <code>{mcpAddress()}</code> with its token as
					the bearer credential.
				</p>
				<div className="token-actions agent-actions">
					{(["edit", "roll", "revoke"] as const).map((kind) => {
						const label =
							kind === "edit" ? "Edit" : kind === "roll" ? "Roll" : "Revoke";
						return (
							<button
								key={kind}
								className={`button ${kind === "revoke" ? "danger" : ""}`}
								type="button"
								disabled={busy || token.status === "revoked"}
								aria-label={`${label} ${token.name}`}
								onClick={() =>
									kind === "revoke"
										? setRevoking(true)
										: setPanel({ kind, token })
								}
							>
								{label}
							</button>
						);
					})}
				</div>
				<RevokeAgentDialog
					agent={{ id: token.id, name: token.name, kind: "token" }}
					open={revoking}
					onClose={() => setRevoking(false)}
					onRevoked={(name) => onChanged(`Revoked ${name}.`)}
				/>
			</section>
			{token.status !== "revoked" && (
				<AgentReach
					agentId={token.id}
					agentName={token.name}
					permissions={token.permissions}
					onChanged={onChanged}
					onHoldChange={onHoldChange}
				/>
			)}
			<History actions={actions} />
		</>
	);
}

/**
 * Name, description, and grants of an agent that signs in with OAuth. A new
 * one gets these when its first sign-in is approved (see `AuthorizeView`).
 */
function OAuthAgentForm({
	agent,
	onSaved,
	onCancel,
}: {
	agent: AgentToken;
	onSaved(agent: AgentToken): void;
	onCancel(): void;
}) {
	const id = useId();
	const [name, setName] = useState(agent.name);
	const [description, setDescription] = useState(agent.description);
	const [permissions, setPermissions] = useState(() => [...agent.permissions]);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState("");
	return (
		<form
			className="bot-form"
			onSubmit={async (event) => {
				event.preventDefault();
				if (busy) return;
				setBusy(true);
				setError("");
				const input = {
					name: name.trim(),
					description: description.trim(),
					permissions,
				};
				try {
					onSaved(await updateAgentToken(agent.id, input));
				} catch (cause) {
					setError(errorText(cause, "Could not save the agent."));
					setBusy(false);
				}
			}}
		>
			<fieldset className="routing-fields" disabled={busy}>
				<div className="form-field">
					<label htmlFor={`${id}-name`}>Name</label>
					<input
						id={`${id}-name`}
						required
						maxLength={100}
						value={name}
						placeholder="Claude"
						onChange={(event) => setName(event.target.value)}
					/>
					<span className="field-hint">
						What people see, and the name used to address this agent.
					</span>
				</div>
				<div className="form-field">
					<label htmlFor={`${id}-description`}>Description</label>
					<textarea
						id={`${id}-description`}
						rows={2}
						maxLength={1000}
						value={description}
						placeholder="What is this agent for?"
						onChange={(event) => setDescription(event.target.value)}
					/>
				</div>
				<PermissionFields
					config={agentTokenConfig}
					value={permissions}
					onChange={setPermissions}
				/>
				{error && (
					<div className="banner-error" role="alert">
						{error}
					</div>
				)}
				<div className="form-actions">
					<button className="button" type="button" onClick={onCancel}>
						Cancel
					</button>
					<button
						className="button primary"
						type="submit"
						disabled={!name.trim()}
					>
						{busy ? "Saving…" : "Save changes"}
					</button>
				</div>
			</fieldset>
		</form>
	);
}

/** The gateway's MCP address, to give to an app. */
function McpAddress() {
	const id = useId();
	const input = useRef<HTMLInputElement>(null);
	const [notice, setNotice] = useState("");
	return (
		<div className="form-field agent-address">
			<label htmlFor={id}>MCP address</label>
			<div className="agent-address-row">
				<input
					ref={input}
					id={id}
					readOnly
					spellCheck={false}
					value={mcpAddress()}
					onFocus={(event) => event.target.select()}
				/>
				<button
					className="button"
					type="button"
					onClick={async () => {
						try {
							await navigator.clipboard.writeText(mcpAddress());
							setNotice("Address copied.");
						} catch {
							input.current?.focus();
							input.current?.select();
							setNotice("Copy unavailable. Select and copy the address.");
						}
					}}
				>
					Copy address
				</button>
			</div>
			{notice && (
				<span className="field-hint" role="status">
					{notice}
				</span>
			)}
		</div>
	);
}

/** How an app connects: to the agent named, or as a new one when absent. */
function ConnectSteps({ agent }: { agent?: string }) {
	return (
		<ol className="agent-steps">
			<li>
				In the app (Claude, Cursor, or another MCP app), add an MCP server with
				this address. No token is needed.
			</li>
			<li>The app opens this dashboard in your browser and asks to sign in.</li>
			<li>
				{agent ? (
					<>
						Approve it and choose <strong>{agent}</strong>. The app is then
						listed below.
					</>
				) : (
					"Approve it as a new agent: give it a name and choose its permissions."
				)}
			</li>
			<li>
				Add this to the app's own instructions for the agent, so it starts each
				task briefed from Synapse:{" "}
				<q>
					Before you start a task, call synapse_context with the task in a
					sentence. Keep to the standing rules and the decisions in force it
					returns, and mind the commitments it lists.
				</q>
			</li>
		</ol>
	);
}

/**
 * The start of an agent that signs in with OAuth: only the address to give
 * an app. Nothing is made here. The agent is made, named, and given its
 * grants when a workspace admin approves the app's sign-in.
 */
export function NewOAuthAgent({ onClose }: { onClose(): void }) {
	return (
		<>
			<p className="card-note">
				Nothing to fill in here. You name the agent and choose its permissions
				when you approve the app's sign-in.
			</p>
			<McpAddress />
			<ConnectSteps />
			<p className="analytics-notice">
				Waiting for the app to sign in. This closes and the new agent joins the
				list once you approve it.
			</p>
			<div className="form-actions">
				<button className="button" type="button" onClick={onClose}>
					Close
				</button>
			</div>
		</>
	);
}

/**
 * An agent that apps sign in to with OAuth: how to connect one, the apps
 * signed in now, its grants, and revoking it.
 */
export function OAuthAgent({
	token,
	actions,
	startEditing = false,
	onHoldChange,
	onChanged,
}: {
	token: AgentToken;
	actions: AgentTokenAction[];
	/** Opens with the edit form showing, for someone who chose Edit. */
	startEditing?: boolean;
	/** Told while the webhook card holds a one-time secret. */
	onHoldChange?(hold: boolean): void;
	/** Something was saved: read the agents again and say so. */
	onChanged(message: string): void;
}) {
	const active = token.status === "active";
	const [connections, setConnections] = useState<AgentConnection[] | null>(
		null,
	);
	const [error, setError] = useState("");
	const [editing, setEditing] = useState(startEditing && active);
	const [confirming, setConfirming] = useState(false);
	const [busy, setBusy] = useState(false);
	const sequence = useRef(0);
	const refresh = useCallback(async () => {
		if (!active) {
			setConnections([]);
			return;
		}
		const request = ++sequence.current;
		try {
			const result = await fetchAgentConnections(token.id);
			if (request !== sequence.current) return;
			setConnections(result.connections);
			setError("");
		} catch (cause) {
			if (request === sequence.current)
				setError(errorText(cause, "Could not load the signed-in apps."));
		}
	}, [token.id, active]);
	useEffect(() => {
		void refresh();
		// An app that signs in while this page is open shows up by itself.
		const timer = setInterval(() => {
			if (!document.hidden) void refresh();
		}, 10_000);
		return () => {
			sequence.current++;
			clearInterval(timer);
		};
	}, [refresh]);
	const apps = useId();
	const connect = useId();
	return (
		<>
			<section className="card agents-card" aria-label={token.name}>
				<div className="bot-header">
					<h2>
						{token.name}
						<AgentChips kind="oauth" status={token.status} />
					</h2>
					<p className="card-note">Created {date(token.createdAt)}</p>
				</div>
				{error && (
					<div className="banner-error" role="alert">
						{error}
					</div>
				)}
				{editing ? (
					<OAuthAgentForm
						agent={token}
						onCancel={() => setEditing(false)}
						onSaved={(next) => {
							setEditing(false);
							onChanged(`Saved ${next.name}.`);
						}}
					/>
				) : (
					<>
						<dl className="bot-facts">
							<dt>Connects with</dt>
							<dd>OAuth sign-in from an MCP app. It has no token.</dd>
							<dt>Status</dt>
							<dd className="agent-status">{token.status}</dd>
							<dt>Grants</dt>
							<dd>{grantsText(token.permissions)}</dd>
							<dt>Description</dt>
							<dd className="bot-instructions">
								{token.description || "No description."}
							</dd>
						</dl>
						{active && (
							<div className="token-actions agent-actions">
								<button
									className="button"
									type="button"
									aria-label={`Edit ${token.name}`}
									onClick={() => setEditing(true)}
								>
									Edit
								</button>
								<button
									className="button danger"
									type="button"
									aria-label={`Revoke ${token.name}`}
									onClick={() => setConfirming(true)}
								>
									Revoke
								</button>
							</div>
						)}
						<RevokeAgentDialog
							agent={{ id: token.id, name: token.name, kind: "oauth" }}
							open={confirming}
							onClose={() => setConfirming(false)}
							onRevoked={(name) => onChanged(`Revoked ${name}.`)}
						/>
					</>
				)}
			</section>
			{active && (
				<section className="card agents-card" aria-labelledby={connect}>
					<h3 id={connect}>Connect an app</h3>
					<McpAddress />
					<ConnectSteps agent={token.name} />
				</section>
			)}
			<section className="card agents-card" aria-labelledby={apps}>
				<h3 id={apps}>Signed-in apps</h3>
				<p className="card-note">
					Each app holds its own short-lived access and renews it by itself. A
					connection ends when its app has not renewed it for 30 days.
				</p>
				{connections?.length ? (
					<div className="table-scroll">
						<table className="token-log-table agent-connections">
							<thead>
								<tr>
									<th>App</th>
									<th>Approved</th>
									<th>Renewed</th>
									<th>Actions</th>
								</tr>
							</thead>
							<tbody>
								{connections.map((connection) => (
									<tr key={connection.id}>
										<td>
											<strong>{connection.clientName}</strong>
											<small className="token-date">
												The app chose this name.
											</small>
											<small className="token-date">
												Signed in at {connection.redirectHost}
											</small>
										</td>
										<td>
											{connection.approvedBy}
											<small className="token-date">
												{date(connection.createdAt)}
											</small>
										</td>
										<td>
											{date(connection.lastUsedAt)}
											<small className="token-date">
												Ends {date(connection.expiresAt)} unless renewed
											</small>
										</td>
										<td>
											<button
												className="button danger"
												type="button"
												disabled={busy}
												aria-label={`Disconnect ${connection.clientName}`}
												onClick={async () => {
													setBusy(true);
													setError("");
													try {
														await disconnectAgentApp(token.id, connection.id);
														setConnections(
															(current) =>
																current?.filter(
																	(item) => item.id !== connection.id,
																) ?? null,
														);
														onChanged(`Disconnected ${connection.clientName}.`);
													} catch (cause) {
														setError(
															errorText(cause, "Could not disconnect the app."),
														);
														void refresh();
													} finally {
														setBusy(false);
													}
												}}
											>
												Disconnect
											</button>
										</td>
									</tr>
								))}
							</tbody>
						</table>
					</div>
				) : (
					<p className="card-note" role={connections ? undefined : "status"}>
						{connections
							? active
								? "No app is signed in."
								: "This agent is revoked. No app can sign in to it."
							: error
								? "The signed-in apps could not be loaded."
								: "Loading…"}
					</p>
				)}
			</section>
			{active && (
				<AgentReach
					agentId={token.id}
					agentName={token.name}
					permissions={token.permissions}
					onChanged={onChanged}
					onHoldChange={onHoldChange}
				/>
			)}
			<History actions={actions} />
		</>
	);
}
