import { cpus } from "node:os";
import { configDefaults, defineConfig } from "vitest/config";

/**
 * Root test run (`npx vitest run`). Tests are discovered with vitest's defaults; what is set here is about stability under load.
 *
 * - The suite spawns real child processes (fake MCP servers, shells, process-tree kills) and does real disk I/O. With one worker per
 *   core, a cold `node` start can take several seconds, which is longer than vitest's 5 s default: tests that only wait for a spawn
 *   timed out in full runs and passed alone. 30 s is a ceiling, not a delay: a passing test returns as soon as its condition holds.
 * - Worker count is capped at half the cores (at most 6) so spawn-heavy files do not all cold-start at once.
 * - Behaviour that depends on time (backoff, crash window) uses injected clocks in the code under test (`now` in McpManager), never real waits.
 */
export default defineConfig({
  test: {
    exclude: [...configDefaults.exclude, "**/outputs/**", "**/.claude/**"],
    testTimeout: 30_000,
    hookTimeout: 30_000,
    maxWorkers: Math.max(2, Math.min(6, Math.floor(cpus().length / 2))),
  },
});
