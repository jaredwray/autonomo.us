import {
	AGENT_WEBHOOK_EVENTS,
	type AgentWebhook,
	type AgentWebhookTestResult,
	type UpdateAgentWebhookRequest,
} from "@autonomo.us/common";
import { AgentWebhookError } from "../agent-webhooks/errors.js";
import type { AgentWebhooks } from "../agent-webhooks/webhooks.js";
import { type McpAgent, RpcError } from "../mcp/server.js";

export type OwnWebhookOptions = {
	webhooks: Pick<AgentWebhooks, "setByAgent" | "test">;
	/** Proves that a URL agrees to be sent events, or throws a callback error. */
	verify(id: string, url: string, secret: string): Promise<void>;
	/** Writes a line in the agent's history. */
	note(agent: McpAgent, detail: string): Promise<unknown>;
	now?: () => number;
};
type Change = Pick<UpdateAgentWebhookRequest, "url" | "events" | "enabled">;

const MINUTE = 60_000;
/** URLs one agent may have checked in an hour, each a POST to a host it names. */
const CHECKS_PER_HOUR = 5;
/** Why a URL did not prove itself, by the reason of a callback error. */
const REFUSED: Record<string, string> = {
	challenge_failed: "it did not echo the challenge in a 2xx JSON response",
	timeout: "it did not answer within 10 seconds",
	unreachable: "it could not be reached at a public address",
};

/** Lets a key through `times` in `perMs`, counted in this process. */
class Pace {
	private readonly used = new Map<string, number[]>();
	constructor(
		private readonly times: number,
		private readonly perMs: number,
	) {}
	take(key: string, now: number): boolean {
		for (const [other, at] of this.used)
			if ((at.at(-1) ?? 0) <= now - this.perMs) this.used.delete(other);
		const recent = (this.used.get(key) ?? []).filter(
			(at) => at > now - this.perMs,
		);
		if (recent.length >= this.times) return false;
		this.used.set(key, [...recent, now]);
		return true;
	}
}

/**
 * The webhook an agent sets for itself, over MCP. The caller has checked the
 * agent's grant. A new URL must prove itself before it is stored, so an agent
 * cannot have the gateway POST to a host that did not agree.
 */
export class OwnWebhook {
	private readonly now: () => number;
	private readonly checks = new Pace(CHECKS_PER_HOUR, 60 * MINUTE);
	private readonly tests = new Pace(1, MINUTE);
	constructor(private readonly options: OwnWebhookOptions) {
		this.now = options.now ?? Date.now;
	}

	async set(
		agent: McpAgent,
		change: Change,
	): Promise<{ webhook: AgentWebhook; secret?: string }> {
		if (Object.values(change).every((value) => value === undefined))
			throw new AgentWebhookError("Give url, events, or enabled.");
		const saved = await this.options.webhooks.setByAgent(
			agent.workspace.id,
			agent.actor,
			change,
			(url, secret) => this.verify(agent.actor.id, url, secret),
		);
		await this.options
			.note(agent, described(change, saved.webhook, !!saved.secret))
			.catch(() => {});
		return saved;
	}

	private async verify(agentId: string, url: string, secret: string) {
		if (!this.checks.take(agentId, this.now()))
			throw new AgentWebhookError(
				`You can have ${CHECKS_PER_HOUR} URLs checked in an hour. Try again later.`,
				429,
			);
		try {
			await this.options.verify(`agent-webhook:${agentId}`, url, secret);
		} catch (error) {
			const reason = error instanceof RpcError ? error.data?.reason : undefined;
			if (typeof reason !== "string") throw error;
			throw new AgentWebhookError(
				`The URL was not stored (${reason}): ${REFUSED[reason] ?? "it could not be verified"}.`,
			);
		}
	}

	async test(agent: McpAgent): Promise<AgentWebhookTestResult> {
		if (!this.tests.take(agent.actor.id, this.now()))
			throw new AgentWebhookError(
				"You can test your webhook once in a minute. Try again later.",
				429,
			);
		return this.options.webhooks.test(
			agent.workspace.id,
			agent.actor.id,
			agent.actor.name,
		);
	}
}

/** The change for the agent's history. Only the host: a path can hold a secret. */
function described(
	{ events, enabled }: Change,
	webhook: AgentWebhook,
	moved: boolean,
): string {
	const parts = [
		moved && `set its webhook to ${new URL(webhook.url).host}`,
		events &&
			`chose what wakes it: ${webhook.events.map((group) => AGENT_WEBHOOK_EVENTS[group].toLowerCase()).join(", ")}`,
		enabled === false && "paused its webhook",
		enabled === true && !moved && "started its webhook",
	].filter((part): part is string => !!part);
	return `The agent ${parts.join("; ") || "kept its webhook as it was"}.`;
}
