"""Admit provider terms and recursive folder permissions with mounted catalog items."""

from collections.abc import Iterable
from functools import cache
import logging
from pathlib import Path
from typing import Annotated, Any, Literal
from urllib.parse import urlsplit
from urllib.request import url2pathname

from pydantic import Field
import yaml

from eolab_app.catalog.descriptor_contract import (
    ContractModel,
    HttpReference,
    NonemptyText,
)

GUARD_FILENAME = "eolab-access.yaml"
RESTRICTED_DIRECTORY = "restricted_by_license"
RULES_KEY = "eolab:access-rules"
PUBLIC_ACCESS_KEY = "eolab:license-access"
GROUP_PATTERN = r"^[a-z0-9][a-z0-9_-]{0,95}$"
GroupName = Annotated[str, Field(pattern=GROUP_PATTERN)]
Requirement = Literal["public", "key_required", "disabled"]
Action = Literal["view", "analyze", "downloads", "shared_maps"]
Order = ("public", "key_required", "disabled")
LOGGER = logging.getLogger(__name__)


class Permissions(ContractModel):
    """Specify requirements for the four independently authorized uses of a dataset."""

    view: Requirement = "key_required"
    analyze: Requirement = "key_required"
    downloads: Requirement = "disabled"
    shared_maps: Requirement = "disabled"


class GuardLicense(ContractModel):
    """Record the provider's short terms and the full license URL when known."""

    status: Literal["documented", "unverified"]
    summary: NonemptyText
    name: NonemptyText | None = None
    url: HttpReference | None = None


class FolderGuard(ContractModel):
    """Describe root defaults or one provider branch; all version-one guards recurse."""

    schema_id: Literal["eolab/access/v1"] = Field(alias="schema")
    recursive: Literal[True]
    admin_group: GroupName | None = None
    access_group: GroupName | None = None
    defaults: Permissions | None = None
    permissions: Permissions | None = None
    provider: NonemptyText | None = None
    license: GuardLicense | None = None


class FolderRule(Permissions):
    """Store effective uses and the inherited administrator of a scanned folder.

    Only an explicitly recorded administrator can override disabled uses.
    Invalid guards and records without an administrator have no override.
    """

    groups: tuple[GroupName, ...] = ()
    admin_group: GroupName | None = None
    provider: NonemptyText | None = None
    license: GuardLicense | None = None


CLOSED = FolderRule(view="disabled", analyze="disabled")


class GuardLoader(yaml.SafeLoader):
    """Reject ambiguous duplicate keys in access declarations."""

    def construct_mapping(
        self, node: yaml.MappingNode, deep: bool = False
    ) -> dict[Any, Any]:
        """Read one YAML mapping, raising ValueError for a repeated permission or group."""
        mapping = super().construct_mapping(node, deep=deep)
        if len(mapping) != len(node.value):
            raise ValueError("Catalog access guards must have unique keys")
        return mapping


def permits(
    rules: Iterable[FolderRule], action: Action, groups: frozenset[str]
) -> bool:
    """Decide whether the supplied groups can use all contributing sources.

    Args:
        rules: Effective folder rules for an admitted item or asset. Empty means public.
        action: Operation requested by the caller.
        groups: Active groups issued to the requesting session.

    Returns:
        True when each rule permits this use or its administrator is present.
        An administrator of one folder cannot override another folder's rule.
    """
    for rule in rules:
        if rule.admin_group is not None and rule.admin_group in groups:
            continue
        requirement = getattr(rule, action)
        if requirement == "disabled" or (
            requirement == "key_required" and groups.isdisjoint(rule.groups)
        ):
            return False
    return True


def has_restricted_tree(mount: Path) -> bool:
    """Decide once per scan whether any mounted sources can have folder guards.

    Args:
        mount: Catalog mount used by this discovery pass.

    Returns:
        False only when the reserved directory is confirmed absent. Symlinks
        and unreadable directories require the usual per-source checks.
    """
    try:
        (mount / RESTRICTED_DIRECTORY).lstat()
    except FileNotFoundError:
        return False
    except OSError:
        return True
    return True


