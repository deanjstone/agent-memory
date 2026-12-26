// Stdio-only: reads the closed memory topic list directly from the cairn vault.
// Never import this from src/worker.ts — CF Workers has no filesystem access.
//
// memory-mcp#117: the vault's docs/memory-topic-list.md is the sole source of
// truth (never copied into this repo). Read on demand so changes to the vault's
// list take effect immediately without restarting the stdio server.
import { readFile } from "node:fs/promises";
import path from "node:path";
import {
  CAIRN_TOPIC_LIST_FILE,
  parseClosedTopicList,
  type ClosedTopicListResult,
} from "../utils/closedTopics.js";
import { vaultPath } from "../utils/vaultPaths.js";

export async function loadVaultTopicList(vault: string = vaultPath()): Promise<ClosedTopicListResult> {
  const filePath = path.join(vault, CAIRN_TOPIC_LIST_FILE);
  let text: string;
  try {
    text = await readFile(filePath, "utf8");
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      error: `could not read ${CAIRN_TOPIC_LIST_FILE} at ${filePath} (${reason})`,
    };
  }

  const topics = parseClosedTopicList(text);
  if (topics.length === 0) {
    return {
      ok: false,
      error: `${CAIRN_TOPIC_LIST_FILE} at ${filePath} contains no valid topics`,
    };
  }

  return { ok: true, topics };
}
