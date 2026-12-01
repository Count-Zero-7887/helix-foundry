# C2. Bee transcripts, through the Bee command-line tool, off by default

**Status:** revised twice after review, and waiting for a look at the second revision. Not ready to start. **Size:** medium to large. **Targets:** `release-0.1`. **Order:** needs C1 and C6, which are merged. See "What changed in this brief" at the end.

## Why

Bee is a wearable that records and transcribes its owner's conversations. Its owner wants those transcripts in Foundry beside the folders the local-files connector already reads.

Three decisions are made and are not this task's to reopen:

- Bee is reached through the Bee command-line tool, `bee`, and nothing else. No direct API client and no other export.
- Bee stays read-only. Only the tool's read commands are used.
- The whole thing ships behind a switch that is off.

## The shape

Two parts. Only the first is new.

1. **An exporter**, a small program that runs on the owner's own computer, where `bee` is signed in. It asks `bee` for the conversations and writes one Markdown file for each into a folder it owns.
2. **Foundry reads that folder** with the local-files connector that is already merged, through a read-only mount. Nothing in Foundry changes.

Why this way: Bee's data is encrypted for its owner, and the sign-in lives with `bee` on the owner's computer. With an exporter on that computer, Foundry never holds a Bee credential, and one reader with one set of safety checks handles the files.

Not in this task: any change to Foundry's backend, site or connectors; running the exporter on a schedule; Bee's facts, to-dos, daily summaries, journals, photos, structured locations and suggested links; and any real Bee data.

## Why not `bee sync`

`bee sync` already writes Markdown files. It is not used, because one conversation file from it mixes the transcript with Bee's AI summaries, a location with coordinates, and suggested links. That would bring in tool-made text and locations whatever the settings say. The exporter asks for the conversation as JSON and writes only what this brief names.

## Read first

- The `bee` tool's source at its 0.7.1 release, commit `705123de` of `bee-computer/bee-cli`: `sources/resources/conversations/index.ts` for the types of a list answer and of a conversation and for how the tool itself picks a transcription and orders utterances, `sources/resources/conversations/index.test.ts` for two worked answers, and `sources/commands/status/index.ts` and `sources/commands/version/index.ts` for what those two print.
- `agent-host/`: how a small TypeScript program with no runtime dependencies sits in this repository, with its own `package.json`, lock file, `tsconfig.json`, tests on `node --test`, and a stand-in for the outside program it drives (`agent-host/test/fake-codex.mjs`).
- `plans/tasks/C1-local-files-connector.md`: what the connector takes, how a file's path and modification time become a document's identity and time, how role rules pick a stream, and the cap on files in a stream.
- `local/README.md`, "Source mounts (local files)".

## The switch

The exporter's settings file has `enabled`. It is `false` unless the file says `true`.

While it is off, `run` and `check` print `Bee export is off.` and exit 0. They start no program, not even `bee version`, and they write, change and remove nothing. `withdraw`, below, is the one command that works while it is off, and it starts no program either.

Off pauses collection. It does not take anything back: files already exported stay where they are, and so does whatever Foundry has imported from them. Taking those back is the owner's own step, and the README says how.

Foundry has no switch of its own to add: it reads a Bee folder only when an operator mounts one and makes a connector for it.

## Settings

One JSON file, named with `--config`. Unknown fields are refused.

```json
{
  "enabled": false,
  "out": "/made-up/path/bee-export",
  "since": "2026-01-01",
  "summaries": false,
  "states": ["COMPLETED"],
  "bee": "bee",
  "allow_proxy": false,
  "group_read": false
}
```

- `out`: an absolute path, required. The folder the exporter owns. See "The folder".
- `since`: a date, required, with no default. A conversation that started before the first instant of that date in UTC is not this export's.
- `summaries`: whether Bee's AI summaries are also written. Off unless `true`.
- `states`: the conversation states that count as finished. `COMPLETED` is the one the tool's own tests use.
- `bee`: the program to run. A name on `PATH` or an absolute path.
- `allow_proxy`: `bee` can be set up to reach Bee through a proxy, and that setup wins over its own sign-in. Unless this is `true`, the exporter stops when `bee status` reports a proxy.
- `group_read`: see "The folder".

## The commands the exporter may run

Exactly these, and no other. `bee` is started directly, with its arguments as a list, never through a shell.

- `bee version --json`
- `bee status`
- `bee conversations list --limit 20 --json`, with `--cursor <cursor>` on later pages
- `bee conversations get <id> --json`

An `<id>` is a whole number above zero. A `<cursor>` is whatever `bee` returned, passed as one argument.

