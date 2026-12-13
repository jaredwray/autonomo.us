import {
	BOARD_COLUMNS,
	BOARD_LIMITS,
	type Board,
	type BoardAssignee,
	type BoardCard,
	type BoardCardKind,
	type BoardCardSummary,
	type BoardColumn,
	boardPullRequestProblem,
	type TeamMember,
	type WorkspaceAccess,
} from "@autonomo.us/common";
import { useEffect, useRef, useState } from "react";
import { createBoardCard, moveBoardCard } from "./api.js";
import { isCoding, TileCode } from "./BoardCardCode.js";
import { BoardCardPanel } from "./BoardCardPanel.js";
import { boardTagsInUse, TagInput, TagList } from "./BoardTags.js";
import {
	assigneeOptions,
	assigneeRef,
	assigneeValue,
	Who,
} from "./BoardWho.js";
import {
	BOARD_VIEW_COLUMNS,
	cardStatus,
	decisionsWaiting,
	needsAttention,
	shownColumn,
} from "./board-columns.js";
import { boardHash, type CardTab } from "./board-route.js";
import { Dropdown } from "./Dropdown.js";
import { Icon } from "./Icons.js";

export { cardStatus };

const errorText = (cause: unknown, fallback: string) =>
	cause instanceof Error ? cause.message : fallback;
/** A count with its noun: "1 thread", "2 threads". */
const counted = (n: number, one: string, many: string) =>
	`${n} ${n === 1 ? one : many}`;
/** Open cards by number; Done by when it was reached, latest first. */
const inColumn = (cards: BoardCardSummary[], column: BoardColumn) =>
	cards
		.filter((card) => shownColumn(card) === column)
		.sort((a, b) =>
			column === "done"
				? b.movedAt.localeCompare(a.movedAt) || b.number - a.number
				: a.number - b.number,
		);

function NewCardForm({
	assignees,
	tagsInUse,
	onClose,
	onCreated,
}: {
	assignees: BoardAssignee[];
	/** The tags on the board's cards, offered as one is typed. */
	tagsInUse: string[];
	onClose(): void;
	onCreated(card: BoardCard): void;
}) {
	const [kind, setKind] = useState<BoardCardKind>("task");
	const [title, setTitle] = useState("");
	const [brief, setBrief] = useState("");
	const [pr, setPr] = useState("");
	const [assignee, setAssignee] = useState("");
	const [tags, setTags] = useState<string[]>([]);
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
					const link = kind === "code" ? pr.trim() : "";
					const problem = link ? boardPullRequestProblem(link) : null;
					if (problem) {
						setError(problem);
						return;
					}
					setBusy(true);
					setError("");
					try {
						onCreated(
							await createBoardCard({
								title,
								brief,
								assignee: assigneeRef(assignee),
								...(kind === "code" ? { kind } : {}),
								...(link ? { pr: link } : {}),
								...(tags.length ? { tags } : {}),
							}),
						);
					} catch (cause) {
						setError(errorText(cause, "Could not create the card."));
						setBusy(false);
					}
				}}
			>
				<fieldset className="board-kind">
					<legend>Kind</legend>
					<label>
						<input
							type="radio"
							name="board-new-kind"
							value="task"
							checked={kind === "task"}
							onChange={() => setKind("task")}
						/>
						<span>
							<strong>Task</strong>
							<span className="field-hint">Any piece of work.</span>
						</span>
					</label>
					<label>
						<input
							type="radio"
							name="board-new-kind"
							value="code"
							checked={kind === "code"}
							onChange={() => setKind("code")}
						/>
						<span>
							<strong>
								<Icon name="code" />
								Coding task
							</strong>
							<span className="field-hint">
								Ends in a pull request; the card shows its diff.
							</span>
						</span>
					</label>
				</fieldset>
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
				{kind === "code" && (
					<div className="form-field">
						<label htmlFor="board-new-pr">Pull request link (optional)</label>
						<input
							id="board-new-pr"
							type="url"
							maxLength={BOARD_LIMITS.prLength}
							placeholder="https://github.com/owner/repo/pull/123"
							value={pr}
							aria-invalid={Boolean(
								pr.trim() && boardPullRequestProblem(pr.trim()),
							)}
							aria-describedby="board-new-pr-hint"
							onChange={(event) => setPr(event.target.value)}
						/>
						<span id="board-new-pr-hint" className="field-hint">
							{(pr.trim() && boardPullRequestProblem(pr.trim())) ||
								"Link it now, or let whoever works the card link it."}
						</span>
					</div>
				)}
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
				<div className="form-field">
					<label htmlFor="board-new-tags">Tags</label>
					<TagInput
						id="board-new-tags"
						tags={tags}
						suggestions={tagsInUse}
						disabled={busy}
						onChange={setTags}
					/>
					<span className="field-hint">
						Press Enter after each one. Filter the board by a tag to find its
						cards.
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

