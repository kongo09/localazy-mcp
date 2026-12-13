import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Entry, TargetVersion } from "./types.js";

export interface SnapshotKey {
  keyId: string;
  file: string;
  key: string;
  current: TargetVersion | null;
  candidate: TargetVersion | null;
}

export interface Snapshot {
  takenAt: string;
  session: string;
  project: string;
  lang: string;
  /** The Localazy language code the content was read from. */
  code: string;
  keys: SnapshotKey[];
}

const DAY_MS = 24 * 3_600_000;
const safe = (s: string) => s.replace(/[^\w.-]/g, "_");

/**
 * Full copies of one project's translations in one language, taken before the server writes.
 * One is taken before the first write of a server process to a project and language, and again
 * when the last one is older than a day. Every snapshot of the last `keepDays` days is kept.
 */
export class Snapshots {
  private taken = new Map<string, { name: string; at: number }>();

  constructor(
    private readonly dir: string,
    private readonly keepDays: number,
    private readonly backupDir: string | null,
    private readonly now: () => Date = () => new Date(),
  ) {}

  private folder(project: string, lang: string): string {
    return join(this.dir, safe(project), safe(lang));
  }

  /**
   * Make sure a recent snapshot exists and return its name. Throws if it cannot be written;
   * the caller must not write to Localazy then.
   */
  ensure(project: string, lang: string, code: string, entries: Entry[], session: string): { name: string; created: boolean; warning?: string } {
    const k = `${project}\u0000${lang}`;
    const have = this.taken.get(k);
    const now = this.now();
    if (have && now.getTime() - have.at < DAY_MS && existsSync(join(this.folder(project, lang), have.name))) {
      return { name: have.name, created: false };
    }
    const snapshot: Snapshot = {
      takenAt: now.toISOString(),
      session,
      project,
      lang,
      code,
      keys: entries.map((e) => ({ keyId: e.keyId, file: e.file, key: e.key, current: e.current, candidate: e.candidate })),
    };
    const folder = this.folder(project, lang);
    mkdirSync(folder, { recursive: true });
    const stamp = now.toISOString().replace(/:/g, "-").replace(/\.\d+Z$/, "Z");
    let name = `${stamp}.json`;
    for (let n = 2; existsSync(join(folder, name)); n++) name = `${stamp}-${n}.json`;
    const tmp = join(folder, `${name}.tmp`);
    writeFileSync(tmp, JSON.stringify(snapshot), "utf8");
    renameSync(tmp, join(folder, name));
    this.taken.set(k, { name, at: now.getTime() });

    let warning: string | undefined;
    if (this.backupDir) {
      try {
        const to = join(this.backupDir, "snapshots", safe(project), safe(lang));
        mkdirSync(to, { recursive: true });
        copyFileSync(join(folder, name), join(to, name));
      } catch (err) {
        warning = `The snapshot could not be copied to the backup folder: ${(err as Error).message}`;
      }
    }
    this.prune(folder);
    return { name, created: true, warning };
  }

  private names(folder: string): string[] {
    if (!existsSync(folder)) return [];
    return readdirSync(folder)
      .filter((f) => f.endsWith(".json"))
      .sort();
  }

  private prune(folder: string): void {
    const cutoff = this.now().getTime() - this.keepDays * DAY_MS;
    const takenAt = (name: string) => Date.parse(name.replace(/^(\d{4}-\d{2}-\d{2}T\d{2})-(\d{2})-(\d{2})Z.*$/, "$1:$2:$3Z"));
    // A name that cannot be read as a time is left alone.
    for (const old of this.names(folder).filter((n) => takenAt(n) < cutoff)) {
      try {
        unlinkSync(join(folder, old));
      } catch {
        // an old snapshot that cannot be removed is harmless
      }
    }
  }

  /** Newest first. */
  list(project: string, lang: string): string[] {
    return this.names(this.folder(project, lang)).reverse();
  }

  load(project: string, lang: string, name: string): Snapshot {
    const all = this.list(project, lang);
    const wanted = name === "latest" ? all[0] : all.find((n) => n === name || n === `${name}.json`);
    if (!wanted) {
      throw new Error(
        all.length
          ? `No snapshot "${name}" for ${project} / ${lang}. Available: ${all.slice(0, 10).join(", ")}`
          : `There is no snapshot for ${project} / ${lang}`,
      );
    }
    return { ...(JSON.parse(readFileSync(join(this.folder(project, lang), wanted), "utf8")) as Snapshot) };
  }
}
