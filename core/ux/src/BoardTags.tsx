import { BOARD_LIMITS, boardTag, boardTagProblem } from "@autonomo.us/common";
import { type KeyboardEvent, useState } from "react";
import { Icon } from "./Icons.js";

/**
 * A card's tags on its tile. With `onPick`, each is a button that filters the
 * board to it; `picked` is the tag the board is filtered to.
 */
export function TagList({
	tags,
	picked,
	onPick,
}: {
	tags: readonly string[] | undefined;
	picked?: string;
	onPick?(tag: string): void;
}) {
	if (!tags?.length) return null;
	return (
		<ul className="board-labels" aria-label="Tags">
			{tags.map((tag) => (
				<li key={tag}>
					{onPick ? (
						<button
							type="button"
							className={`board-label${picked === tag ? " on" : ""}`}
							aria-pressed={picked === tag}
							title={
								picked === tag
									? "Show every tag"
									: `Show only cards tagged ${tag}`
							}
							onClick={() => onPick(tag)}
						>
							{tag}
						</button>
					) : (
						<span className="board-label">{tag}</span>
					)}
				</li>
			))}
		</ul>
	);
}

/**
 * Tags as removable chips, and a field that adds one on Enter or a comma.
 * `suggestions` are the tags in use on the board, offered as the field is
 * typed in.
 */
export function TagInput({
	id,
	tags,
	suggestions = [],
	disabled,
	onChange,
}: {
	id: string;
	tags: readonly string[];
	suggestions?: readonly string[];
	disabled?: boolean;
	onChange(tags: string[]): void;
}) {
	const [draft, setDraft] = useState("");
	const [problem, setProblem] = useState("");
	const full = tags.length >= BOARD_LIMITS.tags;
	/** Adds what was typed; false when it cannot be a tag. */
	const add = (value: string) => {
		const tag = boardTag(value);
		if (!tag) return true;
		const why =
			boardTagProblem(tag) ??
			(tags.includes(tag) || !full
				? null
				: `A card has at most ${BOARD_LIMITS.tags} tags.`);
		if (why) {
			setProblem(why);
			return false;
		}
		setProblem("");
		setDraft("");
		if (!tags.includes(tag)) onChange([...tags, tag]);
		return true;
	};
	const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
		if (event.key === "Enter" || event.key === ",") {
			event.preventDefault();
			add(draft);
		} else if (event.key === "Backspace" && !draft && tags.length) {
			onChange(tags.slice(0, -1));
		}
	};
	const listId = `${id}-suggestions`;
	const offered = suggestions.filter((tag) => !tags.includes(tag));
	return (
		<div className="board-tag-input">
			{tags.length > 0 && (
				<ul className="board-labels">
					{tags.map((tag) => (
						<li key={tag} className="board-label">
							{tag}
							<button
								type="button"
								className="board-label-remove"
								aria-label={`Remove tag ${tag}`}
								disabled={disabled}
								// The field keeps its focus, so what is typed there is not
								// added and saved first, which would leave this click unheard.
								onMouseDown={(event) => event.preventDefault()}
								onClick={() => onChange(tags.filter((item) => item !== tag))}
							>
								<Icon name="close" />
							</button>
						</li>
					))}
				</ul>
			)}
			<input
				id={id}
				value={draft}
				// Read-only while a change is saved, so the field keeps its focus.
				readOnly={disabled}
				disabled={full}
				maxLength={BOARD_LIMITS.tagLength}
				placeholder={full ? "This card has all the tags it can" : "Add a tag"}
				list={offered.length ? listId : undefined}
				aria-invalid={problem ? true : undefined}
				onChange={(event) => {
					setProblem("");
					// A value picked from the suggestions arrives whole.
					const value = event.target.value;
					if (value.endsWith(",")) add(value.slice(0, -1));
					else setDraft(value);
				}}
				onKeyDown={onKeyDown}
				onBlur={() => {
					if (draft) add(draft);
				}}
			/>
			{offered.length > 0 && (
				<datalist id={listId}>
					{offered.map((tag) => (
						<option key={tag} value={tag} />
					))}
				</datalist>
			)}
			{problem && (
				<span className="board-tag-problem" role="alert">
					{problem}
				</span>
			)}
		</div>
	);
}

/** Every tag on the board's cards, by name. */
export function boardTagsInUse(
	cards: readonly { tags?: readonly string[] }[],
): string[] {
	const tags = new Set<string>();
	for (const card of cards) for (const tag of card.tags ?? []) tags.add(tag);
	return [...tags].sort((a, b) => a.localeCompare(b));
}
