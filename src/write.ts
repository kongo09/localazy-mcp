import { createHash } from "node:crypto";
import { isCommentKind, type Audit, type AuditLine, type WriteKind } from "./audit.js";
import type { Cache } from "./cache.js";
import { CommentThreads, threadsView, type Threads } from "./comments.js";
import type { Config, TokenStore } from "./config.js";
import type { Confirmations } from "./confirmed.js";
import type { Glossary } from "./glossary.js";
import { normalise } from "./consistency.js";
import { toLocalazyWrite, valuesEqual } from "./keys.js";
import type { Confirm, WorkingLanguage } from "./language.js";
import { keyOrLink } from "./links.js";
import type { LocalazyClient } from "./localazy.js";
import type { RestoreFiles } from "./restorefiles.js";
import type { Snapshots } from "./snapshot.js";
import type { Entry, Value } from "./types.js";
import { validate, WARNING_CODES, type Finding } from "./validate.js";

/** Hard ceiling for one call; the configured `batchSize` (default 5) is what applies. */
export const MAX_ITEMS = 25;
export const MAX_RESTORE_ITEMS = 200;
/** A write re-reads the language from Localazy unless that was done this recently. */
const LIVE_MAX_AGE_MS = 2 * 60_000;
/** How long a dry run stays valid for the real call. */
const DRY_RUN_VALID_MS = 30 * 60_000;

/**
 * One string to write. Claude Desktop's approval prompt lists the fields of an item in
 * alphabetical order and shows an empty one as a dash, so the names are chosen to sort into
 * reading order (key, English, existing text, new text, note, then the rare ones), short, because the prompt repeats them for every string, and fields
 * without content are left out.
 */
export interface SubmitItem {
  code_key: string;
  /** The English source text the caller read. Must equal what Localazy has. */
  english: Value;
  /** The approved translation the caller read. Left out (or null) if there was none. */
  existing?: Value | null;
  new: Value;
  /**
   * Write the approved translation again, unchanged, as confirmation that it still fits after
   * the English changed. Only for a string in the source_changed state; `new` must equal the
   * approved translation. The new version clears Localazy's "source changed" state.
   */
  confirm_unchanged?: boolean;
  note?: string;
  warnings_accepted?: string[];
  warnings_reason?: string;
  which_file?: string;
}

export type RestoreSource = { session: string } | { since: string } | { snapshot: string; keys?: string[] };

/** The call is refused as a whole and nothing was written. `details` says why, per item. */
export class Rejection extends Error {
  constructor(
    message: string,
    readonly details: Record<string, unknown> = {},
  ) {
    super(message);
    this.name = "Rejection";
  }
}

type Action = "new" | "change" | "approve" | "unchanged" | "confirm" | "restore";

interface Planned {
  entry: Entry;
  value: Value;
  action: Action;
  warnings: Finding[];
  notes: string[];
  accepted: string[];
  reason?: string;
  note?: string;
}

function live(e: Entry): boolean {
  return !e.hidden && !e.deprecated;
}

function matchesFile(e: Entry, file: string | undefined): boolean {
  return file === undefined || e.file === file || e.file.endsWith(`/${file}`) || e.fileId === file;
}

/** Whether `given` is the English of a string, or one of its forms, up to spacing. */
function sourceMatches(source: Value, given: string): boolean {
  const squeeze = (s: string) => s.replace(/\s+/g, " ").trim();
  const forms = typeof source === "string" ? [source] : Array.isArray(source) ? source : Object.values(source);
  const g = squeeze(given);
  return g !== "" && forms.some((f) => squeeze(f) === g);
}

/** The English of a string for a prompt: the text, or its forms one per line. */
function sourceForPrompt(source: Value): string {
  if (typeof source === "string") return source;
  if (Array.isArray(source)) return source.join("\n");
  return Object.entries(source).map(([k, v]) => `${k}: ${v}`).join("\n");
}

/** Key, file, English and current translation of a string, for an approval prompt. */
function where(e: Entry): string {
  const translation = e.current ? sourceForPrompt(e.current.value) : "(none)";
  return `Key: ${e.key}\nFile: ${e.file}\nEnglish: ${sourceForPrompt(e.source)}\nTranslation: ${translation}`;
}

function matchesKey(e: Entry, key: string): boolean {
  const k = keyOrLink(key);
  return e.key === k || e.keyId === k || [".", "|", "_", "/"].some((j) => e.path.join(j) === k);
}

/**
 * The only code path that changes anything in Localazy. submit_translations and
 * restore_translations both end in `execute`: fresh read, snapshot, audit line, one POST per
 * string, verification by reading back.
 */
export class Writer {
  private dryRuns = new Map<string, number>();
  /** Set when the server is wired up; without it no glossary check runs. */
  glossary?: Glossary;
  /** Set when the server is wired up: files for a manual upload, made before the first write. */
  restoreFiles?: RestoreFiles;
  /** Set when the server is wired up: records confirmations that Localazy keeps no trace of. */
  confirmations?: Confirmations;
  /** Set when the server is wired up: the discussion comments of keys, needed for add_comment. */
  comments?: CommentThreads;

  constructor(
    private readonly config: Config,
    private readonly tokens: TokenStore,
    private readonly cache: Cache,
    private readonly client: LocalazyClient,
    private readonly language: WorkingLanguage,
    private readonly audit: Audit,
    private readonly snapshots: Snapshots,
    readonly session: string,
    private readonly now: () => Date = () => new Date(),
  ) {}

  /** Why a project cannot be written to, or undefined if it can. */
  writeBlock(project: string): string | undefined {
    const cfg = this.config.projects[project];
    if (!cfg) return `Unknown project "${project}"`;
    if (this.config.readOnly) return "the server is in read-only mode (readOnly in the config)";
    if (!cfg.writable) return `writes are not enabled for "${project}" (writable in the config)`;
    if (!this.tokens.has(project, "write")) return `no write token is stored for "${project}"`;
    return undefined;
  }

