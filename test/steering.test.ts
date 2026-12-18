import type { Context, Model, UserMessage } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext, InputEvent, InputEventResult } from "@earendil-works/pi-coding-agent";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Type } from "typebox";
import { afterEach, describe, expect, it, vi } from "vitest";

import antigravityAcpExtension from "../extensions/index.js";
import { AntigravityAcpConnection } from "../src/acp/connection.js";
import type { AcpToolActivity } from "../src/acp/events.js";
import { PROVIDER_ID } from "../src/models.js";
import { AntigravityRuntime } from "../src/runtime.js";
import type { PiEventWriter } from "../src/stream/pi-events.js";

const fakeAgent = fileURLToPath(new URL("./fixtures/fake-agent.mjs", import.meta.url));
const model: Model<"antigravity-acp"> = {
	id: "gemini-test",
	name: "Test",
	api: "antigravity-acp",
	provider: PROVIDER_ID,
	baseUrl: "",
	reasoning: false,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 1_000_000,
	maxTokens: 8192,
};
const tools = [{ name: "echo", description: "Echo", parameters: Type.Object({ text: Type.String() }) }];

const roots: string[] = [];
const runtimes: AntigravityRuntime[] = [];

afterEach(async () => {
	await Promise.all(runtimes.splice(0).map((runtime) => runtime.close()));
	for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
	vi.restoreAllMocks();
});

function setupRuntime(scenario?: string, onToolActivity?: (activity: AcpToolActivity) => void) {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "acp-steer-"));
	roots.push(root);
	const log = path.join(root, "calls.jsonl");
	fs.writeFileSync(log, "");
	const acpLogPath = path.join(root, "agy.log");
	const runtime = new AntigravityRuntime(
		(options) =>
			new AntigravityAcpConnection({
				...options,
				command: process.execPath,
				...(scenario?.startsWith("stream-eof") ? { acpLogPath } : {}),
				args: [fakeAgent, ...(scenario ? [scenario] : [])],
				env: { ...process.env, FAKE_AGENT_LOG_FILE: log },
			}),
		"yolo",
		undefined,
		onToolActivity,
	);
	runtimes.push(runtime);
	const entries = () =>
		fs
			.readFileSync(log, "utf8")
			.split("\n")
			.filter(Boolean)
			.map((line) => JSON.parse(line) as { method: string; prompt?: unknown });
	return { runtime, entries, acpLogPath };
}

async function drain(writer: PiEventWriter) {
	for await (const _event of writer.stream) void _event;
	return writer.message;
}

const user = (content: string, timestamp = 1): UserMessage => ({ role: "user", content, timestamp });
const textOf = (message: { content: Array<{ type: string; text?: string }> }) =>
	message.content
		.filter((block) => block.type === "text")
		.map((block) => block.text ?? "")
		.join("");

function inputHarness() {
	const sendUserMessage = vi.fn<ExtensionAPI["sendUserMessage"]>();
	let input!: (event: InputEvent, ctx: ExtensionContext) => InputEventResult | void;
	let messageSteer!: (
		event: { type: "message_steer"; message?: { role: "custom"; content: UserMessage["content"]; timestamp: number } },
		ctx: ExtensionContext,
	) => { live?: boolean } | void;
	const agentEndHandlers: Array<(event: { messages: unknown[] }, ctx: ExtensionContext) => void> = [];
	antigravityAcpExtension({
		on(event: string, handler: (...args: never[]) => unknown) {
			if (event === "input") input = handler as typeof input;
			if (event === "message_steer") messageSteer = handler as typeof messageSteer;
			if (event === "agent_end") agentEndHandlers.push(handler as (event: { messages: unknown[] }, ctx: ExtensionContext) => void);
		},
		sendUserMessage,
		registerProvider: vi.fn(),
		registerTool: vi.fn(),
		registerCommand: vi.fn(),
		registerEntryRenderer: vi.fn(),
	} as unknown as ExtensionAPI);
	const ctx = (provider = PROVIDER_ID, sessionId = "s-ext") =>
		({ model: { provider }, sessionManager: { getSessionId: () => sessionId } }) as unknown as ExtensionContext;
	return {
		sendUserMessage,
		submit(event: Partial<InputEvent>, provider = PROVIDER_ID, sessionId = "s-ext") {
			return input({ type: "input", source: "interactive", text: "next", ...event }, ctx(provider, sessionId));
		},
		probeMessageSteer(provider = PROVIDER_ID, sessionId = "s-ext") {
			return messageSteer({ type: "message_steer" }, ctx(provider, sessionId));
		},
		dispatchMessageSteer(
			content: UserMessage["content"],
			provider = PROVIDER_ID,
			sessionId = "s-ext",
			timestamp = 42,
		) {
			return messageSteer(
				{ type: "message_steer", message: { role: "custom", content, timestamp } },
				ctx(provider, sessionId),
			);
		},
		emitAgentEnd(provider = PROVIDER_ID, sessionId = "s-ext") {
			for (const handler of agentEndHandlers) handler({ messages: [] }, ctx(provider, sessionId));
		},
	};
}

