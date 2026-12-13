import { describe, expect, it } from "vitest";
import {
	BOARD_LIMITS,
	boardTag,
	boardTagProblem,
	boardTags,
} from "../src/index.js";

describe("board tags", () => {
	it("writes a tag in one form", () => {
		expect(boardTag("  Needs   Design ")).toBe("needs-design");
		expect(boardTag("Billing/Invoices")).toBe("billing/invoices");
		expect(boardTag("v1.2_rc")).toBe("v1.2_rc");
		expect(boardTag("Ünïcode")).toBe("ünïcode");
	});

	it("says what is wrong with a tag", () => {
		expect(boardTagProblem("bug")).toBeNull();
		expect(boardTagProblem("2026-q4")).toBeNull();
		expect(boardTagProblem("")).toBe("A tag cannot be empty.");
		expect(boardTagProblem("-bug")).toContain("starts with a letter or digit");
		expect(boardTagProblem("bug!")).toContain("starts with a letter or digit");
		expect(boardTagProblem("x".repeat(BOARD_LIMITS.tagLength))).toBeNull();
		expect(boardTagProblem("x".repeat(BOARD_LIMITS.tagLength + 1))).toBe(
			`A tag is at most ${BOARD_LIMITS.tagLength} characters.`,
		);
	});

	it("keeps a card's tags in the order given, without repeats", () => {
		expect(boardTags(["Bug", "ux", "bug", " UX "])).toEqual({
			tags: ["bug", "ux"],
		});
		expect(boardTags([])).toEqual({ tags: [] });
		// Repeats do not count against the limit.
		const many = Array.from({ length: BOARD_LIMITS.tags }, (_, n) => `t${n}`);
		expect(boardTags([...many, "T0"])).toEqual({ tags: many });
		expect(boardTags([...many, "one-more"])).toEqual({
			problem: `A card has at most ${BOARD_LIMITS.tags} tags.`,
		});
		expect(boardTags("bug")).toEqual({
			problem: "Tags are a list of words.",
		});
		expect(boardTags([1])).toEqual({ problem: "A tag is a word." });
		expect(boardTags(["ok", "-no"])).toMatchObject({
			problem: expect.stringContaining("starts with a letter or digit"),
		});
	});
});
