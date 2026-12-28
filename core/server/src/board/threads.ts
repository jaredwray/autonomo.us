import {
	type AgentWakeEvent,
	type AgentWakeThreadChange,
	BOARD_THREAD_LIMITS,
	type BoardActor,
	type BoardAssigneeRef,
	type BoardFileRef,
	type BoardMember,
	type BoardThread,
	type BoardThreadMessage,
	type BoardThreadSummary,
	type BoardThreads,
	boardCardNumber,
	boardMessageText,
	boardThreadId,
	boardThreadNumber,
	boardThreadPreview,
	type OpenBoardThreadRequest,
	type PostBoardThreadMessageRequest,
} from "@autonomo.us/common";
import type { BoardChange } from "../agent-webhooks/app-events.js";
import type { AgentNotice } from "../agent-webhooks/webhooks.js";
import type { TellPeople } from "../people/notifier.js";
import { ServiceError } from "../service-error.js";
import type { BoardDirectory } from "./directory.js";
import type { AgentOnCard, BoardCaller, BoardService } from "./service.js";
import {
	actorKey,
	type BoardThreadRepository,
	type StoredThread,
	type StoredThreadSummary,
} from "./thread-repository.js";

/**
 * Who is talking on the board. `readsAll`: a person, or an agent with
 * `board:read`, sees every thread. An agent without it sees only the threads
 * it is in and those on cards assigned to it.
 */
export type ThreadCaller = BoardCaller & { readsAll: boolean };
/** What the threads use to send and delete files. */
export type ThreadFileHooks = {
	/** Takes the files a message names; `undo` gives them back. */
	take(
		caller: ThreadCaller,
		ids: unknown,
		place: { cardId: string | null; threadId: string },
	): Promise<{ files: BoardFileRef[]; undo(): Promise<void> }>;
	deleteByCard(workspaceId: string, cardId: string): Promise<void>;
};
export type ThreadWakeEvent = Extract<
	AgentWakeEvent,
	{ type: "thread.mentioned" | "thread.changed" }
>;
export type BoardThreadsOptions = {
	/** Wakes a mentioned agent. The thread has already changed when it runs. */
	notify?(
		workspaceId: string,
		agentId: string,
		notice: AgentNotice,
	): Promise<void>;
	/** Reports every change to a thread. The thread has already changed when it runs. */
	changed?(workspaceId: string, change: BoardChange): Promise<void>;
	/** Tells the people of a thread. It never fails and never waits. */
	people?: TellPeople;
	now?: () => number;
};
export type ThreadListFilter = {
	card?: string;
	status?: "open" | "resolved" | "all";
	/** Only threads the caller is in. */
	mine?: boolean;
};
export type ThreadReadOptions = {
	/** Messages after this seq. Default: the caller's read cursor. */
	after?: number;
	limit?: number;
	/** Moves the caller's cursor to the last message returned. Default true. */
	mark?: boolean;
};

const L = BOARD_THREAD_LIMITS;
/** A post that lost a race with another is tried this often. */
const ATTEMPTS = 6;
const iso = (ms: number) => new Date(ms).toISOString();
const notFound = () =>
	new ServiceError("No such thread on this workspace's board.", 404);
const conflict = () =>
	new ServiceError("This thread changed. Read it again and retry.", 409);
const same = (
	a: { kind: string; id: string } | null | undefined,
	b: { kind: string; id: string } | null | undefined,
) => !!a && !!b && a.kind === b.kind && a.id === b.id;

function words(value: unknown, max: number, label: string, why: string) {
	if (typeof value !== "string" && value !== undefined && value !== null)
		throw new ServiceError(`${label} must be text.`);
	const text = typeof value === "string" ? value.trim() : "";
	if (text.length > max)
		throw new ServiceError(`${label} is at most ${max} characters.`);
	if (!text && why) throw new ServiceError(why);
	return text;
}

/**
 * The agent messages in a row at the end of the thread, since a person last
 * wrote in it or continued it.
 */
