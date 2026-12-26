import { Router } from "express";
import { writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import type { SupabaseClient } from "@supabase/supabase-js";
import { buildCaptureFile, localDateString } from "../capture.js";
import { buildMemoryWrite, type MemoryWriter } from "../memory-mcp.js";
import { parseCaptureInput } from "../validate.js";
import { nextSequence, recordCaptureEvent } from "../supabase.js";

export interface CaptureTargets {
  // `vault: cortex` notes are files in this inbox.
  cortexInboxDir: string;
  // `vault: context` captures are memories written through memory-mcp. Undefined when no
  // token is configured: context captures then answer 503 and cortex keeps working.
  writeMemory: MemoryWriter | undefined;
}

export function createCaptureRouter(targets: CaptureTargets, supabase: SupabaseClient): Router {
  const router = Router();

  router.post("/capture", async (req, res) => {
    const parsed = parseCaptureInput(req.body);
    if (!parsed.ok) {
      res.status(400).json({ error: parsed.error });
      return;
    }
    const { input } = parsed;

    if (input.vault === "context" && !targets.writeMemory) {
      res.status(503).json({ error: "vault context is unavailable: MEMORY_MCP_TOKEN is not configured" });
      return;
    }

    const now = new Date();
    let sequence: number;
    try {
      sequence = await nextSequence(supabase, localDateString(now));
    } catch (err) {
      res.status(502).json({ error: (err as Error).message });
      return;
    }

    // What identifies the capture afterwards: a note's filename, or a memory's key.
    let identifier: string;
    if (input.vault === "context" && targets.writeMemory) {
      const memory = buildMemoryWrite(input, now, sequence);
      try {
        await targets.writeMemory(memory);
      } catch (err) {
        res.status(502).json({ error: (err as Error).message });
        return;
      }
      identifier = memory.key;
    } else {
      mkdirSync(targets.cortexInboxDir, { recursive: true });
      const { filename, content } = buildCaptureFile(input, now, sequence);
      writeFileSync(join(targets.cortexInboxDir, filename), content, "utf8");
      identifier = filename;
    }

    try {
      await recordCaptureEvent(supabase, {
        capture_type: input.capture_type,
        vault: input.vault,
        repo: input.repo,
        filename: identifier,
        sequence,
      });
    } catch (err) {
      console.error(`quick-capture: failed to record telemetry for ${identifier}:`, err);
    }

    res.status(201).json(input.vault === "context" ? { key: identifier } : { filename: identifier });
  });

  return router;
}
