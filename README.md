# localazy-mcp

A local MCP server that lets Claude work on translation projects in Localazy: read source strings and translations, see what is untranslated and what waits for approval, find where translations differ between projects, and write translations.

Out of the box the server is **read-only**: it sends only GET requests and registers no tool that changes anything. Writing is switched on per project (see Writing below).

## What it offers

| Tool | Purpose |
|---|---|
| `set_working_language` | Choose the language for the session. Required first; a later change needs your approval of the call in Claude Desktop |
| `list_projects` | Configured projects, connection state, languages, files |
| `get_status` | Translated / untranslated / waiting for approval per project, next to Localazy's own counts, and a summary of the glossary |
| `get_strings` | Look up strings by the key used in code, by Localazy key id, or by a link into Localazy's editor |
| `resolve_link` | What a link into Localazy's web app points to: project, language, string and its comments, new ones flagged |
| `get_tm_suggestions` | How the same or similar English was translated before, from Localazy's translation memory (up to 10 strings, one request each) |
| `get_comments` | The discussion comments of up to 10 strings from the Comments tab of Localazy's editor, in the source language and the working language (two requests per string); comments not shown before are flagged |
| `check_comments` | Sweep a work queue, a file or named strings (at most 40 per call) for comments the server has not shown before |
| `search_strings` | Search keys, source text or translations, in one project or all |
| `list_outstanding` | Work queues: untranslated, waiting for approval, source probably changed |
| `check_consistency` | Same source text with different translations across projects; how a term is translated |
| `check_translations` | Validate what is already in Localazy: placeholders, tags, plurals, Localazy's editor checks |
| `refresh_cache` | Fetch the current state from Localazy |
| `get_glossary` | The glossary for the working language, merged across projects; `view: "conflicts"` lists terms that projects define differently |
| `preview_translations` | Check a batch and list what a write would change; writes nothing. Only present when a project is writable |
| `submit_translations` | Write a small batch of translations (5 by default) to one project; also approves a waiting translation. Only present when a project is writable |
| `add_comment` | Post one comment on one string in the working language, after its comments were read and you approved it. Only present when a project is writable |
| `edit_comment`, `delete_comment` | Change or remove a comment, but only one posted through this server and only while it is still the last of its thread. Only present when a project is writable |
| `restore_translations` | Undo the server's writes from its audit log, or set strings back to a snapshot. Only present when a project is writable |
| `list_backups` | Snapshots and write sessions available for a restore, and the folders with restore files for a manual upload. Only present when a project is writable |
| `check_restore` | Compare what Localazy holds now with a set of restore files or a snapshot, key by key, and list every string that differs. For use after a restore, in particular a manual upload. Read-only. Only present when a project is writable |

Every tool that takes `project` accepts a name or `"all"`. Every tool that takes a key also accepts a link into Localazy's editor (`https://localazy.com/p/<project>/phrases/<language id>/edit/<key id>`, as the editor, a notification or a webhook gives it); `resolve_link` says what such a link points to, finds the configured project by its Localazy slug or id, maps the language id to its code, and shows the string in the link's language when that is a target language, without changing the working language.

## Setup

Requires Node.js 20 or later. Runs on Windows, macOS and Linux.

```
npm install
npm run build
npm test
```

`npm link` then installs the built server as the command `localazy-mcp` on your PATH, so clients can be pointed at the command instead of the file `dist/localazy-mcp.js`. Both forms are shown below.

### Where files live

