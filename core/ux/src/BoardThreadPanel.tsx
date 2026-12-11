import {
	BOARD_THREAD_LIMITS,
	type BoardAssignee,
	type BoardAssigneeRef,
	type BoardThread,
} from "@autonomo.us/common";
import { useCallback, useEffect, useRef, useState } from "react";
import {
	changeBoardThread,
	fetchBoardThread,
	markBoardThreadRead,
	postBoardThreadMessage,
} from "./api.js";
import { Avatar, AvatarStack, assigneeValue, Who } from "./BoardWho.js";
import { boardCardHash, boardTabHash } from "./board-route.js";
import { ago, dateTime, plural } from "./dashboard-format.js";
import { Icon } from "./Icons.js";
import { LoadingBanner } from "./LoadingBanner.js";

const errorText = (cause: unknown, fallback: string) =>
	cause instanceof Error ? cause.message : fallback;

/**
 * Who a message is for. A chosen agent is woken; a chosen person sees the
 * message as a mention on the Threads tab. An
 * agent without the grant to talk is listed and cannot be chosen, so it is
 * clear why it is missing.
 */
export function NotifyPicker({
	id,
	assignees,
	value,
	onChange,
	disabled,
}: {
	id: string;
	assignees: BoardAssignee[];
	value: BoardAssigneeRef[];
	onChange(next: BoardAssigneeRef[]): void;
	disabled?: boolean;
}) {
	const chosen = new Set(value.map(assigneeValue));
	const full = value.length >= BOARD_THREAD_LIMITS.mentions;
	const names = assignees
		.filter((a) => chosen.has(assigneeValue(a)))
		.map((a) => a.name);
	return (
		<details className="board-notify">
			<summary id={`${id}-summary`}>
				Notify{names.length ? `: ${names.join(", ")}` : ""}
			</summary>
			<fieldset aria-labelledby={`${id}-summary`} disabled={disabled}>
				<p className="field-hint">
					Up to {BOARD_THREAD_LIMITS.mentions}. An agent you choose is woken,
					and a person you choose sees a mention on the Threads tab. Everyone
					else in the thread sees it as unread.
				</p>
				<div className="board-notify-options">
					{assignees.map((option) => {
						const key = assigneeValue(option);
						const on = chosen.has(key);
						const blocked = !option.canTalk;
						return (
							<label key={key} className="board-notify-option">
								<input
									type="checkbox"
									checked={on}
									disabled={blocked || (full && !on)}
									onChange={(event) =>
										onChange(
											event.target.checked
												? [...value, { kind: option.kind, id: option.id }]
												: value.filter((ref) => assigneeValue(ref) !== key),
										)
									}
								/>
								<span>
									{option.name}
									{option.kind === "agent" &&
										(blocked
											? " (agent, needs the Board: Talk in threads grant)"
											: " (agent)")}
								</span>
							</label>
						);
					})}
				</div>
			</fieldset>
		</details>
	);
}

/** Runs one change to a thread; resolves to whether it went through. */
type RunChange = (
	change: () => Promise<unknown>,
	fallback: string,
) => Promise<boolean>;

/**
 * One thread as it is read here: loaded when it opens, again every
 * `refreshMs` and when its list shows a newer revision, and marked read as it
 * is shown.
 */
