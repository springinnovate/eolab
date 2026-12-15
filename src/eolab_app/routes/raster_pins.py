"""Capture authorized map views while their original numeric data remains available."""

import asyncio
from contextlib import AsyncExitStack
from datetime import datetime, timezone
from pathlib import Path
import time
from typing import Annotated, Literal

from fastapi import APIRouter, Body, HTTPException, Request, Response
from pydantic import BaseModel, ConfigDict, Field, FiniteFloat, JsonValue

from eolab_app.catalog.data_permissions import CatalogIdentity
from eolab_app.catalog.raster_pins import (
    PRIVATE_PIN_LIFETIME_SECONDS,
    PinRecord,
    RasterPinCatalog,
)
from eolab_app.execution.bounded_process import run_bounded_process
from eolab_app.processing.models import ProcessingError
from eolab_app.processing.pinned_grid import write_pin_grid
from eolab_app.processing.service import ProcessingService
from eolab_app.raster.errors import RasterFeatureError
from eolab_app.raster.source_access import RasterSourceAccess
from eolab_app.raster.source_models import (
    RunArtifactReference,
    TemporalRasterSelection,
    TemporalVariableSelection,
)
from eolab_app.raster.temporal import TemporalObservation
from eolab_app.routes.catalog_permissions import catalog_read
from eolab_app.routes.http_disconnect import (
    HttpClientDisconnectedError,
    run_until_http_disconnect,
)
from eolab_app.routes.processing import get_processing_session_owner_hash
from eolab_app.routes.raster_http import raster_http_exception
from eolab_app.source_files import SourceFileError
from eolab_jobs.scheduling import RequestSlots


class PinRequest(BaseModel):
    """Designer-facing name and description, separate from server-owned provenance."""

    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)
    name: str = Field(min_length=1, max_length=512)
    detail: str = Field(min_length=1, max_length=512)


class ObservationPin(PinRequest):
    """One admitted observation identified by its UTC label."""

    kind: Literal["observation"]
    source: TemporalRasterSelection


class SummaryPin(PinRequest):
    """A completed temporal period statistic."""

    kind: Literal["summary"]
    source: RunArtifactReference


class HeatRule(BaseModel):
    """Describe the cutoff and direction of one vote in a heat map."""

    model_config = ConfigDict(extra="forbid")
    label: str = Field(min_length=1, max_length=512)
    cutoff: FiniteFloat
    atMost: bool


class HeatPin(PinRequest):
    """Raw tile counts and the display thresholds used by the designer."""

    kind: Literal["heat"]
    sources: list[RunArtifactReference] = Field(min_length=1)
    minimum: int = Field(ge=0, strict=True)
    rules: list[HeatRule] = Field(min_length=1)


class PinDescription(BaseModel):
    """Path-free raster metadata for a layer in the editor or published map."""

    pinId: str
    metadata: dict[str, JsonValue]
    shared: bool


async def capture_pin(
    selection: ObservationPin | SummaryPin | HeatPin,
    owner: str,
    pins: RasterPinCatalog,
    sources: RasterSourceAccess,
    processing: ProcessingService,
    slots: RequestSlots,
) -> PinDescription:
    """Keep every selected raster leased until the COG writer exits.

    Args:
        selection: Immutable observation selection or completed output identities.
        owner: Processing session digest.
        pins: Site's private and shared raster store.
        sources: Authoritative readers for temporal and run layers.
        processing: Authority for recipes and inherited catalog restrictions.
        slots: Shared native worker capacity.

    Returns:
        New private layer identity with creation time, provenance and numeric grid.

    Raises:
        ProcessingError: Run is inaccessible or of the wrong kind.
        SourceFileError: A layer expired, is inaccessible or could not be copied.
        RasterFeatureError: Temporal selection could not be resolved.
        OSError: Pin storage is unavailable.
    """
    metadata: dict[str, JsonValue] = {
        "kind": selection.kind,
        "name": selection.name,
        "detail": selection.detail,
        "createdAt": datetime.now(timezone.utc).isoformat(),
    }
    datasets: dict[CatalogIdentity, None] = {}
    references = (
        selection.sources if isinstance(selection, HeatPin) else [selection.source]
    )
    if isinstance(selection, HeatPin):
        if selection.minimum > len(selection.rules):
            raise SourceFileError("Choose a valid minimum number of matches.", 422)
        metadata.update(
            minimum=selection.minimum,
            unit="matches",
            rules=[r.model_dump() for r in selection.rules],
        )
    paths: list[Path] = []
    async with AsyncExitStack() as leases:
        for index, reference in enumerate(references):
            source = await leases.enter_async_context(
                sources.open_for_metadata(slots, reference, owner)
                if index == 0
                else sources.open(reference, owner)
            )
            if isinstance(reference, TemporalRasterSelection) and isinstance(
                source.data, TemporalObservation
            ):
                datasets[reference.collection_id, reference.item_id] = None
                variable = await sources.catalog.get_temporal_metadata(reference)
                metadata.update(
                    source=reference.model_dump(mode="json", by_alias=True),
                    unit=variable.unit,
                    timeSupport=variable.time_support,
                    start=source.data.interval_start.isoformat(),
                    end=source.data.interval_end.isoformat(),
                )
                paths.append(source.data.path)
            elif isinstance(reference, RunArtifactReference) and isinstance(
                source.data, Path
            ):
                inputs, uses = await processing.pin_provenance(
                    owner,
                    reference.job_id,
                    (
                        "temporal-period-map"
                        if isinstance(selection, SummaryPin)
                        else "raster-calculator"
                    ),
                )
                for use in uses:
                    datasets[use.collection, use.item] = None
                if isinstance(selection, SummaryPin):
                    period = inputs["source"]
                    variable = await sources.catalog.get_temporal_metadata(
                        TemporalVariableSelection(
                            collectionId=period["collectionId"],
                            itemId=period["itemId"],
                            variable=period["variable"],
                        )
                    )
                    metadata.update(
                        source=period,
                        reduction=inputs["reduction"],
                        unit=variable.unit,
                        timeSupport=variable.time_support,
                    )
                paths.append(source.data)
            else:
                raise SourceFileError("Choose a completed raster view.", 422)
        metadata["datasets"] = [list(key) for key in datasets]
        with pins.stage() as directory:
            grid = await run_bounded_process(
                write_pin_grid, (tuple(paths), directory), None
            )
            if not grid:
                raise SourceFileError(
                    "This raster could not be pinned. Refresh the view and try again.",
                    422,
                )
            metadata["grid"] = grid
            record = PinRecord(
                owner=owner,
                expires=time.time() + PRIVATE_PIN_LIFETIME_SECONDS,
                datasets=tuple(datasets),
                metadata=metadata,
            )
            identifier = pins.admit(directory, record)
    return PinDescription(pinId=identifier, metadata=metadata, shared=False)


