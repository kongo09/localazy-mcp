import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Entry } from "./types.js";

interface Confirmation {
  key: string;
  /** The version of the English the translation was confirmed against. */
  sourceVid: string;
  confirmedAt: string;
  session: string;
}

type Store = Record<string, Confirmation>;

/**
 * Confirmations this server keeps itself. When the user confirms that a translation still fits
 * after its English changed, the server writes the translation again. Localazy creates a new
 * version only for a string it flagged as "source changed" itself; for any other string it keeps
 * the old version, and nothing in Localazy records the confirmation. It has no call to mark a
 * string as reviewed either, so the record lives here: per project and language, by key id,
 * bound to the English version it was confirmed against. When the English changes again, the
 * string is listed again.
 */
export class Confirmations {
  constructor(
    private readonly dir: string,
    private readonly now: () => Date = () => new Date(),
  ) {}

  private file(project: string, lang: string): string {
    return join(this.dir, project, `${lang}.json`);
  }

  private load(project: string, lang: string): Store {
    const file = this.file(project, lang);
    if (!existsSync(file)) return {};
    try {
      const raw = JSON.parse(readFileSync(file, "utf8")) as unknown;
      return raw && typeof raw === "object" ? (raw as Store) : {};
    } catch {
      return {};
    }
  }

  record(project: string, lang: string, entry: Entry, session: string): void {
    const store = this.load(project, lang);
    store[entry.keyId] = { key: entry.key, sourceVid: entry.sourceVid, confirmedAt: this.now().toISOString(), session };
    const file = this.file(project, lang);
    mkdirSync(join(this.dir, project), { recursive: true });
    const tmp = `${file}.tmp`;
    writeFileSync(tmp, JSON.stringify(store, null, 2), "utf8");
    renameSync(tmp, file);
  }

  /** Marks every entry whose translation was confirmed against its current English. */
  stamp(entries: Entry[], lang: string): void {
    const stores = new Map<string, Store>();
    for (const e of entries) {
      if (!e.sourceChanged) {
        e.confirmedLocally = undefined;
        continue;
      }
      let store = stores.get(e.project);
      if (!store) {
        store = this.load(e.project, lang);
        stores.set(e.project, store);
      }
      const c = store[e.keyId];
      e.confirmedLocally = c !== undefined && c.sourceVid === e.sourceVid;
    }
  }
}
