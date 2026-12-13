import { describe, expect, it } from "vitest";
import { placeholders, pluralCategories, validate, type ValidationContext } from "../src/validate.js";

const de: ValidationContext = { lang: "de", limit: null, icuPlurals: false };
const codes = (list: { code: string }[]) => list.map((f) => f.code).sort();

describe("placeholders", () => {
  it("recognises every syntax and ignores %%", () => {
    expect(placeholders("%(name)s %1$s %2$d %s %d %@ {{count}} {{ count, number }} {name} 100%% {{a}}")).toEqual([
      "%(name)s",
      "%1$s",
      "%2$d",
      "%s",
      "%d",
      "%@",
      "{{count}}",
      "{{count,number}}",
      "{name}",
      "{{a}}",
    ]);
  });

  it("accepts identical placeholders in a different order", () => {
    const r = validate("Close %(brand)s for %(user)s", "%(user)s: %(brand)s schließen", de);
    expect(r.errors).toEqual([]);
  });

  it("fails on a dropped placeholder", () => {
    expect(codes(validate("Hello %(name)s", "Hallo", de).errors)).toEqual(["placeholder_missing"]);
  });

  it("fails on a translated placeholder name", () => {
    expect(codes(validate("%(count)s rooms", "%(Anzahl)s Räume", de).errors)).toEqual(["placeholder_missing", "placeholder_unknown"]);
  });

  it("fails on another app's syntax even when the source has no placeholder", () => {
    expect(codes(validate("Welcome", "Willkommen {{name}}", de).errors)).toEqual(["placeholder_unknown"]);
    expect(codes(validate("Hello %(name)s", "Hallo {{name}}", de).errors)).toEqual(["placeholder_missing", "placeholder_unknown"]);
  });

  it("requires positional placeholders to match exactly, in any order", () => {
    expect(validate("%1$s invited %2$s", "%2$s wurde von %1$s eingeladen", de).errors).toEqual([]);
    expect(codes(validate("%1$s invited %2$s", "%1$s hat %3$s eingeladen", de).errors)).toEqual(["placeholder_missing", "placeholder_unknown"]);
  });

  it("keeps the format of an i18next placeholder", () => {
    expect(validate("{{count, number}} people", "{{count, number}} Personen", de).errors).toEqual([]);
    expect(validate("{{count, number}} people", "{{count}} Personen", de).errors.length).toBe(2);
  });

  it("treats literal braces that appear on both sides as harmless", () => {
    expect(validate("Use {curly} braces", "Nutze {curly} Klammern", de).errors).toEqual([]);
  });
});

describe("tags", () => {
  it("requires the same tags", () => {
    expect(validate("Read the <a>docs</a>", "Lies die <a>Doku</a>", de).errors).toEqual([]);
    expect(codes(validate("Read the <a>docs</a>", "Lies die Doku", de).errors)).toEqual(["tag_missing"]);
    expect(codes(validate("Read the <a>docs</a>", "Lies die <a>Doku", de).errors)).toEqual(["tag_missing"]);
    expect(codes(validate("Line<br/>break", "Zeile Umbruch", de).errors)).toEqual(["tag_missing"]);
    expect(codes(validate("Plain", "Schlicht <b>fett</b>", de).errors)).toEqual(["tag_unknown"]);
  });

  it("handles numbered tags", () => {
    expect(validate("<0>Learn</0> more", "<0>Mehr</0> erfahren", de).errors).toEqual([]);
  });

  it("treats an unpaired <word> as text", () => {
    expect(validate("Type <space> to continue", "Tippe <Leerzeichen> zum Fortfahren", de).errors).toEqual([]);
  });
});

