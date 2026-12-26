import os from "node:os";
import path from "node:path";

import type { ThreadResult } from "./scrapers/thread-scraper";
import type { TwitterPost } from "./types";
import { scanKnownPosts } from "./ingest/dedupe";
import { type IngestDeps, type IngestPlan, type PlannedFile, planIngest } from "./ingest/plan";
import type { DefuddleRunner } from "./ingest/expand";
import type { LinkResolver } from "./ingest/links";
import { type PublishResult, publishToVault } from "./ingest/publish";

/**
 * `save_post`: the one tool that writes, and it writes the local vault, never X.
 *
 * It is the ingest's own code path (`planIngest` then `publishToVault`) fed one
 * post an agent chose, instead of the bookmarks list. The note shape, `post_id`
 * dedupe, thread window, `defuddle` link expansion and image handling are the
 * ingest's, not a copy. The tool runs on the deploy host, so a call from
 * another machine arrives over SSH and writes that host's vault directly;
 * there is no cross-machine hand-off to design.
 */

const ALREADY_SAVED = "already in the vault";

export interface PostUrl {
  postId: string;
  /** Absent for the handle-less `/i/web/status/<id>` form; the permalink supplies it. */
  handle?: string;
  /** Canonical permalink on x.com, without query string or trailing path. */
  url: string;
}

const X_HOSTS = new Set(["x.com", "twitter.com"]);
const HANDLE = /^[A-Za-z0-9_]{1,15}$/;

export function parsePostUrl(input: string): PostUrl {
  const refuse = (): never => {
    throw new Error(`Not an X post URL: expected https://x.com/<handle>/status/<id>, got ${JSON.stringify(input)}`);
  };
  let parsed: URL;
  try {
    parsed = new URL(input);
  } catch {
    return refuse();
  }
  const host = parsed.hostname.toLowerCase().replace(/^(www|mobile)\./, "");
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return refuse();
  if (!X_HOSTS.has(host)) return refuse();

  const match = parsed.pathname.match(/^\/(?:i\/(?:web\/)?|([^/]+)\/)status\/(\d+)(?:\/|$)/);
  if (!match) return refuse();
  const [, handle, postId] = match;
  if (handle !== undefined && !HANDLE.test(handle)) return refuse();
  return {
    postId,
    handle,
    url: `https://x.com/${handle ?? "i"}/status/${postId}`,
  };
}

/**
 * Where `save_post` writes: `X_MCP_VAULT`, else `CAIRN_VAULT_PATH`, else `~/cairn`.
 */
export function resolveVaultPath(env: NodeJS.ProcessEnv = process.env): string {
  return env.X_MCP_VAULT || env.CAIRN_VAULT_PATH || path.join(os.homedir(), "cairn");
}

const NOTE_PATH = /^00\.INBOX\/x_[a-z0-9_]+_\d+\.md$/;
const ATTACHMENT_PATH = /^SOURCES\/attachments\/x_[a-z0-9_]+_\d+_\d+\.(jpg|jpeg|png|gif|webp)$/;

/**
 * The write allow-list. Whatever the planner produces, `save_post` publishes
 * only an inbox note or an X attachment: no other folder, no `..`, no absolute
 * path. Checked on the planned paths before the publisher takes its lock.
 */
export function assertSaveWrites(files: PlannedFile[]): void {
  for (const file of files) {
    if (!NOTE_PATH.test(file.path) && !ATTACHMENT_PATH.test(file.path)) {
      throw new Error(`${file.path} is outside what save_post may write (00.INBOX/x_*.md and SOURCES/attachments/x_*)`);
    }
  }
}

export interface SavePostInput {
  vault: string;
  postUrl: string;
  /** Read the author's own later posts (24 h window) along with the post. */
  thread: boolean;
}

export interface SavePostDeps {
  /** Opens the permalink and returns the post as that page shows it, plus the author's continuation. */
  readPermalink: (request: { url: string; postId: string; thread: boolean }) => Promise<Required<Pick<ThreadResult, "focal">> & ThreadResult>;
  defuddle: DefuddleRunner;
  resolveLink: LinkResolver;
  download: (url: string) => Promise<Uint8Array>;
  now: () => Date;
  publish?: typeof publishToVault;
  /** Test seam: replaces the planner. */
  planFiles?: (post: TwitterPost) => Promise<IngestPlan>;
}

export interface SavePostResult {
  saved: boolean;
  postId: string;
  handle?: string;
  /** Vault-relative path of the note, when one was written. */
  path?: string;
  files: string[];
  reason?: string;
  warnings: string[];
}

export async function savePost(input: SavePostInput, deps: SavePostDeps): Promise<SavePostResult> {
  const target = parsePostUrl(input.postUrl);
  const publish = deps.publish ?? publishToVault;

  // Dedupe before any X traffic: a post the vault holds costs nothing.
  const known = await scanKnownPosts(input.vault);
  if (known.has({ postId: target.postId, url: target.url })) {
    return { saved: false, postId: target.postId, handle: target.handle, reason: ALREADY_SAVED, files: [], warnings: [] };
  }

  const permalink = await deps.readPermalink({ url: target.url, postId: target.postId, thread: input.thread });
  const plan = deps.planFiles
    ? await deps.planFiles(permalink.focal)
    : await planIngest([permalink.focal], input.vault, ingestDeps(deps, permalink));

  const skipped = plan.skipped[0];
  if (plan.written.length === 0) {
    return {
      saved: false,
      postId: permalink.focal.postId || target.postId,
      handle: permalink.focal.author.username || target.handle,
      reason: skipped?.reason ?? "nothing to write",
      files: [],
      warnings: plan.warnings,
    };
  }

  assertSaveWrites(plan.files);
  const result: PublishResult = await publish(input.vault, plan.files, {
    message: "x-ingest: 1 X post into 00.INBOX",
  });
  const written = plan.written[0];
  return {
    saved: result.committed,
    postId: written.postId,
    handle: written.handle,
    path: written.path,
    files: plan.files.map((file) => file.path),
    reason: result.committed ? undefined : "nothing changed",
    warnings: [...plan.warnings, ...(result.revealWarning ? [result.revealWarning] : [])],
  };
}

function ingestDeps(deps: SavePostDeps, permalink: ThreadResult): IngestDeps {
  return {
    scrapeThread: async () => permalink,
    defuddle: deps.defuddle,
    resolveLink: deps.resolveLink,
    download: deps.download,
    now: deps.now,
  };
}
