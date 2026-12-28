import { createHmac, randomBytes } from "node:crypto";
import { request as httpsRequest } from "node:https";
import type { LookupFunction } from "node:net";
import {
	type AgentWakeActor,
	type AgentWakeEvent,
	type AgentWakePayload,
	type AgentWakeThreadChange,
	type AgentWebhookHeader,
	type AgentWebhookSignatureStyle,
	agentWebhookSignatureStyle,
	agentWebhookUrlProblem,
	BOARD_COLUMNS,
	budgetCoversText,
	budgetLimitText,
	isReservedAgentWebhookHeader,
} from "@autonomo.us/common";
import type { FetchLike } from "../web/types.js";
import {
	type ResolvedAddress,
	type Resolver,
	resolvePublicAddress,
	TargetNotFoundError,
} from "../web/url-guard.js";
import type { StoredDelivery } from "./repository.js";

const SECRET_PREFIX = "whsec_";
export const USER_AGENT = "autonomo.us-webhooks/1";

/** A new signing secret: `whsec_` and the base64 of 32 random bytes, as Standard Webhooks writes it. */
export function newSecret(): string {
	return `${SECRET_PREFIX}${randomBytes(32).toString("base64")}`;
}

/**
 * The `webhook-signature` header of Standard Webhooks: `v1,` and the base64
 * HMAC-SHA256 of `<id>.<timestamp>.<body>`, keyed by the bytes after `whsec_`.
 */
export function signature(
	secret: string,
	id: string,
	timestamp: string,
	body: string,
): string {
	const key = Buffer.from(secret.slice(SECRET_PREFIX.length), "base64");
	return `v1,${createHmac("sha256", key).update(`${id}.${timestamp}.${body}`).digest("base64")}`;
}

/** The hex HMAC-SHA256 of `signed`, keyed by the secret as text. */
const hexSignature = (secret: string, signed: string) =>
	createHmac("sha256", secret).update(signed).digest("hex");

/** The event name a GitHub-style POST carries in `x-github-event`. */
export const GITHUB_STYLE_EVENT = "agent.wake";

/**
 * The headers that sign one delivery in `style`. Standard Webhooks keys the
 * HMAC with the bytes of the base64 after `whsec_`; GitHub and Stripe key it
 * with the whole secret as text, `whsec_` included, as their libraries do.
 * `webhook-id` and `webhook-timestamp` are sent beside these in every style.
 */
export function signDelivery(
	style: AgentWebhookSignatureStyle,
	secret: string,
	id: string,
	timestamp: string,
	body: string,
): Record<string, string> {
	switch (style) {
		case "github":
			return {
				"x-hub-signature-256": `sha256=${hexSignature(secret, body)}`,
				// GitHub webhook middleware refuses a POST without these two.
				"x-github-delivery": id,
				"x-github-event": GITHUB_STYLE_EVENT,
			};
		case "stripe":
			return {
				"stripe-signature": `t=${timestamp},v1=${hexSignature(secret, `${timestamp}.${body}`)}`,
			};
		default:
			return { "webhook-signature": signature(secret, id, timestamp, body) };
	}
}

/** A name or title as one short line, so it reads as data inside the text. */
export function line(value: string, max = 80): string {
	const flat = value.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu, " ").trim();
	return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}
const KIND = {
	user: "person",
	agent: "agent",
	"api-token": "token",
	system: "gateway",
};
/** Who did something: a name and what kind of actor it is. */
const who = (actor: AgentWakeActor) =>
	`${line(actor.name)} (${KIND[actor.kind]})`;
const count = (n: number, one: string, many = `${one}s`) =>
	`${n} ${n === 1 ? one : many}`;
const SPACE = {
	shared: "the shared Synapse",
	global: "the global Synapse",
	agent: "your own Synapse space",
};
const NOTE_VERB = {
	"synapse.note_created": "created",
	"synapse.note_updated": "changed",
	"synapse.note_deleted": "deleted",
};
const MODELS_CHANGE = {
	models: "its models or connections",
	routing: "its routing",
	failover: "its failover",
};

const VIDEO_ENDED = {
	succeeded: "is ready",
	failed: "failed",
	canceled: "was canceled",
};
const about = (title: string | null) =>
	title === null ? "" : ` about "${line(title)}"`;
