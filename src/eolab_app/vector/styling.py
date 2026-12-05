"""Application workflow for authoritative vector styling and field classes."""

import asyncio
from bisect import bisect_right
from collections.abc import Callable
from math import ceil
from typing import Any, TypeVar

from eolab_app.execution.request_workers import NativeReadStop, run_worker_read
from eolab_app.rendering.errors import (
    PublishedLayerChangedError,
    PublishedLayerNotAuthorizedError,
)
from eolab_app.rendering.geoserver import GEOSERVER_WORKSPACE_NAME
from eolab_app.source_files import finish_source_task
from eolab_app.vector.errors import VectorConflictError, VectorUpstreamError
from eolab_app.vector.metadata import get_catalog_vector_layer
from eolab_app.vector.models import (
    AppliedVectorStyle,
    CatalogVectorCategoryRequest,
    CatalogVectorNumericClassificationRequest,
    CatalogVectorStyleRequest,
    VECTOR_CATEGORY_DEFAULT_LIMIT,
    VECTOR_CATEGORY_MAXIMUM_LIMIT,
    VECTOR_FIELD_FEATURE_LIMIT,
    VECTOR_NUMERIC_DEFAULT_CLASS_COUNT,
    VECTOR_NUMERIC_MAXIMUM_CLASS_COUNT,
    VECTOR_NUMERIC_MINIMUM_CLASS_COUNT,
    ResolvedVectorSource,
    VectorLayer,
    VectorCategoryRead,
    VectorCategorySummary,
    VectorCategoryValue,
    VectorCategoryValueCount,
    VectorClassificationMethod,
    VectorNumericClass,
    VectorNumericClassificationSummary,
    VectorNumericRead,
    VectorStyle,
    with_calculated_fields,
)
from eolab_app.vector.ports import (
    VectorCatalog,
    VectorFieldReader,
    VectorStyler,
)
from eolab_app.vector.sources import (
    MountedVectorResolver,
    PublishedVectorRegistry,
)
from eolab_jobs.scheduling import RequestSchedulerUnavailable, RequestSlots

_FieldRead = TypeVar("_FieldRead", VectorCategoryRead, VectorNumericRead)


