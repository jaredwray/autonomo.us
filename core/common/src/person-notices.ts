import type { BoardActor } from "./board.js";
import type { BudgetPolicy } from "./budgets.js";
import type { SynapseProposalAction } from "./synapse.js";

/** What a person can turn off, apart from the channel itself. */
export const PERSON_NOTICE_GROUPS = {
	direct: "What concerns you by name",
	admin: "What waits for a workspace admin",
	threads: "Every reply in your threads",
} as const;
export type PersonNoticeGroup = keyof typeof PERSON_NOTICE_GROUPS;
/** Off until the person turns them on: agents can write a lot in a thread. */
export const PERSON_NOTICE_GROUPS_OFF: readonly PersonNoticeGroup[] = [
	"threads",
];

/**
 * One thing that a person must hear of outside the dashboard. It has names
 * and ids, and no message text.
 */
export type PersonNotice =
	| {
			/**
			 * `card.question`: an agent asks a question on a card, and waits for
			 * the answer. `card.review`: a card is in In review.
			 */
			type: "card.question" | "card.review" | "card.assigned";
			at: string;
			cardId: string;
			revision: number;
			title: string;
			by: BoardActor;
	  }
	| {
			/** `thread.replied`: a message that does not mention the person. */
			type: "thread.mentioned" | "thread.replied";
			at: string;
			threadId: string;
			cardId: string | null;
			subject: string;
			seq: number;
			by: BoardActor;
	  }
	| {
			/**
			 * `decision.unassigned`: nobody can decide, so an admin must choose
			 * who does. `by`: who asks for the decision.
			 */
			type: "decision.assigned" | "decision.unassigned";
			at: string;
			caseId: string;
			cardId: string | null;
			by: BoardActor;
	  }
	| {
			type: "proposal.waiting";
			at: string;
			proposalId: string;
			action: SynapseProposalAction;
			title: string;
			by: BoardActor;
	  }
	| {
			/** A budget has no money left. What it covers stops until `resetsAt`. */
			type: "budget.used_up";
			at: string;
			budgetId: string;
			covers: BudgetPolicy["covers"];
			limitUsd: number;
			period: BudgetPolicy["period"];
			resetsAt: string;
			by: BoardActor;
	  }
	| {
			type: "agent.token_expiring";
			at: string;
			agentId: string;
			name: string;
			expiresAt: string;
			by: BoardActor;
	  };
/** What a channel shows. `url` is a hash route of the dashboard. */
export type PersonMessage = {
	title: string;
	body: string;
	/** A newer message with the same tag replaces the older one. */
	tag: string;
	url: string;
	urgency: "high" | "normal";
};
