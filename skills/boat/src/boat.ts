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

export interface Saved {
	name: string;
	/** False while boat is still saving it; a fork from it would fail. */
	ready: boolean;
}

/** The account's saved snapshots, newest first. */
export async function savedSnapshots(): Promise<Saved[]> {
	const [listing] = await boatJson(["snapshots", "--limit", "1"]);
	const named = Array.isArray(listing?.named) ? (listing.named as Record<string, unknown>[]) : [];
	return named
		.filter((s) => typeof s.name === "string")
		.sort((a, b) => String(b.createdAt ?? "").localeCompare(String(a.createdAt ?? "")))
		.map((s) => ({
			name: s.name as string,
			ready: s.status === undefined || s.status === "ready",
		}));
}

export async function removeSnapshot(name: string): Promise<void> {
	await boatJson(["snapshot", "rm", name]);
}

export async function remove(id: string): Promise<void> {
	await boatJson(["delete", id, "--yes"]);
}

/** Deletes every machine with this label, including one whose `boat new` never returned. */
export async function removeLabelled(label: string): Promise<void> {
	await boatJson(["delete", "--label", label, "--yes"]);
}

/**
 * Runs a shell script on the machine, appending its output to `log` and passing each line to
 * `onLine`. Resolves with the script's exit code (124 after `timeout` seconds). Piped, `boat exec`
 * prints JSON frames: stdout and stderr data, and an exit frame. Without an exit frame the script's
 * fate is unknown (boat or the network failed), which throws rather than pass boat's own exit code
 * off as the script's.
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
	let exitCode: number | undefined;
	const frames = async () => {
		for await (const line of lines(proc.stdout)) {
			const frame = parseFrame(line);
			if (frame.type === "exit" && typeof frame.exitCode === "number") {
				exitCode = frame.timedOut === true ? 124 : frame.exitCode;
				if (frame.oomKilled === true) {
					emit("boat: the command was killed for running out of memory\n");
				}
			}
			emit(frameData(frame, line));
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
	if (exitCode !== undefined) {
		return exitCode;
	}
	if (code === 124) {
		return code;
	}
	throw new BoatError(
		`boat exec on ${id} ended (exit ${code}) without the command's exit code; see ${log}`,
	);
}

type Frame = {
	type?: string;
	data?: unknown;
	error?: unknown;
	exitCode?: unknown;
	timedOut?: unknown;
	oomKilled?: unknown;
};

function parseFrame(line: string): Frame {
	try {
		const value = JSON.parse(line) as unknown;
		return typeof value === "object" && value !== null ? (value as Frame) : {};
	} catch {
		return {};
	}
}

/** The output a frame carries; lines that are not frames pass through as they are. */
function frameData(frame: Frame, line: string): string {
	if ((frame.type === "stdout" || frame.type === "stderr") && typeof frame.data === "string") {
		return frame.data;
	}
	if (typeof frame.error === "string") {
		return `boat: ${frame.error}\n`;
	}
	return Object.keys(frame).length > 0 ? "" : `${line}\n`;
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
