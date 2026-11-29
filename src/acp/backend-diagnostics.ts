import { INFERENCE_HEARTBEAT_MS } from "./ccpa-relay.mjs";

const MAX_LINE_LENGTH = 16 * 1024;
const HEARTBEAT = /^Antigravity CCPA relay: inference streaming \(\d+ open, (\d+) bytes received\)$/u;
/** A stream counts as open until two heartbeats are missed. */
export const HEARTBEAT_FRESH_MS = INFERENCE_HEARTBEAT_MS * 2.5;
/** Upstream SSE streams emit ~56-byte keepalives every ~60s while buffering long
 * thinking or tool-call arguments; allow one keepalive interval plus heartbeat
 * jitter before treating unchanged non-zero bytes as a mid-stream stall. */
export const STREAM_PROGRESS_FRESH_MS = 90_000;

/** Only classify known server/relay error records. Never display raw stderr,
 * response bodies, URLs or credentials in a model-visible warning. */
export class BackendDiagnostics {
	private partial = "";
	private oversized = false;
	private lastError: string | undefined;
	private lastHeartbeatAt: number | undefined;
	private lastProgressAt: number | undefined;
	private streamBytes = 0;

	write(chunk: string): void {
		const lines = (this.partial + chunk).split("\n");
		this.partial = lines.pop() ?? "";
		for (const line of lines) {
			if (!this.oversized && line.length <= MAX_LINE_LENGTH) {
				const heartbeat = HEARTBEAT.exec(line);
				if (heartbeat) {
					const now = Date.now();
					const bytes = Number(heartbeat[1]);
					// Pre-first-byte waits legitimately stay at 0 bytes while the model thinks
					// (bounded by relay firstByteTimeoutMs). Once bytes > 0, unchanged byte
					// counts are tolerated across upstream ~60s keepalive gaps but expire after
					// STREAM_PROGRESS_FRESH_MS on a true mid-stream stall.
					const progressed =
						this.lastProgressAt === undefined || bytes === 0 || bytes !== this.streamBytes;
					this.lastHeartbeatAt = now;
					if (progressed) {
						this.lastProgressAt = now;
						this.streamBytes = bytes;
						this.lastError = undefined;
					}
				} else {
					const error = classifyBackendError(line);
					if (error) {
						this.lastError = error;
						this.lastHeartbeatAt = undefined;
						this.lastProgressAt = undefined;
					}
				}
			}
			this.oversized = false;
		}
		if (this.partial.length > MAX_LINE_LENGTH) {
			this.partial = "";
			this.oversized = true;
		}
	}

	/** Bytes received so far while the relay reports an open, progressing model response stream. */
	get streamingBytes(): number | undefined {
		if (this.lastHeartbeatAt === undefined || this.lastProgressAt === undefined) return undefined;
		const now = Date.now();
		if (now - this.lastHeartbeatAt > HEARTBEAT_FRESH_MS) return undefined;
		if (now - this.lastProgressAt > STREAM_PROGRESS_FRESH_MS) return undefined;
		return this.streamBytes;
	}

	get error(): string | undefined {
		return (this.oversized ? undefined : classifyBackendError(this.partial)) ?? this.lastError;
	}
}

function classifyBackendError(line: string): string | undefined {
	let message: string;
	if (line.startsWith("Antigravity CCPA relay: ")) {
		// Polling/model-catalog failures are not evidence about inference.
		if (!/ on POST \/[^\s]*:(?:streamGenerateContent|generateContent)\b/u.test(line)) return undefined;
		if (!/^Antigravity CCPA relay: (?:transient|failed) /u.test(line)) return undefined;
		message = line;
	} else {
		// Official server forwards harness errors, but also arbitrary diagnostic
		// text; don't treat quoted user/tool output as an upstream error.
		const record = /(?:^|\] )(?:harness stderr: )?(received model response error: .+|System step error \(HTTP .+|(?:ERROR: logging before google.Init: )?[IWEF]\d{4} .+ (?:planner_generator|stream_handler)\.go:\d+\] (?:Encountered retryable api error\.|error encountered while processing planner output:).+)/u.exec(line);
		if (!record) return undefined;
		message = record[1]!;
	}

	const status = /\b(?:HTTP\s+|Error\s+|code\s+|Status:\s*)([45]\d{2})\b/iu.exec(message)?.[1];
	let detail: string;
	if (status) {
		const reason = status === "503" && /No capacity available/iu.test(message)
			? "model capacity unavailable on the server"
			: status === "503" && /model is currently unreachable/iu.test(message)
				? "model currently unreachable"
				: ({
					"400": "invalid request",
					"401": "authentication required",
					"403": "access denied",
					"404": "requested resource not found",
					"429": "rate limit or quota exceeded",
					"500": "internal server error",
					"502": "bad gateway",
					"503": "service unavailable",
					"504": "gateway timeout",
				} as Record<string, string>)[status] ?? "upstream request failed";
		detail = `HTTP ${status}: ${reason}`;
	} else if (/\bEOF\b|socket hang up|ECONNRESET|closed stream before sending any response data/iu.test(message)) {
		detail = "connection closed/reset before a complete response (EOF)";
	} else if (/ECONNREFUSED/iu.test(message)) {
		detail = "connection refused (ECONNREFUSED)";
	} else if (/ENOTFOUND|EAI_AGAIN/iu.test(message)) {
		detail = "DNS lookup failed";
	} else if (/ETIMEDOUT|timed out|deadline exceeded/iu.test(message)) {
		detail = "network request timed out";
	} else if (/TLS|SSL|certificate/iu.test(message)) {
		detail = "TLS/certificate error";
	} else if (/network error/iu.test(message)) {
		detail = "network request failed (cause not reported)";
	} else {
		return undefined;
	}
	const attempt = /\(attempt (\d{1,3})\/(\d{1,3})\)/u.exec(message);
	if (attempt) detail += ` (attempt ${attempt[1]}/${attempt[2]})`;
	return detail;
}

export function describeBackendSilence(error?: string): string {
	return error
		? `Last observed upstream error: ${error}.`
		: "No upstream error has been reported; the cause of the delay is unknown.";
}
