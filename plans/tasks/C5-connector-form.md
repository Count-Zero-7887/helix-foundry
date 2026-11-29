# C5. A form for the local-files connector in the site

**Status:** ready to start. **Size:** medium. **Targets:** `release-0.1`. **Order:** runs alongside C4. It touches the site, the mock and their tests only, so it shares no file with C4 or C3.

## Why

The backend has a connector kind named `local_files` (task C1). It can only be created through the API today. The site lists such a connector without errors, but it calls the kind `Local_files`, shows none of its settings, and has no way to add one.

This task lets a person add, read and edit a local-files connector from the Connectors page of a local install.

Not in this task: any backend change, any change to the API contract, PDFs (C3 adds one field to this form later), and a report page.

## What the backend takes

The contract already holds the settings (`contract/foundry.swagger.json`, `v1LocalFilesConnectorConfig`). A connector's config is `{ "localFiles": { ... } }`:

```json
{
  "localFiles": {
    "feeds": [
      {
        "name": "notes",
        "buckets": 1,
        "roles": [
          {
            "role": "transcript",
            "match": "transcript.md",
            "stream": "transcripts",
            "derived": false
          }
        ]
      }
    ],
    "includeDerived": false,
    "allowEmpty": false,
    "only": [{ "feed": "notes", "path": "sub/idea.txt" }]
  }
}
```

The rules the backend enforces, which the form mirrors so a person sees a problem before they send it:

- at least one feed. A feed `name` fits `^[a-z][a-z0-9_]{0,19}$` and is unique
- `buckets` is 1 to 8. Blank means 1
- a role's `role` fits `^[a-z][a-z0-9_]{0,19}$`. Its `match` is not blank
- a role's `stream` is optional and fits `^[a-z][a-z0-9_]{0,10}$`. It may not be `text`, `derived`, `pdf`, or `text_` followed by a number
- one `stream` name may not be used by both a `derived` rule and a rule that is not `derived`
- a non-empty `only` list must name exactly the connector's feeds: none missing, none extra. A `path` is relative, with no leading slash and no `..`
- there is no credential
- **after creation only `allowEmpty` may change.** The backend refuses any other edit with a message that names `allow_empty`

The backend stays the authority. When it refuses something the form let through, show its message as the form shows any other refusal.

A folder on the machine is never typed into this form. A feed is a name; the folder it reads is `<sources base>/<name>`, set by whoever runs the install (`local/README.md`, "Source mounts (local files)").

## First step: name the files

Before you change anything, list in the pull request every file an existing kind's form touches, and say which of them this kind needs. Start from this list, which is every file that names the `databuddy` or `attio` kind:

- types: `src/shared/wfe.ts`
- the Data area: `src/web/areas/data/model.ts`, `connect-data.tsx`, `connection-form.tsx`, `connection.tsx`, `connection-guides.tsx`, and `sign-ins.ts`
- shared pieces: `src/web/kit/SourceLogo.tsx`, `src/web/areas/ontology/new-ontology.tsx`
- the mock: `mock/routes/data-sources.ts`, `mock/routes/data.ts`, `mock/routes/sign-ins.ts`
- usage and analytics lists: `src/app/telemetry/route.ts`, `src/proxy.ts`, `src/server/telemetry.ts`, `src/shared/usage.ts`, `src/web/analytics.ts`, `src/web/first-touch.ts`, `src/web/local-usage.ts`, `src/web/telemetry.tsx`
- tests: `tests/unit/data-model.test.ts`, `data-mock.test.ts`, `connector-documents-mock.test.ts`, `analytics.test.ts`, `proxy.test.ts`, `telemetry-route.test.ts`, `next-config.test.ts`, `sign-ins*.test.ts`, and `tests/e2e/data.spec.ts`

Two precedents to read in full before writing:

- `src/web/areas/data/connection-s3.tsx`: a kind whose fields live in a file of their own, beside `connection-form.tsx`
- `src/web/areas/data/event-source-form.tsx` and `tests/unit/event-source-form.test.ts`: a kind with no credential, with its logic tested apart from its component

## Build

### 1. Types and the kind list

- `src/shared/wfe.ts`: add `"local_files"` to `ConnectorKindName`, the config types (`LocalFilesConnectorConfig`, its feed, role and only types, with the camel-case names above), and `{ localFiles: LocalFilesConnectorConfig }` to `ConnectorConfig`. This file is written by hand. Match the contract's field names exactly.
- `src/web/areas/data/model.ts`: add `"local_files"` to `KINDS` between `"s3"` and `"events"`, which is the backend catalog's order.
- Wherever the site turns a kind into a name for a person, this kind reads **Local files**. Find where `Local_files` comes from today and fix it at that place.
- `src/web/kit/SourceLogo.tsx`: a plain folder glyph drawn inline, in the style of the file. No brand asset and no new image file.

