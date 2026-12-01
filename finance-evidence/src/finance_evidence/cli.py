from __future__ import annotations

import argparse
import fcntl
import json
import os
import re
import sys
from collections import Counter, defaultdict
from collections.abc import Iterator
from contextlib import contextmanager
from datetime import UTC, datetime
from pathlib import Path
from uuid import uuid4

import duckdb

from . import html_tables, store, workbooks
from .mail import Fixtures, Mail, Postgres
from .model import Source, canonical


@contextmanager
def lock(folder: Path, check: bool) -> Iterator[None]:
    if check and not folder.exists():
        yield
        return
    if not check:
        folder.mkdir(parents=True, exist_ok=True, mode=0o700)
    fd = os.open(folder, os.O_RDONLY)
    try:
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        yield
    finally:
        os.close(fd)


def run(
    mail: Mail,
    output: Path,
    excel: Path | None,
    mappings: list[workbooks.Mapping],
    *,
    check: bool = False,
    currency: str = "unknown",
    html_version: str = "p1b-html-1",
) -> dict[str, int]:
    if currency != "unknown" and not re.fullmatch("[A-Z]{3}", currency):
        raise ValueError("invalid HTML currency")
    start = datetime.now(UTC)
    with (
        lock(output, check),
        duckdb.connect(":memory:" if check else str(output / "evidence.duckdb")) as db,
    ):
        db.execute("BEGIN TRANSACTION")
        db.execute(store.SCHEMA)
        counts: Counter[str] = Counter()
        options: dict[str, list[set[str]]] = defaultdict(list)
        bodies, attachments = mail.scan()
        # HTML default affects parsed currencies and must participate in extraction identity.
        version = (
            html_version if currency == "unknown" else f"{html_version}-{currency}"
        )
        for body in bodies:
            source = html_tables.extract(body, currency, version)
            _, candidates = store.record(db, source)
            options[body.message].append(candidates)
            counts["mail_bodies"] += 1
        for attachment in attachments:
            source = Source(
                {
                    "kind": "pdf",
                    "attachment_key": attachment.key,
                    "file_sha256": attachment.sha,
                },
                "unextracted",
                "",
                attachment.path,
            )
            sid, _ = store.record(db, source)
            # The message and attachment queries describe the same snapshot. Recompute inferred links on each pass.
            observations = options[attachment.message]
            target = None
            if (
                observations
                and len(observations[0]) == 1
                and all(x == observations[0] for x in observations)
            ):
                target = next(iter(observations[0]))
            db.execute(
                """DELETE FROM candidate_sources WHERE source_id=? AND link_kind='same_message'
                        AND candidate_id IS DISTINCT FROM ?""",
                [sid, target],
            )
            if target is not None:
                db.execute(
                    "INSERT INTO candidate_sources VALUES (?, ?, 'same_message') ON CONFLICT DO NOTHING",
                    [target, sid],
                )
            counts["pdfs_unextracted"] += 1
        if excel is not None:
            for path in sorted(excel.iterdir()):
                if path.is_file() and path.suffix.casefold() == ".xlsx":
                    source = workbooks.extract(
                        path, None if check else output, mappings
                    )
                    store.record(db, source)
                    counts["workbooks_" + source.state] += 1
        unresolved = store.resolve_legacy_versions(db, version, mappings)
        if unresolved:
            counts["sources_needing_rescan"] = unresolved
        store.refresh_candidates(db)
        for state, count in db.execute(
            "SELECT state,count(*) FROM current_extractions GROUP BY state"
        ).fetchall():
            counts["extractions_" + state] = count
        if not check:
            db.execute(
                "INSERT INTO runs VALUES(?,?,?,?,?)",
                [
                    uuid4().hex,
                    start,
                    datetime.now(UTC),
                    canonical(counts),
                    "success",
                ],
            )
        db.execute("COMMIT")
        if not check:
            store.publish(db, output)
        return dict(counts)


def main() -> int:
    parser = argparse.ArgumentParser(prog="finance-evidence")
    parser.add_argument("command", choices=["check", "run"])
    parser.add_argument("--config", type=Path, required=True)
    args = parser.parse_args()
    try:
        path: Path = args.config.resolve()
        cfg = json.loads(path.read_bytes())
        if set(cfg) - {
            "output",
            "fixture_dir",
            "postgres_dsn_file",
            "workbook_dir",
            "mapping_file",
            "html_currency",
        }:
            raise ValueError("unknown setting")
        if ("fixture_dir" in cfg) == ("postgres_dsn_file" in cfg):
            raise ValueError("select exactly one mail adapter")
        mail: Mail = (
            Fixtures(path.parent / cfg["fixture_dir"])
            if "fixture_dir" in cfg
            else Postgres(path.parent / cfg["postgres_dsn_file"])
        )
        mappings = (
            [
                workbooks.Mapping(**m)
                for m in json.loads((path.parent / cfg["mapping_file"]).read_bytes())
            ]
            if "mapping_file" in cfg
            else []
        )
        counts = run(
            mail,
            path.parent / cfg["output"],
            path.parent / cfg["workbook_dir"] if "workbook_dir" in cfg else None,
            mappings,
            check=args.command == "check",
            currency=cfg.get("html_currency", "unknown"),
        )
        print(canonical(counts))
        return 0
    except BlockingIOError:
        print("finance-evidence: busy", file=sys.stderr)
        return 1
    except Exception:
        # Dependencies may include private paths, row values or a DSN in error messages.
        print("finance-evidence: failed", file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main())
