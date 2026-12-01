"""The evidence store has one writer. Each published file is independently readable."""

from __future__ import annotations

import os
from datetime import UTC, datetime
from pathlib import Path
from uuid import uuid4

import duckdb

from .mail import sql_string
from .model import Source, canonical, digest
from .workbooks import Mapping, matching_mappings

SCHEMA = """
CREATE TABLE IF NOT EXISTS sources (
    source_id VARCHAR PRIMARY KEY, reference VARCHAR NOT NULL, kind VARCHAR NOT NULL,
    file_sha256 VARCHAR, body_revision VARCHAR, path VARCHAR, state VARCHAR NOT NULL,
    first_seen TIMESTAMPTZ DEFAULT now());
CREATE TABLE IF NOT EXISTS candidates (candidate_id VARCHAR PRIMARY KEY, state VARCHAR NOT NULL);
CREATE TABLE IF NOT EXISTS extractions (
    extraction_id VARCHAR PRIMARY KEY, source_id VARCHAR NOT NULL, reference VARCHAR NOT NULL,
    field VARCHAR NOT NULL, role VARCHAR, raw_text VARCHAR NOT NULL, amount DECIMAL(18,2),
    currency VARCHAR NOT NULL, state VARCHAR NOT NULL, attribution VARCHAR NOT NULL,
    extraction_version VARCHAR NOT NULL, candidate_id VARCHAR, vendor VARCHAR, invoice_number VARCHAR);
CREATE TABLE IF NOT EXISTS candidate_sources (
    candidate_id VARCHAR NOT NULL, source_id VARCHAR NOT NULL, link_kind VARCHAR NOT NULL,
    PRIMARY KEY (candidate_id, source_id, link_kind));
CREATE TABLE IF NOT EXISTS runs (
    run_id VARCHAR PRIMARY KEY, started TIMESTAMPTZ, finished TIMESTAMPTZ, counts VARCHAR, outcome VARCHAR);
ALTER TABLE sources ADD COLUMN IF NOT EXISTS active_extraction_version VARCHAR;
CREATE VIEW IF NOT EXISTS current_extractions AS
    SELECT e.* FROM extractions AS e JOIN sources AS s USING (source_id)
    WHERE s.state = 'extracted' AND e.extraction_version = s.active_extraction_version;
CREATE OR REPLACE VIEW invoice_observations AS
    SELECT extraction_id, candidate_id, vendor, invoice_number, amount, currency, role, attribution,
           reference, raw_text, state FROM current_extractions
    WHERE field = 'amount' AND candidate_id IS NOT NULL;
"""
TABLES = (
    "sources",
    "candidates",
    "extractions",
    "current_extractions",
    "candidate_sources",
    "runs",
    "invoice_observations",
)


def record(db: duckdb.DuckDBPyConnection, source: Source) -> tuple[str, set[str]]:
    reference = canonical(source.ref)
    source_id = digest(reference)
    db.execute(
        """INSERT INTO sources (source_id,reference,kind,file_sha256,body_revision,path,state,active_extraction_version)
        VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(source_id) DO UPDATE
        SET state=excluded.state, active_extraction_version=excluded.active_extraction_version
        WHERE sources.state IS DISTINCT FROM excluded.state
           OR sources.active_extraction_version IS DISTINCT FROM excluded.active_extraction_version""",
        [
            source_id,
            reference,
            source.ref["kind"],
            source.ref.get("file_sha256"),
            source.ref.get("body_revision"),
            source.path,
            source.state,
            source.version,
        ],
    )
    invoices: set[str] = set()
    params: list[list[object]] = []
    for item in source.values:
        ref = canonical({**source.ref, "locator": item.locator})
        candidate = item.invoice
        cid = candidate.key if candidate else None
        if cid:
            invoices.add(cid)
        params.append(
            [
                digest(ref, item.field, source.version),
                source_id,
                ref,
                item.field,
                item.role,
                item.raw,
                item.amount,
                item.currency,
                item.state,
                item.attribution,
                source.version,
                cid,
                candidate.vendor if candidate else None,
                candidate.number if candidate else None,
            ]
        )
    if params:
        db.executemany(
            "INSERT INTO extractions VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT DO NOTHING",
            params,
        )
    return source_id, invoices


