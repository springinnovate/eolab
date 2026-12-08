"""Bind saved-map publication and viewer access to current catalog policy."""

import asyncio
from hashlib import sha256
import re
from urllib.parse import urlsplit

from fastapi import Request
from pydantic import BaseModel, Field, SecretStr

import httpx2
from eolab_app.catalog.data_permissions import CatalogIdentity, CatalogSubject, catalog_rules
from eolab_app.catalog.folder_access import Action, FolderRule, permits
from eolab_app.catalog_keys import CatalogKeyStore, SESSION_COOKIE, TOKEN, key_digest
from eolab_app.saved_maps.models import (
    SavedMapError,
    SavedMapView,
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


def map_session_cookie_name(slug: str) -> str:
    """Return the session-cookie name for the given shared map.

    Args:
        slug: Published map's fixed URL name.

    Returns:
        Host-only cookie name for this map's viewer session.
    """
    return "__Host-eolab-workshop-" + sha256(slug.encode()).hexdigest()[:20]


def catalog_subject(request: Request) -> CatalogSubject:
    """Identify the request's revocable catalog and map sessions for a later data read.

    Args:
        request: Incoming request containing the optional catalog cookie and shared map context.

    Returns:
        Database lookup digests. These values cannot be redeemed as browser credentials.
    """
    session = request.cookies.get(SESSION_COOKIE)
    subject = CatalogSubject(catalog=key_digest(session).hex() if session and TOKEN.fullmatch(session) else None)
    slug = request.headers.get("x-eolab-workshop") or request.query_params.get(
        "workshop"
    )
    if not slug:
        ref = urlsplit(request.headers.get("referer", ""))
        match = re.fullmatch(r"/maps/([a-z0-9]+(?:-[a-z0-9]+)*)/?", ref.path)
        if ref.netloc != request.url.netloc or not match:
            return subject
        slug = match[1]
    if len(slug) > 80 or not re.fullmatch(r"[a-z0-9]+(?:-[a-z0-9]+)*", slug):
        return subject
    token = request.cookies.get(map_session_cookie_name(slug))
    if not token:
        return subject
    return subject.model_copy(update={"map_slug": slug, "map_session": sha256(token.encode()).hexdigest()})


class SharedMapAccess:
    """Check what a map creator can share and what a viewer can access through that map."""

    def __init__(
        self, store: SavedMapStore, keys: CatalogKeyStore, lookup: ItemLookup
    ) -> None:
        """Bind the site's saved-map store, active key groups, and internal item reader.

        Args:
            store: Owns published revisions and viewer sessions.
            keys: Provides the publisher's active catalog groups.
            lookup: Returns the current catalog record for an exact item identity.
        """
        self.store = store
        self.keys = keys
        self.lookup = lookup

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
            request: Request identifying the shared map and carrying its session cookie.
            identity: Catalog collection and item selected by the server.
            action: Requested use. Opening a shared map does not grant permission to share its layers again.
            rules: Current provider rules for this dataset or attachment.
            asset: Explicit attachment key for an original-file request.

        Returns:
            True if the reviewed map revision contains this source and use.
        """
        return await self.allows_session(catalog_subject(request), identity, action, rules, asset)

    async def allows_session(
        self, subject: CatalogSubject, identity: CatalogIdentity, action: Action,
        rules: tuple[FolderRule, ...], asset: str | None,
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
            self.store.viewer_layer_for_session_digest, subject.map_slug,
            bytes.fromhex(subject.map_session), *identity,
        )
        if (
            not grant
            or action not in grant["actions"]
            or (asset is not None and asset not in grant["assets"])
        ):
            return False
        groups = frozenset(grant["groups"])
        return permits(rules, "shared_maps", groups) and permits(rules, action, groups)
