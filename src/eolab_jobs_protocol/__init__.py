"""Encode inline Jobs results and bound their transfer between processes."""

import json

MAX_RESULT_BYTES = 512 * 1024
ITEM_SEPARATOR = ", "


def encode_result_json(value: object) -> bytes:
    """Return the JSON bytes used to transport an inline result or one of its fields.

    Args:
        value: JSON-compatible result data, with finite numeric values.

    Returns:
        ASCII-escaped JSON encoded as UTF-8.

    Raises:
        TypeError: A field cannot be represented in JSON.
        ValueError: A number is not finite or the value contains a cycle.
    """
    return json.dumps(
        value, allow_nan=False, separators=(ITEM_SEPARATOR, ": ")
    ).encode()


# A completed Jobs HTTP response carries a UUID and an empty artifact list.
# This envelope is larger than the native runner's {"ok": true, "value": ...}.
MAX_INLINE_VALUE_BYTES = MAX_RESULT_BYTES - (
    len(encode_result_json({"jobId": "0" * 36, "artifacts": [], "value": None}))
    - len(b"null")
)
