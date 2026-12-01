# P1A. Finance mail archive, in PostgreSQL

**Status:** written for review. Not ready to start. **Size:** large. **Targets:** `release-0.1`. **Order:** parallel with P1B; both follow `plans/tasks/P1-shared-keys.md`, which is part of this brief.

## Why

The owner's finance work runs through email: invoices, purchase orders, requisitions and remittances, often with the figures in the HTML body or a PDF attachment. Helix must keep that mail as evidence, including after Outlook deletes it or it moves out of the collected folders, and must let an agent find and cite the exact message.

This task builds a program that copies finance mail from Microsoft 365 into a PostgreSQL archive, keeps each body exactly as received, saves PDF attachments to a folder, and publishes one table Foundry reads with its existing `postgres` connector kind. Nothing in Foundry changes.

Not in this task: extracting amounts (P1B); Teams; mail other than finance; any real mail; any change to Foundry, its site or its connectors.

## The shape

```text
read gateway ──► mail-archive ──► PostgreSQL "archive" ──► Foundry (postgres kind, one table)
file gateway ──►      │                                 └─► DuckDB and apps (read-only role)
                      └──► finance-pdfs/ ───────────────────► Foundry (local-files, PDF streams)
```

- **`mail-archive/`**, a new top-level folder: a TypeScript program on Node 24, in the manner of `bee-export/`. Its one runtime dependency is `pg`, pinned.
- **An archive database** in a PostgreSQL service of its own, with a durable volume.
- **A folder of PDFs**, `finance-pdfs/`, which the local-files connector reads through a read-only mount.

## Microsoft 365, through two gateways

The owner runs two n8n workflows that call Microsoft Graph with a saved delegated sign-in. Each is one HTTPS address whose full path is its only lock, so each address is a secret, read from a file and never logged, stored in a row, or printed.

**The read gateway.** `POST` JSON `{"method": "GET", "path": "…", "query": {…}, "headers": {…}, "cred": "outlook"}`. Answer: `{"status": …, "body": …, "headers": {…}}`, where `status` and `body` are Graph's. It allows `GET` under `/me/messages` and `/me/mailFolders` and refuses paths ending in `/$value` or `/content`. It passes only the headers `prefer`, `consistencylevel` and `if-match`. Refusals: `status` 403 with `body.error.code` `blocked_by_gateway`, or 400 with `bad_path` or `bad_query`.

**The file gateway.** `POST` JSON `{"path": "/me/messages/{id}/attachments/{id}/$value"}`. Answer: `{"status": 200, "body": {"contentType", "fileName", "size", "b64"}}`, or an error `status` with `body.error`. It refuses files over 20 MB with `status` 413 and `body.error.code` `too_large`. It forwards no request headers.

Every read-gateway request sends `Prefer: IdType="ImmutableId"`, so message ids survive moves. Whether the file gateway accepts an immutable id in its path is a live check for the reviewer; the client takes the id it is given and needs no change either way.

## What is collected

A settings file, named with `--config`, unknown fields refused:

```json
{
  "enabled": false,
  "folders": ["inbox", "Finance"],
  "since": "2026-01-01",
  "protected": { "senders": ["@example-regulator.example.com"], "sender_contains": ["legal", "compliance"], "subject_contains": ["regulator"] },
  "include": { "senders": ["billing@vendor.example.com"], "folders": ["Finance"], "subject_contains": ["invoice", "purchase order", "requisition"], "sender_contains": ["erp"] },
  "pdfs": "eligible",
  "archive_dsn_file": "/run/secrets/archive-writer-dsn",
  "read_gateway_file": "/run/secrets/m365-read-gateway",
  "file_gateway_file": "/run/secrets/m365-file-gateway",
  "pdf_dir": "/finance-pdfs"
}
```

