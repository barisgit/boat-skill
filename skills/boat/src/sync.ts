import { lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";

export const WORK = "/home/user/work";
export const STATE = "/home/user/.boat-skill";

/**
 * The files `boat push` sends (tracked, plus untracked ones .gitignore keeps), each with a content
 * hash. The machine compares it with the manifest its snapshot was warmed with.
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
			manifest[path] = "link";
		}
	}
	return manifest;
}

/**
 * Runs on the machine after `boat push`. Push replaces files but never deletes, and it keeps local
 * modification times, so a file edited before the snapshot was taken could look older than the
 * build outputs that cache it. Against the warm manifest, this deletes files that are gone locally
 * and touches every file whose content differs, so mtime-based tools (cargo, make, ninja) rebuild
 * exactly what changed. Then it commits the tree, so tools that need git see the changes as a diff
 * against the warm commit.
 */
export const SYNC_SCRIPT = `
import json, os, subprocess
state = "${STATE}"
os.chdir("${WORK}")
new = json.load(open(f"{state}/manifest.new"))
old_path = f"{state}/manifest"
old = json.load(open(old_path)) if os.path.exists(old_path) else {}
removed = changed = 0
for path in old.keys() - new.keys():
    if os.path.lexists(path):
        os.remove(path)
        removed += 1
for path, digest in new.items():
    if old.get(path) != digest and os.path.lexists(path):
        os.utime(path, follow_symlinks=False)
        changed += 1
os.replace(f"{state}/manifest.new", old_path)
git = ["git", "-c", "user.name=boat-skill", "-c", "user.email=boat-skill@localhost"]
if not os.path.isdir(".git"):
    subprocess.run(git + ["init", "-q", "-b", "main"], check=True)
subprocess.run(git + ["add", "-A"], check=True)
subprocess.run(git + ["commit", "-q", "--allow-empty", "--no-verify", "-m", "boat-skill sync"], check=True)
print(json.dumps({"event": "synced", "files": len(new), "removed": removed, "changed": changed}))
`;
