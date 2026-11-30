// Temporary git repositories for the workspace change tests.
import { execFileSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const tempDirs: string[] = [];

/** Remember a temporary directory for `removeChangeRepos`. */
export function trackTempDir(dir: string): string {
	tempDirs.push(dir);
	return dir;
}

/** A git repo with committed files, `dirty.txt` and `untouched.txt` already changed before any baseline. */
export function createChangeRepo(): string {
	const dir = trackTempDir(realpathSync(mkdtempSync(join(tmpdir(), "acp-ws-changes-"))));
	const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, stdio: "ignore" });
	git("init", "-q");
	git("config", "user.email", "test@example.com");
	git("config", "user.name", "Test");
	writeFileSync(join(dir, "clean.txt"), "one\ntwo\nthree\n");
	writeFileSync(join(dir, "dirty.txt"), "a\n");
	writeFileSync(join(dir, "untouched.txt"), "x\n");
	writeFileSync(join(dir, "gone.txt"), "bye\n");
	git("add", ".");
	git("commit", "-q", "-m", "init");
	writeFileSync(join(dir, "dirty.txt"), "a\nb\n");
	writeFileSync(join(dir, "untouched.txt"), "x\ny\n");
	return dir;
}

/** Delete every directory created through this module. */
export function removeChangeRepos(): void {
	for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
}
