import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Cache } from "./cache.js";
import type { TokenStore } from "./config.js";
import { valuesEqual } from "./keys.js";
import type { LocalazyClient } from "./localazy.js";
import type { Entry, FileInfo, Value } from "./types.js";

const DAY_MS = 24 * 3_600_000;
const RETRY_AFTER_MS = 10 * 60_000;
const INFO_FILE = "_restore-info.json";
const READ_ME = "_READ_ME_FIRST.txt";
const EXPECTED_FILE = "_expected.json";
/** The key data a set is checked against must be this fresh. */
const KEY_DATA_MAX_AGE_MS = 2 * 60_000;
const PLURAL_CLASSES = ["zero", "one", "two", "few", "many", "other"];
/** How files that have no plural objects attach the plural class to the key: `key_one` (i18next), `key:one`. */
const PLURAL_SEPARATORS = ["_", ":"];
const safe = (s: string) => s.replace(/[^\w.-]/g, "_");

type Json = string | number | boolean | null | Json[] | { [k: string]: Json };
type Obj = { [k: string]: Json };
const isObj = (v: unknown): v is Obj => v !== null && typeof v === "object" && !Array.isArray(v);

export interface RestoreFileInfo {
  /** Where the file is, relative to the set's folder. */
  file: string;
  localazy_file: string;
  type: string;
  translated_strings: number;
  /** Translated strings the file holds with the same text as Localazy's key data (after corrections). */
  confirmed_in_file: number;
  /** English text Localazy's export had put in for untranslated strings; taken out. */
  english_removed: number;
  /** Keys for which the export was behind the key data; the file carries the key data's text. */
  corrected_from_key_data?: string[];
  /** Keys without a translation in the key data whose old text the export still held; taken out. */
  stale_removed?: string[];
  /** Translated keys the file does not hold as the key data has them. An upload will not restore these. */
  not_in_file_as_in_localazy?: string[];
  note?: string;
}

/** What the files of a set stand for, key by key: the approved translations at the time the set was made. */
export interface ExpectedState {
  takenAt: string;
  project: string;
  lang: string;
  code: string;
  keys: { keyId: string; file: string; key: string; value: Value | null }[];
}

export interface RestoreSet {
  takenAt: string;
  project: string;
  lang: string;
  code: string;
  how_to_use: string;
  files: RestoreFileInfo[];
}

export interface RestoreSetResult {
  name: string;
  folder: string;
  created: boolean;
  files: number;
  /** Strings for which Localazy's export was behind its key data and the file was put right. */
  corrected: number;
  /** Translated strings the files do not hold as Localazy has them. */
  notInFiles: number;
  warning?: string;
}

function at(root: Json | undefined, path: string[]): { parent?: Obj; last?: string; node?: Json } {
  let cur: Json | undefined = root;
  let parent: Obj | undefined;
  let last: string | undefined;
  for (const part of path) {
    if (!isObj(cur) || !(part in cur)) return {};
    parent = cur;
    last = part;
    cur = cur[part];
  }
  return { parent, last, node: cur };
}

function asValue(node: Json | undefined): Value | undefined {
  if (typeof node === "string") return node;
  if (Array.isArray(node)) return node.every((x) => typeof x === "string") ? (node as string[]) : undefined;
  if (isObj(node)) {
    // A plural: nothing but plural classes. (`{ "message": ... }` is a wrapper, not a plural.)
    const keys = Object.keys(node);
    return keys.length > 0 && keys.every((k) => PLURAL_CLASSES.includes(k) && typeof node[k] === "string") ? (node as Record<string, string>) : undefined;
  }
  return undefined;
}

function dropEmptyParents(root: Obj, path: string[]): void {
  for (let depth = path.length - 1; depth >= 1; depth--) {
    const { parent, last, node } = at(root, path.slice(0, depth));
    if (!parent || last === undefined || !isObj(node) || Object.keys(node).length > 0) return;
    delete parent[last];
  }
}

