import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	rmSync,
	symlinkSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseRecipe, RecipeError, snapshotName } from "../skills/boat/src/recipe.ts";
import { localManifest } from "../skills/boat/src/sync.ts";

const CLI = join(import.meta.dir, "../skills/boat/cli.ts");
let base = "";
let project = "";
let fake = "";

const git = (...args: string[]) => Bun.spawnSync(["git", ...args], { cwd: project });

beforeEach(() => {
	base = join(tmpdir(), `boat-skill-test-${crypto.randomUUID()}`);
	project = join(base, "project");
	fake = join(base, "fake");
	for (const d of [project, join(fake, "boxes"), join(fake, "saved")]) {
		mkdirSync(d, { recursive: true });
	}
	const bin = join(base, "boat");
	writeFileSync(bin, `#!/bin/sh\nexec bun ${join(import.meta.dir, "fake-boat.ts")} "$@"\n`);
	chmodSync(bin, 0o755);

	git("init", "-q", "-b", "main");
	writeFileSync(join(project, ".gitignore"), "out/\n");
	writeFileSync(join(project, "deps.lock"), "v1\n");
	writeFileSync(join(project, "a.txt"), "a\n");
	writeFileSync(join(project, "gone.txt"), "soon deleted\n");
	// warm records how many times the expensive build ran in out/builds; tasks read it back.
	writeFileSync(
		join(project, ".boat.toml"),
		`version = 1
name = "demo"
warm = "mkdir -p out && echo built >> out/builds"
keys = ["deps.lock"]
[tasks]
ci = "cat out/builds | wc -l && ls"
fail = "exit 3"
`,
	);
	git("add", "-A");
});

afterEach(() => rmSync(base, { recursive: true, force: true }));

function cli(...args: string[]) {
	return cliWith({}, ...args);
}

function cliWith(extra: Record<string, string>, ...args: string[]) {
	const proc = Bun.spawnSync(["bun", CLI, ...args], {
		cwd: project,
		env: {
			...process.env,
			...extra,
			BOAT_BIN: join(base, "boat"),
			FAKE_BOAT_DIR: fake,
			XDG_CACHE_HOME: join(base, "cache"),
		},
	});
	return { code: proc.exitCode, out: proc.stdout.toString(), err: proc.stderr.toString() };
}

const calls = () =>
	readFileSync(join(fake, "calls.jsonl"), "utf8")
		.trim()
		.split("\n")
		.map((l) => JSON.parse(l) as string[]);

describe("run", () => {
	test("warms once, then forks every run from the warm snapshot and deletes the machine", () => {
		const first = cli("run", "ci", "--json");
		expect(first.code).toBe(0);
		const summary = JSON.parse(first.out.trim().split("\n").at(-1) ?? "");
		expect(summary).toMatchObject({ exitCode: 0, warm: "new" });
		const log = readFileSync(summary.log, "utf8");
		expect(log).toContain("1\n");
		expect(log).not.toContain('"type":');

		const second = JSON.parse(cli("run", "ci", "--json").out.trim());
		expect(second).toMatchObject({ exitCode: 0, warm: "exact", snapshot: summary.snapshot });
		expect(calls().filter((c) => c[0] === "new" && !c.includes("--from"))).toHaveLength(1);
		expect(calls().every((c) => c[0] !== "new" || c.includes("--no-env"))).toBe(true);
		expect(readdirSync(join(fake, "boxes"))).toEqual([]);
	});

	test("removes files deleted locally since the warm, and commits the tree for git tools", () => {
		cli("warm");
		rmSync(join(project, "gone.txt"));
		writeFileSync(join(project, "new.txt"), "new\n");
		const script = "ls; git status --porcelain | wc -l; git show --stat HEAD | grep -c txt";
		const result = cli("run", "--json", "--", "bash", "-c", script);
		expect(result.code).toBe(0);
		const log = readFileSync(JSON.parse(result.out.trim()).log, "utf8");
		expect(log).toContain("new.txt");
		expect(log).not.toContain("gone.txt");
		expect(log).toMatch(/"removed": 1/);
		// A clean tree whose last commit holds the change since the warm: new.txt and gone.txt.
		expect(log).toMatch(/\n0\n2\n/);
	});

	test("a file edited before the warm but pushed after it still looks newer than the cached build", () => {
		writeFileSync(join(project, "a.txt"), "old content\n");
		cli("warm");
		writeFileSync(join(project, "a.txt"), "other branch\n");
		utimesSync(join(project, "a.txt"), new Date(2000, 0, 1), new Date(2000, 0, 1));
		const check =
			"[ a.txt -nt out/builds ] && echo a-newer; [ deps.lock -nt out/builds ] || echo deps-cached";
		const result = cli("run", "--json", "--", "bash", "-c", check);
		const log = readFileSync(JSON.parse(result.out.trim()).log, "utf8");
		expect(log).toContain("a-newer");
		expect(log).toContain("deps-cached");
	});

	test("a changed key file names a new snapshot; the stale one still serves until warmed", () => {
		cli("warm");
		writeFileSync(join(project, "deps.lock"), "v2\n");
		expect(JSON.parse(cli("run", "ci", "--json").out.trim()).warm).toBe("stale");
		cli("warm");
		writeFileSync(join(project, "deps.lock"), "v3\n");
		cli("warm");
		expect(readdirSync(join(fake, "saved"))).toHaveLength(2);
	});

	test("passes the command's exit code through and downloads --get paths", () => {
		expect(cli("run", "fail").code).toBe(3);
		const got = cli("run", "ci", "--get", "out/builds", "--json");
		const [path] = JSON.parse(got.out.trim()).downloads;
		expect(readFileSync(path, "utf8")).toBe("built\n");
	});
});