class VectorStyleService:
    """Style catalog and uploaded vectors and summarize their attribute values."""

    def __init__(
        self,
        catalog: VectorCatalog,
        source_resolver: MountedVectorResolver,
        styler: VectorStyler,
        vector_registry: PublishedVectorRegistry,
        field_reader: VectorFieldReader,
        field_slots: RequestSlots,
    ) -> None:
        """Create authoritative vector styling and field-class use cases.

        Args:
            catalog: Authoritative vector catalog port.
            source_resolver: Exact mounted source and layer resolver.
            styler: GeoServer vector style adapter.
            vector_registry: Current public-WMS authorization registry.
            field_reader: Bounded mounted-source attribute reader.
            field_slots: Shared interactive capacity for native attribute reads.
        """
        self._catalog = catalog
        self._source_resolver = source_resolver
        self._styler = styler
        self._vector_registry = vector_registry
        self._field_reader = field_reader
        self._style_lock = asyncio.Lock()
        self._field_slots = field_slots

    async def summarize_categories(
        self,
        request: CatalogVectorCategoryRequest,
    ) -> VectorCategorySummary:
        """Summarize one current Catalog field without requiring GeoServer.

        Args:
            request: Catalog identity and authoritative attribute field.

        Returns:
            At most fifty typed values ranked by observed feature count, with
            explicit scan completeness and server-advertised UI limits.

        Raises:
            VectorFeatureError: If the Catalog Item, exact source, field, or
                bounded reader cannot safely satisfy the request.
            VectorConflictError: If assessment metadata is unavailable or the
                field type is not categorically styleable.
        """
        item = await self._catalog.get_item(request)
        source = self._source_resolver.resolve(item)
        layer = get_catalog_vector_layer(item, source, "Category summary")
        return await self.summarize_layer_categories(
            with_calculated_fields(layer, request.calculated_fields), request.field
        )

    async def summarize_layer_categories(
        self,
        layer: VectorLayer,
        field: str,
    ) -> VectorCategorySummary:
        """Summarize an authorized layer's category values without contacting GeoServer.

        Args:
            layer: Original source and attribute metadata from catalog or upload lookup.
            field: Attribute whose values should be counted.

        Returns:
            The most frequent typed values and whether the bounded read finished.

        Raises:
            VectorConflictError: If the field is unsupported or cannot be read.
            VectorUpstreamError: If the shared worker scheduler is unavailable.
        """
        field_type = layer.fields.get(field)
        if field_type is None:
            raise VectorConflictError(
                "Category summary unavailable: the selected field is not a "
                "known attribute of this vector layer."
            )
        category_kind = _categorical_field_kind(field_type)
        if category_kind is None:
            raise VectorConflictError(
                "Category summary unavailable: choose a text, integer, "
                "number, or boolean field."
            )
        category_read = await self._read_current_field(
            layer,
            field,
            self._field_reader.read_categories,
            "Category summary",
            "vector.category-summary.v1",
        )
        if any(
            _category_value_kind(value) != category_kind
            for value, _count in category_read.counts
        ):
            raise VectorConflictError(
                "Category summary unavailable: the current source values do "
                "not match the layer's recorded field type."
            )

        values = tuple(
            VectorCategoryValueCount(
                value=VectorCategoryValue(
                    kind=_category_value_kind(value),
                    value=value,
                ),
                count=count,
            )
            for value, count in category_read.counts[
                :VECTOR_CATEGORY_MAXIMUM_LIMIT
            ]
        )
        observed_distinct_count = len(category_read.counts)
        return VectorCategorySummary(
            field=field,
            fieldType=field_type,
            values=values,
            observedDistinctCount=observed_distinct_count,
            distinctCount=(
                observed_distinct_count if category_read.complete else None
            ),
            scannedFeatureCount=category_read.scanned_feature_count,
            featureCount=layer.feature_count,
            nullCount=category_read.null_count,
            unsupportedValueCount=category_read.unsupported_value_count,
            complete=category_read.complete,
            defaultLimit=VECTOR_CATEGORY_DEFAULT_LIMIT,
            maximumLimit=VECTOR_CATEGORY_MAXIMUM_LIMIT,
        )

    async def classify_numeric(
        self,
        request: CatalogVectorNumericClassificationRequest,
    ) -> VectorNumericClassificationSummary:
        """Classify one current numeric Catalog field without GeoServer.

        Args:
            request: Catalog identity, numeric field, method, and class count.

        Returns:
            Server-computed open-ended ranges, counts, extent, completeness,
            and advertised class-count limits. A read with nulls and no finite
            values reports empty ranges and null bounds.

        Raises:
            VectorFeatureError: If the Catalog Item, source, or bounded reader
                cannot safely satisfy the request.
            VectorConflictError: If the field is non-numeric, metadata is
                stale, or the bounded read finds no finite values or nulls.
        """

        item = await self._catalog.get_item(request)
        source = self._source_resolver.resolve(item)
        return await self.classify_layer_numeric(
            with_calculated_fields(
                get_catalog_vector_layer(item, source, "Numeric classification"),
                request.calculated_fields,
            ),
            request.field,
            request.method,
            request.class_count,
        )

    async def classify_layer_numeric(
        self,
        layer: VectorLayer,
        field: str,
        method: VectorClassificationMethod,
        class_count: int,
    ) -> VectorNumericClassificationSummary:
        """Classify an authorized layer's numeric values for a graduated style.

        Args:
            layer: Original source and metadata from catalog or upload lookup.
            field: Numeric attribute to classify.
            method: Equal-interval, quantile, or percentile-interval classification.
            class_count: Requested number of classes.

        Returns:
            Numeric ranges and counts. If the bounded read finds nulls without
            finite values, the ranges are empty and both observed bounds are null.

        Raises:
            VectorConflictError: If the numeric field or source is unavailable,
                or the bounded read finds neither finite numbers nor nulls.
            VectorUpstreamError: If the shared worker scheduler is unavailable.
        """
        field_type = layer.fields.get(field)
        if field_type is None or not _numeric_field_type(field_type):
            raise VectorConflictError(
                "Numeric classification unavailable: choose a current integer "
                "or floating-point attribute."
            )
        numeric_read = await self._read_current_field(
            layer,
            field,
            self._field_reader.read_numbers,
            "Numeric classification",
            "vector.numeric-classification.v1",
        )
        values = numeric_read.values
        if not values and numeric_read.null_count == 0:
            raise VectorConflictError(
                "Numeric classification unavailable: this field has no finite "
                "numeric values in the bounded read."
            )
        classes = (
            _classify_numeric_values(values, method, class_count) if values else ()
        )
        return VectorNumericClassificationSummary(
            field=field,
            fieldType=field_type,
            method=method,
            requestedClassCount=class_count,
            actualClassCount=len(classes),
            classes=classes,
            observedMinimum=min(values, default=None),
            observedMaximum=max(values, default=None),
            numericValueCount=len(values),
            scannedFeatureCount=numeric_read.scanned_feature_count,
            featureCount=layer.feature_count,
            nullCount=numeric_read.null_count,
            unsupportedValueCount=numeric_read.unsupported_value_count,
            complete=numeric_read.complete,
            defaultClassCount=VECTOR_NUMERIC_DEFAULT_CLASS_COUNT,
            minimumClassCount=VECTOR_NUMERIC_MINIMUM_CLASS_COUNT,
            maximumClassCount=VECTOR_NUMERIC_MAXIMUM_CLASS_COUNT,
        )

    async def _read_current_field(
        self,
        layer: VectorLayer,
        field: str,
        read: Callable[
            [ResolvedVectorSource, str, int, NativeReadStop],
            _FieldRead,
        ],
        description: str,
        scheduler_operation: str,
    ) -> _FieldRead:
        """Read an immutable vector field and wait for native exit before releasing it.

        Cancellation signals the native reader and retains its slot until the
        thread stops, allowing the source owner to keep the file leased safely.

        Args:
            layer: Original source and metadata from its owning source resolver.
            field: Attribute selected for this read.
            read: Focused field-reader operation.
            description: User-facing operation name for safe errors.
            scheduler_operation: Installed operation identifying the interactive read.

        Returns:
            Field values and completion details returned by the existing reader.

        Raises:
            VectorConflictError: If the read result disagrees with the recorded
                feature count.
            VectorUpstreamError: If the scheduler cannot confirm a start or native exit.
            asyncio.CancelledError: After the cancelled native reader has stopped.
        """
        cancel_event = NativeReadStop()
        try:
            async with self._field_slots.acquire(scheduler_operation, None):
                task = asyncio.create_task(
                    run_worker_read(
                        read, layer.source, field, VECTOR_FIELD_FEATURE_LIMIT, cancel_event
                    )
                )
                try:
                    result = await asyncio.shield(task)
                finally:
                    cancel_event.set()
                    await finish_source_task(task)
        except RequestSchedulerUnavailable as error:
            raise VectorUpstreamError(
                "The job scheduler is unavailable. Try again shortly."
            ) from error
        if result.complete and result.scanned_feature_count != layer.feature_count:
            raise VectorConflictError(
                f"{description} unavailable: the feature count read from the file "
                "disagrees with the layer metadata."
            )
        return result

    async def apply(
        self,
        request: CatalogVectorStyleRequest,
    ) -> AppliedVectorStyle:
        """Validate a catalog appearance and return its signed rendering identity.

        Args:
            request: Catalog identity and complete validated symbol state.

        Returns:
            Signed style identity and normalized appearance.

        Raises:
            VectorFeatureError: If catalog, source, authorization, or GeoServer
                boundaries cannot safely complete the operation.
            VectorConflictError: If the layer is unpublished or its source binding,
                geometry, or style fields disagree with the authoritative Catalog Item.
        """

        item = await self._catalog.get_item(request)
        source = self._source_resolver.resolve(item)
        layer = get_catalog_vector_layer(item, source, "Style")
        return await self.apply_layer_style(
            with_calculated_fields(layer, request.calculated_fields), request.style
        )

    async def apply_layer_style(
        self,
        layer: VectorLayer,
        style: VectorStyle,
    ) -> AppliedVectorStyle:
        """Approve an appearance for a published catalog, upload, or model-result layer.

        Graduated styles wait for their numeric field read before acquiring
        the style lock, so other appearances can still be applied.

        Args:
            layer: Original source and metadata from catalog or upload lookup.
            style: Complete requested appearance, validated by the HTTP boundary.

        Returns:
            Signed identity and appearance carried by normal WMS requests.

        Raises:
            VectorConflictError: If publication, geometry or attributes do not
                support the requested style.
            VectorPublicationError: If GeoServer cannot identify required label
                geometry.
            VectorUpstreamError: If a graduated style cannot obtain worker capacity.
        """
        source = layer.source
        calculated_fields = tuple(
            value.definition for value in source.calculated_fields
        )
        layer_name = f"{GEOSERVER_WORKSPACE_NAME}:{layer.resource_name}"
        try:
            authorization = self._vector_registry.require_current(layer_name)
        except (
            PublishedLayerChangedError,
            PublishedLayerNotAuthorizedError,
        ) as error:
            raise VectorConflictError(
                "Style unavailable: add the current vector layer to the map "
                "before styling it."
            ) from error
        if source != authorization.source:
            raise VectorConflictError(
                "Style unavailable: the authoritative vector source no "
                "longer matches the published layer."
            )
        if layer.geometry_kind != style.geometry_kind:
            raise VectorConflictError(
                "Style unavailable: the requested symbol geometry does not "
                "match the assessed vector layer."
            )
        fields = layer.fields
        if (
            style.label is not None
            and style.label.field not in fields
        ):
            raise VectorConflictError(
                "Style unavailable: the selected label field is not a "
                "known attribute of this vector layer."
            )
        if style.categorical is not None:
            categorical = style.categorical
            field_type = fields.get(categorical.field)
            category_kind = (
                _categorical_field_kind(field_type)
                if field_type is not None else None
            )
            if category_kind is None:
                raise VectorConflictError(
                    "Style unavailable: the selected category field is "
                    "not a current scalar attribute of the authoritative "
                    "vector layer."
                )
            if any(
                rule.value.kind != category_kind
                for rule in categorical.rules
            ):
                raise VectorConflictError(
                    "Style unavailable: a category value type does not "
                    "match the layer's recorded field type."
                )
        if style.graduated is not None:
            graduated = style.graduated
            await self.classify_layer_numeric(
                layer,
                graduated.field,
                graduated.method,
                graduated.class_count,
            )
        async with self._style_lock:
            try:
                prepared = await self._styler.prepare_style(
                    layer.resource_name,
                    style,
                    calculated_fields=calculated_fields,
                )
            except ValueError as error:
                raise VectorConflictError(str(error)) from error
            try:
                style_name = self._vector_registry.authorize_style(
                    layer_name,
                    source,
                    prepared.style_name,
                    prepared.geometry_name,
                )
            except (
                PublishedLayerChangedError,
                PublishedLayerNotAuthorizedError,
            ) as error:
                raise VectorConflictError(
                    "Style unavailable: add the current vector layer to the map "
                    "before styling it."
                ) from error
            return AppliedVectorStyle(
                styleName=style_name,
                style=style,
            )


