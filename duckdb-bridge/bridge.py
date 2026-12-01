"""Read named DuckDB projections through a native database or Sibyl's app-owned socket."""

from __future__ import annotations

import argparse
from contextlib import closing, contextmanager
from dataclasses import dataclass, replace
from decimal import Decimal
import hmac
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import ipaddress
import json
import os
from pathlib import Path
import re
import socket
import sys
from typing import Iterator

NAME = re.compile(r"[A-Za-z_][A-Za-z0-9_]{0,127}")
ALIAS = re.compile(r"[A-Za-z_][A-Za-z0-9_-]{0,127}")
PAGE_SIZE = 128
SIBYL_MAX_PAGES = 5000
MAX_BODY = 4 * 1024 * 1024
SIBYL_HOME = Path.home() / "Library/Application Support/Sibyl-duckdb"


class RequestError(ValueError):
    pass


class SourceError(Exception):
    pass


class SchemaChanged(SourceError):
    pass


Fields = list[tuple[str, str, bool]]


def public_fields(fields: Fields, keys: tuple[str, ...]) -> Fields:
    return [(name, dtype, nullable and name not in keys) for name, dtype, nullable in fields]


def check_schema(fields: Fields, expected: Fields, keys: tuple[str, ...]):
    if public_fields(fields, keys) != expected:
        raise SchemaChanged("rediscover the table after a schema change")


def request_schema(columns, keys) -> Fields:
    if (not isinstance(columns, list) or not columns or not isinstance(keys, list)
            or not keys or not all(isinstance(k, str) for k in keys) or len(set(keys)) != len(keys)):
        raise RequestError()
    fields = []
    for c in columns:
        if (not isinstance(c, dict) or c.keys() - {"name", "type", "nullable"}
                or not isinstance(c.get("name"), str) or not c["name"]
                or not isinstance(c.get("type"), str) or not c["type"]
                or type(c.get("nullable", False)) is not bool):
            raise RequestError()
        fields.append((c["name"], c["type"], c.get("nullable", False)))
    names = {name for name, _, _ in fields}
    if len(names) != len(fields) or not set(keys) <= names:
        raise RequestError()
    return fields


def projection_sql(spec: dict) -> str:
    sql = spec["sql"].strip()
    if not re.match(r"(SELECT|WITH)\s", sql, re.I) or ";" in sql:
        raise ValueError("each projection must be one SELECT statement")
    return sql


@dataclass(frozen=True)
class Projection:
    sql: str
    keys: tuple[str, ...]
    alias: str = "published"

    @property
    def relation(self) -> str:
        return f"({self.sql}) AS {self.alias}"

    def order(self, *, quoted: bool) -> str:
        # Sibyl's query guard requires unquoted, qualified names. The independent
        # DuckDB reader can quote every key, including identifiers such as "order".
        return ", ".join(self.alias + "." + sql_identifier(key, quoted=quoted) for key in self.keys)


def sql_identifier(name: str, *, quoted: bool) -> str:
    if quoted:
        return '"' + name.replace('"', '""') + '"'
    if not NAME.fullmatch(name):
        raise SourceError("use a simple column alias for the Sibyl read interface")
    return name


def file_path(configured: str) -> Path:
    path = Path(configured).expanduser().resolve(strict=True)
    protected = SIBYL_HOME.resolve()
    if (not path.is_file() or path.is_relative_to(protected)
            or any(live.exists() and path.samefile(live) for live in
                   (protected / "sibyl.duckdb", protected / "sibyl_native.duckdb"))):
        raise ValueError("use an independent DuckDB database or Sibyl's app-owned socket")
    return path


