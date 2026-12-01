import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout } from "node:timers/promises";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { fileURLToPath } from "node:url";

const cli = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
const bee = fileURLToPath(new URL("./fake-bee.mjs", import.meta.url));
const interrupt = fileURLToPath(new URL("./interrupt.mjs", import.meta.url));
const start = Date.UTC(2026, 0, 15, 9);

function utterance(
  id = 1,
  text = "Distinctive spoken words",
  time: number | null = start + 5000,
  speaker: string | null = "Distinctive Speaker",
) {
  return { id, text, spoken_at: time, speaker };
}

function conversation(id: number, options: Record<string, unknown> = {}) {
  return {
    id,
    start_time: start + id * 1000,
    end_time: start + 30 * 60 * 1000,
    state: "COMPLETED",
    updated_at: start + 5000,
    summary: "Distinctive long summary",
    short_summary: "Distinctive short summary",
    transcriptions: [{ id: 1, realtime: false, utterances: [utterance()] }],
    ...options,
  };
}

function list(ids: number[], next: string | null = null) {
  return {
    conversations: ids.map((id) => {
      const { start_time, end_time, state } = conversation(id);
      return { id, start_time, end_time, state };
    }),
    next_cursor: next,
  };
}

function fixture(ids = [1, 2, 3]) {
  return {
    pages: { first: list(ids) } as Record<string, unknown>,
    details: Object.fromEntries(
      ids.map((id) => [id, { conversation: conversation(id) }]),
    ),
  };
}

