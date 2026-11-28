# C1. Local-files connector: table and Markdown streams

**Status:** ready to start. **Size:** large. **Targets:** `release-0.1`.

## Why

Foundry has no connector that reads folders on the machine it runs on. This task adds one connector kind, `local_files`, that reads text files from folders mounted read-only into the backend and offers them as documents, with one table row per file.

It only adds a kind. It does not change the sync engine, any existing kind, or how Foundry drafts, loads, matches or answers.

Out of scope here, each its own later task: PDFs, a fuller sync report, the site form for this kind, the Compose mount (task C6), and any non-file source.

## What it reads

Settings, stored with the connector. There is no credential.

```json
{
  "feeds": [
    { "name": "notes", "root": "/sources/notes", "buckets": 1 },
    {
      "name": "meetings",
      "root": "/sources/meetings",
      "buckets": 1,
      "roles": [
        { "role": "transcript", "match": "**/transcript.md" },
        { "role": "summary", "match": "**/summary.md", "derived": true }
      ]
    }
  ],
  "include_derived": false,
  "allow_empty": false,
  "only": []
}
```

- `name`: `^[a-z][a-z0-9_]{0,19}$`, unique. `root`: an absolute path inside the container.
- `buckets`: 1 to 8, default 1. Fixed when the connector is created.
- `roles`: optional. A role name fits `^[a-z][a-z0-9_]{0,19}$`. The first rule whose `match` fits the file's path under the root sets its role. No match means role `unknown`. A rule marked `derived` is for material a tool generated from another file.
- `include_derived`: when false, files whose role rule is `derived` are left out.
- `allow_empty`: see "Never an empty success".
- `only`: optional list of `{ "feed": "...", "path": "..." }`. When set, nothing else is read.

File types taken in this task: `.md`, `.markdown`, `.txt`. Everything else is left out and counted.

When one feed's root is inside another's, a file belongs to the feed with the longest matching root. It appears once.

## What it offers

**One table, `files`**, keyed by one string column, `id`. Columns: `id`, `feed`, `role`, `relative_path`, `bytes`, `modified_at`, `derived`. All come from the listing; none needs the file's content.

**Streams**, all Markdown, attached to `files`. They are built from the settings, as `granola.go` builds its streams:

- `<feed>_text` when the feed has one bucket, else `<feed>_text_1` to `<feed>_text_<n>`
- `<feed>_derived` when `include_derived` is true and the feed has a `derived` rule

A stream name must fit `^[a-z][a-z0-9_]{0,31}$` and never change.

**Each document:**

| Field        | Value                                                                             |
| ------------ | --------------------------------------------------------------------------------- |
| `ExternalID` | the row's `id`: `<feed>.<role>.<hex SHA-256 of feed, a zero byte, relative_path>` |
| `Version`    | `r1.<bytes>.<modified time in nanoseconds>`                                       |
| `At`         | the file's modification time                                                      |
| `Title`      | the file name                                                                     |
| `URL`        | empty                                                                             |
| `Text`       | a short header, a blank line, then the file's bytes unchanged                     |

The header is three lines: `Source: <feed>/<relative_path>`, `Modified: <RFC 3339 time>`, `Role: <role>`. Foundry gives its reader only its own storage address for a document, so the readable source reference has to be in the text.

Why these choices, each checked in `backend/syncer/documents.go`:

- An ID must be 1 to 255 printable ASCII characters with no space, and a version 1 to 128. A violation fails the **whole sync attempt**. A raw path cannot be an ID.
- Versions are compared for equality only. Never put the time of the scan in a version, or a repeat scan would look like an edit.
- The bucket is chosen from the `id`, so a file stays in the same stream on every sync.
- A renamed or moved file is a new document. The old one leaves at the next full read. That is expected.

Read a file's content only when `Want` says yes.

## Never an empty success

A full read that ends normally removes every held document it did not see (`finish` in `backend/syncer/documents.go`). A folder that is not mounted looks like an empty folder. So:

1. List every root's metadata first. Write no row and offer no document until all of this has passed:
   - every root exists, is a directory, and resolves to itself (no symlink out)
   - every file path, after resolving symlinks, is inside its root
   - every `only` entry was found
   - no stream's eligible count is over the effective `MaxPerStream`
   - no feed has zero eligible files, unless `allow_empty` is true
2. On any failure return an error from the sync. Never return success with nothing in it.

