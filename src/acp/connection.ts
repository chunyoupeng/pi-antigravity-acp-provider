import {
	ClientSideConnection,
	PROTOCOL_VERSION,
	RequestError,
	type AuthenticateRequest,
	type InitializeResponse,
	type ListSessionsResponse,
	type McpServer,
	type PromptRequest,
	type PromptResponse,
	type RequestPermissionRequest,
	type RequestPermissionResponse,
	type SessionNotification,
} from "@agentclientprotocol/sdk";

import { PACKAGE_VERSION } from "../constants.js";
import { boundedNdjsonStream } from "./bounded-stream.js";
import { BackendDiagnostics, describeBackendSilence } from "./backend-diagnostics.js";
import { abortError, AntigravityAcpError, redact } from "./errors.js";
import { AntigravityProcess, type AntigravityProcessOptions } from "./process.js";
import { PromptWatchdog, type PromptWait } from "./prompt-watchdog.js";
import {
	decodeSessionState,
	findSessionSelector,
	selectorValues,
	splitSessionModelId,
	type AcpNewSessionResponse,
	type SessionSelectorCategory,
	type SessionState,
} from "./session-state.js";

const DEFAULT_OPERATION_TIMEOUT_MS = 120_000;
/**
 * A healthy session/new (OAuth refresh + loadCodeAssist + harness start) finishes in under ~20s.
 * A silently dropped upstream connection there can only be recovered by giving up early and respawning.
 */
export const DEFAULT_SESSION_NEW_TIMEOUT_MS = 40_000;
const SESSION_NEW_PHASE = "session/new";
const FIRST_EVENT_STALL_ERRORS = new WeakSet<Error>();

/** True for a session/new that exceeded its deadline (the connection has already been closed). */
export function isSessionNewTimeout(error: unknown): boolean {
	return error instanceof AntigravityAcpError &&
		error.code === "timeout" &&
		error.message.startsWith(`Antigravity ACP ${SESSION_NEW_PHASE} timed out`);
}

/** True for a prompt that timed out before any progress event arrived under a first-event deadline. */
export function isPromptFirstEventTimeout(error: unknown): boolean {
	return error instanceof Error && FIRST_EVENT_STALL_ERRORS.has(error);
}

export interface AntigravityPromptOptions {
	/** Bound silence before the first progress event arrives (e.g. half-open socket on a reused process). */
	firstEventTimeoutMs?: number;
	/** Allow a concurrent session/prompt on the same session to steer a running turn. */
	allowConcurrent?: boolean;
	/** Let the runtime distinguish an acknowledged cancel from a local abort. */
	returnCancelled?: boolean;
}

export interface AntigravityConnectionHandlers {
	onWait?: (phase: PromptWait | undefined) => void;
	onUpdate?: (notification: SessionNotification) => void | Promise<void>;
	onPermission?: (request: RequestPermissionRequest) => Promise<RequestPermissionResponse>;
}

export type SessionMeta = Record<string, unknown>;

export interface AntigravityConnectionOptions extends AntigravityProcessOptions {
	handlers?: AntigravityConnectionHandlers;
	initializeTimeoutMs?: number;
	operationTimeoutMs?: number;
	/** Deadline for session/new (default min(operationTimeoutMs, 40 seconds)). */
	sessionNewTimeoutMs?: number;
	/** No inbound progress while the model is idle (default 10 minutes). */
	promptIdleTimeoutMs?: number;
	/** No inbound progress while a tool/permission is outstanding (default 60 minutes). */
	promptWorkIdleTimeoutMs?: number;
	/** Abort an idle prompt after this much silence (default 120 seconds). */
	promptStallAbortMs?: number;
	maxFrameBytes?: number;
}

export class AntigravityAcpConnection {
	readonly process: AntigravityProcess;
	readonly initialized: Promise<InitializeResponse>;
	private readonly connection: ClientSideConnection;
	private readonly operationTimeoutMs: number;
	private readonly sessionNewTimeoutMs: number;
	private readonly promptIdleTimeoutMs: number;
	private readonly promptWorkIdleTimeoutMs: number;
	private readonly promptStallAbortMs: number;
	private readonly watchdogs = new Map<string, PromptWatchdog[]>();
	private readonly protocolFailure: Promise<never>;
	private readonly processFailure: Promise<never>;
	private readonly sessions = new Map<string, SessionState>();
	private handlers: AntigravityConnectionHandlers;
	private closePromise?: Promise<void>;

