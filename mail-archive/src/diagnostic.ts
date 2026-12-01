import { DatabaseError } from "pg";

export type FailureCode =
  | "usage"
  | "settings"
  | "database"
  | "archive_busy"
  | "gateway"
  | "folder_selection"
  | "mailbox_mismatch"
  | "pdf_storage"
  | "pdf_digest_conflict"
  | "archive";

export class ArchiveFailure extends Error {
  readonly diagnostic: FailureCode;

  constructor(diagnostic: FailureCode, message: string = diagnostic) {
    super(message);
    this.diagnostic = diagnostic;
  }
}

// Third-party exceptions can contain connection strings, file paths or mail.
// Only labels supplied by the archiver may reach the operator.
export function archiveFailure(error: unknown, fallback: FailureCode) {
  if (error instanceof ArchiveFailure) return error;
  return new ArchiveFailure(
    error instanceof DatabaseError ? "database" : fallback,
  );
}

export async function during<T>(
  stage: FailureCode,
  operation: () => Promise<T>,
) {
  try {
    return await operation();
  } catch (error) {
    throw archiveFailure(error, stage);
  }
}
