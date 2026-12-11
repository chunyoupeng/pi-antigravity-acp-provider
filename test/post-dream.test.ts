import type { CompactOptions, ExtensionAPI, ExtensionContext, SessionEntry } from "@earendil-works/pi-coding-agent";
import { describe, expect, it, vi } from "vitest";

import {
	canCompactBranch,
	DEFAULT_POST_DREAM_COMPACT_THRESHOLD_TOKENS,
	MEMORY_DREAM_CUSTOM_TYPE,
	registerPostDreamLifecycle,
	resolvePostDreamCompactThreshold,
	type PostDreamRuntime,
} from "../extensions/post-dream.js";

type EventHandler = (event: unknown, ctx: ExtensionContext) => unknown;

function makeMessageEntry(
	id: string,
	parentId: string | null,
	role: "user" | "assistant",
	text: string,
): SessionEntry {
	const timestamp = new Date(1_700_000_000_000).toISOString();
	if (role === "user") {
		return {
			type: "message",
			id,
			parentId,
			timestamp,
			message: {
				role: "user",
				content: [{ type: "text", text }],
				timestamp: 1_700_000_000_000,
			},
		} as SessionEntry;
	}
	return {
		type: "message",
		id,
		parentId,
		timestamp,
		message: {
			role: "assistant",
			api: "antigravity-acp",
			provider: "antigravity-acp",
			model: "gemini-4-neon",
			content: [{ type: "text", text }],
			usage: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "stop",
			timestamp: 1_700_000_000_000,
		},
	} as SessionEntry;
}

function makeLargeCompactableBranch(): SessionEntry[] {
	// Each message is ~8,000 chars (~2,000 tokens), 15 messages = ~30,000 tokens (> 20,000 keepRecentTokens).
	const entries: SessionEntry[] = [];
	let parentId: string | null = null;
	for (let i = 0; i < 15; i += 1) {
		const id = `e-${i}`;
		const role = i % 2 === 0 ? "user" : "assistant";
		entries.push(makeMessageEntry(id, parentId, role, `turn-${i} ` + "x".repeat(8_000)));
		parentId = id;
	}
	return entries;
}

function makeSmallBranch(): SessionEntry[] {
	return [
		makeMessageEntry("e-0", null, "user", "hello"),
		makeMessageEntry("e-1", "e-0", "assistant", "hi there"),
	];
}

function createHarness(options: {
	sessionId?: string;
	provider?: string;
	modelId?: string;
	contextTokens?: number | null;
	branch?: SessionEntry[];
	idle?: boolean;
	hasPendingMessages?: boolean;
	compactionSettings?: { enabled?: boolean; keepRecentTokens?: number };
	compactThresholdTokens?: number;
} = {}) {
	const handlers = new Map<string, EventHandler[]>();
	const compactCalls: CompactOptions[] = [];
	const releaseCalls: Array<{ sessionId: string; reason?: string; removeSaved?: boolean }> = [];
	let idle = options.idle ?? true;
	let hasPending = options.hasPendingMessages ?? false;

	const pi = {
		on(event: string, handler: EventHandler) {
			const list = handlers.get(event) ?? [];
			list.push(handler);
			handlers.set(event, list);
			return () => undefined;
		},
		getSettings() {
			return { compaction: options.compactionSettings };
		},
	} as unknown as ExtensionAPI;

	const runtime: PostDreamRuntime = {
		releaseIdleBinding: vi.fn(async (sessionId, reason, opts) => {
			releaseCalls.push({ sessionId, reason, removeSaved: opts?.removeSaved });
			return true;
		}),
	};

	registerPostDreamLifecycle(
		pi,
		runtime,
		options.compactThresholdTokens === undefined
			? undefined
			: { compactThresholdTokens: options.compactThresholdTokens },
	);

	const branch = options.branch ?? makeLargeCompactableBranch();
	const ctx = {
		model: options.provider === "" ? undefined : { provider: options.provider ?? "antigravity-acp", id: options.modelId ?? "gemini-4-neon" },
		isIdle: () => idle,
		hasPendingMessages: () => hasPending,
		getContextUsage: () =>
			options.contextTokens === undefined
				? { tokens: 32_000, contextWindow: 480_000, percent: 6.7 }
				: { tokens: options.contextTokens, contextWindow: 480_000, percent: null },
		sessionManager: {
			getSessionId: () => options.sessionId ?? "session-1",
			getBranch: () => branch,
		},
		compact: vi.fn((opts?: CompactOptions) => {
			compactCalls.push(opts ?? {});
		}),
	} as unknown as ExtensionContext;

	const emit = async (eventName: string, payload: unknown) => {
		for (const handler of handlers.get(eventName) ?? []) {
			await handler(payload, ctx);
		}
	};

	const dreamMessages = [
		{ role: "custom", customType: MEMORY_DREAM_CUSTOM_TYPE, content: "dream", display: true, timestamp: 1 },
	];

	return {
		emit,
		ctx,
		compactCalls,
		releaseCalls,
		dreamMessages,
		setIdle: (value: boolean) => { idle = value; },
		setHasPending: (value: boolean) => { hasPending = value; },
	};
}