function useBoardThread(
	id: string,
	revision: number | null,
	refreshMs: number,
	onChanged: () => void,
) {
	const [thread, setThread] = useState<BoardThread | null>(null);
	const [error, setError] = useState("");
	const [busy, setBusy] = useState(false);
	/**
	 * The first message that was unread when the thread opened, when there
	 * were read ones before it: where "New" is marked. Undefined until read.
	 */
	const [newFrom, setNewFrom] = useState<number | null | undefined>(undefined);
	const read = useRef(0);
	// Loads overlap: the timer, a change here, and the list's newer revision.
	// Only the latest one started is shown, so an older answer that arrives
	// last cannot put back what a newer one replaced.
	const loads = useRef(0);

	const load = useCallback(
		async (signal?: AbortSignal) => {
			const started = ++loads.current;
			try {
				const next = await fetchBoardThread(id, signal);
				if (started !== loads.current) return;
				setThread(next);
				setError("");
				const last = next.lastMessage?.seq ?? 0;
				setNewFrom((marked) =>
					marked !== undefined
						? marked
						: next.unread > 0 && next.unread < next.messages.length
							? last - next.unread + 1
							: null,
				);
				if (last > read.current) {
					read.current = last;
					await markBoardThreadRead(id, last).catch(() => {});
					onChanged();
				}
			} catch (cause) {
				if (!signal?.aborted && started === loads.current)
					setError(errorText(cause, "Could not load the thread."));
			}
		},
		[id, onChanged],
	);
	const loaded = thread?.revision ?? 0;
	const stale = revision !== null && revision > loaded;
	useEffect(() => {
		if (thread && !stale) return;
		const controller = new AbortController();
		void load(controller.signal);
		return () => controller.abort();
	}, [thread, stale, load]);
	useEffect(() => {
		const timer = window.setInterval(() => {
			if (!document.hidden) void load();
		}, refreshMs);
		return () => window.clearInterval(timer);
	}, [load, refreshMs]);

	const run: RunChange = async (change, fallback) => {
		if (busy) return false;
		setBusy(true);
		setError("");
		try {
			await change();
			await load();
			onChanged();
			return true;
		} catch (cause) {
			setError(errorText(cause, fallback));
			return false;
		} finally {
			setBusy(false);
		}
	};
	return { thread, error, busy, run, newFrom: newFrom ?? null };
}

/** The start of a message, where another message answers it. */
const quoted = (text: string) =>
	text.length > 120 ? `${text.slice(0, 120).trimEnd()}…` : text;

/** A thread's messages, oldest first, each with who wrote it and a way to answer it. */
function ThreadMessages({
	id,
	thread,
	newFrom,
	arrivedAfter,
	onReply,
}: {
	id: string;
	thread: BoardThread;
	/** The seq "New" is marked above, or null. */
	newFrom: number | null;
	/** Messages past this seq came in while the thread was open. */
	arrivedAfter: number;
	onReply(seq: number): void;
}) {
	const now = Date.now();
	const bySeq = new Map(thread.messages.map((m) => [m.seq, m]));
	return (
		<ol className="board-messages" aria-label="Messages">
			{thread.messages.map((message) => {
				const answered = message.replyTo
					? bySeq.get(message.replyTo)
					: undefined;
				const marks = [
					message.seq === newFrom ? "new-from" : "",
					message.seq > arrivedAfter ? "arrived" : "",
				]
					.filter(Boolean)
					.join(" ");
				return (
					<li
						key={message.seq}
						id={`${id}-${message.seq}`}
						className={marks || undefined}
					>
						{message.seq === newFrom && (
							<span className="board-new-marker">New</span>
						)}
						<Avatar actor={message.by} size="large" />
						<div className="board-message-body">
							<p className="board-message-by">
								<strong>{message.by.name}</strong>
								{message.by.kind === "agent" && (
									<span className="board-tag">agent</span>
								)}
								{message.by.kind === "system" && (
									<span className="board-tag">loop</span>
								)}
								<time dateTime={message.at} title={dateTime(message.at)}>
									{ago(message.at, now)}
								</time>
							</p>
							{message.replyTo && (
								<p className="board-reply-marker">
									<Icon name="reply" />
									<span>
										Replying to {answered?.by.name ?? "a message"}
										{answered && (
											<span className="board-reply-quote">
												{quoted(answered.text)}
											</span>
										)}
									</span>
								</p>
							)}
							<p className="board-activity-text">{message.text}</p>
							{message.mentions.length > 0 && (
								<p className="field-hint">
									Notified {message.mentions.map((m) => m.name).join(", ")}
								</p>
							)}
							{thread.status === "open" && (
								<button
									type="button"
									className="link-button board-message-reply"
									aria-label={`Reply to ${message.by.name}, message ${message.seq}`}
									onClick={() => onReply(message.seq)}
								>
									Reply
								</button>
							)}
						</div>
					</li>
				);
			})}
		</ol>
	);
}

/** Agents stop after enough turns in a row: a person lets them go on. */
function ThreadPaused({ id, busy, run }: PieceProps) {
	return (
		<div className="board-question board-thread-paused" role="status">
			<p>
				Agents are waiting for a person: {BOARD_THREAD_LIMITS.agentTurns} agent
				messages in a row.
			</p>
			<div className="form-actions">
				<button
					type="button"
					className="button primary"
					disabled={busy}
					onClick={() =>
						void run(
							() => changeBoardThread(id, "continue"),
							"Could not let the agents continue.",
						)
					}
				>
					Continue
				</button>
			</div>
		</div>
	);
}

