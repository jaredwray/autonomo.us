import type {
	Board,
	BoardAssignee,
	BoardCard,
	BoardCardSummary,
	TeamMember,
	WorkspaceAccess,
} from "@autonomo.us/common";
import { useCallback, useEffect, useRef, useState } from "react";
import { fetchBoard, fetchBoardAssignees } from "./api.js";
import { BoardCards } from "./BoardCards.js";
import { boardRoute } from "./board-route.js";
import { DecisionPage } from "./DecisionCase.js";
import { LoadingBanner } from "./LoadingBanner.js";
import { LoopPage } from "./LoopPage.js";
import "./board.css";
import "./loops.css";

const DEFAULT_REFRESH_MS = 5000;
let refreshMs = DEFAULT_REFRESH_MS;
/** How often an open board reads the cards again. Tests shorten it; null restores it. */
export function setBoardRefreshMs(value: number | null) {
	refreshMs = value ?? DEFAULT_REFRESH_MS;
}

const errorText = (cause: unknown, fallback: string) =>
	cause instanceof Error ? cause.message : fallback;
const summaryOf = ({
	brief: _brief,
	activity: _activity,
	activityOmitted: _omitted,
	...summary
}: BoardCard): BoardCardSummary => summary;

export function BoardView({
	user,
	workspace,
	route,
}: {
	user: TeamMember;
	workspace: WorkspaceAccess;
	/** What follows `/board` in the address: `/B-12`, `/loops/…`, `/decisions/…`. */
	route: string;
}) {
	const [board, setBoard] = useState<Board | null>(null);
	const [error, setError] = useState("");
	const [assignees, setAssignees] = useState<BoardAssignee[]>([]);
	const place = boardRoute(route);
	const loopsOn = workspace.features?.loops === true;

	// A read that started before a change here would show the card as it was:
	// only the latest read, started after the latest change, is shown.
	const reads = useRef(0);
	const load = useCallback(async () => {
		const read = ++reads.current;
		try {
			const next = await fetchBoard();
			if (read !== reads.current) return;
			setBoard(next);
			setError("");
		} catch (cause) {
			if (read === reads.current)
				setError(errorText(cause, "Could not load the board."));
		}
	}, []);
	useEffect(() => {
		void load();
		const refresh = () => {
			if (!document.hidden) void load();
		};
		const timer = window.setInterval(refresh, refreshMs);
		window.addEventListener("focus", refresh);
		return () => {
			reads.current++;
			window.clearInterval(timer);
			window.removeEventListener("focus", refresh);
		};
	}, [load]);
	const loadAssignees = useCallback(() => {
		fetchBoardAssignees()
			.then((result) => setAssignees(result.assignees))
			.catch(() => {});
	}, []);
	useEffect(loadAssignees, [loadAssignees]);
	const reload = useCallback(() => void load(), [load]);

	/** Shows a card as a change just left it, ahead of the next read. */
	const show = useCallback((card: BoardCard) => {
		reads.current++;
		setBoard((current) => {
			if (!current) return current;
			// A changed card comes back without its thread count: the one the
			// board last read stands until it reads again.
			const openThreads = current.cards.find(
				(item) => item.id === card.id,
			)?.openThreads;
			return {
				...current,
				cards: [
					...current.cards.filter((item) => item.id !== card.id),
					{ ...(openThreads ? { openThreads } : {}), ...summaryOf(card) },
				],
			};
		});
	}, []);
	const remove = useCallback((id: string) => {
		reads.current++;
		setBoard(
			(current) =>
				current && {
					...current,
					cards: current.cards.filter((card) => card.id !== id),
				},
		);
	}, []);

	// A loop, while loops are on, and a decision each open on their own page,
	// with the way back to the board.
	if (place.loop && loopsOn)
		return (
			<LoopPage workspace={workspace} route={place.loop} userId={user.id} />
		);
	if (place.decision)
		return <DecisionPage workspace={workspace} id={place.decision} />;

	return (
		<div className="dashboard board-view">
			<header className="dashboard-header">
				<div>
					<h1>Board</h1>
					<p className="page-description">
						Work for {workspace.name}'s people and agents. An agent takes a card
						it is given, asks here when it is stuck, talks in threads, and hands
						the card over for review.
					</p>
				</div>
			</header>
			{error && (
				<div className="banner-error" role="alert">
					{error}
				</div>
			)}
			{board === null ? (
				!error && <LoadingBanner compact>Loading the board…</LoadingBanner>
			) : (
				<BoardCards
					user={user}
					workspace={workspace}
					board={board}
					openId={place.card}
					openTab={place.cardTab}
					openThread={place.cardThread}
					assignees={assignees}
					refreshMs={refreshMs}
					onAssignees={loadAssignees}
					onError={setError}
					onChanged={show}
					onDeleted={remove}
					onThreadsChanged={reload}
					reload={reload}
				/>
			)}
		</div>
	);
}
