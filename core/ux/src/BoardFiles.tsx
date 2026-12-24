import {
	BOARD_FILE_LIMITS,
	type BoardFile,
	type BoardFileRef,
} from "@autonomo.us/common";
import {
	type ClipboardEvent,
	type DragEvent,
	type ReactNode,
	useEffect,
	useRef,
	useState,
} from "react";
import {
	deleteBoardFile,
	fetchBoardFileContent,
	uploadBoardFile,
} from "./api.js";
import { boardCardHash } from "./board-route.js";
import { ago, dateTime } from "./dashboard-format.js";
import { Icon } from "./Icons.js";
import { downloadBlob } from "./synapse-files.js";

const errorText = (cause: unknown, fallback: string) =>
	cause instanceof Error ? cause.message : fallback;

/** A file's size in the units people read: 812 B, 14 KB, 2.3 MB. */
export function fileSize(bytes: number): string {
	if (bytes < 1000) return `${bytes} B`;
	if (bytes < 999_500) return `${Math.round(bytes / 1000)} KB`;
	return `${Number((bytes / 1_000_000).toFixed(1))} MB`;
}

const carriesFiles = (transfer: DataTransfer | null) =>
	Array.from(transfer?.types ?? []).includes("Files");

/** The files in a drop. A folder is counted, since a browser cannot send it. */
function dropped(transfer: DataTransfer): { files: File[]; folders: number } {
	const items = Array.from(transfer.items ?? []).filter(
		(item) => item.kind === "file",
	);
	if (items.length === 0)
		return { files: Array.from(transfer.files), folders: 0 };
	const files: File[] = [];
	let folders = 0;
	for (const item of items) {
		if (item.webkitGetAsEntry?.()?.isDirectory) {
			folders++;
			continue;
		}
		const file = item.getAsFile();
		if (file) files.push(file);
	}
	return { files, folders };
}

/**
 * Lets a person drop files anywhere on an element. An element in it can take
 * the files first. The hook ignores a drag of other content, such as text.
 */
export function useFileDrop(
	onFiles: (files: File[], folders: number) => void,
	enabled = true,
) {
	const [over, setOver] = useState(false);
	return {
		over: over && enabled,
		handlers: {
			onDragOver(event: DragEvent<HTMLElement>) {
				if (!carriesFiles(event.dataTransfer)) return;
				// An element in this one takes them.
				if (event.defaultPrevented) return setOver(false);
				// Do this also when `enabled` is false. If not, the browser leaves
				// the dashboard and opens the file.
				event.preventDefault();
				event.dataTransfer.dropEffect = enabled ? "copy" : "none";
				setOver(true);
			},
			onDragLeave(event: DragEvent<HTMLElement>) {
				// A move to an element in this one does not leave it.
				if (!event.currentTarget.contains(event.relatedTarget as Node | null))
					setOver(false);
			},
			onDrop(event: DragEvent<HTMLElement>) {
				if (!carriesFiles(event.dataTransfer)) return;
				setOver(false);
				if (event.defaultPrevented) return;
				event.preventDefault();
				if (!enabled) return;
				const { files, folders } = dropped(event.dataTransfer);
				onFiles(files, folders);
			},
		},
	};
}

/** Covers an element while a person drags files on it. */
export function DropHint({ children }: { children: string }) {
	return (
		<div className="board-drop-hint" aria-hidden="true">
			<span>
				<Icon name="attach" />
				{children}
			</span>
		</div>
	);
}

/** A button that opens the file picker, for a person who does not drag. */
export function AttachButton({
	label = "Attach files",
	disabled,
	onFiles,
}: {
	label?: string;
	disabled?: boolean;
	onFiles(files: File[]): void;
}) {
	const input = useRef<HTMLInputElement>(null);
	return (
		<>
			<button
				type="button"
				className="button board-quiet"
				disabled={disabled}
				onClick={() => input.current?.click()}
			>
				<Icon name="attach" />
				{label}
			</button>
			<input
				ref={input}
				type="file"
				multiple
				hidden
				aria-label={label}
				onChange={(event) => {
					onFiles(Array.from(event.target.files ?? []));
					// Let the person choose the same file again.
					event.target.value = "";
				}}
			/>
		</>
	);
}

type Upload = {
	key: number;
	name: string;
	size: number;
	/** Set once the server has it. */
	file?: BoardFile;
	error?: string;
};

/** Why a file cannot be added, before it is sent. */
function refusal(file: File): string | null {
	if (file.size > BOARD_FILE_LIMITS.bytes)
		return `Larger than ${fileSize(BOARD_FILE_LIMITS.bytes)}.`;
	if (file.size === 0) return "This file is empty.";
	return null;
}

