import { execFile } from "node:child_process";
import { lookup } from "node:dns/promises";
import { promisify } from "node:util";

const run = promisify(execFile);
const SAMPLE_MS = 5_000;
const HOST = "daily-cloudcode-pa.googleapis.com";
type Snapshot = Map<string, number>;
type Sample = (signal: AbortSignal) => Promise<Snapshot>;

/** nettop -n -x -L 1 -J bytes_in: ignore process totals, listening sockets and unrelated peers. */
export function parseDownlink(csv: string, peers: Set<string>): Snapshot {
	const bytes = new Map<string, number>();
	for (const line of csv.split("\n")) {
		const match = /^(tcp[46] [^,]+<->([^,]+)),(\d+),/u.exec(line);
		if (!match || !peers.has(match[2]!)) continue;
		const value = Number(match[3]);
		if (Number.isSafeInteger(value)) bytes.set(match[1]!, value);
	}
	return bytes;
}

/** The Pi child is the supervisor, not agy. Resolve its one native child only on sustained silence. */
export function macDownlink(supervisor: number): Sample {
	let target: { pid: string; peers: Set<string> } | undefined;
	return async (signal) => {
		const options = { signal, timeout: 2_000, maxBuffer: 256 * 1024 };
		if (!target) {
			const { stdout } = await run("/usr/bin/pgrep", ["-P", String(supervisor), "-x", "agy"], options);
			const pid = stdout.trim();
			if (!/^\d+$/u.test(pid)) throw new Error("Ambiguous agy process");
			const addresses = await lookup(HOST, { all: true });
			signal.throwIfAborted();
			const peers = new Set(addresses.flatMap(({ address }) => [`${address}:443`, `[${address}]:443`]));
			target = { pid, peers };
		}
		const { stdout } = await run("/usr/bin/nettop", ["-n", "-m", "tcp", "-x", "-L", "1", "-p", target.pid, "-J", "bytes_in"], options);
		return parseDownlink(stdout, target.peers);
	};
}

/** A connection can multiplex background RPCs. Only repeated growth on the same socket is evidence
 * for a short grace period, never ACP progress. No addresses or payloads are written to the log. */
export class PromptNetworkActivity {
	private timer?: ReturnType<typeof setTimeout>;
	private pending: AbortController | undefined;
	private previous: Snapshot = new Map();
	private readonly hits = new Map<string, number[]>();
	private samples = 0;
	private received = 0;

	constructor(
		private readonly sample: Sample,
		private readonly log: (message: string) => void,
	) {}

	start(stallMs: number): void {
		if (stallMs < 25_000) return;
		this.schedule(Math.min(30_000, stallMs - 22_000));
	}

	stop(): void {
		clearTimeout(this.timer);
		this.pending?.abort();
		this.pending = undefined;
		this.previous.clear();
		this.hits.clear();
		this.samples = this.received = 0;
	}

	active(silentMs: number): boolean {
		const now = Date.now();
		const sustained = [...this.hits.values()].some((times) => {
			const last = times.at(-1)!;
			return now - last <= 15_000 && times.some((t) => last - t >= 10_000 && now - t <= 75_000);
		});
		this.log(`silentMs=${silentMs} samples=${this.samples} bytesIn=${this.received} sustained=${sustained}`);
		return sustained;
	}

	private schedule(delay: number): void {
		this.timer = setTimeout(() => void this.poll(), delay);
		this.timer.unref?.();
	}

	private async poll(): Promise<void> {
		const controller = new AbortController();
		this.pending = controller;
		try {
			const current = await this.sample(controller.signal);
			if (controller.signal.aborted) return;
			const now = Date.now();
			for (const [socket, before] of this.previous) {
				const after = current.get(socket);
				if (after === undefined || after < before) this.hits.delete(socket);
				else if (after > before) {
					this.received += after - before;
					const times = this.hits.get(socket) ?? [];
					this.hits.set(socket, [...times.filter((t) => now - t <= 75_000), now]);
				}
			}
			this.previous = current;
			this.samples++;
			this.schedule(SAMPLE_MS);
		} catch {
			if (controller.signal.aborted) return;
			this.hits.clear();
			this.log("sampling unavailable");
		} finally {
			if (this.pending === controller) this.pending = undefined;
		}
	}
}
