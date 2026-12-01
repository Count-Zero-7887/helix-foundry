import type { Client } from "pg";
import {
  classify,
  fields,
  identifier,
  object,
  string,
  type Config,
} from "./config.ts";
import { attachmentKey, digest, messageKey, project } from "./database.ts";
import {
  attachmentsPath,
  continuation,
  messagePath,
  attachmentSelect,
  detailSelect,
  Gateway,
  GatewayError,
  values,
} from "./gateway.ts";
import { renderBody } from "./render.ts";
import { storePdf } from "./pdf.ts";

export interface WorkItem {
  id: string;
  kind: "detail" | "list" | "pdf";
  immutable_id: string;
  attachment_id: string;
  link: string;
  visited: string[];
  created_at: Date;
}
export interface Counters {
  pages: number;
  requests: number;
  work: number;
  classifications: number;
  archived_not_searchable: number;
}
export async function enqueue(
  db: Client,
  kind: string,
  id: string,
  attachment = "",
  link = "",
  visited: string[] = [],
  observed: Date | null = null,
) {
  await db.query(
    `INSERT INTO archive.work(kind,immutable_id,attachment_id,link,visited,created_at) VALUES ($1,$2,$3,$4,$5,coalesce($6,now()))
    ON CONFLICT (kind,immutable_id,attachment_id,link) WHERE state='pending' DO NOTHING`,
    [kind, id, attachment, link, visited, observed],
  );
}
async function inventory(
  db: Client,
  cfg: Config,
  account: string,
  id: string,
  items: Record<string, unknown>[],
  nextLink: unknown,
  visited: string[],
  observed: Date,
) {
  const key = messageKey(account, id);
  for (const item of items) {
    const aid = identifier(item.id),
      name = string(item.name),
      type = string(item.contentType);
    if (
      !Number.isSafeInteger(item.size) ||
      (item.size as number) < 0 ||
      typeof item.isInline !== "boolean"
    )
      throw new Error("invalid attachment");
    const wanted =
      cfg.pdfs === "eligible" &&
      !item.isInline &&
      (type.toLowerCase() === "application/pdf" ||
        name.toLowerCase().endsWith(".pdf"));
    const result = await db.query(
      `INSERT INTO archive.attachments AS a(attachment_key,message_key,attachment_id,name,content_type,size,inline,file_state)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT(attachment_key) DO UPDATE SET name=excluded.name,
      content_type=excluded.content_type,size=excluded.size,inline=excluded.inline,
      file_state=CASE WHEN a.file_state='skipped' THEN excluded.file_state ELSE a.file_state END
      RETURNING file_state`,
      [
        attachmentKey(key, aid),
        key,
        aid,
        name,
        type,
        item.size,
        item.isInline,
        wanted ? "pending" : "skipped",
      ],
    );
    if (wanted && result.rows[0].file_state === "pending")
      await enqueue(db, "pdf", id, aid, "", [], observed);
  }
  if (nextLink !== undefined) {
    const url = string(nextLink);
    continuation(url, attachmentsPath(id));
    if (visited.includes(url))
      throw new Error("attachment continuation repeated");
    await enqueue(db, "list", id, "", url, [...visited, url], observed);
  }
}
export async function classifyId(db: Client, id: string, reason: string) {
  await db.query(
    `INSERT INTO archive.classifications AS c VALUES ($1,$2,$3,now())
    ON CONFLICT(immutable_id) DO UPDATE SET eligible=excluded.eligible,reason=excluded.reason,classified_at=excluded.classified_at
    WHERE (c.eligible,c.reason) IS DISTINCT FROM (excluded.eligible,excluded.reason)`,
    [id, reason === "included", reason],
  );
}
async function detail(
  db: Client,
  gateway: Gateway,
  cfg: Config,
  account: string,
  folders: Map<string, string>,
  job: WorkItem,
) {
  let item: Record<string, unknown>;
  try {
    item = await gateway.read(messagePath(job.immutable_id), {
      $select: detailSelect,
      $expand: "attachments($select=" + attachmentSelect + ")",
    });
  } catch (error) {
    if (!(error instanceof GatewayError && error.status === 404)) throw error;
    await classifyId(db, job.immutable_id, "observation_gap");
    await db.query(
      "UPDATE archive.memberships SET staged=NULL,staged_at=NULL WHERE immutable_id=$1 AND staged=true",
      [job.immutable_id],
    );
    return;
  }
  const meta = fields(item);
  if (meta.id !== job.immutable_id) throw new Error("detail identity mismatch");
  const reason = classify(cfg, meta, folders);
  await classifyId(db, meta.id, reason);
  if (reason !== "included") {
    await db.query(
      "UPDATE archive.memberships SET staged=NULL,staged_at=NULL WHERE immutable_id=$1 AND staged=true",
      [meta.id],
    );
    return;
  }
  // Graph may return a message from a different covered folder than the one listed.
  await db.query(
    "UPDATE archive.memberships SET staged=false WHERE immutable_id=$1 AND folder_id<>$2 AND staged=true",
    [meta.id, meta.folder],
  );
  await db.query(
    `INSERT INTO archive.memberships(folder_id,immutable_id,staged,staged_at) VALUES($1,$2,true,$3) ON CONFLICT(folder_id,immutable_id) DO UPDATE SET staged=true,staged_at=excluded.staged_at`,
    [meta.folder, meta.id, job.created_at],
  );
  const body = object(item.body),
    content = string(body.content),
    type = string(body.contentType).toLowerCase();
  if (type !== "html" && type !== "text") throw new Error("invalid body type");
  const key = messageKey(account, meta.id),
    revision = digest(content);
  const recipients = {
    to: item.toRecipients ?? [],
    cc: item.ccRecipients ?? [],
  };
  // A durable work item's timestamp is reused after rollback, including for body history.
  await db.query(
    `INSERT INTO archive.messages AS m(message_key,account_key,immutable_id,internet_message_id,conversation_id,subject,sender,recipients,
    sent_at,received_at,modified_at,first_seen,last_seen,body_revision,content_type,rendering,parent_folder_id)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$12,$13,$14,$15,$16)
    ON CONFLICT(message_key) DO UPDATE SET internet_message_id=excluded.internet_message_id,conversation_id=excluded.conversation_id,
    subject=excluded.subject,sender=excluded.sender,recipients=excluded.recipients,sent_at=excluded.sent_at,received_at=excluded.received_at,
    parent_folder_id=excluded.parent_folder_id,modified_at=excluded.modified_at,body_revision=excluded.body_revision,content_type=excluded.content_type,rendering=excluded.rendering
    WHERE (m.parent_folder_id,m.internet_message_id,m.conversation_id,m.subject,m.sender,m.recipients,m.sent_at,m.received_at,m.modified_at,m.body_revision,m.content_type)
    IS DISTINCT FROM (excluded.parent_folder_id,excluded.internet_message_id,excluded.conversation_id,excluded.subject,excluded.sender,excluded.recipients,excluded.sent_at,excluded.received_at,excluded.modified_at,excluded.body_revision,excluded.content_type)`,
    [
      key,
      digest(account),
      meta.id,
      item.internetMessageId ?? null,
      item.conversationId ?? null,
      meta.subject,
      meta.from,
      JSON.stringify(recipients),
      item.sentDateTime ?? null,
      meta.received,
      item.lastModifiedDateTime ?? null,
      job.created_at,
      revision,
      type,
      renderBody(type, content),
      meta.folder,
    ],
  );
  await db.query(
    `INSERT INTO archive.bodies(message_key,body_revision,content_type,body,unique_body,first_seen)
    VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT DO NOTHING`,
    [
      key,
      revision,
      type,
      content,
      item.uniqueBody ? string(object(item.uniqueBody).content) : null,
      job.created_at,
    ],
  );
  const list = item.attachments;
  if (list !== undefined && !Array.isArray(list))
    throw new Error("invalid inventory");
  if (
    list === undefined &&
    item.hasAttachments === true &&
    item["attachments@odata.nextLink"] === undefined
  )
    throw new Error("incomplete inventory");
  await inventory(
    db,
    cfg,
    account,
    meta.id,
    (list ?? []).map(object),
    item["attachments@odata.nextLink"],
    [],
    job.created_at,
  );
  await project(db, [meta.id]);
}
export async function processWork(
  db: Client,
  gateway: Gateway,
  cfg: Config,
  account: string,
  folders: Map<string, string>,
  job: WorkItem,
  counts: Counters,
) {
  if (job.kind === "detail") {
    await detail(db, gateway, cfg, account, folders, job);
    return;
  }
  if (job.kind === "list") {
    const path = attachmentsPath(job.immutable_id);
    const page = await gateway.read(path, continuation(job.link, path));
    await inventory(
      db,
      cfg,
      account,
      job.immutable_id,
      values(page),
      page["@odata.nextLink"],
      job.visited,
      job.created_at,
    );
    return;
  }
  const key = attachmentKey(
    messageKey(account, job.immutable_id),
    job.attachment_id,
  );
  let bytes: Buffer;
  try {
    bytes = await gateway.file(job.immutable_id, job.attachment_id);
  } catch (error) {
    if (
      !(error instanceof GatewayError) ||
      ![400, 403, 404, 413].includes(error.status)
    )
      throw error;
    await db.query(
      "UPDATE archive.attachments SET file_state=$2 WHERE attachment_key=$1",
      [key, error.status === 413 ? "too_large" : "refused"],
    );
    return;
  }
  const saved = await storePdf(cfg.pdf_dir, bytes);
  await db.query(
    "INSERT INTO archive.files VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING",
    [saved.sha256, saved.path, saved.size, job.created_at],
  );
  await db.query(
    "UPDATE archive.attachments SET file_state='saved',file_path=$2,file_sha256=$3 WHERE attachment_key=$1",
    [key, saved.path, saved.sha256],
  );
  if (saved.size > cfg.searchable_pdf_bytes) counts.archived_not_searchable++;
  await project(db, [job.immutable_id]);
}
