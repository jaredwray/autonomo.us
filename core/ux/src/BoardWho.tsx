import type {
	BoardActor,
	BoardAssignee,
	BoardAssigneeRef,
	BoardMember,
} from "@autonomo.us/common";

/** A person or an agent by name. An agent's mark is square, and it is tagged. */
export function Who({ actor }: { actor: BoardActor | null }) {
	if (!actor)
		return (
			<span className="board-who">
				<span className="board-avatar nobody" aria-hidden="true" />
				<span>Unassigned</span>
			</span>
		);
	return (
		<span className="board-who">
			<span className={`board-avatar ${actor.kind}`} aria-hidden="true">
				{actor.name.slice(0, 1).toUpperCase()}
			</span>
			<strong>{actor.name}</strong>
			{actor.kind === "agent" && <span className="board-tag">agent</span>}
			{actor.kind === "system" && <span className="board-tag">loop</span>}
		</span>
	);
}

/** An assignee as a dropdown value: `user:<id>`, `agent:<id>`, or "" for nobody. */
export const assigneeValue = (actor: BoardAssigneeRef | null) =>
	actor ? `${actor.kind}:${actor.id}` : "";
export function assigneeRef(value: string): BoardAssigneeRef | null {
	const split = value.indexOf(":");
	const kind = value.slice(0, split);
	return kind === "user" || kind === "agent"
		? { kind, id: value.slice(split + 1) }
		: null;
}

/**
 * The choices of an assignee dropdown: nobody, the workspace's people, then
 * its agents. An agent that lacks the grants to work a card is listed and
 * cannot be chosen, so it is clear why it is missing.
 */
export function assigneeOptions(
	assignees: BoardAssignee[],
	current: BoardMember | null = null,
) {
	const known =
		!current ||
		assignees.some(
			(option) => option.kind === current.kind && option.id === current.id,
		);
	return [
		<option key="" value="">
			Nobody
		</option>,
		// Someone who has since left the workspace still holds the card.
		...(known || !current
			? []
			: [
					<option key={assigneeValue(current)} value={assigneeValue(current)}>
						{current.name}
					</option>,
				]),
		...assignees.map((option) => (
			<option
				key={assigneeValue(option)}
				value={assigneeValue(option)}
				disabled={!option.canAct}
			>
				{option.kind === "agent"
					? `${option.name} (agent${option.canAct ? "" : ", needs the Board: Work cards grant"})`
					: option.name}
			</option>
		)),
	];
}
