import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import {
  readFile,
  mkdir,
  writeFile,
  readdir,
  stat,
  unlink,
} from "node:fs/promises";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { promisify } from "node:util";
import { checkArchive, runArchive } from "../src/archive.ts";
import { parseConfig } from "../src/config.ts";
import {
  attach,
  expected,
  fixtureMail,
  fixtures,
  fixturePdf,
  folderPaths,
  harness,
  link,
  mail,
  ok,
  rejected,
  state,
  type Harness,
} from "./stand-in.ts";

async function setup(t: TestContext) {
  const h = await harness();
  t.after(() => h.close());
  return h;
}
async function run(h: Harness, overrides: Record<string, unknown> = {}) {
  return runArchive(h.client, h.gateway(), (await h.config(overrides)).cfg);
}
async function complete(h: Harness, overrides: Record<string, unknown> = {}) {
  assert.equal((await run(h, overrides)).outcome, "complete");
}
async function expectFailure(h: Harness, code: string) {
  const diagnostics: string[] = [];
  const result = await runArchive(
    h.client,
    h.gateway(),
    (await h.config()).cfg,
    (item) => diagnostics.push(item),
  );
  assert.equal(result.outcome, "failed");
  assert.deepEqual(diagnostics, [code]);
}
const archiveTables = [
  "messages",
  "bodies",
  "files",
  "attachments",
  "classifications",
  "folder_state",
  "memberships",
  "status_changes",
  "foundry_mail",
  "work",
  "coverage_changes",
  "mailbox",
];
const tableRows = (h: Harness, table: string) =>
  h.rows("SELECT * FROM archive." + table + " ORDER BY 1");
async function count(h: Harness, table: string) {
  return Number(
    (await h.rows("SELECT count(*) AS n FROM archive." + table))[0]!.n,
  );
}
const seen = "seen_in_selected_folders",
  absent = "not_seen_in_selected_folders";

test("1–3. The off switch, read-only preview, account binding and folder checks", async (t) => {
  const h = await setup(t);
  const before = await state(h, [...archiveTables, "scans"]);
  const config = await h.config();
  assert.equal((await run(h, { enabled: false })).outcome, "off");
  assert.equal(h.mailbox.records.length, 0);
  h.mailbox.put(mail("first"));
  assert.deepEqual(
    (await checkArchive(h.gateway(), config.cfg, h.client)).ids,
    ["first"],
  );
  assert.deepEqual(await state(h, [...archiveTables, "scans"]), before);
  assert.throws(() => parseConfig({ ...h.raw, instead: true }));
  assert.throws(() => parseConfig({ ...h.raw, since: "2026-02-31" }));
  for (const names of [
    [],
    [
      { id: "f1", displayName: "Finance" },
      { id: "f2", displayName: "Finance" },
    ],
  ]) {
    h.mailbox.folderNames = names;
    h.mailbox.records = [];
    await expectFailure(h, "folder_selection");
    assert(
      !h.mailbox.records.some((r) => r.payload.path.includes("/messages")),
    );
  }
  h.mailbox.folderNames = [{ id: "fin", displayName: "Finance" }];
  h.mailbox.records = [];
  await complete(h);
  assert.equal(h.mailbox.records[0]!.payload.path, "/me");
  assert.equal(
    (await tableRows(h, "mailbox"))[0]!.account_id,
    fixtures.account_id,
  );
  const captured = await state(h, archiveTables);
  h.mailbox.records = [];
  h.mailbox.account = "a-different-mailbox";
  const beforePreview = await state(h, [...archiveTables, "scans"]);
  await assert.rejects(
    checkArchive(h.gateway(), config.cfg, h.client),
    /mailbox mismatch/,
  );
  assert.deepEqual(
    h.mailbox.records.map((record) => record.payload.path),
    ["/me"],
  );
  assert.deepEqual(await state(h, [...archiveTables, "scans"]), beforePreview);
  h.mailbox.records = [];

  await expectFailure(h, "mailbox_mismatch");
  assert.deepEqual(
    h.mailbox.records.map((r) => r.payload.path),
    ["/me"],
  );
  assert.deepEqual(await state(h, archiveTables), captured);
});