function agentTurns(thread: Pick<StoredThread, "messages" | "continuedSeq">) {
	let turns = 0;
	for (let i = thread.messages.length - 1; i >= 0; i--) {
		const message = thread.messages[i];
		if (message.seq <= thread.continuedSeq || message.by.kind !== "agent")
			break;
		turns++;
	}
	return turns;
}

const agentsOf = (thread: Pick<StoredThreadSummary, "participants">) =>
	thread.participants
		.filter((member) => member.kind === "agent")
		.map((member) => member.id);

/** Works out what a list shows from the messages, before a save. */
function settle(thread: StoredThread) {
	const last = thread.messages.at(-1) ?? null;
	thread.messageCount = last?.seq ?? 0;
	thread.lastMessage = last && {
		seq: last.seq,
		at: last.at,
		by: last.by,
		preview: boardThreadPreview(boardMessageText(last)),
	};
	thread.paused = agentTurns(thread) >= L.agentTurns;
	thread.participantKeys = thread.participants.map(actorKey);
}

export class BoardThreadsService {
	private readonly now: () => number;
	private files?: ThreadFileHooks;
	constructor(
		private readonly repository: BoardThreadRepository,
		private readonly board: Pick<
			BoardService,
			"read" | "assignments" | "agentsOn" | "readsEveryCard"
		>,
		private readonly directory: BoardDirectory,
		private readonly options: BoardThreadsOptions = {},
	) {
		this.now = options.now ?? Date.now;
	}

	/** Sets the files. They need this service first, to know who can read. */
	useFiles(files: ThreadFileHooks) {
		this.files = files;
	}

	/** The text of a message. It can be empty if the message has files. */
	private message(value: unknown, files: unknown, why: string) {
		return words(
			value,
			L.messageLength,
			"A message",
			Array.isArray(files) && files.length > 0 ? "" : why,
		);
	}

	/**
	 * Runs `save` with the files that a message names. If the service refuses
	 * the message, the files wait again. On a different error the message can be
	 * in the database, so its files stay.
	 */
	private async withFiles<T>(
		caller: ThreadCaller,
		ids: unknown,
		place: { cardId: string | null; threadId: string },
		save: (files: BoardFileRef[]) => Promise<T>,
	): Promise<T> {
		if (!this.files) return save([]);
		const { files, undo } = await this.files.take(caller, ids, place);
		try {
			return await save(files);
		} catch (error) {
			if (error instanceof ServiceError) await undo();
			throw error;
		}
	}

	private async load(workspaceId: string, id: unknown) {
		const number = typeof id === "string" ? boardThreadNumber(id) : null;
		const thread =
			number === null ? null : await this.repository.get(workspaceId, number);
		if (!thread) throw notFound();
		return thread;
	}

	/** The ids of the cards assigned to an agent that sees only its own. */
	private async ownCards(caller: ThreadCaller): Promise<Set<string> | null> {
		if (caller.readsAll) return null;
		const { cards } = await this.board.assignments(caller);
		return new Set(cards.map((card) => card.id));
	}

	private sees(
		caller: ThreadCaller,
		thread: StoredThreadSummary,
		own: Set<string> | null,
	) {
		return (
			own === null ||
			thread.participantKeys.includes(actorKey(caller.actor)) ||
			(thread.cardId !== null && own.has(thread.cardId))
		);
	}

	/** The thread, or 404 when the caller may not see it. */
	private async visible(caller: ThreadCaller, id: unknown) {
		const thread = await this.load(caller.workspaceId, id);
		if (!this.sees(caller, thread, await this.ownCards(caller)))
			throw notFound();
		return thread;
	}

	/** Whether the caller may read a thread, and so the files in it. */
	async canRead(caller: ThreadCaller, id: string): Promise<boolean> {
		const number = boardThreadNumber(id);
		const thread =
			number === null
				? null
				: await this.repository.get(caller.workspaceId, number);
		return (
			thread !== null && this.sees(caller, thread, await this.ownCards(caller))
		);
	}

