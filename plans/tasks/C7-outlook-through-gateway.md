# C7. Outlook mail, through a read-only Microsoft 365 gateway

**Status:** for review. Not ready to start: a second reviewer has not seen this brief, and it ends with open questions. **Size:** large. **Targets:** `release-0.1`. **Order:** needs C1, which is merged. C8 (Teams) follows it and reuses its gateway client.

## Why

The owner wants mail in Foundry beside the files already imported, so a question can be answered from both. Microsoft 365 is reached through one route only, which is decided and not this task's to reopen: an independently run n8n workflow, the **gateway**, that takes a read request, checks it against a read-only allowlist, calls Microsoft Graph with a saved sign-in, and returns Graph's answer.

This task adds a connector kind, `m365_outlook`, that reads chosen mail folders through that gateway into a table of messages, a table of attachment details, and one document for each message.

Not in this task: Teams (that is C8); attachment contents; any write to the mailbox; a form in the site; and any real mail. The connector is created through the API, as C1's was before C5.

## The gateway

From the outside, the gateway is one HTTPS address. Its full address, path included, is its only lock: whoever has it can read the mailbox. So it is a secret.

**A request** is a `POST` of JSON to that address:

```json
{
  "method": "GET",
  "path": "/me/mailFolders/inbox/messages",
  "query": { "$select": "id,subject", "$top": "50" },
  "cred": "outlook"
}
```

**An answer** is JSON: `{"status": 200, "body": {…}, "etag": "…", "headers": {…}}`. `status` and `body` are Graph's. `headers` may hold `retryAfter`.

**A refusal by the gateway itself** comes back with `status` 403 and a body whose `error` is `blocked_by_gateway`. An address the gateway does not know, or a gateway that is switched off, answers with an HTTP 404 from n8n itself, not a JSON answer.

The connector sends `GET` and nothing else. It never sends a header, so it depends on none being allowed.

## The secret

- The gateway's full address is the connector's credential: `api_key` in the API, sealed like every other connector key. It never goes in the settings.
- It must be `https`. Nothing turns off certificate checks.
- **Hint**, where the site shows which key a connector has: the scheme and host only. Never the path.
- No log line, warning, error, row, document or test fixture holds the path. Go's HTTP errors print the address they failed on: every error from a call to the gateway is rewritten to name the kind of failure and nothing of the address. Test 22 holds this.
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

- `folders`: one to ten. Each is a well-known folder name from this list: `inbox`, `sentitems`, `archive`. Or a folder id as Graph gives it. Drafts, deleted items, junk and outbox are never read, whether named or not.
- `since`: a date, required, with no default. A message received before the first instant of that date in UTC is not this connector's.
- `buckets`: 1 to 8, as for the local-files connector. 1 gives one stream, `mail`. 2 to 8 split messages across `mail_1` to `mail_<n>` by the message's id.
- `attachments`: whether the `attachments` table is read. On by default.

**What `Prepare` adds.** It calls the gateway twice, `GET /me` and `GET /me/mailFolders/<name>` for each folder, and stores in the settings the account's Graph id and each folder's Graph id beside the name it was given. It stores no display name and no address.

**What may change after creation.** `folders`, `since` and `attachments`. Not `buckets`, which places documents in streams, and never the account id. An edit that changes either is refused, as the local-files connector refuses one.

## Every call the connector makes

All `GET`, all with `cred` `outlook`. Each `$select` names exactly the fields in it, and the connector reads nothing else from an answer.

1. `/me`, `$select=id`. To learn and then check the account.
2. `/me/mailFolders/<name or id>`, `$select=id,displayName,totalItemCount`. To resolve a folder. `displayName` is used in `Discover`'s warnings and nowhere else.
3. `/me/mailFolders/<folder id>/messages`, with `$select` set to `id,conversationId,internetMessageId,subject,from,toRecipients,ccRecipients,sentDateTime,receivedDateTime,lastModifiedDateTime,changeKey,isDraft,hasAttachments,webLink,body,uniqueBody`, `$filter` as below, `$orderby=receivedDateTime asc` and `$top=50`. The messages of one folder.
4. `/me/messages/<message id>/attachments`, `$select=id,name,contentType,size,isInline`. Only for a message whose `hasAttachments` is true, and only when `attachments` is on. Never `contentBytes`, and never a path that ends in `/$value` or `/content`.

