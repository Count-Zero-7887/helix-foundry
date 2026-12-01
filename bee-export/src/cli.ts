import { readFileSync, realpathSync, rmdirSync } from "node:fs";
import { basename, dirname, isAbsolute, join } from "node:path";
import { parseArgs } from "node:util";
import {
  array,
  Bee,
  BeeCallError,
  boolean,
  ExportError,
  integer,
  json,
  record,
  string,
} from "./bee.ts";
import type { Account, Entry } from "./bee.ts";
import { documentPath, render, trees } from "./render.ts";
import {
  code,
  createOut,
  emptyOut,
  lock,
  readState,
  running,
  newState,
  stat,
  Storage,
  tidyCandidates,
} from "./storage.ts";
import type { Pass, Removal, Scope } from "./storage.ts";

type Settings = Scope & {
  enabled: boolean;
  out: string;
  bee: string;
  allowProxy: boolean;
  group: boolean;
  timeout: number;
  pages: number;
  fetches: number;
};

function settings(path: string): Settings {
  const input = record(
    json(readFileSync(path, "utf8"), "settings"),
    "settings",
  );
  const known = [
    "enabled",
    "out",
    "since",
    "summaries",
    "states",
    "bee",
    "allow_proxy",
    "group_read",
    "timeout_ms",
    "max_pages",
    "max_fetches",
  ];
  if (Object.keys(input).some((key) => !known.includes(key)))
    throw new ExportError("Unknown Bee export setting.");
  const location = string(input.out, "out");
  if (!isAbsolute(location) || location.includes("\0"))
    throw new ExportError("out must be an absolute directory path.");
  const clean = join(location, ".");
  if (clean === "/" || (stat(clean) && !stat(clean)?.isDirectory()))
    throw new ExportError("out must be a real export directory.");
  const since = string(input.since, "since");
  const date = new Date(since);
  if (
    !/^\d{4}-\d{2}-\d{2}$/.test(since) ||
    !Number.isFinite(+date) ||
    date.toISOString().slice(0, 10) !== since
  )
    throw new ExportError("since must be a UTC date as YYYY-MM-DD.");
  const states = array(input.states ?? ["COMPLETED"], "states").map((value) =>
    string(value, "state"),
  );
  if (!states.length || states.some((value) => !value.trim()))
    throw new ExportError(
      "states must list the conversation states to export.",
    );
  const executable = string(input.bee ?? "bee", "bee");
  if (!executable || (!isAbsolute(executable) && executable.includes("/")))
    throw new ExportError("bee must be a program name or an absolute path.");
  const flag = (name: string) =>
    Object.hasOwn(input, name) ? boolean(input[name], name) : false;
  const budget = (name: string, fallback: number) =>
    integer(
      Object.hasOwn(input, name) ? input[name] : fallback,
      name,
      1,
      2_147_483_647,
    );
  return {
    enabled: flag("enabled"),
    out: clean,
    since,
    summaries: flag("summaries"),
    states: [...new Set(states)].sort(),
    bee: executable,
    allowProxy: flag("allow_proxy"),
    group: flag("group_read"),
    timeout: budget("timeout_ms", 30_000),
    pages: budget("max_pages", 5),
    fetches: budget("max_fetches", 50),
  };
}

function sameScope(a: Scope, b: Scope): boolean {
  return (
    a.since === b.since &&
    a.summaries === b.summaries &&
    a.states.length === b.states.length &&
    a.states.every((state, index) => b.states[index] === state)
  );
}

function checkAccount(bound: Account | undefined, verified: Account): void {
  if (bound && (bound.id !== verified.id || bound.address !== verified.address))
    throw new ExportError(
      "Bee is signed in to a different account or address.",
    );
}

type Reason = "gone at Bee" | "out of scope" | "no longer wanted";
type PlannedRemoval = Removal & { reason: Reason; path: string };

function startPass(config: Settings): Pass {
  const { since, states, summaries } = config;
  return {
    scope: { since, states, summaries },
    entries: [],
    checked: [],
    wanted: [],
    cursors: [],
    next: null,
    listed: false,
  };
}

function resultCounts() {
  return {
    files: {
      transcripts: { written: 0, rewritten: 0, unchanged: 0 },
      summaries: { written: 0, rewritten: 0, unchanged: 0 },
    },
    fetched: 0,
    noUtterance: 0,
    multiple: 0,
    different: 0,
    noTime: 0,
  };
}