  /** Checks that come before anything else, then a fresh view of the project. */
  private async open(project: string, lang: string): Promise<{ entries: Entry[]; code: string }> {
    const working = this.language.require();
    if (lang !== working) {
      throw new Rejection(`The working language is "${working}", this call names "${lang}". Nothing was written.`);
    }
    if (project === "all") throw new Rejection('A write goes to one project. Name the project; "all" is not accepted.');
    this.cache.projectConfig(project);
    const block = this.writeBlock(project);
    if (block) throw new Rejection(`Cannot write to "${project}": ${block}.`);
    await this.cache.prepare();
    const code = this.cache.languageInfo(project, lang).code;
    await this.cache.ensure(project, lang, LIVE_MAX_AGE_MS);
    await this.glossary?.ensure(); // a glossary that cannot be read does not stop a write
    return { entries: this.cache.entries(project, lang), code };
  }

  private fingerprint(kind: WriteKind, project: string, lang: string, plan: Planned[]): string {
    const body = plan.map((p) => [p.entry.keyId, p.value, p.entry.current?.value ?? null, p.accepted, p.reason ?? ""]);
    return createHash("sha256").update(JSON.stringify([kind, project, lang, body])).digest("hex");
  }

  private rememberDryRun(print: string): void {
    const now = this.now().getTime();
    for (const [k, at] of this.dryRuns) if (now - at > DRY_RUN_VALID_MS) this.dryRuns.delete(k);
    this.dryRuns.set(print, now);
  }

  private requireDryRun(print: string, how: string): void {
    const at = this.dryRuns.get(print);
    if (at === undefined || this.now().getTime() - at > DRY_RUN_VALID_MS) {
      throw new Rejection(`These exact changes have not been previewed in this session (or Localazy changed since). ${how} Nothing was written.`);
    }
  }

  /** Other strings with the same English whose approved translation differs from the proposed one. */
  private sameEnglishElsewhere(entry: Entry, value: Value, lang: string): string | undefined {
    if (typeof entry.source !== "string" || typeof value !== "string") return undefined;
    const s = normalise(entry.source);
    if (s === "" || s === "{}") return undefined;
    const mine = normalise(value);
    const found = new Set<string>();
    for (const p of this.cache.projectNames()) {
      let entries: Entry[];
      try {
        entries = this.cache.entries(p, lang);
      } catch {
        continue; // not cached for this language; consistency tools cover it
      }
      for (const e of entries) {
        if (e === entry || !live(e) || typeof e.source !== "string" || !e.current || typeof e.current.value !== "string") continue;
        if (normalise(e.source) === s && normalise(e.current.value) !== mine) found.add(`${e.project}: ${e.key} = "${e.current.value}"`);
      }
    }
    const hits = [...found];
    if (hits.length === 0) return undefined;
    const more = hits.length > 5 ? ` and ${hits.length - 5} more` : "";
    return `The same English is translated differently in ${hits.slice(0, 5).join("; ")}${more}`;
  }

  private preview(p: Planned): Record<string, unknown> {
    return {
      key: p.entry.key,
      file: p.entry.file,
      action: p.action,
      source: p.entry.source,
      note_for_translators: p.entry.comment || undefined,
      character_limit: p.entry.limit ?? undefined,
      current: p.entry.current?.value ?? null,
      waiting_for_approval: p.entry.candidate?.value,
      proposed: p.value,
      warnings: p.warnings.length ? p.warnings : undefined,
      accepted_warnings: p.accepted.length ? p.accepted : undefined,
      reason: p.reason,
      notes: p.notes.length ? p.notes : undefined,
    };
  }

  /**
   * The preview items with each string's discussion comments, new ones flagged, which count as
   * shown from then on. Two requests per string; a thread that cannot be read is noted, not fatal.
   */
  private async withComments(project: string, lang: string, plan: Planned[]): Promise<{ items: Record<string, unknown>[]; commentsNew: number; problems: string[] }> {
    const threads = this.comments;
    const problems: string[] = [];
    let commentsNew = 0;
    const items = await Promise.all(
      plan.map(async (p) => {
        const item = this.preview(p);
        if (!threads) return item;
        try {
          const t = await threads.fetch(project, p.entry, lang);
          const news = threads.news(project, p.entry.keyId, t);
          if (news.total) {
            item.comments = threadsView(t, threads.seen(project, p.entry.keyId, t));
            if (news.unseenTotal) item.comments_new = news.unseenTotal;
            commentsNew += news.unseenTotal;
          }
          threads.markSeen(project, p.entry.keyId, t);
        } catch (err) {
          problems.push(`The comments of ${p.entry.key} could not be read: ${(err as Error).message}`);
        }
        return item;
      }),
    );
    return { items, commentsNew, problems };
  }