	constructor(options: AntigravityConnectionOptions) {
		this.handlers = options.handlers ?? {};
		this.operationTimeoutMs = options.operationTimeoutMs ?? DEFAULT_OPERATION_TIMEOUT_MS;
		this.sessionNewTimeoutMs = options.sessionNewTimeoutMs ??
			Math.min(this.operationTimeoutMs, DEFAULT_SESSION_NEW_TIMEOUT_MS);
		this.promptIdleTimeoutMs = options.promptIdleTimeoutMs ?? 10 * 60_000;
		this.promptWorkIdleTimeoutMs = options.promptWorkIdleTimeoutMs ?? 60 * 60_000;
		this.promptStallAbortMs = options.promptStallAbortMs ?? 120_000;
		// Validate before spawning a process, including programmatic timeout overrides.
		new PromptWatchdog(
			this.promptIdleTimeoutMs, this.promptWorkIdleTimeoutMs, () => undefined, this.promptStallAbortMs,
		).dispose();
		this.process = new AntigravityProcess(options);
		let rejectProtocolFailure!: (error: Error) => void;
		this.protocolFailure = new Promise<never>((_resolve, reject) => {
			rejectProtocolFailure = reject;
		});
		// Keep the rejection observed even if output fails while no request is
		// active. Individual operations still race against the original promise.
		void this.protocolFailure.catch(() => undefined);
		this.processFailure = this.process.exited.then(({ code, signal, stderrTail }) => {
			const status = signal ? `signal ${signal}` : `code ${String(code)}`;
			const detail = stderrTail.trim() ? `: ${stderrTail.trim()}` : "";
			throw new AntigravityAcpError(
				"process_exit",
				`Antigravity ACP process exited with ${status}${detail}`,
			);
		});
		// Process exit is expected during close; observe it here while active
		// operations race against the original rejecting promise below.
		void this.processFailure.catch(() => undefined);
		const stream = boundedNdjsonStream(this.process.output, this.process.input, {
			...(options.maxFrameBytes === undefined ? {} : { maxFrameBytes: options.maxFrameBytes }),
			onCompatibilityNoise: () => this.process.recordCompatibilityNoise(),
			onProtocolError: (error) => {
				rejectProtocolFailure(error);
				void this.process.close();
			},
			closeOnProtocolError: true,
		});
		this.connection = new ClientSideConnection(
			() => ({
				requestPermission: async (request) => {
					const release = this.activeWatchdog(request.sessionId)?.beginPermission();
					try {
						return (await this.handlers.onPermission?.(request)) ?? { outcome: { outcome: "cancelled" } };
					} finally {
						release?.();
					}
				},
				sessionUpdate: async (notification) => {
					this.activeWatchdog(notification.sessionId)?.noteUpdate(notification);
					if (notification.update.sessionUpdate === "config_option_update") {
						this.updateSessionState(notification.sessionId, notification.update);
					} else if (notification.update.sessionUpdate === "current_mode_update") {
						const state = this.getSessionState(notification.sessionId);
						if (state.modes) this.sessions.set(notification.sessionId, {
							...state, modes: { ...state.modes, currentModeId: notification.update.currentModeId },
						});
					}
					await this.handlers.onUpdate?.(notification);
				},
			}),
			stream,
		);
		this.initialized = this.withDeadline(
			this.connection.initialize({
				protocolVersion: PROTOCOL_VERSION,
				clientCapabilities: {
					fs: { readTextFile: false, writeTextFile: false },
					terminal: false,
				},
				clientInfo: {
					name: "acp-client",
					title: "ACP Client",
					version: PACKAGE_VERSION,
				},
			}),
			options.initializeTimeoutMs ?? 30_000,
			"initialize",
		);
		// Initialization can outlive a cancelled catalog refresh.
		void this.initialized.catch(() => undefined);
	}

