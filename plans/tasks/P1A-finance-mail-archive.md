# P1A. Finance mail archive, in PostgreSQL

**Status:** implemented for review. **Size:** large. **Targets:** `release-0.1`. **Order:** parallel with P1B. Both follow `plans/tasks/P1-shared-keys.md` and use `plans/tasks/p1-fixtures/`, which are part of this brief.

## Why

The owner's finance work runs through email: invoices, purchase orders, requisitions and remittances, often with the figures in the HTML body or a PDF attachment. Helix must keep that mail as evidence, including after Outlook deletes it or it moves out of the collected folders, and must let an agent find and cite the exact message.

This task builds a program that copies finance mail from Microsoft 365 into a PostgreSQL archive, keeps each body exactly as received, saves PDF attachments, and publishes one table Foundry reads with its existing `postgres` connector kind. Nothing in Foundry changes.

Not in this task: extracting amounts (P1B); Teams; mail other than finance; any real mail; any change to Foundry, its site or its connectors.

## The shape

```text
read gateway ──► mail-archive ──► PostgreSQL "archive" ──► Foundry (postgres kind, table foundry_mail)
file gateway ──►      │                                 └─► P1B, DuckDB and apps (analytics_reader)
                      └──► finance-pdfs/by-hash/ ───────────► Foundry (local-files, PDF streams)
```

- **`mail-archive/`**, a new top-level folder: a TypeScript program on Node 24, in the manner of `bee-export/`. Its one runtime dependency is `pg`, pinned.
- **An archive database** in a PostgreSQL 17 service of its own, with a durable volume.
- **A folder of PDFs**, stored by content, which the local-files connector reads through a read-only mount.

## Microsoft 365, through two gateways

The owner runs two n8n workflows that call Microsoft Graph with a saved delegated sign-in. Each is one HTTPS address whose full path is its only lock, so each address is a secret: read from a file, never logged, stored in a row or printed.

**The read gateway.** `POST` JSON `{"method": "GET", "path": "…", "query": {…}, "headers": {…}, "cred": "outlook"}`. Answer: `{"status": …, "body": …, "headers": {…}}`, where `status` and `body` are Graph's. It allows `GET /me`, and `GET` under `/me/messages` and `/me/mailFolders`; it refuses paths ending in `/$value` or `/content`. It passes only the headers `prefer`, `consistencylevel` and `if-match`. Refusals: `status` 403 with `body.error.code` `blocked_by_gateway`, or 400 with `bad_path` or `bad_query`.

**The file gateway.** `POST` JSON `{"path": "/me/messages/{id}/attachments/{id}/$value"}`. Answer: `{"status": 200, "body": {"contentType", "fileName", "size", "b64"}}`, or an error `status` with `body.error`. Files over 20 MB: `status` 413, `body.error.code` `too_large`. It forwards no request headers.

**The client.** Every read-gateway request sends `Prefer: IdType="ImmutableId"`. Redirects are refused, never followed. Every request goes to the configured gateway address and nowhere else.

**Continuations.** A Graph answer can hold `@odata.nextLink`, `@odata.deltaLink` or `attachments@odata.nextLink`, a full Graph address. Each is bound to the collection it continues: a folder's delta link and next link to `/me/mailFolders/{that folder}/messages/delta`; an attachment list's to `/me/messages/{that message}/attachments`. The client checks that the host is `graph.microsoft.com` and that the path is `/v1.0` followed by exactly that collection's path, then sends the path and the link's query, kept opaque and unchanged, through the read gateway. A link to another folder, another message, or anything else is a malformed answer. A link already followed in this run is a failure.

## The mailbox

**Binding.** The first run calls `GET /me` with `$select=id` and stores `account_key` and the account id before it resolves a folder. Every later run calls it first and compares. A different account stops the run after that one request: no folder is resolved, no message read, no link advanced, nothing written but the run's own record.

The file gateway has no account call. That both gateways sign in to the same mailbox is checked by the reviewer, with the owner's leave.

## What is collected