class FileReader:
    def __init__(self, path: str):
        self.path = path

    @contextmanager
    def connect(self):
        import duckdb

        # A fixed, existing file, read-only at open. SQL cannot access the network or other files.
        with duckdb.connect(str(file_path(self.path)), read_only=True,
                            config={"enable_external_access": "false"}) as conn:
            yield conn

    def describe(self, projection: Projection) -> Fields:
        with self.connect() as conn:
            return self.describe_on(conn, projection)

    @staticmethod
    def describe_on(conn, projection: Projection) -> Fields:
        info = conn.execute(f"DESCRIBE SELECT * FROM {projection.relation}").fetchall()
        return [(row[0], row[1], row[2] != "NO") for row in info]

    def rows(self, original: Projection, projection: Projection, expected: Fields) -> Iterator[str]:
        # Catalog validation and all fetches share one read transaction.
        order = projection.order(quoted=True)
        sql = (f"SELECT CAST(CAST({projection.alias} AS JSON) AS VARCHAR),"
               f" count(*) OVER (PARTITION BY {order}) FROM {projection.relation}"
               f" ORDER BY {order}")
        with self.connect() as conn:
            conn.execute("BEGIN TRANSACTION")
            check_schema(self.describe_on(conn, original), expected, original.keys)
            cursor = conn.execute(sql)
            while batch := cursor.fetchmany(PAGE_SIZE):
                for record, occurrences in batch:
                    if occurrences != 1:
                        raise SourceError("duplicate primary key")
                    yield record


class SibylReader:
    def __init__(self, socket_path: str | None):
        from sibyl_agent.app_client import AppClient

        # The official client checks socket owner/mode, receipt identity, size and time limit.
        self.client = AppClient(Path(socket_path).expanduser() if socket_path else None, timeout=120)

    def query(self, sql: str, max_rows: int) -> list[dict]:
        result = self.client.query(sql, max_rows=max_rows)
        rows, columns = result["rows"], result["columns"]
        if (result.get("truncated") is not False or result["row_count"] != len(rows)
                or len(rows) > max_rows or len(set(columns)) != len(columns)):
            raise SourceError("incomplete Sibyl query")
        return [dict(zip(columns, row, strict=True)) for row in rows]

    def describe(self, projection: Projection) -> list[tuple[str, str, bool]]:
        rows = self.query(
            f"SELECT column_name, column_type, fields.null AS nullable "
            f"FROM (DESCRIBE SELECT * FROM {projection.relation}) AS fields",
            1024)
        return [(row["column_name"], row["column_type"], row["nullable"] != "NO") for row in rows]

    def rows(self, original: Projection, projection: Projection, expected: Fields) -> Iterator[str]:
        # Each socket query is its own transaction. Page inside ONE statement so concurrent
        # app writes never move rows between transactions. JSON string cells preserve cents,
        # dates, nulls and escaped newlines through the app's scalar-only query protocol.
        order = projection.order(quoted=False)
        sql = f"""WITH described AS (
            SELECT column_name, column_type, fields.null AS nullable, row_number() OVER () AS ord
            FROM (DESCRIBE SELECT * FROM {original.relation}) AS fields
        ), ranked AS (
            SELECT CAST(CAST({projection.alias} AS JSON) AS VARCHAR) AS payload,
                   row_number() OVER (ORDER BY {order}) AS rn,
                   count(*) OVER (PARTITION BY {order}) AS occurrences
            FROM {projection.relation}
        ), pages AS (
            SELECT (rn - 1) // {PAGE_SIZE} AS page, count(*) AS n, max(occurrences) AS occurrences,
                   string_agg(payload, '\n' ORDER BY rn) AS body
            FROM ranked GROUP BY page
        )
        SELECT -1 AS page, count(*) AS n, 1 AS occurrences,
               string_agg(CAST(CAST(described AS JSON) AS VARCHAR), '\n' ORDER BY ord) AS body
        FROM described UNION ALL SELECT * FROM pages ORDER BY page"""
        try:
            response = self.query(sql, SIBYL_MAX_PAGES)
        except Exception:
            # A renamed/deleted column can prevent the statement from binding at all.
            # Recheck for a useful conflict status, without ever retrying the data read.
            check_schema(self.describe(original), expected, original.keys)
            raise
        if not response or response[0]["page"] != -1:
            raise SourceError("missing Sibyl schema receipt")
        meta, *pages = response
        fields = [json.loads(line) for line in meta["body"].split("\n")]
        if meta["n"] != len(fields) or [field["ord"] for field in fields] != list(range(1, len(fields) + 1)):
            raise SourceError("incomplete Sibyl schema receipt")
        check_schema([(f["column_name"], f["column_type"], f["nullable"] != "NO") for f in fields],
                     expected, original.keys)
        for page_no, page in enumerate(pages):
            rows = page["body"].split("\n")
            if (page["page"] != page_no or page["n"] != len(rows) or page["occurrences"] != 1
                    or not 1 <= len(rows) <= PAGE_SIZE
                    or (page_no + 1 < len(pages) and len(rows) != PAGE_SIZE)):
                raise SourceError("incomplete Sibyl page")
            yield from rows


