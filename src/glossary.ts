import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Cache } from "./cache.js";
import type { Config, Paths, TokenStore } from "./config.js";
import type { GlossaryRule } from "./validate.js";

/** A glossary term as Localazy returns it. */
interface RawTerm {
  id: string;
  term?: { lang: string; term: string }[];
  description?: string;
  translateTerm?: boolean;
  caseSensitive?: boolean;
  exactMatch?: boolean;
}

interface Stored {
  fetchedAt: string;
  terms: RawTerm[];
}

/** One project's term, reduced to English and the working language. */
export interface Term {
  project: string;
  english: string;
  /** Undefined when the glossary has no entry for the working language. */
  translation?: string;
  translate: boolean;
  caseSensitive: boolean;
  wholeWord: boolean;
  description: string;
}

export interface Conflict {
  term: string;
  definitions: { project: string; translation: string | null; do_not_translate?: true }[];
}

const norm = (s: string) => s.toLowerCase().replace(/-/g, "_");
const base = (s: string) => norm(s).split(/[_#]/)[0]!;

/** What a term means for comparing two projects' entries. */
const meaning = (t: Term) => `${t.translate ? "t" : "keep"}:${(t.translation ?? (t.translate ? "" : t.english)).toLowerCase()}`;

/**
 * The glossaries of all configured projects, read from Localazy and treated as one, as Localazy
 * does for connected projects. The API returns only a project's own terms and says nothing about
 * connections, so terms of connected projects that are not configured here are not seen.
 *
 * When projects define the same English term differently, the project being worked on wins.
 */
export class Glossary {
  private mem = new Map<string, Stored>();
  private errors = new Map<string, string>();

  constructor(
    private readonly config: Config,
    private readonly paths: Paths,
    private readonly tokens: TokenStore,
    private readonly cache: Cache,
    private readonly now: () => Date = () => new Date(),
  ) {}

  private file(project: string): string {
    return join(this.paths.cacheDir, `${project}.glossary.json`);
  }

  private stored(project: string): Stored | undefined {
    let s = this.mem.get(project);
    if (!s && existsSync(this.file(project))) {
      try {
        s = JSON.parse(readFileSync(this.file(project), "utf8")) as Stored;
        this.mem.set(project, s);
      } catch {
        s = undefined; // a damaged file is fetched again
      }
    }
    return s;
  }

  /** Load every connected project's glossary, from disk if fresh, otherwise one request each. */
  async ensure(force = false): Promise<void> {
    const maxAge = this.config.cacheMaxAgeHours * 3_600_000;
    await Promise.all(
      this.cache.projectNames().map(async (p) => {
        if (!this.tokens.forReading(p)) return;
        const have = this.stored(p);
        if (!force && have && this.now().getTime() - Date.parse(have.fetchedAt) < maxAge) return;
        try {
          const raw = (await this.cache.glossary(p)) as { glossaries?: RawTerm[] } | RawTerm[];
          const terms = Array.isArray(raw) ? raw : (raw?.glossaries ?? []);
          const fresh: Stored = { fetchedAt: this.now().toISOString(), terms: Array.isArray(terms) ? terms : [] };
          this.mem.set(p, fresh);
          mkdirSync(this.paths.cacheDir, { recursive: true });
          const tmp = `${this.file(p)}.tmp`;
          writeFileSync(tmp, JSON.stringify(fresh), "utf8");
          renameSync(tmp, this.file(p));
          this.errors.delete(p);
        } catch (err) {
          this.errors.set(p, (err as Error).message);
        }
      }),
    );
  }

  /** Projects whose glossary could not be read, with the reason. */
  unavailable(): Record<string, string> | undefined {
    return this.errors.size ? Object.fromEntries(this.errors) : undefined;
  }

  private static pick(raw: RawTerm, wanted: string[]): string | undefined {
    const list = raw.term ?? [];
    for (const w of wanted) {
      const hit = list.find((x) => norm(x.lang) === norm(w));
      if (hit && hit.term.trim()) return hit.term.trim();
    }
    for (const w of wanted) {
      const hit = list.find((x) => base(x.lang) === base(w));
      if (hit && hit.term.trim()) return hit.term.trim();
    }
    return undefined;
  }

  /** A project's own terms for a working language. */
  own(project: string, lang: string): Term[] {
    const info = this.cache.projectInfo(project);
    const sourceCode = info?.languages.find((l) => l.id === info.sourceLanguage)?.code ?? "en";
    let code: string | undefined;
    try {
      code = this.cache.codeFor(project, lang);
    } catch {
      code = undefined;
    }
    const out: Term[] = [];
    for (const raw of this.stored(project)?.terms ?? []) {
      const english = Glossary.pick(raw, [sourceCode, "en"]);
      if (!english) continue;
      out.push({
        project,
        english,
        translation: Glossary.pick(raw, code ? [code, lang] : [lang]),
        translate: raw.translateTerm !== false,
        caseSensitive: raw.caseSensitive === true,
        wholeWord: raw.exactMatch === true,
        description: raw.description ?? "",
      });
    }
    return out;
  }

  /** Projects whose terms are shared with the others: all but test projects. */
  private sharing(): string[] {
    return this.cache.projectNames().filter((p) => !this.config.projects[p]!.excludeFromAll);
  }

  /**
   * The glossary that applies when working on a project: its own terms, plus the other projects'
   * terms it does not define itself. Where the other projects disagree among themselves, every
   * one of their renderings is accepted.
   */
  effective(project: string, lang: string): (GlossaryRule & { description: string; home: boolean })[] {
    const out = new Map<string, GlossaryRule & { description: string; home: boolean }>();
    const usable = (t: Term) => t.translation !== undefined || !t.translate;
    for (const t of this.own(project, lang)) {
      if (!usable(t)) continue;
      // A project may list a word twice, as noun and as verb ("link"): both renderings are accepted.
      const twice = out.get(t.english.toLowerCase());
      if (twice) {
        const rendering = t.translation ?? t.english;
        if (!twice.renderings.some((r) => r.toLowerCase() === rendering.toLowerCase())) twice.renderings.push(rendering);
        continue;
      }
      out.set(t.english.toLowerCase(), {
        english: t.english,
        renderings: [t.translation ?? t.english],
        translate: t.translate,
        caseSensitive: t.caseSensitive,
        wholeWord: t.wholeWord,
        from: project,
        description: t.description,
        home: true,
      });
    }
    for (const p of this.sharing()) {
      if (p === project) continue;
      for (const t of this.own(p, lang)) {
        if (!usable(t)) continue;
        const k = t.english.toLowerCase();
        const have = out.get(k);
        const rendering = t.translation ?? t.english;
        if (!have) {
          out.set(k, { english: t.english, renderings: [rendering], translate: t.translate, caseSensitive: t.caseSensitive, wholeWord: t.wholeWord, from: p, description: t.description, home: false });
        } else if (!have.home) {
          if (!have.renderings.some((r) => r.toLowerCase() === rendering.toLowerCase())) have.renderings.push(rendering);
          if (!have.from.split(", ").includes(p)) have.from += `, ${p}`;
          // If one project says "translate" and another "keep", do not block on it.
          have.translate = have.translate || t.translate;
        }
      }
    }
    return [...out.values()].sort((a, b) => a.english.localeCompare(b.english));
  }

  /** English terms that two or more projects define differently in the working language. */
  conflicts(lang: string): Conflict[] {
    const byTerm = new Map<string, Term[]>();
    for (const p of this.sharing()) {
      for (const t of this.own(p, lang)) {
        if (t.translation === undefined && t.translate) continue; // no entry for this language: nothing to disagree with
        const k = t.english.toLowerCase();
        byTerm.set(k, [...(byTerm.get(k) ?? []), t]);
      }
    }
    const out: Conflict[] = [];
    for (const list of byTerm.values()) {
      // Compare what each project says as a whole; one project listing a word twice is not a conflict.
      const perProject = new Map<string, Set<string>>();
      for (const t of list) perProject.set(t.project, (perProject.get(t.project) ?? new Set()).add(meaning(t)));
      const views = new Set([...perProject.values()].map((s) => [...s].sort().join("|")));
      if (perProject.size < 2 || views.size < 2) continue;
      out.push({
        term: list[0]!.english,
        definitions: list.map((t) => ({ project: t.project, translation: t.translation ?? null, ...(t.translate ? {} : { do_not_translate: true as const }) })),
      });
    }
    return out.sort((a, b) => a.term.localeCompare(b.term));
  }

  /** Figures for get_status. */
  summary(lang: string): Record<string, unknown> {
    const perProject: Record<string, unknown> = {};
    let total = 0;
    for (const p of this.cache.projectNames()) {
      if (!this.tokens.forReading(p)) continue;
      const own = this.own(p, lang);
      if (!this.config.projects[p]!.excludeFromAll) total += own.length;
      perProject[p] = {
        own_terms: own.length,
        own_with_translation: own.filter((t) => t.translation !== undefined).length,
        applies_when_working_on_it: this.effective(p, lang).length,
      };
    }
    return {
      terms_in_all_projects: total,
      conflicts_between_projects: this.conflicts(lang).length,
      projects: perProject,
      unavailable: this.unavailable(),
      note:
        "The glossaries of the configured projects are applied as one; a project's own entry wins where projects differ. " +
        "Localazy's interface can show more terms: terms of connected projects that are not configured here are not visible through the API. " +
        "get_glossary lists the terms and, with view \"conflicts\", the differences.",
    };
  }
}