test("4–8. Metadata first, eligibility on detail, prospective rules and widening", async (t) => {
  const h = await setup(t);
  for (const id of [
    "captured",
    "excluded",
    "unmatched",
    "draft",
    "now-draft",
    "now-protected",
    "moved",
    "vanished",
  ]) {
    const item = mail(id);
    if (id === "captured") attach(item, "doc");
    if (id === "excluded")
      item.from.emailAddress.address = "protected@example.invalid";
    if (id === "unmatched") item.subject = "a personal note";
    if (id === "draft") item.isDraft = true;
    h.mailbox.put(item);
  }
  h.mailbox.intercept = ({ payload: { path } }) => {
    const id = path.split("/").at(-1)!;
    const item = h.mailbox.current.get(id);
    if (!item || !path.startsWith("/me/messages/")) return;
    if (id === "now-draft") return ok({ ...item, isDraft: true });
    if (id === "now-protected")
      return ok({
        ...item,
        from: { emailAddress: { address: "protected@example.invalid" } },
      });
    if (id === "moved") return ok({ ...item, parentFolderId: "outside" });
    if (id === "vanished") return rejected(404);
  };
  await complete(h);
  const details = h.mailbox.records.filter(
    (r) => r.endpoint === "read" && r.payload.path.startsWith("/me/messages/"),
  );
  assert.deepEqual(
    details.map((r) => r.payload.path.split("/").at(-1)).sort(),
    ["captured", "moved", "now-draft", "now-protected", "vanished"],
  );
  for (const r of details)
    assert(r.payload.query.$select!.split(",").includes("isDraft"));
  assert.deepEqual(
    h.mailbox.records
      .find((r) => r.payload.path === folderPaths.in)!
      .payload.query.$select!.split(",")
      .sort(),
    [
      "id",
      "from",
      "subject",
      "receivedDateTime",
      "isDraft",
      "hasAttachments",
      "parentFolderId",
    ].sort(),
  );
  assert.equal(
    (
      await h.rows(
        "SELECT reason FROM archive.classifications WHERE immutable_id='vanished'",
      )
    )[0]!.reason,
    "observation_gap",
  );
  assert.equal(await count(h, "messages"), 1);
  assert.equal(await count(h, "attachments"), 1);
  const durable = [
    "messages",
    "bodies",
    "files",
    "attachments",
    "foundry_mail",
  ];
  const archived = await state(h, durable);
  const originalPdf = join(
    h.raw.pdf_dir,
    (await tableRows(h, "files"))[0]!.file_path,
  );
  assert.deepEqual(await readFile(originalPdf), fixturePdf);
  h.mailbox.intercept = undefined;
  const narrower = { protected: { sender_contains: ["protected", "billing"] } };
  h.mailbox.put(attach(mail("new-excluded"), "ignored"));
  await complete(h, narrower);
  await h.reconnect();
  await complete(h, narrower);
  assert.deepEqual(await state(h, durable), archived);
  assert.deepEqual(await readFile(originalPdf), fixturePdf);
  assert.equal(await count(h, "coverage_changes"), 1);
  assert.equal(
    (
      await h.rows(
        "SELECT eligible FROM archive.classifications WHERE immutable_id='new-excluded'",
      )
    )[0]!.eligible,
    false,
  );
  const older = mail("older");
  older.receivedDateTime = "2025-12-30T00:00:00Z";
  h.mailbox.put(older);
  await complete(h, narrower);
  h.mailbox.records = [];
  await complete(h, { since: "2025-01-01" });
  assert(
    h.mailbox.records.some(
      (r) => r.payload.path === folderPaths.in && !r.payload.query.$deltatoken,
    ),
  );
  assert.equal(
    (
      await h.rows(
        "SELECT count(*)::int AS n FROM archive.messages WHERE immutable_id='older'",
      )
    )[0]!.n,
    1,
  );
});

