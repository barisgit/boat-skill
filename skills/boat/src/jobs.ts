import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import * as boat from "./boat.ts";
import { type Recipe, snapshotName } from "./recipe.ts";
import { localManifest, STATE, SYNC_SCRIPT, WORK } from "./sync.ts";

/** Dollars per machine hour, for the estimate in the summary. */
const RATES: Record<string, number> = { small: 0.018, default: 0.036, large: 0.072, xlarge: 0.2 };

export interface Context {
	root: string;
	recipe: Recipe;
	type: string;
	/** Where logs, manifests and downloads go. */
	cache: string;
	progress: (message: string) => void;
	onLine: (line: string) => void;
}

export interface Summary {
	event: "summary";
	exitCode: number;
	seconds: number;
	type: string;
	snapshot: string | null;
	warm: "exact" | "stale" | "new" | "cold";
	log: string;
	downloads: string[];
	estimatedDollars: number;
	sandbox: string;
	kept: boolean;
}

const live = new Set<string>();

/** Deletes the machines this process started; the CLI calls it on SIGINT and SIGTERM. */
export async function cleanUp(): Promise<void> {
	await Promise.allSettled([...live].map((id) => boat.remove(id)));
}

async function machine<T>(
	ctx: Context,
	from: string | null,
	keep: boolean,
	body: (id: string) => Promise<T>,
): Promise<T> {
	const started = Date.now();
	const id = await boat.create({
		...(from ? { from } : {}),
		type: ctx.type,
		ttl: ctx.recipe.timeout + 1800,
		env: ctx.recipe.env,
		labels: [`recipe=${ctx.recipe.name}`],
	});
	live.add(id);
	ctx.progress(`${id} ${ctx.type} ready in ${seconds(started)}s${from ? ` from ${from}` : ""}`);
	try {
		return await body(id);
	} finally {
		if (!keep) {
			await boat.remove(id).catch((e: unknown) => ctx.progress(`could not delete ${id}: ${e}`));
		}
		live.delete(id);
	}
}

/** Pushes the project and reconciles it with the snapshot's copy (see SYNC_SCRIPT). */
async function sync(ctx: Context, id: string, log: string): Promise<void> {
	const started = Date.now();
	const manifestFile = join(ctx.cache, `manifest-${id}.json`);
	writeFileSync(manifestFile, JSON.stringify(localManifest(ctx.root)));
	await boat.push(id, ctx.root, WORK);
	await boat.run(id, `mkdir -p ${STATE}`, 60, log);
	await boat.upload(id, manifestFile, `${STATE}/manifest.new`);
	const code = await boat.run(id, `python3 - <<'PY'\n${SYNC_SCRIPT}\nPY`, 600, log);
	if (code !== 0) {
		throw new boat.BoatError(`syncing the project failed (exit ${code}); see ${log}`);
	}
	ctx.progress(`pushed and synced in ${seconds(started)}s`);
}

async function step(ctx: Context, id: string, label: string, script: string, log: string) {
	const started = Date.now();
	ctx.progress(`${label}...`);
	const code = await boat.run(id, `cd ${WORK} && ${script}`, ctx.recipe.timeout, log, ctx.onLine);
	ctx.progress(`${label}: exit ${code} in ${seconds(started)}s`);
	return code;
}

/** Builds the warm snapshot on a fresh machine: setup, then the recipe's cache-filling command. */
export async function warm(ctx: Context): Promise<{ name: string; log: string }> {
	const name = snapshotName(ctx.recipe, ctx.root);
	const log = logFile(ctx, "warm");
	await machine(ctx, null, false, async (id) => {
		await sync(ctx, id, log);
		for (const [label, script] of [
			["setup", ctx.recipe.setup],
			["warm", ctx.recipe.warm],
		] as const) {
			if (script.trim() && (await step(ctx, id, label, script, log)) !== 0) {
				throw new boat.BoatError(`${label} failed; no snapshot saved. Log: ${log}`);
			}
		}
		const started = Date.now();
		await boat.saveSnapshot(id, name);
		ctx.progress(`saved snapshot ${name} in ${seconds(started)}s`);
	});
	await prune(ctx, name);
	return { name, log };
}

/** Keeps only the newest warm snapshot of this recipe: 10 saved snapshots are free. */
async function prune(ctx: Context, keep: string): Promise<void> {
	for (const old of (await boat.savedSnapshots()).filter((s) => owned(ctx, s) && s !== keep)) {
		await boat
			.removeSnapshot(old)
			.catch((e: unknown) => ctx.progress(`could not remove ${old}: ${e}`));
		ctx.progress(`removed old snapshot ${old}`);
	}
}

const owned = (ctx: Context, name: string) =>
	new RegExp(`^${ctx.recipe.name}-[0-9a-f]{8}$`).test(name);

export interface RunOptions {
	label: string;
	script: string;
	gets: string[];
	keep: boolean;
	cold: boolean;
}

/** Runs one command on a machine forked from the warm snapshot, warming one first if none exists. */
export async function runTask(ctx: Context, options: RunOptions): Promise<Summary> {
	const { from, warmth } = await pickSnapshot(ctx, options.cold);
	const log = logFile(ctx, options.label);
	const started = Date.now();
	let sandbox = "";
	const downloads: string[] = [];

	const exitCode = await machine(ctx, from, options.keep, async (id) => {
		sandbox = id;
		await sync(ctx, id, log);
		const code = await step(ctx, id, options.label, options.script, log);
		for (const path of options.gets) {
			const target = join(ctx.cache, "out", id);
			mkdirSync(target, { recursive: true });
			await boat.download(id, `${WORK}/${path}`, target);
			downloads.push(join(target, path.split("/").pop() ?? path));
		}
		return code;
	});

	const elapsed = seconds(started);
	return {
		event: "summary",
		exitCode,
		seconds: elapsed,
		type: ctx.type,
		snapshot: from,
		warm: warmth,
		log,
		downloads,
		estimatedDollars: Number((((RATES[ctx.type] ?? 0) * elapsed) / 3600).toFixed(4)),
		sandbox,
		kept: options.keep,
	};
}

async function pickSnapshot(
	ctx: Context,
	cold: boolean,
): Promise<{ from: string | null; warmth: Summary["warm"] }> {
	if (cold) {
		return { from: null, warmth: "cold" };
	}
	const want = snapshotName(ctx.recipe, ctx.root);
	const saved = (await boat.savedSnapshots()).filter((s) => owned(ctx, s));
	if (saved.includes(want)) {
		return { from: want, warmth: "exact" };
	}
	const stale = saved[0];
	if (stale) {
		ctx.progress(`${want} is not warmed yet; using ${stale}. Run \`warm\` to refresh it.`);
		return { from: stale, warmth: "stale" };
	}
	ctx.progress(`no warm snapshot for ${ctx.recipe.name} yet; warming ${want} first`);
	return { from: (await warm(ctx)).name, warmth: "new" };
}

function logFile(ctx: Context, label: string): string {
	const dir = join(ctx.cache, "logs");
	mkdirSync(dir, { recursive: true });
	const stamp = new Date().toISOString().replace(/[:.]/g, "-");
	return join(
		dir,
		`${ctx.recipe.name}-${label.replace(/[^\w-]+/g, "_").slice(0, 40)}-${stamp}.log`,
	);
}

export function tail(path: string, lines: number): string {
	return readFileSync(path, "utf8").trimEnd().split("\n").slice(-lines).join("\n");
}

const seconds = (since: number) => Math.round((Date.now() - since) / 1000);
