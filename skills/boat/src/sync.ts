import { lstatSync, readFileSync, readlinkSync } from "node:fs";
import { join } from "node:path";

export const WORK = "/home/user/work";
export const STATE = "/home/user/.boat-skill";

/**
 * The files `boat push` sends (tracked, plus untracked ones .gitignore keeps), each with a content
 * hash; a symlink's entry is its target. The machine compares it with the manifest its snapshot
 * was warmed with.
 */
export function localManifest(root: string): Record<string, string> {
	const listed = Bun.spawnSync(
		["git", "ls-files", "-z", "--cached", "--others", "--exclude-standard"],
		{
			cwd: root,
			stderr: "pipe",
		},
	);
	if (listed.exitCode !== 0) {
		throw new Error(`${root} is not a git work tree: ${listed.stderr.toString().trim()}`);
	}

	const manifest: Record<string, string> = {};
	for (const path of new Set(listed.stdout.toString().split("\0"))) {
		if (path === "") {
			continue;
		}
		const full = join(root, path);
		let stat: ReturnType<typeof lstatSync>;
		try {
			stat = lstatSync(full);
		} catch {
			continue; // tracked but deleted locally: push does not send it either
		}
		if (stat.isFile()) {
			manifest[path] = Bun.hash(readFileSync(full)).toString(16);
		} else if (stat.isSymbolicLink()) {
			manifest[path] = `link:${readlinkSync(full)}`;
		}
	}
	return manifest;
}

/** One path where the base differs from the pushed tree: its content there, or absent. */
export type BaseEntry =
	| { path: string; remove: true }
	| { path: string; mode: string; content: string }
	| { path: string; mode: "160000"; sha: string };

/** What `--base REF` sends: the ref's full name and how its merge base differs from the tree. */
export interface Base {
	ref: string;
	entries: BaseEntry[];
}

/**
 * The merge base of `ref` and HEAD, as the paths where it differs from the files `boat push`
 * sends: absent there (added since, or untracked), or with its own content (changed or deleted
 * since). The machine has every other file already, so this is enough to rebuild the commit.
 */
export function localBase(root: string, ref: string): Base {
	const run = (...args: string[]) => {
		const proc = Bun.spawnSync(["git", ...args], { cwd: root, stderr: "pipe" });
		if (proc.exitCode !== 0) {
			throw new Error(`--base ${ref}: git ${args[0]} failed: ${proc.stderr.toString().trim()}`);
		}
		return proc.stdout;
	};
	const full = run("rev-parse", "--symbolic-full-name", ref).toString().trim();
	if (!full.startsWith("refs/")) {
		throw new Error(`--base ${ref}: name a branch or tag, not a commit`);
	}
	const merge = run("merge-base", ref, "HEAD").toString().trim();
	const fields = run("diff", "--no-renames", "--name-status", "-z", merge).toString().split("\0");
	const untracked = run("ls-files", "-z", "--others", "--exclude-standard").toString().split("\0");

	const entries: BaseEntry[] = [];
	for (let i = 0; i + 1 < fields.length; i += 2) {
		const [status, path] = [fields[i] ?? "", fields[i + 1] ?? ""];
		if (status === "A") {
			entries.push({ path, remove: true });
			continue;
		}
		const [mode = "", type, sha = ""] = run("ls-tree", "-z", merge, "--", path)
			.toString()
			.split(/[ \t\0]/);
		entries.push(
			type === "commit"
				? { path, mode: "160000", sha }
				: { path, mode, content: run("cat-file", "blob", sha).toString("base64") },
		);
	}
	for (const path of untracked) {
		if (path !== "") {
			entries.push({ path, remove: true });
		}
	}
	return { ref: full, entries };
}

/**
 * `boat push` replaces files but never deletes, and it keeps local modification times, so a file
 * edited before the snapshot was taken could look older than the build outputs that cache it.
 * Against the warm manifest, the machine works in two phases around the push:
 *
 * - before: delete what is gone locally, and empty directories left behind, so a path that turned
 *   from a file into a directory (or back) does not block the push;
 * - after: touch every file whose content changed (and the target of a re-pointed symlink), so
 *   cargo, make and ninja rebuild exactly what changed; then commit the tree, so tools that need
 *   git see the change as a diff against the warm commit. With a base (base.json, see `localBase`)
 *   it commits the base's tree first and the pushed tree on top of it, points the base's ref at the
 *   first and detaches HEAD at the second, so `git diff REF` there lists what differs locally.
 */
export const SYNC_SCRIPT = `
import json, os, subprocess, sys
state = "${STATE}"
os.makedirs("${WORK}", exist_ok=True)
os.chdir("${WORK}")
new = json.load(open(f"{state}/manifest.new"))
old_path = f"{state}/manifest"
old = json.load(open(old_path)) if os.path.exists(old_path) else {}

if sys.argv[1] == "before":
    removed = 0
    for path in old.keys() - new.keys():
        if os.path.islink(path) or os.path.isfile(path):
            os.remove(path)
            removed += 1
        parent = os.path.dirname(path)
        while parent and os.path.isdir(parent) and not os.listdir(parent):
            os.rmdir(parent)
            parent = os.path.dirname(parent)
    print(json.dumps({"event": "cleared", "removed": removed}))
    sys.exit(0)

changed = 0
for path, digest in new.items():
    if old.get(path) == digest or not os.path.lexists(path):
        continue
    os.utime(path, follow_symlinks=False)
    if os.path.islink(path) and os.path.exists(path):
        os.utime(path)
    changed += 1
os.replace(f"{state}/manifest.new", old_path)
git = ["git", "-c", "user.name=boat-skill", "-c", "user.email=boat-skill@localhost"]
if not os.path.isdir(".git"):
    subprocess.run(git + ["init", "-q", "-b", "main"], check=True)
subprocess.run(git + ["add", "-A"], check=True)
base_path = f"{state}/base.json"
if os.path.exists(base_path):
    import base64
    base = json.load(open(base_path))
    os.remove(base_path)
    out = lambda args, **kw: subprocess.run(git + args, check=True, capture_output=True, **kw).stdout.decode().strip()
    tree = out(["write-tree"])
    index = {**os.environ, "GIT_INDEX_FILE": f"{state}/base.index"}
    out(["read-tree", tree], env=index)
    records = []
    for e in base["entries"]:
        if e.get("remove"):
            records.append(f"0 {'0' * len(tree)}\\t{e['path']}")
            continue
        sha = e.get("sha") or out(["hash-object", "-w", "--stdin"], input=base64.b64decode(e["content"]))
        records.append(f"{e['mode']} {sha}\\t{e['path']}")
    out(["update-index", "-z", "--index-info"], env=index, input="".join(r + "\\0" for r in records).encode())
    head = subprocess.run(["git", "rev-parse", "-q", "--verify", "HEAD"], capture_output=True).stdout.decode().strip()
    parent = ["-p", head] if head else []
    base_commit = out(["commit-tree", out(["write-tree"], env=index), *parent, "-m", "boat-skill base"])
    os.remove(f"{state}/base.index")
    work = out(["commit-tree", tree, "-p", base_commit, "-m", "boat-skill sync"])
    out(["update-ref", "--no-deref", "HEAD", work])
    out(["update-ref", base["ref"], base_commit])
else:
    subprocess.run(git + ["commit", "-q", "--allow-empty", "--no-verify", "-m", "boat-skill sync"], check=True)
print(json.dumps({"event": "synced", "files": len(new), "changed": changed}))
`;