test("9–12. Page checkpoints, opaque tokens, bounded work and recovery after a committed page", async (t) => {
  const h = await setup(t);
  const cfg = { folders: ["inbox"], work_per_run: 1 };
  for (const id of ["one", "two", "three"]) h.mailbox.put(mail(id));
  assert.equal((await run(h, cfg)).outcome, "partial");
  assert.equal((await run(h, cfg)).outcome, "partial");
  await complete(h, cfg);
  assert.deepEqual(
    h.mailbox.records
      .filter((r) => r.payload.path.startsWith("/me/messages/"))
      .map((r) => r.payload.path)
      .sort(),
    ["/me/messages/one", "/me/messages/three", "/me/messages/two"],
  );
  const first = await tableRows(h, "foundry_mail");
  h.mailbox.records = [];
  await complete(h, cfg);
  assert(h.mailbox.records.some((r) => r.payload.query.$deltatoken === "3"));
  assert.deepEqual(await tableRows(h, "foundry_mail"), first);
  h.mailbox.pageSize = 1;
  for (const id of ["four", "five", "six"]) h.mailbox.put(mail(id));
  let interrupted = false;
  h.mailbox.intercept = ({ payload }) => {
    if (
      !interrupted &&
      payload.path === folderPaths.in &&
      payload.query.$skiptoken
    ) {
      interrupted = true;
      return rejected(500);
    }
  };
  assert.equal((await run(h, { folders: ["inbox"] })).outcome, "failed");
  assert(interrupted);
  const prior = (
    await h.rows(
      "SELECT * FROM archive.foundry_mail WHERE message_key=(SELECT message_key FROM archive.messages WHERE immutable_id='four')",
    )
  )[0];
  assert(prior);
  await h.reconnect();
  const workBefore = (
    await h.rows("SELECT * FROM archive.work WHERE immutable_id='four'")
  )[0];
  h.mailbox.intercept = undefined;
  await complete(h, { folders: ["inbox"] });
  assert.equal(await count(h, "messages"), 6);
  assert.equal(await count(h, "bodies"), 6);
  assert.deepEqual(
    (await h.rows("SELECT * FROM archive.work WHERE immutable_id='four'"))[0],
    workBefore,
  );
  assert.equal(
    h.mailbox.records.filter((r) => r.payload.path === "/me/messages/four")
      .length,
    1,
  );
  assert(
    h.mailbox.records.some((r) => r.payload.query.$skiptoken?.endsWith("/=%")),
  );
  const finished = await state(h, [
    "messages",
    "bodies",
    "work",
    "foundry_mail",
    "status_changes",
  ]);
  await complete(h, { folders: ["inbox"] });
  assert.deepEqual(
    await state(h, [
      "messages",
      "bodies",
      "work",
      "foundry_mail",
      "status_changes",
    ]),
    finished,
  );
});

