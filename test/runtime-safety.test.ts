import { normalizeContext, type Context, type Model } from "@earendil-works/pi-ai";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Type } from "typebox";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AntigravityAcpConnection } from "../src/acp/connection.js";
import { AcpSessionStore } from "../src/acp/session-store.js";
import { DecisionLog } from "../src/acp/decision-log.js";
import { AntigravityRuntime, isSyntheticExecutionErrorChunk, PERMISSION_TOOL_NAME, PERMISSION_RESULT_KIND } from "../src/runtime.js";
import type { PermissionMode } from "../src/config.js";
import type { PiEventWriter } from "../src/stream/pi-events.js";
import { MAX_PROMPT_BYTES } from "../src/stream/context.js";
import { NATIVE_TOOL_MIRROR_HEADER } from "../src/stream/native-tool-mirror.js";
import { piToolFingerprint, PiMcpBridge } from "../src/mcp/bridge.js";

const fakeAgent = fileURLToPath(new URL("./fixtures/fake-agent.mjs", import.meta.url));
const model: Model<"antigravity-acp"> = { id: "gemini-test", name: "Test", api: "antigravity-acp", provider: "antigravity-acp", baseUrl: "", reasoning: false, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 1000000, maxTokens: 8192 };
const tools = [{ name: "echo", description: "Echo", parameters: Type.Object({ text: Type.String() }) }];
const roots: string[] = [];
const runtimes: AntigravityRuntime[] = [];
afterEach(async () => {
	await Promise.all(runtimes.splice(0).map((runtime) => runtime.close()));
	for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

function setup(
	scenario?: string,
	mode: PermissionMode = "yolo",
	store?: AcpSessionStore,
	decisions?: DecisionLog,
) {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "acp-runtime-safety-")); roots.push(root);
	const log = path.join(root, "calls.jsonl"); fs.writeFileSync(log, "");
	const connections: AntigravityAcpConnection[] = [];
	const runtime = new AntigravityRuntime((options) => {
		const connection = new AntigravityAcpConnection({ ...options, command: process.execPath,
			args: [fakeAgent, ...(scenario ? [scenario] : [])], env: { ...process.env, FAKE_AGENT_LOG_FILE: log } });
		connections.push(connection); return connection;
	}, mode, store, undefined, undefined, decisions);
	runtimes.push(runtime);
	const entries = () => fs.readFileSync(log, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line) as { method: string; prompt?: unknown; mode?: string });
	return { root, runtime, connections, entries };
}
async function drain(writer: PiEventWriter) { for await (const _event of writer.stream) void _event; return writer.message; }
function turn(runtime: AntigravityRuntime, messages: Context["messages"], sessionId = "safety") {
	return drain(runtime.stream(model, { messages }, { sessionId, apiKey: "test-key" }));
}
const user = (content: string, timestamp = 1): Context["messages"][number] => ({ role: "user", content, timestamp });

// Synthetic ACP processes only: no Google account or real agent actions.
describe("permission policy and lifecycle", () => {
	it.each(["no-mode-metadata", "no-default-mode"])("refuses unconfirmed new session policy: %s", async (scenario) => {
		const { runtime, entries } = setup(scenario, "default");
		const message = await turn(runtime, [user("hello")]);
		expect(message.stopReason).toBe("error");
		expect(message.errorMessage).toContain("did not advertise permission mode 'default'");
		expect(entries().some((entry) => entry.method === "session/prompt")).toBe(false);
	});

	it("refuses an unsupported restored mode and removes that binding record", async () => {
		const initial = setup(undefined, "default");
		const store = new AcpSessionStore(path.join(initial.root, "sessions.json"));
		const first = setup(undefined, "default", store);
		const message = await turn(first.runtime, [user("hello")]);
		expect(message.stopReason).toBe("stop"); await first.runtime.close();
		const restored = setup("no-default-on-restore", "default", store);
		const response = await turn(restored.runtime, [user("hello"), message, user("next", 2)]);
		expect(response.errorMessage).toContain("restored session did not advertise");
		expect(restored.entries().some((entry) => entry.method === "session/prompt")).toBe(false);
		expect(store.get("safety")).toBeUndefined();
	});

	it.each(["no-auto-edit-mode", "set-mode-fails", "config-options-ignored-mode"])("closes sessions that cannot confirm a mode change: %s", async (scenario) => {
		const { runtime, entries } = setup(scenario, "default");
		const first = await turn(runtime, [user("hello")]); expect(first.stopReason).toBe("stop");
		await runtime.setPermissionMode("auto_edit");
		expect((await runtime.snapshot()).bindings).toBe(0);
		const second = await turn(runtime, [user("hello"), first, user("next", 2)]);
		expect(second.stopReason).toBe("error");
		expect(entries().filter((entry) => entry.method === "session/prompt")).toHaveLength(1);
	});

	it.each(["mode-drift", "config-options-mode-drift"])("closes a server that unexpectedly changes permission policy: %s", async (scenario) => {
		const { runtime } = setup(scenario, "default");
		const message = await turn(runtime, [user("hello")]);
		expect(message.stopReason).toBe("error"); expect(message.errorMessage).toContain("permission mode unexpectedly");
		await vi.waitFor(async () => expect((await runtime.snapshot()).bindings).toBe(0));
	});

	it("serializes competing mode changes on a modern server", async () => {
		const { runtime } = setup("config-options");
		await turn(runtime, [user("hello")]);
		await Promise.all([runtime.setPermissionMode("auto_edit"), runtime.setPermissionMode("default")]);
		expect((await runtime.snapshot()).processes[0]?.confirmedPermissionMode).toBe("default");
	});

	it("closes discovery still initializing and rejects late session creation", async () => {
		const { runtime, connections, entries } = setup("initialize-timeout");
		const discovery = runtime.discoverModels(undefined).catch((error: unknown) => error);
		const close = runtime.close();
		expect(runtime.close()).toBe(close);
		await close;
		expect(await discovery).toBeInstanceOf(Error);
		expect(connections[0]?.process.alive).toBe(false);
		expect(entries().some((entry) => entry.method === "session/new")).toBe(false);
	});
});

