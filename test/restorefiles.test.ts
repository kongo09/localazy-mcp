import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { resolvePaths, type Paths } from "../src/config.js";
import { alignExport, type RestoreSet } from "../src/restorefiles.js";
import type { Entry } from "../src/types.js";
import { k, setup, type FakeProject } from "./helpers.js";

let home: string;
let paths: Paths;

const READ = "tok-read-0000000000";
const WRITE = "tok-write-111111111";

const EXPORT_DE = JSON.stringify(
  {
    action: { cancel: "Abbrechen", save: "Save" },
    unread: { one: "%(count)s Nachricht", other: "%(count)s Nachrichten" },
    brand: "Beacon",
    left: { only: "Untranslated" },
  },
  null,
  2,
);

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
          k("a4", ["brand"], "Beacon", "-14"),
          k("a5", ["left", "only"], "Untranslated", "-15"),
        ],
        de: [
          k("a1", ["action", "cancel"], "Abbrechen", "-21"),
          k("a3", ["unread"], { "@one": "%(count)s Nachricht", "@other": "%(count)s Nachrichten" }, "-23"),
          // translated, and the same as the English
          k("a4", ["brand"], "Beacon", "-24"),
        ],
      },
    },
    exports: { f1: { de: EXPORT_DE } },
  };
}

const config = { projects: { app: { projectId: "app", keyJoiner: ".", writable: true } }, readOnly: false, snapshotDays: 2 };
const tokens = { app: { read: READ, write: WRITE } };
const never = async () => "no" as const;

const entry = (path: string[], source: Entry["source"], current: Entry["source"] | null): Entry =>
  ({ path, key: path.join("."), source, current: current === null ? null : { value: current, vid: "1" } }) as unknown as Entry;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "localazy-mcp-restore-"));
  paths = resolvePaths({ LOCALAZY_MCP_HOME: home });
});

afterEach(() => {
  rmSync(home, { recursive: true, force: true });
});

describe("removing English from an export", () => {
  it("removes English put in for untranslated strings and keeps translations equal to the English", () => {
    const root = JSON.parse(EXPORT_DE);
    const r = alignExport(root, [
      entry(["action", "cancel"], "Cancel", "Abbrechen"),
      entry(["action", "save"], "Save", null),
      entry(["unread"], { one: "%(count)s message", other: "%(count)s messages" }, { one: "%(count)s Nachricht", other: "%(count)s Nachrichten" }),
      entry(["brand"], "Beacon", "Beacon"),
      entry(["left", "only"], "Untranslated", null),
    ]);
    expect(r).toEqual({ translated: 3, confirmed: 3, corrected: [], unresolved: [], englishRemoved: 2, staleRemoved: [] });
    expect(root).toEqual({
      action: { cancel: "Abbrechen" },
      unread: { one: "%(count)s Nachricht", other: "%(count)s Nachrichten" },
      brand: "Beacon",
    });
  });

  it("handles plural suffixes and message wrappers, and leaves a parent of other keys alone", () => {
    const root = {
      count_one: "{{count}} item",
      count_other: "{{count}} items",
      stars_one: "{{count}} Stern",
      stars_other: "{{count}} Sterne",
      "page.title": { message: "Title" },
      "page.name": { message: "Name auf Deutsch" },
      group: { child: "Kind" },
    };
    const r = alignExport(root, [
      entry(["count"], { one: "{{count}} item", other: "{{count}} items" }, null),
      entry(["stars"], { one: "{{count}} star", other: "{{count}} stars" }, { one: "{{count}} Stern", other: "{{count}} Sterne" }),
      entry(["page.title"], "Title", null),
      entry(["page.name"], "Name", "Name auf Deutsch"),
      // an old key whose place is now taken by a group of keys
      entry(["group"], "Group", null),
      entry(["group", "child"], "Child", "Kind"),
    ]);
    expect(r).toMatchObject({ englishRemoved: 2, confirmed: 3, translated: 3, corrected: [], unresolved: [], staleRemoved: [] });
    const other = {
      "body:one": "{{count}} Sitzung",
      "body:other": "{{count}} Sitzungen",
      "head:one": "{{count}} device",
      "head:other": "{{count}} devices",
      members: { message: "{COUNT, plural, one {# weiteres} other {# weitere}}" },
      guests: { message: "{COUNT, plural, one {# guest} other {# guests}}" },
    };
    const r2 = alignExport(other, [
      entry(["body"], { one: "{{count}} session", other: "{{count}} sessions" }, { one: "{{count}} Sitzung", other: "{{count}} Sitzungen" }),
      entry(["head"], { one: "{{count}} device", other: "{{count}} devices" }, null),
      entry(["members"], { one: "# other", other: "# others" }, { one: "# weiteres", other: "# weitere" }),
      entry(["guests"], { one: "# guest", other: "# guests" }, null),
    ]);
    expect(r2).toMatchObject({ englishRemoved: 2, confirmed: 2, translated: 2, corrected: [], unresolved: [] });
    expect(Object.keys(other)).toEqual(["body:one", "body:other", "members"]);
    expect(root).toEqual({
      stars_one: "{{count}} Stern",
      stars_other: "{{count}} Sterne",
      "page.name": { message: "Name auf Deutsch" },
      group: { child: "Kind" },
    });
  });
});

