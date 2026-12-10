import {
	BOARD_DECISION_KEY,
	BOARD_LIMITS,
	type BoardCard,
	type BoardCardDecision,
	type BoardCardSummary,
	boardCardNumber,
} from "@autonomo.us/common";
import { useCallback, useEffect, useRef, useState } from "react";
import {
	askBoardCardDecision,
	fetchBoardCardDecisions,
	fetchBoardCardLoopRuns,
} from "./api.js";
import { boardHash } from "./board-route.js";
import { ago, dateTime } from "./dashboard-format.js";
import { loopLink } from "./loops-state.js";
import { PositionPicker } from "./OrganizationControls.js";

const errorText = (cause: unknown, fallback: string) =>
	cause instanceof Error ? cause.message : fallback;

/**
 * Reads a list about a card when it opens, every `refreshMs` after, and when
 * `revision` changes. Only the latest read started is kept: an older answer
 * that arrives last must not put back what a newer one replaced.
 */
function useCardList<T>(
	read: (signal?: AbortSignal) => Promise<T>,
	refreshMs: number,
	revision: number,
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
	// biome-ignore lint/correctness/useExhaustiveDependencies: a new revision reads again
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
	}, [load, refreshMs, revision]);
	return [list, load] as const;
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

/**
 * The loops a card is in: the run it follows, when it is a run's card, and
 * the runs about it, which are those whose work id is the card's id.
 */
export function CardLoops({
	workspace,
	card,
	loopsOn,
	refreshMs,
}: {
	workspace: string;
	card: BoardCard;
	/** Whether the workspace has loops on. */
	loopsOn: boolean;
	refreshMs: number;
}) {
	const id = card.id;
	const read = useCallback(
		(signal?: AbortSignal) =>
			fetchBoardCardLoopRuns(id, signal).then((result) => result.runs),
		[id],
	);
	const [runs] = useCardList(read, refreshMs, card.revision);
	// A run about another card says so, and leads to it.
	const about =
		card.loop && boardCardNumber(card.loop.workId) !== null
			? `B-${boardCardNumber(card.loop.workId)}`
			: null;
	return (
		<section aria-labelledby="board-loops-heading">
			<h3 id="board-loops-heading">Loops</h3>
			{card.loop && (
				<p className="card-note">
					This card follows a run of {card.loop.loopName}. Its step is under
					Loop step.
					{about && about !== id && (
						<>
							{" "}
							The run is about card{" "}
							<a href={boardHash(workspace, about)}>{about}</a>.
						</>
					)}
				</p>
			)}
			{runs && runs.length > 0 ? (
				<ul className="board-card-links" aria-label={`Loop runs about ${id}`}>
					{runs.map((run) => (
						<li key={run.id}>
							<div className="board-link-head">
								<a href={boardHash(workspace, run.id)}>{run.title}</a>
								<span
									className={`board-pill${run.loop?.status === "failed" ? " attention" : ""}`}
								>
									{loopRunStatus(run)}
								</span>
							</div>
							<p className="board-card-status">
								{run.id}
								{run.assignee ? ` · ${run.assignee.name}` : ""}
							</p>
						</li>
					))}
				</ul>
			) : (
				runs &&
				!card.loop && (
					<p className="card-note">
						No loop run is about this card.{" "}
						{loopsOn
							? `A loop starts one when it is sent an observation with work id ${id}.`
							: "Loops are off for this workspace."}
					</p>
				)
			)}
		</section>
	);
}

const DECIDED = {
	approved: "Approved",
	changes_requested: "Changes requested",
} as const;

/** Who a decision waits on, or how it was decided. */
function DecisionStatus({
	decision,
	now,
}: {
	decision: BoardCardDecision;
	now: number;
}) {
	const asked = (
		<>
			Asked by {decision.askedBy.name}{" "}
			<time dateTime={decision.askedAt} title={dateTime(decision.askedAt)}>
				{ago(decision.askedAt, now)}
			</time>
			.
		</>
	);
	if (decision.outcome)
		return (
			<p className="board-card-status">
				{asked} {DECIDED[decision.outcome.status]} by {decision.outcome.by.name}{" "}
				<time
					dateTime={decision.outcome.at}
					title={dateTime(decision.outcome.at)}
				>
					{ago(decision.outcome.at, now)}
				</time>
				.
			</p>
		);
	return (
		<p className="board-card-status">
			{asked}{" "}
			{decision.waitsOn
				? `Waits on ${decision.waitsOn.name}.`
				: "Nobody is left to decide it: a workspace admin assigns a reviewer under Decisions."}
		</p>
	);
}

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

/**
 * The decisions asked on a card, and asking for one. A decision is an
 * organization case about the card: it is made on the Decisions tab, by
 * whoever it is routed to.
 */
export function CardDecisions({
	workspace,
	card,
	refreshMs,
	onAsked,
}: {
	workspace: string;
	card: BoardCard;
	refreshMs: number;
	/** The card as asking for a decision left it. */
	onAsked(card: BoardCard): void;
}) {
	const id = card.id;
	const read = useCallback(
		(signal?: AbortSignal) =>
			fetchBoardCardDecisions(id, signal).then((result) => result.decisions),
		[id],
	);
	const [decisions, reload] = useCardList(read, refreshMs, card.revision);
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
	return (
		<section aria-labelledby="board-decisions-heading">
			<div className="section-heading">
				<h3 id="board-decisions-heading">Decisions</h3>
				{!asking && (
					<button
						type="button"
						className="button"
						onClick={() => setAsking(true)}
					>
						Ask for a decision
					</button>
				)}
			</div>
			{asking && (
				<form
					className="board-form board-thread-new"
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
							void reload();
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
						<li className="waiting">
							<div className="board-link-head">
								<p className="board-link-title">{loopDecision.step?.name}</p>
								<span className="board-pill attention">Waiting</span>
							</div>
							<p className="board-card-status">
								The loop run waits for this decision. The card moves on when it
								is made.
							</p>
							{loopDecision.caseId && (
								<a
									href={loopLink(
										workspace,
										"decisions",
										"cases",
										loopDecision.caseId,
									)}
								>
									Open the decision
								</a>
							)}
						</li>
					)}
					{decisions?.map((decision) => (
						<li
							key={decision.caseId}
							className={decision.outcome ? undefined : "waiting"}
						>
							<div className="board-link-head">
								<p className="board-link-title">{decision.question}</p>
								<span
									className={`board-pill${decision.outcome?.status === "approved" ? "" : " attention"}`}
								>
									{decision.outcome
										? DECIDED[decision.outcome.status]
										: "Waiting"}
								</span>
							</div>
							<DecisionStatus decision={decision} now={now} />
							{decision.outcome?.reason && (
								<p className="board-activity-text">{decision.outcome.reason}</p>
							)}
							<HandoffReceipt decision={decision} now={now} />
							{decision.canOpen && (
								<a
									href={loopLink(
										workspace,
										"decisions",
										"cases",
										decision.caseId,
									)}
									aria-label={`${decision.canAct ? "Decide" : "Open"}: ${decision.question}`}
								>
									{decision.canAct ? "Decide it" : "Open the case"}
								</a>
							)}
						</li>
					))}
				</ul>
			)}
			{decisions && decisions.length === 0 && !loopDecision && (
				<p className="card-note">No decision has been asked on this card.</p>
			)}
		</section>
	);
}
