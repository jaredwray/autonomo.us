import {
	BOARD_THREAD_LIMITS,
	type BoardAssignee,
	type BoardAssigneeRef,
	type BoardThread,
} from "@autonomo.us/common";
import { useEffect, useRef, useState } from "react";
import { openBoardThread } from "./api.js";
import {
	AttachButton,
	DropHint,
	UploadList,
	useFileDrop,
	useUploads,
} from "./BoardFiles.js";
import { NotifyPicker } from "./BoardThreadPanel.js";

const errorText = (cause: unknown, fallback: string) =>
	cause instanceof Error ? cause.message : fallback;

/** Starting a thread on a card: a subject, the first message, whom to tell. */
export function NewThreadForm({
	assignees,
	card,
	onClose,
	onOpened,
}: {
	assignees: BoardAssignee[];
	/** The card it is about. */
	card: string;
	onClose(): void;
	onOpened(thread: BoardThread): void;
}) {
	const [subject, setSubject] = useState("");
	const [text, setText] = useState("");
	const [mention, setMention] = useState<BoardAssigneeRef[]>([]);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState("");
	const uploads = useUploads();
	const drop = useFileDrop(uploads.add, !busy);
	const input = useRef<HTMLInputElement>(null);
	useEffect(() => {
		input.current?.focus();
	}, []);
	const prefix = `board-thread-new-${card}`;
	return (
		<form
			className="board-form board-thread-new"
			aria-label={`New thread on ${card}`}
			{...drop.handlers}
			onSubmit={async (event) => {
				event.preventDefault();
				if (busy || uploads.sending) return;
				setBusy(true);
				setError("");
				try {
					onOpened(
						await openBoardThread({
							subject,
							text,
							card,
							...(uploads.ids.length ? { files: uploads.ids } : {}),
							...(mention.length ? { mention } : {}),
						}),
					);
				} catch (cause) {
					setError(errorText(cause, "Could not start the thread."));
					setBusy(false);
				}
			}}
		>
			{drop.over && <DropHint>Drop files to add them to the message</DropHint>}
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
					required={uploads.ids.length === 0}
					maxLength={BOARD_THREAD_LIMITS.messageLength}
					value={text}
					onChange={(event) => setText(event.target.value)}
					onPaste={uploads.paste}
				/>
				<UploadList uploads={uploads} disabled={busy} />
				<div>
					<AttachButton disabled={busy} onFiles={uploads.add} />
				</div>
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
				<button
					type="submit"
					className="button primary"
					disabled={busy || uploads.sending}
				>
					Start thread
				</button>
			</div>
		</form>
	);
}
