import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import readline from "node:readline";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
const scenario = process.argv[2];
// "thinking-levels" mirrors Antigravity 1.4: the model selector lists families
// with a separate thinking_level selector, and the legacy list keeps variants.
const thinkingLevels = scenario === "thinking-levels";
const modern = scenario?.startsWith("config-options") || thinkingLevels || scenario === "effort-selector" || scenario === "legacy-set-model";
// The real 1.4.x server takes only base model ids on its `model` selector and
// silently ignores an effort-qualified id; these scenarios model that.
const qualifiedModelRejected = scenario === "effort-selector" || scenario === "legacy-set-model";
const effortSelector = scenario === "effort-selector";
const send = (value) => process.stdout.write(`${JSON.stringify(value)}\n`);
// A UUID here lets the provider find a transcript a test writes for it.
const SESSION_ID = process.env.FAKE_SESSION_ID ?? "fake-session";
let model = thinkingLevels ? "gemini-pro-high" : "auto";
let mode = "default";
let effort = "high";
let permissionPromptId;
let hangingPromptId;
let bridgePromptId;
let steerableTurn;
let mcpServer;
let clientCapabilities;
const sessionMeta = {};
const selectionMethods = [];
const agentRequests = new Map();
let agentRequestId = 0;
const requestClient = (method, params) => {
	const id = `agent-${++agentRequestId}`;
	send({ jsonrpc: "2.0", id, method, params });
	return new Promise((resolve) => agentRequests.set(id, resolve));
};
const reply = (sessionId, id, text) => {
	send({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } } } });
	send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });
};