| | Windows | macOS and Linux |
|---|---|---|
| Config and tokens | `%APPDATA%\localazy-mcp\` | `~/.config/localazy-mcp/` (or `$XDG_CONFIG_HOME/localazy-mcp/`) |
| Cache, snapshots, restore files, audit log, server log | `%LOCALAPPDATA%\localazy-mcp\` | `~/.local/share/localazy-mcp/` (or `$XDG_DATA_HOME/localazy-mcp/`) |

`LOCALAZY_MCP_HOME` puts everything into one folder instead. The paths below are written the Windows way; read `%APPDATA%\localazy-mcp\` as `~/.config/localazy-mcp/` and `%LOCALAPPDATA%\localazy-mcp\` as `~/.local/share/localazy-mcp/` on macOS and Linux.

### Configuration

`%APPDATA%\localazy-mcp\config.json`:

```json
{
  "projects": {
    "web-app":    { "projectId": "my-web-app" },
    "mobile-app": { "projectId": "my-mobile-app" }
  }
}
```

One entry per project, under a name of your choice. `projectId` is the Localazy project slug, the part of the project's URL after `/p/`, or its id. That is all a project needs.

Optional per project, to be added when a developer knows the answer; everything works without them:

- `keyJoiner`: how the project's code writes a key path (`"|"` for `action|cancel`, `"_"` for `action_cancel`, `"."` for `action.cancel`; `null` for flat keys). It only changes how keys are shown; without it they are shown as `action.cancel`, and keys are found whichever way they are spelled.
- `icuPlurals`: `true` where `#` stands for the count inside plural forms.
- `languages`: languages are read from Localazy, so any language a project has can be worked on. A working language matches a project's identical code, or its only regional variant (`de` finds `de_DE` in a project whose only German is `de_DE`). Only where a project has several variants and none matches exactly does it need pinning here, for example `{ "de": "de_CH" }`.
- `excludeFromAll`: `true` to keep a test project out of `"all"`.
- `writable`: `true` to allow writes to this project. Also needs `"readOnly": false` at the top level and a write token.

Optional top-level settings: `cacheMaxAgeHours` (24), `rateLimit` (`{ "perSecond": 4, "perMinute": 80 }`; Localazy allows 10 and 100), `readOnly` (`true`), `batchSize` (5, at most 25 strings per write call), `maxWritesPerDay` (200), `snapshotDays` (7), `backupDir` (none).

A complete example, with the per-project settings filled in by a developer and writes allowed for one test project:

```json
{
  "projects": {
    "web-app":    { "projectId": "my-web-app", "keyJoiner": "|", "languages": { "de": "de_DE" } },
    "mobile-app": { "projectId": "my-mobile-app", "keyJoiner": "_" },
    "website":    { "projectId": "my-website", "keyJoiner": "." },
    "admin":      { "projectId": "my-admin-console", "keyJoiner": null, "icuPlurals": true },
    "sandbox":    { "projectId": "my-test-project", "excludeFromAll": true, "writable": true }
  },
  "readOnly": false,
  "batchSize": 5,
  "snapshotDays": 14,
  "backupDir": "D:\\Backups\\localazy-mcp"
}
```

### Tokens

Create project tokens at `localazy.com/developer/tokens`. A token with **read** scope is enough for everything except writing. For a writable project add a second token with read/write scope as `"write"`; the server uses it for the write request only.

`%APPDATA%\localazy-mcp\tokens.json`:

```json
{
  "web-app":    { "read": "<token>", "write": "<token>" },
  "mobile-app": { "read": "<token>" }
}
```

Environment variables take precedence: `LOCALAZY_TOKEN_<PROJECT>_READ` and `LOCALAZY_TOKEN_<PROJECT>_WRITE`, with the project name in upper case and `-` replaced by `_`.

Tokens are never written to logs, error messages, the cache, snapshots or the audit log. Keep `tokens.json` out of any repository and out of synced folders. On macOS and Linux make it readable by you alone (`chmod 600 ~/.config/localazy-mcp/tokens.json`); the server writes a warning to its log when other users could read it. A project without a token is listed as not connected; the others keep working.

### Claude Desktop

Add the server to Claude Desktop's config file: `%APPDATA%\Claude\claude_desktop_config.json` on Windows, `~/Library/Application Support/Claude/claude_desktop_config.json` on macOS. Desktop does not start the server from a shell and does not know your PATH, so every path has to be absolute.

