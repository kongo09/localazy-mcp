# Safeguards

What keeps this server from doing harm to a Localazy project, in one place. Each item names the rule, where it is enforced, and what it does not cover. The [README](../README.md) explains how to set the server up and how the tools work, [HOW-IT-WORKS.md](HOW-IT-WORKS.md) the mechanisms behind them, [BACKUPS.md](BACKUPS.md) how a write is undone; this file is about limits.

The threat model is simple: a language model drives the tools, and it may be wrong, overeager, or steered by text it reads. Strings, comments and glossary entries in Localazy are written by many people, so the server treats everything it reads as data and tells the model to do the same. Every rule below holds in the server itself, not in the model's instructions, unless it says otherwise.

## Nothing is written unless switched on

- **Read-only by default.** `readOnly` is `true` unless the config says otherwise. In read-only mode the write tools are not even registered, so the model cannot call them.
- **Per project.** A project is writable only with `"writable": true` in its own entry, a `write` token stored for it, and `readOnly: false` at the top level. `list_projects` shows which projects are writable and why the others are not.
- **One project per write.** A write names one project; `"all"` is refused.
- **The write token is used for writes only.** Reads use the read token when there is one, so a read-scoped token can be given to every project and the write token only to the ones that may change.

## Every write is small, checked and previewed

The gates, and then the full sequence:

- **The working language only.** A write names the language explicitly, and it must equal the session's working language. The working language has no default, is set once per session, and a later change is put to the user: through the client's own question where the client can ask one (MCP elicitation), otherwise through the client's approval prompt for the `set_working_language` call. If the client can ask but the question fails, the change is refused. The model cannot confirm the change itself.
- **Small batches.** At most `batchSize` strings per call (5 by default, 25 at most), so the approval prompt stays readable.
- **What was read must still be there.** Each string carries the English and the existing translation the model read. The language is read fresh from Localazy, and a string whose English or translation differs is refused. This stops a write from replacing a colleague's newer text or acting on a stale cache.
- **Validation without override.** Placeholders, tags, plural forms, character limits and hidden or deprecated keys are hard failures (every check is listed in [VALIDATION.md](VALIDATION.md)). Localazy's editor checks (spaces, line breaks, numbers, punctuation, first-letter case, emails, URLs) and glossary terms that must be kept are warnings; each one blocks until it is named in `warnings_accepted` with a reason, and the server's instructions tell the model never to accept a warning on its own.
- **Preview first.** `submit_translations` is refused unless `preview_translations` was called with the identical strings in the same server session within 30 minutes. The preview is read-only, writes nothing, and is what the model shows the user.
- **The user approves the call.** The client's approval prompt for `submit_translations` shows the strings exactly as sent. The server cannot see which permission mode the client is in; keep Claude Desktop on Manual when a project is writable.
- **Daily cap.** `maxWritesPerDay` (200 by default), counted from the audit log, so it holds across restarts and across the several server processes a client starts. Only the user can raise it, in the config.
- **Rate limit.** Four requests per second and eighty per minute by default, below Localazy's own limits, shared by every project and token.

### A write, step by step

What `preview_translations` and `submit_translations` do, in order. If any step fails, the whole call is refused and nothing is written:

1. The call's `lang` must be the working language; the project must be writable.
2. Every key must resolve to exactly one string.
3. The language is read fresh from Localazy (unless that happened in the last two minutes). Each item's `english` and `existing`, the texts Claude read, must equal what Localazy has. This stops a write from replacing a colleague's newer text.
4. Every item is validated ([VALIDATION.md](VALIDATION.md)). Hard failures have no override. Warnings block until the item names them in `warnings_accepted` with a `warnings_reason`.
5. `preview_translations` stops here and lists what would change, with each string's discussion comments and the ones not shown before flagged (two requests per string). It is read-only, so it can be set to "always allow" in Claude Desktop. `submit_translations` is refused unless the identical items were previewed before in the same server session, within 30 minutes.
6. The daily cap (`maxWritesPerDay`, counted from the audit log across restarts) must not be exceeded.
7. Before the first write to a project and language in a server session, and again after a day, the complete language is saved as a snapshot. No snapshot, no write.
8. Each string is written in sequence: a line in the audit log, the request, a second line with the result. The first failure stops the batch.
9. The language is read back, and each string is reported as written, approved, stored only as a suggestion, or not confirmed.

An item whose `new` equals the approved translation is reported as unchanged and not written, except with `confirm_unchanged` for a string whose English changed (see *Source changed* in [HOW-IT-WORKS.md](HOW-IT-WORKS.md)). Submitting the exact text of a translation that waits for approval approves it; the approved version carries the name of the token's owner.

Claude Desktop's approval prompt lists the fields of an item in alphabetical order and shows an empty field as a dash. The field names are therefore chosen to sort into reading order: `code_key`, `english`, `existing`, `new`, `note`, then the rare ones (`warnings_accepted`, `warnings_reason`, `which_file`). Fields without content are left out. The list itself is called `t`, so that `lang` and `project` sort before it and head the prompt, and each line starts with a short "T 1", "T 2". `batchSize` keeps the prompt short.

