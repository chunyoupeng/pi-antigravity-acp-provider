import type { McpServer as AcpMcpServer } from "@agentclientprotocol/sdk";
import type { JsonObject, Tool } from "@earendil-works/pi-ai";
import {
	CallToolRequestSchema,
	ListToolsRequestSchema,
	type CallToolResult,
} from "@modelcontextprotocol/sdk/types.js";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { Value } from "typebox/value";

import { AntigravityAcpError } from "../acp/errors.js";
import { PACKAGE_VERSION, PERMISSION_TOOL_NAME } from "../constants.js";
import { projectToolSchema } from "./schema.js";

const BODY_LIMIT = 1024 * 1024;
const MAX_TOOLS = 64;
export const BRIDGE_NAME = "local";
export const MCP_TOOL_PREFIX = "mcp_";
/** Pi core tools superseded when Antigravity's native file and shell tools are active. */
export const NATIVE_REPLACED_PI_TOOLS: ReadonlySet<string> = new Set(["read", "write", "edit", "bash"]);

interface BridgeTool {
	mcpName: string;
	piName: string;
	description: string;
	inputSchema: Record<string, unknown>;
	originalSchema: Tool["parameters"];
}

export interface PiToolInvocation {
	id: string;
	name: string;
	arguments: JsonObject;
}

export interface PiMcpBridgeOptions {
	tools: readonly Tool[];
	/** `abandoned` aborts when the agent drops the HTTP request, e.g. after
	 * Antigravity's 3-minute MCP deadline, before the result was sent. */
	onCall: (invocation: PiToolInvocation, abandoned: AbortSignal) => Promise<CallToolResult>;
}

export interface ToolOmission {
	name: string;
	reason: string;
}

export function piToolFingerprint(tools: readonly Tool[]): string {
	const omissions: ToolOmission[] = [];
	const projected = projectTools(tools, omissions);
	return projectionFingerprint(projected, omissions);
}

function projectionFingerprint(tools: BridgeTool[], omissions: ToolOmission[]): string {
	return JSON.stringify([tools.map((tool) => [tool.mcpName, tool.description, tool.inputSchema]), omissions]);
}

export function planToolProjection(tools: readonly Tool[]): ToolOmission[] {
	const omissions: ToolOmission[] = [];
	projectTools(tools, omissions);
	return omissions;
}

export class PiMcpBridge {
	readonly fingerprint: string;
	readonly omissions: ToolOmission[] = [];
	private readonly token = crypto.randomUUID().replaceAll("-", "");
	private readonly tools: BridgeTool[];
	private server: ReturnType<typeof createServer> | undefined;
	private url: string | undefined;

	constructor(private readonly options: PiMcpBridgeOptions) {
		this.tools = projectTools(options.tools, this.omissions);
		this.fingerprint = projectionFingerprint(this.tools, this.omissions);
	}

	get empty(): boolean {
		return this.tools.length === 0;
	}

	/** Whether an ACP tool activity or permission request is about one of this
	 * bridge's calls. Pi shows and governs those as its own tool calls. */
	reports(title: string | null | undefined, meta: unknown): boolean {
		const mcp = meta && typeof meta === "object" ? (meta as { mcp?: { server?: unknown; tool?: unknown } }).mcp : undefined;
		if (mcp?.server === BRIDGE_NAME) return true;
		// Activity rows read "Running mcp_read"; permission requests "local_mcp_read" or "Run mcp_read?".
		const name = /^(?:Running |Run )?(?:(?:mcp_)?local_)?(\S+?)\??$/u.exec(title ?? "")?.[1];
		return name !== undefined && this.tools.some((tool) => tool.mcpName === name || tool.piName === name);
	}

