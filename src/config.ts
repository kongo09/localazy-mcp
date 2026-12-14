import { existsSync, mkdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { z } from "zod";

const ProjectSchema = z.object({
  /** Localazy project id or slug. */
  projectId: z.string().min(1),
  /**
   * Optional. Languages come from Localazy; this only pins a working language to one of the
   * project's codes where that is ambiguous, e.g. { "de": "de_CH" }.
   */
  languages: z.record(z.string(), z.string()).default({}),
  /**
   * How the project's code writes a key path; null for flat keys. Display only: keys are shown
   * joined with it (a dot when unset) and are looked up by every known separator regardless.
   */
  keyJoiner: z.string().nullable().default(null),
  /** `#` is the count inside plural forms (ICU-style). */
  icuPlurals: z.boolean().default(false),
  /** Leave this project out when a tool is called with project "all" (test projects). */
  excludeFromAll: z.boolean().default(false),
  /**
   * This project may be written to. Writes also need `readOnly: false` at the top level and a
   * write token for the project. Off by default, so enabling writes is a decision per project.
   */
  writable: z.boolean().default(false),
});

const ConfigSchema = z.object({
  projects: z.record(z.string().regex(/^[a-z0-9][a-z0-9-]*$/), ProjectSchema),
  cacheMaxAgeHours: z.number().positive().default(24),
  rateLimit: z
    .object({ perSecond: z.number().int().positive().default(4), perMinute: z.number().int().positive().default(80) })
    .default({ perSecond: 4, perMinute: 80 }),
  /** Most strings one submit_translations call may carry (at most 25). Small batches keep the client's approval prompt readable. */
  batchSize: z.number().int().min(1).max(25).default(5),
  maxWritesPerDay: z.number().int().nonnegative().default(200),
  /** Every snapshot and set of restore files of the last this many days is kept; older ones are removed when a new one is taken. */
  snapshotDays: z.number().positive().default(7),
  backupDir: z.string().nullable().default(null),
  readOnly: z.boolean().default(true),
});

export type ProjectConfig = z.infer<typeof ProjectSchema>;
export type Config = z.infer<typeof ConfigSchema>;

export interface Paths {
  configFile: string;
  tokensFile: string;
  cacheDir: string;
  snapshotDir: string;
  /** The folder that holds everything below except the config and tokens. */
  dataDir: string;
  /** Files for uploading to Localazy by hand, one folder per project, language and time. */
  restoreDir: string;
  /** Translations the user confirmed after their English changed, where Localazy kept the old version. */
  confirmedDir: string;
  /** Which discussion comments the server has shown, one file per project, so new ones can be flagged. */
  commentsDir: string;
  /** One audit file per day, `<YYYY-MM-DD>.jsonl`. Never pruned. */
  auditDir: string;
  /** The server's own activity log: start, client, tool calls by name. No string content, no tokens. */
  logFile: string;
}

/**
 * Where config and data live, unless LOCALAZY_MCP_HOME names one folder for both:
 * Windows: config in %APPDATA%, data in %LOCALAPPDATA%.
 * macOS and Linux: config in $XDG_CONFIG_HOME (default ~/.config), data in $XDG_DATA_HOME
 * (default ~/.local/share).
 */
export function resolvePaths(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): Paths {
  const home = env.LOCALAZY_MCP_HOME;
  const windows = platform === "win32";
  const configBase =
    home ??
    join(
      windows ? (env.APPDATA ?? join(homedir(), "AppData", "Roaming")) : (env.XDG_CONFIG_HOME || join(homedir(), ".config")),
      "localazy-mcp",
    );
  const dataBase =
    home ??
    join(
      windows ? (env.LOCALAPPDATA ?? join(homedir(), "AppData", "Local")) : (env.XDG_DATA_HOME || join(homedir(), ".local", "share")),
      "localazy-mcp",
    );
  return {
    configFile: join(configBase, "config.json"),
    tokensFile: join(configBase, "tokens.json"),
    dataDir: dataBase,
    cacheDir: join(dataBase, "cache"),
    snapshotDir: join(dataBase, "snapshots"),
    restoreDir: join(dataBase, "restore-files"),
    confirmedDir: join(dataBase, "confirmed"),
    commentsDir: join(dataBase, "comments"),
    auditDir: join(dataBase, "audit"),
    logFile: join(dataBase, "server.log"),
  };
}

/**
 * On macOS and Linux, a warning when tokens.json can be read by other users of the machine;
 * undefined when the file is missing, private, or on Windows, where the profile's permissions apply.
 */
export function tokenFileWarning(paths: Paths, platform: NodeJS.Platform = process.platform): string | undefined {
  if (platform === "win32" || !existsSync(paths.tokensFile)) return undefined;
  const mode = statSync(paths.tokensFile).mode & 0o777;
  if ((mode & 0o077) === 0) return undefined;
  return `${paths.tokensFile} can be read by other users (mode ${mode.toString(8)}); run: chmod 600 "${paths.tokensFile}"`;
}

function readJson(file: string): unknown {
  // Tolerate a UTF-8 byte order mark, which Windows editors add.
  return JSON.parse(readFileSync(file, "utf8").replace(/^﻿/, ""));
}

export function loadConfig(paths: Paths): Config {
  if (!existsSync(paths.configFile)) {
    throw new Error(`Config file not found: ${paths.configFile}`);
  }
  const parsed = ConfigSchema.safeParse(readJson(paths.configFile));
  if (!parsed.success) {
    throw new Error(`Config file ${paths.configFile} is not valid: ${parsed.error.message}`);
  }
  // Snapshots, restore files and the audit log hold translation content; keep them to the user
  // (the mode applies on macOS and Linux only).
  mkdirSync(paths.dataDir, { recursive: true, mode: 0o700 });
  mkdirSync(paths.cacheDir, { recursive: true });
  return parsed.data;
}

export type TokenScope = "read" | "write";

function envName(project: string, scope: TokenScope): string {
  return `LOCALAZY_TOKEN_${project.toUpperCase().replace(/-/g, "_")}_${scope.toUpperCase()}`;
}

/**
 * Tokens come from the environment first (how the Desktop extension delivers them),
 * then from tokens.json: { "<project>": { "read": "...", "write": "..." } }.
 */
export class TokenStore {
  private fileTokens: Record<string, Partial<Record<TokenScope, string>>> | null = null;

  constructor(
    private readonly paths: Paths,
    private readonly env: NodeJS.ProcessEnv = process.env,
  ) {}

  private fromFile(project: string, scope: TokenScope): string | undefined {
    if (this.fileTokens === null) {
      this.fileTokens = {};
      if (existsSync(this.paths.tokensFile)) {
        const raw = readJson(this.paths.tokensFile);
        if (raw && typeof raw === "object") {
          for (const [name, entry] of Object.entries(raw as Record<string, unknown>)) {
            if (entry && typeof entry === "object") {
              const e = entry as Record<string, unknown>;
              this.fileTokens[name] = {
                read: typeof e.read === "string" && e.read ? e.read : undefined,
                write: typeof e.write === "string" && e.write ? e.write : undefined,
              };
            }
          }
        }
      }
    }
    return this.fileTokens[project]?.[scope];
  }

  get(project: string, scope: TokenScope): string | undefined {
    const fromEnv = this.env[envName(project, scope)];
    return fromEnv && fromEnv.trim() ? fromEnv.trim() : this.fromFile(project, scope);
  }

  /** The token for reading: the read token, or the write token if only that exists. */
  forReading(project: string): string | undefined {
    return this.get(project, "read") ?? this.get(project, "write");
  }

  has(project: string, scope: TokenScope): boolean {
    return this.get(project, scope) !== undefined;
  }

  /** Every token this store can see, for redaction. */
  all(projects: string[]): string[] {
    const out: string[] = [];
    for (const p of projects) {
      for (const s of ["read", "write"] as const) {
        const t = this.get(p, s);
        if (t) out.push(t);
      }
    }
    return out;
  }
}

/** Replace any known token in a piece of text. Used on every error message and log line. */
export function redact(text: string, tokens: string[]): string {
  let out = text;
  for (const t of tokens) {
    if (t.length >= 8) out = out.split(t).join("<token>");
  }
  return out;
}