**Paging.** An answer may hold `@odata.nextLink`, a full address at Graph. The connector takes the path and the query from it, checks that the host is `graph.microsoft.com`, the path is `/v1.0/` followed by the same path it asked for, and the query keeps the same `$select`, and sends that path and query to the gateway. Anything else is refused as a bad answer.

**Filters.** A full read uses `receivedDateTime ge <since>`. A change read uses `lastModifiedDateTime ge <cursor>`, and drops in its own code any message received before `since`.

## Reading

The kind is a `PassKind` and a `ChangeReader`, in the manner of `granola.go` and `granola_changes.go`.

- **Account check.** Every full read and every change read starts with call 1. If the id is not the one `Prepare` stored, the sync stops before it reads anything else, as permanently refused, saying the gateway now signs in as another account. Nothing is written or removed.
- **A full read** lists every chosen folder in full, writes a row and offers a document for each message, and so leaves out what has been deleted or moved away.
- **A change read** uses a time cursor, as Granola's does: one time for the connector, taken by `Start` before the full read, and moved back by `ChangeOverlap` when it is used. It upserts what changed in each folder. It cannot see a deletion or a move out of a folder; the next full read removes those.
- **Drafts.** A message whose `isDraft` is true gets no row and no document.
- **One message in two folders** cannot happen in Outlook: each message has one folder. A moved message is a change in the folder it went to, and a full read removes it from the other.

## Tables

`messages`, keyed by `id`:

| Column                                                 | From                                                   |
| ------------------------------------------------------ | ------------------------------------------------------ |
| `id`                                                   | Graph's message id                                     |
| `folder`                                               | the name the settings gave the folder, such as `inbox` |
| `conversation_id`, `internet_message_id`, `change_key` | as Graph gives them                                    |
| `subject`                                              | as Graph gives it                                      |
| `from_name`, `from_address`                            | `from.emailAddress`                                    |
| `to`, `cc`                                             | the addresses, joined with `, `                        |
| `sent_at`, `received_at`, `modified_at`                | Graph's times, as UTC instants                         |
| `has_attachments`                                      | as Graph gives it                                      |
| `web_link`                                             | as Graph gives it, or empty                            |

`attachments`, keyed by `message_id` and `id`, when `attachments` is on: `message_id`, `id`, `name`, `content_type`, `size`, `is_inline`.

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

- `ExternalID`: the message's id. `Title`: the subject, or `(no subject)`. `At`: `sentDateTime`. `URL`: `webLink` when it starts with `https://`, else empty. `Version`: `1|` and `changeKey`.
- The header lines appear in that order and only when they have a value. `Source` names the internet message id, so the message can be found again without the link. `Attachments` lists names, types and sizes, never contents.
- **The text.** `uniqueBody` when Graph gives it with content, else `body`. `uniqueBody` leaves out the quoted earlier messages of a reply, so a thread is not imported again inside each reply. If the text is HTML, it is turned into plain text with `golang.org/x/net/html`, already a module of the backend: block elements end lines, links keep their text and their address in brackets, and scripts, styles and comments are dropped. Whitespace runs collapse. Plain text is kept as it is.
- A message whose text is empty after that still gets a document with its header, since a subject and its people can answer a question.

## Discover, and the test call

`Discover` with `ForSync` false is a dry run, as C4 made it for local files. For each folder: one line, `folder <name>: <n> messages since <date>`, where `<n>` is counted by paging that folder with `$select=id` only. Then a `a sync would stop:` line for each thing that would: a stream over the document cap, an account that is not the one stored. It reads no body and no address.

With `ForSync` true it checks the account and the folders and nothing more.

## When Graph or the gateway says no