macOS, with the command installed by `npm link` (`which localazy-mcp` shows where it went):

```json
{
  "mcpServers": {
    "localazy": {
      "command": "/opt/homebrew/bin/localazy-mcp"
    }
  }
}
```

Windows, where `npm link` installs a `.cmd` wrapper that Desktop cannot start directly, so give `node.exe` (`where node`) and the built file:

```json
{
  "mcpServers": {
    "localazy": {
      "command": "C:\\Program Files\\nodejs\\node.exe",
      "args": ["C:\\dev\\localazy-mcp\\dist\\localazy-mcp.js"]
    }
  }
}
```

The same form works on macOS without `npm link`: `"command": "/opt/homebrew/bin/node"` (`which node`) and `"args": ["/Users/<you>/dev/localazy-mcp/dist/localazy-mcp.js"]`.

Quit Claude Desktop completely (Windows: tray icon → Quit; macOS: ⌘Q) and start it again. The server is then available in every chat on this machine, including chats inside a project. It is not available on claude.ai in the browser or on mobile.

Claude Desktop cannot show questions from the server, and it asks before a tool call only when its permission mode is **Manual**; in Auto it asks for nothing. Keep the mode on Manual when a project is writable: Desktop's approval prompt for `submit_translations` is the review step for a write, and the server cannot see which mode is set.

### Claude Code

Claude Code can ask you questions from the server (MCP elicitation), so a language change is confirmed by a question in the terminal. On Linux, where there is no Claude Desktop, this is the client.

```
claude mcp add localazy -s user -- localazy-mcp                                       # macOS, Linux, after npm link
claude mcp add localazy -s user -- node ~/dev/localazy-mcp/dist/localazy-mcp.js       # macOS, Linux, by path
claude mcp add localazy -s user -- node C:\dev\localazy-mcp\dist\localazy-mcp.js      # Windows
```

## How it behaves

