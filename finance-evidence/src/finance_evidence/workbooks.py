from __future__ import annotations

import fnmatch
import hashlib
import io
import os
import re
import shutil
from contextlib import closing
from dataclasses import dataclass
from decimal import Decimal, InvalidOperation
from pathlib import Path
from tempfile import NamedTemporaryFile
from typing import BinaryIO
from xml.etree import ElementTree
from zipfile import ZipFile

from openpyxl import load_workbook
from openpyxl.utils import get_column_letter

from .model import Invoice, Source, canonical, digest, value

VERSION = "p1b-xlsx-1"


@dataclass(frozen=True)
class Mapping:
    pattern: str
    sheet: str
    header_row: int
    columns: dict[
        str, str
    ]  # column letter -> vendor, invoice, date, total, subtotal or tax
    separator: str = "."
    currency: str = "unknown"

    def __post_init__(self) -> None:
        if (
            self.header_row < 1
            or self.separator not in (",", ".")
            or not self.pattern
            or not self.sheet
            or not all(re.fullmatch("[A-Z]{1,3}", col) for col in self.columns)
            or not set(self.columns.values())
            <= {
                "invoice",
                "vendor",
                "date",
                "po",
                "reference",
                "total",
                "subtotal",
                "tax",
            }
            or self.currency != "unknown"
            and not re.fullmatch("[A-Z]{3}", self.currency)
        ):
            raise ValueError("invalid workbook mapping")

    @property
    def version(self) -> str:
        rules = [
            self.sheet,
            self.header_row,
            sorted(self.columns.items()),
            self.separator,
            self.currency,
        ]
        return f"{VERSION}-{digest(canonical(rules))}"


def matching_mappings(name: str, mappings: list[Mapping]) -> list[Mapping]:
    return [m for m in mappings if fnmatch.fnmatchcase(name, m.pattern)]


def keep(path: Path, root: Path) -> tuple[str, Path]:
    directory = root / "workbooks" / "by-hash"
    directory.mkdir(parents=True, exist_ok=True)
    with NamedTemporaryFile(dir=directory) as tmp:
        with path.open("rb") as original:
            shutil.copyfileobj(original, tmp)
        tmp.flush()
        os.fsync(tmp.fileno())
        tmp.seek(0)
        sha = hashlib.file_digest(tmp, "sha256").hexdigest()
        kept = directory / sha[:2] / (sha + ".xlsx")
        kept.parent.mkdir(exist_ok=True)
        try:
            os.link(tmp.name, kept)
        except FileExistsError:
            with kept.open("rb") as existing:
                if hashlib.file_digest(existing, "sha256").hexdigest() != sha:
                    raise ValueError("workbook content-address collision")
        return sha, kept


def numeric_cells(
    book: Path | BinaryIO, worksheet_path: str, columns: dict[str, str]
) -> dict[str, str]:
    """openpyxl converts numeric XML values to int or binary float. Keep the actual evidence text."""
    result: dict[str, str] = {}
    with ZipFile(book) as archive, archive.open(worksheet_path) as stream:
        for _, row in ElementTree.iterparse(stream, events=("end",)):
            if row.tag.rsplit("}", 1)[-1] != "row":
                continue
            for cell in row.findall("{*}c"):
                address = cell.get("r", "")
                field = columns.get(address.rstrip("0123456789"))
                raw = cell.findtext("{*}v")
                if (
                    field in {"total", "subtotal", "tax", "invoice", "vendor"}
                    and cell.get("t", "n") == "n"
                    and raw
                ):
                    result[address] = raw
            row.clear()
    return result


def exact_numeric(raw: str) -> Decimal | None:
    try:
        parsed = Decimal(raw)
        if (
            parsed.is_finite()
            and abs(parsed) < 10**16
            and parsed == parsed.quantize(Decimal("0.01"))
        ):
            return parsed
    except (ValueError, InvalidOperation):
        pass
    return None


