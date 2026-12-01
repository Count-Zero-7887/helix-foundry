# C7. Outlook mail, through a read-only Microsoft 365 gateway

**Status:** revised three times after review, and waiting for a look at the third revision. Not ready to start. **Size:** large. **Targets:** `release-0.1`. **Order:** needs C1, which is merged. C8 (Teams) follows it and reuses its gateway client. See "What changed in this brief" at the end.

## Why

The owner wants mail in Foundry beside the files already imported, so a question can be answered from both. Microsoft 365 is reached through one route only, which is decided and not this task's to reopen: an independently run n8n workflow, the **gateway**, that takes a read request, checks it against a read-only allowlist, calls Microsoft Graph with a saved sign-in, and returns Graph's answer.

This task adds a connector kind, `m365_outlook`, that reads chosen mail folders through that gateway into a table of messages, a table of attachment details, and one document for each message. It also adds the gateway client that C8 will share.

Not in this task: Teams (that is C8); attachment contents; any write to the mailbox; a form in the site; and any real mail. The connector is created through the API, as C1's was before C5.

## The gateway

From the outside, the gateway is one HTTPS address. Its full address, path included, is its only lock: whoever has it can read the mailbox. So it is a secret.

**A request** is a `POST` of JSON to that address:

```json
{
  "method": "GET",
  "path": "/me/mailFolders/inbox/messages",
  "query": { "$select": "id,subject", "$top": "50" },
  "headers": {
    "Prefer": "IdType=\"ImmutableId\""
  },
  "cred": "outlook"
}
```

**An answer** is JSON: `{"status": 200, "body": {…}, "etag": "…", "headers": {…}}`. `status` and `body` are Graph's. `headers` may hold `retryAfter`.

What the gateway does with a request, read from its validation step:

- It allows a `GET` on paths under `/me/messages` and `/me/mailFolders`, and refuses any path ending in `/content` or `/$value`.
- It passes on three request headers and drops every other: `consistencylevel`, `if-match` and `prefer`.
- It sends each `query` key and value to Graph URL-encoded, keeping `$` and `@` in keys as they are.
- It refuses a path with `..`, `//` or an encoded slash.
- A refusal by the gateway comes back with `status` 403 and `body.error.code` `blocked_by_gateway`, or `status` 400 and `bad_path` or `bad_query`.
- An address the gateway does not know, or a gateway that is switched off, answers with an HTTP 404 from n8n itself, not a JSON answer.

The connector sends `GET` and nothing else, and one header and nothing else: `Prefer`, with exactly the value above. `IdType="ImmutableId"` makes Graph's message ids stay the same when a message moves between folders. Bodies are not asked for as plain text: Graph's own conversion to text loses where a quotation starts and ends, so bodies come as Graph keeps them, usually HTML, and the connector converts them itself (see "The text").

## The secret

- The gateway's full address is the connector's credential: `api_key` in the API, sealed like every other connector key. It never goes in the settings.
- It must be `https`. Nothing turns off certificate checks.
- **Hint**, where the site shows which key a connector has: the scheme and host only. Never the path.
- **The client.** Calls go out through Foundry's guarded client (`Guard.HTTPClient`), with redirects turned off: a redirect is a failure, never followed. Every request goes to the sealed address and nowhere else, continuations included.
- No log line, warning, error, row, document, test name or test output holds the path or query of the address. Every error from a call is rewritten to name the kind of failure and nothing of the address, whether the failure is HTTP's own or an error inside a gateway answer that came back with HTTP 200. Test 27 holds both.
- A local install's configuration already lets connectors reach private addresses (`foundry.connectors.allow_private_hosts`), which a gateway on a private network needs. Do not change it.

## Settings

```json
{
  "folders": ["inbox", "sentitems"],
  "since": "2026-01-01",
  "buckets": 1,
  "attachments": true
}
```

