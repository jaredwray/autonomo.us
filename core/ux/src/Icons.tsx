export function Icon({
	name,
}: {
	name:
		| "dashboard"
		| "models"
		| "proxies"
		| "video"
		| "synapse"
		| "board"
		| "organization"
		| "agents"
		| "admin"
		| "chevron"
		| "logout"
		| "collapse"
		| "expand"
		| "plus"
		| "minus"
		| "fit"
		| "fullscreen"
		| "exit-fullscreen"
		| "search"
		| "close"
		| "check"
		| "back"
		| "forward"
		| "overview"
		| "thread"
		| "decision"
		| "loop"
		| "reply"
		| "clock"
		| "edit"
		| "trash"
		| "code"
		| "pull"
		| "attach"
		| "file"
		| "download"
		| "bell";
}) {
	const paths = {
		bell: "M6 16V10a6 6 0 0 1 12 0v6l2 2H4z M10 21h4",
		check: "m5 12 4 4 10-10",
		back: "M19 12H5 M11 6l-6 6 6 6",
		forward: "m9 6 6 6-6 6",
		overview: "M5 4h14v16H5z M9 9h6 M9 13h6 M9 17h3",
		thread: "M4 5h16v11h-9l-5 4v-4H4z",
		decision:
			"M12 4v16 M8 20h8 M5 7h14 M5 7l-3 7a3 3 0 0 0 6 0z M19 7l-3 7a3 3 0 0 0 6 0z",
		loop: "M17 2l4 4-4 4 M3 11V9a3 3 0 0 1 3-3h15 M7 22l-4-4 4-4 M21 13v2a3 3 0 0 1-3 3H3",
		reply: "M10 8l-5 5 5 5 M5 13h9a5 5 0 0 1 5 5v1",
		clock: "M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18z M12 7v5l3 2",
		edit: "M4 20h4L19 9l-4-4L4 16z M13 7l4 4",
		trash: "M5 7h14 M10 7V4h4v3 M7 7l1 13h8l1-13",
		code: "m8 7-5 5 5 5 M16 7l5 5-5 5",
		pull: "M6 9a2.5 2.5 0 1 0 0-5 2.5 2.5 0 0 0 0 5z M6 20a2.5 2.5 0 1 0 0-5 2.5 2.5 0 0 0 0 5z M18 20a2.5 2.5 0 1 0 0-5 2.5 2.5 0 0 0 0 5z M6 9v6 M18 15V9a3 3 0 0 0-3-3h-3",
		attach:
			"M20 11.5l-8 8a5 5 0 0 1-7-7l8.5-8.5a3.3 3.3 0 0 1 4.7 4.7L9.8 17a1.6 1.6 0 0 1-2.3-2.3L15 7.3",
		file: "M6 3h8l5 5v13H6z M14 3v5h5",
		download: "M12 4v11 M7 11l5 5 5-5 M5 20h14",
		dashboard: "M3 3h7v7H3z M14 3h7v7h-7z M3 14h7v7H3z M14 14h7v7h-7z",
		models: "m12 3 9 5-9 5-9-5 9-5z M3 12l9 5 9-5 M3 16l9 5 9-5",
		proxies:
			"M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18z M3 12h18 M12 3c2.5 2.5 3.8 5.5 3.8 9s-1.3 6.5-3.8 9 M12 3C9.5 5.5 8.2 8.5 8.2 12s1.3 6.5 3.8 9",
		video: "M3 6h13v12H3z M16 10l5-3v10l-5-3",
		synapse:
			"M12 5v15 M12 5a3 3 0 0 0-5.6-1.5A3 3 0 0 0 4 7.5a3 3 0 0 0 .6 4.5A3 3 0 0 0 5 17a3 3 0 0 0 4 2.6A3 3 0 0 0 12 20 M12 5a3 3 0 0 1 5.6-1.5A3 3 0 0 1 20 7.5a3 3 0 0 1-.6 4.5A3 3 0 0 1 19 17a3 3 0 0 1-4 2.6A3 3 0 0 1 12 20 M7 9.5h5 M12 13.5h5",
		organization:
			"M9 2h6v5H9z M2 16h6v5H2z M16 16h6v5h-6z M12 7v5H5v4 M12 12h7v4",
		board: "M4 4h4v16H4z M10 4h4v10h-4z M16 4h4v13h-4z",
		agents:
			"M12 3v3 M5 6h14v14H5z M2 10v6 M22 10v6 M9 11h.01 M15 11h.01 M9 16h6",
		admin:
			"M10.3 3.2h3.4l.5 2.4 1.9 1.1 2.3-.8 1.7 2.9-1.8 1.6v2.2l1.8 1.6-1.7 2.9-2.3-.8-1.9 1.1-.5 2.4h-3.4l-.5-2.4-1.9-1.1-2.3.8-1.7-2.9 1.8-1.6v-2.2L3.9 8.8l1.7-2.9 2.3.8 1.9-1.1z M15 12a3 3 0 1 1-6 0 3 3 0 0 1 6 0",
		chevron: "M8 9l4-4 4 4 M8 15l4 4 4-4",
		logout:
			"M15 4h4a1 1 0 0 1 1 1v14a1 1 0 0 1-1 1h-4 M10 17l-5-5 5-5 M5 12h11",
		collapse: "M9 4H4v16h5 M15 7l-5 5 5 5 M10 12h11",
		expand: "M9 4H4v16h5 M16 7l5 5-5 5 M10 12h11",
		plus: "M12 5v14 M5 12h14",
		minus: "M5 12h14",
		fit: "M12 3v4 M12 17v4 M3 12h4 M17 12h4 M16 12a4 4 0 1 1-8 0 4 4 0 0 1 8 0",
		fullscreen: "M4 9V4h5 M20 9V4h-5 M4 15v5h5 M20 15v5h-5",
		"exit-fullscreen": "M9 4v5H4 M15 4v5h5 M9 20v-5H4 M15 20v-5h5",
		search: "M21 21l-5-5 M18 10a8 8 0 1 1-16 0 8 8 0 0 1 16 0",
		close: "m6 6 12 12 M6 18 18 6",
	};
	return (
		<svg
			aria-hidden="true"
			focusable="false"
			width="20"
			height="20"
			viewBox="0 0 24 24"
			fill="none"
			stroke="currentColor"
			strokeWidth="1.6"
			strokeLinecap="round"
			strokeLinejoin="round"
		>
			<path d={paths[name]} />
		</svg>
	);
}
