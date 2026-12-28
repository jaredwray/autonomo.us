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

/** A person's or an agent's mark alone, where the name is beside it or too many to name. */
export function Avatar({ actor, size }: { actor: BoardActor; size?: "large" }) {
	return (
		<span
			className={`board-avatar ${actor.kind}${size ? ` ${size}` : ""}`}
			aria-hidden="true"
		>
			{actor.name.slice(0, 1).toUpperCase()}
		</span>
	);
}

/**
 * The first few of a group as overlapping marks, with a count of the rest.
 * The names are read out, and shown on hover.
 */
export function AvatarStack({
	actors,
	max = 4,
}: {
	actors: BoardActor[];
	max?: number;
}) {
	if (actors.length === 0) return null;
	const names = actors.map((actor) => actor.name).join(", ");
	return (
		<span className="board-avatar-stack" title={names}>
			{actors.slice(0, max).map((actor) => (
				<Avatar key={`${actor.kind}:${actor.id}`} actor={actor} />
			))}
			{actors.length > max && (
				<span className="board-avatar more" aria-hidden="true">
					+{actors.length - max}
				</span>
			)}
			<span className="visually-hidden">{names}</span>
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

/**
 * Whether an agent hears of changes to the card it is given, below the
 * assignee dropdown. Nothing for a person, or where the gateway did not say.
 */
export function AssigneeHearing({
	assignees,
	assignee,
}: {
	assignees: BoardAssignee[];
	assignee: BoardMember | null;
}) {
	const agent =
		assignee?.kind === "agent" &&
		assignees.find(
			(option) => option.kind === "agent" && option.id === assignee.id,
		);
	if (!agent || !agent.wake) return null;
	const { name } = agent;
	return (
		<span className="field-hint">
			{agent.wake === "webhook"
				? `The webhook of ${name} is sent each change to this card.`
				: agent.wake === "listening"
					? `An MCP client of ${name} listens for its events.`
					: `Nothing wakes ${name} when this card changes: it finds changes when it next asks. In Admin, Agents, give it a webhook that is sent each change to its cards.`}
			{!agent.canTalk &&
				` ${name} lacks Board: Talk in threads, so it does not hear messages in threads.`}
		</span>
	);
}