  async submit(project: string, lang: string, items: SubmitItem[], dryRun: boolean): Promise<unknown> {
    if (items.length === 0) throw new Rejection("No items given.");
    const most = Math.min(this.config.batchSize, MAX_ITEMS);
    if (items.length > most) throw new Rejection(`At most ${most} items per call; this call has ${items.length}. Split it into several calls.`);
    const { entries, code } = await this.open(project, lang);
    const cfg = this.config.projects[project]!;

    // 1. Every key must resolve to exactly one string.
    const unresolved: Record<string, unknown>[] = [];
    const resolved: { item: SubmitItem; entry: Entry }[] = [];
    const seen = new Set<string>();
    for (const item of items) {
      const hits = entries.filter((e) => matchesKey(e, item.code_key) && matchesFile(e, item.which_file));
      if (hits.length === 0) unresolved.push({ key: item.code_key, file: item.which_file, problem: "not found in this project" });
      else if (hits.length > 1) unresolved.push({ key: item.code_key, problem: "found in several files; give which_file", files: hits.map((e) => e.file) });
      else if (seen.has(hits[0]!.keyId)) unresolved.push({ key: item.code_key, problem: "listed twice in this call" });
      else {
        seen.add(hits[0]!.keyId);
        resolved.push({ item, entry: hits[0]! });
      }
    }
    if (unresolved.length) throw new Rejection("Some keys could not be resolved. Nothing was written.", { unresolved });

    // 2. What the caller read must still be what Localazy has.
    const otherEnglish = resolved
      .filter(({ item, entry }) => !valuesEqual(item.english, entry.source))
      .map(({ item, entry }) => ({ key: entry.key, english: item.english, english_in_localazy: entry.source }));
    if (otherEnglish.length) {
      throw new Rejection(
        "english does not match the source text in Localazy: the source changed since it was read, or it was not copied exactly. " +
          "Read the strings again and resend. Nothing was written.",
        { changed: otherEnglish },
      );
    }
    const stale = resolved
      .filter(({ item, entry }) => {
        const liveValue = entry.current?.value ?? null;
        const read = item.existing ?? null;
        return read === null || liveValue === null ? read !== liveValue : !valuesEqual(read, liveValue);
      })
      .map(({ item, entry }) => ({
        key: entry.key,
        existing: item.existing ?? null,
        current_in_localazy: entry.current?.value ?? null,
        waiting_for_approval: entry.candidate?.value,
      }));
    if (stale.length) {
      throw new Rejection(
        "existing does not match what Localazy has now: the string changed since it was read, or it was not read (leave the field out only for a string without a translation). " +
          "Look at the current values, decide again, and resend. Nothing was written.",
        { changed: stale },
      );
    }

    // 3. Validation. Hard failures and unacknowledged warnings reject the whole call.
    const plan: Planned[] = [];
    const failed: Record<string, unknown>[] = [];
    for (const { item, entry } of resolved) {
      const p: Planned = { entry, value: item.new, action: "change", warnings: [], notes: [], accepted: item.warnings_accepted ?? [], reason: item.warnings_reason, note: item.note };
      const errors: Finding[] = [];
      if (entry.hidden) errors.push({ code: "hidden", message: "The key is hidden in Localazy" });
      if (entry.deprecated) errors.push({ code: "deprecated", message: "The key is deprecated" });

      if (entry.candidate && valuesEqual(entry.candidate.value, item.new)) p.action = "approve";
      else if (entry.current && valuesEqual(entry.current.value, item.new)) p.action = item.confirm_unchanged ? "confirm" : "unchanged";
      else if (!entry.current) p.action = "new";

      if (item.confirm_unchanged && p.action !== "confirm") {
        errors.push({ code: "confirm_unchanged", message: "confirm_unchanged needs new to equal the approved translation exactly" });
      } else if (p.action === "confirm" && !entry.sourceChanged) {
        errors.push({ code: "confirm_unchanged", message: "confirm_unchanged is only for a string whose English changed after the translation was written (source_changed)" });
      }

      if (p.action === "unchanged") {
        if (entry.candidate) p.notes.push("Identical to the approved translation. The translation waiting for approval stays waiting.");
        if (p.accepted.length) errors.push({ code: "warnings_accepted", message: "warnings_accepted given for an item that changes nothing" });
        if (entry.sourceChanged) {
          p.notes.push(
            "The English changed after this translation was written. If the user confirms that the translation still fits, resend with confirm_unchanged: true: " +
              "the translation is then written again, which settles the string.",
          );
        }
      } else {
        const r = validate(entry.source, item.new, { lang: code, limit: entry.limit, icuPlurals: cfg.icuPlurals, glossary: this.glossary?.effective(project, lang) });
        errors.push(...r.errors);
        p.warnings = r.warnings;
        p.notes.push(...r.notes.map((n) => n.message));
        const raised = new Set(r.warnings.map((w) => w.code));
        const accepted = new Set(p.accepted);
        for (const c of accepted) {
          if (!(WARNING_CODES as readonly string[]).includes(c)) errors.push({ code: "warnings_accepted", message: `"${c}" is not a warning code` });
          else if (!raised.has(c)) errors.push({ code: "warnings_accepted", message: `"${c}" is accepted but this item does not raise it` });
        }
        const open = [...raised].filter((c) => !accepted.has(c));
        if (open.length) {
          errors.push({
            code: "warnings_not_accepted",
            message: `Warnings the user has not accepted: ${open.join(", ")}. Fix the text, or ask the user; if they accept, resend with warnings_accepted naming exactly these codes and warnings_reason`,
          });
        }
        if (accepted.size > 0 && !(item.warnings_reason ?? "").trim()) errors.push({ code: "reason_missing", message: "warnings_accepted needs a reason in warnings_reason" });
        if (entry.candidate && p.action !== "approve") p.notes.push("A translation from someone else is waiting for approval; this write supersedes it.");
        if (p.action === "approve") p.notes.push("Approves the waiting translation as it is. The approved version carries the token owner's name.");
        if (p.action === "confirm") {
          p.notes.push(
            "Writes the existing translation again, checked against the new English, as confirmation. For a string Localazy flagged itself this makes a new version and clears its state; " +
              "for any other string Localazy keeps the old version and this server records the confirmation instead.",
          );
        }
        const elsewhere = this.sameEnglishElsewhere(entry, item.new, lang);
        if (elsewhere) p.notes.push(elsewhere);
      }
      if (errors.length) failed.push({ ...this.preview(p), errors });
      plan.push(p);
    }
    if (failed.length) {
      throw new Rejection(`${failed.length} of ${items.length} items did not pass validation. Nothing was written.`, { failed });
    }

    const print = this.fingerprint("submit", project, lang, plan);
    const toWrite = plan.filter((p) => p.action !== "unchanged");
    const today = this.audit.writesToday();
    const capNote = `${today} of ${this.config.maxWritesPerDay} writes used today`;
    if (dryRun) {
      this.rememberDryRun(print);
      const { items, commentsNew, problems } = await this.withComments(project, lang, plan);
      return {
        working_language: lang,
        dry_run: true,
        nothing_written: true,
        project,
        language_code: code,
        would_write: toWrite.length,
        daily_cap: capNote,
        comments_new: commentsNew || undefined,
        items,
        problems: problems.length ? problems : undefined,
        next:
          (commentsNew ? "Some strings carry comments this server has not shown before (new_since_last_look): show them to the user, they may change the wording. " : "") +
          "Show the user these changes. After they agree, call submit_translations with the same project, lang and strings.",
      };
    }
    this.requireDryRun(print, "Call preview_translations with the same project, lang and strings first, show the user what it lists, then call submit_translations again unchanged.");
    if (today + toWrite.length > this.config.maxWritesPerDay) {
      throw new Rejection(
        `The daily write cap would be exceeded: ${capNote}, this call would add ${toWrite.length}. Nothing was written. ` +
          "The cap is maxWritesPerDay in the server's config; only the user can change it.",
      );
    }
    this.dryRuns.delete(print);
    return this.execute("submit", project, lang, code, plan, entries);
  }