function howToUse(code: string): string {
  return [
    `These files hold the approved "${code}" translations as Localazy exported them. They are translations, not source files.`,
    "",
    "DO NOT upload them with the NEW FILE button of Localazy's file management, and do not rename them to the source",
    "file's name. Localazy then takes the file as the source language and replaces the English with the translations.",
    "(This happened in the sandbox on 2026-12-11 with a restore file that was still named en.json.)",
    "",
    "How to upload (tried in the sandbox on 2026-12-12: two changed strings were set back within about a minute,",
    "nothing else was touched, and Localazy reported \"2 translation keys were updated\"):",
    "  1. Tools > File management. In the row of the file the translations belong to",
    '     (the folder name here says which: "for_<file>"), use the upload button.',
    `  2. Check that the dialog "Upload translations to file" shows the language "${code}", not the source language.`,
    '  3. Options: tick "Override existing translations" and nothing else. Untick "Skip translations that copy',
    '     source language", which is ticked by default: the upload that worked had it unticked, and these files',
    "     no longer contain English text for untranslated strings, so it is not needed.",
    "  4. Compare the number of updated keys that Localazy reports with what you expect. If the server can be used,",
    "     ask Claude to check the restore (tool check_restore): it compares Localazy with this set, key by key.",
    "",
    "Known limits, all seen in the sandbox:",
    "  - Localazy's export can be behind: a string changed shortly before can be in it with its earlier text.",
    "    The server checks every file against Localazy's key data when it makes a set and puts such strings right;",
    "    _restore-info.json lists what was corrected and what could not be.",
    "  - A string whose translation was removed in the editor stays \"waiting for review\" there after an upload,",
    "    although the upload is recorded. Approve it in the editor.",
    "  - Twice an upload left one changed string as it was; a later upload of the same file set it back.",
    "    The cause is not known. Check the result.",
    "  - An upload can clear the \"source changed\" marks of the language.",
    "",
    "A restore through the server (restore_translations, from a snapshot or the audit log) is the first choice:",
    "it reads back every string it wrote. These files are for the case that the server cannot be used.",
    "English text that the export put in for untranslated strings was removed from these files.",
  ].join("\n");
}

export interface Alignment {
  translated: number;
  /** Translated strings the export already held as the key data has them. */
  confirmed: number;
  /** Keys whose text in the export differed from the key data, or was missing, and was put right. */
  corrected: string[];
  /** Translated keys the file does not hold as the key data has them, and that could not be put right. */
  unresolved: string[];
  /** English text the export had put in for untranslated strings; taken out. */
  englishRemoved: number;
  /** Keys without a translation in the key data for which the export still held a text; taken out. */
  staleRemoved: string[];
}

/**
 * Bring Localazy's export of one file in one language in line with Localazy's key data, which is
 * what the API returns and what the server works with.
 *
 * - The export puts the English text in for strings without a translation (for some files).
 *   Uploading such a file unchanged would store English as the translation; it is removed.
 * - The export can be behind: a string changed a moment ago can still be in it with its earlier
 *   text, and a removed translation can still be there. The key data wins.
 *
 * The export's own structure is kept, because it differs between files: plain nesting, plural
 * objects, plural suffixes (`key_one`, `key:one`), `{ "message": ... }` wrappers with ICU plurals.
 */
