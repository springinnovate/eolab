"""Scientific result types shared by models, independent of their algorithms."""

from itertools import product
from typing import Annotated, Literal, get_args
from pydantic import (
    AwareDatetime,
    BaseModel,
    ConfigDict,
    Field,
    FiniteFloat,
    model_validator,
)
from eolab_app.processing.aggregate_models import AggregateValue, NamedCalculation
from eolab_app.processing.models import JobResultResponse
from eolab_app.processing.temporal_coverage import OptionalObservationLabels


class RasterResultGrid(BaseModel):
    """The dimensions, coordinate system and datatype of a downloadable raster.

    Operation preparation may contain additional scheduling/window metadata.
    Only these file properties are exposed in the shared raster result contract.
    """

    model_config = ConfigDict(extra="ignore", frozen=True)
    width: Annotated[int, Field(gt=0)]
    height: Annotated[int, Field(gt=0)]
    crs: Annotated[str, Field(min_length=1)]
    dtype: Annotated[str, Field(min_length=1)]
    transform: tuple[
        FiniteFloat, FiniteFloat, FiniteFloat, FiniteFloat, FiniteFloat, FiniteFloat
    ]


class ModelResultFile(JobResultResponse):
    """Owned download metadata and the output name chosen by a YAML recipe."""

    name: Annotated[str, Field(pattern=r"^[a-z][a-z0-9_-]{0,63}$")]
    label: Annotated[str, Field(min_length=1, max_length=80)]
    displayName: str
    role: Literal["result"]


class TemporalResultCoverage(BaseModel):
    """Describe the observations used to calculate a completed temporal result.

    Attributes:
        unit: Shared output unit recorded during preparation, or an empty string
            when named formulas have no inferred common unit.
        observationCount: Number of available observations in the requested period.
            Missing cell values are reported separately by each output type.
        firstObservation: UTC label of the first available observation used.
        lastObservation: UTC label of the last available observation used.
        observationLabels: Saved precision and first/last explicit interval starts
            for sources with prepared date labels.
    """

    model_config = ConfigDict(extra="forbid", frozen=True)
    unit: str
    observationCount: Annotated[int, Field(gt=0)]
    firstObservation: AwareDatetime
    lastObservation: AwareDatetime
    observationLabels: OptionalObservationLabels = None


class PreparedInputCoverage(BaseModel):
    """Count prepared geographic input tiles used by a completed calculation.

    These counts describe whole cached files intersecting the requested area,
    not valid-pixel coverage or the fraction of the area's surface assessed.

    Attributes:
        requiredTiles: Geographic tiles intersecting the requested analysis area.
        cachedTiles: Complete prepared tiles available when calculation started.
        missingTiles: Required tiles unavailable to the calculation; their areas
            remain NoData rather than receiving fabricated model inputs.
    """

    model_config = ConfigDict(extra="forbid", frozen=True)
    requiredTiles: Annotated[int, Field(gt=0)]
    cachedTiles: Annotated[int, Field(gt=0)]
    missingTiles: Annotated[int, Field(ge=0)]


class HabitatInputMaps(BaseModel):
    """Identify the exact input bands and scientific configuration used by a fit."""

    model_config = ConfigDict(extra="forbid", frozen=True)
    configurationSha256: Annotated[str, Field(pattern=r"^[a-f0-9]{64}$")]
    bands: dict[str, str]


class LocalSpatialValidation(BaseModel):
    """Describe spatial prediction checks that used fewer groups or smaller blocks.

    Attributes:
        blockWidthMeters: Side length of each square held out as a whole.
        foldCount: Number of groups of blocks used for held-out predictions.
    """

    model_config = ConfigDict(extra="forbid", frozen=True)
    blockWidthMeters: Annotated[FiniteFloat, Field(gt=0)]
    foldCount: Annotated[int, Field(ge=2)]


