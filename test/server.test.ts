import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { resolvePaths, tokenFileWarning, TokenStore, type Paths } from "../src/config.js";
import { identicalSourceGroups, normalise } from "../src/consistency.js";
import { fromLocalazy, joinKey, toLocalazyWrite } from "../src/keys.js";
import { LanguageError, WorkingLanguage } from "../src/language.js";
import type { Service } from "../src/service.js";
import { k, setup as build, type FakeProject } from "./helpers.js";

let home: string;
let paths: Paths;

const setup = (config: unknown, tokens: unknown, projects: FakeProject[]) => build(paths, config, tokens, projects);

const web: FakeProject = {
  token: "tok-web-read-000000",
  id: "web",
  languages: [
    { id: 1, code: "en" },
    { id: 2, code: "de_DE" },
  ],
  keys: {
    f1: {
      en: [
        k("w1", ["action", "cancel"], "Cancel", "-11"),
        k("w2", ["action", "expand"], "Expand", "-12"),
        k("w3", ["unread"], { "@one": "%(count)s message", "@other": "%(count)s messages" }, "-13"),
        k("w4", ["old"], "Old", "-14", { deprecated: 3 }),
        k("w5", ["secret"], "Hidden", "-15", { hidden: true }),
        k("w6", ["new_string"], "Brand new", "-16", { limit: 20, comment: "Shown on the start page" }),
        k("w7", ["action", "save"], "Save", "-17"),
      ],
      de_DE: [
        k("w1", ["action", "cancel"], "Abbrechen", "6281669567618189974"),
        k("w2", ["action", "expand"], "Ausklappen", "22"),
        k("w3", ["unread"], { "@one": "%(count)s Nachricht", "@other": "%(count)s Nachrichten" }, "23"),
        k("w7", ["action", "save"], "Sichern", "27"),
      ],
      "de_DE+unapproved": [
        k("w1", ["action", "cancel"], "Abbrechen", "6281669567618189974"),
        k("w2", ["action", "expand"], "Ausklappen", "22"),
        k("w3", ["unread"], { "@one": "%(count)s Nachricht", "@other": "%(count)s Nachrichten" }, "23"),
        // a candidate over an approved translation
        k("w7", ["action", "save"], "Speichern", "99"),
      ],
      // Localazy answers for a code the project does not list.
      de: [k("w1", ["action", "cancel"], "Falsch", "1")],
    },
  },
};

const x: FakeProject = {
  token: "tok-x-read-00000000",
  id: "x",
  languages: [
    { id: 1, code: "en" },
    { id: 3, code: "de" },
  ],
  keys: {
    c1: {
      en: [k("x1", ["action", "start_chat"], "Start chat", "-31"), k("x2", ["action", "expand"], "Expand", "-32"), k("x3", ["common", "pending"], "Pending", "-33")],
      de: [k("x1", ["action", "start_chat"], "Chat starten", "41"), k("x2", ["action", "expand"], "Erweitern", "42")],
      // a candidate for a key that has no approved translation
      "de+unapproved": [k("x1", ["action", "start_chat"], "Chat starten", "41"), k("x2", ["action", "expand"], "Erweitern", "42"), k("x3", ["common", "pending"], "Ausstehend", "43")],
    },
  },
};

const config = {
  projects: {
    web: { projectId: "web", languages: { de: "de_DE" }, keyJoiner: "|" },
    x: { projectId: "x", languages: { de: "de" }, keyJoiner: "_" },
    offline: { projectId: "offline", languages: { de: "de" } },
  },
};
const tokens = { web: { read: web.token }, x: { read: x.token } };

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "localazy-mcp-test-"));
  paths = resolvePaths({ LOCALAZY_MCP_HOME: home });
});

afterEach(() => {
  rmSync(home, { recursive: true, force: true });
});

const never = async () => "no" as const;

