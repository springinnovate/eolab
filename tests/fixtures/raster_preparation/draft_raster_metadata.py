"""Stand in for the authenticated drafting CLI during raster preparation tests."""

import json
import os
from pathlib import Path
import sys


def main() -> int:
    """Record one drafting call and produce a reply from its supplied source evidence.

    Returns:
        The simulated CLI exit status selected by the test environment.
    """
    groups = json.load(sys.stdin.buffer)
    args = sys.argv[1:]
    schema = json.loads(Path(args[args.index("--output-schema") + 1]).read_text())
    assert schema["additionalProperties"] is False
    with Path(os.environ["DRAFT_CALL_LOG"]).open("a", encoding="utf-8") as log:
        log.write(json.dumps({"args": args, "groups": groups}) + "\n")
    mode = os.environ.get("DRAFT_TEST_REPLY")
    if mode == "offline":
        print("Sign in to draft metadata.", file=sys.stderr)
        return 3
    rasters = []
    for group in groups:
        for source in group["rasters"]:
            name = source["filename"]
            rasters.append(
                {
                    "filename": name,
                    "title": source.get("band", {}).get("description")
                    or Path(name).stem,
                    "description": group["provider_notes"].get("README.md"),
                    "keywords": [],
                    "license": None,
                    "attribution": None,
                    "citation": None,
                    "study_time": None,
                }
            )
    if mode == "wrong file":
        rasters[0]["filename"] = "../unexpected.tif"
    if mode == "duplicate":
        rasters.append(rasters[0])
    if mode == "invalid metadata":
        rasters[0]["title"] = " "
    reply = Path(args[args.index("--output-last-message") + 1])
    reply.write_text(json.dumps({"rasters": list(reversed(rasters))}), encoding="utf-8")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
