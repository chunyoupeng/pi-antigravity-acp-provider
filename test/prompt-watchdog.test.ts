import type { SessionNotification } from "@agentclientprotocol/sdk";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PromptWatchdog } from "../src/acp/prompt-watchdog.js";

function activity(active: (ms: number) => boolean) {
	return { start: vi.fn(), stop: vi.fn(), active };
}

afterEach(() => vi.useRealTimers());
function watchdog() {
	vi.useFakeTimers();
	const timeout = vi.fn();
	const watch = new PromptWatchdog(100, 1000, timeout);
	watch.arm();
	return { watch, timeout };
}
const update: SessionNotification = { sessionId: "s", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "progress" } } };
const tool = (status: "in_progress" | "completed" | "failed"): SessionNotification => ({ sessionId: "s", update: { sessionUpdate: "tool_call_update", toolCallId: "t", status } });

describe("bounded prompt progress watchdog", () => {
	it("allows streaming beyond the former absolute deadline", () => {
		const { watch, timeout } = watchdog();
		for (let i = 0; i < 30; i++) { vi.advanceTimersByTime(90); watch.noteUpdate(update); }
		expect(timeout).not.toHaveBeenCalled();
		vi.advanceTimersByTime(100);
		expect(timeout).toHaveBeenCalledExactlyOnceWith(false, 100);
		watch.dispose();
	});

	it.each(["hold", "beginPermission"] as const)("gives %s a longer finite inactivity budget", (kind) => {
		const { watch, timeout } = watchdog();
		const release = watch[kind]();
		vi.advanceTimersByTime(999);
		expect(timeout).not.toHaveBeenCalled();
		vi.advanceTimersByTime(1);
		expect(timeout).toHaveBeenCalledExactlyOnceWith(true, 1000);
		release(); watch.noteUpdate(update); vi.advanceTimersByTime(5000);
		expect(timeout).toHaveBeenCalledTimes(1);
		watch.dispose();
	});

	it.each(["completed", "failed"] as const)("tracks update-first native tools until %s", (status) => {
		const { watch, timeout } = watchdog();
		watch.noteUpdate(tool("in_progress"));
		vi.advanceTimersByTime(500);
		expect(timeout).not.toHaveBeenCalled();
		watch.noteUpdate(tool(status));
		vi.advanceTimersByTime(100);
		expect(timeout).toHaveBeenCalledExactlyOnceWith(false, 100);
		watch.dispose();
	});

	it("times out a native tool that never reports completion", () => {
		const { watch, timeout } = watchdog();
		watch.noteUpdate(tool("in_progress"));
		vi.advanceTimersByTime(1000);
		expect(timeout).toHaveBeenCalledExactlyOnceWith(true, 1000);
		watch.dispose();
	});

	it("keeps nested holds independent and releases idempotent", () => {
		const { watch, timeout } = watchdog();
		const a = watch.hold(), b = watch.hold();
		a(); a(); vi.advanceTimersByTime(500);
		expect(timeout).not.toHaveBeenCalled();
		b(); vi.advanceTimersByTime(100);
		expect(timeout).toHaveBeenCalledExactlyOnceWith(false, 100);
		watch.dispose();
	});

	it("disposes all state and ignores releases or updates from an old prompt", () => {
		const { watch, timeout } = watchdog();
		const release = watch.hold(); watch.noteUpdate(tool("in_progress")); watch.dispose();
		release(); watch.noteUpdate(update); watch.arm(); vi.advanceTimersByTime(5000);
		expect(timeout).not.toHaveBeenCalled();
		expect(vi.getTimerCount()).toBe(0);
	});

	it("auto-aborts an idle prompt when silence continues past the stall abort window", () => {
		vi.useFakeTimers();
		const timeout = vi.fn();
		const watch = new PromptWatchdog(60_000, 60_000, timeout, 250);
		watch.arm();
		vi.advanceTimersByTime(249);
		expect(timeout).not.toHaveBeenCalled();
		vi.advanceTimersByTime(1);
		expect(timeout).toHaveBeenCalledExactlyOnceWith(false, 250);
		watch.dispose();
	});

	it("defers auto-abort while the upstream response is still streaming", () => {
		vi.useFakeTimers();
		const timeout = vi.fn();
		let streaming = true;
		const watch = new PromptWatchdog(60_000, 60_000, timeout, 150, activity(() => streaming));
		watch.arm();
		vi.advanceTimersByTime(550);
		expect(timeout).not.toHaveBeenCalled();
		streaming = false;
		vi.advanceTimersByTime(50);
		expect(timeout).toHaveBeenCalledExactlyOnceWith(false, 600);
		watch.dispose();
	});

	it("still applies the idle timeout while the upstream response streams", () => {
		vi.useFakeTimers();
		const timeout = vi.fn();
		const watch = new PromptWatchdog(1000, 60_000, timeout, 150, activity(() => true));
		watch.arm();
		vi.advanceTimersByTime(1000);
		expect(timeout).toHaveBeenCalledExactlyOnceWith(false, 1000);
		watch.dispose();
	});

	it.each([
		{ stream: false, initial: 30_000, cap: 240_000 },
		{ stream: false, initial: 60_000, cap: 240_000 },
		{ stream: true, initial: 60_000, cap: 360_000 },
	])("bounds network grace without counting it as progress ($cap, $initial)", ({ stream, initial, cap }) => {
		vi.useFakeTimers();
		const timeout = vi.fn(), wait = vi.fn();
		const observer = activity(() => true);
		const watch = new PromptWatchdog(600_000, 3_600_000, timeout, 120_000, observer, initial, wait);
		watch.arm();
		if (stream) watch.noteUpdate(update);
		vi.advanceTimersByTime(cap - 1);
		expect(watch.hasReceivedProgress).toBe(stream);
		expect(wait).toHaveBeenCalledWith(stream ? "stream" : "initial");
		expect(timeout).not.toHaveBeenCalled();
		vi.advanceTimersByTime(1);
		expect(timeout).toHaveBeenCalledExactlyOnceWith(false, cap);
		watch.dispose();
	});

	it("checks again after 30s, resets on output and stops sampling during work", () => {
		vi.useFakeTimers();
		const timeout = vi.fn();
		const observer = activity((ms) => ms === 120_000);
		const watch = new PromptWatchdog(600_000, 3_600_000, timeout, 120_000, observer, 60_000);
		watch.arm();
		watch.noteUpdate(update);
		vi.advanceTimersByTime(125_000);
		watch.noteUpdate(tool("in_progress"));
		expect(observer.start).toHaveBeenCalledTimes(2);
		vi.advanceTimersByTime(200_000);
		expect(timeout).not.toHaveBeenCalled();
		watch.noteUpdate(tool("completed"));
		vi.advanceTimersByTime(150_000);
		expect(timeout).toHaveBeenCalledExactlyOnceWith(false, 150_000);
		watch.dispose();
	});

	it("cancels a pending auto-abort when progress resumes, then re-arms", () => {
		vi.useFakeTimers();
		const timeout = vi.fn();
		const watch = new PromptWatchdog(60_000, 60_000, timeout, 250);
		watch.arm();
		vi.advanceTimersByTime(150);
		watch.noteUpdate(update);
		vi.advanceTimersByTime(200);
		expect(timeout).not.toHaveBeenCalled();
		vi.advanceTimersByTime(50);
		expect(timeout).toHaveBeenCalledExactlyOnceWith(false, 250);
		watch.dispose();
	});

	it("does not auto-abort while work is outstanding", () => {
		vi.useFakeTimers();
		const timeout = vi.fn();
		const watch = new PromptWatchdog(60_000, 2000, timeout, 150);
		watch.arm();
		const release = watch.hold();
		vi.advanceTimersByTime(1999);
		expect(timeout).not.toHaveBeenCalled();
		vi.advanceTimersByTime(1);
		expect(timeout).toHaveBeenCalledExactlyOnceWith(true, 2000);
		release();
		watch.dispose();
	});

	it.each([0, -1, Number.NaN, Number.POSITIVE_INFINITY, 2_147_483_648])("rejects invalid stall abort %s", (ms) => {
		expect(() => new PromptWatchdog(100, 1000, () => undefined, ms)).toThrow(RangeError);
	});

	it("clears a pending stall abort on dispose", () => {
		vi.useFakeTimers();
		const timeout = vi.fn();
		const watch = new PromptWatchdog(300, 1000, timeout, 100);
		watch.arm();
		vi.advanceTimersByTime(50);
		watch.dispose();
		vi.advanceTimersByTime(5000);
		expect(timeout).not.toHaveBeenCalled();
		expect(vi.getTimerCount()).toBe(0);
	});

	it.each([0, -1, Number.NaN, Number.POSITIVE_INFINITY, 2_147_483_648])("rejects invalid timeout %s", (ms) => {
		expect(() => new PromptWatchdog(ms, 1000, () => undefined)).toThrow(RangeError);
		expect(() => new PromptWatchdog(100, ms, () => undefined)).toThrow(RangeError);
		expect(() => new PromptWatchdog(100, 1000, () => undefined, undefined, undefined, ms)).toThrow(RangeError);
	});

	it("fires early at firstEventTimeoutMs when no progress arrives, and ignores metadata-only updates", () => {
		vi.useFakeTimers();
		const timeout = vi.fn();
		const watch = new PromptWatchdog(60_000, 60_000, timeout, 1_000, undefined, 150);
		watch.arm();
		vi.advanceTimersByTime(100);
		watch.noteUpdate({
			sessionId: "s",
			update: { sessionUpdate: "available_commands_update", availableCommands: [] },
		});
		watch.noteUpdate({ sessionId: "s", update: { sessionUpdate: "usage_update", used: 90, size: 100 } });
		watch.noteUpdate({ sessionId: "s", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "" } } });
		expect(watch.hasReceivedProgress).toBe(false);
		vi.advanceTimersByTime(49);
		expect(timeout).not.toHaveBeenCalled();
		vi.advanceTimersByTime(1);
		expect(timeout).toHaveBeenCalledExactlyOnceWith(false, 150);
		expect(watch.hasReceivedProgress).toBe(false);
		watch.dispose();
	});

	it("warns, clears on progress, then expires despite usage updates", () => {
		vi.useFakeTimers();
		const timeout = vi.fn(), status = vi.fn();
		const watch = new PromptWatchdog(600_000, 3_600_000, timeout, 120_000, undefined, 60_000, status);
		watch.arm();
		vi.advanceTimersByTime(30_000);
		expect(status).toHaveBeenLastCalledWith("initial");
		watch.noteUpdate(update);
		expect(status).toHaveBeenLastCalledWith(undefined);
		vi.advanceTimersByTime(60_000);
		expect(status).toHaveBeenLastCalledWith("stream");
		watch.noteUpdate({ sessionId: "s", update: { sessionUpdate: "usage_update", used: 42, size: 100 } });
		vi.advanceTimersByTime(59_999);
		expect(timeout).not.toHaveBeenCalled();
		vi.advanceTimersByTime(1);
		expect(timeout).toHaveBeenCalledExactlyOnceWith(false, 120_000);
		watch.dispose();
		expect(status).toHaveBeenLastCalledWith(undefined);
		expect(vi.getTimerCount()).toBe(0);
	});

	it("preserves the work budget and clears the notice on completion", () => {
		vi.useFakeTimers();
		const timeout = vi.fn(), status = vi.fn();
		const watch = new PromptWatchdog(600_000, 3_600_000, timeout, 120_000, undefined, 30_000, status);
		watch.arm();
		watch.noteUpdate(tool("in_progress"));
		vi.advanceTimersByTime(180_000);
		expect(status).toHaveBeenLastCalledWith("work");
		expect(timeout).not.toHaveBeenCalled();
		watch.noteUpdate(tool("completed"));
		expect(status).toHaveBeenLastCalledWith(undefined);
		watch.dispose();
		expect(vi.getTimerCount()).toBe(0);
	});

	it("disarms firstEventTimeoutMs once real progress arrives and falls back to stallAbortMs", () => {
		vi.useFakeTimers();
		const timeout = vi.fn();
		const watch = new PromptWatchdog(60_000, 60_000, timeout, 1_000, undefined, 150);
		watch.arm();
		vi.advanceTimersByTime(100);
		watch.noteUpdate({
			sessionId: "s",
			update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "thinking" } },
		});
		expect(watch.hasReceivedProgress).toBe(true);
		vi.advanceTimersByTime(999);
		expect(timeout).not.toHaveBeenCalled();
		vi.advanceTimersByTime(1);
		expect(timeout).toHaveBeenCalledExactlyOnceWith(false, 1_000);
		watch.dispose();
	});
});
