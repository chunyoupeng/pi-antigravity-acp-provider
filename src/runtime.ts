import {
	type ContentBlock,
	type InitializeResponse,
	type PromptResponse,
	type RequestPermissionRequest,
	type RequestPermissionResponse,
	type SessionInfo,
	type SessionNotification,
} from "@agentclientprotocol/sdk";
import {
	collapseSystemMessages,
	getCurrentSystemPrompt,
	getCurrentTools,
	normalizeContext,
	type Context,
	type Model,
	type SimpleStreamOptions,
	type ToolResultMessage,
	type UserMessage,
} from "@earendil-works/pi-ai";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
	clearKeychainCredentials,
	inspectAntigravityAuth,
	type AgyCliAgent,
	type AntigravityAuthHealth,
} from "./acp/antigravity.js";
import {
	AntigravityAcpConnection,
	isPromptFirstEventTimeout,
	isSessionNewTimeout,
	type AntigravityConnectionOptions,
} from "./acp/connection.js";

/** session/new attempts per binding; each timed-out attempt respawns the Antigravity process. */
const SESSION_NEW_ATTEMPTS = 2;
import { DecisionLog, type DecisionFields } from "./acp/decision-log.js";
import { abortError, AntigravityAcpError, errorMessage } from "./acp/errors.js";
import { AcpSessionStore } from "./acp/session-store.js";
import { StreamRetries } from "./acp/stream-retries.js";
import { contextUsageInUse, HARNESS_BYTES_PER_TOKEN, transcriptCheckpoints, type TranscriptContextUsage } from "./acp/transcript-usage.js";
import { sessionModels, sessionModes, type AcpModelInfo, type AcpNewSessionResponse, type SessionState } from "./acp/session-state.js";
import {
	MANAGED_AUTH_MARKER,
	PERMISSION_RESULT_KIND,
	PERMISSION_TOOL_NAME,
} from "./constants.js";
export { MANAGED_AUTH_MARKER, PERMISSION_RESULT_KIND, PERMISSION_TOOL_NAME } from "./constants.js";
import { AcpToolTracker, type AcpToolActivity, mapSessionUpdate, toolActivityDetails } from "./acp/events.js";
import { HeadlessOAuthRelay, shouldUseHeadlessOAuth } from "./acp/headless-oauth.js";
import {
	NATIVE_REPLACED_PI_TOOLS,
	PiMcpBridge,
	piToolFingerprint,
	planToolProjection,
	type ToolOmission,
	type PiToolInvocation,
} from "./mcp/bridge.js";
import type { PermissionMode } from "./config.js";
import { MAX_TEXT_RESULT_BYTES, resolveAcpModelId, resolveAcpThinking } from "./models.js";
import { type PromptParts, CHUNKED_WRITE_RULE, buildPromptParts, currentSystemInstructions } from "./stream/context.js";
import { isNativeToolMirrorMessage, type NativeReplayBatch } from "./stream/native-tool-mirror.js";
import { PiEventWriter } from "./stream/pi-events.js";
import { contextUsage, usageFromPrompt, withContextUsage } from "./stream/usage.js";
import { RuntimeMetrics } from "./status.js";
import type { PromptWait } from "./acp/prompt-watchdog.js";

/** Release idle processes while keeping sessions.json for resume. */
export const DEFAULT_IDLE_CLOSE_MS = 3 * 60 * 60_000;
// Pi arms its three-hour dream timer after the provider finishes the turn.
// Allow time for local memory reads before the dream reuses this binding.
const DREAM_DISPATCH_GRACE_MS = 5_000;
/** Max silence before the first progress event on a reused live ACP process.
 * Without a keep-alive relay, proxies/NATs can half-close an idle upstream socket;
 * exceeding this deadline with zero events respawns a fresh process and retries once. */
export const DEFAULT_REUSED_FIRST_EVENT_TIMEOUT_MS = 30_000;
const PERMISSION_TIMEOUT_MS = 120_000;
const TOOL_BATCH_MS = 100;
/** Antigravity abandons an MCP call after 3 minutes and the model reads that
 * as a failure. A Pi tool still running before then is handed off instead:
 * the model ends its turn and gets the result as the next prompt. */
const TOOL_HANDOFF_MS = 150_000;

type AntigravityModel = Model<"antigravity-acp">;

interface PendingPermission {
	id: string;
	request: RequestPermissionRequest;
	resolve: (response: RequestPermissionResponse) => void;
	timer: ReturnType<typeof setTimeout>;
}

interface PendingPiTool {
	invocation: PiToolInvocation;
	/** Resolve the MCP request and release its bounded work-watchdog hold. */
	resolve: (result: CallToolResult) => void;
	/** Antigravity dropped the MCP request; Pi's result must go out as a prompt. */
	abandoned: boolean;
}

/** A Pi tool result that arrived after Antigravity abandoned its MCP call. */
interface LateResult {
	toolName: string;
	result: ToolResultMessage;
}

/** A concurrent session/prompt sent mid-turn to steer a running ACP turn. */
interface InFlightSteer {
	steerKey: string;
	prompt: ContentBlock[];
	abortController: AbortController;
	promise: Promise<PromptResponse>;
	failed: boolean;
	adopted: boolean;
}

interface Binding {
	key: string;
	cwd: string;
	connection: AntigravityAcpConnection;
	initialize: InitializeResponse;
	session: AcpNewSessionResponse;
	mode: PermissionMode;
	/** Wire mode ID confirmed by ACP (e.g. "yolo" on acp-server, "auto" on agy-cli). */
	wireMode: string;
	dangerouslySkipPermissions: boolean;
	instructionsFingerprint: string | undefined;
	needsReconstruction: boolean;
	modelId: string;
	messageCount: number;
	historyFingerprint: string;
	expectedAssistantFingerprint: string | undefined;
	pendingContextCount: number;
	pendingContextFingerprint: string;
	writer: PiEventWriter | undefined;
	permission: PendingPermission | undefined;
	pendingTools: Map<string, PendingPiTool>;
	lateResults: LateResult[];
	followUps: UserMessage[];
	/** True while an ACP prompt (or an unadopted steer handoff) is live on this binding. */
	promptActive: boolean;
	/** Concurrent session/prompt calls dispatched by live steering, awaiting adoption by Pi's next turn. */
	inFlightSteers: InFlightSteer[];
	/** Updates received during the handoff gap between a superseded prompt resolving and Pi's next writer attaching. */
	bufferedUpdates: SessionNotification[];
	/** Waiters paused until Pi attaches the next turn's writer after a steer handoff. */
	writerWaiters: Array<() => void>;
	toolBatchTimer: ReturnType<typeof setTimeout> | undefined;
	bridge: PiMcpBridge | undefined;
	toolFingerprint: string;
	omittedTools: ToolOmission[];
	toolTracker: AcpToolTracker;
	turnHadTool: boolean;
	/** A live steer changes the Pi writer, not agy's generator or its retry budget. */
	streamRetries?: StreamRetries | undefined;
	updateQueue: Promise<void>;
	turnCompletion: Promise<void> | undefined;
	abortRequested: boolean;
	/** True while silent context-replay batches are running ahead of the active prompt. */
	replayingContext: boolean;
	piSessionId: string | undefined;
	/** Owning Pi session ID for tool activity attribution, including ephemeral turns. */
	activitySessionId: string | undefined;
	restored: boolean;
	contextTokens: number | undefined;
	lastStepUsage: TranscriptContextUsage | undefined;
	/** Output tokens already accounted for by earlier Pi writers within the same ACP prompt. */
	turnOutputOffset: number;
	/** Harness checkpoints already in the transcript when this binding first saw it. */
	harnessCheckpoints: number | undefined;
	/** The harness replaced this session's history with its own summary. */
	harnessCheckpointed: boolean;
	/** Synthetic execution-error chunk emitted by the ACP server before ending a failed turn. */
	pendingErrorChunk: string | undefined;
	/** Most recent Pi context seen by this binding (initial prompt or continuation). */
	latestContext: Context | undefined;
	/** Auto-closes the idle ACP process while preserving sessions.json for resume. */
	idleTimer: ReturnType<typeof setTimeout> | undefined;
	/** Completed turns on this live ACP process (used to detect reused sockets that may have gone half-open). */
	completedTurns: number;
}

export interface PermissionView {
	id: string;
	title: string;
	options: Array<{ id: string; label: string; kind: string }>;
}

export interface ManualGoogleLoginInteraction {
	showAuthorizationUrl: (url: string, instructions: string) => void;
	promptForCallback: (signal: AbortSignal) => Promise<string>;
}

export interface PermissionToolResult {
	kind: typeof PERMISSION_RESULT_KIND;
	requestId: string;
	optionId?: string;
	cancelled: boolean;
}

export interface RuntimeSnapshot {
	bindings: number;
	permissionMode: PermissionMode;
	metrics: ReturnType<RuntimeMetrics["snapshot"]>;
	processes: Array<{
		key: string;
		pid?: number;
		generation: number;
		sessionId: string;
		modelId: string;
		confirmedPermissionMode: PermissionMode;
		omittedTools: ToolOmission[];
		alive: boolean;
		waitingForPermission: boolean;
		waitingForTools: number;
		agentVersion: string | undefined;
		mcpHttp: boolean;
		restored: boolean;
		contextTokens?: number;
		ignoredStdoutNoiseLines: number;
		stderrTail?: string;
	}>;
}

export type AntigravityConnectionFactory = (options: AntigravityConnectionOptions) => AntigravityAcpConnection;

export class AntigravityRuntime {
	nativeReplay?: (sessionId: string) => ReadonlyMap<number, NativeReplayBatch> | undefined;
	onPromptStatus?: (sessionId: string, phase: PromptWait | "reconnecting" | "restoring" | "retrying" | "resuming" | undefined) => void;
	private readonly bindings = new Map<string, Promise<Binding>>();
	private readonly resolvedBindings = new Set<Binding>();
	private disposed = false;
	private closePromise: Promise<void> | undefined;
	private bindingEpoch = 0;
	private readonly activeConnections = new Set<AntigravityAcpConnection>();
	private readonly queues = new Map<string, Promise<void>>();
	private modeChanges = Promise.resolve();

	private readonly connectionFactory: AntigravityConnectionFactory;
	private readonly ensureAgent: boolean;
	private readonly sessionStore: AcpSessionStore | undefined;
	private readonly decisions: DecisionLog | undefined;
	private readonly metrics = new RuntimeMetrics();
	private permissionMode: PermissionMode;

	constructor(
		connectionFactory?: AntigravityConnectionFactory,
		permissionMode: PermissionMode = "yolo",
		sessionStore?: AcpSessionStore,
		private readonly onToolActivity?: (activity: AcpToolActivity) => void,
		private readonly toolHandoffMs = TOOL_HANDOFF_MS,
		decisionLog?: DecisionLog,
		/** Which agy custom agent every spawned process runs; narrow its native tools to keep the model off shell/writes. */
		private readonly agent?: AgyCliAgent,
		/** Automatically close idle persistent bindings after this many ms (0 disables). */
		private readonly idleCloseMs = DEFAULT_IDLE_CLOSE_MS + DREAM_DISPATCH_GRACE_MS,
		/** Max silence before the first event on a reused ACP process before auto-respawn retry (0 disables). */
		private readonly reusedFirstEventTimeoutMs = DEFAULT_REUSED_FIRST_EVENT_TIMEOUT_MS,
	) {
		this.connectionFactory = connectionFactory ?? ((options) => new AntigravityAcpConnection(options));
		this.ensureAgent = connectionFactory === undefined;
		this.permissionMode = permissionMode;
		this.sessionStore = sessionStore ?? (this.ensureAgent ? new AcpSessionStore() : undefined);
		this.decisions = decisionLog ?? (this.ensureAgent ? new DecisionLog() : undefined);
	}

