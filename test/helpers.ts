import { writeFileSync } from "node:fs";
import { Audit } from "../src/audit.js";
import { Cache } from "../src/cache.js";
import { CommentThreads } from "../src/comments.js";
import { Confirmations } from "../src/confirmed.js";
import { loadConfig, TokenStore, type Paths } from "../src/config.js";
import { Glossary } from "../src/glossary.js";
import { WorkingLanguage } from "../src/language.js";
import { LocalazyClient, RateLimiter, type FetchLike } from "../src/localazy.js";
import { RestoreFiles } from "../src/restorefiles.js";
import { Service } from "../src/service.js";
import { Snapshots } from "../src/snapshot.js";
import { Writer } from "../src/write.js";

export const noWait = { now: () => Date.now(), sleep: async () => undefined };

export interface FakeProject {
  token: string;
  /** Accepted by the write endpoint. The read token is refused there, as in Localazy. */
  writeToken?: string;
  id: string;
  languages: { id: number; code: string }[];
  /** fileId -> lang -> keys; "<lang>+unapproved" for the fetch with candidates. */
  keys: Record<string, Record<string, unknown[]>>;
  /** Glossary terms as Localazy returns them. */
  glossary?: unknown[];
  /** Translation memory answers by key id. */
  tm?: Record<string, unknown>;
  /** What the download endpoint returns: fileId -> language code -> file content. */
  exports?: Record<string, Record<string, string>>;
  /** Key ids the write endpoint answers with HTTP 200 and result: false. */
  refuse?: string[];
  /** Store writes as suggestions, as Localazy does for a role below reviewer. */
  asSuggestion?: boolean;
  /** Keep the existing version when the written text equals the approved translation, as Localazy does for a string it did not flag. */
  reuseIdentical?: boolean;
  /** Discussion comments: keyId -> language code -> comments. Filled by the fake comment endpoint as well. */
  comments?: Record<string, Record<string, FakeComment[]>>;
  /** Answer every comment request with 404, as if the undocumented endpoint had gone. */
  commentsGone?: boolean;
}

export interface FakeComment {
  id: string;
  userId: string;
  text: string;
  edited: boolean;
  updatedAt: string;
}

interface FakeKey {
  id: string;
  key: string[];
  value: unknown;
  vid: string;
}