describe("extension steering during ACP continuations", () => {
	it.each(["bridge", "permission"])("sends custom messages once after the %s prompt finishes", async (request) => {
		const { runtime, entries } = setup();
		const options = { sessionId: "custom-steer", apiKey: "test-key" };
		const context = normalizeContext({ tools, messages: [user(request)] });
		const first = await drain(runtime.stream(model, context, options));
		const call = first.content.find((block) => block.type === "toolCall");
		if (!call) throw new Error("missing tool call");
		const background = { role: "user" as const, content: [{ type: "text" as const, text: "background finished" }], timestamp: 4 };
		const worker = { role: "user" as const, content: "worker finished", timestamp: 5 };
		runtime.deferSteering("other-session", background);
		runtime.deferSteering(options.sessionId, background);
		runtime.deferSteering(options.sessionId, worker);
		const messages: Context["messages"] = [...context.messages, first,
			{ role: "toolResult", toolCallId: call.id, toolName: call.name, content: [{ type: "text", text: "finished" }],
				isError: false, timestamp: 2, ...(request === "permission" ? {
					details: { kind: PERMISSION_RESULT_KIND, requestId: call.id, optionId: "reject-once", cancelled: false },
				} : {}) },
			user(`${NATIVE_TOOL_MIRROR_HEADER}\nread file`, 3),
			user("log only", 3), background, worker,
		];
		const reply = await drain(runtime.stream(model, { messages }, options));
		expect(reply.stopReason).toBe("stop");
		await drain(runtime.stream(model, { messages: [...messages, reply, user("next", 6)] }, options));
		expect(entries().filter((entry) => entry.method === "session/prompt").slice(1).map((entry) => entry.prompt)).toEqual([
			[{ type: "text", text: "background finished" }],
			[{ type: "text", text: "worker finished" }],
			[{ type: "text", text: "next" }],
		]);
	});
});

describe("instruction updates during continuations", () => {
	it.each([false, true])("rebuilds with changed instructions instead of pretending they reached ACP (restart=%s)", async (restart) => {
		const fixture = setup();
		const store = new AcpSessionStore(path.join(fixture.root, "sessions.json"));
		const firstRuntime = setup(undefined, "yolo", store);
		const firstContext = normalizeContext({ systemPrompt: "ORIGINAL_RULE", tools, messages: [user("use bridge")] });
		const first = await drain(firstRuntime.runtime.stream(model, firstContext, { sessionId: "rules", apiKey: "test-key" }));
		const call = first.content.find((block) => block.type === "toolCall");
		if (call?.type !== "toolCall") throw new Error("missing call");
		const context = normalizeContext({ messages: [...firstContext.messages, first,
			{ role: "toolResult", toolCallId: call.id, toolName: call.name, content: [{ type: "text", text: "completed" }], isError: false, timestamp: 2 },
			{ role: "system", content: "UPDATED_RULE", timestamp: 3 },
		] });
		const second = await drain(firstRuntime.runtime.stream(model, context, { sessionId: "rules", apiKey: "test-key" }));
		expect(second.stopReason).toBe("stop"); expect(store.get("rules")).toBeUndefined();
		const next = restart ? setup(undefined, "yolo", store) : firstRuntime;
		if (restart) await firstRuntime.runtime.close();
		const third = await drain(next.runtime.stream(model, normalizeContext({ messages: [...context.messages, second, user("next", 4)] }), { sessionId: "rules", apiKey: "test-key" }));
		expect(third.stopReason).toBe("stop");
		const prompts = next.entries().filter((entry) => entry.method === "session/prompt");
		expect(JSON.stringify(prompts.at(-1)?.prompt)).toContain("UPDATED_RULE");
		if (!restart) expect(firstRuntime.connections).toHaveLength(2);
	});

	it("preserves instructions arriving during a permission continuation", async () => {
		const { runtime, entries } = setup();
		const context = normalizeContext({ systemPrompt: "ORIGINAL", messages: [user("permission")] });
		const first = await drain(runtime.stream(model, context, { sessionId: "permission-rules", apiKey: "test-key" }));
		const call = first.content.find((block) => block.type === "toolCall");
		if (call?.type !== "toolCall") throw new Error("missing broker");
		const resumed = normalizeContext({ messages: [...context.messages, first,
			{ role: "toolResult", toolCallId: call.id, toolName: PERMISSION_TOOL_NAME,
				content: [{ type: "text", text: "Rejected" }], details: { kind: PERMISSION_RESULT_KIND, requestId: call.id, optionId: "reject-once", cancelled: false }, isError: false, timestamp: 2 },
			{ role: "system", content: "NEW_RULE", timestamp: 3 },
		] });
		const second = await drain(runtime.stream(model, resumed, { sessionId: "permission-rules", apiKey: "test-key" }));
		expect(second.stopReason).toBe("stop");
		await drain(runtime.stream(model, normalizeContext({ messages: [...resumed.messages, second, user("next", 4)] }), { sessionId: "permission-rules", apiKey: "test-key" }));
		expect(JSON.stringify(entries().filter((entry) => entry.method === "session/prompt").at(-1)?.prompt)).toContain("NEW_RULE");
	});

	it("reports oversized instructions as a stream error before spawning", async () => {
		const { runtime, connections } = setup();
		const message = await drain(runtime.stream(model, { systemPrompt: "x".repeat(270000), messages: [user("hello")] }));
		expect(message.errorMessage).toContain("system instructions exceed");
		expect(connections).toHaveLength(0);
	});
});

