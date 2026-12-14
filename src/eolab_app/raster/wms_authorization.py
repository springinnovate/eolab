"""Raster-owned authorization for dynamic public WMS parameters."""

import math
import re
from collections.abc import Mapping
from dataclasses import dataclass

from eolab_app.raster.categorical_sld import build_categorical_raster_sld
from eolab_app.raster.composite_sld import (
    RasterColorRange,
    build_continuous_style_sld,
    build_raster_composite_sld,
)
from eolab_app.raster.styles import (
    MAX_RASTER_COLOR_RANGES,
    ContinuousRasterStyle,
    RasterStyle,
    parse_raster_style,
    parse_raster_style_json,
)
from eolab_app.rendering.errors import PublishedLayerRequestError
from eolab_app.calculated_fields import CalculatedField

RASTER_WMS_STYLE_NAME = "dynamic-raster"
_STYLE_OPACITY_KEYS = ("amin", "amed", "amax")
_GRADIENT_KEYS = frozenset(
    ("min", "med", "max", "cmin", "cmed", "cmax", *_STYLE_OPACITY_KEYS)
)
_STYLE_COLOR_PATTERN = re.compile(r"#[0-9a-fA-F]{6}")
_EXACT_VALUE_KEYS = frozenset({"vexact", "cexact", "aexact"})
_STYLE_ENVIRONMENT_ERROR = (
    "env requires ordered finite min, med, and max values, six-digit hex "
    "colors for cmin, cmed, and cmax, and opacities from 0 through 1 "
    "for amin, amed, and amax"
)


def _parse_color_ranges(value: str) -> list[RasterColorRange]:
    """Read the ordered, inclusive range overrides from one WMS ranges assignment.

    Args:
        value: Pipe-separated rows of lower bound, upper bound, hex color and opacity.
            Either bound may be empty.

    Returns:
        One to sixteen validated rules in first-match order.

    Raises:
        PublishedLayerRequestError: If the count, bounds, color or opacity are invalid.
    """
    rows = value.split("|")
    if len(rows) > MAX_RASTER_COLOR_RANGES:
        raise PublishedLayerRequestError("A raster style accepts up to 16 ranges")
    ranges = []
    for row in rows:
        try:
            low, high, color, alpha = row.split(",")
            minimum = float(low) if low else None
            maximum = float(high) if high else None
            opacity = float(alpha)
        except ValueError as error:
            raise PublishedLayerRequestError("Invalid raster range fields") from error
        if (
            (minimum is None and maximum is None)
            or (minimum is not None and not math.isfinite(minimum))
            or (maximum is not None and not math.isfinite(maximum))
            or (minimum is not None and maximum is not None and minimum > maximum)
            or not _STYLE_COLOR_PATTERN.fullmatch(color)
            or not 0 <= opacity <= 1
        ):
            raise PublishedLayerRequestError("Invalid raster range bounds, color or opacity")
        ranges.append(RasterColorRange(minimum, maximum, color, opacity))
    return ranges


