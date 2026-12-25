import {
	AGENT_WEBHOOK_LIMITS,
	AGENT_WEBHOOK_SIGNATURE_STYLES,
	type AgentWebhookAttempt,
	type AgentWebhookDelivery,
	type AgentWebhookWithheld,
} from "@autonomo.us/common";
import { useCallback, useEffect, useId, useRef, useState } from "react";
import { fetchAgentWebhookDeliveries } from "./api.js";

const time = (value: string) => new Date(value).toLocaleString();
const REFRESH_MS = 15_000;
/** Deliveries shown before Show all. */
const FIRST = 20;

const STATUS: Record<
	AgentWebhookDelivery["status"],
	{ label: string; tone: string }
> = {
	delivered: { label: "Delivered", tone: "succeeded" },
	retrying: { label: "Retrying", tone: "skipped" },
	failed: { label: "Failed", tone: "failed" },
	dropped: { label: "Not sent", tone: "skipped" },
};
const WITHHELD: Record<AgentWebhookWithheld, string> = {
	grant: "Not sent: the agent lacks a grant this event needs.",
	stale: "Not sent: it was no longer true or no longer news for this agent.",
};

/** What a delivery failure code means. */
export function failureText(code: string): string {
	const status = /^http_(\d+)$/.exec(code);
	if (status) return `the receiver answered ${status[1]}`;
	switch (code) {
		case "timeout":
			return `no answer within ${AGENT_WEBHOOK_LIMITS.timeoutSeconds} seconds`;
		case "network":
			return "the receiver could not be reached";
		case "blocked":
			return "the host resolves to a private address";
		case "redirect":
			return "the receiver answered with a redirect, which is not followed";
		case "interrupted":
			return "the gateway stopped while sending";
		default:
			return code;
	}
}

const attemptText = (attempt: AgentWebhookAttempt) =>
	`${attempt.error ? failureText(attempt.error) : `the receiver answered ${attempt.status}`} in ${attempt.durationMs} ms`;

/** How the receiver answered last, or why nothing was sent. */
function outcomeText(delivery: AgentWebhookDelivery): string {
	switch (delivery.reason) {
		case "withheld":
			return "The agent could not be told any of it.";
		case "agent":
			return "The agent was revoked or expired, or its workspace was archived.";
		case "stopped":
			return "The webhook was paused or stopped before the next attempt.";
	}
	const last = delivery.attempts.at(-1);
	if (!last) return "";
	const answer = last.error
		? failureText(last.error)
		: `the receiver answered ${last.status}`;
	const tries =
		delivery.attempts.length > 1
			? ` after ${delivery.attempts.length} attempts`
			: "";
	const next = delivery.nextAttemptAt
		? `. Next attempt ${time(delivery.nextAttemptAt)}`
		: "";
	return `${answer[0].toUpperCase()}${answer.slice(1)}${tries}${next}.`;
}

function Delivery({ delivery }: { delivery: AgentWebhookDelivery }) {
	const { label, tone } = STATUS[delivery.status];
	const more = delivery.events.length + delivery.omitted - 1;
	return (
		<li>
			<details>
				<summary>
					<span className={`bot-run-status ${tone}`}>{label}</span>
					<span className="agent-delivery-what">
						{delivery.kind === "test"
							? "Test"
							: (delivery.events[0]?.summary ?? "No events")}
						{more > 0 && ` And ${more} more.`}
						<span className="field-hint">{outcomeText(delivery)}</span>
					</span>
					<time dateTime={delivery.createdAt}>{time(delivery.createdAt)}</time>
				</summary>
				<dl className="bot-facts">
					<dt>Delivery ID</dt>
					<dd>
						<code>{delivery.id}</code>
					</dd>
					<dt>Sent to</dt>
					<dd>
						<code>{delivery.host}</code>, signed as{" "}
						{AGENT_WEBHOOK_SIGNATURE_STYLES[delivery.signatureStyle].label}
					</dd>
					<dt>Events</dt>
					<dd>
						<ul className="agent-delivery-list">
							{delivery.events.map((event, index) => (
								// biome-ignore lint/suspicious/noArrayIndexKey: a logged delivery keeps its events in order.
								<li key={index}>
									<code>{event.type}</code> {event.summary}
									{event.withheld && (
										<span className="field-hint">
											{WITHHELD[event.withheld]}
										</span>
									)}
								</li>
							))}
							{delivery.omitted > 0 && (
								<li>{delivery.omitted} more did not fit in the POST.</li>
							)}
						</ul>
					</dd>
					<dt>Attempts</dt>
					<dd>
						{delivery.attempts.length ? (
							<ol className="agent-delivery-list">
								{delivery.attempts.map((attempt) => (
									<li key={attempt.at}>
										{time(attempt.at)}: {attemptText(attempt)}
									</li>
								))}
							</ol>
						) : (
							"None"
						)}
					</dd>
				</dl>
			</details>
		</li>
	);
}

/**
 * The latest POSTs of an agent's webhook, tests included, with how each went.
 * `changes`: counts what the card did, such as a test, to read the log again.
 */
export function AgentWebhookLog({
	agentId,
	changes,
}: {
	agentId: string;
	changes: number;
}) {
	const heading = useId();
	const [deliveries, setDeliveries] = useState<AgentWebhookDelivery[]>();
	const [all, setAll] = useState(false);
	const [error, setError] = useState("");
	const sequence = useRef(0);
	const refresh = useCallback(async () => {
		const request = ++sequence.current;
		try {
			const found = await fetchAgentWebhookDeliveries(
				agentId,
				all ? AGENT_WEBHOOK_LIMITS.deliveriesLogged : FIRST,
			);
			if (request !== sequence.current) return;
			setDeliveries(found.deliveries);
			setError("");
		} catch (cause) {
			if (request === sequence.current)
				setError(
					cause instanceof Error
						? cause.message
						: "Could not load the deliveries.",
				);
		}
	}, [agentId, all]);
	// biome-ignore lint/correctness/useExhaustiveDependencies: `changes` asks for a new read.
	useEffect(() => {
		void refresh();
		const timer = setInterval(() => {
			if (!document.hidden) void refresh();
		}, REFRESH_MS);
		return () => {
			sequence.current++;
			clearInterval(timer);
		};
	}, [refresh, changes]);
	return (
		<section className="agent-deliveries" aria-labelledby={heading}>
			<h4 id={heading}>Recent deliveries</h4>
			<p className="card-note">
				The last {AGENT_WEBHOOK_LIMITS.deliveriesLogged} deliveries, for{" "}
				{AGENT_WEBHOOK_LIMITS.deliveryLogDays} days. Open one to see its events
				and each attempt.
			</p>
			{error && (
				<div className="banner-error" role="alert">
					{error}
				</div>
			)}
			{deliveries?.length ? (
				<ul className="agent-delivery-rows">
					{deliveries.map((delivery) => (
						<Delivery key={delivery.id} delivery={delivery} />
					))}
				</ul>
			) : (
				<p className="card-note" role="status">
					{deliveries
						? "Nothing was sent yet. Send a test to check the receiver."
						: error
							? "The deliveries could not be loaded."
							: "Loading…"}
				</p>
			)}
			{!all && deliveries?.length === FIRST && (
				<button className="button" type="button" onClick={() => setAll(true)}>
					Show all
				</button>
			)}
		</section>
	);
}
