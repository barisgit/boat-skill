import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, normalize } from "node:path";
import * as boat from "./boat.ts";
import { type Recipe, snapshotName } from "./recipe.ts";
import { type Base, localManifest, STATE, SYNC_SCRIPT, WORK } from "./sync.ts";

/** Dollars per machine hour, for the estimate in the summary. */
const RATES: Record<string, number> = { small: 0.018, default: 0.036, large: 0.072, xlarge: 0.2 };

/** Warm snapshots kept per recipe: the newest, and one older that a run may still be forking. */
const KEEP_SNAPSHOTS = 2;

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
	/** --get paths that could not be downloaded, usually because the command failed first. */
	missing: string[];
	estimatedDollars: number;
	sandbox: string;
	/** Whether the machine is still up: --keep, or a delete that failed. */
	kept: boolean;
}

/**
 * Every machine this process starts carries this label, so cleanup finds one even when its
 * `boat new` was interrupted before printing the id.
 */
const RUN_LABEL = `boat-skill-run=${crypto.randomUUID().slice(0, 13)}`;
let started = false;

/** Deletes the machines this process started; the CLI calls it on failures and signals. */
export async function cleanUp(): Promise<void> {
	if (started) {
		await boat.removeLabelled(RUN_LABEL).catch(() => {});
	}
}

/** Starts a machine, runs `body` on it, and deletes it; resolves with whether it is still up. */
async function machine<T>(
	ctx: Context,
	from: string | null,
	keep: boolean,
	body: (id: string) => Promise<T>,
): Promise<{ result: T; up: boolean }> {
	const begun = Date.now();
	started = true;
	const id = await boat.create({
		...(from ? { from } : {}),
		type: ctx.type,
		ttl: ctx.recipe.timeout + 1800,
		env: ctx.recipe.env,
		labels: [RUN_LABEL, `recipe=${ctx.recipe.name}`],
	});
	ctx.progress(`${id} ${ctx.type} ready in ${seconds(begun)}s${from ? ` from ${from}` : ""}`);
	const release = async () =>
		keep ||
		(await boat.remove(id).then(
			() => false,
			(e: unknown) => {
				ctx.progress(`could not delete ${id}; run \`boat delete ${id} --yes\`: ${e}`);
				return true;
			},
		));
	let result: T;
	try {
		result = await body(id);
	} catch (error) {
		await release();
		throw error;
	}
	return { result, up: await release() };
}

/** Pushes the project and reconciles it with the snapshot's copy (see SYNC_SCRIPT). */
async function sync(ctx: Context, id: string, log: string, base?: Base): Promise<void> {
	const begun = Date.now();
	const files: [string, string, unknown][] = [
		[join(ctx.cache, `manifest-${id}.json`), "manifest.new", localManifest(ctx.root)],
	];
	if (base) {
		files.push([join(ctx.cache, `base-${id}.json`), "base.json", base]);
	}
	mkdirSync(ctx.cache, { recursive: true });
	try {
		await boat.run(id, `mkdir -p ${STATE}`, 60, log);
		for (const [local, name, content] of files) {
			writeFileSync(local, JSON.stringify(content));
			await boat.upload(id, local, `${STATE}/${name}`);
		}
	} finally {
		for (const [local] of files) {
			rmSync(local, { force: true });
		}
	}
	await syncPhase(id, "before", log);
	await boat.push(id, ctx.root, WORK);
	await syncPhase(id, "after", log);
	ctx.progress(`pushed and synced in ${seconds(begun)}s`);
}

async function syncPhase(id: string, phase: string, log: string): Promise<void> {
	const code = await boat.run(id, `python3 - ${phase} <<'PY'\n${SYNC_SCRIPT}\nPY`, 600, log);
	if (code !== 0) {
		throw new boat.BoatError(
			`syncing the project (${phase} push) failed with exit ${code}; see ${log}`,
		);
	}
}

async function step(ctx: Context, id: string, label: string, script: string, log: string) {
	const begun = Date.now();
	ctx.progress(`${label}...`);
	const code = await boat.run(id, `cd ${WORK} && ${script}`, ctx.recipe.timeout, log, ctx.onLine);
	ctx.progress(`${label}: exit ${code} in ${seconds(begun)}s`);
	return code;
}