describe("keys", () => {
  it("joins paths the way each project's code writes them", () => {
    expect(joinKey(["action", "cancel"], "|")).toBe("action|cancel");
    expect(joinKey(["action", "start_chat"], "_")).toBe("action_start_chat");
    expect(joinKey(["rooms_info.other_members"], null)).toBe("rooms_info.other_members");
  });

  it("converts plural classes in both directions", () => {
    expect(fromLocalazy({ "@one": "a", "@other": "b" })).toEqual({ one: "a", other: "b" });
    expect(toLocalazyWrite({ one: "a", other: "b" })).toEqual({ one: "a", other: "b" });
    expect(() => toLocalazyWrite({ "@one": "a" })).toThrow();
    expect(fromLocalazy(["x", "y"])).toEqual(["x", "y"]);
  });
});

describe("working language", () => {
  it("is required before anything else and has no default", async () => {
    const { service } = setup(config, tokens, [web, x]);
    await expect(service.getStatus("all")).rejects.toThrow(/No working language set/);
  });

  const only = (...langs: string[]) => (lang: string) => {
    if (!langs.includes(lang)) throw new LanguageError(`no project has ${lang}`);
  };

  it("is set freely the first time and cannot be changed without the user", async () => {
    const lang = new WorkingLanguage(only("de", "pl"));
    expect((await lang.set("de", never)).confirmedBy).toBe("first-use");
    expect((await lang.set("de", never)).changed).toBe(false);
    // The user says no: the change is refused. There is no argument that overrides this.
    await expect(lang.set("pl", never)).rejects.toThrow(/declined the change/);
    expect(lang.current).toBe("de");
  });

  it("follows the user's answer", async () => {
    const lang = new WorkingLanguage(only("de", "pl"));
    await lang.set("de", never);
    let asked = "";
    await expect(
      lang.set("pl", async (m) => {
        asked = m;
        return "no";
      }),
    ).rejects.toThrow(/declined/);
    expect(asked).toContain('"de"');
    expect(asked).toContain('"pl"');
    expect(lang.current).toBe("de");
    expect((await lang.set("pl", async () => "yes")).confirmedBy).toBe("user");
    expect(lang.current).toBe("pl");
  });

  it("rejects a language no project has, before asking anyone", async () => {
    const { service } = setup(config, tokens, [web, x]);
    let asked = false;
    const spy = async () => {
      asked = true;
      return "yes" as const;
    };
    await expect(service.setWorkingLanguage("xx", spy)).rejects.toThrow(/No connected project can work on "xx".*Languages in Localazy: de, de_DE/s);
    await service.setWorkingLanguage("de", spy);
    await expect(service.setWorkingLanguage("xx", spy)).rejects.toThrow(/No connected project/);
    expect(asked).toBe(false);
  });

  it("takes languages from Localazy, not from the config", async () => {
    const bare = { projects: { web: { projectId: "web", keyJoiner: "|" }, x: { projectId: "x", keyJoiner: "_" } } };
    const { service } = setup(bare, tokens, [web, x]);
    const r = (await service.setWorkingLanguage("de", never)) as { projects: Record<string, string> };
    // "de" finds web's only German variant and x's exact code.
    expect(r.projects.web).toContain("de_DE");
    expect(r.projects.x).toContain("uses code de ");
    const s = (await service.getStrings("all", ["action|cancel", "action_start_chat"])) as { strings: { translation: string }[] };
    expect(s.strings.map((e) => e.translation).sort()).toEqual(["Abbrechen", "Chat starten"]);
  });

  it("needs a pinned code when a project has several variants and none matches exactly", async () => {
    const multi: FakeProject = {
      ...web,
      languages: [
        { id: 1, code: "en" },
        { id: 2, code: "de_DE" },
        { id: 4, code: "de_CH" },
      ],
    };
    const bare = { projects: { web: { projectId: "web", keyJoiner: "|" } } };
    const { service } = setup(bare, tokens, [multi]);
    await expect(service.setWorkingLanguage("de", never)).rejects.toThrow(/several variants.*de_DE, de_CH/s);
    // Naming the variant works, and so does pinning it in the config.
    const exact = setup(bare, tokens, [multi]);
    await expect(exact.service.setWorkingLanguage("de_CH", never)).resolves.toBeTruthy();
    const pinned = setup({ projects: { web: { projectId: "web", keyJoiner: "|", languages: { de: "de_DE" } } } }, tokens, [multi]);
    await expect(pinned.service.setWorkingLanguage("de", never)).resolves.toBeTruthy();
  });

  it("is not changed by reading another language", async () => {
    const withFrench: FakeProject = { ...x, languages: [...x.languages, { id: 9, code: "fr" }] };
    const { service, language } = setup(config, tokens, [web, withFrench]);
    await service.setWorkingLanguage("de", never);
    const r = (await service.getStrings("x", ["action_expand"], "fr")) as { working_language: string; shown_language: string };
    expect(r.working_language).toBe("de");
    expect(r.shown_language).toBe("fr");
    expect(language.current).toBe("de");
  });
});