**The version.** `bee version --json` prints `{"name": …, "version": …}`. Older than 0.7.1, or unreadable: stop.

**The account.** `bee status` exits 0 whether or not the tool is signed in. Signed out, it prints `Not logged in.`. Signed in, it prints the API it talks to, a masked token, and `Verified as <name> (id <n>).`. Through a proxy it prints `Connected via proxy:` and the same `Verified` line.

- Read that output inside the program and keep two things: the account's id and the API's address. Never print, log or store the rest. The name and the masked token go nowhere.
- `Not logged in.`: stop and say to run `bee login`. The exporter never starts a sign-in, and never reads, copies or prints anything from where `bee` keeps its sign-in.
- A proxy, with `allow_proxy` off: stop and say so.
- Anything else it cannot read as one of these: stop. The account is unverified.

## The account an export belongs to

The first run that writes records the account's id and the API's address in the state. Every later run and every `check` compares them first.

If they differ, or the account cannot be verified, the exporter stops before it lists anything. It writes, changes and removes nothing. `--confirm-removals` does not change that. A different account's conversations can carry the same ids, so nothing may be matched across accounts.

## What `bee` returns

From the tool's source at 0.7.1. Read only these fields, and ignore the others.

A list answer: `conversations`, an array, and `next_cursor`, a string or null. Each entry: `id`, a number; `start_time`, a number of milliseconds since 1970; `end_time`, the same or null; `state`, a string. **An entry has no revision field.** It has `summary`, which this task never reads from the list.

A `get` answer wraps the conversation: `{"conversation": {…}}`. Inside: `id`, `start_time`, `end_time` or null, `state`, `updated_at`, `summary` and `short_summary`, each a string or null, and `transcriptions`, an array. A transcription has `id`, `realtime`, a boolean, and `utterances`. An utterance has `id`, a number, and `text`, a string. It may have `speaker`, a string, and `spoken_at`, a number of milliseconds since 1970: each of those two may be absent or null, and that is not an error. It also has `start` and `end`, which this task does not read: the tool's source does not settle what they count from, and its own tests leave them null. The conversation also carries `suggested_links` and `primary_location`, which this task never reads.

- If a field this brief needs is missing or has the wrong type, that answer is refused. Say which field, write nothing from it, and count the run as failed. Do not guess. The two fields that may be absent or null are the exception, and only for that: a `speaker` that is a number, or a `spoken_at` that is a string, is a wrong type and is refused like any other.
- The `id` inside a `get` answer must equal the id that was asked for. If not, refuse it the same way.
- Keep every field name in one place in the code.

Nobody has checked these against a real answer. That is the reviewer's to do, with the owner's leave.

## A pass, and what a run does

The list gives no way to tell that a transcript was edited. So every eligible conversation has to be fetched again to be checked. A long history may not be listed in one run, and may not be fetched in one run. A **pass** is one full listing and one full check of every eligible conversation, and it may take several runs. The state holds the pass in progress.

**What a pass remembers.** The three settings it started under, `since`, `states` and `summaries`; each list entry it has read, as its id, start time, end time and state and nothing else; the cursor of the next page, or that the listing is done; and which eligible conversations it has checked.

**A changed setting starts the pass over.** If `since`, `states` or `summaries` is not what the pass in progress started under, that pass is dropped and a new one begins. Everything the dropped pass had worked out is forgotten: which conversations it had checked, and which files it had marked for taking back. Files stay as they are. A pass never finishes under two settings, and a file that the new settings want is never taken back because the old ones did not.

A run:

1. Read the settings. If the switch is off, stop here, as "The switch" says.
2. Take the lock, before any program is started. A second run that finds the lock held stops here, having started nothing. Read the state only now, under the lock.
3. Verify the version and the account. If the run stops at this step, for an old version, a sign-out, a proxy, or an account that changed or cannot be verified, it leaves nothing behind that it made: no state, no lock, and not `out` itself if this run created it.
4. Finish or undo whatever an interrupted run left, see "Interrupted runs".
5. Carry the listing on from the saved cursor, a page at a time, until `next_cursor` is null or the run's budget for pages is spent. A cursor that comes back a second time within a pass is a failure. If `bee` refuses a saved cursor, the pass is dropped, the run fails, and the next run starts a new pass.
6. From the entries read so far, the **eligible** conversations are those that started on or after `since` and whose state is in `states`. Count the others by reason, and count each state that is not in `states` by its name.
7. Fetch eligible conversations not yet checked in this pass, oldest check first, until they are all checked or the run's budget for fetches is spent. For each: render it, and compare with what is on disk, see "What is written for a conversation".
8. If the listing is done and every eligible conversation is checked, the pass is complete. Only then, and only if nothing failed in this run, apply withdrawals, see "Taking files back". Then the next run starts a new pass.
9. Save the state. Release the lock. Print the counts.

