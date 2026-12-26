// argus#813. memory_index_sessions copied every user turn into the store, so a
// credential pasted into a prompt became a searchable memory. A turn that holds
// a secret-shaped string is dropped whole: redacting alone leaked prose passwords
// in ai-memory's trial (context#292, #293).
//
// Every fake credential is assembled here from fragments, so no string in this
// file is itself shaped like one and trips a secret scan.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { collectSessionsToIndex } from "../../src/services/sessionIndex.js";
import { containsSecretShape } from "../../src/utils/secretShape.js";

const filler = (length: number, seed = "aB3xK9") => seed.repeat(Math.ceil(length / seed.length)).slice(0, length);

const FAKE_SECRETS: Record<string, string> = {
  "GitHub token": ["gh", "p_", filler(36)].join(""),
  "GitHub fine-grained token": ["github", "_pat_", filler(40)].join(""),
  "Anthropic key": ["sk", "-ant-", filler(30)].join(""),
  "OpenAI key": ["sk", "-proj-", filler(40)].join(""),
  "Slack token": ["xo", "xb-", "1234567890-", filler(12)].join(""),
  "AWS access key id": ["AK", "IA", "ABCDEFGHIJKLMNOP"].join(""),
  "Google API key": ["AI", "za", filler(35)].join(""),
  "JWT": ["ey", "J", filler(20), ".", "ey", "J", filler(20), ".", filler(20)].join(""),
  "private key block": ["-----BEGIN ", "RSA PRIVATE", " KEY-----"].join(""),
  "assigned password": ["pass", "word", " = ", filler(20)].join(""),
  "assigned token in JSON": ['"api', '_key": "', filler(24), '"'].join(""),
};

describe("containsSecretShape", () => {
  for (const [label, secret] of Object.entries(FAKE_SECRETS)) {
    it(`flags a ${label}`, () => {
      expect(containsSecretShape(`here you go: ${secret} thanks`)).toBe(true);
    });
  }

  it.each([
    "never paste the SUPABASE_SERVICE_ROLE_KEY into a prompt",
    "the password field is required",
    "add a token to the header and retry",
    "fix the sk- prefix handling in the parser",
  ])("passes prose that only talks about secrets: %s", (prose) => {
    expect(containsSecretShape(prose)).toBe(false);
  });
});

describe("collectSessionsToIndex", () => {
  let home: string;
  let previousHome: string | undefined;

  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), "session-index-secrets-"));
    previousHome = process.env.HOME;
    process.env.HOME = home;
    await mkdir(join(home, ".claude", "projects", "-home-test-proj"), { recursive: true });
  });

  afterEach(async () => {
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    await rm(home, { recursive: true, force: true });
  });

  const userLine = (sessionId: string, content: unknown) =>
    JSON.stringify({ type: "user", sessionId, timestamp: "2026-10-20T00:00:00Z", message: { role: "user", content } });

  async function writeTranscript(name: string, lines: string[]) {
    await writeFile(join(home, ".claude", "projects", "-home-test-proj", `${name}.jsonl`), lines.join("\n"), "utf-8");
  }

  it("drops a turn holding a secret and keeps the other turns", async () => {
    const secret = FAKE_SECRETS["GitHub token"];
    await writeTranscript("s1", [
      userLine("s1", "first: please add a retry to the fetch"),
      userLine("s1", `my token is ${secret}`),
      userLine("s1", [{ type: "text", text: "third: and a test for it" }]),
    ]);

    const { sessions } = await collectSessionsToIndex();

    expect(sessions).toHaveLength(1);
    expect(sessions[0].content).toContain("first: please add a retry");
    expect(sessions[0].content).toContain("third: and a test for it");
    expect(sessions[0].content).not.toContain(secret);
    expect(sessions[0].content).not.toContain("my token is");
  });

  it("drops a secret that sits in a structured text part", async () => {
    const secret = FAKE_SECRETS["Anthropic key"];
    await writeTranscript("s2", [
      userLine("s2", "keep this one"),
      userLine("s2", [{ type: "text", text: `use ${secret} for it` }]),
    ]);

    const { sessions } = await collectSessionsToIndex();

    expect(sessions[0].content).toContain("keep this one");
    expect(sessions[0].content).not.toContain(secret);
  });

  it("indexes nothing for a session whose every turn holds a secret", async () => {
    await writeTranscript("s3", [userLine("s3", `${FAKE_SECRETS["AWS access key id"]}`)]);

    const { sessions, sessionsIndexed } = await collectSessionsToIndex();

    expect(sessions).toEqual([]);
    expect(sessionsIndexed).toBe(0);
  });
});
