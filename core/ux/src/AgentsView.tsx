import {
	AGENT_KINDS,
	AGENT_TOKEN_PERMISSIONS,
	type AgentKind,
	type AgentList,
	type AgentSummary,
	type AgentToken,
	type AgentTokenSecret,
	type AgentTokenSettings,
	type WorkspaceAccess,
} from "@autonomo.us/common";
import { useCallback, useEffect, useRef, useState } from "react";
import {
	DeleteAgentDialog,
	InstructionsAgent,
	InstructionsForm,
	loadModelChoices,
	type ModelChoice,
} from "./AgentInstructions.js";
import {
	agentTokenConfig,
	agentTokenConfigFor,
	McpAgentFacts,
	NewOAuthAgent,
	OAuthAgent,
	RevokeAgentDialog,
	TokenAgent,
} from "./AgentMcp.js";
import { agentsHash, parseAgentsRoute } from "./agents-route.js";
import { fetchAgents, fetchAgentTokens } from "./api.js";
import { Modal } from "./Dialogs.js";
import { Icon } from "./Icons.js";
import { LoadingBanner } from "./LoadingBanner.js";
import { NewSecret, TokenForm } from "./TokensView.js";

const errorText = (cause: unknown, fallback: string) =>
	cause instanceof Error ? cause.message : fallback;

/** The three ways an agent is made; the choice is permanent. */
const KIND_CHOICES: ReadonlyArray<{
	kind: AgentKind;
	title: string;
	text: string;
}> = [
	{
		kind: "instructions",
		title: "With instructions",
		text: "The gateway runs it from instructions you write and a model from this workspace.",
	},
	{
		kind: "oauth",
		title: "OAuth sign-in",
		text: "An MCP app such as Claude or Cursor signs in with this gateway's address, and you approve it.",
	},
	{
		kind: "token",
		title: "Token",
		text: "You copy an agent token into an MCP app or a script.",
	},
];

const STATUS_LABELS: Record<AgentSummary["status"], string> = {
	active: "Active",
	paused: "Paused",
	expired: "Expired",
	revoked: "Revoked",
};

/** How many grants a row shows before it counts the rest. */
const GRANTS_SHOWN = 4;

const summaryOf = (token: AgentToken): AgentSummary => ({
	id: token.id,
	kind: token.auth,
	name: token.name,
	description: token.description,
	status: token.status,
	permissions: token.permissions,
	model: null,
	connections: 0,
	createdAt: token.createdAt,
});

/** What an agent works with: its model, or its MCP grants as chips. */
function AgentAccess({ agent }: { agent: AgentSummary }) {
	if (agent.kind === "instructions")
		return agent.model ? (
			<span className="agent-chip agent-model">{agent.model}</span>
		) : (
			<span className="agent-none">No model</span>
		);
	if (!agent.permissions.length)
		return <span className="agent-none">No grants</span>;
	const shown = agent.permissions.slice(0, GRANTS_SHOWN);
	const rest = agent.permissions.slice(GRANTS_SHOWN);
	return (
		<ul className="agent-chips" aria-label="Permissions">
			{shown.map((permission) => (
				<li className="agent-chip" key={permission}>
					{AGENT_TOKEN_PERMISSIONS[permission]}
				</li>
			))}
			{rest.length > 0 && (
				<li className="agent-chip agent-chip-more">
					+{rest.length} more
					<span className="visually-hidden">
						:{" "}
						{rest
							.map((permission) => AGENT_TOKEN_PERMISSIONS[permission])
							.join(", ")}
					</span>
				</li>
			)}
		</ul>
	);
}

