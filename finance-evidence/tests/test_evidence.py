from __future__ import annotations

import hashlib
import json
import os
import shutil
import subprocess
import sys
from dataclasses import replace
from decimal import Decimal
from pathlib import Path
from unittest.mock import MagicMock, patch
from zipfile import ZipFile

import duckdb
import pytest
from openpyxl import Workbook

from finance_evidence import html_tables, store
from finance_evidence.cli import lock, run
from finance_evidence.mail import BODIES, FILES, Fixtures, Postgres
from finance_evidence.model import canonical, digest, parse_amount
from finance_evidence.workbooks import Mapping

FIXTURE_PATH = Path(__file__).resolve().parents[2] / "plans/tasks/p1-fixtures"
FIXTURES = Fixtures(FIXTURE_PATH)
EXPECTED = json.loads((FIXTURE_PATH / "expected.json").read_text())
BODIES_FIX, FILES_FIX = FIXTURES.scan()
M1 = next(
    b
    for b in BODIES_FIX
    if b.revision == EXPECTED["extraction_id_example"]["reference"]["body_revision"]
)
M2 = next(b for b in BODIES_FIX if b.message == FILES_FIX[0].message)
HTML_TABLE = (
    "<table><tr><th>Invoice #</th><th>Supplier</th><th>Total</th></tr>{}</table>"
)


class Rows:
    def __init__(self, bodies, files=()):
        self.bodies, self.files = bodies, files

    def scan(self):
        return self.bodies, self.files


def body(markup, template=M2):
    return replace(template, body=markup, revision=digest(markup))


def row(number, amount, supplier="Made-Up Vendor LLC"):
    return f"<tr><td>{number}</td><td>{supplier}</td><td>{amount}</td></tr>"


def current(folder):
    snaps = folder / "snapshots"
    return snaps / (snaps / "current").read_text().strip()


def query(snapshot, sql):
    with duckdb.connect(str(snapshot), read_only=True) as db:
        return db.execute(sql).fetchall()


def manifest(directory):
    return {
        str(p.relative_to(directory)): hashlib.sha256(p.read_bytes()).hexdigest()
        for p in directory.rglob("*")
        if p.is_file()
    }


def test_fixture_locator_and_worked_identity():
    item = html_tables.extract(M1, "unknown")
    expected = EXPECTED["extraction_id_example"]
    amounts = [v for v in item.values if v.role]
    assert [
        {"locator": v.locator, "text": v.raw, "role": v.role} for v in amounts
    ] == EXPECTED["locators"]["m1 first revision"]
    ref = {**item.ref, "locator": amounts[0].locator}
    assert ref == expected["reference"]
    assert (
        digest(canonical(ref), expected["field"], item.version)
        == expected["extraction_id"]
    )
    assert all(v.invoice.number == "1001" for v in item.values)
    assert all("0999" not in v.raw for v in item.values)


def test_fixtures_corrections_types_pdf_and_same_byte_messages(tmp_path):
    clone = replace(M1, message="m.another-distinct-message")
    run(Rows(BODIES_FIX + [clone], FILES_FIX), tmp_path, None, [])
    s = current(tmp_path)
    assert query(s, "SELECT state FROM candidates") == [("changed",)]
    assert {
        v[0]
        for v in query(
            s, "SELECT DISTINCT amount FROM invoice_observations WHERE role='total'"
        )
    } == {Decimal(4500), Decimal(4750), Decimal(5400)}
    assert query(s, "SELECT count(*) FROM sources WHERE kind='mail_body'") == [(6,)]
    references = [
        json.loads(r[0])
        for r in query(s, "SELECT reference FROM sources WHERE kind='mail_body'")
    ]
    m3 = [
        r
        for r in references
        if any(
            b.message == r["message_key"] and b.content_type == "text"
            for b in BODIES_FIX
        )
    ]
    assert {r["content_type"] for r in m3} == {"text", "html"}
    assert len({r["body_revision"] for r in m3}) == 1
    assert query(s, "SELECT file_sha256,state FROM sources WHERE kind='pdf'") == [
        (EXPECTED["pdf"]["file_sha256"], "unextracted")
    ]
    assert query(
        s, "SELECT count(*) FROM candidate_sources WHERE link_kind='same_message'"
    ) == [(1,)]
    originals = {(b.message, b.revision): b.body for b in BODIES_FIX}
    for (raw_ref,) in query(s, "SELECT reference FROM invoice_observations"):
        ref = json.loads(raw_ref)
        if ref["message_key"] != clone.message:
            assert (
                digest(originals[ref["message_key"], ref["body_revision"]])
                == ref["body_revision"]
            )


