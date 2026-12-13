"""Read static import names for independent architecture checks."""

import ast
from functools import cache
from pathlib import Path


@cache
def imported_modules(source_path: Path) -> frozenset[str]:
    """Return immutable import names for a source file shared by read-only checks.

    Include imports in nested scopes. For a from-import, keep the module as
    written without resolving relative dots. A bare relative import has no
    module name. The checked source tree stays fixed for the test process.

    Args:
        source_path: Python module in the source tree under test.

    Returns:
        Module names before any local aliasing.

    Raises:
        OSError: If the source file cannot be read.
        UnicodeDecodeError: If the source is not UTF-8.
        SyntaxError: If the file cannot be parsed as Python.
    """
    tree = ast.parse(source_path.read_text(encoding="utf-8"), filename=str(source_path))
    names: set[str] = set()
    for node in ast.walk(tree):
        if isinstance(node, ast.Import):
            names.update(alias.name for alias in node.names)
        elif isinstance(node, ast.ImportFrom) and node.module:
            names.add(node.module)
    return frozenset(names)