describe("abort cleanup", () => {
	it.each(["use bridge", "permission"])("answers parked requests on abort and keeps a healthy process: %s", async (text) => {
		const { runtime } = setup();
		const controller = new AbortController();
		const first = await drain(runtime.stream(model, { tools, messages: [user(text)] }, { sessionId: "abort", apiKey: "test-key", signal: controller.signal }));
		expect(first.stopReason).toBe("toolUse");
		controller.abort();
		await vi.waitFor(async () => {
			const snapshot = await runtime.snapshot();
			expect(snapshot.processes[0]?.waitingForTools).toBe(0);
			expect(snapshot.processes[0]?.waitingForPermission).toBe(false);
		}, { timeout: 3000 });
		await new Promise((resolve) => setTimeout(resolve, 50));
		expect((await runtime.snapshot()).processes[0]?.alive).toBe(true);
		const next = await turn(runtime, [user("hello")], "abort"); expect(next.stopReason).toBe("stop");
	});

	it("starts a fresh session instead of replaying history into one whose turn died", async () => {
		const fixture = setup();
		const store = new AcpSessionStore(path.join(fixture.root, "sessions.json"));
		const decisionFile = path.join(fixture.root, "bindings.jsonl");
		const { runtime, connections, entries } = setup(undefined, "yolo", store, new DecisionLog(decisionFile));
		const first = await turn(runtime, [user("hello")], "died");
		expect(store.get("died")).toBeDefined();
		const stuck = turn(runtime, [user("hello"), first, user("native stuck", 2)], "died");
		await vi.waitFor(() => expect(entries().filter((entry) => entry.method === "session/prompt")).toHaveLength(2));
		expect(store.get("died")).toBeUndefined();
		await connections[0]?.close();
		expect((await stuck).stopReason).toBe("error");
		const next = await turn(runtime, [user("hello"), first, user("native stuck", 2), user("go on", 3)], "died");
		expect(next.stopReason).toBe("stop");
		const methods = entries().map((entry) => entry.method);
		expect(methods.filter((method) => method === "session/new")).toHaveLength(2);
		expect(methods.some((method) => method === "session/resume" || method === "session/load")).toBe(false);
		expect(store.get("died")).toBeDefined();
		const decisions = fs.readFileSync(decisionFile, "utf8").trim().split("\n")
			.map((line) => JSON.parse(line) as Record<string, unknown>);
		// The prompt's failure and the process exit race; only their content is fixed.
		expect(decisions.filter((entry) => entry.event === "bind").map((entry) => entry.how)).toEqual(["new", "new"]);
		expect(decisions.filter((entry) => entry.event === "prompt").map((entry) => entry.fresh)).toEqual([true, false, true]);
		expect(decisions.filter((entry) => entry.event === "end").map((entry) => entry.stop ?? "error")).toEqual(["end_turn", "error", "end_turn"]);
		expect(decisions.some((entry) => entry.event === "exit" && entry.acp === decisions[0]?.acp)).toBe(true);
	});

	it("keeps the acknowledged ACP session across Esc and sends only the new request", async () => {
		const { runtime, entries } = setup();
		const history = [user("first")];
		history.push(await turn(runtime, history), user("hang", 2));
		const controller = new AbortController();
		const pending = drain(runtime.stream(model, { messages: [...history] }, {
			sessionId: "safety", apiKey: "test-key", signal: controller.signal,
		}));
		await vi.waitFor(() => expect(entries().filter(e => e.method === "session/prompt")).toHaveLength(2));
		controller.abort();
		const interrupted = await pending;
		expect(interrupted.stopReason).toBe("aborted");
		const mirror = user(NATIVE_TOOL_MIRROR_HEADER + "\nold output", 3);
		const result = await turn(runtime, [...history, interrupted, mirror, user("new request", 4)]);
		expect(result.stopReason).toBe("stop");
		expect(entries().filter(e => e.method === "session/new")).toHaveLength(1);
		expect(entries().filter(e => e.method === "session/prompt").at(-1)?.prompt).toEqual([{ type: "text", text: "new request" }]);
	});

	it("rebuilds rewritten history across silent batches after Esc without losing older context", async () => {
		const fixture = setup();
		const store = new AcpSessionStore(path.join(fixture.root, "sessions.json"));
		const decisionFile = path.join(fixture.root, "bindings.jsonl");
		const { runtime, entries } = setup(undefined, "yolo", store, new DecisionLog(decisionFile));
		const earlyReplyText = "EARLY_HISTORY_HEAD_" + "a".repeat(120_000) + "_EARLY_HISTORY_TAIL";
		const middleReplyText = "MIDDLE_HISTORY_HEAD_" + "b".repeat(120_000) + "_MIDDLE_HISTORY_TAIL";
		const first = await turn(runtime, [user("step 1")], "esc-batch");
		const firstWithLargeHistory = { ...first, content: [{ type: "text" as const, text: earlyReplyText }] };
		const second = { ...first, content: [{ type: "text" as const, text: middleReplyText }] };

		// Simulate pressing Esc during an active prompt.
		const abortController = new AbortController();
		const abortedTurn = drain(
			runtime.stream(
				model,
				{ messages: [user("step 1"), first, user("hang", 2)] },
				{ sessionId: "esc-batch", apiKey: "test-key", signal: abortController.signal },
			),
		);
		await vi.waitFor(() => expect(entries().filter((entry) => entry.method === "session/prompt")).toHaveLength(2));
		abortController.abort();
		expect((await abortedTurn).stopReason).toBe("aborted");
		expect(store.get("esc-batch")).toBeUndefined();

		// Next message rebuilds in a new ACP session via silent warmup batches + active prompt.
		const rebuilt = await turn(
			runtime,
			[user("step 1"), firstWithLargeHistory, user("step 2", 2), second, user("continue after Esc", 3)],
			"esc-batch",
		);
		expect(rebuilt.stopReason).toBe("stop");
		// Warmup "Hello" / "Checking" chunks must never leak into Pi's assistant message.
		expect(rebuilt.content).toEqual([
			{ type: "thinking", thinking: "Checking" },
			{ type: "text", text: "Hello" },
		]);
		expect(store.get("esc-batch")).toBeDefined();

		const rebuildPrompts = entries().filter((entry) => entry.method === "session/prompt").slice(2);
		expect(rebuildPrompts.length).toBeGreaterThanOrEqual(2);
		for (const sent of rebuildPrompts) {
			const blocks = sent.prompt as Array<{ text?: string; resource?: { text?: string } }>;
			const bytes = blocks.reduce((sum, block) => sum + Buffer.byteLength(block.text ?? block.resource?.text ?? "", "utf8"), 0);
			expect(bytes).toBeLessThanOrEqual(MAX_PROMPT_BYTES);
		}
		const allSentText = JSON.stringify(rebuildPrompts);
		expect(allSentText).toContain("EARLY_HISTORY_HEAD_");
		expect(allSentText).toContain("_EARLY_HISTORY_TAIL");
		expect(allSentText).toContain("MIDDLE_HISTORY_HEAD_");
		expect(allSentText).toContain("_MIDDLE_HISTORY_TAIL");
		expect(allSentText).not.toContain("[truncated older context]");

		const decisions = fs.readFileSync(decisionFile, "utf8").trim().split("\n")
			.map((line) => JSON.parse(line) as Record<string, unknown>);
		expect(decisions.some((entry) => entry.event === "cancel_ack")).toBe(true);
		expect(decisions.some((entry) => entry.event === "drop" && entry.reason === "history rewritten")).toBe(true);
		const batched = decisions.filter((entry) => entry.event === "prompt" && typeof entry.batches === "number");
		expect(batched.map((entry) => entry.batch)).toEqual(batched.map((_, index) => index + 1));
	});

	it("blocks stray tool calls during warmup replay and recovers if a warmup batch hits an execution error or Esc abort", async () => {
		const largeMessages = [
			user("a".repeat(120_000), 1),
			user("b".repeat(120_000), 2),
			user("final question", 3),
		];

		// 1. Stray bridge tool call during warmup is rejected in-turn without emitting toolUse to Pi.
		const toolCase = setup("warmup-tool-attempt");
		const guarded = await drain(
			toolCase.runtime.stream(model, { tools, messages: largeMessages }, { sessionId: "warmup-guard", apiKey: "test-key" }),
		);
		expect(guarded.stopReason).toBe("stop");
		expect(guarded.content.some((block) => block.type === "toolCall")).toBe(false);

		// 2. Synthetic execution error during warmup batch 1 drops the broken session and retries cleanly.
		const errFixture = setup();
		const errStore = new AcpSessionStore(path.join(errFixture.root, "sessions.json"));
		const errCase = setup("warmup-error-once", "yolo", errStore);
		const healed = await turn(errCase.runtime, largeMessages, "warmup-heal");
		expect(healed.stopReason).toBe("stop");
		expect(errCase.connections).toHaveLength(2);
		expect(errStore.get("warmup-heal")).toBeDefined();

		// 3. Pressing Esc during warmup batch 1 aborts cleanly without persisting an incomplete session.
		const abortFixture = setup();
		const abortStore = new AcpSessionStore(path.join(abortFixture.root, "sessions.json"));
		const abortCase = setup("warmup-hang", "yolo", abortStore);
		const controller = new AbortController();
		const pending = drain(
			abortCase.runtime.stream(model, { messages: largeMessages }, { sessionId: "warmup-abort", apiKey: "test-key", signal: controller.signal }),
		);
		await vi.waitFor(() => expect(abortCase.entries().filter((entry) => entry.method === "session/prompt")).toHaveLength(1));
		controller.abort();
		expect((await pending).stopReason).toBe("aborted");
		expect(abortStore.get("warmup-abort")).toBeUndefined();
	});

	it("cancels a parked turn before applying a new permission policy", async () => {
		const { runtime } = setup();
		await drain(runtime.stream(model, { tools, messages: [user("use bridge")] }, { sessionId: "mode-running", apiKey: "test-key" }));
		await runtime.setPermissionMode("default");
		expect((await runtime.snapshot()).bindings).toBe(0);
		expect((await turn(runtime, [user("next")], "mode-running")).stopReason).toBe("stop");
		expect((await runtime.snapshot()).processes[0]?.confirmedPermissionMode).toBe("default");
	});

	it("keeps a Pi call parked beyond the former two-minute deadline", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"], shouldAdvanceTime: true });
		const { runtime } = setup();
		try {
			const first = await drain(runtime.stream(model, { tools, messages: [user("use bridge")] }, { sessionId: "long-tool", apiKey: "test-key" }));
			const call = first.content.find((block) => block.type === "toolCall");
			if (call?.type !== "toolCall") throw new Error("missing tool");
			vi.advanceTimersByTime(130_000);
			expect((await runtime.snapshot()).processes[0]?.waitingForTools).toBe(1);
			const second = await drain(runtime.stream(model, { tools, messages: [user("use bridge"), first,
				{ role: "toolResult", toolCallId: call.id, toolName: call.name, content: [{ type: "text", text: "long tool result" }], isError: false, timestamp: 2 },
			] }, { sessionId: "long-tool", apiKey: "test-key" }));
			expect(second.content).toEqual([{ type: "text", text: "long tool result" }]);
		} finally { vi.useRealTimers(); await runtime.close(); }
	});

	it("releases partially parked calls and rejects new calls after abort", async () => {
		const { runtime } = setup();
		const internals = runtime as unknown as { requestPiTool(binding: unknown, invocation: unknown, abandoned: AbortSignal): Promise<{ isError?: boolean }> };
		const release = vi.fn();
		const binding = { session: { sessionId: "unit" }, connection: { holdPromptWatchdog: () => release },
			writer: { finished: false, toolCall: () => { throw new Error("writer failed"); } }, permission: undefined,
			pendingTools: new Map(), abortRequested: false, toolBatchTimer: undefined };
		expect(await internals.requestPiTool(binding, { id: "one", name: "echo", arguments: {} }, new AbortController().signal)).toMatchObject({ isError: true });
		expect(release).toHaveBeenCalledTimes(1); expect(binding.pendingTools.size).toBe(0);
		binding.abortRequested = true;
		expect(await internals.requestPiTool(binding, { id: "two", name: "echo", arguments: {} }, new AbortController().signal)).toMatchObject({ isError: true });
		expect(release).toHaveBeenCalledTimes(1);
	});

	it("cancels late or partially exposed permissions without leaving a timer", async () => {
		vi.useFakeTimers();
		try {
			const { runtime } = setup();
			const internals = runtime as unknown as { requestPermission(binding: unknown, request: unknown): Promise<unknown> };
			const binding = { session: { sessionId: "unit" }, abortRequested: false, permission: undefined,
				writer: { finished: true, toolCall: vi.fn(() => { throw new Error("cannot expose"); }), done: vi.fn() } };
			const request = { sessionId: "unit", options: [], toolCall: { toolCallId: "native" } };
			const cancelled = { outcome: { outcome: "cancelled" } };
			expect(await internals.requestPermission(binding, request)).toEqual(cancelled);
			expect(binding.writer.toolCall).not.toHaveBeenCalled();
			binding.writer.finished = false;
			expect(await internals.requestPermission(binding, request)).toEqual(cancelled);
			expect(binding.permission).toBeUndefined(); expect(vi.getTimerCount()).toBe(0);
			binding.abortRequested = true;
			expect(await internals.requestPermission(binding, request)).toEqual(cancelled);
			expect(binding.writer.toolCall).toHaveBeenCalledTimes(1);
		} finally { vi.useRealTimers(); }
	});

	it("does not kill a newer turn with an old continuation grace timer", async () => {
		vi.useFakeTimers();
		let complete!: () => void;
		let pending: Promise<void> | undefined;
		try {
			const { runtime } = setup();
			const internals = runtime as unknown as { awaitContinuation(binding: unknown, writer: unknown, signal?: AbortSignal): Promise<void> };
			const binding = { session: { sessionId: "unit" }, abortRequested: false, pendingTools: new Map(),
				turnCompletion: new Promise<void>((resolve) => { complete = resolve; }),
				connection: { cancel: vi.fn(async () => undefined), close: vi.fn(async () => undefined) } };
			const controller = new AbortController();
			pending = internals.awaitContinuation(binding, { fail: vi.fn() }, controller.signal);
			controller.abort(); expect(binding.connection.cancel).toHaveBeenCalledTimes(1);
			binding.turnCompletion = new Promise<void>(() => undefined);
			vi.advanceTimersByTime(1500);
			expect(binding.connection.close).not.toHaveBeenCalled();
		} finally { complete?.(); await pending; vi.useRealTimers(); }
	});

	it("does not abort an idle binding or a newer turn through an old continuation", async () => {
		const { runtime } = setup();
		const internals = runtime as unknown as { awaitContinuation(binding: unknown, writer: unknown, signal?: AbortSignal): Promise<void> };
		let complete!: () => void;
		const binding = { turnCompletion: undefined as Promise<void> | undefined, abortRequested: false, session: { sessionId: "unit" }, connection: { cancel: vi.fn(async () => undefined), close: vi.fn(async () => undefined) } };
		const idleWriter = { fail: vi.fn() };
		await internals.awaitContinuation(binding, idleWriter, AbortSignal.abort());
		expect(binding.abortRequested).toBe(false); expect(binding.connection.cancel).not.toHaveBeenCalled();
		// No turn will finish this writer, so the continuation must end it.
		expect(idleWriter.fail).toHaveBeenCalledTimes(1);
		binding.turnCompletion = new Promise<void>((resolve) => { complete = resolve; });
		const controller = new AbortController();
		const pending = internals.awaitContinuation(binding, { fail: vi.fn() }, controller.signal);
		binding.turnCompletion = new Promise<void>(() => undefined); controller.abort(); complete(); await pending;
		expect(binding.connection.cancel).not.toHaveBeenCalled(); expect(binding.connection.close).not.toHaveBeenCalled();
	});
});

