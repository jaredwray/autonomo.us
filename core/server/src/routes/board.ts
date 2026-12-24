import {
	type AnswerBoardCardRequest,
	type AskBoardCardDecisionRequest,
	BOARD_CARD_KINDS,
	BOARD_COLUMN_ORDER,
	BOARD_FILE_LIMITS,
	BOARD_LIMITS,
	BOARD_THREAD_LIMITS,
	type CreateBoardCardRequest,
	type MoveBoardCardRequest,
	type NoteBoardCardRequest,
	type OpenBoardThreadRequest,
	type PostBoardThreadMessageRequest,
	type ReadBoardThreadRequest,
	type ResolveBoardThreadRequest,
	type SetBoardCardCodeRequest,
	type UpdateBoardCardRequest,
} from "@autonomo.us/common";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { requestWorkspace, signedInMember } from "../auth/access.js";
import type { BoardCaller, BoardService } from "../board/service.js";
import type { BoardThreadsService, ThreadCaller } from "../board/threads.js";
import { agentRouteErrors } from "./agents.js";

const object = (properties: Record<string, unknown>, required: string[]) => ({
	type: "object",
	additionalProperties: false,
	properties,
	required,
});
const text = (maxLength: number) => ({ type: "string", maxLength });
const revision = { type: "integer", minimum: 1 };
const assignee = {
	anyOf: [
		object(
			{
				kind: { enum: ["user", "agent"] },
				id: { type: "string", minLength: 1, maxLength: 200 },
			},
			["kind", "id"],
		),
		{ type: "null" },
	],
};
/** Checked again by the board, which writes each tag as it keeps it. */
const tags = {
	type: "array",
	maxItems: BOARD_LIMITS.tags * 2,
	items: text(BOARD_LIMITS.tagLength * 2),
};
type CardParams = { card: string };
const kind = { enum: Object.keys(BOARD_CARD_KINDS) };
/**
 * A diff's characters as JSON sends them: each may take several bytes, and a
 * line end or a quote is escaped.
 */
const CODE_BODY_LIMIT = BOARD_LIMITS.diffLength * 6 + 16_384;
type ThreadParams = { thread: string };
const ref = object(
	{
		kind: { enum: ["user", "agent"] },
		id: { type: "string", minLength: 1, maxLength: 200 },
	},
	["kind", "id"],
);
const mention = {
	type: "array",
	maxItems: BOARD_THREAD_LIMITS.mentions * 2,
	items: ref,
};
/** Ids of files that the sender added. */
const files = {
	type: "array",
	maxItems: BOARD_FILE_LIMITS.perMessage,
	items: { type: "string", maxLength: 12 },
};

/** The board is for people in the dashboard: no API token holds its actions. */
export const caller = (request: FastifyRequest): BoardCaller => {
	const member = signedInMember(request);
	const workspace = requestWorkspace(request);
	return {
		workspaceId: workspace.id,
		actor: { kind: "user", id: member.id, name: member.name || member.email },
		admin: workspace.role === "admin",
	};
};

/** A person sees every thread. */
const talker = (request: FastifyRequest): ThreadCaller => ({
	...caller(request),
	readsAll: true,
});