type PieceProps = { id: string; busy: boolean; run: RunChange };

/**
 * Writing to an open thread: the message, the one it answers, whom to
 * notify, and resolving it. A resolved thread offers reopening instead.
 */
function ThreadComposer({
	id,
	thread,
	assignees,
	busy,
	run,
	replyTo,
	onReplyTo,
	onSent,
}: PieceProps & {
	thread: BoardThread;
	assignees: BoardAssignee[];
	replyTo: number | null;
	onReplyTo(seq: number | null): void;
	onSent?(): void;
}) {
	const [text, setText] = useState("");
	const [mention, setMention] = useState<BoardAssigneeRef[]>([]);
	const [sent, setSent] = useState(0);
	const input = useRef<HTMLTextAreaElement>(null);
	// Choosing a message to answer puts the cursor where the answer goes.
	useEffect(() => {
		if (replyTo) input.current?.focus();
	}, [replyTo]);
	const now = Date.now();
	if (thread.status !== "open")
		return (
			<div className="board-thread-resolved">
				<p>
					<Icon name="check" />
					<span>
						{thread.resolved ? (
							<>
								Resolved by {thread.resolved.by.name}{" "}
								{ago(thread.resolved.at, now)}
								{thread.resolved.note ? `: ${thread.resolved.note}` : "."}
							</>
						) : (
							"This thread is resolved."
						)}
					</span>
				</p>
				<button
					type="button"
					className="button"
					disabled={busy}
					onClick={() =>
						void run(
							() => changeBoardThread(id, "reopen"),
							"Could not reopen the thread.",
						)
					}
				>
					Reopen
				</button>
			</div>
		);
	const answered = replyTo
		? thread.messages.find((message) => message.seq === replyTo)
		: undefined;
	return (
		<form
			className="board-note board-compose"
			onSubmit={async (event) => {
				event.preventDefault();
				if (
					await run(
						() =>
							postBoardThreadMessage(id, {
								text,
								...(mention.length ? { mention } : {}),
								...(replyTo ? { replyTo } : {}),
							}),
						"Could not send the message.",
					)
				) {
					setText("");
					setMention([]);
					setSent((count) => count + 1);
					onReplyTo(null);
					onSent?.();
				}
			}}
		>
			<div className="form-field">
				<label htmlFor={`${id}-message`} className="visually-hidden">
					Message
				</label>
				{replyTo && (
					<p className="board-reply-marker">
						<Icon name="reply" />
						<span>Replying to {answered?.by.name ?? "a message"}</span>
						<button
							type="button"
							className="link-button"
							onClick={() => onReplyTo(null)}
						>
							Cancel reply
						</button>
					</p>
				)}
				<textarea
					ref={input}
					id={`${id}-message`}
					rows={3}
					required
					placeholder="Write a message…"
					maxLength={BOARD_THREAD_LIMITS.messageLength}
					value={text}
					onChange={(event) => setText(event.target.value)}
					onKeyDown={(event) => {
						// Enter alone is a new line: a message is sent on purpose.
						if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
							event.preventDefault();
							event.currentTarget.form?.requestSubmit();
						}
					}}
				/>
			</div>
			<div className="board-compose-foot">
				{/* A sent message starts the next one over, its picker closed. */}
				<NotifyPicker
					key={sent}
					id={`${id}-notify`}
					assignees={assignees}
					value={mention}
					onChange={setMention}
					disabled={busy}
				/>
				<div className="form-actions">
					<button
						type="button"
						className="button"
						disabled={busy}
						onClick={() =>
							void run(
								() => changeBoardThread(id, "resolve"),
								"Could not resolve the thread.",
							)
						}
					>
						Resolve
					</button>
					<button type="submit" className="button primary" disabled={busy}>
						Send
					</button>
				</div>
			</div>
		</form>
	);
}

/**
 * One thread, opened beside the list: its messages oldest first, a composer
 * that says whom to notify, and resolving, reopening, and letting agents
 * continue. It marks the thread read as it is shown.
 */
