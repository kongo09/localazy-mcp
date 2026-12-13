import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Config, Paths, ProjectConfig, TokenStore } from "./config.js";
import { fileLabel, fromLocalazy, isEmptyValue, joinKey, valuesEqual } from "./keys.js";
import type { LocalazyClient } from "./localazy.js";
import type { Entry, FileInfo, LanguageInfo, ProjectInfo, RawKey, Value } from "./types.js";

interface SourceChange {
  previous: Value;
  changedAt: string;
  /** Version of each cached translation at the moment the English changed. */
  targetVids: Record<string, string | null>;
}

interface SourceCache {
  fetchedAt: string;
  project: ProjectInfo;
  files: FileInfo[];
  keys: Record<string, RawKey[]>;
  changes: Record<string, SourceChange>;
}

interface TargetCache {
  fetchedAt: string;
  /** The Localazy language code that was fetched. */
  code: string;
  approved: Record<string, RawKey[]>;
  withUnapproved: Record<string, RawKey[]>;
}

export interface RefreshStats {
  project: string;
  sourceKeys: number;
  translatedKeys: number;
  pages: number;
  refreshed: string[];
}

export class ProjectUnavailable extends Error {}

export class Cache {
  private source = new Map<string, SourceCache>();
  private target = new Map<string, TargetCache>();
  private built = new Map<string, Entry[]>();
  private inflight = new Map<string, Promise<RefreshStats>>();
  private infos = new Map<string, ProjectInfo>();
  private infoErrors = new Map<string, string>();

  constructor(
    private readonly config: Config,
    private readonly paths: Paths,
    private readonly tokens: TokenStore,
    private readonly client: LocalazyClient,
    private readonly now: () => Date = () => new Date(),
  ) {}

  projectNames(): string[] {
    return Object.keys(this.config.projects);
  }

  projectConfig(project: string): ProjectConfig {
    const cfg = this.config.projects[project];
    if (!cfg) {
      throw new ProjectUnavailable(`Unknown project "${project}". Configured: ${this.projectNames().join(", ")}`);
    }
    return cfg;
  }

  /**
   * Load each connected project's language list from Localazy, one request per project.
   * Languages are taken from Localazy, not from the config.
   */
  async prepare(force = false): Promise<void> {
    await Promise.all(
      this.projectNames().map(async (p) => {
        const token = this.tokens.forReading(p);
        if (!token || (!force && this.infos.has(p))) return;
        try {
          this.infos.set(p, await this.client.getProject(token));
          this.infoErrors.delete(p);
        } catch (err) {
          this.infoErrors.set(p, (err as Error).message);
          const cached = this.loadSource(p)?.project;
          if (cached && !this.infos.has(p)) this.infos.set(p, cached);
        }
      }),
    );
  }

  projectInfo(project: string): ProjectInfo | undefined {
    return this.infos.get(project) ?? this.loadSource(project)?.project;
  }