	/** Who a message is for, checked against the workspace's directory. */
	private async mentions(
		caller: ThreadCaller,
		refs: unknown,
	): Promise<BoardMember[]> {
		if (refs === undefined || refs === null) return [];
		if (!Array.isArray(refs))
			throw new ServiceError("Mention is a list of people and agents.");
		const unique = new Map<string, BoardAssigneeRef>();
		for (const ref of refs as BoardAssigneeRef[]) {
			if (
				!ref ||
				(ref.kind !== "user" && ref.kind !== "agent") ||
				typeof ref.id !== "string" ||
				!ref.id
			)
				throw new ServiceError(
					'Mention people and agents as board_assignees lists them: "agent:<id>" or "user:<id>".',
				);
			if (!same(ref, caller.actor)) unique.set(actorKey(ref), ref);
		}
		if (unique.size > L.mentions)
			throw new ServiceError(
				`A message mentions at most ${L.mentions} people and agents.`,
			);
		const found: BoardMember[] = [];
		for (const ref of unique.values()) {
			const member = await this.directory.find(caller.workspaceId, ref);
			if (!member)
				throw new ServiceError(
					ref.kind === "agent"
						? "That agent is not an active agent of this workspace that uses MCP."
						: "That person is not a member of this workspace.",
				);
			if (!member.canTalk)
				throw new ServiceError(
					`${member.name} lacks the grants to talk in threads: MCP: Read, MCP: Call, and Board: Talk in threads.`,
				);
			found.push({ kind: member.kind, id: member.id, name: member.name });
		}
		return found;
	}

	/** Adds the author and the mentioned to the participants. */
	private join(
		thread: StoredThread,
		people: BoardActor[],
		mentioned: BoardMember[],
		seq: number,
	) {
		const add = (actor: BoardActor, mentionedSeq: number) => {
			if (actor.kind === "system") return;
			const at = thread.participants.find((p) => same(p, actor));
			if (at) {
				at.name = actor.name;
				at.mentionedSeq = Math.max(at.mentionedSeq, mentionedSeq);
				return;
			}
			if (thread.participants.length >= L.participants)
				throw new ServiceError(
					`A thread has at most ${L.participants} participants. Open a new thread.`,
					409,
				);
			thread.participants.push({
				kind: actor.kind,
				id: actor.id,
				name: actor.name,
				mentionedSeq,
			});
		};
		for (const actor of people) add(actor, 0);
		for (const actor of mentioned) add(actor, seq);
	}

	private async present(
		caller: ThreadCaller,
		threads: StoredThreadSummary[],
	): Promise<BoardThreadSummary[]> {
		const reader = actorKey(caller.actor);
		const cursors = await this.repository.cursors(
			caller.workspaceId,
			reader,
			threads.map((thread) => thread.number),
		);
		return threads.map(
			({
				workspaceId: _w,
				participantKeys: _p,
				continuedSeq: _c,
				...thread
			}) => {
				const cursor = cursors.get(thread.number) ?? 0;
				const me = thread.participants.find((p) => same(p, caller.actor));
				const unread = Math.max(0, thread.messageCount - cursor);
				return {
					...thread,
					unread,
					mentioned: unread > 0 && (me?.mentionedSeq ?? 0) > cursor,
				};
			},
		);
	}

	private async withMessages(
		caller: ThreadCaller,
		thread: StoredThread,
		messages: BoardThreadMessage[],
	): Promise<BoardThread> {
		const [summary] = await this.present(caller, [thread]);
		return { ...summary, messages };
	}

