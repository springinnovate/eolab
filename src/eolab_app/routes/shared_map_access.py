"""Bind saved-map publication and viewer access to current catalog policy."""

import asyncio

from fastapi import Request
from pydantic import BaseModel, Field, SecretStr

import httpx2
from eolab_app.catalog.raster_pins import RasterPinCatalog
from eolab_app.routes.browser_identity import existing_processing_owner
from eolab_app.source_files import SourceFileError
from eolab_app.catalog.data_permissions import (
    CatalogIdentity,
    CatalogSubject,
    catalog_rules,
)
from eolab_app.catalog.folder_access import Action, FolderRule, permits
from eolab_app.catalog_keys import CatalogKeyStore, SESSION_COOKIE
from eolab_app.saved_maps.models import (
    MapLayer,
    MapTemporalLayer,
    MapPinnedLayer,
    SavedMapError,
    SavedMapView,
    SharedLayerDefinition,
)
from eolab_app.saved_maps.store import SavedMapStore
from eolab_app.saved_maps.sharing import (
    ItemLookup,
    MapSharingConfirmation,
    PublicationReview,
    catalog_layers,
    prepare_publication,
    has_restricted_use,
    review_map,
)
from eolab_app.saved_maps.sharing_grants import ReviewedMapSharing, SharedMapLayerGrant


class MapPassword(BaseModel):
    """Receive a map password in the request body, separately from the map JSON."""

    password: SecretStr = Field(min_length=1, max_length=256)


