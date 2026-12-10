import {
	BOARD_COLUMNS,
	BOARD_LIMITS,
	type BoardActivity,
	type BoardAssignee,
	type BoardCard,
	type BoardColumn,
	type BoardThreadSummary,
	boardClaimHeld,
	type LoopRun,
} from "@autonomo.us/common";
import { Dialog } from "@base-ui/react/dialog";
import {
	type FormEvent,
	type ReactNode,
	type RefObject,
	useCallback,
	useEffect,
	useRef,
	useState,
} from "react";
import {
	answerBoardCard,
	deleteBoardCard,
	fetchBoardCard,
	fetchBoardThreads,
	loopsRequest,
	moveBoardCard,
	noteBoardCard,
	updateBoardCard,
} from "./api.js";
import { CardDecisions, CardLoops } from "./BoardCardLinks.js";
import { NewThreadForm } from "./BoardThreads.js";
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
import { boardTabHash } from "./board-route.js";
import { Dropdown } from "./Dropdown.js";
import { ago, dateTime } from "./dashboard-format.js";
import { Icon } from "./Icons.js";
import { LoadingBanner } from "./LoadingBanner.js";
import { RunAction } from "./LoopActivity.js";
import { loopLink } from "./loops-state.js";

const errorText = (cause: unknown, fallback: string) =>
	cause instanceof Error ? cause.message : fallback;

/**
 * The open card, centered over the board and sized for the screen it is on.
 * Base UI keeps focus inside, closes it on Escape or a click outside, and
 * gives focus back. An open draft holds it open: closing would lose it.
 */
function CardDialog({
	id,
	editing,
	initialFocus,
	onClose,
	children,
}: {
	id: string;
	editing: boolean;
	/** The card's title, once it has loaded; the dialog itself until then. */
	initialFocus: RefObject<HTMLElement | null>;
	onClose(): void;
	children: ReactNode;
}) {
	return (
		<Dialog.Root
			open
			disablePointerDismissal={editing}
			onOpenChange={(next) => {
				if (!next && !editing) onClose();
			}}
		>
			<Dialog.Portal>
				<Dialog.Backdrop className="dialog-backdrop" />
				<Dialog.Popup
					className="dialog-popup board-panel board-card-dialog"
					aria-label={`Card ${id}`}
					initialFocus={initialFocus}
				>
					{children}
				</Dialog.Popup>
			</Dialog.Portal>
		</Dialog.Root>
	);
}

/** What someone did to a card, after their name. */
function did(entry: BoardActivity): string {
	switch (entry.type) {
		case "created":
			return "created the card";
		case "edited":
			return `edited the ${entry.text ?? "card"}`;
		case "assigned":
			return entry.assignee &&
				!(
					entry.assignee.kind === entry.by.kind &&
					entry.assignee.id === entry.by.id
				)
				? `assigned ${entry.assignee.name}`
				: "took the card";
		case "unassigned":
			return "unassigned the card";
		case "claimed":
			return "claimed the card";
		case "moved":
			// Waiting on a person is a mark on a card in Working, not a column.
			if (entry.to === "needs_you")
				return "marked the card as needing attention";
			if (entry.from === "needs_you" && entry.to === "working")
				return "sent the card back to work";
			return `moved the card to ${entry.to ? BOARD_COLUMNS[entry.to] : "another column"}`;
		case "note":
			return "added a note";
		case "question":
			return "asked";
		case "answer":
			return "answered";
		case "decision":
			return "asked for a decision";
		case "decided":
			return entry.outcome === "changes_requested"
				? "asked for changes on a decision"
				: "approved a decision";
	}
}
/** `edited` keeps the fields it changed in `text`; elsewhere `text` is what was written. */
const written = (entry: BoardActivity) =>
	entry.type === "edited" ? undefined : entry.text;