/** The assignee filter's choice for cards that follow a loop run. */
const LOOP_RUNS = "loop";
/** The tag filter's choice for every card. */
const ALL_TAGS = "";

/** The Cards tab: the columns, the assignee filter, and the open card. */
export function BoardCards({
	user,
	workspace,
	board,
	openId,
	openTab,
	openThread,
	assignees,
	refreshMs,
	onAssignees,
	onError,
	onChanged,
	onDeleted,
	onThreadsChanged,
	reload,
}: {
	user: TeamMember;
	workspace: WorkspaceAccess;
	board: Board;
	openId: string | null;
	/** The open card's tab, and the thread opened in it. */
	openTab: CardTab;
	openThread: string | null;
	assignees: BoardAssignee[];
	refreshMs: number;
	onAssignees(): void;
	onError(message: string): void;
	/** Shows a card as a change just left it. */
	onChanged(card: BoardCard): void;
	onDeleted(id: string): void;
	onThreadsChanged(): void;
	reload(): void;
}) {
	const [creating, setCreating] = useState(false);
	const [filter, setFilter] = useState("all");
	const [tagFilter, setTagFilter] = useState(ALL_TAGS);
	const [attentionOnly, setAttentionOnly] = useState(false);
	const [dragging, setDragging] = useState<string | null>(null);
	const [over, setOver] = useState<BoardColumn | null>(null);
	// A card that was closed stays until it has shrunk back into its tile.
	// One opened from another card takes its place at once.
	// It keeps the tab it was on while it closes.
	const [panel, setPanel] = useState({
		id: openId,
		fromTile: true,
		tab: openTab,
		thread: openThread,
	});
	if (
		openId &&
		(openId !== panel.id ||
			openTab !== panel.tab ||
			openThread !== panel.thread)
	)
		setPanel({
			id: openId,
			fromTile: openId === panel.id ? panel.fromTile : panel.id === null,
			tab: openTab,
			thread: openThread,
		});
	const open = (id: string | null) => {
		window.location.hash = boardHash(workspace.id, id);
	};
	const move = async (card: BoardCardSummary, column: BoardColumn) => {
		onError("");
		try {
			onChanged(
				await moveBoardCard(card.id, {
					expectedRevision: card.revision,
					column,
				}),
			);
		} catch (cause) {
			onError(errorText(cause, "Could not move the card."));
			reload();
		}
	};

	const cards = board.cards;
	const holders = new Map<string, string>();
	for (const card of cards)
		if (card.assignee)
			holders.set(assigneeValue(card.assignee), card.assignee.name);
	const hasLoops = cards.some((card) => card.loop);
	// Whoever the filter named may hold no card any more: then it shows all.
	const active =
		filter === "" || holders.has(filter) || (filter === LOOP_RUNS && hasLoops)
			? filter
			: "all";
	const tagsInUse = boardTagsInUse(cards);
	// A tag no card has any more shows every card, and stays cleared: a card
	// tagged with it later does not narrow the board again on its own.
	if (tagFilter !== ALL_TAGS && !tagsInUse.includes(tagFilter))
		setTagFilter(ALL_TAGS);
	const tagged = tagsInUse.includes(tagFilter) ? tagFilter : ALL_TAGS;
	const pickTag = (tag: string) =>
		setTagFilter((current) => (current === tag ? ALL_TAGS : tag));
	const assigned = cards.filter(
		(card) =>
			(active === "all"
				? true
				: active === LOOP_RUNS
					? Boolean(card.loop)
					: assigneeValue(card.assignee) === active) &&
			(tagged === ALL_TAGS || (card.tags ?? []).includes(tagged)),
	);
	const waiting = assigned.filter(needsAttention).length;
	const shown = attentionOnly ? assigned.filter(needsAttention) : assigned;
	const now = Date.now();
	const openCard = panel.id
		? (cards.find((card) => card.id === panel.id) ?? null)
		: null;

	return (
		<>
			<div className="board-toolbar">
				<div className="board-controls">
					<Dropdown
						aria-label="Show cards of"
						value={active}
						onValueChange={setFilter}
					>
						<option value="all">All assignees</option>
						<option value="">Unassigned</option>
						{hasLoops && <option value={LOOP_RUNS}>Loop runs</option>}
						{[...holders]
							.sort((a, b) => a[1].localeCompare(b[1]))
							.map(([value, name]) => (
								<option key={value} value={value}>
									{name}
								</option>
							))}
					</Dropdown>
					{tagsInUse.length > 0 && (
						<Dropdown
							aria-label="Show cards tagged"
							value={tagged}
							onValueChange={setTagFilter}
						>
							<option value={ALL_TAGS}>All tags</option>
							{tagsInUse.map((tag) => (
								<option key={tag} value={tag}>
									{tag}
								</option>
							))}
						</Dropdown>
					)}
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
				</div>
				<button
					className="button primary"
					type="button"
					disabled={creating}
					onClick={() => {
						onAssignees();
						setCreating(true);
					}}
				>
					<Icon name="plus" />
					New card
				</button>
			</div>
			{board.persistence === "memory" && (
				<p className="card-note">
					Cards are temporary until MongoDB is connected. They are lost when the
					API restarts.
				</p>
			)}
			{creating && (
				<NewCardForm
					assignees={assignees}
					tagsInUse={tagsInUse}
					onClose={() => setCreating(false)}
					onCreated={(card) => {
						setCreating(false);
						onChanged(card);
					}}
				/>
			)}
			<div className="board-layout">
				<div className="board-scroll">
					{cards.length === 0 ? (
						<p className="card-note">
							No cards yet. Create one and give it to a person or an agent.
						</p>
					) : (
						shown.length === 0 &&
						(attentionOnly ? (
							<p className="card-note">
								Nothing needs attention. A card shows here when its agent asks a
								question, a decision asked on it waits, or its loop waits for a
								decision.
							</p>
						) : (
							tagged !== ALL_TAGS && (
								<p className="card-note">
									No card tagged {tagged} is given to whoever the board shows.
								</p>
							)
						))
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
													className={`board-card${card.loop ? " loop" : ""}${dragging === card.id ? " dragging" : ""}${openId === card.id ? " open" : ""}`}
													data-board-card={card.id}
													// A loop card moves with its run, not by hand.
													draggable={!card.loop}
													onDragStart={(event) => {
														if (card.loop) return;
														event.dataTransfer?.setData("text/plain", card.id);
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
														{card.loop && (
															<span className="board-tag">Loop</span>
														)}
														{isCoding(card) && (
															<span className="board-tag code">
																<Icon name="code" />
																Code
															</span>
														)}
														{card.question && (
															<span className="board-pill attention">
																Question
															</span>
														)}
														{(card.openThreads ?? 0) > 0 && (
															<span className="board-pill">
																{counted(
																	card.openThreads ?? 0,
																	"thread",
																	"threads",
																)}
															</span>
														)}
														{(card.loopRuns ?? 0) > 0 && (
															<span className="board-pill">
																{counted(
																	card.loopRuns ?? 0,
																	"loop run",
																	"loop runs",
																)}
															</span>
														)}
														{decisionsWaiting(card) > 0 && (
															<span className="board-pill attention">
																{counted(
																	decisionsWaiting(card),
																	"decision",
																	"decisions",
																)}
															</span>
														)}
													</div>
													<h3>
														{/* It covers the whole card, and is not draggable
														itself, so a drag from it moves the card. */}
														<a
															href={boardHash(workspace.id, card.id)}
															draggable={false}
															aria-current={
																openId === card.id ? "true" : undefined
															}
														>
															{card.title}
														</a>
													</h3>
													{card.loop?.step && card.loop.status === "active" ? (
														<p className="board-card-preview">
															Step {card.loop.step.index} of {card.loop.step.of}
															: {card.loop.step.name}
														</p>
													) : (
														card.preview && (
															<p className="board-card-preview">
																{card.preview}
															</p>
														)
													)}
													{card.question && (
														<p className="board-card-question">
															{card.question.text}
														</p>
													)}
													<TileCode card={card} />
													<TagList
														tags={card.tags}
														picked={tagged}
														onPick={pickTag}
													/>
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
				{panel.id && (
					// Keyed by card: a late response for one never lands in another.
					<BoardCardPanel
						key={panel.id}
						id={panel.id}
						open={openId === panel.id}
						tab={panel.tab}
						threadId={panel.thread}
						fromTile={panel.fromTile}
						workspace={workspace.id}
						userId={user.id}
						loopsOn={workspace.features?.loops === true}
						revision={openCard?.revision ?? null}
						assignees={assignees}
						tagsInUse={tagsInUse}
						refreshMs={refreshMs}
						canDelete={(card) =>
							workspace.role === "admin" ||
							(card.createdBy.kind === "user" && card.createdBy.id === user.id)
						}
						onAssignees={onAssignees}
						onChanged={onChanged}
						onThreadsChanged={onThreadsChanged}
						onDeleted={(id) => {
							onDeleted(id);
							open(null);
						}}
						onClose={() => open(null)}
						onClosed={() =>
							setPanel((current) =>
								current.id === panel.id && openId !== panel.id
									? { ...current, id: null, fromTile: true }
									: current,
							)
						}
					/>
				)}
			</div>
		</>
	);
}