### 2. Pure logic, in a file of its own

Add `src/web/areas/data/local-files.ts`. Keep it free of React so it is tested on its own:

- the form's shape. Every field is text as typed, as in `ConnectionForm`: a list of feeds (name, buckets, a list of role rules), `includeDerived`, `allowEmpty`, and the `only` list as one block of text
- an empty form: one feed with a blank name and `buckets` of `1`, no rules, both switches off, an empty `only`
- form to config: trim every name, turn a blank `buckets` into 1, drop a rule whose every field is blank, leave `stream` out when blank
- config to form, so a stored connector opens in the form. The round trip form to config to form gives the same form
- the `only` text: one file per line, written `feed/relative/path`. The feed is everything before the first slash. Blank lines are ignored
- problems: one function that returns, for a form, a message beside each field that breaks a rule in "What the backend takes". Name the field and the fix, in plain words
- what an edit may send: given the stored config and the form, the config to send is the stored config with only `allowEmpty` taken from the form

Wire it into `model.ts` where the other kinds are wired (`ConnectionForm`, `emptyForm`, `formFromConfig`, `toConfig`, `hasCredential`, `suggestedName`, `sourceSummary`). This kind has no credential: it is never asked for one, on create or on edit.

`sourceSummary` lists the feed names: one or two names joined by a comma, otherwise `<n> feeds`.

### 3. The form

Add `src/web/areas/data/local-files.tsx` for this kind's fields and render it from `connection-form.tsx`, as `connection-s3.tsx` is rendered.

- **Feeds.** One row per feed: name, buckets. A button adds a feed, and each row can be removed. At least one row stays.
- **Role rules**, under each feed, closed by default: role, match, stream, and a "made by a tool" switch for `derived`. A button adds a rule.
- **Include files made by a tool** (`includeDerived`), off by default, with one line saying what it does.
- **Allow an empty folder** (`allowEmpty`), off by default, with one line saying it also needs a file named `.foundry-source` in that folder.
- **Only these files** (`only`), closed by default: the block of text, with one line saying how to write it and that it is for a small trial.
- One line near the top says where the folders come from, with a link to the guide in step 5.
- Labels, help text, errors and keyboard use follow the other kinds' fields. No new dependency.

The Test button works as for any kind. Its result already lists the discovered table and, under "Warnings", whatever the backend returns. Task C4 puts its dry run there: do not hide or reword those lines.

**Editing an existing connector.** Every field but "Allow an empty folder" is shown and cannot be changed. One line says why: these settings decide each document's identity, so a different feed list needs a new connector. Saving sends the stored config with only `allowEmpty` changed. Renaming the connector works as for any kind.

### 4. Where it is offered

- `connect-data.tsx`: offer **Local files** with the line "Markdown and text files from folders on this machine". Show it only when the site runs as a local install (`LOCAL` in `src/shared/deployment.ts`) and the kinds the backend returns include `local_files`. A hosted site never shows it.
- `connection.tsx`: the connection's page shows its settings as the other kinds do: each feed with its buckets and its number of rules, whether tool-made files are included, whether an empty folder is allowed, and how many files the `only` list names.

### 5. The guide

`connection-guides.tsx`: a short guide for this kind, in the voice of the others:

- folders are mounted read-only by whoever runs the install, each under a name; that name is the feed's name
- what is taken (`.md`, `.markdown`, `.txt`) and what is left out (other types, names that start with a dot, links with no target, text that is not UTF-8)
- settings cannot change after creation, except allowing an empty folder
- any workspace on the install can read any mounted folder

### 6. The mock

`mock/routes/data-sources.ts` and `mock/routes/data.ts`, so `pnpm dev:mock:local` shows the whole flow with no backend:

- the kinds list includes `local_files`
- a test returns one table, `files`, with its eight columns, and one warning line in the shape C4 will send: `feed notes: 3 files to import, 1 left out (1 other_type)`
- create stores the connector with no credential, and a first sync gives it rows and one document set per stream (`<feed>_text`, or `<feed>_<stream>` for a rule with a stream)
- an update that changes anything but `allowEmpty` is refused with the backend's own message: `only allow_empty can change after a local files connector is created; create a new connector to change feeds, roles, streams, buckets, only or include_derived`
- a feed name the mock treats as having no folder, so the refusal path can be seen: use `missing`, refused with `feed missing has no folder`

Use made-up feed names and file names.

### 7. Usage and analytics lists

Several files list the kinds for usage counts or analytics. Add this kind to such a list only where a type or an existing test requires every kind to be there. Add no new event. Name each of these files you changed, and why, in the pull request.

