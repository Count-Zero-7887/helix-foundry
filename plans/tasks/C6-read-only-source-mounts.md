# C6. Read-only source mounts

**Status:** ready to start. **Size:** small. **Targets:** `release-0.1`. **Brief revised twice** after review, on 2026-11-29; see "What changed in this brief" at the end.

## Why

A connector that reads local files (task C1) needs the chosen host folders to be visible inside the backend container, each under `/sources/<name>`. They must be read-only, and they must be off unless someone turns them on.

There are two traps to design around.

**An empty mount looks like deleted files.** With Docker's short bind syntax, a host folder that does not exist is silently created and mounted empty. To a file reader, an empty folder looks like "every file was deleted". A sync that then ends normally would remove everything it had imported. So a missing folder must stop the stack from starting, not mount as empty.

**The file that lists the folders is private.** The operator's copy names real folders on their machine. Today nothing stops it from being committed, and the site image's build copies the whole checkout. It must be ignored by both Git and Docker.

## Build

1. Add `local/compose.sources.example.yaml`: an optional Compose override that mounts host folders into the `foundry` service, read-only, each under `/sources/<name>`. Use the long bind form with `read_only: true` and `create_host_path: false`, so a missing host folder is an error at start. Use made-up example paths.
2. Keep the operator's copy private. Add the exact path `local/compose.sources.yaml` to `.gitignore` and to `.dockerignore`. The example file stays tracked.
3. Document it in `local/README.md`, in a new section of its own. Say all of this:
   - **How to turn it on.** Copy the example to `local/compose.sources.yaml`, edit the paths, and run Compose **from `local/`** with both files named: `docker compose -f compose.yaml -f compose.sources.yaml up -d --wait`.
   - **What does not work, and why.** The usual command from the repository root does not include the override, and neither does `COMPOSE_FILE` in `local/.env` when Compose runs from the root. Compose reads `COMPOSE_FILE` from the project folder's own `.env`. From the root, the stack starts with no source mounts and no warning.
   - That `COMPOSE_FILE=compose.yaml:compose.sources.yaml` in `local/.env` does work for commands run from `local/`.
   - That it is off by default, and what `/sources/<name>` means to the local-files connector.
   - That the operator's copy is ignored by Git and left out of image builds, and must stay that way.
   - That a host folder inside another mounted host folder shows up twice in the container, and that the deployment's settings for the local-files connector decide which feed owns it.
   - That any workspace on the install can use any mounted folder. A local install has one owner and no sign-in. Mount folders only on an install meant for the people allowed to see them.
   - That a missing host folder fails the start on purpose, and why. `docker compose config` does not check this; it shows only at start.
   - That a folder on a drive that is not attached can still mount as empty, and how the connector guards against it: a source may be empty only if the operator has put an empty file named `.foundry-source` in that host folder. The connector only reads it.
   - How to check the mounts are in place: the commands in "Done when".
4. Add the commented `COMPOSE_FILE` line to `local/.env.example`, with the note that it applies only to commands run from `local/`.

Do not edit `local/compose.yaml`. Task P0 changes that file at the same time, and an override file keeps the two tasks apart.

Task P0 also edits `local/README.md` and `local/.env.example`. Keep your changes to your own section and your own lines. Whichever task lands second is brought up to date with the first, and its Compose checks are run again on the combined files.

## Files you may change

- `local/compose.sources.example.yaml` (new)
- `local/README.md`
- `local/.env.example`
- `.gitignore` and `.dockerignore` (the one path each)

If you need another file, stop and say so in this pull request.

## Done when

Run these with a made-up override pointed at a folder that exists, and paste the relevant part of each result:

- From `local/`: `docker compose -f compose.yaml -f compose.sources.yaml config` shows the bind under the `foundry` service with `read_only: true` and `create_host_path: false`.
- From `local/`, with `COMPOSE_FILE` set in `local/.env`: `docker compose config` shows the same bind.
- From the repository root: `docker compose config` shows **no** source bind. This is the behaviour the README warns about.
- With no override in use, `docker compose config` from the root gives exactly what it gave before your change.
- `git check-ignore local/compose.sources.yaml` reports the file as ignored, and `git check-ignore local/compose.sources.example.yaml` does not.
- `.dockerignore` lists `local/compose.sources.yaml`. If a Docker engine is available to you, also build the site image's `build` stage with a made-up copy of that file in place and show it is absent from `/app/local/`. If none is available, say so; a reviewer does it.

Remove your made-up copy and any `local/.env` you created when you are done.

## Still to be checked by a reviewer

These need a running stack and are not yours to do:

- a write inside `/sources/<name>` fails
- a missing host folder stops the start
- the site image's build context leaves the private file out, if you could not show it
- the local-files connector refuses a source that mounted empty

## Rules

- **Do not start, stop or remove containers or volumes.** No `docker compose up`, `down`, or anything with `-v`. Another Foundry install may be running on the same machine, and its volumes hold real data. `docker compose config` and `docker build` are fine.
- Add, do not alter: no existing service, mount or default changes.
- This repository is public. No secret, real name, host name, address, private file path or text from anyone's data, anywhere. Example paths are made up, such as `/path/to/notes`.
- Do not rebase onto `main`.

## Gates

The gates that apply to this task. Run them before and after, and report the results as they are:

- root: `pnpm install --frozen-lockfile`, `pnpm lint` (Prettier checks Markdown and YAML)
- the Compose and ignore checks in "Done when"

No Go or test gate applies: this task changes no code.

## When you finish

List what you changed, each file, the results in "Done when", the gate results, and anything you did not do.

## What changed in this brief

Revised before any work started.

First revision, 2026-11-29: the first version told people to turn the override on with `COMPOSE_FILE` in `local/.env`. Checked against this commit, that only works for commands run from `local/`. From the repository root, where the README's usual command runs, the override is silently left out.

Second revision, 2026-11-29:

- The operator's copy of the override holds real folder paths, and nothing kept it out of Git or out of the site image's build. It is now ignored by both.
- The README must explain the `.foundry-source` marker, nested folders, and that mounted folders are open to every workspace on the install.
- Task P0 edits two of the same files; the brief says how the two are kept apart.