@dataclass
class Source:
    reader: FileReader | SibylReader
    tables: dict[str, Projection]

    def schema(self, name: str) -> dict:
        projection = self.tables[name]
        fields = self.reader.describe(projection)
        names = {k for k, _, _ in fields}
        if (not fields or len(names) != len(fields) or not set(projection.keys) <= names
                or any(not isinstance(k, str) or not k or not isinstance(t, str) or not t for k, t, _ in fields)):
            raise SourceError("invalid projection schema")
        columns = [{"name": k, "type": t, "nullable": optional}
                   for k, t, optional in public_fields(fields, projection.keys)]
        return {"name": name, "columns": columns, "primary_key": list(projection.keys)}

    def rows(self, name: str, fields: Fields, keys: list[str]) -> Iterator[bytes]:
        original = self.tables[name]
        if tuple(keys) != original.keys:
            raise SchemaChanged("rediscover the table after a primary key change")
        projection = original
        # Some DuckDB releases encode DECIMAL and 128-bit integers through DOUBLE when
        # casting a STRUCT to JSON. Preserve their decimal text inside the transport.
        # DuckDB resolves a bare identifier to a column before considering table aliases.
        # Both readers cast this identifier to a JSON struct, so it must name the whole row.
        column_names = {field.casefold() for field, _, _ in fields}
        alias = "published"
        suffix = 0
        while alias in column_names:
            suffix += 1
            alias = f"published_{suffix}"
        projection = replace(projection, alias=alias)
        exact = []
        for field, dtype, _ in fields:
            if re.fullmatch(r"DECIMAL\(\d+,\d+\)|U?HUGEINT", dtype):
                exact.append(field)
            elif re.search(r"DECIMAL\(|HUGEINT", dtype):
                raise SourceError("publish nested exact numbers as scalar columns")
        if exact:
            casts = []
            for field in exact:
                identifier = sql_identifier(field, quoted=isinstance(self.reader, FileReader))
                casts.append(f"CAST({identifier} AS VARCHAR) AS {identifier}")
            sql = f"SELECT * REPLACE ({', '.join(casts)}) FROM {projection.relation}"
            projection = replace(projection, sql=sql)
        count = 0
        for raw in self.reader.rows(original, projection, fields):
            row = json.loads(raw, parse_float=Decimal, parse_constant=invalid_constant)
            for field in exact:
                if row[field] is not None:
                    row[field] = Decimal(row[field])
            key = tuple(row[k] for k in projection.keys)
            if any(not isinstance(k, (str, int, Decimal)) for k in key):
                raise SourceError("projection needs unique, non-null, scalar keys")
            count += 1
            if exact:
                raw = encode_json(row)
            yield b'{"row":' + raw.encode("utf-8") + b'}\n'
        yield f'{{"done":true,"count":{count}}}\n'.encode("ascii")


def encode_json(value) -> str:
    if isinstance(value, Decimal):
        if not value.is_finite():
            raise SourceError("non-finite JSON number")
        return str(value)
    if isinstance(value, dict):
        return "{" + ",".join(json.dumps(k) + ":" + encode_json(v) for k, v in value.items()) + "}"
    if isinstance(value, list):
        return "[" + ",".join(encode_json(v) for v in value) + "]"
    return json.dumps(value, allow_nan=False, ensure_ascii=False)


def invalid_constant(_: str):
    raise SourceError("non-finite JSON number")


def parse_config(data: dict) -> dict[str, Source]:
    sources = {}
    for alias, config in data["sources"].items():
        if not ALIAS.fullmatch(alias):
            raise ValueError("invalid source alias")
        if config["kind"] == "duckdb":
            reader = FileReader(str(file_path(config["path"])))
        elif config["kind"] == "sibyl":
            reader = SibylReader(config.get("socket"))
        else:
            raise ValueError("unsupported source kind")
        tables = {}
        for name, spec in config["tables"].items():
            keys = spec["primary_key"]
            if (not ALIAS.fullmatch(name) or not isinstance(keys, list) or not keys
                    or not all(isinstance(k, str) and NAME.fullmatch(k) for k in keys)
                    or len(set(keys)) != len(keys)):
                raise ValueError("invalid table alias or primary key")
            tables[name] = Projection(projection_sql(spec), tuple(keys))
        if not tables:
            raise ValueError("configure at least one published projection")
        sources[alias] = Source(reader, tables)
    if not sources:
        raise ValueError("configure at least one source")
    return sources