export function alignExport(root: Obj, entries: Entry[]): Alignment {
  // A key of its own that merely looks like a plural form of another key is never touched.
  const allPaths = new Set(entries.map((e) => JSON.stringify(e.path)));
  // Paths that other keys live beneath: what sits there is a group, not this key's text.
  const groups = new Set<string>();
  for (const e of entries) for (let d = 1; d < e.path.length; d++) groups.add(JSON.stringify(e.path.slice(0, d)));
  const isGroup = (path: string[]) => groups.has(JSON.stringify(path));
  // Localazy can hold two keys with one path (an old, deprecated one beside the current one).
  // In the file there is one place for both; a key with a translation owns it.
  const translatedPaths = new Set(entries.filter((e) => e.current).map((e) => JSON.stringify(e.path)));
  const settled = new Set<string>();

  const plural = (v: Value): Record<string, string> | undefined => (typeof v === "object" && !Array.isArray(v) ? v : undefined);
  const siblingPath = (e: Entry, sep: string, cls: string) => [...e.path.slice(0, -1), `${e.path[e.path.length - 1]}${sep}${cls}`];
  const sibling = (e: Entry, sep: string, cls: string) => at(root, siblingPath(e, sep, cls)).node;
  /** An ICU plural in a message wrapper: `{COUNT, plural, one {...} other {...}}`. */
  const icuHolds = (node: Json | undefined, forms: Record<string, string>) =>
    isObj(node) && typeof node.message === "string" && /,\s*plural\s*,/.test(node.message) && Object.values(forms).every((t) => (node.message as string).includes(`{${t}}`));
  const kind = (v: Value) => (typeof v === "string" ? "string" : Array.isArray(v) ? "array" : "plural");
  const copy = (v: Value): Json => (typeof v === "string" ? v : Array.isArray(v) ? [...v] : { ...v });
  const setAt = (path: string[], value: Json): boolean => {
    let cur: Obj = root;
    for (const part of path.slice(0, -1)) {
      if (!(part in cur)) cur[part] = {};
      const next = cur[part];
      if (!isObj(next)) return false;
      cur = next;
    }
    cur[path[path.length - 1]!] = value;
    return true;
  };
  const dropSiblings = (e: Entry, sep: string): boolean => {
    let any = false;
    for (const cls of PLURAL_CLASSES) {
      const p = siblingPath(e, sep, cls);
      const holder = at(root, p);
      if (typeof holder.node !== "string" || allPaths.has(JSON.stringify(p))) continue;
      delete holder.parent![holder.last!];
      any = true;
    }
    return any;
  };

  const out: Alignment = { translated: 0, confirmed: 0, corrected: [], unresolved: [], englishRemoved: 0, staleRemoved: [] };
  // How this file writes things, learned from the strings that match; used to add a missing one.
  const style = { plain: 0, message: 0, pluralObject: 0, pluralSep: new Map<string, number>() };
  const mismatched: Entry[] = [];

  for (const e of entries) {
    const { parent, last, node } = at(root, e.path);
    if (e.current) {
      out.translated++;
      const want = e.current.value;
      const forms = plural(want);
      const here = asValue(node);
      const sep = forms ? PLURAL_SEPARATORS.find((x) => Object.entries(forms).every(([cls, text]) => sibling(e, x, cls) === text)) : undefined;
      const before = out.confirmed;
      if (here !== undefined && valuesEqual(here, want)) {
        out.confirmed++;
        if (forms) style.pluralObject++;
        else style.plain++;
      } else if (isObj(node) && typeof node.message === "string" && node.message === want) {
        out.confirmed++;
        style.message++;
      } else if (sep !== undefined) {
        out.confirmed++;
        style.pluralSep.set(sep, (style.pluralSep.get(sep) ?? 0) + 1);
      } else if (forms && icuHolds(node, forms)) {
        out.confirmed++;
      } else {
        mismatched.push(e);
      }
      if (out.confirmed > before) settled.add(JSON.stringify(e.path));
      continue;
    }
    if (translatedPaths.has(JSON.stringify(e.path))) continue;
    // No translation in the key data: the file must not carry one.
    if (parent && last !== undefined && !isGroup(e.path)) {
      const here = asValue(node);
      const wrapped = isObj(node) && typeof node.message === "string";
      if (here !== undefined || wrapped) {
        const english =
          (here !== undefined && valuesEqual(here, e.source)) ||
          (wrapped && (node as Obj).message === e.source) ||
          (plural(e.source) !== undefined && icuHolds(node, plural(e.source)!));
        delete parent[last];
        if (english) out.englishRemoved++;
        else out.staleRemoved.push(e.key);
        dropEmptyParents(root, e.path);
        continue;
      }
    }
    if (plural(e.source)) {
      let english = true;
      let any = false;
      for (const sep of PLURAL_SEPARATORS) {
        for (const cls of PLURAL_CLASSES) {
          const n = sibling(e, sep, cls);
          if (typeof n === "string" && !allPaths.has(JSON.stringify(siblingPath(e, sep, cls))) && !Object.values(plural(e.source)!).includes(n)) english = false;
        }
        if (dropSiblings(e, sep)) any = true;
      }
      if (any) {
        if (english) out.englishRemoved++;
        else out.staleRemoved.push(e.key);
        dropEmptyParents(root, e.path);
      }
    }
  }

  // The export differs from the key data for these: put the key data's text in, in the file's own shape.
  const usualSep = [...style.pluralSep.entries()].sort((a, b) => b[1] - a[1])[0]?.[0];
  // Of two keys with one path, the current one goes first; the other cannot be written as well.
  mismatched.sort((a, b) => Number(a.deprecated === true) - Number(b.deprecated === true));
  for (const e of mismatched) {
    const pathKey = JSON.stringify(e.path);
    if (settled.has(pathKey)) {
      out.unresolved.push(e.key);
      continue;
    }
    const want = e.current!.value;
    const forms = plural(want);
    const { parent, last, node } = at(root, e.path);
    let fixed = false;
    if (parent && last !== undefined && !isGroup(e.path)) {
      const here = asValue(node);
      if (here !== undefined && kind(here) === kind(want)) {
        parent[last] = copy(want);
        fixed = true;
      } else if (isObj(node) && typeof node.message === "string" && typeof want === "string" && !/,\s*plural\s*,/.test(node.message)) {
        node.message = want;
        fixed = true;
      }
    }
    if (!fixed && forms) {
      const present = PLURAL_SEPARATORS.find((sep) => PLURAL_CLASSES.some((cls) => typeof sibling(e, sep, cls) === "string" && !allPaths.has(JSON.stringify(siblingPath(e, sep, cls)))));
      const sep = present ?? (parent === undefined && style.pluralObject === 0 ? usualSep : undefined);
      if (sep !== undefined) {
        dropSiblings(e, sep);
        fixed = Object.entries(forms).every(([cls, text]) => setAt(siblingPath(e, sep, cls), text));
      }
    }
    if (!fixed && parent === undefined && !isGroup(e.path)) {
      // Missing from the export altogether. Added only when the file's way of writing is beyond doubt.
      if (forms) {
        if (style.pluralObject > 0 && style.pluralSep.size === 0) fixed = setAt(e.path, copy(want));
      } else if (style.plain > 0 && style.message === 0) {
        fixed = setAt(e.path, copy(want));
      } else if (style.message > 0 && style.plain === 0 && typeof want === "string") {
        fixed = setAt(e.path, { message: want });
      }
    }
    if (fixed) settled.add(pathKey);
    (fixed ? out.corrected : out.unresolved).push(e.key);
  }
  return out;
}

