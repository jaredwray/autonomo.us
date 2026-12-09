import {
	BOARD_THREAD_LIMITS,
	type BoardAssignee,
	type BoardAssigneeRef,
	type BoardThread,
	type BoardThreadSummary,
} from "@autonomo.us/common";
import { useCallback, useEffect, useRef, useState } from "react";
import { fetchBoardThreads, openBoardThread } from "./api.js";
import { NotifyPicker } from "./BoardThreadPanel.js";
import { Who } from "./BoardWho.js";
import { boardHash, boardTabHash } from "./board-route.js";
import { Dropdown } from "./Dropdown.js";
import { ago } from "./dashboard-format.js";
import { Icon } from "./Icons.js";
import { LoadingBanner } from "./LoadingBanner.js";

const errorText = (cause: unknown, fallback: string) =>
	cause instanceof Error ? cause.message : fallback;

/** Starting a thread: a subject, the first message, whom to tell. */
export function NewThreadForm({
	assignees,
	card,
	onClose,
	onOpened,
}: {
	assignees: BoardAssignee[];
	/** The card it is about, or null for the board. */
	card: string | null;
	onClose(): void;
	onOpened(thread: BoardThread): void;
}) {
	const [subject, setSubject] = useState("");
	const [text, setText] = useState("");
	const [mention, setMention] = useState<BoardAssigneeRef[]>([]);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState("");
	const input = useRef<HTMLInputElement>(null);
	useEffect(() => {
		input.current?.focus();
	}, []);
	const prefix = card ? `board-thread-new-${card}` : "board-thread-new";
	return (
		<form
			className="board-form board-thread-new"
			aria-label={card ? `New thread on ${card}` : "New thread"}
			onSubmit={async (event) => {
				event.preventDefault();
				if (busy) return;
				setBusy(true);
				setError("");
				try {
					onOpened(
						await openBoardThread({
							subject,
							text,
							...(card ? { card } : {}),
							...(mention.length ? { mention } : {}),
						}),
					);
				} catch (cause) {
					setError(errorText(cause, "Could not start the thread."));
					setBusy(false);
				}
			}}
		>
			<div className="form-field">
				<label htmlFor={`${prefix}-subject`}>Subject</label>
				<input
					ref={input}
					id={`${prefix}-subject`}
					required
					maxLength={BOARD_THREAD_LIMITS.subjectLength}
					value={subject}
					onChange={(event) => setSubject(event.target.value)}
				/>
			</div>
			<div className="form-field">
				<label htmlFor={`${prefix}-text`}>Message</label>
				<textarea
					id={`${prefix}-text`}
					rows={3}
					required
					maxLength={BOARD_THREAD_LIMITS.messageLength}
					value={text}
					onChange={(event) => setText(event.target.value)}
				/>
			</div>
			<NotifyPicker
				id={`${prefix}-notify`}
				assignees={assignees}
				value={mention}
				onChange={setMention}
				disabled={busy}
			/>
			{error && (
				<div className="banner-error" role="alert">
					{error}
				</div>
			)}
			<div className="form-actions">
				<button
					type="button"
					className="button"
					onClick={onClose}
					disabled={busy}
				>
					Cancel
				</button>
				<button type="submit" className="button primary" disabled={busy}>
					Start thread
				</button>
			</div>
		</form>
	);
}

/** A thread in a list: subject, card, who is in it, the latest message, unread. */
export function ThreadRow({
	workspace,
	thread,
	open,
	now,
}: {
	workspace: string;
	thread: BoardThreadSummary;
	open: boolean;
	now: number;
}) {
	return (
		<article className={`board-thread-row${open ? " open" : ""}`}>
			<div className="board-card-top">
				<span className="board-card-id">{thread.id}</span>
				{thread.cardId && (
					<a
						className="board-pill"
						href={boardHash(workspace, thread.cardId)}
						aria-label={`Card ${thread.cardId}`}
					>
						{thread.cardId}
					</a>
				)}
				{thread.status === "resolved" && (
					<span className="board-pill">Resolved</span>
				)}
				{thread.paused && (
					<span className="board-pill attention">Waiting for a person</span>
				)}
				{thread.unread > 0 && (
					<span
						className={`board-count${thread.mentioned ? " attention" : ""}`}
					>
						{thread.unread}
						<span className="visually-hidden"> unread</span>
					</span>
				)}
			</div>
			<h3>
				<a
					href={boardTabHash(workspace, "threads", thread.id)}
					aria-current={open ? "true" : undefined}
				>
					{thread.subject}
				</a>
			</h3>
			{thread.lastMessage && (
				<p className="board-card-preview">
					<strong>{thread.lastMessage.by.name}:</strong>{" "}
					{thread.lastMessage.preview}
				</p>
			)}
			<div className="board-thread-foot">
				<span className="board-thread-people">
					{thread.participants.slice(0, 3).map((p) => (
						<Who key={`${p.kind}:${p.id}`} actor={p} />
					))}
					{thread.participants.length > 3 &&
						` +${thread.participants.length - 3}`}
				</span>
				<span className="board-card-status">
					{ago(thread.lastMessage?.at ?? thread.updatedAt, now)}
				</span>
			</div>
		</article>
	);
}

