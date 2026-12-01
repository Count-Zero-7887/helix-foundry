import type { Client } from "pg";
import {
  ArchiveFailure,
  archiveFailure,
  type FailureCode,
} from "./diagnostic.ts";
import { PdfDigestConflict } from "./pdf.ts";
import { classify, fields, identifier, type Config } from "./config.ts";
import { digest, exclusive, project, transaction } from "./database.ts";
import {
  deltaPath,
  continuation,
  Gateway,
  GatewayError,
  RetryLater,
  listingSelect,
  values,
} from "./gateway.ts";
import {
  classifyId,
  enqueue,
  processWork,
  type Counters,
  type WorkItem,
} from "./collection.ts";

interface FolderState {
  folder_id: string;
  link: string | null;
  baseline: boolean;
  round_done: boolean;
}
interface RunResult {
  outcome: "off" | "complete" | "partial" | "failed";
  counts: Counters;
}
function counters(): Counters {
  return {
    pages: 0,
    requests: 0,
    work: 0,
    classifications: 0,
    archived_not_searchable: 0,
  };
}
const initialQuery = { $select: listingSelect };
function coverage(cfg: Config, folders: Map<string, string>) {
  return {
    folders: Object.fromEntries([...folders.entries()].sort()),
    since: cfg.since,
    include: cfg.include,
    protected: cfg.protected,
    pdfs: cfg.pdfs,
  };
}

async function bind(db: Client, account: string) {
  await db.query(
    "INSERT INTO archive.mailbox(singleton,account_id,account_key) VALUES(true,$1,$2) ON CONFLICT DO NOTHING",
    [account, digest(account)],
  );
  const bound = await db.query(
    "SELECT account_id FROM archive.mailbox WHERE singleton",
  );
  if (bound.rows[0].account_id !== account)
    throw new ArchiveFailure("mailbox_mismatch", "mailbox mismatch");
}
// Compare absence only for mail that this selection can still observe.
async function stageBaseline(
  db: Client,
  cfg: Config,
  folder: string,
  folders: Map<string, string>,
) {
  await db.query(
    "UPDATE archive.memberships SET staged=NULL,staged_at=NULL WHERE folder_id=$1 AND staged IS NOT NULL",
    [folder],
  );
  const members = await db.query(
    `SELECT m.immutable_id AS id,m.sender AS "from",m.subject,m.received_at
    FROM archive.memberships members JOIN archive.messages m USING(immutable_id)
    WHERE members.folder_id=$1 AND present`,
    [folder],
  );
  const detectable = members.rows
    .filter(
      (row) =>
        classify(
          cfg,
          {
            id: row.id,
            from: row.from,
            subject: row.subject,
            received: row.received_at.toISOString(),
            draft: false,
            folder,
          },
          folders,
        ) === "included",
    )
    .map((row) => row.id);
  if (detectable.length)
    await db.query(
      "UPDATE archive.memberships SET staged=false,staged_at=now() WHERE folder_id=$1 AND immutable_id=ANY($2::text[])",
      [folder, detectable],
    );
}

