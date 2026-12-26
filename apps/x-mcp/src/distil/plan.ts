import { LINK_STYLE, type LinkStyle } from "../link-style";
import { fitBody, type Body, type Entry } from "./compose";
import type { Decision, Judge, SubjectBrief } from "./judge";
import {
  linkedSourceTargets,
  scanReferenceTopics,
  scanSubjects,
  scanXSources,
  type Subject,
  type XSource,
} from "./vault-scan";

/** One `memory_remember` call: a new subject memory, or an in-place update of one. */
export interface PlannedWrite {
  slug: string;
  /** The memory key; the mirror file is `MEMORY/reference_x_<slug>.md`. */
  key: string;
  create: boolean;
  /** The memory body (the mirror adds the frontmatter). */
  content: string;
  description: string;
  topics: string[];
  /** Required by memory_remember on an update. */
  reason?: string;
  /** The `SOURCES/` links this write adds. */
  links: string[];
}

export interface DistilPlan {
  writes: PlannedWrite[];
  failures: { link: string; reason: string }[];
  /** Undistilled posts left for the next run by `max`. */
  pending: number;
}

export interface PlanOptions {
  vault: string;
  judge: Judge;
  max?: number;
  /** How the memory body links each post; the vault's style once its conversion lands. */
  linkStyle?: LinkStyle;
}

interface Working extends Subject {
  create: boolean;
  links: string[];
}

/** A link cannot carry these in its target: the wikilink syntax. Markdown paths are percent-encoded. */
const UNLINKABLE: Record<LinkStyle, RegExp | null> = {
  wikilink: /[|#^[\]]/,
  markdown: null,
};

export function keyFor(slug: string): string {
  return `x-${slug}`;
}

function entryFor(source: XSource, gist: string): Entry {
  const who = source.handle ? `@${source.handle}` : "X";
  const when = source.published ? `, ${source.published}` : "";
  const entry: Entry = { link: source.link, gist: `${who}${when}: ${gist}` };
  if (source.title) entry.title = source.title;
  return entry;
}

function toBody(subject: Subject): Body {
  const body: Body = { title: subject.title, summary: subject.summary, entries: subject.entries };
  if (subject.tail) body.tail = subject.tail;
  return body;
}

function brief(subject: Subject): SubjectBrief {
  return { slug: subject.slug, title: subject.title, description: subject.description, summary: subject.summary };
}

/** `hooks` -> `hooks-2` -> `hooks-3`: the first slug in the family that has room. */
function continuationSlug(slug: string, working: Map<string, Working>, style: LinkStyle): string {
  const base = slug.replace(/-\d+$/, "");
  for (let n = 2; ; n++) {
    const candidate = `${base}-${n}`;
    const subject = working.get(candidate);
    if (!subject || fitBody(toBody({ ...subject, entries: [...subject.entries, { link: "SOURCES/x_probe_00000000000000000000", gist: "" }] }), undefined, style).fits) {
      return candidate;
    }
  }
}

function apply(
  working: Map<string, Working>,
  source: XSource,
  decision: Decision,
  topics: string[],
  style: LinkStyle,
): void {
  let target: Working | undefined = working.get(decision.slug);
  const entry = entryFor(source, decision.gist);

  if (!target) {
    if (decision.action === "update") throw new Error(`update names unknown subject "${decision.slug}"`);
    target = {
      slug: decision.slug,
      title: decision.title,
      description: decision.description,
      topics: decision.topics.length > 0 ? decision.topics : topics.slice(0, 1),
      summary: decision.summary,
      entries: [],
      create: true,
      links: [],
    };
    working.set(target.slug, target);
  } else if (decision.action === "update" && decision.summary) {
    target.summary = decision.summary;
  } else if (decision.action === "new") {
    target.summary = decision.summary;
  }

  const grown: Subject = { ...target, entries: [...target.entries, entry] };
  if (fitBody(toBody(grown), undefined, style).fits) {
    target.entries = grown.entries;
    target.links.push(source.link);
    return;
  }

  // The page's links alone no longer fit: this post opens (or joins) the next page of the subject.
  const slug = continuationSlug(target.slug, working, style);
  let next = working.get(slug);
  if (!next) {
    next = {
      slug,
      title: `${target.title.replace(/ \(\d+\)$/, "")} (${slug.match(/-(\d+)$/)?.[1]})`,
      description: `Continues ${target.slug.replace(/-\d+$/, "")}: ${target.description}`.slice(0, 150),
      topics: target.topics,
      summary: target.summary,
      entries: [],
      create: true,
      links: [],
    };
    working.set(slug, next);
  }
  next.entries.push(entry);
  next.links.push(source.link);
}

export async function planDistil(options: PlanOptions): Promise<DistilPlan> {
  const { vault, judge, max = Number.POSITIVE_INFINITY, linkStyle = LINK_STYLE } = options;
  const [sources, linked, existing, topics] = await Promise.all([
    scanXSources(vault),
    linkedSourceTargets(vault),
    scanSubjects(vault),
    scanReferenceTopics(vault),
  ]);

  const working = new Map<string, Working>(existing.map((s) => [s.slug, { ...s, entries: [...s.entries], create: false, links: [] }]));
  const failures: DistilPlan["failures"] = [];
  const undone = sources.filter((source) => !linked.has(source.link));
  const batch = undone.slice(0, max);

  for (const source of batch) {
    const forbidden = UNLINKABLE[linkStyle];
    if (forbidden?.test(source.link)) {
      failures.push({ link: source.link, reason: `file name cannot be written as a ${linkStyle === "wikilink" ? "wikilink" : "markdown link"}` });
      continue;
    }
    try {
      const decision = await judge(source, [...working.values()].map(brief), topics);
      apply(working, source, decision, topics, linkStyle);
    } catch (error) {
      failures.push({ link: source.link, reason: error instanceof Error ? error.message : String(error) });
    }
  }

  const writes: PlannedWrite[] = [];
  for (const subject of working.values()) {
    if (subject.links.length === 0) continue;
    const write: PlannedWrite = {
      slug: subject.slug,
      key: keyFor(subject.slug),
      create: subject.create,
      content: fitBody(toBody(subject), undefined, linkStyle).body,
      description: subject.description,
      topics: subject.topics,
      links: subject.links,
    };
    if (!subject.create) write.reason = `x-distil: add ${subject.links.join(", ")}`;
    writes.push(write);
  }
  return { writes, failures, pending: undone.length - batch.length };
}