- **Cache.** Reads are answered from a local cache in `%LOCALAPPDATA%\localazy-mcp\cache`, refreshed after 24 hours, on `refresh_cache`, and before `get_status` and `list_outstanding` if older than 15 minutes. A first load of five projects takes about 70 requests and 15–20 seconds.
- **Working language.** One per server process, no default, not kept across restarts. The first call sets it freely. A later change is confirmed by you: through the client's own question where the client can show one (MCP elicitation), otherwise through Claude Desktop's approval prompt for the `set_working_language` call. Desktop asks before every such call and offers no "always allow" for it, but only while its permission mode is Manual; in Auto it asks for nothing, and the change is then only recorded in the activity log. Claude Desktop starts two server processes, one for ordinary chats and one for agent mode, and each holds its own working language.
- **Activity log.** `%LOCALAPPDATA%\localazy-mcp\server.log` records the connecting client, each tool call by name with project and language, and every language switch. No string content, no search text, no tokens.
- **Waiting for approval.** Localazy does not mark such translations. The server fetches each language with and without unapproved translations and compares.
- **Source changed.** Localazy's API gives only a count per language, not which strings. The server finds them itself: every key carries the id of its current version, ids grow with time, and an English version newer than the approved translation's means the English changed after the translation was written. This needs no history, so it works from the first fetch. It finds more than Localazy's count, because Localazy's flag can be suppressed on import (`noSourceChanged`) or cleared by a reviewer, and such strings are then invisible in Localazy's interface. Each string also says whether it was `handled_in_localazy`: Localazy's per-key modification event (requested with `event=true`, documented only in Localazy's own client library) moves when the flag is set or cleared, so a translation whose event is older than its English's has not been looked at by anyone since the change. `list_outstanding` lists those first. The English before the change is only known when the server saw the change between two refreshes.
- **Notes for translators.** The note developers attach to a source string is returned with every string as `note_for_translators` and shown in the preview of a write. The server's instructions tell Claude to read and follow it.
- **Comments.** The discussion under a string's Comments tab in Localazy's editor is one thread per language. Localazy's API reference has no call for it; the server uses `GET /projects/{id}/keys/{keyId}/comments/{lang}`, found by trying, which returns each comment's id, text, author id, edit mark and time, and is not in Localazy's Postman collection or client library, so it may change or go away without notice. `get_comments` reads a string's thread in the project's source language and in the working language, two requests per string, at most 10 strings per call; it is not part of the cache. Localazy gives only the author's user id, not the name.
- **New comments.** Localazy gives no signal that a string received a comment: a comment moves neither the key's version nor its modification event, the key object carries no count, there is no listing per project, file or language, and the notification center of the web app is not reachable through the API (all tried in the sandbox). The only push is the `comment_added` webhook of the Autopilot tier, which needs a public URL. So the server keeps its own record of the comments it has shown, per project, key and language thread, in `%LOCALAPPDATA%\localazy-mcp\comments\<project>.json`. `get_comments` marks comments it has not shown before as `new_since_last_look` (and edited ones as `edited_since_last_look`) and records them as shown; `preview_translations` does the same for the strings of a write, because a new comment at that moment may change the wording; `check_comments` sweeps a work queue, a file or named strings, 40 at most per call, and lists the strings with comments not shown before, which stay listed until they are looked at with `get_comments` or the sweep is run with `mark_seen`. The first look at a string lists every comment it has as new. A full sweep of a large project is not practical (two requests per string under the rate limit); sweep the queues you work on.
- **Glossary.** Localazy's API returns each project's own glossary terms and nothing about connected projects. The server reads the glossary of every configured project and applies them as one. Where projects define a term differently, the entry of the project being worked on wins; where only other projects define it and they differ, each of their translations is accepted. Terms of connected projects that are not configured here are not seen, so Localazy's interface can show more terms. A term marked "do not translate" that is missing from a translation is a warning that has to be accepted (`glossary_keep_term`). A translated term whose translation is not found is only a note, because inflected forms and other meanings of the word cannot be told apart reliably; `check_translations` lists those only with `glossary: true`. The glossary is cached for 24 hours and re-read by `refresh_cache` with scope `all`. The server never writes to a glossary.
- **Validation.** Each translation is compared with its own source string, so no placeholder syntax is configured and a project can mix `%(name)s`, `%1$s`, `{{name}}` and `{name}`. Three levels:
  - Errors, never written: empty translation, a placeholder missing or unknown, a tag missing or unknown, a wrong plural class or a missing plural form for the language (CLDR categories), a different array length, a character limit exceeded, a typed `\'` or `\n` the source does not have.
  - Warnings, written only when accepted by code (`warnings_accepted`), the same checks as Localazy's editor: leading, trailing or doubled spaces, line breaks, email addresses or URLs that differ from the source, a plural translation with only `other`, and a glossary term marked "do not translate" that is missing (`glossary_keep_term`).
  - Notes, information only: a glossary term translated differently, a translation wrapped in quotation marks the source does not have.

## Writing

Writes go straight to the live strings; there is no review step in Localazy after them. To switch them on:

```json
{
  "projects": {
    "sandbox": { "projectId": "my-test-project", "writable": true }
  },
  "readOnly": false
}
```

plus a `"write"` token for that project. Start with a test project.

An item whose `new` equals the approved translation is reported as unchanged and not written. The exception is a string whose English changed after the translation was written (`source_changed`): with `confirm_unchanged: true` the translation is written again, checked against the new English like any write. What Localazy does with it depends on whether it had flagged the string itself. For a flagged string it stores a new version, which clears its "source changed" state and makes the translation newer than its English, so the string leaves the queue (seen in the sandbox and on three live strings). For a string it never flagged it keeps the old version and nothing changes on its side (seen on eight live strings); the result then says `confirmed_locally`, and the server records the confirmation itself in `%LOCALAPPDATA%\localazy-mcp\confirmed\<project>\<language>.json`, bound to the English version it was made against. Such a string is left out of the `source_changed` queue, counted as `confirmed_here` in `get_status`, and listed again when its English changes once more. Localazy's API has no call to mark a translation as reviewed, so this record is the only trace of the confirmation; it is not copied to `backupDir`.

What `preview_translations` and `submit_translations` do, in order. If any step fails, the whole call is refused and nothing is written:

1. The call's `lang` must be the working language; the project must be writable.
2. Every key must resolve to exactly one string.
3. The language is read fresh from Localazy (unless that happened in the last two minutes). Each item's `english` and `existing`, the texts Claude read, must equal what Localazy has. This stops a write from replacing a colleague's newer text.
4. Every item is validated. Hard failures (placeholders, tags, plural forms, character limit, hidden or deprecated key) have no override. Localazy's editor checks (spaces, line breaks, numbers, trailing punctuation, first-letter case, emails, URLs) are warnings: they block until the item names them in `warnings_accepted` with a `warnings_reason`.
5. `preview_translations` stops here and lists what would change, with each string's discussion comments and the ones not shown before flagged (two requests per string). It is read-only, so it can be set to "always allow" in Claude Desktop. `submit_translations` is refused unless the identical items were previewed before in the same server session, within 30 minutes.
6. The daily cap (`maxWritesPerDay`, counted from the audit log across restarts) must not be exceeded.
7. Before the first write to a project and language in a server session, and again after a day, the complete language is saved as a snapshot. No snapshot, no write.
8. Each string is written in sequence: a line in the audit log, the request, a second line with the result. The first failure stops the batch.
9. The language is read back, and each string is reported as written, approved, stored only as a suggestion, or not confirmed.

Claude Desktop's approval prompt lists the fields of an item in alphabetical order and shows an empty field as a dash. The field names are therefore chosen to sort into reading order: `code_key`, `english`, `existing`, `new`, `note`, then the rare ones (`warnings_accepted`, `warnings_reason`, `which_file`). Fields without content are left out. The list itself is called `t`, so that `lang` and `project` sort before it and head the prompt, and each line starts with a short "T 1", "T 2". `batchSize` keeps the prompt short.

Submitting the exact text of a translation that waits for approval approves it. The approved version carries the name of the token's owner.

### Comments

`add_comment` posts one comment on one string, in the thread of the working language, through a `POST` to the same undocumented endpoint `get_comments` reads from (tried in the sandbox: adding, editing and deleting all work; the server only adds). It is deliberately narrow: one string and one comment per call, `lang` must be the working language, and the project must be writable. In order:

1. The string's threads in the source language and the working language must have been read with `get_comments` in this server session, within the last 30 minutes. A read for reference in another language does not count.
2. Both threads are read again and must be unchanged since that read; a new or edited comment refuses the call and is returned, so you see it before deciding again.
3. You are asked: through the client's own question where the client can show one (MCP elicitation), otherwise through the client's approval prompt for the `add_comment` call, which shows the project, language, key and text. A decline is recorded in the activity log and the string's comments have to be read again before a new attempt.
4. A line in the audit log, the request, a second line with the result (`kind: "comment"`, the text as `value`, the comment's id). Comments do not count against the daily cap and are not undone by `restore_translations`; `list_backups` counts them separately.
5. The thread is read back and the result says whether the comment is in it.

The comment appears in Localazy under the name of the token's owner.

`edit_comment` and `delete_comment` change or remove a comment through the `PUT` and `DELETE` of the same undocumented endpoint, under two conditions that have no override: the comment must have been posted through this server, which means a successful `add_comment` line with its id in the server's audit log for that project and language, and it must still be the last comment of its thread, so that nobody's reply is left hanging or loses its context. A comment by someone else, one posted in the editor, or one that has been answered is refused and has to be changed in the Localazy editor. Both tools go through the same read and approval gates as `add_comment`, record the old and the new text in the audit log (`comment_edit`, `comment_delete`), and read the thread back. An edited comment shows as edited in Localazy. These are the only `PUT` and `DELETE` requests the server can send.

### Backups and undo

- Snapshots: `%LOCALAPPDATA%\localazy-mcp\snapshots\<project>\<language>\<time>.json`. Every snapshot of the last `snapshotDays` days is kept; older ones are removed when a new one is taken.
- Audit log: `%LOCALAPPDATA%\localazy-mcp\audit\<date>.jsonl`, one file per day, one line before and one after every write, with the previous text and version id. These files are never removed.
- Restore files: `%LOCALAPPDATA%\localazy-mcp\restore-files\<project>\<language>\<time>\`, for uploading by hand in Localazy's file management when the server itself cannot be used. Each folder holds every file of the project as Localazy exports it for the language, and `_READ_ME_FIRST.txt` and `_restore-info.json` with the upload steps and a line per file. A file is named after the language (`for_<source file>\de.json`), never after the source file: uploaded with the **New file** button or under the source file's name, a translation file replaces the English source. The upload button in the file's row opens **Upload translations to file** and detects the language. Tick **Override existing translations** and nothing else; untick **Skip translations that copy source language**, which is ticked by default and is not needed, because the files hold no English for untranslated strings. Tried in the sandbox: changed strings were set back within about a minute and nothing else was touched. When a set is made, every file is checked against Localazy's key data (read fresh through the API), because the export can be behind: a string whose text in the export differs from the key data, or that is missing from it, is put right in the file, a text the export still holds for a string without a translation is taken out, and `_restore-info.json` lists both, together with any translated string that could not be put into the file. Each set also holds `_expected.json`, the key data the files stand for; `check_restore` compares Localazy with it after an upload and names the strings that still differ, with the server's own last write to each. Known limits, all seen in the sandbox: a string whose translation was removed in the editor stays "waiting for review" there after an upload; twice an upload left one changed string as it was and a later upload set it back, cause unknown; an upload can clear the language's "source changed" marks. `restore_translations` stays the first choice because it reads back what it wrote. A set is made in the background when a server process first reads a writable project in the working language, at the latest before the first write, and again after a day; sets of the last `snapshotDays` days are kept. Localazy's export puts the English text in for untranslated strings in some files; that text is removed, so an upload does not store English as a translation. Of a file that holds several languages, only the working language's part is kept. If a set cannot be made, the write still goes ahead (the snapshot is the gate) and the result says so.
- `backupDir`: a second folder (for example a synced one) that receives a copy of every snapshot, of every set of restore files and of the audit log.
- `restore_translations` with `{"session": "<id>"}` or `{"since": "<time>"}` undoes the server's own writes; a string someone changed afterwards is left alone and reported. With `{"snapshot": "latest"}` it sets strings back to a snapshot, whoever changed them. It defaults to a dry run. Restores do not count against the daily cap.
- What a restore cannot do: make a string untranslated again (Localazy's API has no delete) or put a suggestion back into the waiting state. Those strings are listed, to be fixed in the Localazy editor. Localazy also keeps every version of a string in its own history.

## Development

```
npm run build     # compile to dist/
npm test          # unit and integration tests, no network
```

On Windows, run the tests from PowerShell or with the drive letter in upper case (`C:\dev\…`); the test runner fails to start when the working directory is spelled `c:\…`.

The code has been developed and used on Windows. The paths, the file permissions and the tests are written for macOS and Linux as well, but a run on those systems is still to be done; the one place where the file system can differ is a project with two Localazy files whose names differ only in case, which are two files on Linux and one elsewhere.

Diagnostics go to stderr; stdout carries only the MCP protocol.

## License

Apache License 2.0, see [LICENSE](LICENSE).
