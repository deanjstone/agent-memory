// Stdio-only: reads the local cairn vault checkout from the filesystem.
// Never register the tool built on this from src/worker.ts — no filesystem access there.
// See mcp-memory#47 (bulk import) and docs/decisions/adr-002-mcp-dual-write-path.md
// (the write path this backfills against).
import { readFile, writeFile, mkdir, stat, readdir } from "node:fs/promises";
import { homedir } from "node:os";
import { join, dirname } from "node:path";
import type { MemoryType } from "../types.js";
import {
  CAIRN_IMPORT_STATE_FILE,
  DEFAULT_CAIRN_IMPORT_LIMIT,
  MEMORY_TYPE_VALUES,
} from "../constants.js";
import { readFrontmatter } from "../utils/frontmatter.js";
import { memoryReadDirs, vaultPath } from "../utils/vaultPaths.js";

const MEMORY_TYPES = new Set<string>(MEMORY_TYPE_VALUES);

interface FileState {
  mtimeMs: number;
  size: number;
}

type ImportState = Record<string, FileState>;

interface ImportRecord {
  key: string;
  content: string;
  tags: string[];
  type: MemoryType;
}

function stateFilePath(): string {
  return join(homedir(), CAIRN_IMPORT_STATE_FILE);
}

async function loadState(): Promise<ImportState> {
  try {
    const raw = await readFile(stateFilePath(), "utf-8");
    return JSON.parse(raw) as ImportState;
  } catch {
    return {};
  }
}

async function saveState(state: ImportState): Promise<void> {
  const path = stateFilePath();
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, JSON.stringify(state, null, 2), "utf-8");
}

// One level of the memory directory, deliberately. This is the incremental
// import — it exists to pick up recent edits cheaply, and every memory page the
// mirror writes lands at exactly this depth.
//
// It is NOT the rebuild, and it should not be widened into one. context#174
// section D asked for a scan that sees the whole vault and excludes by
// classification rather than by depth; that is services/contextReindex.ts,
// which also handles deletions and the reconciler-marker handshake this
// function has no business knowing about. `pnpm run reindex` is the entry
// point. Widening the scan here would give a mtime-keyed additions-only sync
// the reach of a rebuild without any of its safety properties.
async function findMemoryFiles(): Promise<string[]> {
  const found: string[] = [];
  for (const dir of memoryReadDirs(vaultPath())) {
    // A missing vault or directory is normal: nothing to import from it.
    const entries = await readdir(dir).catch(() => [] as string[]);
    found.push(...entries.filter((e) => e.endsWith(".md")).map((e) => join(dir, e)));
  }
  return found;
}

async function parseMemoryFile(filePath: string): Promise<ImportRecord | null> {
  const fm = readFrontmatter(await readFile(filePath, "utf-8"));
  const type = fm.scalar("type");
  const body = fm.body.trim();

  if (!type || !MEMORY_TYPES.has(type) || !body) return null;

  const fallbackName = filePath.split("/").pop()!.replace(/\.md$/, "");
  const key = (fm.scalar("name") || fallbackName).toLowerCase();

  return { key, content: body, tags: [type], type: type as MemoryType };
}

export interface ImportContextOptions {
  typeFilter?: MemoryType;
  limit?: number;
}

export interface ImportContextResult {
  filesScanned: number;
  filesChanged: number;
  memoriesImported: number;
  skipped: string[];
  records: ImportRecord[];
}

export async function collectContextFilesToImport(
  options: ImportContextOptions = {}
): Promise<ImportContextResult> {
  const limit = options.limit ?? DEFAULT_CAIRN_IMPORT_LIMIT;
  const allFiles = await findMemoryFiles();

  const state = await loadState();
  const changed: string[] = [];
  for (const filePath of allFiles) {
    const s = await stat(filePath);
    const prev = state[filePath];
    if (!prev || prev.mtimeMs !== s.mtimeMs || prev.size !== s.size) {
      changed.push(filePath);
    }
  }

  const toProcess = changed.slice(0, limit);
  const records: ImportRecord[] = [];
  const skipped: string[] = [];

  for (const filePath of toProcess) {
    const record = await parseMemoryFile(filePath);
    if (options.typeFilter && record?.type !== options.typeFilter) {
      // Don't mark filtered-out files as processed — an unfiltered rerun should still pick them up.
      continue;
    }
    if (record) {
      records.push(record);
    } else {
      skipped.push(filePath);
    }
    const s = await stat(filePath);
    state[filePath] = { mtimeMs: s.mtimeMs, size: s.size };
  }

  if (toProcess.length > 0) await saveState(state);

  return {
    filesScanned: allFiles.length,
    filesChanged: changed.length,
    memoriesImported: records.length,
    skipped,
    records,
  };
}