/**
 * The files that a person adds to a message or a card. The upload of each file
 * starts immediately. With `card`, an uploaded file is on the card and leaves
 * this list. Without it, the file stays here until the person sends the message.
 */
export function useUploads({
	card,
	onAdded,
}: {
	card?: string;
	onAdded?(): void;
} = {}) {
	const [uploads, setUploads] = useState<Upload[]>([]);
	const [problem, setProblem] = useState("");
	const next = useRef(0);
	const active = useRef(new Map<number, AbortController>());
	useEffect(() => {
		const waiting = active.current;
		return () => {
			for (const controller of waiting.values()) controller.abort();
		};
	}, []);

	const add = (files: File[], folders = 0) => {
		const room = card
			? files.length
			: Math.max(0, BOARD_FILE_LIMITS.perMessage - uploads.length);
		setProblem(
			folders > 0
				? "A folder cannot be added. Drop the files in it."
				: files.length > room
					? `A message carries at most ${BOARD_FILE_LIMITS.perMessage} files.`
					: "",
		);
		const added = files.slice(0, room).map((file) => ({
			file,
			upload: {
				key: ++next.current,
				name: file.name,
				size: file.size,
				error: refusal(file) ?? undefined,
			} satisfies Upload,
		}));
		if (added.length === 0) return;
		setUploads((all) => [...all, ...added.map(({ upload }) => upload)]);
		// The person can remove a file before its upload starts.
		for (const { upload } of added)
			if (!upload.error) active.current.set(upload.key, new AbortController());
		void (async () => {
			// Send one at a time, because the server holds each one in memory.
			for (const { file, upload } of added) {
				const { key } = upload;
				const controller = active.current.get(key);
				if (!controller || controller.signal.aborted) continue;
				try {
					const kept = await uploadBoardFile(file, {
						card,
						signal: controller.signal,
					});
					setUploads((all) =>
						card
							? all.filter((item) => item.key !== key)
							: all.map((item) =>
									item.key === key ? { ...item, file: kept } : item,
								),
					);
					onAdded?.();
				} catch (cause) {
					if (!controller.signal.aborted)
						setUploads((all) =>
							all.map((item) =>
								item.key === key
									? { ...item, error: errorText(cause, "Could not add it.") }
									: item,
							),
						);
				} finally {
					active.current.delete(key);
				}
			}
		})();
	};
	const remove = (upload: Upload) => {
		active.current.get(upload.key)?.abort();
		active.current.delete(upload.key);
		setUploads((all) => all.filter((item) => item.key !== upload.key));
		setProblem("");
		// If this fails, the server deletes the file after 24 hours.
		if (upload.file) void deleteBoardFile(upload.file.id).catch(() => {});
	};
	return {
		uploads,
		problem,
		add,
		remove,
		/** Adds the files in a paste. A paste of text does not change. */
		paste(event: ClipboardEvent) {
			const files = Array.from(event.clipboardData.files);
			if (files.length === 0) return;
			event.preventDefault();
			add(files);
		},
		clear() {
			setUploads([]);
			setProblem("");
		},
		ids: uploads.flatMap(({ file }) => (file ? [file.id] : [])),
		/** An upload is not complete. A message sent now does not have its file. */
		sending: uploads.some(({ file, error }) => !file && !error),
	};
}
export type Uploads = ReturnType<typeof useUploads>;

/** The files that a person adds: the status of each, and a remove button. */
export function UploadList({
	uploads,
	disabled,
}: {
	uploads: Uploads;
	/** True while the message with these files is on its way. */
	disabled?: boolean;
}) {
	return (
		<>
			{uploads.uploads.length > 0 && (
				<ul className="board-files" aria-label="Files to add">
					{uploads.uploads.map((upload) => (
						<li
							key={upload.key}
							className={`board-file${upload.error ? " failed" : ""}`}
						>
							<Icon name="file" />
							<span className="board-file-text">
								<span className="board-file-name">{upload.name}</span>
								<span className="board-file-facts">
									{upload.error ??
										(upload.file ? fileSize(upload.size) : "Uploading…")}
								</span>
							</span>
							<button
								type="button"
								className="icon-button"
								aria-label={`Remove ${upload.name}`}
								disabled={disabled}
								onClick={() => uploads.remove(upload)}
							>
								<Icon name="close" />
							</button>
						</li>
					))}
				</ul>
			)}
			<p className="board-files-problem" role="status">
				{uploads.problem ||
					(uploads.uploads.some((upload) => upload.error)
						? "Files marked in red are not added."
						: "")}
			</p>
		</>
	);
}