	/**
	 * Reports a change to the agents in the thread and those on its card,
	 * mentioned or not, and to those that follow the whole board.
	 * `mentions`: whom the change mentioned, who were told of that already.
	 * `onCard`: the agents on the card, for a card that is not there to ask.
	 */
	private async report(
		thread: StoredThreadSummary,
		change: AgentWakeThreadChange,
		by: BoardActor,
		mentions: BoardMember[] = [],
		onCard?: readonly AgentOnCard[],
	) {
		const { changed } = this.options;
		if (!changed) return;
		const { workspaceId, number, cardId } = thread;
		const inThread = agentsOf(thread);
		const agents = [
			...inThread.map((agentId) => ({ agentId, reader: false })),
			...(
				onCard ??
				(cardId
					? await this.board.agentsOn(workspaceId, cardId).catch(() => [])
					: [])
			).filter(({ agentId }) => !inThread.includes(agentId)),
		];
		const event = {
			type: "thread.changed" as const,
			at: thread.updatedAt,
			threadId: thread.id,
			cardId,
			subject: thread.subject,
			change,
			seq: thread.messageCount,
			by,
		};
		await changed(workspaceId, {
			key: `thread:changed:${workspaceId}:${number}:${change === "deleted" ? change : thread.revision}`,
			event,
			own: agents.map(({ agentId, reader }) => ({
				agentId,
				...(reader ? { event: { ...event, reader } } : {}),
				...(mentions.some((m) => m.kind === "agent" && m.id === agentId)
					? { asked: this.mentionKey(thread, thread.messageCount, agentId) }
					: {}),
			})),
		}).catch(() => {});
	}

	private mentionKey(
		thread: StoredThreadSummary,
		seq: number,
		agentId: string,
	) {
		return `thread:${thread.workspaceId}:${thread.number}:${seq}:${agentId}`;
	}

	private async notify(thread: StoredThread, message: BoardThreadMessage) {
		const { notify, people } = this.options;
		const mentioned = {
			type: "thread.mentioned" as const,
			at: message.at,
			threadId: thread.id,
			cardId: thread.cardId,
			subject: thread.subject,
			seq: message.seq,
			by: message.by,
		};
		const keyed = `${thread.workspaceId}:${thread.id}:${message.seq}`;
		people?.(
			thread.workspaceId,
			message.mentions.flatMap((m) => (m.kind === "user" ? [m.id] : [])),
			{ ...mentioned, key: `thread:mention:${keyed}` },
		);
		people?.(
			thread.workspaceId,
			thread.participants.flatMap((p) =>
				p.kind === "user" && !message.mentions.some((m) => same(m, p))
					? [p.id]
					: [],
			),
			{ ...mentioned, type: "thread.replied", key: `thread:reply:${keyed}` },
		);
		if (!notify) return;
		await Promise.all(
			message.mentions
				.filter((m) => m.kind === "agent" && !same(m, message.by))
				.map((m) =>
					notify(thread.workspaceId, m.id, {
						key: this.mentionKey(thread, message.seq, m.id),
						event: mentioned,
					}).catch(() => {}),
				),
		);
	}

	/** Refuses an agent's post when it must wait or has posted too much. */
	private paceAgent(caller: ThreadCaller, thread: StoredThread) {
		if (caller.actor.kind !== "agent") return;
		if (agentTurns(thread) >= L.agentTurns)
			throw new ServiceError(
				`A person must reply or continue this thread: it has ${L.agentTurns} agent messages in a row.`,
				429,
			);
		const since = this.now() - L.agentWindowMinutes * 60_000;
		const recent = thread.messages.filter(
			(m) => same(m.by, caller.actor) && Date.parse(m.at) > since,
		).length;
		if (recent >= L.agentMessagesPerWindow)
			throw new ServiceError(
				`You posted ${L.agentMessagesPerWindow} messages to this thread in the last ${L.agentWindowMinutes} minutes. Wait before you post again.`,
				429,
			);
	}

	async list(
		caller: ThreadCaller,
		filter: ThreadListFilter = {},
	): Promise<BoardThreads> {
		const status = filter.status ?? "open";
		const cardId = filter.card
			? (boardCardNumber(filter.card) ?? null)
			: undefined;
		if (cardId === null) return { threads: [] };
		const own = await this.ownCards(caller);
		const threads = await this.repository.list(caller.workspaceId, {
			...(status === "all" ? {} : { status }),
			...(cardId === undefined ? {} : { cardId: `B-${cardId}` }),
			...(filter.mine ? { participant: actorKey(caller.actor) } : {}),
		});
		return {
			threads: await this.present(
				caller,
				threads.filter((thread) => this.sees(caller, thread, own)),
			),
		};
	}

