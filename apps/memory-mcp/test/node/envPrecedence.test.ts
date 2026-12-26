// Pins how a deployed entrypoint combines RUNTIME_DIR/.env with the variables
// already in its environment (argus#570). Written against the six inline
// loaders before they became one, so the shared loader has to keep exactly
// this precedence: an exported value wins, an empty one does not count as set,
// the first occurrence in the file wins, and a missing file is not an error.
//
// sync-snapshot stands in for all six: it is run in the deployed flat layout
// against a stand-in Worker, and the precedence shows up as which token the
// Worker is called with. Each case gets its own URL path prefix and counts only
// requests under it: on a shared CI runner, unrelated connections reach the
// stand-in's port too (one arrived with no Authorization header, run
// 37845197027).
import { createServer, type Server } from "node:http";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createFlatRuntime, type FlatRuntime } from "./flatRuntime.js";

describe(".env precedence in a deployed entrypoint", () => {
  let server: Server;
  let baseUrl: string;
  let runtime: FlatRuntime;
  let requests: Array<{ url: string; authorization: string }>;
  let prefix: string;
  let caseNumber = 0;

  beforeAll(async () => {
    server = createServer((req, res) => {
      requests.push({ url: req.url ?? "", authorization: req.headers.authorization ?? "" });
      req.resume();
      req.on("end", () => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end("[]");
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (address === null || typeof address === "string") throw new Error("no port");
    baseUrl = `http://127.0.0.1:${address.port}`;
    runtime = await createFlatRuntime();
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await runtime.remove();
  });

  beforeEach(() => {
    requests = [];
    prefix = `/case-${++caseNumber}`;
  });

  // The Authorization header of every request this case's script made.
  function tokens(): string[] {
    return requests.filter((r) => r.url.startsWith(`${prefix}/`)).map((r) => r.authorization);
  }

  function envFile(...extra: string[]): string {
    return [
      "# MEMORY_WORKER_TOKEN=commented-out",
      "not an assignment",
      `MEMORY_WORKER_URL=${baseUrl}${prefix}`,
      ...extra,
      `SNAPSHOT_DEST=${path.join(runtime.dir, "from-file.md")}`,
      "",
    ].join("\n");
  }

  it("fills unset variables from the file, trimming and unquoting values", async () => {
    await runtime.writeEnvFile(envFile(`  MEMORY_WORKER_TOKEN = "file-token"  `));
    await runtime.run("sync-snapshot.ts", {});
    expect(tokens()).toEqual(["Bearer file-token"]);
    await expect(readFile(path.join(runtime.dir, "from-file.md"), "utf8")).resolves.toContain("_No memories stored._");
  });

  it("keeps a variable already set in the environment", async () => {
    await runtime.writeEnvFile(envFile("MEMORY_WORKER_TOKEN=file-token"));
    await runtime.run("sync-snapshot.ts", { MEMORY_WORKER_TOKEN: "env-token" });
    expect(tokens()).toEqual(["Bearer env-token"]);
  });

  it("treats an empty environment value as unset", async () => {
    await runtime.writeEnvFile(envFile("MEMORY_WORKER_TOKEN='file-token'"));
    await runtime.run("sync-snapshot.ts", { MEMORY_WORKER_TOKEN: "" });
    expect(tokens()).toEqual(["Bearer file-token"]);
  });

  it("takes the first occurrence of a key in the file", async () => {
    await runtime.writeEnvFile(envFile("MEMORY_WORKER_TOKEN=first", "MEMORY_WORKER_TOKEN=second"));
    await runtime.run("sync-snapshot.ts", {});
    expect(tokens()).toEqual(["Bearer first"]);
  });

  it("runs on the environment alone when there is no file", async () => {
    await runtime.remove();
    runtime = await createFlatRuntime();
    await runtime.run("sync-snapshot.ts", {
      MEMORY_WORKER_URL: `${baseUrl}${prefix}`,
      MEMORY_WORKER_TOKEN: "env-only",
      SNAPSHOT_DEST: path.join(runtime.dir, "env-only.md"),
    });
    expect(tokens()).toEqual(["Bearer env-only"]);
  });
});
