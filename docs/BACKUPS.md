# Backups and undo

What the server keeps before and after every write, how a write is undone, and how translations are put back by hand when the server itself cannot be used. The paths are written the Windows way; on macOS and Linux read `%LOCALAPPDATA%\localazy-mcp\` as `~/.local/share/localazy-mcp/`.

## What is kept

- **Snapshots.** `%LOCALAPPDATA%\localazy-mcp\snapshots\<project>\<language>\<time>.json`: the complete language, saved before the first write to a project and language in a server session, and again after a day. No snapshot, no write. Every snapshot of the last `snapshotDays` days is kept; older ones are removed when a new one is taken.
- **Audit log.** `%LOCALAPPDATA%\localazy-mcp\audit\<date>.jsonl`, one file per day, one line before and one after every write, with the previous text and version id. Comments are recorded the same way (`comment`, `comment_edit`, `comment_delete`, with the text). These files are never removed. The daily write cap is counted from them, so it holds across restarts.
- **Restore files.** `%LOCALAPPDATA%\localazy-mcp\restore-files\<project>\<language>\<time>\`: the project's files as Localazy exports them for the language, for a manual upload. See below.
- **`backupDir`.** A second folder, for example a synced one, that receives a copy of every snapshot, every set of restore files and the audit log. The confirmations and the record of shown comments are not copied.

`list_backups` shows what there is for a project in the working language: the snapshots, the write sessions in the audit log, the sets of restore files, and how much of the daily cap is used.

## Undoing a write

`restore_translations` goes through the same write path as `submit_translations`: fresh read, snapshot, audit line, one request per string, read-back.

- `{"session": "<id>"}` or `{"session": "current"}` undoes the server's own writes of one session, from the audit log; `{"since": "<ISO time>"}` those since a time. A string someone changed afterwards is left alone and reported.
- `{"snapshot": "<name>"}` or `{"snapshot": "latest"}` sets strings back to a snapshot, whoever changed them, either the keys named in `keys` or every key that differs.
- It defaults to a dry run that lists the changes; the real run has to follow a dry run with the same source within 30 minutes. At most 200 strings per call.
- Restores do not count against the daily cap. The restored text is validated like any write, but a failing check is only noted, because the text is what was in Localazy before.

What a restore cannot do: make a string untranslated again, because Localazy's API has no delete for a translation, or put a suggestion back into the waiting state. Those strings are listed, to be fixed in the Localazy editor. Localazy also keeps every version of a string in its own history.

## Restoring by hand with the restore files

When the server cannot be used, a set of restore files can be uploaded in Localazy's file management. Each set's folder holds every file of the project as Localazy exports it for the language, plus `_READ_ME_FIRST.txt` and `_restore-info.json` with the upload steps and a line per file, and `_expected.json`, the key data the files stand for.

**Upload steps.** A file is named after the language (`for_<source file>\de.json`), never after the source file: uploaded with the **New file** button or under the source file's name, a translation file replaces the English source. Use the upload button in the file's row, which opens **Upload translations to file** and detects the language. Tick **Override existing translations** and nothing else; untick **Skip translations that copy source language**, which is ticked by default and is not needed, because the files hold no English for untranslated strings. Tried in the sandbox: changed strings were set back within about a minute and nothing else was touched.

**How a set is made.** In the background, when a server process first reads a writable project in the working language, at the latest before the first write, and again after a day; sets of the last `snapshotDays` days are kept. Every file is checked against Localazy's key data, read fresh through the API, because the export can be behind: a string whose text in the export differs from the key data, or that is missing from it, is put right in the file; a text the export still holds for a string without a translation is taken out; `_restore-info.json` lists both, together with any translated string that could not be put into the file. Localazy's export puts the English text in for untranslated strings in some files; that text is removed, so an upload does not store English as a translation. Of a file that holds several languages, only the working language's part is kept. If a set cannot be made, the write still goes ahead, because the snapshot is the gate, and the result says so.

**Known limits,** all seen in the sandbox: a string whose translation was removed in the editor stays "waiting for review" there after an upload; twice an upload left one changed string as it was and a later upload set it back, cause unknown; an upload can clear the language's "source changed" marks. `restore_translations` stays the first choice, because it reads back what it wrote.

**Checking afterwards.** `check_restore` compares what Localazy holds now with a set of restore files (`_expected.json`) or a snapshot, key by key, and names every string that still differs, with the server's own last write to each: other text now, no translation now, translated now but not in the backup (an upload cannot remove a translation), or key gone. Those strings are put right in Localazy's editor, by uploading the file again, or with `restore_translations` from a snapshot.
