import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { ElicitRequestSchema, type ElicitResult } from "@modelcontextprotocol/sdk/types.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadConfig, resolvePaths, type Paths } from "../src/config.js";
import { buildServer } from "../src/server.js";
import type { Service } from "../src/service.js";
import { Rejection } from "../src/write.js";
import { k, setup as build, type FakeComment, type FakeProject } from "./helpers.js";

/**
 * The MCP layer end to end: a real MCP client talks to the server over an in-memory transport,
 * and the server talks to the fake Localazy.
 */

let home: string;
let paths: Paths;
let clients: Client[];

const READ = "tok-read-0000000000";
const WRITE = "tok-write-111111111";

const comment = (id: string, text: string): FakeComment => ({ id, userId: "_u_translator", text, edited: false, updatedAt: "2026-12-01T10:00:00.000Z" });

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
        en: [k("a1", ["action", "cancel"], "Cancel", "-11"), k("a2", ["action", "save"], "Save", "-12")],
        de: [k("a1", ["action", "cancel"], "Abbrechen", "21")],
        fr: [k("a1", ["action", "cancel"], "Annuler", "31")],
      },
    },
    comments: { a1: { de: [comment("_c_de1", "Wie im Glossar.")] } },
  };
}

const writableConfig = { projects: { app: { projectId: "app", keyJoiner: ".", writable: true } }, readOnly: false };
const readOnlyConfig = { projects: { app: { projectId: "app", keyJoiner: "." } } };
const writeTokens = { app: { read: READ, write: WRITE } };
const readTokens = { app: { read: READ } };

type Ask = (message: string) => ElicitResult | Promise<ElicitResult>;

/** Start the server against the fake Localazy and connect a client. With ask, the client can show questions to the user. */
async function start(opts: { config?: unknown; tokens?: unknown; ask?: Ask; service?: Service } = {}) {
  const s = build(paths, opts.config ?? writableConfig, opts.tokens ?? writeTokens, [project()]);
  const config = loadConfig(paths);
  const lines: string[] = [];
  const writable = Object.keys(config.projects).filter((p) => s.writer.writeBlock(p) === undefined);
  const server = buildServer({
    config,
    service: opts.service ?? s.service,
    writer: s.writer,
    language: s.language,
    writable,
    knownTokens: () => [READ, WRITE],
    log: (m) => lines.push(m),
  });
  const client = new Client({ name: "test", version: "1" }, { capabilities: opts.ask ? { elicitation: {} } : {} });
  const asked: string[] = [];
  if (opts.ask) {
    const ask = opts.ask;
    client.setRequestHandler(ElicitRequestSchema, async (req) => {
      asked.push(req.params.message);
      return ask(req.params.message);
    });
  }
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(a), client.connect(b)]);
  clients.push(client);
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const r = (await client.callTool({ name, arguments: args })) as { content: { type: string; text: string }[]; isError?: boolean };
    return { isError: r.isError === true, text: r.content.map((c) => c.text).join("\n") };
  };
  return { ...s, client, call, lines, asked };
}

const accept = (confirm: boolean): Ask => () => ({ action: "accept", content: { confirm } });

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "localazy-mcp-mcp-"));
  paths = resolvePaths({ LOCALAZY_MCP_HOME: home } as NodeJS.ProcessEnv);
  clients = [];
});

afterEach(async () => {
  for (const c of clients) await c.close();
  rmSync(home, { recursive: true, force: true });
});

const WRITE_TOOLS = ["preview_translations", "submit_translations", "add_comment", "edit_comment", "delete_comment", "restore_translations", "list_backups", "check_restore"];

