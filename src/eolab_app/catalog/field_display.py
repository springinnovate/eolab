"""Read Feature inspector CSV settings at catalog admission."""

from collections.abc import Iterator, Mapping
from pathlib import Path
import re

from pydantic import ValidationError

from eolab_app.attribute_filter import filter_field_kind
from eolab_app.feature_field_format import FeatureFieldFormat

_MAX_CSV_BYTES = 512 * 1024
_COLUMNS = {"field", "display_name", "format", "decimals", "unit", "currency"}
# Match the spreadsheet protection and trimming used by the browser CSV exporter.
_SPACE = " \t\n\v\f\r\u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff"
_FORMULA_PREFIX = re.compile(rf"^(?:'|[{_SPACE}]*[=+@-]|[\t\r\n])")
_CELL = re.compile(r'(?:"((?:[^"\r]++|""|\r\n)*)"|([^,"\r\n]*))(,|\r\n|\n|\Z)')


def _csv_records(text: str) -> Iterator[tuple[int, list[str]]]:
    """Yield cells and physical line numbers with the inspector's quoting rules.

    Args:
        text: UTF-8 decoded CSV with its optional initial BOM removed.

    Yields:
        Starting line and decoded cells of each nonempty record. Quoted
        line breaks become LF. An explicitly quoted empty cell is retained.

    Raises:
        ValueError: If a field is partially quoted or contains a bare CR.
    """
    offset = 0
    line = first_line = 1
    cells: list[str] = []
    while offset < len(text) or cells:
        match = _CELL.match(text, offset)
        if match is None:
            raise ValueError(
                f"CSV row {line}, column {len(cells) + 1}: invalid quoting or line ending."
            )
        quoted, plain, separator = match.groups()
        value = (
            plain if quoted is None else quoted.replace('""', '"').replace("\r\n", "\n")
        )
        line += text.count("\n", offset, match.end())
        offset = match.end()
        if separator == ",":
            cells.append(value)
            continue
        if cells or value or quoted is not None:
            yield first_line, [*cells, value]
        cells = []
        first_line = line


def _spreadsheet_text(cell: str) -> str:
    """Return literal text from a spreadsheet-protected CSV cell.

    Args:
        cell: Raw decoded field name, display label or unit.

    Returns:
        Text with only the exporter's protective apostrophe removed.
    """
    return (
        cell[1:] if cell.startswith("'") and _FORMULA_PREFIX.match(cell[1:]) else cell
    )


def read_field_display_csv(
    path: Path, fields: Mapping[str, str]
) -> dict[str, FeatureFieldFormat]:
    """Read inspector defaults for the declared fields of one catalog layer.

    Args:
        path: Confined local CSV asset resolved by descriptor admission.
        fields: Exact non-geometry source names and their admitted Fiona types.

    Returns:
        Explicit display settings keyed by source name. Blank rows of settings
        and omitted fields retain ordinary display.

    Raises:
        OSError: If the admitted CSV cannot be opened or read.
        ValueError: If it exceeds 512 KiB or contains an invalid encoding,
            header, row, field identity or setting.
    """
    with path.open("rb") as stream:
        data = stream.read(_MAX_CSV_BYTES + 1)
    if len(data) > _MAX_CSV_BYTES:
        raise ValueError("Field-display CSV exceeds 512 KiB.")
    records = _csv_records(data.decode("utf-8-sig"))
    _, header = next(records, (0, []))
    names = [cell.strip(_SPACE).lower() for cell in header]
    if len(names) != len(_COLUMNS) or set(names) != _COLUMNS:
        raise ValueError(
            "Keep the template columns field, display_name, format, decimals, unit, currency."
        )
    seen: set[str] = set()
    result: dict[str, FeatureFieldFormat] = {}
    for line, values in records:
        if len(values) != len(names):
            raise ValueError(f"CSV row {line}: expected six columns.")
        row = dict(zip(names, values, strict=True))
        name = _spreadsheet_text(row["field"])
        # The inspector omits empty, overlong and control-containing source names.
        if (
            name not in fields
            or not name
            or len(name.encode("utf-16-le")) > 512
            or re.search(r"[\x00-\x1f\x7f]", name)
        ):
            raise ValueError(f"CSV row {line}: {name!r} is not a field in this layer.")
        if name in seen:
            raise ValueError(f"CSV row {line}: {name!r} appears more than once.")
        seen.add(name)
        options: dict[str, str | int] = {}
        label = _spreadsheet_text(row["display_name"]).strip(_SPACE)
        if label:
            options["displayName"] = label
        number_format = row["format"].strip(_SPACE).lower()
        decimals = row["decimals"].strip(_SPACE)
        currency = row["currency"].strip(_SPACE).upper()
        unit = _spreadsheet_text(row["unit"]).strip(_SPACE)
        if number_format or decimals or currency or unit:
            field_type = fields[name]
            if filter_field_kind(field_type) != "number" and field_type not in {
                "integer",
                "integer | null",
                "number",
                "number | null",
            }:
                raise ValueError(f"CSV row {line}: {name!r} is not a numeric field.")
            options["format"] = number_format or ("currency" if currency else "number")
            if decimals:
                digits = decimals.lstrip("0") or "0"
                if (
                    not re.fullmatch(r"[0-9]+", decimals)
                    or len(digits) > 2
                    or int(digits) > 20
                ):
                    raise ValueError(
                        f"CSV row {line}: choose 0 to 20 decimal places for {name!r}."
                    )
                options["decimals"] = int(digits)
            if unit:
                options["unit"] = unit
            if currency:
                options["currency"] = currency
        if options:
            try:
                result[name] = FeatureFieldFormat.model_validate(options)
            except ValidationError as error:
                detail = error.errors(include_input=False)[0]["msg"]
                raise ValueError(f"CSV row {line}, {name!r}: {detail}") from error
    return result