class Bridge(ThreadingHTTPServer):
    def __init__(self, address, token: str, sources: dict[str, Source]):
        token = token.strip()
        if not token:
            raise ValueError("the bridge token is required")
        self.credential = ("Bearer " + token).encode("ascii")
        self.sources = sources
        if ipaddress.ip_address(address[0]).version == 6:
            self.address_family = socket.AF_INET6
        super().__init__(address, Handler)


class Handler(BaseHTTPRequestHandler):
    timeout = 150

    def log_message(self, fmt, *args):
        # Never log uploaded headers, SQL, source paths, or returned finance rows.
        pass

    def reply(self, status: int, value: dict):
        body = json.dumps(value, allow_nan=False).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_POST(self):
        auth = self.headers.get("Authorization", "").encode("latin-1")
        if not hmac.compare_digest(auth, self.server.credential):
            self.reply(401, {"error": "unauthorized"})
            return
        if self.path not in ("/v1/discover", "/v1/rows"):
            self.reply(404, {"error": "unknown_operation"})
            return
        started = False
        try:
            length = self.headers.get("Content-Length", "")
            if not length.isascii() or not length.isdigit() or len(length) > 8:
                raise RequestError()
            size = int(length)
            if not 0 <= size <= MAX_BODY:
                raise RequestError()
            request = json.loads(self.rfile.read(size))
            if not isinstance(request, dict) or not isinstance(request.get("source"), str):
                raise RequestError()
            source = self.server.sources.get(request["source"])
            if source is None:
                self.reply(404, {"error": "unknown_source"})
                return
            if self.path == "/v1/discover":
                if request.keys() - {"source", "tables"}:
                    raise RequestError()
                names = request.get("tables")
                if names is None:
                    names = []
                if (not isinstance(names, list) or not all(isinstance(n, str) and n in source.tables for n in names)
                        or len(names) != len(set(names))):
                    raise RequestError()
                self.reply(200, {"tables": [source.schema(n) for n in names or sorted(source.tables)]})
            else:
                if (request.keys() != {"source", "table", "columns", "primary_key"} or not isinstance(request["table"], str)
                        or request["table"] not in source.tables):
                    raise RequestError()
                fields = request_schema(request["columns"], request["primary_key"])
                with closing(source.rows(request["table"], fields, request["primary_key"])) as stream:
                    first = next(stream)
                    self.send_response(200)
                    self.send_header("Content-Type", "application/x-ndjson")
                    self.end_headers()
                    started = True
                    self.wfile.write(first)
                    for line in stream:
                        self.wfile.write(line)
        except SchemaChanged:
            if not started:
                self.reply(409, {"error": "schema_changed"})
        except (RequestError, json.JSONDecodeError, UnicodeDecodeError):
            if not started:
                self.reply(400, {"error": "invalid_request"})
        except (BrokenPipeError, ConnectionResetError):
            pass
        except Exception:
            # A source failure after any streamed row must EOF without the completion receipt.
            if not started:
                self.reply(503, {"error": "source_unavailable"})
        finally:
            self.close_connection = True


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--config", type=Path, required=True)
    parser.add_argument("--bind", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=8476)
    args = parser.parse_args()
    if not ipaddress.ip_address(args.bind).is_loopback:
        parser.error("use a loopback bind and a private authenticated TLS tunnel for other hosts")
    try:
        sources = parse_config(json.loads(args.config.read_text(encoding="utf-8")))
        with Bridge((args.bind, args.port), os.environ["HELIX_FOUNDRY_DUCKDB_BRIDGE_TOKEN"], sources) as server:
            server.serve_forever()
    except (KeyError, OSError, ValueError, ImportError, TypeError) as exc:
        sys.exit(f"Could not start DuckDB bridge ({type(exc).__name__}); check the config, runtime and token.")


if __name__ == "__main__":
    main()