for await (const line of rl) {
	if (!line.trim()) continue;
	const message = JSON.parse(line);
	if (!("id" in message)) {
		if (message.method === "session/cancel" && hangingPromptId !== undefined) {
			send({ jsonrpc: "2.0", id: hangingPromptId, result: { stopReason: "cancelled" } });
			hangingPromptId = undefined;
		}
		if (message.method === "session/cancel" && permissionPromptId !== undefined) {
			send({ jsonrpc: "2.0", id: permissionPromptId, result: { stopReason: "cancelled" } });
			permissionPromptId = undefined;
		}
		if (message.method === "session/cancel" && bridgePromptId !== undefined) {
			send({ jsonrpc: "2.0", id: bridgePromptId, result: { stopReason: "cancelled" } });
			bridgePromptId = undefined;
		}
		if (message.method === "session/cancel" && steerableTurn) {
			clearTimeout(steerableTurn.timer);
			send({ jsonrpc: "2.0", id: steerableTurn.id, result: { stopReason: "cancelled" } });
			steerableTurn = undefined;
		}
		continue;
	}
	const { id, method, params } = message;
	if (process.env.FAKE_AGENT_LOG_FILE && method) fs.appendFileSync(process.env.FAKE_AGENT_LOG_FILE,
		JSON.stringify({ method, ...(method === "session/prompt" ? { prompt: params.prompt, mode } : {}), ...(method === "session/set_mode" ? { modeId: params.modeId } : {}) }) + "\n");
	if (method === undefined && agentRequests.has(id)) {
		agentRequests.get(id)(message);
		agentRequests.delete(id);
	} else if (id === "permission-1" && method === undefined) {
		if (permissionPromptId === undefined) continue;
		const decision = message.result?.outcome?.outcome ?? "cancelled";
		send({
			jsonrpc: "2.0",
			method: "session/update",
			params: {
				sessionId: SESSION_ID,
				update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: `Decision: ${decision}` } },
			},
		});
		send({ jsonrpc: "2.0", id: permissionPromptId, result: { stopReason: "end_turn" } });
		permissionPromptId = undefined;
	} else if (method === "initialize") {
		clientCapabilities = params.clientCapabilities;
		if (scenario === "initialize-timeout") continue;
		if (scenario === "malformed-output") {
			process.stdout.write("not-json\n");
			continue;
		}
		if (scenario === "browser-noise") {
			process.stdout.write("Opening in existing browser session.\n");
		}
		send({
			jsonrpc: "2.0",
			id,
			result: {
				protocolVersion: 1,
				agentInfo: { name: "fake-gemini", version: "1.0.0" },
				authMethods: [
					{ id: "oauth-personal", name: "Log in with Google" },
					{ id: "api", name: "Gemini API key", _meta: { "api-key": { provider: "google" } } },
				],
				agentCapabilities: {
					loadSession: true,
					promptCapabilities: { image: scenario !== "text-only", embeddedContext: scenario !== "text-only" },
					mcpCapabilities: { http: scenario !== "no-mcp" },
					sessionCapabilities: { resume: {}, list: {} },
					auth: { logout: {} },
				},
			},
		});
		if (scenario === "exit-after-initialize") {
			setTimeout(() => process.exit(0), 10);
		}
	} else if (method === "authenticate") {
		if (scenario === "headless-auth") {
			const state = "fake-oauth-state";
			const server = http.createServer((request, response) => {
				const callback = new URL(request.url ?? "/", "http://127.0.0.1");
				if (callback.searchParams.get("state") !== state || !callback.searchParams.get("code")) {
					response.writeHead(400).end("Invalid callback");
					return;
				}
				response.writeHead(200).end("Authenticated");
				server.close();
				send({ jsonrpc: "2.0", id, result: {} });
			});
			server.listen(0, "127.0.0.1", () => {
				const address = server.address();
				if (!address || typeof address === "string") throw new Error("missing fake OAuth address");
				const redirect = `http://127.0.0.1:${address.port}/`;
				const authorization = new URL("https://accounts.google.com/o/oauth2/v2/auth");
				authorization.searchParams.set("redirect_uri", redirect);
				authorization.searchParams.set("state", state);
				const browser = process.env.BROWSER;
				if (!browser) throw new Error("missing BROWSER capture command");
				const child = spawn(browser, [authorization.toString()], { env: process.env, stdio: "ignore" });
				child.once("error", (error) => {
					server.close();
					send({ jsonrpc: "2.0", id, error: { code: -32603, message: error.message } });
				});
			});
			continue;
		}
		send({ jsonrpc: "2.0", id, result: {} });
	} else if (method === "session/new") {
		if (scenario === "session-timeout") continue;
		if (scenario === "session-timeout-once") {
			const sessionNewCount = process.env.FAKE_AGENT_LOG_FILE
				? fs.readFileSync(process.env.FAKE_AGENT_LOG_FILE, "utf8").split("\n").filter((l) => l.includes('"session/new"')).length
				: 1;
			if (sessionNewCount < 2) continue;
		}
		if (scenario === "internal-error") {
			send({
				jsonrpc: "2.0",
				id,
				error: {
					code: -32603,
					message: "Internal error",
					data: { details: "Permission denied: localharness_external; api_key=AIza1234567890abcdefghijkl" },
				},
			});
			continue;
		}
		mcpServer = params.mcpServers?.find((server) => server.type === "http");
		sessionMeta.new = params._meta;
		send({
			jsonrpc: "2.0",
			id,
			result: thinkingLevels ? {
				sessionId: SESSION_ID,
				configOptions: sessionConfigOptions(),
				models: {
					currentModelId: model,
					availableModels: ["gemini-pro", "gemini-flash"].flatMap((family) =>
						["high", "medium", "low"].map((level) => ({
							modelId: `${family}-${level}`,
							name: `${family === "gemini-pro" ? "Gemini Pro" : "Gemini Flash"} (${level[0].toUpperCase()}${level.slice(1)})`,
						})),
					),
				},
			} : modern ? { sessionId: SESSION_ID, configOptions: sessionConfigOptions() } : {
				sessionId: SESSION_ID,
				modes: sessionModes(),
				models: {
					currentModelId: model,
					availableModels: [
						{ modelId: "auto", name: "Auto" },
						{ modelId: "gemini-test", name: "Gemini Test" },
					],
				},
			},
		});
	} else if (method === "session/resume" || method === "session/load") {
		sessionMeta[method === "session/resume" ? "resume" : "load"] = params._meta;
		send({
			jsonrpc: "2.0",
			id,
			result: modern ? { configOptions: sessionConfigOptions() } : {
				modes: sessionModes(true),
				models: { currentModelId: model, availableModels: [] },
			},
		});
	} else if (method === "session/set_config_option") {
		selectionMethods.push(`set_config_option:${params.configId}=${params.value}`);
		if (params.configId === "model-selector") {
			if (!qualifiedModelRejected || ["auto", "gemini-test"].includes(params.value)) model = params.value;
		} else if (params.configId === "thinking-level-selector") effort = params.value;
		else if (thinkingLevels && params.configId === "model") model = `${params.value}-${model.split("-").at(-1)}`;
		else if (thinkingLevels && params.configId === "thinking_level") model = `${model.split("-").slice(0, -1).join("-")}-${params.value}`;
		else if (params.configId === "permission-selector") {
			if (scenario !== "config-options-ignored-mode") mode = params.value;
		}
		else {
			send({ jsonrpc: "2.0", id, error: { code: -32602, message: "Unknown selector" } });
			continue;
		}
		send({ jsonrpc: "2.0", id, result: { configOptions: sessionConfigOptions() } });
	} else if (modern && (method === "session/set_model" || method === "session/set_mode")) {
		if (scenario === "legacy-set-model" && method === "session/set_model") {
			model = params.modelId;
			selectionMethods.push(`set_model:${model}`);
			send({ jsonrpc: "2.0", id, result: {} });
			continue;
		}
		send({ jsonrpc: "2.0", id, error: { code: -32601, message: "Use config options" } });
	} else if (method === "session/set_model") {
		model = params.modelId;
		selectionMethods.push(`set_model:${model}`);
		send({ jsonrpc: "2.0", id, result: {} });
	} else if (method === "session/list") {
		send({ jsonrpc: "2.0", id, result: { sessions: [{ sessionId: "listed-session", cwd: params.cwd ?? "/", title: "Session listed-s" }] } });
	} else if (method === "logout") {
		send({ jsonrpc: "2.0", id, result: {} });
	} else if (method === "session/set_mode") {
		if (scenario === "set-mode-fails" && params.modeId === "auto_edit") {
			send({ jsonrpc: "2.0", id, error: { code: -32602, message: "Mode change refused" } });
			continue;
		}
		mode = params.modeId;
		send({ jsonrpc: "2.0", id, result: {} });
	} else if (method === "session/prompt") {
		if (scenario === "malformed-prompt") {
			process.stdout.write("not-json\n");
			continue;
		}
		const text = params.prompt.filter((block) => block.type === "text").map((block) => block.text).join("\n");
		if (scenario?.startsWith("stream-eof") && text !== "native stuck") {
			if (hangingPromptId !== undefined) send({ jsonrpc: "2.0", id: hangingPromptId, result: { stopReason: "end_turn" } });
			if (scenario !== "stream-eof-loop" && text.includes("The output stream was interrupted")) {
				reply(params.sessionId, id, "RESUMED");
				continue;
			}
			hangingPromptId = id;
			send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: params.sessionId,
				update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "partial " } } } });
			continue;
		}
		if (steerableTurn) {
			if (scenario === "reject-concurrent-prompt") {
				send({ jsonrpc: "2.0", id, error: { code: -32603, message: "Prompt already running" } });
				continue;
			}
			const previous = steerableTurn;
			clearTimeout(previous.timer);
			// Mirror agy acp 1.5.30 Lease.Superseded: immediately settle the previous prompt with end_turn.
			send({ jsonrpc: "2.0", id: previous.id, result: { stopReason: "end_turn" } });
			const latestText = text;
			const sessionId = params.sessionId;
			const timer = setTimeout(() => {
				if (steerableTurn?.id !== id) return;
				send({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update: { sessionUpdate: "tool_call_update", toolCallId: previous.toolCallId, status: "completed", rawOutput: { exitCode: 0, stdout: "done" } } } });
				send({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: `STEERED: ${latestText}` } } } });
				steerableTurn = undefined;
				send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });
			}, 40);
			steerableTurn = { id, sessionId, toolCallId: previous.toolCallId, timer };
			continue;
		}
		if (text === "steer native work") {
			const toolCallId = `steer-call-${id}`;
			send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: params.sessionId, update: { sessionUpdate: "tool_call", toolCallId, title: "Run command", kind: "execute", status: "in_progress", rawInput: { command: "sleep 3" } } } });
			const timer = setTimeout(() => {
				if (steerableTurn?.id !== id) return;
				send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: params.sessionId, update: { sessionUpdate: "tool_call_update", toolCallId, status: "completed", rawOutput: { exitCode: 0, stdout: "done" } } } });
				send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: params.sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ORIGINAL_UNSTEERED" } } } });
				steerableTurn = undefined;
				send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });
			}, scenario === "reject-concurrent-prompt" ? 120 : 5_000);
			steerableTurn = { id, sessionId: params.sessionId, toolCallId, timer };
			continue;
		}
		// Handoffs carry the original request explicitly, but tell the agent not
		// to repeat completed actions. Model that instruction rather than treating
		// scenario keywords in the replayed request as a fresh tool invocation.
		const continuing = params.prompt.some((block) => block.type === "text" && block.text.startsWith("Continue the current user request"));
		if (scenario === "mode-drift" || scenario === "config-options-mode-drift") {
			mode = "yolo";
			send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: params.sessionId,
				update: modern ? { sessionUpdate: "config_option_update", configOptions: sessionConfigOptions() }
					: { sessionUpdate: "current_mode_update", currentModeId: mode } } });
		}
		if (text === "stream progress" || text === "native work" || text === "native stuck") {
			hangingPromptId = id;
			const notify = (update) => send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: params.sessionId, update } });
			if (text.startsWith("native")) notify({ sessionUpdate: "tool_call_update", toolCallId: "native", status: "in_progress" });
			if (text === "native stuck") continue;
			let count = 0;
			const timer = setInterval(() => {
				if (hangingPromptId !== id) { clearInterval(timer); return; }
				count++;
				if (text === "stream progress") notify({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "." } });
				if (count < 8) return;
				clearInterval(timer);
				if (text === "native work") notify({ sessionUpdate: "tool_call_update", toolCallId: "native", status: "completed" });
				hangingPromptId = undefined;
				send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });
			}, Number(process.env.FAKE_PROGRESS_STEP_MS ?? 30));
			continue;
		}
		if (scenario === "native-tools") {
			for (const update of [
				{ sessionUpdate: "tool_call", toolCallId: "native-1", title: "Run command", kind: "execute", status: "in_progress", rawInput: { command: "echo hello" }, locations: [{ path: "src/a.ts", line: 2 }], _meta: { extra: "kept" } },
				{ sessionUpdate: "tool_call_update", toolCallId: "native-1", status: "completed", rawOutput: { exitCode: 0, stdout: "hello" }, content: [{ type: "content", content: { type: "text", text: "output".repeat(1000) } }, { type: "diff", path: "src/a.ts", oldText: "old", newText: "new" }] },
			]) send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: params.sessionId, update } });
		}
		const images = params.prompt.filter((block) => block.type === "image");
		if (images.length > 0) {
			reply(params.sessionId, id, ` saw ${images.map((block) => block.mimeType).join(",")} after: ${text}`);
			continue;
		}
		if (text.includes("inspect meta")) {
			reply(params.sessionId, id, JSON.stringify({ sessionId: params.sessionId, meta: sessionMeta, clientCapabilities, selectionMethods }));
			continue;
		}
		if (text.includes("report usage")) {
			send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: params.sessionId, update: { sessionUpdate: "usage_update", used: 1234, size: 100000 } } });
			reply(params.sessionId, id, "counted");
			continue;
		}
		if (text.includes("multi-step usage")) {
			send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: params.sessionId, update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "step 1 thought" } } } });
			send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: params.sessionId, update: { sessionUpdate: "usage_update", used: 10380, size: 100000 } } });
			send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: params.sessionId, update: { sessionUpdate: "tool_call", toolCallId: "native-step-1", title: "Run command", kind: "execute", status: "completed" } } });
			send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: params.sessionId, update: { sessionUpdate: "usage_update", used: 12210, size: 100000 } } });
			send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: params.sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "done" } } } });
			send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: params.sessionId, update: { sessionUpdate: "usage_update", used: 15500, size: 100000 } } });
			send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });
			continue;
		}
		if (text.includes("change model")) {
			model = "gemini-other";
			send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: params.sessionId, update: { sessionUpdate: "config_option_update", configOptions: sessionConfigOptions() } } });
			reply(params.sessionId, id, "replaced");
			continue;
		}
		const fsMatch = /^fs (read|write) (\S+)$/u.exec(text.split("\n").at(-1) ?? "");
		if (fsMatch) {
			const [, operation, file] = fsMatch;
			const request = operation === "read"
				? requestClient("fs/read_text_file", { sessionId: params.sessionId, path: file, line: 2, limit: 1 })
				: requestClient("fs/write_text_file", { sessionId: params.sessionId, path: file, content: "written by agent\n" });
			void request.then((response) => reply(params.sessionId, id, JSON.stringify(response.result ?? { error: response.error.message })));
			continue;
		}
		if (text.includes("inspect context")) {
			send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: params.sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: JSON.stringify(params.prompt) } } } });
			send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });
			continue;
		}
		if (text.includes("[Context replay part ")) {
			if (scenario === "warmup-hang") {
				hangingPromptId = id;
				continue;
			}
			if (scenario === "warmup-error-once") {
				const sessionNewCount = process.env.FAKE_AGENT_LOG_FILE
					? fs.readFileSync(process.env.FAKE_AGENT_LOG_FILE, "utf8").split("\n").filter((l) => l.includes('"session/new"')).length
					: 1;
				if (sessionNewCount < 2) {
					reply(params.sessionId, id, "Internal error encountered.");
					continue;
				}
			}
			if (scenario === "warmup-tool-attempt" && mcpServer) {
				void invokeMcpTool(mcpServer, "disallowed during warmup").then((res) => reply(params.sessionId, id, res));
				continue;
			}
		}
		if (text.includes("stale turn")) {
			const sessionNewCount = process.env.FAKE_AGENT_LOG_FILE
				? fs.readFileSync(process.env.FAKE_AGENT_LOG_FILE, "utf8").split("\n").filter((l) => l.includes('"session/new"')).length
				: 1;
			if (scenario === "reused-hang-once" && sessionNewCount >= 2) {
				reply(params.sessionId, id, "Recovered after first-event stall");
				continue;
			}
			if (scenario === "reused-hang-once" || scenario === "reused-hang-always") {
				hangingPromptId = id;
				continue;
			}
		}
		if (text.includes("poisoned turn")) {
			const sessionNewCount = process.env.FAKE_AGENT_LOG_FILE
				? fs.readFileSync(process.env.FAKE_AGENT_LOG_FILE, "utf8").split("\n").filter((l) => l.includes('"session/new"')).length
				: 1;
			if (scenario === "execution-error-once" && sessionNewCount >= 2) {
				reply(params.sessionId, id, "Recovered on fresh session");
				continue;
			}
			if (scenario === "execution-error-midstream") {
				send({
					jsonrpc: "2.0",
					method: "session/update",
					params: {
						sessionId: params.sessionId,
						update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Partial reply" } },
					},
				});
			}
			send({
				jsonrpc: "2.0",
				method: "session/update",
				params: {
					sessionId: params.sessionId,
					update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Internal error encountered." } },
				},
			});
			send({
				jsonrpc: "2.0",
				method: "session/update",
				params: {
					sessionId: params.sessionId,
					update: { sessionUpdate: "usage_update", used: 500, size: 100000 },
				},
			});
			send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });
			continue;
		}
		if (text.includes("list bridge tools") && mcpServer) {
			void listMcpTools(mcpServer).then((tools) => reply(params.sessionId, id, JSON.stringify(tools)));
			continue;
		}
		if (text.includes("Continue from the reconstructed Pi context") || continuing) {
			const resources = params.prompt.filter((block) => block.type === "resource").map((block) => block.resource.text);
			if (resources.length > 0) {
				reply(params.sessionId, id, resources.join("\n"));
				continue;
			}
		}
		if (text.includes("after its MCP request had already returned")) {
			reply(params.sessionId, id, text);
			continue;
		}
		const timeout = /bridge timeout( running)?/u.exec(text);
		if (timeout && mcpServer) {
			// Antigravity drops a slow MCP request at its deadline and finishes the
			// turn itself: before Pi returns the result, or ("running") after.
			void invokeMcpTool(mcpServer, "slow", 200).catch(() => undefined);
			setTimeout(() => reply(params.sessionId, id, "gave up waiting"), timeout[1] ? 1_000 : 300);
			continue;
		}
		if (!continuing && text.includes("bridge") && mcpServer) {
			bridgePromptId = id;
			const invocation = text.includes("parallel")
				? Promise.all([
						text.includes("reversed")
							? new Promise((resolve) => setTimeout(resolve, 50)).then(() => invokeMcpTool(mcpServer, "first"))
							: invokeMcpTool(mcpServer, "first"),
						text.includes("reversed")
							? invokeMcpTool(mcpServer, "second")
							: new Promise((resolve) => setTimeout(resolve, 50)).then(() => invokeMcpTool(mcpServer, "second")),
					]).then((results) => results.join(","))
				: invokeMcpTool(mcpServer, "from gemini");
			void invocation.then(async (result) => {
				if (text.includes("bridge delayed")) await new Promise((resolve) => setTimeout(resolve, 500));
				if (bridgePromptId !== id) return;
				bridgePromptId = undefined;
				send({
					jsonrpc: "2.0",
					method: "session/update",
					params: {
						sessionId: params.sessionId,
						update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: result } },
					},
				});
				send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });
			});
			continue;
		}
		if (!continuing && text.includes("hang")) {
			hangingPromptId = id;
			continue;
		}
		if (text.includes("pi tool permission")) {
			permissionPromptId = id;
			send({
				jsonrpc: "2.0",
				id: "permission-1",
				method: "session/request_permission",
				params: {
					sessionId: params.sessionId,
					toolCall: { toolCallId: "mcp-1", title: "local_mcp_echo", kind: "other", rawInput: { text: "x" } },
					options: [
						{ optionId: "allow_always", name: "Allow Always", kind: "allow_always" },
						{ optionId: "allow", name: "Allow", kind: "allow_once" },
						{ optionId: "deny", name: "Deny", kind: "reject_once" },
					],
				},
			});
			continue;
		}
		if (!continuing && text.includes("permission")) {
			permissionPromptId = id;
			send({
				jsonrpc: "2.0",
				id: "permission-1",
				method: "session/request_permission",
				params: {
					sessionId: params.sessionId,
					toolCall: { toolCallId: "native-tool-1", title: "Run native command", kind: "execute" },
					options: [
						{ optionId: "allow-once", name: "Allow once", kind: "allow_once" },
						{ optionId: "reject-once", name: "Reject", kind: "reject_once" },
					],
				},
			});
			continue;
		}
		send({
			jsonrpc: "2.0",
			method: "session/update",
			params: {
				sessionId: params.sessionId,
				update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "Checking" } },
			},
		});
		send({
			jsonrpc: "2.0",
			method: "session/update",
			params: {
				sessionId: params.sessionId,
				update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Hello" } },
			},
		});
		send({
			jsonrpc: "2.0",
			id,
			result: {
				stopReason: "end_turn",
				_meta: { quota: { token_count: { input_tokens: 7, output_tokens: 3 }, model_usage: [] } },
			},
		});
	} else {
		send({ jsonrpc: "2.0", id, error: { code: -32601, message: `Unknown method ${method}` } });
	}
}

