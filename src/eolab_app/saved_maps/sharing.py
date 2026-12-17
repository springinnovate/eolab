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


class MapPasswordReset(BaseModel):
    """Replace the visitor password for the map revision selected by an administrator.

    Attributes:
        revision: Revision shown in the administrator's list of published maps.
        password: New map password, kept out of the saved map document.
    """

    revision: int = Field(ge=1, strict=True)
    password: SecretStr = Field(max_length=256)


def validate_new_map_password(password: SecretStr) -> str:
    """Check a new visitor password before hashing it for publication or reset.

    Args:
        password: Secret supplied by the publisher or administrator.

    Returns:
        The original password including any leading or trailing spaces.

    Raises:
        SavedMapError: If the password is too short or contains only whitespace.
    """
    value = password.get_secret_value()
    if len(value) < 8 or not value.strip():
        raise SavedMapError(
            422, "Use at least 8 characters. The map password can’t be all spaces."
        )
    return value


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
    """Describe visitor permissions and how a publisher can address a blocked dataset.

    Attributes:
        collection: Catalog collection identifier.
        item: Dataset identifier within the collection.
        title: Catalog dataset title, or the item identifier if unavailable.
        restricted: Whether visitors need a map password for this dataset.
        licenses: Terms included in the publisher's review.
        actions: Permitted visitor uses.
        blocker: Reason publication cannot proceed, or None when allowed.
        layer_names: Included map layers that use the blocked dataset.
        needs_access_key: Whether a Catalog key can address the blocker.
    """

    collection: str
    item: str
    title: str
    restricted: bool
    licenses: list[LicenseNotice]
    actions: list[ViewerUse]
    blocker: str | None = None
    layer_names: list[str] = Field(default_factory=list)
    needs_access_key: bool = False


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
    view: SavedMapView, pin_inputs: dict[CatalogIdentity, list[str]]
) -> dict[CatalogIdentity, list[str | None]]:
    """Group included layers by dataset so each source receives one access check.

    Args:
        view: Validated map containing regular catalog or temporal layers.
        pin_inputs: Saved raster names by original dataset from authorized records.

    Returns:
        Catalog identities and their layer names, including hidden layers.
        A missing name means the layer uses the Catalog title.
    """
    layers: dict[CatalogIdentity, list[str | None]] = {}
    for layer in view.layers:
        if isinstance(layer, MapLayer):
            identity = (layer.catalogItem.collection, layer.catalogItem.id)
        elif isinstance(layer, MapTemporalLayer):
            identity = (layer.temporalSource.collectionId, layer.temporalSource.itemId)
        else:
            continue
        layers.setdefault(identity, []).append(layer.customName)
    for identity, names in pin_inputs.items():
        layers.setdefault(identity, []).extend(names)
    return layers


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
    rules: tuple[FolderRule, ...],
    groups: frozenset[str],
    *,
    can_view: bool,
    can_share: bool,
) -> tuple[str | None, bool]:
    """Explain why publication is blocked and whether a key could allow it.

    Args:
        rules: Catalog rules used to decide the publisher's access to this dataset.
        groups: Publisher's active groups, including any administrator access.
        can_view: Whether those rules allow the publisher to view the dataset.
        can_share: Whether those rules allow the publisher to include it in shared maps.

    Returns:
        The reason, or None when allowed, and whether to offer key entry.
        Only a recorded administrator can override a disabled use.
    """
    if can_view and can_share:
        return None, False
    if any(rule.shared_maps == "disabled" and not rule.admin_group for rule in rules):
        return "Publishing is disabled. Go back and exclude these layers.", False
    if any(rule.view == "disabled" and not rule.admin_group for rule in rules):
        return "Viewing is disabled. Go back and exclude these layers.", False
    if any(
        rule.admin_group not in groups
        and (rule.shared_maps == "disabled" or rule.view == "disabled")
        for rule in rules
    ):
        return "Use a Catalog administrator key to publish these layers.", True
    if can_view:
        return "Use an access key that allows publishing.", True
    if can_share:
        return "Use an access key that allows viewing.", True
    return "Use an access key that allows viewing and publishing.", True


async def review_map(
    view: SavedMapView,
    groups: frozenset[str],
    lookup: ItemLookup,
    pin_inputs: dict[CatalogIdentity, list[str]],
) -> tuple[PublicationReview, list[SharedMapLayerGrant]]:
    """Review sharing permissions for every catalog dataset, including hidden layers.

    Args:
        view: Validated portable map definition.
        groups: Groups from the publisher's catalog keys, independent of any shared map session.
        lookup: Trusted catalog identity lookup.
        pin_inputs: Saved raster names by original dataset from the pin catalog.

    Returns:
        Each dataset's terms, permitted uses and any reason it blocks publication,
        plus the per-layer permissions to store with an eligible map.
    """
    datasets: list[ReviewedDataset] = []
    grants: list[SharedMapLayerGrant] = []
    for (collection, item_id), names in catalog_layers(view, pin_inputs).items():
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
                    blocker="No longer in the Catalog. Go back and exclude these layers.",
                    layer_names=[name or item_id for name in names],
                )
            )
            continue
        rules = catalog_rules(item)
        actions = [a for a in ACTIONS if permits(rules, a, groups)]
        protected = has_restricted_use(rules)
        blocker, needs_access_key = _explain_sharing_blocker(
            rules,
            groups,
            can_view="view" in actions,
            can_share=permits(rules, "shared_maps", groups),
        )
        title = (item.get("properties") or {}).get("title") or item_id
        record = ReviewedDataset(
            collection=collection,
            item=item_id,
            title=title,
            restricted=protected,
            licenses=license_notices(item),
            actions=actions,
            blocker=blocker,
            layer_names=[name or title for name in names] if blocker else [],
            needs_access_key=needs_access_key,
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
    verifier = (
        password_verifier(validate_new_map_password(confirmation.password))
        if confirmation.password
        else None
    )
    return ReviewedMapSharing(grants, verifier)