## Files you may change

- `src/shared/wfe.ts`
- `src/web/areas/data/local-files.ts` and `src/web/areas/data/local-files.tsx` (new)
- `src/web/areas/data/model.ts`, `connect-data.tsx`, `connection-form.tsx`, `connection.tsx`, `connection-guides.tsx`, and `data.css` for this form's styles
- `src/web/kit/SourceLogo.tsx`
- `src/web/areas/ontology/new-ontology.tsx`, only if it names kinds one by one
- `mock/routes/data-sources.ts`, `mock/routes/data.ts`
- the usage and analytics lists in step 7, under that step's rule
- `tests/unit/local-files.test.ts` (new), `tests/unit/data-model.test.ts`, `tests/unit/data-mock.test.ts`, and any existing unit test that counts or lists the kinds
- `tests/e2e/data.spec.ts`, to add one spec

Nothing under `backend/`, `contract/`, `agent-host/` or `local/`. If you need another file, stop and say so in the pull request.

## Tests

Unit tests with Vitest, on made-up names. Each must fail without your change.

1. The kind list: `KINDS` has seventeen kinds, in the backend's order, with `local_files` between `s3` and `events`. Update the existing "sixteen kinds" test.
2. Empty form to config: refused by the problems function (a blank feed name), not sent.
3. Form to config: names trimmed, a blank `buckets` becomes 1, a fully blank rule is dropped, a blank `stream` is left out, both switches carried.
4. Config to form to config is the same config, for a config with two feeds, two rules, one stream and an `only` list.
5. The `only` text: three lines with one blank line between give three entries; a path with slashes keeps them; a line with no slash is a problem.
6. Problems, one case each: a feed name with a capital, a duplicate feed name, `buckets` of 0 and of 9, a bad role name, a blank `match`, a bad stream name, each reserved stream name (`text`, `derived`, `pdf`, `text_2`), one stream used by a `derived` and a plain rule, an `only` entry for a feed the form does not have, an `only` list that leaves out one of the form's feeds, a path with `..`, a path with a leading slash.
7. An edit: with a stored config and a form where the feed name, a rule and `allowEmpty` all differ, the config sent equals the stored config except for `allowEmpty`.
8. `sourceSummary`: one feed, two feeds, three feeds.
9. No credential: `hasCredential` and the form's "can test" and "can save" rules never ask this kind for one, on create or on edit.
10. The name for a person is `Local files`, wherever the site names a kind.
11. The mock: the kinds list holds `local_files`; a test returns the `files` table and the warning line; create then read gives the same config; the refused update returns the message above and leaves the stored config as it was; the feed `missing` is refused.
12. Offered only on a local install: with `LOCAL` false, the add-data choices do not hold this kind.

If `pnpm e2e` runs here against the mock with no Docker, add one spec to `tests/e2e/data.spec.ts`: add a local-files connector through the form, see its warning line after Test, save it, open it, and see that only "Allow an empty folder" can be changed. If it cannot run here, say so and say why.

## Rules

- No backend change and no contract change. The site adapts to the backend as it is.
- No new dependency.
- Do not run Docker. Do not call any outside service.
- This repository is public. No secret, real name, host name, address, private file path or text from anyone's data, anywhere: code, tests, mock data, comments, commits, this pull request.
- Do not rebase onto `main` and do not merge `main`. No force-push.

## Gates

Run them before and after, and report the results as they are:

- root: `pnpm install --frozen-lockfile`, `pnpm typecheck`, `pnpm lint`, `pnpm test`

Baseline, measured on `release-0.1` at `e346f246`, with the Docker Compose command installed:

| Check                         | Result     |
| ----------------------------- | ---------- |
| `pnpm typecheck`, `pnpm lint` | pass       |
| `pnpm test`                   | 4,494 pass |

Without the Docker Compose command, 27 tests are skipped and the count reads 4,467 pass, 27 skipped.

No Go gate applies: this task changes no backend file.

## Still to be checked by a reviewer

These need a running stack and a browser, and are not yours to do:

- on a local install with made-up folders mounted: add a connector through the form, see the backend's warnings after Test, save, sync, and see its table and document sets
- edit it: only "Allow an empty folder" changes, and a forced change of another field shows the backend's refusal
- a feed with no folder shows the backend's message beside the form
- keyboard-only use of the form, and no console error on any of its pages

## When you finish

Replace the pull request description with: the list from "First step", what you built, each file you changed, the gate results before and after, which usage or analytics lists you touched and why, whether the e2e spec ran, which choices in this brief you think are wrong and why, and anything you did not do. Then mark the pull request ready for review. Do not merge it.