const budgetName = ({
	covers,
	model,
}: Extract<AgentWakeEvent, { type: "budget.reached" }>) =>
	line(
		covers === "llm-model" || covers === "video-model"
			? budgetCoversText({ kind: covers, model: model ?? "" })
			: budgetCoversText({ kind: covers }).toLowerCase(),
	);

const THREAD_CHANGE: Record<AgentWakeThreadChange, string> = {
	opened: "opened",
	message: "wrote in",
	resolved: "resolved",
	reopened: "reopened",
	continued: "let agents post again in",
	deleted: "deleted",
};
type CardChanged = Extract<AgentWakeEvent, { type: "card.changed" }>;
const cardChange = (
	change: CardChanged["changes"][number],
	event: CardChanged,
): string =>
	({
		created: "created",
		edited: "edited",
		assigned: "assigned",
		// A reader never had it.
		unassigned:
			event.scope === "own" && !event.reader ? "no longer yours" : "unassigned",
		claimed: "claimed",
		moved: `moved to ${BOARD_COLUMNS[event.column]}`,
		note: "new note",
		question: "new question",
		answer: "question answered",
		decision: "decision asked",
		decided: "decision made",
		linked: "pull request link changed",
		diff: "diff changed",
		files: "files changed",
		loop: "a loop run about it started or ended",
		deleted: "deleted",
	})[change];

/** What to do about the events of one kind, said once below the list. */
const NEXT = {
	loops:
		"Call board_assignments (or loops_assignments) to retrieve your current loop steps.",
	board:
		"Read each card above with board_read. Take a card with board_claim before you work on it, and give the link to this run as run when it has one: the card then shows that you took the work up, and where.",
	changes:
		"A change to a card asks nothing of you by itself. Read the card with board_read when the change bears on your work.",
	threads:
		"Read each thread above with board_thread_read. Reply with board_thread_post only when you have something to add.",
	organization:
		"Use organization_read_case with the case ID. Consume a work outcome once using its stable outcome ID.",
	hold: "Take a card whose hold ran out again with board_claim if you still work on it. If you do not, move it back to todo with board_move so that nobody waits for it.",
	proposals:
		"Call synapse_proposals to see each decision and its reason, and follow up on rejected ones.",
	notes:
		'Read a note above with synapse_read (space "shared" for the shared and global Synapse) before relying on what you remember of it.',
	agent:
		"Your grants decide which tools you have: list your tools again before you rely on one.",
	token:
		"A workspace admin must roll your token on the Agents page before it stops. Tell a person now, for example in a thread on your card.",
	flags:
		"Call synapse_flags to read each flag above and how it was settled. A curator answers an open one with synapse_propose, or settles it with synapse_flag_resolve.",
	commitments:
		"Read each commitment above with synapse_read. When it is done, or its date changed, record that with synapse_commitment_update.",
	videos:
		"Call video_status with each job ID above for the link to the video, or for why it failed.",
	budgets:
		"Calls that a used-up budget covers are refused until it starts again. Save what is left for the work that matters most, and say so to a person when you cannot go on.",
	models: "Call models_list to see the models you can use now.",
} as const;

