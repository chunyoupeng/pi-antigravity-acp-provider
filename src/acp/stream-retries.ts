import fs from "node:fs";

// agy retries broken SSE streams internally without reporting an ACP error.
// Only match the generator's own retry record, not EOFs from tools or other RPCs.
const STREAM_EOF = /^I\d{4} [\d:.]+\s+(\d+) machine_generate\.go:\d+\] Run: attempt (\d+) failed \(stream reading error: unexpected EOF\), retrying in /u;

/** Keep the log cursor across live steers, even while no Pi writer is attached. */
export class StreamRetries {
	private position = 0;
	private partial = "";
	private last: { generator: string; attempt: number } | undefined;
	resumed = false;

	constructor(private readonly file: string) {
		this.reset();
	}

	get interrupted(): boolean {
		return this.last !== undefined;
	}

	reset(): void {
		this.last = undefined;
		this.partial = "";
		try {
			this.position = fs.statSync(this.file).size;
		} catch {
			this.position = 0;
		}
	}

	poll(notify: (attempt: number, consecutive: boolean) => void): void {
		let chunk: string;
		try {
			const size = fs.statSync(this.file).size;
			if (size === this.position) return;
			if (size < this.position || size - this.position > 64 * 1024) {
				this.position = Math.max(0, size - 64 * 1024);
				this.partial = "";
				this.last = undefined;
			}
			const buffer = Buffer.alloc(size - this.position);
			const fd = fs.openSync(this.file, "r");
			try {
				const bytes = fs.readSync(fd, buffer, 0, buffer.length, this.position);
				this.position += bytes;
				chunk = buffer.toString("utf8", 0, bytes);
			} finally {
				fs.closeSync(fd);
			}
		} catch {
			return; // Missing diagnostics must not interrupt a prompt.
		}
		const lines = (this.partial + chunk).split("\n");
		this.partial = lines.pop()!.slice(-1024);
		for (const line of lines) {
			const match = STREAM_EOF.exec(line);
			if (!match) continue;
			const generator = match[1]!;
			const attempt = Number(match[2]);
			const consecutive = this.last?.generator === generator && this.last.attempt + 1 === attempt;
			this.last = { generator, attempt };
			notify(attempt, consecutive);
		}
	}
}