- `folders`: one to three, distinct, from this list only: `inbox`, `sentitems`, `archive`. No folder id. Drafts, deleted items, junk and outbox are never read.
- `since`: a date, required, with no default. A message received before the first instant of that date in UTC is not this connector's.
- `buckets`: 1 to 8. 1 gives one stream, `mail`. 2 to 8 split messages across `mail_1` to `mail_<n>` by the message's key.
- `attachments`: whether the `attachments` table is read and the `Attachments` line is written. On by default.

**What the server adds.** Two fields that the caller never sets: `account`, the Graph id of the signed-in account, and `folder_ids`, each chosen alias's Graph id. Any value the caller sends for them is ignored.

- `Prepare` checks the settings and makes no network call.
- `Discover` makes the calls: `/me` first, then each folder. On creation it returns `account` and `folder_ids` in `Discovery.Settings`, which the API stores. On an edit, on a new key, and at the start of every sync, it reads `/me` first and compares it with the stored `account` before any other call.

**What may change after creation.** `folders`, `since` and `attachments`. Not `buckets`, which places documents in streams, and never `account`. An edit that changes either is refused, as the local-files connector refuses one.

## Every call the connector makes

All `GET`, all with `cred` `outlook` and the one `Prefer` header. Each `$select` names exactly the fields listed, and the connector reads nothing else from an answer.

1. `/me`, `$select=id`. To learn and to check the account.
2. `/me/mailFolders/<alias>`, `$select=id`. To resolve a folder.
3. `/me/mailFolders/<folder id>/messages`, `$select=id,conversationId,internetMessageId,subject,from,toRecipients,ccRecipients,sentDateTime,receivedDateTime,lastModifiedDateTime,changeKey,isDraft,hasAttachments,webLink,body,uniqueBody`, `$top=50`, and the filter and order below.
4. `/me/messages/<message id>/attachments`, `$select=id,name,contentType,size,isInline`, `$top=50`. Only for a message whose `hasAttachments` is true, and only when `attachments` is on. Never `contentBytes`, and never a path that ends in `/$value` or `/content`.

The dry run and a change read's count use call 3 with `$select=id,isDraft,receivedDateTime` and `$top=1000` in place of the fields and page size above.

**Filters and order.** Graph requires a sort to start with the property the filter names. So:

- A full read: `$filter=receivedDateTime ge <since>` and `$orderby=receivedDateTime asc`.
- A change read: `$filter=lastModifiedDateTime ge <cursor>`, with no `$orderby`. It drops in its own code any message received before `since`.
- The stand-in gateway answers Graph's error for any other combination, as Graph would.

**Paging.** An answer may hold `@odata.nextLink`, a full address at Graph. The connector takes the path and every query parameter from it, checks that the host is `graph.microsoft.com`, the path is `/v1.0/` followed by the path it asked for, and `$select` is unchanged, and sends that path and those parameters to the gateway, its paging token among them, unchanged. A link already followed in this read is a failure. Anything the check refuses is a bad answer. The same holds for the attachment list.

## Keys and identity

- **A message's key** is account-scoped: `o.` followed by the lowercase hex SHA-256 of the account id, a zero byte, and the message's immutable id. It is the row's key, the document's `ExternalID`, and what places it in a bucket.
- **The immutable id** is kept in the row as `graph_id`, for citation and for finding the message again.
- **A message moved** between two chosen folders keeps its key: its row's `folder` changes and its document is updated in place.
- **A copy** is a different message at Graph, with its own id, and gets its own row.
- **The same message twice in one read**, from two pages or two folders while it moves, gives one row and one document offer. Keep the copy whose `lastModifiedDateTime` is later. If both are equal, keep the one whose rendered document has the greater SHA-256, so the choice does not depend on order. `changeKey` is treated as opaque text and never compared.
- **What the stream holds, and what a change read does with it.** The document's version starts with the message's `lastModifiedDateTime` (see "A document"). Foundry publishes a read's documents in batches before the table's rows and before the cursor, so a held document does not prove its row was saved: an attempt that failed in between leaves the document without its row. A change read lists all its pages before it writes anything. Then, for each message, it asks `Held` for the version the stream holds under that key:
  - **Not held, or held with an earlier time:** it writes the row and the attachment rows, and offers the document.
  - **Held with exactly this version:** it writes the row and the attachment rows as listed. Where they are already saved this changes nothing; where a failed attempt saved the document but not the rows, it restores them. `Want` says the document is kept, and nothing is `Put`.
  - **Held with a later time, or the same time and a greater or equal SHA-256 that is not this version:** the stream holds a copy this read cannot account for, from a stale page or from a failed attempt. The change read writes no row and offers no document for any message, and returns `ErrCursorExpired`, so the sync reads in full. The full read takes what the source lists now as the truth for rows and documents together.
  - A held version that does not parse in this form counts as earlier.
