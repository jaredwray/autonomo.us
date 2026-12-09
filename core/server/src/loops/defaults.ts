import {
	LOOP_DEFAULTS,
	type LoopMetric,
	type LoopMetricInput,
	type LoopStep,
	type LoopWorkflow,
	type LoopWorkflowInput,
} from "@autonomo.us/common";
import { ServiceError } from "../service-error.js";

/**
 * A step id made from its name: lowercase letters, digits, and hyphens, at
 * most 60 characters, `-2`, `-3` on a repeat, and `step-<n>` for a name with
 * no letters or digits. Adds the id to `taken`.
 */
export function stepId(name: string, taken: Set<string>, n = taken.size + 1) {
	const base =
		String(name ?? "")
			.normalize("NFKD")
			.replace(/\p{M}+/gu, "")
			.toLowerCase()
			.replace(/[^a-z0-9]+/g, "-")
			.replace(/^-+|-+$/g, "")
			.slice(0, 60)
			.replace(/-+$/, "") || `step-${n}`;
	let id = base;
	for (let i = 2; taken.has(id); i++) {
		const suffix = `-${i}`;
		id = `${base.slice(0, 60 - suffix.length).replace(/-+$/, "")}${suffix}`;
	}
	taken.add(id);
	return id;
}

/**
 * The full workflow for one sent with parts left out. `current` is the
 * loop's stored workflow on publish: what is left out keeps its value, not
 * the global default. What comes back is validated afterwards as before.
 */
export function completeWorkflow(
	input: LoopWorkflowInput,
	current?: LoopWorkflow,
): LoopWorkflow {
	if (!input || typeof input !== "object") return input as LoopWorkflow;
	const { actor, verifier, steps: sent, ...rest } = input;
	if (sent !== undefined && (actor || verifier))
		throw new ServiceError(
			"Send either the workflow steps, or who does the work and who verifies it, not both.",
		);
	const triggerCount =
		rest.triggerCount ?? current?.triggerCount ?? LOOP_DEFAULTS.triggerCount;
	const decisionKey =
		rest.decisionKey ?? current?.decisionKey ?? LOOP_DEFAULTS.decisionKey;
	let steps: LoopStep[];
	if (Array.isArray(sent)) {
		const taken = new Set(
			sent.flatMap((s) => (typeof s?.id === "string" ? [s.id] : [])),
		);
		steps = sent.map((step, index) => {
			if (!step || typeof step !== "object") return step as LoopStep;
			const id = step.id ?? stepId(step.name, taken, index + 1);
			const assignee =
				step.assignee === undefined && step.kind === "decision"
					? null
					: step.assignee;
			return { ...step, id, assignee } as LoopStep;
		});
	} else if (sent !== undefined) steps = sent as unknown as LoopStep[];
	else if (actor || verifier) {
		if (!actor || !verifier)
			throw new ServiceError("Choose who does the work and who verifies it.");
		const named = LOOP_DEFAULTS.steps;
		steps = [
			{ ...named.decision, kind: "decision", assignee: null },
			{ ...named.action, kind: "action", assignee: actor },
			{ ...named.verify, kind: "verify", assignee: verifier },
		];
	} else if (current) steps = structuredClone(current.steps);
	else throw new ServiceError("Choose who does the work and who verifies it.");
	return { triggerCount, decisionKey, steps };
}

/** The full metric for one sent with parts left out. */
export function completeMetric(
	input: LoopMetricInput,
	loopName: string,
): LoopMetric {
	if (!input || typeof input !== "object") return input as LoopMetric;
	return {
		...input,
		name: input.name ?? loopName,
		source: input.source ?? LOOP_DEFAULTS.metricSource,
		staleAfterMinutes:
			input.staleAfterMinutes ?? LOOP_DEFAULTS.staleAfterMinutes,
	};
}
