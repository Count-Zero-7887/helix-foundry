import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { link, mkdir, open, unlink } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { ArchiveFailure, during } from "./diagnostic.ts";

const digest = (bytes: Buffer) =>
  createHash("sha256").update(bytes).digest("hex");

export class PdfDigestConflict extends ArchiveFailure {
  constructor() {
    super("pdf_digest_conflict", "archive PDF digest conflict");
  }
}

type Published = { sha256: string; path: string; size: number };
const publishing = new Map<string, Promise<Published>>();

export async function storePdf(dir: string, bytes: Buffer): Promise<Published> {
  const sha256 = digest(bytes);
  const key = resolve(dir, sha256);
  const active = publishing.get(key);
  if (active) return active;
  const result = during("pdf_storage", () => publish(dir, bytes, sha256));
  publishing.set(key, result);
  try {
    return await result;
  } finally {
    publishing.delete(key);
  }
}

async function publish(
  dir: string,
  bytes: Buffer,
  sha256: string,
): Promise<Published> {
  const path = join("by-hash", sha256.slice(0, 2), sha256 + ".pdf");
  const destination = join(dir, path);
  const parent = dirname(destination);
  await mkdir(parent, { recursive: true, mode: 0o700 });
  // The archive session lock permits one writer. Reuse this staging name on
  // replay, including when a terminated process already linked the final PDF.
  const temporary = join(parent, "." + sha256 + ".tmp");
  try {
    await unlink(temporary);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  const handle = await open(temporary, "wx", 0o600);
  try {
    try {
      await handle.writeFile(bytes);
      await handle.sync();
    } finally {
      await handle.close();
    }
    try {
      await link(temporary, destination);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      const existing = await open(
        destination,
        constants.O_RDONLY | constants.O_NOFOLLOW,
      );
      try {
        if (digest(await existing.readFile()) !== sha256)
          throw new PdfDigestConflict();
      } finally {
        await existing.close();
      }
    }
  } finally {
    await unlink(temporary);
  }
  const directory = await open(parent, "r");
  try {
    await directory.sync();
  } finally {
    await directory.close();
  }
  return { sha256, path, size: bytes.length };
}