describe("reading projects", () => {
  it("derives the state of every key and keeps version ids exact", async () => {
    const { service } = setup(config, tokens, [web, x]);
    await service.setWorkingLanguage("de", never);
    const r = (await service.getStrings("web", ["action|cancel", "new_string", "action|save", "unread", "nope"])) as {
      strings: Record<string, unknown>[];
      unknown_keys: string[];
    };
    const by = Object.fromEntries(r.strings.map((s) => [s.key, s]));
    expect(by["action|cancel"]).toMatchObject({ state: "translated", translation: "Abbrechen", vid: "6281669567618189974" });
    expect(by["new_string"]).toMatchObject({ state: "untranslated", translation: null, character_limit: 20, note_for_translators: "Shown on the start page" });
    expect(by["action|save"]).toMatchObject({ state: "pending_review", translation: "Sichern", waiting_for_approval: "Speichern" });
    expect(by["unread"]).toMatchObject({ source: { one: "%(count)s message", other: "%(count)s messages" } });
    expect(r.unknown_keys).toEqual(["nope"]);
  });

  it("finds a key by the project's own spelling without splitting it", async () => {
    const { service } = setup(config, tokens, [web, x]);
    await service.setWorkingLanguage("de", never);
    const r = (await service.getStrings("all", ["action_start_chat"])) as { strings: { project: string; translation: string }[] };
    expect(r.strings).toHaveLength(1);
    expect(r.strings[0]).toMatchObject({ project: "x", translation: "Chat starten" });
  });

  it("uses each project's own language code and never the bare working language", async () => {
    const { service, requests } = setup(config, tokens, [web, x]);
    await service.setWorkingLanguage("de", never);
    await service.getStatus("all");
    expect(requests.some((r) => r.includes("/projects/web/") && r.includes("/keys/de_DE"))).toBe(true);
    expect(requests.some((r) => r.includes("/projects/web/") && /\/keys\/de(\?|$)/.test(r))).toBe(false);
    expect(requests.every((r) => r.startsWith("GET "))).toBe(true);
  });

  it("refuses a configured code the project does not have, although Localazy would answer", async () => {
    const wrong = { projects: { web: { projectId: "web", languages: { de: "de" }, keyJoiner: "|" } } };
    const { service } = setup(wrong, tokens, [web]);
    await expect(service.setWorkingLanguage("de", never)).rejects.toThrow(/no such language.*de_DE/s);
  });

  it("skips a project without a token and keeps the others working", async () => {
    const { service } = setup(config, tokens, [web, x]);
    await service.setWorkingLanguage("de", never);
    const status = (await service.getStatus("all")) as { projects: Record<string, unknown> };
    expect(Object.keys(status.projects).sort()).toEqual(["web", "x"]);
    await expect(service.getStatus("offline")).rejects.toThrow(/no token|not connected/);
  });

  it("lists the work queues without hidden and deprecated keys", async () => {
    const { service } = setup(config, tokens, [web, x]);
    await service.setWorkingLanguage("de", never);
    const r = (await service.listOutstanding("all", "all", undefined, 50, 0)) as {
      queues: Record<string, { total: number; strings: { key: string; waiting_for_approval?: string }[] }>;
    };
    expect(r.queues.untranslated!.strings.map((s) => s.key)).toEqual(["new_string"]);
    expect(r.queues.pending_review!.strings.map((s) => s.key).sort()).toEqual(["action|save", "common_pending"]);
    const status = (await service.getStatus("web")) as { projects: { web: { from_key_data: Record<string, number> } } };
    expect(status.projects.web.from_key_data).toMatchObject({ active_keys: 5, translated: 3, untranslated: 1, waiting_for_approval: 1 });
  });

  it("searches by key, source and translation", async () => {
    const { service } = setup(config, tokens, [web, x]);
    await service.setWorkingLanguage("de", never);
    const total = async (...a: Parameters<Service["searchStrings"]>) => ((await service.searchStrings(...a)) as { total_matches: number }).total_matches;
    expect(await total("all", "expand", "source", "exact", 50)).toBe(2);
    expect(await total("all", "klapp", "translation", "substring", 50)).toBe(1);
    expect(await total("all", "^action", "key", "regex", 50)).toBe(5);
    expect(await total("all", "Speichern", "translation", "exact", 50)).toBe(1);
    await expect(service.searchStrings("all", "(", "any", "regex", 50)).rejects.toThrow(/regular expression/);
  });

  it("answers repeated reads from the cache", async () => {
    const { service, requests } = setup(config, tokens, [web, x]);
    await service.setWorkingLanguage("de", never);
    await service.getStrings("all", ["action|cancel"]);
    const after = requests.length;
    await service.getStrings("all", ["action|expand"]);
    await service.searchStrings("all", "chat", "any", "substring", 10);
    await service.checkConsistency("all", "identical_source", undefined, 10);
    expect(requests.length).toBe(after);
  });

  it("notices a changed source string on the next full refresh", async () => {
    const changing: FakeProject = JSON.parse(JSON.stringify(web));
    const { service } = setup(config, tokens, [changing, x]);
    await service.setWorkingLanguage("de", never);
    await service.getStrings("web", ["action|cancel"]);
    // A changed English text comes with a new, larger version id.
    Object.assign(changing.keys.f1!.en![0] as object, { value: "Cancel now", vid: "9000000000000000000" });
    await service.refreshCache("web", "all");
    const r = (await service.listOutstanding("web", "source_changed", undefined, 50, 0)) as {
      queues: { source_changed: { strings: { key: string; previous_source: string; source: string }[] } };
    };
    expect(r.queues.source_changed.strings).toHaveLength(1);
    expect(r.queues.source_changed.strings[0]).toMatchObject({ key: "action|cancel", previous_source: "Cancel", source: "Cancel now" });
  });

  it("finds translations older than their English from the version ids alone, untouched ones first", async () => {
    const p: FakeProject = {
      token: "tok-v-read-00000000",
      id: "v",
      languages: [
        { id: 1, code: "en" },
        { id: 3, code: "de" },
      ],
      keys: {
        f1: {
          en: [
            k("v1", ["fresh"], "Unchanged", "-50", { event: "-50" }),
            k("v2", ["flagged"], "Changed, flagged by Localazy", "80", { event: "80" }),
            k("v3", ["silent"], "Changed, nobody looked", "80", { event: "80" }),
            k("v4", ["no_events"], "Changed, events unknown", "80"),
            k("v5", ["untranslated"], "Changed, untranslated", "80", { event: "80" }),
          ],
          de: [
            k("v1", ["fresh"], "Unverändert", "60", { event: "60" }),
            k("v2", ["flagged"], "Alt", "60", { event: "90" }),
            k("v3", ["silent"], "Alt", "60", { event: "60" }),
            k("v4", ["no_events"], "Alt", "60"),
          ],
        },
      },
    };
    const { service } = setup({ projects: { v: { projectId: "v", keyJoiner: "." } } }, { v: { read: p.token } }, [p]);
    await service.setWorkingLanguage("de", never);
    const r = (await service.listOutstanding("v", "source_changed", undefined, 50, 0)) as {
      queues: { source_changed: { total: number; strings: Record<string, unknown>[] } };
    };
    expect(r.queues.source_changed.total).toBe(3);
    expect(r.queues.source_changed.strings.map((s) => s.key)).toEqual(["silent", "no_events", "flagged"]);
    expect(r.queues.source_changed.strings[0]).toMatchObject({ source_changed: true, handled_in_localazy: false });
    expect(r.queues.source_changed.strings[1]).not.toHaveProperty("handled_in_localazy");
    expect(r.queues.source_changed.strings[2]).toMatchObject({ handled_in_localazy: true });
    expect(r.queues.source_changed.strings[0]).not.toHaveProperty("previous_source");
    const status = (await service.getStatus("v")) as { projects: { v: { from_key_data: Record<string, number> } } };
    expect(status.projects.v.from_key_data).toMatchObject({ source_changed: 3, source_changed_unhandled: 1 });
  });
});

