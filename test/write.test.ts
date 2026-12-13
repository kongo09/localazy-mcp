import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { resolvePaths, type Paths } from "../src/config.js";
import { Rejection, type SubmitItem } from "../src/write.js";
import { k, setup as build, type FakeProject } from "./helpers.js";

let home: string;
let paths: Paths;

const READ = "tok-read-0000000000";
const WRITE = "tok-write-111111111";

/** A fresh copy for every test: the fake write endpoint changes it. */
function project(): FakeProject {
  return {
    token: READ,
    writeToken: WRITE,
    id: "app",
    languages: [
      { id: 1, code: "en" },
      { id: 2, code: "de" },
    ],
    keys: {
      f1: {
        en: [
          k("a1", ["action", "cancel"], "Cancel", "-11"),
          k("a2", ["action", "save"], "Save", "-12"),
          k("a3", ["unread"], { "@one": "%(count)s message", "@other": "%(count)s messages" }, "-13"),
          k("a4", ["greeting"], "Hello %(name)s", "-14"),
          k("a5", ["new_string"], "Brand new", "-15"),
          k("a6", ["secret"], "Hidden", "-16", { hidden: true }),
          k("a7", ["more"], "More...", "-17"),
        ],
        de: [
          k("a1", ["action", "cancel"], "Abbrechen", "6281669567618189974"),
          k("a2", ["action", "save"], "Sichern", "22"),
          k("a3", ["unread"], { "@one": "%(count)s Nachricht", "@other": "%(count)s Nachrichten" }, "23"),
          k("a4", ["greeting"], "Hallo %(name)s", "24"),
        ],
        "de+unapproved": [
          k("a1", ["action", "cancel"], "Abbrechen", "6281669567618189974"),
          // a suggestion over an approved translation
          k("a2", ["action", "save"], "Speichern", "99"),
          k("a3", ["unread"], { "@one": "%(count)s Nachricht", "@other": "%(count)s Nachrichten" }, "23"),
          k("a4", ["greeting"], "Hallo %(name)s", "24"),
        ],
      },
    },
  };
}

const config = { projects: { app: { projectId: "app", keyJoiner: ".", writable: true } }, readOnly: false, maxWritesPerDay: 5, snapshotDays: 2 };
const tokens = { app: { read: READ, write: WRITE } };
const never = async () => "no" as const;

async function start(p: FakeProject = project(), cfg: unknown = config, tok: unknown = tokens, now?: () => Date, session?: string) {
  const s = build(paths, cfg, tok, [p], now, session);
  await s.service.setWorkingLanguage("de", never);
  return { ...s, project: p };
}

const posts = (requests: string[]) => requests.filter((r) => r.startsWith("POST "));
const ENGLISH: Record<string, SubmitItem["english"]> = {
  "action.cancel": "Cancel",
  a1: "Cancel",
  "action.save": "Save",
  unread: { one: "%(count)s message", other: "%(count)s messages" },
  greeting: "Hello %(name)s",
  new_string: "Brand new",
  secret: "Hidden",
  more: "More...",
};
type Extra = Partial<SubmitItem> & { accept_warnings?: string[]; reason?: string };
const item = (key: string, value: SubmitItem["new"], old: SubmitItem["existing"], extra: Extra = {}): SubmitItem => {
  const { accept_warnings, reason, ...rest } = extra;
  return {
    code_key: key,
    english: ENGLISH[key] ?? "?",
    // An untranslated string carries no existing text at all.
    ...(old === null ? {} : { existing: old }),
    new: value,
    ...(accept_warnings ? { warnings_accepted: accept_warnings } : {}),
    ...(reason ? { warnings_reason: reason } : {}),
    ...rest,
  };
};

/** Dry run, then the real call, as the tool requires. */
async function write(s: Awaited<ReturnType<typeof start>>, items: SubmitItem[]) {
  await s.writer.submit("app", "de", items, true);
  return (await s.writer.submit("app", "de", items, false)) as {
    summary: Record<string, number>;
    items: { key: string; status: string; message?: string }[];
    snapshot: string;
    session: string;
  };
}

