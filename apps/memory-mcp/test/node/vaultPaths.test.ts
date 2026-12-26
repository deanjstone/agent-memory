import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CAIRN_INDEX_FILE, CAIRN_MEMORY_SUBDIR, memoryDir, memoryReadDirs, vaultPath } from "../../src/utils/vaultPaths.js";

describe("vaultPath", () => {
  let prev: string | undefined;
  let prevOld: string | undefined;

  beforeEach(() => {
    prev = process.env.CAIRN_VAULT_PATH;
    prevOld = process.env.CONTEXT_VAULT_PATH;
  });

  afterEach(() => {
    if (prev === undefined) delete process.env.CAIRN_VAULT_PATH;
    else process.env.CAIRN_VAULT_PATH = prev;
    if (prevOld === undefined) delete process.env.CONTEXT_VAULT_PATH;
    else process.env.CONTEXT_VAULT_PATH = prevOld;
  });

  it("honours CAIRN_VAULT_PATH", () => {
    delete process.env.CONTEXT_VAULT_PATH;
    process.env.CAIRN_VAULT_PATH = "/tmp/some-vault";
    expect(vaultPath()).toBe("/tmp/some-vault");
  });

  it("ignores the old CONTEXT_VAULT_PATH name", () => {
    delete process.env.CAIRN_VAULT_PATH;
    process.env.CONTEXT_VAULT_PATH = "/tmp/old-vault";
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "vault-home-"));
    vi.stubEnv("HOME", home);
    try {
      expect(vaultPath()).toBe(path.join(home, "cairn"));
    } finally {
      vi.unstubAllEnvs();
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it("defaults to ~/cairn", () => {
    delete process.env.CAIRN_VAULT_PATH;
    delete process.env.CONTEXT_VAULT_PATH;
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "vault-home-"));
    vi.stubEnv("HOME", home);
    try {
      expect(vaultPath()).toBe(path.join(home, "cairn"));
    } finally {
      vi.unstubAllEnvs();
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it("reads the variable on every call, not once at import", () => {
    delete process.env.CONTEXT_VAULT_PATH;
    process.env.CAIRN_VAULT_PATH = "/tmp/first";
    expect(vaultPath()).toBe("/tmp/first");
    process.env.CAIRN_VAULT_PATH = "/tmp/second";
    expect(vaultPath()).toBe("/tmp/second");
  });
});

describe("memoryDir", () => {
  it("is the MEMORY/ subdirectory of the vault it is given", () => {
    expect(CAIRN_MEMORY_SUBDIR).toBe("MEMORY");
    expect(memoryDir("/v")).toBe(path.join("/v", "MEMORY"));
  });

  it("is the only directory readers look in", () => {
    expect(memoryReadDirs("/v")).toEqual([path.join("/v", "MEMORY")]);
  });
});

describe("CAIRN_INDEX_FILE", () => {
  it("is MEMORY.md", () => {
    expect(CAIRN_INDEX_FILE).toBe("MEMORY.md");
  });
});