function claimText(card: BoardCard, now: number): string {
	const claim = card.claim;
	if (!claim) return "Nobody holds this card.";
	if (claim.expiresAt === null)
		return `Held by ${claim.by.name} since ${ago(claim.at, now)}. The hold is paused while the card waits here.`;
	return boardClaimHeld(claim, now)
		? `Held by ${claim.by.name} since ${ago(claim.at, now)}.`
		: `${claim.by.name}'s hold lapsed ${ago(claim.expiresAt, now)}. It renews when ${claim.by.name} reports again.`;
}

/**
 * What a loop card's run is at: the loop, the step, its ceiling and evidence,
 * and the step's own controls for its person. The decision it waits on is
 * under Decisions.
 */
function LoopStep({
	workspace,
	card,
	userId,
	onRunChanged,
}: {
	workspace: string;
	card: BoardCard;
	userId: string;
	onRunChanged(): void;
}) {
	const loop = card.loop;
	const mine =
		loop?.status === "active" &&
		card.assignee?.kind === "user" &&
		card.assignee.id === userId;
	const [run, setRun] = useState<LoopRun | null>(null);
	const [revision, setRevision] = useState(0);
	const runPath = loop
		? `/${encodeURIComponent(loop.loopId)}/runs/${encodeURIComponent(loop.runId)}`
		: null;
	// Read the run again after a change here and whenever the card moves on.
	const runKey =
		mine && runPath ? `${runPath}#${revision}#${loop?.runRevision}` : null;
	useEffect(() => {
		if (!runKey) return;
		const controller = new AbortController();
		loopsRequest<LoopRun>(workspace, runKey.split("#")[0], {
			signal: controller.signal,
		})
			.then(setRun)
			.catch(() => {});
		return () => controller.abort();
	}, [runKey, workspace]);
	if (!loop) return null;
	const status =
		loop.status === "active"
			? null
			: loop.status === "completed"
				? "The run finished."
				: loop.status === "failed"
					? "Verification failed. The run ended."
					: "Changes were requested. The run ended.";
	return (
		<section aria-labelledby="board-loop-heading" className="board-loop-step">
			<h3 id="board-loop-heading">Loop step</h3>
			<dl className="board-meta">
				<dt>Loop</dt>
				<dd>
					<a href={loopLink(workspace, loop.loopId)}>{loop.loopName}</a>
				</dd>
				<dt>Work</dt>
				<dd>
					{loop.workId} · {loop.workRevision}
				</dd>
				{loop.step && (
					<>
						<dt>Step</dt>
						<dd>
							{loop.step.index} of {loop.step.of}: {loop.step.name}
						</dd>
					</>
				)}
				{loop.step?.maxCostCents !== undefined && (
					<>
						<dt>Ceiling</dt>
						<dd>${(loop.step.maxCostCents / 100).toFixed(2)} USD</dd>
					</>
				)}
				{loop.evidence && (
					<>
						<dt>Evidence</dt>
						<dd>
							<code>{loop.evidence}</code>
						</dd>
					</>
				)}
			</dl>
			{status && <p className="card-note">{status}</p>}
			{mine && run && (
				<RunAction
					workspace={workspace}
					run={run}
					userId={userId}
					refresh={() => {
						setRevision((v) => v + 1);
						onRunChanged();
					}}
				/>
			)}
		</section>
	);
}

