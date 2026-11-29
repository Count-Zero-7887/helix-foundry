# C4. Sync report: what was left out, and why

**Status:** ready to start. **Size:** medium. **Targets:** `release-0.1`. **Order:** runs alongside C5. C3 starts only after this task has merged, because both rewrite the same functions. **Brief revised** on 2026-11-29 after review, before any work started; see "What changed in this brief" at the end.

## Why

The `local_files` connector leaves some files out on purpose: other file types, names that start with a dot, links with no target, text that is not UTF-8. Today the only trace is one number per feed in one log line.

Before a person points this connector at a real folder they need two answers, per feed:

- how many files are candidates for import
- how many are left out, and for which reason

They need the first answer **before** anything is imported, and both answers after every pass, including a pass that failed.

This task adds the counts. It changes what a sync does in two places only, both named below: a file with zero bytes, and a feed that turns out empty once its files are read.

Not in this task: any change to the API contract or to the sync engine, a report inside the site beyond what the form already shows, and PDFs (C3 adds its own reasons to what you build here).

## Read first

- `backend/connector/localfiles.go`: `walkFeed`, `collect`, `publishFile`, `SyncPass`, `Discover`. The one `skipped` count is what you replace.
- `backend/connector/connector.go`: `Discovery.Warnings`, `Source.ForSync`, `Source.ConnectorID`, and `LocalFilesOptions`.
- `backend/api/connectors.go`, `testSource`: the test call runs `Prepare` and then `Discover`. `Discovery.Warnings` already goes out in its response, and the site's connection form already lists them under "Warnings".
- `backend/syncer/documents.go`, `Put`: the text limit is applied to the **rendered** text, which is the three header lines, a blank line, and the kept text.
- `backend/syncer/syncer.go`: the engine publishes the table's snapshot after the connector's pass returns. A pass that ended well can still be followed by a failed publish.
- `plans/tasks/C1-local-files-connector.md`, "What is left out", "Never an empty success" and "Logs".

## Part 1. Count by reason

Replace the single per-feed count with counts by reason. The reason names are fixed. They appear in logs, in warnings and in the README, so spell them exactly:

| Reason               | An entry is counted here when                                                                         | Known without reading a file |
| -------------------- | ----------------------------------------------------------------------------------------------------- | ---------------------------- |
| `dot_name`           | its name starts with a dot. A dot folder counts once; what is inside it is not listed                 | yes                          |
| `no_target`          | it is a link whose target is missing                                                                  | yes                          |
| `excluded_subfolder` | it is a subfolder the deployment excludes from this feed. It counts once, however many files it holds | yes                          |
| `not_regular`        | it is neither a regular file nor a folder                                                             | yes                          |
| `other_type`         | it is a regular file whose extension is not taken                                                     | yes                          |
| `derived_off`        | its role rule is `derived` while `include_derived` is false                                           | yes                          |
| `not_selected`       | the connector has a non-empty `only` list and the file is not on it                                   | yes                          |
| `empty`              | it has zero bytes                                                                                     | yes, from its size           |
| `not_utf8`           | its kept text is not valid UTF-8                                                                      | no, only when it is read     |

The marker `.foundry-source` at a feed's root is never counted.

Apply the reasons in the order of the table. An entry is counted under the first one that fits, and under one only. A dry run and a sync must give an entry the same reason.

Four more numbers per feed. Keep them apart; they answer different questions:

- `candidates`: files that pass every rule that needs no reading. This is the number preflight checks against the empty-feed rule.
- `rows`: rows written in this pass.
- `offered`: documents offered to the engine with `Want`, changed or not. On a repeat sync where nothing changed this equals `rows`, and nothing is stored again.
- `truncated`: documents whose rendered text is longer than the text limit, so the engine stores them cut. Count on the rendered bytes: the three header lines, the blank line and the kept text. A file a little under the limit goes over it once the header is added.

### Two changes to what a sync does

**A file with zero bytes is left out**, reason `empty`: no row, no `Want`, no `Put`. Today it becomes a document that holds only the three header lines. Because its size is known from the listing, it is not a candidate, and a feed whose only files are empty is an empty feed for the empty-feed rule.

**A feed that turns out empty once its files are read fails the sync.** If every candidate of a feed is left out during reading (`not_utf8`), and the feed may not be empty (`allow_empty` is false, or the marker is missing), return the same error as an empty feed. Today such a sync succeeds with nothing for that feed, and the engine then removes every document it held from it. Rows and documents already written for earlier feeds in the pass stay, as in any failed pass; the next sync converges.

## Part 2. The marker check

`walkFeed` reads the whole marker file today. Make it a bounded check, used the same way by a sync and by a dry run: the marker counts when `.foundry-source` at the feed's root is a regular file that can be opened for reading. Open it and close it. Do not read its contents.

