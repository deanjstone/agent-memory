#!/usr/bin/env node
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { Command } from "commander";
import { Page } from "playwright";

import { authFile, getAuthenticatedPage, SessionError } from "./behaviors/login";
import { BookmarksAuthError, restoreFullText, scrapeBookmarks } from "./scrapers/bookmarks-scraper";
import { toBookmarkJsonList } from "./bookmark-json";
import { fromTokens, toStorageState } from "./auth-import";
import { writeStorageState } from "./auth-store";
import { runDefuddle } from "./ingest/expand";
import { resolveShortLink } from "./ingest/links";
import { fetchImage } from "./ingest/media";
import { formatReport, runIngest } from "./ingest/run";
import { scrapeThread } from "./scrapers/thread-scraper";
import { claudeJudge } from "./distil/judge";
import { distilExitCode, formatReport as formatDistilReport, runDistil } from "./distil/run";
import { mcpMemoryWriter, scratchVaultEnv, type MemoryWriter } from "./distil/writer";
import { createGh, ensureReauthIssue, REAUTH_ADDRESS_VARIABLE } from "./daily/reauth-issue";
import { runDailyPull, spawnCliStep } from "./daily/run";

// Read-only CLI. Upstream shipped tweet/thread/reply/like/retweet/bookmark
// commands here too; they are deliberately absent — see ../AGENTS.md.

const program = new Command();

let authenticatedPage: Page | null = null;
let browserContextClose: (() => Promise<void>) | null = null;

async function ensureAuthenticated(): Promise<Page> {
  if (!authenticatedPage) {
    const { page, close } = await getAuthenticatedPage();
    authenticatedPage = page;
    browserContextClose = close;
  }
  return authenticatedPage;
}

async function cleanup() {
  if (browserContextClose) {
    await browserContextClose();
    browserContextClose = null;
  }
}

process.on("SIGINT", async () => {
  await cleanup();
  process.exit(0);
});
process.on("SIGTERM", async () => {
  await cleanup();
  process.exit(0);
});

program
  .name("x-mcp")
  .description("Read-only CLI for the Argus X/Twitter MCP server")
  .version("1.0.0");

program
  .command("import-cookies")
  .description("Install a browser session so the scrapers can read as your account")
  .addHelpText(
    "after",
    `
There is no automated login. X's onboarding API declines to advance a scripted
sign-in, and retrying one only risks the account — so the session is exported
from a browser you signed in with by hand.

Three ways to get one:

  1. Cookie file. Sign in to x.com in a browser, export its cookies with an
     extension (Cookie-Editor, EditThisCookie), then:

       x-mcp import-cookies --from ~/Downloads/x.com-cookies.json

     A Playwright storage state works here too. Cookies for other domains are
     dropped rather than imported.

  2. The two tokens by hand. In devtools → Application → Cookies → x.com, copy
     'auth_token' and 'ct0':

       x-mcp import-cookies --auth-token <auth_token> --ct0 <ct0>

  3. T3's preview browser. After signing in there, read the session straight out
     of its profile (decrypted in memory, values never printed):

       x-mcp import-cookies --from-t3-profile
       x-mcp import-cookies --from-t3-profile /path/to/Default/Cookies

     The default is ~/.t3/userdata/server-browser/profiles/default/Default/Cookies.

Verify it took with:  x-mcp check
`
  )
  .option("-f, --from <file>", "cookie export or Playwright storage state to import")
  .option("--auth-token <token>", "the x.com auth_token cookie")
  .option("--ct0 <token>", "the x.com ct0 cookie")
  .option(
    "--from-t3-profile [path]",
    "read the session from a Chromium Cookies database (default: T3's preview browser profile)"
  )
  .action(
    async (options: {
      from?: string;
      authToken?: string;
      ct0?: string;
      fromT3Profile?: string | true;
    }) => {
      try {
        const sources = [
          Boolean(options.from),
          Boolean(options.authToken || options.ct0),
          options.fromT3Profile !== undefined,
        ].filter(Boolean).length;

        if (sources !== 1) {
          throw new Error(
            "Pass exactly one of --from <file>, --from-t3-profile [path], or both --auth-token and --ct0."
          );
        }

        let state;
        if (options.fromT3Profile !== undefined) {
          // Loaded lazily: node:sqlite prints an ExperimentalWarning on import.
          const { DEFAULT_T3_COOKIES_PATH, readChromiumCookies } = await import("./chromium-cookies.js");
          const dbPath =
            typeof options.fromT3Profile === "string" ? options.fromT3Profile : DEFAULT_T3_COOKIES_PATH;
          state = toStorageState(readChromiumCookies(dbPath));
        } else if (options.from) {
          state = toStorageState(JSON.parse(readFileSync(options.from, "utf-8")));
        } else {
          state = fromTokens(options.authToken ?? "", options.ct0 ?? "");
        }

        writeStorageState(authFile, state);

        console.error(
          `✅ Imported ${state.cookies.length} cookie(s) to ${authFile}. ` +
            `Verify with: x-mcp check`
        );
        process.exit(0);
      } catch (error) {
        console.error("❌ Import failed:", error instanceof Error ? error.message : error);
        process.exit(1);
      }
    }
  );

