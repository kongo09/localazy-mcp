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
  /** Number of the key's last modification event, a 64-bit integer kept as a string; absent when Localazy does not send it. */
  event?: string;
  hidden?: boolean;
  /** -1 = not deprecated. */
  deprecated?: number;
  /** -1 = no limit. */
  limit?: number;
  comment?: string;
}

/** One discussion comment of a key in one language, from Localazy's editor (undocumented endpoint). */
export interface Comment {
  id: string;
  userId: string;
  text: string;
  edited: boolean;
  updatedAt: string;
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
  /** Last modification event of the translation, when Localazy sent it. */
  event?: string;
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
  /** Version id of the English. */
  sourceVid: string;
  hidden: boolean;
  deprecated: boolean;
  limit: number | null;
  comment: string;
  /** Approved translation, if any. */
  current: TargetVersion | null;
  /** Translation waiting for approval, if any. */
  candidate: TargetVersion | null;
  state: KeyState;
  /**
   * True when the English has a newer version than the approved translation: the source changed
   * after the translation was written. Version ids grow with time, so this needs no history.
   */
  sourceChanged: boolean;
  /**
   * For a changed source: true when the translation was touched after the English changed without
   * getting a new version, which is what Localazy's "source changed" flag or a reviewer's clearing
   * of it does; false when nobody has touched it since; undefined when Localazy sent no event numbers.
   */
  handledSinceChange?: boolean;
  /** The English before the change, when this server saw the change happen. */
  previousSource?: Value;
  /**
   * For a changed source: true when the user confirmed the translation against this very English
   * through this server and Localazy kept the old version (see Confirmations). Set by the service.
   */
  confirmedLocally?: boolean;
}
