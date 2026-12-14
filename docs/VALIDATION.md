# Validation rules

Every translation that goes through `preview_translations`, `submit_translations` or `restore_translations` is checked against its own source string, and `check_translations` runs the same checks over what is already in Localazy. This file lists each check with its code, as the tools report it, and what happens when it fires. The code is in `src/validate.ts`; the checks that belong to the write path itself are in `src/write.ts`.

Nothing is configured per project except `icuPlurals` and the character limit, which comes from Localazy. The checks compare a translation with its source, so a project can mix placeholder syntaxes, and a string with no placeholder needs none in its translation.

## Three levels

| Level | Effect on a write | Effect in `check_translations` |
|---|---|---|
| **Error** | The whole call is refused; nothing is written. No override. | Listed first. |
| **Warning** | The call is refused until the item names the warning's code in `warnings_accepted` with a `warnings_reason`. The server's instructions tell the model never to accept a warning on its own. | Listed after the errors. |
| **Note** | Shown in the preview. Does not block. | Listed last, and glossary notes only with `glossary: true`. |

A restore puts back what was in Localazy, so for it every error and warning is reported as a note instead.

## Errors

| Code | Check |
|---|---|
| `form_mismatch` | The source and the translation are not of the same kind: a string, a list of strings, or an object of plural forms. |
| `empty` | The translation, or one of its plural forms or list items, is empty. |
| `placeholder_missing` | A placeholder of the source is not in the translation. Recognised syntaxes: `%(name)s`, `%1$s`, `%s`, `%d`, `%@`, `{{name}}` and `{name}`; `%%` is an escaped percent sign and not a placeholder. Counted with multiplicity: a placeholder used twice must appear twice. Spaces inside `{{ name }}` are ignored. In a plural form for one item (`one`, `zero`), the count placeholder (`count`, `%d`, `#`) may be left out or added, because a language may spell the number out there. |
| `placeholder_unknown` | A placeholder in the translation is not in the source. Same rules. |
| `tag_missing` | An HTML-like tag of the source is not in the translation, with opening, closing and self-closing tags counted separately. A name counts as a tag only when it is closed or self-closing somewhere in either text, so a lone `<space>` is text. |
| `tag_unknown` | A tag in the translation is not in the source. |
| `literal_escape` | The translation contains a typed `\'` or `\n` (backslash and letter) and the source does not. |
| `over_limit` | The translation is longer than the key's character limit in Localazy, counted in code points. |
| `array_length` | A list translation has a different number of items than the source. |
| `plural_class` | A plural form is written with the `@` prefix Localazy uses when reading; forms are written without it. |
| `plural_other_missing` | The plural form `other` is missing. |
| `plural_forms_missing` | A plural form the working language has (from the runtime's CLDR data, for example `one`, `few`, `many`, `other` for Polish) is missing. Exception: when the source has only `other` and the translation has only `other`, this is the note `plural_other_only`. |
| `plural_forms_unknown` | A plural form the working language does not use and the source does not have either. |
| `hidden` | The key is hidden in Localazy. Write path only. |
| `deprecated` | The key is deprecated in Localazy. Write path only. |
| `confirm_unchanged` | `confirm_unchanged` was given but `new` does not equal the approved translation, or the string's English has not changed since the translation was written. Write path only. |
| `warnings_accepted` | `warnings_accepted` names a code that is not a warning code, or a warning the item does not raise, or is given for an item that changes nothing. Write path only. |
| `warnings_not_accepted` | The item raises a warning that `warnings_accepted` does not name. Write path only. |
| `reason_missing` | `warnings_accepted` is given without a `warnings_reason`. Write path only. |

## Warnings

The same checks Localazy's editor shows, plus the glossary. Each compares the translation with the source; a difference is the warning.

| Code | Check |
|---|---|
| `leading_spaces` | A different number of spaces at the start. |
| `trailing_spaces` | A different number of spaces at the end. |
| `double_spaces` | A different number of doubled spaces. |
| `newlines` | Line breaks are not placed as in the source: not the same number of runs, or a leading or trailing break only on one side. |
| `emails` | The set of email addresses differs. |
| `urls` | The set of `http://` or `https://` URLs differs. |
| `numbers` | The numbers differ, with multiplicity, after placeholders and tags are taken out. A number is a run of digits, with `1 000` or `1,000` as thousands groups and a decimal point, not glued to a letter or to another number. |
| `trailing_punctuation` | The last character's class differs: one of `. , ! ? : ;`, or none. Three dots and the ellipsis character are one class, as in the editor. |
| `first_letter_case` | The first letter is upper-case on one side and lower-case on the other. Leading quotation marks and brackets are skipped; a text that starts with a placeholder or a tag, or whose first character has no case, is not checked. |
| `glossary_keep_term` | A glossary term marked "do not translate" is in the source as a whole word and its text is not in the translation. |

## Notes

| Code | Check |
|---|---|
| `glossary_term` | A translated glossary term is in the source and none of its glossary translations is found in the translation, allowing for a changed ending (`Nachricht` matches `Nachrichten`). Inflected forms and other meanings of a word cannot be told apart reliably, so this is a hint. |
| `quoted` | The translation is wrapped in a pair of quotation marks (`"…"`, `„…“`, `“…”`, `«…»`, `»…«`, `'…'`, `‚…‘`) and the source is not. |
| `plural_other_only` | Only `other` is given, as in the source. |

## How the glossary is matched

- The glossaries of all configured projects are applied as one. For the project being written, its own entry wins; where only other projects define a term and they differ, each of their translations is accepted.
- A term is looked for in the source after placeholders and tags are taken out, as a whole word (not inside another word), case-insensitively unless the glossary entry says otherwise. A translated term may carry an ending (`call` matches `calls`); a term that must be kept is matched exactly.
- A glossary that cannot be read does not stop a write; the glossary checks are then simply absent, and `get_status` says so.

## Plural forms

A plural translation is an object of CLDR plural classes, written without the `@` prefix. The classes a language needs come from `Intl.PluralRules` in the Node.js runtime; a language the runtime does not know gets `other` only. For each form the check uses the source form of the same class, or the source's `other` when the source lacks that class. With `icuPlurals` set for a project, `#` counts as the count placeholder inside plural forms.

## What is not checked

- Meaning, grammar and spelling.
- Placeholder syntaxes other than the ones listed, such as `$1` or `%1`.
- Consistency with other strings: that is what `check_consistency` and the preview's note on the same English translated differently elsewhere are for, and neither blocks a write.