def resolve_legacy_versions(
    db: duckdb.DuckDBPyConnection, html_version: str, mappings: list[Mapping]
) -> int:
    # Older writers kept no receipt for a parser that produced zero values. A
    # single historical version alone cannot identify the intended interpretation.
    sources = db.execute("""SELECT s.source_id, s.kind, s.reference->>'$.file_name',
               list(DISTINCT e.extraction_version)
        FROM sources AS s JOIN extractions AS e USING (source_id)
        WHERE s.state='extracted' AND s.active_extraction_version IS NULL
        GROUP BY ALL""").fetchall()
    resolved = []
    for source_id, kind, filename, versions in sources:
        expected = html_version
        if kind == "excel":
            matches = matching_mappings(filename, mappings)
            if len(matches) != 1:
                continue
            expected = matches[0].version
        if versions == [expected]:
            resolved.append((expected, source_id))
    if resolved:
        db.executemany(
            "UPDATE sources SET active_extraction_version=? WHERE source_id=?", resolved
        )
    return len(sources) - len(resolved)


def refresh_candidates(db: duckdb.DuckDBPyConnection) -> None:
    db.execute("""INSERT INTO candidate_sources
        SELECT DISTINCT candidate_id, source_id, 'extraction' FROM current_extractions
        WHERE candidate_id IS NOT NULL ON CONFLICT DO NOTHING""")
    db.execute("""INSERT INTO candidates
        SELECT DISTINCT candidate_id, 'pending' FROM current_extractions
        WHERE candidate_id IS NOT NULL ON CONFLICT DO NOTHING""")
    db.execute("""DELETE FROM candidate_sources AS l WHERE link_kind='extraction'
        AND NOT EXISTS (SELECT 1 FROM current_extractions AS e
                        WHERE e.source_id=l.source_id AND e.candidate_id=l.candidate_id)""")
    db.execute("""DELETE FROM candidates AS c WHERE NOT EXISTS (
        SELECT 1 FROM current_extractions AS e WHERE e.candidate_id=c.candidate_id)""")
    db.execute("""DELETE FROM candidate_sources AS l WHERE link_kind='same_message'
        AND NOT EXISTS (SELECT 1 FROM candidates AS c WHERE c.candidate_id=l.candidate_id)""")
    db.execute("""UPDATE candidates SET state = CASE WHEN candidate_id IN (
        SELECT candidate_id FROM current_extractions WHERE attribution='authored' AND state='parsed'
          AND currency <> 'unknown' AND amount IS NOT NULL AND candidate_id IS NOT NULL
        GROUP BY candidate_id, role, currency HAVING count(DISTINCT amount)>1
    ) THEN 'changed' ELSE 'pending' END""")


def publish(db: duckdb.DuckDBPyConnection, output: Path) -> Path:
    directory = output / "snapshots"
    directory.mkdir(exist_ok=True)
    stamp = datetime.now(UTC).strftime("%Y%m%dT%H%M%S%fZ")
    name = f"evidence-{stamp}-{uuid4().hex}.duckdb"
    tmp = directory / ("." + name)
    pointer = directory / (".current-" + uuid4().hex)
    final = directory / name
    source_db = db.execute("SELECT current_database()").fetchone()
    assert source_db is not None and source_db[0] == "evidence"
    try:
        db.execute(f"ATTACH {sql_string(str(tmp))} AS publication")
        try:
            db.execute("COPY FROM DATABASE evidence TO publication")
        finally:
            db.execute("DETACH publication")
        with duckdb.connect(str(tmp), read_only=True) as snapshot:
            for table in TABLES:
                if (
                    snapshot.execute(f"SELECT count(*) FROM {table}").fetchone()
                    != db.execute(f"SELECT count(*) FROM {table}").fetchone()
                ):
                    raise ValueError("snapshot verification failed")
        tmp.chmod(0o400)
        os.replace(tmp, final)
        with pointer.open("x") as f:
            f.write(name + "\n")
            f.flush()
            os.fsync(f.fileno())
        os.replace(pointer, directory / "current")
        # Never prune the advertised target, including after a wall-clock adjustment.
        previous = sorted(
            (p for p in directory.glob("evidence-*.duckdb") if p != final), reverse=True
        )
        for old in previous[13:]:
            old.unlink()
        return final
    finally:
        tmp.unlink(missing_ok=True)
        pointer.unlink(missing_ok=True)
