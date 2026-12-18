import type { Message } from "@earendil-works/pi-ai";

import type { AcpToolActivity } from "../acp/events.js";

/** Custom message type used to mirror Antigravity native tool results into Pi's context. */
export const NATIVE_TOOL_MIRROR_TYPE = "antigravity-acp-native-tool-results";

/** Unmistakable first line so mirrored `custom_message` entries remain identifiable after `convertToLlm`. */
export const NATIVE_TOOL_MIRROR_HEADER = "[Antigravity native tool results]";

/** Per-tool character budget for mirrored output (roughly ~1k tokens). */
export const DEFAULT_MAX_PER_TOOL_CHARS = 4_000;

/** Per-turn character budget for the combined mirrored message (roughly ~8k tokens). */
export const DEFAULT_MAX_TURN_MIRROR_CHARS = 32_000;

const MAX_INLINE_COMMAND_CHARS = 400;
const MAX_INLINE_ARGS_CHARS = 300;
const MIN_EXCERPT_CHARS = 256;

// Strips ANSI CSI/OSC escape sequences and control characters (preserving tabs and newlines).
const ANSI_ESCAPE = /\u001b(?:\][^\u0007\u001b]*(?:\u0007|\u001b\\)|\[[0-?]*[ -/]*[@-~])/gu;
const CONTROL_CHARS = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/gu;

export interface MirrorCompactDiff {
	path: string;
	lines: string[];
}

export interface MirrorCreatedFile {
	path: string;
	content: string;
}

export interface NativeToolMirrorRecord {
	toolCall: AcpToolActivity["toolCall"];
	diffs?: MirrorCompactDiff[];
	created?: MirrorCreatedFile;
	fileChanges?: MirrorCompactDiff[];
}

export interface NativeReplayBatch {
	text: string;
	records: NativeToolMirrorRecord[];
}

export interface FormatNativeToolMirrorOptions {
	maxPerToolChars?: number;
	maxTotalChars?: number;
	/** Spend spare replay bytes on whole tool results without displacing any other excerpts. */
	extraBytes?: number;
}

/** True when `message` is a Pi `custom_message` mirroring Antigravity native tool results. */
export function isNativeToolMirrorMessage(message: Message | undefined): boolean {
	if (!message || message.role !== "user") return false;
	const text = firstTextContent(message.content);
	if (text === undefined) return false;
	return text === NATIVE_TOOL_MIRROR_HEADER || text.startsWith(`${NATIVE_TOOL_MIRROR_HEADER}\n`);
}

/** Removes the leading mirror header when re-wrapping under an ACP history heading. */
export function stripNativeToolMirrorHeader(text: string): string {
	if (text === NATIVE_TOOL_MIRROR_HEADER) return "";
	if (text.startsWith(`${NATIVE_TOOL_MIRROR_HEADER}\n`)) {
		return text.slice(NATIVE_TOOL_MIRROR_HEADER.length + 1).trimStart();
	}
	return text;
}

/** Formats finished Antigravity native tool calls from one turn into a bounded context message. */
export function formatNativeToolMirror(
	records: readonly NativeToolMirrorRecord[],
	options: FormatNativeToolMirrorOptions = {},
): string | undefined {
	const finished = records.filter(
		(item) => item.toolCall.status === "completed" || item.toolCall.status === "failed",
	);
	if (finished.length === 0) return undefined;

	const maxPerTool = Math.max(MIN_EXCERPT_CHARS, options.maxPerToolChars ?? DEFAULT_MAX_PER_TOOL_CHARS);
	const maxTotal = Math.max(maxPerTool, options.maxTotalChars ?? DEFAULT_MAX_TURN_MIRROR_CHARS);

	const sections: string[] = [NATIVE_TOOL_MIRROR_HEADER];
	let usedChars = NATIVE_TOOL_MIRROR_HEADER.length;
	let extra = options.extraBytes ?? 0;

	for (const item of finished) {
		const { header, body } = describeToolRecord(item);
		const separatorLen = 2; // "\n\n"
		if (!body) {
			sections.push(header);
			usedChars += separatorLen + header.length;
			continue;
		}
		const remaining = maxTotal - usedChars - separatorLen - header.length - 1;
		const excerpt = remaining < MIN_EXCERPT_CHARS
			? "[output omitted: turn mirror budget reached]"
			: truncateText(body, Math.min(maxPerTool, remaining));
		usedChars += separatorLen + header.length + 1 + excerpt.length;
		let output = excerpt;
		if (extra > 0 && body !== excerpt) {
			const cost = Buffer.byteLength(body) - Buffer.byteLength(excerpt);
			if (cost <= extra) {
				output = body;
				extra -= cost;
			}
		}
		sections.push(`${header}\n${output}`);
	}

	return sections.join("\n\n");
}

