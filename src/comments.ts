import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Cache } from "./cache.js";
import type { LocalazyClient } from "./localazy.js";
import type { Comment, Entry } from "./types.js";

/** How long a read of a key's threads counts as current for add_comment. */
const READ_VALID_MS = 30 * 60_000;

/** The comments of one key: the thread in the project's source language and the one in the language asked for. */
export interface Threads {
  /** Language code -> comments, source language first. */
  byCode: Record<string, Comment[]>;
  sourceCode: string;
  code: string;
}

/** What the server has shown of one thread: comment id -> whether it was marked edited then. */
export interface SeenThread {
  at: string;
  seen: Record<string, boolean>;
}

/** Per project: key id -> language code -> what was shown. */
type SeenStore = Record<string, Record<string, SeenThread>>;

export interface ThreadNews {
  /** Comments not shown before, per language code. */
  unseen: Record<string, Comment[]>;
  /** Comments shown before but edited since, per language code. */
  edited: Record<string, Comment[]>;
  /** When the thread was last shown, per language code; absent when never. */
  lastLook: Record<string, string | undefined>;
  total: number;
  unseenTotal: number;
}

/**
 * What a tool returns for one comment. With `seen`, the comment says whether it is new since the
 * server last showed the thread ("never" when the thread was never shown); without, no flags.
 */
export function commentView(c: Comment, seen?: SeenThread | "never"): Record<string, unknown> {
  const v: Record<string, unknown> = { id: c.id, text: c.text, by_user_id: c.userId, edited: c.edited || undefined, updated_at: c.updatedAt };
  if (seen === "never") v.new_since_last_look = true;
  else if (seen) {
    if (!(c.id in seen.seen)) v.new_since_last_look = true;
    else if (c.edited && seen.seen[c.id] === false) v.edited_since_last_look = true;
  }
  return v;
}

/** The threads for a tool result, flagged against `seen` when given. */
export function threadsView(t: Threads, seen?: Record<string, SeenThread | undefined>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [code, list] of Object.entries(t.byCode)) out[code] = list.map((c) => commentView(c, seen ? (seen[code] ?? "never") : undefined));
  return out;
}

/**
 * The discussion threads of keys, through Localazy's undocumented comments endpoint.
 *
 * Localazy gives no signal that a key received a comment: no event, no count, no feed (only a
 * webhook on the Autopilot tier). So the server keeps its own record of the comments it has
 * shown, per project, key and language thread, in `<dataDir>/comments/<project>.json`, and
 * marks comments it has not shown before as new.
 *
 * It also remembers what was read in this session: add_comment refuses a key whose threads were
 * not read, and a thread that changed since the read.
 */
export class CommentThreads {
  private reads = new Map<string, { at: number; print: string }>();
  private stores = new Map<string, SeenStore>();

  constructor(
    private readonly cache: Cache,
    private readonly client: LocalazyClient,
    private readonly token: (project: string) => string | undefined,
    private readonly dir: string,
    private readonly now: () => Date = () => new Date(),
  ) {}

  private readKey(project: string, keyId: string, code: string): string {
    return `${project}\u0000${keyId}\u0000${code}`;
  }

  /** A fingerprint of both threads: ids, texts and edit marks. */
  static print(t: Threads): string {
    const body = Object.entries(t.byCode).map(([code, list]) => [code, list.map((c) => [c.id, c.text, c.edited])]);
    return createHash("sha256").update(JSON.stringify(body)).digest("hex");
  }

  /** The language codes a fetch for `lang` reads: the source language's and the language's own. */
  codes(project: string, lang: string): { sourceCode: string; code: string } {
    return { sourceCode: this.cache.sourceLanguageCode(project), code: this.cache.languageInfo(project, lang).code };
  }