/** One agent in the list, with what its reader may do to it. */
function AgentRow({
	agent,
	admin,
	onOpen,
	onEdit,
	onRemove,
}: {
	agent: AgentSummary;
	admin: boolean;
	onOpen(): void;
	onEdit(): void;
	onRemove(): void;
}) {
	// A revoked agent keeps its history, and nothing about it can change.
	const editable =
		admin && (agent.kind === "instructions" || agent.status !== "revoked");
	return (
		<tr>
			<th scope="row">
				<a
					className="agent-name"
					href={agentsHash(agent.id)}
					onClick={(event) => {
						event.preventDefault();
						onOpen();
					}}
				>
					{agent.name}
				</a>
				{agent.description && (
					<span className="agent-description">{agent.description}</span>
				)}
			</th>
			<td>
				<span className="agent-type">{AGENT_KINDS[agent.kind]}</span>
			</td>
			<td>
				<AgentAccess agent={agent} />
			</td>
			<td>
				<span className={`agent-state ${agent.status}`}>
					{STATUS_LABELS[agent.status]}
				</span>
				{agent.kind === "oauth" && agent.status === "active" && (
					<span className="agent-apps">
						{agent.connections} {agent.connections === 1 ? "app" : "apps"}{" "}
						signed in
					</span>
				)}
			</td>
			<td>
				<div className="agent-row-actions">
					<button
						className="button"
						type="button"
						aria-label={`${editable ? "Edit" : "View"} ${agent.name}`}
						onClick={editable ? onEdit : onOpen}
					>
						{editable ? "Edit" : "View"}
					</button>
					{editable && (
						<button
							className="button danger"
							type="button"
							aria-label={`${agent.kind === "instructions" ? "Delete" : "Revoke"} ${agent.name}`}
							onClick={onRemove}
						>
							{agent.kind === "instructions" ? "Delete" : "Revoke"}
						</button>
					)}
				</div>
			</td>
		</tr>
	);
}