test("12, 24, 28, 29. Foreign, repeated and redirected continuations; constrained requests", async (t) => {
  const h = await setup(t);
  const cfg = { folders: ["inbox"] };
  for (const next of [
    "https://outside.invalid/v1.0" + folderPaths.in,
    link(folderPaths.fin, "other"),
    link(folderPaths.in, "same"),
  ]) {
    h.mailbox.intercept = ({ payload }) =>
      payload.path === folderPaths.in
        ? ok({ value: [], "@odata.nextLink": next })
        : undefined;
    assert.equal((await run(h, cfg)).outcome, "failed");
    assert.equal(await count(h, "messages"), 0);
    // Discard the synthetic bad checkpoint before simulating an independent upstream reply.
    await h.client.query("UPDATE archive.folder_state SET link=NULL");
  }
  for (const failure of [rejected(403), rejected(500), "redirect" as const]) {
    h.mailbox.records = [];
    h.mailbox.intercept = ({ payload }) =>
      payload.path === folderPaths.in ? failure : undefined;
    assert.equal(
      (await run(h, cfg)).outcome,
      typeof failure === "object" && failure.status === 403
        ? "partial"
        : "failed",
    );
    assert.equal(await count(h, "messages"), 0);
  }
  const item = attach(mail("with-files"), "first");
  h.mailbox.put(item);
  const attachmentPath = "/me/messages/with-files/attachments";
  h.mailbox.intercept = ({ payload }) =>
    payload.path === "/me/messages/with-files"
      ? ok({
          ...item,
          "attachments@odata.nextLink": link(
            "/me/messages/else/attachments",
            "opaque",
          ),
        })
      : undefined;
  assert.equal((await run(h, cfg)).outcome, "failed");
  assert.equal(await count(h, "messages"), 0);
  const later = { ...item.attachments[0]!, id: "second", name: "large.pdf" };
  h.mailbox.intercept = ({ endpoint, payload }) => {
    if (payload.path === "/me/messages/with-files")
      return ok({
        ...item,
        "attachments@odata.nextLink": link(attachmentPath, "extra+/=%"),
      });
    if (payload.path === attachmentPath) {
      assert.equal(payload.query.$skiptoken, "extra+/=%");
      return ok({ value: [later] });
    }
    if (endpoint === "file" && payload.path.includes("/second/"))
      return rejected(413);
  };
  await complete(h, cfg);
  assert.deepEqual(
    (
      await h.rows(
        "SELECT file_state FROM archive.attachments ORDER BY attachment_id",
      )
    ).map((row) => row.file_state),
    ["saved", "too_large"],
  );
  for (const r of h.mailbox.records) {
    if (r.endpoint === "file") {
      assert.deepEqual(Object.keys(r.payload), ["path"]);
      assert(r.payload.path.endsWith("/$value"));
    } else {
      assert.equal(r.payload.method, "GET");
      assert.equal(r.payload.cred, "outlook");
      assert.match(r.payload.headers.Prefer!, /IdType="ImmutableId"/);
      assert.match(
        r.payload.path,
        /^\/me(?:$|\/(?:messages|mailFolders)(?:\/|$))/,
      );
    }
  }
});

test("13, 16–19, 25. Moves in both observation orders, refusal, reseed, absence and reappearance", async (t) => {
  const h = await setup(t);
  const item = fixtureMail(2);
  h.mailbox.put(item);
  await complete(h);
  const [original] = await tableRows(h, "foundry_mail");
  async function assertStatus(value: string) {
    const rows = await tableRows(h, "foundry_mail");
    assert.equal(rows.length, 1);
    assert.equal(rows[0]!.message_key, original!.message_key);
    assert.equal(rows[0]!.status, value);
  }
  for (const destination of ["fin", "in"]) {
    h.mailbox.remove(item.id, item.parentFolderId);
    item.parentFolderId = destination;
    h.mailbox.put(item);
    await complete(h);
    await assertStatus(seen);
    assert.equal(await count(h, "status_changes"), 0);
  }
  h.mailbox.remove(item.id, "in");
  h.mailbox.intercept = ({ payload }) =>
    payload.path === folderPaths.fin ? rejected(403) : undefined;
  assert.equal((await run(h)).outcome, "partial");
  await assertStatus(seen);
  h.mailbox.intercept = ({ payload }) =>
    payload.path === folderPaths.fin && payload.query.$deltatoken
      ? rejected(410)
      : undefined;
  assert.equal((await run(h)).outcome, "partial");
  await assertStatus(seen);
  h.mailbox.intercept = undefined;
  await complete(h);
  await assertStatus(absent);
  const [gone] = await tableRows(h, "foundry_mail");
  assert(gone!.updated_at > original!.updated_at);
  assert.equal(await count(h, "bodies"), 1);
  assert.equal(await count(h, "files"), 1);
  h.mailbox.put(item);
  await complete(h);
  await assertStatus(seen);
  assert.deepEqual(
    (await tableRows(h, "status_changes")).map((row) => row.status),
    [absent, seen],
  );
  const columns = Object.keys(gone!).sort();
  assert.deepEqual(
    columns,
    [
      "message_key",
      "subject",
      "sender",
      "received_at",
      "folders",
      "status",
      "last_seen",
      "absence_first_observed",
      "body_revision",
      "rendering",
      "pdfs",
      "updated_at",
    ].sort(),
  );
});