describe("value forms and plurals", () => {
  it("rejects a string for a plural key and the reverse", () => {
    expect(codes(validate({ one: "a", other: "b" }, "x", de).errors)).toEqual(["form_mismatch"]);
    expect(codes(validate("x", { one: "a", other: "b" }, de).errors)).toEqual(["form_mismatch"]);
  });

  it("knows the plural classes of each language", () => {
    expect(pluralCategories("de")).toEqual(["one", "other"]);
    expect(pluralCategories("de_DE")).toEqual(["one", "other"]);
    expect(pluralCategories("fr").sort()).toEqual(["many", "one", "other"]);
    expect(pluralCategories("pl").sort()).toEqual(["few", "many", "one", "other"]);
    expect(pluralCategories("cs").sort()).toEqual(["few", "many", "one", "other"]);
    expect(pluralCategories("ar").sort()).toEqual(["few", "many", "one", "other", "two", "zero"]);
    expect(pluralCategories("ja")).toEqual(["other"]);
  });

  const en = { one: "%(count)s unread message", other: "%(count)s unread messages" };

  it("accepts a complete German plural", () => {
    expect(validate(en, { one: "%(count)s ungelesene Nachricht", other: "%(count)s ungelesene Nachrichten" }, de).errors).toEqual([]);
  });

  it("rejects a Polish plural with only two of four forms", () => {
    const r = validate(en, { one: "%(count)s wiadomość", other: "%(count)s wiadomości" }, { ...de, lang: "pl" });
    expect(codes(r.errors)).toEqual(["plural_forms_missing"]);
  });

  it("accepts a complete Polish plural", () => {
    const r = validate(
      en,
      { one: "%(count)s wiadomość", few: "%(count)s wiadomości", many: "%(count)s wiadomości", other: "%(count)s wiadomości" },
      { ...de, lang: "pl" },
    );
    expect(r.errors).toEqual([]);
  });

  it("rejects @-prefixed classes, which Localazy would store as @@one", () => {
    const r = validate(en, { "@one": "a %(count)s", "@other": "b %(count)s" } as Record<string, string>, de);
    expect(codes(r.errors)).toContain("plural_class");
  });

  it("rejects an empty plural form", () => {
    const r = validate({ other: "Up to %(count)s widgets" }, { one: "", other: "Bis zu %(count)s Widgets" }, de);
    expect(codes(r.errors)).toEqual(["empty"]);
  });

  it("lets a singular form add or drop the count", () => {
    // English spells the number out, German uses the count.
    expect(
      validate(
        { one: "%(names)s and one other", other: "%(names)s and %(count)s others" },
        { one: "%(names)s und %(count)s weiterer", other: "%(names)s und %(count)s weitere" },
        de,
      ).errors,
    ).toEqual([]);
    // And the reverse.
    expect(validate(en, { one: "Eine ungelesene Nachricht", other: "%(count)s ungelesene Nachrichten" }, de).errors).toEqual([]);
    // But not in the "other" form, and not for a different placeholder.
    expect(codes(validate(en, { one: "x %(count)s", other: "Nachrichten" }, de).errors)).toEqual(["placeholder_missing"]);
    expect(
      codes(validate({ one: "%(names)s and one other", other: "%(names)s and %(count)s others" }, { one: "und einer", other: "%(names)s und %(count)s" }, de).errors),
    ).toEqual(["placeholder_missing"]);
  });

  it("follows the source when it has only 'other' or an extra 'zero'", () => {
    const onlyOther = validate({ other: "and %(count)s more" }, { other: "und %(count)s weitere" }, de);
    expect(onlyOther.errors).toEqual([]);
    expect(codes(onlyOther.notes)).toEqual(["plural_other_only"]);
    expect(validate({ zero: "None", one: "%(count)s item", other: "%(count)s items" }, { zero: "Keine", one: "%(count)s Eintrag", other: "%(count)s Einträge" }, de).errors).toEqual([]);
    expect(codes(validate({ one: "a", other: "b" }, { one: "a", few: "x", other: "b" }, de).errors)).toEqual(["plural_forms_unknown"]);
  });

  it("counts # in ICU plurals when the project uses them", () => {
    const icu = { ...de, icuPlurals: true };
    expect(validate({ one: "# other", other: "# others" }, { one: "# weiterer", other: "# weitere" }, icu).errors).toEqual([]);
    expect(codes(validate({ one: "# other", other: "# others" }, { one: "# weiterer", other: "weitere" }, icu).errors)).toEqual(["placeholder_missing"]);
  });

  it("requires arrays of the same length", () => {
    expect(validate(["Easy", "Medium", "Hard"], ["Leicht", "Mittel", "Schwer"], de).errors).toEqual([]);
    expect(codes(validate(["Easy", "Medium", "Hard"], ["Leicht", "Mittel"], de).errors)).toEqual(["array_length"]);
  });
});