export function BoardThreadPanel({
	workspace,
	id,
	revision,
	assignees,
	refreshMs,
	onChanged,
	onClose,
}: {
	workspace: string;
	id: string;
	/** The thread's revision as the list last showed it, or null. */
	revision: number | null;
	assignees: BoardAssignee[];
	refreshMs: number;
	onChanged(): void;
	onClose(): void;
}) {
	const { thread, error, busy, run, newFrom } = useBoardThread(
		id,
		revision,
		refreshMs,
		onChanged,
	);
	const [replyTo, setReplyTo] = useState<number | null>(null);
	const heading = useRef<HTMLHeadingElement>(null);
	const shown = Boolean(thread);
	useEffect(() => {
		if (shown) heading.current?.focus();
	}, [shown]);
	const now = Date.now();

	return (
		<aside
			className="card board-panel board-thread-panel"
			aria-label={`Thread ${id}`}
			onKeyDown={(event) => {
				if (event.key === "Escape") onClose();
			}}
		>
			<div className="board-panel-top">
				<div className="board-panel-id">
					<span className="board-card-id">{id}</span>
					{thread && (
						<span className="board-pill">
							{thread.status === "open" ? "Open" : "Resolved"}
						</span>
					)}
				</div>
				<button
					type="button"
					className="icon-button"
					aria-label="Close thread"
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
			{!thread ? (
				!error && <LoadingBanner compact>Loading the thread…</LoadingBanner>
			) : (
				<>
					<h2 ref={heading} tabIndex={-1} className="board-panel-title">
						{thread.subject}
					</h2>
					<dl className="board-meta">
						<dt>About</dt>
						<dd>
							{thread.cardId ? (
								<a
									href={boardCardHash(workspace, thread.cardId, "threads", id)}
								>
									{thread.cardId}
								</a>
							) : (
								"The board"
							)}
						</dd>
						<dt>In it</dt>
						<dd className="board-thread-people">
							{thread.participants.map((p) => (
								<Who key={assigneeValue(p)} actor={p} />
							))}
						</dd>
						{thread.resolved && (
							<>
								<dt>Resolved</dt>
								<dd>
									{thread.resolved.by.name} {ago(thread.resolved.at, now)}
									{thread.resolved.note ? `: ${thread.resolved.note}` : ""}
								</dd>
							</>
						)}
					</dl>
					{thread.paused && <ThreadPaused id={id} busy={busy} run={run} />}
					<ThreadMessages
						id={id}
						thread={thread}
						newFrom={newFrom}
						arrivedAfter={Number.POSITIVE_INFINITY}
						onReply={setReplyTo}
					/>
					<ThreadComposer
						id={id}
						thread={thread}
						assignees={assignees}
						busy={busy}
						run={run}
						replyTo={replyTo}
						onReplyTo={setReplyTo}
					/>
				</>
			)}
		</aside>
	);
}

/**
 * One of a card's threads, opened over the card and as large as it: the
 * subject at the top with the way back to the card, the conversation under
 * it, and the composer kept at the bottom. It marks the thread read as it is
 * shown.
 */