describe("context handoff transport", () => {
	it("sends active text/images and bounded labelled results through the ACP child", async () => {
		const { runtime, entries } = setup();
		const image = { type: "image" as const, data: "aGVsbG8=", mimeType: "image/png" };
		const context = normalizeContext({ messages: [
			{ role: "system", content: "BASE_RULE", sections: { rule: "OLD_RULE" }, timestamp: 0 },
			{ role: "user", content: [{ type: "text", text: "ACTIVE_REQUEST" }, image], timestamp: 1 },
			{ role: "assistant", content: [{ type: "toolCall", id: "external-call", name: "read", arguments: { path: "a.ts" } }],
				api: model.api, provider: "other-provider", model: "external", usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }, stopReason: "toolUse", timestamp: 2 },
			{ role: "toolResult", toolCallId: "external-call", toolName: "read", content: [{ type: "text", text: "x".repeat(610_000) + "RESULT_TAIL" }], isError: false, timestamp: 3 },
			{ role: "system", content: "NEW_RULE", sections: { rule: "UPDATED_RULE" }, timestamp: 4 },
		] });
		const response = await drain(runtime.stream({ ...model, input: ["text", "image"] }, context, { sessionId: "handoff", apiKey: "test-key" }));
		expect(response.stopReason).toBe("stop");
		const prompts = entries().filter((entry) => entry.method === "session/prompt");
		expect(prompts).toHaveLength(4);
		for (const sent of prompts) {
			const blocks = sent.prompt as Array<{ type: string; resource?: { text?: string }; text?: string }>;
			const bytes = blocks.reduce((total, block) => total + Buffer.byteLength(block.text ?? block.resource?.text ?? "", "utf8"), 0);
			expect(bytes).toBeLessThanOrEqual(MAX_PROMPT_BYTES);
		}
		const firstPrompt = prompts[0]!.prompt as Array<{ type: string; resource?: { text?: string }; text?: string }>;
		const lastPrompt = prompts.at(-1)!.prompt as Array<{ type: string; resource?: { text?: string }; text?: string }>;
		expect(lastPrompt).toContainEqual({ type: "text", text: "ACTIVE_REQUEST" });
		expect(lastPrompt).toContainEqual(image);
		const firstReconstruction = firstPrompt[0]!.resource!.text!;
		expect(firstReconstruction).toContain("BASE_RULE");
		expect(firstReconstruction).toContain("NEW_RULE");
		expect(firstReconstruction).toContain("UPDATED_RULE");
		expect(firstReconstruction).not.toContain("OLD_RULE");
		expect(firstReconstruction).toContain("[tool call read id=external-call]");
		const fullReconstruction = prompts
			.flatMap((sent) => (sent.prompt as Array<{ resource?: { text?: string } }>).map((block) => block.resource?.text ?? ""))
			.join("\n");
		expect(fullReconstruction).not.toContain("[truncated older context]");
		expect(fullReconstruction).toContain("## Tool result (read id=external-call) [part 1/4]");
		expect(fullReconstruction).toContain("RESULT_TAIL");
	});
});

