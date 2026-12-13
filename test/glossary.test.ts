import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { resolvePaths, type Paths } from "../src/config.js";
import { renderingInTarget, termInSource, validate, type GlossaryRule } from "../src/validate.js";
import { Rejection } from "../src/write.js";
import { k, setup as build, type FakeProject } from "./helpers.js";

let home: string;
let paths: Paths;

const term = (en: string, de: string | null, extra: Record<string, unknown> = {}, deCode = "de") => ({
  id: `g-${en}`,
  description: `About ${en}`,
  translateTerm: true,
  caseSensitive: false,
  exactMatch: false,
  term: [{ lang: "en", term: en }, ...(de === null ? [] : [{ lang: deCode, term: de }]), { lang: "fr", term: `${en}-fr` }],
  ...extra,
});

function projects(): FakeProject[] {
  return [
    {
      token: "tok-web-read-000000",
      writeToken: "tok-web-write-00000",
      id: "web",
      languages: [
        { id: 1, code: "en" },
        { id: 2, code: "de_DE" },
      ],
      keys: {
        f1: {
          en: [
            k("w1", ["room", "leave"], "Leave room", "-11"),
            k("w2", ["msg", "send"], "Send message to %(name)s", "-12"),
            k("w3", ["brand"], "Welcome to Beacon", "-13"),
            k("w4", ["beacons"], "Hide these beacons", "-14"),
            k("w5", ["call"], "Start Beacon Call", "-15"),
          ],
          de_DE: [k("w1", ["room", "leave"], "Chat verlassen", "-21"), k("w2", ["msg", "send"], "Nachrichten an %(name)s senden", "-22")],
        },
      },
      glossary: [term("room", "Raum", {}, "de_DE"), term("Beacon Call", null, { translateTerm: false })],
    },
    {
      token: "tok-x-read-00000000",
      id: "x",
      languages: [
        { id: 1, code: "en" },
        { id: 3, code: "de" },
      ],
      keys: { c1: { en: [k("x1", ["leave"], "Leave room", "-31")], de: [k("x1", ["leave"], "Chat verlassen", "-41")] } },
      glossary: [term("room", "Chat"), term("message", "Nachricht"), term("beacon", "Beacon", { translateTerm: false }), term("homeserver", null), term("thread", "Thread")],
    },
    {
      token: "tok-y-read-00000000",
      id: "y",
      languages: [
        { id: 1, code: "en" },
        { id: 3, code: "de" },
      ],
      keys: { c1: { en: [k("y1", ["t"], "Open thread", "-51")], de: [] } },
      // "link" twice, as verb and noun: accepted both ways, and not a conflict.
      glossary: [term("thread", "Unterhaltung"), term("link", "verknüpfen"), { ...term("link", "Verknüpfung"), id: "g-link-noun" }],
    },
  ];
}

const config = {
  projects: { web: { projectId: "web", keyJoiner: "|", writable: true }, x: { projectId: "x", keyJoiner: "_" }, y: { projectId: "y", keyJoiner: "_" } },
  readOnly: false,
};
const tokens = { web: { read: "tok-web-read-000000", write: "tok-web-write-00000" }, x: { read: "tok-x-read-00000000" }, y: { read: "tok-y-read-00000000" } };
const never = async () => "no" as const;

async function start() {
  const s = build(paths, config, tokens, projects());
  await s.service.setWorkingLanguage("de", never);
  return s;
}

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "localazy-mcp-glossary-"));
  paths = resolvePaths({ LOCALAZY_MCP_HOME: home });
});

afterEach(() => {
  rmSync(home, { recursive: true, force: true });
});

describe("glossary matching", () => {
  const rule = (english: string, renderings: string[], extra: Partial<GlossaryRule> = {}): GlossaryRule => ({
    english,
    renderings,
    translate: true,
    caseSensitive: false,
    wholeWord: false,
    from: "x",
    ...extra,
  });

  it("finds a term in the English, with endings unless whole word, and never inside a placeholder", () => {
    expect(termInSource("Send messages", rule("message", []))).toBe(true);
    expect(termInSource("Send messages", rule("message", [], { wholeWord: true }))).toBe(false);
    expect(termInSource("Messaging", rule("message", []))).toBe(false);
    expect(termInSource("Hello %(room)s", rule("room", []))).toBe(false);
    expect(termInSource("the prism", rule("Prism", [], { caseSensitive: true }))).toBe(false);
    // A term to keep is matched only as the exact word.
    expect(termInSource("Hide these beacons", rule("beacon", [], { translate: false }))).toBe(false);
  });

  it("accepts another ending in the translation for translated terms only", () => {
    expect(renderingInTarget("Alle Nachrichten", "Nachricht", true)).toBe(true);
    expect(renderingInTarget("Ist verschlüsselt", "verschlüsseln", true)).toBe(true);
    expect(renderingInTarget("Ist verschlüsselt", "verschlüsseln", false)).toBe(false);
    expect(renderingInTarget("Mitteilung", "Nachricht", true)).toBe(false);
  });

  it("notes a translated term and warns about a term that must be kept", () => {
    const ctx = { lang: "de", limit: null, icuPlurals: false, glossary: [rule("message", ["Nachricht"]), rule("Beacon", ["Beacon"], { translate: false })] };
    const a = validate("New message in Beacon", "Neue Mitteilung im Programm", ctx);
    expect(a.notes.map((n) => n.code)).toEqual(["glossary_term"]);
    expect(a.warnings.map((w) => w.code)).toEqual(["glossary_keep_term"]);
    const b = validate("New message in Beacon", "Neue Nachricht in Beacon", ctx);
    expect(b.notes).toEqual([]);
    expect(b.warnings).toEqual([]);
  });
});

