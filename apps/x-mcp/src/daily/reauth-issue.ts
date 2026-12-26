import { spawn } from "node:child_process";

/** Runs `gh` with these arguments and resolves to stdout; `body` is the text for the trailing `--body-file`. */
export type Gh = (args: string[], body?: string) => Promise<string>;

export const REAUTH_ISSUE_TITLE = "Re-auth the agent X account";

const OWNER_LABEL = "needs:owner";

const WAVE_REASON = "Filed as `wave:later`: the owner's re-auth is a standing step, not part of a wave's build.";

/**
 * The chore label, newest name first. The `type:` family is the newer convention;
 * `chore` is its old name. gh creates a label the repo lacks, off-palette,
 * when an issue is filed under it, so the filer sends only a name the repo already has.
 */
const TYPE_LABEL_NAMES = ["type:chore", "chore"];

export type EnsureResult =
  | { action: "created"; url: string }
  | { action: "exists"; number: number }
  | { action: "relabelled"; number: number };

interface OpenIssue {
  number: number;
  title: string;
  labels: Array<{ name: string }>;
}

async function repoTypeLabel(gh: Gh, repo: string): Promise<string | undefined> {
  const listed = await gh(["label", "list", "--repo", repo, "--limit", "200", "--json", "name"]);
  const names = new Set((JSON.parse(listed) as Array<{ name: string }>).map((label) => label.name));
  return TYPE_LABEL_NAMES.find((name) => names.has(name));
}

/** The env value that names the agent account's login email; it lives in BWS (`X_MCP_REAUTH_ADDRESS`), never in this tree. */
export const REAUTH_ADDRESS_VARIABLE = "X_MCP_REAUTH_ADDRESS";

export function reauthIssueBody(detail: string, now: Date, address?: string): string {
  const account = address
    ? `(\`${address}\`)`
    : `(its address is the BWS secret \`${REAUTH_ADDRESS_VARIABLE}\`, which this run did not have set)`;
  return `## What

The daily X pull (\`x-daily-pull.service\`) found the agent X account's session expired at ${now.toISOString()}. It does not retry, and the daily ingest and distil stay stopped until the session is replaced.

\`\`\`
${detail}
\`\`\`

## Re-authenticate (on the deploy host)

There is no automated login. Sign in to the agent account ${account} in a browser on the deploy
host, then import that session and check it took:

\`\`\`bash
cd ~/.argus/x-mcp
node dist/cli.js import-cookies --from-t3-profile
node dist/cli.js check
\`\`\`

\`import-cookies --help\` lists the other ways to import a session.

The next timer run picks the session up. Close this issue once \`check\` passes.`;
}

/**
 * Makes sure exactly one open issue asks the owner to re-authenticate the X account.
 * Lists open issues first; creates one only if none carries the exact title. A gh failure
 * throws, so a tracker that cannot be read never files a duplicate.
 */
export async function ensureReauthIssue(options: {
  gh: Gh;
  repo: string;
  detail: string;
  /** The agent account's login email, from `X_MCP_REAUTH_ADDRESS`; the body says where to find it when absent. */
  address?: string;
  now?: () => Date;
}): Promise<EnsureResult> {
  const { gh, repo, detail } = options;
  const listed = await gh([
    "issue",
    "list",
    "--repo",
    repo,
    "--state",
    "open",
    "--search",
    `in:title "${REAUTH_ISSUE_TITLE}"`,
    "--limit",
    "100",
    "--json",
    "number,title,labels",
  ]);
  const existing = (JSON.parse(listed) as OpenIssue[]).find((issue) => issue.title === REAUTH_ISSUE_TITLE);

  if (existing) {
    if (existing.labels.some((label) => label.name === OWNER_LABEL)) {
      return { action: "exists", number: existing.number };
    }
    await gh(["issue", "edit", String(existing.number), "--repo", repo, "--add-label", OWNER_LABEL]);
    return { action: "relabelled", number: existing.number };
  }

  const typeLabel = await repoTypeLabel(gh, repo);
  const created = await gh(
    [
      "issue",
      "create",
      "--repo",
      repo,
      "--title",
      REAUTH_ISSUE_TITLE,
      "--label",
      OWNER_LABEL,
      "--label",
      "mode:hitl",
      "--label",
      "wave:later",
      ...(typeLabel ? ["--label", typeLabel] : []),
      "--body-file",
    ],
    reauthIssueBody(detail, (options.now ?? (() => new Date()))(), options.address),
  );
  const url = created.trim();
  await gh(["issue", "comment", url, "--repo", repo, "--body-file"], WAVE_REASON);
  return { action: "created", url };
}

/** The real `gh`: a body is piped to stdin, which the trailing `--body-file` argument reads as `-`. */
export function createGh(binary: string): Gh {
  return (args, body) =>
    new Promise<string>((resolve, reject) => {
      const finalArgs = body === undefined ? args : [...args, "-"];
      const child = spawn(binary, finalArgs, { stdio: [body === undefined ? "ignore" : "pipe", "pipe", "pipe"] });
      let out = "";
      let err = "";
      child.stdout?.on("data", (chunk) => (out += chunk));
      child.stderr?.on("data", (chunk) => (err += chunk));
      child.on("error", reject);
      child.on("close", (code) =>
        code === 0 ? resolve(out) : reject(new Error(`gh ${args.slice(0, 2).join(" ")} exited ${code}: ${err.trim()}`)),
      );
      if (body !== undefined) child.stdin?.end(body);
    });
}
