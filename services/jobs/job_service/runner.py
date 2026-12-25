"""Private child-process protocol for installed operations, never user code."""

import json
import sys
import traceback

from eolab_jobs_protocol import MAX_RESULT_BYTES, encode_result_json
from job_service.operations_registry import OPERATIONS, vector_data_action
from eolab_jobs_protocol.catalog import CATALOG_USES, worker_catalog_access
from eolab_infrastructure.local_reads import local_reads

MAX_MESSAGE_BYTES = 65536


def main() -> None:
    """Validate child inputs and serialize the operation's typed result.

    Inputs arrive as UTF-8 JSON bytes on binary stdin; json.loads decodes the bytes
    into Python values. The extra byte detects oversized messages before parsing.
    No path/module is accepted from a public request.
    Exceptions produce a safe public failure envelope. Tracebacks go only to
    inherited service stderr for operators; local variables are not captured.
    """
    try:
        payload: bytes = sys.stdin.buffer.read(MAX_MESSAGE_BYTES + 1)
        if len(payload) > MAX_MESSAGE_BYTES:
            raise ValueError("Oversized process input")
        request = json.loads(payload)
        operation = OPERATIONS[request["operation"]]
        inputs = operation.input_model.model_validate(request["inputs"])
        with local_reads(), worker_catalog_access(
            CATALOG_USES.validate_python(request.get("catalogInputs", [])),
            vector_data_action(operation.name),
        ):
            result = operation.execute(inputs)
        reply = {"ok": True, "value": result.model_dump(mode="json")}
        encoded = encode_result_json(reply)
        if len(encoded) > MAX_RESULT_BYTES:
            raise ValueError("Oversized process output")
    except Exception:
        traceback.print_exc(file=sys.stderr)
        encoded = b'{"ok":false}'
    sys.stdout.buffer.write(encoded)
    sys.stdout.buffer.flush()


if __name__ == "__main__":
    main()