describe("translation memory", () => {
  it("returns suggestions with their project, in the project's own language code", async () => {
    const withTm: FakeProject = {
      ...web,
      tm: {
        w6: {
          enabled: true,
          items: [
            {
              source: "Brand new",
              suggestions: [
                { value: "Ganz neu", phraseId: "_other1", project: { name: "Other App", url: "/p/other" } },
                { value: "Ganz neu", phraseId: "_other2", project: { name: "Other App", url: "/p/other" } },
                { value: "Brandneu", phraseId: "_other3", project: { name: "Third App" } },
              ],
            },
          ],
        },
        w1: { enabled: false, items: [] },
      },
    };
    const { service, requests } = setup(config, tokens, [withTm, x]);
    await service.setWorkingLanguage("de", never);
    const r = (await service.getSuggestions("web", ["new_string", "action|cancel", "action|expand", "nope"])) as {
      strings: { key: string; suggestions: unknown; note_for_translators?: string }[];
      unknown_keys: string[];
    };
    const by = Object.fromEntries(r.strings.map((s) => [s.key, s]));
    expect(by["new_string"]!.suggestions).toEqual([
      { translation: "Ganz neu", from_project: "Other App" },
      { translation: "Brandneu", from_project: "Third App" },
    ]);
    expect(by["new_string"]!.note_for_translators).toBe("Shown on the start page");
    expect(by["action|cancel"]!.suggestions).toMatch(/switched off/);
    expect(by["action|expand"]!.suggestions).toEqual([]);
    expect(r.unknown_keys).toEqual(["nope"]);
    const tm = requests.filter((q) => q.includes("/suggestions/tm"));
    expect(tm).toHaveLength(3);
    expect(tm.every((q) => q.startsWith("GET ") && q.endsWith("?to=de_DE"))).toBe(true);
  });
});

