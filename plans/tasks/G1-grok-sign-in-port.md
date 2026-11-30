# G1. Grok sign-in for the Assistant, ported to `release-0.1`

**Status:** ready to start. **Size:** small. **Targets:** `release-0.1`. **Order:** nothing waits on it and it waits on nothing.

## Why

Pull request 1 lets the local Assistant run on a Grok account the owner is signed in to, beside Claude Code and Codex. It has had seven reviews and nothing is left to fix in it. It cannot run where it is: it targets `main`, whose backend needs ontology-agent contract 4.35.0, and the newest published agent speaks 4.30.0. This fork is built from `release-0.1`.

This task carries the same change to `release-0.1`, as a pull request of its own. It is a port. It adds nothing, improves nothing and fixes nothing, with the three exceptions named below.

Not in this task: any other change from `main`, any change to how a Grok turn runs, and the small notes in pull request 1's reviews.

## Read first

- Pull request 1, its description and its seventh review.
- The change itself: `git diff 750f616a 333e04b1`. `750f616a` is where pull request 1 left `main`, and `333e04b1` is its reviewed head. Both are on this repository, on the branch `feat/grok-device-sign-in`.
- `backend/local/local.go`, where the two sets of migrations are run, and `backend/local/directory/migrations/migrations.go`.

## What to port

Every file that `git diff --stat 750f616a 333e04b1` lists: 55 files in `agent-host/`, `backend/`, `contract/`, `mock/`, `src/` and `tests/`.

The rule for each hand-written file: the change you make to it on `release-0.1` is the same change pull request 1 makes to it on `main`. Not a rewrite that comes to the same thing. The reviewer compares the two changes file by file.

The generated files are not ported. They are generated again, see "How".

## How

A way that was tried on `release-0.1` at `f9304015` and works:

1. Take the hand-written part of the change and apply it with a three-way merge:
   `git diff 750f616a 333e04b1 -- . ':(exclude)backend/pb/gen' ':(exclude)contract/foundry.swagger.json' | git apply --3way`
2. Resolve the conflicts. There were five, in five files, and each is the same one line. See "The conflicts".
3. Make the three changes under "The three exceptions".
4. Generate the bindings again in `backend/`: `buf generate && buf generate --template buf.internal.gen.yaml`.
5. Sync the vendored contract at the root: `pnpm contract:sync`.

You may port another way, such as picking the seven commits one by one. The result has to meet the same rule.

## The conflicts

In the trial, 44 hand-written files applied cleanly and five conflicted: `backend/agent/prompt.go`, and the tests `agent_test.go`, `founder_test.go`, `grantee_test.go` and `surface_test.go` beside it. All five are about `PromptVersion`. On `release-0.1` it is `assistant-18`. Pull request 1 moves `main`'s from `assistant-20` to `assistant-21`.

If you meet a conflict that is not one of these, stop and say so in the pull request. Do not resolve it by taking code from `main`.

## The three exceptions

These are the only places where the port differs from pull request 1.

**1. The prompt version is `assistant-19`.** One above what `release-0.1` has. In `prompt.go` and in the four tests that assert it. The prompt's text takes pull request 1's one changed line, the one that adds `grok` to the runtimes an owner may choose, and keeps everything else as `release-0.1` has it.

**2. The store migration gets a number that sorts before upstream's next one.** Pull request 1 names it `backend/store/migrations/20261228000000_foundry_agent_grok.sql`. Name it `20261217000100_foundry_agent_grok.sql`, with the same content.

Why: the migrations run in strict order, and a database refuses a migration whose number is lower than one it has already applied. `release-0.1`'s newest store migration is `20261217000000`. Upstream already has eight more, numbered `20261218000000` to `20261227000000`, which this fork will meet when it moves to a newer release. With the number `20261228000000` applied, that upgrade would be refused. A number between `20261217000000` and `20261218000000` sorts after everything this branch has and before everything upstream adds.

**3. The directory migration gets a number of the fork's own, and the directory's migrations may run out of order.** Pull request 1 names it `backend/local/directory/migrations/00006_agent_grok.sql`. Name it `09001_agent_grok.sql`, with the same content, and correct the one comment in `backend/local/directory/grok_login.go` that names the file. In `backend/local/directory/migrations/migrations.go`, add `goose.WithAllowOutofOrder(true)` to the provider, and say in its comment why.

Why: the directory's migrations are numbered 1, 2, 3 and so on, and upstream's next one will be 6. Two files with the number 6 cannot both exist. If the fork's were renumbered after an install had applied it, that install would take upstream's 6 for done and never run it. A number far from upstream's, with out-of-order runs allowed for this one set, lets upstream's later migrations apply to an install that already has the fork's.