async function rejected(p: Promise<unknown>): Promise<Rejection> {
  try {
    await p;
  } catch (err) {
    expect(err).toBeInstanceOf(Rejection);
    return err as Rejection;
  }
  throw new Error("the call was not rejected");
}

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "localazy-mcp-write-"));
  paths = resolvePaths({ LOCALAZY_MCP_HOME: home });
});

afterEach(() => {
  rmSync(home, { recursive: true, force: true });
});

describe("who may write", () => {
  it("needs readOnly off, the project marked writable, and a write token", async () => {
    const items = [item("action.cancel", "Stopp", "Abbrechen")];
    const a = await start(project(), { ...config, readOnly: true });
    expect((await rejected(a.writer.submit("app", "de", items, true))).message).toMatch(/read-only mode/);
    const b = await start(project(), { ...config, projects: { app: { projectId: "app", keyJoiner: "." } } });
    expect((await rejected(b.writer.submit("app", "de", items, true))).message).toMatch(/not enabled for "app"/);
    const c = await start(project(), config, { app: { read: READ } });
    expect((await rejected(c.writer.submit("app", "de", items, true))).message).toMatch(/no write token/);
    expect(posts([...a.requests, ...b.requests, ...c.requests])).toEqual([]);
    const listed = a.service.listProjects() as { writes_enabled: boolean };
    expect(listed.writes_enabled).toBe(false);
  });

  it("refuses another language than the working language, and project all", async () => {
    const s = await start();
    expect((await rejected(s.writer.submit("app", "pl", [item("action.cancel", "Anuluj", null)], false))).message).toMatch(/working language is "de"/);
    expect((await rejected(s.writer.submit("all", "de", [item("action.cancel", "Stopp", "Abbrechen")], false))).message).toMatch(/one project/);
    expect(posts(s.requests)).toEqual([]);
  });
});