/**
 * Files that can be uploaded to Localazy by hand (file management) to put a language back: each of
 * the project's files as Localazy exports it, named after the language and never after the source
 * file, with instructions beside them. One set is made per project and language when a
 * server process first works on a writable project, and again after a day. Sets of the last
 * `keepDays` days are kept. They are an addition to the snapshots, for the case that the server
 * itself cannot be used; a failure to make them never blocks anything.
 */
export class RestoreFiles {
  private runs = new Map<string, { at: number; failed: boolean; promise: Promise<RestoreSetResult> }>();
  private problems = new Map<string, string>();

  constructor(
    private readonly dir: string,
    private readonly keepDays: number,
    private readonly backupDir: string | null,
    private readonly cache: Cache,
    private readonly client: LocalazyClient,
    private readonly tokens: TokenStore,
    private readonly now: () => Date = () => new Date(),
    private readonly log: (message: string) => void = () => undefined,
  ) {}

  folder(project: string, lang: string): string {
    return join(this.dir, safe(project), safe(lang));
  }

  /** Make sure this process has made a set within the last day. Concurrent calls share one run. */
  ensure(project: string, lang: string): Promise<RestoreSetResult> {
    const k = `${project}\u0000${lang}`;
    const have = this.runs.get(k);
    const age = have ? this.now().getTime() - have.at : Infinity;
    if (have && age < (have.failed ? RETRY_AFTER_MS : DAY_MS)) {
      return have.promise.then((r) => ({ ...r, created: false }));
    }
    const run = { at: this.now().getTime(), failed: false, promise: undefined as unknown as Promise<RestoreSetResult> };
    run.promise = this.make(project, lang).then(
      (r) => {
        this.problems.delete(k);
        this.log(`restore files: ${project} ${lang} ${r.name}, ${r.files} file(s)${r.warning ? `; ${r.warning}` : ""}`);
        return r;
      },
      (err) => {
        run.failed = true;
        const message = `The restore files for ${project} / ${lang} could not be made: ${(err as Error).message}`;
        this.problems.set(k, message);
        this.log(`restore files: ${message}`);
        throw new Error(message);
      },
    );
    run.promise.catch(() => undefined);
    this.runs.set(k, run);
    return run.promise;
  }

  problem(project: string, lang: string): string | undefined {
    return this.problems.get(`${project}\u0000${lang}`);
  }

