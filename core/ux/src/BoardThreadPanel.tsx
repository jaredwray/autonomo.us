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
import { assigneeValue, Who } from "./BoardWho.js";
import { boardHash } from "./board-route.js";
import { ago, dateTime } from "./dashboard-format.js";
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
			</fieldset>
		</details>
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
	const [thread, setThread] = useState<BoardThread | null>(null);
	const [error, setError] = useState("");
	const [busy, setBusy] = useState(false);
	const [text, setText] = useState("");
	const [mention, setMention] = useState<BoardAssigneeRef[]>([]);
	const [replyTo, setReplyTo] = useState<number | null>(null);
	const heading = useRef<HTMLHeadingElement>(null);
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
	const shown = Boolean(thread);
	useEffect(() => {
		if (shown) heading.current?.focus();
	}, [shown]);

	const run = async (change: () => Promise<unknown>, fallback: string) => {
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
	const now = Date.now();
	const bySeq = new Map(thread?.messages.map((m) => [m.seq, m]) ?? []);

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
								<a href={boardHash(workspace, thread.cardId)}>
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
					{thread.paused && (
						<div className="board-question" role="status">
							<p>
								Agents are waiting for a person:{" "}
								{BOARD_THREAD_LIMITS.agentTurns} agent messages in a row.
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
					)}
					<ol className="board-activity board-messages" aria-label="Messages">
						{thread.messages.map((message) => {
							const answered = message.replyTo
								? bySeq.get(message.replyTo)
								: undefined;
							return (
								<li key={message.seq} id={`${id}-${message.seq}`}>
									<div>
										<p>
											<Who actor={message.by} />
										</p>
										{message.replyTo && (
											<p className="board-reply-marker">
												Replying to {answered?.by.name ?? "a message"}
											</p>
										)}
										<p className="board-activity-text">{message.text}</p>
										{message.mentions.length > 0 && (
											<p className="field-hint">
												Notified{" "}
												{message.mentions.map((m) => m.name).join(", ")}
											</p>
										)}
										{thread.status === "open" && (
											<button
												type="button"
												className="link-button"
												aria-label={`Reply to ${message.by.name}, message ${message.seq}`}
												onClick={() => setReplyTo(message.seq)}
											>
												Reply
											</button>
										)}
									</div>
									<time dateTime={message.at} title={dateTime(message.at)}>
										{ago(message.at, now)}
									</time>
								</li>
							);
						})}
					</ol>
					{thread.status === "open" ? (
						<form
							className="board-note"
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
									setReplyTo(null);
								}
							}}
						>
							<div className="form-field">
								<label htmlFor="board-thread-message">Message</label>
								{replyTo && (
									<p className="board-reply-marker">
										Replying to {bySeq.get(replyTo)?.by.name ?? "a message"}{" "}
										<button
											type="button"
											className="link-button"
											onClick={() => setReplyTo(null)}
										>
											Cancel reply
										</button>
									</p>
								)}
								<textarea
									id="board-thread-message"
									rows={3}
									required
									maxLength={BOARD_THREAD_LIMITS.messageLength}
									value={text}
									onChange={(event) => setText(event.target.value)}
								/>
							</div>
							<NotifyPicker
								id="board-thread-notify"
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
								<button
									type="submit"
									className="button primary"
									disabled={busy}
								>
									Send
								</button>
							</div>
						</form>
					) : (
						<div className="form-actions">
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
					)}
				</>
			)}
		</aside>
	);
}