program
  .command("check")
  .description("Confirm the imported session still signs in")
  .action(async () => {
    try {
      const page = await ensureAuthenticated();
      console.error(`✅ Session is live — landed on ${page.url()}`);
      await cleanup();
      process.exit(0);
    } catch (error) {
      console.error("❌", error instanceof Error ? error.message : error);
      await cleanup();
      process.exit(1);
    }
  });

program
  .command("bookmarks")
  .description("Dump the signed-in account's bookmarks as JSON")
  .option("-m, --max <n>", "maximum bookmarks to fetch", "50")
  .option("-t, --timeout <ms>", "stop scrolling for more after this many ms", "120000")
  .option(
    "-o, --out <file>",
    "write JSON here instead of stdout (the older export shape; `ingest` is the path into the vault)"
  )
  .action(async (options: { max: string; timeout: string; out?: string }) => {
    try {
      const page = await ensureAuthenticated();
      const listed = await scrapeBookmarks(page, {
        maxPosts: Number(options.max),
        scrollTimeout: Number(options.timeout),
      });
      const bookmarks = await toBookmarkJsonList(await restoreFullText(page, listed), resolveShortLink);

      const json = JSON.stringify(bookmarks, null, 2);

      if (options.out) {
        writeFileSync(options.out, json);
        console.error(`✅ Wrote ${bookmarks.length} bookmark(s) to ${options.out}`);
      } else {
        process.stdout.write(`${json}\n`);
      }

      await cleanup();
      process.exit(0);
    } catch (error) {
      console.error("❌ Bookmark export failed:", error instanceof Error ? error.message : error);
      await cleanup();
      process.exit(1);
    }
  });

program
  .command("ingest")
  .description("Write the account's new bookmarks into a cairn vault as X source files")
  .requiredOption("-v, --vault <dir>", "the cairn vault checkout (a git clone with an origin remote)")
  .option("-m, --max <n>", "maximum bookmarks to read", "50")
  .option("-t, --timeout <ms>", "stop scrolling for more after this many ms", "120000")
  .option("--no-thread", "do not read each post's permalink for the author's own thread")
  .option("--dry-run", "print the files it would write; fetch no images and publish nothing")
  .option("--show", "also print each note's full content (with --dry-run, to review the shape)")
  .addHelpText(
    "after",
    `
Each new bookmark becomes 00.INBOX/x_<handle>_<post_id>.md (type: source), which the
nightly vault-maintain files into SOURCES/. Images go to SOURCES/attachments/. Posts
already in SOURCES/ or 00.INBOX/ (by post_id, or by source URL for old clips) are
skipped before anything is fetched.

Files are published, not written into the live vault: committed in a scratch worktree
under the vault git lock, checked with the vault's scripts/check.sh, pushed to origin/main
(a failing check pushes nothing and exits 1), then the live vault is fast-forwarded.
Exit codes: 0 done, 1 error, 2 session expired (re-import cookies).
`
  )
  .action(
    async (options: { vault: string; max: string; timeout: string; thread: boolean; dryRun?: boolean; show?: boolean }) => {
      try {
        const page = await ensureAuthenticated();
        const posts = await scrapeBookmarks(page, {
          maxPosts: Number(options.max),
          scrollTimeout: Number(options.timeout),
        });
        const dryRun = Boolean(options.dryRun);
        const report = await runIngest({
          vault: path.resolve(options.vault),
          posts,
          dryRun,
          deps: {
            scrapeThread: options.thread ? (post) => scrapeThread(page, post) : async () => ({ thread: [] }),
            defuddle: runDefuddle,
            resolveLink: (url) => resolveShortLink(url),
            download: (url) => fetchImage(url),
            now: () => new Date(),
          },
        });
        console.error(formatReport(report, dryRun, { show: Boolean(options.show) }));
        await cleanup();
        process.exit(0);
      } catch (error) {
        console.error("❌ Ingest failed:", error instanceof Error ? error.message : error);
        await cleanup();
        process.exit(error instanceof BookmarksAuthError || error instanceof SessionError ? 2 : 1);
      }
    }
  );

/** A user unit sources no login profile, so `claude` is found by absolute path, never by bare name. */
function findClaude(explicit?: string): string {
  const candidates = [
    explicit,
    process.env.X_DISTIL_CLAUDE,
    path.join(os.homedir(), ".local/share/fnm/aliases/default/bin/claude"),
    path.join(os.homedir(), ".local/bin/claude"),
  ].filter((candidate): candidate is string => Boolean(candidate));
  const found = candidates.find((candidate) => existsSync(candidate));
  if (!found) throw new Error(`claude not found (tried ${candidates.join(", ")}); pass --claude <absolute path>`);
  return found;
}

