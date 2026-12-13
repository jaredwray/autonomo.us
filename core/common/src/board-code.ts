import { BOARD_LIMITS, type BoardPullRequest } from "./board.js";

/** One line of a diff's hunk, with its numbers in the old and new file. */
export type BoardDiffLine = {
	kind: "add" | "del" | "ctx" | "meta";
	/** Its number in the old file: on a removed or unchanged line. */
	old?: number;
	/** Its number in the new file: on an added or unchanged line. */
	new?: number;
	text: string;
};
export type BoardDiffHunk = {
	/** The `@@ -1,4 +1,5 @@ …` line. */
	header: string;
	lines: BoardDiffLine[];
};
/** One file of a unified diff. */
export type BoardDiffFile = {
	/** The file's path after the change; before it, for a deleted file. */
	path: string;
	/** Its path before a rename. */
	oldPath?: string;
	status: "added" | "deleted" | "renamed" | "modified";
	binary: boolean;
	additions: number;
	deletions: number;
	hunks: BoardDiffHunk[];
};

/**
 * What is wrong with a pull request link, or null. It is an absolute https
 * URL without a user name or password, so the dashboard can show it as a link.
 */
export function boardPullRequestProblem(value: unknown): string | null {
	const problem =
		"A pull request is the https link to it, such as https://github.com/owner/repo/pull/12.";
	if (typeof value !== "string" || !value.trim()) return problem;
	if (value.trim().length > BOARD_LIMITS.prLength)
		return `A pull request link is at most ${BOARD_LIMITS.prLength} characters.`;
	let url: URL;
	try {
		url = new URL(value.trim());
	} catch {
		return problem;
	}
	if (url.protocol !== "https:" || url.username || url.password) return problem;
	return null;
}

const GITHUB_PULL = /^\/([^/]+)\/([^/]+)\/pull\/([1-9]\d{0,9})(?:\/|$)/;

/**
 * A pull request link as a card keeps it. A github.com pull request is
 * normalised to its address, without a tab, query, or fragment, and named by
 * its repository and number. Check it with `boardPullRequestProblem` first.
 */
export function boardPullRequest(
	link: string,
): Pick<BoardPullRequest, "url" | "repo" | "number"> {
	const url = new URL(link.trim());
	const github =
		url.hostname === "github.com" || url.hostname === "www.github.com";
	const match = github ? GITHUB_PULL.exec(url.pathname) : null;
	if (!match) return { url: url.href };
	const [, owner, repo, number] = match;
	return {
		url: `https://github.com/${owner}/${repo}/pull/${number}`,
		repo: `${owner}/${repo}`,
		number: Number(number),
	};
}

/** How a pull request is named: `owner/repo#12`, or its host and path. */
export function boardPullRequestName(
	pr: Pick<BoardPullRequest, "url" | "repo" | "number">,
): string {
	if (pr.repo && pr.number !== undefined) return `${pr.repo}#${pr.number}`;
	try {
		const url = new URL(pr.url);
		return `${url.hostname}${url.pathname === "/" ? "" : url.pathname}`;
	} catch {
		return pr.url;
	}
}

