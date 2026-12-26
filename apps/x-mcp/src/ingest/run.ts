import type { TwitterPost } from "../types";
import { planIngest, type IngestDeps, type IngestPlan } from "./plan";
import { publishToVault, type PublishResult } from "./publish";

export interface RunIngestOptions {
  vault: string;
  posts: TwitterPost[];
  deps: IngestDeps;
  dryRun: boolean;
  publish?: typeof publishToVault;
}

export interface IngestReport {
  plan: IngestPlan;
  published: boolean;
  result?: PublishResult;
}

export async function runIngest(options: RunIngestOptions): Promise<IngestReport> {
  const { vault, posts, deps, dryRun, publish = publishToVault } = options;
  const plan = await planIngest(posts, vault, deps, { dryRun });
  if (dryRun || plan.written.length === 0) return { plan, published: false };

  const count = plan.written.length;
  const result = await publish(vault, plan.files, {
    message: `x-ingest: ${count} X post${count === 1 ? "" : "s"} into 00.INBOX`,
  });
  return { plan, published: result.committed, result };
}

export function formatReport(report: IngestReport, dryRun: boolean, options: { show?: boolean } = {}): string {
  const { plan } = report;
  const lines = [`${dryRun ? "Would write" : "Wrote"} ${plan.files.length} file(s) for ${plan.written.length} post(s):`];
  for (const file of plan.files) {
    const size = typeof file.data === "string" ? `${Buffer.byteLength(file.data)} bytes` : dryRun ? "image, not downloaded" : `${file.data.byteLength} bytes`;
    lines.push(`  ${file.path} (${size})`);
    if (options.show && typeof file.data === "string") lines.push("", file.data.trimEnd(), "");
  }
  for (const skipped of plan.skipped) lines.push(`  skipped ${skipped.postId || "(no id)"}: ${skipped.reason}`);
  for (const warning of plan.warnings) lines.push(`  warning: ${warning}`);
  if (report.result?.revealWarning) lines.push(`  warning: ${report.result.revealWarning}`);
  if (report.result?.checkSkipped) lines.push(`  warning: ${report.result.checkSkipped}`);
  for (const held of report.result?.held ?? []) {
    lines.push(`  held ${held.postId}: ${held.rules.join(", ")}; not published (the secret scan refused it; the match is not logged)`);
  }
  return lines.join("\n");
}