describe("--base", () => {
	const commit = (message: string) =>
		git("-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-qm", message);

	test("the machine's REF is HEAD's merge base with it, so a diff against it lists what changed locally", () => {
		commit("base");
		cli("warm");
		git("switch", "-qc", "feature");
		writeFileSync(join(project, "a.txt"), "changed\n");
		rmSync(join(project, "gone.txt"));
		writeFileSync(join(project, "b.txt"), "b\n");
		git("add", "-A");
		commit("feature");
		writeFileSync(join(project, "new.txt"), "untracked\n");
		chmodSync(join(project, "deps.lock"), 0o755);
		// main moves on after the branch point; the machine's main must not see it.
		git("switch", "-q", "main");
		writeFileSync(join(project, "later.txt"), "later\n");
		git("add", "later.txt");
		commit("later");
		git("switch", "-q", "feature");
		rmSync(join(project, "later.txt"), { force: true });

		const script =
			'git diff --name-status main | tr "\\t" " "; echo status=$(git status --porcelain | wc -l); git show main:a.txt main:gone.txt; [ "$(git merge-base main HEAD)" = "$(git rev-parse main)" ] && echo ancestor';
		const result = cli("run", "--base", "main", "--json", "--", "bash", "-c", script);

		expect(result.code).toBe(0);
		const log = readFileSync(JSON.parse(result.out.trim()).log, "utf8");
		expect(log).toContain(
			"M a.txt\nA b.txt\nM deps.lock\nD gone.txt\nA new.txt\nstatus=0\na\nsoon deleted\nancestor\n",
		);
	});

	test("REF must be a branch or tag", () => {
		commit("base");
		const sha = git("rev-parse", "HEAD").stdout.toString().trim();

		const result = cli("run", "--base", sha, "--", "true");

		expect(result.code).toBe(2);
		expect(result.err).toContain("name a branch or tag");
		expect(existsSync(join(fake, "calls.jsonl"))).toBe(false);
	});
});

