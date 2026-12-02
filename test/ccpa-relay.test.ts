import { execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import http2 from "node:http2";
import https from "node:https";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { afterEach, describe, expect, it } from "vitest";

import {
	CCPA_BASE_URL_ENV,
	CCPA_RELAY_ENABLED_ENV,
	formatInferenceHeartbeat,
	resolveProxyUrl,
	shouldBypassProxy,
	shouldStartCcpaRelay,
	startCcpaRelay,
	type CcpaRelayHandle,
} from "../src/acp/ccpa-relay.mjs";
import { AntigravityProcess } from "../src/acp/process.js";

const relays: CcpaRelayHandle[] = [];
const servers: Array<http.Server | https.Server | http2.Http2SecureServer | net.Server> = [];
const tempDirs: string[] = [];

afterEach(async () => {
	await Promise.all(relays.splice(0).map((relay) => relay.close()));
	await Promise.all(
		servers.splice(0).map(
			(server) =>
				new Promise<void>((resolve) => {
					server.close(() => resolve());
					(server as http.Server).closeAllConnections?.();
				}),
		),
	);
	for (const dir of tempDirs.splice(0)) {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

async function listenServer<T extends http.Server | https.Server | http2.Http2SecureServer | net.Server>(server: T): Promise<{ server: T; port: number }> {
	servers.push(server);
	await new Promise<void>((resolve, reject) => {
		server.once("error", reject);
		server.listen(0, "127.0.0.1", () => {
			server.removeListener("error", reject);
			resolve();
		});
	});
	const address = server.address();
	if (!address || typeof address === "string") throw new Error("Failed to bind server");
	return { server, port: address.port };
}

function createSelfSignedCert(): { keyPath: string; certPath: string } {
	const certDir = fs.mkdtempSync(path.join(os.tmpdir(), "ccpa-relay-tls-"));
	tempDirs.push(certDir);
	const keyPath = path.join(certDir, "key.pem");
	const certPath = path.join(certDir, "cert.pem");
	execFileSync(
		"openssl",
		["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", keyPath, "-out", certPath, "-days", "1",
			"-subj", "/CN=127.0.0.1", "-addext", "subjectAltName=IP:127.0.0.1,DNS:localhost"],
		{ stdio: "ignore" },
	);
	return { keyPath, certPath };
}

describe("CCPA Keep-Alive and Retry Relay", () => {
	it("reuses Keep-Alive for non-streaming calls but uses fresh connections for SSE streams", async () => {
		let connectionCount = 0;
		let requestCount = 0;
		const upstream = http.createServer((req, res) => {
			requestCount += 1;
			if (req.url?.includes("streamGenerateContent")) {
				res.writeHead(200, { "content-type": "text/event-stream" });
				res.end(`data: {"response":{"step":${requestCount},"url":${JSON.stringify(req.url)}}}\n\n`);
				return;
			}
			res.writeHead(200, { "content-type": "application/json" });
			res.end(JSON.stringify({ step: requestCount, url: req.url }));
		});
		upstream.on("connection", () => {
			connectionCount += 1;
		});
		const { port } = await listenServer(upstream);

		const relay = await startCcpaRelay({
			upstreamUrl: `http://127.0.0.1:${port}`,
			baseDelayMs: 5,
		});
		relays.push(relay);

		for (let step = 1; step <= 3; step += 1) {
			const response = await fetch(`${relay.baseUrl}/v1internal:generateContent`, {
				method: "POST",
				headers: { "content-type": "application/json", authorization: "Bearer test-token" },
				body: JSON.stringify({ project: "test-proj", model: "gemini-test", request: { step } }),
			});
			expect(response.status).toBe(200);
			expect(await response.json()).toMatchObject({ step });
		}
		expect(requestCount).toBe(3);
		expect(connectionCount).toBe(1);

		for (let step = 4; step <= 6; step += 1) {
			const response = await fetch(`${relay.baseUrl}/v1internal:streamGenerateContent?alt=sse`, {
				method: "POST",
				headers: { "content-type": "application/json", authorization: "Bearer test-token" },
				body: JSON.stringify({ project: "test-proj", model: "gemini-test", request: { step } }),
			});
			expect(response.status).toBe(200);
			const text = await response.text();
			expect(text).toContain(`"step":${step}`);
		}
		expect(requestCount).toBe(6);
		expect(connectionCount).toBe(4);
	});

	it("retries transparently when an upstream request stalls before first byte", async () => {
		const logs: string[] = [];
		let attempts = 0;
		const upstream = http.createServer((_req, res) => {
			attempts += 1;
			if (attempts === 1) {
				// Intentionally hang before sending response headers/first byte.
				return;
			}
			res.writeHead(200, { "content-type": "text/event-stream" });
			res.end('data: {"response":{"recovered":true}}\n\n');
		});
		const { port } = await listenServer(upstream);

		const relay = await startCcpaRelay({
			upstreamUrl: `http://127.0.0.1:${port}`,
			maxRetries: 2,
			baseDelayMs: 5,
			firstByteTimeoutMs: 60,
			onLog: (msg) => logs.push(msg),
		});
		relays.push(relay);

		const response = await fetch(`${relay.baseUrl}/v1internal:streamGenerateContent?alt=sse`, {
			method: "POST",
			body: "{}",
		});
		expect(response.status).toBe(200);
		expect(await response.text()).toContain('"recovered":true');
		expect(attempts).toBe(2);
		expect(logs.some((line) => line.includes("timed out before first byte"))).toBe(true);
	});

	it("aborts a mid-stream stall after streamIdleTimeoutMs instead of hanging until downstream timeout", async () => {
		const logs: string[] = [];
		const upstream = http.createServer((_req, res) => {
			res.writeHead(200, { "content-type": "text/event-stream" });
			res.write('data: {"partial":1}\n\n');
			// Intentionally stall mid-stream without ending the response.
		});
		const { port } = await listenServer(upstream);

		const relay = await startCcpaRelay({
			upstreamUrl: `http://127.0.0.1:${port}`,
			streamIdleTimeoutMs: 60,
			onLog: (msg) => logs.push(msg),
		});
		relays.push(relay);

		const response = await fetch(`${relay.baseUrl}/v1internal:streamGenerateContent?alt=sse`, {
			method: "POST",
			body: "{}",
		});
		expect(response.status).toBe(200);
		await expect(response.text()).rejects.toThrow();
		expect(logs.some((line) => line.includes("failed network error (Upstream stream timed out after 60ms without data)"))).toBe(true);
	});

	it("cuts a stalled TLS handshake short and retries on a fresh connection", async () => {
		const { keyPath, certPath } = createSelfSignedCert();
		const logs: string[] = [];
		const httpsUpstream = https.createServer({ key: fs.readFileSync(keyPath), cert: fs.readFileSync(certPath) }, (_req, res) => {
			res.writeHead(200, { "content-type": "text/event-stream" });
			res.end('data: {"response":{"recovered":true}}\n\n');
		});
		let connections = 0;
		const frontSockets: net.Socket[] = [];
		const front = net.createServer((socket) => {
			connections += 1;
			frontSockets.push(socket);
			// First connection accepts TCP but never answers the TLS ClientHello.
			if (connections === 1) return;
			httpsUpstream.emit("connection", socket);
		});
		const { port } = await listenServer(front);

		const relay = await startCcpaRelay({
			upstreamUrl: `https://localhost:${port}`,
			env: { SSL_CERT_FILE: certPath },
			maxRetries: 2,
			baseDelayMs: 5,
			connectTimeoutMs: 100,
			firstByteTimeoutMs: 10_000,
			onLog: (msg) => logs.push(msg),
		});
		relays.push(relay);

		const response = await fetch(`${relay.baseUrl}/v1internal:streamGenerateContent?alt=sse`, { method: "POST", body: "{}" });
		expect(response.status).toBe(200);
		expect(await response.text()).toContain('"recovered":true');
		expect(connections).toBe(2);
		expect(logs.some((line) => line.includes("connect/TLS handshake timed out after 100ms"))).toBe(true);
		for (const socket of frontSockets) socket.destroy();
	});

	it("does not crash on a late socket error after the agent declines to pool a finished socket", async () => {
		const upstream = http.createServer((_req, res) => {
			res.writeHead(200, { "content-type": "text/event-stream" });
			res.write('data: {"chunk":1}\n\n');
			setTimeout(() => res.end('data: {"chunk":2}\n\n'), 5);
		});
		const { port } = await listenServer(upstream);
		const sockets: net.Socket[] = [];
		class RecordingAgent extends http.Agent {
			override createConnection(...args: Parameters<http.Agent["createConnection"]>) {
				const socket = super.createConnection(...args) as net.Socket;
				sockets.push(socket);
				return socket;
			}
			// Same path as an upstream "Connection: close": Node already detached its listener.
			override keepSocketAlive() {
				return false;
			}
		}
		const relay = await startCcpaRelay({
			upstreamUrl: `http://127.0.0.1:${port}`,
			agent: new RecordingAgent({ keepAlive: true }),
			onLog: () => undefined,
		});
		relays.push(relay);

		const response = await fetch(`${relay.baseUrl}/v1internal:streamGenerateContent?alt=sse`, { method: "POST", body: "{}" });
		expect(await response.text()).toContain('"chunk":2');
		await new Promise((resolve) => setTimeout(resolve, 20));
		expect(sockets).toHaveLength(1);
		// Simulates a late TLS alert (e.g. "bad record mac") after Node detached its own listener.
		expect(() => sockets[0]?.emit("error", new Error("ssl/tls alert bad record mac"))).not.toThrow();
	});

	it("retries transient HTTP 500/502/503/504 responses with exponential backoff before streaming", async () => {
		const logs: string[] = [];
		let attempts = 0;
		const upstream = http.createServer((_req, res) => {
			attempts += 1;
			if (attempts === 1) {
				res.writeHead(500, { "content-type": "application/json" });
				res.end(JSON.stringify({ error: { code: 500, message: "Internal error encountered.", status: "INTERNAL" } }));
				return;
			}
			if (attempts === 2) {
				res.writeHead(503, { "content-type": "application/json" });
				res.end(JSON.stringify({ error: { code: 503, message: "The model is currently unreachable.", status: "UNAVAILABLE" } }));
				return;
			}
			res.writeHead(200, { "content-type": "text/event-stream" });
			res.write('data: {"response":{"candidates":[{"content":{"parts":[{"text":"Success after retries"}]}}]}}\n\n');
			res.end();
		});
		const { port } = await listenServer(upstream);

		const relay = await startCcpaRelay({
			upstreamUrl: `http://127.0.0.1:${port}`,
			maxRetries: 4,
			baseDelayMs: 5,
			onLog: (msg) => logs.push(msg),
		});
		relays.push(relay);

		const response = await fetch(`${relay.baseUrl}/v1internal:streamGenerateContent?alt=sse`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ project: "p", model: "m", request: {} }),
		});
		expect(response.status).toBe(200);
		expect(await response.text()).toContain("Success after retries");
		expect(attempts).toBe(3);
		expect(logs).toHaveLength(2);
		expect(logs[0]).toContain("transient HTTP 500");
		expect(logs[1]).toContain("transient HTTP 503 (The model is currently unreachable)");
	});

	it("logs heartbeats while waiting for the first SSE chunk and while streaming", async () => {
		const logs: string[] = [];
		const chunk = "data: {}\n\n";
		const upstream = http.createServer((_req, res) => {
			setTimeout(() => {
				res.writeHead(200, { "content-type": "text/event-stream" });
				res.write(chunk);
				setTimeout(() => res.end(chunk), 80);
			}, 80);
		});
		const { port } = await listenServer(upstream);
		const relay = await startCcpaRelay({ upstreamUrl: `http://127.0.0.1:${port}`, heartbeatMs: 25, onLog: (msg) => logs.push(msg) });
		relays.push(relay);
		const response = await fetch(`${relay.baseUrl}/v1internal:streamGenerateContent?alt=sse`, { method: "POST", body: "{}" });
		await response.text();
		const beats = logs.length;
		expect(beats).toBeGreaterThan(1);
		expect(logs[0]).toBe(formatInferenceHeartbeat(1, 0));
		expect(logs).toContain(formatInferenceHeartbeat(1, chunk.length));
		await new Promise((resolve) => setTimeout(resolve, 100));
		expect(logs).toHaveLength(beats);
	});

	it.each([false, true])("logs a safe capacity reason even when retries are exhausted (SSE=%s)", async (sse) => {
		const logs: string[] = [];
		const upstream = http.createServer((_req, res) => {
			res.writeHead(sse ? 200 : 503, { "content-type": sse ? "text/event-stream" : "application/json" });
			const body = JSON.stringify({ error: { code: 503,
				message: "No capacity available for model gemini-test on the server api_key=SECRET user@example.invalid" } });
			res.end(sse ? `data: ${body}\n\n` : body);
		});
		const { port } = await listenServer(upstream);
		const relay = await startCcpaRelay({ upstreamUrl: `http://127.0.0.1:${port}`,
			maxRetries: 0, onLog: (msg) => logs.push(msg) });
		relays.push(relay);
		const response = await fetch(`${relay.baseUrl}/v1internal:streamGenerateContent?alt=sse`, { method: "POST", body: "{}" });
		expect(response.status).toBe(503);
		await response.text();
		expect(logs).toHaveLength(1);
		expect(logs[0]).toContain("failed HTTP 503 (No capacity available)");
		expect(logs[0]).toContain("attempt 1/1");
		expect(logs[0]).not.toMatch(/SECRET|user@example|gemini-test/u);
	});

	it("returns the upstream 500 response when all retries are exhausted and does not retry 4xx errors", async () => {
		let attempts = 0;
		const upstream = http.createServer((req, res) => {
			attempts += 1;
			if (req.url?.includes("bad-request")) {
				res.writeHead(400, { "content-type": "application/json" });
				res.end('{"error":{"code":400,"message":"Invalid argument"}}');
				return;
			}
			res.writeHead(500, { "content-type": "application/json" });
			res.end('{"error":{"code":500,"message":"Internal error encountered.","status":"INTERNAL"}}');
		});
		const { port } = await listenServer(upstream);

		const relay = await startCcpaRelay({
			upstreamUrl: `http://127.0.0.1:${port}`,
			maxRetries: 2,
			baseDelayMs: 5,
			onLog: () => undefined,
		});
		relays.push(relay);

		const badReq = await fetch(`${relay.baseUrl}/v1internal:generateContent?bad-request=1`, {
			method: "POST",
			body: "{}",
		});
		expect(badReq.status).toBe(400);
		expect(attempts).toBe(1);

		attempts = 0;
		const exhausted = await fetch(`${relay.baseUrl}/v1internal:streamGenerateContent?alt=sse`, {
			method: "POST",
			body: "{}",
		});
		expect(exhausted.status).toBe(500);
		expect(await exhausted.text()).toContain("Internal error encountered.");
		expect(attempts).toBe(3);
	});

	it("retries pre-stream socket EOFs and initial SSE 500 error events", async () => {
		let attempts = 0;
		const upstream = http.createServer((_req, res) => {
			attempts += 1;
			if (attempts === 1) {
				// Simulate sudden socket reset before response headers.
				res.socket?.destroy();
				return;
			}
			if (attempts === 2) {
				// Simulate 200 OK headers followed by immediate EOF before first SSE event.
				res.writeHead(200, { "content-type": "text/event-stream" });
				res.flushHeaders();
				res.socket?.destroy();
				return;
			}
			if (attempts === 3) {
				// Simulate 200 OK with an initial SSE 500 error event.
				res.writeHead(200, { "content-type": "text/event-stream" });
				res.end('data: {"error":{"code":500,"message":"Internal error encountered.","status":"INTERNAL"}}\n\n');
				return;
			}
			res.writeHead(200, { "content-type": "text/event-stream" });
			res.end('data: {"response":{"ok":true}}\n\n');
		});
		const { port } = await listenServer(upstream);

		const relay = await startCcpaRelay({
			upstreamUrl: `http://127.0.0.1:${port}`,
			maxRetries: 4,
			baseDelayMs: 5,
			onLog: () => undefined,
		});
		relays.push(relay);

		const response = await fetch(`${relay.baseUrl}/v1internal:streamGenerateContent?alt=sse`, {
			method: "POST",
			body: "{}",
		});
		expect(response.status).toBe(200);
		expect(await response.text()).toContain('"ok":true');
		expect(attempts).toBe(4);
	});

	it("tunnels Keep-Alive HTTPS through an HTTP CONNECT proxy and retries 500s over the tunnel", async () => {
		const certDir = fs.mkdtempSync(path.join(os.tmpdir(), "ccpa-relay-tls-"));
		tempDirs.push(certDir);
		const keyPath = path.join(certDir, "key.pem");
		const certPath = path.join(certDir, "cert.pem");
		execFileSync(
			"openssl",
			[
				"req",
				"-x509",
				"-newkey",
				"rsa:2048",
				"-nodes",
				"-keyout",
				keyPath,
				"-out",
				certPath,
				"-days",
				"1",
				"-subj",
				"/CN=127.0.0.1",
				"-addext",
				"subjectAltName=IP:127.0.0.1,DNS:localhost",
			],
			{ stdio: "ignore" },
		);

		let upstreamAttempts = 0;
		const httpsUpstream = https.createServer(
			{
				key: fs.readFileSync(keyPath),
				cert: fs.readFileSync(certPath),
			},
			(_req, res) => {
				upstreamAttempts += 1;
				if (upstreamAttempts === 1) {
					res.writeHead(500, { "content-type": "application/json" });
					res.end('{"error":{"code":500,"message":"Internal error encountered."}}');
					return;
				}
				res.writeHead(200, { "content-type": "application/json" });
				res.end(JSON.stringify({ attempt: upstreamAttempts }));
			},
		);
		const { port: upstreamPort } = await listenServer(httpsUpstream);

		let proxyConnects = 0;
		const seenProxyAuth: string[] = [];
		const proxyServer = http.createServer();
		proxyServer.on("connect", (req, clientSocket, head) => {
			proxyConnects += 1;
			if (req.headers["proxy-authorization"]) {
				seenProxyAuth.push(String(req.headers["proxy-authorization"]));
			}
			const [host, portStr] = (req.url ?? "").split(":");
			const upstreamSocket = net.connect(Number(portStr), host || "127.0.0.1", () => {
				clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
				if (head.length > 0) upstreamSocket.write(head);
				upstreamSocket.pipe(clientSocket);
				clientSocket.pipe(upstreamSocket);
			});
			upstreamSocket.on("error", () => clientSocket.destroy());
			clientSocket.on("error", () => upstreamSocket.destroy());
		});
		const { port: proxyPort } = await listenServer(proxyServer);

		const relay = await startCcpaRelay({
			upstreamUrl: `https://localhost:${upstreamPort}`,
			env: {
				HTTPS_PROXY: `http://proxyuser:proxypass@127.0.0.1:${proxyPort}`,
				NO_PROXY: "",
				SSL_CERT_FILE: certPath,
			},
			maxRetries: 3,
			baseDelayMs: 5,
			onLog: () => undefined,
		});
		relays.push(relay);

		const first = await fetch(`${relay.baseUrl}/v1internal:generateContent`, {
			method: "POST",
			body: '{"hello":1}',
		});
		expect(first.status).toBe(200);
		expect(await first.json()).toEqual({ attempt: 2 });

		const second = await fetch(`${relay.baseUrl}/v1internal:generateContent`, {
			method: "POST",
			body: '{"hello":2}',
		});
		expect(second.status).toBe(200);
		expect(await second.json()).toEqual({ attempt: 3 });

		// All 3 upstream requests (1 failed 500 + 2 successes) shared a single proxy CONNECT tunnel!
		expect(upstreamAttempts).toBe(3);
		expect(proxyConnects).toBe(1);
		expect(seenProxyAuth[0]).toBe(`Basic ${Buffer.from("proxyuser:proxypass").toString("base64")}`);
	});

	it("evaluates NO_PROXY and relay enablement flags accurately", () => {
		expect(shouldStartCcpaRelay({})).toBe(true);
		expect(shouldStartCcpaRelay({ [CCPA_BASE_URL_ENV]: "https://custom.googleapis.com" })).toBe(false);
		expect(shouldStartCcpaRelay({ [CCPA_RELAY_ENABLED_ENV]: "0" })).toBe(false);
		expect(shouldStartCcpaRelay({ [CCPA_RELAY_ENABLED_ENV]: "false" })).toBe(false);

		expect(shouldBypassProxy("127.0.0.1", 443, { NO_PROXY: "localhost,127.0.0.1,::1" })).toBe(true);
		expect(shouldBypassProxy("daily-cloudcode-pa.googleapis.com", 443, { NO_PROXY: ".googleapis.com" })).toBe(true);
		expect(shouldBypassProxy("daily-cloudcode-pa.googleapis.com", 443, { NO_PROXY: "localhost,127.0.0.1" })).toBe(false);

		const target = new URL("https://daily-cloudcode-pa.googleapis.com");
		expect(resolveProxyUrl(target, { HTTPS_PROXY: "http://127.0.0.1:7890", NO_PROXY: "127.0.0.1" })?.href).toBe(
			"http://127.0.0.1:7890/",
		);
		expect(resolveProxyUrl(target, { HTTPS_PROXY: "http://127.0.0.1:7890", NO_PROXY: "*" })).toBeUndefined();
	});

	it("injects AGY_ACP_CCPA_BASE_URL into the supervised child process by default", async () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ccpa-supervisor-env-"));
		tempDirs.push(dir);
		const probeScript = path.join(dir, "probe.mjs");
		fs.writeFileSync(
			probeScript,
			'process.stderr.write(JSON.stringify({ ccpaBaseUrl: process.env.AGY_ACP_CCPA_BASE_URL ?? null })); process.exit(0);\n',
		);

		const env: NodeJS.ProcessEnv = { ...process.env };
		delete env.AGY_ACP_CCPA_BASE_URL;
		delete env.PI_ANTIGRAVITY_CCPA_RELAY;
		const child = new AntigravityProcess({
			cwd: process.cwd(),
			entryPath: probeScript,
			env,
		});
		const exit = await child.exited;
		expect(exit.code).toBe(0);
		const parsed = JSON.parse(exit.stderrTail) as { ccpaBaseUrl: string | null };
		expect(parsed.ccpaBaseUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
	});

	it("tunnels Keep-Alive HTTPS through a SOCKS5 proxy and falls back to direct connection when a configured proxy is closed", async () => {
		const certDir = fs.mkdtempSync(path.join(os.tmpdir(), "ccpa-relay-socks-"));
		tempDirs.push(certDir);
		const keyPath = path.join(certDir, "key.pem");
		const certPath = path.join(certDir, "cert.pem");
		execFileSync(
			"openssl",
			[
				"req",
				"-x509",
				"-newkey",
				"rsa:2048",
				"-nodes",
				"-keyout",
				keyPath,
				"-out",
				certPath,
				"-days",
				"1",
				"-subj",
				"/CN=127.0.0.1",
				"-addext",
				"subjectAltName=IP:127.0.0.1,DNS:localhost",
			],
			{ stdio: "ignore" },
		);

		let upstreamRequests = 0;
		const httpsUpstream = https.createServer(
			{
				key: fs.readFileSync(keyPath),
				cert: fs.readFileSync(certPath),
			},
			(_req, res) => {
				upstreamRequests += 1;
				res.writeHead(200, { "content-type": "application/json" });
				res.end(JSON.stringify({ request: upstreamRequests }));
			},
		);
		const { port: upstreamPort } = await listenServer(httpsUpstream);

		// Minimal SOCKS5 server (no-auth 0x00, CMD=CONNECT 0x01, ATYP=DOMAIN 0x03).
		let socksConnects = 0;
		const socksServer = net.createServer((clientSocket) => {
			socksConnects += 1;
			let stage: "greeting" | "connect" | "streaming" = "greeting";
			clientSocket.on("data", (chunk) => {
				if (stage === "greeting") {
					stage = "connect";
					clientSocket.write(Buffer.from([0x05, 0x00]));
					return;
				}
				if (stage === "connect") {
					stage = "streaming";
					const hostLen = chunk[4] ?? 0;
					const host = chunk.subarray(5, 5 + hostLen).toString("utf8");
					const port = chunk.readUInt16BE(5 + hostLen);
					const upstreamSocket = net.connect(port, host === "localhost" ? "127.0.0.1" : host, () => {
						clientSocket.write(Buffer.from([0x05, 0x00, 0x00, 0x01, 127, 0, 0, 1, 0x00, 0x00]));
						upstreamSocket.pipe(clientSocket);
						clientSocket.pipe(upstreamSocket);
					});
					upstreamSocket.on("error", () => clientSocket.destroy());
					clientSocket.on("error", () => upstreamSocket.destroy());
				}
			});
		});
		const { port: socksPort } = await listenServer(socksServer);

		const socksRelay = await startCcpaRelay({
			upstreamUrl: `https://localhost:${upstreamPort}`,
			env: {
				ALL_PROXY: `socks5://127.0.0.1:${socksPort}`,
				NO_PROXY: "",
				SSL_CERT_FILE: certPath,
			},
			baseDelayMs: 5,
			onLog: () => undefined,
		});
		relays.push(socksRelay);

		const r1 = await fetch(`${socksRelay.baseUrl}/v1internal:generateContent`, { method: "POST", body: "{}" });
		expect(r1.status).toBe(200);
		const r2 = await fetch(`${socksRelay.baseUrl}/v1internal:generateContent`, { method: "POST", body: "{}" });
		expect(r2.status).toBe(200);
		expect(socksConnects).toBe(1);
		expect(upstreamRequests).toBe(2);

		// Now test dead-proxy -> direct fallback when the configured proxy port refuses connections.
		const logs: string[] = [];
		const fallbackRelay = await startCcpaRelay({
			upstreamUrl: `https://localhost:${upstreamPort}`,
			env: {
				HTTPS_PROXY: "http://127.0.0.1:1", // Unreachable local port (ECONNREFUSED)
				NO_PROXY: "",
				SSL_CERT_FILE: certPath,
			},
			baseDelayMs: 5,
			onLog: (msg) => logs.push(msg),
		});
		relays.push(fallbackRelay);

		const r3 = await fetch(`${fallbackRelay.baseUrl}/v1internal:generateContent`, { method: "POST", body: "{}" });
		expect(r3.status).toBe(200);
		expect(await r3.json()).toEqual({ request: 3 });
		expect(logs.some((line) => line.includes("falling back to direct connection"))).toBe(true);
	});

	it("shares cached fetchAvailableModels responses across relay instances via disk cache", async () => {
		const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), "ccpa-relay-cache-"));
		tempDirs.push(cacheDir);
		const cacheFile = path.join(cacheDir, "ccpa-models-cache.json");

		let upstreamCalls = 0;
		const upstream = http.createServer((_req, res) => {
			upstreamCalls += 1;
			res.writeHead(200, { "content-type": "application/json" });
			res.end(
				JSON.stringify({
					models: { "gemini-3-flash": { displayName: "Gemini 3 Flash", maxTokens: 1048576 } },
					call: upstreamCalls,
				}),
			);
		});
		const { port: upstreamPort } = await listenServer(upstream);

		const relayWindow1 = await startCcpaRelay({
			upstreamUrl: `http://127.0.0.1:${upstreamPort}`,
			cacheFile,
			cacheTtlMs: 60_000,
			onLog: () => undefined,
		});
		relays.push(relayWindow1);

		const relayWindow2 = await startCcpaRelay({
			upstreamUrl: `http://127.0.0.1:${upstreamPort}`,
			cacheFile,
			cacheTtlMs: 60_000,
			onLog: () => undefined,
		});
		relays.push(relayWindow2);

		const first = await fetch(`${relayWindow1.baseUrl}/v1internal:fetchAvailableModels`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ project: "proj-1" }),
		});
		expect(first.status).toBe(200);
		expect(first.headers.get("x-antigravity-ccpa-cache")).toBeNull();
		expect(await first.json()).toEqual({
			models: { "gemini-3-flash": { displayName: "Gemini 3 Flash", maxTokens: 1048576 } },
			call: 1,
		});
		expect(upstreamCalls).toBe(1);

		// Window 2 hits the shared disk cache without calling upstream.
		const second = await fetch(`${relayWindow2.baseUrl}/v1internal:fetchAvailableModels`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ project: "proj-1" }),
		});
		expect(second.status).toBe(200);
		expect(second.headers.get("x-antigravity-ccpa-cache")).toBe("HIT");
		expect(await second.json()).toEqual({
			models: { "gemini-3-flash": { displayName: "Gemini 3 Flash", maxTokens: 1048576 } },
			call: 1,
		});
		expect(upstreamCalls).toBe(1);
	});

	it("multiplexes HTTPS streaming and non-streaming requests over one persistent HTTP/2 connection", async () => {
		const { keyPath, certPath } = createSelfSignedCert();
		let h2Sessions = 0;
		let requestCount = 0;
		const h2Upstream = http2.createSecureServer(
			{ key: fs.readFileSync(keyPath), cert: fs.readFileSync(certPath) },
			(req, res) => {
				requestCount += 1;
				const chunks: Buffer[] = [];
				req.on("data", (chunk) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
				req.on("end", () => {
					if (req.url?.includes("streamGenerateContent")) {
						res.writeHead(200, { "content-type": "text/event-stream" });
						res.end(`data: {"response":{"step":${requestCount},"httpVersion":"${req.httpVersion}"}}\n\n`);
						return;
					}
					res.writeHead(200, { "content-type": "application/json" });
					res.end(JSON.stringify({ step: requestCount, httpVersion: req.httpVersion }));
				});
			},
		);
		h2Upstream.on("session", () => {
			h2Sessions += 1;
		});
		const { port } = await listenServer(h2Upstream);

		const relay = await startCcpaRelay({
			upstreamUrl: `https://127.0.0.1:${port}`,
			env: { SSL_CERT_FILE: certPath, NO_PROXY: "127.0.0.1" },
			baseDelayMs: 5,
			onLog: () => undefined,
		});
		relays.push(relay);

		// Send 2 non-streaming + 3 SSE streaming requests — all must share 1 HTTP/2 session.
		for (let step = 1; step <= 2; step += 1) {
			const res = await fetch(`${relay.baseUrl}/v1internal:generateContent`, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ step }),
			});
			expect(res.status).toBe(200);
			expect(await res.json()).toEqual({ step, httpVersion: "2.0" });
		}
		for (let step = 3; step <= 5; step += 1) {
			const res = await fetch(`${relay.baseUrl}/v1internal:streamGenerateContent?alt=sse`, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ step }),
			});
			expect(res.status).toBe(200);
			const text = await res.text();
			expect(text).toContain(`"step":${step}`);
			expect(text).toContain(`"httpVersion":"2.0"`);
		}
		expect(requestCount).toBe(5);
		expect(h2Sessions).toBe(1);
	});

	it("retries transient HTTP 404 NOT_FOUND (plain, gzipped, and initial SSE) with exponential backoff but passes through unrelated 404s", async () => {
		const logs: string[] = [];
		let attempts = 0;
		const notFoundPayload = JSON.stringify({
			error: { code: 404, message: "Requested entity was not found.", status: "NOT_FOUND" },
		});
		const upstream = http.createServer((req, res) => {
			attempts += 1;
			if (req.url?.includes("real-404")) {
				res.writeHead(404, { "content-type": "application/json" });
				res.end(JSON.stringify({ error: { code: 404, message: "Route not found", status: "NOT_FOUND" } }));
				return;
			}
			if (attempts === 1) {
				res.writeHead(404, { "content-type": "application/json" });
				res.end(notFoundPayload);
				return;
			}
			if (attempts === 2) {
				const gz = zlib.gzipSync(notFoundPayload);
				res.writeHead(404, { "content-type": "application/json", "content-encoding": "gzip" });
				res.end(gz);
				return;
			}
			if (attempts === 3) {
				res.writeHead(200, { "content-type": "text/event-stream" });
				res.end(`data: ${notFoundPayload}\n\n`);
				return;
			}
			res.writeHead(200, { "content-type": "text/event-stream" });
			res.end('data: {"response":{"recoveredFrom404":true}}\n\n');
		});
		const { port } = await listenServer(upstream);

		const relay = await startCcpaRelay({
			upstreamUrl: `http://127.0.0.1:${port}`,
			maxRetries: 4,
			baseDelayMs: 5,
			onLog: (msg) => logs.push(msg),
		});
		relays.push(relay);

		// Unrelated 404 is forwarded immediately without retrying.
		const realNotFound = await fetch(`${relay.baseUrl}/v1internal:generateContent?real-404=1`, {
			method: "POST",
			body: "{}",
		});
		expect(realNotFound.status).toBe(404);
		expect(await realNotFound.text()).toContain("Route not found");
		expect(attempts).toBe(1);
		expect(logs).toHaveLength(0);

		// Transient NOT_FOUND (plain JSON, gzipped JSON, and initial SSE 404) retries with exponential backoff.
		attempts = 0;
		const recovered = await fetch(`${relay.baseUrl}/v1internal:streamGenerateContent?alt=sse`, {
			method: "POST",
			body: "{}",
		});
		expect(recovered.status).toBe(200);
		expect(await recovered.text()).toContain('"recoveredFrom404":true');
		expect(attempts).toBe(4);
		expect(logs).toHaveLength(3);
		expect(logs[0]).toContain("transient HTTP 404 (Requested entity was not found)");
		expect(logs[0]).toContain("attempt 1/5); retrying in 5ms");
		expect(logs[1]).toContain("transient HTTP 404 (Requested entity was not found)");
		expect(logs[1]).toContain("attempt 2/5); retrying in 10ms");
		expect(logs[2]).toContain("transient HTTP 404 (Requested entity was not found)");
		expect(logs[2]).toContain("attempt 3/5); retrying in 20ms");
	});

	it("retries transient HTTP 404 NOT_FOUND over HTTP/2 and forwards exhausted 404s", async () => {
		const { keyPath, certPath } = createSelfSignedCert();
		const logs: string[] = [];
		let attempts = 0;
		const notFoundPayload = JSON.stringify({
			error: { code: 404, message: "Requested entity was not found.", status: "NOT_FOUND" },
		});
		const h2Upstream = http2.createSecureServer(
			{ key: fs.readFileSync(keyPath), cert: fs.readFileSync(certPath) },
			(req, res) => {
				attempts += 1;
				req.resume();
				req.on("end", () => {
					if (req.url?.includes("always-404")) {
						res.writeHead(404, { "content-type": "application/json" });
						res.end(notFoundPayload);
						return;
					}
					if (req.url?.includes("other-404")) {
						res.writeHead(404, { "content-type": "application/json" });
						res.end('{"error":{"code":404,"message":"Method not found"}}');
						return;
					}
					if (attempts <= 2) {
						res.writeHead(404, { "content-type": "application/json" });
						res.end(notFoundPayload);
						return;
					}
					res.writeHead(200, { "content-type": "text/event-stream" });
					res.end('data: {"response":{"h2Recovered":true}}\n\n');
				});
			},
		);
		const { port } = await listenServer(h2Upstream);

		const relay = await startCcpaRelay({
			upstreamUrl: `https://127.0.0.1:${port}`,
			env: { SSL_CERT_FILE: certPath, NO_PROXY: "127.0.0.1" },
			maxRetries: 2,
			baseDelayMs: 5,
			onLog: (msg) => logs.push(msg),
		});
		relays.push(relay);

		const ok = await fetch(`${relay.baseUrl}/v1internal:streamGenerateContent?alt=sse`, {
			method: "POST",
			body: "{}",
		});
		expect(ok.status).toBe(200);
		expect(await ok.text()).toContain('"h2Recovered":true');
		expect(attempts).toBe(3);
		expect(logs).toHaveLength(2);
		expect(logs[0]).toContain("transient HTTP 404 (Requested entity was not found)");

		// Unrelated 404 over HTTP/2 passes straight through without retrying.
		attempts = 0;
		const other = await fetch(`${relay.baseUrl}/v1internal:generateContent?other-404=1`, {
			method: "POST",
			body: "{}",
		});
		expect(other.status).toBe(404);
		expect(await other.text()).toContain("Method not found");
		expect(attempts).toBe(1);

		// Persistent NOT_FOUND exhausts retries, logs failure, and forwards the upstream 404 response.
		attempts = 0;
		logs.length = 0;
		const exhausted = await fetch(`${relay.baseUrl}/v1internal:streamGenerateContent?always-404=1`, {
			method: "POST",
			body: "{}",
		});
		expect(exhausted.status).toBe(404);
		expect(await exhausted.text()).toContain("Requested entity was not found.");
		expect(attempts).toBe(3);
		expect(logs.at(-1)).toContain("failed HTTP 404 (Requested entity was not found)");
		expect(logs.at(-1)).toContain("attempt 3/3");
	});
});