/** A stand-in for api.localazy.com that serves from memory and records every request. */
export function fakeLocalazy(projects: FakeProject[]) {
  const requests: string[] = [];
  const bodies: unknown[] = [];
  let version = 7000000000000000000n;
  let commentNo = 0;
  const fetchImpl: FetchLike = async (url, init) => {
    requests.push(`${init.method} ${url}`);
    const token = init.headers.Authorization!.replace("Bearer ", "");
    const p = projects.find((x) => x.token === token || x.writeToken === token);
    if (!p) return { status: 401, text: async () => '{"error":"unauthorized","message":"no"}' };
    const u = new URL(url);
    const one = u.pathname.match(/\/keys\/([^/]+)\/comments\/([^/]+)\/([^/]+)$/);
    if (one && (init.method === "PUT" || init.method === "DELETE")) {
      if (token !== p.writeToken) return { status: 401, text: async () => '{"error":"unauthorized","message":"no"}' };
      const keyId = decodeURIComponent(one[1]!);
      const lang = decodeURIComponent(one[2]!);
      const id = decodeURIComponent(one[3]!);
      const list = p.comments?.[keyId]?.[lang] ?? [];
      const i = list.findIndex((x) => x.id === id);
      if (i < 0) return { status: 404, text: async () => '{"success":false,"code":404,"error":"not_found","message":"no such comment"}' };
      if (init.method === "PUT") {
        const sent = JSON.parse(init.body ?? "{}") as { text?: string };
        bodies.push(sent);
        list[i] = { ...list[i]!, text: sent.text ?? "", edited: true, updatedAt: new Date(1_760_000_000_000 + 999_000).toISOString() };
      } else list.splice(i, 1);
      return { status: 200, text: async () => '{"result":true}' };
    }
    const c = u.pathname.match(/\/keys\/([^/]+)\/comments\/([^/]+)$/);
    if (c) {
      const keyId = decodeURIComponent(c[1]!);
      const lang = decodeURIComponent(c[2]!);
      if (p.commentsGone) return { status: 404, text: async () => '{"success":false,"code":404,"message":"Requested endpoint cannot be found.","error":"not_found"}' };
      if (!p.languages.some((l) => l.code === lang)) return { status: 400, text: async () => '{"success":false,"code":400,"error":"bad_request"}' };
      const threads = ((p.comments ??= {})[keyId] ??= {});
      if (init.method === "POST") {
        if (token !== p.writeToken) return { status: 401, text: async () => '{"error":"unauthorized","message":"no"}' };
        const sent = JSON.parse(init.body ?? "{}") as { text?: string };
        bodies.push(sent);
        commentNo++;
        const id = `_c${commentNo}`;
        (threads[lang] ??= []).push({ id, userId: "_u_token_owner", text: sent.text ?? "", edited: false, updatedAt: new Date(1_760_000_000_000 + commentNo * 1000).toISOString() });
        return { status: 200, text: async () => JSON.stringify({ result: id }) };
      }
      // Localazy lists a thread newest first; the fake keeps it oldest first and reverses on the way out.
      return { status: 200, text: async () => JSON.stringify({ comments: [...(threads[lang] ?? [])].reverse() }) };
    }
    if (init.method === "POST") {
      const w = u.pathname.match(/\/keys\/([^/]+)\/translations\/([^/]+)$/);
      if (!w || token !== p.writeToken) return { status: 401, text: async () => '{"error":"unauthorized","message":"no"}' };
      const keyId = decodeURIComponent(w[1]!);
      const lang = decodeURIComponent(w[2]!);
      const sent = (JSON.parse(init.body ?? "{}") as { value: unknown }).value;
      bodies.push(sent);
      if (p.refuse?.includes(keyId)) return { status: 200, text: async () => '{"result":false,"message":"refused by Localazy"}' };
      // Localazy returns plural classes with an @ prefix when read.
      const stored =
        sent && typeof sent === "object" && !Array.isArray(sent)
          ? Object.fromEntries(Object.entries(sent as Record<string, string>).map(([c, v]) => [`@${c}`, v]))
          : sent;
      for (const file of Object.values(p.keys)) {
        const src = (Object.values(file)[0] as FakeKey[]).find((x) => x.id === keyId);
        if (!src) continue;
        const existing = (file[lang] as FakeKey[] | undefined)?.find((x) => x.id === keyId);
        if (p.reuseIdentical && existing && JSON.stringify(existing.value) === JSON.stringify(stored)) {
          return { status: 200, text: async () => `{"result":true,"versionId":"_a${existing.vid.replace(/^-/, "")}"}` };
        }
        version += 1n;
        const fresh = { ...src, value: stored, vid: `${version}` };
        const put = (name: string) => {
          const list = (file[name] ??= []) as FakeKey[];
          const i = list.findIndex((x) => x.id === keyId);
          if (i >= 0) list[i] = fresh;
          else list.push(fresh);
        };
        if (!file[`${lang}+unapproved`]) file[`${lang}+unapproved`] = [...(file[lang] ?? [])];
        put(`${lang}+unapproved`);
        if (!p.asSuggestion) put(lang);
        return { status: 200, text: async () => `{"result":true,"versionId":"_a${version}"}` };
      }
      return { status: 401, text: async () => '{"error":"unauthorized","message":"no"}' };
    }
    if (u.pathname === "/projects") {
      const body = [
        {
          id: p.id,
          slug: p.id,
          name: p.id,
          role: "owner",
          type: "public",
          sourceLanguage: 1,
          languages: p.languages.map((l) => ({ ...l, name: l.code, active: 0, review: 0, current: 0, translated: 0, sourceChanged: 0, needImprovement: 0 })),
        },
      ];
      return { status: 200, text: async () => JSON.stringify(body) };
    }
    if (u.pathname.endsWith("/suggestions/tm")) {
      const id = decodeURIComponent(u.pathname.split("/").at(-3)!);
      return { status: 200, text: async () => JSON.stringify(p.tm?.[id] ?? { enabled: true, items: [] }) };
    }
    if (u.pathname.endsWith("/glossary")) {
      return { status: 200, text: async () => JSON.stringify({ glossaries: p.glossary ?? [] }) };
    }
    if (u.pathname.endsWith("/files")) {
      const files = Object.keys(p.keys).map((id) => ({ id, name: `${id}.json`, type: "json" }));
      return { status: 200, text: async () => JSON.stringify(files) };
    }
    const d = u.pathname.match(/\/files\/([^/]+)\/download\/([^/]+)$/);
    if (d) {
      const text = p.exports?.[d[1]!]?.[decodeURIComponent(d[2]!)];
      return text === undefined ? { status: 404, text: async () => '{"error":"not_found","message":"no such file"}' } : { status: 200, text: async () => text };
    }
    const m = u.pathname.match(/\/files\/([^/]+)\/keys\/([^/]+)$/);
    if (m) {
      const lang = decodeURIComponent(m[2]!) + (u.searchParams.get("unapproved") === "true" ? "+unapproved" : "");
      const list = p.keys[m[1]!]?.[lang] ?? p.keys[m[1]!]?.[lang.replace("+unapproved", "")] ?? [];
      // vid is written as a bare 64-bit number, as Localazy does.
      const body = JSON.stringify({ keys: list }).replace(/"(vid|event)":"(-?\d+)"/g, '"$1":$2');
      return { status: 200, text: async () => body };
    }
    return { status: 404, text: async () => "{}" };
  };
  return { fetchImpl, requests, bodies };
}

