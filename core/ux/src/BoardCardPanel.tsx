import {
	BOARD_COLUMNS,
	BOARD_LIMITS,
	type BoardActivity,
	type BoardAssignee,
	type BoardCard,
	type BoardColumn,
	boardClaimHeld,
	boardPullRequest,
	boardPullRequestName,
	type LoopRun,
} from "@autonomo.us/common";
import { Dialog } from "@base-ui/react/dialog";
import {
	type CSSProperties,
	type FormEvent,
	type ReactNode,
	useCallback,
	useEffect,
	useLayoutEffect,
	useRef,
	useState,
} from "react";
import {
	answerBoardCard,
	deleteBoardCard,
	fetchBoardCard,
	fetchBoardCardDecisions,
	fetchBoardCardFiles,
	fetchBoardThreads,
	loopsRequest,
	moveBoardCard,
	noteBoardCard,
	setBoardCardCode,
	updateBoardCard,
} from "./api.js";
import { CardCode, DiffStat, isCoding } from "./BoardCardCode.js";
import {
	CardDecisions,
	CardThreads,
	StepTrack,
	useCardList,
} from "./BoardCardLinks.js";
import { CardFiles, DropHint, useFileDrop, useUploads } from "./BoardFiles.js";
import { TagInput } from "./BoardTags.js";
import { CardThread } from "./BoardThreadPanel.js";
import {
	AssigneeHearing,
	Avatar,
	assigneeOptions,
	assigneeRef,
	assigneeValue,
	Who,
} from "./BoardWho.js";
import {
	BOARD_VIEW_COLUMNS,
	cardStatus,
	needsAttention,
	shownColumn,
} from "./board-columns.js";
import { boardCardHash, CARD_TABS, type CardTab } from "./board-route.js";
import { Dropdown } from "./Dropdown.js";
import { ago, dateTime, plural } from "./dashboard-format.js";
import { Icon } from "./Icons.js";
import { LoadingBanner } from "./LoadingBanner.js";
import { RunAction } from "./LoopActivity.js";
import { loopLink } from "./loops-state.js";

const errorText = (cause: unknown, fallback: string) =>
	cause instanceof Error ? cause.message : fallback;

/**
 * Where the card's tile is on the screen, as the insets the open card grows
 * out of and shrinks back into. Null when the board does not show the tile:
 * the card then fades in.
 */
function tileInsets(id: string): CSSProperties | null {
	const tile = document.querySelector(`[data-board-card="${id}"]`);
	const box = tile?.getBoundingClientRect();
	if (!box || box.width === 0 || box.height === 0) return null;
	const px = (value: number) => `${Math.max(0, Math.round(value))}px`;
	return {
		"--from-top": px(box.top),
		"--from-right": px(window.innerWidth - box.right),
		"--from-bottom": px(window.innerHeight - box.bottom),
		"--from-left": px(box.left),
	} as CSSProperties;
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
		case "linked":
			return entry.text
				? `linked pull request ${prName(entry.text)}`
				: "unlinked the pull request";
		case "diff":
			return entry.text
				? `attached a diff (${entry.text})`
				: "removed the diff";
	}
}
/** A pull request link as the activity names it. */
function prName(url: string): string {
	try {
		return boardPullRequestName(boardPullRequest(url));
	} catch {
		return url;
	}
}
/**
 * `edited` keeps the fields it changed in `text`, and `linked` and `diff`
 * say theirs in the line itself; elsewhere `text` is what was written.
 */
const written = (entry: BoardActivity) =>
	entry.type === "edited" || entry.type === "linked" || entry.type === "diff"
		? undefined
		: entry.text;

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
 * on the Decisions tab.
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
			<div className="section-heading">
				<h3 id="board-loop-heading">Loop step</h3>
				<StepTrack loop={loop} />
			</div>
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

type TabInfo = {
	id: CardTab;
	label: string;
	icon: "overview" | "code" | "thread" | "decision";
	/** How many it holds, when it holds any. */
	count?: number;
	/** What the count is of, for a screen reader. */
	counts?: string;
	/** How the count is marked: something new, or someone waiting. */
	tone?: "unread" | "attention";
};