/** A small image of a file. It loads when it is near the visible area. */
function FilePicture({ file }: { file: BoardFileRef }) {
	const [url, setUrl] = useState<string | null>(null);
	const [near, setNear] = useState(false);
	const holder = useRef<HTMLSpanElement>(null);
	useEffect(() => {
		if (!holder.current || typeof IntersectionObserver === "undefined") return;
		const observer = new IntersectionObserver(
			([entry]) => {
				if (entry.isIntersecting) setNear(true);
			},
			{ rootMargin: "200px" },
		);
		observer.observe(holder.current);
		return () => observer.disconnect();
	}, []);
	useEffect(() => {
		if (!near) return;
		const controller = new AbortController();
		let made: string | null = null;
		fetchBoardFileContent(file.id, controller.signal)
			.then((blob) => {
				if (controller.signal.aborted) return;
				made = URL.createObjectURL(blob);
				setUrl(made);
			})
			// If this fails, the file still has its name and its button.
			.catch(() => {});
		return () => {
			controller.abort();
			if (made) URL.revokeObjectURL(made);
		};
	}, [near, file.id]);
	return (
		<span ref={holder} className="board-file-picture">
			{url ? <img src={url} alt="" /> : <Icon name="file" />}
		</span>
	);
}

/** One file. A click on its name downloads it. */
function FileItem({
	file,
	facts,
	onRemove,
}: {
	file: BoardFileRef;
	facts?: ReactNode;
	onRemove?(): Promise<void>;
}) {
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState("");
	const run = async (action: () => Promise<void>, fallback: string) => {
		setBusy(true);
		setError("");
		try {
			await action();
		} catch (cause) {
			setError(errorText(cause, fallback));
		} finally {
			setBusy(false);
		}
	};
	return (
		<li className={`board-file${error ? " failed" : ""}`}>
			{file.kind === "image" ? (
				<FilePicture file={file} />
			) : (
				<Icon name="file" />
			)}
			<span className="board-file-text">
				<button
					type="button"
					className="link-button board-file-name"
					aria-label={`Download ${file.name}`}
					title={file.name}
					disabled={busy}
					onClick={() =>
						void run(
							async () =>
								downloadBlob(await fetchBoardFileContent(file.id), file.name),
							"Could not download it.",
						)
					}
				>
					{file.name}
				</button>
				<span className="board-file-facts" role={error ? "alert" : undefined}>
					{error || (
						<>
							{fileSize(file.size)}
							{facts}
						</>
					)}
				</span>
			</span>
			{onRemove && (
				<button
					type="button"
					className="icon-button"
					aria-label={`Remove ${file.name}`}
					disabled={busy}
					onClick={() => void run(onRemove, "Could not remove it.")}
				>
					<Icon name="close" />
				</button>
			)}
		</li>
	);
}

/** The files a message carries. */
export function MessageFiles({ files }: { files: BoardFileRef[] }) {
	return (
		<ul className="board-files" aria-label="Files">
			{files.map((file) => (
				<FileItem key={file.id} file={file} />
			))}
		</ul>
	);
}

/**
 * The files on a card and in its threads. The open card takes the files that a
 * person drops, and this section shows them.
 */
export function CardFiles({
	workspace,
	card,
	files,
	uploads,
	canRemove,
	onRemoved,
}: {
	workspace: string;
	card: string;
	/** Latest first; null until they are read. */
	files: BoardFile[] | null;
	uploads: Uploads;
	/** Whether this person can remove a file from the card. */
	canRemove(file: BoardFile): boolean;
	onRemoved(): Promise<void>;
}) {
	const now = Date.now();
	return (
		<section className="board-card-files" aria-labelledby="board-files-heading">
			<div className="section-heading">
				<h3 id="board-files-heading">Files</h3>
				<AttachButton label="Add files" onFiles={uploads.add} />
			</div>
			<UploadList uploads={uploads} />
			{files && files.length > 0 ? (
				<ul className="board-files" aria-label={`Files on ${card}`}>
					{files.map((file) => (
						<FileItem
							key={file.id}
							file={file}
							facts={
								<>
									{" · "}
									{file.by.name}{" "}
									<time dateTime={file.at} title={dateTime(file.at)}>
										{ago(file.at, now)}
									</time>
									{file.threadId && (
										<>
											{" · "}
											<a
												href={boardCardHash(
													workspace,
													card,
													"threads",
													file.threadId,
												)}
											>
												{file.threadId}
											</a>
										</>
									)}
								</>
							}
							onRemove={
								!file.threadId && canRemove(file)
									? async () => {
											await deleteBoardFile(file.id);
											await onRemoved();
										}
									: undefined
							}
						/>
					))}
				</ul>
			) : (
				files &&
				uploads.uploads.length === 0 && (
					<p className="card-note board-files-empty">
						Drop files on this card. Everyone who reads it can open them, and so
						can its agent.
					</p>
				)
			)}
		</section>
	);
}
