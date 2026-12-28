"""Validate named maps and their Catalog, drawing, private and shared references."""

from datetime import datetime, timezone
from typing import Annotated, Literal, Self, TypedDict
from uuid import UUID

from pydantic import (
    AnyHttpUrl,
    BaseModel,
    Field,
    StringConstraints,
    TypeAdapter,
    field_validator,
    model_validator,
)

from eolab_app.map_layer_documents import (
    CatalogIdentity,
    MapDocumentPart,
    MapDrawingLayer,
    MapLayer,
    MapRasterStyle,
    MapStyledLayer,
    MapVectorStyle,
    SavedDrawingFilter,
    SavedViewFilter,
    Title,
)

MAX_VIEW_BYTES = 512 * 1024
MAX_REQUEST_BYTES = MAX_VIEW_BYTES + 4096
INVALID_MAP_EDIT_LINK = (
    "This private edit link no longer works. Ask a site administrator for a new link."
)
Slug = Annotated[
    str,
    StringConstraints(
        min_length=1, max_length=80, pattern=r"^[a-z0-9]+(?:-[a-z0-9]+)*$"
    ),
]


class MapViewer(MapDocumentPart):
    """Identify the application version and site that exported the map."""

    version: Annotated[str, StringConstraints(min_length=1, max_length=100)]
    origin: Annotated[str, StringConstraints(min_length=1, max_length=2048)]

    @field_validator("origin")
    @classmethod
    def validate_site_origin(cls, value: str) -> str:
        """Accept an HTTP origin without a path, credentials or query string.

        Args:
            value: Site origin recorded in the map document.

        Returns:
            The unchanged, canonical origin.

        Raises:
            ValueError: If the value is not an HTTP or HTTPS origin.
        """
        parsed = TypeAdapter(AnyHttpUrl).validate_python(value)
        if (
            parsed.username
            or parsed.password
            or parsed.path != "/"
            or parsed.query is not None
            or parsed.fragment is not None
            or str(parsed).removesuffix("/") != value
        ):
            raise ValueError("Viewer origin must be an HTTP origin without a path.")
        return value


class MapCenter(MapDocumentPart):
    """Map center in longitude and latitude degrees."""

    latitude: Annotated[float, Field(ge=-90, le=90)]
    longitude: Annotated[float, Field(ge=-180, le=180)]


class MapViewport(MapDocumentPart):
    """Initial map center and zoom level."""

    center: MapCenter
    zoom: Annotated[float, Field(ge=0, le=22)]


class MapTemporalVariable(MapDocumentPart):
    """Identify a saved Catalog variable that opens in its latest available month."""

    collectionId: CatalogIdentity
    itemId: CatalogIdentity
    variable: CatalogIdentity


class MapTemporalSource(MapTemporalVariable):
    """Reopen the exact Catalog observation recorded in a saved map."""

    time: str

    @field_validator("time")
    @classmethod
    def normalize_observation_time(cls, value: str) -> str:
        """Return an explicitly zoned observation timestamp in UTC.

        Args:
            value: Observation time recorded in the map document.

        Returns:
            UTC timestamp with millisecond precision.

        Raises:
            ValueError: If the timestamp is invalid or lacks a timezone.
        """
        date = datetime.fromisoformat(value.replace("Z", "+00:00"))
        if date.tzinfo is None:
            raise ValueError("Observation time must include a timezone.")
        return (
            date.astimezone(timezone.utc)
            .isoformat(timespec="milliseconds")
            .replace("+00:00", "Z")
        )


class MapTemporalLayer(MapDocumentPart):
    """One independent view of a Catalog variable and its raster appearance.

    A layer saved before its first date lookup succeeds stores only the variable.
    Repeated selections represent separate map rows, even at the same time.
    Runtime row identifiers and disposable rendering publications are not saved.
    isCustom distinguishes a custom card from the ordinary Catalog card.
    """

    temporalSource: MapTemporalSource | MapTemporalVariable
    customName: Title | None = None
    isCustom: bool = False
    visible: bool
    legendIncluded: bool = True
    opacity: Annotated[float, Field(ge=0, le=1)]
    style: MapRasterStyle


class MapPinnedLayer(MapDocumentPart):
    """A static raster whose ownership and provenance reside in the pin catalog."""

    pinId: str = Field(pattern=r"^[a-f0-9]{32}$")
    customName: Title | None = None
    isCustom: bool = False
    visible: bool
    legendIncluded: bool = True
    opacity: Annotated[float, Field(ge=0, le=1)]
    style: MapRasterStyle


