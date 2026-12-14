import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { resolvePaths, type Paths } from "../src/config.js";
import { keyOrLink, parseLocalazyLink } from "../src/links.js";
import { k, setup as build, type FakeComment, type FakeProject } from "./helpers.js";

describe("parseLocalazyLink", () => {
  it("reads project, language, key and tab from an editor link", () => {
    expect(parseLocalazyLink("https://localazy.com/p/element-web/phrases/269/edit/_a6639816536607685003?notification=_a66160#comments")).toEqual({
      projectSlug: "element-web",
      langId: 269,
      keyId: "_a6639816536607685003",
      tab: "comments",
    });
  });

  it("accepts shorter links and surrounding whitespace", () => {
    expect(parseLocalazyLink(" https://localazy.com/p/my-app/phrases/60 ")).toEqual({ projectSlug: "my-app", langId: 60 });
    expect(parseLocalazyLink("https://www.localazy.com/p/my-app/")).toEqual({ projectSlug: "my-app" });
    expect(parseLocalazyLink("http://localazy.com/p/my-app/phrases/60/edit/_a1#history")).toEqual({ projectSlug: "my-app", langId: 60, keyId: "_a1", tab: "history" });
  });

  it("rejects other links and plain keys", () => {
    expect(parseLocalazyLink("https://localazy.com/docs/api/files")).toBeUndefined();
    expect(parseLocalazyLink("https://example.com/p/my-app/phrases/60/edit/_a1")).toBeUndefined();
    expect(parseLocalazyLink("https://localazy.com/p/my-app/phrases/abc/edit/_a1")).toBeUndefined();
    expect(parseLocalazyLink("action.cancel")).toBeUndefined();
    expect(parseLocalazyLink("_a6639816536607685003")).toBeUndefined();
  });

  it("keyOrLink gives the key id of a link and leaves a key alone", () => {
    expect(keyOrLink("https://localazy.com/p/x/phrases/1/edit/_a9")).toBe("_a9");
    expect(keyOrLink("https://localazy.com/p/x/phrases/1")).toBe("https://localazy.com/p/x/phrases/1");
    expect(keyOrLink("action|cancel")).toBe("action|cancel");
  });
});

