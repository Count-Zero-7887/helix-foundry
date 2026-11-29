# P0. A fork that builds

**Status:** ready to start. **Size:** small. **Targets:** `release-0.1`. **Brief revised** on 2026-11-29 after review; see "What changed in this brief" at the end.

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

Task C6 also edits `local/README.md` and `local/.env.example`. Keep your changes to your own sections and lines. Whichever task lands second is brought up to date with the first, and its Compose checks are run again on the combined files.

## Files you may change

- `local/compose.yaml`
- `local/README.md`
- `local/.env.example`

If you need another file, stop and say so in this pull request.

## Done when

- `docker compose config --images` resolves a locally built site and backend, ontology-agent 0.1.4 and HelixDB v0.0.18. Paste its output in this pull request. This command does not need a running Docker engine. It shows which images are **named**; it does not show that they ran.
- A plain `docker compose config` with no `local/.env` still validates.
- The gates below are recorded, before and after your change.

## Still to be checked by a reviewer

This needs a running stack and is not yours to do. It is what proves the build that was made is the build that ran:

- record the checkout commit and the IDs of the site and backend images built from it
- start them in a throwaway Compose project with fresh volumes. A project name keeps the volumes apart but not the ports: this Compose file publishes 3000, 8333 and 8081 on the host. So the reviewer first checks those ports are free, or uses a separate Docker runtime
- match the running containers' image IDs to the ones recorded
- record one successful contract-checked agent operation in that project

Fresh volumes matter: moving to HelixDB v0.0.18 rewrites stored data one way.

## Rules

- **Do not start, stop or remove containers or volumes.** Do not run `docker compose up`, `down`, or anything with `-v`. Another Foundry install may be running on the same machine under the default project name, and its volumes hold real data. `docker compose config` and `docker compose build` are fine.
- Add, do not alter: nothing about how Foundry syncs, drafts, loads, matches or answers changes in this task.
- This repository is public. No secret, real name, host name, address, private file path or text from anyone's data, anywhere: code, comments, commits, this pull request.
- Do not rebase onto `main`.

## Gates

The gates that apply to this task. Run them from the checkout, before and after, and report the results as they are:

- root: `pnpm install --frozen-lockfile`, `pnpm typecheck`, `pnpm lint`, `pnpm test`
- `agent-host/`: `pnpm install --frozen-lockfile`, `pnpm typecheck`, `node --test --test-concurrency=1 test/*.test.ts`
- `backend/`: `go build ./...`, `go vet ./...`
- the two `docker compose config` checks in "Done when"

Baseline, all measured on `f5f7a1e7` with a clean checkout, on macOS with Go 1.26.3:

| Check                         | Result                 |
| ----------------------------- | ---------------------- |
| `pnpm typecheck`, `pnpm lint` | pass                   |
| `pnpm test`                   | 4,466 pass, 27 skipped |
| Helper tests                  | 52 of 55 pass          |
| `go build ./...`              | pass                   |
| `go vet ./...`                | pass                   |

The three helper failures are known on a macOS machine that has `claude` installed: two compare a `/private/var` path with `/var`, and "finds the person's claude and codex" expects no `claude` on the path. Report them if you see them. A new or changed failure needs looking into before you hand off.

## When you finish

List what you changed, each file, the `docker compose config --images` output, the gate results before and after, and anything you did not do.

## What changed in this brief

Revised before any work started, on 2026-11-29:

- The baseline table grouped the Go results under `f5f7a1e7`, but they had been run on a commit one site file away, and `go vet` had covered three packages. They have been run again on `f5f7a1e7` itself, across the whole tree.
- The reviewer's live check now says how to prove which build ran, and that a project name does not keep the host ports apart.
- Task C6 edits two of the same files; the brief says how the two are kept apart.
