import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { resolvePaths, type Paths } from "../src/config.js";
import { Rejection, type SubmitItem } from "../src/write.js";
import { k, setup as build, type FakeComment, type FakeProject } from "./helpers.js";

let home: string;
let paths: Paths;

const READ = "tok-read-0000000000";
const WRITE = "tok-write-111111111";

const comment = (id: string, text: string, extra: Partial<FakeComment> = {}): FakeComment => ({
  id,
  userId: "_u_translator",
  text,
  edited: false,
  updatedAt: "2026-12-01T10:00:00.000Z",
  ...extra,
});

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
        en: [k("a1", ["action", "cancel"], "Cancel", "-11"), k("a2", ["action", "save"], "Save", "-12"), k("a3", ["greeting"], "Hello", "-13")],
        de: [k("a1", ["action", "cancel"], "Abbrechen", "21"), k("a2", ["action", "save"], "Sichern", "22")],
      },
    },
    comments: {
      a1: {
        en: [comment("_c_en1", "Is this the dialog button or the menu entry?")],
        de: [comment("_c_de1", "Abbrechen, wie im Glossar."), comment("_c_de2", "Geändert von Verwerfen.", { edited: true })],
      },
    },
  };
}

const config = { projects: { app: { projectId: "app", keyJoiner: ".", writable: true } }, readOnly: false, maxWritesPerDay: 5 };
const tokens = { app: { read: READ, write: WRITE } };
const yes = async () => "yes" as const;
const no = async () => "no" as const;

async function start(p: FakeProject = project(), cfg: unknown = config, now?: () => Date) {
  const s = build(paths, cfg, tokens, [p], now);
  await s.service.setWorkingLanguage("de", no);
  return { ...s, project: p };
}

const commentRequests = (requests: string[]) => requests.filter((r) => r.includes("/comments/"));

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "localazy-mcp-comments-"));
  mkdirSync(home, { recursive: true });
  paths = resolvePaths({ LOCALAZY_MCP_HOME: home } as NodeJS.ProcessEnv);
});

afterEach(() => {
  rmSync(home, { recursive: true, force: true });
});

describe("get_comments", () => {
  it("returns both threads of a key, source language first", async () => {
    const s = await start();
    const r = (await s.service.getComments("app", ["action.cancel", "nope"])) as {
      strings: { key: string; comments_total: number; comments: Record<string, { id: string; text: string; edited?: true; by_user_id: string }[]> }[];
      unknown_keys?: string[];
    };
    expect(r.unknown_keys).toEqual(["nope"]);
    expect(r.strings).toHaveLength(1);
    const c = r.strings[0]!;
    expect(c.key).toBe("action.cancel");
    expect(c.comments_total).toBe(3);
    expect(Object.keys(c.comments)).toEqual(["en", "de"]);
    expect(c.comments.en!.map((x) => x.text)).toEqual(["Is this the dialog button or the menu entry?"]);
    expect(c.comments.de!.map((x) => x.id)).toEqual(["_c_de1", "_c_de2"]);
    expect(c.comments.de![1]!.edited).toBe(true);
    expect(c.comments.de![0]!.edited).toBeUndefined();
    expect(c.comments.de![0]!.by_user_id).toBe("_u_translator");
    expect(commentRequests(s.requests)).toHaveLength(2);
    // Never shown before: every comment is new, and the look is recorded.
    expect((c as { comments_new?: number; last_look: unknown }).comments_new).toBe(3);
    expect((c as { last_look: unknown }).last_look).toBe("never through this server");
    expect(c.comments.en![0]!).toMatchObject({ new_since_last_look: true });
    expect((r as { comments_new?: number }).comments_new).toBe(3);
    expect(existsSync(join(paths.commentsDir, "app.json"))).toBe(true);
  });

  it("flags only comments not shown before, and edits since", async () => {
    let t = Date.parse("2026-12-14T10:00:00Z");
    const s = await start(project(), config, () => new Date(t));
    await s.service.getComments("app", ["action.cancel"]);
    t += 60_000;
    s.project.comments!.a1!.en!.push(comment("_c_en2", "The dialog button."));
    s.project.comments!.a1!.de![0]!.text = "Abbrechen, siehe Glossar.";
    s.project.comments!.a1!.de![0]!.edited = true;
    const r = (await s.service.getComments("app", ["action.cancel"])) as {
      comments_new?: number;
      strings: { comments_new?: number; last_look: Record<string, string>; comments: Record<string, Record<string, unknown>[]> }[];
    };
    const c = r.strings[0]!;
    expect(c.comments_new).toBe(1);
    expect(c.last_look).toEqual({ en: "2026-12-14T10:00:00.000Z", de: "2026-12-14T10:00:00.000Z" });
    expect(c.comments.en!.map((x) => x.new_since_last_look)).toEqual([undefined, true]);
    expect(c.comments.de!.map((x) => x.edited_since_last_look)).toEqual([true, undefined]);
    expect(c.comments.de![1]!.new_since_last_look).toBeUndefined(); // was edited already when first shown
    // Shown now: a third look flags nothing.
    const r3 = (await s.service.getComments("app", ["action.cancel"])) as { comments_new?: number };
    expect(r3.comments_new).toBeUndefined();
  });

  it("keeps the record across server starts", async () => {
    const s = await start();
    await s.service.getComments("app", ["action.cancel"]);
    const again = await start(s.project);
    s.project.comments!.a1!.de!.push(comment("_c_de3", "Neu."));
    const r = (await again.service.getComments("app", ["action.cancel"])) as { strings: { comments_new?: number }[] };
    expect(r.strings[0]!.comments_new).toBe(1);
  });

  it("gives empty threads for a key without comments and resolves key ids", async () => {
    const s = await start();
    const r = (await s.service.getComments("app", ["a3"])) as { strings: { key: string; comments_total: number; comments: Record<string, unknown[]> }[] };
    expect(r.strings[0]!.key).toBe("greeting");
    expect(r.strings[0]!.comments_total).toBe(0);
    expect(r.strings[0]!.comments).toEqual({ en: [], de: [] });
  });

  it("refuses without a working language", async () => {
    const s = build(paths, config, tokens, [project()]);
    await expect(s.service.getComments("app", ["a1"])).rejects.toThrow(/working language/);
  });
});

