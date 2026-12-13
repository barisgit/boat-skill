import { createWriteStream } from "node:fs";

/** Every sandbox this skill starts carries this label, so `status` can find leftovers. */
export const LABEL = "boat-skill=1";

export class BoatError extends Error {
	readonly code: string | undefined;

	constructor(message: string, code?: string) {
		super(message);
		this.code = code;
	}
}

type Event = Record<string, unknown> & { event?: string };

const env = () => ({ ...process.env, BOAT_NO_UPDATE: "1" });
const bin = () => process.env.BOAT_BIN ?? "boat";

/** Runs a boat command in JSON mode and returns its JSON lines; a failure throws its error line. */
export async function boatJson(args: string[]): Promise<Event[]> {
	const proc = Bun.spawn([bin(), ...args, "--json"], {
		env: env(),
		stdout: "pipe",
		stderr: "pipe",
	});
	const [out, err, code] = await Promise.all([
		new Response(proc.stdout).text(),
		new Response(proc.stderr).text(),
		proc.exited,
	]);
	const events = out
		.split("\n")
		.filter((line) => line.trim().startsWith("{"))
		.map((line) => JSON.parse(line) as Event);
	if (code !== 0) {
		const error = events.findLast((e) => e.event === "error");
		const message = typeof error?.error === "string" ? error.error : err.trim() || out.trim();
		throw new BoatError(
			`boat ${args[0]} failed: ${message}`,
			typeof error?.code === "string" ? error.code : undefined,
		);
	}
	return events;
}

export interface CreateOptions {
	from?: string;
	type: string;
	ttl: number;
	env: Record<string, string>;
	labels: string[];
}

/** `--no-env` keeps the account's dashboard secrets out: build and test jobs never need them. */
export async function create(options: CreateOptions): Promise<string> {
	const args = ["new", "--no-env", "--type", options.type, "--ttl", String(options.ttl)];
	if (options.from) {
		args.push("--from", options.from);
	}
	for (const label of [LABEL, ...options.labels]) {
		args.push("--label", label);
	}
	for (const [key, value] of Object.entries(options.env)) {
		args.push("-e", `${key}=${value}`);
	}
	const ready = (await boatJson(args)).find((e) => e.event === "ready");
	if (typeof ready?.id !== "string") {
		throw new BoatError("boat new printed no ready event");
	}
	return ready.id;
}

export async function push(id: string, dir: string, to: string): Promise<void> {
	await boatJson(["push", id, dir, "--to", to]);
}

export async function upload(id: string, local: string, remote: string): Promise<void> {
	await boatJson(["scp", local, `${id}:${remote}`]);
}

export async function download(id: string, remote: string, local: string): Promise<void> {
	await boatJson(["scp", "-r", `${id}:${remote}`, local]);
}

export async function saveSnapshot(id: string, name: string): Promise<void> {
	await boatJson(["snapshot", id, name]);
}

/** Names of the account's saved snapshots, newest first. */
export async function savedSnapshots(): Promise<string[]> {
	const [listing] = await boatJson(["snapshots", "--limit", "1"]);
	const named = Array.isArray(listing?.named) ? (listing.named as Record<string, unknown>[]) : [];
	return named
		.filter((s) => typeof s.name === "string")
		.sort((a, b) => String(b.createdAt ?? "").localeCompare(String(a.createdAt ?? "")))
		.map((s) => s.name as string);
}

export async function removeSnapshot(name: string): Promise<void> {
	await boatJson(["snapshot", "rm", name]);
}

export async function remove(id: string): Promise<void> {
	await boatJson(["delete", id, "--yes"]);
}

/**
 * Runs a shell script on the machine, appending its output to `log` and passing each line to
 * `onLine`. Resolves with the script's exit code (124 after `timeout` seconds). Piped, `boat exec`
 * prints JSON frames; their stdout and stderr data is the output.
 */
export async function run(
	id: string,
	script: string,
	timeout: number,
	log: string,
	onLine: (line: string) => void = () => {},
): Promise<number> {
	const args = [
		"exec",
		id,
		"--json",
		"--stream",
		"--timeout",
		String(timeout),
		"--",
		"bash",
		"-lc",
		script,
	];
	const proc = Bun.spawn([bin(), ...args], { env: env(), stdout: "pipe", stderr: "pipe" });
	const file = createWriteStream(log, { flags: "a" });
	let partial = "";
	const emit = (text: string) => {
		file.write(text);
		const lines = (partial + text).split("\n");
		partial = lines.pop() ?? "";
		lines.forEach(onLine);
	};
	const frames = async () => {
		for await (const line of lines(proc.stdout)) {
			emit(frameData(line));
		}
	};
	const errors = async () => {
		for await (const line of lines(proc.stderr)) {
			emit(`${line}\n`);
		}
	};
	await Promise.all([frames(), errors()]);
	const code = await proc.exited;
	if (partial) {
		onLine(partial);
	}
	await new Promise<void>((resolve) => file.end(resolve));
	return code;
}

/** The output a frame carries; lines that are not frames pass through as they are. */
function frameData(line: string): string {
	try {
		const frame = JSON.parse(line) as { type?: string; data?: unknown; error?: unknown };
		if ((frame.type === "stdout" || frame.type === "stderr") && typeof frame.data === "string") {
			return frame.data;
		}
		return typeof frame.error === "string" ? `boat: ${frame.error}\n` : "";
	} catch {
		return `${line}\n`;
	}
}

async function* lines(stream: ReadableStream<Uint8Array>): AsyncGenerator<string> {
	const decoder = new TextDecoder();
	let rest = "";
	for await (const bytes of stream) {
		const parts = (rest + decoder.decode(bytes, { stream: true })).split("\n");
		rest = parts.pop() ?? "";
		yield* parts;
	}
	if (rest) {
		yield rest;
	}
}