describe("ACP steering input hook", () => {
	it("falls back to follow-up when no active steerable turn exists, preserving images and template expansion", () => {
		const { submit, sendUserMessage } = inputHarness();
		const images = [{ type: "image" as const, data: "AQ==", mimeType: "image/png" }];
		expect(submit({ streamingBehavior: "steer", images })).toEqual({ action: "handled" });
		expect(submit({ streamingBehavior: "followUp", source: "extension", images })).toBeUndefined();
		expect(sendUserMessage).toHaveBeenCalledExactlyOnceWith(
			[{ type: "text", text: "next" }, ...images],
			{ deliverAs: "followUp", expandPromptTemplates: true },
		);
	});

	it("lets Pi queue steer natively when runtime accepts live steering", () => {
		const steerSpy = vi.spyOn(AntigravityRuntime.prototype, "steer").mockReturnValue(true);
		const { submit, sendUserMessage } = inputHarness();
		expect(submit({ streamingBehavior: "steer", text: "change course" })).toBeUndefined();
		expect(steerSpy).toHaveBeenCalledTimes(1);
		expect(sendUserMessage).not.toHaveBeenCalled();
	});

	it("keeps slash inputs on follow-up so interactive/rpc skill and template expansion still runs", () => {
		const steerSpy = vi.spyOn(AntigravityRuntime.prototype, "steer").mockReturnValue(true);
		const { submit, sendUserMessage } = inputHarness();
		expect(submit({ streamingBehavior: "steer", text: "/skill:foo arg", source: "interactive" })).toEqual({ action: "handled" });
		expect(steerSpy).not.toHaveBeenCalled();
		expect(sendUserMessage).toHaveBeenCalledExactlyOnceWith("/skill:foo arg", {
			deliverAs: "followUp",
			expandPromptTemplates: true,
		});
	});

	it.each(["rpc", "extension"] as const)("routes %s fallback steering without enabling commands for extension text", (source) => {
		const { submit, sendUserMessage } = inputHarness();
		expect(submit({ source, streamingBehavior: "steer" })).toEqual({ action: "handled" });
		expect(sendUserMessage).toHaveBeenCalledExactlyOnceWith("next", {
			deliverAs: "followUp",
			expandPromptTemplates: source === "rpc",
		});
	});

	it("leaves idle input, explicit follow-ups and other providers alone, and cleans up unadopted steers on agent_end", () => {
		const cancelSpy = vi.spyOn(AntigravityRuntime.prototype, "cancelUnadoptedSteers");
		const { submit, sendUserMessage, emitAgentEnd } = inputHarness();
		expect(submit({})).toBeUndefined();
		expect(submit({ streamingBehavior: "followUp" })).toBeUndefined();
		expect(submit({ streamingBehavior: "steer" }, "other")).toBeUndefined();
		expect(sendUserMessage).not.toHaveBeenCalled();
		emitAgentEnd("other", "s-other");
		expect(cancelSpy).not.toHaveBeenCalled();
		emitAgentEnd(PROVIDER_ID, "s-mine");
		expect(cancelSpy).toHaveBeenCalledExactlyOnceWith("s-mine");
	});

	it("probes live-steer availability and steers active turns for extension custom messages", () => {
		const canSteerSpy = vi.spyOn(AntigravityRuntime.prototype, "canSteer").mockReturnValue(true);
		const steerSpy = vi.spyOn(AntigravityRuntime.prototype, "steer").mockReturnValue(true);
		const { probeMessageSteer, dispatchMessageSteer } = inputHarness();

		expect(probeMessageSteer("other", "s-other")).toBeUndefined();
		expect(probeMessageSteer(PROVIDER_ID, "s-live")).toEqual({ live: true });
		expect(canSteerSpy).toHaveBeenCalledExactlyOnceWith("s-live");

		expect(dispatchMessageSteer("[Background task completed: bg-1]", "other", "s-other")).toBeUndefined();
		expect(dispatchMessageSteer("[Background task completed: bg-1]", PROVIDER_ID, "s-live", 123)).toEqual({
			live: true,
		});
		expect(steerSpy).toHaveBeenCalledExactlyOnceWith("s-live", {
			role: "user",
			content: [{ type: "text", text: "[Background task completed: bg-1]" }],
			timestamp: 123,
		});

		canSteerSpy.mockReturnValue(false);
		steerSpy.mockReturnValue(false);
		expect(probeMessageSteer(PROVIDER_ID, "s-parked")).toBeUndefined();
		expect(dispatchMessageSteer("[Swarm board update]", PROVIDER_ID, "s-parked")).toBeUndefined();
	});
});