How a run ends:

- **Complete**: the pass finished in this run. Exit 0.
- **Partial**: a budget ran out with nothing failed. Progress is saved, nothing is taken back, and the next run carries on. Exit 0, and say how many pages are known to remain, or that more remain, and how many conversations are still to check.
- **Failed**: a page or a fetch failed or timed out, an answer was refused, or a cursor repeated or was refused. What was already checked and written stays saved. Nothing is taken back. Exit non-zero.

**Budgets.** Each `bee` call has a time limit. A run reads at most a set number of pages and makes at most a set number of fetches. Reaching either makes the run partial, never failed. Pick the numbers, make them settings with those defaults, and name them in the README. A history larger than either budget must still finish its pass over several runs: tests 9 and 10 hold that.

A conversation that appears at Bee while a pass is under way is picked up by the next pass.

## What is written for a conversation

For each fetched conversation, work out what should exist:

- **a transcript file**, if a transcription qualifies, see "A transcript file"
- **a summary file**, if `summaries` is on and Bee gave a summary or a short summary

Then make the folder match, for that conversation: write what is missing, rewrite what differs in content or in time, leave alone what is the same, and mark for taking back what should no longer exist. A summary and a transcript are decided separately, so turning `summaries` on fills in summaries for conversations already exported, and a conversation that lost its last utterance or its summary has that file marked.

A file whose content and time are already right is not written again, and its time is not touched.

## Taking files back

A file is taken back only at the end of a complete pass, in a run where nothing failed, for the verified account. These are the reasons, and they are counted apart:

- **gone at Bee**: the conversation was in no entry of this pass's listing, and in none of the pass before it. One listing is not enough: a listing read over several runs could miss an entry that is still there. A conversation missing from one pass only is counted as missing once, and kept.
- **out of scope**: it is listed, and `since` or `states` no longer takes it
- **no longer wanted**: a summary while `summaries` is off, or a file whose conversation no longer has that content

Two guards, both counted in conversations, not files, so that turning summaries on or off cannot move them:

- If taking back would leave no exported conversation at all where there was at least one, nothing is taken back. This holds for one conversation as for a thousand.
- If taking back would remove more than half of the exported conversations, and more than five, nothing is taken back.

In both cases the run says how many conversations and how many files were held, and exits non-zero. `--confirm-removals` on the command line lets that one run go ahead. It never overrides a changed account, a failed run, an incomplete pass, or the rule of two passes.

`check` shows all of this before anything happens: for each reason, the conversations and the files that a run would take back, those missing once, and whether a guard would hold them.

**Taking everything back is its own command.** Turning the switch off pauses. To remove the exported copies, the owner runs `withdraw --config <file> --confirm`. It starts no program, works whether the switch is on or off, removes every file the state lists and then the state, and leaves `out` empty. Without `--confirm` it prints what it would remove and removes nothing. It obeys the same ownership rules as a run. What Foundry already imported is not touched by it: that goes when the owner removes the connector, and the README says so.

## The folder

```text
<out>/
  state.json                    what the exporter wrote, the account, and the pass in progress
  lock                          only while a run is going
  transcripts/2026/01/2026-01-15T090000Z-c123.md
  summaries/2026/01/2026-01-15T090000Z-c123.summary.md    only with "summaries": true
```

- **Two trees, on purpose.** Only `<out>/transcripts` is meant to be mounted into Foundry. Summaries live beside it, not under it. So turning `summaries` on in the exporter cannot, by itself, put a summary in front of the connector.
- **Ownership.** `out` must be a real folder, not a link. If it does not exist, the exporter makes it, and its parent must exist. If it exists and has no `state.json`, it must be empty, or the exporter stops: it does not adopt a folder with someone else's files in it. If `state.json` is there and cannot be read as the exporter's own, the exporter stops and touches nothing.
- **Only its own paths.** The exporter writes, rewrites and removes only paths its state lists, all under `out`. A path in the state must be relative, must sit under `transcripts/` or `summaries/`, and must hold no `..`. A state that lists any other path is damaged: the exporter stops and touches nothing. Before each one it checks that no part of the path under `out` is a link. If a path it wants is taken by a file it does not know, it stops and leaves that file as it was.
- **Who can read it.** These are plain-text copies of private speech. Folders are made for the owner alone and files likewise, mode 700 and 600. With `group_read` on, the two trees are made 750 and 640 so that a reader running as another user in the owner's group can read them. `state.json` and `lock` are always the owner's alone. Whether Foundry's container can read the default modes through its mount depends on how the machine shares folders with containers; the reviewer checks it, and `group_read` is there for where it cannot.
- **Names.** A file's name comes from the conversation's start time in UTC and its id. Once written, a conversation keeps its paths: the state remembers them, even if a later answer gives a different start time. The connector makes a document's identity from its path, so a path that moved would be a new document.
- **Times.** A transcript's modification time is the conversation's end time. If Bee gives no end time, it is the latest `spoken_at` among the utterances written, and failing that the start time. A summary file gets the same time as its transcript would.
- **Writes are atomic**: a temporary file in the same folder, its mode and time set, then a rename.
- The exporter does not write `.foundry-source`. That marker tells the connector an empty folder is real, and placing it is the operator's choice.

