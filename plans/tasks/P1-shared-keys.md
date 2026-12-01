# P1. Keys and evidence references shared by P1A and P1B

P1A (the finance mail archive) and P1B (the finance evidence database) are built in parallel. They meet only through what this file defines. Neither changes it alone; a change goes through review and updates both briefs.

All hashes are lowercase hex SHA-256. `NUL` is one zero byte. Text is UTF-8.

## Keys

| Key | Formed as | Names |
|---|---|---|
| `account_key` | SHA-256 of the Graph account id (`/me` `id`) | the mailbox an archive belongs to |
| `message_key` | `m.` + SHA-256(account id, NUL, immutable message id) | one message, stable across folder moves |
| `body_revision` | SHA-256 of the body's `content` string exactly as Graph returned it, as UTF-8 bytes | one version of a message's body |
| `attachment_key` | `a.` + SHA-256(`message_key`, NUL, attachment id) | one attachment of one message |
| `file_sha256` | SHA-256 of a file's bytes | one exact file: an attachment's bytes or a workbook copy |

Immutable ids are case-sensitive and compared byte for byte. A short form of any hash (its first 8 characters) is for display and file names only, never for identity.

## An evidence reference

Every extracted value points at exactly one of these, as JSON with keys in this order:

```json
{"kind": "mail_body", "message_key": "m.…", "body_revision": "…", "locator": {"table": 0, "row": 3, "column": 2}}
{"kind": "pdf", "attachment_key": "a.…", "file_sha256": "…", "locator": {"page": 1}}
{"kind": "excel", "file_name": "made-up.xlsx", "file_sha256": "…", "locator": {"sheet": "Invoices", "cell": "D7"}}
```

- `table`, `row` and `column` count from 0, in document order, over `<table>`, `<tr>` and `<td>`/`<th>` elements of the HTML body, nested tables included in order.
- `page` counts from 1.
- `cell` is A1 notation; `sheet` is the sheet's name as stored in the workbook.

A reference never changes once written. A corrected email is a new `body_revision`; a re-copied workbook is a new `file_sha256`. The old reference still resolves.

## What P1A guarantees P1B

For every `message_key` and `body_revision` it reports, the archive can return the exact body string and its content type. For every `attachment_key` with a saved file, it can return the file path and `file_sha256`, and the bytes at that path hash to it.

## Made-up fixtures

Both builds share one set of made-up fixtures, described here so they agree: account id `made-up-account-1`; two messages with the same subject, `Invoice 1001`, from `billing@vendor.example.com`, one with an HTML table showing amount `4,500.00 USD`, the other `5,400.00 USD`; and a corrected revision of the first showing `4,750.00 USD`. A workbook `made-up-invoices.xlsx` with sheet `Invoices` holding invoice `1001` at `4,500.00`.
