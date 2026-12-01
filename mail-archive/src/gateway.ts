import { object, identifier, string } from "./config.ts";
import { ArchiveFailure, during } from "./diagnostic.ts";
export const listingSelect =
  "id,from,subject,receivedDateTime,isDraft,hasAttachments,parentFolderId";
export const attachmentSelect = "id,name,contentType,size,isInline";
export const detailSelect =
  "id,internetMessageId,conversationId,subject,from,toRecipients,ccRecipients,sentDateTime,receivedDateTime,lastModifiedDateTime,isDraft,body,uniqueBody,hasAttachments,webLink,parentFolderId";
export const segment = (id: string) => encodeURIComponent(identifier(id));
export const deltaPath = (folder: string) =>
  "/me/mailFolders/" + segment(folder) + "/messages/delta";
export const messagePath = (id: string) => "/me/messages/" + segment(id);
export const attachmentsPath = (id: string) => messagePath(id) + "/attachments";
export class GatewayError extends ArchiveFailure {
  status: number;
  constructor(status: number) {
    super("gateway", "gateway request unsuccessful");
    this.status = status;
  }
}
export class RetryLater extends ArchiveFailure {
  constructor() {
    super("gateway");
  }
}
export function continuation(link: unknown, path: string) {
  const u = new URL(string(link));
  if (
    u.protocol !== "https:" ||
    u.host !== "graph.microsoft.com" ||
    u.username ||
    u.password ||
    u.hash ||
    u.pathname !== "/v1.0" + path
  )
    throw new Error("unexpected continuation");
  const query: Record<string, string> = Object.create(null);
  for (const [k, v] of u.searchParams) {
    if (Object.hasOwn(query, k))
      throw new Error("duplicate continuation parameter");
    query[k] = v;
  }
  return query;
}
export function values(body: Record<string, unknown>) {
  if (!Array.isArray(body.value)) throw new Error("missing collection");
  return body.value.map(object);
}
type Transport = typeof fetch;
export class Gateway {
  private readUrl: URL;
  private fileUrl: URL;
  private transport: Transport;
  private waitLeft = 60_000;
  requests = 0;
  constructor(read: string, file: string, transport: Transport = fetch) {
    this.readUrl = new URL(read);
    this.fileUrl = new URL(file);
    this.transport = transport;
    if (
      [this.readUrl, this.fileUrl].some(
        (u) => u.protocol !== "https:" || u.username || u.password || u.hash,
      )
    )
      throw new Error("invalid gateway address");
  }
  resetBudget() {
    this.waitLeft = 60_000;
    this.requests = 0;
  }
  private async post(
    url: URL,
    payload: unknown,
  ): Promise<Record<string, unknown>> {
    for (;;) {
      this.requests++;
      const response = await this.transport(url, {
        method: "POST",
        redirect: "error",
        headers: { "content-type": "application/json" },
        signal: AbortSignal.timeout(60000),
        body: JSON.stringify(payload),
      });
      const envelope = response.ok ? object(await response.json()) : {};
      const status = response.ok ? envelope.status : response.status;
      if (status === 429 || status === 503) {
        const headers = object(envelope.headers ?? {});
        const retryHeader =
          Object.entries(headers).find(
            ([k]) => k.toLowerCase() === "retry-after",
          )?.[1] ?? response.headers.get("retry-after");
        const raw = retryHeader ?? envelope.retryAfter ?? 1;
        const seconds = Number(raw);
        const ms = Number.isFinite(seconds)
          ? seconds * 1000
          : Date.parse(String(raw)) - Date.now();
        const wait = Math.max(100, Number.isFinite(ms) ? ms : 1000);
        if (wait > this.waitLeft) throw new RetryLater();
        this.waitLeft -= wait;
        await new Promise((resolve) => setTimeout(resolve, wait));
        continue;
      }
      if (status !== 200)
        throw new GatewayError(typeof status === "number" ? status : 502);
      return object(envelope.body);
    }
  }
  read(path: string, query: Record<string, string> = {}, delta = false) {
    const prefer =
      'IdType="ImmutableId"' + (delta ? ", odata.maxpagesize=50" : "");
    return during("gateway", () =>
      this.post(this.readUrl, {
        method: "GET",
        path,
        query,
        headers: { Prefer: prefer },
        cred: "outlook",
      }),
    );
  }
  async file(id: string, attachment: string) {
    const body = await during("gateway", () =>
      this.post(this.fileUrl, {
        path: attachmentsPath(id) + "/" + segment(attachment) + "/$value",
      }),
    );
    const b64 = body.b64;
    const size = body.size;
    if (
      typeof size !== "number" ||
      typeof b64 !== "string" ||
      !Number.isSafeInteger(size) ||
      size < 0 ||
      size > 20 * 1024 * 1024 ||
      b64.length !== 4 * Math.ceil(size / 3) ||
      !/^[A-Za-z0-9+/]*={0,2}$/.test(b64)
    )
      throw new ArchiveFailure("gateway", "invalid file response");
    const bytes = Buffer.from(b64, "base64");
    if (bytes.length !== size || bytes.toString("base64") !== b64)
      throw new ArchiveFailure("gateway", "invalid file content");
    return bytes;
  }
  async folders(names: string[]) {
    const result = new Map<string, string>();
    for (const name of names) {
      let id: string;
      if (["inbox", "archive", "sentitems"].includes(name.toLowerCase())) {
        id = identifier(
          (
            await this.read("/me/mailFolders/" + segment(name.toLowerCase()), {
              $select: "id",
            })
          ).id,
        );
      } else {
        const response = await this.read("/me/mailFolders", {
          $select: "id,displayName",
          $filter: "displayName eq '" + name.replaceAll("'", "''") + "'",
          $top: "2",
        });
        const matches = values(response).filter((f) => f.displayName === name);
        if (matches.length !== 1 || response["@odata.nextLink"])
          throw new ArchiveFailure(
            "folder_selection",
            "ambiguous or missing folder",
          );
        id = identifier(matches[0]!.id);
      }
      if (result.has(id))
        throw new ArchiveFailure(
          "folder_selection",
          "duplicate resolved folder",
        );
      result.set(id, name);
    }
    return result;
  }
}
