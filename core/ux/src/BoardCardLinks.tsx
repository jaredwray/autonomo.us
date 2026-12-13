import {
	BOARD_DECISION_KEY,
	BOARD_LIMITS,
	type BoardAssignee,
	type BoardCard,
	type BoardCardDecision,
	type BoardCardLoop,
	type BoardCardSummary,
	type BoardThread,
	type BoardThreadSummary,
	boardCardNumber,
} from "@autonomo.us/common";
import {
	type ReactNode,
	useCallback,
	useEffect,
	useRef,
	useState,
} from "react";
import { askBoardCardDecision } from "./api.js";
import { NewThreadForm } from "./BoardThreadForm.js";
import { AvatarStack, Who } from "./BoardWho.js";
import { cardStatus } from "./board-columns.js";
import { boardCardHash, boardHash } from "./board-route.js";
import { ago, dateTime, plural } from "./dashboard-format.js";
import { Icon } from "./Icons.js";
import { loopLink } from "./loops-state.js";
import { PositionPicker } from "./OrganizationControls.js";

const errorText = (cause: unknown, fallback: string) =>
	cause instanceof Error ? cause.message : fallback;

/**
 * Reads a list about a card when it opens, every `refreshMs` after, and when
 * `revision` changes. Only the latest read started is kept: an older answer
 * that arrives last must not put back what a newer one replaced. A null
 * `revision` waits: the card itself has not been read yet.
 */
export function useCardList<T>(
	read: (signal?: AbortSignal) => Promise<T>,
	refreshMs: number,
	revision: number | null,
) {
	const [list, setList] = useState<T | null>(null);
	const reads = useRef(0);
	const load = useCallback(
		(signal?: AbortSignal) => {
			const started = ++reads.current;
			return read(signal)
				.then((result) => {
					if (started === reads.current) setList(result);
				})
				.catch(() => {});
		},
		[read],
	);
	// The card's revision goes up when a decision is asked or made on it.
	useEffect(() => {
		if (revision === null) return;
		const controller = new AbortController();
		void load(controller.signal);
		const timer = window.setInterval(() => {
			if (!document.hidden) void load();
		}, refreshMs);
		return () => {
			controller.abort();
			window.clearInterval(timer);
		};
	}, [load, refreshMs, revision]);
	return [list, load] as const;
}

/** A tab's heading: what it holds, in a line, and what can be started from it. */
export function PaneHead({
	id,
	title,
	children,
	action,
}: {
	id: string;
	title: string;
	children: ReactNode;
	action?: ReactNode;
}) {
	return (
		<div className="board-pane-head">
			<div>
				<h3 id={id}>{title}</h3>
				<p className="board-pane-sub">{children}</p>
			</div>
			{action}
		</div>
	);
}

/** A tab with nothing in it yet: what would be here, and how it gets here. */
export function PaneEmpty({
	icon,
	children,
}: {
	icon: "thread" | "decision" | "loop" | "code";
	children: ReactNode;
}) {
	return (
		<div className="board-pane-empty">
			<span className="board-pane-empty-mark">
				<Icon name={icon} />
			</span>
			<p className="card-note">{children}</p>
		</div>
	);
}

/** Open threads first, each group by its latest message. */
const byLatest = (a: BoardThreadSummary, b: BoardThreadSummary) =>
	(b.lastMessage?.at ?? b.updatedAt).localeCompare(
		a.lastMessage?.at ?? a.updatedAt,
	);

