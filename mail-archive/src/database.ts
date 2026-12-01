import { createHash } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import type { Client } from "pg";
import { ArchiveFailure } from "./diagnostic.ts";

export const digest = (value: string) =>
  createHash("sha256").update(value).digest("hex");
export const messageKey = (account: string, id: string) =>
  "m." + digest(account + "\0" + id);
export const attachmentKey = (message: string, id: string) =>
  "a." + digest(message + "\0" + id);

export async function transaction<T>(
  db: Client,
  fn: () => Promise<T>,
): Promise<T> {
  await db.query("BEGIN");
  try {
    const result = await fn();
    await db.query("COMMIT");
    return result;
  } catch (error) {
    await db.query("ROLLBACK");
    throw error;
  }
}

// Use the same session lock for migrations and runs; it is released on disconnect after a crash.
export async function exclusive<T>(
  db: Client,
  fn: () => Promise<T>,
): Promise<T> {
  const { rows } = await db.query(
    "SELECT pg_try_advisory_lock(180042, 1) AS locked",
  );
  if (!rows[0].locked) throw new ArchiveFailure("archive_busy", "archive busy");
  try {
    return await fn();
  } finally {
    await db.query("SELECT pg_advisory_unlock(180042, 1)");
  }
}

export async function migrate(db: Client) {
  const directory = new URL("../sql/", import.meta.url);
  await exclusive(db, async () => {
    const schema = await db.query(
      "SELECT to_regnamespace('archive') IS NOT NULL AS present",
    );
    if (!schema.rows[0].present) await db.query("CREATE SCHEMA archive");
    await db.query(
      "CREATE TABLE IF NOT EXISTS archive.migrations(version text PRIMARY KEY)",
    );
    for (const version of (await readdir(directory))
      .filter((n) => /^\d+_.*\.sql$/.test(n))
      .sort()) {
      const applied = await db.query(
        "SELECT 1 FROM archive.migrations WHERE version=$1",
        [version],
      );
      if (applied.rowCount) continue;
      const sql = await readFile(new URL(version, directory), "utf8");
      await transaction(db, async () => {
        await db.query(sql);
        await db.query("INSERT INTO archive.migrations VALUES ($1)", [version]);
      });
    }
  });
}

// updated_at is a publication cursor. Anchor it in the durable observation time and advance
// beyond the previous high-water mark in key order, independent of retry wall time.
// An unchanged row never advances its cursor.
export async function project(db: Client, ids: string[]) {
  if (!ids.length) return;
  await db.query(
    `
    INSERT INTO archive.foundry_mail AS old
    SELECT m.message_key, m.subject, m.sender, m.received_at,
      coalesce((SELECT string_agg(f.folder_name, E'\n' ORDER BY f.folder_name)
        FROM archive.memberships x JOIN archive.folder_state f USING(folder_id)
        WHERE x.immutable_id=m.immutable_id AND x.present), ''),
      m.status,m.last_seen,m.absence_first_observed,m.body_revision,m.rendering,
      coalesce((SELECT string_agg(a.name || ' ' || a.file_sha256, E'\n' ORDER BY a.attachment_key)
        FROM archive.attachments a WHERE a.message_key=m.message_key AND a.file_state='saved'), ''),
      greatest((SELECT max(updated_at) FROM archive.foundry_mail), max(m.last_seen) OVER (), max(m.absence_first_observed) OVER ())
        + row_number() OVER (ORDER BY m.message_key) * interval '1 millisecond'
    FROM archive.messages m WHERE m.immutable_id=ANY($1::text[])
    ON CONFLICT (message_key) DO UPDATE SET
      (subject,sender,received_at,folders,status,last_seen,absence_first_observed,body_revision,rendering,pdfs,updated_at)
      = (excluded.subject,excluded.sender,excluded.received_at,excluded.folders,excluded.status,excluded.last_seen,excluded.absence_first_observed,excluded.body_revision,excluded.rendering,excluded.pdfs,excluded.updated_at)
    WHERE (old.subject,old.sender,old.received_at,old.folders,old.status,old.last_seen,old.absence_first_observed,old.body_revision,old.rendering,old.pdfs)
      IS DISTINCT FROM (excluded.subject,excluded.sender,excluded.received_at,excluded.folders,excluded.status,excluded.last_seen,excluded.absence_first_observed,excluded.body_revision,excluded.rendering,excluded.pdfs)
  `,
    [ids],
  );
}
