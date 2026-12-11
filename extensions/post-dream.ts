import {
	buildSessionProjection,
	DEFAULT_COMPACTION_SETTINGS,
	estimateTokens,
	sessionEntryToContextMessages,
	type ExtensionAPI,
	type ExtensionContext,
	type ProjectedSessionEntry,
	type SessionEntry,
} from "@earendil-works/pi-coding-agent";

import { PROVIDER_ID } from "../src/models.js";

/** Default context-token threshold above which post-dream auto-compaction runs before closing the ACP process. */
export const DEFAULT_POST_DREAM_COMPACT_THRESHOLD_TOKENS = 20_000;
export const MEMORY_DREAM_CUSTOM_TYPE = "memory-dream";

export interface PostDreamRuntime {
	releaseIdleBinding(
		piSessionId: string,
		reason?: string,
		options?: { removeSaved?: boolean },
	): Promise<boolean>;
}

export interface RegisterPostDreamOptions {
	/** Override the context-token threshold (0 disables post-dream compaction). */
	compactThresholdTokens?: number;
	/** Provider ID that owns post-dream compaction. Defaults to `antigravity-acp`. */
	providerId?: string;
}

export function resolvePostDreamCompactThreshold(
	env: NodeJS.ProcessEnv = process.env,
): number {
	const raw = env.PI_ANTIGRAVITY_DREAM_COMPACT_TOKENS?.trim();
	if (raw === undefined || raw === "") return DEFAULT_POST_DREAM_COMPACT_THRESHOLD_TOKENS;
	const parsed = Number(raw);
	return Number.isSafeInteger(parsed) && parsed >= 0
		? parsed
		: DEFAULT_POST_DREAM_COMPACT_THRESHOLD_TOKENS;
}

/**
 * Coordinates the 3-step idle lifecycle after Pi's `memory-dream` turn:
 * 1. Dream completes (`agent_end` with a `memory-dream` custom message -> `agent_settled`).
 * 2. If the active model belongs to this provider and context >= threshold (default 20K tokens)
 *    with compactable history, trigger `ctx.compact()` first.
 * 3. Release the idle ACP process (dropping the stale saved session record when compaction succeeded,
 *    or preserving it for future resume when compaction was skipped or failed).
 */
export function registerPostDreamLifecycle(
	pi: ExtensionAPI,
	runtime: PostDreamRuntime,
	options: RegisterPostDreamOptions = {},
): void {
	const thresholdTokens = options.compactThresholdTokens ?? resolvePostDreamCompactThreshold();
	const providerId = options.providerId ?? PROVIDER_ID;
	const pendingDreamSessions = new Set<string>();
	const compactingSessions = new Set<string>();

	pi.on("session_start", () => {
		pendingDreamSessions.clear();
		compactingSessions.clear();
	});

	pi.on("session_shutdown", () => {
		pendingDreamSessions.clear();
		compactingSessions.clear();
	});

	pi.on("agent_end", (event, ctx) => {
		const isDreamTurn = event.messages.some(
			(message) =>
				message.role === "custom" &&
				(message as { customType?: unknown }).customType === MEMORY_DREAM_CUSTOM_TYPE,
		);
		if (!isDreamTurn) return;
		const sessionId = ctx.sessionManager.getSessionId();
		if (sessionId) pendingDreamSessions.add(sessionId);
	});

	pi.on("agent_settled", async (event, ctx) => {
		const sessionId = ctx.sessionManager.getSessionId();
		if (!sessionId || !pendingDreamSessions.delete(sessionId)) return;
		if (event.aborted || !ctx.isIdle() || ctx.hasPendingMessages()) return;
		if (compactingSessions.has(sessionId)) return;

		if (shouldCompactAfterDream(pi, ctx, thresholdTokens, providerId)) {
			compactingSessions.add(sessionId);
			let finished = false;
			const finalize = (reason: string, removeSaved: boolean): void => {
				if (finished) return;
				finished = true;
				compactingSessions.delete(sessionId);
				if (!ctx.isIdle() || ctx.hasPendingMessages()) return;
				void runtime
					.releaseIdleBinding(sessionId, reason, { removeSaved })
					.catch(() => undefined);
			};
			try {
				ctx.compact({
					onComplete: () => finalize("post-dream compaction completed", true),
					onError: () => finalize("post-dream compaction failed", false),
				});
			} catch {
				finalize("post-dream compaction failed", false);
			}
			return;
		}

		await runtime
			.releaseIdleBinding(sessionId, "idle dream completed", { removeSaved: false })
			.catch(() => undefined);
	});
}