## Interrupted runs

A run can die between any two steps. Whatever it leaves, the next run must end in a correct folder and a correct state, without treating its own half-finished work as a stranger's file.

- Before a file is renamed into place or removed, the state records that intent. After, the state records that it is done. State is saved by writing a temporary file and renaming it.
- At the start of a run, each recorded intent is settled by looking at the disk: finished if the file is as intended, redone if not.
- A leftover temporary file of the exporter's own is removed.
- The lock holds the process id and when it was taken. A lock whose process is gone is taken over, and the run says so. A lock whose process is alive makes a second `run` exit non-zero without starting `bee`.

`check` takes no lock and writes nothing at all: no file, no state, no lock. If a run holds the lock when `check` starts, `check` says a run is going and exits non-zero without counts. It reads the state again when it has finished: if a lock has appeared or the state has changed meanwhile, it discards its counts, says so, and exits non-zero. Counts taken across a change could not be trusted. `withdraw` takes the lock as a run does.

## A transcript file

```markdown
# Conversation 123

Started: 2026-01-15T09:00:00Z
Ended: 2026-01-15T09:30:00Z
Recorded by a wearable microphone and transcribed by a machine. Speaker labels and names can be wrong.

[2026-01-15 09:00:05Z] Speaker 1: Hello, how are you?
[2026-01-15 09:00:09Z] Speaker 2: I'm doing well, thanks.
```

- **One transcription.** Bee's own formatter shows one transcription for a conversation, and joining several can repeat the same speech. A transcription **qualifies** when it has at least one utterance whose text is not empty after trimming. Take the qualifying transcription that is not realtime with the lowest `id`. If no final one qualifies, take the qualifying realtime one with the lowest `id`. If none qualifies, there is no transcript file. The choice must not depend on the order `bee` happened to return them in.
- **Count what was not taken**, in two counts, so the owner can see how much of a pilot this choice affects. First, conversations where more than one transcription qualifies. Second, of those, conversations where a transcription that was not taken holds an utterance whose text, trimmed and in lower case, is in no utterance of the one that was.
- **Time.** An utterance's time is its `spoken_at`. Absent or null, it has no time. There is no fallback: `start` and `end` are not used.
- **Order.** Utterances with a time go in time order. Two with the same time keep the order `bee` gave. One with no time stays right after the utterance it followed in the order `bee` gave.
- **A line.** The date and time in UTC in the form shown, the speaker, and the text. The full date is on every line, so a conversation that runs past midnight needs nothing special. A missing time is written `[no time]`, and such utterances are counted. A speaker that is absent, null, or empty after trimming is written `Unknown speaker`, and the utterance is kept. A line break inside an utterance becomes a space. An utterance whose text is empty after trimming is left out.
- **The `Ended` line.** When Bee gives no end time it reads `Ended: not given by Bee. The file's time is that of the last timed utterance.`, or `… is the start time.`, as the case is.
- Nothing else from the conversation goes in: no summary, no structured location, no suggested link, no device type. What people said is kept as said, and may itself hold an address or a link.

## A summary file

Only with `"summaries": true`. It holds the heading, the two time lines, the line `Summary written by Bee's AI, not by a person.`, then Bee's short summary and its summary, whichever exist.

## Setting up Foundry

This is what the README section tells the operator, and what the reviewer's live check uses.

Mount `<out>/transcripts`, read-only, as the feed `bee`. Then one local-files connector:

```json
{
  "feeds": [
    {
      "name": "bee",
      "buckets": 1,
      "roles": [
        {
          "role": "summary",
          "match": "*.summary.md",
          "stream": "summaries",
          "derived": true
        },
        { "role": "transcript", "match": "*.md", "stream": "transcripts" }
      ]
    }
  ]
}
```

