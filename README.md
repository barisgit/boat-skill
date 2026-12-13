# boat-skill

An agent skill that runs builds, test suites and CI on [boat.dev](https://boat.dev) cloud machines. Each run forks a warm snapshot that already holds the project's dependencies and build cache, so a laptop or a busy shared box stays free and a run doesn't start cold.

```bash
bun skills/boat/cli.ts init > .boat.toml     # then fill it in from the project's CI
bun skills/boat/cli.ts warm                  # build the warm snapshot once
bun skills/boat/cli.ts run ci                # fork it, push the tree, run, delete
```

```text
boat-skill: bx_k2v9q1 large ready in 2s from lume-3f9a1c2e
boat-skill: pushed and synced in 9s
boat-skill: ci...
...last 30 lines of output...
exit 0 · 412s · large · exact lume-3f9a1c2e · ~$0.0082 · bx_k2v9q1 deleted
log /home/me/.cache/boat-skill/logs/lume-ci-2026-12-13T18-02-11-000Z.log
```

(Illustrative output.)

## How caching stays correct

`boat push` sends the files git would track, keeps their modification times, and never deletes. A snapshot built from one tree and fed another could therefore keep deleted files, or hold build outputs newer than a source file that changed. After each push the machine compares the tree with the manifest it was warmed from. It deletes files that are gone locally and touches every file whose content changed, so cargo, make and ninja rebuild exactly what changed.

## Install

```sh
npx skills add barisgit/boat-skill --global --agent claude-code --agent codex -y
```

Needs [Bun](https://bun.sh) and the [boat CLI](https://docs.boat.dev/cli-reference), signed in (`boat status`). Installers copy `skills/boat/` as it is. The skill's instructions are in [skills/boat/SKILL.md](skills/boat/SKILL.md).

## Develop

```bash
bun install
bun run ci      # typecheck, lint, tests (against a fake boat CLI, no account needed)
```
