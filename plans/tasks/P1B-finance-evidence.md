# P1B. Finance evidence database, in DuckDB

**Status:** implemented for review. **Size:** medium. **Targets:** `release-0.1`. **Order:** parallel with P1A. Both follow `plans/tasks/P1-shared-keys.md` and use `plans/tasks/p1-fixtures/`, which are part of this brief.

## Why

The owner's finance figures arrive in three forms: tables in the HTML body of an email, PDF attachments, and Excel workbooks. The trusted ledger is a separate application, Sibyl, which keeps reviewed, reconciled amounts in its own DuckDB database and decides what is approved. Values read from mail and workbooks must not become trusted figures on their own, and every value must trace back to the exact bytes it came from, for as long as the value exists.

This task builds the place those values go: a DuckDB database of **evidence**, written by one program, each value tied to its source by the shared evidence reference, and published as read-only snapshots for Sibyl and other applications.

Not in this task: any write to Sibyl or its database; approval or promotion of an amount; PDF text extraction (PDFs are kept as sources, unextracted); any real finance data. Sibyl's approval and promotion receipts are a later integration task.

## The shape

```text
mail archive (P1A, analytics_reader) ─┐
finance-excel/ (filled by hand)      ─┼─► finance-evidence ──► evidence.duckdb ──► snapshots/ (read-only) ──► Sibyl, apps
                                      │          └──► workbooks/by-hash/ (kept copies)
```

**`finance-evidence/`**, a new top-level folder: a Python 3.12 program, managed with `uv`, with pinned dependencies `duckdb`, `openpyxl` and `lxml`. Python because the owner's finance tools and Sibyl's checks already use Python with DuckDB. Tests run on `pytest`.

## Sources

- **Mail.** Read exactly as `P1-shared-keys.md` says: a full rescan of body observations and saved attachments, in one read-only `REPEATABLE READ` transaction, as `analytics_reader`. Through an adapter with one method, `scan()`, returning those two result sets. Two implementations: over PostgreSQL through DuckDB's `postgres` extension; over the fixture files. Tests use the fixtures.
- **Workbooks.** `.xlsx` files in an input folder the owner fills by hand, which the program reads and never writes. For each: copy its bytes to `workbooks/by-hash/<first 2>/<file_sha256>.xlsx` (a temporary file, then a link or rename that never replaces a different file), hash that copy, and extract from that copy only. The kept copy is the source; the input file may be overwritten or removed later and every citation still resolves.
- **PDFs.** For each saved attachment the scan returns: a source with its `attachment_key` and `file_sha256`, state `unextracted`.

## What is extracted

**From HTML bodies.** Every table, with locators as `P1-shared-keys.md` defines. A table is a candidate table when one of its header rows names an amount column and an invoice, PO or reference column, by header words: `amount`, `total`, `invoice total` mean role `total`; `subtotal` means `subtotal`; `tax`, `vat` mean `tax`; `invoice`, `invoice #`, `invoice no` mean the invoice number; `po`, `purchase order` mean the PO number; `vendor`, `supplier` mean the vendor. Matching is on the header cell's text, case-folded, trimmed. A nested table's header row is looked for in that table. A table nested anywhere inside a candidate table is part of it: its own header words give its values' fields and roles, and it needs no invoice column of its own. Each value cell in a candidate table gives one extraction, with its field and, for amounts, its role.

**From workbooks.** A private mapping file, one entry per workbook name pattern: the sheet, the header row, which columns are invoice number, vendor, date, and which are amounts with which role, and the workbook's decimal separator. A workbook matching no entry is a source with state `unmapped`. The kept copy is opened twice: with `data_only=True` for cached values and with `data_only=False` for formulas. A cell holding a formula with no cached value is `unevaluated`, its formula text kept, no value; a cell with neither is blank and gives no extraction.

