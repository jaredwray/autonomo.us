import type { BoardActor } from "./board.js";
import type { SynapseProposalAction } from "./synapse.js";

/** What a person can turn off, apart from the channel itself. */
export const PERSON_NOTICE_GROUPS = {
	direct: "What concerns you by name",
	admin: "What waits for a workspace admin",
} as const;
export type PersonNoticeGroup = keyof typeof PERSON_NOTICE_GROUPS;

/**
 * One thing that a person must hear of outside the dashboard. It has names
 * and ids, and no message text.
 */
export type PersonNotice =
	| {
			/** An agent asks a question on a card, and waits for the answer. */
			type: "card.question";
			at: string;
			cardId: string;
			revision: number;
			title: string;
			by: BoardActor;
	  }
	| {
			type: "card.assigned";
			at: string;
			cardId: string;
			revision: number;
			title: string;
			by: BoardActor;
	  }
	| {
			type: "thread.mentioned";
			at: string;
			threadId: string;
			cardId: string | null;
			subject: string;
			seq: number;
			by: BoardActor;
	  }
	| {
			/** `by`: who asks for the decision. */
			type: "decision.assigned";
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