test("14–15, 20–21, 26. Exact shared fixtures, body revisions, rendering and deduplicated PDFs", async (t) => {
  const h = await setup(t);
  for (const i of [0, 2, 3]) h.mailbox.put(fixtureMail(i));
  const secondPdf = attach(
    mail("another-message", "fin"),
    "another-id",
    "different-name.pdf",
  );
  secondPdf.receivedDateTime = "2026-03-15T09:00:00Z";
  h.mailbox.put(secondPdf);
  await complete(h);
  const [{ rendering }] = await h.rows(
    "SELECT rendering FROM archive.foundry_mail WHERE message_key=$1",
    [fixtures.messages[0]!.message_key],
  );
  assert.equal(rendering, expected.rendered["m1 first revision"]);
  const pdfName =
    "by-hash/" +
    expected.pdf.file_sha256.slice(0, 2) +
    "/" +
    expected.pdf.file_sha256 +
    ".pdf";
  const [file] = await tableRows(h, "files");
  assert.equal(file!.file_path, pdfName);
  assert.equal(file!.file_sha256, expected.pdf.file_sha256);
  const path = join(h.raw.pdf_dir, pdfName);
  assert.deepEqual(await readFile(path), fixturePdf);
  assert.equal((await stat(path)).mode & 0o777, 0o600);
  assert.equal((await stat(dirname(path))).mode & 0o777, 0o700);
  assert.equal(await count(h, "files"), 1);
  assert.equal(
    (
      await h.rows(
        "SELECT count(DISTINCT message_key)::int AS n FROM archive.attachments WHERE file_sha256=$1",
        [expected.pdf.file_sha256],
      )
    )[0]!.n,
    2,
  );
  h.mailbox.put(fixtureMail(1));
  h.mailbox.put(fixtureMail(4));
  await complete(h);
  for (const fixture of fixtures.messages) {
    const rows = await h.rows(
      "SELECT body FROM archive.bodies WHERE message_key=$1 AND body_revision=$2 AND content_type=$3",
      [fixture.message_key, fixture.body_revision, fixture.content_type],
    );
    assert.deepEqual(rows, [{ body: fixture.body }]);
  }
  assert.equal(
    (
      await h.rows(
        "SELECT body_revision FROM archive.messages WHERE message_key=$1",
        [fixtures.messages[1]!.message_key],
      )
    )[0]!.body_revision,
    fixtures.messages[1]!.body_revision,
  );
});

test("22. Preserve existing bytes and mark collision as failed", async (t) => {
  const h = await setup(t);
  const path = join(
    h.raw.pdf_dir,
    "by-hash",
    expected.pdf.file_sha256.slice(0, 2),
    expected.pdf.file_sha256 + ".pdf",
  );
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, "unrelated bytes");
  h.mailbox.put(fixtureMail(2));
  await expectFailure(h, "pdf_digest_conflict");
  assert.equal(await readFile(path, "utf8"), "unrelated bytes");
  assert.deepEqual(
    (await tableRows(h, "attachments")).map((a) => a.file_state),
    ["failed"],
  );
  assert.equal(await count(h, "files"), 0);
});

test("23. Retry a pending PDF after the destination becomes writable again", async (t) => {
  const h = await setup(t);
  await writeFile(h.raw.pdf_dir, "synthetic unavailable mount");
  h.mailbox.put(fixtureMail(2));
  await expectFailure(h, "pdf_storage");
  assert.equal((await tableRows(h, "attachments"))[0]!.file_state, "pending");
  assert.equal(await count(h, "files"), 0);
  await unlink(h.raw.pdf_dir);
  await h.reconnect();
  await complete(h);
  assert.equal((await tableRows(h, "attachments"))[0]!.file_state, "saved");
  assert.equal(await count(h, "files"), 1);
});