describe("agy stream interruption", () => {
	const options = { sessionId: "stream", apiKey: "test-key" };
	const eof = (attempt: number) =>
		`I1218 11:15:49.839349    4353 machine_generate.go:598] Run: attempt ${attempt} failed (stream reading error: unexpected EOF), retrying in 4s\n`;

	it("survives a live steer between EOFs and resumes without replaying the original task", async () => {
		const { runtime, entries, acpLogPath } = setupRuntime("stream-eof");
		fs.writeFileSync(acpLogPath, eof(1) + eof(2));
		const status = vi.fn();
		runtime.onPromptStatus = status;
		const original = user("original task");
		const first = drain(runtime.stream(model, { messages: [original] }, options));
		await vi.waitFor(() => expect(entries().at(-1)?.method).toBe("session/prompt"));
		fs.appendFileSync(acpLogPath, eof(1));
		await vi.waitFor(() => expect(status).toHaveBeenCalledWith("stream", "retrying"), { timeout: 2000 });
		const steer = user("split the file", 2);
		expect(runtime.steer("stream", steer)).toBe(true);
		const second = drain(runtime.stream(model, { messages: [original, await first, steer] }, options));
		await vi.waitFor(() => expect(entries().filter(e => e.method === "session/prompt")).toHaveLength(2));
		fs.appendFileSync(acpLogPath, eof(2));
		const result = await second;
		expect(result.stopReason).toBe("stop");
		expect(textOf(result)).toContain("RESUMED");
		expect(status).toHaveBeenCalledWith("stream", "resuming");
		expect(entries().filter(e => e.method === "session/new")).toHaveLength(1);
		const prompts = entries().filter(e => e.method === "session/prompt");
		expect(prompts).toHaveLength(3);
		const resume = JSON.stringify(prompts[2]?.prompt);
		expect(resume).toContain("split the file");
		expect(resume).toContain("one small section per tool call");
		expect(resume).not.toContain("original task");
	});

	it("bounds recovery even when the continuation also breaks", async () => {
		const { runtime, entries, acpLogPath } = setupRuntime("stream-eof-loop");
		const result = drain(runtime.stream(model, { messages: [user("start")] }, options));
		for (const count of [1, 2]) {
			await vi.waitFor(() => expect(entries().filter(e => e.method === "session/prompt")).toHaveLength(count), { timeout: 2000 });
			fs.appendFileSync(acpLogPath, eof(1) + eof(2));
		}
		expect((await result).errorMessage).toContain("switch models");
		expect(entries().filter(e => e.method === "session/prompt")).toHaveLength(2);
	});

	it("does not cancel an active native tool or resume after Esc", async () => {
		const activities: AcpToolActivity[] = [];
		const { runtime, entries, acpLogPath } = setupRuntime("stream-eof", a => activities.push(a));
		const abort = new AbortController();
		const result = drain(runtime.stream(model, { messages: [user("native stuck")] }, { ...options, signal: abort.signal }));
		await vi.waitFor(() => expect(activities.length).toBeGreaterThan(0));
		fs.appendFileSync(acpLogPath, eof(1) + eof(2));
		await new Promise(resolve => setTimeout(resolve, 650));
		abort.abort();
		expect((await result).stopReason).toBe("aborted");
		expect(entries().filter(e => e.method === "session/prompt")).toHaveLength(1);
	});
});