async function setup(ctx: Context, id: string, log: string): Promise<void> {
	if (ctx.recipe.setup.trim() && (await step(ctx, id, "setup", ctx.recipe.setup, log)) !== 0) {
		throw new boat.BoatError(`setup failed; see ${log}`);
	}
}

/** Builds the warm snapshot on a fresh machine: setup, then the recipe's cache-filling command. */
export async function warm(ctx: Context): Promise<{ name: string; log: string }> {
	const name = snapshotName(ctx.recipe, ctx.root);
	const log = logFile(ctx, "warm");
	await machine(ctx, null, false, async (id) => {
		await sync(ctx, id, log);
		await setup(ctx, id, log);
		if ((await step(ctx, id, "warm", ctx.recipe.warm, log)) !== 0) {
			throw new boat.BoatError(`warm failed; no snapshot saved. Log: ${log}`);
		}
		const begun = Date.now();
		await boat.saveSnapshot(id, name);
		ctx.progress(`saved snapshot ${name} in ${seconds(begun)}s`);
	});
	await prune(ctx);
	return { name, log };
}

/**
 * Keeps the newest KEEP_SNAPSHOTS warm snapshots of this recipe (10 saved snapshots are free).
 * Keeping more than one leaves a run that just picked the previous snapshot its source.
 */
async function prune(ctx: Context): Promise<void> {
	const owned = (await boat.savedSnapshots()).filter((s) => ownedBy(ctx, s.name));
	for (const { name } of owned.slice(KEEP_SNAPSHOTS)) {
		await boat.removeSnapshot(name).then(
			() => ctx.progress(`removed old snapshot ${name}`),
			(e: unknown) => ctx.progress(`could not remove ${name}: ${e}`),
		);
	}
}

const ownedBy = (ctx: Context, name: string) =>
	new RegExp(`^${ctx.recipe.name}-[0-9a-f]{8}$`).test(name);

export interface RunOptions {
	label: string;
	script: string;
	gets: string[];
	keep: boolean;
	cold: boolean;
	/** Recreates this ref's merge base with HEAD under the pushed tree (see `localBase`). */
	base?: Base;
}

/** Runs one command on a machine forked from the warm snapshot, warming one first if none exists. */
export async function runTask(ctx: Context, options: RunOptions): Promise<Summary> {
	const { from, warmth } = await pickSnapshot(ctx, options.cold);
	const log = logFile(ctx, options.label);
	const begun = Date.now();
	let sandbox = "";
	const downloads: string[] = [];
	const missing: string[] = [];

	const { result: exitCode, up } = await machine(ctx, from, options.keep, async (id) => {
		sandbox = id;
		await sync(ctx, id, log, options.base);
		if (!from) {
			await setup(ctx, id, log);
		}
		const code = await step(ctx, id, options.label, options.script, log);
		for (const path of options.gets) {
			const local = join(ctx.cache, "out", id, normalize(path).replace(/^(\.\.(\/|$))+/, ""));
			mkdirSync(dirname(local), { recursive: true });
			await boat.download(id, `${WORK}/${path}`, local).then(
				() => downloads.push(local),
				() => missing.push(path),
			);
		}
		return code;
	});

	const elapsed = seconds(begun);
	return {
		event: "summary",
		exitCode,
		seconds: elapsed,
		type: ctx.type,
		snapshot: from,
		warm: warmth,
		log,
		downloads,
		missing,
		estimatedDollars: Number((((RATES[ctx.type] ?? 0) * elapsed) / 3600).toFixed(4)),
		sandbox,
		kept: up,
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
	const saved = (await boat.savedSnapshots()).filter((s) => ownedBy(ctx, s.name) && s.ready);
	if (saved.some((s) => s.name === want)) {
		return { from: want, warmth: "exact" };
	}
	const stale = saved[0]?.name;
	if (stale) {
		ctx.progress(
			`${want} is not warmed yet; using ${stale}, built from an older lockfile, setup or warm command. Run \`warm\` to refresh it.`,
		);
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