| Answer                                                                                                                          | What the sync does                                                                                                                     |
| ------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| Graph `429` or `503`                                                                                                            | Waits for `retryAfter` when given, else 5 seconds, at most 60, then tries again, three times in all. Then refused, to be retried later |
| Graph `401` or `403`                                                                                                            | Refused for good, saying the gateway's Outlook sign-in was refused and must be renewed in n8n                                          |
| Graph `404` for a folder                                                                                                        | Refused for good, naming the folder by the name the settings gave                                                                      |
| Gateway `blocked_by_gateway`                                                                                                    | Refused for good, naming which of the four calls was blocked                                                                           |
| HTTP 404 from n8n, or an answer that is not the gateway's JSON                                                                  | Refused, to be retried later, saying the gateway is off or its address changed                                                         |
| A time-out, or no connection                                                                                                    | Refused, to be retried later                                                                                                           |
| A malformed answer: a missing `value`, a message with no `id`, a time that does not parse, a `nextLink` the paging rule refuses | Refused for good, naming the field, and nothing from that answer is written                                                            |

A full read that stops part way publishes no table snapshot and removes nothing, as for every kind.

## What may be logged

Counts, folder names as the settings gave them, stream names, the connector's id, and the kind of a failure. Never a subject, an address, a name, a body, a folder's display name, a message or conversation id, or any part of the gateway's address.

## Files you may change

- new: `backend/connector/m365_outlook.go`, `backend/connector/m365_outlook_changes.go`, `backend/connector/m365_gateway.go` (the client C8 will share), and their `_test.go` files
- `backend/connector/connector.go`: registering the kind in the catalog, and nothing else
- `backend/connector/documents_test.go`: the `documentKinds` entry for this kind
- `backend/syncer/m365_outlook_test.go`, new
- `backend/api/connectors.go` and `backend/api/connectors_test.go`: the config's two conversions, the edit rule, and their tests
- `backend/pb/proto/helix/foundry/v1/types.proto`: a new `M365OutlookConnectorConfig`, and `m365_outlook = 20` in `ConnectorConfig`. Then the files the two regeneration commands rewrite, and `contract/` as `pnpm contract:sync` rewrites it
- `local/README.md`: one short section, "Outlook through a Microsoft 365 gateway"

If the site no longer type-checks because the contract gained a kind, the least change that makes it pass, in `src/shared/wfe.ts` only, and say so. If you need any other file, stop and say so in the pull request.

## Tests

All against a stand-in gateway, an `httptest` TLS server that answers in Graph's shapes with made-up mailboxes, people and words. It records every request. Each test must fail without your change.

The secret and the settings:

1. `Prepare` refuses an `http` address, an address with no path, and settings with no `since`, an unknown folder name, more than ten folders, or `buckets` 0 or 9.
2. `Prepare` stores the account's id and each folder's id, and no display name or address. The settings it returns hold no part of the gateway's address.
3. The hint is the scheme and host only.
4. An edit that changes `folders`, `since` or `attachments` is accepted. One that changes `buckets`, or the stored account id, is refused.
5. Every request the stand-in records is a `POST` whose `method` is `GET`, whose `cred` is `outlook`, with no `headers`, and whose path is one of the four calls. Across the whole suite.

Reading:

6. A full read of two folders writes a row for each message and offers each document once. The pilot fixture: in `inbox`, a message promising Friday; in `sentitems`, the reply acknowledging it.
7. A document's text is exactly as this brief lays it out, for a message with every header and for one with only a subject.
8. A second full read with nothing changed writes the same rows and stores no document again.
9. An edit: the same message with a new `changeKey` and new text. One `Put`, the same id, the new text.
10. A change read: with the cursor set, only messages whose `lastModifiedDateTime` is after it, less the overlap, are asked for, and a message received before `since` is dropped.
11. A deletion: a message missing from the next full read loses its row and its document.
12. Drafts: a message with `isDraft` true has no row and no document.
13. Paging: three pages through `@odata.nextLink`. Every message is read once. A `nextLink` at another host, another path, or with another `$select`, is refused.
14. An interrupted page: the second page fails. The sync fails, publishes no snapshot and removes nothing, and the next sync reads everything.
15. Buckets: with 2, two streams, and each message lands in the same one on every sync.
16. The cap: with the cap set small, a stream over it fails the sync before any row is written, and the dry run says so.