/** One of a card's threads in its list. The whole row opens it. */
function ThreadItem({
	workspace,
	card,
	thread,
	now,
}: {
	workspace: string;
	card: string;
	thread: BoardThreadSummary;
	now: number;
}) {
	const resolved = thread.status === "resolved";
	return (
		<li>
			<article
				className={`board-thread-card${resolved ? " resolved" : ""}${thread.unread > 0 ? " unread" : ""}`}
			>
				<span className="board-thread-mark">
					<Icon name={resolved ? "check" : "thread"} />
				</span>
				<div className="board-thread-main">
					<h4>
						<a
							id={`board-card-thread-${thread.id}`}
							href={boardCardHash(workspace, card, "threads", thread.id)}
						>
							{thread.subject}
						</a>
					</h4>
					{thread.lastMessage && (
						<p className="board-card-preview">
							<strong>{thread.lastMessage.by.name}:</strong>{" "}
							{thread.lastMessage.preview}
						</p>
					)}
					<p className="board-thread-facts">
						<span className="board-card-id">{thread.id}</span>
						<span>{plural(thread.messageCount, "message")}</span>
						<time
							dateTime={thread.lastMessage?.at ?? thread.updatedAt}
							title={dateTime(thread.lastMessage?.at ?? thread.updatedAt)}
						>
							{ago(thread.lastMessage?.at ?? thread.updatedAt, now)}
						</time>
					</p>
				</div>
				<div className="board-thread-side">
					{thread.unread > 0 && (
						<span
							className={`board-count${thread.mentioned ? " attention" : " unread"}`}
						>
							{thread.unread}
							<span className="visually-hidden"> unread</span>
						</span>
					)}
					{thread.paused && (
						<span className="board-state attention">Waiting for a person</span>
					)}
					<span className={`board-state ${resolved ? "resolved" : "open"}`}>
						{resolved ? "Resolved" : "Open"}
					</span>
					<AvatarStack actors={thread.participants} />
				</div>
				<span className="board-row-arrow">
					<Icon name="forward" />
				</span>
			</article>
		</li>
	);
}

/**
 * A card's threads, in full: the open ones, then the resolved ones, and
 * starting one about it. A thread opens over the card, and comes back here.
 */
export function CardThreads({
	workspace,
	card,
	threads,
	assignees,
	onAssignees,
	onOpened,
}: {
	workspace: string;
	card: string;
	/** Every thread about the card, or null until they are read. */
	threads: BoardThreadSummary[] | null;
	assignees: BoardAssignee[];
	onAssignees(): void;
	/** A thread was started here. */
	onOpened(thread: BoardThread): void;
}) {
	const [starting, setStarting] = useState(false);
	const now = Date.now();
	const open = (threads ?? [])
		.filter((thread) => thread.status === "open")
		.sort(byLatest);
	const resolved = (threads ?? [])
		.filter((thread) => thread.status === "resolved")
		.sort(byLatest);
	const list = (label: string, items: BoardThreadSummary[]) =>
		items.length > 0 && (
			<>
				<h4 className="board-group">
					{label} <span className="board-count">{items.length}</span>
				</h4>
				<ul className="board-thread-cards" aria-label={`${label} threads`}>
					{items.map((thread) => (
						<ThreadItem
							key={thread.id}
							workspace={workspace}
							card={card}
							thread={thread}
							now={now}
						/>
					))}
				</ul>
			</>
		);
	return (
		<section aria-labelledby="board-threads-heading" className="board-pane">
			<PaneHead
				id="board-threads-heading"
				title="Threads"
				action={
					!starting && (
						<button
							type="button"
							className="button primary"
							onClick={() => {
								onAssignees();
								setStarting(true);
							}}
						>
							<Icon name="plus" />
							Start a thread
						</button>
					)
				}
			>
				Conversations between people and agents about this card.
			</PaneHead>
			{starting && (
				<div className="board-pane-form">
					<NewThreadForm
						assignees={assignees}
						card={card}
						onClose={() => setStarting(false)}
						onOpened={(thread) => {
							setStarting(false);
							onOpened(thread);
						}}
					/>
				</div>
			)}
			{list("Open", open)}
			{list("Resolved", resolved)}
			{threads && threads.length === 0 && !starting && (
				<PaneEmpty icon="thread">
					No threads about this card yet. Start one to ask a question, or to
					bring a person or an agent into the work.
				</PaneEmpty>
			)}
		</section>
	);
}

/** Where a loop run stands, in a few words. */
export function loopRunStatus(run: BoardCardSummary): string {
	const loop = run.loop;
	if (!loop) return "";
	if (loop.status === "completed") return "Passed";
	if (loop.status === "failed") return "Failed verification";
	if (loop.status === "changes_requested") return "Changes requested";
	return loop.step
		? `Step ${loop.step.index} of ${loop.step.of}: ${loop.step.name}`
		: "In progress";
}

