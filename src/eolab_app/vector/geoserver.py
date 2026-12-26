"""Check GeoServer vector-reader support and publish styled vector layers."""

import asyncio
import json
import logging
import re
from dataclasses import dataclass
from pathlib import Path
from typing import Any
from xml.etree import ElementTree

import httpx2

from eolab_app.catalog.geopackage_overviews import GeoPackageOverview
from eolab_app.mounted_data import LOCAL_DATA_MOUNT, is_dataset_path
from eolab_app.rendering.errors import PublicationFailureCategory
from eolab_app.rendering.geoserver import (
    GEOSERVER_WORKSPACE_NAME,
    GeoServerPublicationGateway,
    geoserver_layer_path,
    mounted_file_is_missing,
    mounted_file_path,
)
from eolab_app.rendering.geowebcache import GeoWebCacheLayerConfigurator
from eolab_app.vector.errors import VectorPublicationError, VectorUpstreamError
from eolab_app.vector.models import (
    PreparedVectorStyle,
    VectorFormat,
    VectorGeometryKind,
    VectorReaderAssessment,
    VectorStyle,
    original_vector_resource_name,
)
from eolab_app.vector.styles import vector_style_name
from eolab_app.calculated_fields import CalculatedField

GEOSERVER_VECTOR_STYLE_NAMES: dict[VectorGeometryKind, str] = {
    "point": "vector-point",
    "line": "vector-line",
    "polygon": "vector-polygon",
}
LOGGER = logging.getLogger(__name__)
_VECTOR_READER_REJECTION_PATTERN = re.compile(
    r"(?i)(could not|failed|unable|no such|not found|datastore|feature type|crs)"
)


class GeoServerVectorReaderAssessor:
    """Probe exact vector layers with deployed GeoTools datastore factories."""

    def __init__(
        self,
        geoserver_client: httpx2.AsyncClient,
        geoserver_internal_url: str,
    ) -> None:
        """Create the authenticated read-only assessment adapter.

        Args:
            geoserver_client: Authenticated internal GeoServer client.
            geoserver_internal_url: Internal GeoServer base URL.
        """
        self._geoserver_client = geoserver_client
        self._assessment_url = (
            f"{geoserver_internal_url.rstrip('/')}/rest/eolab/"
            "vector-reader-assessments"
        )

    async def assess(
        self,
        source_format: VectorFormat,
        source_path: Path,
        layer_name: str,
    ) -> VectorReaderAssessment:
        """Open one exact source layer without changing GeoServer state.

        Args:
            source_format: Explicit mounted source format.
            source_path: Canonical mounted source file.
            layer_name: Exact native layer selected by the catalog Item.

        Returns:
            Validated deployed-reader result.

        Raises:
            VectorUpstreamError: If GeoServer is unavailable, rejects the
                request, or returns an invalid assessment document.
        """
        try:
            response = await self._geoserver_client.post(
                self._assessment_url,
                data={
                    "sourceUri": source_path.as_uri(),
                    "sourceFormat": source_format,
                    "layerName": layer_name,
                },
                headers={"Accept": "application/json"},
            )
        except httpx2.RequestError as error:
            raise VectorUpstreamError(
                "The rendering service is unavailable"
            ) from error
        if response.status_code != 200:
            raise VectorUpstreamError(
                "GeoServer could not assess the selected vector layer"
            )
        try:
            return VectorReaderAssessment.model_validate(response.json())
        except ValueError as error:
            raise VectorUpstreamError(
                "GeoServer returned an invalid vector assessment"
            ) from error


@dataclass(frozen=True)
class GeoServerVectorPublicationState:
    """Snapshot resources required by one vector publication.

    Attributes:
        workspace_exists: Whether the initializer-owned workspace exists.
        style_exists: Whether the geometry-specific style exists.
        datastore_exists: Whether the stable vector datastore exists.
        feature_type_exists: Whether the exact configured feature type exists.
        layer_exists: Whether the workspace WMS layer exists.
        store: Private connection metadata for reconciling an existing mounted layer.
    """

    workspace_exists: bool
    style_exists: bool
    datastore_exists: bool
    feature_type_exists: bool
    layer_exists: bool
    store: dict[str, Any] | None = None


