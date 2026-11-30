// Files a native agy shell command changed, found by comparing the git work tree before and after it.
// Mirrors Pi's own bash change tracking (pi `core/tools/workspace-changes.ts`), which published Pi versions
// do not export yet.
import { execFile } from "node:child_process";
import { readFile, stat } from "node:fs/promises";
import { join } from "node:path";

/** A file whose content differs from the baseline; a missing side is an empty string. */
export interface WorkspaceFileChange {
	/** Absolute path of the file. */
	path: string;
	oldText: string;
	newText: string;
}

/** The dirty files of a git work tree at one moment. */
export interface WorkspaceBaseline {
	root: string;
	/** Each changed or untracked file, by repository-relative path. */
	dirty: Map<string, DirtyFile>;
}

interface DirtyFile {
	/** `mtimeMs:size`, or undefined when the file did not exist. */
	stamp: string | undefined;
	/** Content then; undefined when missing, binary or too large to compare. */
	text: string | undefined;
}

/** Larger work trees are not tracked: reading every dirty file at each snapshot would cost too much. */
const MAX_DIRTY_FILES = 200;
const MAX_FILE_BYTES = 512 * 1024;
const MAX_REPORTED_FILES = 20;
/** Changed text kept per command, so a mass rewrite does not bloat the session file. */
const MAX_TOTAL_CHARS = 200_000;
const GIT_TIMEOUT_MS = 2_000;
// `--no-optional-locks`: status must not take index.lock, or it would race git commands of other sessions.
const STATUS_ARGS = ["--no-optional-locks", "status", "--porcelain=v1", "-z", "--untracked-files=all"];

/** Record the dirty files of the git work tree around `cwd`; undefined outside git or for very dirty trees. */
export async function captureWorkspaceBaseline(cwd: string): Promise<WorkspaceBaseline | undefined> {
	const [root, status] = await Promise.all([runGit(cwd, ["rev-parse", "--show-toplevel"]), runGit(cwd, STATUS_ARGS)]);
	if (root === undefined || status === undefined) return undefined;
	const paths = parseStatusPaths(status);
	if (paths.length > MAX_DIRTY_FILES) return undefined;
	const rootPath = root.trim();
	const files = await Promise.all(paths.map((path) => readDirtyFile(join(rootPath, path))));
	const dirty = new Map<string, DirtyFile>();
	for (const [index, path] of paths.entries()) dirty.set(path, files[index]!);
	return { root: rootPath, dirty };
}

/** Every file whose content differs from the baseline: newly dirty, changed again, reverted or deleted. */
export async function collectWorkspaceChanges(baseline: WorkspaceBaseline): Promise<WorkspaceFileChange[]> {
	const status = await runGit(baseline.root, STATUS_ARGS);
	if (status === undefined) return [];
	const candidates = new Set([...baseline.dirty.keys(), ...parseStatusPaths(status)]);
	const changes: WorkspaceFileChange[] = [];
	let totalChars = 0;
	for (const path of candidates) {
		if (changes.length >= MAX_REPORTED_FILES || totalChars >= MAX_TOTAL_CHARS) break;
		const absolute = join(baseline.root, path);
		const before = baseline.dirty.get(path);
		const stampNow = await fileStamp(absolute);
		if (before && before.stamp === stampNow?.key) continue;
		// A file clean at the baseline matched the index, so the index holds its old content.
		const oldText = before ? before.text : await runGit(baseline.root, ["show", `:${path}`]);
		const oldMissing = before ? before.stamp === undefined : oldText === undefined;
		const newText = stampNow ? await readText(absolute, stampNow.size) : undefined;
		// Binary or oversized content on either side cannot be shown as a diff.
		if ((oldText === undefined && !oldMissing) || (newText === undefined && stampNow)) continue;
		if ((oldText ?? "") === (newText ?? "")) continue;
		changes.push({ path: absolute, oldText: oldText ?? "", newText: newText ?? "" });
		totalChars += (oldText?.length ?? 0) + (newText?.length ?? 0);
	}
	return changes;
}

/** Status paths, both sides of a rename; `-z` keeps them unquoted. */
function parseStatusPaths(status: string): string[] {
	const fields = status.split("\0");
	const paths: string[] = [];
	for (let i = 0; i < fields.length; i++) {
		const field = fields[i]!;
		if (field.length < 4) continue;
		paths.push(field.slice(3));
		// Renames and copies are followed by their original path.
		if (field[0] === "R" || field[0] === "C") paths.push(fields[++i]!);
	}
	return paths;
}

async function readDirtyFile(path: string): Promise<DirtyFile> {
	const stamp = await fileStamp(path);
	return { stamp: stamp?.key, text: stamp ? await readText(path, stamp.size) : undefined };
}

/** `mtimeMs:size` of a regular file, which changes whenever a command writes it; undefined when missing. */
async function fileStamp(path: string): Promise<{ key: string; size: number } | undefined> {
	try {
		const stats = await stat(path);
		return stats.isFile() ? { key: `${stats.mtimeMs}:${stats.size}`, size: stats.size } : undefined;
	} catch {
		return undefined;
	}
}

/** UTF-8 text of a file, or undefined when it is binary, too large or unreadable. */
async function readText(path: string, size: number): Promise<string | undefined> {
	if (size > MAX_FILE_BYTES) return undefined;
	try {
		const text = await readFile(path, "utf8");
		return text.includes("\0") ? undefined : text;
	} catch {
		return undefined;
	}
}

function runGit(cwd: string, args: readonly string[]): Promise<string | undefined> {
	return new Promise((resolve) => {
		execFile(
			"git",
			args,
			{ cwd, encoding: "utf8", timeout: GIT_TIMEOUT_MS, maxBuffer: 16 * 1024 * 1024 },
			(error, stdout) => resolve(error ? undefined : stdout),
		);
	});
}
