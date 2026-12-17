import { afterEach, describe, expect, it, vi } from "vitest";
import { parseDownlink, PromptNetworkActivity } from "../src/acp/network-activity.js";
import { PromptWatchdog } from "../src/acp/prompt-watchdog.js";

afterEach(() => vi.useRealTimers());

describe("passive network observation", () => {
	it("uses individual sockets to the resolved HTTPS peer, not process totals or loopback", () => {
		const csv = [
			",bytes_in,", "agy.321,898989,", "tcp4 127.0.0.1:99<->*:*, ,",
			"tcp4 127.0.0.1:44<->127.0.0.1:443,445,",
			"tcp4 192.0.2.1:40<->198.18.1.2:443,123,",
			"tcp4 192.0.2.1:41<->198.18.1.2:80,777,",
			"tcp4 192.0.2.1:42<->198.18.1.2:443,,,",
			"tcp6 [::1]:43<->[2001:db8::1]:443,654,",
		].join("\n");
		expect([...parseDownlink(csv, new Set(["198.18.1.2:443", "[2001:db8::1]:443"]))]).toEqual([
			["tcp4 192.0.2.1:40<->198.18.1.2:443", 123],
			["tcp6 [::1]:43<->[2001:db8::1]:443", 654],
		]);
	});

	it.each([
		["one burst", [10, 10, 10, 200, 200]],
		["adjacent samples", [10, 10, 20, 30, 30]],
		["counter reset", [10, 50, 0, 1, 1]],
		["replaced socket", [10, 50, undefined, 51, 52]],
	] as const)("does not extend for %s", async (_name, counts) => {
		vi.useFakeTimers();
		let n = 0;
		const observer = new PromptNetworkActivity(async () => {
			const count = counts[n++];
			return count === undefined ? new Map<string, number>() : new Map([["a", count]]);
		}, vi.fn());
		observer.start(30_000);
		await vi.advanceTimersByTimeAsync(30_000);
		expect(n).toBe(5);
		expect(observer.active(30_000)).toBe(false);
		observer.stop();
	});

	it("never combines increases on different connections", async () => {
		vi.useFakeTimers();
		let n = 0;
		const observer = new PromptNetworkActivity(async () => {
			n++;
			return new Map([["a", n >= 2 ? 5 : 0], ["b", n >= 4 ? 5 : 0]]);
		}, vi.fn());
		observer.start(30_000);
		await vi.advanceTimersByTimeAsync(30_000);
		expect(observer.active(30_000)).toBe(false);
		observer.stop();
	});

	it("extends once for sustained downlink, then expires stale evidence and tears down", async () => {
		vi.useFakeTimers();
		const timeout = vi.fn(), log = vi.fn();
		let bytes = 0;
		const observer = new PromptNetworkActivity(async () => new Map([["private", Math.min(++bytes, 5)]]), log);
		const watch = new PromptWatchdog(600_000, 3_600_000, timeout, 120_000, observer, 30_000);
		watch.arm();
		await vi.advanceTimersByTimeAsync(30_000);
		expect(timeout).not.toHaveBeenCalled();
		expect(log).toHaveBeenCalledWith("silentMs=30000 samples=5 bytesIn=4 sustained=true");
		await vi.advanceTimersByTimeAsync(30_000);
		expect(timeout).toHaveBeenCalledExactlyOnceWith(false, 60_000);
		watch.dispose();
		expect(vi.getTimerCount()).toBe(0);
	});

	it("falls back to the original deadline on sampling failure without logging raw errors", async () => {
		vi.useFakeTimers();
		const log = vi.fn(), timeout = vi.fn();
		const observer = new PromptNetworkActivity(async () => { throw new Error("sensitive"); }, log);
		const watch = new PromptWatchdog(600_000, 3_600_000, timeout, 120_000, observer, 30_000);
		watch.arm();
		await vi.advanceTimersByTimeAsync(30_000);
		expect(timeout).toHaveBeenCalledExactlyOnceWith(false, 30_000);
		expect(log).toHaveBeenCalledWith("sampling unavailable");
		expect(JSON.stringify(log.mock.calls)).not.toContain("sensitive");
		watch.dispose();
	});

	it("discards a late snapshot after progress and does not reschedule on dispose", async () => {
		vi.useFakeTimers();
		let resolve!: (snapshot: Map<string, number>) => void;
		const late = new Promise<Map<string, number>>((done) => { resolve = done; });
		const sample = vi.fn((_signal: AbortSignal) => late);
		const observer = new PromptNetworkActivity(sample, vi.fn());
		observer.start(30_000);
		await vi.advanceTimersByTimeAsync(8_000);
		observer.stop();
		expect(sample.mock.calls[0]?.[0].aborted).toBe(true);
		resolve(new Map([["private", 500]]));
		await vi.advanceTimersByTimeAsync(30_000);
		expect(sample).toHaveBeenCalledTimes(1);
		expect(vi.getTimerCount()).toBe(0);
	});
});