	/**
	 * Open threads with messages the caller has not read, among those it is in
	 * and those on the cards assigned to it: mentions first.
	 */
	async inbox(caller: ThreadCaller): Promise<BoardThreads> {
		const [open, { cards }] = await Promise.all([
			this.repository.list(caller.workspaceId, { status: "open" }, null),
			this.board.assignments(caller),
		]);
		const own = new Set(cards.map((card) => card.id));
		const shown = (
			await this.present(
				caller,
				open.filter((thread) => this.sees(caller, thread, own)),
			)
		).filter((thread) => thread.unread > 0);
		shown.sort(
			(a, b) =>
				Number(b.mentioned) - Number(a.mentioned) ||
				(b.lastMessage?.at ?? "").localeCompare(a.lastMessage?.at ?? ""),
		);
		return { threads: shown };
	}

	/** What the board shows: open threads, unread ones, and open ones per card. */
	async counts(caller: ThreadCaller) {
		const own = await this.ownCards(caller);
		const open = (
			await this.repository.list(caller.workspaceId, { status: "open" })
		).filter((thread) => this.sees(caller, thread, own));
		const perCard = new Map<string, number>();
		for (const thread of open)
			if (thread.cardId)
				perCard.set(thread.cardId, (perCard.get(thread.cardId) ?? 0) + 1);
		const mine = (await this.present(caller, open)).filter((thread) =>
			thread.participants.some((p) => same(p, caller.actor)),
		);
		return {
			open: open.length,
			unread: mine.filter((thread) => thread.unread > 0).length,
			perCard,
		};
	}

	async open(
		caller: ThreadCaller,
		input: OpenBoardThreadRequest,
	): Promise<BoardThread> {
		const subject = words(
			typeof input?.subject === "string"
				? input.subject.replace(/\s+/g, " ")
				: input?.subject,
			L.subjectLength,
			"A subject",
			"Give the thread a subject.",
		);
		const text = this.message(
			input.text,
			input.files,
			"Write the thread's first message.",
		);
		let cardId: string | null = null;
		if (input.card !== undefined && input.card !== null && input.card !== "") {
			const card = await this.board.read(
				caller,
				String(input.card),
				!caller.readsAll,
			);
			cardId = card.id;
		}
		const mentions = await this.mentions(caller, input.mention);
		const { workspaceId, actor } = caller;
		if ((await this.repository.countOpen(workspaceId, {})) >= L.openThreads)
			throw new ServiceError(
				`A board holds ${L.openThreads} open threads. Resolve some first.`,
				409,
			);
		if (
			cardId &&
			(await this.repository.countOpen(workspaceId, { cardId })) >=
				L.openPerCard
		)
			throw new ServiceError(
				`A card has at most ${L.openPerCard} open threads. Resolve some first.`,
				409,
			);
		if (
			actor.kind === "agent" &&
			(await this.repository.countOpen(workspaceId, {
				createdBy: actorKey(actor),
			})) >= L.openPerAgent
		)
			throw new ServiceError(
				`You have ${L.openPerAgent} open threads. Resolve some first.`,
				409,
			);
		const number = await this.repository.nextNumber(workspaceId);
		return this.withFiles(
			caller,
			input.files,
			{ cardId, threadId: boardThreadId(number) },
			(files) =>
				this.start(caller, { number, cardId, subject, text, mentions, files }),
		);
	}

