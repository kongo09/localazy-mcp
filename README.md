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

- **Reads come from a local cache**, refreshed after 24 hours, on `refresh_cache`, and before the status and queue tools if older than 15 minutes.
- **One working language per session**, set by the first call and changed only with your confirmation.
- **The server works out what Localazy's API does not say:** which translations wait for approval, which English changed after its translation was written, and which strings received comments since you last looked.
- **Writes go straight to the live strings.** Before one is sent, what you read must still be what Localazy has, every check must pass, the change must have been previewed, and you approve the call; a snapshot and an audit line come before every request.
- **Comments** are read and written through an endpoint Localazy does not document; the server edits or deletes only its own last comment.

The details are in three documents:

| Document | What it covers |
|---|---|
| [docs/HOW-IT-WORKS.md](docs/HOW-IT-WORKS.md) | The cache, the working language, the activity log, how waiting and changed strings are found, comments and new comments, links, the glossary |
| [docs/SAFEGUARDS.md](docs/SAFEGUARDS.md) | Every limit the server enforces: when writes are possible at all, what a write and a comment go through step by step, what can be undone, what stays private, what is not covered |
| [docs/VALIDATION.md](docs/VALIDATION.md) | Every check a translation goes through, with its code and level |
| [docs/BACKUPS.md](docs/BACKUPS.md) | Snapshots, the audit log, undoing a write, and restoring by hand with the restore files |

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

plus a `"write"` token for that project. Start with a test project, and keep Claude Desktop's permission mode on Manual: its approval prompt for `submit_translations` is the review step for a write. What a write goes through, and how to undo one, is in [docs/SAFEGUARDS.md](docs/SAFEGUARDS.md) and [docs/BACKUPS.md](docs/BACKUPS.md).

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
