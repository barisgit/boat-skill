---
name: boat
description: Run builds, test suites and CI on boat.dev cloud machines instead of this computer, starting from a warm snapshot that already holds the project's dependencies and build cache. Use when a build or check is heavy (Rust, C++, a full test tier, a repository's CI), when this machine is busy or on battery, or when the user asks to run something on boat. Needs the boat CLI signed in. Not for macOS-only builds or GPU work.
---

# boat

Use this skill's CLI. Set `SKILL_DIR` to the directory holding this file; the CLI works from anywhere inside the project's git work tree:

```bash
bun "$SKILL_DIR/cli.ts" run ci                 # a task from the project's .boat.toml
bun "$SKILL_DIR/cli.ts" run -- cargo test -p core   # any command
bun "$SKILL_DIR/cli.ts" --help
```

```mermaid
flowchart LR
  R[run TASK] --> S{warm snapshot<br/>name-hash saved?}
  S -- no --> W[fresh machine: setup, warm,<br/>save snapshot name-hash]
  W --> F
  S -- yes --> F[fork it, push the tree,<br/>sync deletions and mtimes]
  F --> T[run the task] --> D[download --get paths,<br/>delete the machine]
```

Every run starts a fresh machine from the snapshot and deletes it afterwards, so runs never see each other's leftovers and can run in parallel. The snapshot's name carries a hash of the recipe's `setup` and `warm` commands and its `keys` files. Changing a lockfile names a new snapshot. Until `warm` refreshes it, runs use the old one and say `stale`. Each recipe keeps its two newest snapshots.

## Before the first run

1. `boat status` must say signed in. If it doesn't, the user signs in (`boat login`); never ask for the key in chat.
2. The project needs a recipe, `.boat.toml` at the git root, or another file passed as `--recipe PATH`. `init` prints a template. Fill it from the project's own CI config or `justfile`, not from guesses. Commit it only if the project's owner wants it there.
3. Run `warm` once and read its log. A broken `setup` or `warm` command saves no snapshot.

```toml
version = 1
name = "tend"                 # snapshot prefix, unique in the boat account
type = "large"                # small 2 vCPU, default 4, large 8, xlarge 16
timeout = 3600                # seconds per task, then exit 124
setup = "sudo apt-get install -y protobuf-compiler"   # once per fresh machine
warm = "cargo build --all-targets && cargo test --no-run"
keys = ["Cargo.lock", "rust-toolchain.toml"]
[tasks]
ci = "cargo fmt --check && cargo clippy -- -D warnings && cargo test"
[env]
CARGO_TERM_COLOR = "never"
```

The base image already has Docker, Rust, Node, Bun, Python, git and `gh`. Pin the versions the project needs in `setup`. Commands run in `bash -l` from `/home/user/work`, which reads `~/.profile` but not `~/.bashrc`, so a tool that `setup` installs outside the PATH needs `echo 'export PATH=…' >> ~/.profile`; otherwise the image's own version runs.

## Running

- Runs take minutes: start them in the background if your harness can, and keep working. A run prints its progress on stderr, then the last 30 lines of output and one summary line: exit code, seconds, machine size, which snapshot it used, estimated cost, and the log path. `--json` makes the summary one JSON object.
- Report the summary line and the lines that show the failure, not the whole log.
- The exit code is the command's own. 124 means it hit the timeout. 125 means the tool failed, for example a broken recipe, a failed warm, or an API error. The machine is deleted in every case, also on Ctrl-C. If a delete fails, the summary says `still up`. `status` lists anything left over.
- `--get PATH` downloads build outputs under the project after the run, into `~/.cache/boat-skill/out/<machine>/`.
- `--base REF` (a branch or tag) gives the machine's repository `REF` at the commit where HEAD branched from it, with the pushed tree committed on top, so commands that select work by what changed since `REF` (`turbo --filter=...[main]`, `nx affected`) see the local change. Without it, the machine's `main` is its own sync history.
- `--cold` starts from a bare machine and runs `setup` first; use it when the snapshot itself is suspect.
- `--keep` leaves the machine up to inspect with `boat ssh ID`. Delete it with `boat delete ID --yes` when done.
- `status` lists this skill's live machines, its saved snapshots, and the credit hours left.

## What goes to the machine

The CLI pushes the files git would track: committed files plus untracked files that `.gitignore` does not exclude. `.git` stays local; the machine keeps its own one-commit-per-sync history, so tools that need a repository work. Machines start with `--no-env`, which leaves out the account's dashboard secrets. `[env]` is for plain settings, since the recipe file is usually committed. Don't put credentials in it.

The machines are Linux x86_64 in the EU, with no GPU. They can't produce macOS or iOS builds, and they can't run tests that need a display server unless the project brings its own (Xvfb, the boat desktop).