## Part 3. The log lines of a pass

Give every pass an `attempt` value: a short random id made once at the start of `SyncPass`. Every line below carries it, with `connector` (the connector's id from `Source.ConnectorID`), so the lines of one pass can be found together. Remove the old `local files left files out` line.

**A pass that ends well** writes, at `Info`:

- one line per feed, message `local files scan`: `feed`, `candidates`, `rows`, `offered`, `left_out` (the total), `truncated`, and one attribute per reason whose count is not zero, named `left_out_<reason>`
- one line per stream, message `local files stream`: `stream`, `offered`, `cap`
- one closing line, message `local files pass`: `complete` true, `stage` `done`, and the pass's total `rows` and `offered`

Order them by the feeds' order in the settings, then by stream name, then the closing line.

**A pass that fails** writes one line, message `local files pass`, at `Warn`: `complete` false, `stage` (`preflight` when nothing was written, `read` when the failure came while files were being read), `feed` when the failure belongs to one feed, and the `rows` and `offered` reached before it stopped. It carries no message text: the sync worker already logs the failure with its words.

No line may hold a file's content, name or path. Feed names, stream names, the two ids and numbers only.

These lines describe the connector's pass and nothing after it. The engine publishes the snapshot once the pass returns, and that step can still fail. The final result of a sync is in the connector's sync record. Say this in the README part below.

## Part 4. A dry run in the test call

The test call runs `Prepare` and then `Discover` with `ForSync` false. Make that a dry run. It lists every feed exactly as a sync would, reads no source file's contents, writes nothing, and puts its findings in `Discovery.Warnings`:

- one line per feed, in the settings' order:
  `feed <name>: <candidates> candidate files, <n> left out (<count> <reason>, <count> <reason>)`
  List the reasons in the table's order and leave out those that are zero. With nothing left out, end the line after `0 left out`.
- one line for each thing that would stop a sync right now, using the sync's own message:
  `feed <name>: a sync would stop: <message>`
  This covers a missing `only` file, an `only` file that is not eligible, a feed with no candidates (with and without `allow_empty` and the marker), and a stream over the cap.

Say "candidate files", not "files to import". The dry run cannot know which candidates will turn out not to be UTF-8, so it must not promise an import.

The test call still succeeds in those cases. A connector may be created while a folder is empty; its sync then fails, as it does today.

A failure that already fails `Prepare` or `Discover` today stays a failure: a missing sources folder, a missing feed folder, a path that leaves its folder, a folder that cannot be listed.

"Reads no source file's contents" covers both steps, `Prepare` and `Discover`. The only file either may open is the marker, under Part 2's rule. The dry run leaves `not_utf8`, `rows`, `offered` and `truncated` out of its lines. It must not print them as zero.

When `ForSync` is true, `Discover` returns no warnings and does no more work than it does today.

### A hook to prove it

Add an `Open` function to `LocalFilesOptions`. Nil means `os.Open`. Every open of a source file or a marker goes through it. A test wraps it to record which paths were opened, in the connector's own tests and in the API test, where the option is already set with `WithLocalFiles`.

## Part 5. Say it in the README

In the "Source mounts (local files)" section of `local/README.md`, add a short part named "What a sync leaves out":

- the reason table, in plain words
- where to read the counts before importing: the Warnings list when a connection is tested. They are candidates; text that is not UTF-8 shows only after a sync
- where to read them after a pass: `docker compose logs foundry`, the lines `local files scan`, `local files stream` and `local files pass`, tied together by `attempt`
- that these lines describe the connector's pass, and the sync's final result is the connector's sync record

## Files you may change

- `backend/connector/localfiles.go`
- `backend/connector/localfiles_test.go`
- `backend/connector/connector.go` (`LocalFilesOptions` only)
- `backend/syncer/localfiles_test.go`
- `backend/api/connectors_test.go` (the `TestLocalFilesConnectorAPI` test and helpers beside it only)
- `local/README.md`, the "Source mounts (local files)" section only

No proto change, no generated file, no contract file. If you need another file, stop and say so in the pull request.

## Tests

All on made-up files in a temporary folder, with made-up names. Each must fail without your change.

**Counts**

1. One feed that holds one of each: a taken file, a file of another type, a dot file, a dot folder with two files inside, a link with no target, an excluded subfolder with three files inside, a `derived` file with `include_derived` false, a zero-byte file, a file that is not UTF-8, and a file longer than a small test text limit. After a sync the feed's `local files scan` line has exactly the expected number in every attribute, and no attribute for a reason that is zero. The dot folder and the excluded subfolder each count once.
2. A second connector with a non-empty `only` list: the files outside it are `not_selected`.
3. Order of reasons: a zero-byte file named `.hidden.md` counts as `dot_name`, not `empty`. A `derived` file outside the `only` list counts as `derived_off`.
4. Truncation is counted on the rendered text. With a small test limit: a file whose own bytes are under the limit, but over it once the header is added, counts as `truncated`. A file small enough that header and text fit does not.
5. A repeat sync with nothing changed: `rows` and `offered` both equal `candidates` minus the files left out on reading, and through the stand-in writer nothing is stored again.
6. Stream lines: one feed with one stream gives one `local files stream` line with the right `offered` and `cap`. A feed with two buckets gives two lines, in name order.

**The pass line**

7. A pass that ends well: one `local files pass` line with `complete` true and `stage` `done`. Every line of the pass carries the same `attempt`. Two passes carry different ones.
8. A preflight failure (an empty feed without `allow_empty`): one `local files pass` line with `complete` false, `stage` `preflight`, `rows` 0 and `offered` 0, the feed's name, and no `local files scan` or `local files stream` line.
9. A read failure after a batch has published. Through the real sync engine, start from an existing import of more than a hundred files, change them all, and make one that sorts late unreadable, as C1's partial-batch test does. The pass line has `complete` false, `stage` `read`, and `rows` equal to the rows written before the failure.

**The dry run**

10. `Discover` with `ForSync` false on the feed of test 1 returns the feed line with the same counts as the sync for every reason in the "known without reading" column. The line says `candidate files`. It has no `not_utf8`, and no row is written and no `Want` or `Put` is called.
11. No source file is read. With the `Open` hook recording paths, a feed that holds files and a marker: after `Prepare` and `Discover` the only path opened is the marker. Make one candidate unreadable (mode 0): the dry run still succeeds and counts it.
12. The same through the API: the test call's response carries the feed line in `warnings`, and the hook saw no path but the marker.
13. "A sync would stop" lines, one case each: an empty feed without `allow_empty`, an empty feed with `allow_empty` and no marker, a missing `only` file, an `only` file that is `derived` while `include_derived` is false, and a stream over a small test cap. In each, `Discover` succeeds and the line is exact.
14. `Discover` with `ForSync` true returns no warnings.

**The marker**

15. A marker that is a folder, and a marker that cannot be opened (mode 0), do not count: an empty feed with `allow_empty` still fails. A large marker file counts and is not read: assert through the hook that it was opened, and keep its bytes unchanged.

**Empty files and empty feeds**

16. Zero bytes, another file remains. Through the real sync engine: a held document's file becomes empty while a second file stays. The sync succeeds, the empty file has no row, and its document is removed at the end of that full read.
17. Zero bytes, the last file. Through the real sync engine: the only file of a feed becomes empty, with `allow_empty` false. Preflight fails with zero row writes and zero `Want` or `Put` calls, and the held document is still there.
18. Empty on purpose. Through the real sync engine: with `allow_empty` true and the marker in place, the only file of a feed is deleted. The sync succeeds and the held document is removed.
19. Empty after reading. Through the real sync engine: the only file of a feed becomes not UTF-8, with `allow_empty` false. The sync fails with the empty-feed message, and the held document is still there. With `allow_empty` true and the marker, the same sync succeeds and removes it.

**Privacy and the rest**

20. Give a file in every left-out reason a distinctive made-up name. No log line and no warning holds any of those names.
21. Every existing `LocalFiles` test still passes. Where one asserts the old log message, change the message it looks for and nothing else.

## Rules

- Add, do not alter. Apart from the two changes named in Part 1, the set of rows and documents a sync produces must be exactly what it is today. Nothing in the sync engine, in another kind, or in drafting, loading, matching or asking changes.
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
- the log lines of a real sync hold no file name, and the lines of one sync share one `attempt`
- an unmounted folder leaves a failed `local files pass` line and the last good import untouched
- both database-backed suites pass

## When you finish

Replace the pull request description with: what you built, each file you changed, the gate results before and after, one sample of each log line and each warning line from your tests, which choices in this brief you think are wrong and why, and anything you did not do. Then mark the pull request ready for review. Do not merge it.

## What changed in this brief

Revised on 2026-11-29 after review, before any work started:

- The dry run said "files to import". It cannot know which files will turn out not to be UTF-8, so it now says "candidate files".
- One number stood for several things. Candidates, rows written, documents offered and truncated documents are now counted apart.
- Truncation was not tied to anything. It is counted on the rendered text, header included, which is what the engine cuts.
- A failed pass left no line. It now leaves one, with its stage and what it reached, and every line of a pass carries one `attempt`.
- It did not say that the pass's lines stop before the engine publishes.
- "Opens no file" was not true: the marker is opened, and `Prepare` lists the folders too. The marker check is now bounded and a hook proves the rest.
- The zero-byte test had one outcome. It has three now, and a feed that turns out empty once its files are read fails like any empty feed.