- **A move seen in neither folder.** A full read lists one folder after another. A message moved, while it pages, from a folder not yet listed into one already listed appears in neither listing. That full read removes its row and document. When the move gave it a `lastModifiedDateTime` at or after the cursor's time, the next change read lists it again, under the same key, in its new folder. Otherwise it comes back the same way at the next successful full read. Whether Graph moves `lastModifiedDateTime` on a move is a live check.

## Reading

The kind is a `PassKind` and a `ChangeReader`, in the manner of `granola.go` and `granola_changes.go`.

- **Account check.** Every full read and every change read starts with call 1. If the id is not the stored `account`, the sync stops after that one call, permanently refused, saying the gateway now signs in as another account. Nothing is written or removed, and the stored settings, key, cursor and imports are left as they were.
- **A full read** lists every chosen folder in full, counts what is eligible in each stream, and only then writes rows and offers documents. A stream over the deployment's cap fails the sync before any row is written or any document offered.
- **Eligible** means: not a draft, and received at or after `since`. The same rule in a full read, a change read and the dry run.
- **A change read** uses a time cursor, as Granola's does: one time for the connector, taken by `Start` before the full read, and moved back by `ChangeOverlap` when used. It upserts what changed. It cannot see a deletion or a move out of the chosen folders.
- **The cap on a change read.** Foundry lets a change read go over a stream's cap until the next full read, but this kind's full read fails over the cap, so going over would only move the failure to the next full read. Instead, when any eligible message a change read would write is not held, it counts what the source holds now, before writing anything: for each chosen folder, the dry run's listing (the full read's filter, `$select=id,isDraft,receivedDateTime`, `$top=1000`), the same eligibility rule, and each message placed in its stream by its key. When any stream's count passes the cap, the change read writes no row, offers no document, and returns `ErrCursorExpired`; the full read that follows fails over the cap, and every import and the stored cursor stay as they were. The count comes from the source, not from what Foundry holds, so a document a failed attempt published is neither missed nor counted twice, and a deletion makes room at once. The cursor carries no counts. A message that arrives between the count and the writes can take a stream one over; the next full read catches it.
- **The cursor moves** only when every call of that change read succeeded. Any failure leaves it where it was.
- **Deletions and moves out** are found by the next successful full read. On the shipped local plan a full read becomes due 24 hours after the last one. A connector that is paused, or whose full reads fail, keeps a deleted message until a full read succeeds. The README says so, and says where to look: the `messages` table's last full read, `reconciled_at` on the stored connector's synced tables. The dry run does not report it: the test call is given only a workspace and proposed settings, not a stored connector.
- **A settings edit forces a full read.** The cursor carries a digest of `folders`, `since` and `attachments`. A change read whose digest differs returns `ErrCursorExpired`, so the next sync reads in full: an earlier `since` backfills, a folder dropped loses its messages, and the attachment switch takes effect on every row.
- **A folder Graph refuses** (401, 403 or 404) makes the whole sync fail. It never counts as an empty folder, so nothing is removed because access was lost.
- **Drafts** get no row and no document.

## Tables

`messages`, keyed by `key`:

