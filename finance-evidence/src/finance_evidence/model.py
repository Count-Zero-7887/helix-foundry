"""Content identifiers, evidence references and exact monetary values."""

from __future__ import annotations

import hashlib
import json
import re
import unicodedata
from dataclasses import dataclass, field
from decimal import Decimal

type Reference = dict[str, object]


def canonical(value: object) -> str:
    return json.dumps(value, ensure_ascii=False, separators=(",", ":"), allow_nan=False)


def digest(*values: str) -> str:
    return hashlib.sha256(b"\0".join(value.encode() for value in values)).hexdigest()


@dataclass(frozen=True)
class Invoice:
    vendor: str
    number: str

    @staticmethod
    def normalize(v: str) -> str:
        return "".join(
            c for c in unicodedata.normalize("NFKC", v).casefold() if c.isalnum()
        )

    @property
    def key(self) -> str:
        return digest(self.normalize(self.vendor), self.normalize(self.number))

    @classmethod
    def from_row(cls, vendor: str, number: str) -> Invoice | None:
        return (
            cls(vendor, number)
            if cls.normalize(vendor) and cls.normalize(number)
            else None
        )


@dataclass
class Extraction:
    locator: Reference
    field: str
    raw: str
    invoice: Invoice | None
    attribution: str = "authored"
    role: str | None = None
    amount: Decimal | None = None
    currency: str = "unknown"
    state: str = "parsed"


@dataclass
class Source:
    ref: Reference
    state: str
    version: str
    path: str | None = None
    values: list[Extraction] = field(default_factory=list)


def parse_amount(
    raw: str, separator: str, default_currency: str
) -> tuple[Decimal | None, str]:
    value = raw.strip()
    negative = value.startswith("(") and value.endswith(")")
    if negative:
        value = value[1:-1].strip()
    token = r"[a-zA-Z]{3}|[$€£¥]"
    currency_match = re.fullmatch(
        rf"(?:({token})\s*)?([+-]?[0-9][0-9.,]*)(?:\s*({token}))?", value
    )
    if not currency_match:
        return None, "unknown"
    prefix, numeric, suffix = currency_match.groups()
    shared_symbols = {
        "$": {
            "USD",
            "CAD",
            "AUD",
            "NZD",
            "HKD",
            "SGD",
            "MXN",
            "ARS",
            "CLP",
            "COP",
            "BBD",
            "BMD",
            "BND",
            "BSD",
            "BZD",
            "FJD",
            "GYD",
            "JMD",
            "KYD",
            "LRD",
            "NAD",
            "SBD",
            "SRD",
            "TTD",
            "TWD",
            "UYU",
            "XCD",
        },
        "£": {"GBP", "EGP", "FKP", "GIP", "SHP"},
        "¥": {"JPY", "CNY"},
    }
    shared_symbols["€"] = {"EUR"}
    codes = {token.upper() for token in (prefix, suffix) if token and token.isalpha()}
    signs = {token for token in (prefix, suffix) if token in shared_symbols}
    if (
        len(codes) > 1
        or len(signs) > 1
        or (negative and numeric.startswith(("-", "+")))
    ):
        return None, "unknown"
    currency = next(iter(codes), default_currency)
    if signs:
        allowed = shared_symbols[signs.pop()]
        if codes and currency not in allowed:
            return None, "unknown"
        if len(allowed) == 1:
            currency = next(iter(allowed))
        elif currency not in allowed:
            currency = "unknown"
    thousands = "," if separator == "." else "."
    grouping = re.escape(thousands)
    if not re.fullmatch(
        rf"[+-]?(?:\d+|\d{{1,3}}(?:{grouping}\d{{3}})+)(?:{re.escape(separator)}\d{{1,2}})?",
        numeric,
    ):
        return None, currency
    amount = Decimal(numeric.replace(thousands, "").replace(separator, "."))
    if abs(amount) >= 10**16:
        return None, currency
    return (-amount if negative else amount), currency


def value(
    locator: Reference,
    field_name: str,
    raw: str,
    invoice: Invoice | None,
    attribution: str,
    role: str | None,
    separator: str,
    currency: str,
) -> Extraction:
    result = Extraction(locator, field_name, raw, invoice, attribution, role)
    if role:
        result.amount, result.currency = parse_amount(raw, separator, currency)
        if result.amount is None:
            result.state = "unparsed"
    return result