describe("submit_translations", () => {
  it("refuses a real write that was not dry-run first, then writes, verifies and records", async () => {
    const s = await start();
    const items = [item("action.cancel", "Stopp", "Abbrechen"), item("new_string", "Ganz neu", null, { note: "first batch" })];
    expect((await rejected(s.writer.submit("app", "de", items, false))).message).toMatch(/preview_translations/);
    expect(posts(s.requests)).toEqual([]);

    const dry = (await s.writer.submit("app", "de", items, true)) as { would_write: number; items: { action: string }[] };
    expect(dry.would_write).toBe(2);
    expect(dry.items.map((i) => i.action)).toEqual(["change", "new"]);
    expect(posts(s.requests)).toEqual([]);
    expect(existsSync(paths.auditDir)).toBe(false);

    const r = (await s.writer.submit("app", "de", items, false)) as Awaited<ReturnType<typeof write>>;
    expect(r.summary).toMatchObject({ confirmed: 2, failed: 0, not_attempted: 0 });
    expect(r.items.map((i) => i.status)).toEqual(["written", "written"]);
    expect(posts(s.requests)).toHaveLength(2);
    expect(posts(s.requests)[0]).toContain("/projects/app/keys/a1/translations/de");

    // The cache shows the new state without another call.
    const read = (await s.service.getStrings("app", ["action.cancel", "new_string"])) as { strings: { translation: string; state: string }[] };
    expect(read.strings.map((x) => x.translation)).toEqual(["Stopp", "Ganz neu"]);

    // Audit: intent before result, with the previous value and its exact version id.
    const lines = s.audit.read();
    expect(lines.map((l) => `${l.key}:${l.phase}`)).toEqual(["action.cancel:intent", "action.cancel:result", "new_string:intent", "new_string:result"]);
    expect(lines[1]).toMatchObject({ ok: true, previous: "Abbrechen", previousVid: "6281669567618189974", value: "Stopp", session: "test-session", kind: "submit" });
    expect(lines[3]).toMatchObject({ previous: null, previousState: "untranslated", note: "first batch" });
    expect(lines[1]!.versionId).toMatch(/^_a\d+$/);

    // The same real call again needs a new dry run.
    expect((await rejected(s.writer.submit("app", "de", items, false))).message).toMatch(/existing does not match|previewed/);
  });

  it("takes a snapshot of the whole language before the first write and keeps version ids exact", async () => {
    const s = await start();
    const r = await write(s, [item("action.cancel", "Stopp", "Abbrechen")]);
    expect(r.snapshot).toMatch(/taken now/);
    const names = s.snapshots.list("app", "de");
    expect(names).toHaveLength(1);
    const snap = s.snapshots.load("app", "de", "latest");
    expect(snap.keys).toHaveLength(7);
    expect(snap.keys.find((x) => x.key === "action.cancel")!.current).toEqual({ value: "Abbrechen", vid: "6281669567618189974" });
    expect(snap.keys.find((x) => x.key === "action.save")!.candidate).toMatchObject({ value: "Speichern" });
    // A second batch in the same session reuses it.
    const again = await write(s, [item("greeting", "Hi %(name)s", "Hallo %(name)s")]);
    expect(again.snapshot).toMatch(/earlier in this session/);
    expect(s.snapshots.list("app", "de")).toHaveLength(1);
  });

  it("does not write when the snapshot cannot be saved", async () => {
    const s = await start();
    writeFileSync(paths.snapshotDir, "in the way"); // a file where the folder should be
    const items = [item("action.cancel", "Stopp", "Abbrechen")];
    await s.writer.submit("app", "de", items, true);
    expect((await rejected(s.writer.submit("app", "de", items, false))).message).toMatch(/snapshot.*could not be saved/s);
    expect(posts(s.requests)).toEqual([]);
  });

  it("keeps every snapshot of the configured number of days and removes older ones", async () => {
    let clock = Date.parse("2026-12-01T10:00:00Z");
    const p = project();
    for (let day = 0; day < 4; day++) {
      const s = await start(p, { ...config, maxWritesPerDay: 100 }, tokens, () => new Date(clock), `s${day}`);
      const texts = ["Abbrechen", "Stopp", "Halt", "Beenden", "Verwerfen"];
      await write(s, [item("action.cancel", texts[day + 1]!, texts[day]!)]);
      clock += 26 * 3_600_000;
    }
    const folder = join(paths.snapshotDir, "app", "de");
    expect(readdirSync(folder)).toHaveLength(2);
  });

  it("rejects the whole call when what was read is no longer what Localazy has", async () => {
    const s = await start();
    const e = await rejected(s.writer.submit("app", "de", [item("greeting", "Hi %(name)s", "Hallo %(name)s"), item("action.cancel", "Stopp", "Abbruch")], true));
    expect(e.message).toMatch(/existing does not match/);
    expect(e.details.changed).toEqual([{ key: "action.cancel", existing: "Abbruch", current_in_localazy: "Abbrechen", waiting_for_approval: undefined }]);
    // An untranslated string must be declared as such.
    await rejected(s.writer.submit("app", "de", [item("new_string", "Neu", "Etwas")], true));
    await rejected(s.writer.submit("app", "de", [item("action.cancel", "Stopp", null)], true));
    expect(posts(s.requests)).toEqual([]);
  });

  it("rejects an English text that is not the source in Localazy, and a batch over the configured size", async () => {
    const s = await start();
    const e = await rejected(s.writer.submit("app", "de", [item("action.cancel", "Stopp", "Abbrechen", { english: "Abort" })], true));
    expect(e.details.changed).toEqual([{ key: "action.cancel", english: "Abort", english_in_localazy: "Cancel" }]);
    const small = await start(project(), { ...config, batchSize: 2 });
    const three = [item("action.cancel", "Stopp", "Abbrechen"), item("greeting", "Hi %(name)s", "Hallo %(name)s"), item("new_string", "Neu", null)];
    expect((await rejected(small.writer.submit("app", "de", three, true))).message).toMatch(/At most 2 items/);
    expect(posts([...s.requests, ...small.requests])).toEqual([]);
  });

  it("notices a change made in Localazy between the dry run and the write", async () => {
    let clock = Date.parse("2026-12-01T10:00:00Z");
    const s = await start(project(), config, tokens, () => new Date(clock));
    const items = [item("action.cancel", "Stopp", "Abbrechen")];
    await s.writer.submit("app", "de", items, true);
    // A colleague changes the string in Localazy; three minutes pass.
    for (const list of ["de", "de+unapproved"]) (s.project.keys.f1![list]![0] as { value: string; vid: string }) = k("a1", ["action", "cancel"], "Verwerfen", "500") as never;
    clock += 3 * 60_000;
    const e = await rejected(s.writer.submit("app", "de", items, false));
    expect(e.details.changed).toMatchObject([{ current_in_localazy: "Verwerfen" }]);
    expect(posts(s.requests)).toEqual([]);
  });

  it("rejects every item when one fails validation, and unknown or ambiguous keys", async () => {
    const s = await start();
    const e = await rejected(
      s.writer.submit("app", "de", [item("action.cancel", "Stopp", "Abbrechen"), item("greeting", "Hallo %(Name)s", "Hallo %(name)s"), item("secret", "Geheim", null)], true),
    );
    const failed = e.details.failed as { key: string; errors: { code: string }[] }[];
    expect(failed.map((f) => f.key)).toEqual(["greeting", "secret"]);
    expect(failed[0]!.errors.map((x) => x.code)).toEqual(["placeholder_missing", "placeholder_unknown"]);
    expect(failed[1]!.errors.map((x) => x.code)).toContain("hidden");
    const u = await rejected(s.writer.submit("app", "de", [item("nope", "x", null), item("action.cancel", "A", "Abbrechen"), item("a1", "B", "Abbrechen")], true));
    expect(u.details.unresolved).toMatchObject([{ key: "nope" }, { key: "a1", problem: "listed twice in this call" }]);
    expect(posts(s.requests)).toEqual([]);
  });

  it("blocks on a warning until it is accepted by its exact code, with a reason", async () => {
    const s = await start();
    const plain = [item("action.cancel", "abbrechen.", "Abbrechen")];
    const e = await rejected(s.writer.submit("app", "de", plain, true));
    const failed = e.details.failed as { warnings: { code: string }[]; errors: { code: string; message: string }[] }[];
    expect(failed[0]!.warnings.map((w) => w.code).sort()).toEqual(["first_letter_case", "trailing_punctuation"]);
    expect(failed[0]!.errors.map((x) => x.code)).toEqual(["warnings_not_accepted"]);

    const tryWith = (accept: string[], reason?: string) =>
      rejected(s.writer.submit("app", "de", [item("action.cancel", "abbrechen.", "Abbrechen", { accept_warnings: accept, reason })], true));
    // One of two, a code the item does not raise, an unknown code, no reason.
    expect(((await tryWith(["first_letter_case"], "ok")).details.failed as { errors: { code: string }[] }[])[0]!.errors[0]!.code).toBe("warnings_not_accepted");
    expect(JSON.stringify((await tryWith(["first_letter_case", "trailing_punctuation", "numbers"], "ok")).details)).toMatch(/does not raise it/);
    expect(JSON.stringify((await tryWith(["first_letter_case", "trailing_punctuation", "everything"], "ok")).details)).toMatch(/not a warning code/);
    expect(JSON.stringify((await tryWith(["first_letter_case", "trailing_punctuation"])).details)).toMatch(/needs a reason/);
    expect(posts(s.requests)).toEqual([]);

    const ok = [item("action.cancel", "abbrechen.", "Abbrechen", { accept_warnings: ["trailing_punctuation", "first_letter_case"], reason: "User wants it this way" })];
    const r = await write(s, ok);
    expect(r.items[0]!.status).toBe("written");
    expect(s.audit.read()[1]).toMatchObject({ acceptedWarnings: ["trailing_punctuation", "first_letter_case"], reason: "User wants it this way" });
    // The editor's ellipsis exception needs no acceptance.
    await expect(s.writer.submit("app", "de", [item("more", "Mehr …", null)], true)).resolves.toBeTruthy();
  });

  it("writes plurals without the @ prefix and reads them back", async () => {
    const s = await start();
    const value = { one: "%(count)s neue Nachricht", other: "%(count)s neue Nachrichten" };
    const r = await write(s, [item("unread", value, { one: "%(count)s Nachricht", other: "%(count)s Nachrichten" })]);
    expect(r.items[0]!.status).toBe("written");
    expect(s.bodies).toEqual([value]);
    await rejected(s.writer.submit("app", "de", [item("unread", "Nachrichten", value)], true)); // wrong form
    await rejected(s.writer.submit("app", "de", [item("unread", { other: "%(count)s" }, value)], true)); // form missing
  });

  it("approves a waiting translation by submitting its exact text", async () => {
    const s = await start();
    const items = [item("action.save", "Speichern", "Sichern")];
    const dry = (await s.writer.submit("app", "de", items, true)) as { items: { action: string }[] };
    expect(dry.items[0]!.action).toBe("approve");
    const r = (await s.writer.submit("app", "de", items, false)) as Awaited<ReturnType<typeof write>>;
    expect(r.items[0]!.status).toBe("approved_as_is");
    const q = (await s.service.listOutstanding("app", "pending_review", undefined, 50, 0)) as { queues: { pending_review: { total: number } } };
    expect(q.queues.pending_review.total).toBe(0);
  });

  it("sends nothing for an item that equals the approved translation", async () => {
    const s = await start();
    const r = await write(s, [item("action.cancel", "Abbrechen", "Abbrechen")]);
    expect(r.items[0]!.status).toBe("unchanged");
    expect(posts(s.requests)).toEqual([]);
    expect(s.snapshots.list("app", "de")).toEqual([]);
  });

  it("writes an unchanged translation again only as confirmation after the English changed", async () => {
    const p = project();
    // The English of action.save got a newer version than its German translation.
    (p.keys.f1!.en![1] as { vid: string }).vid = "6500000000000000000";
    const s = await start(p);
    // Without the flag: reported as unchanged, with a hint.
    const dry = (await s.writer.submit("app", "de", [item("action.save", "Sichern", "Sichern")], true)) as { items: { action: string; notes?: string[] }[] };
    expect(dry.items[0]!.action).toBe("unchanged");
    expect(dry.items[0]!.notes?.join(" ")).toMatch(/confirm_unchanged/);
    // The flag on a string whose English did not change, or with a different text, is refused.
    const a = await rejected(s.writer.submit("app", "de", [item("action.cancel", "Abbrechen", "Abbrechen", { confirm_unchanged: true })], true));
    expect(JSON.stringify(a.details)).toMatch(/only for a string whose English changed/);
    const b = await rejected(s.writer.submit("app", "de", [item("action.save", "Speichern", "Sichern", { confirm_unchanged: true })], true));
    expect(JSON.stringify(b.details)).toMatch(/needs new to equal/);
    // With the flag: written again and verified.
    const r = await write(s, [item("action.save", "Sichern", "Sichern", { confirm_unchanged: true })]);
    expect(r.items[0]!.status).toBe("confirmed_unchanged");
    expect(r.summary.confirmed).toBe(1);
    expect(posts(s.requests)).toHaveLength(1);
    expect(s.bodies).toEqual(["Sichern"]);
  });

  it("records a confirmation itself when Localazy keeps the old version, until the English changes again", async () => {
    const p = project();
    p.reuseIdentical = true;
    (p.keys.f1!.en![1] as { vid: string }).vid = "6500000000000000000";
    const s = await start(p);
    type Queue = { queues: { source_changed: { total: number; strings: { key: string }[] } } };
    const before = (await s.service.listOutstanding("app", "source_changed", undefined, 50, 0)) as Queue;
    expect(before.queues.source_changed.strings.map((x) => x.key)).toEqual(["action.save"]);

    const r = await write(s, [item("action.save", "Sichern", "Sichern", { confirm_unchanged: true })]);
    expect(r.items[0]!.status).toBe("confirmed_locally");
    expect(r.items[0]!.message).toMatch(/kept the existing version.*recorded/);
    expect(r.summary).toMatchObject({ confirmed: 0, confirmed_locally: 1 });
    expect(posts(s.requests)).toHaveLength(1);

    // Settled: out of the queue, counted separately, still marked on the string itself.
    const after = (await s.service.listOutstanding("app", "source_changed", undefined, 50, 0)) as Queue;
    expect(after.queues.source_changed.total).toBe(0);
    const status = (await s.service.getStatus("app")) as { projects: { app: { from_key_data: Record<string, number> } } };
    expect(status.projects.app.from_key_data).toMatchObject({ source_changed: 0, confirmed_here: 1 });
    const g = (await s.service.getStrings("app", ["action.save"])) as { strings: Record<string, unknown>[] };
    expect(g.strings[0]).toMatchObject({ source_changed: true, confirmed_here: true });

    // The English changes once more: the confirmation no longer applies.
    (p.keys.f1!.en![1] as { vid: string }).vid = "6600000000000000000";
    await s.service.refreshCache("app", "all");
    const again = (await s.service.listOutstanding("app", "source_changed", undefined, 50, 0)) as Queue;
    expect(again.queues.source_changed.strings.map((x) => x.key)).toEqual(["action.save"]);
  });

  it("treats result: false as a failure and does not attempt the items after it", async () => {
    const s = await start({ ...project(), refuse: ["a4"] });
    const r = await write(s, [item("action.cancel", "Stopp", "Abbrechen"), item("greeting", "Hi %(name)s", "Hallo %(name)s"), item("new_string", "Neu", null)]);
    expect(r.items.map((i) => i.status)).toEqual(["written", "failed", "not_attempted"]);
    expect(r.items[1]!.message).toMatch(/refused by Localazy/);
    expect(r.summary).toMatchObject({ confirmed: 1, failed: 1, not_attempted: 1 });
    expect(posts(s.requests)).toHaveLength(2);
    const lines = s.audit.read();
    expect(lines.map((l) => `${l.key}:${l.phase}:${l.ok ?? ""}`)).toEqual(["action.cancel:intent:", "action.cancel:result:true", "greeting:intent:", "greeting:result:false"]);
  });

  it("reports a write that Localazy stored only as a suggestion", async () => {
    const s = await start({ ...project(), asSuggestion: true });
    const r = await write(s, [item("action.cancel", "Stopp", "Abbrechen")]);
    expect(r.items[0]!.status).toBe("stored_but_waiting_for_approval");
    expect(r.summary.confirmed).toBe(0);
  });

  it("enforces the daily cap across projects' sessions and server restarts", async () => {
    const p = project();
    const a = await start(p, config, tokens, undefined, "first");
    await write(a, [item("action.cancel", "A1", "Abbrechen"), item("greeting", "G1 %(name)s", "Hallo %(name)s"), item("new_string", "N1", null)]);
    // A new server process: the count comes from the audit log.
    const b = await start(p, config, tokens, undefined, "second");
    const three = [item("action.cancel", "A2", "A1"), item("greeting", "G2 %(name)s", "G1 %(name)s"), item("new_string", "N2", "N1")];
    await b.writer.submit("app", "de", three, true);
    expect((await rejected(b.writer.submit("app", "de", three, false))).message).toMatch(/daily write cap.*3 of 5/s);
    expect(posts(b.requests)).toEqual([]);
    const r = await write(b, three.slice(0, 2));
    expect(r.summary.confirmed).toBe(2);
  });

  it("never puts a token into the audit log, a snapshot or an error", async () => {
    const s = await start();
    await write(s, [item("action.cancel", "Stopp", "Abbrechen")]);
    const folder = join(paths.snapshotDir, "app", "de");
    const written = readdirSync(paths.auditDir).map((f) => readFileSync(join(paths.auditDir, f), "utf8")).join("") + readFileSync(join(folder, readdirSync(folder)[0]!), "utf8");
    expect(written).not.toContain(READ);
    expect(written).not.toContain(WRITE);
  });

  it("copies snapshots and the audit log to the backup folder", async () => {
    const backupDir = join(home, "backup");
    const s = await start(project(), { ...config, backupDir });
    await write(s, [item("action.cancel", "Stopp", "Abbrechen")]);
    expect(readdirSync(join(backupDir, "audit"))).toEqual(readdirSync(paths.auditDir));
    expect(readdirSync(paths.auditDir)[0]).toMatch(/^\d{4}-\d{2}-\d{2}\.jsonl$/);
    expect(readdirSync(join(backupDir, "snapshots", "app", "de"))).toHaveLength(1);
  });
});

