import { redact } from "./config.js";
import type { Comment, FileInfo, ProjectInfo, RawKey } from "./types.js";

const BASE_URL = "https://api.localazy.com";

export interface Clock {
  now(): number;
  sleep(ms: number): Promise<void>;
}

export const systemClock: Clock = {
  now: () => Date.now(),
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
};

/**
 * One limiter for every request of every project and token. Localazy allows 10 per second and
 * 100 per minute "in total"; the defaults (4 and 80) leave a margin and still let a first
 * load of all projects, about 70 requests, finish without waiting for the next minute.
 */
export class RateLimiter {
  private stamps: number[] = [];
  private chain: Promise<void> = Promise.resolve();

  constructor(
    private readonly perSecond: number,
    private readonly perMinute: number,
    private readonly clock: Clock = systemClock,
  ) {}

  /** Resolves when the caller may send one request. Calls are served in order. */
  acquire(): Promise<void> {
    const next = this.chain.then(() => this.waitTurn());
    this.chain = next.catch(() => undefined);
    return next;
  }

  private async waitTurn(): Promise<void> {
    for (;;) {
      const now = this.clock.now();
      this.stamps = this.stamps.filter((t) => now - t < 60_000);
      const lastSecond = this.stamps.filter((t) => now - t < 1_000);
      let wait = 0;
      if (this.stamps.length >= this.perMinute) {
        wait = Math.max(wait, 60_000 - (now - this.stamps[this.stamps.length - this.perMinute]!));
      }
      if (lastSecond.length >= this.perSecond) {
        wait = Math.max(wait, 1_000 - (now - lastSecond[lastSecond.length - this.perSecond]!));
      }
      if (wait <= 0) {
        this.stamps.push(now);
        return;
      }
      await this.clock.sleep(wait + 1);
    }
  }
}

export class LocalazyError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code?: string,
  ) {
    super(message);
    this.name = "LocalazyError";
  }
}

/**
 * `vid` is a 64-bit integer, beyond what a JavaScript number holds exactly. Quote it before
 * parsing so it survives as a string.
 */
export function parseLossless(text: string): unknown {
  return JSON.parse(text.replace(/("(?:vid|event)"\s*:\s*)(-?\d+)/g, '$1"$2"'));
}

export type FetchLike = (url: string, init: { method: string; headers: Record<string, string>; body?: string }) => Promise<{
  status: number;
  text(): Promise<string>;
}>;

/** The only methods the client sends. DELETE and PUT exist for the server's own comments alone. */
type Method = "GET" | "POST" | "PUT" | "DELETE";

export interface ClientOptions {
  limiter: RateLimiter;
  fetch?: FetchLike;
  clock?: Clock;
  /** Every token the server knows, for redacting error text. */
  knownTokens?: () => string[];
  /** Called once per request sent, for the "requests used" figures. */
  onRequest?: () => void;
}

export interface KeyQuery {
  extraInfo?: boolean;
  deprecated?: boolean;
  unapproved?: boolean;
}

export interface TmResult {
  enabled?: boolean;
  errors?: Record<string, string>;
  items?: { source?: string; suggestions?: { value?: unknown; phraseId?: string; project?: { name?: string; url?: string } }[] }[];
}

export interface WriteResult {
  ok: boolean;
  versionId?: string;
  message?: string;
}

/** The Localazy API: read endpoints (GET), the POSTs that write a translation or a comment, and the edit and delete of a comment. */
export class LocalazyClient {
  private readonly fetchImpl: FetchLike;
  private readonly clock: Clock;

  constructor(private readonly opts: ClientOptions) {
    this.fetchImpl = opts.fetch ?? ((url, init) => fetch(url, init));
    this.clock = opts.clock ?? systemClock;
  }

  private clean(text: string): string {
    return redact(text, this.opts.knownTokens?.() ?? []);
  }

  private get(token: string, path: string): Promise<unknown> {
    return this.request("GET", token, path);
  }

  private async request(method: Method, token: string, path: string, body?: string): Promise<unknown> {
    const text = await this.requestText(method, token, path, body);
    try {
      return parseLossless(text);
    } catch {
      throw new LocalazyError("Localazy returned a response that is not valid JSON", 200);
    }
  }