describe("tool projection diagnostics", () => {
	it.each([undefined, "no-mcp"])("reports omitted tools and their reasons (agent=%s)", async (scenario) => {
		const { runtime } = setup(scenario);
		const writer = runtime.stream(model, { tools: [{ name: "unsupported", description: "bad", parameters: Type.String() }], messages: [user("hello")] }, { sessionId: "omissions", apiKey: "test-key" });
		await drain(writer);
		expect((await runtime.snapshot()).processes[0]?.omittedTools).toEqual([{ name: "unsupported", reason: expect.stringContaining(scenario ? "MCP over HTTP" : "not_object") }]);
	});

	it("revalidates changed tools before a continuation early return", async () => {
		const { runtime, connections, entries } = setup();
		const first = await drain(runtime.stream(model, { tools, messages: [user("use bridge")] }, { sessionId: "changed-tools", apiKey: "test-key" }));
		const call = first.content.find((block) => block.type === "toolCall");
		if (call?.type !== "toolCall") throw new Error("missing tool");
		const next = await drain(runtime.stream(model, { tools: [...tools, { name: "unprojectable", description: "bad", parameters: Type.String() }], messages: [user("use bridge"), first,
			{ role: "toolResult", toolCallId: call.id, toolName: call.name, content: [{ type: "text", text: "result" }], isError: false, timestamp: 2 },
		] }, { sessionId: "changed-tools", apiKey: "test-key" }));
		expect(next.stopReason).toBe("stop"); expect(connections).toHaveLength(2);
		expect((await runtime.snapshot()).processes[0]?.omittedTools[0]?.name).toBe("unprojectable");
		const prompts = entries().filter((entry) => entry.method === "session/prompt");
		expect(prompts).toHaveLength(2);
		expect(prompts[1]?.prompt).toContainEqual({ type: "text", text: "use bridge" });
		expect(JSON.stringify(prompts[1]?.prompt)).toContain(`tool call echo id=${call.id}`);
	});

	it("names all capped tools, excludes the permission broker and fingerprints descriptions/omissions", () => {
		const active = Array.from({ length: 67 }, (_, i) => ({ name: `t${i}`, description: "tool", parameters: Type.Object({}) }));
		const bridge = new PiMcpBridge({ tools: [...active, { name: PERMISSION_TOOL_NAME, description: "broker", parameters: Type.Object({}) }], onCall: async () => ({ content: [] }) });
		expect(bridge.omissions.map((entry) => entry.name)).toEqual(["t64", "t65", "t66"]);
		expect(piToolFingerprint(tools)).not.toBe(piToolFingerprint([{ ...tools[0]!, description: "changed" }]));
		expect(piToolFingerprint(tools)).not.toBe(piToolFingerprint([...tools, { name: "bad", description: "bad", parameters: Type.String() }]));
	});
});