  /**
   * Both threads of one key: the source language's and `lang`'s. Two requests. The read is
   * remembered for add_comment unless `remember` is false (the read-back after a post must not
   * count as the user having seen the thread). Requires the project to be cached for `lang`.
   */
  async fetch(project: string, entry: Entry, lang: string, remember = true): Promise<Threads> {
    const token = this.token(project);
    if (!token) throw new Error(`Project "${project}" has no token`);
    const projectId = this.cache.localazyId(project);
    const { sourceCode, code } = this.codes(project, lang);
    const codes = sourceCode === code ? [sourceCode] : [sourceCode, code];
    const lists = await Promise.all(codes.map((c) => this.client.listComments(token, projectId, entry.keyId, c)));
    const byCode: Record<string, Comment[]> = {};
    codes.forEach((c, i) => (byCode[c] = lists[i]!));
    const threads: Threads = { byCode, sourceCode, code };
    if (remember) this.remember(project, entry.keyId, code, CommentThreads.print(threads));
    return threads;
  }

  remember(project: string, keyId: string, code: string, print: string): void {
    const now = this.now().getTime();
    for (const [k, r] of this.reads) if (now - r.at > READ_VALID_MS) this.reads.delete(k);
    this.reads.set(this.readKey(project, keyId, code), { at: now, print });
  }

  /** The fingerprint of the last read of this key's threads for `code`, if it was within the last 30 minutes. */
  lastRead(project: string, keyId: string, code: string): string | undefined {
    const r = this.reads.get(this.readKey(project, keyId, code));
    if (!r || this.now().getTime() - r.at > READ_VALID_MS) return undefined;
    return r.print;
  }

  forget(project: string, keyId: string, code: string): void {
    this.reads.delete(this.readKey(project, keyId, code));
  }

  // ---- what has been shown ----

  private file(project: string): string {
    return join(this.dir, `${project}.json`);
  }

  private store(project: string): SeenStore {
    let s = this.stores.get(project);
    if (s) return s;
    s = {};
    const file = this.file(project);
    if (existsSync(file)) {
      try {
        const raw = JSON.parse(readFileSync(file, "utf8")) as unknown;
        if (raw && typeof raw === "object") s = raw as SeenStore;
      } catch {
        // unreadable: start afresh; the only loss is that comments are flagged as new once more
      }
    }
    this.stores.set(project, s);
    return s;
  }

  private save(project: string): void {
    const file = this.file(project);
    mkdirSync(this.dir, { recursive: true });
    const tmp = `${file}.tmp`;
    writeFileSync(tmp, JSON.stringify(this.store(project), null, 1), "utf8");
    renameSync(tmp, file);
  }

  /** What was shown of this key's threads before, per language code of `t`. */
  seen(project: string, keyId: string, t: Threads): Record<string, SeenThread | undefined> {
    const byKey = this.store(project)[keyId] ?? {};
    const out: Record<string, SeenThread | undefined> = {};
    for (const code of Object.keys(t.byCode)) out[code] = byKey[code];
    return out;
  }

  /** The comments of `t` that were not shown before, or were edited since. */
  news(project: string, keyId: string, t: Threads): ThreadNews {
    const seen = this.seen(project, keyId, t);
    const news: ThreadNews = { unseen: {}, edited: {}, lastLook: {}, total: 0, unseenTotal: 0 };
    for (const [code, list] of Object.entries(t.byCode)) {
      const s = seen[code];
      news.lastLook[code] = s?.at;
      news.total += list.length;
      const unseen = list.filter((c) => !s || !(c.id in s.seen));
      const edited = list.filter((c) => s && c.id in s.seen && c.edited && s.seen[c.id] === false);
      if (unseen.length) news.unseen[code] = unseen;
      if (edited.length) news.edited[code] = edited;
      news.unseenTotal += unseen.length;
    }
    return news;
  }

  /** Record that the threads of `t` were shown now. Throws if the record cannot be written. */
  markSeen(project: string, keyId: string, t: Threads): void {
    const store = this.store(project);
    const byKey = (store[keyId] ??= {});
    const at = this.now().toISOString();
    for (const [code, list] of Object.entries(t.byCode)) {
      byKey[code] = { at, seen: Object.fromEntries(list.map((c) => [c.id, c.edited])) };
    }
    this.save(project);
  }
}