@pytest.mark.parametrize("old", ["1001", "0999"])
@pytest.mark.parametrize(
    "quote",
    [
        "<blockquote>{}</blockquote>",
        '<div id="divRplyFwdMsg"></div>{}',
        '<div class="gmail_quote">{}</div>',
    ],
)
def test_authored_and_quoted_invoices(tmp_path, old, quote):
    doc = HTML_TABLE.format(row("1001", "4900 USD")) + quote.format(
        HTML_TABLE.format(row(old, "4500 USD"))
    )
    run(Rows([body(doc)]), tmp_path, None, [])
    s = current(tmp_path)
    observations = query(
        s,
        "SELECT invoice_number,amount,attribution,reference FROM invoice_observations ORDER BY attribution",
    )
    assert [o[:3] for o in observations] == [
        ("1001", Decimal(4900), "authored"),
        (old, Decimal(4500), "quoted"),
    ]
    assert [json.loads(o[3])["locator"]["table"] for o in observations] == [0, 1]
    assert query(s, "SELECT count(*) FROM candidates WHERE state='changed'") == [(0,)]


def test_ambiguous_and_missing_ids(tmp_path):
    doc = HTML_TABLE.format(
        row("1001", "10 USD") + row("0999", "12 USD") + row("", "16 USD", "")
    )
    doc += HTML_TABLE.format(row("", "20 USD", "Other Vendor"))
    run(Rows([body(doc)], FILES_FIX), tmp_path, None, [])
    s = current(tmp_path)
    assert query(
        s,
        "SELECT amount FROM extractions WHERE role='total' AND candidate_id IS NULL ORDER BY amount",
    ) == [(Decimal(16),), (Decimal(20),)]
    assert query(
        s, "SELECT count(*) FROM candidate_sources WHERE link_kind='same_message'"
    ) == [(0,)]


@pytest.mark.parametrize("early", [False, True])
def test_pdf_correction_in_either_order(tmp_path, early):
    original = body(HTML_TABLE.format(row("1001", "1 USD")))
    corrected = body(HTML_TABLE.format(row("1002", "2 USD")))
    run(Rows([original], FILES_FIX if early else []), tmp_path, None, [])
    first = current(tmp_path)
    run(Rows([corrected, original], FILES_FIX), tmp_path, None, [])
    second = current(tmp_path)
    sql = "SELECT count(*) FROM candidate_sources WHERE link_kind='same_message'"
    assert query(first, sql) == [(int(early),)]
    assert query(second, sql) == [(0,)]
    assert query(second, "SELECT file_sha256 FROM sources WHERE kind='pdf'") == [
        (EXPECTED["pdf"]["file_sha256"],)
    ]


@pytest.mark.parametrize(
    ("raw", "separator", "default", "amount", "cur"),
    [
        ("4,500.00", ".", "unknown", "4500", "unknown"),
        ("$4,500.00", ".", "USD", "4500", "USD"),
        ("(120.00)", ".", "EUR", "-120", "EUR"),
        ("4500", ".", "unknown", "4500", "unknown"),
        ("4.500,00 EUR", ",", "unknown", "4500", "EUR"),
        ("TBD", ".", "unknown", None, "unknown"),
        ("$100.00", ".", "unknown", "100", "unknown"),
        ("1,2,3", ".", "USD", None, "USD"),
        ("99999999999999999.00", ".", "USD", None, "USD"),
    ],
)
def test_decimal(raw, separator, default, amount, cur):
    assert parse_amount(raw, separator, default) == (
        Decimal(amount) if amount else None,
        cur,
    )


def make_book(path, amount):
    book = Workbook()
    ws = book.active
    ws.title = "Bills"
    ws.append(["Supplier", "Invoice", "Total", "Subtotal", "Tax", "Tax", "Tax"])
    ws.append(["One Vendor", "005", amount, "=1+1", "=1+2", None, "=3+4"])
    book.save(path)
    # A workbook producer may supply the cached result; openpyxl itself does not calculate formulas.
    tmp = path.with_suffix(".tmp")
    with ZipFile(path) as source, ZipFile(tmp, "w") as dest:
        for part in source.infolist():
            data = source.read(part)
            if part.filename == "xl/worksheets/sheet1.xml":
                data = data.replace(b"<f>1+1</f><v></v>", b"<f>1+1</f><v>2</v>")
            dest.writestr(part, data)
    tmp.replace(path)