	/** Keeps a new thread with its first message, and wakes the mentioned agents. */
	private async start(
		caller: ThreadCaller,
		{
			number,
			cardId,
			subject,
			text,
			mentions,
			files,
		}: {
			number: number;
			cardId: string | null;
			subject: string;
			text: string;
			mentions: BoardMember[];
			files: BoardFileRef[];
		},
	): Promise<BoardThread> {
		const { workspaceId, actor } = caller;
		const at = iso(this.now());
		const message: BoardThreadMessage = {
			seq: 1,
			at,
			by: actor,
			text,
			mentions,
			...(files.length ? { files } : {}),
		};
		const thread: StoredThread = {
			workspaceId,
			id: boardThreadId(number),
			number,
			cardId,
			subject,
			status: "open",
			createdBy: actor,
			createdAt: at,
			updatedAt: at,
			resolved: null,
			participants: [],
			participantKeys: [],
			messages: [message],
			messageCount: 0,
			lastMessage: null,
			paused: false,
			continuedSeq: 0,
			revision: 1,
		};
		this.join(thread, [actor], mentions, 1);
		settle(thread);
		if (!(await this.repository.insert(thread)))
			throw new Error(`Thread ${thread.id} was numbered twice.`);
		// The card may have been deleted, with its threads, since it was read
		// above: a thread that landed after that would be left about nothing.
		if (cardId) {
			const there = await this.board.read(caller, cardId).then(
				() => true,
				(error) => {
					if (error instanceof ServiceError && error.statusCode === 404)
						return false;
					throw error;
				},
			);
			if (!there) {
				await this.drop(workspaceId, cardId);
				throw new ServiceError("No such card on this workspace's board.", 404);
			}
		}
		await this.repository.markRead(workspaceId, actorKey(actor), number, 1);
		await this.notify(thread, message);
		await this.report(thread, "opened", actor, mentions);
		return this.withMessages(caller, thread, thread.messages);
	}

	/**
	 * Adds a message. Posts are numbered in order under the thread's revision,
	 * and a post that lost a race is tried again on the newer thread, so the
	 * caller names no revision. Returns the thread with the new message.
	 */
	async post(
		caller: ThreadCaller,
		id: string,
		input: PostBoardThreadMessageRequest,
	): Promise<BoardThread> {
		const text = this.message(input?.text, input?.files, "Write a message.");
		const replyTo =
			input.replyTo === undefined || input.replyTo === null
				? undefined
				: input.replyTo;
		if (
			replyTo !== undefined &&
			(!Number.isSafeInteger(replyTo) || replyTo < 1)
		)
			throw new ServiceError("replyTo is the seq of a message in the thread.");
		const mentions = await this.mentions(caller, input.mention);
		const { id: threadId, cardId } = await this.visible(caller, id);
		return this.withFiles(caller, input.files, { cardId, threadId }, (files) =>
			this.append(caller, threadId, { text, mentions, replyTo, files }),
		);
	}

	/** Adds one message to a thread. It tries again after a conflict. */
	private async append(
		caller: ThreadCaller,
		id: string,
		{
			text,
			mentions,
			replyTo,
			files,
		}: {
			text: string;
			mentions: BoardMember[];
			replyTo: number | undefined;
			files: BoardFileRef[];
		},
	): Promise<BoardThread> {
		for (let attempt = 0; attempt < ATTEMPTS; attempt++) {
			const thread = await this.load(caller.workspaceId, id);
			if (thread.status !== "open")
				throw new ServiceError(
					"This thread is resolved. Open a new thread, or ask a person to reopen it.",
					409,
				);
			if (thread.messageCount >= L.messages)
				throw new ServiceError(
					`A thread holds ${L.messages} messages. Resolve it and open a new one.`,
					409,
				);
			if (replyTo !== undefined && replyTo > thread.messageCount)
				throw new ServiceError(
					"replyTo is the seq of a message in the thread.",
				);
			this.paceAgent(caller, thread);
			const before = thread.revision;
			const seq = thread.messageCount + 1;
			const message: BoardThreadMessage = {
				seq,
				at: iso(this.now()),
				by: caller.actor,
				text,
				mentions,
				...(replyTo === undefined ? {} : { replyTo }),
				...(files.length ? { files } : {}),
			};
			thread.messages.push(message);
			this.join(thread, [caller.actor], mentions, seq);
			thread.updatedAt = message.at;
			thread.revision = before + 1;
			settle(thread);
			if (await this.repository.save(thread, before)) {
				// The poster has read its own message, but not messages it never
				// fetched: the cursor moves only when it was at the end.
				const reader = actorKey(caller.actor);
				const cursor =
					(
						await this.repository.cursors(caller.workspaceId, reader, [
							thread.number,
						])
					).get(thread.number) ?? 0;
				if (cursor >= seq - 1)
					await this.repository.markRead(
						caller.workspaceId,
						reader,
						thread.number,
						seq,
					);
				await this.notify(thread, message);
				await this.report(thread, "message", caller.actor, mentions);
				return this.withMessages(caller, thread, [message]);
			}
		}
		throw conflict();
	}

