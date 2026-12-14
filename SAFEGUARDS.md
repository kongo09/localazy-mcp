# Safeguards

What keeps this server from doing harm to a Localazy project, in one place. Each item names the rule, where it is enforced, and what it does not cover. The [README](README.md) explains how to set the server up and how the tools work; this file is only about limits.

The threat model is simple: a language model drives the tools, and it may be wrong, overeager, or steered by text it reads. Strings, comments and glossary entries in Localazy are written by many people, so the server treats everything it reads as data and tells the model to do the same. Every rule below holds in the server itself, not in the model's instructions, unless it says otherwise.

## Nothing is written unless switched on

- **Read-only by default.** `readOnly` is `true` unless the config says otherwise. In read-only mode the write tools are not even registered, so the model cannot call them.
- **Per project.** A project is writable only with `"writable": true` in its own entry, a `write` token stored for it, and `readOnly: false` at the top level. `list_projects` shows which projects are writable and why the others are not.
- **One project per write.** A write names one project; `"all"` is refused.
- **The write token is used for writes only.** Reads use the read token when there is one, so a read-scoped token can be given to every project and the write token only to the ones that may change.

## Every write is small, checked and previewed

The full sequence is in the README under *Writing*; the gates are:

- **The working language only.** A write names the language explicitly, and it must equal the session's working language. The working language has no default, is set once per session, and a later change is put to the user: through the client's own question where the client can ask one (MCP elicitation), otherwise through the client's approval prompt for the `set_working_language` call. The model cannot confirm the change itself.
- **Small batches.** At most `batchSize` strings per call (5 by default, 25 at most), so the approval prompt stays readable.
- **What was read must still be there.** Each string carries the English and the existing translation the model read. The language is read fresh from Localazy, and a string whose English or translation differs is refused. This stops a write from replacing a colleague's newer text or acting on a stale cache.
- **Validation without override.** Placeholders, tags, plural forms, character limits and hidden or deprecated keys are hard failures (every check is listed in [VALIDATION.md](VALIDATION.md)). Localazy's editor checks (spaces, line breaks, numbers, punctuation, first-letter case, emails, URLs) and glossary terms that must be kept are warnings; each one blocks until it is named in `warnings_accepted` with a reason, and the server's instructions tell the model never to accept a warning on its own.
- **Preview first.** `submit_translations` is refused unless `preview_translations` was called with the identical strings in the same server session within 30 minutes. The preview is read-only, writes nothing, and is what the model shows the user.
- **The user approves the call.** The client's approval prompt for `submit_translations` shows the strings exactly as sent. The server cannot see which permission mode the client is in; keep Claude Desktop on Manual when a project is writable.
- **Daily cap.** `maxWritesPerDay` (200 by default), counted from the audit log, so it holds across restarts and across the several server processes a client starts. Only the user can raise it, in the config.
- **Rate limit.** Four requests per second and eighty per minute by default, below Localazy's own limits, shared by every project and token.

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