/** A path in a header, without its `a/` or `b/`, quotes, or a timestamp. */
function headerPath(raw: string): string | null {
	let path = raw.replace(/\t.*$/, "").trim();
	if (path.startsWith('"') && path.endsWith('"') && path.length > 1)
		path = path.slice(1, -1);
	if (path === "/dev/null") return null;
	return path.replace(/^[ab]\//, "");
}

const HUNK = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;
const GIT_HEADER = /^diff --git "?a\/(.+?)"? "?b\/(.+?)"?$/;

/**
 * The files of a unified diff, as `git diff` prints it. A diff without
 * `diff --git` lines is split on its `---` and `+++` lines. Lines in a hunk
 * are counted, so a removed line that starts `--` is not taken for a header.
 * What is not a diff gives no files.
 */
export function parseBoardDiff(text: string): BoardDiffFile[] {
	const lines = text.replace(/\r\n?/g, "\n").split("\n");
	if (lines.at(-1) === "") lines.pop();
	const files: BoardDiffFile[] = [];
	let file: BoardDiffFile | null = null;
	/** Whether the file's header came from `diff --git`, and has not had `---` yet. */
	let gitHeader = false;
	let hunk: BoardDiffHunk | null = null;
	let oldLeft = 0;
	let newLeft = 0;
	let oldAt = 0;
	let newAt = 0;
	const start = (path: string): BoardDiffFile => {
		const next: BoardDiffFile = {
			path,
			status: "modified",
			binary: false,
			additions: 0,
			deletions: 0,
			hunks: [],
		};
		files.push(next);
		hunk = null;
		return next;
	};
	for (const line of lines) {
		// Inside a hunk, its counts say which lines are its own.
		if (hunk && (oldLeft > 0 || newLeft > 0)) {
			const rows: BoardDiffLine[] = (hunk as BoardDiffHunk).lines;
			const sign = line[0];
			if (sign === "+" && newLeft > 0) {
				rows.push({ kind: "add", new: newAt++, text: line.slice(1) });
				newLeft--;
				if (file) file.additions++;
				continue;
			}
			if (sign === "-" && oldLeft > 0) {
				rows.push({ kind: "del", old: oldAt++, text: line.slice(1) });
				oldLeft--;
				if (file) file.deletions++;
				continue;
			}
			if ((sign === " " || line === "") && oldLeft > 0 && newLeft > 0) {
				rows.push({
					kind: "ctx",
					old: oldAt++,
					new: newAt++,
					text: line.slice(1),
				});
				oldLeft--;
				newLeft--;
				continue;
			}
			if (sign === "\\") {
				rows.push({ kind: "meta", text: line });
				continue;
			}
			// A short hunk: what follows is read as headers again.
			hunk = null;
		}
		if (line.startsWith("\\") && hunk) {
			(hunk as BoardDiffHunk).lines.push({ kind: "meta", text: line });
			continue;
		}
		const git = GIT_HEADER.exec(line);
		if (git) {
			file = start(git[2]);
			if (git[1] !== git[2]) file.oldPath = git[1];
			gitHeader = true;
			continue;
		}
		if (line.startsWith("--- ")) {
			const path = headerPath(line.slice(4));
			if (!file || !gitHeader) file = start(path ?? "");
			gitHeader = false;
			if (path === null) file.status = "added";
			else if (!file.path) file.path = path;
			else if (path !== file.path) file.oldPath = path;
			continue;
		}
		if (line.startsWith("+++ ") && file) {
			const path = headerPath(line.slice(4));
			if (path === null) {
				file.status = "deleted";
				if (!file.path && file.oldPath) file.path = file.oldPath;
			} else {
				if (file.path && file.path !== path && file.status !== "added")
					file.oldPath = file.oldPath ?? file.path;
				file.path = path;
			}
			continue;
		}
		const header = HUNK.exec(line);
		if (header && file) {
			hunk = { header: line, lines: [] };
			file.hunks.push(hunk);
			oldAt = Number(header[1]);
			newAt = Number(header[3]);
			oldLeft = header[2] === undefined ? 1 : Number(header[2]);
			newLeft = header[4] === undefined ? 1 : Number(header[4]);
			gitHeader = false;
			continue;
		}
		if (!file || hunk) continue;
		if (line.startsWith("new file mode")) file.status = "added";
		else if (line.startsWith("deleted file mode")) file.status = "deleted";
		else if (line.startsWith("rename from ")) {
			file.oldPath = line.slice("rename from ".length);
			file.status = "renamed";
		} else if (line.startsWith("rename to ")) {
			file.path = line.slice("rename to ".length);
			file.status = "renamed";
		} else if (line.startsWith("Binary files ") || line === "GIT binary patch")
			file.binary = true;
	}
	return files
		.filter((each) => each.path)
		.map((each) => {
			if (each.oldPath === each.path) delete each.oldPath;
			if (each.status === "modified" && each.oldPath) each.status = "renamed";
			if (each.status === "added" || each.status === "deleted")
				delete each.oldPath;
			return each;
		});
}

/** How many files a diff touches, and its lines added and removed. */
export function boardDiffStats(files: readonly BoardDiffFile[]): {
	files: number;
	additions: number;
	deletions: number;
} {
	return {
		files: files.length,
		additions: files.reduce((sum, file) => sum + file.additions, 0),
		deletions: files.reduce((sum, file) => sum + file.deletions, 0),
	};
}

/** A diff's counts in a few words: `3 files, +120 −14`. */
export function boardDiffSummary(stats: {
	files: number;
	additions: number;
	deletions: number;
}): string {
	return `${stats.files} ${stats.files === 1 ? "file" : "files"}, +${stats.additions} −${stats.deletions}`;
}