  private async make(project: string, lang: string): Promise<RestoreSetResult> {
    const token = this.tokens.forReading(project);
    if (!token) throw new Error("the project has no token");
    await this.cache.prepare();
    // Fresh key data: the files are checked and corrected against it.
    await this.cache.ensure(project, lang, KEY_DATA_MAX_AGE_MS);
    const code = this.cache.languageInfo(project, lang).code;
    const projectId = this.cache.localazyId(project);
    const files = this.cache.files(project);
    const entries = this.cache.entries(project, lang);

    const downloaded = await Promise.all(
      files.map(async (f) => ({ f, text: await this.client.downloadFile(token, projectId, f.id, code) })),
    );

    const now = this.now();
    const stamp = now.toISOString().replace(/:/g, "-").replace(/\.\d+Z$/, "Z");
    const base = this.folder(project, lang);
    mkdirSync(base, { recursive: true });
    let name = stamp;
    for (let n = 2; existsSync(join(base, name)); n++) name = `${stamp}-${n}`;
    const tmp = join(base, `${name}.tmp`);
    rmSync(tmp, { recursive: true, force: true });
    mkdirSync(tmp, { recursive: true });

    const infos: RestoreFileInfo[] = [];
    const used = new Set<string>([INFO_FILE.toLowerCase(), READ_ME.toLowerCase(), EXPECTED_FILE.toLowerCase()]);
    for (const { f, text } of downloaded) {
      const mine = entries.filter((e) => e.fileId === f.id);
      const { content, info } = this.prepareFile(f, text, mine, code);
      // Never under the source file's name: Localazy's upload takes a file called like the source
      // file (`en.json`) as the source language and overwrites the English. The file is named after
      // the language, as Localazy's own download names it, in a folder named after the source file.
      const dot = f.name.lastIndexOf(".");
      const stem = dot > 0 ? f.name.slice(0, dot) : f.name;
      const ext = dot > 0 ? f.name.slice(dot) : "";
      let rel = [...(f.path ?? "").split(/[\\/]+/).filter((p) => p && p !== "." && p !== ".."), `for ${stem}`, `${code.replace(/_/g, "-")}${ext}`]
        .map(safe)
        .join("/");
      for (let n = 2; used.has(rel.toLowerCase()); n++) rel = rel.replace(/(\.[^./]*)?$/, `-${n}$1`);
      used.add(rel.toLowerCase());
      const target = join(tmp, rel);
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, content, "utf8");
      infos.push({ file: rel, ...info });
    }
    const set: RestoreSet = {
      takenAt: now.toISOString(),
      project,
      lang,
      code,
      how_to_use: howToUse(code),
      files: infos,
    };
    writeFileSync(join(tmp, INFO_FILE), JSON.stringify(set, null, 2), "utf8");
    const expected: ExpectedState = {
      takenAt: now.toISOString(),
      project,
      lang,
      code,
      keys: entries.map((e) => ({ keyId: e.keyId, file: e.file, key: e.key, value: e.current?.value ?? null })),
    };
    writeFileSync(join(tmp, EXPECTED_FILE), JSON.stringify(expected), "utf8");
    writeFileSync(
      join(tmp, READ_ME),
      `${howToUse(code)}\n\nFiles in this set (folder -> file in Localazy):\n${infos.map((i) => `  ${i.file} -> ${i.localazy_file}${i.note ? `\n      ${i.note}` : ""}`).join("\n")}\n`,
      "utf8",
    );
    renameSync(tmp, join(base, name));

