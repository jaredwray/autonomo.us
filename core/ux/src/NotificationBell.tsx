import type {
	PersonNotifications,
	ReadNotificationsRequest,
} from "@autonomo.us/common";
import { useCallback, useEffect, useRef, useState } from "react";
import { fetchNotifications, readNotifications } from "./api.js";
import { ago } from "./dashboard-format.js";
import { Icon } from "./Icons.js";

/** How often the sidebar looks for new notifications. */
export const notificationTimings = { intervalMs: 60_000 };

/**
 * A thread that is on no card has only the address of the board, which shows
 * much more: a visit there does not say that the person saw the thread.
 */
const isShown = (url: string) =>
	url === window.location.hash && !url.endsWith("/board");

/**
 * The person's own notifications, from each workspace they can open. A visit
 * to the page that a notification is about marks it as read, also when a
 * browser notification or a link led there.
 */
function useNotifications() {
	const [data, setData] = useState<PersonNotifications | null>(null);
	const [failed, setFailed] = useState(false);
	const sequence = useRef(0);
	/** Keeps the answer to the last request: an older one can come later. */
	const run = useCallback(async (request: Promise<PersonNotifications>) => {
		const mine = ++sequence.current;
		try {
			const answer = await request;
			if (mine !== sequence.current) return;
			setData(answer);
			setFailed(false);
		} catch {
			if (mine === sequence.current) setFailed(true);
		}
	}, []);
	const refresh = useCallback(() => run(fetchNotifications()), [run]);
	const read = useCallback(
		(which: ReadNotificationsRequest) => run(readNotifications(which)),
		[run],
	);
	useEffect(() => {
		const poll = () => {
			if (!document.hidden) void refresh();
		};
		poll();
		const timer = setInterval(poll, notificationTimings.intervalMs);
		document.addEventListener("visibilitychange", poll);
		return () => {
			sequence.current++;
			clearInterval(timer);
			document.removeEventListener("visibilitychange", poll);
		};
	}, [refresh]);
	useEffect(() => {
		const visit = () => {
			if (document.hidden) return;
			const ids = (data?.notifications ?? []).flatMap((each) =>
				!each.read && isShown(each.url) ? [each.id] : [],
			);
			if (ids.length) void read({ ids });
		};
		visit();
		window.addEventListener("hashchange", visit);
		return () => window.removeEventListener("hashchange", visit);
	}, [data, read]);
	return { data, failed, refresh, read };
}

/** The bell of the sidebar, and the list that it opens. */
export function NotificationBell({
	collapsed,
	workspaces,
}: {
	collapsed: boolean;
	workspaces: { id: string; name: string }[];
}) {
	const { data, failed, refresh, read } = useNotifications();
	const [open, setOpen] = useState(false);
	const root = useRef<HTMLDivElement>(null);
	useEffect(() => {
		if (!open) return;
		const dismiss = (event: PointerEvent) => {
			if (!root.current?.contains(event.target as Node)) setOpen(false);
		};
		const closeOnEscape = (event: KeyboardEvent) => {
			if (event.key !== "Escape") return;
			setOpen(false);
			if (root.current?.contains(document.activeElement))
				root.current.querySelector("button")?.focus();
		};
		document.addEventListener("pointerdown", dismiss);
		document.addEventListener("keydown", closeOnEscape);
		return () => {
			document.removeEventListener("pointerdown", dismiss);
			document.removeEventListener("keydown", closeOnEscape);
		};
	}, [open]);
	const unread = data?.unread ?? 0;
	const list = data?.notifications ?? [];
	const nameOf = (id: string) =>
		workspaces.length > 1
			? workspaces.find((workspace) => workspace.id === id)?.name
			: undefined;
	return (
		<div className="notices" ref={root}>
			<button
				type="button"
				className="nav-item"
				aria-label="Notifications"
				aria-expanded={open}
				aria-controls="notices-menu"
				aria-describedby={unread ? "notices-unread" : undefined}
				title={collapsed ? "Notifications" : undefined}
				onClick={() => {
					if (!open) void refresh();
					setOpen(!open);
				}}
			>
				<Icon name="bell" />
				<span className="sidebar-label">Notifications</span>
				{unread > 0 && (
					<span id="notices-unread" className="nav-attention approvals">
						{unread > 99 ? "99+" : unread}
						<span className="visually-hidden"> unread</span>
					</span>
				)}
			</button>
			{open && (
				<section
					className="notices-menu"
					id="notices-menu"
					aria-label="Recent notifications"
				>
					<header>
						<h2>Notifications</h2>
						{unread > 0 && list[0] && (
							<button
								type="button"
								onClick={() => void read({ upTo: list[0].at })}
							>
								Mark all as read
							</button>
						)}
					</header>
					{failed && (
						<p className="notices-note" role="alert">
							Notifications could not be loaded. Open this list again to retry.
						</p>
					)}
					{!data && !failed && <p className="notices-note">Loading…</p>}
					{data && !list.length && (
						<p className="notices-note">
							No notifications from the last 30 days.
						</p>
					)}
					{list.length > 0 && (
						<ul>
							{list.map((each) => (
								<li key={each.id}>
									<a
										href={each.url}
										className={each.read ? undefined : "unread"}
										onClick={() => {
											setOpen(false);
											if (!each.read) void read({ ids: [each.id] });
										}}
									>
										<strong>
											{each.title}
											{!each.read && (
												<span className="nav-attention dot">
													<span className="visually-hidden">Unread</span>
												</span>
											)}
										</strong>
										<span>{each.body}</span>
										<small>
											{[nameOf(each.workspaceId), ago(each.at)]
												.filter(Boolean)
												.join(" · ")}
										</small>
									</a>
								</li>
							))}
						</ul>
					)}
				</section>
			)}
		</div>
	);
}