export async function boardRoutes(
	server: FastifyInstance,
	{ board, threads }: { board: BoardService; threads?: BoardThreadsService },
) {
	agentRouteErrors(server);
	server.get("/board", (request) => board.board(caller(request)));
	server.get("/board/assignees", (request) => board.assignees(caller(request)));
	server.post<{ Body: CreateBoardCardRequest }>(
		"/board/cards",
		{
			schema: {
				body: object(
					{
						title: text(BOARD_LIMITS.titleLength * 2),
						brief: text(BOARD_LIMITS.briefLength * 2),
						assignee,
						kind,
						pr: text(BOARD_LIMITS.prLength * 2),
						tags,
					},
					["title"],
				),
			},
		},
		async (request, reply) =>
			reply.code(201).send(await board.create(caller(request), request.body)),
	);
	server.get<{ Params: CardParams }>("/board/cards/:card", (request) =>
		board.read(caller(request), request.params.card),
	);
	server.patch<{ Params: CardParams; Body: UpdateBoardCardRequest }>(
		"/board/cards/:card",
		{
			schema: {
				body: object(
					{
						expectedRevision: revision,
						title: text(BOARD_LIMITS.titleLength * 2),
						brief: text(BOARD_LIMITS.briefLength * 2),
						assignee,
						tags,
					},
					["expectedRevision"],
				),
			},
		},
		(request) =>
			board.update(caller(request), request.params.card, request.body),
	);
	server.delete<{ Params: CardParams }>(
		"/board/cards/:card",
		async (request, reply) => {
			await board.remove(caller(request), request.params.card);
			return reply.code(204).send();
		},
	);
	server.post<{ Params: CardParams; Body: MoveBoardCardRequest }>(
		"/board/cards/:card/move",
		{
			schema: {
				body: object(
					{
						expectedRevision: revision,
						column: { enum: BOARD_COLUMN_ORDER },
						note: text(BOARD_LIMITS.noteLength * 2),
					},
					["expectedRevision", "column"],
				),
			},
		},
		(request) => board.move(caller(request), request.params.card, request.body),
	);
	server.post<{ Params: CardParams; Body: AnswerBoardCardRequest }>(
		"/board/cards/:card/answer",
		{
			schema: {
				body: object(
					{
						expectedRevision: revision,
						answer: text(BOARD_LIMITS.noteLength * 2),
					},
					["expectedRevision", "answer"],
				),
			},
		},
		(request) =>
			board.answer(caller(request), request.params.card, request.body),
	);
	server.post<{ Params: CardParams; Body: NoteBoardCardRequest }>(
		"/board/cards/:card/notes",
		{
			schema: {
				body: object({ text: text(BOARD_LIMITS.noteLength * 2) }, ["text"]),
			},
		},
		(request) =>
			board.note(caller(request), request.params.card, request.body.text),
	);
	server.put<{ Params: CardParams; Body: SetBoardCardCodeRequest }>(
		"/board/cards/:card/code",
		{
			bodyLimit: CODE_BODY_LIMIT,
			schema: {
				body: object(
					{
						expectedRevision: revision,
						kind,
						// Each names null among its own types: a null offered to a
						// string alone would be coerced to "" and refused as a link.
						pr: {
							type: ["string", "null"],
							maxLength: BOARD_LIMITS.prLength * 2,
						},
						prState: { enum: ["open", "draft", "merged", "closed", null] },
						diff: {
							type: ["string", "null"],
							maxLength: BOARD_LIMITS.diffLength,
						},
					},
					[],
				),
			},
		},
		(request) => board.code(caller(request), request.params.card, request.body),
	);
	server.get<{ Params: CardParams }>("/board/cards/:card/diff", (request) =>
		board.diff(caller(request), request.params.card),
	);
	server.get<{ Params: CardParams }>(
		"/board/cards/:card/decisions",
		(request) => board.decisions(caller(request), request.params.card),
	);
	server.post<{ Params: CardParams; Body: AskBoardCardDecisionRequest }>(
		"/board/cards/:card/decisions",
		{
			schema: {
				body: object(
					{
						expectedRevision: revision,
						question: text(BOARD_LIMITS.decisionQuestionLength * 2),
						decisionKey: text(80),
						requesterPositionId: {
							type: "string",
							minLength: 1,
							maxLength: 200,
						},
						note: text(BOARD_LIMITS.caseNoteLength * 2),
					},
					["expectedRevision", "question"],
				),
			},
		},
		async (request, reply) =>
			reply
				.code(201)
				.send(
					await board.askDecision(
						caller(request),
						request.params.card,
						request.body,
					),
				),
	);
	server.get<{ Params: CardParams }>("/board/cards/:card/loops", (request) =>
		board.loopRuns(caller(request), request.params.card),
	);
	if (!threads) return;
	server.get<{
		Querystring: {
			card?: string;
			status?: "open" | "resolved" | "all";
			mine?: boolean;
		};
	}>(
		"/board/threads",
		{
			schema: {
				querystring: {
					type: "object",
					additionalProperties: false,
					properties: {
						card: { type: "string", maxLength: 12 },
						status: { enum: ["open", "resolved", "all"] },
						mine: { type: "boolean" },
					},
				},
			},
		},
		(request) =>
			threads.list(talker(request), {
				card: request.query.card,
				status: request.query.status,
				mine: request.query.mine,
			}),
	);
	server.post<{ Body: OpenBoardThreadRequest }>(
		"/board/threads",
		{
			schema: {
				body: object(
					{
						subject: text(BOARD_THREAD_LIMITS.subjectLength * 2),
						text: text(BOARD_THREAD_LIMITS.messageLength * 2),
						card: { type: "string", maxLength: 12 },
						mention,
						files,
					},
					["subject", "text"],
				),
			},
		},
		async (request, reply) =>
			reply.code(201).send(await threads.open(talker(request), request.body)),
	);
	server.get<{ Params: ThreadParams }>("/board/threads/:thread", (request) =>
		threads.read(talker(request), request.params.thread, {
			after: 0,
			limit: BOARD_THREAD_LIMITS.messages,
			mark: false,
		}),
	);
	server.post<{ Params: ThreadParams; Body: PostBoardThreadMessageRequest }>(
		"/board/threads/:thread/messages",
		{
			schema: {
				body: object(
					{
						text: text(BOARD_THREAD_LIMITS.messageLength * 2),
						mention,
						replyTo: { type: "integer", minimum: 1 },
						files,
					},
					["text"],
				),
			},
		},
		async (request) => {
			await threads.post(talker(request), request.params.thread, request.body);
			return threads.read(talker(request), request.params.thread, {
				after: 0,
				limit: BOARD_THREAD_LIMITS.messages,
				mark: false,
			});
		},
	);
	server.post<{ Params: ThreadParams; Body: ReadBoardThreadRequest }>(
		"/board/threads/:thread/read",
		{
			schema: {
				body: object({ seq: { type: "integer", minimum: 0 } }, ["seq"]),
			},
		},
		async (request, reply) => {
			await threads.markRead(
				talker(request),
				request.params.thread,
				request.body.seq,
			);
			return reply.code(204).send();
		},
	);
	server.post<{ Params: ThreadParams; Body: ResolveBoardThreadRequest }>(
		"/board/threads/:thread/resolve",
		{
			schema: {
				body: object({ note: text(BOARD_THREAD_LIMITS.messageLength * 2) }, []),
			},
		},
		(request) =>
			threads.resolve(
				talker(request),
				request.params.thread,
				request.body?.note,
			),
	);
	server.post<{ Params: ThreadParams }>(
		"/board/threads/:thread/reopen",
		(request) => threads.reopen(talker(request), request.params.thread),
	);
	server.post<{ Params: ThreadParams }>(
		"/board/threads/:thread/continue",
		(request) => threads.continue(talker(request), request.params.thread),
	);
}