	/** The thread with its messages after `after` (default: the caller's cursor). */
	async read(
		caller: ThreadCaller,
		id: string,
		options: ThreadReadOptions = {},
	): Promise<BoardThread> {
		const thread = await this.visible(caller, id);
		const reader = actorKey(caller.actor);
		const after =
			options.after ??
			(
				await this.repository.cursors(caller.workspaceId, reader, [
					thread.number,
				])
			).get(thread.number) ??
			0;
		const limit = Math.min(
			Math.max(1, options.limit ?? L.readPage),
			L.messages,
		);
		const messages = thread.messages
			.filter((m) => m.seq > after)
			.slice(0, limit);
		const last = messages.at(-1);
		if (options.mark !== false && last)
			await this.repository.markRead(
				caller.workspaceId,
				reader,
				thread.number,
				last.seq,
			);
		return this.withMessages(caller, thread, messages);
	}

	/** Moves the caller's read cursor in a thread up to `seq`. */
	async markRead(caller: ThreadCaller, id: string, seq: unknown) {
		const thread = await this.visible(caller, id);
		if (typeof seq !== "number" || !Number.isSafeInteger(seq) || seq < 0)
			throw new ServiceError("seq is the seq of a message in the thread.");
		await this.repository.markRead(
			caller.workspaceId,
			actorKey(caller.actor),
			thread.number,
			Math.min(seq, thread.messageCount),
		);
	}

	/** Applies a change to a thread, retrying on a lost race. */
	private async change(
		caller: ThreadCaller,
		id: string,
		kind: AgentWakeThreadChange,
		apply: (thread: StoredThread) => boolean,
	): Promise<BoardThread> {
		await this.visible(caller, id);
		for (let attempt = 0; attempt < ATTEMPTS; attempt++) {
			const thread = await this.load(caller.workspaceId, id);
			const before = thread.revision;
			if (!apply(thread))
				return this.withMessages(caller, thread, thread.messages);
			thread.updatedAt = iso(this.now());
			thread.revision = before + 1;
			settle(thread);
			if (await this.repository.save(thread, before)) {
				await this.report(thread, kind, caller.actor);
				return this.withMessages(caller, thread, thread.messages);
			}
		}
		throw conflict();
	}

	/**
	 * Any person resolves a thread; an agent resolves one it opened or one on a
	 * card assigned to it.
	 */
	async resolve(caller: ThreadCaller, id: string, note?: unknown) {
		const text = words(note, L.messageLength, "A note", "");
		const assigned =
			caller.actor.kind === "agent"
				? new Set((await this.board.assignments(caller)).cards.map((c) => c.id))
				: null;
		return this.change(caller, id, "resolved", (thread) => {
			if (
				caller.actor.kind === "agent" &&
				!same(thread.createdBy, caller.actor) &&
				!(thread.cardId && assigned?.has(thread.cardId))
			)
				throw new ServiceError(
					"An agent resolves a thread it opened, or one on a card assigned to it.",
					403,
				);
			if (thread.status === "resolved")
				throw new ServiceError("This thread is already resolved.", 409);
			thread.status = "resolved";
			thread.resolved = {
				by: caller.actor,
				at: iso(this.now()),
				...(text ? { note: text } : {}),
			};
			return true;
		});
	}

	/** A person opens a resolved thread again. */
	async reopen(caller: ThreadCaller, id: string) {
		if (caller.actor.kind !== "user")
			throw new ServiceError("A person reopens a thread.", 403);
		return this.change(caller, id, "reopened", (thread) => {
			if (thread.status === "open")
				throw new ServiceError("This thread is open.", 409);
			thread.status = "open";
			thread.resolved = null;
			return true;
		});
	}