describe("glossaries of connected projects", () => {
  it("applies all glossaries as one and lets the project's own entry win", async () => {
    const s = await start();
    const web = (await s.service.getGlossary("web", "terms")) as { terms: { term: string; translation: unknown; from: string; do_not_translate?: boolean }[]; conflicts_involving_this_project: number };
    const by = Object.fromEntries(web.terms.map((t) => [t.term, t]));
    expect(by.room).toMatchObject({ translation: "Raum", from: "this project" });
    expect(by.message).toMatchObject({ translation: "Nachricht", from: "x" });
    expect(by["Beacon Call"]).toMatchObject({ translation: "Beacon Call", do_not_translate: true });
    // Neither is home for web: both renderings are accepted.
    expect(by.thread).toMatchObject({ translation: ["Thread", "Unterhaltung"], from: "x, y" });
    expect(by.link).toMatchObject({ translation: ["verknüpfen", "Verknüpfung"], from: "y" });
    // No German entry: nothing to apply.
    expect(by.homeserver).toBeUndefined();
    expect(web.conflicts_involving_this_project).toBe(1);

    const x = (await s.service.getGlossary("x", "terms")) as { terms: { term: string; translation: unknown }[]; own_terms_without_translation: string[] };
    expect(x.terms.find((t) => t.term === "room")!.translation).toBe("Chat");
    expect(x.own_terms_without_translation).toEqual(["homeserver"]);
  });

  it("lists the conflicts between projects", async () => {
    const s = await start();
    const all = (await s.service.getGlossary("all", "conflicts")) as { conflicts: number; terms: { term: string; definitions: unknown[] }[] };
    expect(all.terms.map((t) => t.term)).toEqual(["room", "thread"]);
    expect(all.terms[0]!.definitions).toEqual([
      { project: "web", translation: "Raum" },
      { project: "x", translation: "Chat" },
    ]);
    const y = (await s.service.getGlossary("y", "conflicts")) as { terms: { term: string }[] };
    expect(y.terms.map((t) => t.term)).toEqual(["thread"]);
    const merged = (await s.service.getGlossary("all", "terms")) as { terms_total: number; terms: { term: string; translations: Record<string, string | null> }[] };
    expect(merged.terms_total).toBe(7);
    expect(merged.terms.find((t) => t.term === "room")!.translations).toEqual({ web: "Raum", x: "Chat" });
  });

  it("is part of the status and is fetched once", async () => {
    const s = await start();
    const status = (await s.service.getStatus("all")) as { glossary: { terms_in_all_projects: number; conflicts_between_projects: number; projects: Record<string, Record<string, number>> } };
    expect(status.glossary).toMatchObject({ terms_in_all_projects: 10, conflicts_between_projects: 2 });
    expect(status.glossary.projects.web).toEqual({ own_terms: 2, own_with_translation: 1, applies_when_working_on_it: 6 });
    await s.service.getStatus("all");
    await s.service.getGlossary("all", "terms");
    expect(s.requests.filter((r) => r.endsWith("/glossary"))).toHaveLength(3);
  });

  it("reports existing translations that deviate from the glossary", async () => {
    const s = await start();
    const r = (await s.service.checkTranslations("web", undefined, 50, 0, undefined, true)) as { by_code: Record<string, number>; findings: { key: string; glossary_notes: { message: string }[] }[] };
    // web's own glossary says Raum; the existing translation uses x's word.
    expect(r.by_code).toEqual({ glossary_term: 1 });
    expect(r.findings[0]!.key).toBe("room|leave");
    expect(r.findings[0]!.glossary_notes[0]!.message).toMatch(/"room" is "Raum"/);
    // Without asking for them, glossary hints are left out.
    expect(((await s.service.checkTranslations("web", undefined, 50, 0)) as { with_findings: number }).with_findings).toBe(0);
  });

  it("blocks a write that translates a term to keep, and only notes a deviating translated term", async () => {
    const s = await start();
    const keep = { code_key: "brand", english: "Welcome to Beacon", new: "Willkommen beim Programm" };
    const e = await s.writer.submit("web", "de", [keep], true).catch((x) => x as Rejection);
    expect(e).toBeInstanceOf(Rejection);
    expect(JSON.stringify((e as Rejection).details)).toMatch(/glossary_keep_term/);
    await expect(s.writer.submit("web", "de", [{ ...keep, warnings_accepted: ["glossary_keep_term"], warnings_reason: "User decision" }], true)).resolves.toBeTruthy();
    // "beacons" is not the product name.
    await expect(s.writer.submit("web", "de", [{ code_key: "beacons", english: "Hide these beacons", new: "Diese Teile ausblenden" }], true)).resolves.toBeTruthy();
    // The own project's term to keep, which has no German entry: the English text must stay.
    const call = await s.writer.submit("web", "de", [{ code_key: "call", english: "Start Beacon Call", new: "Beacon-Anruf starten" }], true).catch((x) => x as Rejection);
    expect(JSON.stringify((call as Rejection).details)).toMatch(/Beacon Call.{1,4} is not translated/);

    const dry = (await s.writer.submit("web", "de", [{ code_key: "room|leave", english: "Leave room", existing: "Chat verlassen", new: "Unterhaltung verlassen" }], true)) as {
      items: { notes: string[] }[];
    };
    expect(dry.items[0]!.notes.join(" ")).toMatch(/Glossary \(web\): "room" is "Raum"/);
  });
});