describe("sync edge cases and failures", () => {
	test("a symlink re-pointed since the warm makes its new target look newer than the build", () => {
		writeFileSync(join(project, "b.txt"), "b\n");
		symlinkSync("a.txt", join(project, "cfg"));
		cli("warm");
		rmSync(join(project, "cfg"));
		symlinkSync("b.txt", join(project, "cfg"));
		const result = cli(
			"run",
			"--json",
			"--",
			"bash",
			"-c",
			"[ cfg -nt out/builds ] && echo cfg-newer",
		);
		expect(readFileSync(JSON.parse(result.out.trim()).log, "utf8")).toContain("cfg-newer");
	});

	test("a file that became a directory since the warm still syncs", () => {
		cli("warm");
		rmSync(join(project, "a.txt"));
		mkdirSync(join(project, "a.txt"));
		writeFileSync(join(project, "a.txt", "inner"), "x\n");
		const result = cli("run", "--json", "--", "cat", "a.txt/inner");
		expect(result.code).toBe(0);
	});

	test("--cold runs setup on the bare machine", () => {
		writeFileSync(
			join(project, ".boat.toml"),
			'version = 1\nname = "demo"\nsetup = "touch /home/user/tool"\nwarm = "true"\n',
		);
		expect(cli("run", "--cold", "--", "test", "-f", "/home/user/tool").code).toBe(0);
	});

	test("a missing --get path is reported without hiding the command's exit code", () => {
		const result = cli("run", "fail", "--get", "out/nothing", "--json");
		expect(result.code).toBe(3);
		expect(JSON.parse(result.out.trim())).toMatchObject({ exitCode: 3, missing: ["out/nothing"] });
	});

	test("hitting the timeout exits 124", () => {
		writeFileSync(
			join(project, ".boat.toml"),
			'version = 1\nname = "demo"\nwarm = "true"\ntimeout = 1\n',
		);
		expect(cli("run", "--", "sleep", "5").code).toBe(124);
	});

	test("an exec that ends without the command's exit code is a tool failure, not the command's", () => {
		cli("warm");
		const result = cliWith({ FAKE_BOAT_EXEC_LOST: "marker" }, "run", "--", "echo", "marker");
		expect(result.code).toBe(125);
		expect(readdirSync(join(fake, "boxes"))).toEqual([]);
	});

	test("SIGTERM while boat new is still starting deletes the machine by its run label", async () => {
		cli("warm");
		const proc = Bun.spawn(["bun", CLI, "run", "ci"], {
			cwd: project,
			env: {
				...process.env,
				BOAT_BIN: join(base, "boat"),
				FAKE_BOAT_DIR: fake,
				FAKE_BOAT_HANG_NEW: "1",
				XDG_CACHE_HOME: join(base, "cache"),
			},
			stderr: "pipe",
		});
		while (readdirSync(join(fake, "boxes")).length === 0) {
			await Bun.sleep(50);
		}
		proc.kill("SIGTERM");
		expect(await proc.exited).toBe(143);
		expect(readdirSync(join(fake, "boxes"))).toEqual([]);
	});

	test("unknown flags are usage errors", () => {
		expect(cli("run", "--nope").code).toBe(2);
	});

	test("tool failures exit 125 and leave no machine behind", () => {
		writeFileSync(join(project, ".boat.toml"), 'version = 1\nname = "demo"\nwarm = "exit 9"\n');
		const result = cli("run", "--", "true");
		expect(result.code).toBe(125);
		expect(result.err).toContain("warm failed");
		expect(readdirSync(join(fake, "boxes"))).toEqual([]);
	});
});

describe("recipe", () => {
	const valid = 'version = 1\nname = "x"\nwarm = "make"\nkeys = ["k"]\n';

	test("rejects what would break a run late", () => {
		expect(() => parseRecipe('name = "x"\nwarm = "make"', "r")).toThrow(RecipeError);
		expect(() => parseRecipe('version = 1\nname = "X Y"\nwarm = "m"', "r")).toThrow(/lowercase/);
		expect(() => parseRecipe(`${valid}type = "huge"`, "r")).toThrow(/type/);
		expect(parseRecipe(valid, "r")).toMatchObject({ type: "default", timeout: 3600, tasks: {} });
	});

	test("the snapshot name follows the key files' contents", () => {
		const recipe = parseRecipe(valid, "r");
		writeFileSync(join(project, "k"), "1");
		const one = snapshotName(recipe, project);
		writeFileSync(join(project, "k"), "2");
		expect(snapshotName(recipe, project)).not.toBe(one);
		expect(one).toMatch(/^x-[0-9a-f]{8}$/);
	});
});

test("the manifest lists what push sends: tracked and unignored files, not ignored or deleted ones", () => {
	mkdirSync(join(project, "out"));
	writeFileSync(join(project, "out", "big"), "x");
	writeFileSync(join(project, "untracked.txt"), "u");
	rmSync(join(project, "gone.txt"));
	const manifest = localManifest(project);
	expect(Object.keys(manifest).sort()).toEqual([
		".boat.toml",
		".gitignore",
		"a.txt",
		"deps.lock",
		"untracked.txt",
	]);
	expect(existsSync(join(project, "out", "big"))).toBe(true);
});