describe("add_comment", () => {
  it("refuses a key whose comments were not read", async () => {
    const s = await start();
    await expect(s.writer.addComment("app", "de", "action.cancel", "Cancel", "Hallo", yes)).rejects.toThrow(/have not been read/);
    expect(commentRequests(s.requests).filter((r) => r.startsWith("POST"))).toHaveLength(0);
    expect(s.audit.read()).toHaveLength(0);
  });

  it("posts after a read, asks the user, logs to the audit and reads back", async () => {
    const s = await start();
    await s.service.getComments("app", ["action.cancel"]);
    const asked: string[] = [];
    const r = (await s.writer.addComment("app", "de", "action.cancel", "Cancel", "  Bitte Abbrechen lassen.  ", async (m) => {
      asked.push(m);
      return "yes";
    })) as { status: string; comment_id: string; language_code: string; comments_now: Record<string, { id: string; text: string }[]> };
    expect(asked).toHaveLength(1);
    expect(asked[0]).toContain("Key: action.cancel");
    expect(asked[0]).toContain("English: Cancel");
    expect(asked[0]).toContain("Translation: Abbrechen");
    expect(asked[0]).toMatch(/File: \S+/);
    expect(asked[0]).toContain("Bitte Abbrechen lassen.");
    expect(r.status).toBe("added");
    expect(r.language_code).toBe("de");
    expect(r.comments_now.de!.map((c) => c.text)).toEqual(["Abbrechen, wie im Glossar.", "Geändert von Verwerfen.", "Bitte Abbrechen lassen."]);
    expect(r.comments_now.en).toHaveLength(1);
    const posts = commentRequests(s.requests).filter((x) => x.startsWith("POST"));
    expect(posts).toHaveLength(1);
    expect(posts[0]).toMatch(/\/projects\/app\/keys\/a1\/comments\/de$/);
    expect(s.bodies.at(-1)).toEqual({ text: "Bitte Abbrechen lassen." });
    expect(s.project.comments!.a1!.de).toHaveLength(3);
    const lines = s.audit.read();
    expect(lines.map((l) => [l.kind, l.phase, l.ok])).toEqual([
      ["comment", "intent", undefined],
      ["comment", "result", true],
    ]);
    expect(lines[1]!.value).toBe("Bitte Abbrechen lassen.");
    expect(lines[1]!.commentId).toBe(r.comment_id);
    expect(lines[1]!.key).toBe("action.cancel");
    expect(lines[1]!.code).toBe("de");
    expect(s.audit.writesToday()).toBe(0);
    // The read-back after the post does not count as a read: a second comment needs get_comments again.
    await expect(s.writer.addComment("app", "de", "action.cancel", "Cancel", "Noch eins", yes)).rejects.toThrow(/have not been read/);
    expect(commentRequests(s.requests).filter((x) => x.startsWith("POST"))).toHaveLength(1);
    await s.service.getComments("app", ["action.cancel"]);
    const r2 = (await s.writer.addComment("app", "de", "action.cancel", "Cancel", "Noch eins", yes)) as { status: string };
    expect(r2.status).toBe("added");
    expect(s.project.comments!.a1!.de).toHaveLength(4);
  });

  it("refuses when a thread changed since the read", async () => {
    const s = await start();
    await s.service.getComments("app", ["action.cancel"]);
    s.project.comments!.a1!.en!.push(comment("_c_en2", "Dialog button."));
    await expect(s.writer.addComment("app", "de", "action.cancel", "Cancel", "Noch etwas", yes)).rejects.toSatisfy((e: unknown) => {
      const r = e as Rejection;
      const now = r.details.comments_now as Record<string, unknown[]>;
      return r.message.includes("changed since") && now.en!.length === 2;
    });
    expect(commentRequests(s.requests).filter((r) => r.startsWith("POST"))).toHaveLength(0);
  });

  it("refuses an edited comment as a change", async () => {
    const s = await start();
    await s.service.getComments("app", ["action.cancel"]);
    s.project.comments!.a1!.de![0]!.text = "Abbrechen, siehe Glossar.";
    await expect(s.writer.addComment("app", "de", "action.cancel", "Cancel", "Noch etwas", yes)).rejects.toThrow(/changed since/);
  });

  it("refuses when the user declines, and needs a new read afterwards", async () => {
    const s = await start();
    await s.service.getComments("app", ["action.cancel"]);
    await expect(s.writer.addComment("app", "de", "action.cancel", "Cancel", "Nein?", no)).rejects.toThrow(/declined/);
    expect(commentRequests(s.requests).filter((r) => r.startsWith("POST"))).toHaveLength(0);
    expect(s.audit.read()).toHaveLength(0);
    await expect(s.writer.addComment("app", "de", "action.cancel", "Cancel", "Nein?", yes)).rejects.toThrow(/have not been read/);
  });

  it("refuses a read that is older than 30 minutes", async () => {
    let t = Date.parse("2026-12-14T10:00:00Z");
    const s = await start(project(), config, () => new Date(t));
    await s.service.getComments("app", ["action.cancel"]);
    t += 31 * 60_000;
    await expect(s.writer.addComment("app", "de", "action.cancel", "Cancel", "Spät", yes)).rejects.toThrow(/have not been read/);
  });

  it("a read for reference in another language does not count", async () => {
    const p = project();
    p.languages.push({ id: 3, code: "fr" });
    const s = await start(p);
    await s.service.getComments("app", ["action.cancel"], "fr");
    await expect(s.writer.addComment("app", "de", "action.cancel", "Cancel", "Hallo", yes)).rejects.toThrow(/have not been read/);
  });

  it("refuses another language than the working one, a read-only project and an unknown key", async () => {
    const s = await start();
    await s.service.getComments("app", ["action.cancel"]);
    await expect(s.writer.addComment("app", "en", "action.cancel", "Cancel", "Hallo", yes)).rejects.toThrow(/working language/);
    await expect(s.writer.addComment("app", "de", "action.nope", "Nope", "Hallo", yes)).rejects.toThrow(/not found/);
    await expect(s.writer.addComment("app", "de", "action.cancel", "Cancel", "   ", yes)).rejects.toThrow(/empty/);
    expect(commentRequests(s.requests).filter((r) => r.startsWith("POST"))).toHaveLength(0);

    const ro = await start(project(), { ...config, readOnly: true });
    await ro.service.getComments("app", ["action.cancel"]);
    await expect(ro.writer.addComment("app", "de", "action.cancel", "Cancel", "Hallo", yes)).rejects.toThrow(/read-only/);
  });

  it("wants the key by name and its English, so the approval prompt shows where the comment goes", async () => {
    const s = await start();
    await s.service.getComments("app", ["action.cancel"]);
    await expect(s.writer.addComment("app", "de", "a1", "Cancel", "Hallo", yes)).rejects.toThrow(/by its name, "action.cancel"/);
    await expect(s.writer.addComment("app", "de", "action.cancel", "Save", "Hallo", yes)).rejects.toSatisfy((e: unknown) => {
      expect((e as Error).message).toMatch(/does not match the English/);
      expect((e as Rejection).details).toMatchObject({ key: "action.cancel", source: "Cancel" });
      return true;
    });
    await expect(s.writer.changeComment("delete", "app", "de", "action.cancel", "Cancel?", "_c_de2", undefined, yes)).rejects.toThrow(/does not match the English/);
    expect(commentRequests(s.requests).filter((r) => !r.startsWith("GET"))).toHaveLength(0);
    // A client holding the tool list from before source existed sends none: refused with the reason.
    await expect(s.writer.addComment("app", "de", "a1", undefined, "Hallo", yes)).rejects.toThrow(/has no source.*new conversation/s);
    await expect(s.writer.changeComment("edit", "app", "de", "action.cancel", undefined, "_c_de2", "Neu", yes)).rejects.toThrow(/has no source/);
    expect(commentRequests(s.requests).filter((r) => !r.startsWith("GET"))).toHaveLength(0);
    // Spacing does not matter; another path spelling of the name is still a name.
    const r = (await s.writer.addComment("app", "de", "action|cancel", "  Cancel ", "Hallo", yes)) as { status: string };
    expect(r.status).toBe("added");
  });

  it("reports a refusal by Localazy and records it", async () => {
    const s = await start();
    await s.service.getComments("app", ["action.cancel"]);
    // Take the write token away after the read: the fake answers the POST with 401.
    s.project.writeToken = "other";
    await expect(s.writer.addComment("app", "de", "action.cancel", "Cancel", "Hallo", yes)).rejects.toThrow(/did not accept/);
    const lines = s.audit.read();
    expect(lines.map((l) => [l.phase, l.ok])).toEqual([
      ["intent", undefined],
      ["result", false],
    ]);
    expect(readdirSync(paths.auditDir)).toHaveLength(1);
    expect(readFileSync(join(paths.auditDir, readdirSync(paths.auditDir)[0]!), "utf8")).toContain('"kind":"comment"');
  });

  it("is listed in list_backups as a comment, not as a write", async () => {
    const s = await start();
    await s.service.getComments("app", ["action.cancel"]);
    await s.writer.addComment("app", "de", "action.cancel", "Cancel", "Hallo", yes);
    const b = s.writer.backups("app", "de") as { sessions: { written: number; comments: number; failed: number }[]; daily_cap: string };
    expect(b.sessions).toEqual([expect.objectContaining({ written: 0, comments: 1, failed: 0 })]);
    expect(b.daily_cap).toMatch(/^0 of 5/);
  });
});

