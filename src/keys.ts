import type { FileInfo, Value } from "./types.js";

/**
 * Localazy returns plural classes with an `@` prefix on read and expects them without on write.
 * The server works without the prefix everywhere; this is the only place that converts.
 */
export function fromLocalazy(value: unknown): Value {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) return value.map((v) => String(v));
  if (value && typeof value === "object") {
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k.startsWith("@") ? k.slice(1) : k] = String(v);
    }
    return out;
  }
  return value === null || value === undefined ? "" : String(value);
}

/** The shape the write endpoint expects. Plural classes carry no `@`. */
export function toLocalazyWrite(value: Value): unknown {
  if (typeof value === "string" || Array.isArray(value)) return value;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(value)) {
    if (k.startsWith("@")) throw new Error(`Plural class "${k}" must not carry an @ prefix`);
    out[k] = v;
  }
  return out;
}

/**
 * The key as the project's code writes it. Lookup goes from the path to this string and never
 * splits a code key, because path parts can contain the joiner themselves (`start_chat` joined with `_`).
 */
export function joinKey(path: string[], joiner: string | null): string {
  return path.join(joiner ?? ".");
}

export function fileLabel(file: FileInfo): string {
  return file.path ? `${file.path}/${file.name}` : file.name;
}

export function isEmptyValue(value: Value): boolean {
  if (typeof value === "string") return value === "";
  if (Array.isArray(value)) return value.length === 0 || value.every((v) => v === "");
  const forms = Object.values(value);
  return forms.length === 0 || forms.every((v) => v === "");
}

export function valuesEqual(a: Value, b: Value): boolean {
  if (typeof a === "string" || typeof b === "string") return a === b;
  if (Array.isArray(a) || Array.isArray(b)) {
    return Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((v, i) => v === b[i]);
  }
  const ka = Object.keys(a).sort();
  const kb = Object.keys(b).sort();
  return ka.length === kb.length && ka.every((k, i) => k === kb[i] && a[k] === b[k]);
}

/** All text pieces of a value, for searching. */
export function textsOf(value: Value): string[] {
  if (typeof value === "string") return [value];
  if (Array.isArray(value)) return value;
  return Object.values(value);
}
