# C3. PDF files in the local-files connector

**Status:** waits for C4. **Size:** medium. **Targets:** `release-0.1`. **Order:** do not start until the C4 pull request (sync report) has merged. Both tasks rewrite `walkFeed`, `collect` and `publishFile` in `backend/connector/localfiles.go`, and this task adds its reasons to the counts C4 builds. When C4 has merged, merge `release-0.1` into this branch first.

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

Stream names: a rule's `stream` may no longer be `pdf_` followed by a number. `pdf` is already refused. The check that compares every final stream name across all feeds covers the new streams too.

## Which PDFs

A file whose name ends in `.pdf`, in any letter case, when its feed's `pdf_buckets` is 1 or more. Every rule about what is left out applies as it does to text: names that start with a dot, links with no target, excluded subfolders, the `only` list.

- **Role.** The first rule whose `match` fits the file's name sets the role, as for text. A rule's `stream` is not used for a PDF: a Markdown stream cannot hold one. PDFs always go to their feed's PDF streams.
- **Tool-made PDFs.** A PDF whose rule is `derived` is left out, whatever `include_derived` says. Mixing them into the same stream as originals would break the rule that tool-made material has streams of its own, and a stream for them is not part of this task.
- **Size.** A PDF larger than the deployment's `foundry.documents.max_pdf_bytes` is left out. Decide this from the file's size **before opening it**. Never read such a file into memory. Pass the limit to the kind beside the cap and the text limit, at both places the catalog is built. Its default is 3 MiB.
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

Read it as text is read: its size and modification time must agree before and after the read, or it is read again. A PDF that grows past the size limit while it is being read is left out, not stored.

One difference from text, which follows from the engine and is worth a test: when only a PDF's modification time changes, its version changes but its stored bytes do not. The engine then updates the held document in place, with its new time, and does not read its text again.

**Streams:** format `PDF`, attached to `files`. Title `<feed> pdf`, or `<feed> pdf <n>`. Write the description in the manner of `googlePDFsStream`: each PDF of at most the size limit from that feed, stored as the file itself, its text read once page by page; a scan with no text layer, or an encrypted or damaged file, is kept but has no text to read.

The document cap applies to each PDF stream on its own. A stream over the cap fails preflight, as for text.

## The report

C4 counts what is left out, by reason. Add three reasons, in this place in its order, right after `other_type`:

| Reason          | Counted when                                                                | Known without opening files |
| --------------- | --------------------------------------------------------------------------- | --------------------------- |
| `pdf_off`       | a PDF in a feed whose `pdf_buckets` is 0. Today these count as `other_type` | yes                         |
| `pdf_derived`   | a PDF whose rule is `derived`                                               | yes                         |
| `pdf_over_size` | a PDF larger than the size limit                                            | yes, from its size          |

A zero-byte PDF counts under C4's `empty`.

All three show in the sync's `local files scan` line and in the test call's dry run. Add them to the reason table in `local/README.md`.

## API change

- `backend/pb/proto/helix/foundry/v1/types.proto`: add `int32 pdf_buckets = 4;` to `LocalFilesFeed`, with a comment that says what 0, 1 and 2 to 8 mean.
- `backend/api/connectors.go`: carry the field in both conversions, `sourceFromProto` and `configToProto`.
- Regenerate the committed bindings: `buf generate && buf generate --template buf.internal.gen.yaml` in `backend/`.
- Sync the vendored contract: `pnpm contract:sync`.
- `src/shared/wfe.ts` is written by hand. If the C5 pull request (the site form) has merged, add `pdfBuckets?: number` to the feed type there, a "PDF streams" number field (0 to 8) beside "buckets" in `src/web/areas/data/local-files.tsx` with its logic in `local-files.ts`, the mock's handling of it, and their unit tests. It is fixed after creation like the rest. If C5 has not merged, leave the site alone and say so in the pull request.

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
- if C5 has merged: `src/shared/wfe.ts`, `src/web/areas/data/local-files.ts`, `src/web/areas/data/local-files.tsx`, `mock/routes/data-sources.ts`, `tests/unit/local-files.test.ts`, `tests/unit/data-mock.test.ts`