  async restore(project: string, lang: string, source: RestoreSource, dryRun: boolean): Promise<unknown> {
    const { entries, code } = await this.open(project, lang);
    const byId = new Map(entries.map((e) => [e.keyId, e]));
    const plan: Planned[] = [];
    const skipped: Record<string, unknown>[] = [];
    const manual: Record<string, unknown>[] = [];
    let from: string;

    const consider = (keyId: string, key: string, target: Value | null, mustEqual: Value | undefined, hadCandidate: boolean) => {
      const entry = byId.get(keyId);
      if (!entry) return void skipped.push({ key, reason: "the key no longer exists in Localazy" });
      const liveValue = entry.current?.value ?? null;
      if (target !== null && liveValue !== null && valuesEqual(liveValue, target)) return; // already as it was
      if (mustEqual !== undefined && (liveValue === null || !valuesEqual(liveValue, mustEqual))) {
        return void skipped.push({ key: entry.key, reason: "changed in Localazy since this server wrote it; left alone", current_in_localazy: liveValue });
      }
      if (target === null) {
        if (liveValue !== null) {
          manual.push({ key: entry.key, file: entry.file, current_in_localazy: liveValue, reason: "had no approved translation before; the API cannot remove one. Delete it in the Localazy editor." });
        }
        return;
      }
      if (!live(entry)) return void skipped.push({ key: entry.key, reason: "the key is hidden or deprecated" });
      const notes: string[] = [];
      if (hadCandidate) notes.push("A translation was waiting for approval before; the API cannot put it back into the waiting state.");
      plan.push({ entry, value: target, action: "restore", warnings: [], notes, accepted: [] });
    };

    if ("snapshot" in source) {
      const snap = this.snapshots.load(project, lang, source.snapshot);
      from = `snapshot taken ${snap.takenAt}`;
      let keys = snap.keys;
      if (source.keys && source.keys.length) {
        const unknown = source.keys.filter((k) => !snap.keys.some((s) => s.key === k || s.keyId === k));
        if (unknown.length) throw new Rejection("Some keys are not in the snapshot. Nothing was written.", { unknown_keys: unknown });
        keys = snap.keys.filter((s) => source.keys!.includes(s.key) || source.keys!.includes(s.keyId));
      }
      for (const s of keys) consider(s.keyId, s.key, s.current?.value ?? null, undefined, s.candidate !== null);
    } else {
      let wanted: (l: AuditLine) => boolean;
      if ("session" in source) {
        const id = source.session === "current" ? this.session : source.session;
        from = `writes of session ${id}`;
        wanted = (l) => l.session === id;
      } else {
        const since = Date.parse(source.since);
        if (Number.isNaN(since)) throw new Rejection(`"${source.since}" is not a date and time. Use ISO 8601, for example 2026-12-11T14:00:00+01:00.`);
        from = `writes since ${new Date(since).toISOString()}`;
        wanted = (l) => Date.parse(l.ts) >= since;
      }
      const lines = this.audit.read().filter((l) => l.phase === "result" && l.ok === true && l.kind === "submit" && l.project === project && l.lang === lang && wanted(l));
      if (lines.length === 0) throw new Rejection(`The audit log has no successful writes for ${project} / ${lang} in the ${from}.`);
      const first = new Map<string, AuditLine>();
      const last = new Map<string, AuditLine>();
      for (const l of lines) {
        if (!first.has(l.keyId)) first.set(l.keyId, l);
        last.set(l.keyId, l);
      }
      for (const [keyId, f] of first) consider(keyId, f.key, f.previous, last.get(keyId)!.value, f.previousState === "pending_review");
    }

    if (plan.length > MAX_RESTORE_ITEMS) {
      throw new Rejection(`This restore would change ${plan.length} strings; at most ${MAX_RESTORE_ITEMS} per call. Narrow it with keys or a later "since".`);
    }
    const cfg = this.config.projects[project]!;
    for (const p of plan) {
      // A restore puts back what was in Localazy, even if today's rules would not accept it as new text.
      const r = validate(p.entry.source, p.value, { lang: code, limit: p.entry.limit, icuPlurals: cfg.icuPlurals });
      for (const f of [...r.errors, ...r.warnings]) p.notes.push(`The restored text does not pass a check (${f.code}): ${f.message}`);
    }
    const report = {
      restore_from: from,
      left_alone: skipped.length ? skipped : undefined,
      to_fix_by_hand_in_localazy: manual.length ? manual : undefined,
    };
    const print = this.fingerprint("restore", project, lang, plan);
    if (dryRun) {
      this.rememberDryRun(print);
      return {
        working_language: lang,
        dry_run: true,
        nothing_written: true,
        project,
        language_code: code,
        would_restore: plan.length,
        ...report,
        items: plan.map((p) => this.preview(p)),
        next: plan.length ? "Show the user these changes. After they agree, repeat the call unchanged with dry_run: false." : "Nothing to restore through the API.",
      };
    }
    if (plan.length === 0) return { working_language: lang, nothing_written: true, project, would_restore: 0, ...report };
    this.requireDryRun(print, "Run it with dry_run: true first, show the user what it would change, then repeat it unchanged with dry_run: false.");
    this.dryRuns.delete(print);
    return { ...((await this.execute("restore", project, lang, code, plan, entries)) as object), ...report };
  }