- The transcripts land in the stream `bee_transcripts`.
- The summary rule comes first, because the first rule that fits a file's name wins and `*.md` fits a summary's name too. It is there even though no summary is under the mount: if summaries are ever mounted, they are tool-made from the first sync.
- `include_derived` stays off, which is its default, and `allow_empty` stays off.
- To bring summaries in, three things are needed, each a separate choice: `summaries` on in the exporter; a second read-only mount, of `<out>/summaries`, as a feed of its own named `bee_ai`; and a second connector for that feed, with `include_derived` on and the one rule `{ "role": "summary", "match": "*.md", "stream": "summaries", "derived": true }`. They then land in `bee_ai_summaries`. The transcripts' connector is not touched. A feed of its own is used, and not a mount inside the `bee` feed, so that nothing has to be created inside the tree the exporter owns.
- A stream holds at most 1,000 files, and a stream named by a rule is not split into buckets. A history longer than that needs a later `since`, or rules without `stream` and more buckets.

## What may be printed and logged

Counts, conversation ids, dates, state names, and file paths under `out`. Never an utterance, a speaker's name, a summary, the account's name or id, a token in any form, or anything `bee` printed. When `bee` fails, report its exit code and which of the four commands it was, and nothing of its output.

At the end, one block of counts: listed; eligible; skipped before `since`; skipped for state, by state name; fetched; transcripts written, rewritten and unchanged; summaries the same three; conversations with no utterance; conversations where more than one transcription qualified, and of those the ones with different speech in one not taken; utterances written with no time; conversations missing from one pass; taken back, by reason, in conversations and in files; held by a guard; still to check; and how the run ended.

## The three commands

- `run --config <file>`, with `--confirm-removals` when wanted.
- `check --config <file>`: the same verification, listing, fetches and decisions, and no write of any kind. It prints the counts a run would have produced, and what a run would take back. It does not move the pass on.
- `withdraw --config <file>`, with `--confirm`: see "Taking files back".

## Files you may change

- everything under a new top-level folder `bee-export/`: `package.json`, a lock file, `tsconfig.json`, `README.md`, `src/`, `test/`
- `local/README.md`: one new section, "Bee transcripts (off by default)", after "Source mounts (local files)"
- `.prettierignore` and `eslint.config.mjs`, only to leave out `bee-export/dist`, as they do for `agent-host/dist`
- `.github/workflows/`: one new workflow for `bee-export`, modelled on `agent-host.yml`

Nothing under `backend/`, `src/`, `mock/`, `contract/` or `agent-host/`. If you need another file, stop and say so in the pull request.

TypeScript on Node 24 or newer, with no runtime dependency, as `agent-host` is.

## The README section

In `local/README.md`, short, in the manner of the sections beside it: what this is and that it is off; how to turn it on, which is the settings file, a first `check`, a `run`, the mount and the connector from "Setting up Foundry"; the budgets and what a partial run means; what is never exported; that off pauses and does not take back, and how to take back, which is `withdraw` for the exported copies and removing the connector in Foundry for the imported ones; that a conversation deleted at Bee is taken back after two full passes without it; and that scheduling is not included.

## Tests

All against a stand-in `bee` in `bee-export/test`, driven by made-up conversations with made-up speakers and words, in the shapes under "What `bee` returns". The stand-in records every start with its arguments. Each test must fail without your change.

The switch and the commands:

1. Off. With `enabled` false, and again with the field missing: `run` and `check` print the off line, exit 0, start no program and leave an empty folder empty. Then with an export already there: turning it off starts no program and leaves every file as it was.
2. The four commands only. The stand-in refuses anything else. Across every test in the suite, nothing else is started, and `list` is always asked for 20.
3. Signed out: `bee status` prints `Not logged in.` and exits 0. The exporter stops, names `bee login`, starts no `login`, and writes nothing. On a first run, where `out` did not exist, nothing is left: no folder, no lock, no state. On a later run, the folder and the state are byte for byte what they were and no lock is left.
4. A proxy: `bee status` reports one. With `allow_proxy` off the exporter stops. With it on, it goes ahead.
5. An old version, and a version answer that cannot be read: the exporter stops and writes nothing.

A first run, a repeat, and budgets:

