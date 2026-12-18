import type { SessionNotification } from "@agentclientprotocol/sdk";

export type PromptWait = "initial" | "stream" | "work";

export interface PromptActivity {
	start(stallMs: number): void;
	stop(): void;
	active(silentMs: number): boolean;
}

/** Progress, not total turn duration, bounds a prompt. Outstanding work gets
 * a longer but still finite inactivity window; a lost tool update cannot hang forever. */
export class PromptWatchdog {
	private timer: ReturnType<typeof setTimeout> | undefined;
	private stallAbortTimer: ReturnType<typeof setTimeout> | undefined;
	private waitTimer: ReturnType<typeof setTimeout> | undefined;
	private waiting = false;
	private holds = 0;
	private permissions = 0;
	private readonly tools = new Set<string>();
	private receivedProgress = false;
	private disposed = false;
	private fired = false;

	constructor(
		private readonly idleMs: number,
		private readonly workIdleMs: number,
		private readonly onTimeout: (busy: boolean, timeoutMs: number) => void,
		private readonly stallAbortMs?: number,
		private readonly activity?: PromptActivity,
		private readonly firstEventTimeoutMs?: number,
		private readonly onWait?: (phase: PromptWait | undefined) => void,
	) {
		for (const value of [idleMs, workIdleMs]) {
			if (!Number.isFinite(value) || value <= 0 || value > 2_147_483_647) {
				throw new RangeError("Prompt inactivity timeouts must be positive finite timer durations");
			}
		}
		if (stallAbortMs !== undefined && (!Number.isFinite(stallAbortMs) || stallAbortMs <= 0 || stallAbortMs > 2_147_483_647)) {
			throw new RangeError("Prompt stall abort must be a positive finite timer duration");
		}
		if (
			firstEventTimeoutMs !== undefined &&
			(!Number.isFinite(firstEventTimeoutMs) || firstEventTimeoutMs <= 0 || firstEventTimeoutMs > 2_147_483_647)
		) {
			throw new RangeError("Prompt first-event timeout must be a positive finite timer duration");
		}
	}

	/** True once any model progress, tool call, or permission activity has arrived during this prompt. */
	get hasReceivedProgress(): boolean {
		return this.receivedProgress;
	}

	/** Snapshot in-flight native tool IDs so a superseding steer prompt inherits active work. */
	activeTools(): string[] {
		return [...this.tools];
	}

	/** Seed active native tool IDs carried over from a superseded prompt on the same session. */
	seedTools(toolIds: Iterable<string>): void {
		if (this.disposed || this.fired) return;
		for (const toolId of toolIds) this.tools.add(toolId);
	}

	get busy(): boolean {
		return this.holds > 0 || this.permissions > 0 || this.tools.size > 0;
	}

	arm(): void {
		this.activity?.stop();
		this.clearWait();
		if (this.timer) clearTimeout(this.timer);
		if (this.stallAbortTimer) clearTimeout(this.stallAbortTimer);
		this.timer = this.stallAbortTimer = undefined;
		if (this.disposed || this.fired) return;
		const busy = this.busy;
		const duration = busy ? this.workIdleMs : this.idleMs;
		this.timer = setTimeout(() => {
			this.timer = undefined;
			if (this.disposed || this.fired) return;
			this.fired = true;
			this.activity?.stop();
			this.onTimeout(busy, duration);
		}, duration);
		this.timer.unref?.();
		// Outstanding tool/permission work can legitimately stay mute; only
		// an idle backend gets aborted early when upstream inference is not active.
		const stallMs =
			!this.receivedProgress && this.firstEventTimeoutMs !== undefined
				? Math.min(this.firstEventTimeoutMs, this.stallAbortMs ?? Number.POSITIVE_INFINITY)
				: this.stallAbortMs;
		const phase = busy ? "work" : this.receivedProgress ? "stream" : "initial";
		const warnMs = phase === "initial" ? 30_000 : 60_000;
		if (this.onWait && warnMs < duration && (busy || stallMs === undefined || warnMs < stallMs)) {
			this.waitTimer = setTimeout(() => {
				this.waitTimer = undefined;
				this.waiting = true;
				this.onWait?.(phase);
			}, warnMs);
			this.waitTimer.unref?.();
		}
		if (!busy && stallMs !== undefined && stallMs < duration) {
			this.activity?.start(stallMs);
			this.scheduleStallAbort(stallMs, stallMs);
		}
	}

	noteUpdate(notification: SessionNotification): void {
		if (this.disposed || this.fired) return;
		const update = notification.update;
		if (!isProgressUpdate(update)) return;
		this.markProgress();
		if (update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update") {
			if (update.status === "completed" || update.status === "failed") this.tools.delete(update.toolCallId);
			else if (update.sessionUpdate === "tool_call" || update.status === "pending" || update.status === "in_progress") {
				this.tools.add(update.toolCallId);
			}
		}
		this.arm();
	}

	hold(): () => void {
		return this.acquire("holds");
	}

	beginPermission(): () => void {
		return this.acquire("permissions");
	}

	dispose(): void {
		this.disposed = true;
		this.activity?.stop();
		this.clearWait();
		if (this.timer) clearTimeout(this.timer);
		if (this.stallAbortTimer) clearTimeout(this.stallAbortTimer);
		this.timer = this.stallAbortTimer = undefined;
		this.tools.clear();
		this.holds = this.permissions = 0;
	}

	private clearWait(): void {
		if (this.waitTimer) clearTimeout(this.waitTimer);
		this.waitTimer = undefined;
		if (this.waiting) this.onWait?.(undefined);
		this.waiting = false;
	}

	private scheduleStallAbort(silentMs: number, stepMs: number): void {
		this.stallAbortTimer = setTimeout(() => {
			this.stallAbortTimer = undefined;
			if (this.disposed || this.fired) return;
			// Transport activity is weaker than ACP progress. Never re-arm the independent
			// idle timer, switch phases or mark the prompt non-retryable on its account.
			const limit = this.receivedProgress ? 360_000 : 240_000;
			if (silentMs < limit && this.activity?.active(silentMs)) {
				if (!this.waiting && this.onWait) {
					this.waiting = true;
					this.onWait(this.receivedProgress ? "stream" : "initial");
				}
				const grace = Math.min(stepMs, 30_000, limit - silentMs);
				this.scheduleStallAbort(silentMs + grace, grace);
				return;
			}
			this.activity?.stop();
			this.fired = true;
			this.onTimeout(false, silentMs);
		}, stepMs);
		this.stallAbortTimer.unref?.();
	}

	private markProgress(): void {
		// A retried prompt may already be showing a context restoration notice.
		if (!this.receivedProgress && !this.waiting) this.onWait?.(undefined);
		this.receivedProgress = true;
	}

	private acquire(kind: "holds" | "permissions"): () => void {
		if (this.disposed || this.fired) return () => undefined;
		this.markProgress();
		this[kind] += 1;
		this.arm();
		let released = false;
		return () => {
			if (released || this.disposed || this.fired) return;
			released = true;
			this[kind] -= 1;
			this.arm();
		};
	}
}

function isProgressUpdate(update: SessionNotification["update"]): boolean {
	switch (update.sessionUpdate) {
		case "agent_message_chunk":
		case "agent_thought_chunk":
			return update.content.type !== "text" || update.content.text.length > 0;
		case "plan":
			return update.entries.length > 0;
		case "tool_call":
		case "tool_call_update":
			return true;
		default:
			// Usage and session metadata still reach Pi, but cannot keep a dead prompt alive.
			return false;
	}
}