  private async requestText(method: Method, token: string, path: string, body?: string): Promise<string> {
    const maxAttempts = 4;
    const requestBody = body;
    for (let attempt = 1; ; attempt++) {
      await this.opts.limiter.acquire();
      this.opts.onRequest?.();
      let status: number;
      let body: string;
      try {
        const res = await this.fetchImpl(BASE_URL + path, {
          method,
          headers: {
            Authorization: `Bearer ${token}`,
            "User-Agent": "localazy-mcp",
            ...(requestBody !== undefined ? { "Content-Type": "application/json" } : {}),
          },
          ...(requestBody !== undefined ? { body: requestBody } : {}),
        });
        status = res.status;
        body = await res.text();
      } catch (err) {
        if (attempt < maxAttempts) {
          await this.clock.sleep(1_000 * attempt);
          continue;
        }
        throw new LocalazyError(this.clean(`Network error calling Localazy: ${(err as Error).message}`), 0);
      }
      // An import running in Localazy blocks writes for a moment; the docs say to retry.
      const busy = status === 400 && body.includes("import_in_progress");
      if (status === 429 || status >= 500 || busy) {
        if (attempt < maxAttempts) {
          await this.clock.sleep(status === 429 ? 15_000 * attempt : 2_000 * attempt);
          continue;
        }
      }
      if (status !== 200) {
        let code: string | undefined;
        let message = body.slice(0, 300);
        try {
          const parsed = JSON.parse(body) as { error?: string; message?: string };
          code = parsed.error;
          message = parsed.message ?? parsed.error ?? message;
        } catch {
          // keep the raw text
        }
        const hint =
          status === 401 ? " (token invalid, lacking the needed scope, or the item is not in this project)" : "";
        throw new LocalazyError(this.clean(`Localazy answered ${status}: ${message}${hint}`), status, code);
      }
      return body;
    }
  }

  /** One file in one language, in the file's own format, exactly as Localazy exports it. Read-only. */
  downloadFile(token: string, projectId: string, fileId: string, lang: string): Promise<string> {
    const path = `/projects/${encodeURIComponent(projectId)}/files/${encodeURIComponent(fileId)}/download/${encodeURIComponent(lang)}`;
    return this.requestText("GET", token, path);
  }

  /** A project token sees exactly one project. */
  async getProject(token: string): Promise<ProjectInfo> {
    const list = (await this.get(token, "/projects?languages=true")) as ProjectInfo[];
    if (!Array.isArray(list) || list.length === 0) {
      throw new LocalazyError("The token does not give access to any project", 200);
    }
    return list[0]!;
  }

  async listFiles(token: string, projectId: string): Promise<FileInfo[]> {
    return (await this.get(token, `/projects/${encodeURIComponent(projectId)}/files`)) as FileInfo[];
  }

  /** All keys of one file in one language, following `next` until it is absent. */
  async listKeys(
    token: string,
    projectId: string,
    fileId: string,
    lang: string,
    query: KeyQuery = {},
  ): Promise<{ keys: RawKey[]; pages: number }> {
    const keys: RawKey[] = [];
    let next: string | undefined;
    let pages = 0;
    do {
      const params = new URLSearchParams({ limit: "1000", event: "true" });
      if (query.extraInfo) params.set("extra_info", "true");
      if (query.deprecated) params.set("deprecated", "true");
      if (query.unapproved) params.set("unapproved", "true");
      if (next) params.set("next", next);
      const path = `/projects/${encodeURIComponent(projectId)}/files/${encodeURIComponent(fileId)}/keys/${encodeURIComponent(lang)}?${params}`;
      const page = (await this.get(token, path)) as { keys?: RawKey[]; next?: string };
      keys.push(...(page.keys ?? []));
      next = page.next || undefined;
      pages++;
    } while (next);
    return { keys, pages };
  }