/** What happened, in one line: names and places, never message text or note bodies. */
export function eventLine(event: AgentWakeEvent): string {
	switch (event.type) {
		case "loop.assigned":
			return `A workflow step is ready in loop run ${line(event.runId)}.`;
		case "card.assigned":
			return `${who(event.by)} assigned you card ${line(event.cardId)}, "${line(event.title)}".`;
		case "card.answered":
			return `${who(event.by)} answered your question on card ${line(event.cardId)}, "${line(event.title)}".`;
		case "card.decided":
			return `${who(event.by)} decided what was asked on card ${line(event.cardId)}, "${line(event.title)}".`;
		case "card.returned":
			return `${who(event.by)} sent card ${line(event.cardId)}, "${line(event.title)}", back to ${BOARD_COLUMNS[event.column]}.`;
		case "card.hold_ended":
			return `Your hold on card ${line(event.cardId)}, "${line(event.title)}", ran out at ${event.heldUntil}. The card is still yours.`;
		case "card.changed":
			return `${who(event.by)} changed ${event.scope === "own" && !event.changes.includes("unassigned") ? "a card you are on, " : "card "}${line(event.cardId)}, "${line(event.title)}": ${event.changes.map((change) => cardChange(change, event)).join(", ")}.`;
		case "thread.changed":
			return `${who(event.by)} ${THREAD_CHANGE[event.change]} thread ${line(event.threadId)}, "${line(event.subject)}"${event.cardId ? ` on card ${line(event.cardId)}` : ""}.`;
		case "thread.mentioned":
			return `${who(event.by)} mentioned you in thread ${line(event.threadId)}, "${line(event.subject)}"${event.cardId ? ` on card ${line(event.cardId)}` : ""}.`;
		case "decision.assigned":
			return `Decision case ${event.caseId} is assigned to you.`;
		case "decision.outcome":
			return `Decision case ${event.caseId} received outcome ${event.outcomeId}.`;
		case "decision.reassigned":
			return `Decision case ${event.caseId} is no longer yours to review. Do not decide it.`;
		case "decision.waiting":
			return `Decision case ${event.caseId}, which you opened, has no reviewer left. It waits for a workspace admin to assign one.`;
		case "proposal.decided":
			return `${line(event.decidedBy)} ${event.status} your proposal to ${event.action} "${line(event.title)}" in the shared Synapse.`;
		case "flag.filed":
			return `${who(event.by)} filed flag ${event.flagId} (${event.kind})${about(event.title)} in the shared Synapse.`;
		case "flag.settled":
			return `${who(event.by)} ${event.status} your flag ${event.flagId} (${event.kind})${about(event.title)} in the shared Synapse.`;
		case "commitment.overdue":
			return `The commitment "${line(event.title)}" in ${SPACE[event.space]} was due ${event.due} and is still open.`;
		case "synapse.note_created":
		case "synapse.note_updated":
		case "synapse.note_deleted":
			return event.previousTitle
				? `${who(event.by)} renamed "${line(event.previousTitle)}" to "${line(event.title)}" in ${SPACE[event.space]}.`
				: `${who(event.by)} ${NOTE_VERB[event.type]} "${line(event.title)}" in ${SPACE[event.space]}.`;
		case "synapse.imported":
			return `${who(event.by)} imported notes into ${SPACE[event.space]}: ${event.created} created, ${event.updated} changed.`;
		case "agent.updated": {
			const did = [
				event.previousName && `renamed you from "${line(event.previousName)}"`,
				event.changes.includes("description") && "changed your description",
			].filter(Boolean);
			return `${who(event.by)} ${did.join(" and ") || "changed your settings"}.`;
		}
		case "agent.permissions_changed": {
			const parts = [
				event.added.length &&
					`added ${event.added.map((id) => line(id)).join(", ")}`,
				event.removed.length &&
					`removed ${event.removed.map((id) => line(id)).join(", ")}`,
			].filter(Boolean);
			return `${who(event.by)} changed your grants: ${parts.join("; ")}.`;
		}
		case "agent.token_rolled":
			return `${who(event.by)} rolled your agent token. The token it replaced works until ${event.previousValidUntil}.`;
		case "agent.token_expiring":
			return `Your agent token stops at ${event.expiresAt}, and nobody rolled it yet.`;
		case "webhook.stopped":
			return `The gateway stopped your webhook: ${event.reason === "gone" ? "the receiver answered 410 Gone" : "too many POSTs in a row failed"}.`;
		case "video.finished":
			return `Your video ${event.jobId} ${VIDEO_ENDED[event.status]}.`;
		case "budget.reached":
			return `${event.percent === 100 ? "Used up" : `${event.percent}% used`}: the budget of ${budgetLimitText(event)} for ${budgetName(event)}. It starts again at ${event.resetsAt}.`;
		case "agent.app_connected":
			return `The app ${line(event.app)} signed in to you${event.approvedBy ? `, approved by ${line(event.approvedBy)}` : ""}.`;
		case "agent.app_disconnected":
			return `The app ${line(event.app)} was disconnected from you${event.by ? ` by ${line(event.by)}` : ""}. ${line(event.reason, 200)}`;
		case "models.changed":
			return `${who(event.by)} changed the workspace's models: ${MODELS_CHANGE[event.change]}.`;
		case "web.changed":
			return `${who(event.by)} changed the workspace's web access: its ${event.change}.`;
		case "webhook.test":
			return `${line(event.requestedBy)} sent a test from the autonomo.us dashboard. Nothing happened, so there is nothing to do.`;
	}
}

