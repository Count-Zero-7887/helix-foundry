# P1B. Finance evidence database, in DuckDB

**Status:** written for review. Not ready to start. **Size:** medium. **Targets:** `release-0.1`. **Order:** parallel with P1A; both follow `plans/tasks/P1-shared-keys.md`, which is part of this brief.

## Why

The owner's finance figures arrive in three forms: tables in the HTML body of an email, PDF attachments, and Excel workbooks. The trusted ledger is a separate application, Sibyl, which keeps reviewed, reconciled amounts in its own DuckDB database and decides what is approved. Values read from mail and workbooks must not become trusted figures on their own, and every value must trace back to the exact bytes it came from.

This task builds the place those values go: a DuckDB database of **evidence**, written by extraction jobs, each value tied to its source by the shared evidence reference, and published as read-only snapshots for Sibyl and other applications to read.

Not in this task: any write to Sibyl or its database; approval or promotion of an amount; PDF text extraction (PDFs are recorded as sources and marked unextracted); reading the live mail archive (an adapter is specified, tested on fixtures, and checked live by the reviewer after P1A merges); any real finance data.

## The shape

```text
mail archive (P1A, read-only role) ─┐
finance-excel/ (workbook copies)   ─┼─► finance-evidence ──► evidence.duckdb ──► snapshots/*.duckdb (read-only) ──► Sibyl, apps
finance-pdfs/ (P1A)                ─┘
```

**`finance-evidence/`**, a new top-level folder: a Python 3.12 program, managed with `uv`, with pinned dependencies: `duckdb`, `openpyxl` for workbooks, and `lxml` for HTML. Python because the owner's finance tools and Sibyl's checks already use Python with DuckDB. Its tests run on `pytest`.

## Sources

- **Mail bodies.** From the archive: for each `message_key` and `body_revision`, the body string and content type, exactly as P1A stores them. Through an adapter with one method, `bodies(since_revision)`, returning records in that shape. Two implementations: one over PostgreSQL through DuckDB's `postgres` extension, read-only, as the archive's `analytics_reader`; one over a JSON fixture file. Tests use the fixture.
- **Workbooks.** `.xlsx` files in a folder the owner fills by hand, read and never written. A file is identified by its `file_sha256`; a re-copied, changed workbook is a new source.
- **PDFs.** For each saved attachment the archive reports, a source row with `attachment_key`, path and `file_sha256`, state `unextracted`.

## What is extracted

**From HTML bodies:** every `<table>`, as rows of cells (text of each cell, whitespace collapsed). A table is a candidate when one of its header rows names at least an amount column and one of an invoice, PO or reference column, by a configurable list of header words (made-up defaults: `amount`, `total`, `invoice`, `invoice #`, `po`, `reference`, `vendor`, `date`, `currency`). Each candidate row gives one **extraction** per mapped field.

**From workbooks:** the sheets and columns named in a mapping file, one entry per workbook name pattern: which sheet, which header row, which columns are invoice number, vendor, date, amount and currency. Workbooks matching no entry are recorded as sources with state `unmapped` and read no further.

**Values.** An amount is stored as a decimal (DuckDB `DECIMAL(18,2)`) parsed from the cell's text: thousands separators and a leading currency sign removed, parentheses read as negative; text that does not parse is kept and the extraction marked `unparsed`. Never a float. Currency is the cell's code or sign when present, otherwise the mapping's default, otherwise `unknown`. The raw cell text is always kept beside the parsed value.

Every extraction carries: its evidence reference (`P1-shared-keys.md`), the field, the raw text, the parsed value, the currency, and `extraction_version`, a string naming the extractor and its rules, changed whenever they change.

## The database

One file, `evidence.duckdb`, with **one writer**: the `finance-evidence` program, holding the file only while it runs. Names below are required; types and extra columns are the builder's.

| Table | One row per | Holds |
|---|---|---|
| `sources` | source revision | its evidence reference without locator, kind, path or key, `file_sha256` or `body_revision`, state (`extracted`, `unextracted`, `unmapped`, `failed`), first seen |
| `extractions` | extracted value | `extraction_id`, the full evidence reference, field, raw text, parsed value, currency, `extraction_version`, extracted time |
| `candidates` | candidate obligation | a key from vendor and invoice number as normalised text, and the current state: `pending`, `changed` |
| `candidate_evidence` | link | candidate and extraction |
| `runs` | run | start, end, counts, outcome |

