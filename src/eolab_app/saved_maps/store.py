"""Persist named map configurations in the application's PostgreSQL database."""

from collections.abc import Iterator
from contextlib import contextmanager
from copy import deepcopy
from dataclasses import dataclass
from hashlib import sha256
from hmac import compare_digest
from importlib.resources import files
import json
from secrets import token_hex
from typing import Any, cast
from uuid import UUID, uuid4

import psycopg
from psycopg.rows import dict_row
from psycopg.types.json import Jsonb
from pydantic import ValidationError
from eolab_app.saved_maps.sharing_grants import (
    STORED_LAYER_GRANT,
    SharedMapLayerGrant,
    ReviewedMapSharing,
    password_verifier,
)

from eolab_app.saved_maps.models import (
    CreateSavedMap,
    INVALID_MAP_EDIT_LINK,
    MapAdminRevision,
    PublishedMapSummary,
    PublishedSavedMap,
    SavedMap,
    SavedMapError,
    SharedLayerDefinition,
    UpdateSavedMap,
)

ACTIVE_MAP_CONDITION = (
    "slug=%(slug)s AND deleted_at IS NULL "
    "AND (%(edit_token_digest)s::bytea IS NULL OR edit_token_digest=%(edit_token_digest)s)"
)


def _matches_map_password(password: str, verifier: str) -> bool:
    """Compare a submitted map password with the saved verifier.

    Args:
        password: Password entered to open a map or proposed as its replacement.
        verifier: Stored salt and digest for the current map revision.

    Returns:
        Whether the password matches the current one.
    """
    salt = verifier.split(".", 1)[0]
    return compare_digest(verifier, password_verifier(password, salt))


def _map_edit_token_digest(edit_token: str | None) -> bytes | None:
    """Hash a private edit token before using it in the saved-map database.

    Args:
        edit_token: Validated token for one map, or None for an unrestricted lookup.

    Returns:
        SHA-256 digest, or None when no token check is required.
    """
    return (
        sha256(edit_token.encode("ascii")).digest() if edit_token is not None else None
    )


@dataclass(frozen=True)
class SourceRevisionMigration:
    """Report a selected map's obsolete fields and whether their removal committed.

    Attributes:
        slug: Unchanged map URL name.
        revision: Current map revision after this operation.
        changed_layers: Number of layers with obsolete Catalog or shared-label fields removed.
        applied: Whether the database was updated; false for previews and no-ops.
        upgrades_format: Whether the protected Site Condition map needs its version marker updated.
    """

    slug: str
    revision: int
    changed_layers: int
    applied: bool
    upgrades_format: bool