/** A card's threads, and starting one about it. */
function CardThreads({
	workspace,
	card,
	assignees,
	refreshMs,
	onAssignees,
	onChanged,
}: {
	workspace: string;
	card: string;
	assignees: BoardAssignee[];
	refreshMs: number;
	onAssignees(): void;
	onChanged(): void;
}) {
	const [threads, setThreads] = useState<BoardThreadSummary[] | null>(null);
	const [starting, setStarting] = useState(false);
	// Only the latest read started is shown: an older answer that arrives
	// last must not put back the list a newer one replaced.
	const loads = useRef(0);
	const load = useCallback(
		(signal?: AbortSignal) => {
			const started = ++loads.current;
			return fetchBoardThreads({ card, status: "all" }, signal)
				.then((result) => {
					if (started === loads.current) setThreads(result.threads);
				})
				.catch(() => {});
		},
		[card],
	);
	useEffect(() => {
		const controller = new AbortController();
		void load(controller.signal);
		const timer = window.setInterval(() => {
			if (!document.hidden) void load();
		}, refreshMs);
		return () => {
			controller.abort();
			window.clearInterval(timer);
		};
	}, [load, refreshMs]);
	return (
		<section aria-labelledby="board-threads-heading">
			<div className="section-heading">
				<h3 id="board-threads-heading">Threads</h3>
				{!starting && (
					<button
						type="button"
						className="button"
						onClick={() => {
							onAssignees();
							setStarting(true);
						}}
					>
						Start a thread
					</button>
				)}
			</div>
			{starting && (
				<NewThreadForm
					assignees={assignees}
					card={card}
					onClose={() => setStarting(false)}
					onOpened={(thread) => {
						setStarting(false);
						onChanged();
						window.location.hash = boardTabHash(
							workspace,
							"threads",
							thread.id,
						);
					}}
				/>
			)}
			{threads && threads.length > 0 ? (
				<ul className="board-card-threads">
					{threads.map((thread) => (
						<li key={thread.id}>
							<a href={boardTabHash(workspace, "threads", thread.id)}>
								{thread.subject}
							</a>{" "}
							<span className="board-card-status">
								{thread.status === "resolved" ? "Resolved" : "Open"}
							</span>
							{thread.unread > 0 && (
								<span
									className={`board-count${thread.mentioned ? " attention" : ""}`}
								>
									{thread.unread}
									<span className="visually-hidden"> unread</span>
								</span>
							)}
						</li>
					))}
				</ul>
			) : (
				threads && <p className="card-note">No threads about this card yet.</p>
			)}
		</section>
	);
}

/**
 * One card, opened beside the board: its brief, who holds it, the question
 * it waits on, and its activity, with everything a person can do to it.
 */
