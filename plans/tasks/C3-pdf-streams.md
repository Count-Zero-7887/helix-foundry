# C3. PDF files in the local-files connector

**Status:** waits for C4. **Size:** medium. **Targets:** `release-0.1`. **Order:** do not start until the C4 pull request (sync report) has merged. Both tasks rewrite `walkFeed`, `collect` and `publishFile` in `backend/connector/localfiles.go`, and this task adds its reasons to the counts C4 builds. When C4 has merged, merge `release-0.1` into this branch first. **Brief revised twice** on 2026-11-29 after review, before any work started; see "What changed in this brief" at the end.

## Why

The `local_files` connector takes `.md`, `.markdown` and `.txt` files. Folders of documents also hold PDFs. Foundry can already read a PDF's text: it does so for uploaded PDFs and for the Google kind's `pdfs` stream. This task lets a feed hand its PDFs over the same way, in streams of their own, off unless a feed asks for them.

It only adds to the `local_files` kind. It does not change the sync engine, the document worker that reads a PDF's text, or any other kind.

Not in this task: scanned PDFs with no text (Foundry keeps them and records that they have no text), other file types, and a separate stream for PDFs that a tool generated.

## Read first

- `backend/connector/localfiles.go` as it stands after C4.
- `backend/connector/documents.go`: the `PDF` format, and what `Document.Text` means for it: the file whole, never cut.
- `backend/connector/google.go`: `googlePDFsStream`, the model for a PDF stream's definition.
- `backend/syncer/documents.go`, `Put`: for a PDF stream the bytes need not be UTF-8, a document with zero bytes is refused with an error no retry fixes, and one over `foundry.documents.max_pdf_bytes` is dropped.
- `plans/tasks/C1-local-files-connector.md` and `plans/tasks/C4-sync-report.md`.

## Settings

One new field on a feed:

```json
{ "name": "handbook", "buckets": 1, "pdf_buckets": 1 }
```

- `pdf_buckets`: 0 to 8, default 0.
  - 0: the feed's PDFs are left out, as today.
  - 1: they go to one stream, `<feed>_pdf`.
  - 2 to 8: they are split across `<feed>_pdf_1` to `<feed>_pdf_<n>`, by the file's `id`, the way `buckets` splits text.
- A stored connector has no such field. It reads as 0, so nothing about it changes.
- Like every setting but `allow_empty`, it cannot change after creation. `LocalFilesEdit` compares the whole settings, so check that it covers this field, and test it.

**Do not reserve a new stream name.** C1 accepts a rule `stream` such as `pdf_1`, and a connector stored with one must go on working after this change. What protects a PDF stream is the check C1 already has: every final stream name, across all feeds, must be unique. Add the PDF streams to that check. So a rule `stream` of `pdf_1` is fine on a feed whose `pdf_buckets` is 0 or 1, and is refused, as a clash on `<feed>_pdf_1`, on a feed whose `pdf_buckets` is 2 or more. `pdf` stays refused, as it is today.

## Which PDFs

A file whose name ends in `.pdf`, in any letter case, when its feed's `pdf_buckets` is 1 or more. Every rule about what is left out applies as it does to text: names that start with a dot, links with no target, excluded subfolders, the `only` list.

- **Role.** The first rule whose `match` fits the file's name sets the role, as for text. A rule's `stream` is not used for a PDF: a Markdown stream cannot hold one. PDFs always go to their feed's PDF streams.
- **Tool-made PDFs.** A PDF whose rule is `derived` is left out, whatever `include_derived` says. Mixing them into the same stream as originals would break the rule that tool-made material has streams of its own, and a stream for them is not part of this task.
- **Size.** A PDF larger than the deployment's `foundry.documents.max_pdf_bytes` is left out. Decide this from the file's size in the listing, **before opening it**. A file can grow between the listing and the read, so check the size again on the open file and read at most the limit plus one byte. However a file changes, no more than that is ever held in memory. Pass the limit to the kind beside the cap and the text limit, at both places the catalog is built. Its default is 3 MiB.
- **Not text.** A PDF's bytes never go through the text path: no UTF-8 check, no cutting to the text limit, no header.
- **Zero bytes.** A PDF with zero bytes is left out. The sync engine refuses an empty document with an error no retry fixes, so one such file would stop every sync.
- **Not checked here.** Whether the bytes are a real PDF. Foundry's document worker reads the text later and records a file it cannot read as failed, with its reason. That does not fail the sync.