A settings file, named with `--config`, unknown fields refused:

```json
{
  "enabled": false,
  "folders": ["inbox", "Finance"],
  "since": "2026-01-01",
  "protected": {
    "senders": ["@regulator.example.com"],
    "sender_contains": ["legal", "compliance"],
    "subject_contains": ["regulator"]
  },
  "include": {
    "senders": ["billing@vendor.example.com"],
    "folders": ["Finance"],
    "subject_contains": ["invoice", "purchase order", "requisition"],
    "sender_contains": ["erp"]
  },
  "pdfs": "eligible",
  "archive_dsn_file": "/run/secrets/archive-writer-dsn",
  "read_gateway_file": "/run/secrets/m365-read-gateway",
  "file_gateway_file": "/run/secrets/m365-file-gateway",
  "pdf_dir": "/finance-pdfs"
}
```

- `folders`: well-known names (`inbox`, `sentitems`, `archive`) or display names of folders directly under the mailbox root. Each resolves to one folder id; zero or several matches stop the run.
- `since`: a UTC date; mail received before it is not this archive's.
- **Rule order.** Drafts are skipped. Then **protected** rules: a match makes the message ineligible, whatever else matches. Then **include** rules: any match makes it eligible. Everything else is ineligible. Matching is case-insensitive; a `senders` entry starting with `@` matches a domain suffix, others the whole address.
- **Two checks.** Listings carry only `id,from,subject,receivedDateTime,isDraft,hasAttachments,parentFolderId`, and the rules classify on that. The detail request for an eligible id must return the same immutable id, and the rules are applied again to the detail's own `isDraft`, `from`, `subject` and folder before anything is saved: a message that became protected or moved out between listing and detail is not saved. A detail that answers 404 is recorded as an observation gap for that id, not an error.
- An ineligible message leaves no body, no attachment and no projected row. Only its id and the time it was classified are kept.
- `pdfs`: `eligible` fetches every non-inline attachment of a saved message whose content type is `application/pdf` or whose name ends in `.pdf`; `none` fetches none. Every attachment is recorded as metadata.
- `enabled`: off by default, as in `bee-export`; off starts nothing and changes nothing.

**Settings that change.** Helix is the owner's personal archive, and the owner is its only user. Every settings change is a row in `coverage_changes`.

- A narrower rule (a new protected entry, a removed include entry, a later `since`, a removed folder) controls **future collection only**: from then on, a newly excluded message is not saved. Mail already captured stays as it is, in the archive and in `foundry_mail`, searchable and citable, with its PDFs. Removing captured mail is a separate, explicit operation by the owner, not part of this task.
- A wider rule (a removed protected entry, a new include entry, an earlier `since`, a new folder): every affected folder rebuilds its baseline, so older messages Graph would send no new event for are classified again.

The real settings, with real addresses, live only on the owner's machine. This repository holds the example above, with made-up values.

## Reading

**Per folder, a delta.** Each collected folder has its own Graph delta: `GET /me/mailFolders/{id}/messages/delta`, with the listing `$select` and `Prefer: IdType="ImmutableId", odata.maxpagesize=50`. A folder's first run is its baseline: page through to the delta link. Later runs start from the saved link. `since` is applied by the archiver to `receivedDateTime`.

**A page's commit.** For each page, in one transaction: its observations, the classification of each id, a **work item** for each eligible id that is new or changed, and the folder's next link. Only then is the next page read. A crash replays at most the page in flight, and replay changes nothing already committed.

**Work items.** Detail requests, attachment lists and PDF fetches run from the work queue, not from the page: oldest first, until the run's fetch budget is spent. A work item is done once, and marked done in the same transaction as what it saved. After any crash or budget stop, the next run finishes the queue before reading new pages. A run whose queue is not empty ends `partial`.