| Column                                   | From                            |
| ---------------------------------------- | ------------------------------- |
| `key`                                    | the account-scoped key          |
| `graph_id`                               | the immutable id                |
| `folder`                                 | the alias, such as `inbox`      |
| `conversation_id`, `internet_message_id` | as Graph gives them             |
| `subject`                                | as Graph gives it               |
| `from_name`, `from_address`              | `from.emailAddress`             |
| `to`, `cc`                               | the addresses, joined with `, ` |
| `sent_at`, `received_at`, `modified_at`  | UTC instants                    |
| `has_attachments`                        | as Graph gives it               |
| `web_link`                               | as Graph gives it, or empty     |
| `authored_text`                          | `known` or `unknown`, see below |

`attachments`, keyed by `message_key` and `id`, only when `attachments` is on: `message_key`, `id`, `name`, `content_type`, `size`. Inline attachments are left out. A change read that upserts a message first deletes its attachment rows, so an attachment that is gone does not stay.

## A document

One for each message row, in `mail` or its bucket, format Markdown.

```markdown
# Revised delivery date

From: Made-up Sender <sender@example.com>
To: owner@example.com
Cc: other@example.com
Sent: 2026-02-03T14:05:00Z
Folder: inbox
Source: Outlook message <made-up-id@example.com>
Attachments: plan.pdf (application/pdf, 12 KB)

We can deliver on Friday.
```

- `ExternalID`: the key. `Title`: the subject, or `(no subject)`. `At`: `sentDateTime`. `URL`: `webLink` when it starts with `https://`, else empty.
- `Version`: `3|`, then `lastModifiedDateTime` in UTC as `20060102T150405.000000Z`, `|`, `a` or `n` for the attachment switch, `|`, and the lowercase hex SHA-256 of the rendered text. A change in what is rendered changes the version even when `changeKey` does not. A new time with the same text only updates the stored document's details: Foundry keeps the document and its text when the text's hash is unchanged.
- The header lines appear in that order and only when they have a value. `Attachments` lists the non-inline attachments' names, types and sizes, never contents.
- **`Source`** names the internet message id. A message that has neither an internet message id nor a `webLink` reads `Source: Outlook message, key <key>`, so it can still be cited and found in the table.

**The text.**

- **Converting.** A body whose `contentType` is `html` is turned into plain text with `golang.org/x/net/html`, already a module of the backend: block elements end lines, links keep their text and their address in brackets, and scripts, styles and comments are dropped. Whitespace runs collapse. A body whose `contentType` is `text` is used as it is.
- **Quoted parts are found before converting.** In HTML: the text inside a `<blockquote>`; and an element whose `id` is `divRplyFwdMsg` or whose `class` includes `gmail_quote`, with everything after it in the document. In plain text: lines that start with `>`. Everything else is authored.
- **Authored text known**: `uniqueBody` has authored text after trimming. That text follows the header. When `uniqueBody` also has quoted parts, they follow under the line `Quoted in this message, not written by the sender:`. The row's `authored_text` is `known`.
- **Authored text unknown**: otherwise, including a `uniqueBody` that is only quoted parts. After the header comes the line `The source does not give this message's own words apart from any quoted earlier messages.` Then, when `body` has content, the line `Full text as received, which may quote earlier messages not written by the sender:` and `body`'s text. The row's `authored_text` is `unknown`.
- A message whose text is empty still gets a document with its header.

## Discover, and the test call

`Discover` with `ForSync` false is a dry run, as C4 made it for local files. It checks the account first. Then, for each folder, it pages that folder with the full read's filter and `$select=id,isDraft,receivedDateTime`, applies the same eligibility rule, and gives one line: `folder <alias>: <n> messages since <date>`, and one line for each stream: `stream <name>: <n> messages`. Then a `a sync would stop:` line for each thing that would: a stream over the cap, an account that is not the stored one. It reads no subject, body or address, and no folder's display name.

With `ForSync` true it checks the account and the folders and nothing more.

## When Graph or the gateway says no