The `only` list may name a PDF. It is eligible only when its feed's `pdf_buckets` is 1 or more and none of the rules above leaves it out.

The empty-feed rule counts eligible PDFs as files.

## What a PDF becomes

**A row** in `files`, with the same eight columns as a text file. `bytes` is the file's full size and `content_sha256` the digest of its bytes.

**A document:**

| Field        | Value                                                                             |
| ------------ | --------------------------------------------------------------------------------- |
| `ExternalID` | the row's `id`, by the same formula as text                                       |
| `Version`    | `r1.` and the same digest as text: content digest, modification time, role, title |
| `At`         | the file's modification time, cut to the microsecond                              |
| `Title`      | the file name                                                                     |
| `URL`        | empty                                                                             |
| `Text`       | the file's bytes, unchanged. No header                                            |

A PDF cannot carry the three header lines. Its readable source reference is in its row only.

Read it as text is read: its size and modification time must agree before and after the read, or it is read again.

**A PDF that changes between the listing and the read.** If a PDF that was a candidate in the listing is empty, or over the size limit, when it is read, it is left out under that reason. Two cases must fail the sync instead, so that what was imported before is kept: the PDF is named in the `only` list; or leaving it out means nothing of its feed is imported while the feed may not be empty. The second is C4's rule for a feed that turns out empty once its files are read.

Be exact about what a failed pass protects. It does not remove held documents it never offered, and it does not publish its new table snapshot. It can already have published earlier batches of documents, a hundred at a time, and a document replaced in such a batch stays replaced. The next sync converges.

One difference from text, which follows from the engine and is worth a test: when only a PDF's modification time changes, its version changes but its stored bytes do not. The engine then updates the held document in place, with its new time, and does not read its text again.

**Streams:** format `PDF`, attached to `files`. Title `<feed> pdf`, or `<feed> pdf <n>`. Write the description in the manner of `googlePDFsStream`: each PDF of at most the size limit from that feed, stored as the file itself, its text read once page by page; a scan with no text layer, or an encrypted or damaged file, is kept but has no text to read.

The document cap applies to each PDF stream on its own. A stream over the cap fails preflight, as for text.

## The report

C4 counts what is left out, by reason. Add three reasons:

| Reason          | Counted when                                                                | Known without opening files |
| --------------- | --------------------------------------------------------------------------- | --------------------------- |
| `pdf_off`       | a PDF in a feed whose `pdf_buckets` is 0. Today these count as `other_type` | yes                         |
| `pdf_derived`   | a PDF whose rule is `derived`                                               | yes                         |
| `pdf_over_size` | a PDF larger than the size limit                                            | yes, from its size          |

A file whose name ends in `.pdf`, in any letter case, must be recognised as a PDF **before** it can be counted as `other_type`. Otherwise the three reasons are never reached.

The full order, with C4's reasons. An entry counts under the first that fits, and under one only:

`dot_name`, `no_target`, `excluded_subfolder`, `not_regular`, `pdf_off`, `other_type`, `pdf_derived`, `derived_off`, `not_selected`, `empty`, `pdf_over_size`, `not_utf8`

`derived_off` is for text files only. A `derived` PDF is `pdf_derived`, whatever `include_derived` says.

So, where two could fit:

- a PDF over the size limit in a feed whose `pdf_buckets` is 0 is `pdf_off`
- a zero-byte PDF in such a feed is `pdf_off`
- a `derived` PDF that is also over the size limit is `pdf_derived`
- a PDF outside the `only` list that is also over the size limit, or has zero bytes, is `not_selected`
- a zero-byte PDF in a feed that takes PDFs is `empty`

All of these are known from the listing, so the dry run and the sync give every entry the same reason. Add the three reasons to the reason table in `local/README.md`.

## API change