What goes into a document:

17. `uniqueBody` with content is used. Without it, `body`. A reply whose `body` holds the quoted original has only its own words in its document.
18. HTML: paragraphs, line breaks, a list, a link, a script and a style become the plain text this brief describes.
19. A missing or non-`https` `webLink`: the document has no `URL`, and its `Source` line still names the message.
20. Attachments: on, a message with two gets two rows and an `Attachments` line; no request asks for `contentBytes` or a binary path. Off, no attachment request is made.

Failures and privacy:

21. Each row of "When Graph or the gateway says no" gives the outcome it names. A `429` with `retryAfter` waits and then succeeds.
22. A distinctive made-up path in the gateway's address, and a stand-in that closes connections: no log line, error, warning, row or document holds any part of the path.
23. A different account: `/me` answers with another id. The sync stops before any other request, and every row and document is as it was.
24. With distinctive made-up subjects, names, addresses and bodies: no log line holds any of them.
25. Through the API: create a connector, read it back without its key, test it and see the dry-run lines, and edit it as test 4 says.

## Rules

- Read-only. `GET` and nothing else, the four calls and nothing else, in the code and in the tests.
- Do not call the real gateway, Graph, or any outside service. Do not run Docker. Call no model.
- This repository is public. No secret, real name, address, host name, private path or text from anyone's mail, anywhere: code, tests, fixtures, comments, commits, this pull request. Every mailbox in a test is made up, and every address is at `example.com`.
- Do not rebase onto `main` and do not merge it. No force-push.

## Gates

Run them before and after, and report them as they are:

- root: `pnpm install --frozen-lockfile`, `pnpm typecheck`, `pnpm lint`, `pnpm test`
- `backend/`: `go build ./...`, `go vet ./...`, `gofmt -l .` (prints nothing), `go test ./connector/ ./api/...` with `-run` naming this kind's tests and the API tests, and `go test ./api/...`

Not yours to run: the rest of `go test ./connector/...` and `go test ./syncer/...` need test databases. Report them as awaiting their test service.

Baseline, on `release-0.1` at `207cdeb1`: `pnpm test` gives 4,536 passes; `go build`, `go vet` and `go test ./api/...` pass. Measure it yourself before you start. Run `pnpm lint` last, after your final edit.

## Still to be checked by a reviewer

These need the real gateway, real mail or a running stack:

- whether the backend's container can reach the gateway, and whether its certificate is one Go accepts
- with the owner's leave, and printing no content: that the four calls pass the gateway's allowlist with the query as sent, that `$filter` on `lastModifiedDateTime` and `uniqueBody` in a list's `$select` are accepted, how a throttle answer looks, and how far back mail goes
- on a stack built from this branch, against the stand-in gateway: create, test, sync, restart and sync again, with the same document keys and count; and the pilot question, once C8 has added the Teams message

## When you finish

Replace the pull request description with: what you built, each file you changed, generated ones named, the gate results before and after, which choices in this brief you think are wrong and why, and anything you did not do. Then mark the pull request ready for review. Do not merge it.

## Open questions

For the second reviewer:

1. A time cursor with the full read finding deletions, as Granola does, or Graph's delta query for each folder, which reports deletions and moves but needs its own link per folder and a full delta round to start?
2. `uniqueBody` to leave out quoted history. Is dropping the quote ever worse than keeping it?
3. Account binding stored by `Prepare` in the settings. Or the `Identifier` interface, which today serves sign-in connectors?
4. The well-known folders allowed: `inbox`, `sentitems`, `archive`. Enough?

For the owner:

1. The pilot mailbox's folders: `inbox` and `sentitems`?
2. The `since` date for the first real read.
3. Attachment names, types and sizes are imported. Contents never are. Right?
