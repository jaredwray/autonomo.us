import type {
	Board,
	BoardAssignee,
	BoardCard,
	BoardCardSummary,
	TeamMember,
	WorkspaceAccess,
} from "@autonomo.us/common";
import { useCallback, useEffect, useRef, useState } from "react";
import {
	fetchBoard,
	fetchBoardAssignees,
	organizationRequest,
	setWorkspaceFeatures,
} from "./api.js";
import { BoardCards } from "./BoardCards.js";
import { BoardThreadPanel } from "./BoardThreadPanel.js";
import { BoardThreads } from "./BoardThreads.js";
import { type BoardTab, boardRoute, boardTabHash } from "./board-route.js";
import { LoadingBanner } from "./LoadingBanner.js";
import { type LoopsIndexResult, LoopsView, opensLoop } from "./LoopsView.js";
import { useLoopRead } from "./loops-state.js";
import { useOrgRead } from "./organization-state.js";
import { type Attention, PageTabs } from "./PageTabs.js";
import "./board.css";
import "./loops.css";

const DEFAULT_REFRESH_MS = 5000;
let refreshMs = DEFAULT_REFRESH_MS;
/** How often an open board reads the cards again. Tests shorten it; null restores it. */
export function setBoardRefreshMs(value: number | null) {
	refreshMs = value ?? DEFAULT_REFRESH_MS;
}

const errorText = (cause: unknown, fallback: string) =>
	cause instanceof Error ? cause.message : fallback;
const summaryOf = ({
	brief: _brief,
	activity: _activity,
	activityOmitted: _omitted,
	...summary
}: BoardCard): BoardCardSummary => summary;

/** Turning loops off, with what it does said first. */
function LoopSettings({
	workspace,
	running,
	onWorkspace,
}: {
	workspace: WorkspaceAccess;
	running: number;
	onWorkspace(updated: WorkspaceAccess): void;
}) {
	const [confirming, setConfirming] = useState(false);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState("");
	return (
		<details className="card board-loop-settings">
			<summary>Loop settings</summary>
			{confirming ? (
				<div>
					<p>
						No new runs start and sources are refused. {running}{" "}
						{running === 1 ? "run" : "runs"} in progress stay on the board until
						they finish. Your loops and their history are kept.
					</p>
					{error && (
						<div className="banner-error" role="alert">
							{error}
						</div>
					)}
					<div className="form-actions">
						<button
							type="button"
							className="button"
							disabled={busy}
							onClick={() => setConfirming(false)}
						>
							Cancel
						</button>
						<button
							type="button"
							className="button danger"
							disabled={busy}
							onClick={async () => {
								setBusy(true);
								setError("");
								try {
									onWorkspace(
										await setWorkspaceFeatures(workspace.id, { loops: false }),
									);
								} catch (cause) {
									setError(errorText(cause, "Could not turn loops off."));
									setBusy(false);
								}
							}}
						>
							Turn off loops
						</button>
					</div>
				</div>
			) : (
				<div className="form-actions">
					<button
						type="button"
						className="button"
						onClick={() => setConfirming(true)}
					>
						Turn off loops
					</button>
				</div>
			)}
		</details>
	);
}

/** The Loops tab while loops are off: what a loop is, and turning them on. */
function LoopsOff({
	workspace,
	onWorkspace,
}: {
	workspace: WorkspaceAccess;
	onWorkspace(updated: WorkspaceAccess): void;
}) {
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState("");
	return (
		<section className="card empty-state" aria-labelledby="board-loops-off">
			<h2 id="board-loops-off">Loops are off</h2>
			<p>
				A loop watches a metric against a target and, when observations call for
				work, puts a card on this board that goes through a decision, the work,
				and its verification.
			</p>
			{error && (
				<div className="banner-error" role="alert">
					{error}
				</div>
			)}
			<button
				type="button"
				className="button primary"
				disabled={busy}
				onClick={async () => {
					setBusy(true);
					setError("");
					try {
						onWorkspace(
							await setWorkspaceFeatures(workspace.id, { loops: true }),
						);
					} catch (cause) {
						setError(errorText(cause, "Could not turn loops on."));
						setBusy(false);
					}
				}}
			>
				Turn on loops
			</button>
		</section>
	);
}