- `backend/pb/proto/helix/foundry/v1/types.proto`: add `int32 pdf_buckets = 4;` to `LocalFilesFeed`, with a comment that says what 0, 1 and 2 to 8 mean.
- `backend/api/connectors.go`: carry the field in both conversions, `sourceFromProto` and `configToProto`.
- Regenerate the committed bindings: `buf generate && buf generate --template buf.internal.gen.yaml` in `backend/`.
- Sync the vendored contract: `pnpm contract:sync`.
- The site. Whichever of the two pull requests, C5 (the site form) or this one, merges second owns the form's side of `pdf_buckets`. If C5 has merged when you start, or merges before you finish: merge `release-0.1` into this branch and build the combined result here. That is `pdfBuckets?: number` on the feed type in `src/shared/wfe.ts`, which is written by hand; a "PDF streams" number field (0 to 8) beside "buckets" in `src/web/areas/data/local-files-form.tsx`, fixed after creation like the rest, with its logic and its final stream names in `local-files.ts`; the mock giving a `<feed>_pdf` set for 1 and `<feed>_pdf_1` and `<feed>_pdf_2` for 2; one line in the guide; and the tests in "If C5 has merged" below. If C5 has not merged when you finish, leave the site alone and say so. C5 then builds it.

## Files you may change

- `backend/connector/localfiles.go`, `backend/connector/localfiles_test.go`
- `backend/syncer/localfiles_test.go`
- `backend/connector/connector.go` (the option that carries the size limit)
- `backend/api/service.go` and `backend/workers/foundry-sync-worker/task.go` (the `WithLocalFiles` calls only)
- `backend/api/connectors.go`, `backend/api/connectors_test.go`
- `backend/connector/documents_test.go` (the `documentKinds` entry for this kind, if its settings need the new field)
- `backend/pb/proto/helix/foundry/v1/types.proto`, and the files the two regeneration commands rewrite
- `contract/`, only as `pnpm contract:sync` rewrites it
- `local/README.md`, the "Source mounts (local files)" section only
- if C5 has merged: `src/shared/wfe.ts`, `src/web/areas/data/local-files.ts`, `src/web/areas/data/local-files-form.tsx`, `src/web/areas/data/connection-guides.tsx`, `mock/routes/data-sources.ts`, `mock/routes/data.ts`, `tests/unit/local-files.test.ts`, `tests/unit/data-mock.test.ts`, `tests/e2e/local/local-files.spec.ts`
- if C5 has merged: `src/web/areas/data/connection-form.tsx`, the two checks that decide whether the form's own problems stop Test and Save, and nothing else in that file (added at review, see the end)

Name every generated file that changed. If you need another file, stop and say so in the pull request.

## Tests

All on made-up files in a temporary folder. For a PDF, write a few made-up bytes that begin with `%PDF-1.4` from the test itself; no fixture file from anywhere else. Each test must fail without your change. Tests 1 to 4 run twice: with the stand-in writers, and through the real sync engine.