/** What to do about an event, as `NEXT` words it; null when nothing is. */
function adviceFor(event: AgentWakeEvent): keyof typeof NEXT | null {
	switch (event.type) {
		case "loop.assigned":
			return "loops";
		case "card.assigned":
		case "card.answered":
		case "card.decided":
		case "card.returned":
			return "board";
		case "card.changed":
			return event.changes.includes("deleted") ? null : "changes";
		case "thread.changed":
			return event.change === "deleted" ? null : "threads";
		case "thread.mentioned":
			return "threads";
		case "card.hold_ended":
			return "hold";
		case "decision.assigned":
		case "decision.outcome":
		case "decision.waiting":
			return "organization";
		case "proposal.decided":
			return "proposals";
		case "flag.filed":
		case "flag.settled":
			return "flags";
		case "commitment.overdue":
			return "commitments";
		case "agent.token_expiring":
			return "token";
		case "video.finished":
			return "videos";
		case "budget.reached":
			return "budgets";
		case "synapse.note_created":
		case "synapse.note_updated":
		case "synapse.imported":
			return "notes";
		case "agent.permissions_changed":
			return "agent";
		case "models.changed":
			return "models";
		default:
			return null;
	}
}

/**
 * The payload's `text`: what happened and what to do next, in words. A
 * Claude Code routine passes only this field to its run.
 */
export function wakeText(
	agentName: string,
	events: readonly AgentWakeEvent[],
	omitted: number,
): string {
	const lines = events.map((event) => `- ${eventLine(event)}`);
	const next = new Set(events.map(adviceFor));
	if (omitted)
		lines.push(
			`- ${omitted} more ${omitted === 1 ? "update" : "updates"} did not fit here. Call notifications_list for what concerns you; the board and Synapse show the rest.`,
		);
	const total = events.length + omitted;
	// In the order of `NEXT`, whatever order the events came in.
	const advice = (Object.keys(NEXT) as Array<keyof typeof NEXT>)
		.filter((key) => next.has(key))
		.map((key) => NEXT[key]);
	return [
		`autonomo.us woke ${line(agentName)} with ${count(total, "update")}:`,
		...lines,
		...(advice.length ? ["", ...advice] : []),
	].join("\n");
}

/** The JSON body of a delivery. The same delivery always gives the same body. */
export function wakeBody(
	workspaceId: string,
	agent: { id: string; name: string },
	delivery: Pick<StoredDelivery, "createdAt" | "events" | "omitted">,
): string {
	const payload: AgentWakePayload = {
		type: "agent.wake",
		timestamp: delivery.createdAt,
		data: {
			workspaceId,
			agent,
			events: delivery.events,
			omitted: delivery.omitted,
		},
		text: wakeText(agent.name, delivery.events, delivery.omitted),
	};
	return JSON.stringify(payload);
}

export type WebhookRequest = {
	url: URL;
	/** The checked address to connect to; null when the transport cannot pin one. */
	address: ResolvedAddress | null;
	headers: Record<string, string>;
	body: string;
	/** A binary body. The transport sends it and ignores `body`. */
	bytes?: Uint8Array;
	signal: AbortSignal;
	/** Opt in to a bounded response body for MCP callback verification. */
	responseLimit?: number;
};
export type WebhookResponse = {
	status: number;
	retryAfter: string | null;
	body?: string;
};
/**
 * Sends one POST without following redirects and without reading the body.
 * `pinsAddress`: the transport connects to the address it is given, so the
 * name is checked against private addresses first.
 */
export type WebhookTransport = ((
	request: WebhookRequest,
) => Promise<WebhookResponse>) & { readonly pinsAddress: boolean };

/**
 * Node's HTTPS client, connecting to the checked address whatever DNS says by
 * the time the socket opens. TLS still verifies the certificate by host name.
 */