	setHandlers(handlers: AntigravityConnectionHandlers): void {
		this.handlers = handlers;
	}

	async initialize(signal?: AbortSignal): Promise<InitializeResponse> {
		const response = await this.withAbort(this.initialized, signal);
		if (response.protocolVersion !== PROTOCOL_VERSION) {
			await this.close();
			throw new AntigravityAcpError(
				"protocol",
				`Unsupported ACP protocol version ${String(response.protocolVersion)}`,
			);
		}
		return response;
	}

	async authenticate(
		request: AuthenticateRequest,
		signal?: AbortSignal,
		timeoutMs = 180_000,
	): Promise<void> {
		await this.initialize();
		await this.withAbort(
			this.withDeadline(this.connection.authenticate(request), timeoutMs, "authenticate"),
			signal,
		);
	}

	async newSession(
		cwd: string,
		signal?: AbortSignal,
		mcpServers: McpServer[] = [],
		meta?: SessionMeta,
		additionalDirectories?: string[],
	): Promise<AcpNewSessionResponse> {
		const init = await this.initialize();
		const supportsAdditionalDirs =
			init.agentCapabilities?.sessionCapabilities?.additionalDirectories !== undefined &&
			init.agentCapabilities?.sessionCapabilities?.additionalDirectories !== null;
		const response = await this.withAbort(
			this.withDeadline(
				this.connection.newSession({
					cwd,
					mcpServers,
					...(supportsAdditionalDirs && additionalDirectories?.length ? { additionalDirectories } : {}),
					...(meta ? { _meta: meta } : {}),
				}),
				this.sessionNewTimeoutMs,
				SESSION_NEW_PHASE,
			),
			signal,
		);
		if (typeof response?.sessionId !== "string" || !response.sessionId) {
			throw new AntigravityAcpError("protocol", "Invalid ACP new-session response");
		}
		const session = { ...response, ...decodeSessionState(response) };
		this.sessions.set(session.sessionId, session);
		return session;
	}

	async loadSession(
		sessionId: string,
		cwd: string,
		mcpServers: McpServer[] = [],
		signal?: AbortSignal,
		meta?: SessionMeta,
		additionalDirectories?: string[],
	): Promise<SessionState> {
		const init = await this.initialize();
		const supportsAdditionalDirs =
			init.agentCapabilities?.sessionCapabilities?.additionalDirectories !== undefined &&
			init.agentCapabilities?.sessionCapabilities?.additionalDirectories !== null;
		const response = await this.withAbort(
			this.withDeadline(
				this.connection.loadSession({
					sessionId,
					cwd,
					mcpServers,
					...(supportsAdditionalDirs && additionalDirectories?.length ? { additionalDirectories } : {}),
					...(meta ? { _meta: meta } : {}),
				}),
				this.operationTimeoutMs,
				"session/load",
			),
			signal,
		);
		return this.updateSessionState(sessionId, response);
	}

	async resumeSession(
		sessionId: string,
		cwd: string,
		mcpServers: McpServer[] = [],
		signal?: AbortSignal,
		meta?: SessionMeta,
		additionalDirectories?: string[],
	): Promise<SessionState> {
		const init = await this.initialize();
		const supportsAdditionalDirs =
			init.agentCapabilities?.sessionCapabilities?.additionalDirectories !== undefined &&
			init.agentCapabilities?.sessionCapabilities?.additionalDirectories !== null;
		const response = await this.withAbort(
			this.withDeadline(
				this.connection.resumeSession({
					sessionId,
					cwd,
					mcpServers,
					...(supportsAdditionalDirs && additionalDirectories?.length ? { additionalDirectories } : {}),
					...(meta ? { _meta: meta } : {}),
				}),
				this.operationTimeoutMs,
				"session/resume",
			),
			signal,
		);
		return this.updateSessionState(sessionId, response);
	}

