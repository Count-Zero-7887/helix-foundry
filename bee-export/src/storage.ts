import { createHash, randomUUID } from "node:crypto";
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmdirSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import {
  array,
  boolean,
  ExportError,
  integer,
  json,
  parseEntry,
  record,
  string,
} from "./bee.ts";
import type { Account, Entry } from "./bee.ts";
import { trees } from "./render.ts";
import type { Rendered, Tree } from "./render.ts";

export type Scope = { since: string; states: string[]; summaries: boolean };
export type Pass = {
  scope: Scope;
  entries: Entry[];
  checked: number[];
  wanted: { id: number; trees: Tree[] }[];
  cursors: string[];
  next: string | null;
  listed: boolean;
};
type ExportFile = { path: string; present: boolean };
export type Published = {
  id: number;
  misses: number;
  files: Partial<Record<Tree, ExportFile>>;
};
export type Removal = { id: number; tree: Tree };
type Intent = Removal & { hash: string; time: number; token: string };
export type State = {
  version: 1;
  revision: string;
  account: Account;
  exports: Published[];
  pass: Pass | null;
  intent: Intent | null;
  removals: Removal[];
};

const ownerName = /^owner-(\d+)-\d+-[a-f0-9-]{36}$/;
const candidateName = /^\.lock-candidate-(\d+)-[a-f0-9-]{36}$/;
const uuid = /^[a-f0-9-]{36}$/;
const stateName = "state.json";

export function code(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException).code;
}

export function stat(path: string) {
  try {
    return lstatSync(path);
  } catch (error) {
    if (code(error) !== "ENOENT") throw error;
  }
}

function requireDirectory(path: string, make?: number): boolean {
  const info = stat(path);
  if (!info && make !== undefined) {
    mkdirSync(path, { mode: make });
    return true;
  }
  if (!info) return false;
  if (!info.isDirectory())
    throw new ExportError(
      "An export directory is a link or is not a directory.",
    );
  return true;
}

function fileStat(path: string) {
  const info = stat(path);
  if (info && (!info.isFile() || info.nlink !== 1))
    throw new ExportError(
      "An export file is a link or is not a private regular file.",
    );
  return info;
}

export function ensureParents(path: string): void {
  const parent = dirname(path);
  if (parent !== path) {
    // macOS exposes /tmp and /var through system aliases. The export itself and everything
    // inside it still goes through lstat, and the resolved parent is used for all operations.
    if (!stat(parent)?.isDirectory())
      throw new ExportError("The export parent must be a directory.");
  }
}

export function running(out: string): boolean {
  if (!requireDirectory(out)) return false;
  return requireDirectory(join(out, "lock"));
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (code(error) === "ESRCH") return false;
    if (code(error) === "EPERM") return true;
    throw error;
  }
}

function removeOwner(path: string): void {
  if (!requireDirectory(path)) return;
  const temp = join(path, "state.tmp");
  if (fileStat(temp)) unlinkSync(temp);
  rmdirSync(path);
}

