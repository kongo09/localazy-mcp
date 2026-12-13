export type Confirm = (message: string) => Promise<"yes" | "no">;

export interface SwitchResult {
  previous: string | null;
  current: string;
  changed: boolean;
  confirmedBy: "first-use" | "unchanged" | "user";
}

export class LanguageError extends Error {}

/**
 * The server works on one language at a time. It has no default; the first call of a session sets
 * it, and changing it afterwards needs the user's confirmation, obtained by the server itself and
 * never through an argument the model could fill in. It belongs to the server process and is not
 * kept across restarts.
 */
export class WorkingLanguage {
  private lang: string | null = null;

  /** @param check throws a LanguageError if no project can work on the language */
  constructor(private readonly check: (lang: string) => void) {}

  get current(): string | null {
    return this.lang;
  }

  /** The working language, or an error telling the caller to set one. */
  require(): string {
    if (this.lang === null) {
      throw new LanguageError("No working language set. Call set_working_language first.");
    }
    return this.lang;
  }

  async set(lang: string, confirm: Confirm): Promise<SwitchResult> {
    this.check(lang);
    const previous = this.lang;
    if (previous === null) {
      this.lang = lang;
      return { previous, current: lang, changed: true, confirmedBy: "first-use" };
    }
    if (previous === lang) {
      return { previous, current: lang, changed: false, confirmedBy: "unchanged" };
    }
    const answer = await confirm(
      `Claude wants to change the working language from "${previous}" to "${lang}".\n\n` +
        "The language is not expected to change during a session. Allow the change?",
    );
    if (answer === "yes") {
      this.lang = lang;
      return { previous, current: lang, changed: true, confirmedBy: "user" };
    }
    throw new LanguageError(
      `The user declined the change from "${previous}" to "${lang}" (or did not answer in time). ` +
        `The working language is still "${previous}". Do not retry unless the user asks again.`,
    );
  }
}
