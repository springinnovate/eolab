"""Review the exact catalog layers and permissions delegated by the map creator."""

from collections.abc import Awaitable, Callable
from hashlib import sha256
from hmac import compare_digest
import json
from typing import Any

from pydantic import AliasChoices, BaseModel, Field, SecretStr

from eolab_app.catalog.asset_access import primary_asset_keys
from eolab_app.catalog.data_permissions import CatalogIdentity, catalog_rules
from eolab_app.catalog.folder_access import FolderRule, permits
from eolab_app.catalog.descriptor_contract import validate_http_url
from eolab_app.map_layer_documents import MapLayer
from eolab_app.saved_maps.models import (
    CreateSavedMap,
    MapTemporalLayer,
    SavedMapError,
    SavedMapView,
    UpdateSavedMap,
)

from eolab_app.saved_maps.sharing_grants import (
    ReviewedMapSharing,
    SharedMapLayerGrant,
    ViewerUse,
    password_verifier,
)

ItemLookup = Callable[[str, str], Awaitable[dict[str, Any] | None]]
ACTIONS: tuple[ViewerUse, ...] = ("view", "analyze", "downloads")


class MapSharingConfirmation(BaseModel):
    """Record the publisher's decision about the reviewed map.

    Attributes:
        confirmed: Consent to the access described by the current review.
        review_id: Digest of the reviewed datasets, permissions and terms.
        password: New password for a restricted map, omitted to keep the existing one.
        remove_password: Explicit approval to open the map to anyone with its link.
    """

    confirmed: bool = Field(strict=True)
    review_id: str = Field(pattern=r"^[0-9a-f]{64}$")
    password: SecretStr | None = Field(default=None, max_length=256)
    remove_password: bool = Field(default=False, strict=True)


class MapPublicationRequest(CreateSavedMap):
    """Accept dataset sharing consent separately from the portable map definition."""

    sharing: MapSharingConfirmation | None = Field(
        default=None, exclude=True, validation_alias=AliasChoices("sharing", "workshop")
    )


class MapRevisionRequest(UpdateSavedMap):
    """Save the current private editor revision with any required dataset sharing confirmation."""

    sharing: MapSharingConfirmation | None = Field(
        default=None, exclude=True, validation_alias=AliasChoices("sharing", "workshop")
    )


class LicenseNotice(BaseModel):
    """A short recorded license description and its full terms when available."""

    summary: str
    url: str | None = None


class ReviewedDataset(BaseModel):
    """Describe one included dataset and the operations available to viewers."""

    collection: str
    item: str
    title: str
    restricted: bool
    licenses: list[LicenseNotice]
    actions: list[ViewerUse]
    blocker: str | None = None


class PublicationReview(BaseModel):
    """The exact public disclosure shown before publishing or updating a shared map."""

    datasets: list[ReviewedDataset]
    password_required: bool
    review_id: str


def has_restricted_use(rules: tuple[FolderRule, ...]) -> bool:
    """Return whether a layer has a use limited by its provider.

    Args:
        rules: Folder policies admitted for this catalog item.

    Returns:
        True when a public visitor encounters a restriction on this layer.
    """
    return any(
        not permits(rules, action, frozenset()) for action in (*ACTIONS, "shared_maps")
    )


def catalog_layers(
    view: SavedMapView, pin_inputs: tuple[CatalogIdentity, ...] = ()
) -> tuple[CatalogIdentity, ...]:
    """Return every distinct catalog identity in display order, including hidden layers.

    Args:
        view: Validated map containing regular catalog or temporal layers.
        pin_inputs: Original datasets from authorized pin records.

    Returns:
        Collection and item ID pairs used for both publication and viewer reads.
    """
    identities: dict[CatalogIdentity, None] = {}
    for layer in view.layers:
        if isinstance(layer, MapLayer):
            identities[(layer.catalogItem.collection, layer.catalogItem.id)] = None
        elif isinstance(layer, MapTemporalLayer):
            identities[
                (layer.temporalSource.collectionId, layer.temporalSource.itemId)
            ] = None
    identities.update(dict.fromkeys(pin_inputs))
    return tuple(identities)


def license_notices(item: dict[str, Any]) -> list[LicenseNotice]:
    """Read provider guard terms or an ordinary item's recorded license without guessing.

    Args:
        item: Authoritative STAC record being included in the map.

    Returns:
        Distinct provider notices with recorded full-license URLs, or the item's
        public license metadata with a placeholder if the terms are unknown.
    """
    properties = item.get("properties") or {}
    result: list[LicenseNotice] = []
    for rule in catalog_rules(item):
        if rule.license:
            notice = LicenseNotice(summary=rule.license.summary, url=rule.license.url)
            if notice not in result:
                result.append(notice)
    if result:
        return result
    metadata = properties.get("eolab:metadata", {})
    annotations = metadata.get("annotations", {})
    url = next(
        (
            link["href"]
            for link in item.get("links", [])
            if link.get("rel") == "license" and isinstance(link.get("href"), str)
        ),
        None,
    )
    url = url or annotations.get("license_url")
    try:
        url = validate_http_url(url) if isinstance(url, str) else None
    except ValueError:
        url = None
    label = (
        annotations.get("license_summary")
        or metadata.get("license")
        or properties.get("license")
    )
    return [
        LicenseNotice(
            summary=(
                label
                if isinstance(label, str) and label
                else "License terms were not recorded."
            ),
            url=url,
        )
    ]