export function lock(out: string): {
  owner: string;
  acquiredStale: boolean;
  release: () => void;
} {
  const dir = join(out, "lock");
  const token = randomUUID();
  const name = `owner-${process.pid}-${Date.now()}-${token}`;
  const candidate = join(out, `.lock-candidate-${process.pid}-${token}`);
  mkdirSync(candidate, { mode: 0o700 });
  mkdirSync(join(candidate, name), { mode: 0o700 });
  let acquiredStale = false;
  try {
    for (;;) {
      try {
        // A directory rename may replace an empty directory, but never a nonempty
        // lock held by another process.
        renameSync(candidate, dir);
        break;
      } catch (error) {
        if (!["EEXIST", "ENOTEMPTY"].includes(code(error) ?? "")) throw error;
        if (!requireDirectory(dir)) continue;
        let entries: string[];
        try {
          entries = readdirSync(dir);
        } catch (error) {
          if (code(error) === "ENOENT") continue;
          throw error;
        }
        if (entries.length === 0) continue;
        const previous = entries[0]!;
        const match = ownerName.exec(previous);
        if (entries.length !== 1 || !match)
          throw new ExportError("The export lock is not recognized.");
        if (alive(Number(match[1])))
          throw new ExportError("A Bee export run is already going.");
        try {
          removeOwner(join(dir, previous));
          acquiredStale = true;
        } catch (error) {
          if (code(error) !== "ENOENT") throw error;
        }
      }
    }
  } finally {
    if (requireDirectory(candidate)) {
      removeOwner(join(candidate, name));
      rmdirSync(candidate);
    }
  }
  const owner = join(dir, name);
  return {
    owner,
    acquiredStale,
    release() {
      removeOwner(owner);
      try {
        rmdirSync(dir);
      } catch (error) {
        if (!["ENOENT", "ENOTEMPTY", "EEXIST"].includes(code(error) ?? ""))
          throw error;
      }
    },
  };
}

export function createOut(out: string): boolean {
  ensureParents(out);
  try {
    return requireDirectory(out, 0o700);
  } catch (error) {
    if (code(error) !== "EEXIST") throw error;
    requireDirectory(out);
    return false;
  }
}

export function emptyOut(out: string): boolean {
  return readdirSync(out).every(
    (name) => name === "lock" || candidateName.test(name),
  );
}

export function tidyCandidates(out: string): void {
  for (const name of readdirSync(out)) {
    const match = candidateName.exec(name);
    if (!match || alive(Number(match[1]))) continue;
    const candidate = join(out, name);
    if (!requireDirectory(candidate)) continue;
    const owners = readdirSync(candidate);
    if (owners.length === 1 && ownerName.exec(owners[0]!)?.[1] === match[1])
      removeOwner(join(candidate, owners[0]!));
    if (readdirSync(candidate).length === 0) rmdirSync(candidate);
  }
}

const filePath =
  /^(transcripts|summaries)\/(\d{4})\/(\d{2})\/(\d{4})-(\d{2})-\d{2}T\d{6}Z-c([1-9]\d*)(\.summary)?\.md$/;
const digestPattern = /^[a-f0-9]{64}$/;

function validatePath(path: string, id: number, tree: Tree): void {
  const parts = filePath.exec(path);
  if (
    !parts ||
    parts[1] !== tree ||
    parts[2] !== parts[4] ||
    parts[3] !== parts[5] ||
    parts[6] !== String(id) ||
    Boolean(parts[7]) !== (tree === "summaries")
  )
    throw new ExportError("Invalid export path in state.");
}

function parseTree(value: unknown): Tree {
  if (value === "transcripts" || value === "summaries") return value;
  throw new ExportError("Invalid export tree in state.");
}

function parseRemoval(value: unknown): Removal {
  const item = record(value, "removal");
  return { id: integer(item.id, "removal.id"), tree: parseTree(item.tree) };
}

function parsePass(value: unknown): Pass {
  const p = record(value, "pass");
  const scope = record(p.scope, "scope");
  return {
    scope: {
      since: string(scope.since, "scope.since"),
      states: array(scope.states, "scope.states").map((s) =>
        string(s, "scope.state"),
      ),
      summaries: boolean(scope.summaries, "scope.summaries"),
    },
    entries: array(p.entries, "pass.entries").map((value) => {
      const entry = record(value, "pass entry");
      return parseEntry({
        id: entry.id,
        start_time: entry.start,
        end_time: entry.end,
        state: entry.state,
      });
    }),
    checked: array(p.checked, "pass.checked").map((id) =>
      integer(id, "pass.checked.id"),
    ),
    wanted: array(p.wanted, "pass.wanted").map((value) => {
      const item = record(value, "pass file decision");
      return {
        id: integer(item.id, "decision.id"),
        trees: array(item.trees, "decision.trees").map(parseTree),
      };
    }),
    cursors: array(p.cursors, "pass.cursors").map((cursor) =>
      string(cursor, "pass.cursor"),
    ),
    next: p.next === null ? null : string(p.next, "pass.next"),
    listed: boolean(p.listed, "pass.listed"),
  };
}

