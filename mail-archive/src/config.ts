import { readFile } from "node:fs/promises";

type Rule = {
  senders: string[];
  sender_contains: string[];
  subject_contains: string[];
  folders: string[];
};
export interface Config {
  enabled: boolean;
  folders: string[];
  since: string;
  protected: Rule;
  include: Rule;
  pdfs: "eligible" | "none";
  archive_dsn_file: string;
  read_gateway_file: string;
  file_gateway_file: string;
  pdf_dir: string;
  pages_per_folder: number;
  work_per_run: number;
  searchable_pdf_bytes: number;
}

export function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("expected object");
  return value as Record<string, unknown>;
}
export function string(value: unknown): string {
  if (typeof value !== "string") throw new Error("expected string");
  return value;
}
export function identifier(value: unknown): string {
  const id = string(value);
  if (
    !id ||
    id === "." ||
    id === ".." ||
    [...id].some((c) => c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127)
  )
    throw new Error("invalid identifier");
  return id;
}
function keys(input: Record<string, unknown>, allowed: string[]) {
  if (Object.keys(input).some((k) => !allowed.includes(k)))
    throw new Error("unknown settings field");
}
function strings(value: unknown): string[] {
  if (
    !Array.isArray(value) ||
    !value.every((x) => typeof x === "string" && x.trim().length)
  )
    throw new Error("invalid list");
  return [...new Set(value as string[])];
}
function positive(input: unknown, fallback: number) {
  if (input === undefined) return fallback;
  if (typeof input !== "number" || !Number.isSafeInteger(input) || input <= 0)
    throw new Error("invalid budget");
  return input;
}
function rule(value: unknown): Rule {
  const raw = object(value ?? {});
  keys(raw, ["senders", "sender_contains", "subject_contains", "folders"]);
  const list = (name: string) =>
    strings(raw[name] ?? [])
      .map((s) => s.toLowerCase())
      .sort();
  return {
    senders: list("senders"),
    sender_contains: list("sender_contains"),
    subject_contains: list("subject_contains"),
    folders: list("folders"),
  };
}
export function parseConfig(value: unknown): Config {
  const raw = object(value);
  keys(raw, [
    "enabled",
    "folders",
    "since",
    "protected",
    "include",
    "pdfs",
    "archive_dsn_file",
    "read_gateway_file",
    "file_gateway_file",
    "pdf_dir",
    "pages_per_folder",
    "work_per_run",
    "searchable_pdf_bytes",
  ]);
  if (raw.enabled !== undefined && typeof raw.enabled !== "boolean")
    throw new Error("invalid enabled");
  const enabled = raw.enabled === true;
  const since = string(raw.since ?? "1970-01-01");
  if (
    !/^\d{4}-\d\d-\d\d$/.test(since) ||
    new Date(since).toISOString().slice(0, 10) !== since
  )
    throw new Error("invalid date");
  const folders = strings(raw.folders ?? []);
  if (enabled && !folders.length) throw new Error("folders required");
  const pdfs = raw.pdfs ?? "none";
  if (pdfs !== "eligible" && pdfs !== "none")
    throw new Error("invalid PDF policy");
  const file = (name: string): string => {
    const result = string(raw[name] ?? "");
    if (!result && enabled) throw new Error("missing path");
    return result;
  };
  return {
    enabled,
    folders,
    since,
    protected: rule(raw.protected),
    include: rule(raw.include),
    pdfs,
    archive_dsn_file: file("archive_dsn_file"),
    read_gateway_file: file("read_gateway_file"),
    file_gateway_file: file("file_gateway_file"),
    pdf_dir: file("pdf_dir"),
    pages_per_folder: positive(raw.pages_per_folder, 100),
    work_per_run: positive(raw.work_per_run, 500),
    searchable_pdf_bytes: positive(raw.searchable_pdf_bytes, 3 * 1024 * 1024),
  };
}
export const loadConfig = async (path: string) =>
  parseConfig(JSON.parse(await readFile(path, "utf8")));
export type Fields = {
  id: string;
  from: string;
  subject: string;
  folder: string;
  received: string;
  draft: boolean;
};
export function fields(raw: Record<string, unknown>): Fields {
  const received = string(raw.receivedDateTime);
  if (
    !Number.isFinite(Date.parse(received)) ||
    typeof raw.isDraft !== "boolean"
  )
    throw new Error("incomplete message");
  const sender =
    raw.from == null
      ? ""
      : string(object(object(raw.from).emailAddress).address);
  return {
    id: identifier(raw.id),
    from: sender,
    subject: string(raw.subject),
    folder: identifier(raw.parentFolderId),
    received,
    draft: raw.isDraft,
  };
}
export function classify(
  cfg: Config,
  message: Fields,
  folders: Map<string, string>,
) {
  const folder = folders.get(message.folder);
  if (!folder || Date.parse(message.received) < Date.parse(cfg.since))
    return "outside";
  if (message.draft) return "draft";
  const address = message.from.toLowerCase(),
    subject = message.subject.toLowerCase();
  const domain = address.split("@").at(-1);
  const match = (r: Rule) =>
    r.senders.some((s) =>
      s.startsWith("@")
        ? domain === s.slice(1) || domain?.endsWith("." + s.slice(1))
        : address === s,
    ) ||
    r.sender_contains.some((s) => address.includes(s)) ||
    r.subject_contains.some((s) => subject.includes(s)) ||
    r.folders.includes(folder.toLowerCase());
  if (match(cfg.protected)) return "protected";
  return match(cfg.include) ? "included" : "unmatched";
}