This is the one change in this task to how Foundry itself behaves. It touches the directory's migrations only. Leave the store's provider in `backend/local/local.go` as it is.

## Files you may change

- every file `git diff --stat 750f616a 333e04b1` lists, with the two migrations under their new names
- `backend/local/directory/migrations/migrations.go`, the provider's options and its comment only
- the generated files the two `buf` commands rewrite, and `contract/` only as `pnpm contract:sync` rewrites it

Name every generated file that changed. If you need another file, stop and say so in the pull request.

## Tests

Pull request 1's tests come with the port, unchanged apart from the prompt version. Add these two. Each must fail without your change.

1. The names of the fork's two migrations. A test in `backend/store/migrations` that the embedded files hold `20261217000100_foundry_agent_grok.sql`, and that no embedded file has a number between `20261217000100` and `20261218000000`. A test in `backend/local/directory/migrations` that the embedded files hold `09001_agent_grok.sql` and no file numbered 6.
2. Out of order, on a real database. In `backend/local/directory`, beside the tests that already use the test database: apply the directory's migrations, then mark migration 5 as not applied in the directory's version table and run them again. The run succeeds and applies it. Without `WithAllowOutofOrder` it is refused. This test needs the test database, so you cannot run it; write it, and report it as awaiting its test service. If migration 5 cannot be run twice, pick the newest one that can and say which.

## Rules

- A port, not a rewrite. No change that pull request 1 does not make, apart from the three exceptions.
- Do not merge `main`, rebase onto `main`, or copy anything else from `main`. No force-push.
- Do not run the real Grok CLI and do not sign in to anything. The stand-in CLI in `agent-host/test` is what the tests use. The reviewer runs the real one.
- Do not run Docker. Do not call any outside service or any model.
- This repository is public. No secret, real name, host name, address, private file path or text from anyone's data, anywhere: code, tests, fixtures, comments, commits, this pull request.
- Leave pull request 1 and its branch alone.

## Gates

Run them before and after, and report the results as they are:

- root: `pnpm install --frozen-lockfile`, `pnpm typecheck`, `pnpm lint`, `pnpm test`
- `agent-host/`: `pnpm install --frozen-lockfile`, `pnpm typecheck`, `node --test --test-concurrency=1 test/*.test.ts`
- `backend/`: `go build ./...`, `go vet ./...`, `gofmt -l .` (prints nothing), `go test ./agent/ ./access/... ./api/... ./integration/...`

Not yours to run: `go test ./local/...` and `go test ./store/...` need test databases you cannot start. Report them as awaiting their test service. Do not skip, edit or work around those tests.

Measured on a trial port on `release-0.1` at `f9304015`, on macOS with Go 1.26.3, node 26 and the Docker Compose command installed. The trial did not make exceptions 2 and 3:

| Check                                                       | Before the port | After the port |
| ----------------------------------------------------------- | --------------- | -------------- |
| `pnpm typecheck`, `pnpm lint`                               | pass            | pass           |
| `pnpm test`                                                 | 4,535 pass      | 4,536 pass     |
| `go build ./...`, `go vet ./...`, `gofmt -l .`              | pass            | pass           |
| `go test ./agent/ ./access/... ./api/... ./integration/...` | measure it      | pass           |
| `agent-host`: `pnpm typecheck`                              | pass            | pass           |
| `agent-host`: tests                                         | measure it      | 66 of 69 pass  |

The three helper tests that fail after the port fail on pull request 1's base too, on the machine they were measured on: two turns that need the Codex and Claude Code programs, and the test that finds those two programs. They are not about Grok. Measure the helper's tests yourself before you start, and report which fail before and which after. The port may add no failure.

## Still to be checked by a reviewer

These need a running stack, a test database or the real CLI, and are not yours to do:

- the change to every hand-written file is the same change as in pull request 1
- both database-backed suites pass, the new out-of-order test among them
- an install that has applied the fork's two migrations takes a later upstream migration with a lower number, and one built without the fork's migrations starts on a database that has them, or says clearly why not
- on the real Grok CLI, signed in, with a made-up MCP server: a Foundry turn works and is answered `allow-once`, and a direct order to call a built-in tool calls none
- before any existing install is moved to a build of this branch: which migrations its database has already applied, since a database that has applied a store migration numbered above `20261217000100` would refuse this one
- pull request 1's test plan, on a stack built from this branch: Settings shows the Grok account, a device sign-in shows its link and code, a new thread runs on the chosen model with Foundry's tools only, an old CLI is marked outdated, and Claude Code and Codex threads still run

## When you finish

Replace the pull request description with: what you ported and how, the conflicts you met, each of the three exceptions and where it is, every generated file that changed, the gate results before and after, anything in this brief you think is wrong and why, and anything you did not do. Then mark the pull request ready for review. Do not merge it.