	/** `thinking` names the model family and level that `modelId` is a variant
	 * of. Antigravity 1.4 offers families in the model selector plus a separate
	 * thought_level selector; it accepts a variant ID but reports the family,
	 * so the family and level are set and confirmed one by one instead. */
	async setModel(
		sessionId: string,
		modelId: string,
		signal?: AbortSignal,
		thinking?: { model: string; level: string },
	): Promise<void> {
		await this.initialize(signal);
		// Match the live selectors, not a fixed suffix list: future servers may
		// advertise levels such as `off`. Exact native model IDs take precedence.
		const state = this.getSessionState(sessionId);
		const models = findSessionSelector(state, "model");
		const split = splitSessionModelId(state, modelId) ?? (
			thinking &&
			thinking.model !== modelId &&
			models &&
			selectorValues(models).some((option) => option.value === thinking.model) &&
			!selectorValues(models).some((option) => option.value === modelId)
				? { base: thinking.model, effort: thinking.level }
				: undefined
		);
		if (split) {
			const baseWasCurrent = findSessionSelector(state, "model")?.currentValue === split.base;
			const baseConfirmed = baseWasCurrent || await this.applySelector(sessionId, "model", split.base, signal);
			if (baseConfirmed) {
				// Changing the base may replace the effort selector. Require a fresh
				// confirmation when the base changed or effort differs; never report a
				// partially applied selection as success.
				const currentState = this.getSessionState(sessionId);
				const currentThought = findSessionSelector(currentState, "thought_level");
				if (!currentThought) {
					throw new AntigravityAcpError("protocol", "Antigravity did not confirm the requested thought_level selection");
				}
				const effortConfirmed =
					(baseWasCurrent && currentThought.currentValue === split.effort) ||
					await this.applySelector(sessionId, "thought_level", split.effort, signal);
				if (!effortConfirmed) {
					throw new AntigravityAcpError("protocol", "Antigravity did not confirm the requested thought_level selection");
				}
				if (findSessionSelector(this.getSessionState(sessionId), "model")?.currentValue !== split.base) {
					throw new AntigravityAcpError("protocol", "Antigravity changed the model during thought_level selection");
				}
				return;
			}
		}
		if (await this.applySelector(sessionId, "model", modelId, signal)) return;
		// Older official Antigravity builds still implement this removed draft
		// method. Preserve its classified auth/transport errors and their causes.
		await this.withAbort(
			this.withDeadline(
				this.connection.request("session/set_model", { sessionId, modelId }),
				this.operationTimeoutMs,
				"session/set_model",
			),
			signal,
		);
	}

	async setMode(sessionId: string, modeId: string, signal?: AbortSignal): Promise<void> {
		await this.initialize(signal);
		if (await this.setSelector(sessionId, "mode", modeId, signal)) return;
		await this.withAbort(
			this.withDeadline(
				this.connection.setSessionMode({ sessionId, modeId }),
				this.operationTimeoutMs,
				"session/set_mode",
			),
			signal,
		);
		const state = this.getSessionState(sessionId);
		if (state.modes) this.sessions.set(sessionId, { ...state, modes: { ...state.modes, currentModeId: modeId } });
	}

	getSessionState(sessionId: string): SessionState {
		return this.sessions.get(sessionId) ?? {};
	}

	/** Only cancel inference, never an outstanding tool or permission request. */
	isGenerating(sessionId: string): boolean {
		return this.activeWatchdog(sessionId)?.busy === false;
	}

	/** A parked Pi tool gets the bounded work-inactivity window, not an absolute deadline. */
	holdPromptWatchdog(sessionId: string): () => void {
		return this.activeWatchdog(sessionId)?.hold() ?? (() => undefined);
	}

	async listSessions(cwd: string | undefined, signal?: AbortSignal): Promise<ListSessionsResponse> {
		await this.initialize();
		return this.withAbort(
			this.withDeadline(
				this.connection.listSessions(cwd === undefined ? {} : { cwd }),
				this.operationTimeoutMs,
				"session/list",
			),
			signal,
		);
	}

	async logout(signal?: AbortSignal): Promise<void> {
		await this.initialize();
		await this.withAbort(
			this.withDeadline(this.connection.logout({}), this.operationTimeoutMs, "logout"),
			signal,
		);
	}