function setup(t: TestContext, ids?: number[]) {
  const dir = mkdtempSync(join(tmpdir(), "bee-test-"));
  t.after(() => rmSync(dir, { force: true, recursive: true }));
  const out = join(dir, "out");
  const state = join(out, "state.json");
  const config = join(dir, "settings.json");
  const source = join(dir, "fixture.json");
  const calls = join(dir, "calls.jsonl");
  const marker = join(dir, "interrupt");
  const env = {
    ...process.env,
    BEE_FIXTURE: source,
    BEE_CALLS: calls,
    BEE_TEST_MARKER: marker,
  };
  const initial = { enabled: true, since: "2026-01-01", out, bee };
  const write = (file: string, data: unknown) =>
    writeFileSync(file, JSON.stringify(data));
  const settings = (overrides: Record<string, unknown> = {}) =>
    write(config, { ...initial, ...overrides });
  const fake = (data: Record<string, unknown>) => write(source, data);
  const commands = (): string[][] =>
    existsSync(calls)
      ? readFileSync(calls, "utf8")
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line))
      : [];
  const args = (command: string, extras: string[]) => [
    cli,
    command,
    "--config",
    config,
    ...extras,
  ];
  const run = (command = "run", ...extras: string[]) => {
    const result = spawnSync(process.execPath, args(command, extras), {
      env,
      encoding: "utf8",
      timeout: 15_000,
    });
    if (result.error) throw result.error;
    assert.equal(result.signal, null);
    return { status: result.status, text: result.stdout + result.stderr };
  };
  const launch = (command = "run") => {
    const child = spawn(process.execPath, args(command, []), {
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let text = "";
    child.stdout.on("data", (value) => {
      text += String(value);
    });
    child.stderr.on("data", (value) => {
      text += String(value);
    });
    t.after(() => {
      if (child.exitCode === null) child.kill();
    });
    return new Promise<{ status: number | null; text: string }>(
      (resolve, reject) => {
        child.once("error", reject);
        child.once("close", (status) => resolve({ status, text }));
      },
    );
  };
  const crash = (when: string, ...extras: string[]) => {
    const result = spawnSync(
      process.execPath,
      ["--import", interrupt, ...args("run", extras)],
      {
        env: { ...env, BEE_TEST_INTERRUPT: when },
        encoding: "utf8",
        timeout: 15_000,
      },
    );
    assert.equal(result.signal, "SIGKILL", result.stdout + result.stderr);
    assert.ok(readFileSync(marker, "utf8").endsWith(when));
  };
  const files = (tree = "transcripts") => {
    const path = join(out, tree);
    return existsSync(path)
      ? readdirSync(path, { recursive: true, encoding: "utf8" })
          .filter((name) => name.endsWith(".md"))
          .sort()
          .map((name) => join(path, name))
      : [];
  };
  const saved = () => readFileSync(state, "utf8");
  const setState = (value: unknown) => write(state, value);
  const snapshot = () =>
    [...files(), ...files("summaries")].map((file) => ({
      file,
      text: readFileSync(file, "utf8"),
      time: statSync(file).mtimeMs,
    }));
  settings();
  fake(fixture(ids));
  return {
    out,
    state,
    settings,
    fake,
    run,
    launch,
    crash,
    commands,
    files,
    saved,
    setState,
    snapshot,
    dir,
  };
}

function ok(result: { status: number | null; text: string }, match?: RegExp) {
  assert.equal(result.status, 0, result.text);
  if (match) assert.match(result.text, match);
}

function failed(
  result: { status: number | null; text: string },
  match: RegExp,
) {
  assert.equal(result.status, 1, result.text);
  assert.match(result.text, match);
}

async function until(predicate: () => boolean) {
  for (let attempt = 0; attempt < 100; attempt++) {
    if (predicate()) return;
    await setTimeout(20);
  }
  assert.fail("Timed out waiting for the fixture.");
}

test("1–2: off does not spawn a program and on uses the four read commands", (t) => {
  const f = setup(t);
  mkdirSync(f.out);
  for (const enabled of [false, undefined]) {
    f.settings({ enabled });
    for (const command of ["run", "check"])
      ok(f.run(command), /^Bee export is off\.\n$/);
  }
  assert.deepEqual(f.commands(), []);
  assert.deepEqual(readdirSync(f.out), []);
  f.settings();
  ok(f.run());
  assert.deepEqual(f.commands(), [
    ["version", "--json"],
    ["status"],
    ["conversations", "list", "--limit", "20", "--json"],
    ...[1, 2, 3].map((id) => ["conversations", "get", String(id), "--json"]),
  ]);
  const before = f.snapshot();
  f.settings({ enabled: false });
  ok(f.run());
  assert.deepEqual(f.snapshot(), before);
  assert.equal(f.commands().length, 6);
});

test("3–5: signed out, proxy, and CLI version are checked before listing", (t) => {
  const f = setup(t, [1]);
  f.fake({ ...fixture([1]), signedOut: true });
  failed(f.run(), /bee login/);
  assert.equal(existsSync(f.out), false);
  assert.deepEqual(f.commands(), [["version", "--json"], ["status"]]);
  for (const version of ["0.7.0", "invalid"]) {
    f.fake({ ...fixture([1]), version });
    failed(f.run(), /version|0\.7\.1/);
    assert.equal(existsSync(f.out), false);
  }
  f.fake({ ...fixture([1]), proxy: true });
  failed(f.run(), /proxy/);
  assert.equal(existsSync(f.out), false);
  f.settings({ allow_proxy: true });
  ok(f.run());
  const before = f.saved();
  f.fake({ ...fixture([1]), signedOut: true });
  failed(f.run(), /bee login/);
  assert.equal(f.saved(), before);
  assert.equal(existsSync(join(f.out, "lock")), false);
});

test("6–8: exact transcript, file modes, read-only repeat and edit", (t) => {
  const f = setup(t);
  ok(f.run(), /transcripts: 3 written/);
  const first = f.files()[0]!;
  assert.equal(
    first,
    join(f.out, "transcripts", "2026", "01", "2026-01-15T090001Z-c1.md"),
  );
  assert.equal(
    readFileSync(first, "utf8"),
    "# Conversation 1\n\nStarted: 2026-01-15T09:00:01Z\nEnded: 2026-01-15T09:30:00Z\n" +
      "Recorded by a wearable microphone and transcribed by a machine. Speaker labels and names can be wrong.\n\n" +
      "[2026-01-15 09:00:05Z] Distinctive Speaker: Distinctive spoken words\n",
  );
  assert.equal(statSync(first).mtimeMs, start + 30 * 60 * 1000);
  assert.equal(statSync(first).mode & 0o777, 0o600);
  assert.equal(statSync(join(f.out, "transcripts")).mode & 0o777, 0o700);
  const snapshot = f.snapshot();
  ok(f.run(), /transcripts: 0 written, 0 rewritten, 3 unchanged/);
  assert.deepEqual(f.snapshot(), snapshot);
  assert.equal(
    f.commands().filter((command) => command[1] === "get").length,
    6,
  );
  const edited = fixture();
  edited.details[1] = {
    conversation: conversation(1, {
      updated_at: start + 7000,
      transcriptions: [
        {
          id: 1,
          realtime: false,
          utterances: [utterance(1, "Revised sentence")],
        },
      ],
    }),
  };
  f.fake(edited);
  f.settings({ group_read: true });
  ok(f.run(), /1 rewritten, 2 unchanged/);
  assert.match(readFileSync(first, "utf8"), /Revised sentence/);
  assert.deepEqual(f.snapshot().slice(1), snapshot.slice(1));
  assert.equal(statSync(first).mode & 0o777, 0o640);
  assert.equal(statSync(join(f.out, "transcripts")).mode & 0o777, 0o750);
  assert.equal(statSync(f.state).mode & 0o777, 0o600);
});

test("9–11: fetch and page budgets resume, cursor rejection resets, setting changes start over", (t) => {
  const ids = [1, 2, 3, 4, 5, 6, 7];
  const f = setup(t, ids);
  f.settings({ max_fetches: 3 });
  ok(f.run(), /Still to check: 4[\s\S]*Result: partial/);
  ok(f.run(), /Still to check: 1[\s\S]*Result: partial/);
  ok(f.run(), /Result: complete/);
  assert.equal(f.files().length, 7);
  assert.equal(
    f.commands().filter((command) => command[1] === "get").length,
    7,
  );

  f.settings({ max_pages: 1 });
  const data = fixture(ids);
  data.pages = {
    first: list([1, 2], "second"),
    second: list([3, 4], "third"),
    third: list([5, 6, 7]),
  };
  f.fake(data);
  const pageCallsStart = f.commands().length;
  ok(f.run(), /More pages remain/);

  const savedBeforeTimeout = f.saved();
  const filesBeforeTimeout = f.snapshot();
  f.settings({ max_pages: 1, timeout_ms: 1000 });
  f.fake({ ...data, listDelay: { second: 3500 } });
  failed(f.run(), /list failed \(interrupted or timed out\)/);
  assert.equal(f.saved(), savedBeforeTimeout);
  assert.deepEqual(f.snapshot(), filesBeforeTimeout);

  f.settings({ max_pages: 1 });
  f.fake(data);
  ok(f.run(), /More pages remain/);
  ok(f.run(), /Result: complete/);
  assert.deepEqual(
    f
      .commands()
      .filter((command) => command[1] === "list")
      .slice(-4)
      .map((c) => c[6]),
    [undefined, "second", "second", "third"],
  );
  assert.deepEqual(
    f
      .commands()
      .slice(pageCallsStart)
      .filter((c) => c[1] === "get")
      .map((c) => c[2]),
    ids.map(String),
  );
  ok(f.run(), /Result: partial/);
  f.fake(fixture(ids));
  failed(f.run(), /list failed \(exit 17\)/);
  ok(f.run(), /Result: complete/);

  const g = setup(t, [1, 2]);
  const scope = fixture([1, 2]);
  const aStart = Date.UTC(2026, 0, 17, 9);
  const a = conversation(1, {
    start_time: aStart,
    end_time: aStart + 30 * 60 * 1000,
    updated_at: aStart + 30 * 60 * 1000,
    transcriptions: [
      {
        id: 1,
        realtime: false,
        utterances: [utterance(1, "A's speech", aStart + 5000)],
      },
    ],
  });
  scope.details[1] = { conversation: a };
  const aEntry = {
    id: a.id,
    start_time: a.start_time,
    end_time: a.end_time,
    state: a.state,
  };
  scope.pages = {
    first: { conversations: [aEntry], next_cursor: "last" },
    last: list([2]),
  };
  g.fake(scope);
  g.settings({ max_pages: 1, max_fetches: 1 });
  ok(g.run(), /Result: partial/);
  g.settings({ max_pages: 1, max_fetches: 1, summaries: true });
  ok(g.run(), /Result: partial/);
  ok(g.run(), /Result: complete/);
  assert.equal(g.files("summaries").length, 2);
  const before = g.snapshot();

  // The narrower pass sees B first, outside the new window, then stops before reaching A.
  g.fake({
    ...scope,
    pages: {
      first: list([2], "last"),
      last: { conversations: [aEntry], next_cursor: null },
    },
  });
  g.settings({ since: "2026-01-16", max_pages: 1, summaries: true });
  ok(g.run(), /Eligible: 0\nSkipped before since: 1[\s\S]*Result: partial/);
  assert.deepEqual(g.snapshot(), before);
  g.settings({ max_pages: 1, summaries: true });
  ok(g.run(), /Result: partial/);
  ok(g.run(), /Result: complete/);
  assert.deepEqual(g.snapshot(), before);
});

test("12, 18–22: rendering, fallbacks, duplicate transcriptions, time and ordering", (t) => {
  const f = setup(t, [1, 2, 3, 4]);
  const d = fixture([1, 2, 3, 4]);
  const listPage = list([1, 2, 3, 4]);
  d.pages.first = {
    ...listPage,
    conversations: [
      { ...listPage.conversations[0]!, end_time: null },
      ...listPage.conversations.slice(1),
    ],
  };
  const transcription = (
    id: number,
    utterances: unknown[],
    realtime = false,
  ) => ({ id, realtime, utterances });
  const words = [
    utterance(1, "First\nline", start + 1000, ""),
    { id: 2, text: "Untimed", start: 123, speaker: null },
    utterance(3, "Same time", start + 1000),
    { id: 4, text: "No speaker", spoken_at: null },
    utterance(5, "Late", Date.UTC(2026, 0, 16, 0, 0, 1)),
    utterance(6, "   "),
  ];
  const detail = conversation(1, {
    end_time: null,
    transcriptions: [transcription(3, words), transcription(2, words)],
  });
  d.details[1] = { conversation: detail };
  d.details[2] = {
    conversation: conversation(2, {
      end_time: null,
      transcriptions: [
        transcription(1, [utterance(1, "   ")]),
        transcription(2, [utterance(1, "Realtime only", null)], true),
      ],
    }),
  };
  d.details[3] = { conversation: conversation(3, { transcriptions: [] }) };
  d.details[4] = {
    conversation: conversation(4, {
      transcriptions: [
        transcription(2, [utterance(1, "Omitted speech")]),
        transcription(1, [utterance()]),
      ],
    }),
  };
  f.fake(d);
  ok(
    f.run(),
    /no utterance: 1[\s\S]*multiple qualifying transcriptions: 2[\s\S]*different speech in another transcription: 1[\s\S]*Untimed utterances: 3/,
  );
  const [one, two, four] = f.files();
  assert.ok(one && two && four);
  assert.match(
    readFileSync(one, "utf8"),
    /last timed utterance\.[\s\S]*\[2026-01-15 09:00:01Z\] Unknown speaker: First line\n\[no time\] Unknown speaker: Untimed\n.*Same time\n\[no time\] Unknown speaker: No speaker\n\[2026-01-16 00:00:01Z\]/,
  );
  assert.equal(statSync(one).mtimeMs, Date.UTC(2026, 0, 16, 0, 0, 1));
  assert.match(
    readFileSync(two, "utf8"),
    /is the start time\.[\s\S]*Realtime only/,
  );
  assert.equal(statSync(two).mtimeMs, start + 2000);
  assert.doesNotMatch(readFileSync(four, "utf8"), /Omitted speech/);
  const before = f.snapshot();
  d.details[1] = {
    conversation: conversation(1, {
      ...detail,
      transcriptions: [transcription(2, words), transcription(3, words)],
    }),
  };
  f.fake(d);
  ok(f.run());
  assert.deepEqual(f.snapshot(), before);
  d.details[1] = {
    conversation: conversation(1, {
      transcriptions: [transcription(1, [{ ...utterance(), speaker: 42 }])],
    }),
  };
  f.fake(d);
  failed(f.run(), /utterance.speaker/);
});

test("13–17: malformed answers, repeated cursors, and eligibility", (t) => {
  for (const [bad, field] of [
    [conversation(2), "conversation.id"],
    [
      conversation(1, { transcriptions: undefined }),
      "conversation.transcriptions",
    ],
  ] as const) {
    const f = setup(t, [1]);
    f.fake({ ...fixture([1]), details: { 1: { conversation: bad } } });
    failed(f.run(), new RegExp(field));
    assert.deepEqual(f.files(), []);
  }
  const f = setup(t, [1]);
  for (const [bad, field] of [
    [{ next_cursor: null }, "conversations"],
    [{ ...list([]), conversations: [{ id: "wrong" }] }, "conversation.id"],
  ] as const) {
    const extraCalls = f.commands().length;
    f.fake({ ...fixture([1]), pages: { first: bad } });
    failed(f.run(), new RegExp(field));
    assert.ok(
      f
        .commands()
        .slice(extraCalls)
        .every((call) => call[1] !== "get"),
    );
  }
  const data = fixture([1]);
  data.pages = { first: list([1], "one"), one: list([], "one") };
  f.fake(data);
  failed(f.run(), /repeated list cursor/);
  assert.equal(f.files().length, 1);
  data.pages = { first: list([1], "missing") };
  f.fake(data);
  failed(f.run(), /exit 17/);
  assert.equal(f.files().length, 1);
  f.settings({ since: "2026-01-15" });
  const midnight = Date.UTC(2026, 0, 15);
  const eligibility = fixture([1, 2, 3]);
  eligibility.pages = {
    first: {
      conversations: [
        { ...conversation(1), start_time: midnight - 1 },
        { ...conversation(2), start_time: midnight },
        { ...conversation(3), state: "PROCESSING" },
      ],
      next_cursor: null,
    },
  };
  const calls = f.commands().length;
  f.fake(eligibility);
  ok(f.run(), /Skipped before since: 1[\s\S]*PROCESSING 1/);
  assert.deepEqual(
    f
      .commands()
      .slice(calls)
      .filter((call) => call[1] === "get")
      .map((call) => call[2]),
    ["2"],
  );
  f.fake(fixture([1, 2, 3]));
  ok(f.run());
  assert.equal(f.files().length, 3);
});

test("23–25, 28: separate summaries, no suggested metadata, and independent withdrawal", (t) => {
  const f = setup(t, [1, 2]);
  const data = fixture([1, 2]);
  data.details[1] = {
    conversation: conversation(1, {
      primary_location: { address: "Distinctive address" },
      suggested_links: [{ url: "https://distinctive.example.com" }],
    }),
  };
  f.fake(data);
  ok(f.run());
  assert.deepEqual(f.files("summaries"), []);
  assert.doesNotMatch(
    f
      .snapshot()
      .map((file) => file.text)
      .join(""),
    /long summary|short summary|Distinctive address|distinctive\.example/,
  );
  const original = f.snapshot();
  f.settings({ summaries: true });
  ok(f.run());
  assert.equal(f.files("summaries").length, 2);
  assert.match(
    readFileSync(f.files("summaries")[0]!, "utf8"),
    /Summary written by Bee's AI[\s\S]*Distinctive short summary/,
  );
  assert.deepEqual(f.snapshot().slice(0, 2), original);
  f.settings();
  ok(f.run(), /no longer wanted: 2 conversations, 2 files/);
  assert.deepEqual(f.snapshot(), original);

  f.settings({ summaries: true });
  ok(f.run());
  data.details[1] = { conversation: conversation(1, { transcriptions: [] }) };
  data.details[2] = {
    conversation: conversation(2, { short_summary: null, summary: null }),
  };
  f.fake(data);
  ok(f.run());
  assert.match(f.files()[0]!, /-c2\.md$/);
  assert.match(f.files("summaries")[0]!, /-c1\.summary\.md$/);
});

test("26–27, 32: missing versus out of scope and no-write previews", (t) => {
  const f = setup(t, [1, 2, 3, 4]);
  ok(f.run());
  f.fake(fixture([1, 2, 3]));
  const preview = () => {
    const before = f.saved();
    const snapshot = f.snapshot();
    const result = f.run("check");
    assert.equal(f.saved(), before);
    assert.deepEqual(f.snapshot(), snapshot);
    return result;
  };
  ok(preview(), /missing once: 1/);
  ok(f.run(), /missing once: 1/);
  assert.equal(f.files().length, 4);
  f.fake(fixture([1, 2, 3, 4]));
  ok(f.run(), /missing once: 0/);
  f.fake(fixture([1, 2, 3]));
  ok(f.run(), /missing once: 1/);
  ok(preview(), /gone at Bee: 1 conversations, 1 files \(ids 4\)/);
  ok(f.run(), /gone at Bee: 1 conversations, 1 files/);
  assert.equal(f.files().length, 3);
  const data = fixture([1, 2, 3]);
  data.pages = {
    first: {
      conversations: [
        { ...conversation(1), start_time: Date.UTC(2025, 11, 31) },
        { ...conversation(2), state: "PROCESSING" },
        conversation(3),
      ],
      next_cursor: null,
    },
  };
  f.fake(data);
  ok(preview(), /out of scope: 2 conversations, 2 files/);
  ok(f.run(), /out of scope: 2 conversations, 2 files/);
  assert.equal(f.files().length, 1);
});

test("29–30, 32: guards count conversations and check previews held removals", (t) => {
  for (const [all, remaining, summaries] of [
    [1, 0, false],
    [5, 0, false],
    [10, 3, false],
    [10, 3, true],
  ] as const) {
    const ids = Array.from({ length: all }, (_, i) => i + 1);
    const f = setup(t, ids);
    f.settings({ summaries });
    ok(f.run());
    f.fake(fixture(ids.slice(0, remaining)));
    ok(f.run(), /missing once/);
    const before = f.snapshot();
    const state = f.saved();
    failed(
      f.run("check"),
      new RegExp(`guard held ${all - remaining} conversations`),
    );
    assert.equal(f.saved(), state);
    failed(f.run(), /Removal guard held/);
    assert.deepEqual(f.snapshot(), before);
    ok(f.run("run", "--confirm-removals"));
    assert.equal(f.files().length, remaining);
    assert.equal(f.files("summaries").length, summaries ? remaining : 0);
  }
});

test("31, 40: changed account and private command output cannot reach state or logs", (t) => {
  const f = setup(t, [1, 2]);
  f.settings({ summaries: true });
  const sensitive = /Distinctive|distinctive-|distinctive side-channel|9147/;
  const initial = f.run();
  ok(initial);
  assert.doesNotMatch(initial.text, sensitive);
  assert.doesNotMatch(f.saved(), /Distinctive|distinctive-/);
  const before = f.saved();
  const files = f.snapshot();
  for (const extra of [{ account: 83 }, { unverified: true }]) {
    f.fake({ ...fixture([1, 2]), ...extra });
    for (const option of [[], ["--confirm-removals"]]) {
      const calls = f.commands().length;
      failed(
        f.run("run", ...option),
        /different account|could not be verified/,
      );
      assert.deepEqual(f.commands().slice(calls), [
        ["version", "--json"],
        ["status"],
      ]);
      assert.equal(f.saved(), before);
      assert.deepEqual(f.snapshot(), files);
    }
  }
  f.fake({ ...fixture([1, 2]), details: {} });
  const failure = f.run();
  failed(failure, /exit 18/);
  assert.doesNotMatch(failure.text, sensitive);
  assert.doesNotMatch(f.saved(), /Distinctive|distinctive-/);
});

test("33: withdrawal previews, works offline with the switch off, and preserves untracked files", (t) => {
  const f = setup(t, [1]);
  ok(f.run());
  const before = f.snapshot();
  const count = f.commands().length;
  ok(f.run("withdraw"), /Would withdraw 1 files/);
  assert.deepEqual(f.snapshot(), before);
  f.settings({ enabled: false });
  ok(f.run("withdraw", "--confirm"), /Withdrew 1 files/);
  assert.deepEqual(readdirSync(f.out), []);
  assert.equal(f.commands().length, count);

  f.settings();
  ok(f.run());
  writeFileSync(join(f.out, "untracked"), "keep");
  failed(f.run("withdraw", "--confirm"), /Untracked files remain/);
  assert.equal(readFileSync(join(f.out, "untracked"), "utf8"), "keep");
  assert.deepEqual(readdirSync(f.out), ["untracked"]);
});

test("34–37, 41: validates settings, ownership, damaged state, paths and links", (t) => {
  const f = setup(t, [1, 2]);
  for (const bad of [
    { unknown: true },
    { out: "relative" },
    { since: undefined },
    { since: "2026-02-30" },
  ]) {
    f.settings(bad);
    failed(f.run(), /Unknown|must be|Invalid/);
  }
  f.settings();
  mkdirSync(f.out);
  const unrelated = join(f.out, "someone-elses");
  writeFileSync(unrelated, "keep");
  failed(f.run(), /not empty/);
  assert.equal(readFileSync(unrelated, "utf8"), "keep");
  rmSync(unrelated);
  ok(f.run());

  const original = f.saved();
  for (const path of [unrelated, "../someone-elses", "outside/example.md"]) {
    const damaged = JSON.parse(original);
    damaged.exports[0].files.transcripts.path = path;
    writeFileSync(unrelated, "keep");
    f.setState(damaged);
    failed(f.run(), /state is damaged/);
    failed(f.run("withdraw", "--confirm"), /state is damaged/);
    assert.equal(readFileSync(unrelated, "utf8"), "keep");
  }

  writeFileSync(f.state, "{");
  failed(f.run(), /state is damaged/);
  assert.equal(readFileSync(unrelated, "utf8"), "keep");
  f.setState(JSON.parse(original));
  const target = join(f.dir, "target");
  mkdirSync(target);
  writeFileSync(join(target, "control"), "keep");
  rmSync(join(f.out, "transcripts"), { recursive: true });
  symlinkSync(target, join(f.out, "transcripts"));
  failed(f.run(), /is a link/);
  failed(f.run("withdraw", "--confirm"), /is a link/);
  assert.deepEqual(readdirSync(target), ["control"]);
  f.settings({ out: join(f.out, "transcripts") });
  failed(f.run(), /real export directory/);

  const g = setup(t, [1]);
  ok(g.run());
  const [path] = g.files();
  const state = JSON.parse(g.saved());
  state.exports[0].files.transcripts.present = false;
  g.setState(state);
  assert.ok(path);
  const keep = readFileSync(path, "utf8");
  failed(g.run(), /untracked file/);
  assert.equal(readFileSync(path, "utf8"), keep);
  assert.ok(lstatSync(path).isFile());
});

test("38: resumes real killed processes on both sides of rename and between removals", (t) => {
  for (const when of ["before", "after"]) {
    const f = setup(t, [1]);
    f.crash(when);
    ok(f.run(), /Recovered a lock/);
    assert.equal(f.files().length, 1);
    assert.equal(existsSync(join(f.out, "lock")), false);
    assert.ok(
      readdirSync(f.out, { recursive: true }).every(
        (name) => !String(name).endsWith(".tmp"),
      ),
    );
  }
  const f = setup(t, [1, 2, 3]);
  ok(f.run());
  f.fake(fixture([3]));
  ok(f.run());
  f.crash("remove");
  ok(f.run(), /Recovered a lock/);
  assert.equal(f.files().length, 1);
  assert.match(f.files()[0]!, /-c3\.md$/);
});

test("39: concurrent readers refuse or discard counts and a competing run starts no Bee command", async (t) => {
  const f = setup(t, [1]);
  f.fake({ ...fixture([1]), delay: 425 });
  const writer = f.launch();
  await until(() => f.commands().some((call) => call[1] === "list"));
  const before = f.commands().length;
  failed(f.run(), /already going/);
  failed(f.run("check"), /already going/);
  assert.equal(f.commands().length, before);
  ok(await writer);

  const calls = f.commands().length;
  f.fake({ ...fixture([1]), delay: 550 });
  const reader = f.launch("check");
  await until(() =>
    f
      .commands()
      .slice(calls)
      .some((call) => call[1] === "list"),
  );
  f.fake(fixture([1]));
  ok(await f.launch());
  const result = await reader;
  failed(result, /changed the state/);
  assert.doesNotMatch(result.text, /Listed:/);
});
