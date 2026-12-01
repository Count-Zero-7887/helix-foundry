# P1. The contract shared by P1A and P1B

P1A (the finance mail archive) and P1B (the finance evidence database) are built in parallel. They meet only through this file and the fixtures in `plans/tasks/p1-fixtures/`. Neither changes them alone: a change goes through review and lands in both pull requests at once, byte for byte the same.

All hashes are lowercase hex SHA-256. `NUL` is one zero byte. Text is UTF-8.

## Keys

| Key | Formed as |
|---|---|
| `account_key` | SHA-256 of the Graph account id (`/me` `id`) |
| `message_key` | `m.` + SHA-256(account id, NUL, immutable message id) |
| `body_revision` | SHA-256 of the body's `content` string exactly as Graph returned it, as UTF-8 bytes |
| `attachment_key` | `a.` + SHA-256(`message_key`, NUL, attachment id) |
| `file_sha256` | SHA-256 of a file's bytes |

- Ids are case-sensitive and compared byte for byte.
- **A body observation** is the triple (`message_key`, `body_revision`, `content_type`). The same characters received once as `text` and once as `html` are two observations with the same `body_revision`; fixture `m3` is that case.
- A hash identifies content. It never orders anything: fixture `m1`'s corrected revision hashes lower than its first.
- A short form of a hash (its first 8 characters) is for display only, never identity, never a path.

## An evidence reference

Every extracted value points at exactly one, as JSON with exactly these keys in this order:

```json
{"kind":"mail_body","message_key":"m.…","body_revision":"…","content_type":"html","locator":{"table":0,"row":1,"column":2}}
{"kind":"pdf","attachment_key":"a.…","file_sha256":"…","locator":{"page":1}}
{"kind":"excel","file_sha256":"…","file_name":"made-up.xlsx","locator":{"sheet":"Invoices","cell":"D7"}}
```

**Canonical form,** wherever a reference is hashed or compared: UTF-8 JSON, keys in the order above, no whitespace, non-ASCII characters as themselves, not escaped.

**HTML locators.** Count from 0.
- `table`: every `<table>` element in document order, by its opening tag, nested ones included.
- `row`: the table's own `<tr>` elements, in order. A row of a table nested inside a cell belongs to the nested table, not the outer one.
- `column`: the row's own `<td>` and `<th>` elements, in order. `colspan` does not change the count.
- A cell's text is its own text, whitespace collapsed and trimmed, without the text of any table nested in it.

`page` counts from 1. `cell` is A1 notation; `sheet` is the sheet's stored name.

A reference never changes once written, and always resolves: a corrected email is a new body observation; a re-copied workbook is a new `file_sha256`; the old bytes are kept.

## How P1B reads the archive

For this first build, **P1B rescans everything, every run**, and its keys make the rescan add nothing that is already there. There is no "since" and no ordering.

One run opens one read-only transaction with `REPEATABLE READ` isolation, as the role `analytics_reader`, and reads two result sets:

```sql
-- body observations
SELECT b.message_key, b.body_revision, b.content_type, b.body, m.subject, m.sender, m.received_at
FROM archive.bodies b JOIN archive.messages m USING (message_key)
ORDER BY b.message_key, b.body_revision, b.content_type;

-- saved attachment files
SELECT a.attachment_key, a.message_key, a.name, a.content_type, a.file_sha256, a.file_path
FROM archive.attachments a
WHERE a.file_state = 'saved'
ORDER BY a.attachment_key;
```

P1A guarantees these columns exist with these types: `message_key`, `body_revision`, `attachment_key`, `file_sha256` `text`; the body's `content_type` `text`, either `html` or `text` (the attachment query's `content_type` is the attachment's MIME type, such as `application/pdf`); `body` `text`, the string exactly as received; `subject`, `sender`, `name`, `file_path` `text`; `received_at` `timestamptz`; `file_state` `text`. `file_path` is relative to the PDF folder. The bytes at a saved path always hash to its `file_sha256`. A PDF that finishes downloading after a run is simply found by the next.

## Quoted and authored parts of a body

Shared by P1A's rendering and P1B's attribution, so both call the same text quoted:

- **HTML.** Quoted: the content of a `<blockquote>`; and an element whose `id` is `divRplyFwdMsg` or whose `class` includes `gmail_quote`, with everything after it in document order. Everything else is authored.
- **Text.** Quoted: lines beginning `>`. Uncertain: everything from a line `-----Original Message-----`, or from a `From:` line directly followed by a `Sent:` line. Everything else is authored.

A table inside a quoted part is quoted, nested tables included.

## Fixtures

`plans/tasks/p1-fixtures/`, used as they are by both suites; neither suite redefines them:

- `messages.json`: account `made-up-account-1`, and five body observations: `m1` with an invoice table, a nested subtotal-and-tax table and a quoted older invoice; `m1`'s correction; `m2` with the same subject, a different amount and one PDF; `m3` as text; `m3`'s same characters as HTML. Each carries its literal keys and hashes.
- `invoice-1001.pdf`: the 614-byte PDF attached to `m2`.
- `expected.json`: `m1`'s exact plain-text rendering; its three locators with text and role; one worked `extraction_id`; the PDF's hash and size.

A suite that computes a different value from these files has a bug; the files are not edited to match it.
