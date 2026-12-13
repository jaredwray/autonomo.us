import {
	BOARD_LIMITS,
	type BoardCard,
	type BoardCardDiff,
	type BoardCardSummary,
	type BoardDiffFile,
	type BoardPullRequest,
	boardPullRequestName,
	boardPullRequestProblem,
	parseBoardDiff,
	type SetBoardCardCodeRequest,
} from "@autonomo.us/common";
import { useEffect, useMemo, useRef, useState } from "react";
import { fetchBoardCardDiff, setBoardCardCode } from "./api.js";
import { PaneEmpty, PaneHead } from "./BoardCardLinks.js";
import { Who } from "./BoardWho.js";
import { Dropdown } from "./Dropdown.js";
import { ago, dateTime, plural } from "./dashboard-format.js";
import { Icon } from "./Icons.js";
import { LoadingBanner } from "./LoadingBanner.js";

const errorText = (cause: unknown, fallback: string) =>
	cause instanceof Error ? cause.message : fallback;
const MINUS = "−";

type PrState = NonNullable<BoardPullRequest["state"]>;
/** How a pull request's state reads, and the pill it is shown on. */
export const PR_STATES: Record<PrState, { label: string; tone: string }> = {
	open: { label: "Open", tone: "open" },
	draft: { label: "Draft", tone: "todo" },
	merged: { label: "Merged", tone: "good" },
	closed: { label: "Closed", tone: "resolved" },
};

/** Whether a card is a coding card. */
export const isCoding = (card: Pick<BoardCardSummary, "kind">) =>
	card.kind === "code";

/** Lines added and removed, as `+120 −14`, said in full to a screen reader. */
export function DiffStat({
	stats,
}: {
	stats: { files?: number; additions: number; deletions: number };
}) {
	const said = `${stats.files === undefined ? "" : `${plural(stats.files, "file")} changed, `}${plural(stats.additions, "addition")}, ${plural(stats.deletions, "deletion")}`;
	return (
		<span className="board-diffstat" role="img" aria-label={said} title={said}>
			<b className="add">+{stats.additions}</b>{" "}
			<b className="del">
				{MINUS}
				{stats.deletions}
			</b>
		</span>
	);
}

/**
 * A coding card's pull request on its tile: `#12`, or `PR` where it has no
 * number. A link of its own, above the link that opens the card.
 */
export function PullRequestChip({ pr }: { pr: BoardPullRequest }) {
	const state = pr.state ? `, ${PR_STATES[pr.state].label.toLowerCase()}` : "";
	return (
		<a
			className="board-pr-chip"
			href={pr.url}
			target="_blank"
			rel="noopener noreferrer"
			draggable={false}
			title={pr.url}
			aria-label={`Pull request ${boardPullRequestName(pr)}${state} (opens in a new tab)`}
		>
			<Icon name="pull" />
			{pr.number === undefined ? "PR" : `#${pr.number}`}
		</a>
	);
}

/** What a coding card's tile shows of its work: the pull request and diff. */
export function TileCode({ card }: { card: BoardCardSummary }) {
	const code = card.code;
	if (!code || (!code.pr && !code.diff)) return null;
	return (
		<p className="board-card-code">
			{code.pr && <PullRequestChip pr={code.pr} />}
			{code.diff && <DiffStat stats={code.diff} />}
		</p>
	);
}

/**
 * Items keyed by what they are, a repeat counted, so a list that changes
 * never hands one item's row to another.
 */
function keyed<T>(items: readonly T[], name: (item: T) => string) {
	const seen = new Map<string, number>();
	return items.map((item) => {
		const base = name(item);
		const repeat = seen.get(base) ?? 0;
		seen.set(base, repeat + 1);
		return { key: repeat ? `${base}#${repeat}` : base, item };
	});
}