def numeric_identifier(raw: str, number_format: str) -> str | None:
    try:
        number = Decimal(raw)
    except InvalidOperation:
        return None
    if not number.is_finite() or number != number.to_integral_value():
        return None
    if number_format == "General":
        return str(int(number))
    if re.fullmatch("0+", number_format):
        return str(int(number)).zfill(len(number_format))
    # Other formats can contain literal prefixes, dates or conditional display rules.
    return None


def extract(path: Path, root: Path | None, mappings: list[Mapping]) -> Source:
    inputs: tuple[Path | BinaryIO, Path | BinaryIO]
    if root is None:
        data = path.read_bytes()
        sha = hashlib.sha256(data).hexdigest()
        inputs = io.BytesIO(data), io.BytesIO(data)
        relative = None
    else:
        sha, kept = keep(path, root)
        inputs = kept, kept
        relative = str(kept.relative_to(root))
    source = Source(
        {"kind": "excel", "file_sha256": sha, "file_name": path.name},
        "unmapped",
        VERSION,
        relative,
    )
    matches = matching_mappings(path.name, mappings)
    if not matches:
        return source
    if len(matches) != 1:
        raise ValueError("multiple workbook mappings")
    m = matches[0]
    # A mapping change is a new interpretation, even for identical workbook bytes.
    source.version = m.version
    with (
        closing(
            load_workbook(inputs[0], read_only=True, data_only=False, keep_links=False)
        ) as formulas,
        closing(
            load_workbook(inputs[1], read_only=True, data_only=True, keep_links=False)
        ) as cached,
    ):
        sheet = formulas[m.sheet]
        values = cached[m.sheet]
        # Both books were opened in read-only mode. openpyxl resolved the worksheet’s
        # package relationship to this member, including sheets stored under unusual names.
        if not hasattr(sheet, "_worksheet_path"):
            raise ValueError("mapped sheet has no cell data")
        worksheet_path = sheet._worksheet_path
        numeric = numeric_cells(inputs[0], worksheet_path, m.columns)
        for rownum, (fr, cr) in enumerate(
            zip(
                sheet.iter_rows(min_row=m.header_row + 1),
                values.iter_rows(min_row=m.header_row + 1),
                strict=True,
            ),
            m.header_row + 1,
        ):
            data_cells = []
            ids: dict[str, str] = {}
            for colnum, (expr, cell) in enumerate(zip(fr, cr, strict=True), 1):
                letter = get_column_letter(colnum)
                field = m.columns.get(letter)
                if not field or expr.value is None:
                    continue
                uncached = expr.data_type == "f" and cell.value is None
                raw = str(expr.value) if uncached else str(cell.value)
                reference = f"{letter}{rownum}"
                if (
                    field in {"invoice", "vendor"}
                    and reference in numeric
                    and not uncached
                ):
                    observed = numeric_identifier(
                        numeric[reference], cell.number_format or "General"
                    )
                    raw = observed if observed is not None else numeric[reference]
                    if observed is not None:
                        ids[field] = observed
                elif not uncached:
                    ids[field] = raw
                data_cells.append((letter, field, raw, uncached))
            invoice = Invoice.from_row(ids.get("vendor", ""), ids.get("invoice", ""))
            for letter, field, raw, uncached in data_cells:
                role = field if field in {"total", "subtotal", "tax"} else None
                address = f"{letter}{rownum}"
                item = value(
                    {"sheet": m.sheet, "cell": address},
                    "amount" if role else field,
                    raw,
                    invoice,
                    "authored",
                    role,
                    m.separator,
                    m.currency,
                )
                if role and address in numeric:
                    item.raw = numeric[address]
                    item.amount = exact_numeric(item.raw)
                    item.currency = m.currency
                    item.state = "parsed" if item.amount is not None else "unparsed"
                if uncached:
                    item.state, item.amount = "unevaluated", None
                source.values.append(item)
    source.state = "extracted"
    return source