	async prompt(request: PromptRequest, signal?: AbortSignal, options?: AntigravityPromptOptions): Promise<PromptResponse> {
		if (signal?.aborted) throw abortError();
		const pending = this.withProgressWatchdog(request, options);
		if (!signal) return pending;

		return new Promise<PromptResponse>((resolve, reject) => {
			let settled = false;
			let aborting = false;
			let cancelTimer: ReturnType<typeof setTimeout> | undefined;
			const finish = (callback: () => void) => {
				if (settled) return;
				settled = true;
				if (cancelTimer) clearTimeout(cancelTimer);
				signal.removeEventListener("abort", onAbort);
				callback();
			};
			const onAbort = () => {
				if (aborting) return;
				aborting = true;
				void this.cancel(request.sessionId).catch(() => undefined);
				cancelTimer = setTimeout(() => {
					void this.close().finally(() => finish(() => reject(abortError())));
				}, 1_500);
			};
			signal.addEventListener("abort", onAbort, { once: true });
			if (signal.aborted) onAbort();
			pending.then(
				(value) => {
					if (aborting && !(options?.returnCancelled && value.stopReason === "cancelled")) finish(() => reject(abortError()));
					else finish(() => resolve(value));
				},
				(error: unknown) => finish(() => reject(aborting ? abortError() : error)),
			);
		});
	}

	async cancel(sessionId: string): Promise<void> {
		await this.connection.cancel({ sessionId });
	}

	async close(): Promise<void> {
		this.closePromise ??= this.process.close();
		await this.closePromise;
	}

	private updateSessionState(sessionId: string, response: unknown): SessionState {
		const state = { ...this.sessions.get(sessionId), ...decodeSessionState(response) };
		this.sessions.set(sessionId, state);
		return state;
	}

	private async setSelector(
		sessionId: string,
		category: SessionSelectorCategory,
		value: string,
		signal?: AbortSignal,
	): Promise<boolean> {
		if (!findSessionSelector(this.getSessionState(sessionId), category)) return false;
		if (await this.applySelector(sessionId, category, value, signal)) return true;
		throw new AntigravityAcpError("protocol", `Antigravity did not confirm the requested ${category} selection`);
	}

	/** A silent mismatch permits model selection to try the legacy method.
	 * Real request failures must propagate without being treated as mismatches. */
	private async applySelector(
		sessionId: string,
		category: SessionSelectorCategory,
		value: string,
		signal?: AbortSignal,
	): Promise<boolean> {
		const selector = findSessionSelector(this.getSessionState(sessionId), category);
		if (!selector) return false;
		const response = await this.withAbort(
			this.withDeadline(
				this.connection.setSessionConfigOption({ sessionId, configId: selector.id, value }),
				this.operationTimeoutMs,
				"session/set_config_option",
			),
			signal,
		);
		const state = this.updateSessionState(sessionId, response);
		return findSessionSelector(state, category)?.currentValue === value;
	}

