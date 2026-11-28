import {
	type AnswerBoardCardRequest,
	BOARD_COLUMN_ORDER,
	BOARD_LIMITS,
	type CreateBoardCardRequest,
	type MoveBoardCardRequest,
	type NoteBoardCardRequest,
	type UpdateBoardCardRequest,
} from "@autonomo.us/common";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { requestWorkspace, signedInMember } from "../auth/access.js";
import type { BoardCaller, BoardService } from "../board/service.js";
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
type CardParams = { card: string };

/** The board is for people in the dashboard: no API token holds its actions. */
const caller = (request: FastifyRequest): BoardCaller => {
	const member = signedInMember(request);
	const workspace = requestWorkspace(request);
	return {
		workspaceId: workspace.id,
		actor: { kind: "user", id: member.id, name: member.name || member.email },
		admin: workspace.role === "admin",
	};
};

export async function boardRoutes(
	server: FastifyInstance,
	{ board }: { board: BoardService },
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
}