Documents publish during the read, 100 at a time. A file that becomes unreadable after the first batch leaves that batch published. That is acceptable as recoverable partial progress: return the error, and the next sync must converge.

## API change

A new kind needs a place in the connector settings, which are a closed list.

- Add `LocalFilesConnectorConfig local_files = 19;` to `ConnectorConfig` in `backend/pb/proto/helix/foundry/v1/types.proto`, with the message for the settings above.
- Add both conversions in `backend/api/connectors.go`: `sourceFromProto` and `configToProto`. It is credential-free; follow how the `events` case returns `secretless`.
- Regenerate the committed bindings: `buf generate && buf generate --template buf.internal.gen.yaml` in `backend/` (see `backend/README.md`).
- Sync the vendored contract: `pnpm contract:sync`.
- Register the kind in `NewCatalog` (`backend/connector/connector.go`) and add `local_files` to the local plan's `kinds` in `backend/cmd/foundry/foundry.yaml`.

## Files you may change

- `backend/connector/localfiles.go` and `backend/connector/localfiles_test.go` (new)
- `backend/connector/connector.go` (registration only)
- `backend/cmd/foundry/foundry.yaml` (the `kinds` list only)
- `backend/pb/proto/helix/foundry/v1/types.proto`, and the files the two regeneration commands rewrite
- `backend/api/connectors.go`, and the API and catalog tests that list kinds
- `contract/` and `src/shared/wfe.ts`, only as `pnpm contract:sync` rewrites them

In your pull request, name every generated file that changed. If you need a file not on this list, stop and say so.

## Tests

All on made-up files in a temporary folder, with a stand-in `DocumentWriter` and `RowWriter`. Each must fail without your change.

1. First sync offers every eligible file. Second sync offers none and reads no file content. Count content reads.
2. An in-place edit offers that one document, with the same `id` and the same stream.
3. A rename gives a new `id`; the old one is not offered.
4. A file under two configured roots appears once, in the feed with the longest root.
5. `include_derived` false leaves `derived` files out of rows and documents. True puts them in `<feed>_derived`.
6. `only` limits the sync to those files. An `only` entry that is missing fails preflight.
7. Each preflight failure, one test each: missing root, root that is a file, a symlink that leaves the root, an over-cap stream, an empty feed without `allow_empty`. Assert **zero** row writes and **zero** `Want` or `Put` calls.
8. A read error after the first published batch returns an error. A following sync converges to the expected rows and documents, with no duplicate.
9. A file with spaces and non-ASCII characters in its path gets a valid `id`.
10. The made-up source folder is byte-for-byte the same after a sync. The connector only reads.
11. Through the API: create a `local_files` connector, read it back, and get the same settings.
12. Settings validation: a bad feed name, a duplicate feed name, a bad role name, a relative root and `buckets` out of range are each refused in `Prepare`.

## Rules

- Add, do not alter. No existing kind changes. Nothing in syncing, drafting, loading, matching or asking changes. If you think one must, stop and say so.
- Do not run Docker. Do not call any outside service.
- This repository is public. No secret, real name, host name, address, private file path or text from anyone's data, anywhere: code, tests, fixtures, comments, commits, this pull request. Feed names in tests are made up, such as `notes` and `meetings`.
- No log line may contain a file's content. Paths in logs are relative to the root.
- Do not rebase onto `main`. Its backend expects a newer ontology-agent contract than any published agent speaks.

## Gates

Run before and after, and report the results as they are:

- root: `pnpm install --frozen-lockfile`, `pnpm typecheck`, `pnpm lint`, `pnpm test`
- `backend/`: `go build ./...`, `go vet ./...`, your new tests by name, and `go test ./api/...`

The rest of `go test ./connector/...` and `go test ./syncer/...` need test databases you cannot start (`compose.test.yaml`). Report them as awaiting their test service. Do not skip, edit or work around those tests. A reviewer runs both suites against the test databases before merge.

Measured on `f5f7a1e7` on macOS before this task: `pnpm typecheck` and `pnpm lint` pass; `pnpm test` has 4,466 passing and 27 skipped; `go build ./...`, `go vet` and `go test ./api/...` pass. Without the test databases, 11 tests in `backend/connector` and `TestSyncerPostgresSnapshot` in `backend/syncer` fail on connection refused.

## When you finish

List what you built, each file you changed (generated ones named), the gate results before and after, which choices in this brief you think are wrong and why, and anything you did not do.