	stream(model: AntigravityModel, context: Context, options: SimpleStreamOptions = {}): PiEventWriter {
		const writer = new PiEventWriter(model, options);
		// ACP has no mid-conversation system-message API. Replay Pi's prompt/tool
		// deltas into a checkpoint; its fingerprint invalidates stale warm sessions.
		try {
			const transcript = collapseSystemMessages(normalizeContext(context));
			const resolvedContext: Context = {
				messages: transcript.messages,
				systemPrompt: getCurrentSystemPrompt(transcript.messages),
				tools: getCurrentTools(transcript.messages),
			};
			currentSystemInstructions(resolvedContext);
			void this.runQueued(model, resolvedContext, options, writer).catch((error: unknown) => {
				writer.fail(error, options.signal?.aborted === true || isAbort(error));
			});
		} catch (error) {
			writer.fail(error, options.signal?.aborted === true || isAbort(error));
		}
		return writer;
	}

	async discoverModels(apiKey: string | undefined, signal?: AbortSignal): Promise<AcpModelInfo[]> {
		this.assertActive();
		const epoch = this.bindingEpoch;
		const cwd = process.cwd();
		const connection = this.createConnection({ cwd, dangerouslySkipPermissions: this.permissionMode === "yolo" });
		try {
			const initialize = await connection.initialize(signal);
			this.assertEpoch(epoch);
			await authenticateForCredential(connection, initialize, apiKey, signal);
			this.assertEpoch(epoch);
			const session = await connection.newSession(cwd, signal);
			this.assertEpoch(epoch);
			return sessionModels(session)?.availableModels ?? [];
		} finally {
			await connection.close();
		}
	}

	/** Only a parked prompt would consume this message without sending it to ACP. */
	deferSteering(piSessionId: string, message: UserMessage): void {
		for (const binding of this.resolvedBindings) {
			if (binding.activitySessionId !== piSessionId || !(binding.permission || binding.pendingTools.size)) continue;
			binding.followUps.push(message);
			return;
		}
	}

	/** Whether an active, non-parked ACP prompt can accept a live concurrent steer right now. */
	canSteer(piSessionId: string): boolean {
		return !this.disposed && Boolean(piSessionId) && this.findSteerableBinding(piSessionId) !== undefined;
	}

	/**
	 * Dispatch a concurrent `session/prompt` to steer an active ACP turn in place.
	 * Returns true if the steer was accepted (caller should let Pi queue it in `agent.steer`);
	 * returns false when no active non-parked ACP prompt is running (caller should fall back to `followUp`).
	 */
	steer(piSessionId: string, message: UserMessage): boolean {
		if (this.disposed || !piSessionId) return false;
		const binding = this.findSteerableBinding(piSessionId);
		if (!binding) return false;
		let prompt: ContentBlock[];
		try {
			prompt = adaptPromptToCapabilities(buildPromptParts({ messages: [message] }, false, 0), binding.initialize).prompt;
		} catch {
			return false;
		}
		const abortController = new AbortController();
		const steer: InFlightSteer = {
			steerKey: steerMessageKey(message),
			prompt,
			abortController,
			promise: undefined as unknown as Promise<PromptResponse>,
			failed: false,
			adopted: false,
		};
		steer.promise = new Promise<PromptResponse>((resolve, reject) => {
			// Defer wire dispatch one tick so Pi synchronously queues the message in agent.steer
			// before the server can resolve the superseded prompt.
			setImmediate(() => {
				if (abortController.signal.aborted || this.disposed || !this.resolvedBindings.has(binding)) {
					reject(abortError());
					return;
				}
				this.decide(binding, "steer", {
					bytes: Buffer.byteLength(JSON.stringify(prompt), "utf8"),
					inFlight: binding.inFlightSteers.length,
				});
				binding.connection
					.prompt({ sessionId: binding.session.sessionId, prompt }, abortController.signal, { allowConcurrent: true, returnCancelled: true })
					.then(resolve, reject);
			});
		});
		// Keep rejections observed before Pi's next turn adopts this steer; mark failures for graceful fallback.
		steer.promise.then(
			() => undefined,
			() => {
				steer.failed = true;
				wakeWriterWaiters(binding);
			},
		);
		binding.inFlightSteers.push(steer);
		return true;
	}

	/** Cancel any unadopted live steers if Pi's agent loop ended without starting their turn (e.g. Esc cleared queue). */
	cancelUnadoptedSteers(piSessionId: string): void {
		if (!piSessionId) return;
		for (const binding of this.resolvedBindings) {
			if (binding.activitySessionId !== piSessionId) continue;
			const hadUnadopted = hasUnadoptedSteer(binding);
			if (hadUnadopted) {
				abortInFlightSteers(binding);
				void binding.connection.cancel(binding.session.sessionId).catch(() => undefined);
				binding.needsReconstruction = true;
				if (binding.piSessionId) this.sessionStore?.remove(binding.piSessionId);
				if (!binding.turnCompletion && this.resolvedBindings.has(binding) && binding.connection.process.alive) {
					this.armIdleClose(binding);
				}
			} else if (binding.inFlightSteers.length > 0) {
				binding.inFlightSteers = [];
			}
			return;
		}
	}

	private findSteerableBinding(piSessionId: string): Binding | undefined {
		for (const binding of this.resolvedBindings) {
			if (binding.activitySessionId !== piSessionId) continue;
			if (
				!binding.promptActive ||
				binding.replayingContext ||
				binding.abortRequested ||
				binding.permission !== undefined ||
				binding.pendingTools.size > 0 ||
				!binding.connection.process.alive
			) {
				return undefined;
			}
			return binding;
		}
		return undefined;
	}

	/** Closes an idle persistent binding's ACP process. Preserves the saved session
	 * record for future resume unless `options.removeSaved` is true (e.g. after compaction). */
	async releaseIdleBinding(
		piSessionId: string,
		reason = "idle",
		options: { removeSaved?: boolean } = {},
	): Promise<boolean> {
		if (this.disposed || !piSessionId) return false;
		const removeSaved = options.removeSaved ?? false;
		const key = `sid:${piSessionId}`;
		const pending = this.bindings.get(key);
		if (!pending) {
			if (removeSaved) this.sessionStore?.remove(piSessionId);
			return false;
		}
		const binding = await pending.catch(() => undefined);
		if (!binding || !this.resolvedBindings.has(binding)) {
			if (removeSaved) this.sessionStore?.remove(piSessionId);
			return false;
		}
		if (binding.turnCompletion || binding.permission || binding.pendingTools.size > 0 || hasUnadoptedSteer(binding)) return false;
		await this.dropBinding(key, binding, reason, removeSaved);
		return true;
	}

	/** Closes all idle persistent bindings except `keepPiSessionId`, preserving saved sessions for resume. */
	async releaseOtherIdleBindings(keepPiSessionId?: string, reason = "session switched"): Promise<number> {
		if (this.disposed) return 0;
		const keepKey = keepPiSessionId ? `sid:${keepPiSessionId}` : undefined;
		let released = 0;
		for (const [key, pending] of [...this.bindings.entries()]) {
			if (!key.startsWith("sid:") || key === keepKey) continue;
			const binding = await pending.catch(() => undefined);
			if (!binding || !this.resolvedBindings.has(binding)) continue;
			if (binding.turnCompletion || binding.permission || binding.pendingTools.size > 0 || hasUnadoptedSteer(binding)) continue;
			await this.dropBinding(key, binding, reason, false);
			released += 1;
		}
		return released;
	}

	async loginGoogle(
		signal?: AbortSignal,
		onProgress?: (message: string) => void,
		manualInteraction?: ManualGoogleLoginInteraction,
	): Promise<void> {
		this.assertActive();
		const epoch = this.bindingEpoch;
		const useManualOAuth = manualInteraction !== undefined && shouldUseHeadlessOAuth();
		const relay = useManualOAuth ? new HeadlessOAuthRelay() : undefined;
		const connection = this.createConnection({
			cwd: process.cwd(),
			...(relay ? { env: relay.env } : {}),
		});
		try {
			const initialize = await connection.initialize(signal);
			this.assertEpoch(epoch);
			const method = initialize.authMethods?.find((candidate) =>
				/log\s*in\s+with\s+google|google\s+account|oauth-personal/iu.test(
					`${candidate.id} ${candidate.name}`,
				),
			);
			if (!method) throw new AntigravityAcpError("auth", "Antigravity ACP did not advertise Google login");
			const authentication = connection.authenticate(
				{ methodId: method.id },
				signal,
				relay ? 10 * 60_000 : undefined,
			);
			void authentication.catch(() => undefined);
			if (relay && manualInteraction) {
				const captured = await raceAuthentication(relay.waitForAuthorization(signal), authentication);
				if (captured.authenticated) {
					onProgress?.("Antigravity reused the saved Google login.");
				} else {
					const instructions =
						"Open this URL in a browser on your local machine. After Google redirects to localhost, the page may fail to load; copy the complete localhost URL from the browser address bar and paste it below.";
					manualInteraction.showAuthorizationUrl(captured.value.url, instructions);
					const promptController = new AbortController();
					let entered: Awaited<ReturnType<typeof raceAuthentication<string>>>;
					try {
						entered = await raceAuthentication(
							manualInteraction.promptForCallback(promptController.signal),
							authentication,
						);
					} catch (error) {
						promptController.abort();
						throw error;
					}
					if (entered.authenticated) {
						promptController.abort();
					} else {
						await relay.forwardCallback(entered.value, captured.value, signal);
					}
				}
			}
			await authentication;
			this.assertEpoch(epoch);
			await connection.newSession(process.cwd(), signal);
			this.assertEpoch(epoch);
		} finally {
			relay?.dispose();
			await connection.close();
		}
	}

	async verifyApiKey(
		apiKey: string,
		signal?: AbortSignal,
		onProgress?: (message: string) => void,
	): Promise<void> {
		this.assertActive();
		const epoch = this.bindingEpoch;
		void onProgress;
		const connection = this.createConnection({ cwd: process.cwd() });
		try {
			const initialize = await connection.initialize(signal);
			this.assertEpoch(epoch);
			await authenticateForCredential(connection, initialize, apiKey, signal);
			this.assertEpoch(epoch);
			await connection.newSession(process.cwd(), signal);
			this.assertEpoch(epoch);
		} finally {
			await connection.close();
		}
	}

	async authHealth(apiKey?: string): Promise<AntigravityAuthHealth & { networkValid?: boolean; error?: string }> {
		const local = inspectAntigravityAuth();
		try {
			await this.discoverModels(apiKey ?? (hasUsableLocalAuth(local) ? MANAGED_AUTH_MARKER : undefined));
			return { ...local, networkValid: true };
		} catch (error) {
			return { ...local, networkValid: false, error: errorMessage(error) };
		}
	}

