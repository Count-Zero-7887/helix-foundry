import assert from "node:assert/strict";
import test from "node:test";
import { runArchive } from "../src/archive.ts";
import { attach, harness, mail, state } from "./stand-in.ts";

test("30. Synthetic week, burst, one retried request and unchanged second pass", async (t) => {
  const h = await harness();
  t.after(() => h.close());
  const { cfg } = await h.config({ pages_per_folder: 100, work_per_run: 2000 });
  const start = Date.parse("2026-01-05T00:00:00Z");
  for (let index = 0; index < 3500; index++) {
    const record = mail("volume-" + index, index % 2 ? "fin" : "in");
    record.receivedDateTime = new Date(
      start +
        (index < 3000
          ? Math.floor((index * 7 * 86400000) / 3000)
          : 7 * 86400000 + Math.floor(((index - 3000) * 3600000) / 500)),
    ).toISOString();
    if (index % 5) record.subject = "General correspondence";
    else if (index % 50 < 15) attach(record, "pdf");
    h.mailbox.put(record);
  }
  let retries = 0;
  h.mailbox.intercept = ({ payload }) => {
    if (payload.path === "/me/messages/volume-0" && !retries) {
      retries++;
      return { status: 429, body: {}, headers: { "Retry-After": "0" } };
    }
  };
  const started = performance.now();
  const result = await runArchive(h.client, h.gateway(), cfg);
  assert.equal(result.outcome, "complete");
  const elapsed = Math.round(performance.now() - started);
  assert.equal(retries, 1);
  assert.equal(
    h.mailbox.records.filter((r) => r.payload.path === "/me/messages/volume-0")
      .length,
    2,
  );
  const firstRequests = h.mailbox.records.length;
  const tables = [
    "messages",
    "bodies",
    "attachments",
    "files",
    "work",
    "foundry_mail",
    "classifications",
    "memberships",
    "status_changes",
    "coverage_changes",
  ];
  const saved = await state(h, tables);
  const counts = Object.fromEntries(
    tables.map((table) => [table, saved[table]!.length]),
  );
  assert.equal(counts.messages, 700);
  assert.equal(counts.attachments, 210);
  assert.equal(counts.classifications, 3500);
  const next = await runArchive(h.client, h.gateway(), cfg);
  assert.equal(next.outcome, "complete");
  assert.deepEqual(await state(h, tables), saved);
  assert.equal(next.counts.work, 0);
  t.diagnostic(
    JSON.stringify({
      messagesOffered: 3500,
      week: 3000,
      burst: 500,
      elapsedMs: elapsed,
      requests: firstRequests,
      rows: counts,
      repeatRequests: h.mailbox.records.length - firstRequests,
      repeatWork: 0,
    }),
  );
});