def test_xlsx_retention_formula_and_restore(tmp_path):
    inbox, output = tmp_path / "in", tmp_path / "out"
    inbox.mkdir()
    path = inbox / "ledger.xlsx"
    mapping = Mapping(
        "ledger.xlsx",
        "Bills",
        1,
        {
            "A": "vendor",
            "B": "invoice",
            "C": "total",
            "D": "subtotal",
            "E": "tax",
            "F": "tax",
        },
        currency="USD",
    )
    make_book(path, 100)
    shutil.copyfile(path, inbox / "other.xlsx")
    run(Rows([]), output, inbox, [mapping])
    make_book(path, 200)
    run(Rows([]), output, inbox, [mapping])
    path.unlink()
    run(Rows([]), output, inbox, [mapping])
    restored = tmp_path / "restore"
    shutil.copytree(output, restored)
    s = current(restored)
    assert query(s, "SELECT state FROM candidates") == [("changed",)]
    assert query(s, "SELECT count(*) FROM sources WHERE state='unmapped'") == [(1,)]
    totals = query(
        s,
        "SELECT amount,reference,path FROM extractions JOIN sources USING(source_id) WHERE role='total' ORDER BY amount".replace(
            ",reference,", ",extractions.reference,"
        ),
    )
    assert [r[0] for r in totals] == [Decimal(100), Decimal(200)]
    for amount, ref_string, relative in totals:
        ref = json.loads(ref_string)
        assert ref["locator"] == {"sheet": "Bills", "cell": "C2"}
        assert (
            hashlib.sha256((restored / relative).read_bytes()).hexdigest()
            == ref["file_sha256"]
        )
    assert query(
        s, "SELECT DISTINCT raw_text,state,amount FROM extractions WHERE role='tax'"
    ) == [("=1+2", "unevaluated", None)]
    assert query(
        s, "SELECT DISTINCT amount FROM extractions WHERE role='subtotal'"
    ) == [(Decimal(2),)]


def test_retry_version_and_check(tmp_path):
    mail = Rows([M2], FILES_FIX)
    run(mail, tmp_path, None, [])
    sql = "SELECT count(*) FROM "
    counts = {
        table: query(current(tmp_path), sql + table)[0][0] for table in store.TABLES
    }
    run(mail, tmp_path, None, [])
    for table, n in counts.items():
        assert query(current(tmp_path), sql + table) == [(n + int(table == "runs"),)]
    run(mail, tmp_path, None, [], html_version="p1b-html-2")
    assert query(
        current(tmp_path), "SELECT count(DISTINCT extraction_version) FROM extractions"
    ) == [(2,)]
    before = manifest(tmp_path)
    run(mail, tmp_path, None, [], check=True)
    assert manifest(tmp_path) == before
    fresh = tmp_path / "no-such-directory"
    run(mail, fresh, None, [], check=True)
    assert not fresh.exists()
    with lock(tmp_path, False), pytest.raises(BlockingIOError):
        run(mail, tmp_path, None, [])
    assert manifest(tmp_path) == before


def test_parser_reinterpretation_and_real_source_disagreement(tmp_path, monkeypatch):
    original = body(HTML_TABLE.format(row("1001", "10 USD")))
    corrected = body(HTML_TABLE.format(row("1001", "12 USD")))
    extract = html_tables.extract

    def reinterpret(body, currency, version):
        source = extract(body, currency, version)
        if version == "next" and body == original:
            amount = next(item for item in source.values if item.role)
            amount.amount = Decimal("11")
        return source

    monkeypatch.setattr(html_tables, "extract", reinterpret)
    run(Rows([original]), tmp_path, None, [])
    before = current(tmp_path)
    amounts = "SELECT amount FROM invoice_observations ORDER BY amount"
    for _ in range(2):
        counts = run(Rows([original]), tmp_path, None, [], html_version="next")
        snapshot = current(tmp_path)
        assert counts["extractions_parsed"] == 3
        assert query(snapshot, amounts) == [(Decimal(11),)]
        assert query(snapshot, "SELECT state FROM candidates") == [("pending",)]
        assert query(
            snapshot,
            "SELECT amount FROM extractions WHERE field='amount' ORDER BY amount",
        ) == [(Decimal(10),), (Decimal(11),)]
    assert query(before, amounts) == [(Decimal(10),)]
    with (
        patch.object(store, "refresh_candidates", side_effect=ValueError("injected")),
        pytest.raises(ValueError),
    ):
        run(Rows([original]), tmp_path, None, [])
    assert current(tmp_path) == snapshot
    assert query(tmp_path / "evidence.duckdb", amounts) == [(Decimal(11),)]
    run(Rows([original, corrected]), tmp_path, None, [], html_version="next")
    assert query(current(tmp_path), amounts) == [(Decimal(11),), (Decimal(12),)]
    assert query(current(tmp_path), "SELECT state FROM candidates") == [("changed",)]