def parse_raster_style_environment(
    environment: str,
) -> tuple[dict[str, str], list[RasterColorRange]]:
    """Read the continuous gradient and ordered color overrides for a WMS request.

    Args:
        environment: WMS ``env`` with nondecreasing thresholds, a color and opacity
            for each stop, and optional exact-value and inclusive range overrides.

    Returns:
        Gradient assignments and validated overrides ordered by matching priority.

    Raises:
        PublishedLayerRequestError: If the dynamic raster style is malformed.
    """
    if len(environment) > 2048:
        raise PublishedLayerRequestError(_STYLE_ENVIRONMENT_ERROR)
    assignments = {}
    for field in environment.split(";"):
        name, separator, value = field.partition(":")
        if separator == "" or name in assignments:
            raise PublishedLayerRequestError(_STYLE_ENVIRONMENT_ERROR)
        assignments[name] = value
    range_text = assignments.pop("ranges", None)
    range_length = len(";ranges:") + len(range_text) if range_text is not None else 0
    if (
        len(environment) - range_length > 384
        or assignments.keys() - _EXACT_VALUE_KEYS != _GRADIENT_KEYS
    ):
        raise PublishedLayerRequestError(_STYLE_ENVIRONMENT_ERROR)
    overrides = []
    if assignments.keys() & _EXACT_VALUE_KEYS:
        exact_error = "Single-value styling requires a finite value, hex color and opacity from 0 through 1"
        try:
            value = float(assignments.pop("vexact"))
            color = assignments.pop("cexact")
            opacity = float(assignments.pop("aexact"))
        except (KeyError, ValueError) as error:
            raise PublishedLayerRequestError(exact_error) from error
        if not (math.isfinite(value) and _STYLE_COLOR_PATTERN.fullmatch(color) and 0 <= opacity <= 1):
            raise PublishedLayerRequestError(exact_error)
        overrides.append(RasterColorRange(value, value, color, opacity))
    if range_text is not None:
        overrides.extend(_parse_color_ranges(range_text))
    try:
        thresholds = tuple(
            float(assignments[name]) for name in ("min", "med", "max")
        )
        opacities = tuple(
            float(assignments[name]) for name in _STYLE_OPACITY_KEYS
        )
    except ValueError as error:
        raise PublishedLayerRequestError(_STYLE_ENVIRONMENT_ERROR) from error
    if not (
        all(math.isfinite(value) for value in thresholds)
        and all(math.isfinite(value) and 0 <= value <= 1 for value in opacities)
        and thresholds[0] <= thresholds[1] <= thresholds[2]
        and all(
            _STYLE_COLOR_PATTERN.fullmatch(assignments[name])
            for name in ("cmin", "cmed", "cmax")
        )
    ):
        raise PublishedLayerRequestError(_STYLE_ENVIRONMENT_ERROR)
    return assignments, overrides


def validate_raster_style_environment(environment: str) -> None:
    """Validate the substitutions consumed by the dynamic raster SLD.

    Args:
        environment: Untrusted WMS ``env`` query value.

    Raises:
        PublishedLayerRequestError: If the value does not contain exactly the
            three thresholds, three colors and three bounded opacities, or
            contains an invalid exact-value or range override.
    """
    parse_raster_style_environment(environment)


def _build_structured_style_sld(
    layer_name: str, style: RasterStyle, opacity: float
) -> bytes:
    """Draw a structured raster appearance identically on direct and combined maps.

    Args:
        layer_name: Authorized workspace-qualified raster name.
        style: Validated continuous gradient or category table.
        opacity: Whole-layer opacity from zero through one.

    Returns:
        The single-layer SLD supplied to GeoServer.
    """
    if isinstance(style, ContinuousRasterStyle):
        return build_continuous_style_sld(layer_name, style, opacity)
    return build_categorical_raster_sld(layer_name, style, opacity)


