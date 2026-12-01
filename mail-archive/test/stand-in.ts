import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:https";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { getCACertificates, setDefaultCACertificates } from "node:tls";
import { PGlite } from "@electric-sql/pglite";
import { PGLiteSocketServer } from "@electric-sql/pglite-socket";
import pg from "pg";
import { parseConfig } from "../src/config.ts";
import { Gateway } from "../src/gateway.ts";
import { migrate } from "../src/database.ts";

export interface Attachment {
  id: string;
  name: string;
  contentType: string;
  size: number;
  isInline: boolean;
}
export type Mail = ReturnType<typeof mail>;
export function mail(id: string, folder = "in", content = "Invoice notes") {
  return {
    id,
    parentFolderId: folder,
    subject: "Invoice",
    isDraft: false,
    receivedDateTime: "2026-01-15T09:00:00Z",
    lastModifiedDateTime: "2026-01-15T10:00:00Z",
    from: { emailAddress: { address: "billing@vendor.example.com" } },
    hasAttachments: false,
    body: { contentType: "text", content },
    toRecipients: [],
    ccRecipients: [],
    attachments: [] as Attachment[],
  };
}
export const folderPaths = {
  in: "/me/mailFolders/in/messages/delta",
  fin: "/me/mailFolders/fin/messages/delta",
};
type Entry = Mail | { id: string; "@removed": { reason: string } };
export interface ReadRequest {
  method: string;
  path: string;
  cred: string;
  headers: Record<string, string>;
  query: Record<string, string>;
}
interface RequestRecord {
  endpoint: "read" | "file";
  payload: ReadRequest;
}
interface Reply {
  status: number;
  body: unknown;
  headers?: Record<string, string>;
}
export const ok = (body: unknown): Reply => ({ status: 200, body });
export const rejected = (status: number): Reply => ({
  status,
  body: { error: { code: "synthetic_error" } },
});
export const link = (path: string, token: string, key = "$skiptoken") =>
  "https://graph.microsoft.com/v1.0" +
  path +
  "?" +
  new URLSearchParams({ [key]: token });
type Intercept = (record: RequestRecord) => Reply | "redirect" | undefined;
type Fixture = {
  immutable_id: string;
  message_key: string;
  subject: string;
  from: string;
  received: string;
  content_type: string;
  body: string;
  body_revision: string;
};
const fixtureDir = new URL("../../plans/tasks/p1-fixtures/", import.meta.url);
export const fixtures = JSON.parse(
  await readFile(new URL("messages.json", fixtureDir), "utf8"),
) as {
  account_id: string;
  messages: Fixture[];
};
export const expected = JSON.parse(
  await readFile(new URL("expected.json", fixtureDir), "utf8"),
) as {
  rendered: Record<string, string>;
  pdf: { file_sha256: string; size: number };
};
export const fixturePdf = await readFile(
  new URL("invoice-1001.pdf", fixtureDir),
);
export function fixtureMail(index: number) {
  const source = fixtures.messages[index]!;
  const result = mail(source.immutable_id);
  result.subject = source.subject;
  result.from.emailAddress.address = source.from;
  result.receivedDateTime = source.received;
  result.body = { contentType: source.content_type, content: source.body };
  if (index === 2) attach(result, "AAMkMadeUpAtt01");
  return result;
}
export function attach(record: Mail, id: string, name = "invoice-1001.pdf") {
  record.attachments.push({
    id,
    name,
    contentType: "application/pdf",
    size: fixturePdf.length,
    isInline: false,
  });
  record.hasAttachments = true;
  return record;
}

