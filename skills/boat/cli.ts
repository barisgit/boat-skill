#!/usr/bin/env bun
/**
 * Entry point of the boat skill's CLI. It uses Bun's TOML parser, hasher and spawn, so it runs
 * under Bun only. This file is limited to syntax node can strip, so a mistaken `node cli.ts`
 * prints how to get Bun instead of a stack trace.
 */
if (!process.versions.bun) {
	console.error(
		"error: the boat skill needs Bun, and this is node. Install it with: curl -fsSL https://bun.sh/install | bash",
	);
	process.exit(2);
}

await import("./src/main.ts");

export {};
