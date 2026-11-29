# C4. Sync report: what was left out, and why

**Status:** ready to start. **Size:** medium. **Targets:** `release-0.1`. **Order:** runs alongside C5. C3 starts only after this task has merged, because both rewrite the same functions.

## Why

The `local_files` connector leaves some files out on purpose: other file types, names that start with a dot, links with no target, text that is not UTF-8. Today the only trace is one number per feed in one log line.

Before a person points this connector at a real folder they need two answers, per feed:

- how many files would be imported
- how many are left out, and for which reason

They need the first answer **before** anything is imported, and both answers after every sync.

This task adds the counts. It changes what is imported in one place only, named below (a file with zero bytes).

Not in this task: any change to the API contract or to the sync engine, a report inside the site beyond what the form already shows, and PDFs (C3 adds its own reasons to what you build here).

## Read first

- `backend/connector/localfiles.go`: `walkFeed`, `collect`, `publishFile`, `SyncPass`, `Discover`. The one `skipped` count is what you replace.
- `backend/connector/connector.go`: `Discovery.Warnings`, and `Source.ForSync` and `Source.ConnectorID`.
- `backend/api/connectors.go`: `Discovery.Warnings` already goes out in the test call's response (`ConnectorDiscovery.warnings`). The site's connection form already lists them under "Warnings".
- `plans/tasks/C1-local-files-connector.md`, "What is left out" and "Logs".

## Part 1. Count by reason

Replace the single per-feed count with counts by reason. The reason names are fixed. They appear in logs, in warnings and in the README, so spell them exactly:

| Reason               | A file or folder is counted here when                                                                 | Known without opening files |
| -------------------- | ----------------------------------------------------------------------------------------------------- | --------------------------- |
| `dot_name`           | its name starts with a dot. A dot folder counts once; what is inside it is not listed                 | yes                         |
| `no_target`          | it is a link whose target is missing                                                                  | yes                         |
| `excluded_subfolder` | it sits under a subfolder the deployment excludes from this feed. Counts once per entry not descended | yes                         |
| `not_regular`        | it is neither a regular file nor a folder                                                             | yes                         |
| `other_type`         | it is a regular file whose extension is not taken                                                     | yes                         |
| `derived_off`        | its role rule is `derived` while `include_derived` is false                                           | yes                         |
| `not_selected`       | the connector has a non-empty `only` list and the file is not on it                                   | yes                         |
| `empty`              | it has zero bytes                                                                                     | yes, from its size          |
| `not_utf8`           | its kept text is not valid UTF-8                                                                      | no, only when it is read    |

The marker `.foundry-source` at a feed's root is never counted.

Apply the reasons in the order of the table. A file is counted under the first one that fits, and under one only.

Two more numbers per feed:

- `eligible`: files that pass every rule that needs no reading. This is the number preflight already checks against the empty-feed rule.
- `truncated`: files whose text is longer than the text limit and is stored cut. These are imported. Known only when read.

**The one change to what is imported.** A file with zero bytes is left out, reason `empty`: no row, no `Want`, no `Put`. Today it becomes a document that holds only the three header lines. A feed whose only files are empty is an empty feed for the empty-feed rule.

## Part 2. The log lines of a sync

After a sync that reaches the end, write these `Info` lines and remove the old `local files left files out` line:

- one per feed, message `local files scan`, with `connector` (the connector's id from `Source.ConnectorID`), `feed`, `eligible`, `rows` (rows written), `left_out` (the total), `truncated`, and one attribute per reason whose count is not zero, named `left_out_<reason>`
- one per stream, message `local files stream`, with `connector`, `stream`, `documents` (documents offered) and `cap`

Order the lines by the feeds' order in the settings, then by stream name. Write nothing when the sync fails: the failure is already logged with its reason.

No line may hold a file's content, name or path. Feed names, stream names, the connector id and numbers only.

## Part 3. A dry run in the test call

The test call (`TestConnector`, and the same check inside create and update) runs `Discover` with `ForSync` false. Make that a dry run. It lists every feed exactly as a sync would, opens no file, writes nothing, and puts its findings in `Discovery.Warnings`:

- one line per feed, in the settings' order:
  `feed <name>: <eligible> files to import, <n> left out (<count> <reason>, <count> <reason>)`
  List the reasons in the table's order and leave out those that are zero. With nothing left out, end the line after `0 left out`.
- one line for each thing that would stop a sync right now, using the sync's own message:
  `feed <name>: a sync would stop: <message>`
  This covers a missing `only` file, an `only` file that is not eligible, a feed with no eligible files (with and without `allow_empty` and the marker), and a stream over the cap.

The test call still succeeds in those cases. A connector may be created while a folder is empty; its sync then fails, as it does today.

A failure that already fails `Prepare` or `Discover` today stays a failure: a missing sources folder, a missing feed folder, a path that leaves its folder, a folder that cannot be listed.

The dry run cannot know `not_utf8` or `truncated`, because it opens no file. It must not print them as zero. Leave them out of its lines.

When `ForSync` is true, `Discover` returns no warnings and does no more work than it does today.

## Part 4. Say it in the README

In the "Source mounts (local files)" section of `local/README.md`, add a short part named "What a sync leaves out":

- the reason table, in plain words
- where to read the counts before importing: the Warnings list when a connection is tested
- where to read them after a sync: `docker compose logs foundry`, the lines `local files scan` and `local files stream`
- that the dry run opens no file, so text that is not UTF-8 shows only after a sync

## Files you may change

- `backend/connector/localfiles.go`
- `backend/connector/localfiles_test.go`
- `backend/syncer/localfiles_test.go`
- `backend/api/connectors_test.go` (the `TestLocalFilesConnectorAPI` test and helpers beside it only)
- `local/README.md`, the "Source mounts (local files)" section only

No proto change, no generated file, no contract file. If you need another file, stop and say so in the pull request.

## Tests

All on made-up files in a temporary folder, with made-up names. Each must fail without your change.

1. One feed that holds one of each: a taken file, a file of another type, a dot file, a dot folder with two files inside, a link with no target, an excluded subfolder with two files inside, a `derived` file with `include_derived` false, a zero-byte file, a file that is not UTF-8, and a file longer than a small test text limit. After a sync the feed's `local files scan` line has exactly the expected number in every attribute, and no attribute for a reason that is zero.
2. A second connector with a non-empty `only` list: the files outside it are `not_selected`.
3. Order of reasons: a zero-byte file named `.hidden.md` counts as `dot_name`, not `empty`. A `derived` file outside the `only` list counts as `derived_off`.
4. Stream lines: one feed with one stream gives one `local files stream` line with the right `documents` and `cap`. A feed with two buckets gives two lines, in name order.
5. A failed sync (an empty feed without `allow_empty`) writes no `local files scan` and no `local files stream` line.
6. Dry run: `Discover` with `ForSync` false on the feed of test 1 returns the feed line with the same counts as the sync for every reason in the "known without opening" column, and with no `not_utf8` and no `truncated`. It writes no row and calls no `Want` or `Put`.
7. The dry run opens no file: make one eligible file unreadable (mode 0). The dry run still succeeds and counts it as eligible.
8. "A sync would stop" lines, one case each: an empty feed without `allow_empty`, an empty feed with `allow_empty` and no marker, a missing `only` file, an `only` file that is `derived` while `include_derived` is false, and a stream over a small test cap. In each, `Discover` succeeds and the line is exact.
9. `Discover` with `ForSync` true returns no warnings.
10. Zero bytes: an empty file gets no row and no document. Through the real sync engine, a held document whose file becomes empty is removed at the end of that full read, and the sync after it succeeds.
11. Through the API: the test call's response carries the feed line in `warnings`.
12. Privacy: give a file in every left-out reason a distinctive made-up name. No log line and no warning holds any of those names.
13. Every existing `LocalFiles` test still passes. Where one asserts the old log message, change the message it looks for and nothing else.

## Rules

- Add, do not alter. Apart from the zero-byte rule, the set of rows and documents a sync produces must be exactly what it is today. Nothing in the sync engine, in another kind, or in drafting, loading, matching or asking changes.
- Do not run Docker. Do not call any outside service.
- This repository is public. No secret, real name, host name, address, private file path or text from anyone's data, anywhere: code, tests, fixtures, comments, commits, this pull request.
- Do not rebase onto `main` and do not merge `main`. No force-push.

## Gates

Run them before and after, and report the results as they are:

- root: `pnpm install --frozen-lockfile`, `pnpm typecheck`, `pnpm lint`, `pnpm test`
- `backend/`: `go build ./...`, `go vet ./...`, `go test -run LocalFiles ./connector/ ./syncer/`, `go test ./api/...`

Not yours to run: the rest of `go test ./connector/...` and `go test ./syncer/...` need test databases you cannot start. Report them as awaiting their test service. Do not skip, edit or work around those tests.

Baseline, measured on `release-0.1` at `e346f246`, on macOS with Go 1.26.3 and the Docker Compose command installed:

| Check                                             | Result                       |
| ------------------------------------------------- | ---------------------------- |
| `pnpm typecheck`, `pnpm lint`                     | pass                         |
| `pnpm test`                                       | 4,494 pass                   |
| `go build ./...`, `go vet ./...`                  | pass                         |
| `go test ./api/...`                               | pass                         |
| `go test -run LocalFiles ./connector/ ./syncer/`  | 23 pass (19 and 4)           |
| `go test ./connector/...`, `go test ./syncer/...` | pass with the test databases |

Without the Docker Compose command, 27 site tests are skipped and the site count reads 4,467 pass, 27 skipped.

## Still to be checked by a reviewer

These need a running stack and are not yours to do:

- on mounted made-up folders, the test call's warnings match what the first sync then reports
- the log lines of a real sync hold no file name
- both database-backed suites pass

## When you finish

Replace the pull request description with: what you built, each file you changed, the gate results before and after, one sample of each log line and each warning line from your tests, which choices in this brief you think are wrong and why, and anything you did not do. Then mark the pull request ready for review. Do not merge it.
