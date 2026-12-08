"""Bind saved-map publication and participant passwords to current catalog policy."""

import asyncio
from hashlib import sha256
import re
from urllib.parse import urlsplit

from fastapi import Request
from pydantic import BaseModel, Field, SecretStr

import httpx2
from eolab_app.catalog.data_permissions import CatalogIdentity, catalog_rules
from eolab_app.catalog.folder_access import Action, FolderRule, permits
from eolab_app.catalog_keys import CatalogKeyStore, SESSION_COOKIE
from eolab_app.saved_maps.models import (
    SavedMapError,
    SavedMapView,
)
from eolab_app.saved_maps.store import SavedMapStore
from eolab_app.saved_maps.workshops import (
    ItemLookup,
    PublicationReview,
    WorkshopConfirmation,
    catalog_layers,
    needs_workshop_permission,
    prepare_publication,
    review_map,
)


from eolab_app.saved_maps.workshop_grants import WorkshopLayerGrant, WorkshopPublication


class WorkshopPassword(BaseModel):
    """Receive a workshop password in the request body, separately from the map JSON."""

    password: SecretStr = Field(min_length=1, max_length=256)


def workshop_cookie(slug: str) -> str:
    """Return the session-cookie name unique to a workshop URL name.

    Args:
        slug: Published map's fixed URL name.

    Returns:
        Host-only cookie name for this map's participant session.
    """
    return "__Host-eolab-workshop-" + sha256(slug.encode()).hexdigest()[:20]


class WorkshopAccess:
    """Coordinate catalogue permissions and saved-map grants without forwarding credentials."""

    def __init__(
        self, store: SavedMapStore, keys: CatalogKeyStore, lookup: ItemLookup
    ) -> None:
        """Bind the site's saved-map store, active key groups, and internal item reader.

        Args:
            store: Owns published revisions and participant sessions.
            keys: Provides the publisher's active catalog groups.
            lookup: Returns the current catalog record for an exact item identity.
        """
        self.store = store
        self.keys = keys
        self.lookup = lookup

    async def review(
        self, view: SavedMapView, request: Request
    ) -> tuple[PublicationReview, list[WorkshopLayerGrant]]:
        """Build the publication disclosure using only this creator's catalog keys.

        Args:
            view: Proposed saved map with all its layers.
            request: Creator's browser request carrying any catalog session.

        Returns:
            Dataset disclosures and the corresponding private participant permissions.

        Raises:
            SavedMapError: If current catalog terms cannot be read.
        """
        groups = await asyncio.to_thread(
            self.keys.active_groups, request.cookies.get(SESSION_COOKIE)
        )
        try:
            return await review_map(view, groups, self.lookup)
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
        for collection, item_id in catalog_layers(view):
            try:
                item = await self.lookup(collection, item_id)
            except (httpx2.HTTPError, ValueError) as error:
                raise SavedMapError(
                    503, "The catalog is temporarily unavailable."
                ) from error
            rules = catalog_rules(item) if item else ()
            if not needs_workshop_permission(rules):
                continue
            grant = (
                await asyncio.to_thread(
                    self.store.participant_grant, slug, token, collection, item_id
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
        confirmation: WorkshopConfirmation | None,
        request: Request,
    ) -> WorkshopPublication:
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

    async def allows(
        self,
        request: Request,
        identity: CatalogIdentity,
        action: Action,
        rules: tuple[FolderRule, ...],
        asset: str | None,
    ) -> bool:
        """Grant only a currently allowed action on an exact layer of an unlocked map.

        Args:
            request: Request identifying the workshop context and its opaque cookie.
            identity: Catalog collection and item selected by the server.
            action: Requested use. Workshop participants cannot delegate access.
            rules: Current provider rules for this dataset or attachment.
            asset: Explicit attachment key for an original-file request.

        Returns:
            True if the reviewed map revision contains this source and use.
        """
        if action == "shared_maps":
            return False
        slug = request.headers.get("x-eolab-workshop") or request.query_params.get(
            "workshop"
        )
        if not slug:
            ref = urlsplit(request.headers.get("referer", ""))
            match = re.fullmatch(r"/maps/([a-z0-9]+(?:-[a-z0-9]+)*)/?", ref.path)
            if ref.netloc != request.url.netloc or not match:
                return False
            slug = match[1]
        if len(slug) > 80 or not re.fullmatch(r"[a-z0-9]+(?:-[a-z0-9]+)*", slug):
            return False
        token = request.cookies.get(workshop_cookie(slug))
        if not token:
            return False
        grant = await asyncio.to_thread(
            self.store.participant_grant, slug, token, *identity
        )
        if (
            not grant
            or action not in grant["actions"]
            or (asset is not None and asset not in grant["assets"])
        ):
            return False
        groups = frozenset(grant["groups"])
        return permits(rules, "shared_maps", groups) and permits(rules, action, groups)