def test_workbook_remap_reassigns_candidate_and_can_remove_observations(tmp_path):
    inbox, output = tmp_path / "in", tmp_path / "out"
    inbox.mkdir()
    book = Workbook()
    sheet = book.active
    sheet.append(["Vendor", "Old ID", "New ID", "Total"])
    sheet.append(["Example", "A", "B", 20])
    book.save(inbox / "input.xlsx")
    first = Mapping(
        "*.xlsx",
        sheet.title,
        1,
        {"A": "vendor", "B": "invoice", "D": "total"},
        currency="USD",
    )
    second = replace(
        first, columns={"A": "vendor", "C": "invoice", "D": "tax"}, currency="EUR"
    )
    run(Rows([]), output, inbox, [first])
    run(Rows([]), output, inbox, [second])
    snapshot = current(output)
    assert query(
        snapshot, "SELECT invoice_number, role, currency FROM invoice_observations"
    ) == [("B", "tax", "EUR")]
    assert query(snapshot, "SELECT count(*) FROM candidate_sources") == [(1,)]
    assert query(snapshot, "SELECT count(*) FROM candidates") == [(1,)]
    run(Rows([]), output, inbox, [])
    snapshot = current(output)
    for table in ("invoice_observations", "candidates", "candidate_sources"):
        assert query(snapshot, f"SELECT count(*) FROM {table}") == [(0,)]
    assert query(
        snapshot, "SELECT count(DISTINCT extraction_version) FROM extractions"
    ) == [(2,)]
    run(Rows([]), output, inbox, [first])
    assert query(
        current(output),
        "SELECT invoice_number, role, currency FROM invoice_observations",
    ) == [("A", "total", "USD")]


def restore_legacy_schema(tmp_path):
    # Recreate the schema of the first release: it stored versions but no active selection.
    with duckdb.connect(str(tmp_path / "evidence.duckdb")) as db:
        db.execute("DROP VIEW invoice_observations")
        db.execute("DROP VIEW current_extractions")
        db.execute("ALTER TABLE sources DROP COLUMN active_extraction_version")
        db.execute("""CREATE VIEW invoice_observations AS SELECT * FROM extractions
                      WHERE field='amount' AND candidate_id IS NOT NULL""")


def test_legacy_store_backfills_unambiguous_sources_and_reports_others(tmp_path):
    known = body(HTML_TABLE.format(row("legacy", "8 USD")))
    ambiguous = body(HTML_TABLE.format(row("rescan", "10 USD")))
    run(Rows([known, ambiguous]), tmp_path, None, [])
    run(Rows([ambiguous]), tmp_path, None, [], html_version="prior")
    restore_legacy_schema(tmp_path)
    counts = run(Rows([]), tmp_path, None, [])
    assert counts["sources_needing_rescan"] == 1
    snapshot = current(tmp_path)
    assert query(snapshot, "SELECT invoice_number FROM invoice_observations") == [
        ("legacy",)
    ]
    assert query(snapshot, "SELECT count(*) FROM candidates") == [(1,)]
    assert query(snapshot, "SELECT count(*) FROM candidate_sources") == [(1,)]
    assert query(snapshot, "SELECT count(*) FROM extractions WHERE field='amount'") == [
        (3,)
    ]
    counts = run(Rows([ambiguous]), tmp_path, None, [], html_version="prior")
    assert "sources_needing_rescan" not in counts
    assert query(
        current(tmp_path), "SELECT invoice_number FROM invoice_observations ORDER BY 1"
    ) == [("legacy",), ("rescan",)]


