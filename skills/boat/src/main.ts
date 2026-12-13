import { homedir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import * as boat from "./boat.ts";
import { type Context, cleanUp, runTask, type Summary, tail, warm } from "./jobs.ts";
import { loadRecipe, RecipeError, TEMPLATE, TYPES } from "./recipe.ts";
import { localBase } from "./sync.ts";

const USAGE = `Run builds and CI on boat.dev machines forked from a warm snapshot of the project.

Usage:
  cli.ts run TASK [options]         run a task from .boat.toml
  cli.ts run [options] -- CMD...    run any shell command
  cli.ts warm [options]             build the warm snapshot (deps and a full build) now
  cli.ts status                     this skill's live machines, saved snapshots, credit left
  cli.ts init                       print a .boat.toml template

Options:
  --recipe PATH   recipe file (default: <git root>/.boat.toml)
  --type TYPE     machine size for this run: ${TYPES.join(", ")} (default: the recipe's)
  --get PATH      after the run, download this path under the project (repeatable)
  --keep          leave the machine running afterwards, for inspection with boat ssh
  --cold          start from a fresh machine instead of the warm snapshot
  --base REF      give the machine REF at the commit HEAD branched from it, with the pushed tree
                  committed on top, so "changed since REF" tools select what changed locally
  --follow        print the command's output live (default: the last 30 lines at the end)
  --json          print the summary as one JSON line on stdout

Exit code: the command's own; 124 when it hit the recipe timeout; 125 when this tool failed.
Full output goes to a log under ~/.cache/boat-skill/logs, named in the summary.`;

const FAILED = 125;

function parse(argv: string[]) {
	const dash = argv.indexOf("--");
	const parsed = parseArgs({
		args: dash === -1 ? argv : argv.slice(0, dash),
		allowPositionals: true,
		options: {
			recipe: { type: "string" },
			type: { type: "string" },
			get: { type: "string", multiple: true, default: [] },
			keep: { type: "boolean", default: false },
			cold: { type: "boolean", default: false },
			base: { type: "string" },
			follow: { type: "boolean", default: false },
			json: { type: "boolean", default: false },
			help: { type: "boolean", short: "h", default: false },
		},
	});
	return { ...parsed, raw: dash === -1 ? [] : argv.slice(dash + 1) };
}

async function main(argv: string[]): Promise<number> {
	let parsed: ReturnType<typeof parse>;
	try {
		parsed = parse(argv);
	} catch (error) {
		console.error(`${error instanceof Error ? error.message : error}\n\n${USAGE}`);
		return 2;
	}
	const { values, positionals, raw } = parsed;
	const [command, task] = positionals;

	if (values.help || command === undefined) {
		console.log(USAGE);
		return command === undefined && !values.help ? 2 : 0;
	}
	if (command === "init") {
		process.stdout.write(TEMPLATE);
		return 0;
	}
	if (command === "status") {
		return status();
	}
	if (command !== "run" && command !== "warm") {
		console.error(`unknown command: ${command}\n\n${USAGE}`);
		return 2;
	}

	const ctx = context(values.recipe, values.type, values.follow);
	if (command === "warm") {
		const { name, log } = await warm(ctx);
		console.log(
			values.json ? JSON.stringify({ event: "warmed", snapshot: name, log }) : `warmed ${name}`,
		);
		return 0;
	}
	return run(ctx, task, raw, values);
}

interface RunFlags {
	get: string[];
	keep: boolean;
	cold: boolean;
	base?: string | undefined;
	follow: boolean;
	json: boolean;
}

async function run(ctx: Context, task: string | undefined, raw: string[], flags: RunFlags) {
	const script = raw.length > 0 ? raw.map(quote).join(" ") : task && ctx.recipe.tasks[task];
	if (!script) {
		const known = Object.keys(ctx.recipe.tasks).join(", ") || "none";
		console.error(`name a task (${known}) or pass a command after --`);
		return 2;
	}
	let base: ReturnType<typeof localBase> | undefined;
	if (flags.base !== undefined) {
		try {
			base = localBase(ctx.root, flags.base);
		} catch (error) {
			console.error(error instanceof Error ? error.message : error);
			return 2;
		}
	}
	const summary = await runTask(ctx, {
		label: raw[0] ?? task ?? "cmd",
		script,
		gets: flags.get,
		keep: flags.keep,
		cold: flags.cold,
		...(base ? { base } : {}),
	});
	report(summary, flags.json, flags.follow);
	return summary.exitCode;
}

function context(
	recipePath: string | undefined,
	type: string | undefined,
	follow: boolean,
): Context {
	const top = Bun.spawnSync(["git", "rev-parse", "--show-toplevel"], { stderr: "pipe" });
	if (top.exitCode !== 0) {
		throw new RecipeError("run this inside the project's git work tree");
	}
	const root = top.stdout.toString().trim();
	const recipe = loadRecipe(root, recipePath);
	if (type !== undefined && !TYPES.includes(type)) {
		throw new RecipeError(`--type must be one of ${TYPES.join(", ")}`);
	}
	return {
		root,
		recipe,
		type: type ?? recipe.type,
		cache: join(process.env.XDG_CACHE_HOME ?? join(homedir(), ".cache"), "boat-skill"),
		progress: (message) => console.error(`boat-skill: ${message}`),
		onLine: follow ? (line) => console.error(line) : () => {},
	};
}

function report(summary: Summary, json: boolean, follow: boolean): void {
	if (!follow) {
		console.error(tail(summary.log, 30));
	}
	if (json) {
		console.log(JSON.stringify(summary));
		return;
	}
	const kept = summary.kept ? `${summary.sandbox} still up` : `${summary.sandbox} deleted`;
	const from = summary.snapshot ? `${summary.warm} ${summary.snapshot}` : "cold";
	console.log(
		`exit ${summary.exitCode} · ${summary.seconds}s · ${summary.type} · ${from} · ~$${summary.estimatedDollars} · ${kept}`,
	);
	console.log(`log ${summary.log}`);
	for (const path of summary.downloads) {
		console.log(`got ${path}`);
	}
	for (const path of summary.missing) {
		console.log(`missing ${path}`);
	}
}

async function status(): Promise<number> {
	const [machines, snapshots, limits] = await Promise.all([
		boat.boatJson(["list", "--label", boat.LABEL]),
		boat.savedSnapshots().then((saved) => saved.map((s) => s.name)),
		boat.boatJson(["limits"]),
	]);
	const list = (machines[0]?.sandboxes ?? machines) as Record<string, unknown>[];
	const left = limits[0]?.creditBalanceHours;
	console.log(JSON.stringify({ machines: list, snapshots, creditHours: left }, null, 2));
	return 0;
}

/** Quotes one argument for bash -lc, so `run -- cmd args` keeps each argument whole. */
function quote(arg: string): string {
	return /^[\w@%+=:,./-]+$/.test(arg) ? arg : `'${arg.replaceAll("'", `'"'"'`)}'`;
}

let stopping = false;
for (const [signal, code] of [
	["SIGINT", 130],
	["SIGTERM", 143],
] as const) {
	process.on(signal, () => {
		if (stopping) {
			return;
		}
		stopping = true;
		console.error(`boat-skill: ${signal}, deleting this run's machines`);
		cleanUp().finally(() => process.exit(code));
	});
}

try {
	process.exitCode = await main(process.argv.slice(2));
} catch (error) {
	const known = error instanceof RecipeError || error instanceof boat.BoatError;
	console.error(`boat-skill: ${known ? error.message : error}`);
	await cleanUp();
	process.exitCode = FAILED;
}