	/** Signs out through the server's ACP `logout` (which also clears Keychain
	 * tokens), then removes local state. Returns whether the server did it. */
	async logout(signal?: AbortSignal): Promise<{ server: boolean }> {
		this.assertActive();
		await this.closeBindings();
		this.sessionStore?.clear();
		let server = false;
		try {
			const connection = this.createConnection({ cwd: process.cwd() });
			try {
				const initialize = await connection.initialize(signal);
				if (initialize.agentCapabilities?.auth?.logout) {
					await connection.logout(signal);
					server = true;
				}
			} finally {
				await connection.close();
			}
		} catch {
			// A missing or broken runtime still gets the local cleanup below.
		}
		// Never touch real credentials from an injected (test) connection.
		if (this.ensureAgent) {
			clearKeychainCredentials();
		}
		return { server };
	}

	async listSessions(cwd = process.cwd(), signal?: AbortSignal): Promise<SessionInfo[]> {
		this.assertActive();
		const connection = this.createConnection({ cwd });
		try {
			const initialize = await connection.initialize(signal);
			if (!initialize.agentCapabilities?.sessionCapabilities?.list) {
				throw new AntigravityAcpError("protocol", "This Antigravity ACP runtime does not support session/list");
			}
			return (await connection.listSessions(cwd, signal)).sessions;
		} finally {
			await connection.close();
		}
	}

	/** Binds a Pi session to an existing Antigravity session. The next turn
	 * resumes it and sends Pi's history as reconstruction context. */
	async attachSession(piSessionId: string, acpSessionId: string, cwd = process.cwd()): Promise<void> {
		this.assertActive();
		if (!this.sessionStore) throw new AntigravityAcpError("invalid_input", "Antigravity session persistence is disabled");
		const key = `sid:${piSessionId}`;
		const binding = await this.bindings.get(key)?.catch(() => undefined);
		if (binding) {
			if (binding.turnCompletion || binding.permission || binding.pendingTools.size > 0) {
				throw new AntigravityAcpError("invalid_input", "Wait for the current Antigravity turn to finish first");
			}
			await this.dropBinding(key, binding, "attached another session");
		}
		this.sessionStore.save({
			piSessionId,
			acpSessionId,
			acpModelId: "",
			cwd,
			messageCount: 0,
			historyFingerprint: messagesFingerprint([]),
			lastActive: Date.now(),
		});
	}

	setPermissionMode(mode: PermissionMode): Promise<void> {
		const change = this.modeChanges.then(async () => {
			this.assertActive();
			this.permissionMode = mode;
			const skipPermissions = mode === "yolo";
			await Promise.all([...this.resolvedBindings].map(async (binding) => {
				const wireMode = resolveWireMode(binding.connection.getSessionState(binding.session.sessionId), mode);
				const flagChanged = this.ensureAgent && binding.dangerouslySkipPermissions !== skipPermissions;
				if (!flagChanged && binding.mode === mode && wireMode !== undefined && this.confirmedMode(binding) === wireMode) {
					binding.wireMode = wireMode;
					return;
				}
				// Never change policy under an executing turn or leave an unsupported session alive.
				if (!flagChanged && !binding.turnCompletion && !hasUnadoptedSteer(binding) && wireMode !== undefined) {
					try {
						await binding.connection.setMode(binding.session.sessionId, wireMode);
						if (this.confirmedMode(binding) === wireMode) {
							binding.mode = mode;
							binding.wireMode = wireMode;
							return;
						}
					} catch { /* Close below; the next turn must negotiate again. */ }
				}
				await this.invalidateBinding(binding, "permission mode changed");
			}));
		});
		this.modeChanges = change.catch(() => undefined);
		return change;
	}

	getPermission(requestId: string): PermissionView | undefined {
		for (const binding of this.resolvedBindings) {
			if (binding.permission?.id === requestId) return permissionView(binding.permission);
		}
		return undefined;
	}

	async snapshot(includeStderr = false): Promise<RuntimeSnapshot> {
		const entries = [...this.bindings.entries()];
		const processes = await Promise.all(
			entries.map(async ([key, pending]) => {
				const binding = await pending;
				const pid = binding.connection.process.pid;
				return {
					key,
					...(pid === undefined ? {} : { pid }),
					generation: binding.connection.process.generation,
					sessionId: binding.session.sessionId,
					modelId: binding.modelId,
					confirmedPermissionMode: binding.mode,
					omittedTools: binding.omittedTools,
					alive: binding.connection.process.alive,
					waitingForPermission: binding.permission !== undefined,
					waitingForTools: binding.pendingTools.size,
					agentVersion: binding.initialize.agentInfo?.version,
					mcpHttp: binding.initialize.agentCapabilities?.mcpCapabilities?.http === true,
					restored: binding.restored,
					...(binding.contextTokens === undefined ? {} : { contextTokens: binding.contextTokens }),
					ignoredStdoutNoiseLines: binding.connection.process.ignoredStdoutNoiseLines,
					...(includeStderr ? { stderrTail: binding.connection.process.stderrTail } : {}),
				};
			}),
		);
		return {
			bindings: processes.length,
			permissionMode: this.permissionMode,
			metrics: this.metrics.snapshot(),
			processes,
		};
	}

	close(): Promise<void> {
		this.disposed = true;
		return this.closePromise ??= this.closeBindings();
	}

	private async closeBindings(): Promise<void> {
		this.bindingEpoch += 1;
		const pending = [...this.bindings.values()];
		this.bindings.clear();
		for (const binding of this.resolvedBindings) {
			clearIdleClose(binding);
			abortInFlightSteers(binding);
			cancelPermission(binding);
			cancelPiTools(binding, "Provider shut down before Pi returned the tool result");
		}
		this.resolvedBindings.clear();
		// Includes authentication/discovery and sessions still initializing, not just warm bindings.
		await Promise.allSettled([...this.activeConnections].map((connection) => connection.close()));
		await Promise.allSettled(
			pending.map(async (binding) => {
				const value = await binding;
				await Promise.allSettled([
					value.connection.close(),
					value.bridge?.close() ?? Promise.resolve(),
				]);
			}),
		);
	}