def test_absent_legacy_workbook_requires_matching_mapping(tmp_path):
    inbox, output = tmp_path / "in", tmp_path / "out"
    inbox.mkdir()
    workbook = inbox / "test.xlsx"
    make_book(workbook, 90)
    configured = Mapping(
        "*.xlsx",
        "Bills",
        1,
        {"A": "vendor", "B": "invoice", "C": "total"},
        currency="USD",
    )
    empty = replace(configured, columns={"F": "total"})
    run(Rows([]), output, inbox, [configured])
    kept = output / query(current(output), "SELECT path FROM sources")[0][0]
    run(Rows([]), output, inbox, [empty])
    workbook.unlink()
    restore_legacy_schema(output)
    counts = run(Rows([]), output, inbox, [empty])
    assert counts["sources_needing_rescan"] == 1
    assert query(current(output), "SELECT amount FROM invoice_observations") == []
    assert query(
        current(output), "SELECT amount FROM extractions WHERE field='amount'"
    ) == [(Decimal(90),)]
    # A known, matching mapping can recover retained evidence even while the input is absent.
    counts = run(Rows([]), output, inbox, [configured])
    assert "sources_needing_rescan" not in counts
    assert query(current(output), "SELECT amount FROM invoice_observations") == [
        (Decimal(90),)
    ]
    assert query(current(output), "SELECT state FROM candidates") == [("pending",)]
    assert query(current(output), "SELECT link_kind FROM candidate_sources") == [
        ("extraction",)
    ]
    shutil.copyfile(kept, workbook)
    counts = run(Rows([]), output, inbox, [empty])
    assert "sources_needing_rescan" not in counts
    assert query(current(output), "SELECT amount FROM invoice_observations") == []


def test_snapshot_interruptions_reader_and_pruning(tmp_path):
    run(Rows([M1]), tmp_path, None, [])
    first = current(tmp_path)
    replace_file = os.replace

    def stop_before(src, dest):
        if Path(dest).name == "current":
            raise OSError("injected")
        replace_file(src, dest)

    with patch.object(store.os, "replace", stop_before), pytest.raises(OSError):
        run(Rows([M1, M2]), tmp_path, None, [])
    assert current(tmp_path) == first
    assert query(first, "SELECT count(*) FROM sources") == [(1,)]

    def stop_after(src, dest):
        replace_file(src, dest)
        if Path(dest).name == "current":
            raise OSError("injected")

    with patch.object(store.os, "replace", stop_after), pytest.raises(OSError):
        run(Rows([M1, M2]), tmp_path, None, [])
    second = current(tmp_path)
    assert second != first and query(second, "SELECT count(*) FROM sources") == [(2,)]
    with duckdb.connect(str(tmp_path / "evidence.duckdb")) as writer:
        writer.execute("BEGIN; INSERT INTO candidates VALUES ('transient','pending')")
        reader = subprocess.run(
            [
                sys.executable,
                "-c",
                "import duckdb,sys; print(duckdb.connect(sys.argv[1],read_only=True).sql('SELECT count(*) FROM candidates').fetchone()[0])",
                str(second),
            ],
            capture_output=True,
            text=True,
            check=True,
        )
        assert reader.stdout.strip() == "1"
        writer.rollback()
    for _ in range(14):
        run(Rows([]), tmp_path, None, [])
    assert len(list(second.parent.glob("evidence-*.duckdb"))) == 14
    assert current(tmp_path).is_file()


def test_cli_privacy_and_competing_process(tmp_path):
    config = tmp_path / "private-vendor-and-amount.json"
    out = tmp_path / "out"
    config.write_text(
        json.dumps({"output": str(out), "fixture_dir": str(FIXTURE_PATH)})
    )
    cmd = [sys.executable, "-m", "finance_evidence.cli", "run", "--config", str(config)]
    p = subprocess.run(cmd, capture_output=True, text=True, check=True)
    assert json.loads(p.stdout)["mail_bodies"] == 5
    with lock(out, False):
        p = subprocess.run(cmd, capture_output=True, text=True, check=False)
        assert p.returncode and "busy" in p.stderr
    config.write_text(
        json.dumps({"output": str(out), "fixture_dir": "private-vendor-and-amount"})
    )
    p = subprocess.run(cmd, capture_output=True, text=True, check=False)
    assert p.returncode and (p.stdout, p.stderr) == ("", "finance-evidence: failed\n")