class SharedMapAccess:
    """Check what a map creator can share and what a viewer can access through that map."""

    def __init__(
        self, store: SavedMapStore, keys: CatalogKeyStore, lookup: ItemLookup,
        pins: RasterPinCatalog | None = None,
    ) -> None:
        """Bind the site's saved-map store, active key groups, and internal item reader.

        Args:
            store: Owns published revisions and viewer sessions.
            keys: Provides the publisher's active catalog groups.
            pins: Site-owned session and published rasters.
            lookup: Returns the current catalog record for an exact item identity.
        """
        self.store = store
        self.keys = keys
        self.lookup = lookup
        self.pins = pins

    def pin_inputs(
        self, view: SavedMapView, owner: str | None
    ) -> dict[CatalogIdentity, list[str]]:
        """Group saved raster names by the original datasets governing publication.

        Args:
            view: Proposed or stored map, including hidden layers.
            owner: Creator's session, or None when opening a published map.

        Returns:
            Names of every included raster using each server-recorded dataset.

        Raises:
            SavedMapError: If a pin is missing, expired or private to another session.
        """
        inputs: dict[CatalogIdentity, list[str]] = {}
        for layer in view.layers:
            if isinstance(layer, MapPinnedLayer):
                if self.pins is None:
                    raise SavedMapError(503, "Pinned layers are unavailable.")
                try:
                    record = self.pins.read(layer.pinId, owner)
                except SourceFileError as error:
                    raise SavedMapError(error.status, str(error)) from error
                name = layer.customName or str(record.metadata["name"])
                for identity in record.datasets:
                    inputs.setdefault(identity, []).append(name)
        return inputs

    async def require_layer_link_access(
        self, definition: SharedLayerDefinition, request: Request, *, creating: bool
    ) -> None:
        """Check a layer link against current provider rules and this browser's catalog keys.

        Args:
            definition: Stored or proposed layer settings. Drawings carry their ordinary read references.
            request: Browser requesting this layer in its own workspace.
            creating: Require the sender's permission to share in addition to viewing.

        Raises:
            SavedMapError: If the dataset is missing, access is denied or its policy cannot be read.
        """
        layer = definition.layer
        if isinstance(layer, MapLayer):
            identity = (layer.catalogItem.collection, layer.catalogItem.id)
        elif isinstance(layer, MapTemporalLayer):
            identity = (layer.temporalSource.collectionId, layer.temporalSource.itemId)
        else:
            return
        try:
            item = await self.lookup(*identity)
        except (httpx2.HTTPError, ValueError) as error:
            raise SavedMapError(
                503, "The catalog is temporarily unavailable. Try again shortly."
            ) from error
        if item is None:
            raise SavedMapError(404, "This dataset is no longer in the catalog.")
        rules = catalog_rules(item)
        if not rules:
            return
        groups = await asyncio.to_thread(
            self.keys.active_groups, request.cookies.get(SESSION_COOKIE)
        )
        # Recipients need their own view key. A disabled sharing rule also
        # requires its administrator for both creating and opening the link.
        disabled = (rule for rule in rules if rule.shared_maps == "disabled")
        if not permits(disabled, "shared_maps", groups):
            raise SavedMapError(403, "The provider does not allow sharing this layer.")
        if not permits(rules, "view", groups):
            raise SavedMapError(
                403,
                "Your catalog access does not allow viewing this layer. Check your catalog key and reopen the link.",
            )
        if creating and not permits(rules, "shared_maps", groups):
            raise SavedMapError(
                403, "Your catalog key does not allow sharing this layer."
            )

    async def review(
        self, view: SavedMapView, request: Request
    ) -> tuple[PublicationReview, list[SharedMapLayerGrant]]:
        """Build the publication disclosure using only this creator's catalog keys.

        Args:
            view: Proposed saved map with all its layers.
            request: Creator's browser request carrying any catalog session.

        Returns:
            Dataset disclosures and the corresponding private viewer permissions.

        Raises:
            SavedMapError: If current catalog terms cannot be read.
        """
        groups = await asyncio.to_thread(
            self.keys.active_groups, request.cookies.get(SESSION_COOKIE)
        )
        try:
            inputs = await asyncio.to_thread(self.pin_inputs, view, existing_processing_owner(request))
            return await review_map(view, groups, self.lookup, inputs)
        except (httpx2.HTTPError, ValueError) as error:
            raise SavedMapError(
                503, "Catalog licenses are unavailable. Try again shortly."
            ) from error

    async def check_published_view(
        self, slug: str, view: SavedMapView, token: str | None
    ) -> None:
        """Withhold older map documents whose current guarded layers lack a valid delegation.

        Args:
            slug: Published map being opened.
            view: Stored layer configuration.
            token: Session cookie for this map, when the password has been redeemed.

        Raises:
            SavedMapError: If current permissions cannot be established for a guarded layer.
        """
        inputs = await asyncio.to_thread(self.pin_inputs, view, None)
        for collection, item_id in catalog_layers(view, inputs):
            try:
                item = await self.lookup(collection, item_id)
            except (httpx2.HTTPError, ValueError) as error:
                raise SavedMapError(
                    503, "The catalog is temporarily unavailable."
                ) from error
            rules = catalog_rules(item) if item else ()
            if not has_restricted_use(rules):
                continue
            grant = (
                await asyncio.to_thread(
                    self.store.get_viewer_layer_grant, slug, token, collection, item_id
                )
                if token
                else None
            )
            groups = frozenset(grant["groups"]) if grant else frozenset()
            if (
                not grant
                or not permits(rules, "shared_maps", groups)
                or not permits(rules, "view", groups)
            ):
                raise SavedMapError(
                    403, "The map publisher needs to review sharing for this dataset."
                )

    async def prepare(
        self,
        view: SavedMapView,
        confirmation: MapSharingConfirmation | None,
        request: Request,
    ) -> ReviewedMapSharing:
        """Recompute rights at the actual write and check the creator's current confirmation.

        Args:
            view: Map the creator is publishing or updating.
            confirmation: Submitted acknowledgement and optional new password.
            request: Creator's browser request.

        Returns:
            Reviewed permissions and password verifier for the saved-map transaction.

        Raises:
            SavedMapError: If a layer, permission, acknowledgement or password prevents publication.
        """
        review, grants = await self.review(view, request)
        return await asyncio.to_thread(
            prepare_publication, review, grants, confirmation
        )

    async def allows_session(
        self,
        subject: CatalogSubject,
        identity: CatalogIdentity,
        action: Action,
        rules: tuple[FolderRule, ...],
        asset: str | None,
    ) -> bool:
        """Check the active map revision and current provider policy for the recorded session.

        Args:
            subject: Database references derived from the viewer's cookies.
            identity: Catalog collection and item.
            action: Proposed use of this dataset.
            rules: Current provider rules from the catalog.
            asset: Selected file for an attachment-specific read.

        Returns:
            Whether the published layer and original provider still allow the requested use.
        """
        if action == "shared_maps" or not subject.map_slug or not subject.map_session:
            return False
        grant = await asyncio.to_thread(
            self.store.viewer_layer_for_session_digest,
            subject.map_slug,
            bytes.fromhex(subject.map_session),
            *identity,
        )
        if (
            not grant
            or action not in grant["actions"]
            or (asset is not None and asset not in grant["assets"])
        ):
            return False
        groups = frozenset(grant["groups"])
        return permits(rules, "shared_maps", groups) and permits(rules, action, groups)