describe("execution error self-healing", () => {
	it("drops a poisoned ACP session and automatically retries once on a fresh session when 'Internal error encountered.' arrives before content", async () => {
		const fixture = setup();
		const store = new AcpSessionStore(path.join(fixture.root, "sessions.json"));
		const decisionFile = path.join(fixture.root, "bindings.jsonl");
		const { runtime, connections, entries } = setup("execution-error-once", "yolo", store, new DecisionLog(decisionFile));
		const first = await turn(runtime, [user("hello")], "heal");
		expect(first.stopReason).toBe("stop");
		expect(store.get("heal")).toBeDefined();

		const recovered = await turn(runtime, [user("hello"), first, user("poisoned turn", 2)], "heal");
		expect(recovered.stopReason).toBe("stop");
		expect(recovered.content).toEqual([{ type: "text", text: "Recovered on fresh session" }]);
		expect(connections).toHaveLength(2);
		expect(entries().filter((entry) => entry.method === "session/new")).toHaveLength(2);
		expect(store.get("heal")).toBeDefined();
	});

	it("fails the turn and removes the saved binding when 'Internal error encountered.' persists after retry", async () => {
		const fixture = setup();
		const store = new AcpSessionStore(path.join(fixture.root, "sessions.json"));
		const { runtime, connections, entries } = setup("execution-error-always", "yolo", store);
		const first = await turn(runtime, [user("hello")], "poisoned-persist");
		expect(first.stopReason).toBe("stop");
		expect(store.get("poisoned-persist")).toBeDefined();

		const failed = await turn(runtime, [user("hello"), first, user("poisoned turn", 2)], "poisoned-persist");
		expect(failed.stopReason).toBe("error");
		expect(failed.errorMessage).toContain("Internal error encountered.");
		expect(failed.content).toEqual([]);
		expect(connections).toHaveLength(2);
		expect(entries().filter((entry) => entry.method === "session/new")).toHaveLength(2);
		expect(store.get("poisoned-persist")).toBeUndefined();
	});

	it("drops the poisoned session without retrying when partial text was already streamed before 'Internal error encountered.'", async () => {
		const fixture = setup();
		const store = new AcpSessionStore(path.join(fixture.root, "sessions.json"));
		const { runtime, connections } = setup("execution-error-midstream", "yolo", store);
		const failed = await turn(runtime, [user("poisoned turn")], "midstream");
		expect(failed.stopReason).toBe("error");
		expect(failed.errorMessage).toContain("Internal error encountered.");
		expect(failed.content).toEqual([{ type: "text", text: "Partial reply" }]);
		expect(connections).toHaveLength(1);
		expect(store.get("midstream")).toBeUndefined();
	});

	it("recognizes transient NOT_FOUND (code 404) warning chunks as synthetic execution errors", () => {
		expect(isSyntheticExecutionErrorChunk("⚠ NOT_FOUND (code 404): Requested entity was not found.")).toBe(true);
		expect(isSyntheticExecutionErrorChunk("NOT_FOUND (code 404): Requested entity was not found.")).toBe(true);
		expect(isSyntheticExecutionErrorChunk("The API returned NOT_FOUND (code 404) when querying the endpoint.")).toBe(false);
	});
});