test("11, 23. Restart before PDF download and after file publication but before DB commit", async (t) => {
  const h = await setup(t);
  h.mailbox.put(fixtureMail(2));
  h.mailbox.intercept = ({ endpoint }) =>
    endpoint === "file"
      ? { status: 503, body: {}, headers: { "retry-after": "61" } }
      : undefined;
  assert.equal((await run(h)).outcome, "partial");
  assert.equal((await tableRows(h, "attachments"))[0]!.file_state, "pending");
  assert.equal(await count(h, "files"), 0);
  const before = await state(h, ["bodies"]);
  const key = expected.pdf.file_sha256,
    path = join(h.raw.pdf_dir, "by-hash", key.slice(0, 2), key + ".pdf");
  await assert.rejects(readFile(path), { code: "ENOENT" });
  // The file is written outside the SQL transaction. Force rollback of the following INSERT.
  await h.client.query(
    "CREATE FUNCTION archive.simulate_interrupt() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'test interruption'; END $$; CREATE TRIGGER interrupt_files BEFORE INSERT ON archive.files FOR EACH ROW EXECUTE FUNCTION archive.simulate_interrupt()",
  );
  h.mailbox.intercept = undefined;
  await expectFailure(h, "database");
  assert.deepEqual(await readFile(path), fixturePdf);
  const inode = (await stat(path)).ino;
  assert.equal(await count(h, "files"), 0);
  assert.equal((await tableRows(h, "attachments"))[0]!.file_state, "pending");
  await h.reconnect();
  await h.client.query("DROP TRIGGER interrupt_files ON archive.files");
  await complete(h);
  assert.equal((await tableRows(h, "attachments"))[0]!.file_state, "saved");
  assert.equal(await count(h, "files"), 1);
  assert.deepEqual(await state(h, ["bodies"]), before);
  assert.equal((await stat(path)).ino, inode);
  assert.deepEqual(await readdir(dirname(path)), [key + ".pdf"]);
  assert.equal(
    (
      await h.rows(
        "SELECT count(*)::int AS n FROM archive.work WHERE kind='pdf' AND state='done'",
      )
    )[0]!.n,
    1,
  );
});

test("27–29. CLI privacy over actual local TLS; gateway addresses never reach storage", async (t) => {
  const h = await setup(t);
  const item = attach(
    mail("private-content-test", "in", "UNIQUE_PRIVATE_TEXT"),
    "unique",
    "UNIQUE_PRIVATE_FILE.pdf",
  );
  item.from.emailAddress.address = "UNIQUE_PRIVATE_SENDER@example.invalid";
  item.subject = "Invoice UNIQUE_PRIVATE_SUBJECT";
  h.mailbox.put(item);
  await complete(h);
  const { path } = await h.config();
  const invoke = (command: "check" | "run", nodeArgs: string[] = []) =>
    promisify(execFile)(
      process.execPath,
      [...nodeArgs, "src/cli.ts", command, "--config", path],
      {
        cwd: new URL("../", import.meta.url),
        timeout: 15000,
        env: { ...process.env, NODE_EXTRA_CA_CERTS: h.cert },
      },
    );
  // PGlite serves one client at a time. Let the CLI open its read-only binding check.
  await h.client.end();
  const success = await invoke("check");
  assert.equal(JSON.parse(success.stdout).outcome, "complete");
  assert.equal(success.stderr, "");
  h.mailbox.intercept = ({ payload }) =>
    payload.path === "/me"
      ? { status: 400, body: { error: { code: "UNIQUE_PRIVATE_VENDOR_CODE" } } }
      : undefined;
  const outputs = [success.stdout];
  for (const command of ["check", "run"] as const) {
    await assert.rejects(
      invoke(command),
      (e: Error & { code: number; stdout: string; stderr: string }) => {
        assert.equal(e.code, 1);
        assert.equal(e.stderr, "mail-archive failed: gateway\n");
        if (command === "check") {
          assert.equal(e.stdout, "");
        } else {
          const report = JSON.parse(e.stdout);
          assert.deepEqual(Object.keys(report).sort(), ["counts", "outcome"]);
          assert.equal(report.outcome, "failed");
          assert.equal(report.counts.requests, 1);
        }
        outputs.push(e.stdout, e.stderr);
        return true;
      },
    );
  }
  h.mailbox.intercept = () => rejected(403);
  const partial = await invoke("run");
  assert.equal(JSON.parse(partial.stdout).outcome, "partial");
  assert.equal(partial.stderr, "");
  // Simulate an idle socket error on a connected pg client just before cleanup.
  // Check a successful preview and a failed run with a pending gateway diagnostic.
  const disconnect = join(h.dir, "disconnect.mjs");
  await writeFile(
    disconnect,
    `
    import { Client } from ${JSON.stringify(import.meta.resolve("pg"))};
    const end = Client.prototype.end;
    Client.prototype.end = function (...args) {
      this.connection.emit("error", new Error("UNIQUE_PRIVATE_DATABASE"));
      return end.apply(this, args);
    };
  `,
  );
  for (const command of ["check", "run"] as const) {
    h.mailbox.intercept = command === "run" ? () => rejected(400) : undefined;
    await assert.rejects(
      invoke(command, ["--import", disconnect]),
      (e: Error & { code: number; stdout: string; stderr: string }) => {
        assert.equal(e.code, 1);
        assert.equal(e.stdout, "");
        assert.equal(e.stderr, "mail-archive failed: database\n");
        return true;
      },
    );
  }
  for (const text of outputs) {
    for (const marker of [
      "UNIQUE_PRIVATE",
      "test-read-secret",
      "test-file-secret",
    ])
      assert(!text.includes(marker));
  }
  await h.reconnect();
  const saved = JSON.stringify(await state(h, [...archiveTables, "scans"]));
  assert(!saved.includes("test-read-secret"));
  assert(!saved.includes("test-file-secret"));
});

