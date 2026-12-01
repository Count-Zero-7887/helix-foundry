from __future__ import annotations

from collections import defaultdict
from dataclasses import dataclass

from lxml import etree

from .mail import Body
from .model import Extraction, Invoice, Source, digest, value

HEADERS = {
    "amount": ("amount", "total"),
    "total": ("amount", "total"),
    "invoice total": ("amount", "total"),
    "subtotal": ("amount", "subtotal"),
    "tax": ("amount", "tax"),
    "vat": ("amount", "tax"),
    "invoice": ("invoice", None),
    "invoice #": ("invoice", None),
    "invoice no": ("invoice", None),
    "vendor": ("vendor", None),
    "supplier": ("vendor", None),
    "po": ("po", None),
    "purchase order": ("po", None),
    "reference": ("reference", None),
}


def quote_parts(
    root: etree._Element,
) -> tuple[set[etree._Element], set[etree._Element]]:
    """Classify element text and following tail separately in document order."""
    text, tail = set(), set()
    forwarded, depth = False, 0
    for event, node in etree.iterwalk(root, events=("start", "end")):
        if event == "start":
            if (
                node.get("id") == "divRplyFwdMsg"
                or "gmail_quote" in (node.get("class") or "").split()
            ):
                forwarded = True
            if node.tag == "blockquote":
                depth += 1
            if forwarded or depth:
                text.add(node)
        else:
            if node.tag == "blockquote":
                depth -= 1
            if forwarded or depth:
                tail.add(node)
    return text, tail


def cell_content(
    node: etree._Element, quotes: tuple[set[etree._Element], set[etree._Element]]
) -> tuple[str, str]:
    """A cell may contain quoted fragments as well as the sender's own words."""
    fragments: list[tuple[str, bool]] = []

    def collect(element: etree._Element) -> None:
        fragments.append((element.text or "", element in quotes[0]))
        for child in element:
            if isinstance(child.tag, str) and child.tag not in (
                "table",
                "script",
                "style",
            ):
                collect(child)
            fragments.append((child.tail or "", child in quotes[1]))

    collect(node)
    origins = {quoted for text, quoted in fragments if text.strip()}
    attribution = (
        "uncertain" if len(origins) > 1 else "quoted" if True in origins else "authored"
    )
    return " ".join("".join(text for text, _ in fragments).split()), attribution


@dataclass
class Pending:
    table: etree._Element
    item: Extraction
    vendor: str
    number: str


def extract(body: Body, currency: str, version: str = "p1b-html-1") -> Source:
    if digest(body.body) != body.revision:
        raise ValueError("mail body digest mismatch")
    source = Source(
        {
            "kind": "mail_body",
            "message_key": body.message,
            "body_revision": body.revision,
            "content_type": body.content_type,
        },
        "extracted",
        version,
    )
    if body.content_type != "html" or not body.body.strip():
        return source
    root = etree.HTML(body.body, parser=etree.HTMLParser(no_network=True))
    if root is None:
        return source
    quotes = quote_parts(root)

    active: set[etree._Element] = set()
    identities: dict[tuple[etree._Element, str], dict[str, Invoice]] = defaultdict(dict)
    pending: list[Pending] = []
    for ti, table in enumerate(root.iter("table")):
        nested = any(ancestor in active for ancestor in table.iterancestors("table"))
        columns: dict[int, tuple[str, str | None]] = {}
        rows = (
            row for row in table.iter("tr") if next(row.iterancestors("table")) == table
        )
        for ri, row in enumerate(rows):
            cells = [cell for cell in row if cell.tag in ("th", "td")]
            contents = [cell_content(cell, quotes) for cell in cells]
            texts = [text for text, _ in contents]
            header = {
                ci: HEADERS[txt.casefold()]
                for ci, txt in enumerate(texts)
                if txt.casefold() in HEADERS
            }
            fields = {field for field, _ in header.values()}
            if "amount" in fields and (
                nested or fields.intersection({"invoice", "po", "reference"})
            ):
                columns = header
                active.add(table)
                continue
            if not columns:
                continue
            # Identifiers from quoted cells cannot establish an authored row's identity.
            parts: dict[str, dict[str, str]] = defaultdict(dict)
            for ci, (field, _) in columns.items():
                if ci < len(cells):
                    attribution = contents[ci][1]
                    parts[attribution][field] = texts[ci]
            for ci, (field, role) in columns.items():
                if ci >= len(cells) or not texts[ci]:
                    continue
                attribution = contents[ci][1]
                vendor = parts[attribution].get("vendor", "")
                number = parts[attribution].get("invoice", "")
                invoice = Invoice.from_row(vendor, number)
                if invoice:
                    identities[table, attribution][invoice.key] = invoice
                item = value(
                    {"table": ti, "row": ri, "column": ci},
                    field,
                    texts[ci],
                    invoice,
                    attribution,
                    role,
                    ".",
                    currency,
                )
                source.values.append(item)
                if not invoice:
                    pending.append(Pending(table, item, vendor, number))
    for row_value in pending:
        for scope in (row_value.table, *row_value.table.iterancestors("table")):
            candidates = identities.get((scope, row_value.item.attribution), {})
            if candidates:
                if len(candidates) == 1:
                    candidate = next(iter(candidates.values()))
                    if (
                        not row_value.vendor
                        or Invoice.normalize(row_value.vendor)
                        == Invoice.normalize(candidate.vendor)
                    ) and (
                        not row_value.number
                        or Invoice.normalize(row_value.number)
                        == Invoice.normalize(candidate.number)
                    ):
                        row_value.item.invoice = candidate
                break
    return source
