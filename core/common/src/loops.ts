import type { DecisionRoute, OrgActorRef } from "./organization.js";

export type LoopSourceActor = OrgActorRef | { kind: "api-token"; id: string };

export type LoopMetric = {
	name: string;
	source: string;
	direction: "at_least" | "at_most";
	target: number;
	staleAfterMinutes: number;
};
export type LoopStep = {
	id: string;
	kind: "decision" | "action" | "task" | "verify";
	name: string;
	/** Decision assignment is resolved through the organization's decision rule. */
	assignee: OrgActorRef | null;
	/** Optional USD cents authorized for this action. */
	maxCostCents?: number;
};
export type LoopWorkflow = {
	triggerCount: number;
	decisionKey: string;
	steps: LoopStep[];
};
/** What the server fills in when a loop's settings leave something out. */
export const LOOP_DEFAULTS = {
	staleAfterMinutes: 1440,
	triggerCount: 1,
	decisionKey: "loop-change",
	metricSource: "Reported observations",
	steps: {
		decision: { id: "review", name: "Review the proposed change" },
		action: { id: "action", name: "Carry out the approved change" },
		verify: { id: "verify", name: "Verify the outcome" },
	},
} as const;

/** A step as sent: the id defaults to a slug of the name, a decision's assignee to none. */
export type LoopStepInput = Omit<LoopStep, "id" | "assignee"> & {
	id?: string;
	assignee?: OrgActorRef | null;
};
/** A workflow as sent. Anything left out gets a default; see `LOOP_DEFAULTS`. */
export type LoopWorkflowInput = {
	triggerCount?: number;
	decisionKey?: string;
	steps?: LoopStepInput[];
	/** Without `steps`: who does the work. */
	actor?: OrgActorRef;
	/** Without `steps`: who verifies it. */
	verifier?: OrgActorRef;
};
export type LoopMetricInput = Pick<LoopMetric, "direction" | "target"> &
	Partial<Pick<LoopMetric, "name" | "source" | "staleAfterMinutes">>;
export type CreateLoop = {
	name: string;
	goal: string;
	/** Defaults to the caller's position when they hold exactly one. */
	ownerPositionId?: string;
	metric: LoopMetricInput;
	workflow: LoopWorkflowInput;
};
export type PublishLoopWorkflow = {
	expectedVersion: number;
	target?: number;
	staleAfterMinutes?: number;
	/** A count or key left out keeps the loop's current one. */
	workflow: LoopWorkflowInput;
};
export type LoopObservationInput = {
	eventId: string;
	workId: string;
	workRevision: string;
	observedAt: string;
	numerator: number;
	denominator: number;
	/** This observation should count toward the trigger for this work revision. */
	trigger: boolean;
	evidence?: string;
};
export type LoopObservation = LoopObservationInput & { actor: LoopSourceActor };
export type LoopSamplesPage = {
	observations: LoopObservation[];
	next: string | null;
};
export type LoopMetricPoint = {
	day: string;
	numerator: number;
	denominator: number;
	value: number | null;
};
export type LoopSummary = {
	name: string;
	goal: string;
	ownerPositionId: string;
	metric: LoopMetric;
	id: string;
	ownerName: string;
	version: number;
	current: LoopMetricPoint | null;
	trend: LoopMetricPoint[];
	change: number | null;
	lastObservedAt: string | null;
	status: "on_target" | "off_target" | "stale" | "no_data";
	activeRuns: number;
	pendingDecisions: number;
};
export type LoopRun = {
	id: string;
	loopId: string;
	workId: string;
	workRevision: string;
	version: number;
	workflow: LoopWorkflow;
	stepIndex: number;
	status: "active" | "completed" | "failed" | "changes_requested";
	revision: number;
	caseId: string | null;
	claimedBy: OrgActorRef | null;
	/** Pass this stable key to the external provider for a claimed step. */
	readonly executionKey?: string;
	events: {
		at: string;
		message: string;
		actor: LoopSourceActor | null;
		costCents?: number;
		evidence?: string;
	}[];
};
export type LoopDetail = LoopSummary & {
	workflow: LoopWorkflow;
	runs: LoopRun[];
	observations: LoopObservation[];
};
export type LoopRunCommand = {
	expectedRevision: number;
	action: "claim" | "complete" | "pass" | "fail";
	evidence?: string;
	costCents?: number;
};

export type LoopPreviewInput = {
	ownerPositionId?: string;
	workflow: LoopWorkflowInput;
	observations: Pick<
		LoopObservationInput,
		"eventId" | "workId" | "workRevision" | "trigger"
	>[];
};
export type LoopPreview = {
	distinctEvents: number;
	matched: { workId: string; workRevision: string; count: number }[];
	steps: LoopStep[];
	route: DecisionRoute;
};