1. A feed with `pdf_buckets` 1 that holds one text file and one PDF: the PDF has a row, and one document in `<feed>_pdf` whose stored bytes are the file's bytes exactly, with no header. The text file is where it was. A second sync writes every row, offers every document, and stores nothing again.
2. An edit to the PDF: one `Put`, the same `id`, the new bytes stored.
3. Only the PDF's modification time moves, by one second: one `Put`, the same `content_sha256`, the new time in the row and in the stored `At`. Through the engine: the held document keeps its store id, which shows it was updated in place and not replaced.
4. A rename: a new `id`. Through the engine the old document is removed at the end of that full read.
5. `pdf_buckets` 0: a PDF in the feed has no row and no document, and counts as `pdf_off`. This is what a connector made before this change does.
6. `pdf_buckets` 2: two stream definitions, `<feed>_pdf_1` and `<feed>_pdf_2`. Each PDF lands in the same one on every sync.
7. Size: with the limit set small for the test, a PDF over it has no row and no document and counts as `pdf_over_size`. It is never opened: C4 adds an `Open` hook to `LocalFilesOptions`, and the hook must not see that file's path. Do not rely on the file's mode for this; a privileged runner can open a file of mode 0. A PDF exactly at the limit is imported.
8. Zero bytes: a PDF with zero bytes has no row and no document, counts as `empty`, and the sync succeeds. Through the engine, the syncs after it succeed too.
9. A `derived` rule that matches a PDF: no row, no document, `pdf_derived`, with `include_derived` false and with it true.
10. A rule with a `stream` that matches both a text file and a PDF: the text file goes to `<feed>_<stream>`, the PDF goes to `<feed>_pdf`, and the PDF's row has the rule's role.
11. Bytes that are not UTF-8 are fine in a PDF: it is imported.
12. Cap: with the cap set small, a PDF stream over it fails preflight with zero row writes and zero `Want` or `Put` calls. The text streams being under the cap does not help it.
13. `only`: a list that names one PDF imports that PDF alone. Naming a PDF in a feed whose `pdf_buckets` is 0 fails preflight. So does naming one over the size limit.
14. Empty-feed rule: a feed whose only eligible file is a PDF is not empty.
15. Settings: `pdf_buckets` of -1 and of 9 are refused in `Prepare`. A rule `stream` of `pdf_1` is accepted on a feed whose `pdf_buckets` is 0, and on one where it is 1. It is refused, as a clash on the final name, on a feed whose `pdf_buckets` is 2. Two feeds whose final names collide through a PDF stream are refused.
16. Through the API: create a connector with `pdf_buckets` 1, read it back, and get the same settings. Changing `pdf_buckets` afterwards is refused with the `allow_empty` message.
17. The dry run in the test call counts `pdf_off`, `pdf_derived` and `pdf_over_size` without opening any file.
18. Privacy: a PDF with a distinctive made-up name in each left-out reason. No log line and no warning holds any of those names.
19. A connector from before this change. Take stored settings with a rule `stream` of `pdf_1` and no `pdf_buckets` field: `Prepare` returns them unchanged, a sync gives the same rows and the same stream names as before this change, and through the API an edit that changes only `allow_empty` is accepted.
20. A PDF that changes between the listing and the read. Through the real sync engine, with an `only` list that names one PDF and that PDF already held: use the `Open` hook to make the file grow past the limit after the listing and before its read. The sync fails. The held PDF, which the pass never offered, is still there, and the table still holds its rows from before. Put the file back and sync again: one document, nothing duplicated. Repeat with the file becoming empty.
21. The same change without an `only` list, in a feed that holds one other file: the PDF is left out under its reason, the sync succeeds, and its held document is removed at the end of that full read. With no other file in the feed and `allow_empty` false, the sync fails and the held document stays.
22. Memory is bounded: with the limit set small, a PDF made to grow to many times the limit during its read never has more than the limit plus one byte read from it. Show it by wrapping the handle the `Open` hook returns and counting the bytes read.
23. Which reason, in a feed that takes no PDFs. One feed whose `pdf_buckets` is 0 holds one text file, so its sync can finish, a PDF over the size limit, and a zero-byte PDF. Both PDFs are `pdf_off`.
24. Which reason, in a feed that takes PDFs and has no `only` list. It holds one valid PDF, so its sync can finish, a `derived` PDF over the size limit (`pdf_derived`, with `include_derived` false and with it true), a zero-byte PDF (`empty`), and a plain PDF over the size limit (`pdf_over_size`).
25. Which reason, with an `only` list that names one valid PDF. The feed also holds a PDF over the size limit and a zero-byte PDF, neither on the list: both are `not_selected`. Then, as a second case, put the zero-byte PDF on the list instead. It is not eligible, so the dry run returns the "a sync would stop" line for it, and the sync fails in preflight with zero rows and zero offers. A failed pass writes only its `local files pass` line, so there are no per-feed counts to compare in this case.

In tests 23 to 25, wherever the sync finishes, run the dry run and then the sync on the same unchanged files: both give every reason the same count.

26. Every existing `LocalFiles` test still passes unchanged.

**If C5 has merged**, also:

27. A connector created through the form's logic with `pdfBuckets` 2 on a feed: the config sent holds it, and the mock gives that feed both PDF sets.
28. An edit that changes only `allowEmpty` sends `pdfBuckets` back unchanged.
29. Problems: `pdfBuckets` below 0 and above 8, and a rule `stream` of `pdf_1` on a feed whose `pdfBuckets` is 2.
30. In the browser spec: with a feed named and "PDF streams" set to `9`, Test shows the form's own message under that field and sends no test call. The same with `two`. Then with `2`, Test goes through. And with `9`, "Connect and sync" creates nothing.

## Rules