function describeToolRecord(item: NativeToolMirrorRecord): { header: string; body: string } {
	const call = item.toolCall;
	const failedTag = call.status === "failed" ? " [failed]" : "";
	const input = asRecord(call.rawInput);
	const kind = call.kind;

	if (kind === "read") {
		const target = extractPath(call, input);
		const range = extractReadRange(input);
		const header = `### read_file ${target || singleLine(call.title ?? call.toolCallId)}${range}${failedTag}`;
		const parts: string[] = [];
		const images = extractImageNotes(call);
		if (images.length > 0) parts.push(...images);
		const text = extractRawText(call);
		if (text) parts.push(text);
		return { header, body: parts.join("\n") };
	}

	if (kind === "execute") {
		const cmd = singleLine(
			String(input.command ?? input.CommandLine ?? input.command_line ?? call.title ?? call.toolCallId),
			MAX_INLINE_COMMAND_CHARS,
		);
		const header = `### run_command: \`${cmd}\`${failedTag}`;
		const output = cleanExecuteOutput(extractRawText(call));
		const parts: string[] = [];
		if (output) parts.push(output);
		if (item.fileChanges && item.fileChanges.length > 0) {
			const paths = item.fileChanges.map((change) => change.path).join(", ");
			parts.push(`Modified files: ${paths}`);
		}
		return { header, body: parts.join("\n") };
	}

	if (item.created) {
		const header = `### write_file ${singleLine(item.created.path)}${failedTag}`;
		return { header, body: cleanText(item.created.content) };
	}

	if (item.diffs && item.diffs.length > 0) {
		const paths = item.diffs.map((diff) => singleLine(diff.path)).join(", ");
		const header = `### edit_file ${paths}${failedTag}`;
		const diffBody = item.diffs
			.map((diff) => (item.diffs!.length > 1 ? `--- ${diff.path}\n${diff.lines.join("\n")}` : diff.lines.join("\n")))
			.join("\n");
		const fallback = extractRawText(call);
		return { header, body: diffBody || fallback };
	}

	const rawDiffs = extractRawDiffSummaries(call);
	if (rawDiffs.length > 0) {
		const paths = rawDiffs.map((diff) => singleLine(diff.path)).join(", ");
		const header = `### edit_file ${paths}${failedTag}`;
		const body = rawDiffs.map((diff) => diff.summary).join("\n");
		return { header, body };
	}

	if (kind === "edit") {
		const target = extractPath(call, input);
		const header = `### edit_file ${target || singleLine(call.title ?? call.toolCallId)}${failedTag}`;
		return { header, body: extractRawText(call) };
	}

	const rawName = (call as { name?: unknown }).name;
	const label = typeof rawName === "string" && rawName.trim()
		? rawName.trim()
		: singleLine(call.title ?? kind ?? call.toolCallId);
	const argsSummary = summarizeArgs(input);
	const header = `### ${label}${argsSummary ? ` (${argsSummary})` : ""}${failedTag}`;
	const parts: string[] = [];
	const images = extractImageNotes(call);
	if (images.length > 0) parts.push(...images);
	const text = extractRawText(call);
	if (text) parts.push(text);
	return { header, body: parts.join("\n") };
}

function firstTextContent(content: Message["content"]): string | undefined {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return undefined;
	for (const block of content) {
		if (block.type === "text") return block.text;
	}
	return undefined;
}

function extractPath(call: AcpToolActivity["toolCall"], input: Record<string, unknown>): string {
	const candidate = input.Path ?? input.path ?? input.file_path ?? call.locations?.[0]?.path;
	return typeof candidate === "string" && candidate.trim() ? singleLine(candidate.trim()) : "";
}