def create_raster_pin_router(
    pins: RasterPinCatalog,
    sources: RasterSourceAccess,
    processing: ProcessingService,
    slots: RequestSlots,
    session_ttl: int,
) -> APIRouter:
    """Offer capture, restoration and owner-only removal of fixed rasters.

    Args:
        pins: Site pin store.
        sources: Authorized original raster reader.
        processing: Completed run authority.
        slots: Native worker capacity.
        session_ttl: Browser ownership cookie lifetime in seconds.

    Returns:
        Routes for saving, opening and removing raster copies.
    """
    router = APIRouter(prefix="/api/raster-pins", tags=["raster-pins"])

    @router.post("", dependencies=[catalog_read("analyze")])
    async def create_pin(
        selection: Annotated[
            ObservationPin | SummaryPin | HeatPin, Body(discriminator="kind")
        ],
        request: Request,
        response: Response,
    ) -> PinDescription:
        """Capture the numeric view without publishing it.

        Args:
            selection: Path-free source selections.
            request: Same-site HTTP request.
            response: Private cache headers and ownership cookie.

        Returns:
            New private raster with a fixed one-year lifetime.

        Raises:
            HTTPException: If the source, storage or connection is unavailable.
        """
        owner = get_processing_session_owner_hash(request, response, session_ttl)
        try:
            return await run_until_http_disconnect(
                request, capture_pin(selection, owner, pins, sources, processing, slots)
            )
        except ProcessingError as error:
            raise HTTPException(error.status, error.detail) from error
        except SourceFileError as error:
            raise HTTPException(error.status, str(error)) from error
        except RasterFeatureError as error:
            raise raster_http_exception(error) from error
        except HttpClientDisconnectedError as error:
            raise HTTPException(499, "Pinning was cancelled.") from error
        except OSError as error:
            raise HTTPException(
                503, "Pin storage is unavailable. Try again shortly."
            ) from error

    @router.get("/{pin_id}", dependencies=[catalog_read("view")])
    async def describe_pin(
        pin_id: str, request: Request, response: Response
    ) -> PinDescription:
        """Return metadata without disclosing session credentials or file paths.

        Args:
            pin_id: Session or shared identity.
            request: Browser requesting the layer.
            response: Private cache headers.

        Returns:
            Name, provenance, numeric grid and publication state.

        Raises:
            HTTPException: If this browser cannot access the pin.
        """
        owner = get_processing_session_owner_hash(request, response, session_ttl)
        try:
            await pins.resolve(pin_id, owner)
            record = await asyncio.to_thread(pins.read, pin_id, owner)
            return PinDescription(
                pinId=pin_id, metadata=record.metadata, shared=record.owner is None
            )
        except SourceFileError as error:
            raise HTTPException(error.status, str(error)) from error

    @router.delete("/{pin_id}", status_code=204)
    async def remove_pin(pin_id: str, request: Request, response: Response) -> None:
        """Remove a private copy even if access to the original data has ended.

        Args:
            pin_id: Opaque identity of the removed layer.
            request: Same-origin request from the owning browser.
            response: Private cache headers and ownership cookie.

        Raises:
            HTTPException: The request is unauthorized, the copy is unavailable
                to this browser or the storage volume could not remove it.
        """
        owner = get_processing_session_owner_hash(request, response, session_ttl)
        try:
            await asyncio.to_thread(pins.remove_private, pin_id, owner)
        except SourceFileError as error:
            raise HTTPException(error.status, str(error)) from error
        except OSError as error:
            raise HTTPException(503, "Could not delete the saved copy.") from error

    return router