function shouldCompactAfterDream(
	pi: ExtensionAPI,
	ctx: ExtensionContext,
	thresholdTokens: number,
	providerId: string,
): boolean {
	if (thresholdTokens <= 0) return false;
	if (!ctx.model || ctx.model.provider !== providerId) return false;
	if (pi.getSettings().compaction?.enabled === false) return false;

	const pathEntries = ctx.sessionManager.getBranch();
	const usageTokens = ctx.getContextUsage()?.tokens;
	const contextTokens =
		typeof usageTokens === "number" && Number.isFinite(usageTokens)
			? usageTokens
			: estimateBranchTokens(pathEntries);
	if (contextTokens < thresholdTokens) return false;

	const keepRecentTokens = resolveKeepRecentTokens(pi, ctx.model);
	return canCompactBranch(pathEntries, keepRecentTokens);
}

function estimateBranchTokens(pathEntries: SessionEntry[]): number {
	const projection = buildSessionProjection(pathEntries);
	let total = 0;
	for (const message of projection.messages) {
		total += estimateTokens(message);
	}
	return total;
}

function resolveKeepRecentTokens(
	pi: ExtensionAPI,
	model: { provider: string; id: string },
): number {
	const compaction = pi.getSettings().compaction;
	const override = compaction?.modelOverrides?.[`${model.provider}/${model.id}`]?.keepRecentTokens;
	if (typeof override === "number" && Number.isSafeInteger(override) && override >= 0) {
		return override;
	}
	const ordinary = compaction?.keepRecentTokens;
	if (typeof ordinary === "number" && Number.isSafeInteger(ordinary) && ordinary >= 0) {
		return ordinary;
	}
	return DEFAULT_COMPACTION_SETTINGS.keepRecentTokens;
}

function isCutPointMessage(role: string): boolean {
	return (
		role === "user" ||
		role === "assistant" ||
		role === "bashExecution" ||
		role === "custom" ||
		role === "branchSummary" ||
		role === "compactionSummary"
	);
}

function isTurnStartMessage(role: string): boolean {
	return (
		role === "user" ||
		role === "bashExecution" ||
		role === "custom" ||
		role === "branchSummary" ||
		role === "compactionSummary"
	);
}

function isProjectedTurnStart(entry: ProjectedSessionEntry): boolean {
	if (entry.sourceEntry.type === "compaction") return false;
	return entry.messages.some((message) => isTurnStartMessage(message.role));
}

function findProjectedTurnStartIndex(
	entries: ProjectedSessionEntry[],
	entryIndex: number,
	startIndex: number,
): number {
	for (let i = entryIndex; i >= startIndex; i--) {
		if (isProjectedTurnStart(entries[i]!)) return i;
	}
	return -1;
}

/**
 * Mirrors Pi's `prepareCompaction()` eligibility check so post-dream compaction never
 * invokes `ctx.compact()` when retained history fits inside `keepRecentTokens`
 * (which would emit a manual `compaction_end` error in Pi's TUI).
 */