	private async runQueued(
		model: AntigravityModel,
		context: Context,
		options: SimpleStreamOptions,
		writer: PiEventWriter,
	): Promise<void> {
		this.assertActive();
		const epoch = this.bindingEpoch;
		await this.modeChanges;
		this.assertEpoch(epoch);
		const persistent = Boolean(options.sessionId) && options.cacheRetention !== "none";
		const key = persistent
			? `sid:${options.sessionId}`
			: (this.findContinuationKey(context) ?? `ephemeral:${crypto.randomUUID()}`);
		const tools = getCurrentTools(normalizeContext(context).messages);
		const acpModelId = resolveAcpModelId(model, options.reasoning);
		let binding = await this.getBinding(key, model, acpModelId, options.apiKey, writer, tools, options.signal, options.sessionId);
		clearIdleClose(binding);
		await this.modeChanges;
		this.assertEpoch(epoch);
		// Check before continuation early returns as well as before fresh prompts.
		if (binding.mode !== this.permissionMode || this.confirmedMode(binding) !== binding.wireMode ||
			binding.toolFingerprint !== piToolFingerprint(tools)) {
			await this.invalidateBinding(binding, "permission mode or tools changed");
			binding = await this.getBinding(key, model, acpModelId, options.apiKey, writer, tools, options.signal, options.sessionId);
		}

		// Pi compacted (or otherwise rewrote) the history this session holds while
		// the prompt waited on Pi, or the harness replaced it with its own summary.
		// Resuming would keep Antigravity's version, so the turn restarts in a
		// fresh session built from Pi's context.
		const diverged = (binding.permission !== undefined || binding.pendingTools.size > 0) &&
			(binding.harnessCheckpointed || contextDiverged(binding, context));

		// A permission tool result resumes the still-running ACP prompt rather than
		// starting a second Antigravity turn.
		if (binding.permission) {
			const pending = binding.permission;
			const result = findPermissionResult(context, pending.id);
			if (!result || diverged) {
				cancelPermission(binding);
				await this.dropBinding(key, binding, diverged ? "history diverged" : "permission left unanswered", diverged);
				binding = await this.getBinding(key, model, acpModelId, options.apiKey, writer, tools, options.signal, options.sessionId);
			} else {
				binding.turnOutputOffset += binding.writer?.message.usage.output ?? 0;
				attachWriter(binding, writer);
				this.noteContinuationInstructions(binding, context);
				binding.pendingContextCount = context.messages.length;
				binding.pendingContextFingerprint = messagesFingerprint(context.messages);
				binding.latestContext = context;
				binding.permission = undefined;
				clearTimeout(pending.timer);
				if (
					!result.cancelled &&
					result.optionId &&
					pending.request.options.some((option) => option.optionId === result.optionId)
				) {
					pending.resolve({ outcome: { outcome: "selected", optionId: result.optionId } });
				} else {
					pending.resolve({ outcome: { outcome: "cancelled" } });
				}
				await this.awaitContinuation(binding, writer, options.signal);
				return;
			}
		}

		if (binding.pendingTools.size > 0) {
			const results = [...binding.pendingTools.values()].map((pending) => ({
				pending,
				message: findToolResult(context, pending.invocation.id, pending.invocation.name),
			}));
			if (diverged || results.some((result) => result.message === undefined)) {
				cancelPiTools(binding, diverged
					? "Antigravity restarts from Pi's context"
					: "Pi continued without returning every requested tool result");
				await this.dropBinding(key, binding, diverged ? "history diverged" : "tool results missing", diverged);
				binding = await this.getBinding(key, model, acpModelId, options.apiKey, writer, tools, options.signal, options.sessionId);
			} else {
				binding.turnOutputOffset += binding.writer?.message.usage.output ?? 0;
				attachWriter(binding, writer);
				this.noteContinuationInstructions(binding, context);
				binding.pendingContextCount = context.messages.length;
				binding.pendingContextFingerprint = messagesFingerprint(context.messages);
				binding.latestContext = context;
				for (const { pending, message } of results) {
					binding.pendingTools.delete(pending.invocation.id);
					const result = message as ToolResultMessage;
					if (pending.abandoned) binding.lateResults.push({ toolName: pending.invocation.name, result });
					else pending.resolve(toMcpToolResult(result));
				}
				await this.awaitContinuation(binding, writer, options.signal);
				return;
			}
		}

		const previous = this.queues.get(key) ?? Promise.resolve();
		let release!: () => void;
		const queue = new Promise<void>((resolve) => { release = resolve; });
		this.queues.set(key, queue);
		await previous;

		let completeTurn: (() => void) | undefined;
		let onTurnAbort: (() => void) | undefined;
		try {
			await this.modeChanges;
			this.assertEpoch(epoch);
			// A queued caller may hold an obsolete binding after shutdown/mode changes.
			binding = await this.getBinding(key, model, acpModelId, options.apiKey, writer, tools, options.signal, options.sessionId);
			clearIdleClose(binding);
			const stale = this.staleReason(binding, context, tools);
			if (stale) {
				await this.dropBinding(key, binding, stale, true);
				binding = await this.getBinding(key, model, acpModelId, options.apiKey, writer, tools, options.signal, options.sessionId);
			}

			if (binding.modelId !== acpModelId) {
				try {
					await binding.connection.setModel(binding.session.sessionId, acpModelId, options.signal, resolveAcpThinking(model, acpModelId));
					binding.modelId = acpModelId;
				} catch (error) {
					// A split selection can change the base before effort fails. Neither
					// the warm cache nor its saved session is trustworthy after failure.
					await this.invalidateBinding(binding, "model selection failed");
					throw error;
				}
			}

			const fresh = binding.messageCount === 0;
			let unseenStart = binding.messageCount;
			const expected = context.messages[unseenStart];
			if (
				!fresh &&
				expected?.role === "assistant" &&
				binding.expectedAssistantFingerprint === messageFingerprint(expected)
			) {
				unseenStart += 1;
				while (isNativeToolMirrorMessage(context.messages[unseenStart])) {
					unseenStart += 1;
				}
			}

			// Drop any concurrent steer attempts already adopted or rejected so normal prompting sends them.
			binding.inFlightSteers = binding.inFlightSteers.filter((steer) => !steer.adopted && !steer.failed);
			let adoptedSteer: InFlightSteer | undefined;
			let extraSteerFollowUps: UserMessage[] = [];
			if (binding.inFlightSteers.length > 0) {
				const match = fresh ? undefined : matchInFlightSteers(binding.inFlightSteers, context.messages.slice(unseenStart));
				if (match) {
					const consumed = binding.inFlightSteers.splice(0, match.matched);
					for (const steer of consumed) steer.adopted = true;
					adoptedSteer = consumed.at(-1);
					extraSteerFollowUps = match.extraUsers;
				} else {
					// Antigravity already received a steer that does not match Pi's history; rebuild cleanly.
					abortInFlightSteers(binding);
					await this.dropBinding(key, binding, "steer diverged", true);
					binding = await this.getBinding(key, model, acpModelId, options.apiKey, writer, tools, options.signal, options.sessionId);
					if (binding.modelId !== acpModelId) {
						try {
							await binding.connection.setModel(binding.session.sessionId, acpModelId, options.signal, resolveAcpThinking(model, acpModelId));
							binding.modelId = acpModelId;
						} catch (error) {
							await this.invalidateBinding(binding, "model selection failed");
							throw error;
						}
					}
				}
			}

			const rebuild = (history: Context) => {
				const batches = options.sessionId && history.messages.some(isNativeToolMirrorMessage)
					? this.nativeReplay?.(options.sessionId)
					: undefined;
				const bytes = Math.floor((model.contextWindow - model.maxTokens) * HARNESS_BYTES_PER_TOKEN);
				return buildPromptParts(history, true, 0, batches?.size ? { batches, bytes } : undefined);
			};
			const effectiveFresh = binding.messageCount === 0;
			let parts = adoptedSteer
				? { warmupPrompts: [], prompt: [], messageCount: context.messages.length }
				: adaptPromptToCapabilities(
					effectiveFresh ? rebuild(context) : buildPromptParts(context, false, unseenStart),
					binding.initialize,
				);
			await this.modeChanges;
			this.assertEpoch(epoch);
			if (binding.mode !== this.permissionMode || this.confirmedMode(binding) !== binding.wireMode || !binding.connection.process.alive) {
				await this.invalidateBinding(binding, "permission mode changed or process exited before prompting");
				throw new AntigravityAcpError("protocol", "Permission mode changed before prompting; retry the turn");
			}
			binding.turnOutputOffset = 0;
			attachWriter(binding, writer);
			binding.instructionsFingerprint = instructionFingerprint(context);
			binding.needsReconstruction = false;
			binding.pendingContextCount = context.messages.length;
			binding.pendingContextFingerprint = messagesFingerprint(context.messages);
			binding.latestContext = context;
			binding.pendingErrorChunk = undefined as string | undefined;
			binding.turnCompletion = new Promise<void>((resolve) => {
				completeTurn = resolve;
			});
			if (options.signal) {
				const promptBinding = binding;
				const steerAbort = adoptedSteer?.abortController;
				onTurnAbort = () => {
					abortTurn(promptBinding);
					steerAbort?.abort();
				};
				options.signal.addEventListener("abort", onTurnAbort, { once: true });
				if (options.signal.aborted) onTurnAbort();
			}
			if (!adoptedSteer) {
				binding.toolTracker.clear();
				binding.turnHadTool = false;
				binding.streamRetries = undefined;
			}
			binding.lateResults = [];
			if (extraSteerFollowUps.length > 0) binding.followUps.push(...extraSteerFollowUps);
			binding.updateQueue = Promise.resolve();
			if (adoptedSteer) {
				const buffered = binding.bufferedUpdates.splice(0);
				for (const notification of buffered) {
					void this.consumeUpdate(binding, notification);
				}
				wakeWriterWaiters(binding);
			}
			// The saved record describes the session only between prompts. A turn that
			// dies midway leaves steps in Antigravity that Pi's history repeats, so the
			// next binding must start fresh rather than resume and replay it.
			if (binding.piSessionId) this.sessionStore?.remove(binding.piSessionId);
			binding.promptActive = true;
			const firstEventTimeoutMs =
				!effectiveFresh && !adoptedSteer && binding.completedTurns > 0 && this.reusedFirstEventTimeoutMs > 0
					? this.reusedFirstEventTimeoutMs
					: undefined;
			let retriedFresh = false;
			const canRetry = (activeWriter: PiEventWriter) =>
				!retriedFresh && !binding.turnHadTool && binding.pendingTools.size === 0 && !binding.permission &&
				activeWriter.message.content.length === 0 && !activeWriter.finished &&
				!binding.abortRequested && !options.signal?.aborted;
			let pendingPrompt: () => Promise<PromptResponse> = adoptedSteer
				? () => adoptedSteer.promise
				: () =>
					this.sendBatchedPrompt(
						binding,
						parts,
						{
							fresh: effectiveFresh,
							from: effectiveFresh ? 0 : unseenStart,
							to: context.messages.length,
							...(firstEventTimeoutMs !== undefined ? { firstEventTimeoutMs } : {}),
						},
						options.signal,
					);
			const restartFreshForRetry = async (
				activeWriter: PiEventWriter,
				retryContext: Context,
				dropReason: string,
			): Promise<void> => {
				if (onTurnAbort) {
					options.signal?.removeEventListener("abort", onTurnAbort);
					onTurnAbort = undefined;
				}
				if (binding.piSessionId) this.onPromptStatus?.(binding.piSessionId, "reconnecting");
				const sharedTurnCompletion: Promise<void> | undefined = binding.turnCompletion;
				await this.dropBinding(key, binding, dropReason, true);
				retriedFresh = true;
				binding = await this.getBinding(key, model, acpModelId, options.apiKey, activeWriter, tools, options.signal, options.sessionId);
				if (binding.modelId !== acpModelId) {
					try {
						await binding.connection.setModel(
							binding.session.sessionId,
							acpModelId,
							options.signal,
							resolveAcpThinking(model, acpModelId),
						);
						binding.modelId = acpModelId;
					} catch (error) {
						await this.invalidateBinding(binding, "model selection failed on retry");
						throw error;
					}
				}
				binding.turnOutputOffset = 0;
				if (binding.piSessionId) this.onPromptStatus?.(binding.piSessionId, "restoring");
				activeWriter.resetOutputTracking();
				attachWriter(binding, activeWriter);
				parts = adaptPromptToCapabilities(
					rebuild(retryContext),
					binding.initialize,
				);
				await this.modeChanges;
				this.assertEpoch(epoch);
				if (
					binding.mode !== this.permissionMode ||
					this.confirmedMode(binding) !== binding.wireMode ||
					!binding.connection.process.alive
				) {
					await this.invalidateBinding(binding, "permission mode changed or process exited before prompting");
					throw new AntigravityAcpError("protocol", "Permission mode changed before prompting; retry the turn");
				}
				binding.instructionsFingerprint = instructionFingerprint(retryContext);
				binding.needsReconstruction = false;
				binding.pendingContextCount = retryContext.messages.length;
				binding.pendingContextFingerprint = messagesFingerprint(retryContext.messages);
				binding.latestContext = retryContext;
				binding.pendingErrorChunk = undefined;
				binding.turnCompletion = sharedTurnCompletion;
				if (options.signal) {
					const promptBinding = binding;
					onTurnAbort = () => abortTurn(promptBinding);
					options.signal.addEventListener("abort", onTurnAbort, { once: true });
					if (options.signal.aborted) onTurnAbort();
				}
				binding.toolTracker.clear();
				binding.lateResults = [];
				binding.updateQueue = Promise.resolve();
				binding.promptActive = true;
				if (binding.piSessionId) this.sessionStore?.remove(binding.piSessionId);
				pendingPrompt = () =>
					this.sendBatchedPrompt(
						binding,
						parts,
						{ fresh: true, from: 0, to: retryContext.messages.length, retry: true },
						options.signal,
					);
			};
			let response: PromptResponse;
			for (;;) {
				try {
					const result = await this.watchPrompt(binding, pendingPrompt);
					if (!result) {
						await binding.updateQueue;
						if (binding.abortRequested || options.signal?.aborted) throw abortError();
						if (!binding.streamRetries?.interrupted || binding.streamRetries.resumed || binding.pendingTools.size || binding.permission) {
							binding.needsReconstruction = true;
							throw new AntigravityAcpError("protocol", "Repeated ACP stream interruptions. Check completed work before continuing or switch models.");
						}
						binding.streamRetries.resumed = true;
						binding.streamRetries.reset();
						binding.pendingErrorChunk = undefined;
						binding.writer?.endBlock();
						binding.promptActive = true;
						if (binding.piSessionId) this.onPromptStatus?.(binding.piSessionId, "resuming");
						// A steer can be accepted by ACP but still queued behind the interrupted generation.
						const prompt: ContentBlock[] = [
							...(adoptedSteer?.prompt ?? []),
							{ type: "text", text: "The output stream was interrupted. Continue the latest user request in this session only. Verify existing progress first; never repeat completed actions. If the outcome of a side effect is unclear, stop and ask. Keep responses short. " + CHUNKED_WRITE_RULE },
						];
						this.decide(binding, "stream_resume");
						pendingPrompt = () => binding.connection.prompt({ sessionId: binding.session.sessionId, prompt }, options.signal, { returnCancelled: true });
						continue;
					}
					response = result;
				} catch (error) {
					await binding.updateQueue;
					if (!isPromptFirstEventTimeout(error)) throw error;
					const activeWriter = binding.writer ?? writer;
					const retryContext: Context = binding.latestContext ?? context;
					const retry = canRetry(activeWriter);
					this.decide(binding, "first_event_stall", { error: errorMessage(error), retry });
					if (!retry) throw error;
					await restartFreshForRetry(activeWriter, retryContext, "reused session stalled before first event");
					continue;
				}
				// ACP dispatches notifications independently of the prompt response.
				// Drain ordered async observers before closing the Pi content stream.
				// Nothing below awaits, so a continuation cannot queue work unseen.
				await binding.updateQueue;
				const pendingErrorChunk = binding.pendingErrorChunk;
				if (pendingErrorChunk !== undefined) {
					const executionError = pendingErrorChunk.trim();
					binding.pendingErrorChunk = undefined;
					const activeWriter = binding.writer ?? writer;
					const retryContext: Context = binding.latestContext ?? context;
					const retry = canRetry(activeWriter);
					this.decide(binding, "execution_error", { error: executionError, retry });
					if (!retry) {
						if (onTurnAbort) {
							options.signal?.removeEventListener("abort", onTurnAbort);
							onTurnAbort = undefined;
						}
						await this.dropBinding(key, binding, "agent execution error", true);
						binding.writer = activeWriter;
						throw new AntigravityAcpError("protocol", executionError);
					}
					await restartFreshForRetry(activeWriter, retryContext, "agent execution error");
					continue;
				}
				if (response.stopReason !== "end_turn" || binding.abortRequested) break;
				if (binding.lateResults.length > 0) {
					this.decide(binding, "prompt", { lateResults: binding.lateResults.length });
					const prompt = followUpPrompt(binding.lateResults.splice(0));
					pendingPrompt = () => binding.connection.prompt({ sessionId: binding.session.sessionId, prompt }, options.signal);
				} else {
					const message = binding.followUps.shift();
					if (!message) break;
					const followUp = adaptPromptToCapabilities(buildPromptParts({ messages: [message] }, false, 0), binding.initialize);
					binding.writer?.endBlock();
					pendingPrompt = () => this.sendBatchedPrompt(binding, followUp, { fresh: false, from: 0, to: 1 }, options.signal);
				}
				this.metrics.record(response, usageFromPrompt(response));
				binding.turnOutputOffset = 0;
			}
			if (onTurnAbort) options.signal?.removeEventListener("abort", onTurnAbort);
			const activeWriter = binding.writer ?? writer;
			if (binding.abortRequested) {
				if (response.stopReason === "cancelled" && !binding.needsReconstruction && binding.connection.process.alive) {
					// agy retained the user input. Only reuse it if Pi keeps this exact history prefix.
					activeWriter.fail(abortError(), true);
					binding.messageCount = binding.pendingContextCount;
					binding.historyFingerprint = binding.pendingContextFingerprint;
					binding.expectedAssistantFingerprint = messageFingerprint(activeWriter.message);
					this.decide(binding, "cancel_ack", { messageCount: binding.messageCount });
				}
				throw abortError();
			}
			const reported = usageFromPrompt(response);
			const remainingReportedOutput = Math.max(0, reported.output - binding.turnOutputOffset);
			const turnOutput = Math.max(activeWriter.cumulativeOutputTokens, remainingReportedOutput);
			const finalBreakdown = binding.lastStepUsage
				? { ...binding.lastStepUsage, output: turnOutput }
				: { input: 0, cacheRead: 0, output: turnOutput };
			activeWriter.message.usage = withContextUsage(
				reported,
				binding.contextTokens,
				finalBreakdown,
			);
			this.metrics.record(response, reported);
			activeWriter.message.rawStopReason = response.stopReason;
			binding.completedTurns += 1;
			binding.messageCount = binding.pendingContextCount || parts.messageCount;
			binding.historyFingerprint = binding.pendingContextFingerprint;
			this.decide(binding, "end", { stop: response.stopReason, tokens: activeWriter.message.usage.totalTokens });
			switch (response.stopReason) {
				case "cancelled":
					throw abortError();
				case "max_tokens":
				case "max_turn_requests":
					activeWriter.done("length");
					break;
				default:
					activeWriter.done("stop");
			}
			// Compute after done() because done() may finalize an empty content array into a single empty text block.
			binding.expectedAssistantFingerprint = messageFingerprint(activeWriter.message);
			if (!hasUnadoptedSteer(binding)) this.persistBinding(binding);
		} catch (error) {
			binding.writer?.fail(error, isAbort(error));
			if (isAbort(error) || binding.abortRequested) abortTurn(binding);
			this.decide(binding, "end", { error: errorMessage(error), aborted: isAbort(error) || binding.abortRequested });
			if (this.resolvedBindings.has(binding) && !binding.connection.process.alive) {
				await this.dropBinding(key, binding, "process exited");
			}
			throw error;
		} finally {
			if (onTurnAbort) options.signal?.removeEventListener("abort", onTurnAbort);
			const pendingSteer = hasUnadoptedSteer(binding);
			// Antigravity abandons an MCP call after 3 minutes and may end the turn.
			// A result Pi returns later then goes out as a new prompt.
			if (persistent && options.sessionId && !pendingSteer) this.onPromptStatus?.(options.sessionId, undefined);
			if (completeTurn && !pendingSteer) cancelPiTools(binding, "Antigravity turn ended before Pi returned the tool result");
			completeTurn?.();
			binding.turnCompletion = undefined;
			binding.lateResults = [];
			binding.followUps = [];
			binding.abortRequested = false;
			binding.replayingContext = false;
			binding.writer = undefined;
			binding.promptActive = pendingSteer;
			release();
			if (this.queues.get(key) === queue) this.queues.delete(key);
			if (!persistent && !pendingSteer) {
				await this.dropBinding(key, binding, "ephemeral turn finished");
			} else if (!pendingSteer && this.resolvedBindings.has(binding) && binding.connection.process.alive) {
				this.armIdleClose(binding);
			}
		}
	}

