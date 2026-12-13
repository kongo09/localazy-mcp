import { formOf, type Value } from "./types.js";

export interface Finding {
  code: string;
  message: string;
  /** Plural class or array index the finding belongs to, if any. */
  part?: string;
}

export interface ValidationResult {
  /** Hard failures: never written, no override. */
  errors: Finding[];
  /** Localazy's editor checks: block a write until acknowledged by code. */
  warnings: Finding[];
  /** Information only. */
  notes: Finding[];
}

export interface ValidationContext {
  /** Working language as a BCP 47 tag or Localazy code (`de`, `de_DE`, `pl`). */
  lang: string;
  limit: number | null;
  /** `#` is the count inside plural forms. */
  icuPlurals: boolean;
  /** Glossary terms that apply to the project, if any. */
  glossary?: GlossaryRule[];
}

/** One glossary term as the checks use it. */
export interface GlossaryRule {
  english: string;
  /** Accepted texts in the working language. For a term that is not translated, the text to keep. */
  renderings: string[];
  /** False: the term must be kept as it is ("do not translate"). */
  translate: boolean;
  caseSensitive: boolean;
  /** Match the English term only as a whole word, not with an ending. */
  wholeWord: boolean;
  /** The project or projects whose glossary the term comes from. */
  from: string;
}

export const WARNING_CODES = [
  "leading_spaces",
  "trailing_spaces",
  "double_spaces",
  "newlines",
  "emails",
  "urls",
  "numbers",
  "trailing_punctuation",
  "first_letter_case",
  "glossary_keep_term",
] as const;

// One pattern for every placeholder syntax used by the projects. `%%` is an escaped percent sign.
const PLACEHOLDER = /%%|%\(\w+\)[a-zA-Z]|%\d+\$[a-zA-Z@]|%[sd@]|\{\{[^{}]*\}\}|\{\w+\}/g;
const TAG = /<(\/?)([A-Za-z][\w-]*|\d+)(\s[^<>]*?)?(\/?)>/g;
const COUNT_TOKEN = /count|^%\d*\$?d$|^#$/i;

function count<T>(items: T[]): Map<T, number> {
  const m = new Map<T, number>();
  for (const i of items) m.set(i, (m.get(i) ?? 0) + 1);
  return m;
}

/** Items of `a` not matched in `b`, respecting multiplicity. */
function minus(a: Map<string, number>, b: Map<string, number>): string[] {
  const out: string[] = [];
  for (const [k, n] of a) for (let i = (b.get(k) ?? 0); i < n; i++) out.push(k);
  return out;
}

