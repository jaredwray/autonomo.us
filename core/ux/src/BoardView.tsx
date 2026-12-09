import {
	BOARD_COLUMNS,
	BOARD_LIMITS,
	type Board,
	type BoardAssignee,
	type BoardCard,
	type BoardCardSummary,
	type BoardColumn,
	boardClaimHeld,
	type TeamMember,
	type WorkspaceAccess,
} from "@autonomo.us/common";
import { useCallback, useEffect, useRef, useState } from "react";
import {
	createBoardCard,
	fetchBoard,
	fetchBoardAssignees,
	moveBoardCard,
} from "./api.js";
import { BoardCardPanel } from "./BoardCardPanel.js";
import {
	assigneeOptions,
	assigneeRef,
	assigneeValue,
	Who,
} from "./BoardWho.js";
import {
	BOARD_VIEW_COLUMNS,
	needsAttention,
	shownColumn,
} from "./board-columns.js";
import { boardHash, boardRouteCard } from "./board-route.js";
import { Dropdown } from "./Dropdown.js";
import { ago } from "./dashboard-format.js";
import { Icon } from "./Icons.js";
import { LoadingBanner } from "./LoadingBanner.js";
import "./board.css";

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
/** Open cards by number; Done by when it was reached, latest first. */
const inColumn = (cards: BoardCardSummary[], column: BoardColumn) =>
	cards
		.filter((card) => shownColumn(card) === column)
		.sort((a, b) =>
			column === "done"
				? b.movedAt.localeCompare(a.movedAt) || b.number - a.number
				: a.number - b.number,
		);

/** Where a card stands, in the line under its assignee. */
export function cardStatus(card: BoardCardSummary, now: number): string {
	if (needsAttention(card))
		return card.question
			? `Asked ${ago(card.question.at, now)}`
			: `Waiting since ${ago(card.movedAt, now)}`;
	if (card.column === "in_review")
		return `In review since ${ago(card.movedAt, now)}`;
	if (card.column === "done") return `Done ${ago(card.movedAt, now)}`;
	if (card.column === "working") {
		if (!card.claim) return `Working since ${ago(card.movedAt, now)}`;
		return boardClaimHeld(card.claim, now) || !card.claim.expiresAt
			? `Claimed ${ago(card.claim.at, now)}`
			: `Hold lapsed ${ago(card.claim.expiresAt, now)}`;
	}
	return card.assignee?.kind === "agent"
		? "Assigned, not claimed yet"
		: `Added ${ago(card.createdAt, now)}`;
}

function NewCardForm({
	assignees,
	onClose,
	onCreated,
}: {
	assignees: BoardAssignee[];
	onClose(): void;
	onCreated(card: BoardCard): void;
}) {
	const [title, setTitle] = useState("");
	const [brief, setBrief] = useState("");
	const [assignee, setAssignee] = useState("");
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState("");
	const input = useRef<HTMLInputElement>(null);
	useEffect(() => {
		input.current?.focus();
	}, []);
	return (
		<section className="card board-new" aria-labelledby="board-new-heading">
			<div className="section-heading">
				<h2 id="board-new-heading">New card</h2>
				<button
					type="button"
					className="icon-button"
					aria-label="Close new card form"
					onClick={onClose}
					disabled={busy}
				>
					<Icon name="close" />
				</button>
			</div>
			<form
				className="board-form"
				onSubmit={async (event) => {
					event.preventDefault();
					if (busy) return;
					setBusy(true);
					setError("");
					try {
						onCreated(
							await createBoardCard({
								title,
								brief,
								assignee: assigneeRef(assignee),
							}),
						);
					} catch (cause) {
						setError(errorText(cause, "Could not create the card."));
						setBusy(false);
					}
				}}
			>
				<div className="form-field">
					<label htmlFor="board-new-title">Title</label>
					<input
						ref={input}
						id="board-new-title"
						required
						maxLength={BOARD_LIMITS.titleLength}
						placeholder="Fix the 500 on invite redemption"
						value={title}
						onChange={(event) => setTitle(event.target.value)}
					/>
				</div>
				<div className="form-field">
					<label htmlFor="board-new-brief">Brief</label>
					<textarea
						id="board-new-brief"
						rows={4}
						maxLength={BOARD_LIMITS.briefLength}
						value={brief}
						onChange={(event) => setBrief(event.target.value)}
					/>
					<span className="field-hint">
						What to do, and how to tell it is done. Whoever takes the card works
						from this.
					</span>
				</div>
				<div className="form-field">
					<label htmlFor="board-new-assignee">Assignee</label>
					<Dropdown
						id="board-new-assignee"
						value={assignee}
						onValueChange={setAssignee}
					>
						{assigneeOptions(assignees)}
					</Dropdown>
					<span className="field-hint">
						An agent with a webhook is woken when it is given a card.
					</span>
				</div>
				{error && (
					<div className="banner-error" role="alert">
						{error}
					</div>
				)}
				<div className="form-actions">
					<button
						className="button"
						type="button"
						onClick={onClose}
						disabled={busy}
					>
						Cancel
					</button>
					<button className="button primary" type="submit" disabled={busy}>
						Create card
					</button>
				</div>
			</form>
		</section>
	);
}

