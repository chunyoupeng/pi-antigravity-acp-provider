import type { Model } from "@earendil-works/pi-ai";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import { AntigravityAcpConnection } from "../src/acp/connection.js";
import { DecisionLog } from "../src/acp/decision-log.js";
import { AcpSessionStore } from "../src/acp/session-store.js";
import { AntigravityRuntime } from "../src/runtime.js";

const fakeAgent = fileURLToPath(new URL("./fixtures/fake-agent.mjs", import.meta.url));
const capacity = "I1020 15:07:17.529816 6193999872 local_connection.py:551] harness stderr: received model response error: UNAVAILABLE (code 503): No capacity available (attempt 2/5)\n";
const model: Model<"antigravity-acp"> = {
	id: "gemini-test", name: "Test", api: "antigravity-acp", provider: "antigravity-acp", baseUrl: "",
	reasoning: false, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 1000000, maxTokens: 8192,
};

describe("backend stall timeouts", () => {
	it.each([
		[capacity, "HTTP 503: model capacity unavailable on the server (attempt 2/5)"],
		[capacity.replace("UNAVAILABLE (code 503): No capacity available", "Error 500"), "HTTP 500: internal server error"],
		[capacity.replace("UNAVAILABLE (code 503): No capacity available", "Post https://example.invalid: socket hang up"), "connection closed/reset before a complete response (EOF)"],
		["", "No upstream error has been reported; the cause of the delay is unknown."],
	])("reports the observed cause in terminal timeout without injecting assistant text (%s)", async (stderr, expected) => {
		const runtime = new AntigravityRuntime((options) => {
			const connection = new AntigravityAcpConnection({ ...options,
				command: process.execPath, args: [fakeAgent],
				promptStallAbortMs: 150,
			});
			const prompt = connection.prompt.bind(connection);
			vi.spyOn(connection, "prompt").mockImplementation((request, signal) => {
				const pending = prompt(request, signal);
				// Feed the same stderr stream used by the real supervisor/relay.
				connection.process.child.stderr.emit("data", stderr);
				return pending;
			});
			return connection;
		});
		try {
			const writer = runtime.stream(model, { messages: [{ role: "user", content: "hang", timestamp: 1 }] }, { sessionId: "stall-test" });
			for await (const _event of writer.stream) void _event;
			const text = writer.message.content.filter((block) => block.type === "text").map((block) => block.text).join("");
			expect(text).toBe("");
			expect(writer.message.stopReason).toBe("error");
			expect(writer.message.errorMessage).toContain(expected);
			expect(writer.message.errorMessage).not.toContain("502");
		} finally {
			await runtime.close();
		}
	});

	it("does not reuse earlier turn errors and removes stderr listeners after cancellation", async () => {
		const connection = new AntigravityAcpConnection({
			cwd: process.cwd(), command: process.execPath, args: [fakeAgent],
			promptStallAbortMs: 150,
		});
		try {
			const session = await connection.newSession(process.cwd());
			const listeners = connection.process.child.stderr.listenerCount("data");
			const controller = new AbortController();
			const pending = connection.prompt({ sessionId: session.sessionId, prompt: [{ type: "text", text: "hang" }] }, controller.signal);
			const rejected = expect(pending).rejects.toThrow(/abort|cancel/iu);
			connection.process.child.stderr.emit("data", capacity.slice(0, 70));
			connection.process.child.stderr.emit("data", capacity.slice(70));
			controller.abort();
			await rejected;
			expect(connection.process.child.stderr.listenerCount("data")).toBe(listeners);

			// Errors logged while idle must not contaminate the next prompt either.
			connection.process.child.stderr.emit("data", capacity);
			await expect(connection.prompt({ sessionId: session.sessionId, prompt: [{ type: "text", text: "hang" }] }))
				.rejects.toThrow("cause of the delay is unknown");
			expect(connection.process.child.stderr.listenerCount("data")).toBe(listeners);
		} finally {
			await connection.close();
		}
	});

	it("auto-respawns and retries once when a reused live ACP process stalls before its first progress event", async () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "acp-reused-stall-"));
		const logFile = path.join(root, "agent.jsonl");
		const store = new AcpSessionStore(path.join(root, "sessions.json"));
		const decisionFile = path.join(root, "bindings.jsonl");
		const connections: AntigravityAcpConnection[] = [];
		const runtime = new AntigravityRuntime(
			(options) => {
				const connection = new AntigravityAcpConnection({
					...options,
					command: process.execPath,
					args: [fakeAgent, "reused-hang-once"],
					env: { ...process.env, FAKE_AGENT_LOG_FILE: logFile },
					promptStallAbortMs: 5_000,
				});
				connections.push(connection);
				return connection;
			},
			"yolo",
			store,
			undefined,
			undefined,
			new DecisionLog(decisionFile),
			undefined,
			undefined,
			150,
		);
		try {
			const first = await runtime.stream(
				model,
				{ messages: [{ role: "user", content: "hello", timestamp: 1 }] },
				{ sessionId: "reused-stall" },
			).stream.result();
			expect(first.stopReason).toBe("stop");
			expect(connections).toHaveLength(1);
			expect(store.get("reused-stall")).toBeDefined();

			const status = vi.fn();
			runtime.onPromptStatus = status;
			const recovered = await runtime.stream(
				model,
				{ messages: [{ role: "user", content: "hello", timestamp: 1 }, first, { role: "user", content: "stale turn", timestamp: 2 }] },
				{ sessionId: "reused-stall" },
			).stream.result();
			expect(recovered.stopReason).toBe("stop");
			expect(status.mock.calls.slice(0, 3)).toEqual([
				["reused-stall", "reconnecting"], ["reused-stall", "restoring"], ["reused-stall", undefined],
			]);
			expect(recovered.content).toEqual([{ type: "text", text: "Recovered after first-event stall" }]);
			expect(connections).toHaveLength(2);
			expect(connections[0]?.process.alive).toBe(false);
			expect(store.get("reused-stall")).toBeDefined();
			const decisions = fs.readFileSync(decisionFile, "utf8").trim().split("\n").map((line) => JSON.parse(line));
			expect(decisions.some((entry) => entry.event === "first_event_stall" && entry.retry === true)).toBe(true);
		} finally {
			await runtime.close();
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

	it("does not abort a reused process once streaming progress arrives before firstEventTimeoutMs", async () => {
		const connections: AntigravityAcpConnection[] = [];
		const runtime = new AntigravityRuntime(
			(options) => {
				const connection = new AntigravityAcpConnection({
					...options,
					command: process.execPath,
					args: [fakeAgent],
					env: { ...process.env, FAKE_PROGRESS_STEP_MS: "40" },
					promptStallAbortMs: 5_000,
				});
				connections.push(connection);
				return connection;
			},
			"yolo",
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			120,
		);
		try {
			const first = await runtime.stream(
				model,
				{ messages: [{ role: "user", content: "hello", timestamp: 1 }] },
				{ sessionId: "reused-progress" },
			).stream.result();
			expect(first.stopReason).toBe("stop");

			// 8 chunks * 40ms = 320ms > 120ms firstEventTimeoutMs, but first chunk arrives at 40ms.
			const second = await runtime.stream(
				model,
				{ messages: [{ role: "user", content: "hello", timestamp: 1 }, first, { role: "user", content: "stream progress", timestamp: 2 }] },
				{ sessionId: "reused-progress" },
			).stream.result();
			expect(second.stopReason).toBe("stop");
			expect(second.content).toEqual([{ type: "text", text: "........" }]);
			expect(connections).toHaveLength(1);
		} finally {
			await runtime.close();
		}
	});

	it.each(["poisoned turn", "hang"])("does not replay a turn after a completed native tool (%s)", async (content) => {
		const connections: AntigravityAcpConnection[] = [];
		const activity = vi.fn();
		const runtime = new AntigravityRuntime((options) => {
			const connection = new AntigravityAcpConnection({
				...options, command: process.execPath, args: [fakeAgent, "native-tools"], promptStallAbortMs: 250,
			});
			connections.push(connection);
			return connection;
		}, "yolo", undefined, activity, undefined, undefined, undefined, undefined, 100);
		try {
			const options = { sessionId: "no-replay" };
			const user = { role: "user" as const, content: "hello", timestamp: 1 };
			const first = await runtime.stream(model, { messages: [user] }, options).stream.result();
			expect(first.stopReason).toBe("stop");
			activity.mockClear();
			const failed = await runtime.stream(model, {
				messages: [user, first, { role: "user", content, timestamp: 2 }],
			}, options).stream.result();
			expect(failed.stopReason).toBe("error");
			expect(failed.errorMessage).toContain(content === "hang" ? "250ms" : "Internal error encountered.");
			expect(activity).toHaveBeenCalledTimes(2);
			expect(connections).toHaveLength(1);
		} finally {
			await runtime.close();
		}
	});

	it("fails cleanly without looping when the fresh retry also stalls", async () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "acp-reused-stall-persist-"));
		const logFile = path.join(root, "agent.jsonl");
		const store = new AcpSessionStore(path.join(root, "sessions.json"));
		const connections: AntigravityAcpConnection[] = [];
		const runtime = new AntigravityRuntime(
			(options) => {
				const connection = new AntigravityAcpConnection({
					...options,
					command: process.execPath,
					args: [fakeAgent, "reused-hang-always"],
					env: { ...process.env, FAKE_AGENT_LOG_FILE: logFile },
					promptStallAbortMs: 250,
				});
				connections.push(connection);
				return connection;
			},
			"yolo",
			store,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			120,
		);
		try {
			const first = await runtime.stream(
				model,
				{ messages: [{ role: "user", content: "hello", timestamp: 1 }] },
				{ sessionId: "reused-stall-persist" },
			).stream.result();
			expect(first.stopReason).toBe("stop");

			const failed = await runtime.stream(
				model,
				{ messages: [{ role: "user", content: "hello", timestamp: 1 }, first, { role: "user", content: "stale turn", timestamp: 2 }] },
				{ sessionId: "reused-stall-persist" },
			).stream.result();
			expect(failed.stopReason).toBe("error");
			expect(failed.errorMessage).toContain("timed out");
			expect(connections).toHaveLength(2);
			expect(store.get("reused-stall-persist")).toBeUndefined();
		} finally {
			await runtime.close();
			fs.rmSync(root, { recursive: true, force: true });
		}
	});
});
