"""Protect read-only Habitat cache checks with the existing administrator login."""

from collections.abc import Awaitable, Callable
from pathlib import Path

from fastapi import APIRouter, Depends, HTTPException, Request, Response
from fastapi.exception_handlers import request_validation_exception_handler
from fastapi.exceptions import RequestValidationError
from fastapi.routing import APIRoute
from pydantic import BaseModel, ConfigDict, Field
from starlette.responses import JSONResponse

from eolab_app.catalog_selection import CatalogSelection, CatalogSelectionReader
from eolab_app.catalog_selection import SelectionUnavailableError
from eolab_app.processing.habitat_cache import (
    get_habitat_cache_coverage,
    get_habitat_cache_inventory,
)
from eolab_app.processing.habitat_earth_engine import HabitatInterpolation
from eolab_app.processing.models import ProcessingError
from eolab_jobs.scheduling import RequestSlots
from eolab_app.routes.admin_auth import create_administrator_dependency
from eolab_app.routes.catalog_permissions import catalog_read
from eolab_app.routes.http_disconnect import (
    HttpClientDisconnectedError,
    run_until_http_disconnect,
)


class HabitatCacheCoverageRequest(BaseModel):
    """Choose one Catalog polygon selection and assessment year to inspect.

    Attributes:
        selection: Catalog identity and exact attribute predicate for the AOI.
        year: Assessment year supported by the installed scientific configuration.
        interpolation: Requested source methods for the cached tiles.
    """

    model_config = ConfigDict(extra="forbid")
    selection: CatalogSelection
    year: int
    interpolation: HabitatInterpolation = Field(
        default_factory=dict, exclude_if=lambda methods: not methods
    )


class HabitatCacheCoverageResponse(BaseModel):
    """Report current tile availability without exposing files or credentials.

    Attributes:
        configurationSha256: Scientific stack identity including year and grid.
        year: Assessment year checked against the installed scientific stack.
        requiredTiles: Distinct acquisition tiles intersecting the exact polygons.
        cachedTiles: Required tiles already published in the persistent cache.
        missingTiles: Required tiles not yet published; inspection does not fetch them.
    """

    configurationSha256: str
    year: int
    requiredTiles: int
    cachedTiles: int
    missingTiles: int


class HabitatCacheInventoryRow(BaseModel):
    """Describe one private cache configuration without exposing filesystem paths.

    Attributes:
        configurationSha256: Scientific identity separating this namespace from others.
        year: Assessment year, or None for an unrecognized historical configuration.
        cachedTiles: Completed published tile files observed in the snapshot.
        storedBytes: Bytes in those tile.tif files, excluding metadata and staging.
    """

    configurationSha256: str
    year: int | None
    cachedTiles: int
    storedBytes: int


class HabitatCacheInventoryResponse(BaseModel):
    """Return current cache-wide storage counts, independent of preparation history.

    Attributes:
        configurations: Separate rows for each namespace containing completed tiles.
    """

    configurations: list[HabitatCacheInventoryRow]


class HabitatAdminRoute(APIRoute):
    """Keep Habitat administration results and errors private."""

    def get_route_handler(self) -> Callable[[Request], Awaitable[Response]]:
        """Wrap admin responses with private headers and safe application errors.

        Returns:
            Handler preserving authentication challenges and validation responses.
        """
        handler = super().get_route_handler()

        async def respond(request: Request) -> Response:
            """Return one admin result or expected error without allowing caching.

            Args:
                request: Incoming authenticated or rejected administration request.

            Returns:
                Private endpoint response or safe authorization/validation failure.
            """
            try:
                response = await handler(request)
            except HTTPException as error:
                response = JSONResponse(
                    {"detail": error.detail}, error.status_code, headers=error.headers
                )
            except RequestValidationError as error:
                response = await request_validation_exception_handler(request, error)
            response.headers["Cache-Control"] = "private, no-store"
            response.headers["X-Content-Type-Options"] = "nosniff"
            return response

        return respond


def create_habitat_admin_router(
    selections: CatalogSelectionReader,
    cache_directory: Path,
    password: str,
    request_slots: RequestSlots,
) -> APIRouter:
    """Create protected cache inspection APIs without Earth Engine credentials.

    Args:
        selections: Existing Catalog reader authorizing original vector selections.
        cache_directory: Server-controlled Habitat cache on the read-only volume.
        password: Existing administrator password; blank disables this endpoint.
        request_slots: Shared interactive capacity for native coverage and inventory.

    Returns:
        Router holding shared capacity until native inspection stops.
        POST requests require the existing same-origin administrator header.
    """
    router = APIRouter(
        tags=["Ecosystem Condition administration"],
        route_class=HabitatAdminRoute,
        dependencies=[
            Depends(create_administrator_dependency(password)),
            catalog_read("analyze"),
        ],
    )

    @router.post("/api/admin/habitat/cache-coverage")
    async def inspect_cache(
        payload: HabitatCacheCoverageRequest, request: Request
    ) -> HabitatCacheCoverageResponse:
        """Count available Habitat input tiles without downloading or fitting.

        Args:
            payload: One path-free Catalog polygon selection and assessment year.
            request: Connection whose disconnection cancels native inspection.

        Returns:
            Scientific configuration identity and current tile counts.

        Raises:
            HTTPException: If disconnected, invalid, unavailable or unreadable.
        """
        try:
            coverage = await run_until_http_disconnect(
                request,
                get_habitat_cache_coverage(
                    payload.selection,
                    payload.year,
                    selections,
                    cache_directory,
                    request_slots=request_slots,
                    interpolation=payload.interpolation,
                ),
            )
        except HttpClientDisconnectedError as error:
            raise HTTPException(499, "Cache check cancelled.") from error
        except SelectionUnavailableError as error:
            raise HTTPException(409, error.detail) from error
        except ProcessingError as error:
            raise HTTPException(error.status, error.detail) from error
        return HabitatCacheCoverageResponse(
            configurationSha256=coverage.configuration_sha256,
            year=coverage.year,
            requiredTiles=coverage.required_tiles,
            cachedTiles=coverage.cached_tiles,
            missingTiles=coverage.missing_tiles,
        )

    @router.get("/api/admin/habitat/cache-inventory")
    async def inspect_inventory(request: Request) -> HabitatCacheInventoryResponse:
        """Read completed cache tiles and bytes without inspecting rasters or jobs.

        Args:
            request: Authenticated connection whose disconnection stops inspection.

        Returns:
            Known or unknown scientific configurations with tile counts and bytes.

        Raises:
            HTTPException: If disconnected or the private cache cannot be read.
        """

        try:
            entries = await run_until_http_disconnect(
                request, get_habitat_cache_inventory(cache_directory, request_slots)
            )
        except HttpClientDisconnectedError as error:
            raise HTTPException(499, "Cache inventory cancelled.") from error
        except ProcessingError as error:
            raise HTTPException(error.status, error.detail) from error
        return HabitatCacheInventoryResponse(
            configurations=[
                HabitatCacheInventoryRow(
                    configurationSha256=entry.configuration_sha256,
                    year=entry.configuration.year if entry.configuration else None,
                    cachedTiles=entry.cached_tiles,
                    storedBytes=entry.stored_bytes,
                )
                for entry in entries
            ]
        )

    return router