export function nodeWebhookTransport(): WebhookTransport {
	const send = (request: WebhookRequest) =>
		new Promise<WebhookResponse>((resolve, reject) => {
			const { address } = request;
			const body = request.bytes ?? request.body;
			const lookup: LookupFunction | undefined = address
				? (_hostname, options, callback) => {
						if ((options as { all?: boolean }).all)
							(callback as (error: null, addresses: ResolvedAddress[]) => void)(
								null,
								[address],
							);
						else callback(null, address.address, address.family);
					}
				: undefined;
			const client = httpsRequest(
				request.url,
				{
					method: "POST",
					headers: {
						...request.headers,
						"content-length": String(Buffer.byteLength(body)),
					},
					agent: false,
					signal: request.signal,
					servername: request.url.hostname,
					...(lookup ? { lookup } : {}),
				},
				(response) => {
					const retryAfter = response.headers["retry-after"];
					const result = {
						status: response.statusCode ?? 0,
						retryAfter: typeof retryAfter === "string" ? retryAfter : null,
					};
					if (!request.responseLimit) {
						resolve(result);
						response.destroy();
						return;
					}
					const chunks: Buffer[] = [];
					let size = 0;
					response.on("error", reject);
					response.on("data", (chunk: Buffer) => {
						size += chunk.length;
						if (size > (request.responseLimit ?? 0)) {
							response.destroy(new Error("Webhook response too large"));
							return;
						}
						chunks.push(chunk);
					});
					response.on("end", () =>
						resolve({
							...result,
							body: Buffer.concat(chunks).toString("utf8"),
						}),
					);
				},
			);
			client.on("error", reject);
			client.end(body);
		});
	return Object.assign(send, { pinsAddress: true as const });
}

/**
 * The Worker's fetch. It cannot choose the address it connects to, so the
 * name is not resolved first; Cloudflare's network cannot reach the
 * deployment's private network.
 */
export function fetchWebhookTransport(fetchImpl?: FetchLike): WebhookTransport {
	const send = async (request: WebhookRequest): Promise<WebhookResponse> => {
		const response = await (fetchImpl ?? fetch)(request.url, {
			method: "POST",
			headers: request.headers,
			body: request.bytes ?? request.body,
			redirect: "manual",
			signal: request.signal,
		});
		await response.body?.cancel().catch(() => {});
		return {
			status: response.status,
			retryAfter: response.headers.get("retry-after"),
		};
	};
	return Object.assign(send, { pinsAddress: false as const });
}

/** How one POST ended, before the state machine decides what follows. */
export type PostResult =
	| { kind: "ok"; status: number }
	| { kind: "gone"; status: number }
	| { kind: "throttled"; status: number; retryAfterMs: number | null }
	| { kind: "failed"; status: number | null; error: string }
	/** `beforeSend` called it off: nothing was sent. */
	| { kind: "cancelled"; status: null };

class Aborted extends Error {}

/**
 * Settles with `work`, or rejects with `Aborted` once `signal` aborts. A DNS
 * lookup cannot be cancelled, so the POST stops waiting for it instead.
 */
function untilAborted<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
	return new Promise<T>((resolve, reject) => {
		const stop = () => reject(new Aborted());
		if (signal.aborted) return stop();
		signal.addEventListener("abort", stop, { once: true });
		work.then(
			(value) => {
				signal.removeEventListener("abort", stop);
				resolve(value);
			},
			(error) => {
				signal.removeEventListener("abort", stop);
				reject(error);
			},
		);
	});
}

/** Seconds or an HTTP date, as milliseconds from `now`. */
export function retryAfterMs(value: string | null, now: number): number | null {
	if (!value) return null;
	const trimmed = value.trim();
	if (/^\d+$/.test(trimmed)) return Number(trimmed) * 1000;
	const at = Date.parse(trimmed);
	return Number.isNaN(at) ? null : Math.max(0, at - now);
}

/**
 * The checked address for one POST: null when the transport cannot pin one,
 * or the reason not to send. A name with a private address is `blocked`.
 */
export async function addressToPin(
	hostname: string,
	{ transport, resolver }: { transport: WebhookTransport; resolver?: Resolver },
	signal: AbortSignal,
): Promise<{ address: ResolvedAddress | null } | { error: string }> {
	if (!transport.pinsAddress || !resolver) return { address: null };
	try {
		return {
			address: await untilAborted(
				resolvePublicAddress(hostname, resolver),
				signal,
			),
		};
	} catch (error) {
		return {
			error:
				error instanceof Aborted
					? "timeout"
					: error instanceof TargetNotFoundError
						? "network"
						: "blocked",
		};
	}
}