**The detail request.** `GET /me/messages/{id}` with `$select=id,internetMessageId,conversationId,subject,from,toRecipients,ccRecipients,sentDateTime,receivedDateTime,lastModifiedDateTime,isDraft,body,uniqueBody,hasAttachments,webLink,parentFolderId` and `$expand=attachments($select=id,name,contentType,size,isInline)`. If the answer holds `attachments@odata.nextLink`, the rest of the list is read from `/me/messages/{id}/attachments` with the same `$select`, following continuations, before the attachment inventory counts as complete.

**Removals.** A delta answer can mark an id `@removed`. Graph uses the same mark for a deletion and a move out of that folder, so it is recorded only as "no longer in this folder".

**An expired delta** (Graph `410`, or a sync reset) discards that folder's link and rebuilds its baseline.

## Status

**Rounds.** A round is complete when every collected folder has reached its delta link under the same settings, with no refused folder and no baseline still rebuilding. Membership observations are staged until their round completes; status is derived only from complete rounds.

- `seen_in_selected_folders`: the latest complete round found it in at least one collected folder.
- `not_seen_in_selected_folders`: previously seen, and the latest complete round found it in none.

`deleted_at_source` is never set: nothing this task reads can tell a deletion from a move. A transition is recorded with the time Helix observed it. A partial run, a refused folder (403), a vanished folder or a rebuilding baseline completes no round, so changes no status. A message that reappears returns to `seen_in_selected_folders` under the same `message_key`.

## The database

PostgreSQL 17. One schema, `archive`. Numbered SQL files in `mail-archive/sql/`, applied in order and recorded. Names below are required, with the columns `P1-shared-keys.md` pins; other columns and types are the builder's, and the pull request lists them.

| Table              | One row per        | Holds                                                                                                                                                                                                                                                   |
| ------------------ | ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `messages`         | message            | `message_key` (primary key), account key, immutable id, internet message id, conversation id, `subject`, `sender`, recipients, sent time, `received_at`, modified time, `status`, first and last seen, absence first observed, current body observation |
| `bodies`           | body observation   | `message_key`, `body_revision`, `content_type` (key together), `body` exactly as received, `unique_body` when given, first seen                                                                                                                         |
| `memberships`      | message and folder | the last complete-round observation in that folder, and staged ones                                                                                                                                                                                     |
| `attachments`      | attachment         | `attachment_key` (primary key), `message_key`, `name`, `content_type`, size, inline flag, `file_state` (`saved`, `pending`, `too_large`, `refused`, `failed`, `skipped`), `file_sha256` and `file_path` when saved                                      |
| `files`            | stored file        | `file_sha256` (primary key), `file_path`, size, first saved                                                                                                                                                                                             |
| `work`             | work item          | kind, target, state, attempts, created and finished                                                                                                                                                                                                     |
| `classifications`  | listed id          | immutable id, eligible or not, rule matched, time                                                                                                                                                                                                       |
| `folder_state`     | collected folder   | folder id, delta link, baseline state, staged round                                                                                                                                                                                                     |
| `status_changes`   | transition         | message, from, to, observed time, round                                                                                                                                                                                                                 |
| `scans`            | run                | start, end, outcome, counts                                                                                                                                                                                                                             |
| `coverage_changes` | settings change    | time, what changed                                                                                                                                                                                                                                      |
| `foundry_mail`     | captured message   | the projection Foundry reads, below                                                                                                                                                                                                                     |