/** A run's steps as a track: those behind it, the one it is at, those ahead. */
export function StepTrack({ loop }: { loop: BoardCardLoop }) {
	const step = loop.step;
	if (!step)
		return (
			<span className={`board-steps ended ${loop.status}`} aria-hidden="true">
				<span className="done" />
			</span>
		);
	return (
		<span className={`board-steps ${loop.status}`} aria-hidden="true">
			{Array.from({ length: step.of }, (_, at) => at + 1).map((at) => (
				<span
					key={at}
					className={
						at < step.index ? "done" : at === step.index ? "current" : undefined
					}
				/>
			))}
		</span>
	);
}

/** How a run's status reads on a pill. */
const runTone = (loop: BoardCardLoop | undefined) =>
	loop?.status === "completed"
		? "good"
		: loop?.status === "failed" || loop?.status === "changes_requested"
			? "attention"
			: "open";

/**
 * The loops a card is in: the run it follows, when it is a run's card, and
 * the runs about it, which are those whose work id is the card's id.
 */
export function CardLoops({
	workspace,
	card,
	runs,
	loopsOn,
}: {
	workspace: string;
	card: BoardCard;
	/** The cards of the runs about this card, or null until they are read. */
	runs: BoardCardSummary[] | null;
	/** Whether the workspace has loops on. */
	loopsOn: boolean;
}) {
	const id = card.id;
	const loop = card.loop;
	const now = Date.now();
	// A run about another card says so, and leads to it.
	const about =
		loop && boardCardNumber(loop.workId) !== null
			? `B-${boardCardNumber(loop.workId)}`
			: null;
	return (
		<section aria-labelledby="board-loops-heading" className="board-pane">
			<PaneHead id="board-loops-heading" title="Loops">
				A loop watches a metric and, when it calls for work, starts a run: a
				decision, the work, and its verification.
			</PaneHead>
			{loop && (
				<div className="board-run-card following">
					<div className="board-link-head">
						<p className="board-link-title">
							<a href={loopLink(workspace, loop.loopId)}>{loop.loopName}</a>
						</p>
						<span className={`board-state ${runTone(loop)}`}>
							{loop.status === "active"
								? "In progress"
								: loopRunStatus({ ...card, loop })}
						</span>
					</div>
					<StepTrack loop={loop} />
					{loop.step && loop.status === "active" && (
						<p className="board-run-step">
							Step {loop.step.index} of {loop.step.of}: {loop.step.name}
						</p>
					)}
					<p className="card-note">
						This card follows a run of {loop.loopName}. Its step is on the
						Overview tab.
						{about && about !== id && (
							<>
								{" "}
								The run is about card{" "}
								<a href={boardHash(workspace, about)}>{about}</a>.
							</>
						)}
					</p>
				</div>
			)}
			{runs && runs.length > 0 && (
				<>
					<h4 className="board-group">
						Runs about this card{" "}
						<span className="board-count">{runs.length}</span>
					</h4>
					<ul className="board-card-links" aria-label={`Loop runs about ${id}`}>
						{runs.map((run) => (
							<li key={run.id} className="board-run-card">
								<div className="board-link-head">
									<p className="board-link-title">
										<a href={boardHash(workspace, run.id)}>{run.title}</a>
									</p>
									<span className={`board-state ${runTone(run.loop)}`}>
										{loopRunStatus(run)}
									</span>
								</div>
								{run.loop && <StepTrack loop={run.loop} />}
								<p className="board-thread-facts">
									<span className="board-card-id">{run.id}</span>
									{run.assignee && <Who actor={run.assignee} />}
									<span>{cardStatus(run, now)}</span>
								</p>
								<span className="board-row-arrow">
									<Icon name="forward" />
								</span>
							</li>
						))}
					</ul>
				</>
			)}
			{runs && runs.length === 0 && !loop && (
				<PaneEmpty icon="loop">
					No loop run is about this card.{" "}
					{loopsOn
						? `A loop starts one when it is sent an observation with work id ${id}.`
						: "Loops are off for this workspace."}
				</PaneEmpty>
			)}
		</section>
	);
}