**Identity and retries.** `extraction_id` is SHA-256 of the evidence reference, the field and `extraction_version`. Running again over the same bytes with the same version writes nothing new. A new body revision or a new workbook copy is a new source with new extractions; the old ones stay and still resolve.

**Candidates.** Extractions with the same normalised vendor and invoice number support one candidate, from any mix of sources. When their amounts disagree, the candidate is `changed` and every figure stays, each tracing to its bytes. This database never says which figure is right.

**No trusted amounts here.** The words "approved", "trusted" and "promoted" appear in no table or column of this database. Approval belongs to Sibyl: a later task reads Sibyl's own review receipts and shows them beside the evidence, read-only.

## Snapshots

At the end of each successful run, the program writes a copy to `snapshots/evidence-<UTC time>.duckdb`, through a temporary name and a rename, and updates `snapshots/current` to name it. Readers open snapshots read-only and never the live file. Keep the newest 14 snapshots; remove older ones.

## Running it

- `finance-evidence run --config <file>` and `check --config <file>` (reads, extracts in memory, reports counts by source and state; writes nothing).
- A lock, as in `bee-export`, so two runs never overlap.
- What may be printed: counts, ids, keys, states. Never a cell's text, an amount, a vendor name or a file name.

## Files you may change

- new: everything under `finance-evidence/`; `.github/workflows/finance-evidence.yml` (install with `uv`, type-check with `mypy --strict` on `finance-evidence/src`, test with `pytest`)
- `local/README.md`: one section, "Finance evidence (off by default)"
- `.gitignore`: only to ignore `finance-evidence/.venv`

Nothing under `backend/`, `src/`, `contract/`, `agent-host/`, `bee-export/` or `mail-archive/`.

## Tests

All on made-up data, including the shared fixtures. Workbooks are generated by the tests with `openpyxl`; no binary fixture is committed.

1. The shared fixtures: two messages with the same subject give two candidates' worth of evidence for invoice `1001`, amounts `4,500.00` and `5,400.00`, each tracing to its own `message_key` and `body_revision`; the candidate is `changed`.
2. A correction: the revised body (`4,750.00`) is a new source; the first revision's extraction still resolves to its exact bytes.
3. A retry: running twice over the same inputs writes no new rows.
4. A version change: changing `extraction_version` gives new extractions beside the old.
5. HTML: nested tables, `<th>` header rows, cells with line breaks, a table with no amount column (not a candidate), and the locator counting exactly as `P1-shared-keys.md` says.
6. Amounts: `4,500.00`, `$4,500.00`, `(120.00)`, `4500`, `4.500,00` with a mapping that says so, and `TBD` (kept, `unparsed`). Each stored as a decimal or marked, never a float.
7. A workbook: the mapped sheet and columns give extractions with the right sheet and cell; an unmapped workbook is a source marked `unmapped`; a re-copied workbook with one changed cell is a new source and the candidate shows both figures.
8. PDFs: recorded as sources, `unextracted`, no extraction.
9. HTML, workbook and PDF evidence for the same invoice support one candidate.
10. Snapshots: written atomically, opened read-only by a second process while a run writes the live file, the newest 14 kept.
11. `check` writes nothing: the database and snapshots are byte for byte as before.
12. Two runs at once: the second exits non-zero and writes nothing.
13. Privacy: distinctive made-up vendor names, amounts and file names appear in no printed output or log line.
14. The adapter: the fixture implementation and a test double of the PostgreSQL one return the same records for the same input.

## Gates

In `finance-evidence/`: `uv sync --frozen`, `uv run mypy --strict src`, `uv run pytest`. Root, before and after: `pnpm lint` and `pnpm test`, to show nothing outside changed.

## Still to be checked by the reviewer

- after P1A merges, the PostgreSQL adapter against the archive on a stack with made-up mail, as `analytics_reader`
- with the owner's leave, one real run over one owner-chosen workbook copy into a throwaway folder, printing counts only

## When you finish

Replace the pull request description with: what you built, each file, the schema beyond the required names, the gate results, which choices here you think are wrong, and anything not done. Mark the pull request ready for review. Do not merge it.

## Open questions for the owner

1. The real workbook mapping: which workbooks, sheets and columns. Kept on the owner's machine, never in this repository.
2. Whether PDF amounts are needed for the first finance answer. If so, a PDF parser and its fixtures are a task of their own.