describe("tools and instructions", () => {
  it("offers no write tool and says so when no project is writable", async () => {
    const s = await start({ config: readOnlyConfig, tokens: readTokens });
    const names = (await s.client.listTools()).tools.map((t) => t.name);
    expect(names).toContain("set_working_language");
    expect(names).toContain("get_strings");
    for (const w of WRITE_TOOLS) expect(names).not.toContain(w);
    const instructions = s.client.getInstructions() ?? "";
    expect(instructions).toMatch(/read-only mode/);
    expect(instructions).not.toMatch(/submit_translations/);
  });

  it("offers the write tools and the write rules when a project is writable", async () => {
    const s = await start();
    const names = (await s.client.listTools()).tools.map((t) => t.name);
    for (const w of WRITE_TOOLS) expect(names).toContain(w);
    const instructions = s.client.getInstructions() ?? "";
    expect(instructions).not.toMatch(/read-only mode/);
    expect(instructions).toMatch(/At most 5 strings per call/);
  });

  it("marks the tools that change Localazy as destructive and the readers as read-only", async () => {
    const s = await start();
    const tools = new Map((await s.client.listTools()).tools.map((t) => [t.name, t.annotations]));
    for (const w of ["submit_translations", "add_comment", "edit_comment", "delete_comment", "restore_translations"]) {
      expect(tools.get(w)?.readOnlyHint, w).toBe(false);
      expect(tools.get(w)?.destructiveHint, w).toBe(true);
    }
    for (const r of ["get_strings", "get_comments", "search_strings", "preview_translations", "check_restore"]) {
      expect(tools.get(r)?.readOnlyHint, r).toBe(true);
    }
  });
});

describe("calls", () => {
  it("returns a tool's result as JSON text", async () => {
    const s = await start();
    expect((await s.call("set_working_language", { lang: "de" })).isError).toBe(false);
    const r = await s.call("get_strings", { project: "app", keys: ["action.cancel"] });
    expect(r.isError).toBe(false);
    expect(JSON.parse(r.text)).toMatchObject({ strings: [{ key: "action.cancel", source: "Cancel", translation: "Abbrechen" }] });
  });

  it("reports a failure as an error result", async () => {
    const s = await start();
    const r = await s.call("get_strings", { project: "app", keys: ["action.cancel"] });
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(/^Error: .*working language/s);
  });

  it("reports a refusal with nothing_written and its details", async () => {
    const s = await start();
    await s.call("set_working_language", { lang: "de" });
    const r = await s.call("submit_translations", { project: "all", lang: "de", t: [{ code_key: "action.save", english: "Save", new: "Speichern" }] });
    expect(r.isError).toBe(true);
    const body = JSON.parse(r.text) as { rejected: string; nothing_written: boolean };
    expect(body.nothing_written).toBe(true);
    expect(body.rejected).toMatch(/one project/);
  });

  it("never shows a token in an error, a refusal or the log", async () => {
    const leaky = {
      listProjects: () => {
        throw new Error(`request with ${READ} failed`);
      },
      getStatus: () => {
        throw new Rejection(`token ${WRITE} refused`, { token: WRITE });
      },
    } as unknown as Service;
    const s = await start({ service: leaky });
    const e = await s.call("list_projects");
    expect(e.isError).toBe(true);
    expect(e.text).toBe("Error: request with <token> failed");
    const r = await s.call("get_status", { project: "app" });
    expect(r.isError).toBe(true);
    expect(r.text).not.toContain(WRITE);
    expect(JSON.parse(r.text)).toMatchObject({ rejected: "token <token> refused", token: "<token>", nothing_written: true });
    const log = s.lines.join("\n");
    expect(log).not.toContain(READ);
    expect(log).not.toContain(WRITE);
  });

  it("logs the tool and its routing arguments, never the text of a query or a string", async () => {
    const s = await start();
    await s.call("set_working_language", { lang: "de" });
    await s.call("search_strings", { project: "app", query: "very private words", field: "source" });
    await s.call("preview_translations", { project: "app", lang: "de", t: [{ code_key: "action.save", english: "Save", new: "Geheimer Text" }] });
    const log = s.lines.join("\n");
    expect(log).toMatch(/call search_strings project=app field=source match=substring \(working language: de\)/);
    expect(log).toMatch(/call preview_translations project=app lang=de strings=1/);
    expect(log).not.toContain("very private words");
    expect(log).not.toContain("Geheimer Text");
  });
});

