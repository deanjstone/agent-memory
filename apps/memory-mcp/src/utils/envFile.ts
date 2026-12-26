// The one `.env` loader for memory-mcp's entrypoints (argus#570): the stdio
// server's reconcile and reindex runs and the four scripts/ entrypoints. It
// replaced six inline copies of the same loop.
//
// Precedence, pinned by test/node/envPrecedence.test.ts through a deployed
// entrypoint: a variable already set in the environment wins, an empty one does
// not count as set, and the first occurrence of a key in the file wins. A
// missing file is normal (the variables were exported instead); any other read
// failure is thrown rather than swallowed.
//
// Imports node: builtins only, for the same reason as frontmatter.ts:
// tsconfig.shared.json compiles this source a second time into
// dist/scripts/envFile.js, a sibling of the scripts that import it.

import { readFileSync } from "node:fs";

export function loadEnvFile(file: string | URL, env: NodeJS.ProcessEnv = process.env): void {
  let contents: string;
  try {
    contents = readFileSync(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }

  for (const line of contents.split("\n")) {
    const eq = line.indexOf("=");
    if (eq === -1 || line.startsWith("#")) continue;
    const key = line.slice(0, eq).trim();
    if (key && !env[key]) {
      env[key] = line
        .slice(eq + 1)
        .trim()
        .replace(/^["']|["']$/g, "");
    }
  }
}