describe("check_comments", () => {
  it("lists keys with comments not shown before, and leaves them listed until looked at", async () => {
    const s = await start();
    const r = (await s.service.checkComments("app", "any", undefined, undefined, 20, 0, false)) as {
      selected: number;
      checked: number;
      with_comments: number;
      comments_new: number;
      next_offset?: number;
      keys_with_news: { key: string; comments_total: number; new_comments: Record<string, { text: string }[]>; last_look: unknown }[];
    };
    expect(r.selected).toBe(3);
    expect(r.checked).toBe(3);
    expect(r.next_offset).toBeUndefined();
    expect(r.with_comments).toBe(1);
    expect(r.comments_new).toBe(3);
    expect(r.keys_with_news.map((x) => x.key)).toEqual(["action.cancel"]);
    expect(r.keys_with_news[0]!.new_comments.en!.map((c) => c.text)).toEqual(["Is this the dialog button or the menu entry?"]);
    expect(r.keys_with_news[0]!.last_look).toBe("never through this server");
    expect(commentRequests(s.requests)).toHaveLength(6);
    // Not marked as shown: listed again; after get_comments it is not.
    const r2 = (await s.service.checkComments("app", "any", undefined, undefined, 20, 0, false)) as { comments_new: number };
    expect(r2.comments_new).toBe(3);
    await s.service.getComments("app", ["action.cancel"]);
    const r3 = (await s.service.checkComments("app", "any", undefined, undefined, 20, 0, false)) as { comments_new: number; keys_with_news: unknown[]; with_comments: number };
    expect(r3.comments_new).toBe(0);
    expect(r3.keys_with_news).toEqual([]);
    expect(r3.with_comments).toBe(1);
  });

  it("can mark what it found as shown, and pages", async () => {
    const s = await start();
    const first = (await s.service.checkComments("app", "any", undefined, undefined, 2, 0, true)) as { checked: number; next_offset?: number; comments_new: number };
    expect(first.checked).toBe(2);
    expect(first.next_offset).toBe(2);
    expect(first.comments_new).toBe(3);
    const second = (await s.service.checkComments("app", "any", undefined, undefined, 2, 2, true)) as { checked: number; next_offset?: number; comments_new: number };
    expect(second.checked).toBe(1);
    expect(second.next_offset).toBeUndefined();
    const again = (await s.service.checkComments("app", "any", undefined, undefined, 20, 0, false)) as { comments_new: number };
    expect(again.comments_new).toBe(0);
  });

  it("narrows to a queue, a file or named keys", async () => {
    const s = await start();
    const untranslated = (await s.service.checkComments("app", "untranslated", undefined, undefined, 20, 0, false)) as { selected: number; keys_with_news: { key: string }[] };
    expect(untranslated.selected).toBe(1); // greeting
    expect(untranslated.keys_with_news).toEqual([]);
    const named = (await s.service.checkComments("app", "any", undefined, ["a1", "greeting"], 20, 0, false)) as { selected: number; keys_with_news: { key: string }[] };
    expect(named.selected).toBe(2);
    expect(named.keys_with_news.map((x) => x.key)).toEqual(["action.cancel"]);
    const other = (await s.service.checkComments("app", "any", "nope.json", undefined, 20, 0, false)) as { selected: number };
    expect(other.selected).toBe(0);
  });
});