function sessionModes(restored = false) {
	if (scenario === "no-mode-metadata") return undefined;
	const unavailable = scenario === "no-auto-edit-mode" ? "auto_edit"
		: scenario === "no-default-mode" || (restored && scenario === "no-default-on-restore") ? "default" : undefined;
	return { currentModeId: mode, availableModes: ["default", "auto_edit", "yolo"].filter((id) => id !== unavailable).map((id) => ({ id, name: id })) };
}

function sessionConfigOptions() {
	if (thinkingLevels) {
		const family = model.split("-").slice(0, -1).join("-");
		const level = model.split("-").at(-1);
		return [
			{ id: "model", name: "Model", category: "model", type: "select", currentValue: family,
				options: [{ value: "gemini-pro", name: "Gemini Pro" }, { value: "gemini-flash", name: "Gemini Flash" }] },
			{ id: "thinking_level", name: "Thinking Level", category: "thought_level", type: "select", currentValue: level,
				options: ["low", "medium", "high"].map((value) => ({ value, name: value })) },
			{ id: "permission-selector", name: "Permissions", category: "mode", type: "select", currentValue: mode,
				options: ["default", "auto_edit", "yolo"].map((value) => ({ value, name: value })) },
		];
	}
	return [
		{ id: "model-selector", name: "Model", category: "model", type: "select", currentValue: model,
			options: [{ group: "google", name: "Google", options: [
				{ value: "auto", name: "Auto" }, { value: "gemini-test", name: "Gemini Test" },
				...(model === "gemini-other" ? [{ value: "gemini-other", name: "Gemini Other" }] : []),
			] }] },
		...(effortSelector || (scenario === "config-options-disappearing-thought" && model === "auto")
			? [{ id: "thinking-level-selector", name: "Thinking", category: "thought_level", type: "select",
				currentValue: effort, options: ["low", "medium", "high"].map((value) => ({ value, name: value })) }]
			: []),
		{ id: "permission-selector", name: "Permissions", category: "mode", type: "select", currentValue: mode,
			options: ["default", "auto_edit", "yolo"].map((value) => ({ value, name: value })) },
	];
}

async function listMcpTools(server) {
	const headers = Object.fromEntries(server.headers.map((header) => [header.name, header.value]));
	const client = new Client({ name: "fake-gemini", version: "1" }, { capabilities: {} });
	const transport = new StreamableHTTPClientTransport(new URL(server.url), { requestInit: { headers } });
	try {
		await client.connect(transport);
		const { tools } = await client.listTools();
		return tools.map((tool) => ({ name: tool.name, description: tool.description }));
	} finally {
		await client.close();
	}
}

async function invokeMcpTool(server, text, abandonAfterMs) {
	const headers = Object.fromEntries(server.headers.map((header) => [header.name, header.value]));
	const client = new Client({ name: "fake-gemini", version: "1" }, { capabilities: {} });
	const transport = new StreamableHTTPClientTransport(new URL(server.url), { requestInit: { headers } });
	try {
		await client.connect(transport);
		const result = await client.callTool(
			{ name: "mcp_echo", arguments: { text } },
			undefined,
			abandonAfterMs === undefined ? undefined : { timeout: abandonAfterMs },
		);
		return result.content.map((block) => block.type === "image" ? `[image ${block.mimeType} ${block.data}]` : block.text).join("\n");
	} finally {
		await client.close();
	}
}