describe("resolve_link", () => {
  let home: string;
  let paths: Paths;
  const READ = "tok-read-0000000000";
  const WRITE = "tok-write-111111111";
  const comment = (id: string, text: string): FakeComment => ({ id, userId: "_u_translator", text, edited: false, updatedAt: "2026-12-01T10:00:00.000Z" });

  /** The Localazy project is "app" (id and slug); it is configured here under the name "web". */
  function project(): FakeProject {
    return {
      token: READ,
      writeToken: WRITE,
      id: "app",
      languages: [
        { id: 1, code: "en" },
        { id: 2, code: "de" },
        { id: 3, code: "fr" },
      ],
      keys: {
        f1: {
          en: [k("a1", ["action", "cancel"], "Cancel", "-11"), k("a2", ["greeting"], "Hello", "-12")],
          de: [k("a1", ["action", "cancel"], "Abbrechen", "21")],
          fr: [k("a1", ["action", "cancel"], "Annuler", "31"), k("a2", ["greeting"], "Bonjour", "32")],
        },
      },
      comments: { a1: { en: [comment("_c_en1", "Button or menu?")], fr: [comment("_c_fr1", "Annuler, pas Abandonner.")] } },
    };
  }
  const config = { projects: { web: { projectId: "app", keyJoiner: ".", writable: true } }, readOnly: false };
  const tokens = { web: { read: READ, write: WRITE } };
  const no = async () => "no" as const;
  const yes = async () => "yes" as const;
  const LINK = "https://localazy.com/p/app/phrases/3/edit/a1?notification=_n1#comments";

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "localazy-mcp-links-"));
    mkdirSync(home, { recursive: true });
    paths = resolvePaths({ LOCALAZY_MCP_HOME: home } as NodeJS.ProcessEnv);
  });
  afterEach(() => rmSync(home, { recursive: true, force: true }));

  async function start(p: FakeProject = project()) {
    const s = build(paths, config, tokens, [p]);
    await s.service.setWorkingLanguage("de", no);
    return { ...s, project: p };
  }

  it("finds the configured project by Localazy slug, reads the string in the link's language and shows its comments", async () => {
    const s = await start();
    const r = (await s.service.resolveLink(LINK)) as Record<string, unknown> & {
      string: { key: string; translation: unknown };
      language: Record<string, unknown>;
      comments: Record<string, { text: string; new_since_last_look?: true }[]>;
    };
    expect(r.project).toBe("web");
    expect(r.localazy_project).toBe("app");
    expect(r.language).toEqual({ id: 3, code: "fr", name: "fr", is_source_language: undefined, is_working_language: false });
    expect(r.opens).toBe("comments");
    expect(r.working_language).toBe("de");
    expect(r.shown_language).toBe("fr");
    expect(r.string.key).toBe("action.cancel");
    expect(r.string.translation).toBe("Annuler");
    expect(r.comments_total).toBe(2);
    expect(r.comments_new).toBe(2);
    expect(Object.keys(r.comments)).toEqual(["en", "fr"]);
    expect(r.comments.fr![0]).toMatchObject({ text: "Annuler, pas Abandonner.", new_since_last_look: true });
    expect(s.language.current).toBe("de"); // unchanged
    // Shown: the second resolution flags nothing new.
    const again = (await s.service.resolveLink(LINK)) as { comments_new?: number };
    expect(again.comments_new).toBeUndefined();
  });

  it("uses the working language for a link to the source language, and reports the working language's own link", async () => {
    const s = await start();
    const src = (await s.service.resolveLink("https://localazy.com/p/app/phrases/1/edit/a1")) as { language: Record<string, unknown>; shown_language?: string; string: { translation: unknown } };
    expect(src.language).toMatchObject({ code: "en", is_source_language: true, is_working_language: false });
    expect(src.shown_language).toBeUndefined();
    expect(src.string.translation).toBe("Abbrechen");
    const own = (await s.service.resolveLink("https://localazy.com/p/app/phrases/2/edit/a1")) as { language: Record<string, unknown>; shown_language?: string; shown_language_note?: string };
    expect(own.language).toMatchObject({ code: "de", is_working_language: true });
    expect(own.shown_language).toBeUndefined();
    expect(own.shown_language_note).toBeUndefined();
  });

  it("handles links without a string, unknown languages, unknown keys and unknown projects", async () => {
    const s = await start();
    expect(await s.service.resolveLink("https://localazy.com/p/app/phrases/2")).toMatchObject({ project: "web", language: { code: "de" }, note: expect.stringMatching(/names no string/) });
    expect(await s.service.resolveLink("https://localazy.com/p/app/phrases/99/edit/a1")).toMatchObject({ language: { id: 99, note: expect.stringMatching(/not among/) }, string: { key: "action.cancel" } });
    expect(await s.service.resolveLink("https://localazy.com/p/app/phrases/3/edit/zz")).toMatchObject({ key_id: "zz", note: expect.stringMatching(/No string with this key id/) });
    await expect(s.service.resolveLink("https://localazy.com/p/other/phrases/3/edit/a1")).rejects.toThrow(/"other", which is not configured/);
    await expect(s.service.resolveLink("https://localazy.com/docs/api")).rejects.toThrow(/Not a link into a Localazy project/);
  });

  it("needs a working language only when the link gives no target language", async () => {
    const s = build(paths, config, tokens, [project()]);
    const r = (await s.service.resolveLink(LINK)) as { shown_language?: string; string: { translation: unknown } };
    expect(r.shown_language).toBe("fr");
    expect(r.string.translation).toBe("Annuler");
    await expect(s.service.resolveLink("https://localazy.com/p/app/phrases/1/edit/a1")).rejects.toThrow(/set_working_language/);
  });

  it("accepts a link wherever a key is taken", async () => {
    const s = await start();
    const g = (await s.service.getStrings("web", [LINK])) as { strings: { requested: string; key: string }[] };
    expect(g.strings).toEqual([expect.objectContaining({ requested: "a1", key: "action.cancel" })]);
    const c = (await s.service.getComments("web", [LINK])) as { strings: { key: string }[] };
    expect(c.strings.map((x) => x.key)).toEqual(["action.cancel"]);
    const sweep = (await s.service.checkComments("web", "any", undefined, [LINK], 20, 0, false)) as { selected: number };
    expect(sweep.selected).toBe(1);
    // A write wants the key by name, so the approval prompt shows it.
    await expect(s.writer.addComment("web", "de", LINK, "Cancel", "Per Link.", yes)).rejects.toThrow(/by its name, "action.cancel"/);
    const added = (await s.writer.addComment("web", "de", "action.cancel", "Cancel", "Per Link.", yes)) as { status: string; key: string };
    expect(added).toMatchObject({ status: "added", key: "action.cancel" });
  });
});
