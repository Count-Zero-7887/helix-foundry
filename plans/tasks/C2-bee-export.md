# C2. Bee transcripts, through the Bee command-line tool, off by default

**Status:** for review. Not ready to start: a second reviewer has not seen this brief, and it lists open questions at the end. **Size:** medium. **Targets:** `release-0.1`. **Order:** needs C1 and C6, which are merged.

## Why

Bee is a wearable that records and transcribes its owner's conversations. Its owner wants those transcripts in Foundry beside the folders the local-files connector already reads.

Three decisions are made and are not this task's to reopen:

- Bee is reached through the Bee command-line tool, `bee`, and nothing else. No direct API client and no other export.
- Bee stays read-only. Only the tool's read commands are used.
- The whole thing ships behind a switch that is off.

## The shape

Two parts. Only the first is new.

1. **An exporter**, a small program that runs on the owner's own computer, where `bee` is signed in. It asks `bee` for the conversations and writes one Markdown file for each into a folder.
2. **Foundry reads that folder** with the local-files connector that is already merged, through a read-only mount. Nothing in Foundry changes.

Why this way: Bee's data is encrypted for its owner, and the sign-in lives with `bee` on the owner's computer. With an exporter on that computer, Foundry never holds a Bee credential, and one reader with one set of safety checks handles the files.

Not in this task: any change to Foundry's backend, site or connectors; running the exporter on a schedule; Bee's facts, to-dos, daily summaries, journals, photos, locations and suggested links; and any real Bee data.

## Why not `bee sync`

`bee sync` already writes Markdown files. It is not used, because one conversation file from it mixes the transcript with Bee's AI summaries, a location with coordinates, and suggested links, with no time on each line. That would bring in tool-made text and locations whatever the settings say. The exporter asks for the conversation as JSON and writes only what this brief names.

## Read first

- The `bee` tool's own README, the parts on `conversations` and on sign-in. This brief was written against `bee` 0.7.1.
- `agent-host/`: how a small TypeScript program with no runtime dependencies sits in this repository, with its own `package.json`, lock file, `tsconfig.json`, tests on `node --test`, and a stand-in for the outside program it drives (`agent-host/test/fake-codex.mjs`).
- `plans/tasks/C1-local-files-connector.md`: what the connector takes, how a file's name and modification time become a document's title and time, and the cap on files per stream.
- `local/README.md`, "Source mounts (local files)".

## The switch

The exporter's settings file has `enabled`. It is `false` unless the file says `true`.

While it is off, `run` and `check` print `Bee export is off.` and exit 0. They start no program, not even `bee version`, and they write, change and remove nothing.

Foundry has no switch of its own to add: it reads a Bee folder only when an operator mounts one and makes a connector for it. Both are off until someone does them.

## Settings

One JSON file, named with `--config`. Unknown fields are refused.

```json
{
  "enabled": false,
  "out": "/made-up/path/sources/bee",
  "since": "2026-01-01",
  "summaries": false,
  "states": ["processed"],
  "bee": "bee"
}
```

- `out`: an absolute path. The folder the exporter owns. Its parent must exist; the exporter makes `out` itself.
- `since`: a date, required, with no default. Conversations that started before it are left alone and never written. The owner chooses how far back to go.
- `summaries`: whether Bee's AI summaries are also written. Off unless `true`.
- `states`: the conversation states that count as finished. A conversation in any other state is skipped this run and counted.
- `bee`: the program to run. A name on `PATH` or an absolute path.

## The commands the exporter may run

Exactly these, and no other. `bee` is started directly, with its arguments as a list, never through a shell.

- `bee version`
- `bee status`
- `bee conversations list --limit <n> --json`, with `--cursor <cursor>` on later pages
- `bee conversations get <id> --json`

An `<id>` is digits only. A `<cursor>` is whatever `bee` returned, passed as one argument.