test("11. Interrupted work converges to the same projected cursor and durable observations as an uninterrupted fork", async (t) => {
  const h = await setup(t);
  const cfg = { folders: ["inbox"], work_per_run: 1 };
  const entries = [
    mail("checkpoint-a"),
    mail("checkpoint-b"),
    mail("checkpoint-c"),
  ];
  for (const item of entries) h.mailbox.put(item);
  assert.equal((await run(h, cfg)).outcome, "partial");
  const checkpoint = await h.snapshot();
  const stableRows = async (db: Harness) => ({
    sources: await state(db, ["messages", "bodies"]),
    work: await db.rows(
      "SELECT kind,immutable_id,state,attempts FROM archive.work ORDER BY immutable_id",
    ),
    history: await db.rows(
      "SELECT message_key,previous,status,observed_at::text FROM archive.status_changes ORDER BY message_key,id",
    ),
    projection: await db.rows(
      "SELECT f.*,updated_at::text AS exact_timestamp FROM archive.foundry_mail f ORDER BY message_key",
    ),
  });
  const resume = { folders: ["inbox"], work_per_run: 10 };
  await complete(h, resume);
  const expectedRows = await stableRows(h);
  const resumed = await harness(checkpoint);
  try {
    for (const item of entries) resumed.mailbox.put(item);
    // Fail *after* the pending detail wrote its archive rows, at the point that would mark it done.
    await resumed.client
      .query(`CREATE FUNCTION archive.interrupt_detail() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN IF NEW.immutable_id='checkpoint-b' AND NEW.state='done' THEN RAISE EXCEPTION 'interrupted'; END IF; RETURN NEW; END $$;
      CREATE TRIGGER interrupt_detail BEFORE UPDATE ON archive.work FOR EACH ROW EXECUTE FUNCTION archive.interrupt_detail()`);
    assert.equal((await run(resumed, resume)).outcome, "failed");
    assert.equal(await count(resumed, "messages"), 1);
    await resumed.reconnect();
    await resumed.client.query("DROP TRIGGER interrupt_detail ON archive.work");
    await complete(resumed, resume);
    assert.deepEqual(await stableRows(resumed), expectedRows);
  } finally {
    await resumed.close();
  }
});
