import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import { DEFAULT_WRITE_TIMEOUT_MS, MemoryExistsError, MemoryTimeoutError, mcpMemoryWriter, scratchVaultEnv } from "../../src/distil/writer";
import type { PlannedWrite } from "../../src/distil/plan";

const fakeServer = fileURLToPath(new URL("./fake-memory-server.mjs", import.meta.url));

const planned: PlannedWrite = {
  slug: "hooks",
  key: "x-hooks",
  create: false,
  content: "# Hooks\n\nBody.\n",
  description: "About hooks.",
  topics: ["ai-reference"],
  reason: "x-distil: add SOURCES/x_a_1",
  links: ["SOURCES/x_a_1"],
};

async function setup(mode = "ok") {
  const dir = await mkdtemp(path.join(os.tmpdir(), "x-writer-"));
  const log = path.join(dir, "calls.jsonl");
  await writeFile(log, "");
  const writer = mcpMemoryWriter({ command: process.execPath, args: [fakeServer], env: { FAKE_LOG: log, FAKE_MODE: mode } });
  return { writer, log };
}

describe("mcpMemoryWriter", () => {
  it("calls memory_remember with type reference, topics and the update reason", async () => {
    const { writer, log } = await setup();
    await writer.write(planned);
    await writer.close();

    const [call] = (await readFile(log, "utf8")).trim().split("\n").map((l) => JSON.parse(l));
    expect(call.name).toBe("memory_remember");
    expect(call.arguments).toEqual({
      key: "x-hooks",
      content: "# Hooks\n\nBody.\n",
      tags: ["x-distil"],
      type: "reference",
      description: "About hooks.",
      topic: ["ai-reference"],
      reason: "x-distil: add SOURCES/x_a_1",
    });
  });

  it("omits reason on a create", async () => {
    const { writer, log } = await setup();
    await writer.write({ ...planned, create: true, reason: undefined });
    await writer.close();
    const [call] = (await readFile(log, "utf8")).trim().split("\n").map((l) => JSON.parse(l));
    expect(call.arguments).not.toHaveProperty("reason");
  });

  it("throws when the server reports an error", async () => {
    const { writer } = await setup("error");
    await expect(writer.write(planned)).rejects.toThrow(/already exists/);
    await writer.close();
  });

  it("throws when the mirror did not reach the vault's main", async () => {
    const { writer } = await setup("not-pushed");
    await expect(writer.write(planned)).rejects.toThrow(/written-not-pushed/);
    await writer.close();
  });
});

describe("mcpMemoryWriter errors", () => {
  it("gives a memory write long enough for the mirror's worktree, vault gate and push", () => {
    expect(DEFAULT_WRITE_TIMEOUT_MS).toBe(120_000);
  });

  it("raises MemoryExistsError when the key already exists", async () => {
    const { writer } = await setup("error");
    await expect(writer.write(planned)).rejects.toBeInstanceOf(MemoryExistsError);
    await writer.close();
  });

  it("raises MemoryTimeoutError when the server does not answer within the write timeout", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "x-writer-"));
    const log = path.join(dir, "calls.jsonl");
    await writeFile(log, "");
    const writer = mcpMemoryWriter({ command: process.execPath, args: [fakeServer], env: { FAKE_LOG: log, FAKE_MODE: "slow" }, timeoutMs: 200 });
    await expect(writer.write(planned)).rejects.toBeInstanceOf(MemoryTimeoutError);
    await writer.close();
  });
});

describe("scratchVaultEnv", () => {
  it("points CAIRN_VAULT_PATH at the scratch vault, so an inherited value cannot win", () => {
    expect(scratchVaultEnv("/scratch/vault")).toEqual({
      CAIRN_VAULT_PATH: "/scratch/vault",
    });
  });
});