If `bee status` does not say the tool is signed in, the exporter stops and says to run `bee login`. It never starts a sign-in, and it never reads, copies or prints anything from where `bee` keeps its sign-in.

If `bee version` is older than 0.7.1 or cannot be read, the exporter stops and says so.

## What a run does

1. Take a lock in `out`, so two runs cannot overlap.
2. List every conversation, a page at a time, until `bee` returns no further cursor.
3. Keep those that started on or after `since` and are in one of `states`.
4. For each kept conversation that is new, or whose `updated_at` differs from what the last run recorded, or whose file is missing: get it, render it, and write its file.
5. If, and only if, the listing was complete: remove the files of conversations that are no longer listed.
6. Record the run in the state file.

A listing is complete when every page was read and parsed. If a page fails, a time limit passes, or the page budget runs out, the run still writes what it has, removes nothing, and exits with an error.

**A guard on removals.** If a complete listing would remove more than half of the files the exporter has written, and more than five, it removes none, says how many, and exits with an error. `--confirm-removals` on the command line lets that one run go ahead.

**Limits.** Each `bee` call has a time limit. A run reads at most a set number of pages and gets at most a set number of conversations. Reaching either makes the run incomplete, as above. Pick the numbers and name them in the README.

## The files

```text
<out>/
  .foundry-source              a marker: this folder is the real source, even when empty
  .bee-export-state.json       what the exporter wrote, and each conversation's updated_at
  .bee-export.lock             only while a run is going
  transcripts/2026/01/2026-01-15T0900Z-c123.md
  summaries/2026/01/2026-01-15T0900Z-c123.summary.md    only with "summaries": true
```

- A file's name comes from the conversation's start time in UTC and its id. Once written, a conversation keeps its path: the state file remembers it, even if a later answer from `bee` gives a different start time. The connector makes a document's identity from its path, so a path that moved would be a new document.
- A file's modification time is set to the conversation's end time. The connector uses it as the document's time.
- Writes are atomic: a temporary file with a dot name in the same folder, its time set, then a rename.
- A file whose rendered content and time are unchanged is not written again.
- The exporter writes, changes and removes only paths its state file lists. If a path it wants is taken by a file it does not know, it stops with an error.
- The three dot files are left out by the connector, which leaves out every name that starts with a dot. The marker is the one the connector looks for.

## A transcript file

```markdown
# Conversation 123

Started: 2026-01-15T09:00:00Z
Ended: 2026-01-15T09:30:00Z
Recorded by a wearable microphone and transcribed by a machine. Speaker labels and names can be wrong.

[09:00:05] Speaker 1: Hello, how are you?
[09:00:09] Speaker 2: I'm doing well, thanks.
```

- One line for each utterance, in time order: the time of day in UTC, the speaker as `bee` gives it, and the text. A missing speaker is written `Unknown speaker`. A missing time is written `[--:--:--]`, and the line keeps its place in the order `bee` gave.
- A conversation can hold more than one transcription. Use those marked not realtime. If there are none, use the realtime ones. Join them in the order of their first utterance.
- A line break inside an utterance becomes a space, so one utterance is always one line.
- A conversation with no utterance at all gets no file and is counted.
- Nothing else from the conversation goes in: no summary, no location, no link, no device type.

## A summary file

Only with `"summaries": true`. It holds the heading, the two time lines, the line `Summary written by Bee's AI, not by a person.`, then Bee's short summary and its summary. The name ends in `.summary.md`, so a connector rule can mark it tool-made:

```json
{ "role": "summary", "match": "*.summary.md", "derived": true }
```

With `include_derived` off in the connector, which is its default, these files are left out even if they exist.

## What `bee` returns

The stand-in in the tests models the shape the tool's README documents: a conversation has `id`, `start_time`, `end_time`, `state`, `created_at`, `updated_at`, `short_summary`, `summary`, and `transcriptions`, each with `id`, `realtime` and `utterances`, each with `speaker`, `text` and its times. A list answer has the conversations and `next_cursor`.