@dataclass(frozen=True)
class PublishedRasterAuthorization:
    """Raster-owned WMS request policy for an authorized published layer."""

    def is_style_authorized(self, style_name: str) -> bool:
        """Accept only the initialized dynamic raster style.

        Args:
            style_name: Public style identity supplied by the client.

        Returns:
            True for the raster rendering style.
        """
        return style_name == RASTER_WMS_STYLE_NAME

    def composite_buffer(self, style_definition: Mapping[str, object] | None) -> int:
        """Return zero because raster appearances do not draw outside their cells.

        Args:
            style_definition: Already authorized raster appearance.

        Returns:
            Zero extra query pixels.
        """
        return 0

    def validate_parameters(
        self,
        operation: str,
        query: Mapping[str, str],
    ) -> None:
        """Validate raster-owned WMS parameters.

        Args:
            operation: Normalized WMS operation.
            query: Normalized, globally bounded query parameters.

        Raises:
            PublishedLayerRequestError: If the requested representation conflicts
                with the operation or the continuous environment is malformed.
        """
        if "raster_style" in query and (operation != "getmap" or "env" in query):
            raise PublishedLayerRequestError(
                "raster_style requires GetMap without a continuous env"
            )
        if "featureid" in query:
            raise PublishedLayerRequestError(
                "featureid is supported only for vector layers"
            )
        if "vector_feature_bounds" in query:
            raise PublishedLayerRequestError(
                "vector_feature_bounds is supported only for vector layers"
            )
        if "vector_style" in query or "vector_calculated_fields" in query:
            raise PublishedLayerRequestError("vector_style is not supported for raster layers")
        if "env" in query:
            _, overrides = parse_raster_style_environment(query["env"])
            if overrides and operation != "getmap":
                raise PublishedLayerRequestError("Raster value styling requires GetMap")

    def prepare_query(
        self, operation: str, query: list[tuple[str, str]],
    ) -> list[tuple[str, str]]:
        """Translate authorized public identities into an upstream WMS request.

        Args:
            operation: Validated lowercase WMS operation.
            query: Globally bounded and feature-validated public query entries.

        Returns:
            A named gradient or an inline raster style. Categorical rendering
            uses nearest-neighbor sampling. Continuous rendering uses the WMS default.

        Raises:
            PublishedLayerRequestError: If the raster style is invalid.
        """
        normalized = {name.lower(): value for name, value in query}
        definition = normalized.get("raster_style")
        environment = normalized.get("env")
        document = None
        categorical = False
        if definition is not None:
            style = parse_raster_style_json(definition)
            categorical = style.mode == "categorical"
            document = _build_structured_style_sld(normalized["layers"], style, 1)
        elif environment is not None:
            assignments, overrides = parse_raster_style_environment(environment)
            quantities = {float(assignments[name]) for name in ("min", "med", "max")}
            if overrides or len(quantities) < 3:
                layer = normalized["layer" if operation == "getlegendgraphic" else "layers"]
                document = build_raster_composite_sld(layer, assignments, overrides, 1)
        if document is None:
            # Global WMS and GeoWebCache identify workspace styles by their full name.
            return [
                (
                    (name, f"eolab:{RASTER_WMS_STYLE_NAME}")
                    if name.lower() in {"style", "styles"} and value
                    else (name, value)
                )
                for name, value in query
            ]
        forwarded = [
            (name, value)
            for name, value in query
            if name.lower() not in {"env", "raster_style", "style", "styles", "tiled", "tilesorigin"}
        ]
        if categorical:
            forwarded.append(("interpolations", "nearest neighbor"))
        if operation != "getlegendgraphic":
            forwarded.append(("styles", ""))
        return forwarded + [("sld_body", document.decode("utf-8"))]

    def composite_interpolation(
        self, style_definition: Mapping[str, object] | None
    ) -> str | None:
        """Describe resampling for an already authorized composite appearance.

        Args:
            style_definition: Validated gradient or category table, or None for WMS env.

        Returns:
            Nearest-neighbor override for categories, otherwise service default.
        """
        if style_definition is not None and style_definition["mode"] == "categorical":
            return "nearest neighbor"
        return None

    def prepare_feature_info(self, content: bytes, query: Mapping[str, str]) -> bytes:
        """Preserve native raster feature information without vector attributes.

        Args:
            content: Bounded response from the native renderer.
            query: Already authorized original WMS parameters.

        Returns:
            The unchanged response; vector attribute context is rejected at admission.
        """
        return content

    def build_composite_sld(
        self,
        layer_name: str,
        style_name: str,
        style_environment: str | None,
        style_definition: Mapping[str, object] | None,
        opacity: float,
        calculated_fields: tuple[CalculatedField, ...] = (),
    ) -> bytes:
        """Build one authorized inline raster layer for composite rendering.

        Args:
            layer_name: Current workspace-qualified raster layer identity.
            style_name: Requested dynamic raster style identity.
            style_environment: Three-stop WMS environment, or None for structured styles.
            style_definition: Bounded gradient or category table, or None for WMS env.
            opacity: Neutral retained-layer opacity from zero through one.
            calculated_fields: Unsupported vector attribute definitions.

        Returns:
            Complete single-layer SLD document.

        Raises:
            PublishedLayerRequestError: If the appearance is not a complete
                authorized dynamic raster style.
        """
        if calculated_fields:
            raise PublishedLayerRequestError(
                "Calculated vector fields are not supported for raster layers"
            )
        if not self.is_style_authorized(style_name):
            raise PublishedLayerRequestError(
                "Composite raster rendering requires its dynamic raster style"
            )
        if style_definition is not None:
            style = parse_raster_style(style_definition)
            return _build_structured_style_sld(layer_name, style, opacity)
        assignments, overrides = parse_raster_style_environment(style_environment)
        return build_raster_composite_sld(layer_name, assignments, overrides, opacity)