    let warning: string | undefined;
    if (this.backupDir) {
      try {
        const to = join(this.backupDir, "restore-files", safe(project), safe(lang), name);
        mkdirSync(dirname(to), { recursive: true });
        cpSync(join(base, name), to, { recursive: true });
      } catch (err) {
        warning = `The restore files could not be copied to the backup folder: ${(err as Error).message}`;
      }
    }
    this.prune(base);
    const corrected = infos.reduce((n, i) => n + (i.corrected_from_key_data?.length ?? 0) + (i.stale_removed?.length ?? 0), 0);
    const notInFiles = infos.reduce((n, i) => n + (i.not_in_file_as_in_localazy?.length ?? 0), 0);
    const notes = [
      corrected ? `Localazy's export was behind its key data for ${corrected} string(s); the files carry the key data's text` : "",
      notInFiles ? `${notInFiles} translated string(s) are not in the files as Localazy has them (see ${INFO_FILE})` : "",
      warning ?? "",
    ].filter(Boolean);
    return { name, folder: join(base, name), created: true, files: infos.length, corrected, notInFiles, warning: notes.length ? notes.join("; ") : undefined };
  }

  private prepareFile(f: FileInfo, text: string, entries: Entry[], code: string): { content: string; info: Omit<RestoreFileInfo, "file"> } {
    const info: Omit<RestoreFileInfo, "file"> = {
      localazy_file: f.path ? `${f.path}/${f.name}` : f.name,
      type: f.type ?? "unknown",
      translated_strings: entries.filter((e) => e.current).length,
      confirmed_in_file: 0,
      english_removed: 0,
    };
    let root: unknown;
    try {
      root = JSON.parse(text);
    } catch {
      root = undefined;
    }
    if (!isObj(root)) {
      info.note = "Not a JSON object: stored exactly as Localazy exported it and not checked for English text in untranslated strings.";
      return { content: text, info };
    }
    let part: Obj = root;
    if (info.type === "json-multilingual") {
      const top = [code, code.replace(/_/g, "-"), code.replace(/-/g, "_")].find((c) => isObj((root as Obj)[c]));
      if (!top) {
        info.note = `Holds several languages, and no part for "${code}" was found: stored exactly as Localazy exported it.`;
        return { content: text, info };
      }
      part = (root as Obj)[top] as Obj;
      // The export also holds the English and every other language. Only this language is kept, so
      // the file cannot put anything over the source or over another language.
      const others = Object.keys(root).filter((c) => c !== top);
      for (const c of others) delete (root as Obj)[c];
      info.note = `In Localazy this file holds several languages. Only "${top}" is in the restore file; ${others.length} other language(s) were left out. Uploading such a file has not been tried.`;
      this.apply(info, alignExport(part, entries));
      return { content: `${JSON.stringify(root, null, 2)}\n`, info };
    }
    const changed = this.apply(info, alignExport(part, entries));
    // Untouched files are stored byte for byte.
    return { content: changed ? `${JSON.stringify(root, null, 2)}\n` : text, info };
  }

  /** Put the outcome into the file's info. Returns whether the content was changed. */
  private apply(info: Omit<RestoreFileInfo, "file">, r: Alignment): boolean {
    info.confirmed_in_file = r.confirmed + r.corrected.length;
    info.english_removed = r.englishRemoved;
    if (r.corrected.length) info.corrected_from_key_data = r.corrected;
    if (r.staleRemoved.length) info.stale_removed = r.staleRemoved;
    if (r.unresolved.length) {
      info.not_in_file_as_in_localazy = r.unresolved;
      const more = `${r.unresolved.length} translated string(s) are not in the file as Localazy has them and could not be put right (often a deprecated key whose place a group of keys has taken). An upload will not restore them.`;
      info.note = info.note ? `${info.note} ${more}` : more;
    }
    return r.englishRemoved > 0 || r.corrected.length > 0 || r.staleRemoved.length > 0;
  }

  private names(base: string): string[] {
    if (!existsSync(base)) return [];
    return readdirSync(base, { withFileTypes: true })
      .filter((d) => d.isDirectory() && /^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}Z(-\d+)?$/.test(d.name))
      .map((d) => d.name)
      .sort();
  }

  private prune(base: string): void {
    const cutoff = this.now().getTime() - this.keepDays * DAY_MS;
    const takenAt = (name: string) => Date.parse(name.replace(/^(\d{4}-\d{2}-\d{2}T\d{2})-(\d{2})-(\d{2})Z.*$/, "$1:$2:$3Z"));
    for (const old of this.names(base).filter((n) => takenAt(n) < cutoff)) {
      try {
        rmSync(join(base, old), { recursive: true });
      } catch {
        // an old set that cannot be removed is harmless
      }
    }
  }

  /** Newest first. */
  list(project: string, lang: string): { name: string; folder: string; files: RestoreFileInfo[] | string }[] {
    const base = this.folder(project, lang);
    return this.names(base)
      .reverse()
      .map((name) => {
        let files: RestoreFileInfo[] | string;
        try {
          files = (JSON.parse(readFileSync(join(base, name, INFO_FILE), "utf8")) as RestoreSet).files;
        } catch {
          files = `${INFO_FILE} could not be read`;
        }
        return { name, folder: join(base, name), files };
      });
  }

  /** What the files of a set stand for, key by key. `name` is a set's name or "latest". */
  loadExpected(project: string, lang: string, name: string): { name: string; expected: ExpectedState } {
    const base = this.folder(project, lang);
    const all = this.names(base).reverse();
    const wanted = name === "latest" ? all[0] : all.find((n) => n === name);
    if (!wanted) {
      throw new Error(
        all.length
          ? `No set of restore files "${name}" for ${project} / ${lang}. Available: ${all.slice(0, 10).join(", ")}`
          : `There are no restore files for ${project} / ${lang}`,
      );
    }
    const file = join(base, wanted, EXPECTED_FILE);
    if (!existsSync(file)) throw new Error(`The set ${wanted} was made by an earlier version of the server and has no ${EXPECTED_FILE} to compare with`);
    return { name: wanted, expected: JSON.parse(readFileSync(file, "utf8")) as ExpectedState };
  }
}
