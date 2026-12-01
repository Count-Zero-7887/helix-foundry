"""Full-snapshot adapters. Both result sets share a single source transaction."""

from __future__ import annotations

import hashlib
import json
from dataclasses import dataclass
from datetime import UTC, datetime
from pathlib import Path
from typing import Protocol

import duckdb


@dataclass(frozen=True)
class Body:
    message: str
    revision: str
    content_type: str
    body: str
    subject: str
    sender: str
    received: datetime


@dataclass(frozen=True)
class Attachment:
    key: str
    message: str
    name: str
    content_type: str
    sha: str
    path: str


type Scan = tuple[list[Body], list[Attachment]]


class Mail(Protocol):
    def scan(self) -> Scan: ...


@dataclass(frozen=True)
class Fixtures:
    directory: Path

    def scan(self) -> Scan:
        data = json.loads((self.directory / "messages.json").read_bytes())
        bodies = []
        files: dict[str, Attachment] = {}
        for row in data["messages"]:
            key = row["message_key"]
            bodies.append(
                Body(
                    key,
                    row["body_revision"],
                    row["content_type"],
                    row["body"],
                    row["subject"],
                    row["from"],
                    datetime.fromisoformat(row["received"]),
                )
            )
            for att in row.get("attachments", []):
                if (
                    hashlib.sha256(
                        (self.directory / att["file"]).read_bytes()
                    ).hexdigest()
                    != att["file_sha256"]
                ):
                    raise ValueError("fixture digest mismatch")
                files[att["attachment_key"]] = Attachment(
                    att["attachment_key"],
                    key,
                    att["name"],
                    att["content_type"],
                    att["file_sha256"],
                    f"by-hash/{att['file_sha256'][:2]}/{att['file_sha256']}.pdf",
                )
        return sorted(
            bodies, key=lambda b: (b.message, b.revision, b.content_type)
        ), sorted(files.values(), key=lambda f: f.key)


BODIES = """SELECT b.message_key, b.body_revision, b.content_type, b.body, m.subject, m.sender, m.received_at
FROM archive.bodies b JOIN archive.messages m USING (message_key)
ORDER BY b.message_key, b.body_revision, b.content_type"""
FILES = """SELECT a.attachment_key, a.message_key, a.name, a.content_type, a.file_sha256, a.file_path
FROM archive.attachments a WHERE a.file_state = 'saved' ORDER BY a.attachment_key"""


def sql_string(value: str) -> str:
    return "'" + value.replace("'", "''") + "'"


@dataclass(frozen=True)
class Postgres:
    dsn_file: Path

    def scan(self) -> Scan:
        with duckdb.connect(":memory:") as db:
            db.execute("LOAD postgres")
            dsn = self.dsn_file.read_text().strip()
            db.execute(f"ATTACH {sql_string(dsn)} AS mail (TYPE POSTGRES, READ_ONLY)")
            db.execute("BEGIN TRANSACTION")
            query = "SELECT * FROM postgres_query('mail', ?)"
            session = db.execute(
                query,
                [
                    "SELECT current_user::text, current_setting('transaction_isolation') AS isolation, current_setting('transaction_read_only') AS readonly"
                ],
            ).fetchone()
            if session != ("analytics_reader", "repeatable read", "on"):
                raise ValueError("unexpected reader session")
            # Decode to UTC explicitly. DuckDB's Python TIMESTAMPTZ decoder otherwise
            # depends on optional third-party timezone data for the host locale.
            body_query = """SELECT * REPLACE (received_at AT TIME ZONE 'UTC' AS received_at)
                            FROM postgres_query('mail', ?)"""
            bodies = [
                Body(
                    message,
                    revision,
                    kind,
                    content,
                    subject,
                    sender,
                    received.replace(tzinfo=UTC),
                )
                for message, revision, kind, content, subject, sender, received in db.execute(
                    body_query, [BODIES]
                ).fetchall()
            ]
            files = [Attachment(*row) for row in db.execute(query, [FILES]).fetchall()]
            db.execute("COMMIT")
            return bodies, files