function parseState(value: unknown): State {
  const root = record(value, "state");
  const revision = string(root.revision, "state.revision");
  if (root.version !== 1 || !uuid.test(revision))
    throw new ExportError("Invalid state version.");
  const account = record(root.account, "account");
  const exports = array(root.exports, "exports").map((value): Published => {
    const item = record(value, "export");
    const id = integer(item.id, "export.id");
    const files: Published["files"] = {};
    const entries = record(item.files, "export.files");
    for (const [name, item] of Object.entries(entries)) {
      const tree = parseTree(name);
      const file = record(item, "export file");
      const path = string(file.path, "export file path");
      validatePath(path, id, tree);
      files[tree] = {
        path,
        present: boolean(file.present, "export file present"),
      };
    }
    return { id, files, misses: integer(item.misses, "export.misses", 0) };
  });
  const byId = new Map(exports.map((item) => [item.id, item]));
  if (byId.size !== exports.length)
    throw new ExportError("Duplicate export in state.");

  const removals = array(root.removals, "removals").map(parseRemoval);
  if (removals.some(({ id, tree }) => !byId.get(id)?.files[tree]?.present))
    throw new ExportError("Invalid pending removal in state.");
  let intent: Intent | null = null;
  if (root.intent !== null) {
    const item = record(root.intent, "intent");
    const target = parseRemoval(item);
    const hash = string(item.hash, "intent.hash");
    const token = string(item.token, "intent.token");
    if (
      !byId.get(target.id)?.files[target.tree] ||
      !digestPattern.test(hash) ||
      !uuid.test(token)
    )
      throw new ExportError("Invalid pending write in state.");
    intent = {
      ...target,
      hash,
      token,
      time: integer(item.time, "intent.time", 0),
    };
  }
  return {
    version: 1,
    revision,
    account: {
      id: integer(account.id, "account.id"),
      address: string(account.address, "account.address"),
    },
    pass: root.pass === null ? null : parsePass(root.pass),
    exports,
    intent,
    removals,
  };
}

export function readState(out: string): {
  raw: string | null;
  value: State | null;
} {
  if (!requireDirectory(out)) return { raw: null, value: null };
  const path = join(out, stateName);
  if (!fileStat(path)) return { raw: null, value: null };
  const raw = readFileSync(path, "utf8");
  try {
    return { raw, value: parseState(json(raw, "state")) };
  } catch {
    throw new ExportError("Bee export state is damaged.");
  }
}

export function newState(account: Account): State {
  return {
    version: 1,
    revision: randomUUID(),
    account,
    exports: [],
    pass: null,
    intent: null,
    removals: [],
  };
}

function hash(data: string | Buffer): string {
  return createHash("sha256").update(data).digest("hex");
}

export class Storage {
  out: string;
  state: State;
  owner: string | null;
  group: boolean;

  constructor(out: string, state: State, owner: string | null, group: boolean) {
    this.out = out;
    this.state = state;
    this.owner = owner;
    this.group = group;
  }

  save(): void {
    if (!this.owner) return;
    this.state.revision = randomUUID();
    const temp = join(this.owner, "state.tmp");
    writeFileSync(temp, JSON.stringify(this.state) + "\n", {
      flag: "wx",
      mode: 0o600,
    });
    renameSync(temp, join(this.out, stateName));
  }

  private path(relative: string, make = false): string {
    let directory = this.out;
    for (const part of dirname(relative).split("/")) {
      directory = join(directory, part);
      if (
        !requireDirectory(
          directory,
          make ? (this.group ? 0o750 : 0o700) : undefined,
        )
      )
        break;
      if (make) chmodSync(directory, this.group ? 0o750 : 0o700);
    }
    return join(this.out, relative);
  }