6. A first run on three conversations writes three transcript files and the state. Each file's content is exactly as this brief lays out, its time is the conversation's end time, and its mode is 600 in folders of mode 700. With `group_read` on, 640 and 750, and the state still 600.
7. A second run with nothing changed fetches each of the three again, writes no transcript or summary file, and leaves the content and the time of every one as they were. The state, the lock and any record of intent are bookkeeping and may change.
8. An edit behind an unchanged list entry: one conversation's `get` answer has new text and a new `updated_at`, and its list entry is the same as before. Its file is rewritten at the same path. The other two are untouched.
9. A fetch budget smaller than the history: seven eligible conversations and a fetch limit of three. Three runs. The first two end partial, exit 0, and take nothing back. The third completes the pass. Each conversation was fetched once in the pass, and all seven files are right.
10. A page budget smaller than the history: three pages of conversations and a page limit of one. The listing is carried on from the saved cursor over three runs, each page is asked for once, and the pass completes with every file right. Then a saved cursor that `bee` refuses: the pass is dropped, the run fails, nothing is taken back, and the next run starts a new pass that completes.
11. A setting changed in the middle of a pass, with a fetch limit of one and two conversations, A and B. Three runs in all. The first checks A with `summaries` off and ends partial. `summaries` is turned on, which starts a new pass. The second run checks A and ends partial; the third checks B and completes that pass. After the third run, A's summary and B's are both written. And a reversal: a later `since` leaves B out; with a page limit that keeps that pass partial, a run ends before the pass completes; `since` is put back; and when a pass completes, B's file is there and was never removed.

What `bee` returns:

12. A list entry with a null end time and no revision field is taken. Its transcript's time is the latest `spoken_at` written, and the `Ended` line says so. With no utterance times either, the start time, and the line says that.
13. A `get` answer whose inner id is not the one asked for is refused: no file, the run fails, nothing is taken back.
14. A wrong shape: a `get` answer with no `transcriptions`, a list answer with no `conversations`, and a list entry whose id is not a number. Each is refused by name. For the bad id, no `get` is started for it.
15. A cursor that comes back a second time within a pass is a failure. A page that fails: the conversations already read may be fetched and written, nothing is taken back, and the run exits non-zero.
16. States: a conversation in a state not in `states` is skipped and counted under its state's name, and is written on a later pass once it is `COMPLETED`.
17. `since`: a conversation that started the instant before the date is never fetched. One that started at its first instant is.

Rendering:

18. Two final transcriptions that hold the same speech: the one with the lower id is taken whichever order the stand-in returns them in, each utterance appears once, and the conversation is counted once as having more than one that qualifies and not as having different speech.
19. Two final transcriptions where the one not taken holds a sentence the other lacks: counted under both counts, and the sentence is in no file.
20. A final transcription with no utterance beside a realtime one with some: the realtime one is taken. A final one whose only utterance is spaces does not qualify. No transcription that qualifies: no file, counted.
21. A speaker that is left out, one that is null and one that is an empty string, each kept and written `Unknown speaker`; a speaker that is a number, refused; a `spoken_at` that is left out and one that is null between two timed utterances, an utterance with a `start` and no `spoken_at`, two utterances with the same time, an utterance with a line break, and one with only spaces. The order and the lines are exactly as this brief says, `start` is used nowhere, and the utterances with no time are counted.
22. A conversation that starts before midnight UTC and ends after: every line carries the right date.

Summaries, and what is never exported:

23. With `summaries` off no summary file exists, and a summary text made distinctive in the stand-in appears in no file. With it on, the summary is under `summaries/`, nothing is under `transcripts/` but transcripts, and no transcript holds summary text.
24. Turning `summaries` on over an existing export fills in a summary for each conversation without any change at Bee. Turning it off again takes them back at the end of a complete pass, and leaves every transcript as it was.
25. A structured location and a suggested link made distinctive in the stand-in appear in no file, with summaries on or off.

Taking back, and the guards:

26. One of four conversations is gone from the listing. After one complete pass its file is still there and it is counted as missing once. After a second complete pass without it, the file is taken back and counted as gone at Bee. If it is listed again in the second pass, the count is cleared and the file stays.
27. A later `since` that leaves out one of four: taken back at the end of the first complete pass, counted as out of scope, and `check` showed it first. The same for a `states` list that no longer holds that conversation's state.
28. A conversation revised to have no utterance that qualifies: its transcript is taken back. One that lost its summary: its summary file is, and its transcript stays.
29. To nothing: one exported conversation, and two complete passes whose listings are empty. Nothing is taken back and the run exits non-zero. The same with five. With `--confirm-removals`, they go.
30. The bulk guard: ten exported, and two complete passes that list three. Nothing is taken back. With `--confirm-removals`, seven go. Then with summaries on, twenty files for the same ten conversations: the guard decides the same way.
31. A different account that returns the same ids: the exporter stops before listing, every file and the state are as they were, and no lock is left. The same with `--confirm-removals`. The same when the account cannot be verified.
32. `check` on the fixtures of tests 26 to 30 prints the conversations and files a run would take back, by reason, those missing once, and what a guard would hold. After each `check` the folder and the state are byte for byte what they were.
33. `withdraw`: without `--confirm` it prints what it would remove and removes nothing. With it, every file the state lists is gone, then the state, and `out` is empty. It starts no program, with the switch on or off. A file in `out` that the state does not list is left, and `withdraw` says so and exits non-zero.

