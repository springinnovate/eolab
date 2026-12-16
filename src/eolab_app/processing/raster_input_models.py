"""Raster choices for Processing inputs that accept either a raster or polygons."""

from typing import Literal

from pydantic import BaseModel, ConfigDict

from eolab_app.raster.source_models import RasterSourceReference


class RasterInput(BaseModel):
    """Select the raster used by a spatial model input.

    Attributes:
        kind: The literal string "raster" distinguishes this choice from polygons.
        source: The original Catalog item, saved layer, upload or owned run artifact.
            Processing authorizes and retains it for the worker as needed.
    """

    model_config = ConfigDict(extra="forbid", frozen=True)

    kind: Literal["raster"]
    source: RasterSourceReference