describe("an export that is behind the key data", () => {
  it("gets the key data's text, in the file's own shape", () => {
    const root = {
      action: { cancel: "Abbrechen", save: "Speichern" },
      unread: { one: "alt", other: "alt" },
      gone: "Noch da",
      old: { child: "Kind" },
    };
    const r = alignExport(root, [
      entry(["action", "cancel"], "Cancel", "Abbrechen"),
      // changed a moment ago: the export still has the earlier text
      entry(["action", "save"], "Save", "Abspeichern"),
      entry(["unread"], { one: "%(count)s message", other: "%(count)s messages" }, { one: "%(count)s Nachricht", other: "%(count)s Nachrichten" }),
      // translated a moment ago: not in the export yet
      entry(["action", "new"], "New", "Neu"),
      // translation removed: the export still has it
      entry(["gone"], "Gone", null),
      // a deprecated key whose place a group has taken cannot be written
      entry(["old"], "Old", "Alt"),
      entry(["old", "child"], "Child", "Kind"),
    ]);
    expect(r).toEqual({
      translated: 6,
      confirmed: 2,
      corrected: ["action.save", "unread", "action.new"],
      unresolved: ["old"],
      englishRemoved: 0,
      staleRemoved: ["gone"],
    });
    expect(root).toEqual({
      action: { cancel: "Abbrechen", save: "Abspeichern", new: "Neu" },
      unread: { one: "%(count)s Nachricht", other: "%(count)s Nachrichten" },
      old: { child: "Kind" },
    });
  });

  it("leaves the text alone that a translated key shares its path with an old untranslated key", () => {
    const text = { join_count: { one: "%(count)s ist beigetreten", other: "%(count)s sind beigetreten" }, title: "Titel" };
    for (const order of [0, 1]) {
      const root = JSON.parse(JSON.stringify(text));
      const pair = [
        { ...entry(["join_count"], { one: "%(count)s joined", other: "%(count)s joined" }, null), deprecated: true } as Entry,
        entry(["join_count"], { one: "%(count)s joined", other: "%(count)s joined" }, { one: "%(count)s ist beigetreten", other: "%(count)s sind beigetreten" }),
      ];
      const r = alignExport(root, [...(order ? pair.reverse() : pair), entry(["title"], "Title", "Titel")]);
      expect(r).toEqual({ translated: 2, confirmed: 2, corrected: [], unresolved: [], englishRemoved: 0, staleRemoved: [] });
      expect(root).toEqual(text);
    }
    // two translated keys with one path: the current one is written, the old one is reported
    const root = { title: "Uralt" };
    const r = alignExport(root, [{ ...entry(["title"], "Title", "Alt"), key: "title (old)", deprecated: true } as Entry, entry(["title"], "Title", "Titel")]);
    expect(root).toEqual({ title: "Titel" });
    expect(r).toMatchObject({ corrected: ["title"], unresolved: ["title (old)"] });
  });

  it("corrects plural suffixes and message wrappers, and adds nothing when the shape is in doubt", () => {
    const root: Record<string, unknown> = {
      "body:one": "{{count}} alt",
      "body:other": "{{count}} alt",
      "page.name": { message: "Alter Name" },
      "page.ok": { message: "OK" },
      members: { message: "{COUNT, plural, one {# altes} other {# alte}}" },
    };
    const r = alignExport(root as never, [
      entry(["body"], { one: "{{count}} session", other: "{{count}} sessions" }, { one: "{{count}} Sitzung", other: "{{count}} Sitzungen" }),
      entry(["page.name"], "Name", "Neuer Name"),
      entry(["page.ok"], "OK", "OK"),
      entry(["page.new"], "New", "Neu"),
      entry(["members"], { one: "# other", other: "# others" }, { one: "# weiteres", other: "# weitere" }),
      entry(["guests"], { one: "# guest", other: "# guests" }, { one: "# Gast", other: "# Gäste" }),
    ]);
    expect(r.corrected).toEqual(["body", "page.name", "page.new"]);
    // an ICU plural is not rewritten, and a missing plural is not added to a file without a plural to copy
    expect(r.unresolved).toEqual(["members", "guests"]);
    expect(root).toMatchObject({
      "body:one": "{{count}} Sitzung",
      "body:other": "{{count}} Sitzungen",
      "page.name": { message: "Neuer Name" },
      "page.new": { message: "Neu" },
    });
  });
});

