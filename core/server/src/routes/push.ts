import { randomUUID } from "node:crypto";
import {
	agentWebhookUrlProblem,
	PERSON_NOTICE_GROUPS,
	PUSH_LIMITS,
	type PushRegistration,
	type PushRenewal,
	type PushStatus,
	type PushTestResult,
	type UpdatePushSettingsRequest,
} from "@autonomo.us/common";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { signedInSession } from "../auth/access.js";
import type { PersonSettings } from "../people/settings.js";
import type { PushChannel } from "../push/channel.js";
import { pushKeysProblem } from "../push/crypto.js";
import type { VapidKeys } from "../push/keys.js";
import { browserLabel } from "../push/label.js";
import {
	endpointHash,
	type PushSubscriptionRepository,
	type StoredPushSubscription,
} from "../push/subscriptions.js";
import { ServiceError } from "../service-error.js";
import { agentRouteErrors } from "./agents.js";

const object = (properties: Record<string, object>, required: string[]) => ({
	type: "object",
	additionalProperties: false,
	required,
	properties,
});
const endpoint = {
	type: "string",
	minLength: 1,
	maxLength: PUSH_LIMITS.endpointLength,
};
const publicKey = { type: "string", pattern: "^[A-Za-z0-9_-]{87}$" };
const registration = {
	endpoint,
	keys: object(
		{
			p256dh: publicKey,
			auth: { type: "string", pattern: "^[A-Za-z0-9_-]{22}$" },
		},
		["p256dh", "auth"],
	),
	applicationServerKey: publicKey,
};
const REGISTRATION = Object.keys(registration);

export type PushRouteOptions = {
	/** False on a deployment that cannot send browser push. */
	available: boolean;
	keys: VapidKeys;
	subscriptions: PushSubscriptionRepository;
	channel: PushChannel;
	settings: PersonSettings;
	/** The address the request reached the gateway at. */
	origin(request: FastifyRequest): string;
};

/**
 * A person's own notifications: the browsers they turned on, and what they
 * turned off. A browser belongs to the session that registered it, so only a
 * signed-in person can call these, and nothing names an endpoint back.
 */
export async function pushRoutes(
	server: FastifyInstance,
	{
		available,
		keys,
		subscriptions,
		channel,
		settings,
		origin,
	}: PushRouteOptions,
) {
	agentRouteErrors(server);

	const status = async (request: FastifyRequest): Promise<PushStatus> => {
		const { member, sessionId } = signedInSession(request);
		const [current, saved, muted] = await Promise.all([
			available ? keys.current() : null,
			available ? subscriptions.forUser(member.id) : [],
			settings.muted(member.id),
		]);
		return {
			available,
			publicKey: current?.publicKey ?? null,
			subscriptions: saved.map((each) => ({
				id: each.id,
				label: each.label,
				current: each.sessionId === sessionId,
				createdAt: each.createdAt,
				lastSentAt: each.lastSentAt,
				lastError: each.lastError,
			})),
			muted,
			admin:
				member.role !== "member" ||
				member.workspaces.some((each) => each.role === "admin"),
		};
	};

	/** What a registration changes on a record, after its checks. */
	const checked = async (request: FastifyRequest, body: PushRegistration) => {
		if (!available)
			throw new ServiceError(
				"This deployment cannot send browser notifications.",
				409,
			);
		// An endpoint is a URL that a caller names: it must be a public one. The
		// address is checked again at each send.
		if (agentWebhookUrlProblem(body.endpoint))
			throw new ServiceError("That is not a push service address.");
		const problem = pushKeysProblem(body.keys);
		if (problem) throw new ServiceError(problem);
		if (body.applicationServerKey !== (await keys.current()).publicKey)
			throw new ServiceError(
				"The gateway has a new key. Turn notifications on again.",
				409,
			);
		const { member, sessionId, expiresAt } = signedInSession(request);
		return {
			_id: endpointHash(body.endpoint),
			userId: member.id,
			sessionId,
			endpoint: body.endpoint,
			p256dh: body.keys.p256dh,
			auth: body.keys.auth,
			vapidKey: body.applicationServerKey,
			origin: origin(request),
			seenAt: new Date().toISOString(),
			purgeAt: new Date(
				Date.parse(expiresAt) + PUSH_LIMITS.graceDays * 86_400_000,
			),
		};
	};

	server.get("/v1/push", status);

	server.post<{ Body: PushRegistration }>(
		"/v1/push/subscriptions",
		{ schema: { body: object(registration, REGISTRATION) } },
		async (request, reply) => {
			const record = await checked(request, request.body);
			await subscriptions.put({
				...record,
				id: randomUUID(),
				label: browserLabel(request.headers["user-agent"]),
				createdAt: record.seenAt,
				lastSentAt: null,
				lastError: null,
			});
			return reply.code(201).send(await status(request));
		},
	);

	// A later load of a browser that is on: a new session, or a new endpoint.
	// It never turns a browser on, and never takes one from another person.
	server.put<{ Body: PushRenewal }>(
		"/v1/push/subscriptions/current",
		{
			schema: {
				body: object(
					{ ...registration, previousEndpoint: endpoint },
					REGISTRATION,
				),
			},
		},
		async (request) => {
			const { previousEndpoint } = request.body;
			const record = await checked(request, request.body);
			const own = async (hash: string) => {
				const found = await subscriptions.byEndpoint(hash);
				return found?.userId === record.userId ? found : null;
			};
			const before: StoredPushSubscription | null =
				(await own(record._id)) ??
				(previousEndpoint ? await own(endpointHash(previousEndpoint)) : null);
			if (!before)
				throw new ServiceError(
					"This browser is not registered for notifications.",
					404,
				);
			await subscriptions.put({ ...before, ...record });
			return status(request);
		},
	);

	server.delete<{ Params: { id: string } }>(
		"/v1/push/subscriptions/:id",
		{
			schema: {
				params: object(
					{ id: { type: "string", pattern: "^([0-9a-f-]{36}|current)$" } },
					["id"],
				),
			},
		},
		async (request, reply) => {
			const { member, sessionId } = signedInSession(request);
			const { id } = request.params;
			if (id === "current") {
				const own = await subscriptions.forSession(sessionId);
				if (own) await subscriptions.remove(member.id, own.id);
			} else if (!(await subscriptions.remove(member.id, id)))
				throw new ServiceError("No such browser.", 404);
			return reply.code(204).send();
		},
	);

	server.put<{ Body: UpdatePushSettingsRequest }>(
		"/v1/push/settings",
		{
			schema: {
				body: object(
					{
						muted: {
							type: "array",
							uniqueItems: true,
							maxItems: Object.keys(PERSON_NOTICE_GROUPS).length,
							items: {
								type: "string",
								enum: Object.keys(PERSON_NOTICE_GROUPS),
							},
						},
					},
					["muted"],
				),
			},
		},
		async (request) => {
			const { member } = signedInSession(request);
			await settings.setMuted(member.id, request.body.muted);
			return status(request);
		},
	);

	server.post("/v1/push/test", async (request): Promise<PushTestResult> => {
		const { sessionId } = signedInSession(request);
		const own = available ? await subscriptions.forSession(sessionId) : null;
		if (!own)
			throw new ServiceError(
				"Turn notifications on in this browser first.",
				409,
			);
		return channel.test(own);
	});
}