export function BoardCardPanel({
	id,
	workspace,
	userId,
	loopsOn,
	revision,
	assignees,
	refreshMs,
	canDelete,
	onAssignees,
	onChanged,
	onThreadsChanged,
	onDeleted,
	onClose,
}: {
	id: string;
	workspace: string;
	/** The person looking. */
	userId: string;
	/** Whether the workspace has loops on. */
	loopsOn: boolean;
	refreshMs: number;
	onAssignees(): void;
	onThreadsChanged(): void;
	/** The card's revision as the board last listed it, or null when it does not. */
	revision: number | null;
	assignees: BoardAssignee[];
	/** Whether the person looking may delete this card. */
	canDelete(card: BoardCard): boolean;
	onChanged(card: BoardCard): void;
	onDeleted(id: string): void;
	onClose(): void;
}) {
	const [card, setCard] = useState<BoardCard | null>(null);
	const [error, setError] = useState("");
	const [busy, setBusy] = useState(false);
	const [editing, setEditing] = useState(false);
	/**
	 * The title and brief an open draft started from. The card is read again
	 * while a draft is open, so this is what tells that someone else changed
	 * them meanwhile.
	 */
	const [draftOf, setDraftOf] = useState({ title: "", brief: "" });
	const [title, setTitle] = useState("");
	const [brief, setBrief] = useState("");
	const [answer, setAnswer] = useState("");
	const [note, setNote] = useState("");
	const [confirming, setConfirming] = useState(false);
	const heading = useRef<HTMLHeadingElement>(null);
	const loaded = card?.revision ?? 0;

	// Read the card when it opens, and again when the board shows a newer one.
	const stale = revision !== null && revision > loaded;
	useEffect(() => {
		if (card && !stale) return;
		const controller = new AbortController();
		fetchBoardCard(id, controller.signal)
			.then((next) => {
				setCard(next);
				setError("");
			})
			.catch((cause) => {
				if (!controller.signal.aborted)
					setError(errorText(cause, "Could not load the card."));
			});
		return () => controller.abort();
	}, [id, card, stale]);
	const shown = Boolean(card);
	useEffect(() => {
		if (shown) heading.current?.focus();
	}, [shown]);

	/** Runs one change, shows the card it returns, and tells the board. */
	const run = async (
		change: (current: BoardCard) => Promise<BoardCard>,
		fallback: string,
	) => {
		if (!card || busy) return false;
		setBusy(true);
		setError("");
		try {
			const next = await change(card);
			setCard(next);
			onChanged(next);
			return true;
		} catch (cause) {
			setError(errorText(cause, fallback));
			// Someone else changed it meanwhile: show what is there now.
			await fetchBoardCard(id)
				.then(setCard)
				.catch(() => {});
			return false;
		} finally {
			setBusy(false);
		}
	};
	const submit =
		(action: () => Promise<unknown>) => (event: FormEvent<HTMLFormElement>) => {
			event.preventDefault();
			void action();
		};
	const now = Date.now();
	// The board shows a waiting card in Working, so the Column field cannot
	// send it there: this does, and wakes its agent, without an answer.
	const sendBack = (
		<button
			type="button"
			className="button"
			disabled={busy}
			onClick={() =>
				void run(
					(current) =>
						moveBoardCard(id, {
							expectedRevision: current.revision,
							column: "working",
						}),
					"Could not send the card back.",
				)
			}
		>
			Send back without answering
		</button>
	);

	return (
		<CardDialog
			id={id}
			editing={editing}
			initialFocus={heading}
			onClose={onClose}
		>
			<div className="board-panel-top">
				<div className="board-panel-id">
					<span className="board-card-id">{id}</span>
					{card && (
						<span className="board-pill">
							{BOARD_COLUMNS[shownColumn(card)]}
						</span>
					)}
					{card && needsAttention(card) && (
						<span className="board-pill attention">Needs attention</span>
					)}
				</div>
				<button
					type="button"
					className="icon-button"
					aria-label="Close card"
					onClick={onClose}
				>
					<Icon name="close" />
				</button>
			</div>
			{error && (
				<div className="banner-error" role="alert">
					{error}
				</div>
			)}
			{!card ? (
				!error && <LoadingBanner compact>Loading the card…</LoadingBanner>
			) : (
				<>
					{editing ? (
						<form
							className="board-form"
							onSubmit={submit(async () => {
								// Saving would replace what someone else wrote while this
								// draft was open: say so first, and let a second save decide.
								if (
									card.title !== draftOf.title ||
									card.brief !== draftOf.brief
								) {
									setDraftOf({ title: card.title, brief: card.brief });
									setError(
										"Someone changed this card's title or brief while you were editing. Cancel to see theirs, or save again to replace it with yours.",
									);
									return;
								}
								if (
									await run(
										(current) =>
											updateBoardCard(id, {
												expectedRevision: current.revision,
												title,
												brief,
											}),
										"Could not save the card.",
									)
								)
									setEditing(false);
							})}
						>
							<div className="form-field">
								<label htmlFor="board-edit-title">Title</label>
								<input
									id="board-edit-title"
									required
									maxLength={BOARD_LIMITS.titleLength}
									value={title}
									onChange={(event) => setTitle(event.target.value)}
								/>
							</div>
							<div className="form-field">
								<label htmlFor="board-edit-brief">Brief</label>
								<textarea
									id="board-edit-brief"
									rows={8}
									maxLength={BOARD_LIMITS.briefLength}
									value={brief}
									onChange={(event) => setBrief(event.target.value)}
								/>
							</div>
							<div className="form-actions">
								<button
									type="button"
									className="button"
									disabled={busy}
									onClick={() => {
										setEditing(false);
										setError("");
									}}
								>
									Cancel
								</button>
								<button
									type="submit"
									className="button primary"
									disabled={busy}
								>
									Save
								</button>
							</div>
						</form>
					) : (
						<>
							<h2 ref={heading} tabIndex={-1} className="board-panel-title">
								{card.title}
							</h2>
							{card.loop ? (
								<LoopStep
									workspace={workspace}
									card={card}
									userId={userId}
									onRunChanged={() => {
										void fetchBoardCard(id)
											.then((next) => {
												setCard(next);
												onChanged(next);
											})
											.catch(() => {});
									}}
								/>
							) : (
								<div className="board-panel-actions">
									<div className="form-field">
										<label htmlFor="board-move">Column</label>
										<Dropdown
											id="board-move"
											value={shownColumn(card)}
											disabled={busy}
											onValueChange={(column) =>
												void run(
													(current) =>
														moveBoardCard(id, {
															expectedRevision: current.revision,
															column: column as BoardColumn,
														}),
													"Could not move the card.",
												)
											}
										>
											{BOARD_VIEW_COLUMNS.map((column) => (
												<option key={column} value={column}>
													{BOARD_COLUMNS[column]}
												</option>
											))}
										</Dropdown>
									</div>
									<div className="form-field">
										<label htmlFor="board-assignee">Assignee</label>
										<Dropdown
											id="board-assignee"
											value={assigneeValue(card.assignee)}
											disabled={busy}
											onValueChange={(value) =>
												void run(
													(current) =>
														updateBoardCard(id, {
															expectedRevision: current.revision,
															assignee: assigneeRef(value),
														}),
													"Could not assign the card.",
												)
											}
										>
											{assigneeOptions(assignees, card.assignee)}
										</Dropdown>
									</div>
								</div>
							)}
							<dl className="board-meta">
								<dt>Created by</dt>
								<dd>
									<Who actor={card.createdBy} />{" "}
									<time
										dateTime={card.createdAt}
										title={dateTime(card.createdAt)}
									>
										{ago(card.createdAt, now)}
									</time>
								</dd>
								<dt>Hold</dt>
								<dd>{claimText(card, now)}</dd>
							</dl>
							<section aria-labelledby="board-brief-heading">
								<div className="section-heading">
									<h3 id="board-brief-heading">Brief</h3>
									{!card.loop && (
										<button
											type="button"
											className="button"
											disabled={busy}
											onClick={() => {
												setTitle(card.title);
												setBrief(card.brief);
												setDraftOf({ title: card.title, brief: card.brief });
												setEditing(true);
											}}
										>
											Edit
										</button>
									)}
								</div>
								{card.brief ? (
									<p className="board-brief">{card.brief}</p>
								) : (
									<p className="card-note">No brief yet.</p>
								)}
							</section>
						</>
					)}
					{!card.question && !card.loop && card.column === "needs_you" && (
						<div className="board-question">
							<p className="card-note">
								This card waits on a person. Its agent asked no question.
							</p>
							<div className="form-actions">{sendBack}</div>
						</div>
					)}
					{card.question && !card.loop && (
						<form
							className="board-question"
							aria-labelledby="board-question-heading"
							onSubmit={submit(async () => {
								if (
									await run(
										(current) =>
											answerBoardCard(id, {
												expectedRevision: current.revision,
												answer,
											}),
										"Could not send the answer.",
									)
								)
									setAnswer("");
							})}
						>
							<div className="section-heading">
								<h3 id="board-question-heading">
									{card.question.by.name} asks
								</h3>
								<time
									dateTime={card.question.at}
									title={dateTime(card.question.at)}
								>
									{ago(card.question.at, now)}
								</time>
							</div>
							<p className="board-brief">{card.question.text}</p>
							<div className="form-field">
								<label htmlFor="board-answer">Your answer</label>
								<textarea
									id="board-answer"
									rows={3}
									required
									maxLength={BOARD_LIMITS.noteLength}
									value={answer}
									onChange={(event) => setAnswer(event.target.value)}
								/>
								<span className="field-hint">
									{card.question.by.name} is told, and the card goes back to
									Working.
								</span>
							</div>
							<div className="form-actions">
								{sendBack}
								<button
									type="submit"
									className="button primary"
									disabled={busy}
								>
									Answer and send back
								</button>
							</div>
						</form>
					)}
					<CardThreads
						workspace={workspace}
						card={id}
						assignees={assignees}
						refreshMs={refreshMs}
						onAssignees={onAssignees}
						onChanged={onThreadsChanged}
					/>
					<CardLoops
						workspace={workspace}
						card={card}
						loopsOn={loopsOn}
						refreshMs={refreshMs}
					/>
					<CardDecisions
						workspace={workspace}
						card={card}
						refreshMs={refreshMs}
						onAsked={(next) => {
							setCard(next);
							onChanged(next);
						}}
					/>
					<section aria-labelledby="board-activity-heading">
						<h3 id="board-activity-heading">Activity</h3>
						<ol className="board-activity">
							{card.activity
								.map((entry, index) => ({ entry, index }))
								.reverse()
								.map(({ entry, index }) => (
									<li key={index}>
										<div>
											<p>
												<strong>{entry.by.name}</strong> {did(entry)}
											</p>
											{written(entry) && (
												<p className="board-activity-text">{written(entry)}</p>
											)}
											{entry.run && (
												<p className="board-activity-text">
													<a
														href={entry.run}
														target="_blank"
														rel="noopener noreferrer"
														title={entry.run}
													>
														Open the run
													</a>
												</p>
											)}
										</div>
										<time dateTime={entry.at} title={dateTime(entry.at)}>
											{ago(entry.at, now)}
										</time>
									</li>
								))}
						</ol>
						{card.activityOmitted > 0 && (
							<p className="card-note">
								{card.activityOmitted} earlier{" "}
								{card.activityOmitted === 1 ? "entry is" : "entries are"} no
								longer kept.
							</p>
						)}
					</section>
					<form
						className="board-note"
						onSubmit={submit(async () => {
							if (
								await run(
									() => noteBoardCard(id, note),
									"Could not add the note.",
								)
							)
								setNote("");
						})}
					>
						<div className="form-field">
							<label htmlFor="board-note">Add a note</label>
							<textarea
								id="board-note"
								rows={2}
								required
								maxLength={BOARD_LIMITS.noteLength}
								value={note}
								onChange={(event) => setNote(event.target.value)}
							/>
							<span className="field-hint">
								People and agents who read this card see it.
							</span>
						</div>
						<div className="form-actions">
							<button type="submit" className="button" disabled={busy}>
								Add note
							</button>
						</div>
					</form>
					{canDelete(card) && (
						<div className="board-delete">
							{confirming ? (
								<>
									<span>
										Delete {id} and its activity? This can't be undone.
									</span>
									<button
										type="button"
										className="button danger"
										disabled={busy}
										onClick={async () => {
											setBusy(true);
											setError("");
											try {
												await deleteBoardCard(id);
												onDeleted(id);
											} catch (cause) {
												setError(
													errorText(cause, "Could not delete the card."),
												);
												setBusy(false);
												setConfirming(false);
											}
										}}
									>
										Confirm delete
									</button>
									<button
										type="button"
										className="button"
										disabled={busy}
										onClick={() => setConfirming(false)}
									>
										Cancel
									</button>
								</>
							) : (
								<button
									type="button"
									className="button danger"
									disabled={busy}
									onClick={() => setConfirming(true)}
								>
									Delete card
								</button>
							)}
						</div>
					)}
				</>
			)}
		</CardDialog>
	);
}