/** One line of the diff table. */
function DiffRow({
	line,
}: {
	line: BoardDiffFile["hunks"][number]["lines"][number];
}) {
	const sign = line.kind === "add" ? "+" : line.kind === "del" ? MINUS : " ";
	return (
		<tr className={line.kind}>
			<td className="num old">{line.old ?? ""}</td>
			<td className="num new">{line.new ?? ""}</td>
			<td className="sign" aria-hidden="true">
				{line.kind === "meta" ? "" : sign}
			</td>
			<td className="code">
				{line.kind === "add" && (
					<span className="visually-hidden">added: </span>
				)}
				{line.kind === "del" && (
					<span className="visually-hidden">removed: </span>
				)}
				{line.text}
			</td>
		</tr>
	);
}

const FILE_STATUS: Record<BoardDiffFile["status"], string | null> = {
	added: "Added",
	deleted: "Deleted",
	renamed: "Renamed",
	modified: null,
};
/** How many rows a file's table has. */
const rowsOf = (file: BoardDiffFile) =>
	file.hunks.reduce((sum, hunk) => sum + 1 + hunk.lines.length, 0);
/** Whether a file starts collapsed: it is long, deleted, or not text. */
const startsClosed = (file: BoardDiffFile) =>
	file.binary ||
	file.status === "deleted" ||
	rowsOf(file) > BOARD_LIMITS.diffFileLines;

/** One file of the diff: its header, and its hunks once opened. */
function DiffFileView({
	file,
	open,
	onToggle,
}: {
	file: BoardDiffFile;
	open: boolean;
	onToggle(open: boolean): void;
}) {
	const status = file.binary ? "Binary" : FILE_STATUS[file.status];
	const rows = rowsOf(file);
	return (
		<details
			className="board-diff-file"
			open={open}
			onToggle={(event) => {
				const next = event.currentTarget.open;
				if (next !== open) onToggle(next);
			}}
		>
			<summary>
				<span className="board-diff-chevron" aria-hidden="true">
					<Icon name="forward" />
				</span>
				<span className="board-diff-path">
					{file.oldPath && (
						<>
							{file.oldPath}
							<span aria-hidden="true"> → </span>
							<span className="visually-hidden"> renamed to </span>
						</>
					)}
					{file.path}
				</span>
				{status && <span className="board-tag">{status}</span>}
				{!file.binary && (
					<DiffStat
						stats={{ additions: file.additions, deletions: file.deletions }}
					/>
				)}
			</summary>
			{open &&
				(file.binary ? (
					<p className="card-note board-diff-note">Binary file not shown.</p>
				) : file.hunks.length === 0 ? (
					<p className="card-note board-diff-note">
						{file.status === "renamed"
							? "Renamed without changes."
							: "No lines changed."}
					</p>
				) : (
					<section
						className="board-diff-scroll"
						aria-label={`Diff of ${file.path}`}
						// biome-ignore lint/a11y/noNoninteractiveTabindex: long lines scroll, so the keyboard must reach them
						tabIndex={0}
					>
						<table className="board-diff-table" role="presentation">
							<tbody>
								{keyed(file.hunks, (hunk) => hunk.header).flatMap(
									({ key, item: hunk }) => [
										<tr key={key} className="hunk">
											<td colSpan={4}>{hunk.header}</td>
										</tr>,
										...keyed(
											hunk.lines,
											(line) =>
												`${line.kind}:${line.old ?? ""}:${line.new ?? ""}`,
										).map((row) => (
											<DiffRow key={`${key}/${row.key}`} line={row.item} />
										)),
									],
								)}
							</tbody>
						</table>
					</section>
				))}
			{!open && rows > BOARD_LIMITS.diffFileLines && !file.binary && (
				<p className="card-note board-diff-note">
					Large diff: {rows} lines. Open it to show them.
				</p>
			)}
		</details>
	);
}

/**
 * The files of a diff, each one collapsible. Past the first
 * `diffShownLines` lines the rest waits behind a button, so a long diff does
 * not hold the card up.
 */