- Add, do not alter. A connector with no `pdf_buckets` behaves exactly as it does today, except that its PDFs are counted as `pdf_off` in place of `other_type`. Nothing in the sync engine, in another kind, or in drafting, loading, matching or asking changes.
- Do not run Docker. Do not call any outside service.
- This repository is public. No secret, real name, host name, address, private file path or text from anyone's data, anywhere: code, tests, fixtures, comments, commits, this pull request.
- Do not rebase onto `main` and do not merge `main`. No force-push.

## Gates

Run them before and after, and report the results as they are:

- root: `pnpm install --frozen-lockfile`, `pnpm typecheck`, `pnpm lint`, `pnpm test`
- `backend/`: `go build ./...`, `go vet ./...`, `go test -run LocalFiles ./connector/ ./syncer/`, `go test ./api/...`

Not yours to run: the rest of `go test ./connector/...` and `go test ./syncer/...` need test databases you cannot start. Report them as awaiting their test service. Do not skip, edit or work around those tests.

Measure the baseline yourself on `release-0.1` as it stands when you start, after C4 has merged, where the Docker Compose command is installed. Before C4, at `e346f246`, it was: `pnpm test` 4,494 pass; `go build`, `go vet` and `go test ./api/...` pass; 23 `LocalFiles` tests pass.

## Still to be checked by a reviewer

These need a running stack and are not yours to do:

- on mounted made-up folders, a small real PDF with a text layer is imported and Foundry's document worker reads its text. The import and the worker's read are two results, recorded apart
- a file named `.pdf` that is damaged, is not a PDF, or has no text layer is stored, is recorded by the document worker as `unsupported`, and does not fail the sync
- a PDF under the size limit but over the worker's page limit or text limit is stored and recorded as `too_large`
- a PDF over the size limit is left out and the log shows the count, with no file name
- a restart followed by a full sync leaves every PDF in place with nothing replaced
- both database-backed suites pass

## When you finish

Replace the pull request description with: what you built, each file you changed (generated ones named), the gate results before and after, whether C5 had merged and so whether you built the site's part, which choices in this brief you think are wrong and why, and anything you did not do. Then mark the pull request ready for review. Do not merge it.

## What changed in this brief

Revised on 2026-11-29 after review, before any work started:

- It reserved the stream name `pdf_` followed by a number. C1 already accepts that name, so a stored connector that uses it would have stopped syncing after the upgrade. The existing check on final names does the job instead.
- The size was checked once, from the listing. A file can grow before it is read. The size is now checked again on the open file and the read is bounded.
- It did not say what happens when a PDF changes mid-pass and that undoes the `only` list or empties its feed. Those two cases now fail the sync, so the last good import is kept.
- A file of mode 0 does not prove a file was never opened under a privileged runner. The test uses the `Open` hook C4 adds.
- The three PDF reasons were placed after `other_type`, where a PDF would never reach them. The full order is written out, with the cases where two reasons could fit.
- The site's part was done here only if C5 had merged first, and C5 assumed it would be done later. Whichever merges second now does it.
- The reviewer's checks name what the document worker records for a PDF it cannot read.

Second revision, 2026-11-29:

- It said a failed sync removes nothing. A batch of documents can already have been published before a later file fails. The brief now says exactly what a failed pass protects.
- `derived_off` came before `pdf_derived` in the order, so a tool-made PDF could never count as `pdf_derived` with `include_derived` false, which test 9 requires. `derived_off` is for text only.
- Test 23 asked for results that could not all happen in one feed. It is now three tests, each with a file that lets its sync finish.
- The bounded-read test counts bytes through the handle the hook returns.

Third revision, 2026-11-29, one clarification:

- Tests 23 to 25 compared the dry run's counts with the sync's in every case. In test 25's second case the sync fails in preflight and writes no per-feed counts. The comparison now applies only where the sync finishes, and that case asserts the warning line and the failed pass.

Fourth revision, 2026-11-29, at review of `be99fabd`:

- The form's checks before Test and Save live in `src/web/areas/data/connection-form.tsx`, which this brief did not allow. They list the fields that stop a Test or a Save one by one, and "PDF streams" is not on the list. So a wrong entry there is never caught by the form: `two` is sent as 0 and the connector is created with PDFs off, which cannot be changed afterwards. That file is now allowed, for those two checks only, and test 30 is added.
