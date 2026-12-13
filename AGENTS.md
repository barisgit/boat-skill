# boat skill: agent instructions

`skills/boat/` is the installable skill: `SKILL.md`, a thin `cli.ts` and `src/` (`recipe.ts` the `.boat.toml` contract and snapshot naming, `boat.ts` the boat CLI calls, `sync.ts` the manifest and the machine-side sync, `jobs.ts` warm and run, `main.ts` arguments and output). Tests live in `test/`, outside the skill, and run against `test/fake-boat.ts`, never a real account.

- Bun only; `bun run ci` must pass before a commit.
- Biome owns formatting.
- The skill wraps the boat CLI's JSON output. Prefer a boat flag over reimplementing it.
- SKILL.md stays short: what an agent needs to run a job and report it.