describe("ACP live mid-turn steering", () => {
	it("steers an active native-tool turn via concurrent session/prompt and adopts the live lease without resending", async () => {
		const activities: AcpToolActivity[] = [];
		const { runtime, entries } = setupRuntime(undefined, (activity) => activities.push(activity));
		const options = { sessionId: "live-steer", apiKey: "test-key" };

		const turn1Promise = drain(runtime.stream(model, { messages: [user("steer native work", 1)] }, options));
		await vi.waitFor(() => expect(activities.some((a) => a.toolCall.status === "in_progress")).toBe(true));

		// User hits Enter mid-turn: runtime dispatches concurrent session/prompt and supersedes turn 1.
		expect(runtime.steer("live-steer", user("pivot to B", 2))).toBe(true);
		const turn1 = await turn1Promise;
		expect(turn1.stopReason).toBe("stop");
		expect(textOf(turn1)).not.toContain("ORIGINAL_UNSTEERED");

		// Pi pulls the steered user message and starts turn 2, adopting the already in-flight steer prompt.
		const messages2: Context["messages"] = [user("steer native work", 1), turn1, user("pivot to B", 2)];
		const turn2 = await drain(runtime.stream(model, { messages: messages2 }, options));
		expect(turn2.stopReason).toBe("stop");
		expect(textOf(turn2)).toBe("STEERED: pivot to B");
		// The native tool that started in turn 1 completed cleanly across the handoff.
		expect(activities.some((a) => a.toolCall.status === "completed")).toBe(true);

		// A normal follow-up turn reuses the exact same ACP session (no rebuild).
		const turn3 = await drain(
			runtime.stream(model, { messages: [...messages2, turn2, user("follow up", 3)] }, options),
		);
		expect(turn3.stopReason).toBe("stop");

		const prompts = entries().filter((entry) => entry.method === "session/prompt");
		const newSessions = entries().filter((entry) => entry.method === "session/new");
		expect(newSessions).toHaveLength(1);
		expect(prompts).toHaveLength(3);
	});

	it("handles double steering in both one-at-a-time and all steering modes", async () => {
		for (const mode of ["one-at-a-time", "all"] as const) {
			const activities: AcpToolActivity[] = [];
			const { runtime, entries } = setupRuntime(undefined, (activity) => activities.push(activity));
			const sessionId = `double-${mode}`;
			const options = { sessionId, apiKey: "test-key" };

			const turn1Promise = drain(runtime.stream(model, { messages: [user("steer native work", 1)] }, options));
			await vi.waitFor(() => expect(activities.some((a) => a.toolCall.status === "in_progress")).toBe(true));

			expect(runtime.steer(sessionId, user("steer A", 2))).toBe(true);
			expect(runtime.steer(sessionId, user("steer B", 3))).toBe(true);
			const turn1 = await turn1Promise;
			expect(turn1.stopReason).toBe("stop");

			if (mode === "one-at-a-time") {
				const turn2 = await drain(
					runtime.stream(model, { messages: [user("steer native work", 1), turn1, user("steer A", 2)] }, options),
				);
				expect(turn2.stopReason).toBe("stop");
				const turn3 = await drain(
					runtime.stream(
						model,
						{ messages: [user("steer native work", 1), turn1, user("steer A", 2), turn2, user("steer B", 3)] },
						options,
					),
				);
				expect(turn3.stopReason).toBe("stop");
				expect(textOf(turn3)).toBe("STEERED: steer B");
			} else {
				const turn2 = await drain(
					runtime.stream(
						model,
						{ messages: [user("steer native work", 1), turn1, user("steer A", 2), user("steer B", 3)] },
						options,
					),
				);
				expect(turn2.stopReason).toBe("stop");
				expect(textOf(turn2)).toBe("STEERED: steer B");
			}

			expect(entries().filter((entry) => entry.method === "session/new")).toHaveLength(1);
			expect(entries().filter((entry) => entry.method === "session/prompt")).toHaveLength(3);
		}
	});

	it("gracefully falls back to a sequential prompt when the server rejects concurrent prompts", async () => {
		const activities: AcpToolActivity[] = [];
		const { runtime, entries } = setupRuntime("reject-concurrent-prompt", (activity) => activities.push(activity));
		const options = { sessionId: "reject-steer", apiKey: "test-key" };

		const turn1Promise = drain(runtime.stream(model, { messages: [user("steer native work", 1)] }, options));
		await vi.waitFor(() => expect(activities.some((a) => a.toolCall.status === "in_progress")).toBe(true));

		expect(runtime.steer("reject-steer", user("fallback msg", 2))).toBe(true);
		const turn1 = await turn1Promise;
		expect(turn1.stopReason).toBe("stop");
		expect(textOf(turn1)).toBe("ORIGINAL_UNSTEERED");

		// Since the concurrent steer was rejected, turn 2 sends the prompt sequentially.
		const turn2 = await drain(
			runtime.stream(model, { messages: [user("steer native work", 1), turn1, user("fallback msg", 2)] }, options),
		);
		expect(turn2.stopReason).toBe("stop");
		expect(textOf(turn2)).toBe("Hello");
		expect(entries().filter((entry) => entry.method === "session/new")).toHaveLength(1);
		expect(entries().filter((entry) => entry.method === "session/prompt")).toHaveLength(3);
	});

	it("refuses live steer while parked on a Pi MCP tool call so continuations stay deferred", async () => {
		const { runtime } = setupRuntime();
		const options = { sessionId: "parked-mcp", apiKey: "test-key" };
		const first = await drain(runtime.stream(model, { tools, messages: [user("use bridge", 1)] }, options));
		expect(first.stopReason).toBe("toolUse");
		expect(runtime.canSteer("parked-mcp")).toBe(false);
		expect(runtime.steer("parked-mcp", user("mid-mcp", 2))).toBe(false);
	});

	it("reports canSteer only while a non-parked ACP prompt is active", async () => {
		const activities: AcpToolActivity[] = [];
		const { runtime } = setupRuntime(undefined, (activity) => activities.push(activity));
		const options = { sessionId: "can-steer-check", apiKey: "test-key" };

		expect(runtime.canSteer("can-steer-check")).toBe(false);
		const turn1Promise = drain(runtime.stream(model, { messages: [user("steer native work", 1)] }, options));
		await vi.waitFor(() => expect(activities.some((a) => a.toolCall.status === "in_progress")).toBe(true));
		expect(runtime.canSteer("can-steer-check")).toBe(true);

		expect(runtime.steer("can-steer-check", user("[Subagent completed: agent-1]", 2))).toBe(true);
		const turn1 = await turn1Promise;
		const turn2 = await drain(
			runtime.stream(
				model,
				{
					messages: [
						user("steer native work", 1),
						turn1,
						{ role: "user", content: [{ type: "text", text: "[Subagent completed: agent-1]" }], timestamp: 2 },
					],
				},
				options,
			),
		);
		expect(textOf(turn2)).toBe("STEERED: [Subagent completed: agent-1]");
		expect(runtime.canSteer("can-steer-check")).toBe(false);
	});

	it("rebuilds cleanly if an unadopted steer is cancelled on agent_end", async () => {
		const activities: AcpToolActivity[] = [];
		const { runtime, entries } = setupRuntime(undefined, (activity) => activities.push(activity));
		const options = { sessionId: "orphan-steer", apiKey: "test-key" };

		const turn1Promise = drain(runtime.stream(model, { messages: [user("steer native work", 1)] }, options));
		await vi.waitFor(() => expect(activities.some((a) => a.toolCall.status === "in_progress")).toBe(true));

		expect(runtime.steer("orphan-steer", user("discarded steer", 2))).toBe(true);
		const turn1 = await turn1Promise;
		expect(turn1.stopReason).toBe("stop");

		// Simulate Pi aborting/clearing the steering queue before turn 2 runs.
		runtime.cancelUnadoptedSteers("orphan-steer");

		const next = await drain(
			runtime.stream(model, { messages: [user("steer native work", 1), turn1, user("different next", 3)] }, options),
		);
		expect(next.stopReason).toBe("stop");
		expect(entries().filter((entry) => entry.method === "session/new")).toHaveLength(2);
	});
});