- `folders`: well-known names (`inbox`, `sentitems`, `archive`) or display names of folders directly under the mailbox root. Each resolves to one folder id; zero or several matches stop the run.
- `since`: a UTC date; mail received before it is not this archive's.
- **Order of rules.** For each listed message: drafts are skipped; then **protected** rules: a match makes the message ineligible, whatever else matches; then **include** rules: any match makes it eligible. Everything else is ineligible. Matching is case-insensitive; `senders` entries starting with `@` match a domain suffix, others match the whole address.
- **Classify on metadata first.** Listing asks only for `id,from,subject,receivedDateTime,isDraft,hasAttachments,parentFolderId`. The body, attachment list and attachment bytes are fetched only for eligible messages. An ineligible message leaves no body, no attachment and no projected row; only its id may be kept, to recognise it again.
- `pdfs`: `eligible` fetches every non-inline attachment of an eligible message whose content type is `application/pdf` or whose name ends in `.pdf`; `none` fetches none. Other attachments are recorded as metadata only.
- `enabled`: as in `bee-export`, off by default; off starts nothing and changes nothing.

The real settings, with real addresses, live only on the owner's machine. This repository holds the example above, with made-up values.

## Reading

**Per folder, a delta.** Each collected folder has its own Graph delta: `GET /me/mailFolders/{id}/messages/delta`, with the `$select` above and `Prefer: IdType="ImmutableId", odata.maxpagesize=50`. The first run of a folder is its baseline: page through to the `@odata.deltaLink`. Later runs start from the saved delta link. `since` is applied in the archiver to `receivedDateTime`; Graph's delta takes no other filter.

**For each eligible message seen for the first time or changed,** `GET /me/messages/{id}` with `$select=id,internetMessageId,conversationId,subject,from,toRecipients,ccRecipients,sentDateTime,receivedDateTime,lastModifiedDateTime,body,uniqueBody,hasAttachments,webLink` and `$expand=attachments($select=id,name,contentType,size,isInline)`.

**Removals.** A delta answer can mark an id `@removed`. Graph uses the same mark for a deletion and a move out of that folder, so it is recorded only as "no longer in this folder".

**Commit order.** For each page: write its observations and any pending attachment work in one transaction, and only then save the folder's next link. A crash anywhere replays at most that page, and replay changes nothing it already wrote.

**An expired delta** (Graph `410` or a sync reset) discards that folder's link and rebuilds its baseline. Until the baseline finishes, that folder's absence statements are frozen as they were.

## Status

Every message carries one status, derived from folder membership across all collected folders:

- `seen_in_selected_folders`: the last complete observation found it in at least one collected folder.
- `not_seen_in_selected_folders`: a previously seen message that every collected folder's latest complete observation lacks.

`deleted_at_source` is never set: nothing this task reads can tell a deletion from a move. A transition is recorded with the time Helix observed it, apart from any time Outlook gave. A run that is partial, refused or still rebuilding a baseline changes no status. A message that reappears returns to `seen_in_selected_folders` under the same `message_key`. Changing `folders` or the rules is recorded as a coverage change, with the time; it changes no status by itself.

## The database

PostgreSQL 17. One schema, `archive`. Write the DDL as numbered SQL files in `mail-archive/sql/`, applied in order and recorded in a table of applied files. Names below are required; types and extra columns are the builder's, and the pull request lists them.

| Table | One row per | Holds |
|---|---|---|
| `messages` | message | `message_key` (primary key), account key, immutable id, internet message id, conversation id, subject, sender, recipients, sent, received and modified times, `status`, first and last seen, absence first observed, current `body_revision` |
| `bodies` | body revision | `body_revision` and `message_key` (key together), content type, the `body` string exactly as received, the `uniqueBody` string when given, first seen |
| `memberships` | message and folder | which collected folder last held it, and when it was last seen and last removed there |
| `attachments` | attachment | `attachment_key`, `message_key`, name, content type, size, inline flag, and the file outcome: `saved` with path and `file_sha256`, `too_large`, `refused`, `failed`, `skipped`, or `pending` |
| `folder_state` | collected folder | folder id, delta link, baseline state, last complete observation |
| `status_changes` | transition | message, from, to, observed time, scan |
| `scans` | run | start, end, outcome, counts |
| `coverage_changes` | settings change | time, what changed |
| `foundry_mail` | message | the projection Foundry reads, below |

