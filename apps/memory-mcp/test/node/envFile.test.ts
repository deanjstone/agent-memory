import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadEnvFile } from "../../src/utils/envFile.js";

describe("loadEnvFile", () => {
  let dir: string;
  let file: string;

  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), "env-file-"));
    file = path.join(dir, ".env");
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("sets unset keys, trimming keys and values and stripping one pair of quotes", async () => {
    await writeFile(file, ` A = one \nB="two"\nC='three'\nD=x=y\n`);
    const env: NodeJS.ProcessEnv = {};
    loadEnvFile(file, env);
    expect(env).toEqual({ A: "one", B: "two", C: "three", D: "x=y" });
  });

  it("skips comments and lines without an assignment", async () => {
    await writeFile(file, `# A=commented\nnot an assignment\n=no-key\nB=kept\n`);
    const env: NodeJS.ProcessEnv = {};
    loadEnvFile(file, env);
    expect(env).toEqual({ B: "kept" });
  });

  it("keeps a value already set, but overwrites an empty one", async () => {
    await writeFile(file, `SET=file\nEMPTY=file\n`);
    const env: NodeJS.ProcessEnv = { SET: "env", EMPTY: "" };
    loadEnvFile(file, env);
    expect(env).toEqual({ SET: "env", EMPTY: "file" });
  });

  it("keeps the first occurrence of a key", async () => {
    await writeFile(file, `K=first\nK=second\n`);
    const env: NodeJS.ProcessEnv = {};
    loadEnvFile(file, env);
    expect(env).toEqual({ K: "first" });
  });

  it("accepts a file URL, as entrypoints resolve it from import.meta.url", async () => {
    await writeFile(file, `K=v\n`);
    const env: NodeJS.ProcessEnv = {};
    loadEnvFile(pathToFileURL(file), env);
    expect(env).toEqual({ K: "v" });
  });

  it("does nothing when the file does not exist", () => {
    const env: NodeJS.ProcessEnv = { K: "v" };
    loadEnvFile(path.join(dir, "missing.env"), env);
    expect(env).toEqual({ K: "v" });
  });

  it("throws on a read error other than a missing file", () => {
    expect(() => loadEnvFile(dir, {})).toThrow(/EISDIR/);
  });

  it("writes to process.env by default", async () => {
    const key = `ENV_FILE_TEST_${process.pid}`;
    await writeFile(file, `${key}=v\n`);
    try {
      loadEnvFile(file);
      expect(process.env[key]).toBe("v");
    } finally {
      delete process.env[key];
    }
  });
});