export function BoardView({
	user,
	workspace,
	route,
	onWorkspace,
}: {
	user: TeamMember;
	workspace: WorkspaceAccess;
	/** What follows `/board` in the address: `/B-12`, `/threads/T-7`, `/loops/…`. */
	route: string;
	/** The workspace as a change to its settings left it. */
	onWorkspace(updated: WorkspaceAccess): void;
}) {
	const [board, setBoard] = useState<Board | null>(null);
	const [error, setError] = useState("");
	const [assignees, setAssignees] = useState<BoardAssignee[]>([]);
	const [loopsRevision, setLoopsRevision] = useState(0);
	const place = boardRoute(route);
	const loopsOn = workspace.features?.loops === true;
	const admin = workspace.role === "admin";
	// Decisions are the organization's: agents open them with or without loops.
	const available: BoardTab[] = [
		"cards",
		"threads",
		...(loopsOn || admin ? (["loops"] as const) : []),
		"decisions",
	];
	const tab = available.includes(place.tab) ? place.tab : "cards";
	const refused = tab !== place.tab;

	// A read that started before a change here would show the card as it was:
	// only the latest read, started after the latest change, is shown.
	const reads = useRef(0);
	const load = useCallback(async () => {
		const read = ++reads.current;
		try {
			const next = await fetchBoard();
			if (read !== reads.current) return;
			setBoard(next);
			setError("");
		} catch (cause) {
			if (read === reads.current)
				setError(errorText(cause, "Could not load the board."));
		}
	}, []);
	useEffect(() => {
		void load();
		const refresh = () => {
			if (!document.hidden) void load();
		};
		const timer = window.setInterval(refresh, refreshMs);
		window.addEventListener("focus", refresh);
		return () => {
			reads.current++;
			window.clearInterval(timer);
			window.removeEventListener("focus", refresh);
		};
	}, [load]);
	const loadAssignees = useCallback(() => {
		fetchBoardAssignees()
			.then((result) => setAssignees(result.assignees))
			.catch(() => {});
	}, []);
	useEffect(loadAssignees, [loadAssignees]);
	const loops = useLoopRead<LoopsIndexResult>(
		workspace.id,
		loopsOn ? "" : null,
		loopsRevision,
		true,
	);
	const pendingCount = useOrgRead<{ count: number }>(
		workspace.id,
		"/cases/pending-count",
		loopsRevision,
		organizationRequest,
		true,
	);
	const reloadLoops = useCallback(() => setLoopsRevision((v) => v + 1), []);
	// Coming back from a loop's page, the index shows what changed there.
	const onIndex = tab === "loops" && !opensLoop(place.tail);
	const [wasOnLoop, setWasOnLoop] = useState(false);
	useEffect(() => {
		if (tab === "loops" && opensLoop(place.tail)) setWasOnLoop(true);
		else if (onIndex && wasOnLoop) {
			setWasOnLoop(false);
			reloadLoops();
		}
	}, [tab, place.tail, onIndex, wasOnLoop, reloadLoops]);
	const reload = useCallback(() => void load(), [load]);

	/** Shows a card as a change just left it, ahead of the next read. */
	const show = useCallback((card: BoardCard) => {
		reads.current++;
		setBoard((current) => {
			if (!current) return current;
			// A changed card comes back without its thread count: the one the
			// board last read stands until it reads again.
			const openThreads = current.cards.find(
				(item) => item.id === card.id,
			)?.openThreads;
			return {
				...current,
				cards: [
					...current.cards.filter((item) => item.id !== card.id),
					{ ...(openThreads ? { openThreads } : {}), ...summaryOf(card) },
				],
			};
		});
	}, []);
	const remove = useCallback((id: string) => {
		reads.current++;
		setBoard(
			(current) =>
				current && {
					...current,
					cards: current.cards.filter((card) => card.id !== id),
				},
		);
	}, []);

	const unread = board?.threads?.unread ?? 0;
	const pending = pendingCount.data?.count ?? loops.data?.pendingDecisions ?? 0;
	const count = (n: number, one: string, many: string): Attention => ({
		count: n,
		one,
		many,
	});
	const labels: Record<BoardTab, { label: string; attention?: Attention }> = {
		cards: { label: "Cards" },
		threads: {
			label: "Threads",
			attention: count(
				unread,
				"thread with unread messages",
				"threads with unread messages",
			),
		},
		loops: { label: "Loops" },
		decisions: {
			label: "Decisions",
			attention: count(pending, "decision waiting", "decisions waiting"),
		},
	};
	const running = (loops.data?.loops ?? []).reduce(
		(sum, loop) => sum + loop.activeRuns,
		0,
	);

	// One loop opens on its own page, with its way back to the board.
	if (tab === "loops" && loopsOn && opensLoop(place.tail))
		return (
			<LoopsView
				workspace={workspace}
				tab="loops"
				route={place.tail}
				userId={user.id}
				index={loops.data}
				error={loops.error}
				onChange={reloadLoops}
			/>
		);

	return (
		<div className="dashboard board-view">
			<header className="dashboard-header">
				<div>
					<h1>Board</h1>
					<p className="page-description">
						Work for {workspace.name}'s people and agents. An agent takes a card
						it is given, asks here when it is stuck, talks in threads, and hands
						the card over for review.
					</p>
				</div>
			</header>
			<PageTabs<BoardTab>
				label="Board views"
				idPrefix="board"
				tabs={available.map((id) => ({ id, ...labels[id] }))}
				selected={tab}
				onSelect={(next) => {
					window.location.hash = boardTabHash(workspace.id, next);
				}}
			/>
			<div
				role="tabpanel"
				id="board-panel"
				aria-labelledby={`board-tab-${tab}`}
			>
				{refused && (
					<p className="card-note">Loops are off for this workspace.</p>
				)}
				{error && (
					<div className="banner-error" role="alert">
						{error}
					</div>
				)}
				{tab === "cards" ? (
					board === null ? (
						!error && <LoadingBanner compact>Loading the board…</LoadingBanner>
					) : (
						<BoardCards
							user={user}
							workspace={workspace}
							board={board}
							openId={place.card}
							openTab={place.cardTab}
							openThread={place.cardThread}
							assignees={assignees}
							refreshMs={refreshMs}
							onAssignees={loadAssignees}
							onError={setError}
							onChanged={show}
							onDeleted={remove}
							onThreadsChanged={reload}
							reload={reload}
						/>
					)
				) : tab === "threads" ? (
					<BoardThreads
						workspace={workspace.id}
						openId={place.thread}
						assignees={assignees}
						refreshMs={refreshMs}
						onAssignees={loadAssignees}
						onChanged={reload}
						panel={(thread, refresh) =>
							place.thread && (
								// Keyed by thread: a late response never lands in another.
								<BoardThreadPanel
									key={place.thread}
									workspace={workspace.id}
									id={place.thread}
									revision={thread?.revision ?? null}
									assignees={assignees}
									refreshMs={refreshMs}
									onChanged={refresh}
									onClose={() => {
										window.location.hash = boardTabHash(
											workspace.id,
											"threads",
										);
									}}
								/>
							)
						}
					/>
				) : tab === "loops" && !loopsOn ? (
					<LoopsOff workspace={workspace} onWorkspace={onWorkspace} />
				) : (
					<LoopsView
						workspace={workspace}
						tab={tab === "decisions" ? "decisions" : "loops"}
						route={place.tail}
						userId={user.id}
						index={loops.data}
						error={loops.error}
						onChange={reloadLoops}
						settings={
							admin && (
								<LoopSettings
									workspace={workspace}
									running={running}
									onWorkspace={onWorkspace}
								/>
							)
						}
					/>
				)}
			</div>
		</div>
	);
}