async function resetPending(
  db: Client,
  cfg: Config,
  folders: Map<string, string>,
) {
  // Listing metadata is deliberately not persisted for pending detail. A new baseline reclassifies those ids.
  await db.query(
    "UPDATE archive.work SET state='superseded',finished_at=now() WHERE state='pending' AND kind='detail'",
  );
  const pending =
    await db.query(`SELECT w.id,w.kind,w.attachment_id,m.immutable_id,m.message_key,m.sender,m.subject,m.received_at,m.parent_folder_id
    FROM archive.work w JOIN archive.messages m USING(immutable_id) WHERE w.state='pending' AND w.kind IN ('list','pdf')`);
  for (const job of pending.rows) {
    const eligible =
      classify(
        cfg,
        {
          id: job.immutable_id,
          subject: job.subject,
          from: job.sender,
          folder: job.parent_folder_id,
          received: job.received_at.toISOString(),
          draft: false,
        },
        folders,
      ) === "included";
    if (eligible && (job.kind === "list" || cfg.pdfs === "eligible")) continue;
    await db.query(
      "UPDATE archive.work SET state='superseded',finished_at=now() WHERE id=$1",
      [job.id],
    );
    if (job.kind === "pdf")
      await db.query(
        "UPDATE archive.attachments SET file_state='skipped' WHERE message_key=$1 AND attachment_id=$2 AND file_state='pending'",
        [job.message_key, job.attachment_id],
      );
  }
}
async function configure(
  db: Client,
  cfg: Config,
  folders: Map<string, string>,
) {
  const next = JSON.stringify(coverage(cfg, folders));
  const result = await db.query(
    "SELECT coverage,coverage IS DISTINCT FROM $1::jsonb AS changed FROM archive.mailbox WHERE singleton",
    [next],
  );
  if (!result.rows[0].changed) return;
  const previous = result.rows[0].coverage;
  if (previous !== null) {
    await db.query(
      "INSERT INTO archive.coverage_changes(previous,current) VALUES($1,$2)",
      [JSON.stringify(previous), next],
    );
    await resetPending(db, cfg, folders);
    await db.query(
      "UPDATE archive.folder_state SET active=false,round_done=false",
    );
    await db.query(
      "UPDATE archive.memberships SET staged=NULL,staged_at=NULL WHERE staged IS NOT NULL",
    );
  }
  for (const [id, name] of folders) {
    await db.query(
      `INSERT INTO archive.folder_state(folder_id,folder_name) VALUES($1,$2)
      ON CONFLICT(folder_id) DO UPDATE SET active=true,folder_name=excluded.folder_name,link=NULL,baseline=true,round_done=false`,
      [id, name],
    );
    if (previous !== null) await stageBaseline(db, cfg, id, folders);
  }
  await db.query("UPDATE archive.mailbox SET coverage=$1 WHERE singleton", [
    next,
  ]);
}
async function readPage(
  db: Client,
  gateway: Gateway,
  cfg: Config,
  folders: Map<string, string>,
  state: FolderState,
  counts: Counters,
  followed: Set<string>,
) {
  const path = deltaPath(state.folder_id);
  if (state.link) {
    if (followed.has(state.link))
      throw new Error("delta continuation repeated");
    followed.add(state.link);
  }
  let page: Record<string, unknown>;
  try {
    page = await gateway.read(
      path,
      state.link ? continuation(state.link, path) : initialQuery,
      true,
    );
  } catch (error) {
    if (error instanceof GatewayError && error.status === 410) {
      await transaction(db, async () => {
        await db.query(
          "UPDATE archive.folder_state SET link=NULL,baseline=true,round_done=false WHERE folder_id=$1",
          [state.folder_id],
        );
        await stageBaseline(db, cfg, state.folder_id, folders);
      });
      throw new RetryLater();
    }
    throw error;
  }
  const next = page["@odata.nextLink"],
    delta = page["@odata.deltaLink"];
  if ((next === undefined) === (delta === undefined))
    throw new Error("ambiguous or missing page checkpoint");
  const link = next ?? delta;
  if (typeof link !== "string") throw new Error("invalid checkpoint");
  continuation(link, path);
  if (next && followed.has(link))
    throw new Error("delta continuation repeated");
  const items = values(page);
  await transaction(db, async () => {
    for (const item of items) {
      const id = identifier(item.id);
      if (Object.hasOwn(item, "@removed")) {
        await db.query(
          "UPDATE archive.memberships SET staged=false,staged_at=now() WHERE folder_id=$1 AND immutable_id=$2",
          [state.folder_id, id],
        );
        continue;
      }
      const metadata = fields(item);
      const reason = classify(cfg, metadata, folders);
      await classifyId(db, id, reason);
      counts.classifications++;
      if (reason !== "included") {
        if (state.baseline)
          await db.query(
            "UPDATE archive.memberships SET staged=NULL,staged_at=NULL WHERE folder_id=$1 AND immutable_id=$2 AND staged=false",
            [state.folder_id, id],
          );
        continue;
      }
      await db.query(
        `INSERT INTO archive.memberships(folder_id,immutable_id,staged,staged_at) VALUES ($1,$2,true,now())
        ON CONFLICT(folder_id,immutable_id) DO UPDATE SET staged=true,staged_at=excluded.staged_at`,
        [state.folder_id, id],
      );
      await enqueue(db, "detail", id);
    }
    await db.query(
      "UPDATE archive.folder_state SET link=$2,round_done=$3,baseline=baseline AND NOT $3 WHERE folder_id=$1",
      [state.folder_id, link, delta !== undefined],
    );
  });
  counts.pages++;
}
async function drain(
  db: Client,
  gateway: Gateway,
  cfg: Config,
  account: string,
  folders: Map<string, string>,
  counts: Counters,
) {
  for (;;) {
    const row = await db.query<WorkItem>(
      "SELECT * FROM archive.work WHERE state='pending' ORDER BY id LIMIT 1",
    );
    const job = row.rows[0];
    if (!job) return true;
    if (counts.work >= cfg.work_per_run) return false;
    try {
      await transaction(db, async () => {
        await processWork(db, gateway, cfg, account, folders, job, counts);
        await db.query(
          "UPDATE archive.work SET state='done',attempts=attempts+1,finished_at=now() WHERE id=$1",
          [job.id],
        );
      });
    } catch (error) {
      if (job.kind === "pdf" && error instanceof PdfDigestConflict) {
        await transaction(db, async () => {
          await db.query(
            "UPDATE archive.attachments SET file_state='failed' WHERE message_key=(SELECT message_key FROM archive.messages WHERE immutable_id=$1) AND attachment_id=$2",
            [job.immutable_id, job.attachment_id],
          );
          await db.query(
            "UPDATE archive.work SET state='failed',attempts=attempts+1,finished_at=now() WHERE id=$1",
            [job.id],
          );
        });
      }
      throw error;
    }
    counts.work++;
  }
}
async function finishRound(db: Client) {
  const result =
    await db.query(`UPDATE archive.memberships x SET present=staged,observed_at=staged_at,staged=NULL,staged_at=NULL FROM archive.folder_state f
    WHERE x.folder_id=f.folder_id AND f.active AND x.staged IS NOT NULL RETURNING immutable_id`);
  const ids = [...new Set(result.rows.map((r) => r.immutable_id as string))];
  if (ids.length) {
    await db.query(
      `WITH observations AS (
      SELECT m.message_key,m.status AS old_status,
        CASE WHEN bool_or(x.present) THEN 'seen_in_selected_folders' ELSE 'not_seen_in_selected_folders' END AS new_status,
        max(x.observed_at) AS observed, max(x.observed_at) FILTER (WHERE x.present) AS last_positive
      FROM archive.messages m JOIN archive.memberships x USING(immutable_id) JOIN archive.folder_state f USING(folder_id)
      WHERE f.active AND m.immutable_id=ANY($1::text[]) GROUP BY m.message_key
    ), changes AS (
      UPDATE archive.messages m SET status=o.new_status,
        last_seen=CASE WHEN o.new_status='seen_in_selected_folders' THEN greatest(m.last_seen,o.last_positive) ELSE m.last_seen END,
        absence_first_observed=CASE WHEN o.new_status='not_seen_in_selected_folders' THEN coalesce(m.absence_first_observed,o.observed) END
      FROM observations o WHERE m.message_key=o.message_key
      RETURNING m.message_key,o.old_status,o.new_status,o.observed
    ) INSERT INTO archive.status_changes(message_key,previous,status,observed_at,round)
      SELECT message_key,old_status,new_status,observed,(SELECT round FROM archive.mailbox WHERE singleton) FROM changes WHERE old_status<>new_status`,
      [ids],
    );
    await project(db, ids);
    await db.query("UPDATE archive.mailbox SET round=round+1 WHERE singleton");
  }
  await db.query(
    "UPDATE archive.folder_state SET round_done=false WHERE active AND round_done",
  );
}
export async function runArchive(
  db: Client,
  gateway: Gateway,
  cfg: Config,
  reportFailure?: (code: FailureCode) => void,
): Promise<RunResult> {
  const counts = counters();
  if (!cfg.enabled) return { outcome: "off", counts };
  gateway.resetBudget();
  return exclusive(db, async () => {
    const scan = (
      await db.query("INSERT INTO archive.scans DEFAULT VALUES RETURNING id")
    ).rows[0].id;
    let outcome: RunResult["outcome"] = "partial";
    let failure: FailureCode | undefined;
    try {
      const account = identifier(
        (await gateway.read("/me", { $select: "id" })).id,
      );
      await bind(db, account);
      const folders = await gateway.folders(cfg.folders);
      await transaction(db, () => configure(db, cfg, folders));
      if (await drain(db, gateway, cfg, account, folders, counts)) {
        const followed = new Set<string>();
        folderLoop: for (const folder of folders.keys()) {
          for (let i = 0; i < cfg.pages_per_folder; i++) {
            const state = (
              await db.query<FolderState>(
                "SELECT * FROM archive.folder_state WHERE folder_id=$1",
                [folder],
              )
            ).rows[0]!;
            if (state.round_done) break;
            await readPage(db, gateway, cfg, folders, state, counts, followed);
            if (!(await drain(db, gateway, cfg, account, folders, counts)))
              break folderLoop;
          }
        }
        const remaining = await db.query(
          "SELECT EXISTS(SELECT 1 FROM archive.folder_state WHERE active AND NOT round_done) OR EXISTS(SELECT 1 FROM archive.work WHERE state='pending') AS pending",
        );
        if (!remaining.rows[0].pending) {
          await transaction(db, () => finishRound(db));
          outcome = "complete";
        }
      }
    } catch (error) {
      outcome =
        error instanceof RetryLater ||
        (error instanceof GatewayError &&
          [403, 404, 429, 503].includes(error.status))
          ? "partial"
          : "failed";
      if (outcome === "failed")
        failure = archiveFailure(error, "archive").diagnostic;
    }
    counts.requests = gateway.requests;
    await db.query(
      "UPDATE archive.scans SET outcome=$2,finished_at=now(),counts=$3 WHERE id=$1",
      [scan, outcome, JSON.stringify(counts)],
    );
    if (failure) reportFailure?.(failure);
    return { outcome, counts };
  });
}
export async function checkArchive(gateway: Gateway, cfg: Config, db: Client) {
  const classified: Record<string, number> = {},
    ids: string[] = [];
  if (!cfg.enabled) return { outcome: "off", classified, ids };
  gateway.resetBudget();
  const account = identifier((await gateway.read("/me", { $select: "id" })).id);
  const schema = await db.query(
    "SELECT to_regclass('archive.mailbox') IS NOT NULL AS bound_table",
  );
  if (schema.rows[0].bound_table) {
    const existing = await db.query(
      "SELECT account_id FROM archive.mailbox WHERE singleton",
    );
    if (existing.rowCount && existing.rows[0].account_id !== account)
      throw new ArchiveFailure("mailbox_mismatch", "mailbox mismatch");
  }
  const folders = await gateway.folders(cfg.folders);
  let partial = false;
  for (const folder of folders.keys()) {
    const path = deltaPath(folder),
      followed = new Set<string>();
    let query = initialQuery as Record<string, string>;
    for (let page = 0; page < cfg.pages_per_folder; page++) {
      const result = await gateway.read(path, query, true);
      for (const item of values(result)) {
        if (Object.hasOwn(item, "@removed")) continue;
        const meta = fields(item),
          reason = classify(cfg, meta, folders);
        classified[reason] = (classified[reason] ?? 0) + 1;
        if (reason === "included") ids.push(meta.id);
      }
      const link = result["@odata.nextLink"];
      if (link === undefined) {
        continuation(result["@odata.deltaLink"], path);
        break;
      }
      if (typeof link !== "string" || followed.has(link))
        throw new Error("invalid continuation");
      followed.add(link);
      query = continuation(link, path);
      if (page === cfg.pages_per_folder - 1) partial = true;
    }
  }
  return { outcome: partial ? "partial" : "complete", classified, ids };
}