def _explain_sharing_blocker(
    rules: tuple[FolderRule, ...], *, can_view: bool, can_share: bool
) -> str | None:
    """Explain how a publisher can address a dataset that blocks map sharing.

    Args:
        rules: Catalog rules used to decide the publisher's access to this dataset.
        can_view: Whether those rules allow the publisher to view the dataset.
        can_share: Whether those rules allow the publisher to include it in shared maps.

    Returns:
        None when both uses are allowed. Otherwise, explain whether a use is turned
        off for everyone or which permission the publisher needs from a catalog key.
    """
    if can_view and can_share:
        return None
    if any(rule.shared_maps == "disabled" for rule in rules):
        return "Sharing is turned off for this dataset. Remove it from the map to continue."
    if any(rule.view == "disabled" for rule in rules):
        return "Viewing is turned off for this dataset. Remove it from the map to continue."
    if can_view:
        return "Enter a catalog key that allows sharing this dataset."
    if can_share:
        return "Enter a catalog key that allows viewing this dataset."
    return "Enter a catalog key that allows viewing and sharing this dataset."


async def review_map(
    view: SavedMapView, groups: frozenset[str], lookup: ItemLookup,
    pin_inputs: tuple[CatalogIdentity, ...] = (),
) -> tuple[PublicationReview, list[SharedMapLayerGrant]]:
    """Review sharing permissions for every catalog dataset, including hidden layers.

    Args:
        view: Validated portable map definition.
        groups: Groups from the publisher's catalog keys, independent of any shared map session.
        lookup: Trusted catalog identity lookup.
        pin_inputs: Original datasets recovered from the pin catalog.

    Returns:
        Each dataset's terms, permitted uses and any reason it blocks publication,
        plus the per-layer permissions to store with an eligible map.
    """
    datasets: list[ReviewedDataset] = []
    grants: list[SharedMapLayerGrant] = []
    for collection, item_id in catalog_layers(view, pin_inputs):
        item = await lookup(collection, item_id)
        if item is None:
            datasets.append(
                ReviewedDataset(
                    collection=collection,
                    item=item_id,
                    title=item_id,
                    restricted=False,
                    licenses=[LicenseNotice(summary="License terms are unavailable.")],
                    actions=[],
                    blocker="This dataset is no longer in the catalog. Remove it from the map to continue.",
                )
            )
            continue
        rules = catalog_rules(item)
        actions = [a for a in ACTIONS if permits(rules, a, groups)]
        protected = has_restricted_use(rules)
        blocker = _explain_sharing_blocker(
            rules,
            can_view="view" in actions,
            can_share=permits(rules, "shared_maps", groups),
        )
        record = ReviewedDataset(
            collection=collection,
            item=item_id,
            title=(item.get("properties") or {}).get("title") or item_id,
            restricted=protected,
            licenses=license_notices(item),
            actions=actions,
            blocker=blocker,
        )
        datasets.append(record)
        if protected and not blocker:
            downloads = []
            relevant = {group for rule in rules for group in rule.groups}
            for key in primary_asset_keys(item):
                asset_rules = catalog_rules(item, key)
                if permits(asset_rules, "downloads", groups) and permits(
                    asset_rules, "shared_maps", groups
                ):
                    downloads.append(key)
                    relevant.update(
                        group for rule in asset_rules for group in rule.groups
                    )
            if "downloads" in actions and not downloads:
                actions.remove("downloads")
                record.actions = actions
            grants.append(
                {
                    "collection": collection,
                    "item": item_id,
                    "actions": actions,
                    "assets": downloads,
                    "groups": sorted(groups & relevant),
                }
            )
    disclosure = [d.model_dump(mode="json") for d in datasets]
    digest = sha256(
        json.dumps([disclosure, grants], sort_keys=True, separators=(",", ":")).encode()
    ).hexdigest()
    return (
        PublicationReview(
            datasets=datasets,
            password_required=any(d.restricted for d in datasets),
            review_id=digest,
        ),
        grants,
    )


def prepare_publication(
    review: PublicationReview,
    grants: list[SharedMapLayerGrant],
    confirmation: MapSharingConfirmation | None,
) -> ReviewedMapSharing:
    """Check the publisher's acknowledgement and return the decisions for the database write.

    Args:
        review: Disclosure freshly computed for the submitted map.
        grants: Allowed layers and operations corresponding to that disclosure.
        confirmation: Publisher's acknowledgement of the specific disclosure and any
            request to set, replace or remove the map password.

    Returns:
        Permissions, password verifier and any explicit removal approval for this revision.

    Raises:
        SavedMapError: If sharing is disallowed, the terms changed, or the supplied password is invalid.
    """
    blocked = [d.title for d in review.datasets if d.blocker]
    if blocked:
        raise SavedMapError(
            403, "These datasets cannot be shared: " + ", ".join(blocked)
        )
    if not review.password_required:
        if confirmation is None:
            return ReviewedMapSharing([], None)
        if (
            not confirmation.remove_password
            or not confirmation.confirmed
            or confirmation.password is not None
            or not compare_digest(review.review_id, confirmation.review_id)
        ):
            raise SavedMapError(
                409, "Review who can open this map before removing its password."
            )
        return ReviewedMapSharing([], None, remove_password=True)
    if (
        not confirmation
        or not confirmation.confirmed
        or confirmation.remove_password
        or not compare_digest(review.review_id, confirmation.review_id)
    ):
        raise SavedMapError(
            409,
            "Review the current dataset licenses and confirm you have permission to share them.",
        )
    password = (
        confirmation.password.get_secret_value() if confirmation.password else None
    )
    if password is not None and (len(password) < 8 or not password.strip()):
        raise SavedMapError(422, "Choose a map password of at least eight characters.")
    return ReviewedMapSharing(
        grants, password_verifier(password) if password is not None else None
    )
