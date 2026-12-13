/**
 * A stand-in for the boat CLI. Each sandbox is a directory under $FAKE_BOAT_DIR whose `home/`
 * plays /home/user; `exec` runs bash locally with /home/user rewritten to it. Saved snapshots are
 * copies of a sandbox directory. Every call is appended to calls.jsonl.
 */
import {
	appendFileSync,
	cpSync,
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";

const dir = process.env.FAKE_BOAT_DIR ?? "";
const args = process.argv.slice(2).filter((a) => a !== "--json");
appendFileSync(join(dir, "calls.jsonl"), `${JSON.stringify(args)}\n`);

const home = (id: string) => join(dir, "boxes", id, "home");
const local = (spec: string) => {
	const [id, path] = spec.split(":") as [string, string | undefined];
	return path === undefined ? spec : path.replace("/home/user", home(id));
};
const out = (value: unknown) => console.log(JSON.stringify(value));
const flag = (name: string) => {
	const i = args.indexOf(name);
	return i === -1 ? undefined : args[i + 1];
};

switch (args[0]) {
	case "new": {
		const id = `bx_${crypto.randomUUID().slice(0, 8)}`;
		const from = flag("--from");
		if (from) {
			cpSync(join(dir, "saved", from), join(dir, "boxes", id), { recursive: true });
		} else {
			mkdirSync(home(id), { recursive: true });
		}
		const labels = args.flatMap((a, i) => (args[i - 1] === "--label" ? [a] : []));
		writeFileSync(join(dir, "boxes", id, "labels"), labels.join("\n"));
		if (process.env.FAKE_BOAT_HANG_NEW) {
			await Bun.sleep(60_000);
		}
		out({ event: "created", id });
		out({ event: "ready", id });
		break;
	}
	case "push": {
		const [, id = "", source = ""] = args;
		const to = (flag("--to") ?? "").replace("/home/user", home(id));
		const files = Bun.spawnSync(["git", "ls-files", "-z", "-co", "--exclude-standard"], {
			cwd: source,
		});
		for (const path of files.stdout.toString().split("\0").filter(Boolean)) {
			if (existsSync(join(source, path)) && !statSync(join(source, path)).isDirectory()) {
				cpSync(join(source, path), join(to, path), { preserveTimestamps: true });
			}
		}
		out({ id, path: to });
		break;
	}
	case "exec": {
		// Piped, the real CLI prints JSON frames instead of raw output.
		const id = args[1] ?? "";
		const script = (args.at(-1) ?? "").replaceAll("/home/user", home(id));
		if (process.env.FAKE_BOAT_EXEC_LOST && script.includes(process.env.FAKE_BOAT_EXEC_LOST)) {
			out({ type: "started" });
			process.exit(1);
		}
		const timeout = Number(flag("--timeout") ?? 0) * 1000;
		const proc = Bun.spawnSync(["bash", "-c", script], {
			cwd: home(id),
			...(timeout ? { timeout } : {}),
		});
		if (proc.signalCode) {
			// Real boat: the exit frame says 143 and timedOut, and the CLI exits 143.
			out({ type: "exit", exitCode: 143, signal: "SIGTERM", timedOut: true });
			process.exit(143);
		}
		out({ type: "started" });
		out({ type: "stdout", data: proc.stdout.toString() });
		out({ type: "stderr", data: proc.stderr.toString() });
		out({ type: "exit", exitCode: proc.exitCode });
		process.exit(proc.exitCode ?? 1);
		break;
	}
	case "scp": {
		const [source, target] = args.filter((a) => !a.startsWith("-")).slice(1) as [string, string];
		const from = local(source);
		const to = local(target);
		const dest =
			existsSync(to) && statSync(to).isDirectory() ? join(to, from.split("/").pop() ?? "") : to;
		cpSync(from, dest, { recursive: true });
		out({ event: "copied" });
		break;
	}
	case "snapshot": {
		if (args[1] === "rm") {
			rmSync(join(dir, "saved", args[2] ?? ""), { recursive: true });
		} else {
			cpSync(join(dir, "boxes", args[1] ?? ""), join(dir, "saved", args[2] ?? ""), {
				recursive: true,
			});
		}
		out({ event: "saved" });
		break;
	}
	case "snapshots": {
		const names = readdirSync(join(dir, "saved"));
		out({
			named: names.map((name) => ({ name, createdAt: statSync(join(dir, "saved", name)).mtime })),
		});
		break;
	}
	case "delete": {
		const label = flag("--label");
		const ids = label
			? readdirSync(join(dir, "boxes")).filter((id) =>
					readFileSync(join(dir, "boxes", id, "labels"), "utf8")
						.split("\n")
						.includes(label),
				)
			: [args[1] ?? ""];
		for (const id of ids) {
			rmSync(join(dir, "boxes", id), { recursive: true });
		}
		out({ deleted: ids });
		break;
	}
	default:
		out({ event: "error", error: `fake boat: ${args[0]} not faked`, code: "unsupported" });
		process.exit(1);
}
