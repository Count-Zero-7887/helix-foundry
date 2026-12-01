from contextlib import closing
from decimal import Decimal
from http.client import HTTPConnection
import json
from pathlib import Path
from tempfile import TemporaryDirectory
from threading import Thread
import unittest
from unittest.mock import patch

import duckdb

import bridge


class QueryFixture:
    """Implements the app query receipt with DuckDB, including the app's scalar/row cap."""

    def __init__(self):
        self.db = duckdb.connect(":memory:")
        self.calls = []

    def query(self, sql, max_rows):
        self.calls.append(sql)
        cursor = self.db.execute(f"SELECT * FROM ({sql}) AS result LIMIT {max_rows + 1}")
        names = [c[0] for c in cursor.description]
        result = cursor.fetchall()
        return {"columns": names if result else [], "rows": result[:max_rows],
                "row_count": min(len(result), max_rows), "truncated": len(result) > max_rows}


def expected_request(source, name="rows", alias="finance"):
    table = source.schema(name)
    return {"source": alias, "table": name, "columns": table["columns"], "primary_key": table["primary_key"]}


def read(source, name):
    request = expected_request(source, name)
    return source.rows(name, bridge.request_schema(request["columns"], request["primary_key"]), request["primary_key"])


class BridgeTest(unittest.TestCase):
    def setUp(self):
        temp = TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.path = str(Path(temp.name) / "finance.duckdb")
        with duckdb.connect(self.path) as db:
            db.execute("CREATE TABLE ledger (id BIGINT, cents BIGINT, due DATE, cost DECIMAL(18,4), memo VARCHAR)")
            db.execute("""INSERT INTO ledger VALUES
                (2, 9007199254740993, DATE '2026-03-03', 12345678901234.1234, NULL),
                (1, -300, DATE '2026-03-01', NULL, ?)""", ['line one\nline "two"'])
        self.spec = {"sources": {"finance": {"kind": "duckdb", "path": self.path,
            "tables": {"rows": {"sql": "SELECT * FROM ledger", "primary_key": ["id"]}}}}}
        self.sources = bridge.parse_config(self.spec)
        self.source = self.sources["finance"]

    def serve(self):
        server = bridge.Bridge(("127.0.0.1", 0), "test-token", self.sources)
        self.addCleanup(server.server_close)
        t = Thread(target=server.serve_forever, kwargs={"poll_interval": 0.02}, daemon=True)
        t.start()
        self.addCleanup(t.join)
        self.addCleanup(server.shutdown)
        return server.server_port

    def request(self, port, path, body, bearer="test-token"):
        with closing(HTTPConnection("127.0.0.1", port, timeout=5)) as conn:
            conn.request("POST", path, json.dumps(body), {"Authorization": "Bearer " + bearer})
            res = conn.getresponse()
            return res.status, res.read()

    def test_real_db_types_precision_and_refresh(self):
        port = self.serve()
        status, body = self.request(port, "/v1/discover", {"source": "finance", "tables": ["rows"]})
        self.assertEqual(status, 200)
        table, = json.loads(body)["tables"]
        self.assertEqual(table["primary_key"], ["id"])
        self.assertIn({"name": "cost", "type": "DECIMAL(18,4)", "nullable": True}, table["columns"])
        body_args = (port, "/v1/rows", {"source": "finance", "table": "rows",
                     "columns": table["columns"], "primary_key": table["primary_key"]})
        status, body = self.request(*body_args)
        self.assertEqual(status, 200)
        a, b, done = [json.loads(line, parse_float=Decimal) for line in body.splitlines()]
        self.assertEqual(a["row"]["memo"], 'line one\nline "two"')
        self.assertEqual(b["row"]["cents"], 9007199254740993)
        self.assertEqual(b["row"]["due"], "2026-03-03")
        self.assertIsNone(b["row"]["memo"])
        self.assertEqual(b["row"]["cost"], Decimal("12345678901234.1234"))
        self.assertEqual(done, {"done": True, "count": 2})
        with duckdb.connect(self.path) as writer:
            writer.execute("UPDATE ledger SET cents = 33 WHERE id = 1")
        self.assertEqual(json.loads(self.request(*body_args)[1].splitlines()[0])["row"]["cents"], 33)

    def test_source_columns_cannot_shadow_the_whole_row(self):
        socket_reader = bridge.SibylReader.__new__(bridge.SibylReader)
        socket_reader.client = QueryFixture()
        self.addCleanup(socket_reader.client.db.close)
        for reader in (self.source.reader, socket_reader):
            for exact in (False, True):
                with self.subTest(reader=type(reader).__name__, exact=exact):
                    sql = "SELECT 1 AS id, 'sent' AS published, 2 AS PUBLISHED_1"
                    expected = {"id": 1, "published": "sent", "PUBLISHED_1": 2}
                    if exact:
                        sql += ", CAST(1.2345 AS DECIMAL(18,4)) AS amount"
                        expected["amount"] = Decimal("1.2345")
                    source = bridge.Source(reader, {"events": bridge.Projection(sql, ("id",))})
                    frames = [json.loads(line, parse_float=Decimal) for line in read(source, "events")]
                    self.assertEqual(frames, [{"row": expected}, {"done": True, "count": 1}])

    def test_reserved_key_and_large_integers_keep_their_identity(self):
        self.source.tables["exact"] = bridge.Projection(
            """SELECT 170141183460469231731687303715884105726::HUGEINT AS "order", DATE '2026-03-31' AS "as" """,
            ("order",))
        frames = [json.loads(line) for line in read(self.source, "exact")]
        self.assertEqual(frames[0]["row"]["order"], 170141183460469231731687303715884105726)
        self.assertEqual(frames[1], {"done": True, "count": 1})

    def test_read_only_and_external_access_disabled(self):
        with self.source.reader.connect() as conn:
            with self.assertRaises(duckdb.Error):
                conn.execute("CREATE TABLE denied (id INT)")
            self.assertEqual(conn.execute("SELECT current_setting('enable_external_access')").fetchone(), (False,))

    def test_trust_boundary(self):
        port = self.serve()
        cases = [
            ("/v1/discover", {"source": "finance"}, "", 401),
            ("/v1/discover", {"source": "unknown"}, "test-token", 404),
            ("/v1/discover", {"source": "finance", "tables": ["unpublished"]}, "test-token", 400),
            ("/v1/discover", {"source": "finance", "tables": ""}, "test-token", 400),
            ("/v1/rows", {"source": "finance", "table": "ledger"}, "test-token", 400),
            ("/v1/rows", {"source": "finance", "table": "rows", "sql": "SELECT 1"}, "test-token", 400)]
        for path, body, token, status in cases:
            with self.subTest(body=body):
                self.assertEqual(self.request(port, path, body, token)[0], status)
        with patch.object(bridge, "SIBYL_HOME", Path(self.path).parent):
            with self.assertRaises(ValueError):
                bridge.parse_config(self.spec)
        self.assertFalse(Path(self.path + "-missing").exists())
        with self.assertRaises(OSError):
            bridge.file_path(self.path + "-missing")
        self.assertFalse(Path(self.path + "-missing").exists())

    def test_duplicate_source_rows_abort_and_empty_is_complete(self):
        self.source.tables["rows"] = bridge.Projection(
            "SELECT 1 AS id UNION ALL SELECT 2 AS id UNION ALL SELECT 2 AS id", ("id",))
        port = self.serve()
        status, stream = self.request(port, "/v1/rows", expected_request(self.source))
        self.assertEqual(status, 200)
        self.assertEqual([json.loads(s) for s in stream.splitlines()], [{"row": {"id": 1}}])
        self.source.tables["rows"] = bridge.Projection("SELECT NULL AS id", ("id",))
        status, body = self.request(port, "/v1/rows", expected_request(self.source))
        self.assertEqual(status, 503)
        self.assertEqual(json.loads(body), {"error": "source_unavailable"})
        self.source.tables["rows"] = bridge.Projection("SELECT * FROM ledger WHERE FALSE", ("id",))
        self.assertEqual(list(read(self.source, "rows")), [b'{"done":true,"count":0}\n'])

    def test_schema_change_aborts_before_first_row_even_when_empty(self):
        socket_reader = bridge.SibylReader.__new__(bridge.SibylReader)
        socket_reader.client = QueryFixture()
        self.addCleanup(socket_reader.client.db.close)
        self.sources["socket"] = bridge.Source(socket_reader, {})
        port = self.serve()
        for alias in ("finance", "socket"):
            source = self.sources[alias]
            def install_view(query):
                if alias == "finance":
                    with duckdb.connect(self.path) as writer:
                        writer.execute("CREATE OR REPLACE VIEW shadow AS " + query)
                else:
                    socket_reader.client.db.execute("CREATE OR REPLACE VIEW shadow AS " + query)
            for empty in (False, True):
                with self.subTest(alias=alias, empty=empty):
                    suffix = " WHERE FALSE" if empty else ""
                    install_view("SELECT 1 AS id, 9::BIGINT AS amount" + suffix)
                    source.tables["rows"] = bridge.Projection("SELECT * FROM shadow", ("id",))
                    request = expected_request(source, alias=alias)
                    install_view("SELECT 1 AS id, 12345678901234.1234::DECIMAL(18,4) AS amount" + suffix)
                    status, body = self.request(port, "/v1/rows", request)
                    self.assertEqual((status, json.loads(body)), (409, {"error": "schema_changed"}))
                    latest = expected_request(source, alias=alias)
                    status, body = self.request(port, "/v1/rows", latest)
                    self.assertEqual(status, 200)
                    frames = [json.loads(line, parse_float=Decimal) for line in body.splitlines()]
                    if not empty:
                        self.assertEqual(frames[0]["row"]["amount"], Decimal("12345678901234.1234"))
                    self.assertEqual(frames[-1], {"done": True, "count": int(not empty)})
                    latest["columns"].reverse()
                    self.assertEqual(self.request(port, "/v1/rows", latest)[0], 409)
        with self.subTest("primary key drift"):
            req = expected_request(self.source)
            req["primary_key"] = ["amount"]
            self.assertEqual(self.request(port, "/v1/rows", req)[0], 409)

    def test_socket_pagination_and_rejected_receipt(self):
        reader = bridge.SibylReader.__new__(bridge.SibylReader)
        reader.client = QueryFixture()
        self.addCleanup(reader.client.db.close)
        spec = bridge.Projection("""SELECT range AS id,
            CASE WHEN range = 1 THEN 'first\nsecond' ELSE NULL END AS note FROM range(5401)""", ("id",))
        source = bridge.Source(reader, {"scoped": spec})
        self.assertIn({"name": "id", "type": "BIGINT", "nullable": False}, source.schema("scoped")["columns"])
        frames = [json.loads(line) for line in read(source, "scoped")]
        self.assertEqual(frames[-1], {"done": True, "count": 5401})
        self.assertEqual([r["row"]["id"] for r in frames[:-1]], list(range(5401)))
        self.assertEqual(frames[1]["row"]["note"], "first\nsecond")
        self.assertEqual(len(reader.client.calls), 3)  # two explicit discoveries + ONE consistent schema/data query
        with patch.object(bridge, "SIBYL_MAX_PAGES", 2):
            with self.assertRaises(bridge.SourceError):
                list(read(source, "scoped"))
        source.tables["scoped"] = bridge.Projection("SELECT range % 2 AS id FROM range(280)", ("id",))
        with self.assertRaises(bridge.SourceError):
            list(read(source, "scoped"))


if __name__ == "__main__":
    unittest.main()