type Result = ReturnType<typeof resultCounts> & {
  listed: number;
  eligible: number;
  skippedDate: number;
  skippedStates: Record<string, number>;
  missingOnce: number[];
  removals: PlannedRemoval[];
  held: boolean;
  stillToCheck: number;
  morePages: boolean;
  end: "complete" | "partial" | "failed";
  failures: string[];
};

function safeState(value: string): string {
  return /^[A-Z][A-Z0-9_]{0,49}$/.test(value) ? value : "(unrecognized state)";
}

async function collect(
  storage: Storage,
  bee: Bee,
  config: Settings,
  confirm: boolean,
): Promise<Result> {
  const state = storage.state;
  const pass =
    state.pass && sameScope(state.pass.scope, config)
      ? state.pass
      : startPass(config);
  state.pass = pass;
  const entries = new Map(pass.entries.map((entry) => [entry.id, entry]));
  const checked = new Set(pass.checked);
  const offered = new Map(state.exports.map((item) => [item.id, item]));
  const wanted = new Map(pass.wanted.map((item) => [item.id, item.trees]));
  const since = +new Date(config.since);
  const failures: string[] = [];
  let dropPass = false;
  const counts = resultCounts();

  for (let page = 0; !pass.listed && page < config.pages; page++) {
    const cursor = pass.next;
    try {
      const reply = await bee.list(cursor);
      if (
        reply.next !== null &&
        (reply.next === cursor || pass.cursors.includes(reply.next))
      ) {
        dropPass = true;
        throw new ExportError("Bee returned a repeated list cursor.");
      }
      for (const entry of reply.entries) entries.set(entry.id, entry);
      pass.entries = [...entries.values()];
      if (cursor !== null) pass.cursors.push(cursor);
      pass.next = reply.next;
      pass.listed = reply.next === null;
      storage.save();
    } catch (error) {
      if (!(error instanceof ExportError)) throw error;
      if (
        cursor !== null &&
        error instanceof BeeCallError &&
        error.exitCode !== null
      )
        dropPass = true;
      failures.push(error.message);
      break;
    }
  }

  const skippedStates: Record<string, number> = Object.create(null);
  let skippedDate = 0;
  const eligible: Entry[] = [];
  for (const entry of entries.values()) {
    if (entry.start < since) skippedDate++;
    else if (config.states.includes(entry.state)) eligible.push(entry);
    else {
      const name = safeState(entry.state);
      skippedStates[name] = (skippedStates[name] ?? 0) + 1;
    }
  }
  eligible.sort((a, b) => a.start - b.start || a.id - b.id);
  const eligibleIds = new Set(eligible.map((entry) => entry.id));
  const unchecked = eligible.filter((entry) => !checked.has(entry.id));

  for (const entry of unchecked.slice(0, config.fetches)) {
    counts.fetched++;
    let document;
    try {
      document = render(await bee.get(entry.id, config.summaries));
    } catch (error) {
      if (!(error instanceof ExportError)) throw error;
      failures.push(`Conversation ${entry.id}: ${error.message}`);
      continue;
    }
    if (!document.files.transcripts) counts.noUtterance++;
    if (document.multiple) counts.multiple++;
    if (document.different) counts.different++;
    counts.noTime += document.noTime;
    const item = offered.get(entry.id) ?? {
      id: entry.id,
      misses: 0,
      files: {},
    };
    if (!offered.has(entry.id) && trees.some((tree) => document.files[tree])) {
      offered.set(entry.id, item);
      state.exports.push(item);
    }
    const desired = trees.filter((tree) => document.files[tree]);
    for (const tree of desired) {
      const outcome = storage.put(
        item,
        tree,
        documentPath(tree, entry.start, entry.id),
        document.files[tree]!,
      );
      counts.files[tree][outcome]++;
    }
    checked.add(entry.id);
    wanted.set(entry.id, desired);
    pass.checked.push(entry.id);
    pass.wanted.push({ id: entry.id, trees: desired });
    storage.save();
  }

  const stillToCheck = eligible.filter(
    (entry) => !checked.has(entry.id),
  ).length;
  const complete = pass.listed && stillToCheck === 0 && failures.length === 0;
  const removals: PlannedRemoval[] = [];
  const missingOnce: number[] = [];
  let held = false;
  if (complete) {
    const exported = state.exports.filter((item) =>
      trees.some((tree) => item.files[tree]?.present),
    );
    let lost = 0;
    for (const item of exported) {
      const missing = !entries.has(item.id);
      item.misses = missing ? item.misses + 1 : 0;
      if (item.misses === 1) missingOnce.push(item.id);
      const present = trees.filter((tree) => item.files[tree]?.present);
      const before = removals.length;
      for (const tree of present) {
        let reason: Reason | undefined;
        if (missing && item.misses >= 2) reason = "gone at Bee";
        else if (!missing && !eligibleIds.has(item.id)) reason = "out of scope";
        else if (
          (!missing && !wanted.get(item.id)?.includes(tree)) ||
          (tree === "summaries" && !config.summaries)
        )
          reason = "no longer wanted";
        if (reason)
          removals.push({
            id: item.id,
            tree,
            reason,
            path: item.files[tree]!.path,
          });
      }
      if (removals.length - before === present.length) lost++;
    }
    held =
      !confirm &&
      lost > 0 &&
      (lost === exported.length || (lost > 5 && lost * 2 > exported.length));
    state.pass = null;
    if (held) storage.save();
    else storage.remove(removals.map(({ id, tree }) => ({ id, tree })));
  } else if (dropPass) {
    state.pass = null;
    storage.save();
  }

  return {
    ...counts,
    listed: entries.size,
    eligible: eligible.length,
    skippedDate,
    skippedStates,
    missingOnce,
    removals,
    held,
    stillToCheck,
    morePages: !pass.listed,
    failures,
    end: held || failures.length ? "failed" : complete ? "complete" : "partial",
  };
}

