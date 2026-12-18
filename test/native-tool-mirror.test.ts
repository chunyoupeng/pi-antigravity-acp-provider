import { fileURLToPath } from "node:url";

import { normalizeContext, type Model } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { describe, expect, it, vi } from "vitest";

import { nativeReplayBatches, registerToolActivity, TOOL_ACTIVITY_ENTRY } from "../extensions/tool-activity.js";
import { AntigravityAcpConnection } from "../src/acp/connection.js";
import type { AcpToolActivity } from "../src/acp/events.js";
import { AntigravityRuntime } from "../src/runtime.js";
import { buildPromptParts } from "../src/stream/context.js";
import {
	formatNativeToolMirror,
	isNativeToolMirrorMessage,
	NATIVE_TOOL_MIRROR_HEADER,
	NATIVE_TOOL_MIRROR_TYPE,
	stripNativeToolMirrorHeader,
	type NativeToolMirrorRecord,
} from "../src/stream/native-tool-mirror.js";

const fakeAgent = fileURLToPath(new URL("./fixtures/fake-agent.mjs", import.meta.url));
const model: Model<"antigravity-acp"> = {
	id: "gemini-test",
	name: "Gemini Test",
	api: "antigravity-acp",
	provider: "antigravity-acp",
	baseUrl: "",
	reasoning: true,
	input: ["text", "image"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 1_000_000,
	maxTokens: 8_192,
};

function makeMirrorText(body: string): string {
	return `${NATIVE_TOOL_MIRROR_HEADER}\n\n${body}`;
}

describe("native tool mirror formatting", () => {
	it("returns undefined when no records have finished", () => {
		const records: NativeToolMirrorRecord[] = [
			{
				toolCall: {
					toolCallId: "c1",
					title: "Read package.json",
					kind: "read",
					status: "in_progress",
					rawInput: { Path: "package.json" },
				},
			},
		];
		expect(formatNativeToolMirror(records)).toBeUndefined();
	});

	it("formats read, image read, execute, write, edit, and failed tools cleanly without base64 dumps", () => {
		const records: NativeToolMirrorRecord[] = [
			{
				toolCall: {
					toolCallId: "r1",
					title: "Read file",
					kind: "read",
					status: "completed",
					rawInput: { Path: "src/app.ts", StartLine: 10, EndLine: 25 },
					rawOutput: "10: export const x = 1;\n",
				},
			},
			{
				toolCall: {
					toolCallId: "r2",
					title: "Read image",
					kind: "read",
					status: "completed",
					rawInput: { Path: "/tmp/preview.png" },
					content: [
						{ type: "content", content: { type: "image", mimeType: "image/png", data: "BASE64_SHOULD_NOT_LEAK" } },
					],
				},
			},
			{
				toolCall: {
					toolCallId: "e1",
					title: "Run command",
					kind: "execute",
					status: "completed",
					rawInput: { CommandLine: "npm test" },
					rawOutput: "Created At: 2026-12-10\nCompleted At: 2026-12-10\nCommand exited with code 0.\n\nCommand output:\nAll 42 tests passed.\n",
				},
				fileChanges: [{ path: "src/generated.ts", lines: ["+1 export const ok = true;"] }],
			},
			{
				toolCall: {
					toolCallId: "w1",
					title: "Write file",
					kind: "edit",
					status: "completed",
				},
				created: { path: "src/new.ts", content: "export const created = true;\n" },
			},
			{
				toolCall: {
					toolCallId: "ed1",
					title: "Edit file",
					kind: "edit",
					status: "completed",
				},
				diffs: [{ path: "src/app.ts", lines: ["-10 export const x = 1;", "+10 export const x = 2;"] }],
			},
			{
				toolCall: {
					toolCallId: "f1",
					title: "Run command",
					kind: "execute",
					status: "failed",
					rawInput: { CommandLine: "false" },
					rawOutput: "Command exited with code 1.",
				},
			},
		];

		const formatted = formatNativeToolMirror(records);
		expect(formatted).toBeDefined();
		expect(formatted!.startsWith(`${NATIVE_TOOL_MIRROR_HEADER}\n\n`)).toBe(true);
		expect(formatted).toContain("### read_file src/app.ts:10-25");
		expect(formatted).toContain("export const x = 1;");
		expect(formatted).toContain("### read_file /tmp/preview.png");
		expect(formatted).toContain("[image: image/png]");
		expect(formatted).not.toContain("BASE64_SHOULD_NOT_LEAK");
		expect(formatted).toContain("### run_command: `npm test`");
		expect(formatted).toContain("All 42 tests passed.");
		expect(formatted).not.toContain("Created At:");
		expect(formatted).toContain("Modified files: src/generated.ts");
		expect(formatted).toContain("### write_file src/new.ts");
		expect(formatted).toContain("### edit_file src/app.ts");
		expect(formatted).toContain("+10 export const x = 2;");
		expect(formatted).toContain("### run_command: `false` [failed]");
	});

	it("truncates oversized per-tool output and respects turn mirror budget while retaining tool headers", () => {
		const big = "A".repeat(2_000);
		const records: NativeToolMirrorRecord[] = [
			{
				toolCall: {
					toolCallId: "r1",
					title: "Read one",
					kind: "read",
					status: "completed",
					rawInput: { Path: "one.ts" },
					rawOutput: big,
				},
			},
			{
				toolCall: {
					toolCallId: "r2",
					title: "Read two",
					kind: "read",
					status: "completed",
					rawInput: { Path: "two.ts" },
					rawOutput: big,
				},
			},
			{
				toolCall: {
					toolCallId: "r3",
					title: "Read three",
					kind: "read",
					status: "completed",
					rawInput: { Path: "three.ts" },
					rawOutput: big,
				},
			},
		];

		const formatted = formatNativeToolMirror(records, { maxPerToolChars: 400, maxTotalChars: 650 });
		expect(formatted).toBeDefined();
		expect(formatted).toContain("### read_file one.ts");
		expect(formatted).toContain("[truncated, 2000 chars total]");
		expect(formatted).toContain("### read_file two.ts");
		expect(formatted).toContain("### read_file three.ts");
		expect(formatted).toContain("[output omitted: turn mirror budget reached]");
	});

	it("identifies and strips mirrored native tool messages", () => {
		const mirrored = { role: "user" as const, content: makeMirrorText("### read_file a.ts"), timestamp: 1 };
		const mirroredBlocks = {
			role: "user" as const,
			content: [{ type: "text" as const, text: makeMirrorText("### read_file b.ts") }],
			timestamp: 2,
		};
		const regularUser = { role: "user" as const, content: "Tell me about [Antigravity native tool results]", timestamp: 3 };

		expect(isNativeToolMirrorMessage(mirrored)).toBe(true);
		expect(isNativeToolMirrorMessage(mirroredBlocks)).toBe(true);
		expect(isNativeToolMirrorMessage(regularUser)).toBe(false);
		expect(stripNativeToolMirrorHeader(makeMirrorText("### read_file a.ts"))).toBe("### read_file a.ts");
	});
});

describe("tool-activity mirroring lifecycle", () => {
	function createHarness() {
		const appendEntry = vi.fn();
		const registerEntryRenderer = vi.fn();
		const on = vi.fn();
		const sendMessage = vi.fn();
		const registerTool = vi.fn();
		const pi = { appendEntry, registerEntryRenderer, on, sendMessage, registerTool } as unknown as ExtensionAPI;
		const receive = registerToolActivity(pi, { collapseToolOutput: () => false, outputPad: () => 1 });
		const emit = (eventName: string, event: unknown = {}, ctx?: unknown) => {
			for (const [name, handler] of on.mock.calls) {
				if (name === eventName) handler(event, ctx);
			}
		};
		return { receive, emit, sendMessage };
	}

	it("flushes finished native tool calls as display:false custom_message at turn_end without duplicating on agent_end", () => {
		const h = createHarness();
		const running: AcpToolActivity = {
			sessionId: "acp-1",
			piSessionId: "pi-1",
			update: { sessionUpdate: "tool_call", toolCallId: "t1", title: "Read", kind: "read", status: "in_progress", rawInput: { Path: "package.json" } },
			toolCall: { toolCallId: "t1", title: "Read", kind: "read", status: "in_progress", rawInput: { Path: "package.json" } },
		};
		const done: AcpToolActivity = {
			...running,
			update: { sessionUpdate: "tool_call_update", toolCallId: "t1", status: "completed", rawOutput: "{\"name\":\"demo\"}" },
			toolCall: { ...running.toolCall, status: "completed", rawOutput: "{\"name\":\"demo\"}" },
		};

		h.receive(running);
		h.emit("turn_end");
		expect(h.sendMessage).not.toHaveBeenCalled();

		h.receive(done);
		expect(h.sendMessage).not.toHaveBeenCalled();

		h.emit("turn_end");
		expect(h.sendMessage).toHaveBeenCalledTimes(1);
		expect(h.sendMessage).toHaveBeenCalledWith(
			expect.objectContaining({
				customType: NATIVE_TOOL_MIRROR_TYPE,
				display: false,
				content: expect.stringContaining("### read_file package.json"),
				details: { count: 1 },
			}),
			{ triggerTurn: false },
		);

		// agent_end must not emit the same finished tool a second time.
		h.emit("agent_end");
		expect(h.sendMessage).toHaveBeenCalledTimes(1);
	});
});

describe("context replay and warm session skipping for mirrored native tools", () => {
	it("restores only verified active-branch results on fresh replay within spare bytes", () => {
		const timestamp = "2026-01-01T00:00:00Z";
		const rows = Array.from({ length: 10 }, (_, i) => ({
			rowId: String(i), toolCall: {
				toolCallId: String(i), kind: "read" as const, status: "completed" as const,
				rawInput: { Path: "sample.ts" }, rawOutput: "数".repeat(24_000) + "TAIL_" + i,
			},
		}));
		const compact = formatNativeToolMirror(rows)!;
		expect(compact).toContain("output omitted");
		const batch = {
			type: "custom_message" as const, customType: NATIVE_TOOL_MIRROR_TYPE, content: compact,
			id: "mirror", parentId: "9", timestamp, display: false,
		};
		const activities = rows.map((data, i) => ({
			type: "custom" as const, customType: TOOL_ACTIVITY_ENTRY, data, timestamp,
			id: String(i), parentId: i ? String(i - 1) : null,
		}));
		const batches = nativeReplayBatches([...activities, batch]);
		expect(batches.size).toBe(1);
		expect(nativeReplayBatches([...activities.slice(1), batch]).size).toBe(0);
		const mirror = { role: "user" as const, content: compact, timestamp: Date.parse(timestamp) };
		const context = { messages: [mirror, { role: "user" as const, content: "next", timestamp: 2 }] };
		const replay = { batches, bytes: 960 * 1024 };
		const fresh = buildPromptParts(context, true, 0, replay);
		const text = JSON.stringify(fresh);
		expect(fresh.warmupPrompts.length).toBeGreaterThanOrEqual(4);
		expect(text).toContain("TAIL_0");
		expect(text).toContain("TAIL_9");
		expect(text).not.toContain("output omitted");
		expect(text).not.toContain("[truncated older context]");
		expect(JSON.stringify(buildPromptParts(context, false, 0, replay))).not.toContain("TAIL_");
		const minimal = buildPromptParts({ ...context, systemPrompt: "rules" }, true, 0, { batches, bytes: 1024 });
		expect(minimal.warmupPrompts).toHaveLength(0);
		expect(JSON.stringify(minimal)).not.toContain("TAIL_");
		mirror.content += "edited";
		expect(JSON.stringify(buildPromptParts(context, true, 0, replay))).not.toContain("TAIL_");
	});

	it("formats mirrored native tool messages under a dedicated tool heading and never mistakes them for the latest user request", () => {
		const parts = buildPromptParts(
			{
				messages: [
					{ role: "user", content: "Inspect package.json", timestamp: 1 },
					{
						role: "assistant",
						content: [{ type: "toolCall", id: "p1", name: "pi_memory", arguments: { action: "list" } }],
						api: "antigravity-acp",
						provider: "antigravity-acp",
						model: "gemini-test",
						usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
						stopReason: "toolUse",
						timestamp: 2,
					},
					{
						role: "toolResult",
						toolCallId: "p1",
						toolName: "pi_memory",
						content: [{ type: "text", text: "ok" }],
						isError: false,
						timestamp: 3,
					},
					{
						role: "user",
						content: [{ type: "text", text: makeMirrorText("### read_file package.json\n{\"name\":\"demo\"}") }],
						timestamp: 4,
					},
				],
			},
			true,
			0,
		);

		const serialized = JSON.stringify(parts.prompt);
		expect(serialized).toContain("## Native tool activity (Antigravity)");
		expect(serialized).toContain("### read_file package.json");
		expect(serialized).toContain("Inspect package.json");
		// The active request block must still be the real user prompt, not the mirrored tool message.
		const lastBlock = parts.prompt.at(-1);
		expect(lastBlock).toEqual({ type: "text", text: "Inspect package.json" });
	});

	it("skips mirrored native tool messages on warm turns while preserving real external deltas and fresh rebuilds", async () => {
		const runtime = new AntigravityRuntime(
			(options) => new AntigravityAcpConnection({ ...options, command: process.execPath, args: [fakeAgent, "text-only"] }),
		);
		try {
			const user1 = { role: "user" as const, content: "first prompt", timestamp: 1 };
			const turn1 = runtime.stream(model, normalizeContext({ messages: [user1] }), {
				apiKey: "test-key",
				sessionId: "warm-mirror-session",
			});
			for await (const _event of turn1.stream) void _event;

			const mirror1 = {
				role: "user" as const,
				content: [{ type: "text" as const, text: makeMirrorText("### read_file package.json\n{\"name\":\"demo\"}") }],
				timestamp: 2,
			};
			const user2 = { role: "user" as const, content: "inspect context: second prompt", timestamp: 3 };

			// Warm turn 2: mirror1 sits right after assistant1 and must NOT be re-sent as an external delta.
			const turn2 = runtime.stream(model, normalizeContext({ messages: [user1, turn1.message, mirror1, user2] }), {
				apiKey: "test-key",
				sessionId: "warm-mirror-session",
			});
			for await (const _event of turn2.stream) void _event;
			const turn2Text = turn2.message.content[0];
			if (turn2Text?.type !== "text") throw new Error("missing echoed prompt for turn 2");
			expect(JSON.parse(turn2Text.text)).toEqual([{ type: "text", text: "inspect context: second prompt" }]);

			// Warm turn 3: mirror2 followed by a real external message -> skip mirror2, send externalMsg.
			const mirror2 = {
				role: "user" as const,
				content: [{ type: "text" as const, text: makeMirrorText("### run_command: `ls`\npackage.json") }],
				timestamp: 4,
			};
			const externalMsg = { role: "user" as const, content: "[Background task finished]", timestamp: 5 };
			const user3 = { role: "user" as const, content: "inspect context: third prompt", timestamp: 6 };
			const turn3 = runtime.stream(
				model,
				normalizeContext({ messages: [user1, turn1.message, mirror1, user2, turn2.message, mirror2, externalMsg, user3] }),
				{
					apiKey: "test-key",
					sessionId: "warm-mirror-session",
				},
			);
			for await (const _event of turn3.stream) void _event;
			const turn3Text = turn3.message.content[0];
			if (turn3Text?.type !== "text") throw new Error("missing echoed prompt for turn 3");
			const turn3Blocks = JSON.parse(turn3Text.text) as Array<{ type: string; text: string }>;
			const turn3Joined = turn3Blocks.map((b) => b.text).join("\n");
			expect(turn3Joined).toContain("[Background task finished]");
			expect(turn3Joined).not.toContain("### run_command: `ls`");

			// Fresh rebuild (different sessionId): mirrored native tool history MUST be replayed.
			const rebuilt = runtime.stream(
				model,
				normalizeContext({ messages: [user1, turn1.message, mirror1, user2] }),
				{
					apiKey: "test-key",
					sessionId: "fresh-rebuild-session",
				},
			);
			for await (const _event of rebuilt.stream) void _event;
			const rebuiltText = rebuilt.message.content[0];
			if (rebuiltText?.type !== "text") throw new Error("missing echoed prompt for rebuild");
			const rebuiltBlocks = JSON.parse(rebuiltText.text) as Array<{ type: string; text: string }>;
			const rebuiltJoined = rebuiltBlocks.map((b) => b.text).join("\n");
			expect(rebuiltJoined).toContain("## Native tool activity (Antigravity)");
			expect(rebuiltJoined).toContain("### read_file package.json");
		} finally {
			await runtime.close();
		}
	});
});
