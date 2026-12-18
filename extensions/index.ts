import type { UserMessage } from "@earendil-works/pi-ai";
import type {
	ExtensionAPI,
	ExtensionCommandContext,
	ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

import {
	inspectAntigravityAuth,
	resolveAntigravityAcpLaunch,
} from "../src/acp/antigravity.js";
import {
	isPermissionMode,
	loadConfig,
	permissionModeLabel,
	savePermissionMode,
	type PermissionMode,
} from "../src/config.js";
import {
	ACP_PROTOCOL_VERSION,
	ACP_SDK_VERSION,
	PACKAGE_VERSION,
} from "../src/constants.js";
import { createAntigravityProvider } from "../src/provider.js";
import {
	AntigravityRuntime,
	PERMISSION_RESULT_KIND,
	PERMISSION_TOOL_NAME,
	type PermissionToolResult,
} from "../src/runtime.js";
import { pruneAcpHistory } from "../src/acp/history-cleanup.js";
import { AcpSessionStore } from "../src/acp/session-store.js";
import { runSetupWizard } from "../src/wizard.js";
import { fetchUsage, formatUsage } from "../src/usage.js";
import { registerPostDreamLifecycle } from "./post-dream.js";
import { nativeReplayBatches, registerToolActivity } from "./tool-activity.js";

// Pi may start several sessions in one process; prune once.
let historyPruned = false;

interface MessageSteerEvent {
	type: "message_steer";
	message?: {
		role: "custom";
		content: UserMessage["content"];
		timestamp: number;
	};
}

interface MessageSteerEventResult {
	live?: boolean;
}

type MessageSteerExtensionAPI = ExtensionAPI & {
	on(
		event: "message_steer",
		handler: (event: MessageSteerEvent, ctx: ExtensionContext) => MessageSteerEventResult | void,
	): () => void;
};

export default function antigravityAcpExtension(pi: ExtensionAPI): void {
	const config = loadConfig();
	const runtime = new AntigravityRuntime(
		undefined, config.permissions, undefined, registerToolActivity(pi),
	);
	const { provider } = createAntigravityProvider(runtime);
	pi.registerProvider(provider);

	// Live steer active ACP turns via concurrent session/prompt when not parked on Pi tools or permissions.
	// Slash inputs fall back to followUp so Pi expands skills and prompt templates before sending.
	pi.on("input", (event, ctx) => {
		if (event.streamingBehavior !== "steer" || ctx.model?.provider !== provider.id) return;
		const canExpandSlash = event.source !== "extension" && event.text.startsWith("/");
		const sessionId = ctx.sessionManager?.getSessionId?.();
		if (!canExpandSlash && sessionId) {
			const content: UserMessage["content"] = event.images?.length
				? [{ type: "text", text: event.text }, ...event.images]
				: [{ type: "text", text: event.text }];
			if (runtime.steer(sessionId, { role: "user", content, timestamp: Date.now() })) {
				return;
			}
		}
		pi.sendUserMessage(
			event.images?.length ? [{ type: "text", text: event.text }, ...event.images] : event.text,
			{ deliverAs: "followUp", expandPromptTemplates: event.source !== "extension" },
		);
		return { action: "handled" };
	});

	pi.on("agent_end", (_event, ctx) => {
		if (ctx.model?.provider !== provider.id) return;
		const sessionId = ctx.sessionManager?.getSessionId?.();
		if (sessionId) runtime.cancelUnadoptedSteers(sessionId);
	});

	// Probe live-steer availability and dispatch live steers for extension custom messages
	// queued via sendMessage(..., { triggerTurn: true, deliverAs: "steer" }).
	(pi as MessageSteerExtensionAPI).on("message_steer", (event, ctx) => {
		if (ctx.model?.provider !== provider.id) return;
		const sessionId = ctx.sessionManager?.getSessionId?.();
		if (!sessionId) return;
		if (!event.message) {
			return runtime.canSteer(sessionId) ? { live: true } : undefined;
		}
		const content: UserMessage["content"] = typeof event.message.content === "string"
			? [{ type: "text", text: event.message.content }]
			: event.message.content;
		return runtime.steer(sessionId, {
			role: "user",
			content,
			timestamp: event.message.timestamp,
		})
			? { live: true }
			: undefined;
	});

	// sendMessage skips input hooks. Only queued messages reach this event;
	// triggerTurn:false entries are appended directly to Pi's history.
	pi.on("message_start", ({ message }, ctx) => {
		if (message.role !== "custom" || ctx.model?.provider !== provider.id) return;
		runtime.deferSteering(ctx.sessionManager.getSessionId(), {
			role: "user", content: message.content, timestamp: message.timestamp,
		});
	});

	pi.registerTool({
		name: PERMISSION_TOOL_NAME,
		label: "Antigravity ACP Permission",
		description: "Presents an Antigravity ACP permission request to the user. Only call IDs emitted by the provider are valid.",
		parameters: Type.Object({ requestId: Type.String({ minLength: 1, maxLength: 128 }) }),
		executionMode: "sequential",
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const request = runtime.getPermission(params.requestId);
			if (!request) throw new Error("This Antigravity permission request is missing, expired, or already used");
			const labels = request.options.map(
				(option, index) => `${index + 1}. ${option.label} [${option.kind.replaceAll("_", " ")}]`,
			);
			let selected: string | undefined;
			try {
				selected = await ctx.ui.select(request.title, labels);
			} catch {
				// Print/RPC/headless modes deny when no interactive selector is available.
			}
			const selectedIndex = selected === undefined ? -1 : labels.indexOf(selected);
			const optionId = selectedIndex < 0 ? undefined : request.options[selectedIndex]?.id;
			const details: PermissionToolResult = {
				kind: PERMISSION_RESULT_KIND,
				requestId: request.id,
				...(optionId === undefined ? {} : { optionId }),
				cancelled: optionId === undefined,
			};
			return {
				content: [
					{
						type: "text",
						text: optionId === undefined ? "Permission denied." : `Permission decision recorded: ${selected}`,
					},
				],
				details,
			};
		},
	});

	const commandDefinition = {
		description: "Set up, inspect, update, or configure Google Antigravity ACP",
		handler: async (args: string, ctx: ExtensionCommandContext) => {
			const command = args.trim() || "doctor";
			if (command === "setup") {
				await runSetupWizard(ctx.ui, runtime);
				return;
			}
			if (command === "logout" || command === "account" || command === "switch-account") {
				const { server } = await runtime.logout();
				ctx.ui.notify(
					`${server ? "Antigravity signed out and cleared its stored credentials" : "Local Antigravity credentials were cleared"}; saved ACP sessions were forgotten. Run /logout for the old Pi marker, then /login to choose the next account.`,
					"info",
				);
				return;
			}
			if (command === "sessions") {
				const sessions = await runtime.listSessions(ctx.cwd);
				if (sessions.length === 0) {
					ctx.ui.notify(`No Antigravity sessions for ${ctx.cwd}`, "info");
					return;
				}
				const labels = sessions.map((session) =>
					`${session.sessionId}${session.updatedAt ? `  ${session.updatedAt}` : ""}${session.title && !session.title.includes(session.sessionId.slice(0, 8)) ? `  ${session.title}` : ""}`,
				);
				const selected = await ctx.ui.select("Attach an Antigravity session to this Pi session", labels);
				const session = selected === undefined ? undefined : sessions[labels.indexOf(selected)];
				if (!session) return;
				await runtime.attachSession(ctx.sessionManager.getSessionId(), session.sessionId, ctx.cwd);
				ctx.ui.notify(`The next prompt resumes Antigravity session ${session.sessionId}.`, "info");
				return;
			}
			if (command === "plan" || command.startsWith("plan ")) {
				const task = command.slice("plan".length).trim();
				if (!task) {
					ctx.ui.notify("Usage: /antigravity-acp plan <task>", "warning");
					return;
				}
				if (!ctx.isIdle()) {
					ctx.ui.notify("Wait for the current turn to finish first.", "warning");
					return;
				}
				// Antigravity's built-in /plan: it writes an implementation plan and
				// asks for approval before it executes.
				pi.sendUserMessage(`/plan ${task}`, { expandPromptTemplates: false });
				return;
			}
			if (command === "usage") {
				try {
					ctx.ui.notify(formatUsage(await fetchUsage()), "info");
				} catch (error) {
					ctx.ui.notify(
						`Could not read Antigravity usage: ${error instanceof Error ? error.message : String(error)}`,
						"warning",
					);
				}
				return;
			}
			if (command === "quota") {
				const metrics = (await runtime.snapshot()).metrics;
				ctx.ui.notify(formatMetrics(metrics), "info");
				return;
			}
			if (command === "qualify") {
				await runSetupWizard(ctx.ui, runtime);
				return;
			}
			if (command === "permissions" || command.startsWith("permissions ")) {
				let requested = command.slice("permissions".length).trim().replaceAll("-", "_");
				if (!requested) {
					const choices = [
						"yolo — allow commands and edits automatically (default)",
						"auto-edit — allow edits automatically; commands may ask",
						"default — ask before sensitive operations",
					];
					const selected = await ctx.ui.select("Antigravity permission mode", choices);
					if (!selected) return;
					requested = selected.split(" ", 1)[0]!.replaceAll("-", "_");
				}
				if (!isPermissionMode(requested)) {
					ctx.ui.notify(
						"Usage: /antigravity-acp permissions [default|auto-edit|yolo]",
						"warning",
					);
					return;
				}
				const mode: PermissionMode = requested;
				await runtime.setPermissionMode(mode);
				savePermissionMode(mode);
				ctx.ui.notify(
					mode === "yolo"
						? "Antigravity permission mode: yolo. Commands and edits may run without confirmation."
						: `Antigravity permission mode: ${permissionModeLabel(mode)}.`,
					mode === "yolo" ? "warning" : "info",
				);
				return;
			}
			const verbose = command === "doctor --verbose";
			if (command !== "doctor" && command !== "status" && !verbose) {
				ctx.ui.notify(
					"Usage: /antigravity-acp [setup|doctor|status|usage|quota|logout|account|qualify|permissions|sessions|plan]",
					"warning",
				);
				return;
			}
			let entry: string;
			try {
				entry = resolveAntigravityAcpLaunch().command;
			} catch (error) {
				entry = error instanceof Error ? error.message : String(error);
			}
			const snapshot = await runtime.snapshot(verbose);
			const auth = inspectAntigravityAuth();
			ctx.ui.notify(
				[
					`Antigravity ACP provider ${PACKAGE_VERSION} (ACP SDK ${ACP_SDK_VERSION}, protocol ${ACP_PROTOCOL_VERSION})`,
					`Antigravity CLI: ${entry}`,
					`Authentication: ${auth.status}${auth.authType ? ` (${auth.authType})` : ""}${auth.credentialStore ? ` [${auth.credentialStore}]` : ""}`,
					`Requested permission mode: ${permissionModeLabel(snapshot.permissionMode)}`,
					`Active bindings: ${snapshot.bindings}`,
					formatMetrics(snapshot.metrics),
					...snapshot.processes.flatMap((item) => [
						`• pid=${item.pid ?? "?"} generation=${item.generation} model=${item.modelId} confirmedMode=${item.confirmedPermissionMode} alive=${item.alive} restored=${item.restored} agent=${item.agentVersion ?? "?"} mcpHttp=${item.mcpHttp} context=${item.contextTokens ?? "?"} permission=${item.waitingForPermission} tools=${item.waitingForTools} ignoredStdoutNoise=${item.ignoredStdoutNoiseLines}`,
						`  omitted Pi tools: ${item.omittedTools.length ? item.omittedTools.map((tool) => `${tool.name} (${tool.reason})`).join("; ") : "none"}`,
						...(verbose && item.stderrTail ? [`  stderr (redacted): ${item.stderrTail}`] : []),
					]),
				].join("\n"),
				"info",
			);
		},
	};
	pi.registerCommand("antigravity-acp", commandDefinition);

	pi.on("session_start", async (event, ctx) => {
		runtime.nativeReplay = (sessionId) => sessionId === ctx.sessionManager.getSessionId()
			? nativeReplayBatches(ctx.sessionManager.getBranch())
			: undefined;
		const messages = {
			initial: "ACP 已等待首次响应 30 秒",
			stream: "ACP 已有 60 秒无新输出，仍在等待响应",
			work: "ACP 已等待工具或权限响应 60 秒",
			retrying: "ACP 输出流中断，agy 正在重试…",
			resuming: "ACP 连续断流，正在从已完成的步骤继续…",
			reconnecting: "ACP 正在重新连接…",
			restoring: "ACP 正在恢复上下文…",
		};
		let visible = false;
		runtime.onPromptStatus = (sessionId, phase) => {
			if (!ctx.hasUI || sessionId !== ctx.sessionManager.getSessionId() || (!phase && !visible)) return;
			visible = phase !== undefined;
			ctx.ui.setStatus("antigravity-acp", phase ? messages[phase] : undefined);
		};
		if (!historyPruned) {
			historyPruned = true;
			try {
				pruneAcpHistory(new AcpSessionStore().acpSessionIds());
			} catch {
				// History cleanup is housekeeping and must not interrupt Pi startup.
			}
		}
		if (event.reason !== "startup") {
			await runtime
				.releaseOtherIdleBindings(ctx.sessionManager.getSessionId(), `session ${event.reason}`)
				.catch(() => undefined);
		}
	});

	registerPostDreamLifecycle(pi, runtime);

	pi.on("session_shutdown", async () => {
		await runtime.close();
	});
}

