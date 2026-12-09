import {
	BOARD_COLUMNS,
	BOARD_LIMITS,
	type BoardActivity,
	type BoardAssignee,
	type BoardCard,
	type BoardColumn,
	boardClaimHeld,
} from "@autonomo.us/common";
import { type FormEvent, useEffect, useRef, useState } from "react";
import {
	answerBoardCard,
	deleteBoardCard,
	fetchBoardCard,
	moveBoardCard,
	noteBoardCard,
	updateBoardCard,
} from "./api.js";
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
import { Dropdown } from "./Dropdown.js";
import { ago, dateTime } from "./dashboard-format.js";
import { Icon } from "./Icons.js";
import { LoadingBanner } from "./LoadingBanner.js";

const errorText = (cause: unknown, fallback: string) =>
	cause instanceof Error ? cause.message : fallback;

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
 * One card, opened beside the board: its brief, who holds it, the question
 * it waits on, and its activity, with everything a person can do to it.
 */
export function BoardCardPanel({
	id,
	revision,
	assignees,
	canDelete,
	onChanged,
	onDeleted,
	onClose,
}: {
	id: string;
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
		<aside
			className="card board-panel"
			aria-label={`Card ${id}`}
			onKeyDown={(event) => {
				if (event.key === "Escape" && !editing) onClose();
			}}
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
								</div>
								{card.brief ? (
									<p className="board-brief">{card.brief}</p>
								) : (
									<p className="card-note">No brief yet.</p>
								)}
							</section>
						</>
					)}
					{!card.question && needsAttention(card) && (
						<div className="board-question">
							<p className="card-note">
								This card waits on a person. Its agent asked no question.
							</p>
							<div className="form-actions">{sendBack}</div>
						</div>
					)}
					{card.question && (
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
		</aside>
	);
}