const DECIDED = {
	approved: "Approved",
	changes_requested: "Changes requested",
} as const;

/** The site a run link leads to, said beside the link. */
function runSite(run: string): string {
	try {
		return new URL(run).hostname;
	} catch {
		return "";
	}
}

/**
 * How a decision got back to the card's agent, as three steps: who decided,
 * whether the agent's webhook was told, and whether the agent took the card
 * up again. The last step is what the agent itself did on the card, and
 * links to the run it named: a notice that was delivered does not show that
 * the agent acted on it.
 */
function HandoffReceipt({
	decision,
	now,
}: {
	decision: BoardCardDecision;
	now: number;
}) {
	const { outcome, handoff } = decision;
	if (!outcome || !handoff) return null;
	const agent = handoff.to.name;
	const { notice, resumed } = handoff;
	const told = {
		delivered: `${agent} notified`,
		queued: `Notifying ${agent}`,
		failed: `${agent} not notified`,
		none: "No webhook notice",
	}[notice.status];
	// What the middle step does and does not say, while the last one is open.
	const hint = resumed
		? null
		: {
				delivered: `${agent}'s webhook accepted the notice. That does not show ${agent} took up the work: it has done nothing on the card since.`,
				queued: `The notice to ${agent}'s webhook has not gone out yet.`,
				failed: `The notice did not reach ${agent}'s webhook. ${agent} finds the card when it next reads its assignments. A workspace admin can check the webhook on the agent's page.`,
				none: `${agent}'s webhook has no notice of this decision on record. ${agent} finds the card when it next reads its assignments.`,
			}[notice.status];
	return (
		<div className="board-handoff">
			<ol aria-label={`Handoff of the decision to ${agent}`}>
				<li className="done">
					{outcome.by.name}{" "}
					{outcome.status === "approved" ? "approved" : "asked for changes"}
				</li>
				<li
					className={
						notice.status === "delivered"
							? "done"
							: notice.status === "queued"
								? "pending"
								: "missed"
					}
				>
					{told}
					{notice.status === "delivered" && notice.at && (
						<>
							{" "}
							<time dateTime={notice.at} title={dateTime(notice.at)}>
								{ago(notice.at, now)}
							</time>
						</>
					)}
				</li>
				<li className={resumed ? "done" : "pending"}>
					{resumed ? (
						<>
							{agent} resumed{" "}
							<time dateTime={resumed.at} title={dateTime(resumed.at)}>
								{ago(resumed.at, now)}
							</time>
							{resumed.run ? (
								<>
									{" · "}
									<a
										href={resumed.run}
										target="_blank"
										rel="noopener noreferrer"
										title={resumed.run}
										aria-label={`Open ${agent}'s run on ${runSite(resumed.run)}`}
									>
										Open the run
									</a>{" "}
									<span className="board-handoff-site">
										({runSite(resumed.run)})
									</span>
								</>
							) : (
								<span className="board-handoff-site"> · it named no run</span>
							)}
						</>
					) : (
						`${agent} has not resumed`
					)}
				</li>
			</ol>
			{hint && <p className="board-card-status">{hint}</p>}
		</div>
	);
}