describe("consistency", () => {
  it("normalises case, punctuation and placeholder syntax", () => {
    expect(normalise("Invite %(user)s...")).toBe(normalise("invite {{user}}"));
    expect(normalise("Save.")).toBe(normalise("  save "));
    expect(normalise("%1$s left")).toBe(normalise("{name} left"));
  });

  it("finds identical English with different translations across projects", async () => {
    const { service, cache } = setup(config, tokens, [web, x]);
    await service.setWorkingLanguage("de", never);
    await service.getStatus("all");
    const groups = identicalSourceGroups([...cache.entries("web", "de"), ...cache.entries("x", "de")]);
    expect(groups).toHaveLength(1);
    expect(groups[0]).toMatchObject({ source: "Expand", projects: ["web", "x"] });
    expect(groups[0]!.renderings.map((r) => r.translation).sort()).toEqual(["Ausklappen", "Erweitern"]);
  });

  it("lists how a term is translated", async () => {
    const { service } = setup(config, tokens, [web, x]);
    await service.setWorkingLanguage("de", never);
    const r = (await service.checkConsistency("all", "term", "chat", 10)) as { uses: { translation: string }[] };
    expect(r.uses.map((u) => u.translation)).toEqual(["Chat starten"]);
  });
});

describe("check_translations", () => {
  it("reports damage that is already in Localazy", async () => {
    const broken: FakeProject = JSON.parse(JSON.stringify(web));
    (broken.keys.f1!["de_DE"]![2] as { value: unknown }).value = { "@one": "%(count)s Nachricht", "@other": "Nachrichten" };
    (broken.keys.f1!["de_DE+unapproved"]![2] as { value: unknown }).value = { "@one": "%(count)s Nachricht", "@other": "Nachrichten" };
    const { service } = setup(config, tokens, [broken, x]);
    await service.setWorkingLanguage("de", never);
    const r = (await service.checkTranslations("web", undefined, 50, 0)) as { with_findings: number; findings: { key: string; errors: { code: string }[] }[] };
    expect(r.with_findings).toBe(1);
    expect(r.findings[0]).toMatchObject({ key: "unread" });
    expect(r.findings[0]!.errors.map((e) => e.code)).toEqual(["placeholder_missing"]);
  });
});