| Answer                                                                                                                                                 | What the sync does                                                                                                                                                                                                                                       |
| ------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Graph `429` or `503`                                                                                                                                   | Waits for `retryAfter` when given, else 5 seconds, then tries again, three times in all. A run waits 60 seconds in all at most: a `retryAfter` longer than what is left is not waited out and never sent early. The sync is refused, to be retried later |
| Graph `401` or `403`                                                                                                                                   | Refused for good, saying the gateway's Outlook sign-in was refused and must be renewed in n8n. Nothing is removed                                                                                                                                        |
| Graph `404` for a folder                                                                                                                               | Refused for good, naming the alias. Nothing is removed                                                                                                                                                                                                   |
| Graph `400`                                                                                                                                            | Refused for good, naming which of the four calls                                                                                                                                                                                                         |
| `blocked_by_gateway`, `bad_path`, `bad_query`                                                                                                          | Refused for good, naming which of the four calls and the gateway's code                                                                                                                                                                                  |
| HTTP 404 from n8n, or an answer that is not the gateway's JSON                                                                                         | Refused, to be retried later, saying the gateway is off or its address changed                                                                                                                                                                           |
| A redirect, a time-out, or no connection                                                                                                               | Refused, to be retried later                                                                                                                                                                                                                             |
| A malformed answer: a missing `value`, a message with no `id`, a time that does not parse, a `nextLink` the paging rule refuses, a link followed twice | Refused for good, naming the field, and nothing from that answer is written                                                                                                                                                                              |

A full read that stops part way publishes no table snapshot, removes nothing it did not see, and moves no cursor. A batch of documents it already published stays published; the next successful read converges.

## What may be logged

Counts, aliases, stream names, the connector's id, which of the four calls, and the kind of a failure. Never a subject, an address, a name, a body, a folder's display name, a message, conversation or account id, a key, or any part of the gateway's address.

## Files you may change

- new: `backend/connector/m365_gateway.go` (the client C8 will share), `backend/connector/m365_outlook.go`, `backend/connector/m365_outlook_changes.go`, and their `_test.go` files
- `backend/connector/connector.go`: an options type for this kind carrying the deployment's per-stream cap, registering the kind, and a `With…` method like `WithLocalFiles`
- `backend/api/service.go` and `backend/workers/foundry-sync-worker/task.go`: that `With…` call, beside `WithLocalFiles`, and nothing else
- `backend/cmd/foundry/foundry.yaml`: `m365_outlook` added to the local plan's `kinds`, and nothing else
- `backend/connector/documents_test.go`: the `documentKinds` entry for this kind
- `backend/syncer/m365_outlook_test.go`, new
- `backend/api/connectors.go` and `backend/api/connectors_test.go`: the config's two conversions, the edit rule, and their tests
- `backend/pb/proto/helix/foundry/v1/types.proto`: a new `M365OutlookConnectorConfig`, and `m365_outlook = 20` in `ConnectorConfig`. Then the files the two regeneration commands rewrite, and `contract/` as `pnpm contract:sync` rewrites it
- `local/README.md`: one short section, "Outlook through a Microsoft 365 gateway"

If the site no longer type-checks because the contract gained a kind, the least change that makes it pass, in `src/shared/wfe.ts` only, and say so. If you need any other file, stop and say so in the pull request.

## Tests

All against a stand-in gateway: an `httptest` TLS server that behaves as the gateway does, as listed under "The gateway", in front of a stand-in Graph with made-up mailboxes, people and words. It records every request. Each test must fail without your change.

The secret, the settings and the account:

1. `Prepare` refuses an `http` address, an address with no path, and settings with no `since`, a folder not in the three, a folder named twice, a folder id, or `buckets` 0 or 9. It makes no request.
2. Creating through the API: `Discover` reads `/me` first, then the folders. The stored settings hold `account` and `folder_ids`. A caller who sends their own `account` or `folder_ids` has them ignored. No stored field holds any part of the gateway's address.
3. The hint is the scheme and host only.
4. An edit that changes `folders`, `since` or `attachments` is accepted. One that changes `buckets` or `account` is refused.
5. A different account: `/me` answers with another id. On a sync, on an edit and on a new key, exactly one request is made, the sync or edit is refused, and the stored settings, key, cursor, rows and documents are as they were.
6. Every request the stand-in records is a `POST` whose `method` is `GET`, whose `cred` is `outlook`, whose only header is `Prefer` with exactly `IdType="ImmutableId"`, and whose path is one of the four calls. Across the whole suite.

