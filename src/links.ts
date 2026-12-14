/**
 * A link into Localazy's web app, as the editor, a notification or the comment_added webhook
 * gives it: `https://localazy.com/p/<project slug>/phrases/<language id>/edit/<key id>`, with
 * `#comments` when it opens the key's Comments tab. Shorter forms name a language or a project.
 */
export interface LocalazyLink {
  projectSlug: string;
  /** Localazy's numeric language id, when the link names a language. */
  langId?: number;
  keyId?: string;
  /** The tab the link opens, from the fragment, for example "comments". */
  tab?: string;
}

/** Parses a Localazy link; undefined for anything else, including other Localazy pages. */
export function parseLocalazyLink(text: string): LocalazyLink | undefined {
  let url: URL;
  try {
    url = new URL(text.trim());
  } catch {
    return undefined;
  }
  if (!/^(www\.)?localazy\.com$/i.test(url.hostname) || (url.protocol !== "https:" && url.protocol !== "http:")) return undefined;
  const m = url.pathname.match(/^\/p\/([^/]+)(?:\/phrases\/(\d+)(?:\/edit\/([^/]+))?)?\/?$/);
  if (!m) return undefined;
  const link: LocalazyLink = { projectSlug: decodeURIComponent(m[1]!) };
  if (m[2] !== undefined) link.langId = Number(m[2]);
  if (m[3] !== undefined) link.keyId = decodeURIComponent(m[3]);
  const tab = url.hash.replace(/^#/, "");
  if (tab) link.tab = tab;
  return link;
}

/** The key id a link points to, or the text itself when it is not a link: what a key argument means. */
export function keyOrLink(text: string): string {
  return parseLocalazyLink(text)?.keyId ?? text;
}