export const k = (id: string, key: string[], value: unknown, vid: string, extra: Record<string, unknown> = {}) => ({
  id,
  key,
  value,
  vid,
  hidden: false,
  deprecated: -1,
  limit: -1,
  comment: "",
  ...extra,
});

/** The whole server without the MCP transport, against the fake Localazy. */
export function setup(paths: Paths, config: unknown, tokens: unknown, projects: FakeProject[], now: () => Date = () => new Date(), session = "test-session") {
  writeFileSync(paths.configFile, JSON.stringify(config));
  writeFileSync(paths.tokensFile, JSON.stringify(tokens));
  const cfg = loadConfig(paths);
  const store = new TokenStore(paths, {});
  const fake = fakeLocalazy(projects);
  let service!: Service;
  const client = new LocalazyClient({
    limiter: new RateLimiter(1000, 100000, noWait),
    fetch: fake.fetchImpl,
    clock: noWait,
    onRequest: () => service.countRequest(),
  });
  const cache = new Cache(cfg, paths, store, client, now);
  const language = new WorkingLanguage((lang) => service.checkLanguage(lang));
  service = new Service(cfg, store, cache, language, now);
  const audit = new Audit(paths.auditDir, cfg.backupDir, now);
  const snapshots = new Snapshots(paths.snapshotDir, cfg.snapshotDays, cfg.backupDir, now);
  const writer = new Writer(cfg, store, cache, client, language, audit, snapshots, session, now);
  service.writeBlock = (p) => writer.writeBlock(p);
  const glossary = new Glossary(cfg, paths, store, cache, now);
  service.glossary = glossary;
  writer.glossary = glossary;
  const confirmations = new Confirmations(paths.confirmedDir, now);
  service.confirmations = confirmations;
  writer.confirmations = confirmations;
  const comments = new CommentThreads(cache, client, (p) => store.forReading(p), paths.commentsDir, now);
  service.comments = comments;
  writer.comments = comments;
  // Not attached to the service or the writer: a test that wants restore files attaches them.
  const restoreFiles = new RestoreFiles(paths.restoreDir, cfg.snapshotDays, cfg.backupDir, cache, client, store, now);
  return { service, cache, language, writer, audit, snapshots, restoreFiles, requests: fake.requests, bodies: fake.bodies };
}