function formatMetrics(metrics: {
	totals: {
		turns: number;
		input: number;
		output: number;
		reasoning: number;
		cacheRead: number;
		cacheWrite: number;
	};
	latestQuota?: { remaining?: number; limit?: number; resetAt?: string; tier?: string; model?: string };
	latestContext?: { used: number; size: number };
}): string {
	const totalTokens =
		metrics.totals.input +
		metrics.totals.output +
		metrics.totals.reasoning +
		metrics.totals.cacheRead +
		metrics.totals.cacheWrite;
	const quota = metrics.latestQuota;
	const context = metrics.latestContext;
	return [
		`Usage this process: turns=${metrics.totals.turns} tokens=${totalTokens} input=${metrics.totals.input} output=${metrics.totals.output} reasoning=${metrics.totals.reasoning} cacheRead=${metrics.totals.cacheRead}`,
		quota
			? `Latest quota: remaining=${quota.remaining ?? "unknown"}/${quota.limit ?? "unknown"} reset=${quota.resetAt ?? "unknown"} tier=${quota.tier ?? "unknown"} model=${quota.model ?? "unknown"}`
			: "Latest quota: not supplied by the Antigravity server",
		context
			? `Latest context: ${context.used}/${context.size} tokens (${((context.used / context.size) * 100).toFixed(1)}%)`
			: "Latest context: no usage_update received yet",
	].join("\n");
}