/**
 * The open card's tabs, as ARIA tabs: arrow keys, Home, and End move between
 * them. A bar under the selected one slides to the next.
 */
function CardTabs({
	tabs,
	selected,
	onSelect,
}: {
	tabs: TabInfo[];
	selected: CardTab;
	onSelect(tab: CardTab): void;
}) {
	const list = useRef<HTMLDivElement>(null);
	const [bar, setBar] = useState({ left: 0, width: 0 });
	// The bar is measured from the tab it is under, and again whenever a tab
	// changes size: a count that appears makes its tab wider.
	// biome-ignore lint/correctness/useExhaustiveDependencies: a new selection is measured
	useLayoutEffect(() => {
		const element = list.current;
		if (!element) return;
		const measure = () => {
			const tab = element.querySelector<HTMLElement>('[aria-selected="true"]');
			if (!tab) return;
			const next = { left: tab.offsetLeft, width: tab.offsetWidth };
			// Where the tabs do not all fit, the selected one is kept in sight.
			const end = next.left + next.width;
			if (next.left < element.scrollLeft) element.scrollLeft = next.left;
			else if (end > element.scrollLeft + element.clientWidth)
				element.scrollLeft = end - element.clientWidth;
			setBar((current) =>
				current.left === next.left && current.width === next.width
					? current
					: next,
			);
		};
		measure();
		if (typeof ResizeObserver === "undefined") return;
		const observer = new ResizeObserver(measure);
		observer.observe(element);
		for (const tab of element.querySelectorAll('[role="tab"]'))
			observer.observe(tab);
		return () => observer.disconnect();
	}, [selected]);
	return (
		<div
			ref={list}
			className="board-card-tabs"
			role="tablist"
			aria-label="Card views"
			onKeyDown={(event) => {
				const at = tabs.findIndex((tab) => tab.id === selected);
				const next =
					event.key === "ArrowRight"
						? tabs[(at + 1) % tabs.length]
						: event.key === "ArrowLeft"
							? tabs[(at + tabs.length - 1) % tabs.length]
							: event.key === "Home"
								? tabs[0]
								: event.key === "End"
									? tabs[tabs.length - 1]
									: undefined;
				if (!next) return;
				event.preventDefault();
				onSelect(next.id);
				document.getElementById(`board-card-tab-${next.id}`)?.focus();
			}}
		>
			{tabs.map((tab) => {
				const id = `board-card-tab-${tab.id}`;
				return (
					<button
						key={tab.id}
						type="button"
						role="tab"
						id={id}
						aria-controls={`board-card-panel-${tab.id}`}
						aria-selected={selected === tab.id}
						aria-label={tab.count ? tab.label : undefined}
						aria-describedby={tab.count ? `${id}-count` : undefined}
						tabIndex={selected === tab.id ? 0 : -1}
						onClick={() => onSelect(tab.id)}
					>
						<Icon name={tab.icon} />
						{tab.label}
						{tab.count ? (
							// Keyed by its number, so a count that changes shows it did.
							<span
								key={tab.count}
								id={`${id}-count`}
								className={`board-count${tab.tone ? ` ${tab.tone}` : ""}`}
							>
								{tab.count > 99 ? "99+" : tab.count}
								<span className="visually-hidden"> {tab.counts}</span>
							</span>
						) : null}
					</button>
				);
			})}
			<span
				className="board-tab-bar"
				aria-hidden="true"
				style={{
					width: bar.width,
					transform: `translateX(${bar.left}px)`,
				}}
			/>
		</div>
	);
}

/** One of the card's tabs, kept mounted so what is typed there is not lost. */
function TabPanel({
	tab,
	selected,
	children,
}: {
	tab: CardTab;
	selected: CardTab;
	children: ReactNode;
}) {
	return (
		<div
			role="tabpanel"
			id={`board-card-panel-${tab}`}
			aria-labelledby={`board-card-tab-${tab}`}
			className="board-card-panel"
			hidden={tab !== selected}
		>
			{children}
		</div>
	);
}

