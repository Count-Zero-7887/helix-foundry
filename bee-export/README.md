# Bee transcripts

This local program exports conversations through Bee CLI 0.7.1 or newer. It
starts only read commands and ships off by default. You need Node.js 24 or
newer and a Bee CLI installation already signed in to the account you want
to export.

From this directory, run `pnpm install --frozen-lockfile` to install the
development tools. The exporter itself has no runtime dependencies.

Save this example as a JSON file outside the export directory:

```json
{
  "enabled": false,
  "out": "/made-up/path/bee-export",
  "since": "2026-01-01",
  "states": ["COMPLETED"],
  "summaries": false,
  "bee": "bee",
  "allow_proxy": false,
  "group_read": false,
  "timeout_ms": 30000,
  "max_pages": 5,
  "max_fetches": 50
}
```

Set `out` to a new or empty directory under an existing parent. Choose the
earliest UTC date to include, then set `enabled` to `true`.

```sh
node src/cli.ts check --config /made-up/path/bee.json
node src/cli.ts run --config /made-up/path/bee.json
```

`check` reports what that run would write or withdraw without saving progress.
Each call can take up to 30 seconds. By default one run lists up to five pages
of 20 and fetches up to 50 conversations. A partial run saves its place. Repeat
`run` to finish the pass. Every complete pass fetches eligible conversations
again to pick up edits.

The exporter keeps one transcript per conversation. It leaves out structured
locations and suggested links. Optional AI summaries go into a separate
`summaries` directory. Transcripts and summaries are plain text, with mode 600
in mode 700 directories by default. `group_read` changes the two export trees
to 640/750 for a mount whose reader is in the owning group. The account binding
and state stay private to the owner. The program refuses an unverified or
changed account. A proxy requires `allow_proxy`.

A conversation absent from two complete listings is eligible for withdrawal.
Scope changes and removed transcript or summary content take effect after a
successful complete pass. If the run would empty the export or remove more than
five and more than half of the exported conversations, inspect `check` before
using `run --confirm-removals`.

Setting `enabled` back to `false` pauses collection and keeps exported files.
To take back exported copies, run `withdraw --config <file>` to preview and
add `--confirm` to remove the owned files. This command works offline with
either switch setting. Remove the relevant Foundry connectors to take back
their imported copies as well.

See [the local install guide](../local/README.md#bee-transcripts-off-by-default)
for mounting the exports. Scheduling is left to the operator.
