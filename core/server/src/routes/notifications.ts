import {
	NOTIFICATION_LIST_LIMIT,
	type PersonNotifications,
	type ReadNotificationsRequest,
} from "@autonomo.us/common";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { signedInMember } from "../auth/access.js";
import { personMessage } from "../people/message.js";
import type { NoticeScope, PersonNoticeQueue } from "../people/queue.js";
import { ServiceError } from "../service-error.js";
import type { WorkspaceStore } from "../workspaces/store.js";
import { agentRouteErrors } from "./agents.js";
import { accessibleWorkspaces } from "./workspaces.js";

const object = (properties: Record<string, object>) => ({
	type: "object",
	additionalProperties: false,
	required: Object.keys(properties),
	properties,
});

/**
 * The list behind the bell of the dashboard: what the gateway told a person,
 * with or without a browser notification. A person reads only their own list,
 * and only for the workspaces they can open now.
 */
export async function notificationRoutes(
	server: FastifyInstance,
	{
		notices,
		workspaces,
	}: {
		notices: PersonNoticeQueue;
		workspaces: WorkspaceStore;
	},
) {
	agentRouteErrors(server);
	server.addHook("onRequest", async (_request, reply) => {
		reply.header("cache-control", "no-store");
	});

	const list = async (
		request: FastifyRequest,
	): Promise<PersonNotifications> => {
		const member = signedInMember(request);
		const open = (await accessibleWorkspaces(member, workspaces)).filter(
			(workspace) => !workspace.archivedAt,
		);
		const scope: NoticeScope = {
			workspaceIds: open.map(({ id }) => id),
			adminOf: open.flatMap(({ id, role }) => (role === "admin" ? [id] : [])),
		};
		const [unread, found] = await Promise.all([
			notices.unread(member.id, scope),
			notices.list(member.id, scope, NOTIFICATION_LIST_LIMIT),
		]);
		return {
			unread,
			notifications: found.map((each) => {
				const { title, body, url } = personMessage(
					each.workspaceId,
					each.notice,
				);
				return {
					id: each._id,
					at: each.createdAt,
					workspaceId: each.workspaceId,
					title,
					body,
					url,
					read: !!each.readAt,
				};
			}),
		};
	};

	server.get("/v1/notifications", list);

	server.post<{ Body: ReadNotificationsRequest }>(
		"/v1/notifications/read",
		{
			schema: {
				body: {
					oneOf: [
						object({
							ids: {
								type: "array",
								minItems: 1,
								maxItems: NOTIFICATION_LIST_LIMIT,
								items: { type: "string", minLength: 1, maxLength: 500 },
							},
						}),
						object({ upTo: { type: "string", format: "date-time" } }),
					],
				},
			},
		},
		async (request) => {
			const { body } = request;
			const upTo = "upTo" in body ? Date.parse(body.upTo) : 0;
			// The schema lets a leap second pass.
			if (Number.isNaN(upTo)) throw new ServiceError("That is not a time.");
			await notices.markRead(
				signedInMember(request).id,
				"ids" in body ? body : { upTo: new Date(upTo).toISOString() },
				new Date().toISOString(),
			);
			return list(request);
		},
	);
}