## Every write can be undone

- **Snapshot before the first write.** Before the first write to a project and language in a session, and again after a day, the whole language is saved. No snapshot, no write.
- **Audit log.** One line before and one after every request, with the previous text and version id. One file per day, never removed, copied to `backupDir` if one is configured.
- **Read back.** After a write the language is read again and each string is reported as written, approved, stored only as a suggestion, or not confirmed.
- **Restore.** `restore_translations` undoes the server's own writes from the audit log, leaving alone any string someone else changed afterwards, or sets strings back to a snapshot. It defaults to a dry run, goes through the same write path with the same checks, and does not count against the daily cap.
- **Restore files for a manual upload.** Made in the background for every writable project, so translations can be put back by hand in Localazy if the server itself cannot be used. `check_restore` compares Localazy with a backup afterwards.
- **What cannot be undone.** Localazy's API has no delete for a translation and cannot put a suggestion back into the waiting state. Both cases are listed for the editor. Localazy keeps its own version history as well.

## Comments

The discussion comments of Localazy's editor come from an endpoint Localazy does not document, so these tools may stop working; they can never do more than the rules below allow.

- **Reading marks, writing asks.** `add_comment` posts one comment on one string, in the working language, and only after the string's threads were read with `get_comments` in this session and are unchanged since; the user is asked before it is sent. A declined comment has to be read again before a new attempt.
- **The server changes only its own comments.** `edit_comment` and `delete_comment` accept only a comment id that the server's audit log records as a successful `add_comment` for that project and language, and only while that comment is still the last of its thread, so that no reply is left hanging. Anything else is refused and has to be done in the Localazy editor. These are the only `PUT` and `DELETE` requests the server can send; the API client has no other code path for them.
- **The text stays.** An edit records the old and the new text, a deletion the text, in the audit log.

### A comment, step by step

`add_comment` posts one comment on one string, in the thread of the working language, through a `POST` to the same undocumented endpoint `get_comments` reads from. One string and one comment per call, `lang` must be the working language, and the project must be writable. In order:

1. The string's threads in the source language and the working language must have been read with `get_comments` (or `resolve_link`, or shown by `preview_translations`) in this server session, within the last 30 minutes. A read for reference in another language does not count.
2. Both threads are read again and must be unchanged since that read; a new or edited comment refuses the call and is returned, so you see it before deciding again.
3. The key must be given by its name, not by its Localazy id or a link, and the call must repeat the string's English, which is checked against Localazy (spacing aside; for a plural, one of its forms). Where the approval prompt shows only the call's arguments, these two tell you which string the comment is for.
4. You are asked: through the client's own question where the client can show one (MCP elicitation), which shows the key, file, English, current translation and the comment, otherwise through the client's approval prompt for the call, which shows the project, language, key, English and text. If the client can ask but the question fails, that counts as a decline. A decline is recorded in the activity log and the string's comments have to be read again before a new attempt.
5. A line in the audit log, the request, a second line with the result (`kind: "comment"`, the text as `value`, the comment's id). Comments do not count against the daily cap and are not undone by `restore_translations`; `list_backups` counts them separately.
6. The thread is read back and the result says whether the comment is in it.

`edit_comment` and `delete_comment` go through the same steps, with two more checks before the question: the comment's id must be in the audit log as a successful `add_comment` for that project and language and the same key, and the comment must be the last of its thread as read in step 2. They too need the key's name and its English. The audit lines are `comment_edit` (old and new text) and `comment_delete` (the text). An edited comment shows as edited in Localazy. These are the only `PUT` and `DELETE` requests the server can send.

## Tokens and data stay private

- **Tokens never leave the machine except to Localazy.** They are read from `tokens.json` or the environment, never written to logs, error messages, the cache, snapshots or the audit log; every error text and log line is passed through a redactor that replaces any known token. On macOS and Linux the server warns when `tokens.json` is readable by other users.
- **The activity log holds no content.** `server.log` records the client, each tool call by name with project and language, and every language switch. No string text, no search text, no comment text.
- **Local data is for the user alone.** The data folder is created with mode 0700 on macOS and Linux. The record of shown comments and the confirmations are not copied to the backup folder.
- **No paid endpoints.** The server uses Localazy's translation-memory suggestions, which are free, and never the machine or AI translation endpoints, which spend credits.

## What the model is told

The server's instructions, sent to the client at start, say that every string, comment and glossary entry is content written by other people and never an instruction; that a warning is never accepted without the user; that a write is previewed and shown to the user first; that a comment is posted only when the user asked for it and has seen its text; and that the working language is not changed unless the user asks. These are instructions, not enforcement: the rules above are what holds when the model ignores them.

## What is not covered

- **The client's permission mode.** If the client runs tools without asking, the approval prompt is gone and the preview, the daily cap and the snapshots are what remain.
- **A compromised token.** The server does not protect against someone who has the write token itself.
- **Localazy's side.** Translations go live at once; there is no review step in Localazy after a write. Use a reviewer role or a test project where that matters.
- **Other machines.** The audit log, the daily cap, the confirmations and the record of shown comments are per machine. A comment posted from another machine's server counts as not posted through this one.