describe("restore files", () => {
  it("writes one set per process and day, with details, and prunes old sets", async () => {
    let now = new Date("2026-03-01T10:00:00Z");
    const s = setup(paths, config, tokens, [project()], () => now);
    await s.service.setWorkingLanguage("de", never);

    const first = await s.restoreFiles.ensure("app", "de");
    expect(first.created).toBe(true);
    expect(first.name).toBe("2026-03-01T10-00-00Z");
    expect(JSON.parse(readFileSync(join(first.folder, "for_f1", "de.json"), "utf8"))).toEqual({
      action: { cancel: "Abbrechen" },
      unread: { one: "%(count)s Nachricht", other: "%(count)s Nachrichten" },
      brand: "Beacon",
    });
    const info = JSON.parse(readFileSync(join(first.folder, "_restore-info.json"), "utf8")) as RestoreSet;
    expect(info.code).toBe("de");
    expect(info.files).toEqual([
      { file: "for_f1/de.json", localazy_file: "f1.json", type: "json", translated_strings: 3, confirmed_in_file: 3, english_removed: 2 },
    ]);

    now = new Date("2026-03-01T15:00:00Z");
    const again = await s.restoreFiles.ensure("app", "de");
    expect(again).toMatchObject({ created: false, name: first.name });

    now = new Date("2026-03-02T11:00:00Z");
    expect((await s.restoreFiles.ensure("app", "de")).created).toBe(true);
    now = new Date("2026-03-04T10:00:00Z");
    expect((await s.restoreFiles.ensure("app", "de")).created).toBe(true);
    // snapshotDays is 2: the set of 1 March is gone, the one of 2 March is still inside the window
    expect(s.restoreFiles.list("app", "de").map((x) => x.name)).toEqual(["2026-03-04T10-00-00Z", "2026-03-02T11-00-00Z"]);
    expect(s.requests.filter((r) => r.includes("/download/"))).toHaveLength(3);
    expect(s.requests.filter((r) => r.startsWith("POST "))).toEqual([]);
  });

  it("never names a file after the source file, and says how to upload", async () => {
    const s = setup(paths, config, tokens, [project()]);
    await s.service.setWorkingLanguage("de", never);
    const r = await s.restoreFiles.ensure("app", "de");
    const all = readdirSync(r.folder, { recursive: true }).map(String);
    // The fake's source file is f1.json. A restore file under that name is taken as English by Localazy.
    expect(all.filter((f) => /(^|[\\/])f1\.json$/.test(f))).toEqual([]);
    const readme = readFileSync(join(r.folder, "_READ_ME_FIRST.txt"), "utf8");
    expect(readme).toMatch(/DO NOT upload them with the NEW FILE button/);
    expect(readme).toMatch(/for_f1\/de\.json -> f1\.json/);
  });

  it("stores an untouched export byte for byte", async () => {
    const p = project();
    const text = '{"action":{"cancel":"Abbrechen"},"unread":{"one":"%(count)s Nachricht","other":"%(count)s Nachrichten"},"brand":"Beacon"}';
    p.exports = { f1: { de: text } };
    const s = setup(paths, config, tokens, [p]);
    await s.service.setWorkingLanguage("de", never);
    const r = await s.restoreFiles.ensure("app", "de");
    expect(readFileSync(join(r.folder, "for_f1", "de.json"), "utf8")).toBe(text);
  });

  it("copies the set to the backup folder", async () => {
    const backupDir = join(home, "backup");
    const s = setup(paths, { ...config, backupDir }, tokens, [project()]);
    await s.service.setWorkingLanguage("de", never);
    const r = await s.restoreFiles.ensure("app", "de");
    expect(r.warning).toBeUndefined();
    expect(readdirSync(join(backupDir, "restore-files", "app", "de", r.name)).sort()).toEqual(["_READ_ME_FIRST.txt", "_expected.json", "_restore-info.json", "for_f1"]);
  });

  it("a failed download leaves no folder, does not stop a write, and is reported", async () => {
    const p = project();
    p.exports = {};
    const s = setup(paths, config, tokens, [p]);
    s.writer.restoreFiles = s.restoreFiles;
    await s.service.setWorkingLanguage("de", never);
    const items = [{ code_key: "action.save", english: "Save", new: "Speichern" }];
    await s.writer.submit("app", "de", items, true);
    const out = (await s.writer.submit("app", "de", items, false)) as { summary: { confirmed: number }; problems?: string[]; restore_files?: string };
    expect(out.summary.confirmed).toBe(1);
    expect(out.restore_files).toBeUndefined();
    expect(out.problems?.join(" ")).toMatch(/restore files for app \/ de could not be made/);
    expect(existsSync(join(paths.restoreDir, "app", "de")) ? readdirSync(join(paths.restoreDir, "app", "de")) : []).toEqual([]);
    const b = s.writer.backups("app", "de") as { restore_files: { problem?: string; sets: unknown[] } };
    expect(b.restore_files.problem).toMatch(/could not be made/);
    expect(b.restore_files.sets).toEqual([]);
  });

  it("is made before the first write and named in the result and in list_backups", async () => {
    const s = setup(paths, config, tokens, [project()]);
    s.writer.restoreFiles = s.restoreFiles;
    await s.service.setWorkingLanguage("de", never);
    const items = [{ code_key: "action.save", english: "Save", new: "Speichern" }];
    await s.writer.submit("app", "de", items, true);
    expect(s.requests.filter((r) => r.includes("/download/"))).toEqual([]);
    const out = (await s.writer.submit("app", "de", items, false)) as { restore_files: string; problems?: string[] };
    expect(out.problems).toBeUndefined();
    const download = s.requests.findIndex((r) => r.includes("/download/"));
    const post = s.requests.findIndex((r) => r.startsWith("POST "));
    expect(download).toBeGreaterThan(-1);
    expect(download).toBeLessThan(post);
    expect(existsSync(join(out.restore_files, "for_f1", "de.json"))).toBe(true);
    const b = s.writer.backups("app", "de") as { restore_files: { sets: { folder: string; files: string[] }[] } };
    expect(b.restore_files.sets).toEqual([expect.objectContaining({ folder: out.restore_files, files: ["for_f1/de.json"] })]);
  });

  it("starts in the background when a writable project is read, and not for a read-only one", async () => {
    const s = setup(paths, config, tokens, [project()]);
    s.service.restoreFiles = s.restoreFiles;
    await s.service.setWorkingLanguage("de", never);
    await s.service.getStrings("app", ["action.cancel"]);
    await s.restoreFiles.ensure("app", "de");
    expect(s.requests.filter((r) => r.includes("/download/"))).toHaveLength(1);

    rmSync(home, { recursive: true, force: true });
    home = mkdtempSync(join(tmpdir(), "localazy-mcp-restore-"));
    paths = resolvePaths({ LOCALAZY_MCP_HOME: home });
    const ro = setup(paths, { ...config, readOnly: true }, tokens, [project()]);
    ro.service.restoreFiles = ro.restoreFiles;
    await ro.service.setWorkingLanguage("de", never);
    await ro.service.getStrings("app", ["action.cancel"]);
    expect(ro.requests.filter((r) => r.includes("/download/"))).toEqual([]);
    expect(existsSync(paths.restoreDir)).toBe(false);
  });

  it("corrects a stale export, says so, and the check finds what an upload left undone", async () => {
    const p = project();
    // The export is behind: it still has the text from before the last change to action.cancel.
    p.exports = { f1: { de: EXPORT_DE.replace('"Abbrechen"', '"Abbruch"') } };
    const s = setup(paths, config, tokens, [p]);
    s.writer.restoreFiles = s.restoreFiles;
    await s.service.setWorkingLanguage("de", never);
    const r = await s.restoreFiles.ensure("app", "de");
    expect(r).toMatchObject({ corrected: 1, notInFiles: 0 });
    expect(r.warning).toMatch(/export was behind its key data for 1 string/);
    expect(JSON.parse(readFileSync(join(r.folder, "for_f1", "de.json"), "utf8")).action.cancel).toBe("Abbrechen");
    const info = JSON.parse(readFileSync(join(r.folder, "_restore-info.json"), "utf8")) as RestoreSet;
    expect(info.files[0]).toMatchObject({ confirmed_in_file: 3, corrected_from_key_data: ["action.cancel"] });

    const clean = (await s.writer.checkRestore("app", "de", { restore_files: "latest" })) as { result: string; summary: { same: number } };
    expect(clean.result).toBe("Localazy matches the backup.");
    expect(clean.summary.same).toBe(5);

    // Two strings change after the backup: one through the server, one translated for the first time.
    const items = [
      { code_key: "action.cancel", english: "Cancel", existing: "Abbrechen", new: "Stopp" },
      { code_key: "action.save", english: "Save", new: "Speichern" },
    ];
    await s.writer.submit("app", "de", items, true);
    await s.writer.submit("app", "de", items, false);
    const posts = s.requests.filter((x) => x.startsWith("POST ")).length;
    const after = (await s.writer.checkRestore("app", "de", { restore_files: r.name })) as {
      result: string;
      summary: Record<string, number>;
      differences: { key: string; what: string; in_backup: unknown; in_localazy_now: unknown; last_write_by_this_server?: string }[];
    };
    expect(after.result).toBe("2 string(s) differ from the backup.");
    expect(after.summary).toMatchObject({ same: 3, differs: 1, added_since: 1, missing_now: 0 });
    expect(after.differences).toEqual([
      expect.objectContaining({ key: "action.cancel", what: "differs", in_backup: "Abbrechen", in_localazy_now: "Stopp" }),
      expect.objectContaining({ key: "action.save", what: "added_since", in_backup: null, in_localazy_now: "Speichern" }),
    ]);
    expect(after.differences[0]!.last_write_by_this_server).toMatch(/submit, session test-session/);
    // the check writes nothing
    expect(s.requests.filter((x) => x.startsWith("POST ")).length).toBe(posts);

    // The snapshot taken before that write can be compared with in the same way.
    const snap = (await s.writer.checkRestore("app", "de", { snapshot: "latest" })) as { summary: Record<string, number> };
    expect(snap.summary).toMatchObject({ differs: 1, added_since: 1 });
    await expect(s.writer.checkRestore("app", "de", { restore_files: "nope" })).rejects.toThrow(/No set of restore files "nope"/);
  });
});
