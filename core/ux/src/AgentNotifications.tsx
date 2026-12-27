import {
	AGENT_TOKEN_PERMISSIONS,
	type AgentNotificationStatus,
	type AgentWebhookStatus,
} from "@autonomo.us/common";
import { useEffect, useId, useState } from "react";
import { AgentWebhookCard } from "./AgentWebhook.js";
import { fetchAgentNotifications } from "./api.js";

const time = (value: string) => new Date(value).toLocaleString();
const count = (many: number, one: string) =>
	`${many} ${one}${many === 1 ? "" : "s"}`;
const WEBHOOK_STATUS: Record<AgentWebhookStatus, string> = {
	active: "Active",
	paused: "Paused",
	disabled: "Stopped",
};

function eventsText({ events }: AgentNotificationStatus): string {
	if (!events.offered) return "Not offered on this deployment";
	const parts = [
		events.listenUntil &&
			`A client listened lately: its events are kept until ${time(events.listenUntil)}`,
		events.subscriptions > 0 &&
			count(events.subscriptions, "callback subscription"),
	].filter(Boolean);
	return parts.join(", ") || "No client listens";
}

/** How an agent hears of what concerns it, and what is missing. */
export function AgentNotificationsCard({
	agentId,
	agentName,
	changes,
}: {
	agentId: string;
	agentName: string;
	/** Goes up when the agent's webhook changed: the status is read again. */
	changes: number;
}) {
	const heading = useId();
	const [status, setStatus] = useState<AgentNotificationStatus | null>(null);
	const [failed, setFailed] = useState(false);
	// biome-ignore lint/correctness/useExhaustiveDependencies: `changes` asks for a new read.
	useEffect(() => {
		let latest = true;
		const read = async () => {
			try {
				const found = await fetchAgentNotifications(agentId);
				if (!latest) return;
				setStatus(found);
				setFailed(false);
			} catch {
				if (latest) setFailed(true);
			}
		};
		void read();
		// What is unread, and who listens, change while the page is open.
		const timer = setInterval(() => {
			if (!document.hidden) void read();
		}, 15_000);
		return () => {
			latest = false;
			clearInterval(timer);
		};
	}, [agentId, changes]);
	return (
		<section className="card agents-card" aria-labelledby={heading}>
			<h3 id={heading}>How {agentName} hears of changes</h3>
			<p className="card-note">
				{agentName} is told of each change that someone else makes to a card it
				is on or a thread it is in. A webhook or an MCP client that listens
				wakes it at once. Its inbox keeps the same notifications until it reads
				them with <code>notifications_list</code>.
			</p>
			{!status ? (
				<p className="card-note" role="status">
					{failed ? "The status could not be loaded." : "Loading…"}
				</p>
			) : (
				<>
					<dl className="bot-facts">
						<dt>Webhook</dt>
						<dd>
							{status.webhook
								? `${WEBHOOK_STATUS[status.webhook.status]}, ${status.webhook.host}`
								: "None"}
						</dd>
						<dt>MCP events</dt>
						<dd>{eventsText(status)}</dd>
						<dt>Inbox</dt>
						<dd>
							{status.inbox.unread
								? `${status.inbox.unread} unread${status.inbox.oldestUnreadAt ? `, the oldest from ${time(status.inbox.oldestUnreadAt)}` : ""}`
								: "Nothing unread"}
						</dd>
					</dl>
					{status.wake === "none" && (
						<p className="analytics-notice">
							Nothing wakes {agentName}. It hears of changes only when it asks.
							To wake it,{" "}
							{status.webhook
								? "start its webhook below"
								: "add a webhook below"}
							{status.events.offered
								? ", or have its MCP client subscribe to "
								: ""}
							{status.events.offered && <code>agent.notified</code>}.
						</p>
					)}
					{status.missingGrants.length > 0 && (
						<p className="analytics-notice">
							{agentName} lacks grants that board work needs:{" "}
							{status.missingGrants
								.map((grant) => AGENT_TOKEN_PERMISSIONS[grant])
								.join(", ")}
							.
						</p>
					)}
				</>
			)}
		</section>
	);
}

/** An agent's status and its webhook, which a change to the webhook ties together. */
export function AgentReach({
	onChanged,
	...webhook
}: Parameters<typeof AgentWebhookCard>[0]) {
	const [changes, setChanges] = useState(0);
	return (
		<>
			<AgentNotificationsCard
				agentId={webhook.agentId}
				agentName={webhook.agentName}
				changes={changes}
			/>
			<AgentWebhookCard
				{...webhook}
				onChanged={(message) => {
					setChanges((many) => many + 1);
					onChanged(message);
				}}
			/>
		</>
	);
}
