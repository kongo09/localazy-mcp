#!/usr/bin/env node
import { randomBytes } from "node:crypto";
import { appendFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { Cache } from "./cache.js";
import { CommentThreads } from "./comments.js";
import { Confirmations } from "./confirmed.js";
import { loadConfig, redact, resolvePaths, tokenFileWarning, TokenStore } from "./config.js";
import { WorkingLanguage } from "./language.js";
import { LocalazyClient, RateLimiter } from "./localazy.js";
import { Audit } from "./audit.js";
import { Glossary } from "./glossary.js";
import { RestoreFiles } from "./restorefiles.js";
import { Service } from "./service.js";
import { Snapshots } from "./snapshot.js";
import { buildServer } from "./server.js";
import { Writer } from "./write.js";

// stdout carries the MCP protocol and nothing else. Diagnostics go to stderr and to the server's log file.
let logFile: string | undefined;
const log = (message: string) => {
  process.stderr.write(`[localazy-mcp] ${message}\n`);
  if (logFile) {
    try {
      appendFileSync(logFile, `${new Date().toISOString()} pid=${process.pid} ${message}\n`);
    } catch {
      // the log is a convenience; never fail a call over it
    }
  }
};

function main(): void {
  const paths = resolvePaths();
  const config = loadConfig(paths);
  mkdirSync(dirname(paths.logFile), { recursive: true });
  logFile = paths.logFile;
  const permissions = tokenFileWarning(paths);
  if (permissions) log(`warning: ${permissions}`);
  const tokens = new TokenStore(paths);
  const projectNames = Object.keys(config.projects);
  const knownTokens = () => tokens.all(projectNames);

  let service!: Service;
  const client = new LocalazyClient({
    limiter: new RateLimiter(config.rateLimit.perSecond, config.rateLimit.perMinute),
    knownTokens,
    onRequest: () => service.countRequest(),
  });
  const cache = new Cache(config, paths, tokens, client);
  const language = new WorkingLanguage((lang) => service.checkLanguage(lang));
  service = new Service(config, tokens, cache, language);

  const session = `${new Date().toISOString().slice(0, 19).replace(/[-:]/g, "")}-${randomBytes(3).toString("hex")}`;
  const writer = new Writer(
    config,
    tokens,
    cache,
    client,
    language,
    new Audit(paths.auditDir, config.backupDir),
    new Snapshots(paths.snapshotDir, config.snapshotDays, config.backupDir),
    session,
  );
  service.writeBlock = (p) => writer.writeBlock(p);
  const glossary = new Glossary(config, paths, tokens, cache);
  service.glossary = glossary;
  writer.glossary = glossary;
  const restoreFiles = new RestoreFiles(paths.restoreDir, config.snapshotDays, config.backupDir, cache, client, tokens, undefined, log);
  service.restoreFiles = restoreFiles;
  writer.restoreFiles = restoreFiles;
  const confirmations = new Confirmations(paths.confirmedDir);
  service.confirmations = confirmations;
  writer.confirmations = confirmations;
  const comments = new CommentThreads(cache, client, (p) => tokens.forReading(p), paths.commentsDir);
  service.comments = comments;
  writer.comments = comments;
  const writable = projectNames.filter((p) => writer.writeBlock(p) === undefined);

  const server = buildServer({ config, service, writer, language, writable, knownTokens, log });

  const connected = projectNames.filter((p) => tokens.forReading(p) !== undefined);
  log(
    `session ${session}; projects: ${projectNames.join(", ")}; connected: ${connected.join(", ") || "none"}; ` +
      `writable: ${writable.join(", ") || "none (read-only)"}`,
  );

  server.connect(new StdioServerTransport()).catch((err) => {
    log(`could not start: ${redact(String(err), knownTokens())}`);
    process.exit(1);
  });
}

try {
  main();
} catch (err) {
  log(`could not start: ${(err as Error).message}`);
  process.exit(1);
}