  /**
   * The common ground of the comment tools: the project must be writable and the language the
   * working one, the key must resolve to one string, and its threads must have been read with
   * get_comments in this session and be unchanged since. Returns the current threads.
   *
   * The key must be given by its name, not by its id or a link, and `source` must repeat its
   * English: where the client's approval prompt shows only the tool's arguments, those two are
   * what lets the user see where the comment goes.
   */
  private async openComment(project: string, lang: string, key: string, source: string | undefined, file: string | undefined, tool: string): Promise<{ entry: Entry; code: string; now: Threads }> {
    const threads = this.comments;
    if (!threads) throw new Rejection("Comments are not available in this build. Nothing was written.");
    const { entries, code } = await this.open(project, lang);
    const hits = entries.filter((e) => matchesKey(e, key) && matchesFile(e, file));
    if (hits.length === 0) throw new Rejection(`"${key}" was not found in "${project}". Nothing was written.`);
    if (hits.length > 1) throw new Rejection(`"${key}" is in several files of "${project}"; give which_file. Nothing was written.`, { files: hits.map((e) => e.file) });
    const entry = hits[0]!;
    if (source === undefined) {
      throw new Rejection(
        `The call has no source, the English of the string. ${tool} requires it, together with the key's name, so that the approval prompt shows which string the comment is for. ` +
          "If source is not among this tool's arguments, the client still holds the tool list from before it was added: tell the user to start a new conversation (or restart the client), then try again. Nothing was written.",
        { key: entry.key, file: entry.file, source: entry.source },
      );
    }
    if (keyOrLink(key) !== key || (key === entry.keyId && key !== entry.key)) {
      throw new Rejection(
        `Give the key by its name, "${entry.key}", not by its id or a link, so the user sees in the approval prompt which string the comment is for. Nothing was written.`,
        { key: entry.key, file: entry.file, source: entry.source },
      );
    }
    if (!sourceMatches(entry.source, source)) {
      throw new Rejection(
        `source does not match the English of "${entry.key}". Repeat the English exactly, so the user sees in the approval prompt which string the comment is for. Nothing was written.`,
        { key: entry.key, file: entry.file, source: entry.source },
      );
    }
    const read = threads.lastRead(project, entry.keyId, code);
    if (read === undefined) {
      throw new Rejection(
        `The comments of "${entry.key}" have not been read in this session (or not in the last 30 minutes). ` +
          `Call get_comments for this key first, show the user the existing comments in both languages, then call ${tool} again. Nothing was written.`,
      );
    }
    const now = await threads.fetch(project, entry, lang, false);
    if (CommentThreads.print(now) !== read) {
      throw new Rejection(
        `The comments of "${entry.key}" changed since they were read. Show the user the current comments, decide again, and resend. Nothing was written.`,
        { comments_now: threadsView(now) },
      );
    }
    return { entry, code, now };
  }

  /** The audit line of the server's own successful post of this comment, if there is one. */
  private ownComment(project: string, lang: string, commentId: string): AuditLine | undefined {
    return this.audit.read().find((l) => l.kind === "comment" && l.phase === "result" && l.ok === true && l.commentId === commentId && l.project === project && l.lang === lang);
  }

  /** Read the threads back after a change. The result counts as shown: the user made the change. */
  private async readBack(project: string, entry: Entry, lang: string, problems: string[]): Promise<{ threads?: Threads; view: Record<string, unknown> | string }> {
    const threads = this.comments!;
    try {
      const t = await threads.fetch(project, entry, lang, false);
      try {
        threads.markSeen(project, entry.keyId, t);
      } catch (err) {
        problems.push(`The record of shown comments could not be written: ${(err as Error).message}`);
      }
      return { threads: t, view: threadsView(t) };
    } catch (err) {
      return { view: `not read back: ${(err as Error).message}` };
    }
  }

  /**
   * Add one comment to one key's thread in the working language. The key's threads must have
   * been read with get_comments in this session and be unchanged; the user is asked through
   * `confirm` before anything is sent.
   */
  async addComment(project: string, lang: string, key: string, source: string | undefined, text: string, confirm: Confirm, file?: string): Promise<unknown> {
    const body = text.trim();
    if (!body) throw new Rejection("The comment is empty. Nothing was written.");
    const { entry, code } = await this.openComment(project, lang, key, source, file, "add_comment");
    const threads = this.comments!;

    const answer = await confirm(
      `Claude wants to add a comment in ${project}, language ${code}, to this string:\n\n${where(entry)}\n\nThe comment:\n\n${body}\n\n` +
        "It is posted in Localazy under the name of the token's owner. This server can edit or delete it only while it is the last comment of its thread. Allow it?",
    );
    if (answer !== "yes") {
      threads.forget(project, entry.keyId, code);
      throw new Rejection(`The user declined the comment on "${entry.key}" (or did not answer in time). Nothing was written. Do not retry unless the user asks again.`);
    }

    const token = this.tokens.get(project, "write")!;
    const projectId = this.cache.localazyId(project);
    const line = {
      session: this.session,
      kind: "comment" as const,
      project,
      lang,
      code,
      file: entry.file,
      keyId: entry.keyId,
      key: entry.key,
      previous: null,
      previousVid: entry.current?.vid ?? null,
      previousState: entry.state,
      value: body,
    };
    try {
      this.audit.append({ ...line, phase: "intent" });
    } catch (err) {
      throw new Rejection(`The audit log could not be written (${(err as Error).message}). Nothing was written.`);
    }
    let commentId: string | undefined;
    let message: string | undefined;
    try {
      commentId = await this.client.addComment(token, projectId, entry.keyId, code, body);
    } catch (err) {
      message = (err as Error).message;
    }
    const problems: string[] = [];
    try {
      this.audit.append({ ...line, phase: "result", ok: commentId !== undefined, commentId, message });
    } catch (err) {
      problems.push(`The result could not be recorded in the audit log: ${(err as Error).message}`);
    }
    const backup = this.audit.backup();
    if (backup) problems.push(backup);
    threads.forget(project, entry.keyId, code);
    if (commentId === undefined) {
      throw new Rejection(`Localazy did not accept the comment: ${message}`, { problems: problems.length ? problems : undefined });
    }

    const after = await this.readBack(project, entry, lang, problems);
    let status = "added";
    if (after.threads && !after.threads.byCode[code]?.some((c) => c.id === commentId)) {
      status = "sent_but_not_confirmed";
      problems.push("Localazy returned a comment id, but reading the thread back does not show the comment.");
    }
    return {
      working_language: lang,
      project,
      language_code: code,
      key: entry.key,
      file: entry.file,
      status,
      comment_id: commentId,
      comments_now: after.view,
      problems: problems.length ? problems : undefined,
    };
  }