describe("other hard failures", () => {
  it("rejects an empty translation", () => {
    expect(codes(validate("Save", "", de).errors)).toEqual(["empty"]);
  });

  it("enforces the character limit", () => {
    expect(codes(validate("Settings", "Einstellungen und mehr", { ...de, limit: 12 }).errors)).toEqual(["over_limit"]);
    expect(validate("Settings", "Einstellung", { ...de, limit: 12 }).errors).toEqual([]);
  });

  it("rejects a typed escape sequence", () => {
    expect(codes(validate("Don't", "Geht\\'s", de).errors)).toEqual(["literal_escape"]);
  });
});

describe("QA warnings, with Localazy's documented examples", () => {
  const w = (s: string, t: string) => codes(validate(s, t, de).warnings);

  it("leading spaces", () => {
    expect(w("   This is preceded by 3 spaces", " This is preceded by 1 space only")).toContain("leading_spaces");
    expect(w(" x", " y")).not.toContain("leading_spaces");
  });

  it("trailing spaces", () => {
    expect(w("3 spaces follow the last character   ", "Only 1 space follows the last character ")).toContain("trailing_spaces");
    expect(w("x ", "y ")).not.toContain("trailing_spaces");
  });

  it("doubled spaces", () => {
    expect(w("This text  contains  doubled spaces twice", "Translation  contains  doubled spaces  three times")).toContain("double_spaces");
    expect(w("a  b", "c  d")).not.toContain("double_spaces");
  });

  it("line breaks", () => {
    expect(w("First paragraph\n\nSecond\n", "Erster Absatz\nZweiter")).toContain("newlines");
    expect(w("First paragraph\n\nSecond\n", "Erster Absatz\n\nZweiter\n")).not.toContain("newlines");
  });

  it("email addresses and URLs", () => {
    expect(w("Source contains this user@email.com address", "Enthält die Adresse member@mailing.net hier")).toContain("emails");
    expect(w("Source contains this https://secured.com address", "Enthält http://insecure.net hier")).toContain("urls");
    expect(w("Mail user@email.com or see https://secured.com now", "Schreib an user@email.com oder sieh https://secured.com an")).toEqual([]);
  });

  it("numbers", () => {
    expect(w("View 1 member", "Mitglied anzeigen")).toContain("numbers");
    expect(w("Up to 1,023 items in 2 lists", "Bis zu 1,023 Einträge in 2 Listen")).not.toContain("numbers");
    expect(w("%1$s sent 2 files", "%1$s hat 2 Dateien gesendet")).not.toContain("numbers");
  });

  it("trailing punctuation", () => {
    expect(w("This sentence doesn't end with any punctuation symbol", "Die Übersetzung schon!")).toContain("trailing_punctuation");
    expect(w("Done.", "Fertig.")).not.toContain("trailing_punctuation");
    expect(w("Done.", "Fertig!")).toContain("trailing_punctuation");
  });

  it("treats ... and … as the same ending, as the editor does", () => {
    expect(w("Save image as...", "Bild speichern unter …")).not.toContain("trailing_punctuation");
    expect(w("Loading…", "Lädt...")).not.toContain("trailing_punctuation");
    expect(w("Loading...", "Lädt.")).toContain("trailing_punctuation");
  });

  it("first-letter case", () => {
    expect(w("The source value starts with capital T", "die Übersetzung beginnt klein")).toContain("first_letter_case");
    expect(w("unavailable", "Nicht verfügbar")).toContain("first_letter_case");
    expect(w("Cancel", "Abbrechen")).not.toContain("first_letter_case");
  });

  it("skips the case check when either side starts with a placeholder or tag", () => {
    expect(w("Close %(brand)s", "%(brand)s schließen")).not.toContain("first_letter_case");
    expect(w("%(brand)s closed", "Geschlossen: %(brand)s")).not.toContain("first_letter_case");
    expect(w("Read <a>more</a>", "<a>mehr</a> lesen")).not.toContain("first_letter_case");
  });

  it("never fails the case check for scripts without case", () => {
    expect(codes(validate("Cancel", "キャンセル", { ...de, lang: "ja" }).warnings)).not.toContain("first_letter_case");
  });

  it("raises nothing for a clean translation", () => {
    const r = validate("Hello %(name)s, welcome back", "Hallo %(name)s, willkommen zurück", de);
    expect(r).toEqual({ errors: [], warnings: [], notes: [] });
  });
});

describe("notes", () => {
  it("mentions added quotation marks without blocking", () => {
    const r = validate("Room name", "„Raumname“", de);
    expect(r.errors).toEqual([]);
    expect(codes(r.notes)).toEqual(["quoted"]);
  });
});
