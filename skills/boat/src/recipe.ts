import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

/** A project's `.boat.toml`: what a warm machine holds and which commands run on it. */
export interface Recipe {
	name: string;
	type: string;
	/** Machine-level preparation, run once on a fresh machine before `warm`. */
	setup: string;
	/** Fills the caches the warm snapshot keeps: dependencies and a full build. */
	warm: string;
	/** Files whose contents decide when the warm snapshot is stale, relative to the project root. */
	keys: string[];
	tasks: Record<string, string>;
	env: Record<string, string>;
	/** Seconds before a task is stopped with exit 124. */
	timeout: number;
}

export const RECIPE_FILE = ".boat.toml";
export const TYPES = ["small", "default", "large", "xlarge"];

export class RecipeError extends Error {}

export function loadRecipe(root: string, path = join(root, RECIPE_FILE)): Recipe {
	if (!existsSync(path)) {
		throw new RecipeError(`no recipe at ${path}; write one (see \`init\`) or pass --recipe PATH`);
	}
	return parseRecipe(readFileSync(path, "utf8"), path);
}

export function parseRecipe(text: string, source: string): Recipe {
	const raw = Bun.TOML.parse(text) as Record<string, unknown>;
	const fail = (message: string): never => {
		throw new RecipeError(`${source}: ${message}`);
	};

	if (raw.version !== 1) {
		fail("needs `version = 1`");
	}
	const name = str(raw.name, "name", fail);
	if (!/^[a-z0-9][a-z0-9-]{0,40}$/.test(name)) {
		fail("`name` must be lowercase letters, digits and dashes (it names the saved snapshot)");
	}
	const type = raw.type === undefined ? "default" : str(raw.type, "type", fail);
	if (!TYPES.includes(type)) {
		fail(`\`type\` must be one of ${TYPES.join(", ")}`);
	}

	return {
		name,
		type,
		setup: raw.setup === undefined ? "" : str(raw.setup, "setup", fail),
		warm: str(raw.warm, "warm", fail),
		keys: strings(raw.keys ?? [], "keys", fail),
		tasks: table(raw.tasks ?? {}, "tasks", fail),
		env: table(raw.env ?? {}, "env", fail),
		timeout: raw.timeout === undefined ? 3600 : positive(raw.timeout, fail),
	};
}

function str(value: unknown, key: string, fail: (m: string) => never): string {
	return typeof value === "string" && value.trim() !== ""
		? value
		: fail(`\`${key}\` must be a string`);
}

function strings(value: unknown, key: string, fail: (m: string) => never): string[] {
	if (!Array.isArray(value) || value.some((v) => typeof v !== "string")) {
		fail(`\`${key}\` must be an array of strings`);
	}
	return value as string[];
}

function table(value: unknown, key: string, fail: (m: string) => never): Record<string, string> {
	if (typeof value !== "object" || value === null || Array.isArray(value)) {
		fail(`\`[${key}]\` must be a table of strings`);
	}
	const entries = Object.entries(value as Record<string, unknown>);
	for (const [k, v] of entries) {
		str(v, `${key}.${k}`, fail);
	}
	return Object.fromEntries(entries) as Record<string, string>;
}

function positive(value: unknown, fail: (m: string) => never): number {
	return typeof value === "number" && Number.isInteger(value) && value > 0
		? value
		: fail("`timeout` must be a positive whole number of seconds");
}

/**
 * The warm snapshot's name: the recipe name plus a hash of everything that shapes the snapshot,
 * so a lockfile or setup change names a new snapshot instead of silently reusing a stale one.
 */
export function snapshotName(recipe: Recipe, root: string): string {
	const hasher = new Bun.CryptoHasher("sha256");
	hasher.update(`${recipe.type}\0${recipe.setup}\0${recipe.warm}\0`);
	for (const key of [...recipe.keys].sort()) {
		const path = join(root, key);
		hasher.update(`${key}\0`);
		hasher.update(existsSync(path) ? readFileSync(path) : "<missing>");
		hasher.update("\0");
	}
	return `${recipe.name}-${hasher.digest("hex").slice(0, 8)}`;
}

export const TEMPLATE = `version = 1
name = "my-project"      # names the saved warm snapshot: my-project-<hash>
type = "default"         # small | default | large | xlarge
timeout = 3600           # seconds per task

# Once per fresh machine: toolchains the base image lacks (it has Docker, Rust, Node, Bun, gh).
setup = """
"""

# Fills the caches the snapshot keeps. Runs in /home/user/work with the project pushed in.
warm = "cargo build --all-targets && cargo test --no-run"

# A change to any of these files makes the next run warm a new snapshot.
keys = ["Cargo.lock", "rust-toolchain.toml"]

[tasks]
ci = "cargo test"
build = "cargo build --release"

[env]
CI = "1"
`;