**Amounts.** Parsed to `DECIMAL(18,2)`, never a float. The decimal separator is `.` with `,` as thousands, unless a workbook mapping says `,`. Parentheses mean negative. A leading or trailing three-letter currency code is taken as the currency. A sign shared by several currencies (`$`) gives a currency only through a matching setting (the mapping's, or the HTML default in the config file); without one it is `unknown`. Otherwise the mapping's default; otherwise `unknown`. Text that does not parse is kept, marked `unparsed`. The raw text is always kept.

**Attribution.** Every mail extraction is `authored`, `quoted` or `uncertain`, by the split `P1-shared-keys.md` defines: a value in a table inside a quoted part is `quoted`. Workbook extractions are `authored`.

**Each extraction** carries its evidence reference, field, role (for amounts), attribution, raw text, parsed value, currency, state (`parsed`, `unparsed`, `unevaluated`) and `extraction_version`, a string naming the extractor and its rules, changed whenever they change.

**`extraction_id`** is SHA-256 of: the reference in canonical form, NUL, the field name, NUL, `extraction_version`. The worked example in `p1-fixtures/expected.json` must come out exactly.

## Candidates

A candidate is one invoice: a normalised vendor and a normalised invoice number, both required.

- **Normalisation:** Unicode NFKC, case-folded, every character that is not a letter or digit removed. `Made-Up Vendor LLC` and `made up vendor, llc` are the same vendor. Leading zeros are kept: `0999` and `999` are different invoices.
- **Linking.** A row with its own supplier and invoice number links to that invoice, even when the same body quotes another invoice. Keep its authored or quoted attribution. Rows without both identifiers may inherit one unambiguous invoice from the enclosing identified table in the same attribution part. A missing identifier in an otherwise unidentified row stays unassigned. When an amount has several possible invoices, keep the amount and its citation unassigned. Quoted identifiers cannot supply an authored row’s missing identity.
- **PDFs.** A PDF source is linked to a candidate through its message, only when every body observation of that message names the same one candidate. If its body observations disagree (a message first naming invoice `1001`, then corrected to `1002`), the PDF stays a citable source, unassigned: nothing in the archive says which revision it came with, and a matching invoice elsewhere is not such evidence. The link is of kind `same_message` and carries no amount.
- **Disagreement.** Only `authored` amounts are compared, and only with the same role and the same known currency. `quoted` and `uncertain` amounts are kept and linked, each with its citation, and never make a candidate `changed`. Two `total` amounts in one currency that differ make the candidate `changed`; a subtotal and a tax never conflict with a total. An `unknown` currency is never compared. Every figure stays, each tracing to its bytes. This database never says which is right.

## The database

One file, `evidence.duckdb`, with **one writer**: this program, holding the file only while it runs. Names below are required; types and extra columns are the builder's.

| Table                  | One row per     | Holds                                                                                                                                                                      |
| ---------------------- | --------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `sources`              | source          | its reference without locator, kind, `file_sha256` or body observation, kept-copy path for workbooks, state (`extracted`, `unextracted`, `unmapped`, `failed`), first seen |
| `extractions`          | extracted value | `extraction_id`, the full reference, field, role, raw text, parsed value, currency, state, `extraction_version`, `candidate_id` or `unassigned`                            |
| `candidates`           | invoice         | `candidate_id` from the normalised vendor and number, state `pending` or `changed`                                                                                         |
| `candidate_sources`    | link            | candidate, source, link kind (`extraction`, `same_message`)                                                                                                                |
| `invoice_observations` | linked amount   | as described above                                                                                                                                                         |
| `runs`                 | run             | start, end, counts, outcome                                                                                                                                                |

**Retries.** Running again over the same bytes with the same `extraction_version` adds no row to `sources`, `extractions`, `candidates` or `candidate_sources`; only `runs` gains one.

**No trusted amounts here.** The words "approved", "trusted" and "promoted" appear in no table or column name.

**For the accuracy check.** Each snapshot holds `invoice_observations`, with one row per linked amount from each source revision’s current interpretation. It includes the vendor and invoice number as the source wrote them, amount, currency, role, attribution and evidence reference. Use the same current interpretations to decide whether an invoice is `changed`. Reprocessing the same bytes can supersede an earlier interpretation, including when the new rules yield zero values. The `extractions` table keeps all parser versions for audit. A revised email body or workbook has its own source identity and can still establish a disagreement. Claude checks the published observations against Oracle Fusion in a later step.

## Snapshots

At the end of each successful run:

1. Write a standalone copy, transactionally consistent, to a temporary file in `snapshots/` (DuckDB `ATTACH` of the new file and `COPY FROM DATABASE`).
2. Open it read-only from a separate connection and check its row counts against the live file.
3. Rename it to `snapshots/evidence-<UTC time>.duckdb`.
4. Switch `snapshots/current`, a one-line text file naming the snapshot, by writing a temporary file and renaming it over the old.
5. Only then remove snapshots beyond the newest 14.

Readers read `current`, then open that file read-only, never the live file. A snapshot names workbook copies by path relative to the evidence folder, so restoring the evidence folder (`evidence.duckdb`, `snapshots/`, `workbooks/`) restores its workbook citations. Restoring mail and PDF citations also requires the archive database and PDF directory.

## Running it

- `finance-evidence run --config <file>` and `check --config <file>` (reads, extracts in memory, reports counts by source and state; writes nothing).
- A lock, as in `bee-export`, so two runs never overlap.
- What may be printed: counts, ids, keys, states. Never a cell's text, an amount, a vendor or a file name.

## Files you may change

- new: everything under `finance-evidence/`; `.github/workflows/finance-evidence.yml` (install with `uv`, check types with `mypy --strict` on `finance-evidence/src`, test with `pytest`)
- `local/README.md`: one section, "Finance evidence (off by default)"
- `.gitignore`: only to ignore `finance-evidence/.venv`

Nothing under `backend/`, `src/`, `contract/`, `agent-host/`, `bee-export/`, `mail-archive/` or `plans/tasks/p1-fixtures/`.

## Tests

All on made-up data. The fixtures in `p1-fixtures/` are read as they are. Workbooks are generated by the tests with `openpyxl`; no binary workbook is committed.

Mail:

1. Fixture `m1`: its three locators, texts and roles exactly as `expected.json`; the worked `extraction_id` exactly; the quoted `0999` line yields no extraction (it is not in a table).
2. Fixtures `m1` and `m2`: one candidate for vendor `Made-Up Vendor LLC`, invoice `1001`, with totals `4,500.00` and `5,400.00` USD: `changed`. `m1`'s subtotal and tax are linked and do not conflict.
3. `m1`'s correction: a new body observation with new extractions; the first observation's extractions still resolve to their exact bytes.
4. Fixture `m3`: its `text` and `html` observations are two sources with one `body_revision`, each reference carrying its own `content_type`.
5. `m2`'s PDF: a source `unextracted`, linked to the candidate as `same_message`, with no amount.
6. A body names two invoices and an amount outside either identified row or table. That ambiguous amount is unassigned and the PDF links to neither. An explicitly identified invoice row still belongs to its own invoice.
7. A row with a vendor and no invoice number: `unassigned`.
8. A reply whose own table gives invoice `1001` a total of `4,900.00 USD` and whose quoted earlier message has a table giving `4,500.00 USD`: the first `authored`, the second `quoted`, each with its citation; the candidate is not `changed` by the quoted figure; both rows appear in `invoice_observations` with their attribution. Repeat with an authored row explicitly identifying the supplier and invoice 1001 and a quoted row explicitly identifying the supplier and invoice 0999. Both amounts must reach `invoice_observations` under their own invoice, attribution and citation.
9. A message whose first body names invoice `1001` and whose corrected body names `1002`, with a PDF saved after the correction: the PDF is a citable source, unassigned, linked to neither candidate. Also save the PDF before the correction: the current snapshot drops its inferred invoice link after the correction, the PDF citation survives and the prior immutable snapshot retains its original contents.

Workbooks:

10. A mapped workbook: extractions with sheet and cell; roles and currency as mapped; a formula with a cached value read as its value; one with none `unevaluated`.
11. Decimal separators: `4,500.00`, `$4,500.00`, `(120.00)`, `4500`; and `4.500,00` with a mapping that says `,`; `TBD` kept and `unparsed`; `$100.00` with no currency setting is `unknown` and not compared. Each a decimal or marked; never a float.
12. Overwrite, restart, remove: a workbook at one name gives a value; the same name overwritten with a changed cell, then a run; then the input removed. Both the old and the corrected citations open their kept copies and reproduce their values. The candidate is `changed` if they are totals that differ.
13. An unmapped workbook: a source `unmapped`, nothing extracted, its kept copy made.

Retries and snapshots:

14. Run twice over the same inputs: zero new rows outside `runs`. Change `extraction_version`: new extractions beside the old.
15. A snapshot opened read-only by a second process while a run writes the live file; a run interrupted before the pointer switch leaves `current` naming the previous, complete snapshot; one interrupted after it names the new one, which opens; pruning removes only older snapshots, only after the switch.
16. `check` writes nothing: the database, snapshots and workbook copies byte for byte as before. Two runs at once: the second exits non-zero and writes nothing.
17. Privacy: distinctive made-up vendors, amounts and file names appear in no printed output or log line.
18. The adapter: the fixture implementation and a double of the PostgreSQL one return the same records for the same input, in the order the shared queries give.

## Gates

In `finance-evidence/`: `uv sync --frozen`, `uv run mypy --strict src`, `uv run pytest`. Root, before and after: `pnpm lint` and `pnpm test`, to show nothing outside changed.

## Still to be checked by the reviewer

- once P1A exists: this program's PostgreSQL adapter against P1A's PostgreSQL 17 archive holding the fixtures, as `analytics_reader`, giving the same evidence as the fixture adapter
- a restore of everything a citation can point at: the evidence folder, P1A's PostgreSQL archive and its PDF folder, into a clean place; then every citation in the newest snapshot reopened
- with the owner's leave, one real run over one owner-chosen workbook copy into a throwaway folder, printing counts only

## When you finish

Replace the pull request description with: what you built, each file, the schema beyond the required names, the gate results, which choices here you think are wrong, and anything not done. Mark the pull request ready for review. Do not merge it.

## Open questions for the owner

1. The real workbook mapping: which workbooks, sheets and columns. Kept on the owner's machine, never in this repository.
2. Whether PDF amounts are needed for the first finance answer. If so, a PDF parser and its fixtures are a task of their own.

## What changed in this brief

Revised on 2026-12-01 after review:

- The archive reader read "since" a hash, which cannot order anything or see a late PDF. It is now a full rescan of a consistent snapshot, with pinned queries and columns, made idempotent by the keys.
- Workbooks are copied by hash and extracted from the copy, so an overwritten or removed input never breaks a citation.
- Candidates need both identifiers, with normalisation pinned; amounts are compared only by role and currency; ambiguous rows stay `unassigned`; PDFs link only through an unambiguous message and carry no amount.
- Decimal separators, unknown currencies and unevaluated formulas are specified.
- Snapshots are verified before the pointer switches and pruned only after.
- Literal fixtures shared with P1A replace prose.
- Tests: 16, up from 14.

Revised again on 2026-12-01 after the second review:

- Every mail figure is `authored`, `quoted` or `uncertain`, by the split now in `P1-shared-keys.md`; only authored figures can make a candidate `changed`. Test 8.
- A PDF on a message whose revisions name different invoices stays unassigned. Test 9.
- `$` needs a currency setting; workbooks are opened in both formula and value mode.
- Snapshots publish `invoice_observations` for Claude's accuracy check against Oracle Fusion, which is outside this program.
- The restore proof covers the mail archive and PDFs too.
- Tests: 18.