  /**
   * Edit or delete one comment. Only a comment this server posted (a successful `comment` line
   * in its audit log), and only while it is the last comment of its thread, so that nobody's
   * reply is left hanging. Same read and confirmation gates as add_comment.
   */
  async changeComment(kind: "edit" | "delete", project: string, lang: string, key: string, source: string | undefined, commentId: string, text: string | undefined, confirm: Confirm, file?: string): Promise<unknown> {
    const tool = kind === "edit" ? "edit_comment" : "delete_comment";
    const body = (text ?? "").trim();
    if (kind === "edit" && !body) throw new Rejection("The new text is empty. Nothing was changed.");
    const { entry, code, now } = await this.openComment(project, lang, key, source, file, tool);
    const threads = this.comments!;

    const own = this.ownComment(project, lang, commentId);
    if (!own) {
      throw new Rejection(
        `Comment ${commentId} was not posted through this server (it is not in the server's audit log as a successful add_comment for ${project} / ${lang}), so it cannot be ${kind === "edit" ? "edited" : "deleted"} here. ` +
          "Comments by other people, and comments posted elsewhere, are changed in the Localazy editor. Nothing was changed.",
      );
    }
    if (own.keyId !== entry.keyId) {
      throw new Rejection(`Comment ${commentId} belongs to "${own.key}", not to "${entry.key}". Nothing was changed.`);
    }
    const thread = now.byCode[code] ?? [];
    const index = thread.findIndex((c) => c.id === commentId);
    if (index < 0) throw new Rejection(`Comment ${commentId} is not in the ${code} thread of "${entry.key}" any more (deleted in Localazy?). Nothing was changed.`);
    const current = thread[index]!;
    if (index !== thread.length - 1) {
      throw new Rejection(
        `Comment ${commentId} is not the last comment of the thread: ${thread.length - 1 - index} comment(s) follow it, and changing it would confuse their readers. ` +
          "Leave it as it is, or add a new comment. Nothing was changed.",
        { comment: current.text, followed_by: thread.slice(index + 1).map((c) => ({ id: c.id, by_user_id: c.userId, text: c.text })) },
      );
    }
    if (kind === "edit" && body === current.text) throw new Rejection("The new text equals the current text. Nothing was changed.");

    const answer = await confirm(
      kind === "edit"
        ? `Claude wants to change its comment in ${project}, language ${code}, on this string:\n\n${where(entry)}\n\nfrom:\n\n${current.text}\n\nto:\n\n${body}\n\nThe comment will show as edited. Allow it?`
        : `Claude wants to delete its comment in ${project}, language ${code}, on this string:\n\n${where(entry)}\n\nThe comment:\n\n${current.text}\n\nIt is the last comment of the thread. Allow it?`,
    );
    if (answer !== "yes") {
      threads.forget(project, entry.keyId, code);
      throw new Rejection(`The user declined the ${kind === "edit" ? "edit" : "deletion"} (or did not answer in time). Nothing was changed. Do not retry unless the user asks again.`);
    }

    const token = this.tokens.get(project, "write")!;
    const projectId = this.cache.localazyId(project);
    const line = {
      session: this.session,
      kind: (kind === "edit" ? "comment_edit" : "comment_delete") as WriteKind,
      project,
      lang,
      code,
      file: entry.file,
      keyId: entry.keyId,
      key: entry.key,
      previous: current.text,
      previousVid: entry.current?.vid ?? null,
      previousState: entry.state,
      value: kind === "edit" ? body : "",
      commentId,
    };
    try {
      this.audit.append({ ...line, phase: "intent" });
    } catch (err) {
      throw new Rejection(`The audit log could not be written (${(err as Error).message}). Nothing was changed.`);
    }
    let ok = false;
    let message: string | undefined;
    try {
      if (kind === "edit") await this.client.editComment(token, projectId, entry.keyId, code, commentId, body);
      else await this.client.deleteComment(token, projectId, entry.keyId, code, commentId);
      ok = true;
    } catch (err) {
      message = (err as Error).message;
    }
    const problems: string[] = [];
    try {
      this.audit.append({ ...line, phase: "result", ok, message });
    } catch (err) {
      problems.push(`The result could not be recorded in the audit log: ${(err as Error).message}`);
    }
    const backup = this.audit.backup();
    if (backup) problems.push(backup);
    threads.forget(project, entry.keyId, code);
    if (!ok) throw new Rejection(`Localazy did not accept the ${kind === "edit" ? "edit" : "deletion"}: ${message}`, { problems: problems.length ? problems : undefined });

    const after = await this.readBack(project, entry, lang, problems);
    let status = kind === "edit" ? "edited" : "deleted";
    if (after.threads) {
      const c = after.threads.byCode[code]?.find((x) => x.id === commentId);
      if (kind === "edit" && (!c || c.text !== body)) {
        status = "sent_but_not_confirmed";
        problems.push("Localazy confirmed the edit, but reading the thread back shows another text.");
      }
      if (kind === "delete" && c) {
        status = "sent_but_not_confirmed";
        problems.push("Localazy confirmed the deletion, but reading the thread back still shows the comment.");
      }
    }
    return {
      working_language: lang,
      project,
      language_code: code,
      key: entry.key,
      file: entry.file,
      status,
      comment_id: commentId,
      previous_text: current.text,
      comments_now: after.view,
      problems: problems.length ? problems : undefined,
    };
  }