Reading:

7. A full read of two folders writes a row for each message and offers each document once. The pilot fixture: in `inbox`, a message promising Friday; in `sentitems`, the reply acknowledging it. Two rows, two documents, and the reply's document holds the reply's own words.
8. A document's text is exactly as this brief lays it out, for a message with every header and for one with only a subject.
9. A second full read with nothing changed writes the same rows and stores no document again.
10. An edit: the same message with new text. One `Put`, the same key, the new text.
11. A change read: only `lastModifiedDateTime` is filtered, with no `$orderby`; a message received before `since` is dropped; the cursor moves after the read succeeds, and not after one that fails part way.
12. The stand-in returns Graph's error for a filter on one property with a sort on another, and the connector never sends one.
13. A move out of the chosen folders and a deletion: each keeps its row until the next full read, which removes it.
14. A move between two chosen folders while a full read is paging, `inbox` listed before `sentitems`. The stand-in records which folder listing returned the message, and the test asserts it. From `inbox`, after it was listed, into `sentitems`: the message is seen twice, and gives one row and one document, in `sentitems`. From `sentitems`, before it was listed, into `inbox`: the message is seen in neither, and that full read removes it. With a `lastModifiedDateTime` the move set at or after the cursor's time, the change read after it brings it back under the same key, in `inbox`, with the same text. With none, the next successful full read does.
15. A copy, and the same message delivered in two pages: the copy is its own row; the repeat is one. An older copy after a newer one in the same read does not replace it. Across a restart: a change read commits a newer copy with a changed attachment set; a new syncer, from the stored state, runs a change read whose overlap page returns only the older copy. That change read writes nothing and hands over to a full read, in which the stand-in lists the newer copy. Read back: the newer row, the newer attachment rows and the newer document, with no `Put`, no update and no replacement. The same with equal times and the older copy's text hashing lower.
16. A denied folder: Graph answers 403 for one of two folders. The sync fails, and nothing from either folder is removed.
17. Drafts: no row, no document, and not counted in the dry run.
18. Paging: three pages through `@odata.nextLink`, its token passed on unchanged. Every message is read once. A link at another host, another path, with another `$select`, or already followed, is refused. The same for the attachment list.
19. An interrupted full read: a page fails after a batch of documents was published. No snapshot is published, nothing is removed, the cursor does not move, `reconciled_at` of the `messages` table is as it was, and the next sync converges with no duplicate and moves `reconciled_at`.
20. Buckets: with 2, two streams, and each message lands in the same one on every sync. The dry run's per-stream counts match the sync's.
21. The cap: with a deployment cap set below a stream's eligible count, the sync fails before any row is written or any document offered, and the dry run says so. On a change read: fill a stream to the cap with a full read, then return one new eligible message in a change read. No row is written, no document offered, the full read that follows fails over the cap, and the stored cursor is as it was. A change read at the same cap that returns only an edited message the stream holds succeeds. With a held message deleted at the source first, the same new message gets in on the change read itself, because the count is the source's. The count listing is made only when a message to write is not held.
22. Settings edits: `since` moved earlier backfills on the next sync; a folder dropped loses its messages; turning `attachments` off removes every attachment row and every document's `Attachments` line, though no `changeKey` changed. With `attachments` on: one of a message's two attachments removed at the source, with a new `lastModifiedDateTime`. After the change read, only that attachment's row is gone and only its name is gone from the `Attachments` line; the other row and name stay.

What goes into a document:

