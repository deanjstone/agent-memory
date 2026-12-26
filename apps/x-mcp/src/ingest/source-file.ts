import { encodeLinkPath, LINK_STYLE, type LinkStyle } from "../link-style";
import type { TwitterPost } from "../types";

/** One article pulled in for a thin post. */
export interface LinkedArticle {
  url: string;
  markdown: string;
}

export interface SourceFileInput {
  post: TwitterPost;
  /** The author's own later posts, oldest first, excluding `post`. */
  thread: TwitterPost[];
  linked: LinkedArticle[];
  /** Every off-X link in the post and its thread, already expanded from t.co. */
  links: string[];
  /** Remote media URL -> vault-relative path of the downloaded copy. */
  attachments: Map<string, string>;
  ingestedAt: Date;
  /** How a downloaded image is embedded; the vault's style once its conversion lands. */
  linkStyle?: LinkStyle;
}

export interface SourceFile {
  fileName: string;
  content: string;
}

/** Handles are `[A-Za-z0-9_]`; anything else is flattened so a name can never leave its folder. */
export function safeHandle(handle: string): string {
  return handle.replace(/[^A-Za-z0-9_]/g, "_").toLowerCase();
}

export function sourceFileName(handle: string, postId: string): string {
  return `x_${safeHandle(handle)}_${postId}.md`;
}