function report(result: Result, preview: boolean): void {
  const lines = [
    `Listed: ${result.listed}`,
    `Eligible: ${result.eligible}`,
    `Skipped before since: ${result.skippedDate}`,
    `Skipped for state: ${
      Object.entries(result.skippedStates)
        .map(([name, n]) => `${name} ${n}`)
        .join(", ") || "0"
    }`,
    `Fetched: ${result.fetched}`,
    ...trees.map((tree) => {
      const counts = result.files[tree];
      return `${tree}: ${counts.written} written, ${counts.rewritten} rewritten, ${counts.unchanged} unchanged`;
    }),
    `Conversations with no utterance: ${result.noUtterance}`,
    `Conversations with multiple qualifying transcriptions: ${result.multiple}`,
    `Conversations with different speech in another transcription: ${result.different}`,
    `Untimed utterances: ${result.noTime}`,
    `Conversations missing once: ${result.missingOnce.length}${preview && result.missingOnce.length ? ` (ids ${result.missingOnce.join(", ")})` : ""}`,
  ];
  const reasons: Reason[] = ["gone at Bee", "out of scope", "no longer wanted"];
  const removed = new Set(result.removals.map((item) => item.id));
  for (const reason of reasons) {
    const rows = result.removals.filter((item) => item.reason === reason);
    const ids = [...new Set(rows.map((item) => item.id))];
    const idList = preview && ids.length ? ` (ids ${ids.join(", ")})` : "";
    const label = preview || result.held ? "Would take back" : "Taken back";
    lines.push(
      `${label}, ${reason}: ${ids.length} conversations, ${rows.length} files${idList}`,
    );
    if (preview) lines.push(...rows.map(({ path }) => `  ${path}`));
  }
  if (result.held)
    lines.push(
      `Removal guard held ${removed.size} conversations and ${result.removals.length} files. Review and retry with --confirm-removals.`,
    );
  lines.push(`Still to check: ${result.stillToCheck}`);
  lines.push(result.morePages ? "More pages remain." : "Listing is complete.");
  lines.push(`Result: ${result.end}`, ...result.failures);
  console.log(lines.join("\n"));
}

function cleanCreatedDirectory(out: string): void {
  try {
    rmdirSync(out);
  } catch (error) {
    if (!["ENOENT", "ENOTEMPTY", "EEXIST"].includes(code(error) ?? ""))
      throw error;
  }
}