23. `uniqueBody` with content: its text, `authored_text` `known`.
24. A reply quoting Friday with no `uniqueBody`; one whose text `uniqueBody` is only `>` lines; one whose HTML `uniqueBody` is only `<blockquote>Friday</blockquote>`; one whose `uniqueBody` starts at a `divRplyFwdMsg` element; and a forward: each has the line saying its own words are not known, then the full text under its label, and `authored_text` `unknown`. An HTML `uniqueBody` holding `<p>We can deliver.</p><blockquote>Friday</blockquote>`: `authored_text` `known`, `We can deliver.` after the header, and `Friday` only under the quoted line. No document puts quoted words after the header as the sender's.
25. A message with no `webLink` and no internet message id: no `URL`, and a `Source` line that names its key.
26. Attachments: a message with one inline and two other attachments gets two rows and an `Attachments` line naming two; an inline-only message, which Graph marks `hasAttachments` false, gets no attachment request; no request asks for `contentBytes` or a binary path.

Failures and privacy:

27. A distinctive made-up path and query in the gateway's address. With a stand-in that closes the connection, and again with one that answers HTTP 200 holding a gateway error: no log line, error, warning, row, document or test output holds any part of the path or query.
28. Each row of "When Graph or the gateway says no" gives the outcome it names. A `429` with `retryAfter` of 2 seconds waits and then succeeds; with `retryAfter` of 120 seconds, nothing is sent again in that run.
29. A redirect from the stand-in is not followed, and the sync is refused.
30. With distinctive made-up subjects, names, addresses, bodies and folder names: no log line holds any of them.
31. Through the API, with the local plan as shipped and a cap other than the default: create a connector, read it back without its key, test it and see the dry-run lines, sync it, and edit it as test 4 says.
32. A change read that fails part way, then is retried. Stream cap 2. A full read commits message A. A change read lists B, with one attachment; a store failure injected after B's document publishes and before the `messages` snapshot commits ends it. Read back: the cursor is the old one and `messages` holds only A. A new syncer from the stored state runs the change read again, which lists B as before. Read back: rows for A and B, B's attachment row, two documents, no replacement, and the source count of 2 made once. Then, with A and B still eligible, the stand-in adds C: no row is written, no document offered, the full read that follows fails over the cap, and A, B, their documents and the cursor are as they were.

## Rules

- Read-only. `GET` and nothing else, the four calls and nothing else, in the code and in the tests.
- Do not call the real gateway, Graph, or any outside service. Do not run Docker. Call no model.
- This repository is public. No secret, real name, address, host name, private path or text from anyone's mail, anywhere: code, tests, fixtures, comments, commits, this pull request. Every mailbox in a test is made up, and every address is at `example.com`.
- Do not rebase onto `main` and do not merge it. No force-push.

## Gates

Run them before and after, and report them as they are:

- root: `pnpm install --frozen-lockfile`, `pnpm typecheck`, `pnpm lint`, `pnpm test`
- `backend/`: `go build ./...`, `go vet ./...`, `gofmt -l .` (prints nothing), `go test -run M365 ./connector/`, and `go test ./api/...`

Not yours to run: the rest of `go test ./connector/...` and `go test ./syncer/...`, this task's syncer tests among them, need test databases. Report them as awaiting their test service.

Baseline, on `release-0.1` at `207cdeb1`: `pnpm test` gives 4,536 passes; `go build`, `go vet` and `go test ./api/...` pass. Measure it yourself before you start. Run `pnpm lint` last, after your final edit.

## Still to be checked by a reviewer

- with the test databases: this task's syncer tests, and the rest of both suites
- whether the backend's container can reach the gateway, and whether its certificate is one Go accepts
- with the owner's leave, and printing no content: that the four calls pass the gateway with the query and header as sent; that Graph honours `IdType="ImmutableId"` through it; that a move changes `lastModifiedDateTime`; that `$top=1000` is honoured for the id-only listing; that `uniqueBody` comes back in a list, and in which `contentType`; how a throttle answer looks through the gateway; and how far back mail goes
- on a stack built from this branch, against the stand-in gateway: create, test, sync, restart and sync again, with the same keys and count and no replacement for unchanged mail; and the two Outlook messages of the pilot, the reply's own words in its document

