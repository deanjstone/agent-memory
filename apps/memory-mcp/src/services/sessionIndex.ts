import { readFile, writeFile, mkdir, stat, readdir } from "node:fs/promises";
import { homedir } from "node:os";
import { join, dirname } from "node:path";
import {
  SESSION_STATE_FILE,
  SESSION_EXCERPT_MAX_CHARS,
  DEFAULT_SESSION_INDEX_LIMIT,
} from "../constants.js";
import { containsSecretShape } from "../utils/secretShape.js";

interface FileState {
  mtimeMs: number;
  size: number;
}

type IndexState = Record<string, FileState>;

interface SessionRecord {
  key: string;
  content: string;
}

interface TranscriptLine {
  type?: string;
  sessionId?: string;
  timestamp?: string;
  cwd?: string;
  gitBranch?: string;
  message?: {
    role?: string;
    content?: string | Array<{ type?: string; text?: string }>;
  };
}

function projectsDir(): string {
  return join(homedir(), ".claude", "projects");
}

function stateFilePath(): string {
  return join(homedir(), SESSION_STATE_FILE);
}

async function loadState(): Promise<IndexState> {
  try {
    const raw = await readFile(stateFilePath(), "utf-8");
    return JSON.parse(raw) as IndexState;
  } catch {
    return {};
  }
}

async function saveState(state: IndexState): Promise<void> {
  const path = stateFilePath();
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, JSON.stringify(state, null, 2), "utf-8");
}

async function findTranscriptFiles(): Promise<string[]> {
  const root = projectsDir();
  const results: string[] = [];
  let projectDirs: string[];
  try {
    projectDirs = await readdir(root);
  } catch {
    return results; // ~/.claude/projects doesn't exist — nothing to index
  }

  for (const projectDir of projectDirs) {
    const fullDir = join(root, projectDir);
    let entries: string[];
    try {
      entries = await readdir(fullDir);
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (entry.endsWith(".jsonl")) {
        results.push(join(fullDir, entry));
      }
    }
  }
  return results;
}

function extractText(line: TranscriptLine): string | null {
  if (line.type !== "user" || line.message?.role !== "user") return null;
  const content = line.message.content;

  let text: string;
  if (typeof content === "string") {
    text = content;
  } else if (Array.isArray(content)) {
    text = content
      .filter((p) => p.type === "text" && typeof p.text === "string")
      .map((p) => p.text)
      .join(" ");
  } else {
    return null;
  }

  text = text.trim();
  return text.length > 0 ? text : null;
}

function projectSlug(filePath: string): string {
  const dir = dirname(filePath).split("/").pop() ?? "unknown";
  return dir.replace(/^-/, "").replace(/[^a-z0-9-]+/gi, "-").toLowerCase();
}

async function parseTranscript(filePath: string): Promise<SessionRecord | null> {
  const raw = await readFile(filePath, "utf-8");
  const lines = raw.split("\n").filter((l) => l.trim().length > 0);

  let sessionId: string | undefined;
  let cwd: string | undefined;
  let gitBranch: string | undefined;
  let firstTimestamp: string | undefined;
  let lastTimestamp: string | undefined;
  const userTurns: string[] = [];

  for (const raw of lines) {
    let parsed: TranscriptLine;
    try {
      parsed = JSON.parse(raw) as TranscriptLine;
    } catch {
      continue; // skip malformed lines rather than fail the whole file
    }

    if (parsed.sessionId) sessionId ??= parsed.sessionId;
    if (parsed.cwd) cwd ??= parsed.cwd;
    if (parsed.gitBranch) gitBranch ??= parsed.gitBranch;
    if (parsed.timestamp) {
      firstTimestamp ??= parsed.timestamp;
      lastTimestamp = parsed.timestamp;
    }

    const text = extractText(parsed);
    // A turn holding a credential is dropped whole, never redacted: redaction
    // missed prose passwords in ai-memory's trial (argus#813).
    if (text && !containsSecretShape(text)) userTurns.push(text);
  }

  if (!sessionId || userTurns.length === 0) return null;

  const slug = projectSlug(filePath);
  const key = `session/${slug}/${sessionId}`;

  const header = [
    `Session ${sessionId}`,
    cwd ? `cwd: ${cwd}` : null,
    gitBranch ? `branch: ${gitBranch}` : null,
    firstTimestamp ? `start: ${firstTimestamp}` : null,
    lastTimestamp ? `end: ${lastTimestamp}` : null,
  ]
    .filter(Boolean)
    .join(" | ");

  let excerpt = userTurns.join("\n---\n");
  if (excerpt.length > SESSION_EXCERPT_MAX_CHARS) {
    excerpt = excerpt.slice(0, SESSION_EXCERPT_MAX_CHARS) + "\n…(truncated)";
  }

  return { key, content: `${header}\n\n${excerpt}` };
}

export interface IndexSessionsOptions {
  projectFilter?: string;
  limit?: number;
}

export interface IndexSessionsResult {
  filesScanned: number;
  filesChanged: number;
  sessionsIndexed: number;
  sessions: SessionRecord[];
}

export async function collectSessionsToIndex(
  options: IndexSessionsOptions = {}
): Promise<IndexSessionsResult> {
  const limit = options.limit ?? DEFAULT_SESSION_INDEX_LIMIT;
  const allFiles = await findTranscriptFiles();
  const filtered = options.projectFilter
    ? allFiles.filter((f) => f.toLowerCase().includes(options.projectFilter!.toLowerCase()))
    : allFiles;

  const state = await loadState();
  const changed: string[] = [];

  for (const filePath of filtered) {
    const s = await stat(filePath);
    const prev = state[filePath];
    if (!prev || prev.mtimeMs !== s.mtimeMs || prev.size !== s.size) {
      changed.push(filePath);
    }
  }

  const toProcess = changed.slice(0, limit);
  const sessions: SessionRecord[] = [];

  for (const filePath of toProcess) {
    const record = await parseTranscript(filePath);
    if (record) sessions.push(record);
    const s = await stat(filePath);
    state[filePath] = { mtimeMs: s.mtimeMs, size: s.size };
  }

  if (toProcess.length > 0) await saveState(state);

  return {
    filesScanned: filtered.length,
    filesChanged: changed.length,
    sessionsIndexed: sessions.length,
    sessions,
  };
}