Nobody has checked that shape against a real answer. So:

- Read only the fields named here, and ignore others.
- If a field this brief needs is missing or has the wrong type, in the list or in one conversation, stop that run as incomplete and say which field. Do not guess and do not write a partial file.
- Keep every field name in one place in the code, so a correction after the first real check is one change.

## What may be printed and logged

Counts, conversation ids, dates and file paths under `out`. Never an utterance, a speaker's name, a summary, or anything `bee` printed. When `bee` fails, report its exit code and which of the four commands it was, and nothing of its output.

At the end, one line of counts: listed, kept, skipped for state, skipped for no utterance, written, unchanged, removed, and whether the listing was complete.

## The two commands

- `run --config <file>`: as above.
- `check --config <file>`: the same listing and the same decisions, and writes nothing, not even the state file or the lock. It prints the counts a run would have produced.

Both exit 0 when they did what they should, and non-zero when the run was incomplete, refused, or failed.

## Files you may change

- everything under a new top-level folder `bee-export/`: `package.json`, a lock file, `tsconfig.json`, `README.md`, `src/`, `test/`
- `local/README.md`: one new section, "Bee transcripts (off by default)", after "Source mounts (local files)"
- `.prettierignore` and `eslint.config.mjs`, only to leave out `bee-export/dist`, as they do for `agent-host/dist`
- `.github/workflows/`: one new workflow for `bee-export`, modelled on `agent-host.yml`

Nothing under `backend/`, `src/`, `mock/`, `contract/` or `agent-host/`. If you need another file, stop and say so in the pull request.

TypeScript on Node 24 or newer, with no runtime dependency, as `agent-host` is.

## The README section

In `local/README.md`, short, in the manner of the sections beside it: what this is and that it is off; how to turn it on, which is the settings file, a first `check`, a `run`, a mount of `out` as the feed `bee`, and a local-files connector for that feed with enough buckets; that the connector caps a stream at 1,000 files and a feed at 8 buckets; what is never exported; and that scheduling is not included.

## Tests

All against a stand-in `bee` in `bee-export/test`, driven by made-up conversations with made-up speakers and words. Each must fail without your change.

1. Off. With `enabled` false, and again with the field missing: `run` and `check` print the off line, exit 0, start no program and leave an empty folder empty. The stand-in records every start, and records none.
2. A first run on three conversations writes three transcript files, the marker and the state file. Each file's content is exactly as this brief lays out, and its modification time is the conversation's end time.
3. A second run with nothing changed starts no `get`, writes nothing, and leaves every file's content and time as they were.
4. A revised transcript: one conversation's `updated_at` and text change. One `get`, one file rewritten, the same path.
5. A changed start time on a later answer: the file keeps its first path.
6. A conversation that is gone from a complete listing: its file is removed. One whose listing fails on the second page: nothing is removed, the run exits non-zero, and the files from the first page are written.
7. The removal guard: ten files written, then a complete listing with three conversations. Nothing is removed and the run exits non-zero. With `--confirm-removals`, seven are removed.
8. `since`: a conversation that started the day before is never fetched and never written.
9. States: a conversation in a state not listed is skipped and counted, and is written on a later run once its state is listed.
10. Rendering: a missing speaker, a missing time, an utterance with a line break, two transcriptions of which one is realtime, and only realtime ones. A conversation with no utterance gets no file.
11. Summaries: with `summaries` false no summary file exists, and a summary text made distinctive in the stand-in appears in no file. With it true, the summary file exists under `summaries/` and the transcript file still holds no summary text.
12. Never exported: a location and a link made distinctive in the stand-in appear in no file, with summaries on or off.
13. The four commands only. The stand-in refuses and records anything else. Across every test in the suite, nothing else is started. One test passes a conversation id that is not digits, and the exporter refuses it before starting anything.
14. Not signed in: `bee status` says so. The exporter stops, names `bee login`, starts no `login`, and writes nothing.
15. An old or unreadable version: the exporter stops and writes nothing.
16. A wrong shape: a conversation with no `transcriptions` field, and a list answer with no cursor field. The run is incomplete, names the field, writes no file for that conversation and removes nothing.
17. Privacy: with distinctive speakers, words and summaries in the stand-in, and a stand-in that prints a distinctive line on its error output and fails, nothing the exporter prints holds any of them.
18. A path taken by an unknown file: the exporter stops and leaves that file as it was.
19. Two runs at once: the second sees the lock and exits non-zero without starting `bee`. A lock left by a run that died is cleared in a way the README describes.
20. `check` on the fixtures of test 2 prints the counts that run produced, and writes nothing.
21. Settings: an unknown field, a relative `out`, a missing `since` and a `since` that is not a date are each refused, with the switch on.

