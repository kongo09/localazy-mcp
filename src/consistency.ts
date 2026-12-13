import { textsOf } from "./keys.js";
import type { Entry } from "./types.js";

const ANY_PLACEHOLDER = /%\(\w+\)[a-zA-Z]|%\d+\$[a-zA-Z@]|%[sd@]|\{\{[^{}]*\}\}|\{\w+\}/g;

/**
 * Text reduced to what matters for "is this the same string": case, surrounding whitespace,
 * trailing punctuation and each platform's placeholder syntax are ignored.
 */
export function normalise(text: string): string {
  return text
    .replace(ANY_PLACEHOLDER, "{}")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/(\.\.\.|…|[.!?:;,])+$/u, "")
    .trim()
    .toLowerCase();
}

export interface Rendering {
  translation: string;
  keys: { project: string; file: string; key: string }[];
}

export interface InconsistentGroup {
  source: string;
  projects: string[];
  renderings: Rendering[];
}

function live(e: Entry): boolean {
  return !e.hidden && !e.deprecated;
}

/** Plain strings whose English is identical after normalising but whose translation is not. */
export function identicalSourceGroups(entries: Entry[]): InconsistentGroup[] {
  const groups = new Map<string, { source: string; byTranslation: Map<string, Rendering> }>();
  for (const e of entries) {
    if (!live(e) || typeof e.source !== "string") continue;
    const version = e.current ?? e.candidate;
    if (!version || typeof version.value !== "string") continue;
    const s = normalise(e.source);
    if (s === "" || s === "{}") continue;
    let g = groups.get(s);
    if (!g) {
      g = { source: e.source, byTranslation: new Map() };
      groups.set(s, g);
    }
    const t = normalise(version.value);
    let r = g.byTranslation.get(t);
    if (!r) {
      r = { translation: version.value, keys: [] };
      g.byTranslation.set(t, r);
    }
    r.keys.push({ project: e.project, file: e.file, key: e.key });
  }
  const out: InconsistentGroup[] = [];
  for (const g of groups.values()) {
    if (g.byTranslation.size < 2) continue;
    const renderings = [...g.byTranslation.values()].sort((a, b) => b.keys.length - a.keys.length);
    const projects = [...new Set(renderings.flatMap((r) => r.keys.map((k) => k.project)))].sort();
    out.push({ source: g.source, projects, renderings });
  }
  // Groups that span projects first, then those with the most different renderings.
  return out.sort(
    (a, b) => b.projects.length - a.projects.length || b.renderings.length - a.renderings.length || a.source.localeCompare(b.source),
  );
}

export interface TermUse {
  project: string;
  file: string;
  key: string;
  source: string;
  translation: string;
}

/** Every string whose English contains the term as a whole word, shortest first. */
export function termUses(entries: Entry[], term: string): TermUse[] {
  const escaped = term.trim().replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  if (escaped === "") return [];
  const re = new RegExp(`(?<![\\p{L}\\p{N}])${escaped}(?![\\p{L}\\p{N}])`, "iu");
  const out: TermUse[] = [];
  for (const e of entries) {
    if (!live(e)) continue;
    const version = e.current ?? e.candidate;
    if (!version) continue;
    const sources = textsOf(e.source);
    const targets = textsOf(version.value);
    sources.forEach((s, i) => {
      if (re.test(s)) {
        out.push({ project: e.project, file: e.file, key: e.key, source: s, translation: targets[i] ?? targets[targets.length - 1] ?? "" });
      }
    });
  }
  return out.sort((a, b) => a.source.length - b.source.length || a.project.localeCompare(b.project));
}