class MapUploadLayer(MapStyledLayer):
    """One raster or polygon upload view, without access credentials or data.

    Opening this reference still requires the browser that owns the upload.
    The optional isDuplicate marker records access to the geometry editor in
    a duplicated vector view. Ownership is enforced by the upload API.
    """

    uploadId: Annotated[
        str,
        Field(
            pattern=r"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$"
        ),
    ]
    style: Annotated[MapRasterStyle | MapVectorStyle, Field(discriminator="kind")]
    isDuplicate: Literal[True] | None = Field(
        default=None, exclude_if=lambda value: value is None
    )

    @model_validator(mode="after")
    def validate_upload_style(self) -> Self:
        """Restrict vector predicates and edit provenance to vector upload views.

        Returns:
            This view with an appearance matching its uploaded source type.

        Raises:
            ValueError: If an upload contains a mismatched filter or duplicate marker.
        """
        if isinstance(self.style, MapRasterStyle) and "filter" in self.model_fields_set:
            raise ValueError("Raster uploads do not support vector filters.")
        if "isDuplicate" in self.model_fields_set and (
            self.isDuplicate is not True or isinstance(self.style, MapRasterStyle)
        ):
            raise ValueError(
                "Only a duplicated vector view can have the duplicate marker."
            )
        return self


class MapVectorArtifactReference(MapDocumentPart):
    """Opaque run and vector-file identifiers; source access remains browser-owned."""

    jobId: Annotated[str, Field(pattern=r"^[0-9a-f]{32}$")]
    artifactId: Annotated[str, Field(pattern=r"^[0-9a-f]{32}$")]
    layerName: Annotated[str, StringConstraints(min_length=1, max_length=256)]


class MapVectorArtifactLayer(MapStyledLayer):
    """A private run-result view whose fields and appearance survive reopening.

    This reference never extends run expiry or grants another browser access.
    """

    runArtifact: MapVectorArtifactReference
    style: MapVectorStyle


class MapAnnotationReference(MapDocumentPart):
    """Same-site invitation to a live shared layer; contains no edit credentials."""

    id: Annotated[
        str,
        Field(
            pattern=r"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$"
        ),
    ]
    joinCode: Annotated[str, Field(pattern=r"^[A-Z2-9]{8}$")]


class MapAnnotationAppearance(MapDocumentPart):
    """Define outlines, opacity and visibility of the whole contributor/title/note label."""

    outline: Annotated[str, Field(pattern=r"^#[0-9A-Fa-f]{6}$")]
    weight: Annotated[float, Field(ge=0, le=10)]
    fillOpacity: Annotated[float, Field(ge=0, le=1)]
    labels: bool


class MapAnnotationLayer(MapDocumentPart):
    """Live layer invitation, appearance and legend inclusion, without polygons.

    Omitted legendIncluded includes the visible layer in the map legend. These
    preferences and optional name or note filters apply only to this view.
    isCustom preserves the card presentation; omission retains the owner's default.
    """

    sharedAnnotation: MapAnnotationReference
    filterViewId: Annotated[UUID, Field(strict=False)] | None = None
    isCustom: bool = False
    visible: bool
    legendIncluded: bool = True
    opacity: Annotated[float, Field(ge=0, le=1)]
    appearance: MapAnnotationAppearance
    filter: SavedDrawingFilter = Field(default_factory=SavedDrawingFilter)


class SharedLayerDefinition(MapDocumentPart):
    """One independent map layer's source reference and presentation on this site.

    A link carries no viewport, private uploads, run outputs or delegated
    catalog permissions. The drawing and annotation references retain their
    usual read and contribution rules.
    """

    layer: MapLayer | MapTemporalLayer | MapDrawingLayer | MapAnnotationLayer

    @model_validator(mode="after")
    def require_independent_view(self) -> Self:
        """Keep references to other map views out of individual layer links.

        Returns:
            This layer with its own filters and presentation.

        Raises:
            ValueError: If the layer carries a private view ID, a filter that
                needs another polygon layer, or more than the saved-map byte limit.
        """
        layer = self.layer
        if not isinstance(layer, MapTemporalLayer):
            if "filterViewId" in layer.model_fields_set:
                raise ValueError("A layer link cannot carry a map's polygon view ID.")
            if layer.filter is not None:
                conditions = (
                    SavedViewFilter.model_validate(layer.filter)
                    if isinstance(layer.filter, dict)
                    else layer.filter
                )
                if conditions.model_fields_set - {"enabled", "match", "rules"}:
                    raise ValueError("Layer links support saved field filters only.")
                if any(rule.operator == "intersects" for rule in conditions.rules):
                    raise ValueError(
                        "This filter uses another polygon layer. Use Publish map to share both layers together."
                    )
        if len(self.model_dump_json(exclude_unset=True).encode()) > MAX_VIEW_BYTES:
            raise ValueError("A shared layer must fit within 512 KiB.")
        return self