describe("input limits", () => {
  const item = (i: number) => ({ code_key: `action.k${i}`, english: "x", new: "y" });

  it("refuses more strings than the configured batch size, and writes nothing", async () => {
    const s = await start();
    await s.call("set_working_language", { lang: "de" });
    const r = await s.call("preview_translations", { project: "app", lang: "de", t: [1, 2, 3, 4, 5, 6].map(item) });
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(/Input validation error/);
    // Setting the language starts a background read of the project; nothing is ever sent to the write endpoints.
    expect(s.requests.filter((x) => !x.startsWith("GET "))).toEqual([]);
  });

  it("caps the batch size at the server's maximum", async () => {
    const s = await start({ config: { ...writableConfig, batchSize: 25 } });
    const tool = (await s.client.listTools()).tools.find((t) => t.name === "submit_translations")!;
    const t = (tool.inputSchema.properties as Record<string, { maxItems?: number }>).t!;
    expect(t.maxItems).toBe(25);
  });

  it("refuses an empty batch, a page size over 200 and an unknown state", async () => {
    const s = await start();
    await s.call("set_working_language", { lang: "de" });
    expect((await s.call("preview_translations", { project: "app", lang: "de", t: [] })).text).toMatch(/Input validation error/);
    expect((await s.call("list_outstanding", { project: "app", limit: 201 })).text).toMatch(/Input validation error/);
    expect((await s.call("list_outstanding", { project: "app", state: "everything" })).text).toMatch(/Input validation error/);
  });
});

describe("asking the user", () => {
  it("changes the working language when the user agrees in the client", async () => {
    const s = await start({ ask: accept(true) });
    await s.call("set_working_language", { lang: "de" });
    const r = await s.call("set_working_language", { lang: "fr" });
    expect(r.isError).toBe(false);
    expect(JSON.parse(r.text)).toMatchObject({ working_language: "fr", previous: "de", confirmed_by: "user" });
    expect(s.asked).toHaveLength(1);
    expect(s.asked[0]).toMatch(/from "de" to "fr"/);
    expect(s.lines.join("\n")).toMatch(/language switch: the user answered yes/);
  });

  it.each<[string, Ask]>([
    ["unticked", accept(false)],
    ["declined", () => ({ action: "decline" })],
    ["cancelled", () => ({ action: "cancel" })],
    ["accepted without an answer", () => ({ action: "accept", content: {} })],
  ])("keeps the working language when the user's answer is %s", async (_, ask) => {
    const s = await start({ ask });
    await s.call("set_working_language", { lang: "de" });
    const r = await s.call("set_working_language", { lang: "fr" });
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(/declined/);
    expect(s.language.current).toBe("de");
  });

  it("fails closed when the client can ask but asking fails", async () => {
    const s = await start({
      ask: () => {
        throw new Error("the client's dialog crashed");
      },
    });
    await s.call("set_working_language", { lang: "de" });
    const r = await s.call("set_working_language", { lang: "fr" });
    expect(r.isError).toBe(true);
    expect(s.language.current).toBe("de");
    expect(s.lines.join("\n")).toMatch(/language switch: asking through the client failed .*counted as no/);
  });

  it("relies on the client's approval prompt when the client cannot ask", async () => {
    const s = await start();
    await s.call("set_working_language", { lang: "de" });
    const r = await s.call("set_working_language", { lang: "fr" });
    expect(r.isError).toBe(false);
    expect(s.language.current).toBe("fr");
    expect(s.lines.join("\n")).toMatch(/language switch: relying on the client's approval prompt/);
  });

  it("posts a comment only after the user agrees, and sends nothing on a failed question", async () => {
    let answer: Ask = () => {
      throw new Error("no dialog");
    };
    const s = await start({ ask: (m) => answer(m) });
    await s.call("set_working_language", { lang: "de" });
    const args = { project: "app", lang: "de", key: "action.cancel", source: "Cancel", text: "Bitte so lassen." };

    expect((await s.call("get_comments", { project: "app", keys: ["action.cancel"] })).isError).toBe(false);
    const failed = await s.call("add_comment", args);
    expect(failed.isError).toBe(true);
    expect(JSON.parse(failed.text)).toMatchObject({ nothing_written: true });
    expect(s.bodies).toHaveLength(0);

    answer = accept(true);
    await s.call("get_comments", { project: "app", keys: ["action.cancel"] });
    const posted = await s.call("add_comment", args);
    expect(posted.isError).toBe(false);
    expect(s.bodies).toEqual([{ text: "Bitte so lassen." }]);
    expect(s.asked.at(-1)).toMatch(/Bitte so lassen\./);
  });
});
