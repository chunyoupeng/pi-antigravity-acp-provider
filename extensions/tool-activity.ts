import os from "node:os";
import path from "node:path";
import {
	createBashToolDefinition,
	createReadToolDefinition,
	createEditToolDefinition,
	createWriteToolDefinition,
	SettingsManager,
	type ExtensionAPI,
	type ExtensionContext,
	type KeybindingHints,
	type SessionEntry,
	type Theme,
	type ToolRenderers,
	renderDiff,
} from "@earendil-works/pi-coding-agent";
import { type Component, Image, Text, type TuiMouseEvent, stripTerminalSequences, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { structuredPatch } from "diff";

import type { AcpToolActivity } from "../src/acp/events.js";
import { formatNativeToolMirror, NATIVE_TOOL_MIRROR_TYPE, type NativeReplayBatch } from "../src/stream/native-tool-mirror.js";
import { captureWorkspaceBaseline, collectWorkspaceChanges, type WorkspaceBaseline } from "./workspace-changes.js";

export const TOOL_ACTIVITY_ENTRY = "antigravity-acp-tool-activity";
/** Edits keep their diff after the turn; reads fold into their group's header like shell commands. */
const NON_COLLAPSIBLE_KINDS = new Set<string>(["edit"]);
export interface CompactDiff {
	path: string;
	lines: string[];
}
/** A file the tool created: agy reports it as a diff without old text, but it renders as a write. */
export interface CreatedFile {
	path: string;
	content: string;
}
export interface ToolActivityEntry extends AcpToolActivity {
	/** One display row per invocation; ACP IDs can be reused in later turns. */
	rowId: string;
	/** Receipt time of the first notification. */
	observedAt?: number;
	/** Measured execution duration in milliseconds once completed or failed. */
	durationMs?: number;
	/** Pre-computed compact diff lines so full oldText/newText files are not persisted or re-diffed per frame. */
	diffs?: CompactDiff[];
	/** Set instead of `diffs` when the call created one new file. */
	created?: CreatedFile;
	/** Files in the git work tree a shell command changed, found by comparing the tree before and after it. */
	fileChanges?: CompactDiff[];
	/**
	 * Set when assistant text streamed between the previous row and this one. ACP turns stream as one
	 * Pi message, so `message_end` cannot separate read groups; restore uses this flag instead.
	 */
	groupStart?: boolean;
}

/** Reproduce each compact mirror before trusting its source rows. Legacy mirrors have no row IDs. */
export function nativeReplayBatches(branch: readonly SessionEntry[]): Map<number, NativeReplayBatch> {
	const batches = new Map<number, NativeReplayBatch>();
	const pending = new Map<string, ToolActivityEntry>();
	const emitted = new Set<string>();
	for (const entry of branch) {
		if (entry.type === "custom" && entry.customType === TOOL_ACTIVITY_ENTRY) {
			const row = entry.data as ToolActivityEntry | undefined;
			if (row?.rowId && !emitted.has(row.rowId) && isFinished(row)) pending.set(row.rowId, row);
		}
		if (entry.type !== "custom_message" || entry.customType !== NATIVE_TOOL_MIRROR_TYPE) continue;
		const records = [...pending.values()];
		for (const id of pending.keys()) emitted.add(id);
		pending.clear();
		if (typeof entry.content === "string" && formatNativeToolMirror(records) === entry.content) {
			batches.set(Date.parse(entry.timestamp), { text: entry.content, records });
		}
	}
	return batches;
}

/**
 * A row's expanded state chosen by clicking it. It applies only while the global Ctrl+O state is still
 * `global`, so toggling Ctrl+O afterwards takes over again, as it does for Pi's own tool rows.
 */
interface ClickExpansion {
	expanded: boolean;
	global: boolean;
}

interface ToolRow {
	latest: ToolActivityEntry;
	owner?: string;
	previewCollapsed: boolean;
	clicked?: ClickExpansion;
	hovered?: boolean;
}

interface ReadGroup {
	owner?: string;
	rows: ToolRow[];
	version: number;
	sealed: boolean;
	previewCollapsed: boolean;
	clicked?: ClickExpansion;
	hovered?: boolean;
	/** Monotonic cursor of the row shown in the collapsed rolling slot, so bursts step visibly. */
	shownIndex: number;
	/** Timestamp (ms) when `shownIndex` first rendered in the rolling slot. */
	shownSince?: number;
}

/** Expanded state for one render: a click on the row wins until the global Ctrl+O state changes. */
function effectiveExpanded(clicked: ClickExpansion | undefined, globalExpanded: boolean): boolean {
	return clicked && clicked.global === globalExpanded ? clicked.expanded : globalExpanded;
}

/**
 * Full-screen Pi forwards mouse move/leave/click events to the row under the pointer.
 * Hover brightens collapsed rows without redrawing on intra-row motion; left click toggles expansion.
 */
function handleCollapsibleMouse(
	event: TuiMouseEvent,
	target: { clicked?: ClickExpansion; hovered?: boolean },
	globalExpanded: boolean,
	canHover: boolean,
): { handled: true; render?: boolean } | undefined {
	const type = event.type as string;
	if (type === "move") {
		if (!canHover || effectiveExpanded(target.clicked, globalExpanded)) return undefined;
		if (target.hovered) return { handled: true, render: false };
		target.hovered = true;
		return { handled: true, render: true };
	}
	if (type === "leave") {
		if (!target.hovered) return { handled: true, render: false };
		target.hovered = false;
		return { handled: true, render: true };
	}
	if (event.type !== "click" || event.button !== "left") return undefined;
	const nextExpanded = !effectiveExpanded(target.clicked, globalExpanded);
	target.clicked = { expanded: nextExpanded, global: globalExpanded };
	if (nextExpanded) target.hovered = false;
	return { handled: true };
}

export interface RegisterToolActivityOptions {
	collapseToolOutput?: () => boolean;
	/** Left/right padding of chat rows (Pi's `outputPad` setting); rows are indented by it to align with messages. */
	outputPad?: () => number;
}

function isCollapsibleKind(kind: AcpToolActivity["toolCall"]["kind"]): boolean {
	return !kind || !NON_COLLAPSIBLE_KINDS.has(kind);
}

/** Native reads and shell commands in a row share one summary row ("Read 2 files, ran 3 shell commands"). */
const GROUPABLE_KINDS = new Set<string>(["read", "execute"]);

function isGroupableKind(kind: AcpToolActivity["toolCall"]["kind"]): boolean {
	return kind !== undefined && kind !== null && GROUPABLE_KINDS.has(kind);
}

interface CollapseSettingsReader {
	getCollapseToolOutput?: () => boolean;
	getOutputPad?: () => number;
}

function readCollapseToolOutput(cwd: string): boolean {
	try {
		const settings = SettingsManager.create(cwd) as CollapseSettingsReader;
		return settings.getCollapseToolOutput?.() ?? true;
	} catch {
		return true;
	}
}

function readOutputPad(cwd: string): number {
	try {
		const settings = SettingsManager.create(cwd) as CollapseSettingsReader;
		return settings.getOutputPad?.() ?? 1;
	} catch {
		return 1;
	}
}

/**
 * Custom entries render flush left, while Pi indents messages and its own tool rows by `outputPad`.
 * Indent rows the same way so bullets and text line up; skip it when the terminal is too narrow.
 */
function padRows(render: (innerWidth: number) => string[], width: number, pad: number): string[] {
	const usable = pad > 0 && width > pad * 2 + 2 ? pad : 0;
	const lines = render(width - usable * 2);
	if (usable === 0) return lines;
	const left = " ".repeat(usable);
	return lines.map((line) => `${left}${line}`);
}

/** Display-only session entries: never queued as model input or executable Pi calls. */
export function registerToolActivity(
	pi: ExtensionAPI,
	options?: RegisterToolActivityOptions,
): (activity: AcpToolActivity) => void {
	const rows = new Map<string, ToolRow>();
	const readGroups = new Map<string, ReadGroup>();
	const activeCalls = new Map<string, string>();
	const turnRows = new Set<ToolRow>();
	const pendingMirrorRows = new Map<string, ToolRow>();
	const mirroredRowIds = new Set<string>();
	let activeReadGroup: ReadGroup | undefined;
	const flushNativeToolMirror = () => {
		if (pendingMirrorRows.size === 0 || typeof pi.sendMessage !== "function") return;
		const batch = [...pendingMirrorRows.values()];
		for (const rowId of pendingMirrorRows.keys()) {
			mirroredRowIds.add(rowId);
		}
		pendingMirrorRows.clear();
		const content = formatNativeToolMirror(batch.map((row) => row.latest));
		if (!content) return;
		pi.sendMessage(
			{
				customType: NATIVE_TOOL_MIRROR_TYPE,
				content,
				display: false,
				details: { count: batch.length },
			},
			{ triggerTurn: false },
		);
	};
	let activeSessionId: string | undefined;
	/** Visible assistant text streamed since the last new row; the next row starts a new read group. */
	let textSinceLastRow = false;
	let cwd = process.cwd();
	const shouldCollapse = () => (options?.collapseToolOutput ? options.collapseToolOutput() : readCollapseToolOutput(cwd));
	/** `collapseToolOutput`, refreshed at session and agent boundaries so renders never read settings from disk. */
	let collapseFinished = shouldCollapse();
	const currentOutputPad = () => (options?.outputPad ? options.outputPad() : readOutputPad(cwd));
	/** `outputPad`, refreshed with `collapseFinished`. */
	let outputPad = currentOutputPad();
	const refreshCollapse = () => {
		collapseFinished = shouldCollapse();
		outputPad = currentOutputPad();
	};
	const foldReadGroup = (group: ReadGroup, now = Date.now()) => {
		group.previewCollapsed = true;
		group.shownIndex = Math.max(0, group.rows.length - 1);
		group.shownSince = now;
		for (const row of group.rows) {
			if (isFinished(row.latest) && isCollapsibleKind(row.latest.toolCall.kind)) {
				row.previewCollapsed = true;
			}
		}
		group.version += 1;
	};
	const sealReadGroup = () => {
		if (!activeReadGroup) return;
		const group = activeReadGroup;
		group.sealed = true;
		if (collapseFinished) {
			foldReadGroup(group);
		} else {
			group.version += 1;
		}
		activeReadGroup = undefined;
	};
	/**
	 * Work tree state before the next native command. agy runs commands itself, so there is no hook before one
	 * starts: the snapshot is taken at turn start and again whenever a call finishes.
	 */
	let baseline: Promise<WorkspaceBaseline | undefined> | undefined;
	const refreshBaseline = () => {
		baseline = captureWorkspaceBaseline(cwd);
	};
	const attachFileChanges = async (rowId: string, before: Promise<WorkspaceBaseline | undefined>) => {
		const base = await before;
		if (!base) return;
		const changes = await collectWorkspaceChanges(base);
		const row = rows.get(rowId);
		if (changes.length === 0 || !row) return;
		const fileChanges = changes.map((change) => ({
			path: change.path,
			lines: computeDiffLines(change.path, change.oldText, change.newText),
		}));
		const data: ToolActivityEntry = { ...row.latest, fileChanges };
		row.latest = data;
		const group = readGroups.get(rowId);
		if (group) group.version += 1;
		pi.appendEntry(TOOL_ACTIVITY_ENTRY, data);
	};
	const attachToReadGroup = (rowId: string, row: ToolRow, owner?: string) => {
		let group = activeReadGroup;
		if (!group || group.sealed) {
			group = {
				...(owner !== undefined ? { owner } : {}),
				rows: [],
				version: 0,
				sealed: false,
				previewCollapsed: false,
				shownIndex: 0,
			};
			activeReadGroup = group;
		}
		group.rows.push(row);
		group.version += 1;
		readGroups.set(rowId, group);
	};
	// Only the presentation functions are used; execute() is never called.
	const bashDefinition = createBashToolDefinition(cwd);
	const readDefinition = createReadToolDefinition(cwd);
	const editDefinition = createEditToolDefinition(cwd);
	const writeDefinition = createWriteToolDefinition(cwd);
	const bash: ToolRenderers = {
		renderCall(args, theme, context) {
			const params = { command: String(record(args).command ?? "") };
			return bashDefinition.renderCall!(params, theme, { ...context, args: params, state: { startedAt: undefined, endedAt: undefined, interval: undefined } });
		},
		renderResult(result, options, theme, context) {
			return bashDefinition.renderResult!(result, options, theme, { ...context, args: { command: "" }, state: { startedAt: undefined, endedAt: undefined, interval: undefined } });
		},
	};
	const read: ToolRenderers = {
		renderCall(args, theme, context) {
			const input = record(args);
			const params = {
				path: String(input.path ?? ""),
				...(typeof input.offset === "number" ? { offset: input.offset } : {}),
				...(typeof input.limit === "number" ? { limit: input.limit } : {}),
			};
			return readDefinition.renderCall!(params, theme, { ...context, args: params });
		},
		renderResult(result, options, theme, context) {
			const params = { path: String(record(context.args).path ?? "") };
			return readDefinition.renderResult!(result, options, theme, { ...context, args: params });
		},
	};
	const edit: ToolRenderers = {
		renderCall(args, theme, context) {
			const params = { path: String(record(args).path ?? ""), edits: [] };
			return editDefinition.renderCall!(params, theme, { ...context, args: params, state: {} });
		},
	};
	const write: ToolRenderers = {
		renderCall(args, theme, context) {
			const input = record(args);
			const params = { path: String(input.path ?? ""), content: String(input.content ?? "") };
			return writeDefinition.renderCall!(params, theme, { ...context, args: params });
		},
		renderResult(result, options, theme, context) {
			const input = record(context.args);
			const params = { path: String(input.path ?? ""), content: String(input.content ?? "") };
			return writeDefinition.renderResult!(result, options, theme, { ...context, args: params });
		},
	};

	const restore = (_event: unknown, ctx: ExtensionContext) => {
		rows.clear();
		readGroups.clear();
		activeCalls.clear();
		turnRows.clear();
		pendingMirrorRows.clear();
		mirroredRowIds.clear();
		activeReadGroup = undefined;
		textSinceLastRow = false;
		activeSessionId = ctx.sessionManager.getSessionId?.();
		cwd = ctx.cwd;
		refreshCollapse();
		const collapse = collapseFinished;
		for (const entry of ctx.sessionManager.getBranch()) {
			if (entry.type === "message") {
				const msg = (entry as { message?: { role?: string; content?: unknown } }).message;
				if (msg?.role === "user" || msg?.role === "toolResult") {
					sealReadGroup();
				} else if (msg?.role === "assistant") {
					const content = Array.isArray(msg.content) ? msg.content : [];
					const hasVisible = content.some(
						(block: { type?: string; text?: string }) =>
							block.type === "toolCall" || (block.type === "text" && typeof block.text === "string" && block.text.trim().length > 0),
					);
					if (hasVisible) sealReadGroup();
				}
				continue;
			}
			if (entry.type !== "custom" || entry.customType !== TOOL_ACTIVITY_ENTRY) continue;
			const data = entry.data as ToolActivityEntry | undefined;
			if (!data?.rowId) continue;
			const row = rows.get(data.rowId);
			const finished = data.toolCall.status === "completed" || data.toolCall.status === "failed";
			const observedAt = row?.latest.observedAt ?? data.observedAt ?? Date.parse(entry.timestamp);
			const durationMs =
				data.durationMs ??
				row?.latest.durationMs ??
				(finished && data.toolCall.kind === "execute" ? parseExecuteDurationMs(rawToolText(data)) : undefined);
			const restored: ToolActivityEntry = {
				...data,
				observedAt,
				...(durationMs !== undefined ? { durationMs } : {}),
			};
			const previewCollapsed = collapse && finished && isCollapsibleKind(restored.toolCall.kind);
			if (row) {
				row.latest = restored;
				row.previewCollapsed = previewCollapsed;
				const group = readGroups.get(data.rowId);
				if (group) group.version += 1;
			} else {
				const nextRow: ToolRow = { latest: restored, owner: entry.id, previewCollapsed };
				rows.set(data.rowId, nextRow);
				if (restored.groupStart) sealReadGroup();
				if (isGroupableKind(restored.toolCall.kind)) {
					attachToReadGroup(data.rowId, nextRow, entry.id);
				} else {
					sealReadGroup();
				}
			}
			activeCalls.set(callKey(data), data.rowId);
		}
		sealReadGroup();
		const restoredAt = Date.now();
		for (const group of new Set(readGroups.values())) {
			group.shownIndex = Math.max(0, group.rows.length - 1);
			group.shownSince = restoredAt;
		}
	};
	pi.on("session_start", restore);
	pi.on("session_tree", restore);
	pi.on("message_start", (event) => {
		if (event.message.role === "user") sealReadGroup();
	});
	// Narration between native tools arrives inside one streaming message; without this, a read after
	// "Now I'll check X" would join the group rendered above that text.
	pi.on("message_update", (event) => {
		const update = event.assistantMessageEvent;
		if (update.type !== "text_delta" || update.delta.trim().length === 0) return;
		sealReadGroup();
		textSinceLastRow = true;
	});
	pi.on("message_end", (event) => {
		if (event.message.role !== "assistant") return;
		const content = Array.isArray(event.message.content) ? event.message.content : [];
		const hasToolCall = content.some((block) => block.type === "toolCall");
		const hasText = content.some((block) => block.type === "text" && block.text.trim().length > 0);
		if (hasToolCall || hasText) {
			sealReadGroup();
		}
	});
	pi.on("turn_end", () => {
		flushNativeToolMirror();
	});
	pi.on("agent_start", () => {
		refreshCollapse();
		refreshBaseline();
	});
	pi.on("agent_end", () => {
		flushNativeToolMirror();
		refreshCollapse();
		sealReadGroup();
		const endedAt = Date.now();
		const settledGroups = new Set<ReadGroup>();
		for (const row of turnRows) {
			if (collapseFinished && isCollapsibleKind(row.latest.toolCall.kind)) {
				row.previewCollapsed = true;
			}
			const group = readGroups.get(row.latest.rowId);
			if (group && !settledGroups.has(group)) {
				settledGroups.add(group);
				if (collapseFinished) {
					foldReadGroup(group, endedAt);
				} else {
					group.shownIndex = Math.max(0, group.rows.length - 1);
					group.shownSince = endedAt;
					group.version += 1;
				}
			}
		}
		turnRows.clear();
	});

	pi.registerEntryRenderer<ToolActivityEntry>(TOOL_ACTIVITY_ENTRY, (entry, renderOptions, theme) => {
		const { expanded: globalExpanded } = renderOptions;
		const keyHints: KeybindingHints = {
			keyText: renderOptions.keyText ?? (() => ""),
			keyHint: renderOptions.keyHint ?? ((_key, description) => description),
		};
		const data = entry.data;
		if (!data) return undefined;
		const rowId = data.rowId ?? entry.id;
		let row = rows.get(rowId);
		if (!row) {
			row = { latest: data, owner: entry.id, previewCollapsed: false };
			rows.set(rowId, row);
			if (isGroupableKind(data.toolCall.kind)) {
				const standaloneGroup: ReadGroup = {
					owner: entry.id,
					rows: [row],
					version: 1,
					sealed: true,
					previewCollapsed: false,
					shownIndex: 0,
				};
				readGroups.set(rowId, standaloneGroup);
			}
		}
		const group = readGroups.get(rowId);
		if (group) {
			group.owner ??= entry.id;
			if (group.owner !== entry.id) return undefined;
			const currentGroup = group;
			let cachedGroup:
				| {
					version: number;
					width: number;
					expanded: boolean;
					hovered: boolean;
					previewCollapsed: boolean;
					collapsedRows: number;
					current: ToolRow | undefined;
					bulletOn: boolean | undefined;
					elapsedBucket: number | undefined;
					outputPad: number;
					lines: string[];
				}
				| undefined;
			return {
				invalidate() {
					cachedGroup = undefined;
				},
				handleMouse(event: TuiMouseEvent) {
					return handleCollapsibleMouse(
						event,
						currentGroup,
						globalExpanded,
						currentGroup.rows.some((item) => isFinished(item.latest)),
					);
				},
				render(width) {
					const now = Date.now();
					const expanded = effectiveExpanded(currentGroup.clicked, globalExpanded);
					const hovered = Boolean(currentGroup.hovered && !expanded);
					const collapsedRows = currentGroup.rows.filter((item) => item.previewCollapsed).length;
					const current = expanded ? undefined : resolveRollingRow(currentGroup, now);
					const anyRunning = currentGroup.rows.some((item) => !isFinished(item.latest));
					const rollingPending = !expanded && !currentGroup.previewCollapsed && currentGroup.shownIndex < currentGroup.rows.length - 1;
					const bulletOn = anyRunning || rollingPending || (!currentGroup.sealed && !currentGroup.previewCollapsed) ? runningBulletOn(now) : undefined;
					const running = currentGroup.rows.some(
						(item) => item.latest.toolCall.kind === "execute" && !isFinished(item.latest),
					);
					const elapsedBucket = running ? Math.floor(now / 1000) : undefined;
					if (
						cachedGroup &&
						cachedGroup.version === currentGroup.version &&
						cachedGroup.width === width &&
						cachedGroup.expanded === expanded &&
						cachedGroup.hovered === hovered &&
						cachedGroup.previewCollapsed === currentGroup.previewCollapsed &&
						cachedGroup.collapsedRows === collapsedRows &&
						cachedGroup.current === current &&
						cachedGroup.bulletOn === bulletOn &&
						cachedGroup.elapsedBucket === elapsedBucket &&
						cachedGroup.outputPad === outputPad
					) {
						return cachedGroup.lines;
					}
					// Even a lone shell command renders as a group ("Ran 1 shell command"), like Claude Code.
					const lines = padRows(
						(inner) =>
							renderActivityGroup(currentGroup.rows, current, bulletOn, cwd, expanded, hovered, keyHints, theme, inner),
						width,
						outputPad,
					);
					cachedGroup = {
						version: currentGroup.version,
						width,
						expanded,
						hovered,
						previewCollapsed: currentGroup.previewCollapsed,
						collapsedRows,
						current,
						bulletOn,
						elapsedBucket,
						outputPad,
						lines,
					};
					return lines;
				},
			} satisfies Component;
		}
		row.owner ??= entry.id;
		if (row.owner !== entry.id) return undefined;
		const currentRow = row;
		let cached:
			| {
				latest: ToolActivityEntry;
				width: number;
				expanded: boolean;
				hovered: boolean;
				previewCollapsed: boolean;
				elapsedBucket: number | undefined;
				bulletOn: boolean | undefined;
				outputPad: number;
				lines: string[];
			}
			| undefined;
		return {
			invalidate() {
				cached = undefined;
			},
			handleMouse(event: TuiMouseEvent) {
				return handleCollapsibleMouse(event, currentRow, globalExpanded, isFinished(currentRow.latest));
			},
			render(width) {
				const expanded = effectiveExpanded(currentRow.clicked, globalExpanded);
				const hovered = Boolean(currentRow.hovered && !expanded);
				const latest = currentRow.latest;
				const isTimedKind = latest.toolCall.kind !== "read" && latest.toolCall.kind !== "edit";
				const isRunningTimed =
					isTimedKind &&
					latest.toolCall.status !== "completed" &&
					latest.toolCall.status !== "failed" &&
					latest.observedAt !== undefined;
				const elapsedBucket = isRunningTimed
					? Math.floor(Math.max(0, Date.now() - latest.observedAt!) / 1000)
					: undefined;
				const bulletOn = isFinished(latest) ? undefined : runningBulletOn();
				if (
					cached &&
					cached.latest === latest &&
					cached.width === width &&
					cached.expanded === expanded &&
					cached.hovered === hovered &&
					cached.previewCollapsed === currentRow.previewCollapsed &&
					cached.elapsedBucket === elapsedBucket &&
					cached.bulletOn === bulletOn &&
					cached.outputPad === outputPad
				) {
					return cached.lines;
				}
				const lines = padRows(
					(inner) =>
						renderToolRow(
							latest,
							{ bash, read, edit, write },
							cwd,
							expanded,
							hovered,
							currentRow.previewCollapsed,
							keyHints,
							theme,
							inner,
						),
					width,
					outputPad,
				);
				cached = {
					latest,
					width,
					expanded,
					hovered,
					previewCollapsed: currentRow.previewCollapsed,
					elapsedBucket,
					bulletOn,
					outputPad,
					lines,
				};
				return lines;
			},
		} satisfies Component;
	});

	return (activity) => {
		if (activeSessionId !== undefined && activity.piSessionId !== activeSessionId) {
			return;
		}
		const key = callKey(activity);
		let rowId = activeCalls.get(key);
		if (!rowId || activity.update.sessionUpdate === "tool_call") {
			rowId = crypto.randomUUID();
			activeCalls.set(key, rowId);
		}
		let row = rows.get(rowId);
		const now = Date.now();
		const observedAt = row?.latest.observedAt ?? now;
		const finished = activity.toolCall.status === "completed" || activity.toolCall.status === "failed";
		let durationMs = row?.latest.durationMs;
		if (finished && durationMs === undefined) {
			if (row) {
				durationMs = Math.max(0, now - observedAt);
			} else if (activity.toolCall.kind === "execute") {
				durationMs = parseExecuteDurationMs(rawToolText(activity));
			}
		}
		const startsGroup = row ? row.latest.groupStart === true : textSinceLastRow;
		const wasFinished = row !== undefined && isFinished(row.latest);
		const data: ToolActivityEntry = {
			...compactActivityEntry(activity, rowId, observedAt, durationMs, cwd),
			...(startsGroup ? { groupStart: true } : {}),
		};
		if (!row) textSinceLastRow = false;
		if (row) {
			row.latest = data;
			const group = readGroups.get(rowId);
			row.previewCollapsed = Boolean(group?.previewCollapsed && finished && isCollapsibleKind(data.toolCall.kind));
			if (group) group.version += 1;
		} else {
			row = { latest: data, previewCollapsed: false };
			rows.set(rowId, row);
			if (isGroupableKind(activity.toolCall.kind)) {
				attachToReadGroup(rowId, row);
			} else {
				sealReadGroup();
			}
		}
		turnRows.add(row);
		if (finished && !mirroredRowIds.has(rowId)) {
			pendingMirrorRows.set(rowId, row);
		}
		pi.appendEntry(TOOL_ACTIVITY_ENTRY, data);
		if (finished && !wasFinished) {
			const before = baseline;
			// Edits agy made itself are its own rows; the next command is measured from after them.
			refreshBaseline();
			if (activity.toolCall.kind === "execute" && before) void attachFileChanges(rowId, before);
		}
	};
}

/** One component per image block, so re-renders reuse the terminal image. */
const images = new WeakMap<object, Image>();
/** Lazy cache for legacy persisted entries that still contain raw oldText/newText diffs. */
const legacyDiffCache = new WeakMap<object, CompactDiff[]>();

function computeDiffLines(filePath: string, oldText: string | null | undefined, newText: string): string[] {
	const patch = structuredPatch(filePath, filePath, oldText ?? "", newText, undefined, undefined, { context: 3 });
	return (patch?.hunks ?? []).flatMap((hunk) => {
		let oldLine = hunk.oldStart;
		let newLine = hunk.newStart;
		return hunk.lines.map((line) => {
			const prefix = line[0];
			if (prefix === "+") return `+${newLine++} ${displayText(line.slice(1))}`;
			if (prefix === "-") return `-${oldLine++} ${displayText(line.slice(1))}`;
			if (prefix === " ") {
				oldLine++;
				return ` ${newLine++} ${displayText(line.slice(1))}`;
			}
			return displayText(line);
		});
	});
}

function stripDiffContent<T extends { content?: AcpToolActivity["toolCall"]["content"] }>(container: T): T {
	if (!Array.isArray(container.content) || !container.content.some((item) => item.type === "diff")) {
		return container;
	}
	const filtered = container.content.filter((item) => item.type !== "diff");
	return {
		...container,
		content: filtered,
	};
}

function compactActivityEntry(
	activity: AcpToolActivity,
	rowId: string,
	observedAt: number,
	durationMs: number | undefined,
	cwd: string,
): ToolActivityEntry {
	const rawDiffs = (activity.toolCall.content ?? []).filter(
		(item): item is Extract<NonNullable<AcpToolActivity["toolCall"]["content"]>[number], { type: "diff" }> =>
			item.type === "diff",
	);
	// agy sends no old text when the file did not exist; an overwrite carries the old file and stays a diff.
	const created = rawDiffs.length === 1 && rawDiffs[0]!.oldText == null
		? { path: rawDiffs[0]!.path, content: rawDiffs[0]!.newText }
		: undefined;
	const diffs = !created && rawDiffs.length > 0
		? rawDiffs.map((item) => ({ path: item.path, lines: computeDiffLines(item.path, item.oldText, item.newText) }))
		: undefined;
	const stripped = created !== undefined || diffs !== undefined;
	const toolCall = stripped ? stripDiffContent(activity.toolCall) : activity.toolCall;
	const update = stripped && "content" in activity.update ? stripDiffContent(activity.update) : activity.update;
	return {
		...activity,
		update,
		toolCall,
		rowId,
		observedAt,
		...(durationMs !== undefined ? { durationMs } : {}),
		...(diffs ? { diffs } : {}),
		...(created ? { created } : {}),
	};
}

function entryDiffs(activity: ToolActivityEntry): CompactDiff[] {
	if (activity.diffs) return activity.diffs;
	const call = activity.toolCall;
	const rawDiffs = (call.content ?? []).filter(
		(item): item is Extract<NonNullable<AcpToolActivity["toolCall"]["content"]>[number], { type: "diff" }> =>
			item.type === "diff",
	);
	if (rawDiffs.length === 0) return [];
	let cached = legacyDiffCache.get(call);
	if (!cached) {
		cached = rawDiffs.map((item) => ({ path: item.path, lines: computeDiffLines(item.path, item.oldText, item.newText) }));
		legacyDiffCache.set(call, cached);
	}
	return cached;
}

function callKey(activity: AcpToolActivity): string {
	return JSON.stringify([activity.sessionId, activity.toolCall.toolCallId]);
}

function formatReadDisplayPath(rawPath: string, cwd: string): string {
	const cleaned = displayText(rawPath);
	if (!cleaned) return "";
	if (path.isAbsolute(cleaned)) {
		const rel = path.relative(cwd, cleaned);
		if (rel && !rel.startsWith("..") && !path.isAbsolute(rel)) {
			return rel;
		}
		const home = os.homedir();
		if (home && (cleaned === home || cleaned.startsWith(`${home}${path.sep}`))) {
			return `~${cleaned.slice(home.length)}`;
		}
	}
	return cleaned;
}

function formatReadRange(input: Record<string, unknown>): string {
	const start = input.StartLine ?? input.start_line ?? input.offset;
	const end = input.EndLine ?? input.end_line;
	const limit = input.limit;
	if (typeof start === "number" && typeof end === "number" && end >= start) {
		return `:${start}-${end}`;
	}
	if (typeof start === "number" && typeof limit === "number" && limit > 0) {
		return `:${start}-${start + limit - 1}`;
	}
	if (typeof start === "number") {
		return `:${start}`;
	}
	return "";
}

function isFinished(entry: ToolActivityEntry): boolean {
	return entry.toolCall.status === "completed" || entry.toolCall.status === "failed";
}

/** Shell command text from Pi (`command`) or agy (`CommandLine`) rawInput, falling back to the ACP title. */
function executeCommand(call: AcpToolActivity["toolCall"]): string {
	const input = record(call.rawInput);
	return displayText(String(input.command ?? input.CommandLine ?? input.command_line ?? call.title ?? call.toolCallId));
}

const ACTIVITY_LABELS = {
	read: { done: "Read", running: "Reading", one: "file", many: "files" },
	execute: { done: "Ran", running: "Running", one: "shell command", many: "shell commands" },
} as const;

/**
 * `Read 2 files, ran 1 shell command` in dim text with bold counts, a quiet status line in the assistant
 * text column. Kinds still running use the progressive verb, ending in `...`.
 */
function formatActivityHeader(entries: ToolActivityEntry[], theme: Theme, hovered = false): string {
	const counts = new Map<"read" | "execute", { total: number; running: boolean }>();
	for (const entry of entries) {
		const kind = entry.toolCall.kind === "execute" ? "execute" : "read";
		const count = counts.get(kind) ?? { total: 0, running: false };
		count.total += 1;
		if (!isFinished(entry)) count.running = true;
		counts.set(kind, count);
	}
	const color = hovered ? "muted" : "dim";
	const parts = [...counts].map(([kind, { total, running }], index) => {
		const labels = ACTIVITY_LABELS[kind];
		const verb = running ? labels.running : labels.done;
		const shownVerb = index === 0 ? verb : verb.toLowerCase();
		const noun = total === 1 ? labels.one : labels.many;
		return `${theme.fg(color, `${shownVerb} `)}${theme.fg(color, theme.bold(String(total)))}${theme.fg(color, ` ${noun}`)}`;
	});
	const suffix = entries.some((entry) => !isFinished(entry)) ? theme.fg(color, "...") : "";
	return `${parts.join(theme.fg(color, ", "))}${suffix}`;
}

const SHELL_COMMAND_MAX_WIDTH = 100;
/** Shortest command duration shown on a grouped shell line; shorter ones would read "(0.0s)". */
const MIN_SHOWN_DURATION_MS = 100;
/** Output lines shown under a grouped shell command while it runs or until its preview collapses. */
const SHELL_PREVIEW_LINES = 4;

/** Diff lines shown per file a shell command changed, until the group is expanded. */
const FILE_CHANGE_PREVIEW_LINES = 10;

/**
 * One `├─`/`└─ $ command` line plus a short output tail when it is the group's current call or, when expanded,
 * the full native shell result; then each file the command changed with its diff.
 */
function formatExpandKeyHint(keyHints: KeybindingHints, theme: Theme, hovered: boolean): string {
	if (!hovered) return keyHints.keyHint("app.tools.expand", "to expand");
	const key = keyHints.keyText("app.tools.expand");
	return key ? `${theme.fg("muted", key)}${theme.fg("text", " to expand")}` : theme.fg("text", "to expand");
}

function renderShellEntry(
	row: ToolRow,
	isCurrent: boolean,
	isLast: boolean,
	cwd: string,
	expanded: boolean,
	hovered: boolean,
	keyHints: KeybindingHints,
	theme: Theme,
	width: number,
): string[] {
	const entry = row.latest;
	const call = entry.toolCall;
	const isPartial = !isFinished(entry);
	const isError = call.status === "failed";
	const command = executeCommand(call).split("\n");
	const shown = truncateToWidth(`$ ${command.length > 1 ? `${command[0]} …` : command[0]}`, SHELL_COMMAND_MAX_WIDTH, "…");
	// Keep leading spaces (column output such as `wc -l`); drop only surrounding blank lines.
	const output = displayText(toolOutput(entry).replace(/\t/gu, "   ")).replace(/^\n+/u, "").trimEnd();
	let entryLine = theme.fg("muted", shown);
	if (isError) {
		const exitCode = /exit(?:ed with)?(?: status| code)?[:\s]+(\d+)/iu.exec(output)?.[1];
		entryLine += ` ${theme.fg("error", exitCode !== undefined ? `exit ${exitCode}` : "failed")}`;
	}
	// ACP can report start and finish together, so a sub-100ms duration measures notifications, not the command.
	if (!isPartial && entry.durationMs !== undefined && entry.durationMs >= MIN_SHOWN_DURATION_MS) {
		entryLine += ` ${theme.fg("dim", `(${formatDuration(entry.durationMs)})`)}`;
	} else if (isPartial && entry.observedAt !== undefined) {
		entryLine += ` ${theme.fg("dim", `(${formatDuration(Date.now() - entry.observedAt)})`)}`;
	}
	const branch = `  ${theme.fg(hovered ? "muted" : "dim", isLast ? "└─" : "├─")}`;
	const trunk = isLast ? "" : `  ${theme.fg(hovered ? "muted" : "dim", "│")}`;
	const lines = gutter(new Text(entryLine, 0, 0), 5, branch, width, trunk);
	if (output && expanded) {
		// The duration is already on the branch line; the full output follows it as plain text.
		const color = isError ? "error" : "toolOutput";
		const body = output.split("\n").map((line) => theme.fg(color, line)).join("\n");
		lines.push(...gutter(new Text(body, 0, 0), 5, trunk, width, trunk));
	} else if (output && isCurrent) {
		const tail = output.split("\n").filter((line) => line.trim().length > 0).slice(-SHELL_PREVIEW_LINES);
		if (tail.length > 0) {
			const color = isError ? "error" : "dim";
			lines.push(...gutter(new Text(tail.map((line) => theme.fg(color, line)).join("\n"), 0, 0), 5, trunk, width, trunk));
		}
	}
	for (const change of entry.fileChanges ?? []) {
		const shown = expanded ? change.lines : change.lines.slice(0, FILE_CHANGE_PREVIEW_LINES);
		const hidden = change.lines.length - shown.length;
		const header = `${theme.fg("muted", formatReadDisplayPath(change.path, cwd))}${theme.fg("dim", " · ")}${formatDiffSummary([change], theme)}`;
		const hintColor = hovered ? "text" : "muted";
		const hint = hidden > 0
			? `\n${theme.fg(hintColor, `... (${hidden} more lines,`)} ${formatExpandKeyHint(keyHints, theme, hovered)}${theme.fg(hintColor, ")")}`
			: "";
		const body = `${header}\n${renderDiff(shown.join("\n"), { filePath: change.path })}${hint}`;
		lines.push(...gutter(new Text(body, 0, 0), 5, trunk, width, trunk));
	}
	return lines;
}

/** Minimum time each call stays in a collapsed group's rolling slot before the next call replaces it. */
const ROLLING_DWELL_MS = 1000;

/**
 * Picks the single row shown in a collapsed activity group's rolling slot, holding each call for at least
 * `ROLLING_DWELL_MS` so fast reads and shell commands remain readable as they step past. Once caught up to
 * the newest row, falls back to any still-running earlier parallel call; collapses to `undefined` once
 * previews collapse (when the group is sealed or at `agent_end`).
 */
function resolveRollingRow(group: ReadGroup, now: number): ToolRow | undefined {
	const { rows } = group;
	if (rows.length === 0) return undefined;
	const unfinished = [...rows].reverse().find((row) => !isFinished(row.latest));
	if (!unfinished && group.previewCollapsed) return undefined;

	if (group.shownIndex >= rows.length) group.shownIndex = rows.length - 1;
	if (group.shownSince === undefined) {
		group.shownSince = now;
		return rows[group.shownIndex];
	}
	if (now - group.shownSince < ROLLING_DWELL_MS) {
		return rows[group.shownIndex];
	}
	if (group.shownIndex < rows.length - 1) {
		group.shownIndex += 1;
		group.shownSince = now;
		return rows[group.shownIndex];
	}
	const current = rows[group.shownIndex]!;
	if (isFinished(current.latest) && unfinished) return unfinished;
	return current;
}

function renderActivityGroup(
	rows: ToolRow[],
	current: ToolRow | undefined,
	bulletOn: boolean | undefined,
	cwd: string,
	expanded: boolean,
	hovered: boolean,
	keyHints: KeybindingHints,
	theme: Theme,
	width: number,
): string[] {
	if (rows.length === 0) return [];
	const entries = rows.map((row) => row.latest);
	const hint = !expanded && entries.some(isFinished)
		? theme.fg(hovered ? "text" : "dim", ` (${keyHints.keyText("app.tools.expand")} to expand)`)
		: "";
	// While a call is running (or rolling through queued calls), blink between `dim` ⏺ and blank in the
	// assistant bullet column, matching standalone tool rows; once settled, leave the gutter blank.
	const bullet = bulletOn ? theme.fg("dim", "⏺") : "";
	const lines = gutter(new Text(`${formatActivityHeader(entries, theme, hovered)}${hint}`, 0, 0), 2, bullet, width);
	// Collapsed, a group lists only the rolling `current` call (held for at least ROLLING_DWELL_MS per call),
	// replaced in place by the next one, so a burst of calls stays readable without scrolling the chat. It stays
	// until previews collapse when the group is sealed or at agent_end. Failed calls and commands that changed
	// files stay listed.

	const visibleRows = rows.filter((row) => {
		const entry = row.latest;
		return expanded || row === current || entry.toolCall.status === "failed" || Boolean(entry.fileChanges?.length);
	});

	for (const [index, row] of visibleRows.entries()) {
		const entry = row.latest;
		const isLast = index === visibleRows.length - 1;
		if (entry.toolCall.kind === "execute") {
			lines.push(...renderShellEntry(row, row === current, isLast, cwd, expanded, hovered, keyHints, theme, width));
			continue;
		}
		const previewCollapsed = row.previewCollapsed;
		const call = entry.toolCall;
		const input = record(call.rawInput);
		const rawPath =
			input.path ?? input.Path ?? input.file_path ?? input.filePath ??
			input.AbsolutePath ?? input.absolute_path ?? call.locations?.[0]?.path;
		const filePath = typeof rawPath === "string" && rawPath.trim() ? formatReadDisplayPath(rawPath, cwd) : displayText(call.title ?? call.toolCallId);
		const range = formatReadRange(input);
		const isError = call.status === "failed";
		let entryLine = theme.fg("muted", `${filePath}${range}`);
		if (isError) {
			const output = toolOutput(entry);
			const firstErrorLine = output
				.split("\n")
				.map((line) => line.trim())
				.find((line) => line.length > 0);
			const summary = firstErrorLine ? truncateToWidth(firstErrorLine, 80, "…") : "error";
			entryLine += ` ${theme.fg("error", summary)}`;
		}
		const branch = `  ${theme.fg(hovered ? "muted" : "dim", isLast ? "└─" : "├─")}`;
		const trunk = isLast ? "" : `  ${theme.fg(hovered ? "muted" : "dim", "│")}`;
		lines.push(...gutter(new Text(entryLine, 0, 0), 5, branch, width, trunk));

		if (!previewCollapsed || expanded) {
			for (const item of call.content ?? []) {
				if (item.type !== "content" || item.content.type !== "image") continue;
				let image = images.get(item.content);
				if (!image) {
					image = new Image(item.content.data, item.content.mimeType, { fallbackColor: (text) => theme.fg("muted", text) }, { maxWidthCells: 60 });
					images.set(item.content, image);
				}
				lines.push(...gutter(image, 5, trunk, width, trunk));
			}
		}
	}

	return lines;
}

/** A running row's bullet blinks: dim for one interval, blank for the next, like Pi's own tool rows. */
const RUNNING_BULLET_INTERVAL_MS = 500;

function runningBulletOn(now = Date.now()): boolean {
	return Math.floor(now / RUNNING_BULLET_INTERVAL_MS) % 2 === 0;
}

function renderToolRow(
	activity: ToolActivityEntry,
	renderers: { bash: ToolRenderers; read: ToolRenderers; edit: ToolRenderers; write: ToolRenderers },
	cwd: string,
	expanded: boolean,
	hovered: boolean,
	previewCollapsed: boolean,
	keyHints: KeybindingHints,
	theme: Theme,
	width: number,
): string[] {
	const call = activity.toolCall;
	const input = record(call.rawInput);
	const diffs = entryDiffs(activity);
	const created = activity.created;
	const filePath = input.path ?? input.Path ?? input.file_path ?? input.filePath ?? input.AbsolutePath ?? input.absolute_path ?? call.locations?.[0]?.path ??
		created?.path ?? diffs[0]?.path;
	const isPartial = call.status !== "completed" && call.status !== "failed";
	const isError = call.status === "failed";
	let args: Record<string, unknown> = input;
	let renderer: ToolRenderers | undefined;
	// Shell commands never reach this function: they always render in an activity group.
	if (call.kind === "read" && typeof filePath === "string") {
		renderer = renderers.read;
		const start = input.StartLine ?? input.start_line;
		const end = input.EndLine ?? input.end_line;
		args = {
			...input, path: displayText(filePath),
			...(typeof start === "number" ? { offset: start } : {}),
			...(typeof start === "number" && typeof end === "number" ? { limit: end - start + 1 } : {}),
		};
	} else if (call.kind === "edit" && created) {
		renderer = renderers.write;
		args = { path: displayText(created.path), content: created.content };
	} else if (call.kind === "edit" && typeof filePath === "string") {
		renderer = renderers.edit;
		args = { path: displayText(filePath) };
	}
	const durationMs = !isPartial ? activity.durationMs : undefined;
	const context = {
		args, toolCallId: call.toolCallId, cwd, expanded, hovered, isPartial, isError,
		executionStarted: false, argsComplete: true, showImages: false, durationMs,
		outputPad: 0, state: {}, lastComponent: undefined, invalidate() {},
		keyText: keyHints.keyText,
		keyHint: (action: Parameters<KeybindingHints["keyHint"]>[0], description: string) => {
			if (!hovered) return keyHints.keyHint(action, description);
			const key = keyHints.keyText(action);
			return key ? `${theme.fg("muted", key)}${theme.fg("text", ` ${description}`)}` : theme.fg("text", description);
		},
	};
	const webSearch = !renderer ? extractWebSearchArgs(call, input) : undefined;
	const header = renderer?.renderCall?.(args, theme, context) ??
		(webSearch
			? createWebSearchHeaderComponent(webSearch, theme, expanded, hovered)
			: new Text(formatGenericToolCall(displayText(call.title ?? call.toolCallId), call.rawInput, theme, expanded, hovered), 0, 0));
	const bullet = isPartial
		? (runningBulletOn() ? theme.fg("dim", "⏺") : " ")
		: theme.fg(isError ? "error" : "success", "⏺");
	const lines = gutter(header, 2, bullet, width);
	const showTiming = !renderer;
	const branchColor = hovered ? "muted" : "dim";
	if (previewCollapsed && !expanded) {
		if (showTiming && durationMs !== undefined && lines.length > 0) {
			const suffix = ` ${theme.fg(hovered ? "text" : "muted", `(${formatDuration(durationMs)})`)}`;
			const lastIdx = lines.length - 1;
			const lastLine = lines[lastIdx]!.trimEnd();
			if (visibleWidth(lastLine) + visibleWidth(suffix) <= width) {
				lines[lastIdx] = lastLine + suffix;
			} else if (visibleWidth(suffix) < width) {
				lines[lastIdx] = truncateToWidth(lastLine, Math.max(1, width - visibleWidth(suffix)), "…") + suffix;
			}
		}
		return lines;
	}
	const output = toolOutput(activity);
	if (created) {
		// Like Pi's own write: `Wrote N lines to <path>` and the numbered file once it finished.
		const component = isPartial
			? undefined
			: renderers.write.renderResult?.({ content: [{ type: "text", text: output }], details: undefined }, { expanded, isPartial }, theme, context);
		if (component) lines.push(...gutter(component, 5, `  ${theme.fg(branchColor, "⎿")}`, width));
	} else if (output) {
		let component: Component | undefined;
		if (!renderer) {
			component = renderGenericResult(output, expanded, hovered, isError, durationMs, keyHints, theme);
		} else {
			const resultRenderer = call.kind === "read" ? renderers.read : renderers.bash;
			component = resultRenderer.renderResult?.(
				{ content: [{ type: "text", text: output }], details: undefined },
				{ expanded, isPartial }, theme, context,
			);
		}
		if (component) lines.push(...gutter(component, 5, `  ${theme.fg(branchColor, "⎿")}`, width));
		if (showTiming && isPartial && activity.observedAt !== undefined) {
			const elapsed = new Text(theme.fg("muted", `Elapsed ${formatDuration(Date.now() - activity.observedAt)}`), 0, 0);
			lines.push(...gutter(elapsed, 5, "     ", width));
		}
	} else if (showTiming && isPartial && activity.observedAt !== undefined) {
		const elapsed = new Text(theme.fg("muted", `Elapsed ${formatDuration(Date.now() - activity.observedAt)}`), 0, 0);
		lines.push(...gutter(elapsed, 5, `  ${theme.fg(branchColor, "⎿")}`, width));
	} else if (!renderer && durationMs !== undefined) {
		const summary = new Text(theme.fg(hovered ? "text" : "muted", `Took ${formatDuration(durationMs)}`), 0, 0);
		lines.push(...gutter(summary, 5, `  ${theme.fg(branchColor, "⎿")}`, width));
	}
	for (const item of call.content ?? []) {
		if (item.type !== "content" || item.content.type !== "image") continue;
		let image = images.get(item.content);
		if (!image) {
			image = new Image(item.content.data, item.content.mimeType, { fallbackColor: (text) => theme.fg("muted", text) }, { maxWidthCells: 60 });
			images.set(item.content, image);
		}
		lines.push(...gutter(image, 5, `  ${theme.fg(branchColor, "⎿")}`, width));
	}
	// Like Claude Code, a finished edit leads its diff with `Added 3 lines, removed 1 line`.
	const summary = diffs.length > 0 && !isError ? formatDiffSummary(diffs, theme) : undefined;
	if (summary) lines.push(...gutter(new Text(summary, 0, 0), 5, `  ${theme.fg(branchColor, "⎿")}`, width));
	for (const item of diffs) {
		const diffBody = renderDiff(item.lines.join("\n"), { filePath: item.path });
		const showPathHeader = diffs.length > 1 || item.path !== filePath;
		const text = showPathHeader
			? `${theme.fg("accent", displayText(item.path))}\n${diffBody}`
			: diffBody;
		lines.push(...gutter(new Text(text, 0, 0), 5, summary ? "     " : `  ${theme.fg(branchColor, "⎿")}`, width));
	}
	return lines;
}

/** `Added 3 lines, removed 1 line` over compact diffs, whose changed lines start with `+` or `-`. */
function formatDiffSummary(diffs: CompactDiff[], theme: Theme): string {
	let added = 0;
	let removed = 0;
	for (const diff of diffs) {
		for (const line of diff.lines) {
			if (line.startsWith("+")) added += 1;
			else if (line.startsWith("-")) removed += 1;
		}
	}
	const part = (verb: string, count: number) => `${verb} ${theme.bold(String(count))} ${count === 1 ? "line" : "lines"}`;
	const parts: string[] = [];
	if (added > 0) parts.push(part("Added", added));
	if (removed > 0) parts.push(part(parts.length > 0 ? "removed" : "Removed", removed));
	return theme.fg("muted", parts.length > 0 ? parts.join(", ") : "No changes");
}

const GENERIC_ARGS_PREVIEW_CHARS = 100;
const GENERIC_RESULT_PREVIEW_LINES = 5;
const WEB_SEARCH_HEADER_LINES = 2;

interface WebSearchArgs {
	query: string;
	domain?: string;
}

function extractWebSearchArgs(call: AcpToolActivity["toolCall"], input: Record<string, unknown>): WebSearchArgs | undefined {
	const name = (call as { name?: unknown }).name;
	const rawTitle = typeof call.title === "string" ? call.title.trim() : "";
	const isOnWebTitle = /^".*" on Web$/su.test(rawTitle);
	const isNamedSearchWeb = name === "search_web" || /\bsearch_web\b/u.test(rawTitle);
	const hasQuery = typeof input.query === "string";
	if (call.kind !== "search" && !isNamedSearchWeb && !isOnWebTitle) return undefined;
	if (!hasQuery && !isNamedSearchWeb && !isOnWebTitle) return undefined;

	let query = hasQuery ? displayText(input.query as string).replace(/\s+/gu, " ").trim() : "";
	if (!query && isOnWebTitle) {
		const quoted = rawTitle.slice(0, -" on Web".length);
		try {
			const parsed = JSON.parse(quoted);
			if (typeof parsed === "string") {
				query = displayText(parsed).replace(/\s+/gu, " ").trim();
			}
		} catch {
			query = displayText(quoted.slice(1, -1)).replace(/\s+/gu, " ").trim();
		}
	}
	const rawDomain = typeof input.domain === "string" ? displayText(input.domain).trim() : "";
	return {
		query,
		...(rawDomain ? { domain: rawDomain } : {}),
	};
}

function createWebSearchHeaderComponent(search: WebSearchArgs, theme: Theme, expanded: boolean, hovered = false): Component {
	const queryText = search.query || "...";
	const header = theme.fg("toolTitle", theme.bold(`WebSearch(${queryText})`));
	const domainSuffix = search.domain ? theme.fg(hovered && !expanded ? "text" : "muted", ` in ${search.domain}`) : "";
	const combined = `${header}${domainSuffix}`;
	return {
		invalidate() {},
		render(width: number): string[] {
			if (width <= 0) return [];
			const allLines = new Text(combined, 0, 0).render(width).map((line) => line.trimEnd());
			if (expanded || allLines.length <= WEB_SEARCH_HEADER_LINES) {
				return allLines;
			}
			const marker = theme.fg("toolTitle", theme.bold("…)"));
			if (!domainSuffix) {
				const truncated = allLines.slice(0, WEB_SEARCH_HEADER_LINES);
				const lastIdx = truncated.length - 1;
				const maxBeforeMarker = Math.max(0, width - visibleWidth(marker));
				if (maxBeforeMarker > 0) {
					const last = truncated[lastIdx]!;
					const clipped = visibleWidth(last) > maxBeforeMarker
						? truncateToWidth(last, maxBeforeMarker, "", false)
						: last;
					truncated[lastIdx] = `${clipped}${marker}`;
				} else {
					truncated[lastIdx] = truncateToWidth(marker, width, "");
				}
				return truncated;
			}
			const headerLines = new Text(header, 0, 0).render(width).map((line) => line.trimEnd());
			const tail = `${marker}${domainSuffix}`;
			const maxBeforeTail = width - visibleWidth(tail);
			if (headerLines.length >= WEB_SEARCH_HEADER_LINES && maxBeforeTail > 0) {
				const truncated = headerLines.slice(0, WEB_SEARCH_HEADER_LINES);
				const lastIdx = truncated.length - 1;
				const last = truncated[lastIdx]!;
				const clipped = visibleWidth(last) > maxBeforeTail
					? truncateToWidth(last, maxBeforeTail, "", false)
					: last;
				truncated[lastIdx] = `${clipped}${tail}`;
				return truncated;
			}
			const truncated = allLines.slice(0, WEB_SEARCH_HEADER_LINES);
			const lastIdx = truncated.length - 1;
			truncated[lastIdx] = truncateToWidth(truncated[lastIdx]!, width, "…");
			return truncated;
		},
	};
}

function formatGenericToolCall(title: string, rawInput: unknown, theme: Theme, expanded: boolean, hovered = false): string {
	const header = theme.fg("toolTitle", theme.bold(title));
	if (rawInput == null) return header;
	const entries: Array<[string, unknown]> =
		typeof rawInput === "object" && !Array.isArray(rawInput)
			? Object.entries(rawInput).filter(([, value]) => value !== undefined)
			: [["args", rawInput]];
	if (entries.length === 0) return header;
	if (expanded) {
		const lines = entries.map(([key, value]) => {
			const raw = typeof value === "string" ? value : (JSON.stringify(value, null, 2) ?? String(value));
			const clean = displayText(raw).replace(/\t/g, "   ").replace(/\r/g, "");
			return `  ${displayText(key)}: ${clean.split("\n").join("\n    ")}`;
		});
		return `${header}\n${theme.fg("muted", lines.join("\n"))}`;
	}
	const compactEntries = entries.filter(([, value]) => value !== "");
	if (compactEntries.length === 0) return header;
	const pairs = compactEntries
		.map(([key, value]) => {
			const serialized = typeof value === "string"
				? JSON.stringify(displayText(value))
				: displayText(JSON.stringify(value) ?? String(value));
			return `${displayText(key)}=${serialized}`;
		})
		.join(" ");
	const preview = pairs.length > GENERIC_ARGS_PREVIEW_CHARS
		? `${pairs.slice(0, GENERIC_ARGS_PREVIEW_CHARS - 3)}...`
		: pairs;
	return `${header} ${theme.fg(hovered ? "text" : "muted", preview)}`;
}

function renderGenericResult(
	output: string,
	expanded: boolean,
	hovered: boolean,
	isError: boolean,
	durationMs: number | undefined,
	keyHints: KeybindingHints,
	theme: Theme,
): Component {
	const rawLines = output.replace(/\r/g, "").split("\n");
	const shown = expanded ? rawLines : rawLines.slice(0, GENERIC_RESULT_PREVIEW_LINES);
	const remaining = rawLines.length - shown.length;
	const color = isError ? "error" : "toolOutput";
	const renderedLines = shown.map((line) => theme.fg(color, line.replace(/\t/g, "   ")));
	if (remaining > 0) {
		const noun = remaining === 1 ? "line" : "lines";
		const hintColor = hovered ? "text" : "muted";
		renderedLines.push(
			`${theme.fg(hintColor, `... (${remaining} more ${noun},`)} ${formatExpandKeyHint(keyHints, theme, hovered)}${theme.fg(hintColor, ")")}`,
		);
	}
	if (durationMs !== undefined) {
		renderedLines.push(theme.fg(hovered ? "text" : "muted", `Took ${formatDuration(durationMs)}`));
	}
	return new Text(renderedLines.join("\n"), 0, 0);
}

/** Match Pi's tool call/result gutters while keeping wrapped lines aligned. */
function gutter(
	component: Component,
	indent: number,
	marker: string,
	width: number,
	continuation = "",
): string[] {
	if (width <= 0) return [];
	indent = Math.min(indent, width - 1);
	marker = truncateToWidth(marker, indent, "");
	continuation = truncateToWidth(continuation, indent, "");
	const firstPrefix = marker + " ".repeat(Math.max(0, indent - visibleWidth(marker)));
	const restPrefix = continuation + " ".repeat(Math.max(0, indent - visibleWidth(continuation)));
	const lines = component.render(Math.max(1, width - indent));
	const start = lines.findIndex((line) => stripTerminalSequences(line).trim().length > 0);
	if (start < 0) return [];
	return lines.slice(start).map((line, index) => truncateToWidth(
		(index === 0 ? firstPrefix : restPrefix) + line,
		width, "",
	));
}

function formatDuration(ms: number): string {
	const seconds = Math.max(0, ms) / 1000;
	if (seconds < 60) return `${seconds.toFixed(1)}s`;
	const totalSeconds = Math.floor(seconds);
	const minutes = Math.floor(totalSeconds / 60);
	const remainder = totalSeconds % 60;
	if (minutes < 60) return `${minutes}m ${remainder}s`;
	return `${Math.floor(minutes / 60)}h ${minutes % 60}m ${remainder}s`;
}

function parseExecuteDurationMs(text: string): number | undefined {
	const created = /^Created At:\s*([^\n]+)$/mu.exec(text)?.[1]?.trim();
	const completed = /^Completed At:\s*([^\n]+)$/mu.exec(text)?.[1]?.trim();
	if (!created || !completed) return undefined;
	const start = Date.parse(created);
	const end = Date.parse(completed);
	if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) return undefined;
	return end - start;
}

function cleanExecuteOutput(text: string): string {
	let cleaned = text.replace(/^(?:(?:Created|Completed) At:[^\n]*\n)+/u, "");
	cleaned = cleaned.replace(/^Command exited with code 0\.\n+(?:Command output:\n)?/u, "");
	if (cleaned.trim() === "No output from the command.") return "(no output)";
	return cleaned;
}

function rawToolText(activity: AcpToolActivity): string {
	const texts: string[] = [];
	for (const item of activity.toolCall.content ?? []) {
		if (item.type === "content") {
			if (item.content.type === "text") texts.push(item.content.text);
			else if (item.content.type === "resource" && "text" in item.content.resource) texts.push(item.content.resource.text);
			else if (item.content.type !== "image") texts.push(`[${item.content.type}]`);
		} else if (item.type === "terminal") texts.push(`[terminal: ${item.terminalId}]`);
	}
	if (texts.length === 0 && activity.toolCall.rawOutput !== undefined && activity.toolCall.rawOutput !== null) {
		const raw = activity.toolCall.rawOutput;
		if (typeof raw === "string") {
			if (raw.length > 0) texts.push(raw);
		} else if (typeof raw === "object" && !Array.isArray(raw)) {
			const output = record(raw);
			if (typeof output.stdout === "string") {
				texts.push(output.stdout + (typeof output.stderr === "string" ? output.stderr : ""));
			} else if (typeof output.output === "string") {
				texts.push(output.output);
			} else if (Object.keys(output).length > 0) {
				texts.push(JSON.stringify(raw, null, 2));
			}
		} else {
			texts.push(JSON.stringify(raw, null, 2));
		}
	}
	return displayText(texts.join("\n"));
}

function toolOutput(activity: AcpToolActivity): string {
	// agy's run_command returns CRLF output; a stray \r renders as an extra blank terminal row.
	const joined = rawToolText(activity).replace(/\r\n?/gu, "\n");
	return activity.toolCall.kind === "execute" ? cleanExecuteOutput(joined) : joined;
}

function record(value: unknown): Record<string, unknown> {
	return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function displayText(value: string): string {
	return stripTerminalSequences(value).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/gu, "");
}