class GeoServerVectorPublisher:
    """Publish mounted vector layers as styled GeoServer WMS layers.

    Transport handling, exact accepted-status enforcement, response
    sanitization, and stable failure categories are supplied by a neutral
    rendering gateway. This adapter owns only vector resource topology and
    transitions.
    """

    _publication_kind = "vector"

    def __init__(
        self,
        geoserver_client: httpx2.AsyncClient,
        geoserver_internal_url: str,
        *,
        scan_root: Path | None = None,
        local_root: Path | None = None,
    ) -> None:
        """Create a vector publisher over the shared strict REST gateway.

        Args:
            geoserver_client: Authenticated GeoServer REST client.
            geoserver_internal_url: Internal GeoServer base URL.
            scan_root: Read-only Catalog source mount.
            local_root: Optional root of complete local copies.
        """
        self._scan_root = scan_root
        self._local_root = local_root
        self._gateway = GeoServerPublicationGateway(
            geoserver_client,
            geoserver_internal_url,
            "vector",
            VectorPublicationError,
            self._classify_response_failure,
        )
        self._tile_cache = GeoWebCacheLayerConfigurator(self._gateway)

    async def publish(
        self,
        resource_name: str,
        source_format: VectorFormat,
        source_path: Path,
        layer_name: str,
        geometry_kind: VectorGeometryKind,
        *,
        advertised: bool = True,
        display_levels: tuple[GeoPackageOverview, ...] = (),
        source_version: str | None = None,
    ) -> str:
        """Create or reuse a GeoServer vector layer and apply its default style.

        Args:
            resource_name: Stable configured feature type and WMS layer name.
            source_format: Supported mounted source format.
            source_path: Canonical mounted source file.
            layer_name: Exact native layer selected by the catalog Item.
            geometry_kind: Point, line, or polygon style family.
            advertised: Whether public capabilities may list the result layer.
            source_version: Catalog version shared by both mounted copies.
            display_levels: Admitted display tables in this GeoPackage. An
                unadvertised original layer remains available for exact queries.

        Returns:
            Initialized unqualified default style name.

        Raises:
            VectorPublicationError: If GeoServer is unavailable, initialized
                prerequisites are missing, resource state is unsafe, exact
                layer identity differs, or publication/styling is rejected.
        """
        if source_format not in {"shapefile", "geopackage"}:
            raise ValueError(f"Unsupported vector publisher format: {source_format}")
        if display_levels:
            await self.publish(
                original_vector_resource_name(resource_name),
                source_format,
                source_path,
                layer_name,
                geometry_kind,
                advertised=False,
                source_version=source_version,
            )
        style_name = GEOSERVER_VECTOR_STYLE_NAMES[geometry_kind]
        state = await self._inspect_vector_state(resource_name, style_name)
        self._require_vector_prerequisites(state, style_name)
        if self._is_datastore_only(state):
            await self._delete_datastore(
                resource_name,
                "delete orphan vector datastore",
            )
            state = await self._inspect_vector_state(resource_name, style_name)
            self._require_vector_prerequisites(state, style_name)
        store = state.store or {}
        if self._is_complete_vector(state) and (
            source_version is not None
            or str(store.get("description")).startswith("EOLab vector ")
        ):
            await self._require_native_layer_identity(resource_name, layer_name)
            if await self._replace_mounted_store(
                resource_name, source_format, source_path, source_version, display_levels, store
            ):
                state = await self._inspect_vector_state(resource_name, style_name)
                self._require_vector_prerequisites(state, style_name)
        if self._is_clean_vector(state):
            await self._create_vector_publication(
                resource_name,
                source_format,
                source_path,
                layer_name,
                style_name,
                display_levels,
                source_version,
            )
        elif not self._is_complete_vector(state):
            raise self._vector_state_error(
                "configuration",
                (
                    "The rendering service has an inconsistent existing vector "
                    "publication. Ask an administrator to inspect it, then retry."
                ),
                "reconcile vector resources",
                state,
            )
        await self._require_native_layer_identity(resource_name, layer_name)
        await self._assign_vector_style(resource_name, style_name)
        if not advertised:
            await self._gateway.request(
                "hide private vector publication",
                "PUT",
                f"{geoserver_layer_path(resource_name)}.json",
                accepted_statuses=frozenset({200}),
                json={"layer": {"advertised": False}},
            )
        await self._tile_cache.configure(
            resource_name,
            allow_style_environment=False,
        )
        return style_name

    async def _replace_mounted_store(
        self,
        name: str,
        source_format: VectorFormat,
        path: Path,
        version: str | None,
        levels: tuple[GeoPackageOverview, ...],
        store: dict[str, Any],
    ) -> bool:
        """Switch an owned reader or retire its tiles on a new admission.

        Args:
            name: Scanner-owned datastore and feature type.
            source_format: Admitted vector format.
            path: Confined selected source file.
            version: File set identity or None when returning to NAS-only operation.
            levels: Display levels served through a separate original store.
            store: Current GeoServer datastore read while inspecting the layer.

        Returns:
            True when a changed source needs fresh feature metadata and bounds.

        Raises:
            VectorPublicationError: Store ownership is ambiguous or the update failed.
        """
        endpoint = self._datastore_url(name)
        entries = store.get("connectionParameters", {}).get("entry", [])
        params = {entry.get("@key"): entry.get("$") for entry in entries}
        expected = self._datastore_document(
            name, source_format, path, display_levels=levels, source_version=version
        )
        if levels:
            owned = params.get("GeneralizationInfosProviderParam") == (
                f"eolab-vector-overviews/{name}.xml"
            )
            previous = path  # The original datastore owns the file.
        else:
            if source_format == "geopackage":
                previous = mounted_file_path(params.get("database"))
                owned = (
                    params.get("dbtype") == "geopkg"
                    and params.get("immutable") == params.get("read_only") == "true"
                )
            else:
                previous = mounted_file_path(params.get("url"))
                owned = params.get("create spatial index") == "false"
            owned = bool(
                owned and previous and previous.suffix.lower() == path.suffix.lower()
                and (
                    (self._scan_root and previous.is_relative_to(self._scan_root))
                    or is_dataset_path(previous, self._local_root or LOCAL_DATA_MOUNT)
                )
            )
        if (
            not owned or store.get("name") != name or len(params) != len(entries)
            or not re.fullmatch(r"(?:geopackage|shapefile)-[a-f0-9]{24}(?:_original)?", name)
            or not await self._gateway.owns_single_resource(
                endpoint + "/featuretypes.json?list=configured", "featureType", name
            )
        ):
            raise VectorPublicationError(
                "configuration", "Ask an administrator to check this layer’s GeoServer store."
            )
        if version is None or store.get("description") != expected["dataStore"]["description"]:
            await self.remove(name)
            return True
        if previous != path:
            await self._gateway.request(
                "switch mounted vector source", "PUT", endpoint + ".json",
                accepted_statuses=frozenset({200}), json=expected,
            )
        return False

    async def uses_local_versions(self, versions: set[str]) -> bool:
        """Check configured native vector stores before retiring local copies.

        Args:
            versions: Local versions proposed for removal.

        Returns:
            True when a datastore still references one of the version directories.

        Raises:
            VectorPublicationError: The workspace could not be inspected.
            ValueError: GeoServer returned malformed metadata.
        """
        if self._local_root is None:
            return False
        for name in await self._store_names():
            if not re.fullmatch(r"(?:geopackage|shapefile)-[a-f0-9]{24}", name):
                continue
            response = await self._gateway.request(
                "inspect published vector source", "GET", self._datastore_url(name) + ".json",
                accepted_statuses=frozenset({200}),
            )
            entries = response.json()["dataStore"]["connectionParameters"]["entry"]
            source = "database" if name.startswith("geopackage-") else "url"
            locations = [entry["$"] for entry in entries if entry["@key"] == source]
            path = mounted_file_path(locations[0]) if len(locations) == 1 else None
            if path is None:
                raise ValueError("Cannot identify the published vector source")
            if is_dataset_path(path, self._local_root) and path.parent.name in versions:
                return True
        return False

    async def _store_names(self) -> tuple[str, ...]:
        """List workspace vector data stores without opening their sources.

        Returns:
            Configured store names, including incomplete publications.

        Raises:
            VectorPublicationError: If the REST request fails.
            ValueError: If the inventory is malformed.
        """
        response = await self._gateway.request(
            "list vector publications",
            "GET",
            f"/workspaces/{GEOSERVER_WORKSPACE_NAME}/datastores.json",
            accepted_statuses=frozenset({200, 404}),
        )
        if response.status_code == 404:
            return ()
        stores = response.json().get("dataStores", {}) or {}
        entries = stores.get("dataStore", [])
        if not isinstance(entries, list) or any(
            not isinstance(entry, dict) or not isinstance(entry.get("name"), str)
            for entry in entries
        ):
            raise ValueError("GeoServer returned invalid vector datastore metadata")
        return tuple(entry["name"] for entry in entries)

    async def temporary_layers(self) -> tuple[str, ...]:
        """Discover result and upload datastores for restart-safe expiry cleanup.

        Returns:
            Reserved result and upload names, including incomplete publications.

        Raises:
            VectorPublicationError: If the GeoServer request fails.
            ValueError: If datastore discovery returns malformed metadata.
        """
        return tuple(
            name for name in await self._store_names()
            if name.startswith("vector_result_") or re.fullmatch(r"upload_[a-f0-9]{32}", name)
        )

    async def missing_mounted_layers(
        self, catalog_ids: set[str], scan_root: Path
    ) -> tuple[str, ...]:
        """Find single-layer vector data stores whose catalog item and file are gone.

        Args:
            catalog_ids: Current item IDs in the corresponding mounted collection.
            scan_root: Read-only mount shared with GeoServer.

        Returns:
            Unqualified scanner-generated names safe to check against active registrations.

        Raises:
            VectorPublicationError: If GeoServer cannot inspect a candidate.
            ValueError: If GeoServer returns invalid JSON.
        """
        missing: list[str] = []
        for name in await self._store_names():
            if name in catalog_ids or not re.fullmatch(
                r"(?:geopackage|shapefile)-[a-f0-9]{24}", name
            ):
                continue
            endpoint = self._datastore_url(name)
            response = await self._gateway.request(
                "inspect unowned vector data store",
                "GET",
                endpoint + ".json",
                accepted_statuses=frozenset({200, 404}),
            )
            if response.status_code == 404:
                continue
            store = response.json().get("dataStore", {})
            if store.get("name") != name:
                continue
            entries = store.get("connectionParameters", {}).get("entry", [])
            params = {entry["@key"]: entry.get("$") for entry in entries}
            if len(params) != len(entries):
                continue
            if name.startswith("geopackage-"):
                if (
                    params.get("dbtype") != "geopkg"
                    or params.get("read_only") != "true"
                    or params.get("immutable") != "true"
                ):
                    continue
                location, suffix = params.get("database"), ".gpkg"
            else:
                if params.get("create spatial index") != "false":
                    continue
                location, suffix = params.get("url"), ".shp"
            path = mounted_file_path(location)
            root = scan_root
            if path and self._local_root and is_dataset_path(path, self._local_root):
                root = self._local_root
            if not await asyncio.to_thread(
                mounted_file_is_missing, location, root, (suffix,)
            ):
                continue
            if await self._gateway.owns_single_resource(
                endpoint + "/featuretypes.json?list=configured", "featureType", name
            ):
                missing.append(name)
        return tuple(missing)

    async def remove(self, resource_name: str) -> None:
        """Remove a managed datastore and cache, retaining shared upload stores and all files.

        Args:
            resource_name: Reserved vector store selected by its lifecycle owner.

        Raises:
            ValueError: If the name is outside the managed namespaces.
            VectorPublicationError: If cleanup must be retried.
        """
        if not re.fullmatch(
            r"vector_result_[a-f0-9]{32}_[a-f0-9]{32}|upload_[a-f0-9]{32}"
            r"|(?:geopackage|shapefile)-[a-f0-9]{24}(?:_original)?",
            resource_name,
        ):
            raise ValueError("Only managed vector publications may expire")
        if resource_name.startswith("upload_") and not await self._gateway.owns_single_resource(
            self._datastore_url(resource_name) + "/featuretypes.json?list=configured",
            "featureType",
            resource_name,
        ):
            return
        await self._tile_cache.remove(resource_name)
        await self._gateway.request(
            "remove obsolete vector publication",
            "DELETE",
            self._datastore_url(resource_name),
            accepted_statuses=frozenset({200, 404}),
            params={"recurse": "true"},
        )

    async def prepare_style(
        self,
        resource_name: str,
        style: VectorStyle,
        *,
        calculated_fields: tuple[CalculatedField, ...] = (),
    ) -> PreparedVectorStyle:
        """Identify an inline appearance and resolve any required label geometry.

        Custom appearances are carried by map requests and are never stored or
        assigned as the GeoServer layer's shared default.

        Args:
            resource_name: Stable server-derived WMS layer resource name.
            style: Complete validated geometry-specific symbol state.
            calculated_fields: Source-validated view definitions bound into its style identity.

        Returns:
            Deterministic style identity and geometry attribute used for labels.

        Raises:
            VectorPublicationError: If the layer is absent or its label geometry
                cannot be read.
        """
        layer_exists = await self._gateway.resource_exists(
            "inspect vector layer before styling",
            f"{geoserver_layer_path(resource_name)}.json?quietOnNotFound=true",
        )
        if not layer_exists:
            raise VectorPublicationError(
                "configuration",
                "The published vector layer is no longer available. Add it to "
                "the map again before styling it.",
            )
        geometry_name = None
        if style.label is not None and (
            style.geometry_kind == "polygon"
            or (style.geometry_kind == "line" and style.label.placement == "center")
        ):
            geometry_name = await self._label_geometry_name(resource_name)
        style_name = vector_style_name(
            resource_name,
            style,
            geometry_name=geometry_name,
            calculated_fields=calculated_fields,
        )
        return PreparedVectorStyle(style_name, geometry_name)

    async def _label_geometry_name(self, resource_name: str) -> str:
        """Resolve the geometry attribute of an already authorized vector layer.

        Args:
            resource_name: Server-derived feature type and datastore identity.

        Returns:
            Exact GeoServer geometry attribute, without assuming a source name.

        Raises:
            VectorPublicationError: If metadata has no unique bounded geometry.
        """
        response = await self._gateway.request(
            "inspect vector label geometry", "GET",
            f"/workspaces/{GEOSERVER_WORKSPACE_NAME}/datastores/{resource_name}"
            f"/featuretypes/{resource_name}.json",
            accepted_statuses=frozenset({200}),
        )
        try:
            attributes = response.json()["featureType"]["attributes"]["attribute"]
            names = [
                attribute["name"] for attribute in attributes
                if isinstance(attribute, dict)
                and isinstance(attribute.get("binding"), str)
                and attribute["binding"].startswith("org.locationtech.jts.geom.")
                and isinstance(attribute.get("name"), str)
                and 0 < len(attribute["name"]) <= 256
            ]
            if len(names) == 1:
                return names[0]
        except (KeyError, TypeError, ValueError):
            pass
        raise VectorPublicationError(
            "configuration", "The rendering service did not identify a unique vector label geometry."
        )

    async def _inspect_vector_state(
        self,
        resource_name: str,
        style_name: str,
    ) -> GeoServerVectorPublicationState:
        """Inspect initialized and vector-specific resources exactly.

        Args:
            resource_name: Stable feature type and WMS layer name.
            style_name: Required initializer-owned vector style.

        Returns:
            Existence snapshot derived only from 200 and 404 responses.

        Raises:
            VectorPublicationError: If inspection violates its response contract.
        """
        workspace_exists = await self._gateway.resource_exists(
            "inspect workspace",
            f"/workspaces/{GEOSERVER_WORKSPACE_NAME}.json?quietOnNotFound=true",
        )
        if not workspace_exists:
            return GeoServerVectorPublicationState(
                False, False, False, False, False
            )
        style_exists = await self._gateway.resource_exists(
            "inspect vector style",
            (
                f"/workspaces/{GEOSERVER_WORKSPACE_NAME}/styles/"
                f"{style_name}.sld?quietOnNotFound=true"
            ),
        )
        datastore = await self._gateway.request(
            "inspect vector datastore", "GET",
            f"{self._datastore_url(resource_name)}.json?quietOnNotFound=true",
            accepted_statuses=frozenset({200, 404}),
        )
        datastore_exists = datastore.status_code == 200
        store = None
        if datastore_exists and datastore.content:
            try:
                store = datastore.json()["dataStore"]
                if not isinstance(store, dict):
                    raise ValueError
            except (ValueError, KeyError, TypeError) as error:
                raise VectorPublicationError(
                    "configuration", "GeoServer returned invalid vector store information."
                ) from error
        feature_type_exists = await self._gateway.resource_exists(
            "inspect vector feature type",
            f"{self._feature_type_url(resource_name)}.json?quietOnNotFound=true",
        )
        layer_exists = await self._gateway.resource_exists(
            "inspect vector layer",
            f"{geoserver_layer_path(resource_name)}.json?quietOnNotFound=true",
        )
        return GeoServerVectorPublicationState(
            workspace_exists,
            style_exists,
            datastore_exists,
            feature_type_exists,
            layer_exists,
            store,
        )

    async def _create_vector_publication(
        self,
        resource_name: str,
        source_format: VectorFormat,
        source_path: Path,
        layer_name: str,
        style_name: str,
        display_levels: tuple[GeoPackageOverview, ...] = (),
        source_version: str | None = None,
    ) -> None:
        """Create a clean datastore and exact configured feature type.

        Args:
            resource_name: Stable GeoServer resource name.
            source_format: Supported mounted source format.
            source_path: Canonical mounted source file.
            layer_name: Exact native layer name.
            style_name: Initialized geometry-specific default style.
            display_levels: Validated display tables, or none for an exact source.
            source_version: Private version for reconciling mounted copies.

        Raises:
            VectorPublicationError: If creation or verification fails.
        """
        try:
            if display_levels:
                await self._gateway.request(
                    "configure vector display levels",
                    "PUT",
                    f"/resource/eolab-vector-overviews/{resource_name}.xml",
                    accepted_statuses=frozenset({200, 201}),
                    content=self._display_levels_xml(
                        resource_name, layer_name, display_levels
                    ),
                    headers={"Content-Type": "application/xml"},
                )
            await self._gateway.request(
                "create vector datastore",
                "POST",
                f"/workspaces/{GEOSERVER_WORKSPACE_NAME}/datastores",
                accepted_statuses=frozenset({201}),
                json=self._datastore_document(
                    resource_name,
                    source_format,
                    source_path,
                    display_levels=display_levels,
                    source_version=source_version,
                ),
                headers={"Accept": "application/json"},
            )
            await self._gateway.request(
                "create exact vector feature type",
                "POST",
                f"{self._datastore_url(resource_name)}/featuretypes",
                accepted_statuses=frozenset({201}),
                params={"recalculate": "nativebbox,latlonbbox"},
                json={
                    "featureType": {
                        "name": resource_name,
                        "nativeName": layer_name,
                        "enabled": True,
                    }
                },
                headers={"Accept": "application/json"},
            )
        except VectorPublicationError:
            await self._rollback_new_vector_publication(resource_name, display_levels)
            raise
        state = await self._inspect_vector_state(resource_name, style_name)
        self._require_vector_prerequisites(state, style_name)
        if self._is_complete_vector(state):
            return
        await self._rollback_new_vector_publication(resource_name, display_levels)
        raise self._vector_state_error(
            "upstream_failure",
            (
                "The rendering service returned an incomplete vector "
                "publication. Retry; if it persists, inspect GeoServer."
            ),
            "verify created vector resources",
            state,
        )

    async def _require_native_layer_identity(
        self,
        resource_name: str,
        expected_layer_name: str,
    ) -> None:
        """Verify that a complete publication targets the selected native layer.

        Args:
            resource_name: Stable configured feature type name.
            expected_layer_name: Exact cataloged layer inside the source.

        Raises:
            VectorPublicationError: If GeoServer returns invalid metadata or a
                different native layer.
        """
        response = await self._gateway.request(
            "verify vector feature identity",
            "GET",
            f"{self._feature_type_url(resource_name)}.json",
            accepted_statuses=frozenset({200}),
            headers={"Accept": "application/json"},
        )
        try:
            feature_type = response.json()["featureType"]
            actual_name = feature_type["name"]
            actual_native_name = feature_type["nativeName"]
        except (KeyError, TypeError, ValueError) as error:
            raise VectorPublicationError(
                "configuration",
                "GeoServer returned invalid vector feature identity metadata.",
            ) from error
        if actual_name != resource_name or actual_native_name != expected_layer_name:
            LOGGER.warning(
                "GeoServer vector publication failed: operation=verify vector "
                "feature identity status=state detail=identity mismatch"
            )
            raise VectorPublicationError(
                "configuration",
                (
                    "The existing GeoServer feature type targets a different "
                    "native layer. Ask an administrator to inspect it."
                ),
            )

    async def _rollback_new_vector_publication(
        self,
        resource_name: str,
        display_levels: tuple[GeoPackageOverview, ...] = (),
    ) -> None:
        """Best-effort remove a datastore created by the current failed attempt.

        Args:
            resource_name: Stable datastore and layer resource name.
            display_levels: Levels whose generated configuration needs cleanup.
        """
        try:
            exists = await self._gateway.resource_exists(
                "inspect new vector datastore for rollback",
                f"{self._datastore_url(resource_name)}.json?quietOnNotFound=true",
            )
            if exists:
                await self._delete_datastore(
                    resource_name,
                    "roll back new vector datastore",
                )
            if display_levels:
                await self._gateway.request(
                    "roll back vector display configuration",
                    "DELETE",
                    f"/resource/eolab-vector-overviews/{resource_name}.xml",
                    accepted_statuses=frozenset({200, 404}),
                )
        except VectorPublicationError:
            LOGGER.warning(
                "GeoServer vector publication cleanup could not confirm or "
                "remove the new datastore"
            )

    async def _delete_datastore(
        self,
        resource_name: str,
        operation: str,
    ) -> None:
        """Delete one known recoverable vector datastore recursively.

        Args:
            resource_name: Stable datastore name.
            operation: Stable diagnostic operation name.

        Raises:
            VectorPublicationError: If deletion does not return exactly 200.
        """
        await self._gateway.request(
            operation,
            "DELETE",
            self._datastore_url(resource_name),
            accepted_statuses=frozenset({200}),
            params={"recurse": "true"},
            headers={"Accept": "application/json"},
        )

    async def _assign_vector_style(
        self,
        resource_name: str,
        style_name: str,
    ) -> None:
        """Idempotently assign one initialized geometry-specific style.

        Args:
            resource_name: Stable WMS layer name.
            style_name: Initialized point, line, or polygon style.

        Returns:
            None after GeoServer accepts the fixed style and clears the shared
            query margin. Custom label margins belong to individual requests.

        Raises:
            VectorPublicationError: If style assignment is rejected.
        """
        await self._gateway.request(
            "assign vector style",
            "PUT",
            f"{geoserver_layer_path(resource_name)}.json",
            accepted_statuses=frozenset({200}),
            json={
                "layer": {
                    "defaultStyle": {
                        "name": style_name,
                        "workspace": GEOSERVER_WORKSPACE_NAME,
                    },
                    "metadata": {"entry": {"@key": "buffer", "$": "0"}},
                }
            },
            headers={"Accept": "application/json"},
        )

    @staticmethod
    def _display_levels_xml(
        resource_name: str,
        layer_name: str,
        display_levels: tuple[GeoPackageOverview, ...],
    ) -> bytes:
        """Build stock GeoTools selector XML for a managed original datastore.

        Args:
            resource_name: Public datastore identity.
            layer_name: Original native table used for exact queries.
            display_levels: Nonempty admitted tables and their source-unit tolerances.

        Returns:
            Escaped XML consumed by the GeoServer pregeneralized extension.
        """
        root = ElementTree.Element(
            "GeneralizationInfos",
            {
                "version": "1.0",
                "dataSourceName": original_vector_resource_name(resource_name),
                "dataSourceNameSpace": GEOSERVER_WORKSPACE_NAME,
            },
        )
        feature = ElementTree.SubElement(
            root,
            "GeneralizationInfo",
            {
                "featureName": layer_name,
                "baseFeatureName": layer_name,
                "geomPropertyName": display_levels[0].geometry_column,
            },
        )
        for level in display_levels:
            ElementTree.SubElement(
                feature,
                "Generalization",
                {
                    "distance": str(level.tolerance),
                    "featureName": level.layer_name,
                    "geomPropertyName": level.geometry_column,
                },
            )
        return ElementTree.tostring(root, encoding="utf-8", xml_declaration=True)

    @staticmethod
    def _datastore_document(
        resource_name: str,
        source_format: VectorFormat,
        source_path: Path,
        *,
        display_levels: tuple[GeoPackageOverview, ...] = (),
        source_version: str | None = None,
    ) -> dict[str, Any]:
        """Build one read-only GeoServer datastore request document.

        Args:
            resource_name: Stable datastore name.
            source_format: Supported mounted source format.
            source_path: Canonical mounted source file.
            display_levels: Admitted overview tables, or none for a raw datastore.
            source_version: Optional admitted version to persist on the datastore.

        Returns:
            GeoServer REST JSON preserving format-specific parameters.

        Raises:
            ValueError: If the format is outside this adapter.
        """
        if display_levels:
            parameters = {
                "RepositoryClassName": "org.geoserver.data.gen.DSFinderRepository",
                "GeneralizationInfosProviderClassName": (
                    "org.geoserver.data.gen.info.GeneralizationInfosProviderImpl"
                ),
                "GeneralizationInfosProviderParam": f"eolab-vector-overviews/{resource_name}.xml",
            }
        elif source_format == "shapefile":
            parameters = {
                "url": source_path.as_uri(),
                "create spatial index": "false",
            }
        elif source_format == "geopackage":
            parameters = {
                "dbtype": "geopkg",
                "database": str(source_path),
                "read_only": "true",
                "immutable": "true",
            }
        else:
            raise ValueError(f"Unsupported vector datastore: {source_format}")
        return {
            "dataStore": {
                "name": resource_name,
                **({"description": f"EOLab vector {source_version}"} if source_version else {}),
                "enabled": True,
                "connectionParameters": {
                    "entry": [
                        {"@key": key, "$": value}
                        for key, value in parameters.items()
                    ]
                },
            }
        }

    @staticmethod
    def _require_vector_prerequisites(
        state: GeoServerVectorPublicationState,
        style_name: str,
    ) -> None:
        """Require initializer-owned workspace and selected vector style.

        Args:
            state: Current vector publication snapshot.
            style_name: Expected initialized style.

        Raises:
            VectorPublicationError: If either prerequisite is absent.
        """
        if not state.workspace_exists:
            raise VectorPublicationError(
                "configuration",
                "The rendering workspace is not initialized. Redeploy GeoServer.",
            )
        if not state.style_exists:
            raise VectorPublicationError(
                "configuration",
                f"The {style_name} vector style is not initialized. Redeploy GeoServer.",
            )

    @staticmethod
    def _vector_state_error(
        category: PublicationFailureCategory,
        detail: str,
        operation: str,
        state: GeoServerVectorPublicationState,
    ) -> VectorPublicationError:
        """Log and build a categorized unsafe-vector-state failure.

        Args:
            category: Stable public publication failure category.
            detail: Browser-safe actionable detail.
            operation: Stable diagnostic operation.
            state: Current resource snapshot.

        Returns:
            Categorized publication error.
        """
        LOGGER.warning(
            "GeoServer vector publication failed: operation=%s status=state "
            "detail=workspace:%s style:%s datastore:%s feature:%s layer:%s",
            operation,
            state.workspace_exists,
            state.style_exists,
            state.datastore_exists,
            state.feature_type_exists,
            state.layer_exists,
        )
        return VectorPublicationError(category, detail)

    @staticmethod
    def _is_clean_vector(state: GeoServerVectorPublicationState) -> bool:
        """Return whether no vector-specific resource exists.

        Args:
            state: Current vector resource snapshot.

        Returns:
            Whether datastore, feature type, and layer are all absent.
        """
        return not (
            state.datastore_exists
            or state.feature_type_exists
            or state.layer_exists
        )

    @staticmethod
    def _is_complete_vector(state: GeoServerVectorPublicationState) -> bool:
        """Return whether every vector-specific resource exists.

        Args:
            state: Current vector resource snapshot.

        Returns:
            Whether datastore, feature type, and layer are all present.
        """
        return (
            state.datastore_exists
            and state.feature_type_exists
            and state.layer_exists
        )

    @staticmethod
    def _is_datastore_only(state: GeoServerVectorPublicationState) -> bool:
        """Return whether the exact recoverable orphan-datastore state exists.

        Args:
            state: Current vector resource snapshot.

        Returns:
            Whether only the datastore exists.
        """
        return (
            state.datastore_exists
            and not state.feature_type_exists
            and not state.layer_exists
        )

    @staticmethod
    def _datastore_url(resource_name: str) -> str:
        """Build the workspace-relative datastore path.

        Args:
            resource_name: Stable datastore name.

        Returns:
            GeoServer REST path.
        """
        return (
            f"/workspaces/{GEOSERVER_WORKSPACE_NAME}/datastores/{resource_name}"
        )

    @classmethod
    def _feature_type_url(cls, resource_name: str) -> str:
        """Build the exact configured feature type path.

        Args:
            resource_name: Stable datastore and feature type name.

        Returns:
            GeoServer REST path.
        """
        return (
            f"{cls._datastore_url(resource_name)}/featuretypes/{resource_name}"
        )

    @staticmethod
    def _classify_response_failure(
        operation: str,
        status_code: int,
        excerpt: str,
    ) -> tuple[PublicationFailureCategory, str]:
        """Map rejected vector REST responses to the shared failure contract.

        Args:
            operation: Stable failed REST operation.
            status_code: Rejected GeoServer status.
            excerpt: Bounded sanitized response excerpt.

        Returns:
            Stable category and browser-safe actionable detail.
        """
        if status_code in {401, 403}:
            return (
                "authentication",
                "Rendering service authentication failed. Verify credentials.",
            )
        if operation in {
            "create vector datastore",
            "create exact vector feature type",
        } and _VECTOR_READER_REJECTION_PATTERN.search(excerpt):
            return (
                "reader_rejection",
                (
                    "GeoServer could not publish the exact vector layer. Check "
                    "its datastore, layer name, CRS, and geometry, then retry."
                ),
            )
        return (
            "upstream_failure",
            (
                "The rendering service could not complete vector publication. "
                "Retry; if it persists, check the bounded application log."
            ),
        )