  private knownFile({ id, tree }: Removal): ExportFile {
    const file = this.state.exports.find((item) => item.id === id)?.files[tree];
    if (!file) throw new ExportError("Bee export state lost a file record.");
    return file;
  }

  private matches(path: string, digest: string, time: number): boolean {
    const info = fileStat(path);
    return (
      !!info &&
      Math.round(info.mtimeMs) === time &&
      hash(readFileSync(path)) === digest
    );
  }

  private tempPath(path: string, token: string): string {
    return join(dirname(path), `.bee-${token}.tmp`);
  }

  recover(): void {
    const intent = this.state.intent;
    if (intent) {
      const file = this.knownFile(intent);
      const path = this.path(file.path);
      const temp = this.tempPath(path, intent.token);
      if (this.matches(path, intent.hash, intent.time)) {
        file.present = true;
      } else if (this.matches(temp, intent.hash, intent.time)) {
        if (!file.present && fileStat(path))
          throw new ExportError("An untracked file occupies an export path.");
        renameSync(temp, path);
        file.present = true;
      }
      if (fileStat(temp)) unlinkSync(temp);
      this.state.intent = null;
      this.save();
    }
    this.finishRemovals();
  }

  put(
    item: Published,
    tree: Tree,
    relative: string,
    content: Rendered,
  ): "written" | "rewritten" | "unchanged" {
    const existing = item.files[tree];
    const file = existing ?? { path: relative, present: false };
    const path = this.path(file.path);
    const onDisk = fileStat(path);
    if (!file.present && onDisk)
      throw new ExportError("An untracked file occupies an export path.");
    const mode = this.group ? 0o640 : 0o600;
    const digest = hash(content.text);
    if (this.matches(path, digest, content.time)) {
      if (this.owner && onDisk && (onDisk.mode & 0o777) !== mode) {
        chmodSync(path, mode);
        this.path(file.path, true);
      }
      return "unchanged";
    }
    item.files[tree] = file;
    if (this.owner) {
      this.path(file.path, true);
      const token = randomUUID();
      this.state.intent = {
        id: item.id,
        tree,
        hash: digest,
        time: content.time,
        token,
      };
      this.save();
      const temp = this.tempPath(path, token);
      writeFileSync(temp, content.text, { flag: "wx", mode });
      chmodSync(temp, mode);
      utimesSync(temp, content.time / 1000, content.time / 1000);
      renameSync(temp, path);
      this.state.intent = null;
    }
    file.present = true;
    this.save();
    return onDisk ? "rewritten" : "written";
  }

  remove(removals: Removal[]): void {
    for (const removal of removals)
      fileStat(this.path(this.knownFile(removal).path));
    if (!this.owner) return;
    this.state.removals = [...removals];
    this.save();
    this.finishRemovals();
  }

  private finishRemovals(): void {
    while (this.state.removals.length) {
      const file = this.knownFile(this.state.removals[0]!);
      const path = this.path(file.path);
      if (fileStat(path)) unlinkSync(path);
      file.present = false;
      this.state.removals.shift();
      this.save();
    }
  }

  cleanupWithdrawal(): boolean {
    const paths = this.state.exports.flatMap(({ files }) =>
      trees.flatMap((tree) => (files[tree] ? [files[tree].path] : [])),
    );
    if (this.owner) {
      const dirs = new Set(
        paths.flatMap((path) => [
          dirname(path),
          dirname(dirname(path)),
          path.split("/")[0]!,
        ]),
      );
      for (const relative of [...dirs].sort((a, b) => b.length - a.length)) {
        const path = this.path(join(relative, "file"));
        try {
          rmdirSync(dirname(path));
        } catch (error) {
          if (!["ENOENT", "ENOTEMPTY", "EEXIST"].includes(code(error) ?? ""))
            throw error;
        }
      }
      unlinkSync(join(this.out, stateName));
    }
    return readdirSync(this.out).some(
      (name) =>
        name !== stateName && name !== "lock" && !candidateName.test(name),
    );
  }
}