type Filter = "open" | "resolved" | "mine";

/** The Threads tab: open threads first, a filter, and starting one. */
export function BoardThreads({
	workspace,
	openId,
	assignees,
	refreshMs,
	onAssignees,
	onChanged,
	panel,
}: {
	workspace: string;
	openId: string | null;
	assignees: BoardAssignee[];
	refreshMs: number;
	onAssignees(): void;
	/** Something here changed what the board counts as unread. */
	onChanged(): void;
	panel(
		thread: BoardThreadSummary | null,
		refresh: () => void,
	): React.ReactNode;
}) {
	const [threads, setThreads] = useState<BoardThreadSummary[] | null>(null);
	const [filter, setFilter] = useState<Filter>("open");
	const [creating, setCreating] = useState(false);
	const [error, setError] = useState("");
	const reads = useRef(0);
	const load = useCallback(async () => {
		const read = ++reads.current;
		try {
			const next = await fetchBoardThreads(
				filter === "mine" ? { status: "all", mine: true } : { status: filter },
			);
			if (read !== reads.current) return;
			setThreads(next.threads);
			setError("");
		} catch (cause) {
			if (read === reads.current)
				setError(errorText(cause, "Could not load the threads."));
		}
	}, [filter]);
	useEffect(() => {
		void load();
		const timer = window.setInterval(() => {
			if (!document.hidden) void load();
		}, refreshMs);
		return () => {
			reads.current++;
			window.clearInterval(timer);
		};
	}, [load, refreshMs]);
	const refresh = useCallback(() => {
		void load();
		onChanged();
	}, [load, onChanged]);
	const now = Date.now();
	const list = (threads ?? []).toSorted(
		(a, b) =>
			Number(a.status === "resolved") - Number(b.status === "resolved") ||
			(b.lastMessage?.at ?? b.updatedAt).localeCompare(
				a.lastMessage?.at ?? a.updatedAt,
			),
	);
	const openThread = openId
		? (list.find((thread) => thread.id === openId) ?? null)
		: null;
	return (
		<>
			<div className="board-toolbar">
				<Dropdown
					aria-label="Show threads"
					value={filter}
					onValueChange={(value) => setFilter(value as Filter)}
				>
					<option value="open">Open</option>
					<option value="resolved">Resolved</option>
					<option value="mine">Mine</option>
				</Dropdown>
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
					New thread
				</button>
			</div>
			{error && (
				<div className="banner-error" role="alert">
					{error}
				</div>
			)}
			{creating && (
				<section className="card board-new" aria-label="Start a thread">
					<NewThreadForm
						assignees={assignees}
						card={null}
						onClose={() => setCreating(false)}
						onOpened={(thread) => {
							setCreating(false);
							refresh();
							window.location.hash = boardTabHash(
								workspace,
								"threads",
								thread.id,
							);
						}}
					/>
				</section>
			)}
			{threads === null ? (
				!error && <LoadingBanner compact>Loading threads…</LoadingBanner>
			) : (
				<div className={`board-layout${openId ? " with-panel" : ""}`}>
					<div className="board-scroll">
						{list.length === 0 ? (
							<p className="card-note">
								{filter === "open"
									? "No open threads. Start one to talk with people and agents about the work."
									: "No threads here."}
							</p>
						) : (
							<ul className="board-cards board-thread-list">
								{list.map((thread) => (
									<li key={thread.id}>
										<ThreadRow
											workspace={workspace}
											thread={thread}
											open={openId === thread.id}
											now={now}
										/>
									</li>
								))}
							</ul>
						)}
					</div>
					{openId && panel(openThread, refresh)}
				</div>
			)}
		</>
	);
}