def _categorical_field_kind(field_type: str) -> str | None:
    """Map one Fiona/STAC type description to a public category value kind.

    Args:
        field_type: Cataloged Fiona field type description.

    Returns:
        Public explicit category kind or ``None`` for unsupported types.
    """
    base_type = field_type.split(":", 1)[0].lower()
    if base_type in {"str", "string"}:
        return "string"
    if base_type in {"int", "int16", "int32", "int64"}:
        return "integer"
    if base_type in {"float", "float32", "float64", "real"}:
        return "number"
    if base_type in {"bool", "boolean"}:
        return "boolean"
    return None


def _numeric_field_type(field_type: str) -> bool:
    """Return whether a Catalog field description is numeric.

    Args:
        field_type: Cataloged Fiona field type description.

    Returns:
        ``True`` only for supported integer and floating-point types.
    """
    return _categorical_field_kind(field_type) in {"integer", "number"}


def _classify_numeric_values(
    values: tuple[float, ...],
    method: VectorClassificationMethod,
    class_count: int,
) -> tuple[VectorNumericClass, ...]:
    """Partition finite values into deterministic open-ended classes.

    Args:
        values: Non-empty bounded finite numeric observations.
        method: Equal-interval, quantile, or percentile-interval classification.
        class_count: Requested class count within server limits.

    Returns:
        Adjacent classes covering every numeric value. Repeated quantile breaks
        and collapsed or unrepresentable intervals may produce fewer classes than
        requested. Percentile intervals use nearest-rank 5th/95th percentiles;
        their open-ended first and last classes retain the tails.

    Raises:
        ValueError: If inputs violate the internal classification contract.
    """
    if not values:
        raise ValueError("Numeric classification requires at least one value")
    if not (
        VECTOR_NUMERIC_MINIMUM_CLASS_COUNT
        <= class_count
        <= VECTOR_NUMERIC_MAXIMUM_CLASS_COUNT
    ):
        raise ValueError("Numeric class count is outside server limits")
    ordered = sorted(values)
    minimum = ordered[0]
    maximum = ordered[-1]
    boundaries: list[float] = []
    if method in {"equal-interval", "percentile-interval"}:
        if method == "percentile-interval":
            minimum = ordered[max(0, ceil(len(ordered) * 0.05) - 1)]
            maximum = ordered[ceil(len(ordered) * 0.95) - 1]
        if minimum < maximum:
            # A weighted sum avoids overflowing the span for finite extremes.
            for index in range(1, class_count):
                fraction = index / class_count
                boundary = minimum * (1 - fraction) + maximum * fraction
                if minimum < boundary < maximum and (
                    not boundaries or boundary > boundaries[-1]
                ):
                    boundaries.append(boundary)
    elif method == "quantile":
        for index in range(1, class_count):
            boundary = ordered[ceil(index * len(ordered) / class_count) - 1]
            if boundary < maximum and (
                not boundaries or boundary > boundaries[-1]
            ):
                boundaries.append(boundary)
    else:
        raise ValueError("Unknown numeric classification method")

    classes: list[VectorNumericClass] = []
    previous_boundary: float | None = None
    previous_index = 0
    for boundary in boundaries:
        next_index = bisect_right(ordered, boundary)
        classes.append(VectorNumericClass(
            minimum=previous_boundary,
            maximum=boundary,
            count=next_index - previous_index,
        ))
        previous_boundary = boundary
        previous_index = next_index
    classes.append(VectorNumericClass(
        minimum=previous_boundary,
        maximum=None,
        count=len(ordered) - previous_index,
    ))
    return tuple(classes)


def _category_value_kind(value: Any) -> str:
    """Return the explicit public kind for one reader-validated scalar.

    Args:
        value: Strict scalar emitted by the vector category reader.

    Returns:
        One of the closed public category value kinds.

    Raises:
        TypeError: If a category reader violates its scalar contract.
    """
    kinds = {bool: "boolean", int: "integer", float: "number", str: "string"}
    try:
        return kinds[type(value)]
    except KeyError as error:
        raise TypeError("Category reader returned an unsupported value") from error
