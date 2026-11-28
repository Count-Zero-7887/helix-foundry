# C6. Read-only source mounts

**Status:** ready to start. **Size:** small. **Targets:** `release-0.1`.

## Why

A connector that reads local files (task C1) needs the chosen host folders to be visible inside the backend container. They must be read-only, and they must be off unless someone turns them on.

There is one trap to design around. With Docker's short bind syntax, a host folder that does not exist is silently created and mounted **empty**. To a file reader, an empty folder looks like "every file was deleted". A sync that then ends normally would remove everything it had imported. So a missing folder must stop the stack from starting, not mount as empty.

## Build

1. Add `local/compose.sources.example.yaml`: an optional Compose override that mounts host folders into the `foundry` service, read-only, each under `/sources/<name>`. Use the long bind form with `read_only: true` and `create_host_path: false`, so a missing host folder is an error at start. Use made-up example paths.
2. Document it in `local/README.md`, in a new section:
   - how to copy the example and turn it on with `COMPOSE_FILE` in `local/.env`
   - that it is off by default, and what `/sources/<name>` means to the local-files connector
   - that a missing host folder fails the start on purpose, and why
   - that a folder on a drive that is not attached can still mount as empty, and that the connector guards against that separately
3. Add the commented `COMPOSE_FILE` line to `local/.env.example`.

Do not edit `local/compose.yaml`. Task P0 changes that file at the same time, and an override file keeps the two tasks apart.

## Files you may change

- `local/compose.sources.example.yaml` (new)
- `local/README.md`
- `local/.env.example`

If you need another file, stop and say so in this pull request.

## Done when

- With no override in use, `docker compose config` gives exactly what it gave before your change. Show the comparison.
- With the example in use and pointed at a folder that exists, `docker compose config` shows the bind under the `foundry` service as read-only with `create_host_path: false`.
- The README section covers the four points above.

A reviewer will check on a running stack that a write inside `/sources/<name>` fails and that a missing host folder stops the start. You do not do that step.

## Rules

- **Do not start, stop or remove containers or volumes.** No `docker compose up`, `down`, or anything with `-v`. Another Foundry install may be running on the same machine, and its volumes hold real data. `docker compose config` is fine and needs no running engine.
- Add, do not alter: no existing service, mount or default changes.
- This repository is public. No secret, real name, host name, address, private file path or text from anyone's data, anywhere. Example paths are made up, such as `/path/to/notes`.
- Do not rebase onto `main`.

## Gates

Run from the checkout, before and after, and report the results as they are:

- root: `pnpm install --frozen-lockfile`, `pnpm lint` (Prettier checks Markdown and YAML)
- `docker compose config`, with and without the example override

## When you finish

List what you changed, each file, both `docker compose config` comparisons, the gate results, and anything you did not do.