export function AgentsView({ workspace }: { workspace: WorkspaceAccess }) {
	// An agent acts in this workspace, so its admins manage every kind.
	const admin = workspace.role === "admin";
	/**
	 * Token values made in this visit: `fresh` with a new agent, which the
	 * new-agent dialog shows, and `secret` by rolling the open agent's token.
	 * Each is shown once and never stored.
	 */
	const [fresh, setFresh] = useState<AgentTokenSecret | null>(null);
	const [secret, setSecret] = useState<AgentTokenSecret | null>(null);
	/**
	 * A token request is running. Closing then would lose the value it
	 * returns, though the token is made or rolled all the same.
	 */
	const [saving, setSaving] = useState(false);
	/** The webhook card is showing its one-time signing secret, or making one. */
	const [holding, setHolding] = useState(false);
	/** The agent whose Edit was chosen, so it opens with its form showing. */
	const [editing, setEditing] = useState<string | null>(null);
	const [route, setRoute] = useState(() =>
		parseAgentsRoute(window.location.hash),
	);
	useEffect(() => {
		const sync = () => {
			// Going back or forward leaves the agent, and a token value with it.
			setSecret(null);
			setEditing(null);
			setRoute(parseAgentsRoute(window.location.hash));
		};
		window.addEventListener("hashchange", sync);
		return () => window.removeEventListener("hashchange", sync);
	}, []);
	const navigate = useCallback((id: string | null) => {
		const hash = agentsHash(id);
		if (window.location.hash !== hash) window.history.pushState(null, "", hash);
		setRoute({ id });
	}, []);
	const { id } = route;
	const [list, setList] = useState<AgentList | null>(null);
	/** Token records and history, which only people who manage agents may read. */
	const [settings, setSettings] = useState<AgentTokenSettings | null>(null);
	const [error, setError] = useState("");
	const [notice, setNotice] = useState("");
	/**
	 * The new-agent dialog: `choose` asks how the agent is made, and a kind
	 * shows that kind's form.
	 */
	const [creating, setCreating] = useState<"choose" | AgentKind | null>(null);
	/** The agent a row's Delete or Revoke asks about. */
	const [removal, setRemoval] = useState<{
		agent: AgentSummary;
		open: boolean;
	} | null>(null);
	const sequence = useRef(0);
	const refresh = useCallback(async () => {
		const request = ++sequence.current;
		try {
			const [agents, tokens] = await Promise.all([
				fetchAgents(),
				admin ? fetchAgentTokens() : null,
			]);
			if (request !== sequence.current) return;
			setList(agents);
			setSettings(tokens);
			setError("");
		} catch (cause) {
			if (request === sequence.current)
				setError(errorText(cause, "Could not load the agents."));
		}
	}, [admin]);
	useEffect(() => {
		void refresh();
		const timer = setInterval(() => {
			if (!document.hidden) void refresh();
		}, 30_000);
		return () => {
			sequence.current++;
			clearInterval(timer);
		};
	}, [refresh]);
	const [choices, setChoices] = useState<ModelChoice[] | null>(null);
	useEffect(() => {
		if (!admin) return;
		let cancelled = false;
		loadModelChoices()
			.then((result) => {
				if (!cancelled) setChoices(result);
			})
			.catch(() => {
				if (!cancelled) setChoices([]);
			});
		return () => {
			cancelled = true;
		};
	}, [admin]);

	/** Shows a new agent at once; the next read replaces what was guessed. */
	const added = (agent: AgentSummary, token?: AgentToken) => {
		setList(
			(current) =>
				current && {
					...current,
					agents: [
						...current.agents.filter((item) => item.id !== agent.id),
						agent,
					].sort((a, b) => a.name.localeCompare(b.name)),
				},
		);
		if (token)
			setSettings(
				(current) =>
					current && { ...current, tokens: [token, ...current.tokens] },
			);
		setCreating(null);
		setNotice(
			agent.kind === "instructions"
				? `Created ${agent.name}. It keeps notes in its own Synapse space.`
				: `Created ${agent.name}.`,
		);
		void refresh();
	};
	const changed = useCallback(
		(message: string) => {
			setNotice(message);
			void refresh();
		},
		[refresh],
	);

	/**
	 * An OAuth agent is made when its app's sign-in is approved, usually in
	 * another tab. While the person waits, the list is read more often and
	 * again when they come back, and the dialog closes on the first new OAuth
	 * agent. The OAuth choice waits for the first list, so the agents there
	 * were before the wait are always known.
	 */
	const before = useRef<Set<string> | null>(null);
	useEffect(() => {
		if (creating !== "oauth") {
			before.current = null;
			return;
		}
		if (!list) return;
		if (!before.current) {
			before.current = new Set(list.agents.map((item) => item.id));
			return;
		}
		const known = before.current;
		const made = list.agents.find(
			(item) => item.kind === "oauth" && !known.has(item.id),
		);
		if (!made) return;
		// Its details come in a separate read; wait until both have it.
		if (!settings?.tokens.some((token) => token.id === made.id)) return;
		setCreating(null);
		setNotice(`Created ${made.name}.`);
	}, [creating, list, settings]);
	useEffect(() => {
		if (creating !== "oauth") return;
		const check = () => {
			if (!document.hidden) void refresh();
		};
		const timer = setInterval(check, 5_000);
		window.addEventListener("focus", check);
		return () => {
			clearInterval(timer);
			window.removeEventListener("focus", check);
		};
	}, [creating, refresh]);

	/** Opens one agent in the drawer, on its edit form when `edit` is set. */
	const show = (next: string, edit = false) => {
		setNotice("");
		setSecret(null);
		setEditing(edit ? next : null);
		navigate(next);
	};
	const closeAgent = () => {
		// A token value is for the person who made it, while they look at it.
		setSecret(null);
		setEditing(null);
		navigate(null);
	};
	const startCreating = () => {
		setNotice("");
		setCreating("choose");
	};
	const closeCreating = () => setCreating(null);
	// Each step of the new-agent dialog starts at its first control.
	const firstChoice = useRef<HTMLButtonElement>(null);
	const step = useRef<HTMLDivElement>(null);
	useEffect(() => {
		if (creating === "choose") firstChoice.current?.focus();
		else if (creating)
			step.current
				?.querySelector<HTMLElement>("input, textarea, button")
				?.focus();
	}, [creating]);

	const agent = list?.agents.find((item) => item.id === id) ?? null;
	const token = settings?.tokens.find((item) => item.id === id) ?? null;
	const history =
		settings?.actions.filter((action) => action.tokenId === id) ?? [];
	const rolled = agent && secret?.token.id === agent.id ? secret : null;
	const kindTitle = (kind: AgentKind) =>
		KIND_CHOICES.find((choice) => choice.kind === kind)?.title ?? "";
	// What was just done or went wrong, shown on whichever surface is in front.
	const messages = (
		<>
			{error && (
				<div className="banner-error" role="alert">
					{error}
				</div>
			)}
			{notice && (
				<p className="success-notice agents-notice" role="status">
					{notice}
				</p>
			)}
		</>
	);
	const closeRemoval = () =>
		setRemoval((current) => current && { ...current, open: false });
	return (
		<div className="agents-view">
			<header className="dashboard-header">
				<div>
					<h2>Agents</h2>
					<p className="page-description">
						{admin
							? "Agents take part in this workspace, each with its own Synapse space."
							: "Agents take part in this workspace. A workspace admin manages them; you can view them."}
					</p>
				</div>
				{admin && (
					<div className="header-actions">
						<button
							className="button primary"
							type="button"
							onClick={startCreating}
						>
							<Icon name="plus" />
							New agent
						</button>
					</div>
				)}
			</header>
			{!agent && messages}
			{id && list && !agent && (
				<p className="analytics-notice" role="status">
					That agent was not found. It may have been deleted.
				</p>
			)}
			{list?.persistence === "memory" && (
				<p className="card-note">
					Agents are temporary until MongoDB is connected. They are lost when
					the API restarts.
				</p>
			)}
			<section className="card agents-list" aria-label="Agent list">
				{list?.agents.length ? (
					<div className="table-scroll">
						<table className="agents-table">
							<thead>
								<tr>
									<th scope="col">Agent</th>
									<th scope="col">Type</th>
									<th scope="col">Model or permissions</th>
									<th scope="col">Status</th>
									<th scope="col">
										<span className="visually-hidden">Actions</span>
									</th>
								</tr>
							</thead>
							<tbody>
								{list.agents.map((item) => (
									<AgentRow
										key={item.id}
										agent={item}
										admin={admin}
										onOpen={() => show(item.id)}
										onEdit={() => show(item.id, true)}
										onRemove={() => {
											setNotice("");
											setRemoval({ agent: item, open: true });
										}}
									/>
								))}
							</tbody>
						</table>
					</div>
				) : list ? (
					<div className="agents-empty">
						<span className="agents-empty-icon">
							<Icon name="agents" />
						</span>
						<h3>No agents yet</h3>
						<p>
							{admin
								? "Create one to work in this workspace."
								: "A workspace admin can create one."}
						</p>
						{admin && (
							<button
								className="button primary"
								type="button"
								onClick={startCreating}
							>
								Create your first agent
							</button>
						)}
					</div>
				) : error ? (
					<p className="card-note agents-pending" role="status">
						Agents could not be loaded.
					</p>
				) : (
					<p className="card-note agents-pending">
						<LoadingBanner compact>Loading agents…</LoadingBanner>
					</p>
				)}
			</section>

			<Modal
				open={creating !== null || fresh !== null}
				className="agents-view agent-create"
				title={
					fresh
						? `Created ${fresh.token.name}`
						: creating && creating !== "choose"
							? `New agent: ${kindTitle(creating).toLowerCase()}`
							: "New agent"
				}
				description={
					!fresh && creating === "choose"
						? "How is this agent made? This cannot be changed afterwards."
						: undefined
				}
				// A click outside closes only the first step, where nothing is typed.
				dismissible={creating === "choose"}
				// The token value is shown once, so only its own button moves on.
				locked={fresh !== null || saving}
				initialFocus={firstChoice}
				onBack={
					!fresh && creating && creating !== "choose"
						? () => setCreating("choose")
						: undefined
				}
				onClose={closeCreating}
			>
				<div ref={step}>
					{fresh ? (
						<NewSecret
							config={agentTokenConfig}
							value={fresh}
							onDismiss={() => setFresh(null)}
						/>
					) : creating === "choose" ? (
						<ul className="agent-kind-list">
							{KIND_CHOICES.map((choice, index) => (
								<li key={choice.kind}>
									<button
										ref={index === 0 ? firstChoice : undefined}
										type="button"
										className="agent-kind-choice"
										disabled={choice.kind === "oauth" && !list}
										onClick={() => setCreating(choice.kind)}
									>
										<strong>{choice.title}</strong>
										<span>{choice.text}</span>
									</button>
								</li>
							))}
						</ul>
					) : creating === "instructions" ? (
						<InstructionsForm
							choices={choices}
							onCancel={closeCreating}
							onSaved={(bot) =>
								added({
									id: bot.id,
									kind: "instructions",
									name: bot.name,
									description: "",
									status: bot.enabled ? "active" : "paused",
									permissions: [],
									model: bot.model,
									connections: 0,
									createdAt: bot.createdAt,
								})
							}
						/>
					) : creating === "token" ? (
						<TokenForm
							embedded
							config={agentTokenConfigFor(workspace.features?.loops === true)}
							panel={{ kind: "create" }}
							onBusyChange={setSaving}
							onClose={closeCreating}
							onSaved={(_message, value) => {
								if (!value) return;
								setFresh(value);
								added(summaryOf(value.token), value.token);
							}}
						/>
					) : creating === "oauth" ? (
						<NewOAuthAgent onClose={closeCreating} />
					) : null}
				</div>
			</Modal>

			<Modal
				open={agent !== null}
				variant="drawer"
				className="agents-view agent-drawer"
				title={admin ? "Agent settings" : "Agent details"}
				// Its forms hold typing, so a stray click outside must not close it.
				dismissible={false}
				// A rolled token's value is shown once, until its own button is used.
				// So is it while a roll runs, or the value would arrive to nobody,
				// and while a webhook's signing secret is shown or being made.
				locked={rolled !== null || saving || holding}
				onClose={closeAgent}
			>
				{agent && (
					<div className="agents-main">
						{messages}
						{agent.kind === "instructions" ? (
							<InstructionsAgent
								key={agent.id}
								id={agent.id}
								admin={admin}
								choices={choices}
								onError={setError}
								onSaved={(name) => changed(`Saved ${name}.`)}
								onDeleted={(name) => {
									closeAgent();
									changed(`Deleted ${name}.`);
								}}
							/>
						) : token?.auth === "token" ? (
							<TokenAgent
								key={agent.id}
								token={token}
								actions={history}
								secret={rolled}
								startEditing={editing === agent.id}
								onSecret={setSecret}
								onBusyChange={setSaving}
								onHoldChange={setHolding}
								onChanged={changed}
								loopsOn={workspace.features?.loops === true}
							/>
						) : token?.auth === "oauth" ? (
							<OAuthAgent
								key={agent.id}
								token={token}
								actions={history}
								startEditing={editing === agent.id}
								onHoldChange={setHolding}
								onChanged={changed}
							/>
						) : !admin || error ? (
							<McpAgentFacts agent={agent} />
						) : (
							<p className="card-note" role="status">
								Loading…
							</p>
						)}
					</div>
				)}
			</Modal>

			{removal &&
				(removal.agent.kind === "instructions" ? (
					<DeleteAgentDialog
						agent={removal.agent}
						open={removal.open}
						onClose={closeRemoval}
						onDeleted={(name) => {
							const gone = removal.agent.id;
							setList(
								(current) =>
									current && {
										...current,
										agents: current.agents.filter((item) => item.id !== gone),
									},
							);
							changed(`Deleted ${name}.`);
						}}
					/>
				) : (
					<RevokeAgentDialog
						agent={{
							id: removal.agent.id,
							name: removal.agent.name,
							kind: removal.agent.kind,
						}}
						open={removal.open}
						onClose={closeRemoval}
						onRevoked={(name) => changed(`Revoked ${name}.`)}
					/>
				))}
		</div>
	);
}