/** One decision asked on a card: what was asked, who it waits on, how it went. */
function DecisionItem({
	workspace,
	decision,
	now,
}: {
	workspace: string;
	decision: BoardCardDecision;
	now: number;
}) {
	const outcome = decision.outcome;
	return (
		<li className={`board-decision ${outcome ? outcome.status : "waiting"}`}>
			<div className="board-link-head">
				<p className="board-link-title">{decision.question}</p>
				<span
					className={`board-state ${outcome ? (outcome.status === "approved" ? "good" : "attention") : "waiting"}`}
				>
					{outcome ? DECIDED[outcome.status] : "Waiting"}
				</span>
			</div>
			<dl className="board-facts">
				<div>
					<dt>Asked by</dt>
					<dd>
						<Who actor={decision.askedBy} />
						<time
							dateTime={decision.askedAt}
							title={dateTime(decision.askedAt)}
						>
							{ago(decision.askedAt, now)}
						</time>
					</dd>
				</div>
				{!outcome && (
					<div>
						<dt>Waits on</dt>
						<dd>
							{decision.waitsOn ? (
								<Who actor={decision.waitsOn} />
							) : (
								"Nobody is left to decide it: a workspace admin assigns a reviewer under Decisions."
							)}
						</dd>
					</div>
				)}
				{!outcome && decision.deadline && (
					<div>
						<dt>Passes on</dt>
						<dd>
							<time
								dateTime={decision.deadline}
								title={dateTime(decision.deadline)}
							>
								{ago(decision.deadline, now)}
							</time>
						</dd>
					</div>
				)}
				{decision.decisionKey !== BOARD_DECISION_KEY && (
					<div>
						<dt>Rule</dt>
						<dd>
							<code>{decision.decisionKey}</code>
						</dd>
					</div>
				)}
			</dl>
			{outcome && (
				<div className="board-outcome">
					<p>
						<strong>{DECIDED[outcome.status]}</strong> by {outcome.by.name}{" "}
						<time dateTime={outcome.at} title={dateTime(outcome.at)}>
							{ago(outcome.at, now)}
						</time>
					</p>
					{outcome.reason && (
						<p className="board-activity-text">{outcome.reason}</p>
					)}
				</div>
			)}
			<HandoffReceipt decision={decision} now={now} />
			{decision.canOpen && (
				<a
					className={`button${decision.canAct ? " primary" : ""}`}
					href={loopLink(workspace, "decisions", "cases", decision.caseId)}
					aria-label={`${decision.canAct ? "Decide" : "Open"}: ${decision.question}`}
				>
					{decision.canAct ? "Decide it" : "Open the case"}
					<Icon name="forward" />
				</a>
			)}
		</li>
	);
}

/**
 * The decisions asked on a card, and asking for one. A decision is an
 * organization case about the card: it is made on the case's own page, by
 * whoever it is routed to.
 */
