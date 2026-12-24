"""Keep server-only source locations out of public Catalog responses."""

from copy import deepcopy
from typing import Any, TypeAlias
from eolab_app.catalog.data_permissions import (
    catalog_action_choices,
    catalog_rules,
    reserved_source,
)
from eolab_app.catalog.folder_access import PUBLIC_ACCESS_KEY, public_access_summary

JsonValue: TypeAlias = (
    dict[str, "JsonValue"] | list["JsonValue"] | str | int | float | bool | None
)


async def public_catalog_result(value: JsonValue) -> JsonValue:
    """Project complete results with session-specific actions while preserving search membership.

    Args:
        value: Internal STAC item, feature collection or arbitrary field projection.

    Returns:
        Public metadata. Complete guarded records also describe permitted operations.
        Field projections still have private records removed.
    """
    if isinstance(value, dict) and isinstance(value.get("features"), list):
        return {
            **copy_public_catalog_metadata(
                {k: v for k, v in value.items() if k != "features"}
            ),
            "features": [
                await public_catalog_result(feature) for feature in value["features"]
            ],
        }
    result = copy_public_catalog_metadata(value)
    if (
        isinstance(value, dict)
        and isinstance(value.get("collection"), str)
        and isinstance(value.get("id"), str)
    ):

        async def describe(target: dict[str, Any], asset: str | None = None) -> None:
            """Add public license terms and available uses to this item or file."""
            rules = catalog_rules(value, asset)
            if rules:
                target[PUBLIC_ACCESS_KEY] = {
                    **public_access_summary(rules),
                    "allowed": await catalog_action_choices(value, rules, asset),
                }

        if isinstance(result.get("properties"), dict):
            await describe(result["properties"])
        for key, asset in result.get("assets", {}).items():
            if isinstance(asset, dict):
                await describe(asset, key)
    return result


def copy_public_catalog_metadata(value: JsonValue) -> JsonValue:
    """Copy Catalog JSON without private source locations or field inventories.

    Apply this at public response boundaries, including STAC field projections
    that may omit an Item's collection or other identifying fields. The reserved
    key ``eolab:temporal-source`` contains the descriptor's server-side location;
    ``eolab:vector-field-values`` holds server-only string suggestions. Private
    Asset and descriptor source records are also omitted, even when a STAC
    field projection excludes the owning Item identity. The validated
    ``eolab:metadata`` envelope is deliberately public: arbitrary annotation
    keys inside it retain their supplied meaning, including reserved spellings.
    Likewise field names in admitted inspector defaults identify public attributes.

    Args:
        value: Catalog JSON from the internal STAC service or database.

    Returns:
        JSON with every private source/inventory entry omitted. The original
        value and all other metadata remain unchanged.
    """

    if isinstance(value, dict):
        return {
            key: (
                deepcopy(child)
                if key in {"eolab:metadata", "eolab:field_formats"}
                else copy_public_catalog_metadata(child)
            )
            for key, child in value.items()
            if key
            not in {
                "eolab:temporal-source",
                "eolab:observation-catalog",
                "eolab:local-files",
                "eolab:vector-field-values",
                "eolab:asset-source",
                "eolab:descriptor-source",
                "eolab:access-rules",
            }
            and not (
                key == "href" and isinstance(child, str) and reserved_source(child)
            )
        }
    if isinstance(value, list):
        return [copy_public_catalog_metadata(child) for child in value]
    return value