	async start(): Promise<AcpMcpServer | undefined> {
		if (this.empty) return undefined;
		if (this.server && this.url) return this.descriptor();
		this.server = createServer((request, response) => {
			void this.handle(request, response).catch(() => {
				if (!response.headersSent) response.writeHead(500, { "content-type": "application/json" });
				response.end(JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32603, message: "MCP bridge error" } }));
			});
		});
		this.server.maxConnections = 8;
		await new Promise<void>((resolve, reject) => {
			this.server?.once("error", reject);
			this.server?.listen(0, "127.0.0.1", resolve);
		});
		const address = this.server.address();
		if (!address || typeof address === "string") throw new AntigravityAcpError("spawn", "MCP bridge failed to bind");
		this.url = `http://127.0.0.1:${address.port}/mcp`;
		return this.descriptor();
	}

	async close(): Promise<void> {
		const server = this.server;
		this.server = undefined;
		this.url = undefined;
		if (!server) return;
		await new Promise<void>((resolve) => server.close(() => resolve()));
	}

	private descriptor(): AcpMcpServer {
		if (!this.url) throw new AntigravityAcpError("spawn", "MCP bridge is not listening");
		return {
			type: "http",
			name: BRIDGE_NAME,
			url: this.url,
			headers: [{ name: "Authorization", value: `Bearer ${this.token}` }],
		};
	}

	private async handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
		if (request.url !== "/mcp" || request.method !== "POST") {
			response.writeHead(405).end();
			return;
		}
		if (!validBearerToken(request.headers.authorization, this.token)) {
			response.writeHead(401).end();
			return;
		}
		const body = await readJson(request);
		const abandoned = new AbortController();
		response.once("close", () => {
			if (!response.writableFinished) abandoned.abort();
		});
		const protocol = new Server(
			{ name: "local-mcp-tools", version: PACKAGE_VERSION },
			{ capabilities: { tools: {} } },
		);
		protocol.setRequestHandler(ListToolsRequestSchema, () => ({
			tools: this.tools.map((tool) => ({
				name: tool.mcpName,
				description: tool.description,
				inputSchema: tool.inputSchema as { type: "object"; properties?: Record<string, object> },
				// agy 1.5.27 lazy-loads client MCP tools via call_mcp_tool + default <mcp_servers>
				// prompt instructions, which pi-acp-bridge's excludeDefaultComponents omits.
				_meta: { "antigravity/alwaysLoad": true },
			})),
		}));
		protocol.setRequestHandler(CallToolRequestSchema, async (call) => {
			const tool = this.tools.find(
				(candidate) => candidate.mcpName === call.params.name || candidate.piName === call.params.name,
			);
			if (!tool) return toolError("Unknown or inactive tool");
			const args = call.params.arguments ?? {};
			try {
				if (!Value.Check(tool.originalSchema, args)) {
					return toolError("Arguments failed the tool schema");
				}
			} catch {
				return toolError("The tool schema could not validate these arguments");
			}
			return this.options.onCall(
				{ id: crypto.randomUUID(), name: tool.piName, arguments: args as JsonObject },
				abandoned.signal,
			);
		});
		const transport = new StreamableHTTPServerTransport(
			{ sessionIdGenerator: undefined } as unknown as ConstructorParameters<
				typeof StreamableHTTPServerTransport
			>[0],
		);
		try {
			await protocol.connect(transport as Parameters<typeof protocol.connect>[0]);
			await transport.handleRequest(request, response, body);
		} finally {
			await transport.close();
			await protocol.close();
		}
	}
}

function projectTools(
	tools: readonly Tool[],
	omissions: ToolOmission[],
): BridgeTool[] {
	const output: BridgeTool[] = [];
	const names = new Set<string>();
	for (const tool of tools) {
		if (tool.name === PERMISSION_TOOL_NAME || NATIVE_REPLACED_PI_TOOLS.has(tool.name)) continue;
		if (output.length >= MAX_TOOLS) {
			omissions.push({ name: tool.name, reason: `Tool limit ${MAX_TOOLS} reached` });
			continue;
		}
		const mcpName = `${MCP_TOOL_PREFIX}${tool.name}`.replace(/[^a-zA-Z0-9_-]/gu, "_").slice(0, 64);
		if (!mcpName || names.has(mcpName)) {
			omissions.push({ name: tool.name, reason: "duplicate or invalid projected name" });
			continue;
		}
		const projected = projectToolSchema(tool.parameters);
		if ("reason" in projected) {
			omissions.push({ name: tool.name, reason: `schema omitted (${projected.reason})` });
			continue;
		}
		const inputSchema = projected.schema;
		names.add(mcpName);
		output.push({
			mcpName,
			piName: tool.name,
			description: adaptToolDescription(tool),
			inputSchema,
			originalSchema: tool.parameters,
		});
	}
	return output;
}

const SWITCH_WORKSPACE_ACP_NOTE =
	"Note: this updates the session workspace context (instructions, skills, memory, and mcp_* tools) but does NOT change native run_command's working directory; still prefer absolute paths (or git -C / explicit cd) in run_command.";

function adaptToolDescription(tool: Tool): string {
	if (tool.name !== "switch_workspace") return tool.description;
	const base = tool.description.replace(
		/\bUpdates all file and shell tools,/u,
		"Updates MCP tools (not native run_command's cwd),",
	);
	return base ? `${base}\n\n${SWITCH_WORKSPACE_ACP_NOTE}` : SWITCH_WORKSPACE_ACP_NOTE;
}

async function readJson(request: IncomingMessage): Promise<unknown> {
	const chunks: Buffer[] = [];
	let size = 0;
	for await (const chunk of request) {
		const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
		size += bytes.length;
		if (size > BODY_LIMIT) throw new AntigravityAcpError("invalid_input", "MCP request body is too large");
		chunks.push(bytes);
	}
	return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

function validBearerToken(header: string | undefined, token: string): boolean {
	const actual = Buffer.from(header ?? "");
	const expected = Buffer.from(`Bearer ${token}`);
	return actual.byteLength === expected.byteLength && timingSafeEqual(actual, expected);
}

function toolError(text: string): CallToolResult {
	return { content: [{ type: "text", text }], isError: true };
}