## Rules

- Add, do not alter. Nothing in Foundry's backend, site or connectors changes.
- Read-only. The four commands above and no other, in the code and in the tests.
- Do not run the real `bee`. Not `bee version`, not `bee status`. The stand-in is what the tests use. The reviewer runs the real one, with the owner's leave.
- Do not run Docker. Do not call any outside service or any model.
- This repository is public. No secret, real name, host name, address, private file path or text from anyone's data, anywhere: code, tests, fixtures, comments, commits, this pull request. Every conversation in a test is made up.

## Gates

Run them before and after, and report the results as they are:

- root: `pnpm install --frozen-lockfile`, `pnpm typecheck`, `pnpm lint`, `pnpm test`
- `bee-export/`: `pnpm install --frozen-lockfile`, `pnpm typecheck`, `pnpm test`

Baseline at the root, measured on `release-0.1` at `f9304015` with the Docker Compose command installed: `pnpm typecheck` and `pnpm lint` pass, and `pnpm test` gives 4,535 passes. Run `pnpm lint` last, after your final edit.

## Still to be checked by a reviewer

These need the real tool, real data or a running stack, and are not yours to do:

- with the owner's leave: the names and types of the fields in a real list answer and a real conversation, read without printing any content, against the shape this brief assumes
- what the real `bee version` and `bee status` print, signed in, so the exporter's reading of them is right. Neither returns any conversation
- with the owner's leave: one real `check`, then one real `run` into a throwaway folder, and that the printed output holds no content
- on a made-up export folder mounted into a stack built from this branch: a local-files connector imports the transcripts, each document's time is its conversation's end time, a second sync stores nothing again, and the dot files are counted as left out and never imported
- with `summaries` on and the connector's `include_derived` off: the summary files are left out

## When you finish

Replace the pull request description with: what you built, each file you changed, the gate results before and after, the limits you picked, which choices in this brief you think are wrong and why, and anything you did not do. Then mark the pull request ready for review. Do not merge it.

## Open questions

For the second reviewer:

1. The exporter writes its own files and does not use `bee sync`. Is the reason given enough?
2. Markdown files for the connector as it stands, or WebVTT, which Foundry has a document format for but the local-files connector does not take?
3. A full listing on every run, with a `get` only for what changed. `bee changed` could shorten the listing. Is the simple way enough for a first version?
4. The removal guard's numbers: more than half, and more than five.
5. Which transcription to use when a conversation has several.
6. `states` defaults to `processed`, from one example in the tool's README. The real set of states is not known.
7. A folder of its own beside `agent-host`, in TypeScript. Or part of the Go backend's tree?

For the owner:

1. The switch is the exporter's `enabled` setting, off by default. Is that the switch that was meant?
2. `since` has no default, so the first real run needs a date. Which?
3. Each transcript carries one line saying a machine wrote it and names can be wrong. Keep it?
4. Summaries are off by default and can be turned on. Locations and links are never exported. Right?