## When you finish

Replace the pull request description with: what you built, each file you changed, generated ones named, the gate results before and after, which choices in this brief you think are wrong and why, and anything you did not do. Then mark the pull request ready for review. Do not merge it.

## Open questions

For the owner:

1. The pilot mailbox's folders: `inbox` and `sentitems`?
2. The `since` date for the first real read.
3. Attachment names, types and sizes are imported. Contents never are. Right?
4. A deleted mail stays in Foundry until the next successful full read. On the local plan one becomes due 24 hours after the last. A paused connector, or one whose full reads fail, keeps it longer. Is that acceptable for the pilot?

## What changed in this brief

Revised a third time on 2026-11-30, after the review of the second revision:

- Foundry publishes documents before the table's rows and the cursor. A change read that failed in between left a document without its row, and the retry saw the held version and skipped the row. Now an exact replay rewrites the row and its attachment rows, harmlessly when they are there; a copy older than the held one hands over to a full read rather than being skipped. Test 32 covers the failed and retried change read.
- The cap counted new keys against a count in the cursor, using what Foundry held to tell new from known. A failed attempt's document broke that, and the cursor is taken before a full read lists anything, so it could not be seeded. The cursor now carries no counts: a change read with a message Foundry does not hold counts the source itself, with the dry run's id-only listing, before it writes.
- Test 14 asserts which folder listing returned the message, and a move missed by both listings comes back at the next change read when the move set a qualifying time, else at the next full read.

Revised a second time on 2026-11-30, after the review of the first revision:

- The dry run said when the last full read was, which it cannot know: the test call has no stored connector. The line is gone. The README points to `reconciled_at` on the stored connector, and test 19 checks that a failed full read leaves it alone. The deletion question now says a paused or failing connector keeps a deleted mail past 24 hours.
- An older copy after a restart could have replaced a newer one, because Foundry compares versions only for equality. The version now starts with the message's modified time, and a change read skips a copy older than what the stream holds. Test 15 covers it across a restart.
- Test 14 now says which folder was listed first, and covers a move seen in neither listing.
- Graph's text conversion loses where a quotation is. Bodies now come as Graph keeps them, the `Prefer` header asks for immutable ids only, and quoted HTML is found before converting. Test 24 covers a quote-only HTML body and an authored sentence beside a quote.
- A change read could take a stream over its cap and leave the next full read to fail. It now counts new keys against a held count in its cursor and hands over to a full read rather than go over. Test 21 covers it; test 22 covers one attachment of two removed.

Revised on 2026-11-30 after review, before any work started:

- The kind could not have been created on a local install: the local plan lists the kinds it allows. The plan, and the catalog wiring for the deployment's cap, are now in the allowed files, and test 31 goes through the shipped plan.
- `Prepare` made network calls. It now makes none; `Discover` binds the account and resolves the folders, and the caller cannot set either. A different account makes exactly one call and changes nothing.
- Folder ids are no longer accepted, only the three aliases.
- The change read sorted on received time while filtering on modified time, which Graph refuses. It now has no sort.
- Graph's default message id changes when a message moves. The gateway's validation step passes a `Prefer` header, so every call asks for immutable ids, and the key is account-scoped. Moves, copies, repeats and out-of-order versions are defined and tested.
- A reply with no `uniqueBody` would have put quoted words after the header as the sender's. Authored text is now marked known or unknown, and a full body is labelled as such.
- The dry run counted drafts and did not count by stream. It now uses the sync's own eligibility rule and counts each stream.
- An edit of `since`, `folders` or `attachments` now forces a full read, and the attachment switch is in the document's version.
- A denied folder is a failure, never an empty folder. The cursor moves only after a read succeeds.
- Calls go through the guarded client with redirects off. Folder resolution asks for `id` only. A long `retryAfter` is not waited out and never sent early.
- The client now sends one header, where it sent none: the review found that immutable ids need one, and the gateway's validation step shows `prefer` is passed on.