class ModelRasterResult(ModelResultFile):
    """A raster output produced by any registered operation supporting GeoTIFF.

    preparedInputCoverage is present when a run records which prepared geographic
    tiles it used. Other input modes and results saved before availability was
    recorded omit it. validPixels describes the written result. localValidation
    gives the block width and group count when the fit adapted its holdouts.
    """

    kind: Literal["raster"]
    mediaType: Literal["image/tiff"]
    presentation: Literal["map"]
    grid: RasterResultGrid
    validPixels: Annotated[int, Field(ge=0)]
    temporalCoverage: TemporalResultCoverage | None = Field(
        default=None, exclude_if=lambda value: value is None
    )
    preparedInputCoverage: PreparedInputCoverage | None = Field(
        default=None, exclude_if=lambda value: value is None
    )
    inputMaps: HabitatInputMaps | None = Field(
        default=None, exclude_if=lambda value: value is None
    )
    localValidation: LocalSpatialValidation | None = Field(
        default=None, exclude_if=lambda value: value is None
    )

    @model_validator(mode="after")
    def check_valid_pixels(self) -> "ModelRasterResult":
        """Check the reported valid-pixel count against the raster dimensions.

        Returns:
            This result after checking the count.

        Raises:
            ValueError: If more pixels are reported than the raster contains.
        """
        if self.validPixels > self.grid.width * self.grid.height:
            raise ValueError("Valid pixels exceed the raster dimensions")
        return self


class ModelStatisticsResult(ModelResultFile):
    """Scalar statistics and a CSV produced by a registered summary operation."""

    kind: Literal["statistics"]
    mediaType: Literal["text/csv"]
    presentation: Literal["table"]
    rows: list[AggregateValue] = Field(min_length=1, max_length=5)
    cacheHit: bool = False


class ModelTimeSeriesResult(ModelResultFile):
    """Downloadable named calculations for each available temporal observation.

    Rows remain in the CSV, avoiding an unbounded observation list in job status.
    Units and observed dates describe the actual calculation, including gaps.
    """

    kind: Literal["timeSeries"]
    mediaType: Literal["text/csv"]
    presentation: Literal["download"]
    calculations: Annotated[
        tuple[NamedCalculation, ...], Field(min_length=1, max_length=5)
    ]
    temporalCoverage: TemporalResultCoverage


class ModelFeatureTableResult(ModelResultFile):
    """Downloadable CSV recording one row per selected feature of the captured layer."""

    kind: Literal["featureTable"]
    mediaType: Literal["text/csv"]
    presentation: Literal["download"]
    featureCount: Annotated[int, Field(ge=0)]


class ModelVectorResult(ModelResultFile):
    """A downloadable GeoPackage displayed through ordinary private vector source access.

    Field inventory and bounds are admitted by the existing vector source owner;
    this response identifies the output layer. An operation may suggest a numeric
    attribute for initial styling without defining any operation-specific fields.

    Attributes:
        kind: Vector result discriminator.
        mediaType: GeoPackage output format.
        presentation: Ordinary map display alongside the file download.
        layerName: Native layer to read within the GeoPackage.
        featureCount: Number of published features.
        defaultNumericField: Optional attribute to use for the initial numeric style.
    """

    kind: Literal["vector"]
    mediaType: Literal["application/geopackage+sqlite3"]
    presentation: Literal["map"]
    layerName: Annotated[str, Field(min_length=1)]
    featureCount: Annotated[int, Field(ge=1)]
    defaultNumericField: Annotated[str, Field(min_length=1)] | None = Field(
        default=None, exclude_if=lambda value: value is None
    )


ModelResultVariant = (
    ModelRasterResult | ModelStatisticsResult | ModelTimeSeriesResult
    | ModelFeatureTableResult | ModelVectorResult
)
ModelResult = Annotated[ModelResultVariant, Field(discriminator="kind")]

# Each response variant declares these fields as Literals. Use those same
# alternatives at recipe admission so every accepted format is serializable.
PRIMARY_RESULT_FORMATS = frozenset(
    combination
    for variant in get_args(ModelResultVariant)
    for combination in product(*(
        get_args(variant.model_fields[field].annotation)
        for field in ("kind", "mediaType", "presentation")
    ))
)
