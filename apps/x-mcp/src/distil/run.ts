import { LINK_STYLE, type LinkStyle } from "../link-style";
import { renderLink } from "./compose";
import { planDistil, type DistilPlan, type PlannedWrite } from "./plan";
import type { Judge } from "./judge";
import { MemoryExistsError, MemoryTimeoutError, type MemoryWriter } from "./writer";

export interface RunDistilOptions {
  vault: string;
  judge: Judge;
  writer: MemoryWriter;
  dryRun: boolean;
  max?: number;
  linkStyle?: LinkStyle;
  /** Extra tries for a write that timed out (default 1). */
  retries?: number;
  /** Stop writing after this many timed-out calls in a row (default 3). */
  maxConsecutiveTimeouts?: number;
}

/** Why a write was left for the next run: the key is already stored, the server timed out, or the run stopped early. */
export interface Deferred {
  key: string;
  kind: "exists" | "timeout" | "stopped";
  reason: string;
}

export interface DistilReport {
  plan: DistilPlan;
  written: string[];
  /** Writes that failed for a reason a re-run will not fix. */
  failed: { key: string; reason: string }[];
  /** Writes whose posts stay undone, so the next run retries them. */
  deferred: Deferred[];
}

const message = (error: unknown): string => (error instanceof Error ? error.message : String(error));

export async function runDistil(options: RunDistilOptions): Promise<DistilReport> {
  const { vault, judge, writer, dryRun, max, linkStyle = LINK_STYLE, retries = 1, maxConsecutiveTimeouts = 3 } = options;
  const plan = await planDistil({ vault, judge, max, linkStyle });
  const report: DistilReport = { plan, written: [], failed: [], deferred: [] };
  if (dryRun) return report;

  let consecutiveTimeouts = 0;
  for (const [index, planned] of plan.writes.entries()) {
    let settled = false;
    for (let attempt = 0; attempt <= retries && !settled; attempt++) {
      try {
        await writer.write(planned);
        consecutiveTimeouts = 0;
        report.written.push(planned.key);
        settled = true;
      } catch (error) {
        if (error instanceof MemoryTimeoutError) {
          consecutiveTimeouts++;
          if (consecutiveTimeouts >= maxConsecutiveTimeouts) {
            report.deferred.push({ key: planned.key, kind: "timeout", reason: error.message });
            for (const rest of plan.writes.slice(index + 1)) {
              report.deferred.push({ key: rest.key, kind: "stopped", reason: `memory server timed out ${consecutiveTimeouts} times in a row; not tried` });
            }
            return report;
          }
          if (attempt === retries) report.deferred.push({ key: planned.key, kind: "timeout", reason: error.message });
          continue;
        }
        consecutiveTimeouts = 0;
        if (error instanceof MemoryExistsError) {
          report.deferred.push({ key: planned.key, kind: "exists", reason: error.message });
        } else {
          report.failed.push({ key: planned.key, reason: message(error) });
        }
        settled = true;
      }
    }
  }
  return report;
}

/**
 * 0 unless nothing was written and a cause is not transient (a write error, or the judge
 * failing every post). A timeout or an already-stored memory leaves the post undone for the
 * next run, so it is not a failure.
 */
export function distilExitCode(report: DistilReport): 0 | 1 {
  if (report.written.length > 0) return 0;
  return report.failed.length > 0 || report.plan.failures.length > 0 ? 1 : 0;
}

function describe(write: PlannedWrite, show: boolean, style: LinkStyle): string[] {
  const lines = [`  ${write.create ? "create" : "update"} ${write.key} [${write.topics.join(", ")}] +${write.links.length} link(s), ${Buffer.byteLength(write.content)} bytes`];
  for (const link of write.links) lines.push(`    ${renderLink({ link }, style)}`);
  if (show) lines.push("", write.content.trimEnd(), "");
  return lines;
}

const DEFERRED_LABEL: Record<Deferred["kind"], string> = {
  exists: "already in the memory store",
  timeout: "memory server timed out",
  stopped: "not tried after repeated timeouts",
};

/** The one line the journal is read for: the exit code and why. */
function summaryLine(report: DistilReport): string {
  const code = distilExitCode(report);
  const parts = [`${report.written.length} written`];
  if (report.deferred.length > 0) {
    const kinds = [...new Set(report.deferred.map((d) => DEFERRED_LABEL[d.kind]))].join("; ");
    parts.push(`${report.deferred.length} left for the next run (${kinds})`);
  }
  if (report.failed.length > 0) parts.push(`${report.failed.length} write(s) failed`);
  if (report.plan.failures.length > 0) parts.push(`${report.plan.failures.length} post(s) skipped`);
  const cause =
    code === 1
      ? "; nothing written and the cause is not transient"
      : report.deferred.length > 0 && report.written.length === 0
        ? "; transient, the next run retries"
        : "";
  return `distil: exit ${code}: ${parts.join(", ")}${cause}`;
}

export function formatReport(report: DistilReport, dryRun: boolean, options: { show?: boolean; linkStyle?: LinkStyle } = {}): string {
  const { plan } = report;
  const shown = dryRun ? plan.writes : plan.writes.filter((write) => report.written.includes(write.key));
  const created = shown.filter((write) => write.create).length;
  const updated = shown.length - created;
  const plural = (n: number) => `${n} memor${n === 1 ? "y" : "ies"}`;
  const verb = dryRun ? ["Would create", "update"] : ["Created", "updated"];
  const lines = [`${verb[0]} ${plural(created)}, ${verb[1]} ${updated}:`];
  for (const write of shown) lines.push(...describe(write, Boolean(options.show), options.linkStyle ?? LINK_STYLE));
  for (const failure of plan.failures) lines.push(`  skipped ${failure.link}: ${failure.reason}`);
  for (const failure of report.failed) lines.push(`  failed ${failure.key}: ${failure.reason}`);
  for (const entry of report.deferred) lines.push(`  deferred ${entry.key} (${DEFERRED_LABEL[entry.kind]}): ${entry.reason}`);
  if (plan.pending > 0) lines.push(`  ${plan.pending} post(s) left for the next run`);
  if (!dryRun) lines.push(summaryLine(report));
  return lines.join("\n");
}
