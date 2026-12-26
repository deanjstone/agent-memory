import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { ErrorCode, McpError } from "@modelcontextprotocol/sdk/types.js";

import type { PlannedWrite } from "./plan";

export interface MemoryWriter {
  write(planned: PlannedWrite): Promise<void>;
  close(): Promise<void>;
}

export interface McpWriterOptions {
  command: string;
  args: string[];
  env?: Record<string, string>;
  /** How long one `memory_remember` call may take before it counts as no answer. */
  timeoutMs?: number;
}

/** The SDK's own request timeout is 60 s; a mirror commit runs a worktree, the vault gate and a push. */
export const DEFAULT_WRITE_TIMEOUT_MS = 120_000;

/** The memory server gave no answer in time. Transient: the post stays undone for the next run. */
export class MemoryTimeoutError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MemoryTimeoutError";
  }
}

/**
 * `memory_remember` refused a create because the key is already in the store. The vault's mirror
 * has not caught up (a write that timed out earlier still landed), so the memory is not in the
 * subject scan yet. Overwriting would drop the entries the scan could not see; the next run,
 * after the mirror syncs, plans an update instead.
 */
export class MemoryExistsError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MemoryExistsError";
  }
}

/** Tag on every row the step writes, so they can be listed with `memory_list --tag`. */
export const DISTIL_TAG = "x-distil";

/**
 * Env for the memory server when `--vault` names a scratch vault. `CAIRN_VAULT_PATH` is set, so
 * an inherited value cannot win over the scratch path.
 */
export function scratchVaultEnv(vault: string): Record<string, string> {
  return { CAIRN_VAULT_PATH: vault };
}

/** The only places the mirror's status can mean the page did not reach the vault's main. */
const BAD_MIRROR = new Set(["failed", "written-not-pushed"]);

/**
 * Writes through memory-mcp's own `memory_remember`, the sole sanctioned write path,
 * by running its stdio server and calling the tool as a client. The step never writes
 * a file under `MEMORY/`.
 */
export function mcpMemoryWriter(options: McpWriterOptions): MemoryWriter {
  let connected: Promise<Client> | undefined;

  const connect = (): Promise<Client> => {
    connected ??= (async () => {
      const client = new Client({ name: "x-mcp-distil", version: "1.0.0" });
      await client.connect(
        new StdioClientTransport({
          command: options.command,
          args: options.args,
          env: { ...(process.env as Record<string, string>), ...options.env },
          stderr: "inherit",
        }),
      );
      return client;
    })();
    return connected;
  };

  return {
    async write(planned) {
      const client = await connect();
      const timeout = options.timeoutMs ?? DEFAULT_WRITE_TIMEOUT_MS;
      const rememberArguments: Record<string, unknown> = {
        key: planned.key,
        content: planned.content,
        tags: [DISTIL_TAG],
        type: "reference",
        description: planned.description,
        topic: planned.topics,
      };
      if (planned.reason) rememberArguments.reason = planned.reason;
      const result = await client
        .callTool(
          { name: "memory_remember", arguments: rememberArguments },
          undefined,
          { timeout },
        )
        .catch((error: unknown) => {
          if (error instanceof McpError && error.code === ErrorCode.RequestTimeout) {
            throw new MemoryTimeoutError(`memory_remember gave no answer within ${timeout} ms: ${error.message}`);
          }
          throw error;
        });

      const first = (result.content as { type: string; text?: string }[] | undefined)?.[0];
      const text = first?.type === "text" ? (first.text ?? "") : "";
      if (result.isError) {
        if (/already exists/.test(text)) throw new MemoryExistsError(text);
        throw new Error(text || "memory_remember returned an error");
      }

      const status = (result.structuredContent as { mirror_status?: string } | undefined)?.mirror_status;
      if (status === undefined) throw new Error(`memory_remember returned no mirror_status (is the server writing the mirror?): ${text}`);
      if (BAD_MIRROR.has(status)) throw new Error(`mirror_status ${status}: ${text}`);
    },

    async close() {
      if (!connected) return;
      const client = await connected;
      await client.close();
    },
  };
}
