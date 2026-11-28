# P0. A fork that builds

**Status:** ready to start. **Size:** small. **Targets:** `release-0.1`.

## Why

This branch is cut from `f5f7a1e7`, the commit the published `foundry-site` 0.1.6 and `foundry` 0.1.5 images were built from. New backend code can only run if the stack is built from this checkout, and the images beside it have to match.

At this commit they do not match:

| Part           | Default in `local/compose.yaml` here           | What the backend here needs                           |
| -------------- | ---------------------------------------------- | ----------------------------------------------------- |
| ontology-agent | 0.1.3 (contract 4.16.0, per `local/README.md`) | contract 4.30.0 (`backend/ontologyagent/contract.go`) |
| HelixDB        | v0.0.16                                        | v0.0.18, the version released with backend 0.1.5      |

The backend checks the agent's contract for an exact match. Built as it stands, it would start and then refuse every draft, load and question.

## Build

1. Make `local/compose.yaml` able to run a site and a backend built from this checkout, without hand-editing image settings each time. Today a build needs `FOUNDRY_SITE_IMAGE` and `FOUNDRY_IMAGE` set by hand, or it fails with `build tag cannot contain a digest`.
2. Set the default ontology-agent to 0.1.4 and the default HelixDB to v0.0.18, each pinned by tag and digest. Copy only those two image lines from commit `0639b8af` on `main`.
3. Update `local/README.md` and `local/.env.example` to match.

Do **not** merge, cherry-pick or copy anything else from `0639b8af` or from `main`. The backend at `0639b8af` already expects contract 4.31.0, and `main` expects 4.35.0. No published agent speaks either.

## Files you may change

- `local/compose.yaml`
- `local/README.md`
- `local/.env.example`

If you need another file, stop and say so in this pull request.

## Done when

- `docker compose config --images` resolves a locally built site and backend, ontology-agent 0.1.4 and HelixDB v0.0.18. Paste its output in this pull request. This command does not need a running Docker engine.
- A plain `docker compose config` with no `local/.env` still validates.
- The gates below are recorded, before and after your change.

A reviewer will then start the stack in an isolated Compose project with fresh volumes and run one contract-checked agent operation. You do not do that step. Fresh volumes matter: moving to HelixDB v0.0.18 rewrites stored data one way.

## Rules

- **Do not start, stop or remove containers or volumes.** Do not run `docker compose up`, `down`, or anything with `-v`. Another Foundry install may be running on the same machine under the default project name, and its volumes hold real data. `docker compose config` and `docker compose build` are fine.
- Add, do not alter: nothing about how Foundry syncs, drafts, loads, matches or answers changes in this task.
- This repository is public. No secret, real name, host name, address, private file path or text from anyone's data, anywhere: code, comments, commits, this pull request.
- Do not rebase onto `main`.

## Gates

Run from the checkout, before and after, and report the results as they are:

- root: `pnpm install --frozen-lockfile`, `pnpm typecheck`, `pnpm lint`, `pnpm test`
- `agent-host/`: `pnpm install --frozen-lockfile`, `pnpm typecheck`, `node --test --test-concurrency=1 test/*.test.ts`
- `backend/`: `go build ./...`, `go vet ./...`

Measured on `f5f7a1e7` on macOS before this task:

| Check                         | Result                 |
| ----------------------------- | ---------------------- |
| `pnpm typecheck`, `pnpm lint` | pass                   |
| `pnpm test`                   | 4,466 pass, 27 skipped |
| Helper tests                  | 52 of 55 pass          |
| `go build ./...`, `go vet`    | pass                   |

The three helper failures are known on a macOS machine that has `claude` installed: two compare a `/private/var` path with `/var`, and "finds the person's claude and codex" expects no `claude` on the path. Report them if you see them. A new or changed failure needs looking into before you hand off.

## When you finish

List what you changed, each file, the `docker compose config --images` output, the gate results before and after, and anything you did not do.