class SavedMapStore:
    """Store and update named maps without contacting their referenced data sources."""

    def __init__(self, conninfo: str = "", capacity: int = 1000) -> None:
        """Configure database access and the maximum number of saved maps.

        Args:
            conninfo: PostgreSQL connection string; empty uses the standard PG environment.
            capacity: Site-wide maximum for named maps and, separately, for distinct layer links.

        Raises:
            ValueError: If capacity is not positive.
        """
        if capacity < 1:
            raise ValueError("Saved-map capacity must be positive.")
        self.conninfo = conninfo
        self.capacity = capacity

    @contextmanager
    def transaction(self) -> Iterator[psycopg.Cursor[dict[str, Any]]]:
        """Open a short transaction with bounded connection, statement and lock waits.

        Yields:
            Cursor for this component's saved_maps schema.

        Raises:
            SavedMapError: If PostgreSQL is unavailable or stored map data is invalid.
        """
        try:
            with psycopg.connect(
                self.conninfo,
                connect_timeout=3,
                options="-c statement_timeout=5000 -c lock_timeout=3000",
                row_factory=dict_row,
            ) as connection:
                with connection.cursor() as cursor:
                    yield cursor
        except (psycopg.Error, ValidationError) as error:
            raise SavedMapError(
                503, "Saved-map storage is unavailable. Try again shortly."
            ) from error

    def initialize_schema(self) -> None:
        """Initialize saved-map storage and apply the site's capacity to existing layer links.

        Raises:
            SavedMapError: If schema initialization cannot complete.
        """
        with self.transaction() as cursor:
            cursor.execute(
                files("eolab_app.saved_maps").joinpath("schema.sql").read_text()
            )
            self._remove_excess_layer_links(cursor)

    def _remove_excess_layer_links(
        self, cursor: psycopg.Cursor[dict[str, Any]]
    ) -> None:
        """Expire the oldest layer links until the newest links fit within site capacity.

        Args:
            cursor: Cursor in the schema setup or link creation transaction.
        """
        cursor.execute(
            "DELETE FROM saved_maps.layer_links WHERE creation_order IN "
            "(SELECT creation_order FROM saved_maps.layer_links "
            "ORDER BY creation_order DESC OFFSET %s)",
            (self.capacity,),
        )

    def save_layer_link(self, definition: SharedLayerDefinition) -> UUID:
        """Reuse a link at its original age or create one and expire the oldest excess links.

        Args:
            definition: Validated source identity and presentation for one layer.

        Returns:
            Opaque UUID, independent of the named-map namespace and edit tokens.

        Raises:
            SavedMapError: If the database cannot store the link.
        """
        document = definition.model_dump(mode="json", exclude_unset=True)
        digest = sha256(
            json.dumps(document, sort_keys=True, separators=(",", ":")).encode()
        ).digest()
        with self.transaction() as cursor:
            cursor.execute(
                "LOCK TABLE saved_maps.layer_links IN SHARE ROW EXCLUSIVE MODE"
            )
            cursor.execute(
                "SELECT id FROM saved_maps.layer_links WHERE definition_digest=%s",
                (digest,),
            )
            existing = cursor.fetchone()
            if existing:
                return existing["id"]
            link_id = uuid4()
            cursor.execute(
                "INSERT INTO saved_maps.layer_links (id, definition_digest, definition) VALUES (%s, %s, %s)",
                (link_id, digest, Jsonb(document)),
            )
            self._remove_excess_layer_links(cursor)
            return link_id

    def get_linked_layer(self, link_id: UUID) -> SharedLayerDefinition:
        """Read the stored view settings for one layer link.

        Args:
            link_id: Opaque identifier issued by this site.

        Returns:
            Validated layer definition for the route to authorize before delivery.

        Raises:
            SavedMapError: If the link is unknown or storage cannot supply its definition.
        """
        with self.transaction() as cursor:
            cursor.execute(
                "SELECT definition FROM saved_maps.layer_links WHERE id=%s", (link_id,)
            )
            row = cursor.fetchone()
            if row is None:
                raise SavedMapError(
                    404, "This layer link was not found. Ask the sender for a new link."
                )
            return SharedLayerDefinition.model_validate(row["definition"])

    def create_saved_map(
        self, request: CreateSavedMap, *, sharing: ReviewedMapSharing | None = None
    ) -> PublishedSavedMap:
        """Store a new map without replacing an existing map with the same URL name.

        Args:
            request: Validated title, optional subtitle, URL name and map document.
            sharing: Server-reviewed dataset grants and salted verifier, when required.

        Returns:
            Stored map with its password status, creation time and private edit token.
            Only the digest of the token is stored in the database.

        Raises:
            SavedMapError: For a duplicate name, full site capacity or database failure.
        """
        with self.transaction() as cursor:
            # Serialize count-and-insert across app processes; reads remain available.
            cursor.execute("LOCK TABLE saved_maps.maps IN SHARE ROW EXCLUSIVE MODE")
            cursor.execute(
                "SELECT 1 FROM saved_maps.maps WHERE slug=%s", (request.slug,)
            )
            if cursor.fetchone():
                raise SavedMapError(
                    409, "That map link name is already in use. Choose another name."
                )
            cursor.execute("SELECT count(*) AS count FROM saved_maps.maps")
            if cursor.fetchone()["count"] >= self.capacity:
                raise SavedMapError(
                    503,
                    "This site's saved-map capacity is full. Contact the site administrator.",
                )
            edit_token = token_hex(32)
            if sharing and sharing.grants and not sharing.verifier:
                raise SavedMapError(422, "Set a password for this shared map.")
            cursor.execute(
                "INSERT INTO saved_maps.maps (slug, title, subtitle, view, edit_token_digest, workshop_password, workshop_grants) "
                "VALUES (%s, %s, %s, %s, %s, %s, %s) "
                'RETURNING slug, title, subtitle, view, revision, created_at AS "createdAt", '
                'workshop_password IS NOT NULL AS "passwordProtected"',
                (
                    request.slug,
                    request.title,
                    request.subtitle,
                    Jsonb(request.view.model_dump(mode="json", exclude_unset=True)),
                    _map_edit_token_digest(edit_token),
                    sharing.verifier if sharing else None,
                    Jsonb(sharing.grants if sharing else []),
                ),
            )
            return PublishedSavedMap.model_validate(
                {**cursor.fetchone(), "editToken": edit_token}
            )

    def get_saved_map(
        self,
        slug: str,
        *,
        edit_token: str | None = None,
        viewer_token: str | None = None,
        administrator: bool = False,
    ) -> SavedMap:
        """Read an active map by its exact URL name; deleted maps are unavailable.

        Args:
            slug: Validated lowercase URL name.
            edit_token: Require this private edit token to match the map when supplied.
            viewer_token: Session cookie set when the viewer unlocked this map.
            administrator: The calling admin endpoint already verified site credentials.

        Returns:
            Stored map document and metadata, including whether this revision needs a password.

        Raises:
            SavedMapError: If the map is absent, the token is invalid, or storage cannot be read.
        """
        with self.transaction() as cursor:
            cursor.execute(
                'SELECT slug, title, subtitle, view, revision, created_at AS "createdAt", '
                'workshop_password IS NOT NULL AS "passwordProtected", '
                "workshop_password IS NOT NULL AND NOT EXISTS (SELECT 1 FROM saved_maps.workshop_sessions s "
                "WHERE s.digest=%(viewer_token)s AND s.slug=maps.slug AND s.revision=maps.revision AND s.expires_at>now()) AS locked "
                f"FROM saved_maps.maps WHERE {ACTIVE_MAP_CONDITION}",
                {
                    "slug": slug,
                    "edit_token_digest": _map_edit_token_digest(edit_token),
                    "viewer_token": sha256((viewer_token or "").encode()).digest(),
                },
            )
            row = cursor.fetchone()
            if row is None:
                if edit_token is not None:
                    raise SavedMapError(403, INVALID_MAP_EDIT_LINK)
                raise SavedMapError(404, "Saved map not found.")
            if row.pop("locked") and not (administrator or edit_token):
                raise SavedMapError(401, "Enter the map password to open this map.")
            try:
                return SavedMap.model_validate(row)
            except ValidationError as error:
                raise SavedMapError(
                    422,
                    "This saved map has settings this site cannot open. Ask the map owner for an updated map.",
                ) from error

    def unlock_shared_map(self, slug: str, password: str, address: str) -> str:
        """Verify the map password and issue access tied to this map revision.

        Args:
            slug: Fixed URL name of a published map.
            password: Viewer's submitted password.
            address: Connecting address for bounded password attempts.

        Returns:
            A fresh opaque session cookie. Only its digest is stored.

        Raises:
            SavedMapError: If the map is absent, password is wrong or attempts are limited.
        """
        token = token_hex(32)
        with self.transaction() as cursor:
            cursor.execute(
                "SELECT revision,workshop_password FROM saved_maps.maps WHERE slug=%s AND deleted_at IS NULL FOR SHARE",
                (slug,),
            )
            row = cursor.fetchone()
            if not row or not row["workshop_password"]:
                raise SavedMapError(404, "Password-protected map not found.")
            cursor.execute(
                "DELETE FROM saved_maps.workshop_attempts WHERE expires_at<=now()"
            )
            cursor.execute(
                "DELETE FROM saved_maps.workshop_sessions WHERE expires_at<=now()"
            )
            address_digest = sha256(address.encode()).digest()
            cursor.execute(
                """INSERT INTO saved_maps.workshop_attempts AS previous
                (slug,address_digest,attempts,expires_at) VALUES (%s,%s,1,now()+interval '5 minutes')
                ON CONFLICT(slug,address_digest) DO UPDATE SET attempts=previous.attempts+1
                WHERE previous.attempts<12 RETURNING attempts""",
                (slug, address_digest),
            )
            if cursor.fetchone() is None:
                raise SavedMapError(
                    429, "Too many password attempts. Try again in five minutes."
                )
            correct = _matches_map_password(password, row["workshop_password"])
            if correct:
                cursor.execute(
                    "DELETE FROM saved_maps.workshop_attempts WHERE slug=%s AND address_digest=%s",
                    (slug, address_digest),
                )
                cursor.execute(
                    """INSERT INTO saved_maps.workshop_sessions(digest,slug,revision,expires_at)
                    VALUES (%s,%s,%s,now()+interval '12 hours')""",
                    (sha256(token.encode()).digest(), slug, row["revision"]),
                )
        if not correct:
            raise SavedMapError(403, "The map password is incorrect.")
        return token

    def get_viewer_layer_grant(
        self, slug: str, token: str, collection: str, item_id: str
    ) -> SharedMapLayerGrant | None:
        """Find one exact published layer in an unlocked, current map revision.

        Args:
            slug: Shared map's URL name.
            token: Private cookie obtained by unlocking this map.
            collection: Requested catalog collection.
            item_id: Requested catalog item.

        Returns:
            Its stored delegation or None when the map, session or layer is unavailable.
        """
        return self.viewer_layer_for_session_digest(
            slug, sha256(token.encode()).digest(), collection, item_id
        )

    def viewer_layer_for_session_digest(
        self, slug: str, digest: bytes, collection: str, item_id: str
    ) -> SharedMapLayerGrant | None:
        """Return the current published layer for a recorded viewer session.

        Args:
            slug: Map whose password the viewer supplied.
            digest: Database lookup digest of the viewer's session cookie.
            collection: Requested catalog collection.
            item_id: Requested item within the collection.

        Returns:
            The active revision's grant, or None after revision, expiry, or deletion.
        """
        with self.transaction() as cursor:
            cursor.execute(
                """SELECT grant_item FROM saved_maps.workshop_sessions s JOIN saved_maps.maps m
                ON m.slug=s.slug AND m.revision=s.revision
                CROSS JOIN LATERAL jsonb_array_elements(m.workshop_grants) AS grant_item
                WHERE s.digest=%s AND s.slug=%s AND s.expires_at>now() AND m.deleted_at IS NULL
                AND grant_item->>'collection'=%s AND grant_item->>'item'=%s""",
                (digest, slug, collection, item_id),
            )
            row = cursor.fetchone()
            return (
                STORED_LAYER_GRANT.validate_python(row["grant_item"]) if row else None
            )

    def list_published_maps(self) -> list[PublishedMapSummary]:
        """List active and deleted maps with the versions required for administration.

        Returns:
            Map identities, content and private link revisions, deletion times and
            password and link status, ordered by title and URL name. Excludes
            documents, credentials and their digests.

        Raises:
            SavedMapError: If storage is unavailable.
        """
        with self.transaction() as cursor:
            cursor.execute(
                'SELECT slug, title, revision, deleted_at AS "deletedAt", '
                'edit_link_revision AS "editLinkRevision", '
                'workshop_password IS NOT NULL AS "passwordProtected", '
                'edit_token_digest IS NOT NULL AS "hasEditLink" '
                "FROM saved_maps.maps ORDER BY lower(title), slug"
            )
            return cast(list[PublishedMapSummary], cursor.fetchall())

    def reset_map_password(self, slug: str, revision: int, password: str) -> None:
        """Replace an active map's password and end its existing visitor sessions.

        Advancing the revision also invalidates older editor drafts. The map
        document, layer permissions and private edit link stay unchanged.

        Args:
            slug: URL name of the protected map.
            revision: Map revision the administrator selected.
            password: Validated replacement password.

        Raises:
            SavedMapError: If the map is unavailable, unprotected or stale, the
                password is unchanged, or storage fails.
        """
        with self.transaction() as cursor:
            cursor.execute(
                "SELECT revision, workshop_password FROM saved_maps.maps "
                "WHERE slug=%s AND deleted_at IS NULL AND workshop_password IS NOT NULL "
                "FOR UPDATE",
                (slug,),
            )
            row = cursor.fetchone()
            if row is None:
                raise SavedMapError(404, "Password-protected map not found.")
            if row["revision"] != revision:
                raise SavedMapError(
                    409, "This map changed. Refresh the map list and try again."
                )
            if _matches_map_password(password, row["workshop_password"]):
                raise SavedMapError(422, "Choose a different map password.")
            cursor.execute(
                "UPDATE saved_maps.maps SET workshop_password=%s, revision=revision+1 "
                "WHERE slug=%s",
                (password_verifier(password), slug),
            )

    @staticmethod
    def _lock_reviewed_map(
        cursor: psycopg.Cursor[dict[str, Any]], slug: str, reviewed: MapAdminRevision
    ) -> dict[str, Any]:
        """Lock the map for an admin change only if both reviewed versions still match.

        Args:
            cursor: Transaction that will apply this change before releasing the lock.
            slug: Fixed URL name of the selected map.
            reviewed: Map and private link revisions shown to the administrator.

        Returns:
            Current revisions, deletion time and whether the map has an edit link.

        Raises:
            SavedMapError: If the map is missing or either version changed.
        """
        cursor.execute(
            "SELECT revision, edit_link_revision, deleted_at, "
            "edit_token_digest IS NOT NULL AS has_edit_link "
            "FROM saved_maps.maps WHERE slug=%s FOR UPDATE",
            (slug,),
        )
        row = cursor.fetchone()
        if row is None:
            raise SavedMapError(404, "Saved map not found.")
        if (
            row["revision"] != reviewed.revision
            or row["edit_link_revision"] != reviewed.editLinkRevision
        ):
            raise SavedMapError(
                409,
                "This map or its private edit link changed. No changes were made. "
                "Refresh the map list before trying again.",
            )
        return row

    def issue_edit_token(self, slug: str, reviewed: MapAdminRevision) -> str:
        """Issue a private edit token for the reviewed map and invalidate the previous one.

        Args:
            slug: Fixed URL name of the map selected by a site administrator.
            reviewed: Versions of the map and private link the administrator reviewed.

        Returns:
            New token. Only the private link revision advances, preserving viewer sessions.

        Raises:
            SavedMapError: If the map is missing, deleted, stale or cannot be updated.
        """
        with self.transaction() as cursor:
            row = self._lock_reviewed_map(cursor, slug, reviewed)
            if row["deleted_at"] is not None:
                raise SavedMapError(404, "Saved map not found.")
            edit_token = token_hex(32)
            cursor.execute(
                "UPDATE saved_maps.maps SET edit_token_digest=%s, "
                "edit_link_revision=edit_link_revision+1 WHERE slug=%s",
                (_map_edit_token_digest(edit_token), slug),
            )
        return edit_token

    def revoke_edit_token(self, slug: str, reviewed: MapAdminRevision) -> None:
        """Invalidate the reviewed private link, including for a deleted map.

        Args:
            slug: Fixed URL name of the map selected by a site administrator.
            reviewed: Versions of the map and private link the administrator reviewed.

        Raises:
            SavedMapError: If the map is missing, stale or cannot be updated.
        """
        with self.transaction() as cursor:
            row = self._lock_reviewed_map(cursor, slug, reviewed)
            if not row["has_edit_link"]:
                return
            cursor.execute(
                "UPDATE saved_maps.maps SET edit_token_digest=NULL, "
                "edit_link_revision=edit_link_revision+1 WHERE slug=%s",
                (slug,),
            )

    def migrate_source_revisions(
        self, slug: str, *, apply: bool = False, expected_revision: int | None = None
    ) -> SourceRevisionMigration:
        """Preview or remove obsolete Catalog and Site Condition label settings.

        Call explicitly during an upgrade, after backup and stopping old app
        writers. This command updates only the selected map after its complete
        settings pass validation. The protected Site Condition map keeps its
        URL and its shared polygon references.
        Shared polygon storage is never accessed. A changed map advances its
        revision once, invalidating old administrator drafts. Compatible maps
        are no-ops, including a retry with the previously applied revision.

        Args:
            slug: Existing map's fixed URL name.
            apply: Commit the validated change instead of only previewing it.
            expected_revision: Revision reviewed in the preview; required to apply.

        Returns:
            Layer count, resulting revision and whether a change committed.

        Raises:
            SavedMapError: If missing or deleted, the reviewed revision is stale,
                application lacks a revision, the candidate remains incompatible,
                or the database transaction fails. Failures leave the map intact.
        """
        if apply and expected_revision is None:
            raise SavedMapError(
                422, "Applying a migration requires the preview revision."
            )
        with self.transaction() as cursor:
            cursor.execute(
                'SELECT slug, title, subtitle, view, revision, created_at AS "createdAt", '
                'workshop_password IS NOT NULL AS "passwordProtected" '
                "FROM saved_maps.maps WHERE slug=%s AND deleted_at IS NULL FOR UPDATE",
                (slug,),
            )
            row = cursor.fetchone()
            if row is None:
                raise SavedMapError(404, "Saved map not found.")
            candidate = deepcopy(row)
            if not isinstance(candidate["view"], dict):
                raise SavedMapError(422, "The stored map must be a JSON object.")
            upgrades_format = (
                slug == "nhi-site-condition-mapper"
                and candidate["view"].get("schemaVersion") == 3
            )
            if upgrades_format:
                candidate["view"]["schemaVersion"] = 5
            changed_layers = 0
            # Persisted legacy JSON cannot satisfy the current contract until
            # these fields are removed. Validate the entire result below.
            layers = candidate["view"].get("layers")
            if isinstance(layers, list):
                for layer in layers:
                    if not isinstance(layer, dict):
                        continue
                    if "catalogItem" in layer and "sourceRevision" in layer:
                        del layer["sourceRevision"]
                        changed_layers += 1
                    elif (
                        slug == "nhi-site-condition-mapper"
                        and "sharedAnnotation" in layer
                    ):
                        appearance = layer.get("appearance")
                        if (
                            isinstance(appearance, dict)
                            and isinstance(appearance.get("labels"), bool)
                            and isinstance(appearance.get("notes"), bool)
                        ):
                            notes = appearance.pop("notes")
                            appearance["labels"] = appearance["labels"] or notes
                            changed_layers += 1
            try:
                SavedMap.model_validate(candidate)
            except ValidationError as error:
                raise SavedMapError(
                    422,
                    "This map has other incompatible settings. Inspect the saved document before upgrading.",
                ) from error
            applied = apply and (changed_layers > 0 or upgrades_format)
            if applied:
                if expected_revision != row["revision"]:
                    raise SavedMapError(
                        409,
                        "This map changed since preview. Preview its current revision again.",
                    )
                cursor.execute(
                    "UPDATE saved_maps.maps SET view=%s, revision=revision+1 WHERE slug=%s "
                    "RETURNING revision",
                    (Jsonb(candidate["view"]), slug),
                )
                row["revision"] = cursor.fetchone()["revision"]
            return SourceRevisionMigration(
                slug, row["revision"], changed_layers, applied, upgrades_format
            )

    def delete_edited_map(self, slug: str, *, edit_token: str, revision: int) -> None:
        """Hide the active map only if its private edit link and revision still match.

        Args:
            slug: Published map's fixed URL name.
            edit_token: Private edit credential for this map.
            revision: Revision the editor confirmed for deletion.

        Raises:
            SavedMapError: If the link is invalid, the map changed, or storage fails.
        """
        with self.transaction() as cursor:
            cursor.execute(
                "SELECT revision FROM saved_maps.maps WHERE slug=%s "
                "AND edit_token_digest=%s AND deleted_at IS NULL FOR UPDATE",
                (slug, _map_edit_token_digest(edit_token)),
            )
            row = cursor.fetchone()
            if row is None:
                raise SavedMapError(403, INVALID_MAP_EDIT_LINK)
            if row["revision"] != revision:
                raise SavedMapError(
                    409, "This map changed. Reload to review it before deleting it."
                )
            self._set_locked_map_deleted(cursor, slug, deleted=True)

    def set_map_deleted(
        self, slug: str, reviewed: MapAdminRevision, *, deleted: bool
    ) -> None:
        """Hide or restore the map and private link reviewed by a site administrator.

        Actual state changes advance the revision so an older editor cannot save
        over a restored map. Requesting the current state at its current versions does nothing.
        Deleted maps keep their URL reserved and still count toward site capacity.
        Referenced shared layers and their polygons are never modified.

        Args:
            slug: Fixed URL name of the map.
            reviewed: Versions of the map and private link the administrator reviewed.
            deleted: True to hide the map; False to restore it.

        Raises:
            SavedMapError: If the map is missing, stale or cannot be updated.
        """
        with self.transaction() as cursor:
            row = self._lock_reviewed_map(cursor, slug, reviewed)
            if (row["deleted_at"] is not None) == deleted:
                return
            self._set_locked_map_deleted(cursor, slug, deleted=deleted)

    def _set_locked_map_deleted(
        self, cursor: psycopg.Cursor[dict[str, Any]], slug: str, *, deleted: bool
    ) -> None:
        """Change the locked map's availability and invalidate older drafts and sessions.

        Args:
            cursor: Transaction holding the row lock for the authorized change.
            slug: URL name to reserve with the saved configuration.
            deleted: True to hide the map, False to restore it.
        """
        cursor.execute(
            "UPDATE saved_maps.maps SET deleted_at=CASE WHEN %s THEN clock_timestamp() "
            "ELSE NULL END, revision=revision+1 WHERE slug=%s",
            (deleted, slug),
        )

    def update_saved_map(
        self,
        slug: str,
        request: UpdateSavedMap,
        *,
        edit_token: str | None = None,
        sharing: ReviewedMapSharing | None = None,
    ) -> SavedMap:
        """Replace an active map's configuration if the revision and access still match.

        Args:
            slug: Existing map's fixed URL name.
            request: Validated replacement configuration and expected revision.
            edit_token: Private token required for a publisher's save. Administrators
                can save with their existing authorization and no token.
            sharing: Reviewed grants and any approval to change or remove a password.

        Returns:
            Updated map with the same URL and creation time, new revision and password status.

        Raises:
            SavedMapError: If the map is missing, unauthorized, renamed, stale, the password
                change lacks consent, or storage fails.
        """
        if request.slug != slug:
            raise SavedMapError(422, "A published map's URL cannot be changed.")
        map_access = {
            "slug": slug,
            "edit_token_digest": _map_edit_token_digest(edit_token),
        }
        with self.transaction() as cursor:
            cursor.execute(
                "UPDATE saved_maps.maps SET title=%(title)s, subtitle=%(subtitle)s, "
                "view=%(view)s, revision=revision+1, workshop_grants=%(grants)s, "
                "workshop_password=CASE WHEN %(protected)s THEN coalesce(%(verifier)s,workshop_password) END "
                f"WHERE {ACTIVE_MAP_CONDITION} AND revision=%(revision)s "
                "AND (workshop_password IS NULL OR %(protected)s OR %(remove_password)s) "
                "AND (NOT %(protected)s OR %(verifier)s::text IS NOT NULL OR workshop_password IS NOT NULL) "
                'RETURNING slug, title, subtitle, view, revision, created_at AS "createdAt", '
                'workshop_password IS NOT NULL AS "passwordProtected"',
                {
                    **map_access,
                    "title": request.title,
                    "subtitle": request.subtitle,
                    "view": Jsonb(
                        request.view.model_dump(mode="json", exclude_unset=True)
                    ),
                    "revision": request.revision,
                    "grants": Jsonb(sharing.grants if sharing else []),
                    "protected": bool(sharing and sharing.grants),
                    "remove_password": bool(sharing and sharing.remove_password),
                    "verifier": sharing.verifier if sharing else None,
                },
            )
            row = cursor.fetchone()
            if row is not None:
                return SavedMap.model_validate(row)
            cursor.execute(
                f"SELECT revision, workshop_password IS NOT NULL AS protected FROM saved_maps.maps WHERE {ACTIVE_MAP_CONDITION}",
                map_access,
            )
            current = cursor.fetchone()
            if current is None:
                if edit_token is not None:
                    raise SavedMapError(403, INVALID_MAP_EDIT_LINK)
                raise SavedMapError(404, "Saved map not found.")
            if current["revision"] == request.revision and current["protected"]:
                raise SavedMapError(
                    409,
                    "Confirm that anyone with the link can open this map before removing its password.",
                )
            if (
                current["revision"] == request.revision
                and sharing
                and sharing.grants
                and not sharing.verifier
                and not current["protected"]
            ):
                raise SavedMapError(422, "Set a password for this shared map.")
            raise SavedMapError(
                409,
                "This map changed while you were editing it. Reload to see the latest version before saving.",
            )