  /**
   * Write one translation. `value` is already in write shape (plural classes without `@`).
   * Localazy can refuse with HTTP 200 and `result: false`; that is reported as `ok: false`.
   * Sending the same value again is harmless (Localazy reuses the version), so retries are safe.
   */
  async submitTranslation(token: string, projectId: string, keyId: string, lang: string, value: unknown): Promise<WriteResult> {
    const path = `/projects/${encodeURIComponent(projectId)}/keys/${encodeURIComponent(keyId)}/translations/${encodeURIComponent(lang)}`;
    const res = (await this.request("POST", token, path, JSON.stringify({ value }))) as {
      result?: boolean;
      versionId?: string;
      message?: string;
    };
    return { ok: res?.result === true, versionId: res?.versionId, message: res?.message };
  }

  /**
   * Translation memory suggestions for one key: translations of the same or similar text elsewhere
   * in the organisation's projects. Free, read-only. (The machine and AI suggestion endpoints are
   * deliberately not used; the AI one spends credits.)
   */
  async getTmSuggestions(token: string, projectId: string, keyId: string, to: string): Promise<TmResult> {
    const path = `/projects/${encodeURIComponent(projectId)}/keys/${encodeURIComponent(keyId)}/suggestions/tm?to=${encodeURIComponent(to)}`;
    return (await this.get(token, path)) as TmResult;
  }

  async getGlossary(token: string, projectId: string): Promise<unknown> {
    return this.get(token, `/projects/${encodeURIComponent(projectId)}/glossary`);
  }

  private commentsPath(projectId: string, keyId: string, lang: string): string {
    return `/projects/${encodeURIComponent(projectId)}/keys/${encodeURIComponent(keyId)}/comments/${encodeURIComponent(lang)}`;
  }

  /**
   * The discussion comments of one key in one language, as Localazy's editor shows them under
   * the key's Comments tab, oldest first. The endpoint is not in Localazy's API reference; it was
   * found by trying and may change without notice. One request per key and language.
   *
   * Localazy returns the thread newest first (seen in the sandbox: a new comment comes first, and
   * an edit does not move a comment). The list is reversed here so that the last element is the
   * newest, which is what "the last comment of the thread" means everywhere in this server.
   */
  async listComments(token: string, projectId: string, keyId: string, lang: string): Promise<Comment[]> {
    const res = (await this.get(token, this.commentsPath(projectId, keyId, lang))) as { comments?: Comment[] };
    return Array.isArray(res?.comments) ? [...res.comments].reverse() : [];
  }

  /** Add one comment to a key's thread in one language. Returns the new comment's id. Same undocumented endpoint as listComments. */
  async addComment(token: string, projectId: string, keyId: string, lang: string, text: string): Promise<string> {
    const res = (await this.request("POST", token, this.commentsPath(projectId, keyId, lang), JSON.stringify({ text }))) as { result?: unknown };
    if (typeof res?.result !== "string" || !res.result) {
      throw new LocalazyError(`Localazy did not return a comment id (answer: ${JSON.stringify(res).slice(0, 200)})`, 200);
    }
    return res.result;
  }

  private async expectTrue(method: Method, token: string, path: string, body?: string, what = "request"): Promise<void> {
    const res = (await this.request(method, token, path, body)) as { result?: unknown };
    if (res?.result !== true) throw new LocalazyError(`Localazy did not confirm the ${what} (answer: ${JSON.stringify(res).slice(0, 200)})`, 200);
  }

  /** Change the text of one comment. The server only calls this for a comment it posted itself. */
  editComment(token: string, projectId: string, keyId: string, lang: string, commentId: string, text: string): Promise<void> {
    return this.expectTrue("PUT", token, `${this.commentsPath(projectId, keyId, lang)}/${encodeURIComponent(commentId)}`, JSON.stringify({ text }), "edit");
  }

  /** Remove one comment. The server only calls this for a comment it posted itself. */
  deleteComment(token: string, projectId: string, keyId: string, lang: string, commentId: string): Promise<void> {
    return this.expectTrue("DELETE", token, `${this.commentsPath(projectId, keyId, lang)}/${encodeURIComponent(commentId)}`, undefined, "deletion");
  }
}