	private async withAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
		// The operation has already started. Observe it before any cancellation
		// branch closes the transport, even when we will not await its result.
		void promise.catch(() => undefined);
		if (!signal) return promise;
		if (signal.aborted) {
			await this.close();
			throw abortError();
		}
		return new Promise<T>((resolve, reject) => {
			const abort = () => {
				void this.close();
				reject(abortError());
			};
			signal.addEventListener("abort", abort, { once: true });
			promise.then(
				(value) => {
					signal.removeEventListener("abort", abort);
					resolve(value);
				},
				(error: unknown) => {
					signal.removeEventListener("abort", abort);
					reject(classifyError(error));
				},
			);
		});
	}

	private activeWatchdog(sessionId: string): PromptWatchdog | undefined {
		return this.watchdogs.get(sessionId)?.at(-1);
	}

	private async withProgressWatchdog(
		request: PromptRequest,
		options?: AntigravityPromptOptions,
	): Promise<PromptResponse> {
		const existing = this.watchdogs.get(request.sessionId);
		if (existing?.length && !options?.allowConcurrent) {
			throw new AntigravityAcpError("invalid_input", "An ACP prompt is already running for this session");
		}
		const firstEventTimeoutMs = options?.firstEventTimeoutMs;
		// Listen only during this prompt: old errors in stderrTail must not be
		// blamed for a later turn. This connection owns one runtime binding.
		const diagnostics = new BackendDiagnostics();
		const network = this.process.createNetworkActivity();
		const onStderr = (chunk: string) => {
			diagnostics.write(chunk);
			if (diagnostics.error) network?.stop();
		};
		this.process.child.stderr.on("data", onStderr);
		let rejectStall!: (error: Error) => void;
		const stalled = new Promise<never>((_resolve, reject) => { rejectStall = reject; });
		const watchdog: PromptWatchdog = new PromptWatchdog(this.promptIdleTimeoutMs, this.promptWorkIdleTimeoutMs, (busy, ms) => {
			const error = new AntigravityAcpError("timeout",
				`Antigravity ACP session/prompt timed out: no ${busy ? "tool/permission " : ""}progress for ${ms}ms; ` +
				describeBackendSilence(diagnostics.error) + " Retry the turn later or switch models.");
			if (!busy && firstEventTimeoutMs !== undefined && !watchdog.hasReceivedProgress) {
				FIRST_EVENT_STALL_ERRORS.add(error);
			}
			rejectStall(error);
			void this.close().catch(() => undefined);
		}, this.promptStallAbortMs, network && {
			start: (ms) => { if (!diagnostics.error) network.start(ms); },
			stop: () => network.stop(),
			active: (ms) => !diagnostics.error && this.activeWatchdog(request.sessionId) === watchdog && network.active(ms),
		}, firstEventTimeoutMs ?? 60_000, this.handlers.onWait);
		const previous = existing?.at(-1);
		if (previous) watchdog.seedTools(previous.activeTools());
		const stack = existing ?? [];
		stack.push(watchdog);
		if (!existing) this.watchdogs.set(request.sessionId, stack);
		watchdog.arm();
		try {
			return await Promise.race([
				this.connection.prompt(request).catch((error: unknown) => { throw classifyError(error); }),
				this.protocolFailure, this.processFailure, stalled,
			]);
		} finally {
			watchdog.dispose();
			this.process.child.stderr.off("data", onStderr);
			const current = this.watchdogs.get(request.sessionId);
			if (current) {
				const wasTop = current.at(-1) === watchdog;
				const index = current.lastIndexOf(watchdog);
				if (index >= 0) current.splice(index, 1);
				if (current.length === 0) this.watchdogs.delete(request.sessionId);
				else if (wasTop) current.at(-1)?.arm();
			}
		}
	}

	private async withDeadline<T>(promise: Promise<T>, timeoutMs: number, phase: string): Promise<T> {
		let timer: ReturnType<typeof setTimeout> | undefined;
		try {
			return await Promise.race([
				promise.catch((error: unknown) => {
					throw classifyError(error);
				}),
				this.protocolFailure,
				this.processFailure,
				new Promise<never>((_resolve, reject) => {
					timer = setTimeout(() => {
						void this.close();
						reject(new AntigravityAcpError("timeout", `Antigravity ACP ${phase} timed out after ${timeoutMs}ms`));
					}, timeoutMs);
					timer.unref?.();
				}),
			]);
		} finally {
			if (timer) clearTimeout(timer);
		}
	}
}

function classifyError(error: unknown): Error {
	if (error instanceof AntigravityAcpError) return error;
	const structured =
		error instanceof RequestError
			? error
			: error &&
				  typeof error === "object" &&
				  typeof (error as { code?: unknown }).code === "number" &&
				  typeof (error as { message?: unknown }).message === "string"
				? (error as { code: number; message: string; data?: unknown })
				: undefined;
	if (structured) {
		const detail = structuredErrorDetail(structured.data);
		const message = detail ? `${structured.message}: ${detail}` : structured.message;
		if (structured.code === -32000) {
			return new AntigravityAcpError("auth", `Antigravity authentication required: ${message}`, {
				cause: error,
			});
		}
		return new AntigravityAcpError("protocol", `Antigravity ACP error ${structured.code}: ${message}`, {
			cause: error,
		});
	}
	return error instanceof Error ? error : new Error(String(error));
}

function structuredErrorDetail(data: unknown): string | undefined {
	if (!data || typeof data !== "object") return undefined;
	const detail = (data as { details?: unknown }).details;
	return typeof detail === "string" && detail.trim() ? redact(detail.trim()) : undefined;
}