program
  .command("distil")
  .description("Distil ingested X posts into per-subject reference memories, written through memory_remember")
  .requiredOption("-v, --vault <dir>", "the cairn vault checkout")
  .option("-m, --max <n>", "maximum posts to distil in one run", "25")
  .option("--model <model>", "model for the claude CLI")
  .option("--claude <path>", "absolute path of the claude CLI (default: $X_DISTIL_CLAUDE, then the fnm default alias, then ~/.local/bin/claude)")
  .option(
    "--memory-command <command...>",
    "command that starts memory-mcp's stdio server (default: bash ~/.argus/hooks/mcp-memory-launch.sh)",
  )
  .option("--write-timeout <seconds>", "how long one memory write may take before it counts as no answer", "120")
  .option("--dry-run", "print the memories it would write or update; call the model, write nothing")
  .option("--show", "also print each memory's full body")
  .addHelpText(
    "after",
    `
Finds X posts in SOURCES/ that no memory links yet, asks the claude CLI which subject each
belongs to, and writes one reference memory per subject (MEMORY/reference_x_<slug>.md).
A new post on a known subject updates that memory in place and adds its link to the SOURCES/ note
link; a page that would pass 4 KB continues on a "-2" page. A post is done when a memory
links it, so a re-run only sees new posts.

Writes go through memory-mcp's memory_remember (type reference), never straight to a file.
Pass --vault a scratch vault (the memory server is pointed at it too) and a scratch store, to
try it without touching the live memories.
A write that gets no answer within --write-timeout is retried once; after 3 timeouts in a row
the run stops and leaves the rest for the next run. A memory that already exists in the store
is left for the next run too (the vault mirror has not caught up).
Exit codes: 0 done, or every remaining failure is left for the next run; 1 nothing was written and
the cause is not transient (the last log line says which).
`,
  )
  .action(
    async (options: { vault: string; max: string; model?: string; claude?: string; memoryCommand?: string[]; writeTimeout: string; dryRun?: boolean; show?: boolean }) => {
      let writer: MemoryWriter | undefined;
      try {
        const vault = path.resolve(options.vault);
        const dryRun = Boolean(options.dryRun);
        const [command, ...args] = options.memoryCommand ?? [
          "bash",
          path.join(os.homedir(), ".argus/hooks/mcp-memory-launch.sh"),
        ];
        writer = mcpMemoryWriter({ command, args, env: scratchVaultEnv(vault), timeoutMs: Number(options.writeTimeout) * 1000 });
        const report = await runDistil({
          vault,
          judge: claudeJudge({ binary: findClaude(options.claude), model: options.model }),
          writer,
          dryRun,
          max: Number(options.max),
        });
        console.error(formatDistilReport(report, dryRun, { show: Boolean(options.show) }));
        await writer.close();
        process.exit(distilExitCode(report));
      } catch (error) {
        console.error("❌ Distil failed:", error instanceof Error ? error.message : error);
        await writer?.close();
        process.exit(1);
      }
    },
  );

program
  .command("daily-pull")
  .description("The daily X pull: one capped ingest, then distil (run by x-daily-pull.service)")
  .requiredOption("-v, --vault <dir>", "the cairn vault checkout")
  .option("--ingest-max <n>", "maximum bookmarks read in the one daily pass", "20")
  .option("--distil-max <n>", "maximum posts distilled in one run", "25")
  .option("--repo <owner/name>", "repository that holds the re-auth issue", "owner/repo")
  .option("--gh <path>", "absolute path of the gh CLI", "/usr/bin/gh")
  .addHelpText(
    "after",
    `
Runs \`ingest\` then \`distil\` as child commands so each keeps its own exit code. When ingest
reports an expired session (exit 2) this does not retry: it makes sure exactly one open
"Re-auth the agent X account" issue labelled needs:owner exists in --repo, skips distil and
exits 2. Any other ingest failure still lets distil run, and the exit is 1.
Exit codes: 0 done, 1 a step failed, 2 session expired.
`,
  )
  .action(async (options: { vault: string; ingestMax: string; distilMax: string; repo: string; gh: string }) => {
    try {
      const gh = createGh(options.gh);
      const code = await runDailyPull(
        {
          runStep: spawnCliStep(process.argv[1]),
          ensureReauthIssue: (detail) => ensureReauthIssue({ gh, repo: options.repo, detail, address: process.env[REAUTH_ADDRESS_VARIABLE] || undefined }),
          log: (line) => console.error(line),
        },
        { vault: path.resolve(options.vault), ingestMax: Number(options.ingestMax), distilMax: Number(options.distilMax) },
      );
      process.exit(code);
    } catch (error) {
      console.error("❌ Daily pull failed:", error instanceof Error ? error.message : error);
      process.exit(1);
    }
  });

program.parse();
