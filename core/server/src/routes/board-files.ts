import { BOARD_FILE_LIMITS, type BoardFile } from "@autonomo.us/common";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { BoardFilesService, FileCaller } from "../board/files.js";
import { agentRouteErrors } from "./agents.js";
import { caller } from "./board.js";

/** A person reads every card and thread, and so every file on them. */
const reader = (request: FastifyRequest): FileCaller => ({
	...caller(request),
	readsAll: true,
	cards: true,
	talks: true,
});
type FileParams = { file: string };

/**
 * Sends a file as a download. A browser must not open it as a page, because
 * the origin of the gateway also serves the dashboard.
 */
function sendFile(reply: FastifyReply, file: BoardFile, data: Buffer) {
	const plain = file.name.replace(/[^\x20-\x7e]|["\\%]/g, "_");
	const encoded = encodeURIComponent(file.name).replace(
		/['()*]/g,
		(letter) => `%${letter.charCodeAt(0).toString(16).toUpperCase()}`,
	);
	return reply
		.header(
			"content-type",
			file.kind === "text" ? `${file.type}; charset=utf-8` : file.type,
		)
		.header(
			"content-disposition",
			`attachment; filename="${plain}"; filename*=UTF-8''${encoded}`,
		)
		.header("content-security-policy", "default-src 'none'; sandbox")
		.header("x-content-type-options", "nosniff")
		.header("cache-control", "private, no-store")
		.send(data);
}

/**
 * Files on the board, for the dashboard. The body of a request is one file.
 * The query has its name and type.
 */
export async function boardFileRoutes(
	server: FastifyInstance,
	{ files }: { files: BoardFilesService },
) {
	agentRouteErrors(server);
	server.addContentTypeParser(
		"application/octet-stream",
		{ parseAs: "buffer" },
		(_request, body, done) => done(null, body),
	);
	server.post<{
		Querystring: { name: string; type?: string; card?: string };
		Body: Buffer;
	}>(
		"/board/files",
		{
			bodyLimit: BOARD_FILE_LIMITS.bytes,
			schema: {
				querystring: {
					type: "object",
					additionalProperties: false,
					required: ["name"],
					properties: {
						name: { type: "string", maxLength: 1000 },
						type: { type: "string", maxLength: 200 },
						card: { type: "string", maxLength: 12 },
					},
				},
			},
		},
		async (request, reply) => {
			if (!Buffer.isBuffer(request.body))
				return reply.code(415).send({
					error: { message: "Send the file as application/octet-stream." },
				});
			return reply
				.code(201)
				.send(await files.add(reader(request), request.query, request.body));
		},
	);
	server.get<{ Params: { card: string } }>(
		"/board/cards/:card/files",
		(request) => files.ofCard(reader(request), request.params.card),
	);
	server.get<{ Params: FileParams }>(
		"/board/files/:file/content",
		async (request, reply) => {
			const { file, data } = await files.download(
				reader(request),
				request.params.file,
			);
			return sendFile(reply, file, data);
		},
	);
	server.delete<{ Params: FileParams }>(
		"/board/files/:file",
		async (request, reply) => {
			await files.remove(reader(request), request.params.file);
			return reply.code(204).send();
		},
	);
}

/**
 * `GET /board/downloads/:token`, outside `/v1`: the link `board_file_read`
 * gives an agent, which cannot call `/v1`. The token is the only credential.
 */
export async function boardFileDownloadRoutes(
	server: FastifyInstance,
	{ files }: { files: BoardFilesService },
) {
	agentRouteErrors(server);
	server.get<{ Params: { token: string } }>(
		"/board/downloads/:token",
		async (request, reply) => {
			reply.header("referrer-policy", "no-referrer");
			const found = await files.byLink(request.params.token);
			if (!found)
				return reply.code(404).send({
					error: { message: "This link has expired. Read the file again." },
				});
			return sendFile(reply, found.file, found.data);
		},
	);
}