function DiffFiles({ files }: { files: BoardDiffFile[] }) {
	// Whether each file is open, by its key, where someone chose.
	const [opened, setOpened] = useState<Map<string, boolean>>(new Map());
	const [all, setAll] = useState(false);
	// The files that fit in the first lines shown; at least one.
	let budget: number = BOARD_LIMITS.diffShownLines;
	let fits = 0;
	for (const file of files) {
		const rows = startsClosed(file) ? 0 : rowsOf(file);
		if (fits > 0 && rows > budget) break;
		budget -= rows;
		fits++;
	}
	const listed = keyed(files, (file) => `${file.oldPath ?? ""}>${file.path}`);
	const shown = all ? listed : listed.slice(0, fits);
	const rest = files.slice(fits).reduce((sum, file) => sum + rowsOf(file), 0);
	const isOpen = (file: BoardDiffFile, key: string) =>
		opened.get(key) ?? !startsClosed(file);
	const every = (open: boolean) =>
		setOpened(new Map(listed.map(({ key }) => [key, open])));
	return (
		<>
			<div className="board-diff-tools">
				<button
					type="button"
					className="button board-quiet"
					onClick={() => every(true)}
				>
					Expand all
				</button>
				<button
					type="button"
					className="button board-quiet"
					onClick={() => every(false)}
				>
					Collapse all
				</button>
			</div>
			<ul className="board-diff-files" aria-label="Files changed">
				{shown.map(({ key, item: file }) => (
					<li key={key}>
						<DiffFileView
							file={file}
							open={isOpen(file, key)}
							onToggle={(open) =>
								setOpened((current) => new Map(current).set(key, open))
							}
						/>
					</li>
				))}
			</ul>
			{!all && files.length > fits && (
				<button type="button" className="button" onClick={() => setAll(true)}>
					Show the rest of this diff ({plural(files.length - fits, "more file")}
					, {plural(rest, "line")})
				</button>
			)}
		</>
	);
}

/** Runs one change to the card, as the open card does for its other controls. */
type Run = (
	change: (current: BoardCard) => Promise<BoardCard>,
	fallback: string,
) => Promise<boolean>;

/**
 * A coding card's Code tab: its pull request, and the diff of its work as
 * whoever did it attached it. The diff is read when the tab is first shown,
 * and again when a newer one is attached.
 */