  private async execute(kind: WriteKind, project: string, lang: string, code: string, plan: Planned[], entries: Entry[]): Promise<unknown> {
    const token = this.tokens.get(project, "write")!;
    const projectId = this.cache.localazyId(project);
    const toWrite = plan.filter((p) => p.action !== "unchanged");
    const problems: string[] = [];

    // No snapshot, no write.
    let snapshot: { name: string; created: boolean; warning?: string } | undefined;
    if (toWrite.length) {
      try {
        snapshot = this.snapshots.ensure(project, lang, code, entries, this.session);
      } catch (err) {
        throw new Rejection(`The snapshot before writing could not be saved (${(err as Error).message}). Nothing was written.`);
      }
      if (snapshot.warning) problems.push(snapshot.warning);
    }

    // Files for a manual upload, from before the first write. An extra; a failure does not stop the write.
    let restoreSet: string | undefined;
    if (toWrite.length && this.restoreFiles) {
      try {
        const r = await this.restoreFiles.ensure(project, lang);
        restoreSet = r.folder;
        if (r.warning) problems.push(r.warning);
      } catch (err) {
        problems.push(`${(err as Error).message}. The snapshot was taken, so restore_translations still works.`);
      }
    }

    const status = new Map<Planned, { status: string; message?: string; versionId?: string }>();
    let stopped = false;
    for (const p of plan) {
      if (p.action === "unchanged") {
        status.set(p, { status: "unchanged" });
        continue;
      }
      if (stopped) {
        status.set(p, { status: "not_attempted" });
        continue;
      }
      const line = {
        session: this.session,
        kind,
        project,
        lang,
        code,
        file: p.entry.file,
        keyId: p.entry.keyId,
        key: p.entry.key,
        previous: p.entry.current?.value ?? null,
        previousVid: p.entry.current?.vid ?? null,
        previousState: p.entry.state,
        value: p.value,
        acceptedWarnings: p.accepted.length ? p.accepted : undefined,
        reason: p.reason,
        note: p.note,
      };
      try {
        this.audit.append({ ...line, phase: "intent" });
      } catch (err) {
        status.set(p, { status: "failed", message: `The audit log could not be written (${(err as Error).message}); not sent` });
        stopped = true;
        continue;
      }
      let ok = false;
      let message: string | undefined;
      let versionId: string | undefined;
      try {
        const r = await this.client.submitTranslation(token, projectId, p.entry.keyId, code, toLocalazyWrite(p.value));
        ok = r.ok;
        versionId = r.versionId;
        message = r.ok ? undefined : (r.message ?? "Localazy answered result: false without a message");
      } catch (err) {
        message = (err as Error).message;
      }
      try {
        this.audit.append({ ...line, phase: "result", ok, versionId, message });
      } catch (err) {
        problems.push(`The result for ${p.entry.key} could not be recorded in the audit log: ${(err as Error).message}`);
        stopped = true;
      }
      status.set(p, ok ? { status: "sent", versionId } : { status: "failed", message });
      if (!ok) stopped = true;
    }

    // Read back and confirm each value is now the approved one.
    let verified = true;
    try {
      await this.cache.refresh(project, lang, "target");
      const after = new Map(this.cache.entries(project, lang).map((e) => [e.keyId, e]));
      for (const p of plan) {
        const s = status.get(p)!;
        if (s.status !== "sent") continue;
        const e = after.get(p.entry.keyId);
        if (e?.current && valuesEqual(e.current.value, p.value)) {
          if (p.action === "confirm" && e.current.vid === p.entry.current?.vid) {
            // Localazy reuses the version for identical text unless it flagged the string itself.
            s.status = "confirmed_locally";
            s.message = "Localazy kept the existing version, so nothing changed there. ";
            try {
              this.confirmations?.record(project, lang, p.entry, this.session);
              s.message += this.confirmations
                ? "This server has recorded the confirmation and leaves the string out of source_changed until its English changes again."
                : "This build keeps no record of confirmations, so the string stays listed.";
            } catch (err) {
              s.message += `The confirmation could not be recorded (${(err as Error).message}), so the string stays listed.`;
            }
          } else {
            s.status = p.action === "approve" ? "approved_as_is" : p.action === "restore" ? "restored" : p.action === "confirm" ? "confirmed_unchanged" : "written";
          }
        } else if (e?.candidate && valuesEqual(e.candidate.value, p.value)) {
          s.status = "stored_but_waiting_for_approval";
          s.message = "Localazy stored it as a suggestion, not as the approved translation. The token's role may be too low.";
        } else {
          s.status = "sent_but_not_confirmed";
          s.message = "Localazy accepted the request, but reading back shows a different value.";
        }
      }
    } catch (err) {
      verified = false;
      problems.push(`The writes could not be verified by reading back: ${(err as Error).message}. Run refresh_cache and check.`);
    }
    const backupProblem = this.audit.backup();
    if (backupProblem) problems.push(backupProblem);

    const count = (...names: string[]) => plan.filter((p) => names.includes(status.get(p)!.status)).length;
    return {
      working_language: lang,
      project,
      language_code: code,
      session: this.session,
      summary: {
        confirmed: count("written", "approved_as_is", "restored", "confirmed_unchanged"),
        confirmed_locally: count("confirmed_locally") || undefined,
        sent_unverified: verified ? undefined : count("sent"),
        not_as_expected: count("stored_but_waiting_for_approval", "sent_but_not_confirmed") || undefined,
        failed: count("failed"),
        not_attempted: count("not_attempted"),
        unchanged: count("unchanged"),
      },
      stopped_at_first_failure: stopped || undefined,
      snapshot: snapshot ? `${snapshot.name}${snapshot.created ? " (taken now)" : " (taken earlier in this session)"}` : undefined,
      restore_files: restoreSet,
      daily_cap: `${this.audit.writesToday()} of ${this.config.maxWritesPerDay} writes used today`,
      problems: problems.length ? problems : undefined,
      items: plan.map((p) => ({ key: p.entry.key, file: p.entry.file, ...status.get(p)!, value: p.value, previous: p.entry.current?.value ?? null })),
      undo: kind === "submit" && count("written", "approved_as_is", "stored_but_waiting_for_approval", "sent_but_not_confirmed", "sent") ? `restore_translations with source { "session": "${this.session}" }` : undefined,
      note: count("confirmed_unchanged", "confirmed_locally") ? "A confirmed translation has the same text as before; there is nothing to undo for it." : undefined,
    };
  }

