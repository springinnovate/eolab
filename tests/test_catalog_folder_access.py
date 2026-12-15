"""Check folder rights against nested providers, sibling groups and mixed assets."""

from pathlib import Path
from typing import Any

import pytest

from eolab_app.catalog.folder_access import (
    CLOSED,
    RULES_KEY,
    PUBLIC_ACCESS_KEY,
    apply_folder_access,
    has_restricted_tree,
    permits,
    read_folder_rule,
)

ROOT = """schema: eolab/access/v1
admin_group: site-admins
recursive: true
defaults: {view: key_required, analyze: key_required, downloads: disabled, shared_maps: disabled}
"""
CHILD = """schema: eolab/access/v1
access_group: group-one
recursive: true
permissions: {shared_maps: key_required}
"""


def test_recursive_access_and_provider_ceiling(tmp_path: Path) -> None:
    """Authorize a provider and inherited administrators while respecting provider limits."""
    protected = tmp_path / "restricted_by_license"
    subgroup = protected / "provider" / "subgroup"
    subgroup.mkdir(parents=True)
    (protected / "eolab-access.yaml").write_text(ROOT)
    (subgroup.parent / "eolab-access.yaml").write_text(
        CHILD + "license: {status: documented, summary: Group workshops}\n"
    )
    (subgroup / "eolab-access.yaml").write_text(
        CHILD.replace("group-one", "subgroup").replace("key_required", "public")
    )
    rule = read_folder_rule(tmp_path, subgroup)
    assert rule is not None
    for group in ("site-admins", "group-one", "subgroup"):
        assert permits([rule], "view", frozenset({group}))
        assert permits([rule], "shared_maps", frozenset({group}))
        assert permits([rule], "downloads", frozenset({group})) == (
            group == "site-admins"
        )
    assert not permits([rule], "view", frozenset({"sibling"}))
    assert not permits([rule], "shared_maps", frozenset())
    assert permits([], "view", frozenset())
    (subgroup / "eolab-access.yaml").write_text(
        "schema: eolab/access/v1\naccess_group: subgroup\nrecursive: true\n"
        "permissions: {view: disabled, analyze: disabled, downloads: disabled, shared_maps: disabled}"
    )
    restricted = read_folder_rule(tmp_path, subgroup)
    assert restricted is not None
    for action in ("view", "analyze", "downloads", "shared_maps"):
        assert permits([restricted], action, frozenset({"site-admins"}))
        assert not permits([restricted], action, frozenset({"subgroup", "group-one"}))
        assert not permits([restricted, CLOSED], action, frozenset({"site-admins"}))


@pytest.mark.parametrize(
    "contents", [None, "", "schema: bad", ROOT + "admin_group: different\n"]
)
def test_bad_root_stays_locked(tmp_path: Path, contents: str | None) -> None:
    """A missing, malformed or ambiguous root cannot be replaced by a child's key."""
    assert not has_restricted_tree(tmp_path)
    branch = tmp_path / "restricted_by_license" / "provider"
    branch.mkdir(parents=True)
    assert has_restricted_tree(tmp_path)
    (branch / "eolab-access.yaml").write_text(CHILD)
    if contents is not None:
        (branch.parent / "eolab-access.yaml").write_text(contents)
    assert read_folder_rule(tmp_path, branch) == CLOSED


def test_cross_directory_support_keeps_its_own_restriction(tmp_path: Path) -> None:
    """A publicly described primary can have a separately guarded supporting asset."""
    branch = tmp_path / "restricted_by_license"
    branch.mkdir()
    (branch / "eolab-access.yaml").write_text(ROOT)
    item: dict[str, Any] = {
        "properties": {},
        "assets": {
            "eolab:descriptor-source": {
                "relative_path": "study.eolab.yaml",
                "primary_relative_path": "study.csv",
            },
            "data": {"href": (tmp_path / "study.csv").as_uri()},
            "supplement": {"href": (branch / "observations.csv").as_uri()},
        },
    }
    apply_folder_access(tmp_path, tmp_path / "study.eolab.yaml", item)
    assert (
        RULES_KEY not in item["properties"] and RULES_KEY not in item["assets"]["data"]
    )
    assert item["assets"]["supplement"][PUBLIC_ACCESS_KEY]["downloads"] == "disabled"