function quote(text: string): string {
  return `"${text.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

function oneLine(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

const TITLE_LIMIT = 80;
/** A lone "Wow." says nothing, so a shorter first sentence falls through to the word cut. */
const MIN_SENTENCE_TITLE = 15;
const URL_IN_TEXT = /https?:\/\/\S+/gi;

/**
 * A title cut where the text breaks: whole sentences while they fit, else the
 * last whole word, with an ellipsis only on that second kind of cut. URLs are
 * dropped because a title is a label, not a link.
 */
function titleText(text: string, limit: number): string {
  const line = oneLine(text.replace(URL_IN_TEXT, " "));
  if (line.length <= limit) return line;

  let sentences = "";
  for (const sentence of line.split(/(?<=[.!?])\s+/)) {
    const next = sentences === "" ? sentence : `${sentences} ${sentence}`;
    if (next.length > limit) break;
    sentences = next;
  }
  if (sentences.length >= MIN_SENTENCE_TITLE) return sentences;

  const cut = line.slice(0, limit + 1);
  const boundary = cut.lastIndexOf(" ");
  const words = boundary > 0 ? cut.slice(0, boundary) : line.slice(0, limit);
  return `${words.replace(/[\s,;:\-\u2013\u2014(]+$/, "")}…`;
}

/** The ingest date on the machine's own calendar, as the Web Clipper's `created` is. */
function localDate(date: Date): string {
  return date.toLocaleDateString("en-CA");
}

const SYDNEY = "Australia/Sydney";

const sydneyFormat = new Intl.DateTimeFormat("en-CA", {
  timeZone: SYDNEY,
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  hourCycle: "h23",
  timeZoneName: "longOffset",
});

/** The date's wall-clock parts in Sydney, and its UTC offset as `+11:00`. */
function sydneyParts(date: Date): { day: string; time: string; offset: string } {
  const parts = Object.fromEntries(sydneyFormat.formatToParts(date).map((part) => [part.type, part.value]));
  const zone = String(parts.timeZoneName).replace("GMT", "");
  return {
    day: `${parts.year}-${parts.month}-${parts.day}`,
    time: `${parts.hour}:${parts.minute}:${parts.second}`,
    offset: zone === "" ? "+00:00" : zone,
  };
}

/** `2026-11-01T13:26:18+11:00`: the post's moment on the owner's calendar, offset included. */
function sydneyIso(date: Date): string {
  const { day, time, offset } = sydneyParts(date);
  return `${day}T${time}${offset}`;
}

function sydneyDay(date: Date): string {
  return sydneyParts(date).day;
}

/** An image embed for a vault path, from a note in `SOURCES/`: `![[SOURCES/attachments/a.jpg]]` or `![a.jpg](attachments/a.jpg)`. */
function embed(stored: string, style: LinkStyle): string {
  if (style === "wikilink") return `![[${stored}]]`;
  const name = stored.slice(stored.lastIndexOf("/") + 1);
  const relative = stored.startsWith("SOURCES/") ? stored.slice("SOURCES/".length) : `../${stored}`;
  return `![${name.replace(/([[\]])/g, "\\$1")}](${encodeLinkPath(relative)})`;
}

function renderMedia(post: TwitterPost, attachments: Map<string, string>, style: LinkStyle): string[] {
  const lines: string[] = [];
  for (const item of post.media) {
    if (item.type === "image") {
      const stored = attachments.get(item.url);
      lines.push(stored ? embed(stored, style) : `[image](${item.url})`);
      continue;
    }
    const poster = item.thumbnailUrl ? attachments.get(item.thumbnailUrl) : undefined;
    if (poster) lines.push(embed(poster, style));
    lines.push(`[${item.type === "gif" ? "GIF" : "Video"}](${post.url})`);
  }
  return lines;
}

const COMMAND_TOOLS_ANY_ARGS = /^(?:npx|pnpx|bunx|uvx|pipx|curl|wget|sudo)\s+\S/;
const COMMAND_VERBS: Record<string, string> = {
  npm: "install|i|add|run|exec|init|create|ci|test|start|link|update|uninstall|login|publish",
  pnpm: "install|i|add|run|dlx|exec|init|create|dev|build|test|start|link|update|remove|setup",
  yarn: "install|add|dlx|run|init|create|global|upgrade|remove",
  bun: "install|i|add|run|x|create|init|dev|build|test|link|update|remove",
  git: "clone|pull|push|checkout|switch|commit|init|add|fetch|merge|rebase|status|log|diff|submodule|worktree|stash|config",
  brew: "install|upgrade|update|tap|uninstall|reinstall|services",
  pip: "install|uninstall|download",
  pip3: "install|uninstall|download",
  uv: "pip|add|run|sync|init|tool",
  cargo: "install|add|run|build|new|test",
  docker: "run|pull|build|compose|exec|ps|push",
  gh: "repo|pr|issue|extension|auth|api|release|workflow",
  claude: "mcp|plugin|config|update|doctor|install|--\\S+|-p",
  go: "install|get|run|build|mod",
  deno: "install|run|add|task",
};

/** True for a line that is a shell command: a known tool run with a command word, not prose that starts with a tool's name. */
function isCommandLine(line: string): boolean {
  const text = line.trim().replace(/^\$\s+/, "");
  if (COMMAND_TOOLS_ANY_ARGS.test(text)) return true;
  const [tool, ...rest] = text.split(/\s+/);
  const verbs = COMMAND_VERBS[tool];
  return verbs !== undefined && rest.length > 0 && new RegExp(`^(?:${verbs})$`).test(rest[0]);
}

/** Wraps runs of command lines in ```sh fences so they copy cleanly and are not read as prose. */
function fenceCommands(text: string): string {
  const out: string[] = [];
  let open = false;
  for (const line of text.split("\n")) {
    const command = isCommandLine(line);
    if (command && !open) out.push("```sh");
    if (!command && open) out.push("```");
    open = command;
    out.push(command ? line.trim().replace(/^\$\s+/, "") : line);
  }
  if (open) out.push("```");
  return out.join("\n");
}

function renderPost(post: TwitterPost, attachments: Map<string, string>, style: LinkStyle): string {
  const date = sydneyDay(post.timestamp);
  const head = `**${post.author.displayName || post.author.username}** @${post.author.username} · [${date}](${post.url})`;
  return [head, fenceCommands(post.content), ...renderMedia(post, attachments, style)].filter((part) => part !== "").join("\n\n");
}

/**
 * The defined X source shape: Web Clipper's base fields (`type: source`, `source`,
 * `author`, `published`, `tags`) plus `post_id`, `handle`, `platform` and `metrics`.
 * `post_id` is a quoted string because a 19-digit id does not survive a YAML number.
 */
export function buildSourceFile(input: SourceFileInput): SourceFile {
  const { post, thread, linked, links, attachments, ingestedAt, linkStyle = LINK_STYLE } = input;
  const { metrics } = post;
  const title = `Post by @${post.author.username}: ${titleText(post.content, TITLE_LIMIT)}`;

  const front = [
    "---",
    "type: source",
    `title: ${quote(title.trimEnd())}`,
    `source: ${quote(post.url)}`,
    "author:",
    `  - ${quote(`@${post.author.username}`)}`,
    `published: ${sydneyIso(post.timestamp)}`,
    `created: ${localDate(ingestedAt)}`,
    "tags:",
    "  - clippings",
    "  - twitter",
    `post_id: ${quote(post.postId)}`,
    `handle: ${post.author.username}`,
    "platform: x",
    "metrics:",
    `  likes: ${metrics.likesCount}`,
    `  reposts: ${metrics.retweetsCount}`,
    `  quotes: ${metrics.quotesCount}`,
    `  replies: ${metrics.repliesCount}`,
    `  views: ${metrics.impressionsCount}`,
    ...(links.length > 0 ? ["links:", ...links.map((link) => `  - ${quote(link)}`)] : []),
    "---",
  ].join("\n");

  const sections = [renderPost(post, attachments, linkStyle)];
  if (thread.length > 0) {
    sections.push("## Thread", ...thread.map((part) => renderPost(part, attachments, linkStyle)));
  }
  if (links.length > 0) {
    sections.push("## Links", links.map((link) => `- ${link}`).join("\n"));
  }
  for (const article of linked) {
    sections.push(`## Linked article (${article.url})`, article.markdown.trim());
  }

  return {
    fileName: sourceFileName(post.author.username, post.postId),
    content: `${front}\n\n${sections.join("\n\n")}\n`,
  };
}