**`foundry_mail`**, a base table (Foundry's `postgres` kind discovers base tables only, not views): `message_key` (primary key), subject, sender, received time, folders as text, `status`, last seen, absence first observed, `body_revision`, a plain-text rendering of the body, PDF file names and `file_sha256` values as text, and `updated_at`, which advances whenever any of these change, status-only changes included. It holds nothing else: no gateway address, delta link or raw HTML.

**Roles.** `archive_writer` owns the schema and is the only role the archiver uses. `foundry_reader` may only `SELECT` on `foundry_mail`. `analytics_reader` may `SELECT` on every table except `folder_state`. Create them in an init script under `local/archive/`.

**Plain-text rendering.** HTML is converted without a model: block elements end lines, table cells are separated by ` | ` and rows by a line, links keep their text and address, scripts, styles and comments are dropped. Converting the same body twice gives the same text.

## PDFs

For each attachment to fetch: call the file gateway; decode; compute `file_sha256`; write to `<pdf_dir>/<yyyy>/<mm>/<yyyy-mm-dd>_<sender domain>_<first 8 of file_sha256>.pdf` (dates from `receivedDateTime`, UTC) through a temporary file and a rename; then mark the attachment `saved` with path and hash. The same bytes from two messages are one file, linked from both. A file already at its path with the right hash is not written again. `too_large` and refused answers are recorded, never retried in a loop. Work recorded `pending` before a crash is finished, once, by the next run. Files are mode 600 in folders of mode 700, as `bee-export` makes them.

A saved PDF larger than Foundry's configured PDF limit is archived and reported as "archived, not searchable"; it is not an error.

## Running it

- `mail-archive run --config <file>`, `check --config <file>` (writes nothing; reports what a run would collect, by rule, in counts and ids), and `migrate --config <file>` (applies the SQL files).
- A lock so two runs never overlap, as in `bee-export`.
- Budgets: pages per folder and fetches per run, settings with defaults; reaching one ends the run partial, never failed.
- Retries: Graph `429` and `503` wait for `retryAfter`, at most 60 seconds a run, as C7's brief set out.
- What may be printed: counts, folder names from settings, ids, `message_key` values, outcomes. Never a subject, address, body, file name or gateway address.

## Compose

`local/compose.archive.yaml`, an override file in the manner of `local/compose.sources.example.yaml`:

- `archive-db`: the same pinned `postgres:17.11-alpine` image as `acme-db`, a named volume, the role script from `local/archive/`, no published port, a health check.
- `mail-archive`: built from `mail-archive/`, on the stack's network, the settings file and three secrets mounted read-only, and `finance-pdfs` mounted read-write. It runs once and exits; scheduling is the operator's.
- The finance PDFs folder mounted read-only into Foundry's source base as a feed.

Do not run it. The reviewer does.

## Files you may change

- new: everything under `mail-archive/` and `local/archive/`; `local/compose.archive.yaml`; `.github/workflows/mail-archive.yml`, modelled on `bee-export.yml`
- `local/README.md`: one section, "Finance mail archive (off by default)"

Nothing under `backend/`, `src/`, `contract/`, `agent-host/` or `bee-export/`.

## Tests

Against a stand-in read gateway and a stand-in file gateway (local HTTPS servers behaving as described above, recording every request), and a PostgreSQL. The builder may not run Docker: use PGlite served over the PostgreSQL wire protocol (`@electric-sql/pglite` with `@electric-sql/pglite-socket`, dev dependencies, pinned), so the code under test uses the same `pg` client it uses in production. The reviewer runs the suite again against `postgres:17.11-alpine`. All mail is made up; the shared fixtures in `P1-shared-keys.md` are among it.

Collection:

1. Off: no request, no write.
2. Settings: an unknown field, a `since` that is not a date, a folder name matching no folder and one matching two, each refused before any message request.
3. Rule order: a protected sender with "invoice" in the subject; an included sender; an ordinary message matching nothing; a draft. Only the included one gets a body, attachments and a `foundry_mail` row. For the protected one, no body is requested, no attachment fetched, nothing saved but its id.
4. Metadata first: listings carry exactly the `$select` above; bodies are requested only for eligible ids.

Reading and recovery:

5. Baseline then delta: a folder's first run pages to its delta link; the next run starts from it and asks for nothing already seen.
6. Commit order: a crash injected after a page's transaction and before its link is saved; the next run replays that page and the tables are byte for byte as after one run.
7. An expired delta: the folder rebuilds its baseline and changes no status until it finishes.
8. An edit: the same message with a new body gives a second `bodies` row; `messages` points to the new revision; the old one still reads back exactly.

Status:

9. A move from `inbox` to `Finance`, removal reported first, then arrival; and the other order. Status stays `seen_in_selected_folders` throughout, same `message_key`.
10. A move out of every collected folder: after each folder's next complete observation, `not_seen_in_selected_folders`, the body and PDFs kept, `foundry_mail` updated with the status and a new `updated_at`.
11. Reappearance: back to `seen_in_selected_folders`, one transition each way, same key.
12. A partial run and a refused folder (Graph 403): no status changes.

PDFs:

13. One eligible message with two PDFs and one image: two files written with the right path, mode and hash; the image recorded as metadata only.
14. The same PDF bytes on two messages: one file, two links.
15. `too_large`: recorded, no file, the message still archived, reported in the counts.
16. A crash after the database records `pending` and before the file is written, and one after the file is written and before `saved`: the next run ends with one file, the right hash, `saved`, no stray temporary file.

The projection and roles:

17. `foundry_mail` holds exactly its listed columns, one row per eligible message, and its `updated_at` advances on a status-only change.
18. `foundry_reader` can read `foundry_mail` and is refused every other table.
19. Plain-text rendering of the shared fixtures' HTML is exactly as specified, the same on a second rendering.

Privacy and gateways:

20. Distinctive made-up subjects, addresses, bodies, file names and gateway paths: none appears in any log line, error or printed output, nor any gateway path in any table.
21. Every recorded read-gateway request is a `GET`, with `cred` `outlook`, the `Prefer` header, and a path under `/me/messages` or `/me/mailFolders`. Every file-gateway request is an attachment `$value` path.
22. Gateway refusals and Graph errors: each ends the run partial or failed as specified, writes nothing from that answer, and prints no part of the address.

Volume:

23. A made-up week at 3,000 messages across two folders, 20% eligible, 30% of those with one PDF, plus a burst of 500 in one hour and one injected retry. Report the run's time, requests made, rows written, and that a second run makes no writes. This measures; it does not fail on a number.

## Gates

- root, before and after: `pnpm install --frozen-lockfile`, `pnpm typecheck`, `pnpm lint`, `pnpm test`
- `mail-archive/`: `pnpm install --frozen-lockfile`, `pnpm typecheck`, `pnpm test`

Run `pnpm lint` last, after your final edit.

## Still to be checked by the reviewer

- the suite against `postgres:17.11-alpine`
- with the owner's leave, from the archiver's own container: DNS and certificate trust to both gateways, the delegated account, `IdType="ImmutableId"` through the read gateway, an immutable id through the file gateway, `$expand` of attachment metadata, the delta's paging and `@removed` marks, and call times; printing results only, no content
- on a stack built from this branch, with made-up mail: Foundry's `postgres` kind discovers `foundry_mail` as `foundry_reader`, imports it, and follows `updated_at`; local-files reads the PDFs
- **the citation proof:** load the two fixture messages with the same subject and different amounts, ask for one amount, and follow the citation through the normal authorized path to the exact message, body revision and status. Repeat after an edit, a move, a restart and a refreshed load. If the exact message cannot be reached, the follow-up is a keyed archive lookup or a small document projection, a task of its own
- a restore: back up the database and the PDFs, restore into a clean stack, and check a citation, a digest, and a pending PDF finished exactly once

## When you finish

Replace the pull request description with: what you built, each file, the schema you chose beyond the required names, the gate results before and after, the volume measurement, which choices here you think are wrong, and anything not done. Mark the pull request ready for review. Do not merge it.

## Open questions for the owner

1. Which PDFs: every PDF on eligible mail (`eligible`), or none for now?
2. The real collection settings: folders, `since`, the sender list (drafted with the owner's leave from the folder that already holds finance mail), and the protected rules.