export function CardThread({
	workspace,
	card,
	cardTitle,
	id,
	revision,
	assignees,
	refreshMs,
	onChanged,
	onClose,
}: {
	workspace: string;
	/** The card it was opened in, and goes back to. */
	card: string;
	cardTitle: string;
	id: string;
	/** The thread's revision as the card's list last showed it, or null. */
	revision: number | null;
	assignees: BoardAssignee[];
	refreshMs: number;
	onChanged(): void;
	/** Closes the card with it. */
	onClose(): void;
}) {
	const { thread, error, busy, run, newFrom } = useBoardThread(
		id,
		revision,
		refreshMs,
		onChanged,
	);
	const [replyTo, setReplyTo] = useState<number | null>(null);
	const heading = useRef<HTMLHeadingElement>(null);
	const scroller = useRef<HTMLDivElement>(null);
	/** Whether the reader is at the latest message, so a new one is followed. */
	const following = useRef(true);
	/** The latest seq when the thread opened: later ones are shown arriving. */
	const [openedAt, setOpenedAt] = useState<number | null>(null);
	const last = thread?.lastMessage?.seq ?? 0;
	if (thread && openedAt === null) setOpenedAt(last);
	const shown = Boolean(thread);
	useEffect(() => {
		if (shown) heading.current?.focus({ preventScroll: true });
	}, [shown]);

	// A thread that is another card's, or the board's, opens where it belongs.
	const belongs = thread ? thread.cardId : card;
	useEffect(() => {
		if (belongs === card) return;
		window.location.replace(
			belongs
				? boardCardHash(workspace, belongs, "threads", id)
				: boardTabHash(workspace, "threads", id),
		);
	}, [belongs, card, workspace, id]);

	// It opens at what is new, or at the latest; a message that arrives is
	// followed only while the reader is already at the end.
	const seen = useRef(0);
	useEffect(() => {
		const view = scroller.current;
		if (!view || last === 0) return;
		if (seen.current === 0) {
			const marker = view.querySelector<HTMLElement>(".new-from");
			// Measured against the scroller itself: the marker's offset parent is
			// the whole view, which has the thread's head above the messages.
			if (marker)
				view.scrollTop = Math.max(
					0,
					view.scrollTop +
						marker.getBoundingClientRect().top -
						view.getBoundingClientRect().top -
						24,
				);
			else view.scrollTop = view.scrollHeight;
		} else if (last > seen.current && following.current) {
			if (view.scrollTo)
				view.scrollTo({ top: view.scrollHeight, behavior: "smooth" });
			else view.scrollTop = view.scrollHeight;
		}
		seen.current = last;
	}, [last]);

	const now = Date.now();
	const back = boardCardHash(workspace, card, "threads");
	return (
		<section className="board-thread-view" aria-label={`Thread ${id}`}>
			<header className="board-card-bar">
				<a
					className="board-card-back"
					href={back}
					aria-label={`Back to card ${card}`}
				>
					<Icon name="back" />
					<span className="board-card-id">{card}</span>
					<span className="board-card-back-title">{cardTitle}</span>
				</a>
				<span className="board-card-bar-end">
					<span className="board-card-id">{id}</span>
					<kbd className="board-key">Esc</kbd>
					<button
						type="button"
						className="icon-button"
						aria-label="Close card"
						onClick={onClose}
					>
						<Icon name="close" />
					</button>
				</span>
			</header>
			{error && (
				<div className="banner-error" role="alert">
					{error}
				</div>
			)}
			{!thread ? (
				!error && <LoadingBanner compact>Loading the thread…</LoadingBanner>
			) : (
				<>
					<div className="board-thread-head">
						<div className="board-hero-pills">
							<span
								className={`board-state ${thread.status === "open" ? "open" : "resolved"}`}
							>
								{thread.status === "open" ? "Open" : "Resolved"}
							</span>
							{thread.paused && (
								<span className="board-state attention">
									Waiting for a person
								</span>
							)}
						</div>
						<h2 ref={heading} tabIndex={-1} className="board-thread-title">
							{thread.subject}
						</h2>
						<p className="board-thread-meta">
							<AvatarStack actors={thread.participants} max={5} />
							<span>
								{plural(thread.participants.length, "participant")} ·{" "}
								{plural(thread.messages.length, "message")} · started by{" "}
								{thread.createdBy.name}{" "}
								<time
									dateTime={thread.createdAt}
									title={dateTime(thread.createdAt)}
								>
									{ago(thread.createdAt, now)}
								</time>
							</span>
						</p>
					</div>
					<div
						ref={scroller}
						className="board-thread-scroll"
						onScroll={(event) => {
							const view = event.currentTarget;
							following.current =
								view.scrollHeight - view.scrollTop - view.clientHeight < 120;
						}}
					>
						<div className="board-thread-column">
							<ThreadMessages
								id={id}
								thread={thread}
								newFrom={newFrom}
								arrivedAfter={openedAt ?? last}
								onReply={setReplyTo}
							/>
						</div>
					</div>
					<footer className="board-thread-foot-bar">
						<div className="board-thread-column">
							{thread.paused && <ThreadPaused id={id} busy={busy} run={run} />}
							<ThreadComposer
								id={id}
								thread={thread}
								assignees={assignees}
								busy={busy}
								run={run}
								replyTo={replyTo}
								onReplyTo={setReplyTo}
								onSent={() => {
									following.current = true;
								}}
							/>
						</div>
					</footer>
				</>
			)}
		</section>
	);
}