/** A way from the overview to what one of the other tabs holds. */
function Glance({
	href,
	icon,
	label,
	tone,
	children,
}: {
	href: string;
	icon: "code" | "thread" | "decision";
	label: string;
	tone?: "unread" | "attention";
	children: ReactNode;
}) {
	return (
		<a className={`board-glance-link${tone ? ` ${tone}` : ""}`} href={href}>
			<span className="board-glance-mark">
				<Icon name={icon} />
			</span>
			<span className="board-glance-text">
				<strong>{label}</strong>
				<span>{children}</span>
			</span>
			<span className="board-row-arrow">
				<Icon name="forward" />
			</span>
		</a>
	);
}

/**
 * One card, opened over the board and as large as the window: its overview,
 * and a tab each for its threads and the decisions asked on it, with
 * everything a person can do to it. A thread opens over the card and
 * leads back to it.
 */
export function BoardCardPanel({
	id,
	open,
	tab: requestedTab,
	threadId,
	fromTile,
	workspace,
	userId,
	revision,
	assignees,
	tagsInUse,
	refreshMs,
	canDelete,
	admin,
	onAssignees,
	onChanged,
	onThreadsChanged,
	onDeleted,
	onClose,
	onClosed,
}: {
	id: string;
	/** False once the address no longer names the card: it is closing. */
	open: boolean;
	tab: CardTab;
	/** The thread opened in the card, or null. */
	threadId: string | null;
	/** Whether it opens from the board, and so out of its tile. */
	fromTile: boolean;
	workspace: string;
	/** The person looking. */
	userId: string;
	refreshMs: number;
	onAssignees(): void;
	onThreadsChanged(): void;
	/** The card's revision as the board last listed it, or null when it does not. */
	revision: number | null;
	assignees: BoardAssignee[];
	/** The tags on the board's cards, offered as one is typed. */
	tagsInUse: string[];
	/** Whether the person looking may delete this card. */
	canDelete(card: BoardCard): boolean;
	/** Whether this person is a workspace admin. */
	admin: boolean;
	onChanged(card: BoardCard): void;
	onDeleted(id: string): void;
	onClose(): void;
	/** It has finished closing, and can be taken away. */
	onClosed(): void;
}) {
	const [card, setCard] = useState<BoardCard | null>(null);
	// Only a coding card has a Code tab: on any other it is the overview.
	const tab: CardTab =
		requestedTab === "code" && (!card || !isCoding(card))
			? "overview"
			: requestedTab;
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
	const scroller = useRef<HTMLDivElement>(null);
	const loaded = card?.revision ?? 0;

	// It grows out of its tile, and shrinks back into wherever the tile is by
	// then: a card that was moved closes into its new column.
	const [origin, setOrigin] = useState(() =>
		fromTile ? tileInsets(id) : null,
	);
	useLayoutEffect(() => {
		if (!open) setOrigin(tileInsets(id));
	}, [open, id]);
	// A dialog that is open from its first render has nothing to open from: it
	// starts closed, and opens at once.
	const [started, setStarted] = useState(false);
	useEffect(() => setStarted(true), []);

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
		if (shown) heading.current?.focus({ preventScroll: true });
	}, [shown]);

	// What the other tabs hold is read with the card, so each tab can say how
	// much waits there before it is opened.
	const listed = card?.revision ?? null;
	const readThreads = useCallback(
		(signal?: AbortSignal) =>
			fetchBoardThreads({ card: id, status: "all" }, signal).then(
				(result) => result.threads,
			),
		[id],
	);
	const readDecisions = useCallback(
		(signal?: AbortSignal) =>
			fetchBoardCardDecisions(id, signal).then((result) => result.decisions),
		[id],
	);
	const readFiles = useCallback(
		(signal?: AbortSignal) =>
			fetchBoardCardFiles(id, signal).then((result) => result.files),
		[id],
	);
	const [files, reloadFiles] = useCardList(
		readFiles,
		refreshMs,
		listed === null ? null : 0,
	);
	const uploads = useUploads({ card: id, onAdded: () => void reloadFiles() });
	const [threads, reloadThreads] = useCardList(
		readThreads,
		refreshMs,
		listed === null ? null : 0,
	);
	const [decisions, reloadDecisions] = useCardList(
		readDecisions,
		refreshMs,
		listed,
	);
	const threadsChanged = useCallback(() => {
		void reloadThreads();
		// A new message can have files.
		void reloadFiles();
		onThreadsChanged();
	}, [reloadThreads, reloadFiles, onThreadsChanged]);

	// It rises into place once, as it opens. After that a tab's contents move
	// toward the tab that was chosen, and coming back from a thread the card
	// slides back in from where it went.
	const [entering, setEntering] = useState(true);
	const [shownTab, setShownTab] = useState(tab);
	const [toward, setToward] = useState<"forward" | "backward" | null>(null);
	const [inThread, setInThread] = useState(Boolean(threadId));
	const [returning, setReturning] = useState(false);
	if (tab !== shownTab) {
		setToward(
			CARD_TABS.indexOf(tab) > CARD_TABS.indexOf(shownTab)
				? "forward"
				: "backward",
		);
		setShownTab(tab);
		setReturning(false);
		setEntering(false);
	}
	if (Boolean(threadId) !== inThread) {
		setInThread(Boolean(threadId));
		setReturning(!threadId);
	}
	// Back from a thread, focus returns to the row that opened it.
	const lastThread = useRef(threadId);
	useEffect(() => {
		if (!threadId && lastThread.current)
			(
				document.getElementById(`board-card-thread-${lastThread.current}`) ??
				document.getElementById("board-card-tab-threads")
			)?.focus();
		lastThread.current = threadId;
	}, [threadId]);

	// Once the title scrolls away, the bar at the top carries it.
	const [scrolled, setScrolled] = useState(false);
	useEffect(() => {
		const title = heading.current;
		if (!shown || !title || typeof IntersectionObserver === "undefined") return;
		const observer = new IntersectionObserver(
			([entry]) => setScrolled(!entry.isIntersecting),
			{ root: scroller.current },
		);
		observer.observe(title);
		return () => observer.disconnect();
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
	const go = (next: CardTab) => {
		window.location.hash = boardCardHash(workspace, id, next);
	};
	// A drop anywhere on the card adds the files to it. Then show the tab that
	// lists them.
	const drop = useFileDrop((dropped, folders) => {
		uploads.add(dropped, folders);
		if (tab !== "overview") go("overview");
	}, Boolean(card));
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

	const openThreads = threads?.filter((thread) => thread.status === "open");
	const unread = (threads ?? []).reduce(
		(sum, thread) => sum + thread.unread,
		0,
	);
	const mentioned = (threads ?? []).some((thread) => thread.mentioned);
	const loopDecision =
		card?.loop?.status === "active" && card.loop.step?.kind === "decision";
	const waiting =
		(decisions
			? decisions.filter((decision) => !decision.outcome).length
			: (card?.pendingDecisions ?? 0)) + (loopDecision ? 1 : 0);
	const decided = (decisions?.length ?? 0) + (loopDecision ? 1 : 0) - waiting;
	const diffFiles = card?.code?.diff?.files ?? 0;
	const tabs: TabInfo[] = [
		{ id: "overview", label: "Overview", icon: "overview" },
		...(card && isCoding(card)
			? [
					{
						id: "code",
						label: "Code",
						icon: "code",
						count: diffFiles,
						counts: diffFiles === 1 ? "file changed" : "files changed",
					} satisfies TabInfo,
				]
			: []),
		{
			id: "threads",
			label: "Threads",
			icon: "thread",
			...(unread > 0
				? {
						count: unread,
						counts: unread === 1 ? "unread message" : "unread messages",
						tone: mentioned ? "attention" : "unread",
					}
				: {
						count: openThreads?.length,
						counts: openThreads?.length === 1 ? "open thread" : "open threads",
					}),
		},
		{
			id: "decisions",
			label: "Decisions",
			icon: "decision",
			...(waiting > 0
				? {
						count: waiting,
						counts: waiting === 1 ? "decision waiting" : "decisions waiting",
						tone: "attention",
					}
				: {
						count: decided,
						counts: decided === 1 ? "decision made" : "decisions made",
					}),
		},
	];
	const openThread = threadId
		? (threads?.find((thread) => thread.id === threadId) ?? null)
		: null;
	const attention = card ? needsAttention(card) : false;
	const mood = !card
		? ""
		: attention
			? " attention"
			: card.column === "done"
				? " done"
				: "";

	return (
		<Dialog.Root
			open={open && started}
			disablePointerDismissal
			onOpenChange={(next, details) => {
				if (next) return;
				// Escape leaves a thread for its card before it leaves the card. An
				// edit left open on the Overview is kept, so it does not stand in
				// the way of that, only of closing the card over it.
				if (threadId && details.reason === "escape-key") go("threads");
				else if (!editing) onClose();
			}}
			onOpenChangeComplete={(next) => {
				if (!next) onClosed();
			}}
		>
			<Dialog.Portal>
				<Dialog.Backdrop className="dialog-backdrop" />
				<Dialog.Popup
					className={`dialog-popup board-panel board-card-dialog${origin ? " from-tile" : ""}${mood}`}
					style={origin ?? undefined}
					aria-label={`Card ${id}`}
					initialFocus={heading}
				>
					<div
						className={`board-card-view${entering ? " entering" : ""}${returning ? " returning" : ""}`}
						hidden={Boolean(threadId)}
						{...drop.handlers}
					>
						{drop.over && (
							<DropHint>{`Drop files to add them to ${id}`}</DropHint>
						)}
						<header className={`board-card-bar${scrolled ? " scrolled" : ""}`}>
							<button
								type="button"
								className="board-card-back"
								onClick={onClose}
							>
								<Icon name="back" />
								Board
							</button>
							<span className="board-card-crumb" aria-hidden="true">
								/
							</span>
							<span className="board-card-id">{id}</span>
							{card && (
								<span className="board-card-bar-title" aria-hidden="true">
									{card.title}
								</span>
							)}
							<span className="board-card-bar-end">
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
						<div ref={scroller} className="board-card-scroll">
							{error && (
								<div className="banner-error" role="alert">
									{error}
								</div>
							)}
							{!card ? (
								!error && (
									<LoadingBanner compact>Loading the card…</LoadingBanner>
								)
							) : (
								<>
									<div
										className="board-card-hero"
										onAnimationEnd={(event) => {
											if (event.target === event.currentTarget)
												setEntering(false);
										}}
									>
										<div className="board-hero-pills">
											<span
												className={`board-state column ${shownColumn(card)}`}
											>
												{BOARD_COLUMNS[shownColumn(card)]}
											</span>
											{attention && (
												<span className="board-state attention">
													Needs attention
												</span>
											)}
											{card.loop && <span className="board-tag">Loop</span>}
											{isCoding(card) && (
												<span className="board-state code">Coding task</span>
											)}
										</div>
										<h2
											ref={heading}
											tabIndex={-1}
											className="board-panel-title"
										>
											{card.title}
										</h2>
										<p className="board-hero-meta">
											<Who actor={card.assignee} />
											<span>{cardStatus(card, now)}</span>
										</p>
									</div>
									<CardTabs tabs={tabs} selected={tab} onSelect={go} />
									<div
										className={`board-card-panels${toward ? ` ${toward}` : ""}`}
									>
										<TabPanel tab="overview" selected={tab}>
											<div className="board-overview">
												<div className="board-overview-main">
													{card.loop && (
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
													)}
													{!card.question &&
														!card.loop &&
														card.column === "needs_you" && (
															<div className="board-question">
																<p className="card-note">
																	This card waits on a person. Its agent asked
																	no question.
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
																	<Avatar actor={card.question.by} />
																	{card.question.by.name} asks
																</h3>
																<time
																	dateTime={card.question.at}
																	title={dateTime(card.question.at)}
																>
																	{ago(card.question.at, now)}
																</time>
															</div>
															<p className="board-brief board-question-text">
																{card.question.text}
															</p>
															<div className="form-field">
																<label htmlFor="board-answer">
																	Your answer
																</label>
																<textarea
																	id="board-answer"
																	rows={3}
																	required
																	maxLength={BOARD_LIMITS.noteLength}
																	value={answer}
																	onChange={(event) =>
																		setAnswer(event.target.value)
																	}
																/>
																<span className="field-hint">
																	{card.question.by.name} is told, and the card
																	goes back to Working.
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
													{editing ? (
														<form
															className="board-form board-edit"
															aria-label={`Edit ${id}`}
															onSubmit={submit(async () => {
																// Saving would replace what someone else wrote while this
																// draft was open: say so first, and let a second save decide.
																if (
																	card.title !== draftOf.title ||
																	card.brief !== draftOf.brief
																) {
																	setDraftOf({
																		title: card.title,
																		brief: card.brief,
																	});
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
																	onChange={(event) =>
																		setTitle(event.target.value)
																	}
																/>
															</div>
															<div className="form-field">
																<label htmlFor="board-edit-brief">Brief</label>
																<textarea
																	id="board-edit-brief"
																	rows={10}
																	maxLength={BOARD_LIMITS.briefLength}
																	value={brief}
																	onChange={(event) =>
																		setBrief(event.target.value)
																	}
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
														<section aria-labelledby="board-brief-heading">
															<div className="section-heading">
																<h3 id="board-brief-heading">Brief</h3>
																{!card.loop && (
																	<button
																		type="button"
																		className="button board-quiet"
																		disabled={busy}
																		onClick={() => {
																			setTitle(card.title);
																			setBrief(card.brief);
																			setDraftOf({
																				title: card.title,
																				brief: card.brief,
																			});
																			setEditing(true);
																		}}
																	>
																		<Icon name="edit" />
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
													)}
													<CardFiles
														workspace={workspace}
														card={id}
														files={files}
														uploads={uploads}
														canRemove={(file) =>
															admin ||
															(file.by.kind === "user" && file.by.id === userId)
														}
														onRemoved={reloadFiles}
													/>
												</div>
												<aside className="board-rail" aria-label="Card details">
													<section
														className="board-rail-card"
														aria-labelledby="board-details-heading"
													>
														<h3 id="board-details-heading">Details</h3>
														{!card.loop && (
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
																	<label htmlFor="board-assignee">
																		Assignee
																	</label>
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
																	<AssigneeHearing
																		assignees={assignees}
																		assignee={card.assignee}
																	/>
																</div>
															</div>
														)}
														{/* A loop's run decides the rest of its card, not its tags. */}
														<div className="form-field">
															<label htmlFor="board-tags">Tags</label>
															<TagInput
																id="board-tags"
																tags={card.tags ?? []}
																suggestions={tagsInUse}
																disabled={busy}
																onChange={(tags) =>
																	void run(
																		(current) =>
																			updateBoardCard(id, {
																				expectedRevision: current.revision,
																				tags,
																			}),
																		"Could not save the tags.",
																	)
																}
															/>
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
															<dt>Updated</dt>
															<dd>
																<time
																	dateTime={card.updatedAt}
																	title={dateTime(card.updatedAt)}
																>
																	{ago(card.updatedAt, now)}
																</time>
															</dd>
														</dl>
														{!isCoding(card) && (
															<button
																type="button"
																className="button board-quiet board-make-code"
																disabled={busy}
																onClick={async () => {
																	if (
																		await run(
																			(current) =>
																				setBoardCardCode(id, {
																					expectedRevision: current.revision,
																					kind: "code",
																				}),
																			"Could not make it a coding task.",
																		)
																	)
																		go("code");
																}}
															>
																<Icon name="code" />
																Make this a coding task
															</button>
														)}
													</section>
													<nav
														className="board-glance"
														aria-label="On this card"
													>
														{isCoding(card) && (
															<Glance
																href={boardCardHash(workspace, id, "code")}
																icon="code"
																label="Code"
															>
																{card.code?.pr
																	? `Pull request ${boardPullRequestName(card.code.pr)}`
																	: "No pull request yet"}
																{card.code?.diff && (
																	<>
																		{" · "}
																		{plural(card.code.diff.files, "file")}{" "}
																		<DiffStat stats={card.code.diff} />
																	</>
																)}
															</Glance>
														)}
														<Glance
															href={boardCardHash(workspace, id, "threads")}
															icon="thread"
															label="Threads"
															tone={
																unread > 0
																	? mentioned
																		? "attention"
																		: "unread"
																	: undefined
															}
														>
															{openThreads?.length
																? `${plural(openThreads.length, "open thread")}${unread > 0 ? `, ${unread} unread` : ""}`
																: threads?.length
																	? "All resolved"
																	: "None yet"}
														</Glance>
														<Glance
															href={boardCardHash(workspace, id, "decisions")}
															icon="decision"
															label="Decisions"
															tone={waiting > 0 ? "attention" : undefined}
														>
															{waiting > 0
																? `${waiting} waiting`
																: decided > 0
																	? `${decided} made`
																	: "None asked"}
														</Glance>
													</nav>
													{canDelete(card) && (
														<div className="board-delete">
															{confirming ? (
																<>
																	<span>
																		Delete {id} and its activity? This can't be
																		undone.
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
																					errorText(
																						cause,
																						"Could not delete the card.",
																					),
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
																	className="button danger board-quiet"
																	disabled={busy}
																	onClick={() => setConfirming(true)}
																>
																	<Icon name="trash" />
																	Delete card
																</button>
															)}
														</div>
													)}
												</aside>
												<section
													className="board-overview-activity"
													aria-labelledby="board-activity-heading"
												>
													<h3 id="board-activity-heading">Activity</h3>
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
															<label
																htmlFor="board-note"
																className="visually-hidden"
															>
																Add a note
															</label>
															<textarea
																id="board-note"
																rows={2}
																required
																placeholder="Add a note…"
																maxLength={BOARD_LIMITS.noteLength}
																value={note}
																onChange={(event) =>
																	setNote(event.target.value)
																}
															/>
														</div>
														<div className="board-compose-foot">
															<span className="field-hint">
																People and agents who read this card see it.
															</span>
															<button
																type="submit"
																className="button"
																disabled={busy}
															>
																Add note
															</button>
														</div>
													</form>
													<ol className="board-activity" aria-label="Activity">
														{card.activity
															.map((entry, index) => ({ entry, index }))
															.reverse()
															.map(({ entry, index }) => (
																<li key={index} className={entry.type}>
																	<Avatar actor={entry.by} />
																	<div>
																		<p>
																			<strong>{entry.by.name}</strong>{" "}
																			{did(entry)}
																		</p>
																		{written(entry) && (
																			<p className="board-activity-text">
																				{written(entry)}
																			</p>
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
																	<time
																		dateTime={entry.at}
																		title={dateTime(entry.at)}
																	>
																		{ago(entry.at, now)}
																	</time>
																</li>
															))}
													</ol>
													{card.activityOmitted > 0 && (
														<p className="card-note">
															{card.activityOmitted} earlier{" "}
															{card.activityOmitted === 1
																? "entry is"
																: "entries are"}{" "}
															no longer kept.
														</p>
													)}
												</section>
											</div>
										</TabPanel>
										{isCoding(card) && (
											<TabPanel tab="code" selected={tab}>
												<CardCode
													card={card}
													active={tab === "code"}
													busy={busy}
													run={run}
													onTask={() => {
														go("overview");
														document
															.getElementById("board-card-tab-overview")
															?.focus();
													}}
												/>
											</TabPanel>
										)}
										<TabPanel tab="threads" selected={tab}>
											<CardThreads
												workspace={workspace}
												card={id}
												threads={threads}
												assignees={assignees}
												onAssignees={onAssignees}
												onOpened={(thread) => {
													threadsChanged();
													window.location.hash = boardCardHash(
														workspace,
														id,
														"threads",
														thread.id,
													);
												}}
											/>
										</TabPanel>
										<TabPanel tab="decisions" selected={tab}>
											<CardDecisions
												workspace={workspace}
												card={card}
												decisions={decisions}
												reload={() => void reloadDecisions()}
												onAsked={(next) => {
													setCard(next);
													onChanged(next);
												}}
											/>
										</TabPanel>
									</div>
								</>
							)}
						</div>
					</div>
					{threadId && (
						// Keyed by thread: a late response never lands in another.
						<CardThread
							key={threadId}
							workspace={workspace}
							card={id}
							cardTitle={card?.title ?? ""}
							id={threadId}
							revision={openThread?.revision ?? null}
							assignees={assignees}
							refreshMs={refreshMs}
							onChanged={threadsChanged}
							onClose={onClose}
						/>
					)}
				</Dialog.Popup>
			</Dialog.Portal>
		</Dialog.Root>
	);
}
