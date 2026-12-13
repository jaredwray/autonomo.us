import { describe, expect, it } from "vitest";
import {
	BOARD_LIMITS,
	boardDiffStats,
	boardDiffSummary,
	boardPullRequest,
	boardPullRequestName,
	boardPullRequestProblem,
	parseBoardDiff,
} from "../src/index.js";

const DIFF = `diff --git a/src/a.ts b/src/a.ts
index 1111111..2222222 100644
--- a/src/a.ts
+++ b/src/a.ts
@@ -1,4 +1,4 @@
 one
--- removed, not a header
+++ added, not a header
 three
 four
\\ No newline at end of file
@@ -10 +10,2 @@ function later()
-x
+y
+z
diff --git a/new.txt b/new.txt
new file mode 100644
--- /dev/null
+++ b/new.txt
@@ -0,0 +1 @@
+hi
diff --git a/old.txt b/old.txt
deleted file mode 100644
--- a/old.txt
+++ /dev/null
@@ -1 +0,0 @@
-bye
diff --git a/logo.png b/logo.png
Binary files a/logo.png and b/logo.png differ
diff --git a/before.ts b/after.ts
similarity index 90%
rename from before.ts
rename to after.ts
`;

describe("a coding card's pull request", () => {
	it("takes only an https link without credentials", () => {
		expect(boardPullRequestProblem("https://github.com/o/r/pull/1")).toBe(null);
		expect(boardPullRequestProblem("https://git.example.com/mr/4")).toBe(null);
		for (const bad of [
			"",
			"  ",
			"http://github.com/o/r/pull/1",
			"https://user:secret@github.com/o/r/pull/1",
			"github.com/o/r/pull/1",
			"javascript:alert(1)",
			12,
			null,
		])
			expect(boardPullRequestProblem(bad)).not.toBe(null);
		expect(
			boardPullRequestProblem(
				`https://example.com/${"x".repeat(BOARD_LIMITS.prLength)}`,
			),
		).toContain("at most");
	});

	it("names a github.com pull request by its repository and number", () => {
		const pr = boardPullRequest(
			"https://github.com/acme/api/pull/123/files?w=1#diff-1",
		);
		expect(pr).toEqual({
			url: "https://github.com/acme/api/pull/123",
			repo: "acme/api",
			number: 123,
		});
		expect(boardPullRequestName(pr)).toBe("acme/api#123");
		const other = boardPullRequest(
			"https://gitlab.com/acme/api/-/merge_requests/7",
		);
		expect(other).toEqual({
			url: "https://gitlab.com/acme/api/-/merge_requests/7",
		});
		expect(boardPullRequestName(other)).toBe(
			"gitlab.com/acme/api/-/merge_requests/7",
		);
	});
});

describe("a coding card's diff", () => {
	it("reads the files of a git diff, with their lines numbered", () => {
		const files = parseBoardDiff(DIFF);
		expect(
			files.map(({ path, oldPath, status, binary, additions, deletions }) => ({
				path,
				oldPath,
				status,
				binary,
				additions,
				deletions,
			})),
		).toEqual([
			{
				path: "src/a.ts",
				oldPath: undefined,
				status: "modified",
				binary: false,
				additions: 3,
				deletions: 2,
			},
			{
				path: "new.txt",
				oldPath: undefined,
				status: "added",
				binary: false,
				additions: 1,
				deletions: 0,
			},
			{
				path: "old.txt",
				oldPath: undefined,
				status: "deleted",
				binary: false,
				additions: 0,
				deletions: 1,
			},
			{
				path: "logo.png",
				oldPath: undefined,
				status: "modified",
				binary: true,
				additions: 0,
				deletions: 0,
			},
			{
				path: "after.ts",
				oldPath: "before.ts",
				status: "renamed",
				binary: false,
				additions: 0,
				deletions: 0,
			},
		]);
		const [first, second] = files[0].hunks;
		expect(first.header).toBe("@@ -1,4 +1,4 @@");
		expect(first.lines).toEqual([
			{ kind: "ctx", old: 1, new: 1, text: "one" },
			{ kind: "del", old: 2, text: "-- removed, not a header" },
			{ kind: "add", new: 2, text: "++ added, not a header" },
			{ kind: "ctx", old: 3, new: 3, text: "three" },
			{ kind: "ctx", old: 4, new: 4, text: "four" },
			{ kind: "meta", text: "\\ No newline at end of file" },
		]);
		expect(second.lines).toEqual([
			{ kind: "del", old: 10, text: "x" },
			{ kind: "add", new: 10, text: "y" },
			{ kind: "add", new: 11, text: "z" },
		]);
		const stats = boardDiffStats(files);
		expect(stats).toEqual({ files: 5, additions: 4, deletions: 3 });
		expect(boardDiffSummary(stats)).toBe("5 files, +4 \u22123");
	});

	it("reads CRLF line ends and a diff without git's headers", () => {
		expect(parseBoardDiff(DIFF.replace(/\n/g, "\r\n"))).toEqual(
			parseBoardDiff(DIFF),
		);
		const plain = parseBoardDiff(
			"--- a/q.txt\n+++ b/q.txt\n@@ -1 +1 @@\n-a\n+b\n--- w.txt\t2026-01-01\n+++ w.txt\t2026-01-02\n@@ -1 +1 @@\n-c\n+d\n",
		);
		expect(plain.map((file) => [file.path, file.status])).toEqual([
			["q.txt", "modified"],
			["w.txt", "modified"],
		]);
	});

	it("finds no files in what is not a diff", () => {
		expect(parseBoardDiff("")).toEqual([]);
		expect(parseBoardDiff("hello\nworld\n")).toEqual([]);
		expect(parseBoardDiff("@@ -1 +1 @@\n-a\n+b\n")).toEqual([]);
	});
});