	/** Only an acknowledged, provider-initiated cancel can trigger same-session continuation. */
	private async watchPrompt(binding: Binding, send: () => Promise<PromptResponse>): Promise<PromptResponse | undefined> {
		const { connection, session: { sessionId } } = binding;
		const file = connection.process.acpLogPath;
		if (!file) return send();
		let cancelTimer: ReturnType<typeof setTimeout> | undefined;
		const retries = binding.streamRetries ??= new StreamRetries(file);
		const onRetry = (attempt: number, cancel: boolean) => {
			if (cancelTimer) return;
			this.decide(binding, "stream_eof", { attempt, cancel });
			if (!cancel) {
				if (binding.piSessionId) this.onPromptStatus?.(binding.piSessionId, "retrying");
				return;
			}
			binding.promptActive = false;
			cancelTimer = setTimeout(() => void connection.close(), 1_500);
			void connection.cancel(sessionId).catch(() => void connection.close());
		};
		const timer = setInterval(() => {
			if (!binding.promptActive || binding.abortRequested || hasUnadoptedSteer(binding)) return;
			if (binding.replayingContext || binding.pendingTools.size || binding.permission || !connection.isGenerating(sessionId)) {
				retries.reset();
				return;
			}
			retries.poll(onRetry);
		}, 500);
		timer.unref();
		try {
			const response = await send();
			return cancelTimer && response.stopReason === "cancelled" ? undefined : response;
		} finally {
			clearTimeout(cancelTimer);
			clearInterval(timer);
		}
	}

	private async sendBatchedPrompt(
		binding: Binding,
		parts: PromptParts,
		meta: { fresh: boolean; from: number; to: number; retry?: boolean; firstEventTimeoutMs?: number },
		signal: AbortSignal | undefined,
	): Promise<PromptResponse> {
		const total = parts.warmupPrompts.length + 1;
		try {
			for (let index = 0; index < parts.warmupPrompts.length; index++) {
				const warmupPrompt = parts.warmupPrompts[index]!;
				binding.replayingContext = true;
				binding.toolTracker.clear();
				this.decide(binding, "prompt", {
					fresh: meta.fresh,
					from: meta.from,
					to: meta.to,
					batch: index + 1,
					batches: total,
					bytes: Buffer.byteLength(JSON.stringify(warmupPrompt), "utf8"),
					...(meta.retry ? { retry: true } : {}),
				});
				const warmupResponse = await binding.connection.prompt(
					{ sessionId: binding.session.sessionId, prompt: warmupPrompt },
					signal,
				);
				await binding.updateQueue;
				if (binding.abortRequested) throw abortError();
				if (warmupResponse.stopReason === "cancelled") throw abortError();
				this.metrics.record(warmupResponse, usageFromPrompt(warmupResponse));
				if (binding.pendingErrorChunk !== undefined) return warmupResponse;
			}
		} finally {
			binding.replayingContext = false;
		}
		binding.toolTracker.clear();
		this.decide(binding, "prompt", {
			fresh: meta.fresh,
			from: meta.from,
			to: meta.to,
			...(total > 1 ? { batch: total, batches: total } : {}),
			bytes: Buffer.byteLength(JSON.stringify(parts.prompt), "utf8"),
			...(meta.retry ? { retry: true } : {}),
		});
		return binding.connection.prompt(
			{ sessionId: binding.session.sessionId, prompt: parts.prompt },
			signal,
			{ returnCancelled: true, ...(meta.firstEventTimeoutMs !== undefined ? { firstEventTimeoutMs: meta.firstEventTimeoutMs } : {}) },
		);
	}

	private async awaitContinuation(binding: Binding, writer: PiEventWriter, signal?: AbortSignal): Promise<void> {
		const completion = binding.turnCompletion;
		let killTimer: ReturnType<typeof setTimeout> | undefined;
		const abort = () => {
			if (binding.turnCompletion !== completion || binding.abortRequested) return;
			abortTurn(binding);
			void binding.connection.cancel(binding.session.sessionId).catch(() => undefined);
			killTimer = setTimeout(() => {
				if (binding.turnCompletion === completion) void binding.connection.close();
			}, 1_500);
		};
		try {
			if (!completion) return;
			if (signal?.aborted) abort();
			else signal?.addEventListener("abort", abort, { once: true });
			await completion;
		} finally {
			signal?.removeEventListener("abort", abort);
			if (killTimer) clearTimeout(killTimer);
			// The turn normally finishes this writer; Pi must never wait on it forever.
			writer.fail(new AntigravityAcpError("protocol", "Antigravity turn ended without continuing from Pi's tool result"));
		}
	}

	private findContinuationKey(context: Context): string | undefined {
		for (const binding of this.resolvedBindings) {
			if (binding.permission && findPermissionResult(context, binding.permission.id)) return binding.key;
			if (
				binding.pendingTools.size > 0 &&
				[...binding.pendingTools.values()].every((pending) =>
					findToolResult(context, pending.invocation.id, pending.invocation.name),
				)
			) {
				return binding.key;
			}
		}
		return undefined;
	}

	private async getBinding(
		key: string,
		model: AntigravityModel,
		acpModelId: string,
		apiKey: string | undefined,
		writer: PiEventWriter,
		tools: Context["tools"],
		signal?: AbortSignal,
		activitySessionId?: string,
	): Promise<Binding> {
		this.assertActive();
		const existing = this.bindings.get(key);
		if (existing) {
			const resolved = await existing;
			if (activitySessionId) resolved.activitySessionId = activitySessionId;
			return resolved;
		}
		const created = this.createBindingWithRetry(key, model, acpModelId, apiKey, writer, tools ?? [], signal, activitySessionId).catch((error) => {
			if (this.bindings.get(key) === created) this.bindings.delete(key);
			throw error;
		});
		this.bindings.set(key, created);
		return created;
	}

	/**
	 * The server's first calls (OAuth refresh, loadCodeAssist) can occasionally stall on a
	 * dropped upstream connection, hanging session/new. A fresh process almost always gets
	 * through, so retry on a new one instead of surfacing the stall.
	 */
	private async createBindingWithRetry(
		key: string,
		model: AntigravityModel,
		acpModelId: string,
		apiKey: string | undefined,
		writer: PiEventWriter,
		tools: NonNullable<Context["tools"]>,
		signal?: AbortSignal,
		activitySessionId?: string,
	): Promise<Binding> {
		const epoch = this.bindingEpoch;
		for (let attempt = 1; ; attempt += 1) {
			try {
				return await this.createBinding(key, model, acpModelId, apiKey, writer, tools, signal, activitySessionId);
			} catch (error) {
				if (
					attempt >= SESSION_NEW_ATTEMPTS ||
					signal?.aborted ||
					this.disposed ||
					epoch !== this.bindingEpoch ||
					!isSessionNewTimeout(error)
				) {
					throw error;
				}
			}
		}
	}