  /**
   * Which of the project's languages a working language means. In order: the config's explicit
   * mapping, the same code, the only regional variant (`de` -> `de_DE` when that is the only German).
   * Several variants and no exact match need a mapping in the config.
   */
  resolveLanguage(project: string, lang: string): { info?: LanguageInfo; reason?: string } {
    const cfg = this.projectConfig(project);
    if (!this.tokens.forReading(project)) return { reason: "has no token and is not connected" };
    const pinfo = this.projectInfo(project);
    if (!pinfo) return { reason: this.infoErrors.get(project) ?? "has not been loaded from Localazy yet" };
    const norm = (s: string) => s.toLowerCase().replace(/-/g, "_");
    const base = (s: string) => norm(s).split(/[_#]/)[0]!;
    const targets = pinfo.languages.filter((l) => l.id !== pinfo.sourceLanguage);
    const family = targets.filter((l) => base(l.code) === base(lang));
    const variants = family.length ? ` It has: ${family.map((l) => l.code).join(", ")}.` : "";
    const mapped = cfg.languages[lang];
    if (mapped !== undefined) {
      const hit = targets.find((l) => l.code === mapped);
      return hit ? { info: hit } : { reason: `is configured to use "${mapped}" for "${lang}", but Localazy has no such language there.${variants}` };
    }
    const exact = targets.find((l) => norm(l.code) === norm(lang));
    if (exact) return { info: exact };
    if (pinfo.languages.some((l) => l.id === pinfo.sourceLanguage && norm(l.code) === norm(lang))) {
      return { reason: `has "${lang}" as its source language` };
    }
    if (norm(lang) === base(lang) && family.length === 1) return { info: family[0]! };
    if (norm(lang) === base(lang) && family.length > 1) {
      return { reason: `has several variants of "${lang}" and none is exactly "${lang}".${variants} Name one of them, or map "${lang}" to one in the config.` };
    }
    return { reason: `does not have the language "${lang}" in Localazy.${variants}` };
  }

  codeFor(project: string, lang: string): string | undefined {
    return this.resolveLanguage(project, lang).info?.code;
  }

  /** Every target language code of the connected projects. Requires prepare(). */
  availableLanguages(): string[] {
    const out = new Set<string>();
    for (const p of this.projectNames()) {
      const info = this.projectInfo(p);
      if (!info || !this.tokens.forReading(p)) continue;
      for (const l of info.languages) if (l.id !== info.sourceLanguage) out.add(l.code);
    }
    return [...out].sort();
  }

  /** Projects that "all" stands for: connected, has the language, not excluded. Requires prepare(). */
  projectsFor(lang: string): string[] {
    return this.projectNames().filter(
      (p) => !this.config.projects[p]!.excludeFromAll && this.resolveLanguage(p, lang).info !== undefined,
    );
  }

  private token(project: string): string {
    const token = this.tokens.forReading(project);
    if (!token) throw new ProjectUnavailable(`Project "${project}" has no token and is not connected`);
    return token;
  }

  private sourceFile(project: string): string {
    return join(this.paths.cacheDir, `${project}.source.json`);
  }

  private targetFile(project: string, lang: string): string {
    return join(this.paths.cacheDir, `${project}.${lang}.json`);
  }

  private static readFile<T>(file: string): T | undefined {
    if (!existsSync(file)) return undefined;
    try {
      return JSON.parse(readFileSync(file, "utf8")) as T;
    } catch {
      return undefined; // a damaged cache file is rebuilt
    }
  }

  private writeFile(file: string, data: unknown): void {
    mkdirSync(this.paths.cacheDir, { recursive: true });
    const tmp = `${file}.tmp`;
    writeFileSync(tmp, JSON.stringify(data), "utf8");
    renameSync(tmp, file);
  }

  private loadSource(project: string): SourceCache | undefined {
    let s = this.source.get(project);
    if (!s) {
      s = Cache.readFile<SourceCache>(this.sourceFile(project));
      if (s) this.source.set(project, s);
    }
    return s;
  }

  private loadTarget(project: string, lang: string): TargetCache | undefined {
    const k = `${project}\u0000${lang}`;
    let t = this.target.get(k);
    if (!t) {
      t = Cache.readFile<TargetCache>(this.targetFile(project, lang));
      // A cache made for another code is not usable.
      const code = this.projectInfo(project) ? this.codeFor(project, lang) : undefined;
      if (t && code !== undefined && t.code !== code) t = undefined;
      if (t) this.target.set(k, t);
    }
    return t;
  }

  /**
   * The project's language for the working language, always taken from the project's own language
   * list: Localazy answers a fetch for a code the project lacks with data, not an error.
   */
  languageInfo(project: string, lang: string): LanguageInfo {
    const r = this.resolveLanguage(project, lang);
    if (!r.info) throw new ProjectUnavailable(`Project "${project}" ${r.reason}`);
    return r.info;
  }

  /** The project's id in Localazy. Requires the project to be cached. */
  localazyId(project: string): string {
    const src = this.loadSource(project);
    if (!src) throw new Error(`Project "${project}" is not cached yet`);
    return src.project.id;
  }

  sourceLanguageCode(project: string): string {
    const src = this.loadSource(project);
    if (!src) throw new Error(`Project "${project}" is not cached yet`);
    const info = src.project.languages.find((l) => l.id === src.project.sourceLanguage);
    if (!info) throw new Error(`Project "${project}" does not list its source language`);
    return info.code;
  }

  /** Localazy's own counts for the language right now. One request. */
  async liveCounts(project: string, lang: string): Promise<LanguageInfo | undefined> {
    const info = await this.client.getProject(this.token(project));
    this.infos.set(project, info);
    const code = this.codeFor(project, lang);
    return info.languages.find((l) => l.code === code);
  }

  /** Translation memory suggestions for one key. One request. Requires the project to be cached. */
  tmSuggestions(project: string, keyId: string, lang: string) {
    return this.client.getTmSuggestions(this.token(project), this.localazyId(project), keyId, this.languageInfo(project, lang).code);
  }

  async glossary(project: string): Promise<unknown> {
    const info = this.loadSource(project)?.project ?? (await this.client.getProject(this.token(project)));
    return this.client.getGlossary(this.token(project), info.id);
  }


  files(project: string): FileInfo[] {
    return this.loadSource(project)?.files ?? [];
  }

  ages(project: string, lang: string): { source?: string; target?: string } {
    return { source: this.loadSource(project)?.fetchedAt, target: this.loadTarget(project, lang)?.fetchedAt };
  }

  private isFresh(stamp: string | undefined, maxAgeMs: number): boolean {
    return stamp !== undefined && this.now().getTime() - Date.parse(stamp) < maxAgeMs;
  }

  /** Make sure the project is cached for the language, refreshing whatever is missing or too old. */
  async ensure(project: string, lang: string, targetMaxAgeMs?: number): Promise<void> {
    const maxAge = this.config.cacheMaxAgeHours * 3_600_000;
    const sourceFresh = this.isFresh(this.loadSource(project)?.fetchedAt, maxAge);
    const targetFresh = this.isFresh(this.loadTarget(project, lang)?.fetchedAt, targetMaxAgeMs ?? maxAge);
    if (sourceFresh && targetFresh) return;
    await this.refresh(project, lang, sourceFresh ? "target" : "all");
  }

  /** Fetch from Localazy. Concurrent calls for the same thing share one fetch. */
  refresh(project: string, lang: string, scope: "target" | "all"): Promise<RefreshStats> {
    const k = `${project}\u0000${lang}\u0000${scope}`;
    const running = this.inflight.get(k);
    if (running) return running;
    const p = this.doRefresh(project, lang, scope).finally(() => this.inflight.delete(k));
    this.inflight.set(k, p);
    return p;
  }

  private async doRefresh(project: string, lang: string, scope: "target" | "all"): Promise<RefreshStats> {
    this.projectConfig(project);
    const token = this.token(project);
    let pages = 0;
    const refreshed: string[] = [];

    if (scope === "all" || !this.loadSource(project)) {
      const info = await this.client.getProject(token);
      this.infos.set(project, info);
      const files = await this.client.listFiles(token, info.id);
      const srcLang = info.languages.find((l) => l.id === info.sourceLanguage);
      if (!srcLang) throw new Error(`Project "${project}" does not list its source language`);
      const keys: Record<string, RawKey[]> = {};
      await Promise.all(
        files.map(async (f) => {
          const r = await this.client.listKeys(token, info.id, f.id, srcLang.code, { extraInfo: true, deprecated: true });
          keys[f.id] = r.keys;
          pages += r.pages;
        }),
      );
      const old = this.loadSource(project);
      const fresh: SourceCache = {
        fetchedAt: this.now().toISOString(),
        project: info,
        files,
        keys,
        changes: this.detectSourceChanges(project, lang, old, keys),
      };
      this.source.set(project, fresh);
      this.writeFile(this.sourceFile(project), fresh);
      refreshed.push("source");
    }

    const src = this.loadSource(project)!;
    const langInfo = this.languageInfo(project, lang);
    const approved: Record<string, RawKey[]> = {};
    const withUnapproved: Record<string, RawKey[]> = {};
    await Promise.all(
      src.files.map(async (f) => {
        const a = await this.client.listKeys(token, src.project.id, f.id, langInfo.code, {});
        const u = await this.client.listKeys(token, src.project.id, f.id, langInfo.code, { unapproved: true });
        approved[f.id] = a.keys;
        withUnapproved[f.id] = u.keys;
        pages += a.pages + u.pages;
      }),
    );
    const fresh: TargetCache = { fetchedAt: this.now().toISOString(), code: langInfo.code, approved, withUnapproved };
    this.target.set(`${project}\u0000${lang}`, fresh);
    this.writeFile(this.targetFile(project, lang), fresh);
    refreshed.push(`${lang} (${langInfo.code})`);
    this.built.delete(`${project}\u0000${lang}`);

    return {
      project,
      sourceKeys: Object.values(src.keys).reduce((n, k) => n + k.length, 0),
      translatedKeys: Object.values(withUnapproved).reduce((n, k) => n + k.length, 0),
      pages,
      refreshed,
    };
  }

  /**
   * Localazy does not say which keys had their English changed. Remember the previous English
   * whenever a refresh sees a different one, together with the translation versions at that time.
   */
  private detectSourceChanges(
    project: string,
    lang: string,
    old: SourceCache | undefined,
    freshKeys: Record<string, RawKey[]>,
  ): Record<string, SourceChange> {
    const changes: Record<string, SourceChange> = { ...(old?.changes ?? {}) };
    if (!old) return changes;
    const before = new Map<string, RawKey>();
    for (const list of Object.values(old.keys)) for (const k of list) before.set(k.id, k);
    const langs = [lang];
    const vids: Record<string, Map<string, string>> = {};
    for (const lang of langs) {
      const t = this.loadTarget(project, lang);
      if (!t) continue;
      const m = new Map<string, string>();
      for (const list of Object.values(t.approved)) for (const k of list) m.set(k.id, k.vid);
      vids[lang] = m;
    }
    for (const list of Object.values(freshKeys)) {
      for (const k of list) {
        const prev = before.get(k.id);
        if (!prev) continue;
        const a = fromLocalazy(prev.value);
        const b = fromLocalazy(k.value);
        if (!valuesEqual(a, b)) {
          const targetVids: Record<string, string | null> = {};
          for (const [lang, m] of Object.entries(vids)) targetVids[lang] = m.get(k.id) ?? null;
          changes[k.id] = { previous: a, changedAt: this.now().toISOString(), targetVids };
        }
      }
    }
    return changes;
  }

  /** Every source key of the project joined with its translation. Requires ensure() first. */
  entries(project: string, lang: string): Entry[] {
    const k = `${project}\u0000${lang}`;
    const cached = this.built.get(k);
    if (cached) return cached;
    const src = this.loadSource(project);
    const tgt = this.loadTarget(project, lang);
    if (!src || !tgt) throw new Error(`Project "${project}" is not cached for "${lang}"`);
    const cfg = this.projectConfig(project);
    const out: Entry[] = [];
    for (const f of src.files) {
      const approved = new Map((tgt.approved[f.id] ?? []).map((x) => [x.id, x]));
      const unapproved = new Map((tgt.withUnapproved[f.id] ?? []).map((x) => [x.id, x]));
      for (const raw of src.keys[f.id] ?? []) {
        out.push(buildEntry(project, f, raw, cfg.keyJoiner, approved.get(raw.id), unapproved.get(raw.id), src.changes[raw.id], lang));
      }
    }
    this.built.set(k, out);
    return out;
  }
}

export function buildEntry(
  project: string,
  file: FileInfo,
  raw: RawKey,
  joiner: string | null,
  approved: RawKey | undefined,
  unapproved: RawKey | undefined,
  change: SourceChange | undefined,
  lang: string,
): Entry {
  const toVersion = (k: RawKey | undefined) => {
    if (!k) return null;
    const value = fromLocalazy(k.value);
    return isEmptyValue(value) ? null : { value, vid: k.vid, event: k.event };
  };
  const current = toVersion(approved);
  const latest = toVersion(unapproved);
  // The fetch with unapproved translations shows the candidate in place of the approved one.
  const candidate = latest && (!current || latest.vid !== current.vid) ? latest : null;
  const state = candidate ? "pending_review" : current ? "translated" : "untranslated";
  // Version ids and event numbers grow with time: a source version newer than the approved
  // translation's means the English changed after the translation was written.
  const sourceChanged = current !== null && newer(raw.vid, current.vid) === true;
  const handledSinceChange = sourceChanged ? newer(current!.event, raw.event) : undefined;
  // The English before the change is only known when this server saw the change and the
  // translation has not changed since.
  const previousSource =
    sourceChanged && change !== undefined && change.targetVids[lang] !== undefined && change.targetVids[lang] === current!.vid
      ? change.previous
      : undefined;
  return {
    project,
    fileId: file.id,
    file: fileLabel(file),
    keyId: raw.id,
    path: raw.key,
    key: joinKey(raw.key, joiner),
    source: fromLocalazy(raw.value),
    sourceVid: raw.vid,
    hidden: raw.hidden === true,
    deprecated: raw.deprecated !== undefined && raw.deprecated !== -1,
    limit: raw.limit !== undefined && raw.limit > 0 ? raw.limit : null,
    comment: raw.comment ?? "",
    current,
    candidate,
    state,
    sourceChanged,
    handledSinceChange,
    previousSource,
  };
}

/** Whether `a` is a newer 64-bit id than `b`; undefined when either is missing or not a number. */
function newer(a: string | undefined, b: string | undefined): boolean | undefined {
  if (a === undefined || b === undefined || !/^-?\d+$/.test(a) || !/^-?\d+$/.test(b)) return undefined;
  return BigInt(a) > BigInt(b);
}