describe("restore_translations", () => {
  type Restore = { would_restore?: number; items: { key: string; proposed?: unknown; status?: string }[]; left_alone?: { key: string }[]; to_fix_by_hand_in_localazy?: { key: string }[] };

  it("undoes a session from the audit log, leaves foreign changes alone and lists what needs the editor", async () => {
    const s = await start();
    await write(s, [item("action.cancel", "Stopp", "Abbrechen"), item("greeting", "Hi %(name)s", "Hallo %(name)s"), item("new_string", "Neu", null)]);
    await write(s, [item("action.cancel", "Halt", "Stopp")]);
    // A colleague changes one of the strings afterwards.
    for (const list of ["de", "de+unapproved"]) {
      const l = s.project.keys.f1![list]! as { id: string; value: unknown }[];
      l.find((x) => x.id === "a4")!.value = "Servus %(name)s";
    }
    await s.service.refreshCache("app", "target");

    const source = { session: "current" };
    const dry = (await s.writer.restore("app", "de", source, true)) as Restore;
    expect(dry.would_restore).toBe(1);
    // Two writes to the same key go back to the value before the first one.
    expect(dry.items).toMatchObject([{ key: "action.cancel", proposed: "Abbrechen", action: "restore" }]);
    expect(dry.left_alone!.map((x) => x.key)).toEqual(["greeting"]);
    expect(dry.to_fix_by_hand_in_localazy!.map((x) => x.key)).toEqual(["new_string"]);

    const before = posts(s.requests).length;
    const r = (await s.writer.restore("app", "de", source, false)) as Restore;
    expect(r.items).toMatchObject([{ key: "action.cancel", status: "restored" }]);
    expect(posts(s.requests).length).toBe(before + 1);
    const read = (await s.service.getStrings("app", ["action.cancel", "greeting"])) as { strings: { translation: string }[] };
    expect(read.strings.map((x) => x.translation)).toEqual(["Abbrechen", "Servus %(name)s"]);
    expect(s.audit.read().filter((l) => l.kind === "restore" && l.phase === "result")).toHaveLength(1);
    // Restores do not use up the daily cap: four submits so far.
    expect(s.audit.writesToday()).toBe(4);
    // Nothing left to undo, and the restored key is not reported as changed by someone else.
    const again = (await s.writer.restore("app", "de", source, true)) as Restore;
    expect(again.would_restore).toBe(0);
    expect(again.left_alone!.map((x) => x.key)).toEqual(["greeting"]);
  });

  it("needs a dry run before the real run and refuses an empty selection", async () => {
    const s = await start();
    await write(s, [item("action.cancel", "Stopp", "Abbrechen")]);
    expect((await rejected(s.writer.restore("app", "de", { session: "current" }, false))).message).toMatch(/dry_run: true first/);
    expect((await rejected(s.writer.restore("app", "de", { session: "someone-else" }, true))).message).toMatch(/no successful writes/);
    expect((await rejected(s.writer.restore("app", "de", { since: "yesterday-ish" }, true))).message).toMatch(/not a date/);
  });

  it("restores by time across sessions and days, one log file per day", async () => {
    let clock = Date.parse("2026-12-01T10:00:00Z");
    const p = project();
    const a = await start(p, config, tokens, () => new Date(clock), "morning");
    await write(a, [item("action.cancel", "Stopp", "Abbrechen")]);
    clock += 30 * 3_600_000;
    const b = await start(p, config, tokens, () => new Date(clock), "noon");
    await write(b, [item("greeting", "Hi %(name)s", "Hallo %(name)s")]);
    expect(readdirSync(paths.auditDir)).toHaveLength(2);
    // The cap counts today's writes only.
    expect(b.audit.writesToday()).toBe(1);
    const dry = (await b.writer.restore("app", "de", { since: "2026-12-01T10:30:00Z" }, true)) as Restore;
    expect(dry.items.map((i) => i.key)).toEqual(["greeting"]);
    const all = (await b.writer.restore("app", "de", { since: "2026-12-01T00:00:00Z" }, true)) as Restore;
    expect(all.items.map((i) => i.key).sort()).toEqual(["action.cancel", "greeting"]);
  });

  it("sets keys back to a snapshot, whoever changed them", async () => {
    const s = await start();
    await write(s, [item("action.cancel", "Stopp", "Abbrechen"), item("new_string", "Neu", null)]);
    for (const list of ["de", "de+unapproved"]) {
      const l = s.project.keys.f1![list]! as { id: string; value: unknown }[];
      l.find((x) => x.id === "a4")!.value = "Servus %(name)s";
    }
    await s.service.refreshCache("app", "target");
    const all = (await s.writer.restore("app", "de", { snapshot: "latest" }, true)) as Restore;
    expect(all.items.map((i) => i.key).sort()).toEqual(["action.cancel", "greeting"]);
    expect(all.to_fix_by_hand_in_localazy!.map((x) => x.key)).toEqual(["new_string"]);

    const one = { snapshot: "latest", keys: ["greeting"] };
    await s.writer.restore("app", "de", one, true);
    const r = (await s.writer.restore("app", "de", one, false)) as Restore;
    expect(r.items).toMatchObject([{ key: "greeting", status: "restored" }]);
    const read = (await s.service.getStrings("app", ["action.cancel", "greeting"])) as { strings: { translation: string }[] };
    expect(read.strings.map((x) => x.translation)).toEqual(["Stopp", "Hallo %(name)s"]);
    expect((await rejected(s.writer.restore("app", "de", { snapshot: "latest", keys: ["nope"] }, true))).details.unknown_keys).toEqual(["nope"]);
  });

  it("lists snapshots and sessions", async () => {
    const s = await start();
    await write(s, [item("action.cancel", "Stopp", "Abbrechen")]);
    const b = s.writer.backups("app", "de") as { snapshots: string[]; sessions: { session: string; written: number }[]; daily_cap: string };
    expect(b.snapshots).toHaveLength(1);
    expect(b.sessions).toMatchObject([{ session: "test-session", written: 1, restored: 0, failed: 0 }]);
    expect(b.daily_cap).toBe("1 of 5 writes used today");
  });
});

describe("the write call itself", () => {
  it("uses the write token for the POST and the read token for everything else", async () => {
    const seen: string[] = [];
    const s = await start();
    mkdirSync(paths.snapshotDir, { recursive: true });
    await write(s, [item("action.cancel", "Stopp", "Abbrechen")]);
    seen.push(...s.requests);
    expect(posts(seen)).toHaveLength(1);
    // The fake refuses a POST with the read token, so a confirmed write proves the write token was used.
    const noWrite = await start(s.project, config, { app: { read: READ, write: READ } });
    const r = await write(noWrite, [item("action.cancel", "Halt", "Stopp")]);
    expect(r.items[0]!.status).toBe("failed");
    expect(r.items[0]!.message).toMatch(/401/);
    expect(r.items[0]!.message).not.toContain(READ);
  });
});