export function BoardView({
	user,
	workspace,
	route,
}: {
	user: TeamMember;
	workspace: WorkspaceAccess;
	/** What follows `/board` in the address: `/B-12` with a card open. */
	route: string;
}) {
	const [board, setBoard] = useState<Board | null>(null);
	const [error, setError] = useState("");
	const [assignees, setAssignees] = useState<BoardAssignee[]>([]);
	const [creating, setCreating] = useState(false);
	const [filter, setFilter] = useState("all");
	const [attentionOnly, setAttentionOnly] = useState(false);
	const [dragging, setDragging] = useState<string | null>(null);
	const [over, setOver] = useState<BoardColumn | null>(null);
	const openId = boardRouteCard(route);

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

	/** Shows a card as a change just left it, ahead of the next read. */
	const show = useCallback((card: BoardCard) => {
		reads.current++;
		setBoard(
			(current) =>
				current && {
					...current,
					cards: [
						...current.cards.filter((item) => item.id !== card.id),
						summaryOf(card),
					],
				},
		);
	}, []);
	const open = useCallback(
		(id: string | null) => {
			window.location.hash = boardHash(workspace.id, id);
		},
		[workspace.id],
	);
	const move = async (card: BoardCardSummary, column: BoardColumn) => {
		setError("");
		try {
			show(
				await moveBoardCard(card.id, {
					expectedRevision: card.revision,
					column,
				}),
			);
		} catch (cause) {
			setError(errorText(cause, "Could not move the card."));
			void load();
		}
	};

	const cards = board?.cards ?? [];
	const holders = new Map<string, string>();
	for (const card of cards)
		if (card.assignee)
			holders.set(assigneeValue(card.assignee), card.assignee.name);
	// Whoever the filter named may hold no card any more: then it shows all.
	const active = filter === "" || holders.has(filter) ? filter : "all";
	const assigned = cards.filter(
		(card) => active === "all" || assigneeValue(card.assignee) === active,
	);
	const waiting = assigned.filter(needsAttention).length;
	const shown = attentionOnly ? assigned.filter(needsAttention) : assigned;
	const now = Date.now();
	const openCard = openId
		? (cards.find((card) => card.id === openId) ?? null)
		: null;

	return (
		<div className="dashboard board-view">
			<header className="dashboard-header">
				<div>
					<h1>Board</h1>
					<p className="page-description">
						Work for {workspace.name}'s people and agents. An agent takes a card
						it is given, asks here when it is stuck, and hands it over for
						review.
					</p>
				</div>
				<div className="board-controls">
					<Dropdown
						aria-label="Show cards of"
						value={active}
						onValueChange={setFilter}
					>
						<option value="all">All assignees</option>
						<option value="">Unassigned</option>
						{[...holders]
							.sort((a, b) => a[1].localeCompare(b[1]))
							.map(([value, name]) => (
								<option key={value} value={value}>
									{name}
								</option>
							))}
					</Dropdown>
					<button
						className={`button board-attention${attentionOnly ? " on" : ""}`}
						type="button"
						aria-pressed={attentionOnly}
						onClick={() => setAttentionOnly((on) => !on)}
					>
						Needs attention
						<span className={`board-count${waiting ? " attention" : ""}`}>
							{waiting}
							<span className="visually-hidden">
								{waiting === 1 ? " card" : " cards"}
							</span>
						</span>
					</button>
					<button
						className="button primary"
						type="button"
						disabled={creating}
						onClick={() => {
							loadAssignees();
							setCreating(true);
						}}
					>
						<Icon name="plus" />
						New card
					</button>
				</div>
			</header>
			{error && (
				<div className="banner-error" role="alert">
					{error}
				</div>
			)}
			{board?.persistence === "memory" && (
				<p className="card-note">
					Cards are temporary until MongoDB is connected. They are lost when the
					API restarts.
				</p>
			)}
			{creating && (
				<NewCardForm
					assignees={assignees}
					onClose={() => setCreating(false)}
					onCreated={(card) => {
						setCreating(false);
						show(card);
					}}
				/>
			)}
			{board === null ? (
				!error && <LoadingBanner compact>Loading the board…</LoadingBanner>
			) : (
				<div className={`board-layout${openId ? " with-panel" : ""}`}>
					<div className="board-scroll">
						{cards.length === 0 ? (
							<p className="card-note">
								No cards yet. Create one and give it to a person or an agent.
							</p>
						) : (
							attentionOnly &&
							shown.length === 0 && (
								<p className="card-note">
									Nothing needs attention. A card shows here when its agent asks
									a question.
								</p>
							)
						)}
						<div className="board-columns">
							{BOARD_VIEW_COLUMNS.map((column) => {
								const list = inColumn(shown, column);
								return (
									<section
										key={column}
										className={`board-column${over === column ? " over" : ""}`}
										aria-labelledby={`board-column-${column}`}
										onDragOver={(event) => {
											if (!dragging) return;
											event.preventDefault();
											setOver(column);
										}}
										onDrop={(event) => {
											event.preventDefault();
											const card = cards.find((item) => item.id === dragging);
											setDragging(null);
											setOver(null);
											if (card && shownColumn(card) !== column)
												void move(card, column);
										}}
									>
										<div className="board-column-head">
											<h2 id={`board-column-${column}`}>
												{BOARD_COLUMNS[column]}
											</h2>
											<span className="board-count">
												{list.length}
												<span className="visually-hidden">
													{list.length === 1 ? " card" : " cards"}
												</span>
											</span>
										</div>
										<ul className="board-cards">
											{list.map((card) => (
												<li key={card.id}>
													<article
														className={`board-card${dragging === card.id ? " dragging" : ""}${openId === card.id ? " open" : ""}`}
														draggable
														onDragStart={(event) => {
															event.dataTransfer?.setData(
																"text/plain",
																card.id,
															);
															if (event.dataTransfer)
																event.dataTransfer.effectAllowed = "move";
															setDragging(card.id);
														}}
														onDragEnd={() => {
															setDragging(null);
															setOver(null);
														}}
													>
														<div className="board-card-top">
															<span className="board-card-id">{card.id}</span>
															{card.question && (
																<span className="board-pill attention">
																	Question
																</span>
															)}
														</div>
														<h3>
															<a
																href={boardHash(workspace.id, card.id)}
																aria-current={
																	openId === card.id ? "true" : undefined
																}
															>
																{card.title}
															</a>
														</h3>
														{card.preview && (
															<p className="board-card-preview">
																{card.preview}
															</p>
														)}
														{card.question && (
															<p className="board-card-question">
																{card.question.text}
															</p>
														)}
														<Who actor={card.assignee} />
														<span className="board-card-status">
															{cardStatus(card, now)}
														</span>
													</article>
												</li>
											))}
										</ul>
										{column === "done" && board.doneOmitted > 0 && (
											<p className="card-note">
												{board.doneOmitted} older done{" "}
												{board.doneOmitted === 1 ? "card is" : "cards are"} not
												shown.
											</p>
										)}
									</section>
								);
							})}
						</div>
					</div>
					{openId && (
						// Keyed by card: a late response for one never lands in another.
						<BoardCardPanel
							key={openId}
							id={openId}
							revision={openCard?.revision ?? null}
							assignees={assignees}
							canDelete={(card) =>
								workspace.role === "admin" ||
								(card.createdBy.kind === "user" &&
									card.createdBy.id === user.id)
							}
							onChanged={show}
							onDeleted={(id) => {
								reads.current++;
								setBoard(
									(current) =>
										current && {
											...current,
											cards: current.cards.filter((card) => card.id !== id),
										},
								);
								open(null);
							}}
							onClose={() => open(null)}
						/>
					)}
				</div>
			)}
		</div>
	);
}