export function canCompactBranch(pathEntries: SessionEntry[], keepRecentTokens: number): boolean {
	if (pathEntries.length === 0 || pathEntries[pathEntries.length - 1]?.type === "compaction") {
		return false;
	}
	const projection = buildSessionProjection(pathEntries);
	const projectedEntries = projection.entries;
	const prevCompactionIndex = projectedEntries.findIndex(
		(entry) => entry.sourceEntry.type === "compaction" && entry.messages.length > 0,
	);
	const boundaryStart = prevCompactionIndex >= 0 ? prevCompactionIndex + 1 : 0;
	const boundaryEnd = projectedEntries.length;

	const cutPoints: number[] = [];
	for (let i = boundaryStart; i < boundaryEnd; i++) {
		const entry = projectedEntries[i]!;
		if (entry.sourceEntry.type !== "compaction" && entry.messages.some((m) => isCutPointMessage(m.role))) {
			cutPoints.push(i);
		}
	}

	let cutIndex = boundaryStart;
	let turnStartIndex = -1;
	let isSplitTurn = false;

	if (cutPoints.length > 0) {
		let accumulatedTokens = 0;
		let exceededBudget = false;
		cutIndex = cutPoints[0]!;
		for (let i = boundaryEnd - 1; i >= boundaryStart; i--) {
			const messageTokens = projectedEntries[i]!.messages.reduce((sum, message) => sum + estimateTokens(message), 0);
			if (messageTokens === 0) continue;
			accumulatedTokens += messageTokens;
			if (accumulatedTokens >= keepRecentTokens) {
				exceededBudget = true;
				cutIndex = cutPoints.find((candidate) => candidate >= i) ?? cutPoints[cutPoints.length - 1]!;
				break;
			}
		}

		const suffix = projectedEntries.slice(cutIndex + 1, boundaryEnd);
		const isIntrinsicallyVisible = (entry: ProjectedSessionEntry): boolean =>
			entry.sourceEntry.type !== "context_edit" && sessionEntryToContextMessages(entry.sourceEntry).length > 0;
		const isOmitted = (entry: ProjectedSessionEntry): boolean =>
			isIntrinsicallyVisible(entry) && entry.messages.length === 0;
		const omittedSuffixIds = new Set(suffix.filter(isOmitted).map((entry) => entry.sourceEntry.id));
		const hasExternalReplacement = suffix.some(
			(entry) =>
				entry.sourceEntry.type === "context_edit" &&
				entry.sourceEntry.replacement !== null &&
				!omittedSuffixIds.has(entry.sourceEntry.targetId),
		);
		const isRecoveryOmissionSuffix =
			exceededBudget &&
			!hasExternalReplacement &&
			suffix.some(
				(entry) =>
					entry.sourceEntry.type === "message" &&
					entry.sourceEntry.message.role === "assistant" &&
					isOmitted(entry),
			) &&
			suffix.every(
				(entry) => entry.sourceEntry.type !== "compaction" && (!isIntrinsicallyVisible(entry) || isOmitted(entry)),
			);
		if (isRecoveryOmissionSuffix) cutIndex++;

		while (cutIndex > boundaryStart) {
			const previous = projectedEntries[cutIndex - 1]!;
			if (previous.sourceEntry.type === "compaction" || previous.messages.length > 0) break;
			cutIndex--;
		}
		const startsTurn = isProjectedTurnStart(projectedEntries[cutIndex]!);
		turnStartIndex = startsTurn ? -1 : findProjectedTurnStartIndex(projectedEntries, cutIndex, boundaryStart);
		isSplitTurn = !startsTurn && turnStartIndex !== -1;
	}

	const firstKeptEntry = projectedEntries[cutIndex]?.sourceEntry;
	if (!firstKeptEntry?.id) return false;
	const historyEnd = isSplitTurn ? turnStartIndex : cutIndex;

	const hasSummarizeable = (entry: ProjectedSessionEntry): boolean =>
		entry.sourceEntry.type !== "compaction" && entry.messages.some((m) => m.role !== "system");

	const hasMessagesToSummarize = projectedEntries.slice(boundaryStart, historyEnd).some(hasSummarizeable);
	const hasTurnPrefixMessages =
		isSplitTurn && projectedEntries.slice(turnStartIndex, cutIndex).some(hasSummarizeable);

	return hasMessagesToSummarize || hasTurnPrefixMessages;
}