class LayerLink(MapDocumentPart):
    """Opaque same-site identifier returned when a layer link is created or reused."""

    id: UUID


class MapLegendAppearance(MapDocumentPart):
    """Whether the on-map legend is shown and whether its contents are collapsed."""

    visible: bool
    collapsed: bool


class MapVisitorChoices(MapDocumentPart):
    """Keep the publisher's visitor choices, even beneath a disabled parent.

    Polygon and raster uploads default on. Other omitted choices are disabled.
    The viewer applies parent choices when opening the map.
    """

    inspectAndSelect: bool = False
    rasterValues: bool = False
    featurePicking: bool = False
    histogramBox: bool = False
    heatMap: bool = False
    lasso: bool = False
    workspacePanels: bool = False
    catalog: bool = False
    mapContents: bool = False
    polygonUploads: bool = True
    rasterUploads: bool = True
    styleEditing: bool = False
    runModels: bool = False


class MapVisitorInitialPanels(MapDocumentPart):
    """Initial panel disclosures, independent of whether visitors may open them.

    Missing entries in an explicit configuration are collapsed. Availability
    resolves separately, so disabling a parent preserves these choices.
    """

    catalog: bool = False
    mapContents: bool = False


class MapVisitorControls(MapDocumentPart):
    """Store a named map's visitor choices and the recipe IDs selected for new runs.

    Each ID covers all installed versions supported by Data tools. Preserve
    selections when a model is unavailable or its parent switch is disabled.
    """

    version: Annotated[int, Field(ge=1, le=1)]
    choices: MapVisitorChoices
    initialPanels: MapVisitorInitialPanels = Field(
        default_factory=MapVisitorInitialPanels
    )
    modelIds: list[Annotated[str, Field(pattern=r"^[a-z][a-z0-9_-]{0,63}$")]] = Field(
        default_factory=list
    )

    @field_validator("modelIds")
    @classmethod
    def unique_model_ids(cls, model_ids: list[str]) -> list[str]:
        """Validate the publisher's selection independently of installed recipes.

        Args:
            model_ids: Recipe identifiers from the saved map.

        Returns:
            Selected identifiers in their saved order.

        Raises:
            ValueError: If a recipe appears more than once.
        """
        if len(set(model_ids)) != len(model_ids):
            raise ValueError("Visitor model selections must use distinct recipe IDs.")
        return model_ids


