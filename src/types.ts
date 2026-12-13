/** A translation value in the server's own shape: plural classes without the `@` prefix. */
export type Value = string | string[] | { [pluralClass: string]: string };

export type ValueForm = "string" | "array" | "plural";

export function formOf(v: Value): ValueForm {
  if (typeof v === "string") return "string";
  if (Array.isArray(v)) return "array";
  return "plural";
}

/** A key as returned by Localazy's file content endpoint, after lossless parsing. */
export interface RawKey {
  id: string;
  key: string[];
  value: unknown;
  /** 64-bit integer, kept as a string. */
  vid: string;
  hidden?: boolean;
  /** -1 = not deprecated. */
  deprecated?: number;
  /** -1 = no limit. */
  limit?: number;
  comment?: string;
}

export interface FileInfo {
  id: string;
  name: string;
  type: string;
  path?: string;
}

export interface LanguageInfo {
  id: number;
  code: string;
  name: string;
  active: number;
  review: number;
  current: number;
  translated: number;
  sourceChanged: number;
  needImprovement: number;
}

export interface ProjectInfo {
  id: string;
  slug: string;
  name: string;
  role: string;
  type: string;
  sourceLanguage: number;
  languages: LanguageInfo[];
}

export type KeyState = "translated" | "untranslated" | "pending_review";

export interface TargetVersion {
  value: Value;
  vid: string;
}

/** One source key joined with its translation in the working language. */
export interface Entry {
  project: string;
  fileId: string;
  /** Path plus name, for display. */
  file: string;
  keyId: string;
  path: string[];
  /** Path joined the way the project's code writes it. */
  key: string;
  source: Value;
  hidden: boolean;
  deprecated: boolean;
  limit: number | null;
  comment: string;
  /** Approved translation, if any. */
  current: TargetVersion | null;
  /** Translation waiting for approval, if any. */
  candidate: TargetVersion | null;
  state: KeyState;
  /** True when the English changed after the translation was made (derived locally, best effort). */
  sourceChanged: boolean;
  previousSource?: Value;
}