def read_folder_rule(mount: Path, directory: Path) -> FolderRule | None:
    """Read root defaults and successive provider restrictions for a mounted directory.

    Args:
        mount: Canonical catalog mount.
        directory: Directory containing the admitted source, inside the mount.

    Returns:
        None for ordinary catalog data, otherwise its effective rule. An absent
        root guard, unreadable guard or invalid declaration disables every use.
        Child permissions override defaults, while explicit provider restrictions
        remain ceilings on all descendants.
    """
    root = mount / RESTRICTED_DIRECTORY
    if not directory.is_relative_to(root):
        return None
    chain = [
        root,
        *(
            root.joinpath(*directory.relative_to(root).parts[:index])
            for index in range(1, len(directory.relative_to(root).parts) + 1)
        ),
    ]
    groups: list[str] = []
    admin_group = None
    effective = Permissions().model_dump()
    ceilings: dict[str, str] = {}
    terms: dict[str, Any] = {}
    for folder in chain:
        path = folder / GUARD_FILENAME
        try:
            if not path.resolve().is_relative_to(root):
                raise ValueError("Guard is outside the restricted directory")
            raw = path.read_text(encoding="utf-8")
            guard = FolderGuard.model_validate(yaml.load(raw, Loader=GuardLoader))
            if folder == root:
                if (
                    not guard.admin_group
                    or guard.access_group
                    or guard.defaults is None
                ):
                    raise ValueError(
                        "The restricted root requires admin_group and defaults"
                    )
                admin_group = guard.admin_group
                groups.append(admin_group)
                effective = guard.defaults.model_dump()
            elif (
                guard.defaults is not None
                or guard.admin_group
                or not guard.access_group
            ):
                raise ValueError(
                    "A child guard requires access_group and inherits root defaults"
                )
            else:
                groups.append(guard.access_group)
            if guard.permissions:
                for key, value in guard.permissions.model_dump(
                    exclude_unset=True
                ).items():
                    effective[key] = max(
                        ceilings.get(key, "public"), value, key=Order.index
                    )
                    ceilings[key] = effective[key]
            terms.update(
                guard.model_dump(include={"provider", "license"}, exclude_none=True)
            )
        except FileNotFoundError:
            if folder != root and not path.is_symlink():
                continue
            LOGGER.warning("Missing catalog access guard at %s", path)
            return CLOSED
        except (OSError, ValueError, yaml.YAMLError, RecursionError, RuntimeError):
            LOGGER.warning("Invalid or unreadable catalog access guard at %s", path)
            return CLOSED
    return FolderRule(
        **effective,
        groups=tuple(dict.fromkeys(groups)),
        admin_group=admin_group,
        **terms
    )


def public_access_summary(rules: Iterable[FolderRule]) -> dict[str, Any]:
    """Describe the strictest requirement for each use and the recorded provider terms.

    Args:
        rules: Rules for one catalog item or asset.

    Returns:
        Searchable JSON with requirements and distinct license summaries.
    """
    rules = tuple(rules)
    terms: list[dict[str, Any]] = []
    for rule in rules:
        record = rule.model_dump(include={"provider", "license"}, exclude_none=True)
        if record and record not in terms:
            terms.append(record)
    return {
        **{
            key: max(
                (getattr(rule, key) for rule in rules),
                key=Order.index,
                default="public",
            )
            for key in Permissions.model_fields
        },
        "terms": terms,
    }


def apply_folder_access(mount: Path, source: Path, item: dict[str, Any]) -> None:
    """Attach the effective policy to a native or described item before publication.

    Args:
        mount: Catalog scan root.
        source: Scanner-selected source path, including ordinary or temporal inputs.
        item: Newly built STAC item. A separate provider's supporting asset
            gains its own rule in addition to those covering the primary dataset.
    """
    mount = mount.resolve()
    assets = item.get("assets", {})
    descriptor = assets.get("eolab:descriptor-source")

    @cache
    def rule_for(directory: Path) -> FolderRule | None:
        """Return the folder policy shared by assets from this directory."""
        return read_folder_rule(mount, directory)

    def path_rules(path: Path) -> list[FolderRule]:
        """Include restrictions at both the named and resolved source location."""
        result: list[FolderRule] = []
        for folder in dict.fromkeys((path.parent, path.resolve().parent)):
            rule = rule_for(folder)
            if rule is not None and rule not in result:
                result.append(rule)
        return result

    base = path_rules(mount / descriptor["relative_path"] if descriptor else source)
    if descriptor and descriptor["primary_relative_path"] is not None:
        base.extend(
            r
            for r in path_rules(mount / descriptor["primary_relative_path"])
            if r not in base
        )
    asset_rules: dict[str, list[FolderRule]] = {}
    for key, asset in assets.items():
        if key == "eolab:descriptor-source":
            continue
        href = urlsplit(asset["href"])
        rules = (
            path_rules(Path(url2pathname(href.path))) if href.scheme == "file" else []
        )
        asset_rules[key] = rules
        if not descriptor or key in {
            "shp",
            "shx",
            "dbf",
            "prj",
            "archive",
            "eolab:temporal-source",
        }:
            base.extend(r for r in rules if r not in base)

    def attach(target: dict[str, Any], rules: list[FolderRule]) -> None:
        """Persist private groups and public license terms for this item or asset."""
        if rules:
            target[RULES_KEY] = [
                r.model_dump(mode="json", exclude_none=True) for r in rules
            ]
            target[PUBLIC_ACCESS_KEY] = public_access_summary(rules)

    if base:
        attach(item.setdefault("properties", {}), base)
    for key, rules in asset_rules.items():
        attach(assets[key], base + [r for r in rules if r not in base])
