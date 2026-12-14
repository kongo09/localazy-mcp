import { appendFileSync, copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { KeyState, Value } from "./types.js";

/**
 * `comment` lines record a comment added to a key's thread: `value` is the text, `commentId` the id.
 * `comment_edit`: `previous` the old text, `value` the new. `comment_delete`: `previous` the text, `value` empty.
 */
export type WriteKind = "submit" | "restore" | "comment" | "comment_edit" | "comment_delete";

export function isCommentKind(kind: WriteKind): boolean {
  return kind.startsWith("comment");
}

/** One line of the audit log. An `intent` line is written before the request, a `result` line after it. */
export interface AuditLine {
  ts: string;
  session: string;
  kind: WriteKind;
  phase: "intent" | "result";
  project: string;
  lang: string;
  /** The Localazy language code that was written to. */
  code: string;
  file: string;
  keyId: string;
  key: string;
  /** The approved translation before the write; null if there was none. */
  previous: Value | null;
  previousVid: string | null;
  previousState: KeyState;
  value: Value;
  versionId?: string;
  commentId?: string;
  ok?: boolean;
  message?: string;
  acceptedWarnings?: string[];
  reason?: string;
  note?: string;
}

/**
 * Append-only record of every write, with the value that was there before. It is what
 * restore_translations undoes from, and what the daily write cap is counted from, so the cap
 * holds across restarts and across the server processes a client starts.
 *
 * One file per local calendar day, `<YYYY-MM-DD>.jsonl`. The files are never removed.
 */
export class Audit {
  constructor(
    private readonly dir: string,
    private readonly backupDir: string | null,
    private readonly now: () => Date = () => new Date(),
  ) {}

  private dayName(d: Date): string {
    const two = (n: number) => String(n).padStart(2, "0");
    return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}.jsonl`;
  }

  /** Throws if the line cannot be written: no record, no write. */
  append(line: Omit<AuditLine, "ts">): void {
    const now = this.now();
    mkdirSync(this.dir, { recursive: true });
    appendFileSync(join(this.dir, this.dayName(now)), `${JSON.stringify({ ts: now.toISOString(), ...line })}\n`, "utf8");
  }

  private readFile(name: string): AuditLine[] {
    const file = join(this.dir, name);
    if (!existsSync(file)) return [];
    const out: AuditLine[] = [];
    for (const text of readFileSync(file, "utf8").split("\n")) {
      if (!text.trim()) continue;
      try {
        out.push(JSON.parse(text) as AuditLine);
      } catch {
        // a line cut short by a crash; the rest of the log is still good
      }
    }
    return out;
  }

  /** Every line of every day, oldest first. */
  read(): AuditLine[] {
    if (!existsSync(this.dir)) return [];
    return readdirSync(this.dir)
      .filter((f) => /^\d{4}-\d{2}-\d{2}\.jsonl$/.test(f))
      .sort()
      .flatMap((f) => this.readFile(f));
  }

  /** Successful writes of new translations today (local date). Restores and comments are not counted. */
  writesToday(): number {
    return this.readFile(this.dayName(this.now())).filter((l) => l.phase === "result" && l.ok === true && l.kind === "submit").length;
  }

  /** Copy today's log to the backup folder, if one is configured. Returns a problem text, or undefined. */
  backup(): string | undefined {
    const name = this.dayName(this.now());
    if (!this.backupDir || !existsSync(join(this.dir, name))) return undefined;
    try {
      const to = join(this.backupDir, "audit");
      mkdirSync(to, { recursive: true });
      copyFileSync(join(this.dir, name), join(to, name));
      return undefined;
    } catch (err) {
      return `The audit log could not be copied to the backup folder: ${(err as Error).message}`;
    }
  }
}
