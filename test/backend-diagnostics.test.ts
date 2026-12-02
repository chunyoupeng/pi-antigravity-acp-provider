import { afterEach, describe, expect, it, vi } from "vitest";
import {
	BackendDiagnostics,
	describeBackendSilence,
	HEARTBEAT_FRESH_MS,
	STREAM_PROGRESS_FRESH_MS,
} from "../src/acp/backend-diagnostics.js";
import { formatInferenceHeartbeat, INFERENCE_HEARTBEAT_MS } from "../src/acp/ccpa-relay.mjs";

afterEach(() => vi.useRealTimers());

const relay = (reason: string, path = "streamGenerateContent?alt=sse") =>
	`Antigravity CCPA relay: transient ${reason} on POST /v1internal:${path} (attempt 2/5); retrying in 2000ms`;
const server = (message: string) =>
	`I1020 15:07:17.529816 6193999872 local_connection.py:551] harness stderr: received model response error: ${message}`;

describe("backend silence diagnostics", () => {
	it("reports streamed bytes until relay heartbeats stop", () => {
		vi.useFakeTimers();
		const diagnostics = new BackendDiagnostics();
		expect(diagnostics.streamingBytes).toBeUndefined();
		diagnostics.write(`${formatInferenceHeartbeat(1, 51200)}\n`);
		expect(diagnostics.streamingBytes).toBe(51200);
		expect(diagnostics.error).toBeUndefined();
		diagnostics.write(relay("HTTP 503") + "\n");
		expect(diagnostics.streamingBytes).toBeUndefined();
		expect(diagnostics.error).toBe("HTTP 503: service unavailable (attempt 2/5)");
		diagnostics.write(`${formatInferenceHeartbeat(1, 0)}\n`);
		expect(diagnostics.streamingBytes).toBe(0);
		expect(diagnostics.error).toBeUndefined();
		vi.advanceTimersByTime(INFERENCE_HEARTBEAT_MS * 2.5 + 1);
		expect(diagnostics.streamingBytes).toBeUndefined();
	});

	it("tolerates 60s upstream keepalive intervals while expiring true mid-stream stalls", () => {
		vi.useFakeTimers();
		const diagnostics = new BackendDiagnostics();
		diagnostics.write(`${formatInferenceHeartbeat(1, 2048)}\n`);
		expect(diagnostics.streamingBytes).toBe(2048);

		// Advancing bytes keeps the stream fresh.
		vi.advanceTimersByTime(INFERENCE_HEARTBEAT_MS);
		diagnostics.write(`${formatInferenceHeartbeat(1, 4096)}\n`);
		expect(diagnostics.streamingBytes).toBe(4096);

		// Simulate Google upstream 60s SSE keepalive (+56 bytes every 60s) over 3 minutes:
		// 10s relay heartbeats keep the stream open and each 60s keepalive refreshes progress.
		let bytes = 4096;
		for (let round = 0; round < 3; round++) {
			for (let tick = 0; tick < 5; tick++) {
				vi.advanceTimersByTime(INFERENCE_HEARTBEAT_MS);
				diagnostics.write(`${formatInferenceHeartbeat(1, bytes)}\n`);
				expect(diagnostics.streamingBytes).toBe(bytes);
			}
			vi.advanceTimersByTime(INFERENCE_HEARTBEAT_MS);
			bytes += 56;
			diagnostics.write(`${formatInferenceHeartbeat(1, bytes)}\n`);
			expect(diagnostics.streamingBytes).toBe(bytes);
		}

		// Repeating identical non-zero bytes past STREAM_PROGRESS_FRESH_MS expires as a mid-stream stall.
		for (let elapsed = INFERENCE_HEARTBEAT_MS; elapsed <= STREAM_PROGRESS_FRESH_MS; elapsed += INFERENCE_HEARTBEAT_MS) {
			vi.advanceTimersByTime(INFERENCE_HEARTBEAT_MS);
			diagnostics.write(`${formatInferenceHeartbeat(1, bytes)}\n`);
			expect(diagnostics.streamingBytes).toBe(bytes);
		}
		vi.advanceTimersByTime(1);
		expect(diagnostics.streamingBytes).toBeUndefined();
		vi.advanceTimersByTime(INFERENCE_HEARTBEAT_MS - 1);
		diagnostics.write(`${formatInferenceHeartbeat(1, bytes)}\n`);
		expect(diagnostics.streamingBytes).toBeUndefined();

		// Subsequent byte progress resumes active streaming, but stopping heartbeats still expires after HEARTBEAT_FRESH_MS.
		diagnostics.write(`${formatInferenceHeartbeat(1, 8192)}\n`);
		expect(diagnostics.streamingBytes).toBe(8192);
		vi.advanceTimersByTime(HEARTBEAT_FRESH_MS + 1);
		expect(diagnostics.streamingBytes).toBeUndefined();

		// Mid-stream timeout log from ccpa-relay clears streaming and records timeout error.
		diagnostics.write(`${formatInferenceHeartbeat(1, 8192)}\n`);
		diagnostics.write(
			"Antigravity CCPA relay: failed network error (Upstream stream timed out after 120000ms without data) on POST /v1internal:streamGenerateContent?alt=sse\n",
		);
		expect(diagnostics.streamingBytes).toBeUndefined();
		expect(diagnostics.error).toBe("network request timed out");
	});

	it.each([
		["HTTP 503 (No capacity available)", "HTTP 503: model capacity unavailable on the server"],
		["HTTP 503", "HTTP 503: service unavailable"],
		["HTTP 503 (The model is currently unreachable)", "HTTP 503: model currently unreachable"],
		["HTTP 404 (Requested entity was not found)", "HTTP 404: requested resource not found"],
		["HTTP 500", "HTTP 500: internal server error"],
		["HTTP 502", "HTTP 502: bad gateway"],
		["HTTP 504", "HTTP 504: gateway timeout"],
		["network error (socket hang up)", "connection closed/reset before a complete response (EOF)"],
		["network error (ECONNREFUSED)", "connection refused (ECONNREFUSED)"],
		["network error (EAI_AGAIN)", "DNS lookup failed"],
		["network error (ETIMEDOUT)", "network request timed out"],
		["network error (certificate has expired)", "TLS/certificate error"],
	])("reports observed relay error %s", (reason, expected) => {
		const diagnostics = new BackendDiagnostics();
		diagnostics.write(relay(reason) + "\n");
		expect(diagnostics.error).toBe(`${expected} (attempt 2/5)`);
	});

	it.each([
		["UNAVAILABLE (code 503): No capacity available for model gemini-4-argon-medium on the server", "HTTP 503: model capacity unavailable on the server"],
		["Error 502, Message: Bad Gateway: Failed to connect to backend API", "HTTP 502: bad gateway"],
		["RESOURCE_EXHAUSTED (code 429): quota exceeded", "HTTP 429: rate limit or quota exceeded"],
		["Post https://example.invalid: EOF", "connection closed/reset before a complete response (EOF)"],
	])("reads official harness error %s", (message, expected) => {
		const diagnostics = new BackendDiagnostics();
		const line = server(message);
		for (let offset = 0; offset < line.length; offset += 7) diagnostics.write(line.slice(offset, offset + 7));
		expect(diagnostics.error).toBe(expected); // No terminating newline is required.
	});

	it("recognizes retry/exhaustion and system error records", () => {
		const diagnostics = new BackendDiagnostics();
		diagnostics.write('W1020 11:13:40.405580 8364965760 local_connection.py:524] System step error (HTTP 503): No capacity available\n');
		expect(diagnostics.error).toContain("HTTP 503: model capacity unavailable");
		diagnostics.write('I1020 11:13:35.141806 6151172096 local_connection.py:551] harness stderr: ERROR: logging before google.Init: I1020 11:13:35.141760 77 planner_generator.go:348] Encountered retryable api error. retrying in 5s. Error 500, Message: Internal error encountered.\n');
		expect(diagnostics.error).toBe("HTTP 500: internal server error");
		diagnostics.write(relay("HTTP 504").replace("transient", "failed") + "\n");
		expect(diagnostics.error).toBe("HTTP 504: gateway timeout (attempt 2/5)");
	});

	it("does not leak raw stderr, URLs, credentials or quoted prompt contents", () => {
		const diagnostics = new BackendDiagnostics();
		diagnostics.write('input_loop.go:106] HandleUserInput called with text: "Error 502 No capacity available"\n');
		diagnostics.write(relay("HTTP 503 (No capacity available)", "fetchAvailableModels") + "\n");
		diagnostics.write('W1020 11:00:00.000 503 example.py:123] random warning about 502\n');
		expect(diagnostics.error).toBeUndefined();
		diagnostics.write(server('Error 503 No capacity available api_key=SECRET https://user:password@example.invalid/private') + "\n");
		expect(describeBackendSilence(diagnostics.error)).toBe("Last observed upstream error: HTTP 503: model capacity unavailable on the server.");
	});

	it("bounds oversized lines and still accepts the next record", () => {
		const diagnostics = new BackendDiagnostics();
		diagnostics.write("x".repeat(20_000));
		diagnostics.write(server("Error 502"));
		expect(diagnostics.error).toBeUndefined();
		diagnostics.write("\n" + relay("HTTP 500") + "\n");
		expect(diagnostics.error).toContain("HTTP 500");
		diagnostics.write(relay("HTTP 503"));
		expect(diagnostics.error).toContain("HTTP 503");
	});

	it("does not invent an outage or 502 when no error was observed", () => {
		expect(describeBackendSilence()).toBe("No upstream error has been reported; the cause of the delay is unknown.");
	});
});
