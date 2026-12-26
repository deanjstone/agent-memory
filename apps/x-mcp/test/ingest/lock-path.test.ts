import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { vaultLockPath } from "../../src/ingest/publish";

const savedKb = process.env.KB_GIT_LOCK;

beforeEach(() => {
  delete process.env.KB_GIT_LOCK;
});

afterEach(() => {
  restore("KB_GIT_LOCK", savedKb);
});

function restore(name: string, value: string | undefined): void {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}

describe("vaultLockPath", () => {
  it("defaults to kb-git.lock under ~/.argus", () => {
    expect(vaultLockPath()).toBe(path.join(os.homedir(), ".argus", "kb-git.lock"));
  });

  it("takes KB_GIT_LOCK over the default", () => {
    process.env.KB_GIT_LOCK = "/tmp/kb.lock";
    expect(vaultLockPath()).toBe("/tmp/kb.lock");
  });
});
