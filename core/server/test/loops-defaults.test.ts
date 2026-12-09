import { LOOP_DEFAULTS, type LoopWorkflow } from "@autonomo.us/common";
import { describe, expect, it } from "vitest";
import {
	completeMetric,
	completeWorkflow,
	stepId,
} from "../src/loops/defaults.js";

const actor = { kind: "agent" as const, id: "splice" };
const verifier = { kind: "user" as const, id: "qc" };

describe("loop setting defaults", () => {
	it("builds the three default steps from who does the work and who verifies", () => {
		expect(completeWorkflow({ actor, verifier })).toEqual({
			triggerCount: 1,
			decisionKey: "loop-change",
			steps: [
				{
					id: "review",
					kind: "decision",
					name: "Review the proposed change",
					assignee: null,
				},
				{
					id: "action",
					kind: "action",
					name: "Carry out the approved change",
					assignee: actor,
				},
				{
					id: "verify",
					kind: "verify",
					name: "Verify the outcome",
					assignee: verifier,
				},
			],
		});
		expect(LOOP_DEFAULTS.decisionKey).toBe("loop-change");
	});

	it("refuses steps sent together with an actor or verifier, or only one of the two", () => {
		expect(() =>
			completeWorkflow({
				actor,
				steps: [{ kind: "decision", name: "Review" }],
			}),
		).toThrow("not both");
		expect(() => completeWorkflow({ actor })).toThrow(
			"Choose who does the work and who verifies it.",
		);
		expect(() => completeWorkflow({})).toThrow(
			"Choose who does the work and who verifies it.",
		);
	});

	it("fills step ids from names and a decision's assignee with none", () => {
		const { steps } = completeWorkflow({
			steps: [
				{ kind: "decision", name: "Retry?" },
				{ kind: "action", name: "Render it", assignee: actor },
				{ kind: "task", name: "Render it", assignee: actor },
				{ kind: "task", name: "★★", assignee: actor },
				{ id: "check", kind: "verify", name: "Check", assignee: verifier },
			],
		});
		expect(steps.map((s) => s.id)).toEqual([
			"retry",
			"render-it",
			"render-it-2",
			"step-4",
			"check",
		]);
		expect(steps[0].assignee).toBeNull();
		// An action left without an assignee stays without one, for validation to refuse.
		expect(
			completeWorkflow({
				steps: [{ kind: "action", name: "Do" }],
			}).steps[0],
		).not.toHaveProperty("assignee", null);
	});

	it("makes slugs of at most 60 characters and skips ids already taken", () => {
		const taken = new Set(["review"]);
		expect(stepId("Review", taken)).toBe("review-2");
		const long = stepId("a".repeat(80), new Set());
		expect(long).toHaveLength(60);
		const set = new Set([long]);
		expect(stepId("a".repeat(80), set)).toBe(`${"a".repeat(58)}-2`);
		expect(stepId("Café déjà vu", new Set())).toBe("cafe-deja-vu");
	});

	it("keeps the loop's current count, key, and steps on a publish that leaves them out", () => {
		const current: LoopWorkflow = {
			triggerCount: 3,
			decisionKey: "continuity",
			steps: [
				{ id: "r", kind: "decision", name: "R", assignee: null },
				{ id: "a", kind: "action", name: "A", assignee: actor },
				{ id: "v", kind: "verify", name: "V", assignee: verifier },
			],
		};
		expect(completeWorkflow({}, current)).toEqual(current);
		expect(completeWorkflow({ triggerCount: 2 }, current)).toEqual({
			...current,
			triggerCount: 2,
		});
		const swapped = completeWorkflow(
			{ actor: verifier, verifier: actor },
			current,
		);
		expect(swapped).toMatchObject({
			triggerCount: 3,
			decisionKey: "continuity",
		});
		expect(swapped.steps.map((s) => s.assignee)).toEqual([
			null,
			verifier,
			actor,
		]);
	});

	it("fills the metric's name, source, and staleness", () => {
		expect(
			completeMetric({ direction: "at_most", target: 5 }, "Shot continuity"),
		).toEqual({
			name: "Shot continuity",
			source: "Reported observations",
			direction: "at_most",
			target: 5,
			staleAfterMinutes: 1440,
		});
		const full = {
			name: "First pass",
			source: "QC",
			direction: "at_least" as const,
			target: 80,
			staleAfterMinutes: 60,
		};
		expect(completeMetric(full, "Loop")).toEqual(full);
	});
});
