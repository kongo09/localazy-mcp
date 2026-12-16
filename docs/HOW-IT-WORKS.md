# How it works

The mechanisms behind what the tools report: where the data comes from, what the server works out itself because Localazy's API does not say it, and what it keeps on the machine. The paths are written the Windows way; on macOS and Linux read `%LOCALAPPDATA%\localazy-mcp\` as `~/.local/share/localazy-mcp/`.

## Cache

Reads are answered from a local cache in `%LOCALAPPDATA%\localazy-mcp\cache`, refreshed after 24 hours (`cacheMaxAgeHours`), on `refresh_cache`, and before `get_status` and `list_outstanding` if older than 15 minutes. A write re-reads the language first unless that happened in the last two minutes. A first load of five projects takes about 70 requests and 15 to 20 seconds. Languages are taken from Localazy, not from the config, so a language added there is found without a restart.

## Working language

One per server process, no default, not kept across restarts. The first call sets it freely. A later change is confirmed by you: through the client's own question where the client can show one (MCP elicitation), otherwise through Claude Desktop's approval prompt for the `set_working_language` call. If the client can ask but the question fails, the change is refused. Desktop asks before every such call and offers no "always allow" for it, but only while its permission mode is Manual; in Auto it asks for nothing, and the change is then only recorded in the activity log. Claude Desktop starts two server processes, one for ordinary chats and one for agent mode, and each holds its own working language.

A working language matches a project's identical code, or its only regional variant (`de` finds `de_DE` in a project whose only German is `de_DE`). Where a project has several variants and none matches exactly, the config pins one.

## Activity log

`%LOCALAPPDATA%\localazy-mcp\server.log` records the connecting client, each tool call by name with project and language, and every language switch. No string content, no search text, no comment text, no tokens.

## Waiting for approval

Localazy does not mark such translations. The server fetches each language with and without unapproved translations and compares: a string whose value differs between the two fetches has a translation waiting for approval.

## Source changed

Localazy's API gives only a count per language, not which strings. The server finds them itself: every key carries the id of its current version, ids grow with time, and an English version newer than the approved translation's means the English changed after the translation was written. This needs no history, so it works from the first fetch. It finds more than Localazy's count, because Localazy's flag can be suppressed on import (`noSourceChanged`) or cleared by a reviewer, and such strings are then invisible in Localazy's interface.

Each string also says whether it was `handled_in_localazy`: Localazy's per-key modification event (requested with `event=true`, documented only in Localazy's own client library) moves when the flag is set or cleared, so a translation whose event is older than its English's has not been looked at by anyone since the change. `list_outstanding` lists those first. The English before the change is only known when the server saw the change between two refreshes.

### Confirming a translation after its English changed

An item whose `new` equals the approved translation is reported as unchanged and not written. The exception is a string in the `source_changed` state: with `confirm_unchanged: true` the translation is written again, checked against the new English like any write. What Localazy does with it depends on whether it had flagged the string itself. For a flagged string it stores a new version, which clears its "source changed" state and makes the translation newer than its English, so the string leaves the queue (seen in the sandbox and on three live strings). For a string it never flagged it keeps the old version and nothing changes on its side (seen on eight live strings); the result then says `confirmed_locally`, and the server records the confirmation itself in `%LOCALAPPDATA%\localazy-mcp\confirmed\<project>\<language>.json`, bound to the English version it was made against. Such a string is left out of the `source_changed` queue, counted as `confirmed_here` in `get_status`, and listed again when its English changes once more. Localazy's API has no call to mark a translation as reviewed, so this record is the only trace of the confirmation; it is not copied to `backupDir`.

## Notes for translators

The note developers attach to a source string is returned with every string as `note_for_translators` and shown in the preview of a write. The server's instructions tell Claude to read and follow it.

## Comments

The discussion under a string's Comments tab in Localazy's editor is one thread per language. Localazy's API reference has no call for it; the server uses `GET /projects/{id}/keys/{keyId}/comments/{lang}`, found by trying, which returns each comment's id, text, author id, edit mark and time, newest first (the server turns the list round). It is not in Localazy's Postman collection or client library, so it may change or go away without notice; the server then reports comments as not available and everything else keeps working. `get_comments` reads a string's thread in the project's source language and in the working language, two requests per string, at most 10 strings per call; it is not part of the cache. Localazy gives only the author's user id, not the name. Adding, editing and deleting go through the `POST`, `PUT` and `DELETE` of the same endpoint, under the rules in [SAFEGUARDS.md](SAFEGUARDS.md).

### New comments

Localazy gives no signal that a string received a comment: a comment moves neither the key's version nor its modification event, the key object carries no count, there is no listing per project, file or language, and the notification center of the web app is not reachable through the API (all tried in the sandbox). The only push is the `comment_added` webhook of the Autopilot tier, which needs a public URL.

So the server keeps its own record of the comments it has shown, per project, key and language thread, in `%LOCALAPPDATA%\localazy-mcp\comments\<project>.json`. `get_comments` and `resolve_link` mark comments they have not shown before as `new_since_last_look` (and edited ones as `edited_since_last_look`) and record them as shown; `preview_translations` does the same for the strings of a write, because a new comment at that moment may change the wording; `check_comments` sweeps a work queue, a file or named strings, 40 at most per call, and lists the strings with comments not shown before, which stay listed until they are looked at with `get_comments` or the sweep is run with `mark_seen`. The first look at a string lists every comment it has as new. A full sweep of a large project is not practical, two requests per string under the rate limit; sweep the queues you work on.

### Links

A link into Localazy's web app, as the editor, a notification or the webhook gives it (`https://localazy.com/p/<project slug>/phrases/<language id>/edit/<key id>`, with `#comments` for the Comments tab), carries the project, the language and the key. `resolve_link` finds the configured project by the slug or id, maps the language id to its code from the project's language list, and reads the string in the link's language when that is a target language of the project, otherwise in the working language; the working language itself never changes. Every tool that takes a key accepts such a link in its place.

## Glossary

Localazy's API returns each project's own glossary terms and nothing about connected projects. The server reads the glossary of every configured project and applies them as one. Where projects define a term differently, the entry of the project being worked on wins; where only other projects define it and they differ, each of their translations is accepted. Terms of connected projects that are not configured here are not seen, so Localazy's interface can show more terms. A term marked "do not translate" that is missing from a translation is a warning that has to be accepted (`glossary_keep_term`). A translated term whose translation is not found is only a note, because inflected forms and other meanings of the word cannot be told apart reliably; `check_translations` lists those only with `glossary: true`. The glossary is cached for 24 hours and re-read by `refresh_cache` with scope `all`. The server never writes to a glossary.

## Translation memory

`get_tm_suggestions` uses Localazy's translation-memory endpoint, which is free and read-only, and returns how the same or similar English was translated in the organisation's projects, including ones not configured here. The machine and AI translation endpoints are never used; they spend credits.

## Validation

Each translation is compared with its own source string, so no placeholder syntax is configured and a project can mix `%(name)s`, `%1$s`, `{{name}}` and `{name}`. Every check, with its code and level, is in [VALIDATION.md](VALIDATION.md).