	private async createBinding(
		key: string,
		model: AntigravityModel,
		acpModelId: string,
		apiKey: string | undefined,
		writer: PiEventWriter,
		tools: NonNullable<Context["tools"]>,
		signal?: AbortSignal,
		activitySessionId?: string,
	): Promise<Binding> {
		const cwd = process.cwd();
		let binding: Binding | undefined;
		let bridge: PiMcpBridge | undefined;
		const epoch = this.bindingEpoch;
		const handlers: NonNullable<AntigravityConnectionOptions["handlers"]> = {
			onWait: (phase) => {
				if (binding?.piSessionId) this.onPromptStatus?.(binding.piSessionId, phase);
			},
			onUpdate: (notification) => this.consumeUpdate(binding, notification),
			onPermission: async (request) => {
				await binding?.updateQueue;
				return this.requestPermission(binding, request);
			},
		};
		const dangerouslySkipPermissions = this.permissionMode === "yolo";
		const connection = this.createConnection({
			cwd,
			dangerouslySkipPermissions,
			handlers,
		});
		try {
			const initialize = await connection.initialize(signal);
			this.assertEpoch(epoch);
			await authenticateForCredential(connection, initialize, apiKey, signal);
			this.assertEpoch(epoch);
			const omittedTools = initialize.agentCapabilities?.mcpCapabilities?.http === true
				? planToolProjection(tools)
				: tools
						.filter((tool) => tool.name !== PERMISSION_TOOL_NAME && !NATIVE_REPLACED_PI_TOOLS.has(tool.name))
						.map((tool) => ({ name: tool.name, reason: "Agent did not advertise MCP over HTTP" }));
			let mcpServer;
			if (tools.length > 0 && initialize.agentCapabilities?.mcpCapabilities?.http === true) {
				bridge = new PiMcpBridge({
					tools,
					onCall: (invocation, abandoned) => this.requestPiTool(binding, invocation, abandoned),
				});
				mcpServer = await bridge.start();
			}
			const mcpServers = mcpServer ? [mcpServer] : [];
			const piSessionId = key.startsWith("sid:") ? key.slice(4) : undefined;
			const saved = piSessionId ? this.sessionStore?.get(piSessionId) : undefined;
			let session: AcpNewSessionResponse | undefined;
			let restored = false;
			let how = "new";
			if (saved?.cwd === cwd) {
				if (initialize.agentCapabilities?.sessionCapabilities?.resume) {
					try {
						const resumed = await connection.resumeSession(saved.acpSessionId, cwd, mcpServers, signal);
						session = { sessionId: saved.acpSessionId, ...resumed };
						restored = true;
						how = "resume";
					} catch {
						// Some Antigravity builds advertise the draft method before implementing it.
					}
				}
				if (!session && initialize.agentCapabilities?.loadSession === true) {
					try {
						const loaded = await connection.loadSession(saved.acpSessionId, cwd, mcpServers, signal);
						session = { sessionId: saved.acpSessionId, ...loaded };
						restored = true;
						how = "load";
					} catch {
						this.sessionStore?.remove(saved.piSessionId);
					}
				}
			}
			session ??= await connection.newSession(cwd, signal, mcpServers);
			this.assertEpoch(epoch);
			const mode = this.permissionMode;
			const wireMode = resolveWireMode(session, mode);
			if (!wireMode) {
				if (piSessionId) this.sessionStore?.remove(piSessionId);
				throw new AntigravityAcpError("protocol", `Antigravity ${restored ? "restored" : "new"} session did not advertise permission mode '${mode}'; refusing to prompt`);
			}
			if (sessionModes(session)?.currentModeId !== wireMode) await connection.setMode(session.sessionId, wireMode, signal);
			if (sessionModes(connection.getSessionState(session.sessionId))?.currentModeId !== wireMode) {
				throw new AntigravityAcpError("protocol", "Antigravity did not confirm the requested permission mode");
			}
			const currentModel = sessionModels(session)?.currentModelId;
			if (currentModel !== acpModelId) await connection.setModel(session.sessionId, acpModelId, signal, resolveAcpThinking(model, acpModelId));
			this.assertEpoch(epoch);
			if (mode !== this.permissionMode) throw new AntigravityAcpError("protocol", "Permission mode changed during session setup; retry the turn");
			const createdBinding: Binding = {
				key,
				cwd,
				connection,
				initialize,
				session,
				mode,
				wireMode,
				dangerouslySkipPermissions,
				instructionsFingerprint: undefined,
				needsReconstruction: false,
				modelId: acpModelId,
				messageCount: restored && saved ? saved.messageCount : 0,
				historyFingerprint: restored && saved ? saved.historyFingerprint : messagesFingerprint([]),
				expectedAssistantFingerprint: restored ? saved?.expectedAssistantFingerprint : undefined,
				pendingContextCount: 0,
				pendingContextFingerprint: messagesFingerprint([]),
				writer,
				permission: undefined,
				pendingTools: new Map(),
				lateResults: [],
				followUps: [],
				promptActive: false,
				inFlightSteers: [],
				bufferedUpdates: [],
				writerWaiters: [],
				toolBatchTimer: undefined,
				bridge,
				toolFingerprint: piToolFingerprint(tools),
				omittedTools,
				toolTracker: new AcpToolTracker(),
				turnHadTool: false,
				updateQueue: Promise.resolve(),
				turnCompletion: undefined,
				abortRequested: false,
				replayingContext: false,
				piSessionId,
				activitySessionId: activitySessionId ?? piSessionId,
				restored,
				contextTokens: undefined,
				lastStepUsage: undefined,
				turnOutputOffset: 0,
				harnessCheckpoints: undefined,
				harnessCheckpointed: false,
				pendingErrorChunk: undefined,
				latestContext: undefined,
				idleTimer: undefined,
				completedTurns: 0,
			};
			binding = createdBinding;
			this.decide(createdBinding, "bind", {
				how,
				messageCount: createdBinding.messageCount,
				savedAcp: saved && !restored ? saved.acpSessionId : undefined,
				model: acpModelId,
			});
			this.persistBinding(createdBinding);
			this.resolvedBindings.add(createdBinding);
			void connection.process.exited.then((exit) => {
				this.decide(createdBinding, "exit", { code: exit.code ?? undefined, signal: exit.signal ?? undefined });
				clearIdleClose(createdBinding);
				abortInFlightSteers(createdBinding);
				cancelPermission(createdBinding);
				cancelPiTools(createdBinding, "Antigravity process exited before Pi returned the tool result");
				this.resolvedBindings.delete(createdBinding);
				void bridge?.close().catch(() => undefined);
				const current = this.bindings.get(key);
				if (current) void current.then((value) => {
					if (value === createdBinding && this.bindings.get(key) === current) this.bindings.delete(key);
				}).catch(() => undefined);
			}).catch(() => undefined);
			return createdBinding;
		} catch (error) {
			await Promise.allSettled([connection.close(), bridge?.close() ?? Promise.resolve()]);
			throw error;
		}
	}

	private persistBinding(binding: Binding): void {
		if (!binding.piSessionId) return;
		if (binding.needsReconstruction) { this.sessionStore?.remove(binding.piSessionId); return; }
		this.sessionStore?.save({
			piSessionId: binding.piSessionId,
			acpSessionId: binding.session.sessionId,
			acpModelId: binding.modelId,
			cwd: binding.cwd,
			messageCount: binding.messageCount,
			historyFingerprint: binding.historyFingerprint,
			...(binding.expectedAssistantFingerprint
				? { expectedAssistantFingerprint: binding.expectedAssistantFingerprint }
				: {}),
			lastActive: Date.now(),
		});
	}

	private async requestPiTool(
		binding: Binding | undefined,
		invocation: PiToolInvocation,
		abandoned: AbortSignal,
	): Promise<CallToolResult> {
		if (binding?.replayingContext) {
			return {
				content: [{ type: "text", text: "Context replay is still in progress; reply with OK only and do not call tools yet." }],
				isError: true,
			};
		}
		if (binding && hasUnadoptedSteer(binding)) {
			await this.waitForSteerWriter(binding, abandoned);
		}
		if (!binding?.writer || binding.writer.finished || binding.permission || binding.abortRequested || abandoned.aborted) {
			return {
				content: [{ type: "text", text: "Pi cannot accept this tool call in the current turn" }],
				isError: true,
			};
		}
		return new Promise<CallToolResult>((resolve) => {
			let release: (() => void) | undefined;
			try {
				binding.turnHadTool = true;
				binding.streamRetries?.reset();
				release = binding.connection.holdPromptWatchdog(binding.session.sessionId);
				const held = release;
				const handoff = setTimeout(() => abandon(handoffResult()), this.toolHandoffMs);
				handoff.unref();
				const pending: PendingPiTool = {
					invocation,
					resolve: (result) => { clearTimeout(handoff); held(); resolve(result); },
					abandoned: false,
				};
				// Pi still runs the tool; its result reaches Antigravity as a prompt.
				const abandon = (result: CallToolResult) => {
					if (pending.abandoned || binding.pendingTools.get(invocation.id) !== pending) return;
					pending.abandoned = true;
					pending.resolve(result);
				};
				binding.pendingTools.set(invocation.id, pending);
				abandoned.addEventListener("abort", () => {
					abandon({ content: [{ type: "text", text: "Antigravity abandoned this call" }], isError: true });
				}, { once: true });
				if (binding.pendingErrorChunk) {
					binding.writer?.text(binding.pendingErrorChunk);
					binding.pendingErrorChunk = undefined;
				}
				binding.writer?.toolCall(invocation.id, invocation.name, invocation.arguments);
				if (binding.toolBatchTimer) clearTimeout(binding.toolBatchTimer);
				binding.toolBatchTimer = setTimeout(() => {
					binding.toolBatchTimer = undefined;
					// The step's usage update may still be resolving its real count.
					void binding.updateQueue.then(() => binding.writer?.done("toolUse"));
				}, TOOL_BATCH_MS);
				binding.toolBatchTimer.unref();
			} catch {
				binding.pendingTools.delete(invocation.id);
				release?.();
				resolve({ content: [{ type: "text", text: "Pi could not accept the tool call" }], isError: true });
			}
		});
	}

	private async requestPermission(
		binding: Binding | undefined,
		request: RequestPermissionRequest,
	): Promise<RequestPermissionResponse> {
		if (binding && hasUnadoptedSteer(binding)) {
			await this.waitForSteerWriter(binding);
		}
		if (!binding?.writer || binding.writer.finished || binding.replayingContext || binding.permission || binding.abortRequested || request.sessionId !== binding.session.sessionId) {
			return { outcome: { outcome: "cancelled" } };
		}
		binding.turnHadTool = true;
		// Pi runs bridged tools under its own policy; an Antigravity prompt
		// would ask twice for one call.
		const allowOnce = request.options.find((option) => option.kind === "allow_once");
		if (allowOnce && binding.bridge?.reports(request.toolCall.title, request.toolCall._meta)) {
			return Promise.resolve({ outcome: { outcome: "selected", optionId: allowOnce.optionId } });
		}
		const id = crypto.randomUUID();
		return new Promise<RequestPermissionResponse>((resolve) => {
			const timer = setTimeout(() => {
				if (binding.permission?.id !== id) return;
				binding.permission = undefined;
				resolve({ outcome: { outcome: "cancelled" } });
			}, PERMISSION_TIMEOUT_MS);
			timer.unref();
			binding.permission = { id, request, resolve, timer };
			try {
				binding.writer?.toolCall(id, PERMISSION_TOOL_NAME, { requestId: id });
				binding.writer?.done("toolUse");
			} catch {
				clearTimeout(timer);
				if (binding.permission?.id === id) binding.permission = undefined;
				resolve({ outcome: { outcome: "cancelled" } });
			}
		});
	}