class SavedMapView(MapDocumentPart):
    """Portable map JSON with optional legend appearance and visitor controls.

    Catalog items, uploads, observations and drawings may appear more than once; each
    entry preserves its place in the layer order and its own appearance. The
    complete document must fit within 512 KiB.
    The basemap is stored as a provider ID such as `"maptiler-streets"`.
    Omitting mapLegend leaves the legend visible and expanded.
    Omitting visitorControls enables uploads, style editing, all Data tools,
    inspection tools and open Map contents, with Catalog unavailable.
    """

    format: Literal["eolab-map-view"]
    schemaVersion: Literal[5]
    viewer: MapViewer
    createdAt: str
    viewport: MapViewport
    basemap: Literal[
        "detailed", "carto", "maptiler", "maptiler-streets", "outlines", "none"
    ]
    mapLegend: MapLegendAppearance | None = None
    visitorControls: MapVisitorControls | None = None
    layers: list[
        MapLayer
        | MapUploadLayer
        | MapVectorArtifactLayer
        | MapAnnotationLayer
        | MapTemporalLayer
        | MapPinnedLayer
        | MapDrawingLayer
    ]

    @field_validator("createdAt")
    @classmethod
    def normalize_creation_time(cls, value: str) -> str:
        """Normalize an ISO date to the UTC timestamp exported by the browser.

        Args:
            value: Date when the map configuration was captured.

        Returns:
            UTC timestamp with millisecond precision.

        Raises:
            ValueError: If the date is invalid or lacks a timezone.
        """
        date = datetime.fromisoformat(value.replace("Z", "+00:00"))
        if date.tzinfo is None:
            raise ValueError("Map creation time must include a timezone.")
        return (
            date.astimezone(timezone.utc)
            .isoformat(timespec="milliseconds")
            .replace("+00:00", "Z")
        )

    @model_validator(mode="after")
    def validate_map_layers_and_size(self) -> Self:
        """Validate layer identities, optional map settings and the saved-map size.

        Returns:
            This map if it fits the saved-map format.

        Raises:
            ValueError: If a polygon view ID or shared layer repeats, explicit map
                settings are null, or the document exceeds the size limit.
        """
        if "mapLegend" in self.model_fields_set and self.mapLegend is None:
            raise ValueError("Map legend preferences must be an object when supplied.")
        if "visitorControls" in self.model_fields_set and self.visitorControls is None:
            raise ValueError("Visitor controls must be an object when supplied.")
        view_ids = [
            layer.filterViewId
            for layer in self.layers
            if not isinstance(layer, (MapTemporalLayer, MapPinnedLayer)) and layer.filterViewId is not None
        ]
        if len(set(view_ids)) != len(view_ids):
            raise ValueError("Each polygon view in a saved map needs its own ID.")
        shared_layer_ids = [
            layer.sharedAnnotation.id
            for layer in self.layers
            if isinstance(layer, MapAnnotationLayer)
        ]
        if len(set(shared_layer_ids)) != len(shared_layer_ids):
            raise ValueError("A saved map cannot contain duplicate shared layers.")
        if (
            len(self.model_dump_json(exclude_unset=True).encode("utf-8"))
            > MAX_VIEW_BYTES
        ):
            raise ValueError("A saved map must fit within 512 KiB.")
        return self


class CreateSavedMap(MapDocumentPart):
    """Title, optional subtitle, URL name and map settings to save on this site."""

    title: Title
    subtitle: Annotated[
        str, StringConstraints(strip_whitespace=True, max_length=240)
    ] = ""
    slug: Slug
    view: SavedMapView


class SavedMap(CreateSavedMap):
    """Stored map, including the password requirement for this exact revision.

    Attributes:
        createdAt: Original publication time.
        revision: Revision required for the next edit.
        passwordProtected: Whether visitors need a password to open this revision,
            independent of any session that has already unlocked it.
    """

    createdAt: datetime
    revision: Annotated[int, Field(ge=1, strict=True)] = 1
    passwordProtected: bool


class SavedMapEditToken(MapDocumentPart):
    """Private edit credential returned only when a link is issued.

    Attributes:
        editToken: 64 lowercase hexadecimal characters for the link fragment.
    """

    editToken: str


class PublishedSavedMap(SavedMap, SavedMapEditToken):
    """Newly published map and the private credential for editing that map."""


class PublishedMapSummary(TypedDict):
    """Identify a published map and the actions available to an administrator.

    Attributes:
        slug: Fixed public URL name.
        title: Published map title.
        deletedAt: When the map was hidden, or None for an active map.
        hasEditLink: Whether a private edit link has been issued and is not revoked.
        passwordProtected: Whether visitors need a map password.
        revision: Map revision to confirm before changing access or availability.
        editLinkRevision: Nonsecret version of the private link, independent of map content.
    """

    slug: str
    title: str
    deletedAt: datetime | None
    hasEditLink: bool
    passwordProtected: bool
    revision: int
    editLinkRevision: int


class MapAdminRevision(BaseModel):
    """Identify the map and private link versions reviewed in Published maps.

    Attributes:
        revision: Changes when the map is edited, hidden, restored or given a new password.
        editLinkRevision: Changes only on private link issue, replacement or revocation.
    """

    revision: int = Field(ge=1)
    editLinkRevision: int = Field(ge=1)


class UpdateSavedMap(CreateSavedMap):
    """Replacement map configuration and the revision opened by the editor."""

    revision: Annotated[int, Field(ge=1, strict=True)]


class SavedMapError(Exception):
    """An actionable saved-map error safe to return through the HTTP API."""

    def __init__(self, status: int, message: str) -> None:
        """Record the response status and explanation.

        Args:
            status: HTTP error status.
            message: User-facing explanation without database internals.
        """
        super().__init__(message)
        self.status = status