describe("preview_translations", () => {
  const item = (key: string, english: string, existing: string | undefined, value: string): SubmitItem => ({ code_key: key, english, existing, new: value });

  it("shows the comments of the strings, flags new ones, and counts them as shown", async () => {
    const s = await start();
    const r = (await s.writer.submit("app", "de", [item("action.cancel", "Cancel", "Abbrechen", "Verwerfen"), item("greeting", "Hello", undefined, "Hallo")], true)) as {
      comments_new?: number;
      next: string;
      items: { key: string; comments?: Record<string, { text: string; new_since_last_look?: true }[]>; comments_new?: number }[];
    };
    expect(r.comments_new).toBe(3);
    expect(r.next).toMatch(/not shown before/);
    expect(r.items[0]!.comments_new).toBe(3);
    expect(r.items[0]!.comments!.de!.map((c) => c.new_since_last_look)).toEqual([true, true]);
    expect(r.items[1]!.comments).toBeUndefined(); // no comments: nothing shown
    expect(commentRequests(s.requests)).toHaveLength(4);
    const again = (await s.writer.submit("app", "de", [item("action.cancel", "Cancel", "Abbrechen", "Verwerfen")], true)) as { comments_new?: number; next: string; items: { comments?: unknown; comments_new?: number }[] };
    expect(again.comments_new).toBeUndefined();
    expect(again.next).not.toMatch(/not shown before/);
    expect(again.items[0]!.comments).toBeDefined();
    expect(again.items[0]!.comments_new).toBeUndefined();
  });

  it("the preview's read counts for add_comment", async () => {
    const s = await start();
    await s.writer.submit("app", "de", [item("action.cancel", "Cancel", "Abbrechen", "Verwerfen")], true);
    const r = (await s.writer.addComment("app", "de", "action.cancel", "Cancel", "Aus der Vorschau.", yes)) as { status: string };
    expect(r.status).toBe("added");
  });

  it("goes on without comments when the endpoint is gone, and says so", async () => {
    const p = project();
    p.commentsGone = true;
    const s = await start(p);
    const r = (await s.writer.submit("app", "de", [item("action.cancel", "Cancel", "Abbrechen", "Verwerfen")], true)) as {
      would_write: number;
      comments_new?: number;
      problems?: string[];
      items: { comments?: unknown }[];
    };
    expect(r.would_write).toBe(1);
    expect(r.comments_new).toBeUndefined();
    expect(r.items[0]!.comments).toBeUndefined();
    expect(r.problems).toEqual([expect.stringMatching(/comments of action.cancel could not be read: Localazy answered 404/)]);
    const g = (await s.service.getComments("app", ["action.cancel"])) as { strings: { comments: unknown }[] };
    expect(g.strings[0]!.comments).toMatch(/not available: Localazy answered 404/);
    const c = (await s.service.checkComments("app", "any", undefined, ["a1"], 20, 0, false)) as { not_checked?: { key: string }[]; keys_with_news: unknown[] };
    expect(c.keys_with_news).toEqual([]);
    expect(c.not_checked?.map((x) => x.key)).toEqual(["action.cancel"]);
  });
});