describe("post-dream lifecycle", () => {
	it("resolves compact threshold from env and defaults to 20,000 tokens", () => {
		expect(resolvePostDreamCompactThreshold({})).toBe(DEFAULT_POST_DREAM_COMPACT_THRESHOLD_TOKENS);
		expect(DEFAULT_POST_DREAM_COMPACT_THRESHOLD_TOKENS).toBe(20_000);
		expect(resolvePostDreamCompactThreshold({ PI_ANTIGRAVITY_DREAM_COMPACT_TOKENS: "0" })).toBe(0);
		expect(resolvePostDreamCompactThreshold({ PI_ANTIGRAVITY_DREAM_COMPACT_TOKENS: "50000" })).toBe(50_000);
		expect(resolvePostDreamCompactThreshold({ PI_ANTIGRAVITY_DREAM_COMPACT_TOKENS: "invalid" })).toBe(20_000);
		expect(resolvePostDreamCompactThreshold({ PI_ANTIGRAVITY_DREAM_COMPACT_TOKENS: "-1" })).toBe(20_000);
	});

	it("runs dream -> compact -> kill process (removing saved session) when context >= threshold", async () => {
		const h = createHarness({ contextTokens: 25_000 });

		await h.emit("agent_end", { messages: h.dreamMessages });
		expect(h.compactCalls).toHaveLength(0);
		expect(h.releaseCalls).toHaveLength(0);

		await h.emit("agent_settled", { aborted: false });
		expect(h.compactCalls).toHaveLength(1);
		expect(h.releaseCalls).toHaveLength(0);

		h.compactCalls[0]?.onComplete?.({
			summary: "compacted",
			firstKeptEntryId: "e-10",
			tokensBefore: 25_000,
		});
		await Promise.resolve();

		expect(h.releaseCalls).toEqual([
			{ sessionId: "session-1", reason: "post-dream compaction completed", removeSaved: true },
		]);
	});

	it("still kills the idle process (preserving saved session) if compaction fails", async () => {
		const h = createHarness({ contextTokens: 25_000 });

		await h.emit("agent_end", { messages: h.dreamMessages });
		await h.emit("agent_settled", { aborted: false });
		expect(h.compactCalls).toHaveLength(1);

		h.compactCalls[0]?.onError?.(new Error("summary failed"));
		await Promise.resolve();

		expect(h.releaseCalls).toEqual([
			{ sessionId: "session-1", reason: "post-dream compaction failed", removeSaved: false },
		]);
	});

	it("skips compaction and directly kills the idle process when below threshold", async () => {
		const h = createHarness({ contextTokens: 19_999 });

		await h.emit("agent_end", { messages: h.dreamMessages });
		await h.emit("agent_settled", { aborted: false });

		expect(h.compactCalls).toHaveLength(0);
		expect(h.releaseCalls).toEqual([
			{ sessionId: "session-1", reason: "idle dream completed", removeSaved: false },
		]);
	});

	it("skips compaction when branch fits inside keepRecentTokens to avoid Nothing-to-compact errors", async () => {
		const branch = makeSmallBranch();
		expect(canCompactBranch(branch, 20_000)).toBe(false);
		const h = createHarness({ contextTokens: 25_000, branch });

		await h.emit("agent_end", { messages: h.dreamMessages });
		await h.emit("agent_settled", { aborted: false });

		expect(h.compactCalls).toHaveLength(0);
		expect(h.releaseCalls).toEqual([
			{ sessionId: "session-1", reason: "idle dream completed", removeSaved: false },
		]);
	});

	it("does nothing on regular non-dream turns", async () => {
		const h = createHarness({ contextTokens: 80_000 });

		await h.emit("agent_end", { messages: [{ role: "user", content: "hi", timestamp: 1 }] });
		await h.emit("agent_settled", { aborted: false });

		expect(h.compactCalls).toHaveLength(0);
		expect(h.releaseCalls).toHaveLength(0);
	});

	it("skips both compaction and process release if dream was aborted or user queued a prompt", async () => {
		const aborted = createHarness({ contextTokens: 30_000 });
		await aborted.emit("agent_end", { messages: aborted.dreamMessages });
		await aborted.emit("agent_settled", { aborted: true });
		expect(aborted.compactCalls).toHaveLength(0);
		expect(aborted.releaseCalls).toHaveLength(0);

		const busy = createHarness({ contextTokens: 30_000, hasPendingMessages: true });
		await busy.emit("agent_end", { messages: busy.dreamMessages });
		await busy.emit("agent_settled", { aborted: false });
		expect(busy.compactCalls).toHaveLength(0);
		expect(busy.releaseCalls).toHaveLength(0);
	});

	it("does not compact sessions using another provider, and skips killing if user resumed during compaction", async () => {
		const otherProvider = createHarness({ provider: "autodl-qwen", contextTokens: 40_000 });
		await otherProvider.emit("agent_end", { messages: otherProvider.dreamMessages });
		await otherProvider.emit("agent_settled", { aborted: false });
		expect(otherProvider.compactCalls).toHaveLength(0);
		expect(otherProvider.releaseCalls).toEqual([
			{ sessionId: "session-1", reason: "idle dream completed", removeSaved: false },
		]);

		const resumed = createHarness({ contextTokens: 35_000 });
		await resumed.emit("agent_end", { messages: resumed.dreamMessages });
		await resumed.emit("agent_settled", { aborted: false });
		expect(resumed.compactCalls).toHaveLength(1);
		resumed.setIdle(false);
		resumed.compactCalls[0]?.onComplete?.({
			summary: "compacted",
			firstKeptEntryId: "e-10",
			tokensBefore: 35_000,
		});
		await Promise.resolve();
		expect(resumed.releaseCalls).toHaveLength(0);
	});
});