async function check(config: Settings, bee: Bee): Promise<number> {
  if (running(config.out))
    throw new ExportError("A Bee export run is already going.");
  const first = readState(config.out);
  if (first.value?.intent || first.value?.removals.length)
    throw new ExportError(
      "An interrupted export needs recovery before check can report counts. Run the exporter first.",
    );
  if (!first.value && stat(config.out) && !emptyOut(config.out))
    throw new ExportError(
      "The export folder is not empty and has no Bee export state.",
    );
  const account = await bee.verify(config.allowProxy);
  checkAccount(first.value?.account, account);
  const storage = new Storage(
    config.out,
    first.value ?? newState(account),
    null,
    config.group,
  );
  const result = await collect(storage, bee, config, false);
  if (running(config.out) || readState(config.out).raw !== first.raw)
    throw new ExportError(
      "A Bee export run changed the state while check was working. Run check again.",
    );
  report(result, true);
  return Number(result.end === "failed");
}

async function run(
  config: Settings,
  bee: Bee,
  confirm: boolean,
): Promise<number> {
  const created = createOut(config.out);
  const held = lock(config.out);
  try {
    const saved = readState(config.out).value;
    if (!saved && !emptyOut(config.out))
      throw new ExportError(
        "The export folder is not empty and has no Bee export state.",
      );
    const account = await bee.verify(config.allowProxy);
    checkAccount(saved?.account, account);
    if (held.acquiredStale)
      console.log("Recovered a lock from an exited Bee export run.");
    tidyCandidates(config.out);
    const storage = new Storage(
      config.out,
      saved ?? newState(account),
      held.owner,
      config.group,
    );
    storage.recover();
    const result = await collect(storage, bee, config, confirm);
    report(result, false);
    return Number(result.end === "failed");
  } finally {
    held.release();
    if (created) cleanCreatedDirectory(config.out);
  }
}

function withdraw(config: Settings, confirm: boolean): number {
  if (!stat(config.out)) {
    console.log("There are no Bee export files.");
    return 0;
  }
  if (!confirm && running(config.out))
    throw new ExportError("A Bee export run is already going.");
  const held = confirm ? lock(config.out) : null;
  try {
    const state = readState(config.out).value;
    if (!state) {
      if (!emptyOut(config.out))
        throw new ExportError("Untracked files remain in the export folder.");
      console.log("There are no Bee export files.");
      return 0;
    }
    const storage = new Storage(
      config.out,
      state,
      held?.owner ?? null,
      config.group,
    );
    if (confirm) storage.recover();
    const removals = state.exports.flatMap(({ id, files }) =>
      trees
        .filter((tree) => files[tree]?.present)
        .map((tree) => ({ id, tree })),
    );
    if (!confirm) {
      console.log(`Would withdraw ${removals.length} files.`);
      for (const { id, tree } of removals)
        console.log(
          state.exports.find((item) => item.id === id)!.files[tree]!.path,
        );
      return 0;
    }
    storage.remove(removals);
    tidyCandidates(config.out);
    const untracked = storage.cleanupWithdrawal();
    console.log(`Withdrew ${removals.length} files.`);
    if (untracked) console.log("Untracked files remain in the export folder.");
    return Number(untracked);
  } finally {
    held?.release();
  }
}

async function main(): Promise<number> {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      config: { type: "string" },
      "confirm-removals": { type: "boolean" },
      confirm: { type: "boolean" },
    },
  });
  const [command] = positionals;
  if (
    positionals.length !== 1 ||
    !values.config ||
    (command !== "run" && command !== "check" && command !== "withdraw") ||
    (values.confirm && command !== "withdraw") ||
    (values["confirm-removals"] && command !== "run")
  )
    throw new ExportError(
      "Usage: bee-export run|check|withdraw --config <file>.",
    );
  const config = settings(values.config);
  if (command !== "withdraw" && !config.enabled) {
    console.log("Bee export is off.");
    return 0;
  }
  // Resolve system path aliases before opening the lock. The final component was lstat'ed.
  config.out = join(realpathSync(dirname(config.out)), basename(config.out));
  if (command === "withdraw") return withdraw(config, values.confirm ?? false);
  const bee = new Bee(config.bee, config.timeout);
  return command === "check"
    ? check(config, bee)
    : run(config, bee, values["confirm-removals"] ?? false);
}

try {
  process.exitCode = await main();
} catch (error) {
  console.error(
    error instanceof ExportError
      ? error.message
      : "Bee export could not complete a local operation.",
  );
  process.exitCode = 1;
}