function extractReadRange(input: Record<string, unknown>): string {
	const start = input.StartLine ?? input.start_line ?? input.offset;
	const end = input.EndLine ?? input.end_line;
	const limit = input.limit;
	if (typeof start === "number" && typeof end === "number" && end >= start) return `:${start}-${end}`;
	if (typeof start === "number" && typeof limit === "number" && limit > 0) return `:${start}-${start + limit - 1}`;
	if (typeof start === "number") return `:${start}`;
	return "";
}

function extractImageNotes(call: AcpToolActivity["toolCall"]): string[] {
	const notes: string[] = [];
	for (const item of call.content ?? []) {
		if (item.type === "content" && item.content.type === "image") {
			const mime = item.content.mimeType || "image";
			notes.push(`[image: ${mime}]`);
		}
	}
	return notes;
}

function extractRawDiffSummaries(call: AcpToolActivity["toolCall"]): Array<{ path: string; summary: string }> {
	const summaries: Array<{ path: string; summary: string }> = [];
	for (const item of call.content ?? []) {
		if (item.type !== "diff") continue;
		const text = cleanText(item.newText);
		summaries.push({
			path: item.path,
			summary: item.oldText == null ? text : `Updated ${item.path} (${text.length} chars)`,
		});
	}
	return summaries;
}

function extractRawText(call: AcpToolActivity["toolCall"]): string {
	const texts: string[] = [];
	for (const item of call.content ?? []) {
		if (item.type === "content") {
			if (item.content.type === "text") texts.push(item.content.text);
			else if (item.content.type === "resource" && "text" in item.content.resource) texts.push(item.content.resource.text);
		} else if (item.type === "terminal") {
			texts.push(`[terminal: ${item.terminalId}]`);
		}
	}
	if (texts.length === 0 && call.rawOutput !== undefined && call.rawOutput !== null) {
		const raw = call.rawOutput;
		if (typeof raw === "string") {
			if (raw.length > 0) texts.push(raw);
		} else if (typeof raw === "object" && !Array.isArray(raw)) {
			const output = asRecord(raw);
			if (typeof output.stdout === "string") {
				texts.push(output.stdout + (typeof output.stderr === "string" ? output.stderr : ""));
			} else if (typeof output.output === "string") {
				texts.push(output.output);
			} else if (Object.keys(output).length > 0) {
				texts.push(JSON.stringify(raw));
			}
		} else {
			texts.push(JSON.stringify(raw));
		}
	}
	return cleanText(texts.join("\n")).trim();
}

function cleanExecuteOutput(text: string): string {
	let cleaned = text.replace(/^(?:(?:Created|Completed) At:[^\n]*\n)+/u, "");
	cleaned = cleaned.replace(/^Command exited with code 0\.\n+(?:Command output:\n)?/u, "");
	if (cleaned.trim() === "No output from the command.") return "(no output)";
	return cleaned.trim();
}

function summarizeArgs(input: Record<string, unknown>): string {
	const entries = Object.entries(input).filter(([, value]) => value !== undefined && value !== "");
	if (entries.length === 0) return "";
	const pairs = entries.map(([key, value]) => {
		const rendered = typeof value === "string" ? value : (JSON.stringify(value) ?? String(value));
		return `${key}=${singleLine(rendered, 120)}`;
	});
	return singleLine(pairs.join(", "), MAX_INLINE_ARGS_CHARS);
}

function truncateText(text: string, maxChars: number): string {
	if (text.length <= maxChars) return text;
	const suffix = `\n... [truncated, ${text.length} chars total]`;
	const headBudget = Math.max(0, maxChars - suffix.length);
	return `${text.slice(0, headBudget).trimEnd()}${suffix}`;
}

function cleanText(value: string): string {
	return value
		.replace(/\r\n?/gu, "\n")
		.replace(ANSI_ESCAPE, "")
		.replace(CONTROL_CHARS, "");
}

function singleLine(value: string, maxChars?: number): string {
	const normalized = cleanText(value).replace(/\s+/gu, " ").trim();
	if (maxChars !== undefined && normalized.length > maxChars) {
		return `${normalized.slice(0, Math.max(0, maxChars - 3))}...`;
	}
	return normalized;
}

function asRecord(value: unknown): Record<string, unknown> {
	return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}