	/** The harness summarised the session on its own. The byte count it leaves
	 * stays high, so Pi compacts, and the next call rebuilds from Pi's context. */
	private noteHarnessCheckpoint(binding: Binding, writer: PiEventWriter, checkpoints: number): void {
		if (binding.harnessCheckpoints === undefined || checkpoints <= binding.harnessCheckpoints) {
			binding.harnessCheckpoints ??= checkpoints;
			return;
		}
		binding.harnessCheckpoints = checkpoints;
		this.decide(binding, "checkpoint", { checkpoints });
		if (binding.harnessCheckpointed) return;
		binding.harnessCheckpointed = true;
		if (binding.piSessionId) this.sessionStore?.remove(binding.piSessionId);
		writer.text(
			"\n\n⚠️ Antigravity replaced this conversation's history with its own summary. " +
				"Session context replaces it in a fresh session from the next step.\n\n",
		);
	}

	private async consumeUpdate(binding: Binding | undefined, notification: SessionNotification): Promise<void> {
		if (!binding || notification.sessionId !== binding.session.sessionId) return;
		if ((notification.update.sessionUpdate === "config_option_update" || notification.update.sessionUpdate === "current_mode_update") &&
			this.confirmedMode(binding) !== binding.wireMode) {
			binding.writer?.fail(new AntigravityAcpError("protocol", "Antigravity changed the permission mode unexpectedly; session closed"), false);
			void this.invalidateBinding(binding, "server changed permission mode").catch(() => undefined);
			return;
		}
		if (!binding.writer) {
			if (hasUnadoptedSteer(binding)) binding.bufferedUpdates.push(notification);
			return;
		}
		const writer = binding.writer;
		const replayingContext = binding.replayingContext;
		binding.updateQueue = binding.updateQueue.then(async () => {
			if (!replayingContext) await writer.providerEvent(notification);
			for (const activity of mapSessionUpdate(notification)) {
				if (activity.type === "text") {
					if (isSyntheticExecutionErrorChunk(activity.delta)) {
						binding.pendingErrorChunk = (binding.pendingErrorChunk ?? "") + activity.delta;
					} else if (!replayingContext) {
						if (binding.pendingErrorChunk) {
							writer.text(binding.pendingErrorChunk);
							binding.pendingErrorChunk = undefined;
						}
						writer.text(activity.delta);
					} else {
						binding.pendingErrorChunk = undefined;
					}
				} else if (activity.type === "thought") {
					if (!replayingContext) {
						if (binding.pendingErrorChunk) {
							writer.text(binding.pendingErrorChunk);
							binding.pendingErrorChunk = undefined;
						}
						writer.thinking(activity.delta);
					}
				} else if (activity.type === "plan") {
					if (!replayingContext) {
						if (binding.pendingErrorChunk) {
							writer.text(binding.pendingErrorChunk);
							binding.pendingErrorChunk = undefined;
						}
						writer.thinking(activity.text);
					}
				} else if (activity.type === "usage") {
					const stepUsage = await contextUsageInUse(notification.sessionId, activity.used);
					this.noteHarnessCheckpoint(binding, writer, transcriptCheckpoints(notification.sessionId));
					binding.contextTokens = stepUsage.contextTokens;
					binding.lastStepUsage = stepUsage;
					this.metrics.recordContext(stepUsage.contextTokens, activity.size);
					if (!replayingContext) {
						writer.recordStepUsage(contextUsage(stepUsage.contextTokens, stepUsage));
					}
				} else if (activity.type === "config") {
					// The server changed the selection itself, e.g. it replaced a model
					// that is no longer offered. The connection already recorded the new
					// state; Pi's selection is re-applied on the next turn.
					const modelId = sessionModels(binding.connection.getSessionState(binding.session.sessionId))?.currentModelId;
					if (modelId) {
						binding.modelId = modelId;
						writer.message.responseModel = modelId;
					}
				} else if (activity.type === "tool") {
					binding.turnHadTool = true;
					if (binding.streamRetries?.interrupted) {
						if (binding.piSessionId) this.onPromptStatus?.(binding.piSessionId, undefined);
					}
					binding.streamRetries?.reset();
					const toolCall = binding.toolTracker.apply(activity.update);
					if (!replayingContext) writer.endBlock();
					if (replayingContext || binding.bridge?.reports(toolCall.title, toolCall._meta)) continue;
					const activitySessionId = binding.piSessionId ?? binding.activitySessionId;
					const toolActivity: AcpToolActivity = {
						sessionId: notification.sessionId,
						...(activitySessionId ? { piSessionId: activitySessionId } : {}),
						update: activity.update,
						toolCall,
					};
					// Native ACP tools already execute remotely. A Pi toolCall would execute
					// them again; use durable display-only entries in the extension instead.
					if (this.onToolActivity) this.onToolActivity(toolActivity);
					else writer.text(`\n${toolActivityDetails(toolActivity)}\n`);
				}
			}
		});
		await binding.updateQueue;
	}

	private async dropBinding(key: string, binding: Binding, reason: string, removeSaved = false): Promise<void> {
		clearIdleClose(binding);
		this.decide(binding, "drop", { reason, removeSaved });
		const current = this.bindings.get(key);
		if (current && (await current) === binding && this.bindings.get(key) === current) {
			if (removeSaved && binding.piSessionId) this.sessionStore?.remove(binding.piSessionId);
			this.bindings.delete(key);
		}
		this.resolvedBindings.delete(binding);
		abortInFlightSteers(binding);
		cancelPermission(binding);
		cancelPiTools(binding, "Antigravity session closed before Pi returned the tool result");
		await Promise.allSettled([binding.connection.close(), binding.bridge?.close() ?? Promise.resolve()]);
	}

	private armIdleClose(binding: Binding): void {
		clearIdleClose(binding);
		if (this.idleCloseMs <= 0 || this.disposed) return;
		const timer = setTimeout(() => {
			if (binding.idleTimer !== timer) return;
			binding.idleTimer = undefined;
			if (!this.resolvedBindings.has(binding) || binding.turnCompletion || binding.permission || binding.pendingTools.size > 0 || hasUnadoptedSteer(binding)) return;
			void this.dropBinding(binding.key, binding, "idle timeout", false).catch(() => undefined);
		}, this.idleCloseMs);
		timer.unref?.();
		binding.idleTimer = timer;
	}

	private confirmedMode(binding: Binding): string | undefined {
		return sessionModes(binding.connection.getSessionState(binding.session.sessionId))?.currentModeId;
	}

	private noteContinuationInstructions(binding: Binding, context: Context): void {
		if (binding.instructionsFingerprint !== instructionFingerprint(context)) {
			// ACP has no system-update RPC. Finish this immutable prompt, then rebuild;
			// do not persist a fingerprint claiming the new instructions reached ACP.
			binding.needsReconstruction = true;
			if (binding.piSessionId) this.sessionStore?.remove(binding.piSessionId);
		}
	}

	private async invalidateBinding(binding: Binding, reason: string): Promise<void> {
		if (binding.turnCompletion) abortTurn(binding);
		await this.dropBinding(binding.key, binding, reason, true);
	}

	/** Why this binding cannot carry the next prompt, if it cannot. */
	private staleReason(binding: Binding, context: Context, tools: NonNullable<Context["tools"]>): string | undefined {
		if (binding.needsReconstruction) return "instructions changed";
		if (binding.harnessCheckpointed) return "harness checkpointed";
		if (binding.pendingContextCount > binding.messageCount) return "prompt incomplete";
		if (binding.mode !== this.permissionMode || this.confirmedMode(binding) !== binding.wireMode) {
			return "permission mode changed";
		}
		if (binding.toolFingerprint !== piToolFingerprint(tools)) return "tools changed";
		if (
			context.messages.length < binding.messageCount ||
			messagesFingerprint(context.messages.slice(0, binding.messageCount)) !== binding.historyFingerprint
		) {
			return "history rewritten";
		}
		return undefined;
	}

	private decide(binding: Binding, event: string, fields: DecisionFields = {}): void {
		this.decisions?.write(event, { pi: binding.piSessionId ?? binding.key, acp: binding.session.sessionId, ...fields });
	}

	private async waitForSteerWriter(binding: Binding, abandoned?: AbortSignal): Promise<void> {
		while (
			hasUnadoptedSteer(binding) &&
			!binding.abortRequested &&
			!abandoned?.aborted &&
			this.resolvedBindings.has(binding)
		) {
			let timedOut = false;
			await new Promise<void>((resolve) => {
				const done = () => {
					clearTimeout(timer);
					abandoned?.removeEventListener("abort", done);
					const index = binding.writerWaiters.indexOf(done);
					if (index >= 0) binding.writerWaiters.splice(index, 1);
					resolve();
				};
				const timer = setTimeout(() => {
					timedOut = true;
					done();
				}, 5_000);
				timer.unref?.();
				abandoned?.addEventListener("abort", done, { once: true });
				binding.writerWaiters.push(done);
			});
			if (timedOut) break;
		}
	}

	private createConnection(options: AntigravityConnectionOptions): AntigravityAcpConnection {
		this.assertActive();
		const connection = this.connectionFactory(this.agent ? { ...options, agent: this.agent } : options);
		this.activeConnections.add(connection);
		void connection.process.exited.then(() => this.activeConnections.delete(connection)).catch(() => undefined);
		return connection;
	}

	private assertEpoch(epoch: number): void {
		this.assertActive();
		if (epoch !== this.bindingEpoch) throw new AntigravityAcpError("process_exit", "Antigravity session was closed during setup");
	}

	private assertActive(): void {
		if (this.disposed) throw new AntigravityAcpError("process_exit", "Antigravity ACP runtime is closed");
	}
}

async function authenticateForCredential(
	connection: AntigravityAcpConnection,
	initialize: InitializeResponse,
	apiKey: string | undefined,
	signal?: AbortSignal,
): Promise<void> {
	if (!apiKey || apiKey === MANAGED_AUTH_MARKER) return;
	const method = initialize.authMethods?.find((candidate) => {
		const meta = candidate._meta as Record<string, unknown> | null | undefined;
		return "api-key" in (meta ?? {}) || /api key/iu.test(candidate.name);
	});
	if (!method) throw new AntigravityAcpError("auth", "Antigravity ACP did not advertise API-key authentication");
	await connection.authenticate({ methodId: method.id, _meta: { "api-key": apiKey } }, signal);
}

function adaptBlocksToCapabilities(blocks: ContentBlock[], initialize: InitializeResponse): ContentBlock[] {
	const capabilities = initialize.agentCapabilities?.promptCapabilities;
	const output: ContentBlock[] = [];
	for (const block of blocks) {
		if (block.type === "image" && capabilities?.image !== true) {
			throw new AntigravityAcpError("invalid_input", "This Antigravity ACP runtime did not advertise image input");
		}
		if (block.type === "resource" && capabilities?.embeddedContext !== true) {
			const resource = block.resource;
			if ("text" in resource) output.push({ type: "text", text: resource.text });
			continue;
		}
		output.push(block);
	}
	return output;
}

function adaptPromptToCapabilities(parts: PromptParts, initialize: InitializeResponse): PromptParts {
	return {
		...parts,
		warmupPrompts: parts.warmupPrompts.map((prompt) => adaptBlocksToCapabilities(prompt, initialize)),
		prompt: adaptBlocksToCapabilities(parts.prompt, initialize),
	};
}

function hasUsableLocalAuth(health: AntigravityAuthHealth): boolean {
	return health.status === "api-key-env" || health.status === "oauth-refreshable";
}

