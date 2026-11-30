import { mkdtempSync, realpathSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { captureWorkspaceBaseline, collectWorkspaceChanges } from "../extensions/workspace-changes.js";
import { createChangeRepo, removeChangeRepos, trackTempDir } from "./change-repo.js";

afterEach(removeChangeRepos);


describe("workspace changes", () => {
	it("reports files changed after the baseline with their old and new text", async () => {
		const dir = createChangeRepo();
		const baseline = await captureWorkspaceBaseline(dir);
		expect(baseline).toBeDefined();

		writeFileSync(join(dir, "clean.txt"), "one\nTWO\nthree\n");
		writeFileSync(join(dir, "dirty.txt"), "a\nb\nc\n");
		writeFileSync(join(dir, "new.txt"), "fresh\n");
		unlinkSync(join(dir, "gone.txt"));

		const changes = await collectWorkspaceChanges(baseline!);
		const byName = new Map(changes.map((change) => [change.path.slice(dir.length + 1), change]));
		expect([...byName.keys()].sort()).toEqual(["clean.txt", "dirty.txt", "gone.txt", "new.txt"]);
		expect(byName.get("clean.txt")).toMatchObject({ oldText: "one\ntwo\nthree\n", newText: "one\nTWO\nthree\n" });
		// Measured from the dirty content at the baseline, not from the commit.
		expect(byName.get("dirty.txt")).toMatchObject({ oldText: "a\nb\n", newText: "a\nb\nc\n" });
		expect(byName.get("new.txt")).toMatchObject({ oldText: "", newText: "fresh\n" });
		expect(byName.get("gone.txt")).toMatchObject({ oldText: "bye\n", newText: "" });
	});

	it("does not track directories outside a git work tree", async () => {
		const dir = trackTempDir(realpathSync(mkdtempSync(join(tmpdir(), "acp-ws-nogit-"))));
		expect(await captureWorkspaceBaseline(dir)).toBeUndefined();
	});
});