/** Sends one request and names how it ended, without the receiver's words. */
export async function sendRequest(
	transport: WebhookTransport,
	request: WebhookRequest,
	now: () => number,
): Promise<PostResult> {
	let response: WebhookResponse;
	try {
		response = await transport(request);
	} catch (error) {
		const name = error instanceof Error ? error.name : "";
		return {
			kind: "failed",
			status: null,
			error:
				name === "TimeoutError" || name === "AbortError"
					? "timeout"
					: "network",
		};
	}
	const { status } = response;
	if (status >= 200 && status < 300) return { kind: "ok", status };
	// Standard Webhooks: 410 Gone asks the sender to stop, whatever the style.
	if (status === 410) return { kind: "gone", status };
	if (status === 429)
		return {
			kind: "throttled",
			status,
			retryAfterMs: retryAfterMs(response.retryAfter, now()),
		};
	if (status >= 300 && status < 400)
		return { kind: "failed", status, error: "redirect" };
	return { kind: "failed", status, error: `http_${status}` };
}

export type PostTarget = {
	url: string;
	secret: string;
	/** Absent: `standard`. */
	signatureStyle?: AgentWebhookSignatureStyle;
	authKey: string | null;
	headers: AgentWebhookHeader[];
};

/**
 * Signs and sends one delivery, in the webhook's signature style as it
 * stands just before the POST. The custom headers and the auth key go first,
 * so the headers the gateway sets always win, and a custom header whose name
 * is now reserved is not sent; the receiver's body is never
 * read, and redirects are not followed.
 */
export async function post(
	target: PostTarget,
	deliveryId: string,
	body: string,
	options: {
		transport: WebhookTransport;
		resolver?: Resolver;
		timeoutMs: number;
		now: () => number;
		/** Aborts the POST early, for a shutdown. */
		signal?: AbortSignal;
		/**
		 * Called after the lookup, just before the POST goes out, for the
		 * webhook as it stands now: null calls the POST off, so a pause,
		 * deletion, or new URL that came meanwhile is honored, and a new
		 * secret or key is used.
		 */
		beforeSend?: () => Promise<PostTarget | null>;
	},
): Promise<PostResult> {
	if (agentWebhookUrlProblem(target.url))
		return { kind: "failed", status: null, error: "blocked" };
	const url = new URL(target.url);
	const signal = options.signal
		? AbortSignal.any([options.signal, AbortSignal.timeout(options.timeoutMs)])
		: AbortSignal.timeout(options.timeoutMs);
	const pin = await addressToPin(url.hostname, options, signal);
	if ("error" in pin) return { kind: "failed", status: null, error: pin.error };
	const { address } = pin;
	let to = target;
	if (options.beforeSend) {
		let current: PostTarget | null;
		try {
			current = await untilAborted(options.beforeSend(), signal);
		} catch (error) {
			if (error instanceof Aborted)
				return { kind: "failed", status: null, error: "timeout" };
			throw error;
		}
		// A different URL was not the one checked above.
		if (!current || current.url !== target.url)
			return { kind: "cancelled", status: null };
		to = current;
	}
	const headers: Record<string, string> = {};
	// A header saved before a newer rule reserved its name is left out, so a
	// signature header of another style can never ride along.
	for (const header of to.headers)
		if (!isReservedAgentWebhookHeader(header.name))
			headers[header.name.toLowerCase()] = header.value;
	if (to.authKey) headers.authorization = `Bearer ${to.authKey}`;
	const timestamp = String(Math.floor(options.now() / 1000));
	Object.assign(
		headers,
		{
			"content-type": "application/json",
			"user-agent": USER_AGENT,
			"webhook-id": deliveryId,
			"webhook-timestamp": timestamp,
		},
		signDelivery(
			agentWebhookSignatureStyle(to.signatureStyle),
			to.secret,
			deliveryId,
			timestamp,
			body,
		),
	);
	return sendRequest(
		options.transport,
		{ url, address, headers, body, signal },
		options.now,
	);
}