describe("idle connection cleanup", () => {
	it("closes the temporary connection after discoverModels without keeping a warm pool", async () => {
		const { runtime, connections } = setup();
		const models = await runtime.discoverModels("test-key");
		expect(models.length).toBeGreaterThan(0);
		expect(connections).toHaveLength(1);
		expect(connections[0]?.process.alive).toBe(false);
	});

	it("releases idle bindings for other sessions via releaseOtherIdleBindings", async () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "acp-switch-release-")); roots.push(root);
		const store = new AcpSessionStore(path.join(root, "sessions.json"));
		const { runtime, connections } = setup("default", "yolo", store);

		expect((await turn(runtime, [user("first")], "session-a")).stopReason).toBe("stop");
		expect((await turn(runtime, [user("second")], "session-b")).stopReason).toBe("stop");
		expect(connections).toHaveLength(2);
		expect(connections[0]?.process.alive).toBe(true);
		expect(connections[1]?.process.alive).toBe(true);

		expect(await runtime.releaseOtherIdleBindings("session-b", "session resume")).toBe(1);
		expect(connections[0]?.process.alive).toBe(false);
		expect(connections[1]?.process.alive).toBe(true);
		expect(store.get("session-a")).toBeDefined();
	});

	it("releases an idle persistent binding via releaseIdleBinding while preserving sessions.json for resume", async () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "acp-idle-release-")); roots.push(root);
		const store = new AcpSessionStore(path.join(root, "sessions.json"));
		const { runtime, connections } = setup("default", "yolo", store);

		const first = await turn(runtime, [user("hello")], "dream-session");
		expect(first.stopReason).toBe("stop");
		expect(connections).toHaveLength(1);
		expect(connections[0]?.process.alive).toBe(true);
		expect(store.get("dream-session")).toBeDefined();

		expect(await runtime.releaseIdleBinding("dream-session", "idle dream completed")).toBe(true);
		expect(connections[0]?.process.alive).toBe(false);
		expect((await runtime.snapshot()).bindings).toBe(0);
		expect(store.get("dream-session")).toBeDefined();

		const second = await turn(runtime, [user("hello"), first, user("inspect meta")], "dream-session");
		expect(second.stopReason).toBe("stop");
		expect(connections).toHaveLength(2);
		const echoed = JSON.parse(second.content.find((b) => b.type === "text")?.text ?? "{}");
		expect(echoed.sessionId).toBe(store.get("dream-session")?.acpSessionId);
	});

	it("removes the saved session record when releaseIdleBinding is called with removeSaved: true", async () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "acp-idle-release-drop-")); roots.push(root);
		const store = new AcpSessionStore(path.join(root, "sessions.json"));
		const { runtime, connections } = setup("default", "yolo", store);

		expect((await turn(runtime, [user("hello")], "compacted-dream")).stopReason).toBe("stop");
		expect(connections[0]?.process.alive).toBe(true);
		expect(store.get("compacted-dream")).toBeDefined();

		expect(
			await runtime.releaseIdleBinding("compacted-dream", "post-dream compaction completed", { removeSaved: true }),
		).toBe(true);
		expect(connections[0]?.process.alive).toBe(false);
		expect(store.get("compacted-dream")).toBeUndefined();
	});

	it("keeps the process available for a dream at three hours, then closes it if still idle", async () => {
		const { runtime, connections } = setup();
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		try {
			expect((await turn(runtime, [user("hello")])).stopReason).toBe("stop");
			await vi.advanceTimersByTimeAsync(3 * 60 * 60_000);
			expect(connections[0]?.process.alive).toBe(true);
			await vi.advanceTimersByTimeAsync(5_000);
			expect((await runtime.snapshot()).bindings).toBe(0);
		} finally {
			vi.useRealTimers();
		}
	});

	it("auto-closes an idle persistent binding after idleCloseMs while keeping the saved session", async () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "acp-idle-timeout-")); roots.push(root);
		const store = new AcpSessionStore(path.join(root, "sessions.json"));
		const connections: AntigravityAcpConnection[] = [];
		const runtime = new AntigravityRuntime(
			(options) => {
				const connection = new AntigravityAcpConnection({ ...options, command: process.execPath, args: [fakeAgent, "default"] });
				connections.push(connection);
				return connection;
			},
			"yolo",
			store,
			undefined,
			undefined,
			undefined,
			undefined,
			80,
		);
		runtimes.push(runtime);

		const first = await turn(runtime, [user("hello")], "idle-timeout-session");
		expect(first.stopReason).toBe("stop");
		expect(connections[0]?.process.alive).toBe(true);
		await vi.waitFor(() => expect(connections[0]?.process.alive).toBe(false), { timeout: 2_000 });
		expect((await runtime.snapshot()).bindings).toBe(0);
		expect(store.get("idle-timeout-session")).toBeDefined();
	});
});