describe("tokens", () => {
  it("prefers the environment and falls back to the file", () => {
    writeFileSync(paths.tokensFile, JSON.stringify({ "web-app": { read: "from-file-read", write: "from-file-write" } }));
    const store = new TokenStore(paths, { LOCALAZY_TOKEN_WEB_APP_READ: "from-env-read" });
    expect(store.get("web-app", "read")).toBe("from-env-read");
    expect(store.get("web-app", "write")).toBe("from-file-write");
    expect(store.has("mobile-app", "read")).toBe(false);
  });

  it("tolerates a byte order mark in the token file", () => {
    writeFileSync(paths.tokensFile, "﻿" + JSON.stringify({ a: { read: "t-0123456789" } }));
    expect(new TokenStore(paths, {}).get("a", "read")).toBe("t-0123456789");
  });

  it("warns on macOS and Linux when the token file is readable by others, never on Windows", () => {
    writeFileSync(paths.tokensFile, "{}");
    expect(tokenFileWarning(paths, "win32")).toBeUndefined();
    expect(tokenFileWarning({ ...paths, tokensFile: join(home, "missing.json") }, "linux")).toBeUndefined();
    if (process.platform === "win32") return; // chmod has no effect on Windows
    chmodSync(paths.tokensFile, 0o600);
    expect(tokenFileWarning(paths, "linux")).toBeUndefined();
    chmodSync(paths.tokensFile, 0o644);
    expect(tokenFileWarning(paths, "darwin")).toMatch(/chmod 600/);
  });
});

describe("paths", () => {
  const sep = (p: string) => p.split(/[\\/]+/);

  it("follow the platform's conventions", () => {
    const win = resolvePaths({ APPDATA: "C:\\Users\\u\\AppData\\Roaming", LOCALAPPDATA: "C:\\Users\\u\\AppData\\Local" }, "win32");
    expect(sep(win.configFile).slice(-4)).toEqual(["AppData", "Roaming", "localazy-mcp", "config.json"]);
    expect(sep(win.cacheDir).slice(-3)).toEqual(["Local", "localazy-mcp", "cache"]);

    const linux = resolvePaths({}, "linux");
    expect(sep(linux.configFile).slice(-3)).toEqual([".config", "localazy-mcp", "config.json"]);
    expect(sep(linux.dataDir).slice(-3)).toEqual([".local", "share", "localazy-mcp"]);

    const xdg = resolvePaths({ XDG_CONFIG_HOME: "/etc/x", XDG_DATA_HOME: "/var/x" }, "darwin");
    expect(sep(xdg.tokensFile)).toEqual(["", "etc", "x", "localazy-mcp", "tokens.json"]);
    expect(sep(xdg.snapshotDir)).toEqual(["", "var", "x", "localazy-mcp", "snapshots"]);
  });

  it("put everything under LOCALAZY_MCP_HOME when it is set", () => {
    const p = resolvePaths({ LOCALAZY_MCP_HOME: home, XDG_CONFIG_HOME: "/elsewhere" }, "linux");
    expect(p.configFile).toBe(join(home, "config.json"));
    expect(p.dataDir).toBe(home);
    expect(p.logFile).toBe(join(home, "server.log"));
  });
});