// The service knows the mailbox state. Tests cannot change a delta that was already published.
export class Mailbox {
  account = fixtures.account_id;
  pageSize = 50;
  records: RequestRecord[] = [];
  current = new Map<string, Mail>();
  changes = new Map<string, Entry[]>();
  pages = new Map<string, Reply>();
  folderNames = [{ id: "fin", displayName: "Finance" }];
  private seq = 0;
  intercept?: Intercept;
  private changed(folder: string, entry: Entry) {
    const history = this.changes.get(folder) ?? [];
    history.push(structuredClone(entry));
    this.changes.set(folder, history);
  }
  put(record: Mail) {
    this.current.set(record.id, structuredClone(record));
    this.changed(record.parentFolderId, record);
  }
  remove(id: string, folder: string) {
    if (this.current.get(id)?.parentFolderId === folder)
      this.current.delete(id);
    this.changed(folder, { id, "@removed": { reason: "deleted" } });
  }
  private folderPage(
    folder: string,
    path: string,
    query: Record<string, string>,
  ) {
    if (query.$skiptoken)
      return this.pages.get(query.$skiptoken) ?? rejected(400);
    const history = this.changes.get(folder) ?? [];
    const entries =
      query.$deltatoken === undefined
        ? [...this.current.values()].filter((m) => m.parentFolderId === folder)
        : history.slice(Number(query.$deltatoken));
    const delta = link(path, String(history.length), "$deltatoken");
    const pageAt = (from: number): Reply => {
      const value = entries.slice(from, from + this.pageSize).map((entry) => {
        if ("@removed" in entry) return entry;
        const {
          id,
          from,
          subject,
          receivedDateTime,
          isDraft,
          hasAttachments,
          parentFolderId,
        } = entry;
        return {
          id,
          from,
          subject,
          receivedDateTime,
          isDraft,
          hasAttachments,
          parentFolderId,
        };
      });
      if (from + this.pageSize >= entries.length)
        return ok({ value, "@odata.deltaLink": delta });
      const opaque = "page+" + ++this.seq + "/=%";
      this.pages.set(opaque, pageAt(from + this.pageSize));
      return ok({ value, "@odata.nextLink": link(path, opaque) });
    };
    return pageAt(0);
  }
  answer(record: RequestRecord): Reply | "redirect" {
    this.records.push(record);
    const custom = this.intercept?.(record);
    if (custom) return custom;
    const { path, query } = record.payload;
    if (record.endpoint === "file") {
      if (!/^\/me\/messages\/[^/]+\/attachments\/[^/]+\/\$value$/.test(path))
        return rejected(400);
      return ok({
        contentType: "application/pdf",
        fileName: "invoice-1001.pdf",
        size: fixturePdf.length,
        b64: fixturePdf.toString("base64"),
      });
    }
    if (path === "/me") return ok({ id: this.account });
    if (path === "/me/mailFolders/inbox") return ok({ id: "in" });
    if (path === "/me/mailFolders") return ok({ value: this.folderNames });
    const folder = /^\/me\/mailFolders\/([^/]+)\/messages\/delta$/.exec(
      path,
    )?.[1];
    if (folder) return this.folderPage(folder, path, query);
    const id = /^\/me\/messages\/([^/]+)$/.exec(path)?.[1];
    if (id) {
      const msg = this.current.get(decodeURIComponent(id));
      return msg ? ok(msg) : rejected(404);
    }
    return rejected(400);
  }
}
export async function harness(seed?: Blob) {
  const dir = await mkdtemp(join(tmpdir(), "helix-archive-test-"));
  const key = join(dir, "tls.key"),
    cert = join(dir, "tls.crt");
  execFileSync(
    "openssl",
    [
      "req",
      "-x509",
      "-nodes",
      "-newkey",
      "rsa:2048",
      "-days",
      "1",
      "-subj",
      // A checkpoint fork keeps two test authorities trusted at once. Distinct
      // subjects let TLS select the signer for each loopback server.
      "/CN=" + basename(dir),
      "-addext",
      "subjectAltName=IP:127.0.0.1",
      "-keyout",
      key,
      "-out",
      cert,
    ],
    { stdio: "ignore" },
  );
  const ca = await readFile(cert, "utf8");
  const previous = getCACertificates("default");
  setDefaultCACertificates([...previous, ca]);
  const mailbox = new Mailbox();
  const server = createServer(
    { key: await readFile(key), cert: ca },
    async (req, res) => {
      try {
        if (
          req.method !== "POST" ||
          !["/test-read-secret", "/test-file-secret"].includes(req.url ?? "")
        ) {
          res.writeHead(404).end();
          return;
        }
        const parts: Buffer[] = [];
        for await (const part of req) parts.push(Buffer.from(part));
        const payload = JSON.parse(
          Buffer.concat(parts).toString(),
        ) as ReadRequest;
        const reply = mailbox.answer({
          endpoint: req.url === "/test-read-secret" ? "read" : "file",
          payload,
        });
        if (reply === "redirect") {
          res.writeHead(302, { location: "/forbidden-target" }).end();
          return;
        }
        res
          .writeHead(200, { "content-type": "application/json" })
          .end(JSON.stringify(reply));
      } catch {
        res.writeHead(500).end();
      }
    },
  );
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const origin = "https://127.0.0.1:" + (server.address() as AddressInfo).port;
  const readUrl = origin + "/test-read-secret",
    fileUrl = origin + "/test-file-secret";
  const engine = new PGlite({ loadDataDir: seed });
  if (!seed)
    await engine.exec(
      "CREATE ROLE foundry_reader; CREATE ROLE analytics_reader;",
    );
  const socket = new PGLiteSocketServer({
    db: engine,
    host: "127.0.0.1",
    port: 0,
  });
  await socket.start();
  const dsn = "postgresql://postgres@" + socket.getServerConn() + "/postgres";
  let client = new pg.Client({ connectionString: dsn });
  await client.connect();
  await migrate(client);
  const raw = {
    enabled: true,
    folders: ["inbox", "Finance"],
    since: "2026-01-01",
    include: { subject_contains: ["invoice"] },
    protected: { sender_contains: ["protected"] },
    pdfs: "eligible",
    archive_dsn_file: join(dir, "dsn"),
    read_gateway_file: join(dir, "read"),
    file_gateway_file: join(dir, "file"),
    pdf_dir: join(dir, "pdfs"),
  };
  await Promise.all([
    writeFile(raw.archive_dsn_file, dsn),
    writeFile(raw.read_gateway_file, readUrl),
    writeFile(raw.file_gateway_file, fileUrl),
  ]);
  const config = async (overrides: Record<string, unknown> = {}) => {
    const settings = { ...raw, ...overrides };
    const path = join(dir, "config.json");
    await writeFile(path, JSON.stringify(settings));
    return { cfg: parseConfig(settings), path };
  };
  const rows = async (sql: string, args: unknown[] = []) =>
    (await client.query(sql, args)).rows;
  return {
    dir,
    cert,
    raw,
    snapshot: () => engine.dumpDataDir("gzip"),
    get client() {
      return client;
    },
    async reconnect() {
      await client.end();
      client = new pg.Client({ connectionString: dsn });
      await client.connect();
    },
    mailbox,
    config,
    rows,
    dsn,
    gateway: () => new Gateway(readUrl, fileUrl),
    async close() {
      await client.end();
      await socket.stop();
      await engine.close();
      server.closeAllConnections();
      await new Promise<void>((r) => server.close(() => r()));
      setDefaultCACertificates(previous);
      await rm(dir, { recursive: true });
    },
  };
}
export type Harness = Awaited<ReturnType<typeof harness>>;
export async function state(h: Harness, tables: string[]) {
  const result: Record<string, unknown[]> = {};
  for (const table of tables) {
    assert.match(table, /^[a-z_]+$/);
    result[table] = await h.rows(
      "SELECT * FROM archive." + table + " ORDER BY 1,2",
    );
  }
  return result;
}
