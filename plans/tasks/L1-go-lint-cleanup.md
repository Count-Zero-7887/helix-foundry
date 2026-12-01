# L1. Clear the backend's lint findings

**Status:** implemented for review. **Size:** small. **Targets:** `release-0.1`. **Order:** none; it touches no file another open task touches.

## Why

GitHub's `backend-check` workflow runs `golangci-lint` v1.62.2 with the repository's default settings. On `release-0.1` at `d429c974` it fails with 14 findings. The upstream base `f5f7a1e7` has none: every finding is in code this fork added (the local-files connector of C1, C3 and C4, and the Grok sign-in of G1). Until they are cleared, every pull request shows a failed required check, and a new finding cannot be told apart from the old ones.

This task clears the 14 findings and changes no behaviour.

## The findings

From `golangci-lint run --max-same-issues 0 --max-issues-per-linter 0 ./...` in `backend/`. The workflow's own run shows 11 of them, because the tool by default hides a message after its third repeat.

| File                            | Line                           | Finding                                                                                                          |
| ------------------------------- | ------------------------------ | ---------------------------------------------------------------------------------------------------------------- |
| `connector/localfiles.go`       | 285                            | S1011: a loop that appends one slice to another (gosimple)                                                       |
| `local/directory/grok_login.go` | 112                            | `next` is assigned `l.Status`, and every branch of the `switch` after it replaces or returns first (ineffassign) |
| `connector/localfiles_test.go`  | 190                            | `body` is assigned and then replaced in both branches (ineffassign)                                              |
| `connector/localfiles_test.go`  | 231                            | `rows` is assigned by a sync and never read (ineffassign)                                                        |
| `connector/localfiles_test.go`  | 253                            | the same, after the restore step (ineffassign)                                                                   |
| `connector/localfiles_test.go`  | 1329                           | `buf` is assigned by the first `captureLocalLog` and never read (ineffassign)                                    |
| `connector/localfiles_test.go`  | 339, 341                       | `os.WriteFile` error not checked (errcheck)                                                                      |
| `connector/localfiles_test.go`  | 340, 385, 425, 807, 1533, 1537 | `os.MkdirAll` error not checked (errcheck)                                                                       |

## How to fix them

- **Production code, two findings.** Rewrite without changing what the code does: `append(warnings, stops...)` for the loop; declare `next` without the value no branch uses.
- **Unchecked errors in tests.** Check each error and fail the test on it, using the file's existing helpers where one fits (`writeFileAt` and the like) and `t.Fatal` otherwise.
- **`body` at line 190.** Remove the unused first value.
- **`rows` at lines 231 and 253, and `buf` at line 1329: read the test before you change it.** Each is a value a test produced and never looked at, which can mean a check that was meant and is missing. For each, decide which it is:
  - **A check is missing:** add it, then make sure it passes. At 231 and 253 that means asserting what the `local_files` rows hold after the in-place edit and after the restore, as the test's own comments describe (same id, new text, current bytes). At 1329, whether the first sync's log should be checked.
  - **Nothing is missing:** drop the assignment, as `_ = …` or by not keeping the value.
  - Say which, and why, for each of the three in the pull request.
- **Not allowed:** a `//nolint` comment, a lint configuration file, or a change to the workflow. A finding is fixed in the code or it is not fixed.

## Files you may change

- `backend/connector/localfiles.go`
- `backend/connector/localfiles_test.go`
- `backend/local/directory/grok_login.go`

Nothing else. If a fix needs another file, stop and say so in the pull request.

## Rules

- Change no behaviour of the connector or the sign-in. A test that passed before passes after; a test you add must pass, and must fail if you break the behaviour it checks.
- Do not run Docker. Call no outside service and no model.
- The repository is public: nothing private anywhere.
- Do not rebase onto `main` and do not merge it. No force-push.

## Gates

In `backend/`, before and after:

- `go build ./...`, `go vet ./...`, `gofmt -l .` (prints nothing)
- `golangci-lint` v1.62.2, the workflow's version: `go install github.com/golangci/golangci-lint/cmd/golangci-lint@v1.62.2`, then `golangci-lint run --timeout 10m --max-same-issues 0 --max-issues-per-linter 0 ./...`. Before: the 14 findings above. After: none.
- `go test -run LocalFiles ./connector/`

Not yours to run: `go test ./local/directory/...`, which needs the test databases. Report it as awaiting its test service; the reviewer runs it.

## When you finish

Replace the pull request description with: each finding and how you fixed it; for `rows` at 231 and 253 and `buf` at 1329, whether a check was missing and what you did; the gate results before and after; and anything you did not do. Then mark the pull request ready for review. Do not merge it.