	/** A person lets agents post again in a thread that waits for a person. */
	async continue(caller: ThreadCaller, id: string) {
		if (caller.actor.kind !== "user")
			throw new ServiceError("A person continues a thread.", 403);
		return this.change(caller, id, "continued", (thread) => {
			if (thread.continuedSeq === thread.messageCount) return false;
			thread.continuedSeq = thread.messageCount;
			return true;
		});
	}

	/**
	 * Deletes a card's threads, and the files on the card and in them, with the
	 * card, which `by` deleted. Tells the agents it concerns of each thread:
	 * those in it, and `agents`, who were on the card.
	 */
	async deleteByCard(
		workspaceId: string,
		cardId: string,
		agents: readonly AgentOnCard[],
		by: BoardActor,
	) {
		// Only who is told depends on this: the threads go either way.
		const threads = await this.repository
			.list(workspaceId, { cardId }, null)
			.catch(() => []);
		await this.drop(workspaceId, cardId);
		const updatedAt = iso(this.now());
		// One at a time: each report changes the queues of the same webhooks, and
		// many at once would give up on some of them.
		for (const thread of threads)
			await this.report({ ...thread, updatedAt }, "deleted", by, [], agents);
	}

	/** The agents in the open threads on a card. */
	async agentsIn(workspaceId: string, cardId: string): Promise<string[]> {
		const threads = await this.repository.list(
			workspaceId,
			{ status: "open", cardId },
			null,
		);
		return [...new Set(threads.flatMap(agentsOf))];
	}

	/** Deletes a card's threads, and the files on the card and in them. */
	private async drop(workspaceId: string, cardId: string) {
		await this.repository.deleteByCard(workspaceId, cardId);
		await this.files?.deleteByCard(workspaceId, cardId);
	}

	/** Whether a message still waits for a person when they are told of it. */
	async messageUnread(
		workspaceId: string,
		userId: string,
		threadId: string,
		seq: number,
	): Promise<boolean> {
		const number = boardThreadNumber(threadId);
		const thread =
			number === null ? null : await this.repository.get(workspaceId, number);
		return (
			thread?.status === "open" &&
			(await this.cursorOf(thread, { kind: "user", id: userId })) < seq
		);
	}

	private async cursorOf(
		{ workspaceId, number }: StoredThreadSummary,
		actor: { kind: "user" | "agent"; id: string },
	): Promise<number> {
		const cursors = await this.repository.cursors(
			workspaceId,
			actorKey(actor),
			[number],
		);
		return cursors.get(number) ?? 0;
	}

	/** Whether a queued notice still says something true when it is sent. */
	async mayNotify(
		workspaceId: string,
		agentId: string,
		event: ThreadWakeEvent,
	): Promise<boolean> {
		const number = boardThreadNumber(event.threadId);
		const thread =
			number === null ? null : await this.repository.get(workspaceId, number);
		const agent = { kind: "agent" as const, id: agentId };
		if (event.type === "thread.changed" && event.change === "deleted")
			return (
				!thread &&
				// Nothing is left to say that it was on the card but its grant.
				(!event.reader ||
					(await this.board.readsEveryCard(workspaceId, agentId)))
			);
		if (!thread) return false;
		const inThread = thread.participants.some((p) => same(p, agent));
		if (event.type === "thread.mentioned") {
			if (thread.status !== "open" || !inThread) return false;
		} else {
			// Whoever follows the whole board may read any thread.
			if (
				event.scope === "own" &&
				!inThread &&
				!(
					thread.cardId &&
					(await this.board.agentsOn(workspaceId, thread.cardId)).some(
						(each) => each.agentId === agentId,
					)
				)
			)
				return false;
			if (event.change === "resolved") return thread.status === "resolved";
			if (event.change === "reopened" || event.change === "continued")
				return thread.status === "open";
		}
		const member = await this.directory.find(workspaceId, {
			kind: "agent",
			id: agentId,
		});
		if (!member?.canTalk) return false;
		return (await this.cursorOf(thread, agent)) < event.seq;
	}
}