Name every generated file that changed. If you need another file, stop and say so in the pull request.

## Tests

All on made-up files in a temporary folder. For a PDF, write a few made-up bytes that begin with `%PDF-1.4` from the test itself; no fixture file from anywhere else. Each test must fail without your change. Tests 1 to 4 run twice: with the stand-in writers, and through the real sync engine.

1. A feed with `pdf_buckets` 1 that holds one text file and one PDF: the PDF has a row, and one document in `<feed>_pdf` whose stored bytes are the file's bytes exactly, with no header. The text file is where it was. A second sync writes every row, offers every document, and stores nothing again.
2. An edit to the PDF: one `Put`, the same `id`, the new bytes stored.
3. Only the PDF's modification time moves, by one second: one `Put`, the same `content_sha256`, the new time in the row and in the stored `At`. Through the engine: the held document keeps its store id, which shows it was updated in place and not replaced.
4. A rename: a new `id`. Through the engine the old document is removed at the end of that full read.
5. `pdf_buckets` 0: a PDF in the feed has no row and no document, and counts as `pdf_off`. This is what a connector made before this change does.
6. `pdf_buckets` 2: two stream definitions, `<feed>_pdf_1` and `<feed>_pdf_2`. Each PDF lands in the same one on every sync.
7. Size: with the limit set small for the test, a PDF over it has no row and no document and counts as `pdf_over_size`. Make that file unreadable (mode 0): the sync still succeeds, which shows it was never opened. A PDF exactly at the limit is imported.
8. Zero bytes: a PDF with zero bytes has no row and no document, counts as `empty`, and the sync succeeds. Through the engine, the syncs after it succeed too.
9. A `derived` rule that matches a PDF: no row, no document, `pdf_derived`, with `include_derived` false and with it true.
10. A rule with a `stream` that matches both a text file and a PDF: the text file goes to `<feed>_<stream>`, the PDF goes to `<feed>_pdf`, and the PDF's row has the rule's role.
11. Bytes that are not UTF-8 are fine in a PDF: it is imported.
12. Cap: with the cap set small, a PDF stream over it fails preflight with zero row writes and zero `Want` or `Put` calls. The text streams being under the cap does not help it.
13. `only`: a list that names one PDF imports that PDF alone. Naming a PDF in a feed whose `pdf_buckets` is 0 fails preflight. So does naming one over the size limit.
14. Empty-feed rule: a feed whose only eligible file is a PDF is not empty.
15. Settings: `pdf_buckets` of -1 and of 9 are refused in `Prepare`. A rule `stream` of `pdf_1` is refused. Two feeds whose final names collide through a PDF stream are refused.
16. Through the API: create a connector with `pdf_buckets` 1, read it back, and get the same settings. Changing `pdf_buckets` afterwards is refused with the `allow_empty` message.
17. The dry run in the test call counts `pdf_off`, `pdf_derived` and `pdf_over_size` without opening any file.
18. Privacy: a PDF with a distinctive made-up name in each left-out reason. No log line and no warning holds any of those names.
19. Every existing `LocalFiles` test still passes unchanged.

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

- on mounted made-up folders, a small real PDF with a text layer is imported and Foundry's document worker reads its text
- a file named `.pdf` that is not a PDF is stored, recorded as unreadable by the document worker, and does not fail the sync
- a PDF over the size limit is left out and the log shows the count, with no file name
- a restart followed by a full sync leaves every PDF in place with nothing replaced
- both database-backed suites pass

## When you finish

Replace the pull request description with: what you built, each file you changed (generated ones named), the gate results before and after, whether you changed the site and why or why not, which choices in this brief you think are wrong and why, and anything you did not do. Then mark the pull request ready for review. Do not merge it.