def test_postgres_fixture_parity(tmp_path):
    from dataclasses import astuple

    fake = MagicMock()
    fake.execute.return_value.fetchone.return_value = (
        "analytics_reader",
        "repeatable read",
        "on",
    )
    fake.execute.return_value.fetchall.side_effect = [
        [astuple(b) for b in BODIES_FIX],
        [astuple(a) for a in FILES_FIX],
    ]
    secret = tmp_path / "dsn"
    secret.write_text("synthetic")
    with patch("finance_evidence.mail.duckdb.connect") as connect:
        connect.return_value.__enter__.return_value = fake
        assert Postgres(secret).scan() == (BODIES_FIX, FILES_FIX)
    calls = [call.args for call in fake.execute.call_args_list]
    assert calls[2] == ("BEGIN TRANSACTION",)
    assert calls[-1] == ("COMMIT",)
    assert [c[1] for c in calls if len(c) > 1][-2:] == [[BODIES], [FILES]]


def test_numeric_workbook_uses_exact_xml_with_locale_mapping(tmp_path):
    directory = tmp_path / "incoming"
    directory.mkdir()
    path = directory / "numeric.xlsx"
    make_book(path, 123.45)
    temporary = path.with_suffix(".tmp")
    with ZipFile(path) as src, ZipFile(temporary, "w") as dst:
        for part in src.infolist():
            content = src.read(part)
            if part.filename == "xl/worksheets/sheet1.xml":
                content = content.replace(
                    b"<v>123.45</v>", b"<v>9999999999999999.95</v>"
                )
            dst.writestr(part, content)
    temporary.replace(path)
    config = Mapping(
        "*.xlsx",
        "Bills",
        1,
        {"A": "vendor", "B": "invoice", "C": "total"},
        separator=",",
        currency="EUR",
    )
    output = tmp_path / "out"
    run(Rows([]), output, directory, [config])
    assert query(
        current(output), "SELECT raw_text,amount,currency FROM invoice_observations"
    ) == [("9999999999999999.95", Decimal("9999999999999999.95"), "EUR")]
    assert parse_amount("$1.00", ".", "EUR") == (Decimal(1), "unknown")


def test_fragments_in_amount_and_identifier_cells(tmp_path):
    table = HTML_TABLE.format(
        row("888", "4900 USD")
        + row("888", "<blockquote>4500 USD</blockquote>")
        + row("888", "4<blockquote>8</blockquote>00 USD")
    )
    # Separate quoted identifiers cannot supply an authored amount with an invoice.
    table += HTML_TABLE.format(
        row(
            "<blockquote>900</blockquote>",
            "600 USD",
            "<blockquote>Quoted supplier</blockquote>",
        )
    )
    run(Rows([body(table)]), tmp_path, None, [])
    snapshot = current(tmp_path)
    sql = "SELECT amount,attribution FROM extractions WHERE field='amount' ORDER BY amount"
    assert query(snapshot, sql) == [
        (Decimal("600"), "authored"),
        (Decimal("4500"), "quoted"),
        (Decimal("4800"), "uncertain"),
        (Decimal("4900"), "authored"),
    ]
    assert query(snapshot, "SELECT count(*) FROM candidates WHERE state='changed'") == [
        (0,)
    ]
    assert query(snapshot, "SELECT candidate_id FROM extractions WHERE amount=600") == [
        (None,)
    ]


def test_formatted_invoice_and_explicit_currency_code(tmp_path):
    inbox = tmp_path / "incoming"
    inbox.mkdir()
    wb = Workbook()
    sheet = wb.active
    sheet.title = "Bills"
    sheet.append(["Vendor", "Invoice", "Total"])
    sheet.append(["Vendor", 999, 100])
    sheet["B2"].number_format = "0000"
    sheet.append(["Vendor", "999", 200])
    wb.save(inbox / "test.xlsx")
    mapping = Mapping(
        "*.xlsx",
        "Bills",
        1,
        {"A": "vendor", "B": "invoice", "C": "total"},
        currency="USD",
    )
    output = tmp_path / "out"
    run(Rows([]), output, inbox, [mapping])
    assert query(
        current(output),
        "SELECT invoice_number,amount FROM invoice_observations ORDER BY invoice_number",
    ) == [("0999", Decimal("100")), ("999", Decimal("200"))]
    assert parse_amount("$4,500.00 USD", ".", "unknown") == (Decimal("4500"), "USD")
    assert parse_amount("$4,500.00 EUR", ".", "unknown") == (None, "unknown")
