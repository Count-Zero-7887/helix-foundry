import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  mkdtemp,
  readFile,
  readdir,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { renderBody } from "../src/render.ts";
import { storePdf } from "../src/pdf.ts";

test("CLI diagnostics for invocation, settings and database failures contain only fixed labels", async () => {
  const dir = await mkdtemp(join(tmpdir(), "private-archive-"));
  const settings = join(dir, "PRIVATE_CONFIG_NAME");
  const dsn = join(dir, "PRIVATE_DSN_NAME");
  const failed = (args: string[], code: string) => {
    const result = spawnSync(process.execPath, ["src/cli.ts", ...args], {
      cwd: new URL("../", import.meta.url),
      encoding: "utf8",
      timeout: 10000,
    });
    assert.equal(result.status, 1);
    assert.equal(result.stdout, "");
    assert.equal(result.stderr, "mail-archive failed: " + code + "\n");
  };
  const args = ["migrate", "--config", settings];
  try {
    failed(["PRIVATE_COMMAND"], "usage");
    failed(args, "settings");
    await writeFile(settings, "{ PRIVATE_MALFORMED_INPUT }");
    failed(args, "settings");
    await writeFile(
      settings,
      JSON.stringify({
        enabled: true,
        folders: ["inbox"],
        archive_dsn_file: dsn,
        read_gateway_file: "unused",
        file_gateway_file: "unused",
        pdf_dir: "unused",
      }),
    );
    failed(args, "settings");
    await writeFile(dsn, "postgresql://[PRIVATE_INVALID_CONNECTION_STRING");
    failed(args, "database");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("nested rows, link text and mail quotation boundaries", async () => {
  const fixture = new URL("../../plans/tasks/p1-fixtures/", import.meta.url);
  const { messages } = JSON.parse(
    await readFile(new URL("messages.json", fixture), "utf8"),
  );
  const { rendered } = JSON.parse(
    await readFile(new URL("expected.json", fixture), "utf8"),
  );
  assert.equal(
    renderBody("html", messages[0].body),
    rendered["m1 first revision"],
  );
  assert.equal(
    renderBody(
      "html",
      '<p><a href="x?a=1&amp;b=2">bill</a></p><style>css</style><script>hidden</script><div id="divRplyFwdMsg">history</div>tail',
    ),
    "Authored text:\nbill [x?a=1&b=2]\n\nQuoted text, not written by the sender:\nhistory\ntail\n",
  );
  assert.equal(
    renderBody("text", "reply\r\n>quote\r\nFrom: X\r\nSent: today\r\nprior"),
    "Authored text:\nreply\n\nQuoted text, not written by the sender:\n>quote\n\nUncertain text, which may be an earlier message:\nFrom: X\nSent: today\nprior\n",
  );
});

test("concurrent publication reuses verified bytes; conflict preserves existing file", async () => {
  const dir = await mkdtemp(join(tmpdir(), "helix-pdf-test-"));
  try {
    const bytes = Buffer.from("made-up PDF bytes");
    const [saved, again] = await Promise.all([
      storePdf(dir, bytes),
      storePdf(dir, bytes),
    ]);
    assert.deepEqual(saved, again);
    const filename = join(dir, saved.path),
      parent = dirname(filename);
    assert.equal((await stat(filename)).mode & 0o777, 0o600);
    assert.equal((await stat(parent)).mode & 0o777, 0o700);
    await writeFile(filename, "different");
    await assert.rejects(storePdf(dir, bytes), /digest conflict/);
    assert.equal(await readFile(filename, "utf8"), "different");
    assert.deepEqual(await readdir(parent), [saved.sha256 + ".pdf"]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("a process exit after linking a PDF leaves no staging file after replay", async () => {
  const dir = await mkdtemp(join(tmpdir(), "helix-pdf-replay-"));
  const publisher = new URL("../src/pdf.ts", import.meta.url).href;
  const interruptAfterLink = `
    import fs from "node:fs";
    import { syncBuiltinESMExports } from "node:module";
    const original = fs.promises.link;
    fs.promises.link = async (...args) => { await original(...args); process.exit(47); };
    syncBuiltinESMExports();
    const { storePdf } = await import(process.argv[1]);
    await storePdf(process.argv[2], Buffer.from("synthetic"));
  `;
  try {
    const result = spawnSync(process.execPath, [
      "--input-type=module",
      "-e",
      interruptAfterLink,
      publisher,
      dir,
    ]);
    assert.equal(result.status, 47);
    const saved = await storePdf(dir, Buffer.from("synthetic"));
    assert.deepEqual(await readdir(dirname(join(dir, saved.path))), [
      saved.sha256 + ".pdf",
    ]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