  /**
   * Compare what Localazy holds now with a backup: a set of restore files (after a manual upload)
   * or a snapshot. Reads Localazy afresh and writes nothing.
   */
  async checkRestore(project: string, lang: string, against: { restore_files: string } | { snapshot: string }): Promise<unknown> {
    this.cache.projectConfig(project);
    if (project === "all") throw new Rejection('Name one project; "all" is not accepted.');
    let label: string;
    let takenAt: string;
    let expected: { keyId: string; file: string; key: string; value: Value | null }[];
    if ("restore_files" in against) {
      if (!this.restoreFiles) throw new Rejection("This server has no restore files.");
      let loaded;
      try {
        loaded = this.restoreFiles.loadExpected(project, lang, against.restore_files);
      } catch (err) {
        throw new Rejection((err as Error).message);
      }
      label = `restore files ${loaded.name}`;
      takenAt = loaded.expected.takenAt;
      expected = loaded.expected.keys;
    } else {
      let snap;
      try {
        snap = this.snapshots.load(project, lang, against.snapshot);
      } catch (err) {
        throw new Rejection((err as Error).message);
      }
      label = `snapshot of ${snap.takenAt}`;
      takenAt = snap.takenAt;
      expected = snap.keys.map((k) => ({ keyId: k.keyId, file: k.file, key: k.key, value: k.current?.value ?? null }));
    }

    await this.cache.prepare();
    await this.cache.refresh(project, lang, "target");
    const live = new Map(this.cache.entries(project, lang).map((e) => [e.keyId, e]));

    // The server's own successful writes since the backup, newest last.
    const since = Date.parse(takenAt);
    const ownWrites = new Map<string, AuditLine>();
    for (const l of this.audit.read()) {
      if (l.phase === "result" && l.ok && !isCommentKind(l.kind) && l.project === project && l.lang === lang && Date.parse(l.ts) >= since) ownWrites.set(l.keyId, l);
    }

    const differences: Record<string, unknown>[] = [];
    let same = 0;
    const count = { differs: 0, missing_now: 0, added_since: 0, key_gone: 0 };
    const seen = new Set<string>();
    for (const x of expected) {
      seen.add(x.keyId);
      const e = live.get(x.keyId);
      const now = e?.current?.value ?? null;
      let kind: keyof typeof count | undefined;
      if (!e) kind = x.value === null ? undefined : "key_gone";
      else if (x.value === null && now === null) kind = undefined;
      else if (x.value === null) kind = "added_since";
      else if (now === null) kind = "missing_now";
      else if (!valuesEqual(x.value, now)) kind = "differs";
      if (!kind) {
        same++;
        continue;
      }
      count[kind]++;
      const own = ownWrites.get(x.keyId);
      differences.push({
        key: x.key,
        file: x.file,
        what: kind,
        in_backup: x.value,
        in_localazy_now: now,
        waiting_for_approval: e?.candidate?.value,
        last_write_by_this_server: own ? `${own.ts} (${own.kind}, session ${own.session})` : undefined,
      });
    }
    const newKeys = [...live.values()].filter((e) => !seen.has(e.keyId) && e.current).length;
    const total = differences.length;
    return {
      working_language: this.language.current,
      project,
      lang,
      compared_with: label,
      backup_taken_at: takenAt,
      summary: { same, ...count, translated_keys_newer_than_backup: newKeys || undefined },
      result: total === 0 ? "Localazy matches the backup." : `${total} string(s) differ from the backup.`,
      legend:
        total === 0
          ? undefined
          : "differs: other text now. missing_now: no approved translation now. added_since: translated now, not in the backup (an upload cannot remove a translation). key_gone: the key no longer exists.",
      differences: differences.slice(0, 100),
      more_differences: total > 100 ? total - 100 : undefined,
      next:
        total === 0
          ? undefined
          : "Show the user these strings. They can be put right in Localazy's editor (each string's history), by uploading the file again, or with restore_translations from a snapshot.",
    };
  }

  /** What there is to restore from: snapshots and the sessions in the audit log. */
  backups(project: string, lang: string): unknown {
    this.cache.projectConfig(project);
    const sessions = new Map<string, { session: string; first: string; last: string; written: number; restored: number; comments: number; failed: number }>();
    for (const l of this.audit.read()) {
      if (l.phase !== "result" || l.project !== project || l.lang !== lang) continue;
      let s = sessions.get(l.session);
      if (!s) {
        s = { session: l.session, first: l.ts, last: l.ts, written: 0, restored: 0, comments: 0, failed: 0 };
        sessions.set(l.session, s);
      }
      s.last = l.ts;
      if (!l.ok) s.failed++;
      else if (l.kind === "restore") s.restored++;
      else if (isCommentKind(l.kind)) s.comments++;
      else s.written++;
    }
    return {
      working_language: this.language.current,
      project,
      lang,
      this_session: this.session,
      writes_enabled: this.writeBlock(project) === undefined ? true : `no: ${this.writeBlock(project)}`,
      daily_cap: `${this.audit.writesToday()} of ${this.config.maxWritesPerDay} writes used today`,
      snapshots: this.snapshots.list(project, lang),
      restore_files: this.restoreFiles
        ? {
            note:
              "Translation files the user can upload by hand in Localazy if the server cannot be used; restore_translations is the first choice. " +
              "Tell the user to read _READ_ME_FIRST.txt in the set's folder before uploading: uploaded the wrong way (the NEW FILE button, or under the source file's name), such a file replaces the English source, and the read-me lists the known limits.",
            problem: this.restoreFiles.problem(project, lang),
            sets: this.restoreFiles.list(project, lang).map((s) => ({
              name: s.name,
              folder: s.folder,
              files: Array.isArray(s.files) ? s.files.map((f) => f.file) : s.files,
              corrected_from_key_data: Array.isArray(s.files) ? s.files.reduce((n, f) => n + (f.corrected_from_key_data?.length ?? 0) + (f.stale_removed?.length ?? 0), 0) || undefined : undefined,
              not_in_files_as_in_localazy: Array.isArray(s.files) && s.files.some((f) => f.not_in_file_as_in_localazy?.length) ? s.files.flatMap((f) => f.not_in_file_as_in_localazy ?? []).slice(0, 20) : undefined,
            })),
          }
        : undefined,
      sessions: [...sessions.values()].reverse(),
    };
  }
}
