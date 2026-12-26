import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { absorbHelperPath } from "../../src/services/contextMirror.js";

// The config repo is being renamed argus-config -> config (argus-config#1401): the absorb helper is
// read from ~/repos/config when it exists there, else from ~/repos/argus-config. KB_ABSORB_LIB
// still overrides both (test/node/setup.ts sets it for the whole suite).
let home: string;
let prevHome: string | undefined;
let prevLib: string | undefined;

const helper = (repo: string) => path.join(home, "repos", repo, "hooks", "kb-absorb-lib.sh");
const install = async (repo: string) => {
  await mkdir(path.dirname(helper(repo)), { recursive: true });
  await writeFile(helper(repo), "");
};

beforeEach(async () => {
  home = await mkdtemp(path.join(tmpdir(), "absorb-helper-path-"));
  prevHome = process.env.HOME;
  prevLib = process.env.KB_ABSORB_LIB;
  process.env.HOME = home;
  delete process.env.KB_ABSORB_LIB;
});

afterEach(async () => {
  if (prevHome === undefined) delete process.env.HOME;
  else process.env.HOME = prevHome;
  if (prevLib === undefined) delete process.env.KB_ABSORB_LIB;
  else process.env.KB_ABSORB_LIB = prevLib;
  await rm(home, { recursive: true, force: true });
});

describe("absorbHelperPath", () => {
  it("uses ~/repos/config when the helper is there", async () => {
    await install("config");
    expect(absorbHelperPath()).toBe(helper("config"));
  });

  it("falls back to ~/repos/argus-config", async () => {
    await install("argus-config");
    expect(absorbHelperPath()).toBe(helper("argus-config"));
  });

  it("prefers ~/repos/config when both exist", async () => {
    await install("config");
    await install("argus-config");
    expect(absorbHelperPath()).toBe(helper("config"));
  });

  it("names the old path when neither exists, so the missing-helper note stays the same", () => {
    expect(absorbHelperPath()).toBe(helper("argus-config"));
  });

  it("lets KB_ABSORB_LIB override both", async () => {
    await install("config");
    process.env.KB_ABSORB_LIB = "/somewhere/else.sh";
    expect(absorbHelperPath()).toBe("/somewhere/else.sh");
  });

  it("ignores the old VAULT_ABSORB_LIB name", async () => {
    await install("config");
    process.env.VAULT_ABSORB_LIB = "/somewhere/else.sh";
    try {
      expect(absorbHelperPath()).toBe(helper("config"));
    } finally {
      delete process.env.VAULT_ABSORB_LIB;
    }
  });
});