export function placeholders(text: string, icuPlural = false): string[] {
  const out: string[] = [];
  for (const m of text.matchAll(PLACEHOLDER)) {
    let t = m[0];
    if (t === "%%") continue;
    if (t.startsWith("{{")) t = `{{${t.slice(2, -2).replace(/\s+/g, "")}}}`;
    out.push(t);
  }
  if (icuPlural) for (const _ of text.matchAll(/#/g)) out.push("#");
  return out;
}

interface TagToken {
  kind: "open" | "close" | "self";
  name: string;
}

function tagTokens(text: string): TagToken[] {
  const out: TagToken[] = [];
  for (const m of text.matchAll(TAG)) {
    out.push({ kind: m[1] ? "close" : m[4] ? "self" : "open", name: m[2]! });
  }
  return out;
}

/** A name counts as a tag only if it is closed or self-closing somewhere; a lone `<space>` is text. */
function realTagNames(tokens: TagToken[]): Set<string> {
  return new Set(tokens.filter((t) => t.kind !== "open").map((t) => t.name));
}

function checkPlaceholders(source: string, target: string, ctx: ValidationContext, singular: boolean, part?: string): Finding[] {
  const a = count(placeholders(source, ctx.icuPlurals && part !== undefined));
  const b = count(placeholders(target, ctx.icuPlurals && part !== undefined));
  let missing = minus(a, b);
  let extra = minus(b, a);
  if (singular) {
    // A form for a single number may spell the number out, or use the count where English spells it out.
    missing = missing.filter((t) => !COUNT_TOKEN.test(t));
    extra = extra.filter((t) => !COUNT_TOKEN.test(t));
  }
  const out: Finding[] = [];
  if (missing.length) {
    out.push({ code: "placeholder_missing", message: `Missing from the translation: ${missing.join(" ")}`, part });
  }
  if (extra.length) {
    out.push({ code: "placeholder_unknown", message: `Not in the source: ${extra.join(" ")}`, part });
  }
  return out;
}

function checkTags(source: string, target: string, part?: string): Finding[] {
  const s = tagTokens(source);
  const t = tagTokens(target);
  const names = new Set([...realTagNames(s), ...realTagNames(t)]);
  const sig = (tokens: TagToken[]) => count(tokens.filter((x) => names.has(x.name)).map((x) => `${x.kind}:${x.name}`));
  const a = sig(s);
  const b = sig(t);
  const show = (x: string) => {
    const [kind, name] = x.split(":");
    return kind === "close" ? `</${name}>` : kind === "self" ? `<${name}/>` : `<${name}>`;
  };
  const out: Finding[] = [];
  const missing = minus(a, b);
  const extra = minus(b, a);
  if (missing.length) out.push({ code: "tag_missing", message: `Missing from the translation: ${missing.map(show).join(" ")}`, part });
  if (extra.length) out.push({ code: "tag_unknown", message: `Not in the source: ${extra.map(show).join(" ")}`, part });
  return out;
}

function leadingSpaces(s: string): number {
  return s.length - s.replace(/^ +/, "").length;
}

function trailingSpaces(s: string): number {
  return s.length - s.replace(/ +$/, "").length;
}

function newlineShape(s: string): string {
  const runs = [...s.matchAll(/\n+/g)].map((m) => m[0].length);
  return `${/^\n/.test(s) ? "L" : ""}${runs.join(",")}${/\n$/.test(s) ? "T" : ""}`;
}

const EMAIL = /[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g;
const URL = /https?:\/\/[^\s<>"')]+/g;
const NUMBER = /(?<![\w.,])\d+(?:[ ,]\d{3})*(?:\.\d+)?(?![\w])/g;

function setOf(text: string, re: RegExp): Set<string> {
  return new Set([...text.matchAll(re)].map((m) => m[0]));
}

function sameSet(a: Set<string>, b: Set<string>): boolean {
  return a.size === b.size && [...a].every((x) => b.has(x));
}

/** Trailing punctuation class. `...` and `…` are one class: the editor does not warn on that pair. */
function trailingPunctuation(s: string): string {
  const t = s.trimEnd();
  if (/(\.\.\.|…)$/.test(t)) return "…";
  const last = t.slice(-1);
  return ".,!?:;".includes(last) && last !== "" ? last : "";
}

/** First visible letter, or null when the text starts with a placeholder or tag or has no cased letter first. */
function firstLetter(s: string): string | null {
  const t = s.replace(/^[\s"'„“”«»‚‘’(\[]+/, "");
  if (t === "") return null;
  PLACEHOLDER.lastIndex = 0;
  const ph = t.match(/^(%%|%\(\w+\)[a-zA-Z]|%\d+\$[a-zA-Z@]|%[sd@]|\{\{[^{}]*\}\}|\{\w+\}|<\/?[A-Za-z0-9][^<>]*>)/);
  if (ph) return null;
  const ch = [...t][0]!;
  return ch.toLowerCase() !== ch.toUpperCase() ? ch : null;
}

function qaWarnings(source: string, target: string, part?: string): Finding[] {
  const out: Finding[] = [];
  const add = (code: (typeof WARNING_CODES)[number], message: string) => out.push({ code, message, part });

  if (leadingSpaces(source) !== leadingSpaces(target)) {
    add("leading_spaces", `Source starts with ${leadingSpaces(source)} space(s), translation with ${leadingSpaces(target)}`);
  }
  if (trailingSpaces(source) !== trailingSpaces(target)) {
    add("trailing_spaces", `Source ends with ${trailingSpaces(source)} space(s), translation with ${trailingSpaces(target)}`);
  }
  const doubles = (s: string) => (s.match(/ {2}/g) ?? []).length;
  if (doubles(source) !== doubles(target)) {
    add("double_spaces", `Source has ${doubles(source)} doubled space(s), translation has ${doubles(target)}`);
  }
  if (newlineShape(source) !== newlineShape(target)) {
    add("newlines", "Line breaks are not placed as in the source");
  }
  if (!sameSet(setOf(source, EMAIL), setOf(target, EMAIL))) {
    add("emails", "Email addresses differ from the source");
  }
  if (!sameSet(setOf(source, URL), setOf(target, URL))) {
    add("urls", "URLs differ from the source");
  }
  const strip = (s: string) => s.replace(PLACEHOLDER, " ").replace(TAG, " ");
  const numsA = count([...strip(source).matchAll(NUMBER)].map((m) => m[0]));
  const numsB = count([...strip(target).matchAll(NUMBER)].map((m) => m[0]));
  const nMissing = minus(numsA, numsB);
  const nExtra = minus(numsB, numsA);
  if (nMissing.length || nExtra.length) {
    const bits = [];
    if (nMissing.length) bits.push(`only in the source: ${nMissing.join(", ")}`);
    if (nExtra.length) bits.push(`only in the translation: ${nExtra.join(", ")}`);
    add("numbers", `Numbers differ (${bits.join("; ")})`);
  }
  const pa = trailingPunctuation(source);
  const pb = trailingPunctuation(target);
  if (pa !== pb) {
    add("trailing_punctuation", `Source ends with ${pa ? `"${pa}"` : "no punctuation"}, translation with ${pb ? `"${pb}"` : "no punctuation"}`);
  }
  const fa = firstLetter(source);
  const fb = firstLetter(target);
  if (fa !== null && fb !== null && (fa === fa.toUpperCase()) !== (fb === fb.toUpperCase())) {
    add("first_letter_case", `Source starts with "${fa}", translation with "${fb}"`);
  }
  return out;
}

/** Does the English text use the glossary term? Placeholders and tags are not text. */
export function termInSource(source: string, rule: Pick<GlossaryRule, "english" | "caseSensitive" | "wholeWord" | "translate">): boolean {
  const text = source.replace(PLACEHOLDER, " ").replace(TAG, " ");
  const escaped = rule.english.trim().replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  if (escaped === "") return false;
  // A term that must be kept is only matched as the exact word: "call" must not fire on "calls".
  const ending = rule.wholeWord || !rule.translate ? "" : "\\p{L}*";
  return new RegExp(`(?<![\\p{L}\\p{N}])${escaped}${ending}(?![\\p{L}\\p{N}])`, rule.caseSensitive ? "u" : "iu").test(text);
}

/** Does the translation contain the glossary's text? Loose: endings may differ (Nachricht / Nachrichten, verschlüsseln / verschlüsselt). */
export function renderingInTarget(target: string, rendering: string, loose: boolean): boolean {
  const t = target.toLowerCase();
  const r = rendering.trim().toLowerCase();
  if (r === "" || t.includes(r)) return true;
  return loose && r.length > 5 && t.includes(r.slice(0, -2));
}

function glossaryFindings(source: string, target: string, rules: GlossaryRule[], r: ValidationResult, part?: string): void {
  for (const rule of rules) {
    if (rule.renderings.length === 0 || !termInSource(source, rule)) continue;
    if (rule.renderings.some((x) => renderingInTarget(target, x, rule.translate))) continue;
    const wanted = rule.renderings.map((x) => `"${x}"`).join(" or ");
    if (rule.translate) {
      r.notes.push({ code: "glossary_term", message: `Glossary (${rule.from}): "${rule.english}" is ${wanted}. Not found in the translation in this form; check whether the term is meant and followed`, part });
    } else {
      r.warnings.push({ code: "glossary_keep_term", message: `Glossary (${rule.from}): "${rule.english}" is not translated; the translation does not contain ${wanted}`, part });
    }
  }
}

const QUOTE_PAIRS: [string, string][] = [
  ['"', '"'],
  ["„", "“"],
  ["“", "”"],
  ["«", "»"],
  ["»", "«"],
  ["'", "'"],
  ["‚", "‘"],
];

function wrappedInQuotes(s: string): boolean {
  const t = s.trim();
  return t.length >= 2 && QUOTE_PAIRS.some(([a, b]) => t.startsWith(a) && t.endsWith(b));
}

/** Plural classes the language has, from the CLDR data built into the runtime. */
export function pluralCategories(lang: string): string[] {
  try {
    return new Intl.PluralRules(lang.replace(/_/g, "-").replace(/#.*/, "")).resolvedOptions().pluralCategories;
  } catch {
    return ["other"];
  }
}

function checkText(source: string, target: string, ctx: ValidationContext, r: ValidationResult, opts: { part?: string; singular?: boolean }): void {
  if (target === "") {
    r.errors.push({ code: "empty", message: "The translation is empty", part: opts.part });
    return;
  }
  r.errors.push(...checkPlaceholders(source, target, ctx, opts.singular === true, opts.part));
  r.errors.push(...checkTags(source, target, opts.part));
  if (/\\'|\\n/.test(target) && !/\\'|\\n/.test(source)) {
    r.errors.push({ code: "literal_escape", message: "Contains a typed \\' or \\n; the source has none", part: opts.part });
  }
  if (ctx.limit !== null && [...target].length > ctx.limit) {
    r.errors.push({ code: "over_limit", message: `${[...target].length} characters; the limit is ${ctx.limit}`, part: opts.part });
  }
  r.warnings.push(...qaWarnings(source, target, opts.part));
  if (ctx.glossary?.length) glossaryFindings(source, target, ctx.glossary, r, opts.part);
  if (wrappedInQuotes(target) && !wrappedInQuotes(source)) {
    r.notes.push({ code: "quoted", message: "The translation is wrapped in quotation marks, the source is not", part: opts.part });
  }
}

/** Check one translation against its own source string. Used for writes and for auditing what exists. */
export function validate(source: Value, target: Value, ctx: ValidationContext): ValidationResult {
  const r: ValidationResult = { errors: [], warnings: [], notes: [] };
  const sf = formOf(source);
  const tf = formOf(target);
  if (sf !== tf) {
    r.errors.push({ code: "form_mismatch", message: `The source is a ${sf}, the translation is a ${tf}` });
    return r;
  }
  if (typeof source === "string" && typeof target === "string") {
    checkText(source, target, ctx, r, {});
    return r;
  }
  if (Array.isArray(source) && Array.isArray(target)) {
    if (source.length !== target.length) {
      r.errors.push({ code: "array_length", message: `The source has ${source.length} items, the translation has ${target.length}` });
      return r;
    }
    source.forEach((s, i) => checkText(s, target[i]!, ctx, r, { part: String(i) }));
    return r;
  }
  const src = source as Record<string, string>;
  const tgt = target as Record<string, string>;
  const wanted = pluralCategories(ctx.lang);
  const classes = Object.keys(tgt);
  for (const c of classes) {
    if (c.startsWith("@")) {
      r.errors.push({ code: "plural_class", message: `Plural class "${c}" must be written without @`, part: c });
    }
  }
  if (!classes.includes("other")) {
    r.errors.push({ code: "plural_other_missing", message: 'The plural form "other" is missing' });
  }
  const sourceOnlyOther = Object.keys(src).length === 1 && src.other !== undefined;
  const missing = wanted.filter((c) => !classes.includes(c));
  if (missing.length) {
    if (sourceOnlyOther && classes.length === 1 && classes[0] === "other") {
      r.notes.push({ code: "plural_other_only", message: 'Only "other" is given, as in the source' });
    } else {
      r.errors.push({ code: "plural_forms_missing", message: `Missing plural forms for this language: ${missing.join(", ")}` });
    }
  }
  const unexpected = classes.filter((c) => !c.startsWith("@") && !wanted.includes(c) && src[c] === undefined);
  if (unexpected.length) {
    r.errors.push({ code: "plural_forms_unknown", message: `Plural forms this language does not use and the source does not have: ${unexpected.join(", ")}` });
  }
  for (const c of classes) {
    if (c.startsWith("@")) continue;
    const s = src[c] ?? src.other ?? Object.values(src)[0] ?? "";
    checkText(s, tgt[c]!, ctx, r, { part: c, singular: c === "one" || c === "zero" });
  }
  return r;
}

export function hasFindings(r: ValidationResult): boolean {
  return r.errors.length + r.warnings.length > 0;
}