describe("edit_comment and delete_comment", () => {
  /** A comment posted through the server, with the threads read again afterwards. */
  async function posted(s: Awaited<ReturnType<typeof start>>, text = "Vom Server.") {
    await s.service.getComments("app", ["action.cancel"]);
    const r = (await s.writer.addComment("app", "de", "action.cancel", "Cancel", text, yes)) as { comment_id: string };
    await s.service.getComments("app", ["action.cancel"]);
    return r.comment_id;
  }
  const puts = (requests: string[]) => requests.filter((r) => r.startsWith("PUT ") || r.startsWith("DELETE "));

  it("edits its own last comment, asks first, logs it and reads back", async () => {
    const s = await start();
    const id = await posted(s);
    const asked: string[] = [];
    const r = (await s.writer.changeComment("edit", "app", "de", "action.cancel", "Cancel", id, " Vom Server, berichtigt. ", async (m) => {
      asked.push(m);
      return "yes";
    })) as { status: string; previous_text: string; comments_now: Record<string, { id: string; text: string; edited?: true }[]> };
    expect(asked[0]).toContain("Vom Server.");
    expect(asked[0]).toContain("Vom Server, berichtigt.");
    expect(r.status).toBe("edited");
    expect(r.previous_text).toBe("Vom Server.");
    const last = r.comments_now.de!.at(-1)!;
    expect(last).toMatchObject({ id, text: "Vom Server, berichtigt.", edited: true });
    expect(puts(s.requests)).toEqual([expect.stringMatching(/^PUT .*\/keys\/a1\/comments\/de\/_c1$/)]);
    expect(s.bodies.at(-1)).toEqual({ text: "Vom Server, berichtigt." });
    const lines = s.audit.read().filter((l) => l.kind === "comment_edit");
    expect(lines.map((l) => [l.phase, l.ok, l.previous, l.value, l.commentId])).toEqual([
      ["intent", undefined, "Vom Server.", "Vom Server, berichtigt.", id],
      ["result", true, "Vom Server.", "Vom Server, berichtigt.", id],
    ]);
    // Shown by the user's own change: not new on the next look.
    const g = (await s.service.getComments("app", ["action.cancel"])) as { comments_new?: number };
    expect(g.comments_new).toBeUndefined();
  });

  it("deletes its own last comment and keeps the text in the audit log", async () => {
    const s = await start();
    const id = await posted(s);
    const r = (await s.writer.changeComment("delete", "app", "de", "action.cancel", "Cancel", id, undefined, yes)) as { status: string; comments_now: Record<string, { id: string }[]> };
    expect(r.status).toBe("deleted");
    expect(r.comments_now.de!.map((c) => c.id)).toEqual(["_c_de1", "_c_de2"]);
    expect(puts(s.requests)).toEqual([expect.stringMatching(/^DELETE .*\/comments\/de\/_c1$/)]);
    const line = s.audit.read().find((l) => l.kind === "comment_delete" && l.phase === "result")!;
    expect(line).toMatchObject({ ok: true, previous: "Vom Server.", value: "", commentId: id });
    // Gone: a second deletion is refused before anything is sent.
    await s.service.getComments("app", ["action.cancel"]);
    await expect(s.writer.changeComment("delete", "app", "de", "action.cancel", "Cancel", id, undefined, yes)).rejects.toThrow(/not in the de thread/);
    expect(puts(s.requests)).toHaveLength(1);
    const b = s.writer.backups("app", "de") as { sessions: { comments: number; written: number }[] };
    expect(b.sessions[0]).toMatchObject({ comments: 2, written: 0 });
  });

  it("refuses a comment that was not posted through the server", async () => {
    const s = await start();
    await s.service.getComments("app", ["action.cancel"]);
    await expect(s.writer.changeComment("delete", "app", "de", "action.cancel", "Cancel", "_c_de2", undefined, yes)).rejects.toThrow(/not posted through this server/);
    await expect(s.writer.changeComment("edit", "app", "de", "action.cancel", "Cancel", "_c_de2", "Anders", yes)).rejects.toThrow(/not posted through this server/);
    expect(puts(s.requests)).toHaveLength(0);
    expect(s.audit.read()).toHaveLength(0);
  });

  it("refuses its own comment once someone replied after it", async () => {
    const s = await start();
    const id = await posted(s);
    s.project.comments!.a1!.de!.push(comment("_c_de9", "Antwort eines anderen.", { userId: "_u_other" }));
    await s.service.getComments("app", ["action.cancel"]);
    await expect(s.writer.changeComment("delete", "app", "de", "action.cancel", "Cancel", id, undefined, yes)).rejects.toSatisfy((e: unknown) => {
      const r = e as Rejection;
      const after = r.details.followed_by as { id: string; by_user_id: string }[];
      return /not the last comment/.test(r.message) && after.length === 1 && after[0]!.id === "_c_de9" && after[0]!.by_user_id === "_u_other";
    });
    await expect(s.writer.changeComment("edit", "app", "de", "action.cancel", "Cancel", id, "Anders", yes)).rejects.toThrow(/not the last comment/);
    expect(puts(s.requests)).toHaveLength(0);
  });

  it("refuses without a read, after a change since the read, on a decline, and for another key", async () => {
    const s = await start();
    const id = await posted(s);
    const fresh = await start(s.project); // new server: no read in this session, but the audit log is shared
    await expect(fresh.writer.changeComment("delete", "app", "de", "action.cancel", "Cancel", id, undefined, yes)).rejects.toThrow(/have not been read/);
    await fresh.service.getComments("app", ["action.cancel"]);
    s.project.comments!.a1!.en!.push(comment("_c_en5", "Meanwhile."));
    await expect(fresh.writer.changeComment("delete", "app", "de", "action.cancel", "Cancel", id, undefined, yes)).rejects.toThrow(/changed since/);
    await fresh.service.getComments("app", ["action.cancel"]);
    await expect(fresh.writer.changeComment("delete", "app", "de", "action.cancel", "Cancel", id, undefined, no)).rejects.toThrow(/declined/);
    await expect(fresh.writer.changeComment("delete", "app", "de", "action.cancel", "Cancel", id, undefined, yes)).rejects.toThrow(/have not been read/);
    await fresh.service.getComments("app", ["action.save"]);
    await expect(fresh.writer.changeComment("delete", "app", "de", "action.save", "Save", id, undefined, yes)).rejects.toThrow(/belongs to "action.cancel"/);
    await fresh.service.getComments("app", ["action.cancel"]);
    await expect(fresh.writer.changeComment("edit", "app", "de", "action.cancel", "Cancel", id, "Vom Server.", yes)).rejects.toThrow(/equals the current text/);
    await expect(fresh.writer.changeComment("edit", "app", "de", "action.cancel", "Cancel", id, "  ", yes)).rejects.toThrow(/empty/);
    expect(puts(fresh.requests)).toHaveLength(0);
  });

  it("the same comment id in another language thread is not the server's", async () => {
    const s = await start();
    const id = await posted(s);
    // A comment with the same id planted in the en thread by someone else: the audit line is for de only... the id is checked per project and lang,
    // and the thread lookup is in the working language's thread, so the en copy is never touched.
    s.project.comments!.a1!.en!.push(comment(id, "Same id, other thread."));
    await s.service.getComments("app", ["action.cancel"]);
    const r = (await s.writer.changeComment("delete", "app", "de", "action.cancel", "Cancel", id, undefined, yes)) as { comments_now: Record<string, { id: string }[]> };
    expect(r.comments_now.en!.map((c) => c.id)).toContain(id);
    expect(r.comments_now.de!.map((c) => c.id)).not.toContain(id);
  });
});