**`foundry_mail`**, a base table (Foundry's `postgres` kind discovers base tables only): `message_key` (primary key), subject, sender, received time, folders as text, `status`, last seen, absence first observed, `body_revision`, the plain-text rendering, PDF names with their `file_sha256` as text, and `updated_at`, which advances whenever any of these change, status-only changes included. Nothing else: no raw HTML, gateway address, delta link or work state.

**Roles.** `archive_writer` owns the schema; the archiver uses only it. `foundry_reader` may only `SELECT` on `foundry_mail`. `analytics_reader` may `SELECT` on `messages`, `bodies`, `attachments` and `files` only. In an init script under `local/archive/`.

## Plain-text rendering

Without a model, deterministic, the same text every time for the same body observation. Fixture `m1`'s expected rendering is in `p1-fixtures/expected.json`, byte for byte.

- **HTML.** Block elements end lines. Tables render row by row, cells joined with `|`; a row whose cells are all empty is not written; a table nested in a cell renders after the row that holds it. Links keep their text and address in brackets. Scripts, styles and comments are dropped. Whitespace runs collapse.
- **Three parts, each under its own label,** split as `P1-shared-keys.md` defines: `Authored text:`, `Quoted text, not written by the sender:`, and `Uncertain text, which may be an earlier message:`. An empty part and its label are left out. Each part is its label line, then its lines, every line ending in a newline; parts are separated by one empty line.

## PDFs

**Stored by content.** A fetched attachment's bytes are written to `<pdf_dir>/by-hash/<first 2 of file_sha256>/<file_sha256>.pdf`: a temporary file in the same folder, then a link or rename that never replaces an existing file. If the path exists, its bytes are hashed: equal, the existing file is used; different, the run fails with that attachment `failed` and the existing file untouched. Then, in one transaction, the `files` row and the attachment's `file_state` `saved`, `file_sha256` and `file_path`. Every message and attachment keeps its link to the exact file. The same bytes on two messages are one file with two links. A human-readable name lives in `attachments.name`, never in the path.

`too_large` and refusals are recorded and not retried in a loop. A saved PDF over Foundry's configured PDF limit is archived and reported as "archived, not searchable"; it is not an error.

**File access.** The archiver's container runs as user and group `65532`, the user Foundry's backend runs as, so files of mode 600 in folders of mode 700 stay readable to Foundry through its read-only mount.

## Running it

- `mail-archive run --config <file>`; `check --config <file>`, which binds nothing and writes nothing, and reports what a run would collect, by rule, in counts and ids; and `migrate --config <file>`, which applies the SQL files.
- A lock so two runs never overlap, as in `bee-export`.
- Budgets: pages per folder and work items per run, settings with defaults. Reaching one ends the run `partial`, never `failed`.
- Retries: Graph `429` and `503` wait for `retryAfter`, at most 60 seconds a run; a longer wait ends the run `partial`.
- What may be printed: counts, folder names from settings, ids, `message_key` values, outcomes. Never a subject, address, body, file name or gateway address.

## Compose

`local/compose.archive.yaml`, an override file in the manner of `local/compose.sources.example.yaml`:

- `archive-db`: the same pinned `postgres:17.11-alpine` image as `acme-db`, a named volume, the role script from `local/archive/`, no published port, a health check.
- `mail-archive`: built from `mail-archive/`, user `65532:65532`, on the stack's network, the settings file and three secrets mounted read-only, `finance-pdfs` mounted read-write. It runs once and exits; scheduling is the operator's.
- `finance-pdfs` mounted read-only into Foundry's source base as a feed.

Do not run it. The reviewer does.

## Files you may change

- new: everything under `mail-archive/` and `local/archive/`; `local/compose.archive.yaml`; `.github/workflows/mail-archive.yml`, modelled on `bee-export.yml`
- `local/README.md`: one section, "Finance mail archive (off by default)"

Nothing under `backend/`, `src/`, `contract/`, `agent-host/`, `bee-export/` or `plans/tasks/p1-fixtures/`.

## Tests

Against a stand-in read gateway and a stand-in file gateway (local HTTPS servers behaving as described above, recording every request), and PostgreSQL. The builder may not run Docker: use PGlite served over the PostgreSQL wire protocol (`@electric-sql/pglite` and `@electric-sql/pglite-socket`, dev dependencies, pinned), so the code under test uses the same `pg` client. PGlite's socket serves one connection at a time, so tests of separate roles and concurrent sessions are the reviewer's, on PostgreSQL 17. All mail is made up; the stand-in serves the fixtures in `p1-fixtures/` among it.

The mailbox:

1. Off: no request, no write.
2. Binding: the first run's first request is `GET /me`; it binds before any folder request. A later run with a different account id makes exactly that one request and changes nothing but its run record.
3. Settings: an unknown field, a `since` that is not a date, a folder name matching no folder, and one matching two: each refused before any message request.

Collection:

4. Rule order: a protected sender with "invoice" in the subject, an included sender, a message matching nothing, a draft. Only the included one gets a body, attachments and a `foundry_mail` row. For the protected one: no detail request, no attachment, only its classification row.
5. Metadata first: listings carry exactly the listing `$select`; detail requests are made only for eligible ids.
6. Between listing and detail: a message that became protected, one that became a draft, one moved to an uncollected folder, and one that answers 404. The first three save nothing; the fourth records an observation gap. None stops the run.
7. A narrower rule: message A from a sender is captured with its PDF; the sender is then protected; sync and restart. A is unchanged in `messages`, `bodies`, files and `foundry_mail`, and its citations still open. A new message from that sender is classified ineligible: no body, PDF or projected row. The change is one `coverage_changes` row.
8. A wider rule: an earlier `since` rebuilds the baselines and archives an older message that no delta event mentioned.

Reading and recovery:

9. Baseline then delta: a folder's first run pages to its delta link; the next run starts from it.
10. A page with three eligible messages and a fetch budget of one: three runs, each message's detail fetched exactly once, no message lost, every run before the last `partial`.
11. A crash after a page's transaction and before the next request, and one in the middle of a work item: the next run ends with content, history, work states and `foundry_mail.updated_at` values equal to a run that never crashed. Run records and checkpoints may differ.
12. Continuations: three pages through `@odata.nextLink`; a valid `attachments@odata.nextLink` for the same message, followed; a link at another host, at another folder's path, at another message's attachments, or followed twice, refused; a redirect from the stand-in refused.
13. An expired delta: the folder rebuilds its baseline and no status changes until a round completes.
14. An edit: the same message with a new body adds a `bodies` row; `messages` points to the new observation; the old one still reads back exactly. Fixture `m1` and its correction.
15. Fixture `m3`: the same characters as `text` then as `html` are two body observations with one `body_revision`.

Status:

16. A move from `inbox` to `Finance`, removal reported first then arrival, and the other order: `seen_in_selected_folders` throughout, same key.
17. A move out of every collected folder: `not_seen_in_selected_folders` after the next complete round, body and PDFs kept, `foundry_mail` updated with a new `updated_at`.
18. Reappearance: back to `seen_in_selected_folders`, one transition each way, same key.
19. A 403 on one folder in the middle of a round, a partial run, and a baseline rebuild after a 410: no status changes.

PDFs:

20. Fixture `m2`'s PDF: stored at its `by-hash` path, mode 600 in folders of 700, `files` and `attachments` agreeing with `expected.json`'s hash.
21. The same bytes attached to messages received on different dates: one file, two links.
22. A file already at a PDF's path with different bytes, made in the test: the run fails for that attachment, the existing file is unchanged.
23. A crash after `pending` and before the write, and after the write and before `saved`: the next run ends with one file, `saved`, no stray temporary file.
24. An attachment list with a continuation: every attachment recorded before the inventory counts as complete. `too_large`: recorded, no file, the message still archived.

The projection, rendering and privacy:

25. `foundry_mail` holds exactly its listed columns, one row per captured message; `updated_at` advances on a status-only change.
26. Rendering: fixture `m1` gives exactly `expected.json`'s text, twice; a text body with `>` lines and an `Original Message` block gives the three labelled parts.
27. Distinctive made-up subjects, addresses, bodies, file names and gateway paths appear in no log line, error or printed output, and no gateway path in any table.
28. Every recorded read-gateway request is a `GET` with `cred` `outlook` and the `Prefer` header, to `/me` or under `/me/messages` or `/me/mailFolders`. Every file-gateway request is an attachment `$value` path.
29. Gateway refusals and Graph errors end the run `partial` or `failed` as specified, save nothing from that answer, and print no part of the address.

Volume:

30. A made-up week of 3,000 messages over two folders, 20% eligible, 30% of those with one PDF, plus a burst of 500 in one hour and one injected retry. Report the time, requests made and rows written. Then an unchanged second pass: zero changes to `messages`, `bodies`, `attachments`, `files`, `work` and `foundry_mail`; only `scans` and delta links may change. The timings measure and do not fail on a number; the second pass's zero changes are required.

## Gates

- root, before and after: `pnpm install --frozen-lockfile`, `pnpm typecheck`, `pnpm lint`, `pnpm test`
- `mail-archive/`: `pnpm install --frozen-lockfile`, `pnpm typecheck`, `pnpm test`

Run `pnpm lint` last, after your final edit.

## Still to be checked by the reviewer

- the suite on PostgreSQL 17, with separate roles: `foundry_reader` refused every table but `foundry_mail`, `analytics_reader` refused `work`, `folder_state` and `classifications`, and concurrent sessions
- the P1B reader on synthetic data in this database, once both tasks exist, including two different messages with byte-identical bodies and a PDF that becomes `saved` between two of P1B's scans
- with the owner's leave, from the archiver's own container: DNS and certificate trust to both gateways, the delegated account behind each (the same mailbox), `IdType="ImmutableId"` through the read gateway, an immutable id through the file gateway, `$expand` of attachments, the delta's paging and `@removed` marks, and call times; printing results only, no content
- on a stack built from this branch, with made-up mail: Foundry's `postgres` kind discovers `foundry_mail` as `foundry_reader`, imports it and follows `updated_at`; Foundry's user `65532` reads the PDFs through the mount
- **the citation proof:** load fixtures `m1` and `m2`, which share a subject and differ in amount, ask for one amount, and follow the citation through the normal authorized path to the exact message, body observation and status. Correct `m1`, then follow the first answer's citation again: it must reach the original body observation. Repeat after a move, a restart and a refreshed load. If the exact message cannot be reached, record capture as passed and exact retrieval as pending; the follow-up is a keyed archive lookup or a small document projection, a task of its own
- a restore: back up the database and the PDF folder, restore into a clean stack, and check a citation, a digest, and a pending PDF finished exactly once

## When you finish

Replace the pull request description with: what you built, each file, the schema beyond the required names, the gate results before and after, the volume measurement, which choices here you think are wrong, and anything not done. Mark the pull request ready for review. Do not merge it.

## Open questions for the owner

1. Which PDFs: every PDF on eligible mail (`eligible`), or none for now?
2. The real collection settings: folders, `since`, the sender list (drafted with the owner's leave from the folder that already holds finance mail), and the protected rules.

## What changed in this brief

Revised on 2026-12-01 after review:

- The account check was forbidden by the request test. `GET /me` is now the first request, binds the archive before any folder, and stops a changed sign-in after one request.
- A message is re-checked against the rules on its detail answer before anything is saved; a 404 is an observation gap.
- Wider settings rebuild baselines.
- A page now commits its work items with its link, and the queue, not the page, spends the fetch budget, so a one-fetch budget loses nothing.
- Status comes only from complete rounds across all collected folders.
- Continuations are checked for host, path and folder; redirects refused.
- PDFs are stored by full hash and never overwrite a different file; the archiver runs as Foundry's user so private modes stay readable; attachment lists follow continuations.
- Rendering labels authored, quoted and uncertain text, against a literal expected output.
- The shared contract now pins the reader's queries, columns and types, and literal fixtures replace prose.
- The citation proof follows the original answer after a correction.
- Tests: 30, up from 23.

Revised again on 2026-12-01 after the second review:

- The owner is Helix's only user, and it is his personal archive: a narrower rule now controls future collection only, and captured mail stays searchable and citable. Test 7 says so.
- Continuations are bound to the collection they continue, so an attachment list's own continuation is followed and another message's is refused. Test 12.
- `isDraft` is in the detail request, so the second check applies the draft rule. Test 6.
- An unchanged second pass must change nothing but run records and delta links. Test 30.
- The quoted and authored split moved into `P1-shared-keys.md`, so P1B attributes figures by the same rule.
