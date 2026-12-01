import { execFile } from "node:child_process";
import { promisify } from "node:util";

const exec = promisify(execFile);

export class ExportError extends Error {}

export function record(value: unknown, field: string): Record<string, unknown> {
  if (value && typeof value === "object" && !Array.isArray(value))
    return value as Record<string, unknown>;
  throw new ExportError(`Invalid ${field}.`);
}

export function array(value: unknown, field: string): unknown[] {
  if (Array.isArray(value)) return value;
  throw new ExportError(`Invalid ${field}.`);
}

export function string(value: unknown, field: string): string {
  if (typeof value === "string") return value;
  throw new ExportError(`Invalid ${field}.`);
}

export function integer(
  value: unknown,
  field: string,
  min = 1,
  max = Number.MAX_SAFE_INTEGER,
): number {
  if (
    typeof value === "number" &&
    Number.isSafeInteger(value) &&
    value >= min &&
    value <= max
  )
    return value;
  throw new ExportError(`Invalid ${field}.`);
}

export function boolean(value: unknown, field: string): boolean {
  if (typeof value === "boolean") return value;
  throw new ExportError(`Invalid ${field}.`);
}

function timestamp(value: unknown, field: string): number {
  // Milliseconds, limited to ISO years the export's path format can represent.
  return integer(value, field, 0, 253402300799999);
}

export function json(value: string, field: string): unknown {
  try {
    return JSON.parse(value);
  } catch {
    throw new ExportError(`Invalid ${field}.`);
  }
}

export type Account = { id: number; address: string };
export type Entry = {
  id: number;
  start: number;
  end: number | null;
  state: string;
};
type Utterance = { time: number | null; speaker: string; text: string };
type Transcription = { id: number; realtime: boolean; utterances: Utterance[] };
export type Conversation = Entry & {
  transcriptions: Transcription[];
  summary: string | null;
  shortSummary: string | null;
};

export function parseEntry(value: unknown, field = "conversation"): Entry {
  const item = record(value, field);
  return {
    id: integer(item.id, `${field}.id`),
    start: timestamp(item.start_time, `${field}.start_time`),
    end:
      item.end_time === null
        ? null
        : timestamp(item.end_time, `${field}.end_time`),
    state: string(item.state, `${field}.state`),
  };
}

function parseUtterance(value: unknown): Utterance {
  const item = record(value, "utterance");
  integer(item.id, "utterance.id");
  return {
    time:
      item.spoken_at == null
        ? null
        : timestamp(item.spoken_at, "utterance.spoken_at"),
    speaker:
      item.speaker == null ? "" : string(item.speaker, "utterance.speaker"),
    text: string(item.text, "utterance.text"),
  };
}

function parseConversation(
  value: unknown,
  id: number,
  summaries: boolean,
): Conversation {
  const item = record(record(value, "get answer").conversation, "conversation");
  const entry = parseEntry(item);
  if (entry.id !== id)
    throw new ExportError(
      "Invalid conversation.id: it does not match the request.",
    );
  // The pinned CLI declares updated_at numeric, while the brief also allows text or null.
  // It never decides freshness. Every eligible conversation is fetched on each full pass.
  if (typeof item.updated_at === "number")
    timestamp(item.updated_at, "conversation.updated_at");
  else if (item.updated_at !== null)
    string(item.updated_at, "conversation.updated_at");
  const readSummary = (value: unknown, field: string) =>
    !summaries || value === null ? null : string(value, field);
  return {
    ...entry,
    summary: readSummary(item.summary, "conversation.summary"),
    shortSummary: readSummary(item.short_summary, "conversation.short_summary"),
    transcriptions: array(
      item.transcriptions,
      "conversation.transcriptions",
    ).map((value) => {
      const t = record(value, "transcription");
      return {
        id: integer(t.id, "transcription.id"),
        realtime: boolean(t.realtime, "transcription.realtime"),
        utterances: array(t.utterances, "transcription.utterances").map(
          parseUtterance,
        ),
      };
    }),
  };
}

export class BeeCallError extends ExportError {
  readonly exitCode: number | null;

  constructor(message: string, exitCode: number | null) {
    super(message);
    this.exitCode = exitCode;
  }
}

export class Bee {
  readonly executable: string;
  readonly timeout: number;

  constructor(executable: string, timeout: number) {
    this.executable = executable;
    this.timeout = timeout;
  }

  private async call(command: string, args: string[]): Promise<string> {
    try {
      const result = await exec(this.executable, args, {
        encoding: "utf8",
        timeout: this.timeout,
        killSignal: "SIGKILL",
        maxBuffer: 16 * 1024 * 1024,
      });
      return result.stdout;
    } catch (error) {
      const failure = error as {
        code?: number | string;
        signal?: string | null;
      };
      const exitCode = typeof failure.code === "number" ? failure.code : null;
      const reason =
        exitCode !== null
          ? `exit ${exitCode}`
          : failure.signal
            ? "interrupted or timed out"
            : "could not be completed";
      throw new BeeCallError(`Bee ${command} failed (${reason}).`, exitCode);
    }
  }

  async verify(allowProxy: boolean): Promise<Account> {
    const output = await this.call("version", ["version", "--json"]);
    const version = record(json(output, "version answer"), "version answer");
    string(version.name, "version.name");
    const parts = /^(\d+)\.(\d+)\.(\d+)$/.exec(
      string(version.version, "version.version"),
    );
    if (!parts) throw new ExportError("Invalid Bee version.");
    const [, major, minor, patch] = parts.map(Number);
    if (major === 0 && (minor! < 7 || (minor === 7 && patch === 0)))
      throw new ExportError("Bee 0.7.1 or newer is required.");

    const status = await this.call("status", ["status"]);
    if (/^Not logged in\.\s*$/m.test(status))
      throw new ExportError("Bee is signed out. Run bee login first.");
    const proxy = /^Connected via proxy: (.+)$/m.exec(status)?.[1]?.trim();
    if (proxy && !allowProxy)
      throw new ExportError("Bee is using a proxy and allow_proxy is off.");
    const api = /^API: .+ \(([^\s()]+)\)\s*$/m.exec(status)?.[1];
    const id = /^Verified as .* \(id (\d+)\)\.\s*$/m.exec(status)?.[1];
    if (!api || !id)
      throw new ExportError("Bee account could not be verified.");
    const address = proxy || api;
    try {
      const url = new URL(address);
      if (
        !["http:", "https:"].includes(url.protocol) ||
        url.username ||
        url.password ||
        url.search ||
        url.hash
      )
        throw new Error();
    } catch {
      throw new ExportError("Bee account address could not be verified.");
    }
    return { id: integer(Number(id), "Bee account"), address };
  }

  async list(
    cursor: string | null,
  ): Promise<{ entries: Entry[]; next: string | null }> {
    const args = ["conversations", "list", "--limit", "20", "--json"];
    if (cursor !== null) args.push("--cursor", cursor);
    const page = record(
      json(await this.call("conversations list", args), "list answer"),
      "list answer",
    );
    const next =
      page.next_cursor === null
        ? null
        : string(page.next_cursor, "next_cursor");
    if (next === "") throw new ExportError("Invalid next_cursor.");
    const entries = array(page.conversations, "conversations").map((item) =>
      parseEntry(item),
    );
    return { entries, next };
  }

  async get(id: number, summaries: boolean): Promise<Conversation> {
    const reply = await this.call("conversations get", [
      "conversations",
      "get",
      String(id),
      "--json",
    ]);
    return parseConversation(json(reply, "get answer"), id, summaries);
  }
}