export function CardDecisions({
	workspace,
	card,
	decisions,
	reload,
	onAsked,
}: {
	workspace: string;
	card: BoardCard;
	/** The decisions asked on the card, latest first, or null until read. */
	decisions: BoardCardDecision[] | null;
	reload(): void;
	/** The card as asking for a decision left it. */
	onAsked(card: BoardCard): void;
}) {
	const id = card.id;
	const [asking, setAsking] = useState(false);
	const [question, setQuestion] = useState("");
	const [note, setNote] = useState("");
	const [rule, setRule] = useState("");
	const [position, setPosition] = useState("");
	const [needsPosition, setNeedsPosition] = useState(false);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState("");
	const input = useRef<HTMLTextAreaElement>(null);
	useEffect(() => {
		if (asking) input.current?.focus();
	}, [asking]);
	const now = Date.now();
	const loop = card.loop;
	// The decision a loop run waits for is the run's own, made the same way.
	const loopDecision =
		loop?.status === "active" && loop.step?.kind === "decision" ? loop : null;
	const close = () => {
		setAsking(false);
		setError("");
	};
	// What still waits comes before what was decided; each latest first.
	const waitingFirst = [
		...(decisions ?? []).filter((decision) => !decision.outcome),
		...(decisions ?? []).filter((decision) => decision.outcome),
	];
	return (
		<section aria-labelledby="board-decisions-heading" className="board-pane">
			<PaneHead
				id="board-decisions-heading"
				title="Decisions"
				action={
					!asking && (
						<button
							type="button"
							className="button primary"
							onClick={() => setAsking(true)}
						>
							<Icon name="plus" />
							Ask for a decision
						</button>
					)
				}
			>
				A decision goes to whoever decides for the one who asks. Everyone who
				can read this card sees the question and the outcome.
			</PaneHead>
			{asking && (
				<form
					className="board-form board-pane-form"
					aria-label={`Ask for a decision on ${id}`}
					onSubmit={async (event) => {
						event.preventDefault();
						if (busy) return;
						setBusy(true);
						setError("");
						try {
							const next = await askBoardCardDecision(id, {
								expectedRevision: card.revision,
								question,
								...(note.trim() ? { note: note.trim() } : {}),
								...(rule.trim() ? { decisionKey: rule.trim() } : {}),
								...(position ? { requesterPositionId: position } : {}),
							});
							setQuestion("");
							setNote("");
							setAsking(false);
							onAsked(next);
							reload();
						} catch (cause) {
							const message = errorText(
								cause,
								"Could not ask for the decision.",
							);
							// Someone with several positions says which one asks.
							if (message.startsWith("You hold multiple positions")) {
								setNeedsPosition(true);
								setError(
									"You hold more than one position. Choose which one asks.",
								);
							} else setError(message);
						} finally {
							setBusy(false);
						}
					}}
				>
					<div className="form-field">
						<label htmlFor="board-decision-question">What needs deciding</label>
						<textarea
							ref={input}
							id="board-decision-question"
							rows={3}
							required
							maxLength={BOARD_LIMITS.decisionQuestionLength}
							value={question}
							onChange={(event) => setQuestion(event.target.value)}
						/>
						<span className="field-hint">
							It goes to whoever decides for your position, or to a workspace
							admin when nobody does. Everyone who can read this card sees the
							question, and the outcome with the reason given for it.
						</span>
					</div>
					<div className="form-field">
						<label htmlFor="board-decision-note">
							Note for the case (optional)
						</label>
						<textarea
							id="board-decision-note"
							rows={2}
							maxLength={BOARD_LIMITS.caseNoteLength}
							value={note}
							onChange={(event) => setNote(event.target.value)}
						/>
						<span className="field-hint">
							For what not everyone should read. It is kept in the case, where
							only you, whoever decides, and workspace admins see it. The card
							never shows it.
						</span>
					</div>
					{needsPosition && (
						<PositionPicker
							workspace={workspace}
							label="Ask as"
							ownOnly
							value={position}
							onChange={setPosition}
						/>
					)}
					<details className="board-notify">
						<summary>Advanced</summary>
						<div className="form-field">
							<label htmlFor="board-decision-rule">Decision rule</label>
							<input
								id="board-decision-rule"
								maxLength={80}
								placeholder={BOARD_DECISION_KEY}
								value={rule}
								onChange={(event) => setRule(event.target.value)}
							/>
							<span className="field-hint">
								The key of the organization rule that routes it. Leave it empty
								for {BOARD_DECISION_KEY}, which goes to your position's manager
								unless the workspace set a rule for it.
							</span>
						</div>
					</details>
					{error && (
						<div className="banner-error" role="alert">
							{error}
						</div>
					)}
					<div className="form-actions">
						<button
							type="button"
							className="button"
							onClick={close}
							disabled={busy}
						>
							Cancel
						</button>
						<button type="submit" className="button primary" disabled={busy}>
							Ask
						</button>
					</div>
				</form>
			)}
			{(loopDecision || (decisions && decisions.length > 0)) && (
				<ul className="board-card-links" aria-label={`Decisions on ${id}`}>
					{loopDecision && (
						<li className="board-decision waiting">
							<div className="board-link-head">
								<p className="board-link-title">{loopDecision.step?.name}</p>
								<span className="board-state waiting">Waiting</span>
							</div>
							<p className="card-note">
								The loop run waits for this decision. The card moves on when it
								is made.
							</p>
							{loopDecision.caseId && (
								<a
									className="button"
									href={loopLink(
										workspace,
										"decisions",
										"cases",
										loopDecision.caseId,
									)}
								>
									Open the decision
									<Icon name="forward" />
								</a>
							)}
						</li>
					)}
					{waitingFirst.map((decision) => (
						<DecisionItem
							key={decision.caseId}
							workspace={workspace}
							decision={decision}
							now={now}
						/>
					))}
				</ul>
			)}
			{decisions && decisions.length === 0 && !loopDecision && !asking && (
				<PaneEmpty icon="decision">
					No decision has been asked on this card. Ask for one when the work
					needs someone's say before it goes on.
				</PaneEmpty>
			)}
		</section>
	);
}