Ownership and interruption:

34. A first run on a folder that is not empty and has no state: the exporter stops, and the file that was there is as it was.
35. A path taken by an unknown file: the exporter stops and leaves that file as it was. A damaged state file: the exporter stops, and an unrelated file placed beside it is as it was.
36. A state that lists an absolute path, a path with `..`, and a path outside `transcripts/` and `summaries/`: each is refused as damaged, by `run` and by `withdraw`, and a file placed at that path outside `out` is as it was.
37. A link inside `out` on the way to a path the exporter would write or remove: it refuses, and nothing outside `out` is written or removed.
38. A run killed after a file was renamed into place and before the state said so: the next run finishes cleanly and does not call that file a stranger's. A run killed before the rename: the next run writes the file. A run killed between two removals: the next run finishes them, under the same guards.
39. Two runs at once: the second exits non-zero and the stand-in records no start from it, not `version` and not `status`. A lock whose process is gone is taken over. `check` that starts during a run says a run is going, exits non-zero and prints no counts. `check` during which a run starts and changes the state discards its counts and exits non-zero.

Privacy and settings:

40. With distinctive speakers, words, summaries, an account name and a masked token in the stand-in's answers, and a stand-in that prints a distinctive line on its error output and fails: nothing the exporter prints, and nothing in the state, holds the words, the speakers, the summaries, the name, the token, or that line.
41. Settings: an unknown field, a relative `out`, an `out` that is a link, a missing `since` and a `since` that is not a date are each refused, with the switch on.

## Rules

- Add, do not alter. Nothing in Foundry's backend, site or connectors changes.
- Read-only. The four commands above and no other, in the code and in the tests.
- Do not run the real `bee`. Not `bee version`, not `bee status`. The stand-in is what the tests use. The reviewer runs the real one, with the owner's leave.
- Do not run Docker. Do not call any outside service or any model.
- This repository is public. No secret, real name, host name, address, private file path or text from anyone's data, anywhere: code, tests, fixtures, comments, commits, this pull request. Every conversation in a test is made up.

## Gates

- root, before and after: `pnpm install --frozen-lockfile`, `pnpm typecheck`, `pnpm lint`, `pnpm test`
- `bee-export/`, once it exists: `pnpm install --frozen-lockfile`, `pnpm typecheck`, `pnpm test`

Report the results as they are. Baseline at the root, measured on `release-0.1` at `f9304015` with the Docker Compose command installed: `pnpm typecheck` and `pnpm lint` pass, and `pnpm test` gives 4,535 passes. Run `pnpm lint` last, after your final edit.

## Still to be checked by a reviewer

These need the real tool, real data or a running stack, and are not yours to do:

- with the owner's leave: what the real `bee version --json` and `bee status` print, and the names and types of the fields in a real list answer and a real conversation, read without printing any content, against "What `bee` returns"
- with the owner's leave: whether the real `bee` takes a cursor that was saved by an earlier run, and how it answers one it does not take
- with the owner's leave: one real `check`, then one real `run` into a throwaway folder, and that what it prints holds no content
- on the exporter's own made-up output, mounted read-only into a stack built from this branch, with the connector from "Setting up Foundry": one row and one document for each transcript, in `bee_transcripts`; a document's time is the conversation's end time, or the fallback this brief names; an edited transcript keeps its document's identity; a second sync stores nothing again; a transcript taken back by the exporter, with another transcript still there so the feed is not empty, is withdrawn at the next full read; and the connector can read files of the modes the exporter made
- with `summaries` on in the exporter and nothing else changed: no summary reaches Foundry. With the second mount and a connector for `bee_ai` whose `include_derived` is off: the test call's warnings count them as `derived_off`, and its sync fails as an empty feed, which is right while `allow_empty` is off. With all three in place: they land in `bee_ai_summaries`, and none in `bee_transcripts`

## When you finish

Replace the pull request description with: what you built, each file you changed, the gate results before and after, the budgets you picked, which choices in this brief you think are wrong and why, and anything you did not do. Then mark the pull request ready for review. Do not merge it.

## Open questions

For the owner:

1. The switch is the exporter's `enabled` setting, off by default, and off pauses without taking anything back. Is that the switch that was meant?
2. `since` has no default, so the first real run needs a date. Which?
3. Each transcript carries one line saying a machine wrote it and names can be wrong. Keep it?
4. Summaries are off by default and need three separate choices to reach Foundry. Structured locations and links are never exported. Right?
5. If `bee` on the owner's computer is set up to go through a proxy, the exporter stops unless `allow_proxy` is on. Should this export ever run through a proxy?

For the second reviewer:

1. A conversation counts as gone at Bee only after two complete passes without it. That is this revision's answer to a listing read over several runs. Is one pass enough when the whole listing was read in a single run?
2. `withdraw` is the explicit step for taking the exported copies back. Is a command right, or should the README alone say how?
3. An utterance's time is `spoken_at` or nothing. `start` is not used, because the source does not settle its units. Say if a fallback is wanted and on what evidence.

## What changed in this brief

Revised on 2026-11-30 after a review against the `bee` tool's source at 0.7.1, before any work started:

- It assumed a list entry carries a revision. It does not, so an edited transcript would have been missed. Every eligible conversation is now fetched again in each pass, and a pass may take several runs.
- It assumed ISO dates, a state named `processed`, and an unwrapped `get` answer. Times are milliseconds, the finished state in the tool's tests is `COMPLETED`, an end time can be null, and `get` wraps the conversation. The shapes are now written out from the source.
- `bee status` exits 0 when signed out, and prints a name and a masked token when signed in. The exporter now reads it privately, keeps only the account's id and the API's address, and binds the export to that account.
- The removal guard let a small export be emptied. Emptying any export now needs confirmation, the bulk guard counts conversations and not files, and a changed account stops everything.
- A failed or partial run now takes nothing back, and an interrupted run is recovered without mistaking its own files for a stranger's.
- Settings changes over an existing export are now defined: summaries on and off, a later `since`, a conversation that lost its utterances.
- It joined several transcriptions, which can repeat the same speech. It now takes one, as the tool's own formatter does, and counts what it did not take.
- Summaries now live in a tree beside the transcripts, not under them, and reach Foundry only as a feed of their own, so the exporter alone cannot put one in front of the connector. The connector setup is written out.
- The exporter no longer writes `.foundry-source`. That is the operator's choice.
- The state and the lock moved out of the tree Foundry reads, and the export is made for the owner alone.
- Added at this revision, not from the review: `allow_proxy`, because the tool's proxy setup wins over its own sign-in.

Second revision, 2026-11-30, after the re-check held notes 3, 4 and 5 open. This revision was written from a line-by-line reading of the three notes, before the re-check's own detail had been read. It covered part of what was asked and added three things that were not:

- Reaching the page budget was a failure, so a history with more pages than the budget could never finish. The listing is now carried on from a saved cursor across runs, and both budgets make a run partial.
- With a listing that can span runs, one listing is no longer enough to call a conversation gone. It takes two complete passes.
- A settings change in the middle of a pass was not defined. It now starts the pass over.
- Narrowing `states` had no test. A state file that names a path outside the export was not refused in so many words.
- Taking the exported copies back was only described. It is now a command of its own, `withdraw`, that needs `--confirm`.
- The transcription was chosen by the order `bee` returned them in. It is now the lowest id among those that qualify.
- One count of conversations with another transcription became two: more than one qualifies, and different speech in one not taken.
- The brief said `start` is milliseconds since 1970. The source does not show that. `spoken_at` is now the only time used, and an utterance without it is written with no time.
- The tests went from 36 to 41 and are renumbered.

Third revision, 2026-11-30, from the re-check's own detail:

- The exporter verified the version and the account before taking the lock, so a second run made calls to `bee`. The lock now comes first, and the state is read under it.
- A run that stops at verification leaves nothing behind that it made.
- `check` discards its counts if the state changes while it works.
- Test 7 no longer forbids bookkeeping writes. It holds the transcript and summary files and their times.
- A dropped pass forgets what it had marked for taking back, and test 11 is the two-run case that was asked for, with a reversal.
- A missing speaker was refused in one place and rendered in another. `speaker` and `spoken_at` may now be absent or null, and a wrong type is still refused.
- The reviewer's checks say how the summaries case and a withdrawal are to be observed.

Three things in the second revision were not asked for by either review, and are open questions above: two complete passes before a conversation is called gone, the `withdraw` command, and using `spoken_at` alone where the re-check had accepted a fallback to `start`.

Fourth revision, 2026-11-30, after the brief was approved: test 11 now says three runs, and holds the reversal partial with a page limit, as the approval's one note asked.