export function CardCode({
	card,
	active,
	busy,
	run,
	onTask,
}: {
	card: BoardCard;
	/** Whether the tab is showing: the diff is not read before it is. */
	active: boolean;
	busy: boolean;
	run: Run;
	/** The card was made a task again: this tab goes with its code. */
	onTask(): void;
}) {
	const code = card.code ?? { pr: null, diff: null };
	const pr = code.pr;
	const stats = code.diff;
	const [diff, setDiff] = useState<BoardCardDiff | null>(null);
	const [loadError, setLoadError] = useState("");
	const [attempt, setAttempt] = useState(0);
	const [linking, setLinking] = useState(false);
	const [link, setLink] = useState("");
	const [state, setState] = useState<string>("");
	const [linkError, setLinkError] = useState("");
	const [pasting, setPasting] = useState(false);
	const [pasted, setPasted] = useState("");
	const [confirming, setConfirming] = useState(false);
	const [copied, setCopied] = useState(false);
	const linkInput = useRef<HTMLInputElement>(null);
	useEffect(() => {
		if (linking) linkInput.current?.focus();
	}, [linking]);

	// The diff that is wanted: none, or the one attached last.
	const wanted = stats ? `${card.id}@${stats.updatedAt}` : null;
	const [readKey, setReadKey] = useState<string | null>(null);
	useEffect(() => {
		if (!active || !wanted || readKey === `${wanted}#${attempt}`) return;
		const controller = new AbortController();
		setLoadError("");
		fetchBoardCardDiff(card.id, controller.signal)
			.then((next) => {
				setDiff(next);
				// "Copied" was said of the diff before this one.
				setCopied(false);
				setReadKey(`${wanted}#${attempt}`);
			})
			.catch((cause) => {
				if (!controller.signal.aborted)
					setLoadError(errorText(cause, "Could not load the diff."));
			});
		return () => controller.abort();
	}, [active, wanted, readKey, attempt, card.id]);
	const current = wanted && diff?.stats.updatedAt === stats?.updatedAt;
	const files = useMemo(
		() => (current && diff ? parseBoardDiff(diff.diff) : []),
		[current, diff],
	);

	const change = (input: Omit<SetBoardCardCodeRequest, "expectedRevision">) =>
		run(
			(latest) =>
				setBoardCardCode(card.id, {
					expectedRevision: latest.revision,
					...input,
				}),
			"Could not change the card's code.",
		);
	const linkProblem = link.trim() ? boardPullRequestProblem(link) : null;

	return (
		<section aria-labelledby="board-code-heading" className="board-pane">
			<PaneHead
				id="board-code-heading"
				title="Code"
				action={
					!linking && (
						<button
							type="button"
							className="button board-quiet"
							disabled={busy}
							onClick={() => {
								setLink(pr?.url ?? "");
								setState(pr?.state ?? "");
								setLinkError("");
								setLinking(true);
							}}
						>
							<Icon name={pr ? "edit" : "pull"} />
							{pr ? "Edit link" : "Link pull request"}
						</button>
					)
				}
			>
				The pull request and the diff of this card's work, as attached by
				whoever did it.
			</PaneHead>

			{linking && (
				<form
					className="board-form board-pane-form"
					aria-label="Link the pull request"
					onSubmit={async (event) => {
						event.preventDefault();
						const problem = boardPullRequestProblem(link);
						if (problem) {
							setLinkError(problem);
							return;
						}
						if (
							await change({
								pr: link.trim(),
								prState: (state || null) as SetBoardCardCodeRequest["prState"],
							})
						)
							setLinking(false);
					}}
				>
					<div className="form-field">
						<label htmlFor="board-pr-link">Pull request link</label>
						<input
							ref={linkInput}
							id="board-pr-link"
							type="url"
							required
							maxLength={BOARD_LIMITS.prLength}
							placeholder="https://github.com/owner/repo/pull/123"
							value={link}
							aria-invalid={Boolean(linkProblem || linkError)}
							aria-describedby="board-pr-link-hint"
							onChange={(event) => {
								setLink(event.target.value);
								setLinkError("");
							}}
						/>
						<span id="board-pr-link-hint" className="field-hint">
							{linkError ||
								linkProblem ||
								"A github.com link shows its repository and number."}
						</span>
					</div>
					<div className="form-field">
						<label htmlFor="board-pr-state">State</label>
						<Dropdown
							id="board-pr-state"
							value={state}
							onValueChange={setState}
						>
							<option value="">Not given</option>
							{Object.entries(PR_STATES).map(([value, { label }]) => (
								<option key={value} value={value}>
									{label}
								</option>
							))}
						</Dropdown>
						<span className="field-hint">
							As you know it: the board does not check the pull request.
						</span>
					</div>
					<div className="form-actions">
						{pr && (
							<button
								type="button"
								className="button danger board-quiet"
								disabled={busy}
								onClick={async () => {
									if (await change({ pr: null })) setLinking(false);
								}}
							>
								Remove link
							</button>
						)}
						<button
							type="button"
							className="button"
							disabled={busy}
							onClick={() => setLinking(false)}
						>
							Cancel
						</button>
						<button type="submit" className="button primary" disabled={busy}>
							Save
						</button>
					</div>
				</form>
			)}

			{pr ? (
				<div className="board-run-card board-pr">
					<span className="board-glance-mark" aria-hidden="true">
						<Icon name="pull" />
					</span>
					<div className="board-pr-main">
						<div className="board-link-head">
							<p className="board-link-title">
								<a href={pr.url} target="_blank" rel="noopener noreferrer">
									{boardPullRequestName(pr)}
									<span className="visually-hidden"> (opens in a new tab)</span>
								</a>
							</p>
							{pr.state && (
								<span className={`board-state ${PR_STATES[pr.state].tone}`}>
									{PR_STATES[pr.state].label}
								</span>
							)}
						</div>
						<p className="card-note">
							{pr.state ? "State as reported by" : "Linked by"}{" "}
							<Who actor={pr.by} />{" "}
							<time dateTime={pr.at} title={dateTime(pr.at)}>
								{ago(pr.at, Date.now())}
							</time>
						</p>
					</div>
				</div>
			) : (
				!linking && (
					<p className="board-pr-none card-note">
						<Icon name="pull" />
						No pull request linked yet.
					</p>
				)
			)}

			{stats ? (
				<>
					<div className="board-diff-summary">
						<strong>{plural(stats.files, "file")} changed</strong>
						<DiffStat stats={stats} />
						<span>
							updated{" "}
							<time
								dateTime={stats.updatedAt}
								title={dateTime(stats.updatedAt)}
							>
								{ago(stats.updatedAt, Date.now())}
							</time>{" "}
							by <Who actor={stats.by} />
						</span>
						<span className="board-diff-actions">
							<button
								type="button"
								className="button board-quiet"
								disabled={!current || !diff}
								onClick={() => {
									if (!diff) return;
									void navigator.clipboard
										?.writeText(diff.diff)
										.then(() => setCopied(true))
										.catch(() => {});
								}}
							>
								{copied ? "Copied" : "Copy diff"}
							</button>
							{!pasting && (
								<button
									type="button"
									className="button board-quiet"
									disabled={busy}
									onClick={() => setPasting(true)}
								>
									Replace diff
								</button>
							)}
						</span>
					</div>
					{loadError ? (
						<div className="banner-error" role="alert">
							{loadError}{" "}
							<button
								type="button"
								className="button"
								onClick={() => setAttempt((at) => at + 1)}
							>
								Retry
							</button>
						</div>
					) : !current ? (
						<LoadingBanner compact>Loading the diff…</LoadingBanner>
					) : (
						// Keyed by the diff: a newer one starts with its own files open.
						<DiffFiles key={stats.updatedAt} files={files} />
					)}
				</>
			) : (
				!pasting && (
					<PaneEmpty icon="code">
						No diff yet. The agent working this card attaches one with
						board_code as the work goes on.{" "}
						<button
							type="button"
							className="button board-quiet"
							disabled={busy}
							onClick={() => setPasting(true)}
						>
							Paste a diff
						</button>
					</PaneEmpty>
				)
			)}

			{pasting && (
				<form
					className="board-form board-pane-form"
					aria-label="Attach a diff"
					onSubmit={async (event) => {
						event.preventDefault();
						if (await change({ diff: pasted })) {
							setPasting(false);
							setPasted("");
						}
					}}
				>
					<div className="form-field">
						<label htmlFor="board-diff-text">Diff</label>
						<textarea
							id="board-diff-text"
							className="board-diff-input"
							rows={10}
							required
							spellCheck={false}
							maxLength={BOARD_LIMITS.diffLength}
							placeholder="diff --git a/… b/…"
							value={pasted}
							onChange={(event) => setPasted(event.target.value)}
						/>
						<span className="field-hint">
							A unified diff, as git diff prints it. It replaces the one
							attached.
						</span>
					</div>
					<div className="form-actions">
						<button
							type="button"
							className="button"
							disabled={busy}
							onClick={() => setPasting(false)}
						>
							Cancel
						</button>
						<button type="submit" className="button primary" disabled={busy}>
							Attach diff
						</button>
					</div>
				</form>
			)}

			<div className="board-delete board-code-kind">
				{confirming ? (
					<>
						<span>
							Make {card.id} a task? Its pull request link and diff are removed.
						</span>
						<button
							type="button"
							className="button danger"
							disabled={busy}
							onClick={async () => {
								const made = await change({ kind: "task" });
								setConfirming(false);
								if (made) onTask();
							}}
						>
							Make it a task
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
						className="button board-quiet"
						disabled={busy}
						onClick={() => {
							if (pr || stats) setConfirming(true);
							else
								void change({ kind: "task" }).then((made) => {
									if (made) onTask();
								});
						}}
					>
						Make this a generic task
					</button>
				)}
			</div>
		</section>
	);
}