/** A new or continuation writer remembers the session's last known context fill
 * as a fallback on completion, so Pi's context meter stays accurate across tool
 * round trips without freezing live streaming estimates on stale prior-turn counts. */
function attachWriter(binding: Binding, writer: PiEventWriter): void {
	binding.writer = writer;
	binding.lastStepUsage = undefined;
	writer.message.responseModel = binding.modelId;
	writer.seedFallbackContextTokens(binding.contextTokens);
}

function resolveWireMode(session: SessionState, mode: PermissionMode): string | undefined {
	const available = sessionModes(session)?.availableModes;
	if (!available) return undefined;
	if (available.some((candidate) => candidate.id === mode)) return mode;
	if (mode === "auto_edit" && available.some((candidate) => candidate.id === "accept-edits")) return "accept-edits";
	if (mode === "yolo" && available.some((candidate) => candidate.id === "auto")) return "auto";
	return undefined;
}

function permissionView(permission: PendingPermission): PermissionView {
	const call = permission.request.toolCall;
	const details = {
		kind: call.kind,
		locations: call.locations,
		content: call.content,
		rawInput: call.rawInput,
	};
	const visibleDetails = JSON.stringify(details, null, 2).slice(0, 8_000);
	return {
		id: permission.id,
		title: `${call.title ?? "Antigravity requests permission"}\n\n${visibleDetails}`,
		options: permission.request.options.map((option) => ({
			id: option.optionId,
			label: option.name,
			kind: option.kind,
		})),
	};
}

function findPermissionResult(context: Context, requestId: string): PermissionToolResult | undefined {
	for (let index = context.messages.length - 1; index >= 0; index--) {
		const message = context.messages[index];
		if (
			message?.role !== "toolResult" ||
			message.toolName !== PERMISSION_TOOL_NAME ||
			message.toolCallId !== requestId
		) {
			continue;
		}
		const details = message.details as Partial<PermissionToolResult> | undefined;
		if (
			details?.kind === PERMISSION_RESULT_KIND &&
			details.requestId === requestId &&
			typeof details.cancelled === "boolean"
		) {
			return details as PermissionToolResult;
		}
		// A missing/disabled tool or malformed output is an immediate denial,
		// never an implicit approval and never a hung ACP request.
		return {
			kind: PERMISSION_RESULT_KIND,
			requestId,
			cancelled: true,
		};
	}
	return undefined;
}

/** True when `context` no longer extends what this binding's prompt was sent.
 * Changed instructions also rewrite the collapsed prefix; those finish the
 * prompt and rebuild afterwards (see noteContinuationInstructions). */
function contextDiverged(binding: Binding, context: Context): boolean {
	if (binding.instructionsFingerprint !== instructionFingerprint(context)) return false;
	return context.messages.length < binding.pendingContextCount ||
		messagesFingerprint(context.messages.slice(0, binding.pendingContextCount)) !== binding.pendingContextFingerprint;
}

function messagesFingerprint(messages: Context["messages"]): string {
	const fingerprints = messages.map(messageFingerprint);
	return createHash("sha256").update(fingerprints.join("\n")).digest("hex");
}

function messageFingerprint(message: Context["messages"][number]): string {
	let value: unknown;
	if (message.role === "user") {
		value = { role: message.role, content: message.content };
	} else if (message.role === "assistant") {
		value = {
			role: message.role,
			provider: message.provider,
			model: message.model,
			content: message.content,
		};
	} else if (message.role === "system") {
		value = {
			role: message.role,
			content: message.content,
			sections: message.sections,
			toolsAdded: message.toolsAdded,
			toolsRemoved: message.toolsRemoved,
		};
	} else {
		value = {
			role: message.role,
			toolCallId: message.toolCallId,
			toolName: message.toolName,
			content: message.content,
			isError: message.isError,
		};
	}
	return createHash("sha256").update(canonicalJson(value)).digest("hex");
}

function canonicalJson(value: unknown): string {
	if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
	if (value && typeof value === "object") {
		return `{${Object.entries(value as Record<string, unknown>)
			.filter(([, child]) => child !== undefined)
			.sort(([left], [right]) => left.localeCompare(right))
			.map(([key, child]) => `${JSON.stringify(key)}:${canonicalJson(child)}`)
			.join(",")}}`;
	}
	return JSON.stringify(value) ?? "null";
}

function findToolResult(
	context: Context,
	toolCallId: string,
	toolName: string,
): ToolResultMessage | undefined {
	for (let index = context.messages.length - 1; index >= 0; index--) {
		const message = context.messages[index];
		if (
			message?.role === "toolResult" &&
			message.toolCallId === toolCallId &&
			message.toolName === toolName
		) {
			return message;
		}
	}
	return undefined;
}

function toMcpToolResult(message: ToolResultMessage): CallToolResult {
	return {
		content: message.content.map((block) =>
			block.type === "text"
				? { type: "text" as const, text: inlineToolText(block.text) }
				: { type: "image" as const, data: block.data, mimeType: block.mimeType },
		),
		isError: message.isError,
	};
}

/** Pi's read and bash page their own text. Text from any other tool over
 * MAX_TEXT_RESULT_BYTES keeps its head inline and is saved in full, where the
 * harness would otherwise cut it without saying where the rest is. */
function inlineToolText(text: string): string {
	if (Buffer.byteLength(text, "utf8") <= MAX_TEXT_RESULT_BYTES) return text;
	const lines = text.split("\n");
	let bytes = 0;
	let shown = 0;
	while (shown < lines.length) {
		const next = Buffer.byteLength(lines[shown]!, "utf8") + 1;
		if (bytes + next > MAX_TEXT_RESULT_BYTES - 1024) break;
		bytes += next;
		shown++;
	}
	const file = path.join(os.tmpdir(), `acp-output-${crypto.randomUUID()}.txt`);
	let rest: string;
	try {
		fs.writeFileSync(file, text);
		rest = `Full output: ${file}. Read the rest with read_file (StartLine=${shown + 1}).`;
	} catch {
		rest = "The rest could not be saved.";
	}
	return shown === 0
		? `[Line 1 exceeds ${MAX_TEXT_RESULT_BYTES / 1024} KiB. ${rest}]`
		: `${lines.slice(0, shown).join("\n")}\n\n[Showing lines 1-${shown} of ${lines.length} (${MAX_TEXT_RESULT_BYTES / 1024} KiB limit). ${rest}]`;
}

function handoffResult(): CallToolResult {
	return {
		content: [{
			type: "text",
			text:
				"[This call is still running. Its result will arrive as the next user message. " +
				"End your turn now with a brief text response, and without further tool calls, to receive it.]",
		}],
	};
}

/** Tool results that arrived after Antigravity abandoned the MCP call. */
function followUpPrompt(lateResults: LateResult[]): ContentBlock[] {
	const prompt: ContentBlock[] = lateResults.map(({ toolName, result }) => ({
		type: "text",
		text:
			`The ${toolName} tool call finished after its MCP request had already returned. ` +
			`${result.isError ? "It failed with" : "Its result"}:\n` +
			result.content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("\n"),
	}));
	prompt.push({ type: "text", text: "Continue the task using this result." });
	return prompt;
}

function clearIdleClose(binding: Binding): void {
	if (!binding.idleTimer) return;
	clearTimeout(binding.idleTimer);
	binding.idleTimer = undefined;
}

function cancelPermission(binding: Binding): void {
	if (!binding.permission) return;
	clearTimeout(binding.permission.timer);
	binding.permission.resolve({ outcome: { outcome: "cancelled" } });
	binding.permission = undefined;
}

function instructionFingerprint(context: Context): string {
	return createHash("sha256").update(currentSystemInstructions(context)).digest("hex");
}

function abortTurn(binding: Binding): void {
	if (!binding.abortRequested && (!binding.promptActive || binding.replayingContext || binding.permission ||
		binding.pendingTools.size || hasUnadoptedSteer(binding) || !binding.connection.isGenerating(binding.session.sessionId))) {
		binding.needsReconstruction = true;
	}
	binding.abortRequested = true;
	abortInFlightSteers(binding);
	cancelPermission(binding);
	cancelPiTools(binding, "Pi turn was aborted before returning the tool result");
}

function hasUnadoptedSteer(binding: Binding): boolean {
	return binding.inFlightSteers?.some((steer) => !steer.adopted && !steer.failed) ?? false;
}

function wakeWriterWaiters(binding: Binding): void {
	const waiters = binding.writerWaiters?.splice(0) ?? [];
	for (const wake of waiters) wake();
}

function abortInFlightSteers(binding: Binding): void {
	const steers = binding.inFlightSteers?.splice(0) ?? [];
	binding.bufferedUpdates = [];
	binding.promptActive = false;
	for (const steer of steers) {
		if (!steer.adopted) steer.abortController.abort();
	}
	wakeWriterWaiters(binding);
}

/** Normalized match key so string and single-text-block UserMessages compare identically. */
function steerMessageKey(message: UserMessage): string {
	const blocks = typeof message.content === "string"
		? [{ type: "text" as const, text: message.content }]
		: message.content;
	return createHash("sha256").update(canonicalJson(blocks)).digest("hex");
}

function matchInFlightSteers(
	steers: readonly InFlightSteer[],
	unseenMessages: Context["messages"],
): { matched: number; extraUsers: UserMessage[] } | undefined {
	const active = steers.filter((steer) => !steer.adopted && !steer.failed);
	if (active.length === 0) return undefined;
	const nonMirror = unseenMessages.filter((message) => !isNativeToolMirrorMessage(message));
	if (nonMirror.length === 0 || nonMirror.some((message) => message.role !== "user")) return undefined;
	const users = nonMirror as UserMessage[];
	let matched = 0;
	while (matched < active.length && matched < users.length) {
		if (steerMessageKey(users[matched]!) !== active[matched]!.steerKey) break;
		matched += 1;
	}
	if (matched === 0) return undefined;
	return { matched, extraUsers: users.slice(matched) };
}

function cancelPiTools(binding: Binding, reason: string): void {
	if (binding.toolBatchTimer) clearTimeout(binding.toolBatchTimer);
	binding.toolBatchTimer = undefined;
	for (const pending of binding.pendingTools.values()) {
		pending.resolve({ content: [{ type: "text", text: reason }], isError: true });
	}
	binding.pendingTools.clear();
}

async function raceAuthentication<T>(
	step: Promise<T>,
	authentication: Promise<void>,
): Promise<{ authenticated: true } | { authenticated: false; value: T }> {
	return Promise.race([
		step.then((value) => ({ authenticated: false as const, value })),
		authentication.then(() => ({ authenticated: true as const })),
	]);
}

function isAbort(error: unknown): boolean {
	return error instanceof AntigravityAcpError
		? error.code === "aborted"
		: error instanceof DOMException && error.name === "AbortError";
}

/** Detects synthetic error messages the Antigravity ACP server emits as normal
 * `agent_message_chunk` text before returning `stop_reason: "end_turn"` when
 * the backend fails or a connection drops. */
export function isSyntheticExecutionErrorChunk(delta: string): boolean {
	const trimmed = delta.trim();
	return (
		trimmed === "Internal error encountered." ||
		trimmed === "Bad Gateway: Failed to connect to backend API" ||
		trimmed === "The model is currently unreachable." ||
		/^(?:⚠\s*)?NOT_FOUND \(code 404\): Requested entity was not found\.?$/u.test(trimmed) ||
		trimmed.startsWith("Agent execution error:") ||
		trimmed.startsWith("Agent connection was lost and could not be re-established:")
	);
}