describe("session/new stall recovery", () => {
	function setupWithSessionNewTimeout(scenario: string) {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "acp-runtime-session-new-")); roots.push(root);
		const log = path.join(root, "calls.jsonl"); fs.writeFileSync(log, "");
		const connections: AntigravityAcpConnection[] = [];
		const runtime = new AntigravityRuntime((options) => {
			const connection = new AntigravityAcpConnection({ ...options, command: process.execPath, sessionNewTimeoutMs: 150,
				args: [fakeAgent, scenario], env: { ...process.env, FAKE_AGENT_LOG_FILE: log } });
			connections.push(connection); return connection;
		}, "yolo");
		runtimes.push(runtime);
		const sessionNews = () => fs.readFileSync(log, "utf8").split("\n").filter((line) => line.includes('"session/new"')).length;
		return { runtime, connections, sessionNews };
	}

	it("respawns the process and retries when session/new stalls", async () => {
		const { runtime, connections, sessionNews } = setupWithSessionNewTimeout("session-timeout-once");
		const message = await turn(runtime, [user("hello")]);
		expect(message.stopReason).toBe("stop");
		expect(sessionNews()).toBe(2);
		expect(connections[0]?.process.alive).toBe(false);
	});

	it("gives up after bounded attempts when session/new keeps stalling", async () => {
		const { runtime, connections, sessionNews } = setupWithSessionNewTimeout("session-timeout");
		const message = await turn(runtime, [user("hello")]);
		expect(message.stopReason).toBe("error");
		expect(message.errorMessage).toContain("session/new timed out after 150ms");
		expect(sessionNews()).toBe(2);
		await vi.waitFor(() => expect(connections.every((connection) => !connection.process.alive)).toBe(true));
	});
});
