"""Vector symbols, labels and classification rules shared by Catalog and map styles."""

from collections.abc import Mapping
from math import isfinite
from typing import Literal, TypeAlias

from pydantic import (
    BaseModel,
    ConfigDict,
    Field,
    StrictBool,
    StrictFloat,
    StrictInt,
    StrictStr,
    field_validator,
    model_validator,
)

VECTOR_CATEGORY_MAXIMUM_LIMIT = 50
VECTOR_CATEGORY_TEXT_LIMIT = 256
VECTOR_NUMERIC_MINIMUM_CLASS_COUNT = 2
VECTOR_NUMERIC_MAXIMUM_CLASS_COUNT = 9

VectorGeometryKind = Literal["point", "line", "polygon"]
VectorLabelFontFamily = Literal["SansSerif", "Serif", "Monospaced"]
VectorLabelFontWeight = Literal["normal", "bold"]
VectorLabelPlacement = Literal["center", "above", "below", "follow-line"]
VectorCategoryScalar: TypeAlias = StrictBool | StrictInt | StrictFloat | StrictStr
VectorClassificationMethod = Literal[
    "equal-interval",
    "quantile",
    "percentile-interval",
]
VectorSequentialPalette = Literal[
    "blues",
    "viridis",
    "yellow-red",
    "purples",
    "blue-yellow-red",
]


def category_field_kind(field_type: str) -> str | None:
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


def is_numeric_field(field_type: str) -> bool:
    """Return whether a Catalog field description is numeric.

    Args:
        field_type: Cataloged Fiona field type description.

    Returns:
        ``True`` only for supported integer and floating-point types.
    """
    return category_field_kind(field_type) in {"integer", "number"}


class VectorCategoryValue(BaseModel):
    """One explicitly typed bounded scalar safe for an SLD literal."""

    model_config = ConfigDict(extra="forbid", frozen=True, strict=True)

    kind: Literal["boolean", "integer", "number", "string"]
    value: VectorCategoryScalar

    @model_validator(mode="before")
    @classmethod
    def normalize_explicit_number(
        cls,
        candidate: object,
    ) -> object:
        """Preserve an explicit floating kind when JSON writes ``1``.

        JSON has one number syntax, and browser serialization removes the
        decimal point from integral floats. The separate ``kind`` remains
        authoritative, so this validator restores a Python float before the
        strict scalar union is evaluated.

        Args:
            candidate: Untrusted category value mapping.

        Returns:
            A shallow copy with an explicit number converted to ``float``, or
            the original candidate for normal Pydantic validation.

        Raises:
            ValueError: If a declared number is not a finite JSON number.
        """
        if not isinstance(candidate, dict) or candidate.get("kind") != "number":
            return candidate
        value = candidate.get("value")
        if type(value) not in {int, float} or not isfinite(value):
            raise ValueError("Numeric category value is invalid")
        return {**candidate, "value": float(value)}

    @model_validator(mode="after")
    def require_matching_safe_value(self) -> "VectorCategoryValue":
        """Keep the declared JSON type aligned with a safe scalar value.

        Returns:
            Explicitly typed bounded category value.

        Raises:
            ValueError: If the declared kind and strict value type disagree, a
                number is non-finite, or text is too long or XML-incompatible.
        """
        expected_types = {
            "boolean": bool,
            "integer": int,
            "number": float,
            "string": str,
        }
        if type(self.value) is not expected_types[self.kind]:
            raise ValueError("Category value kind does not match its value")
        if isinstance(self.value, float) and not isfinite(self.value):
            raise ValueError("Category values must be finite")
        if isinstance(self.value, str):
            if len(self.value) > VECTOR_CATEGORY_TEXT_LIMIT:
                raise ValueError("Category text is too long")
            if any(
                ord(character) < 32 and character not in "\t\n\r"
                for character in self.value
            ):
                raise ValueError("Category text contains invalid controls")
        return self


class VectorLabelStyle(BaseModel):
    """Validated optional label presentation for one vector style."""

    model_config = ConfigDict(extra="forbid", frozen=True)

    field: str = Field(min_length=1, max_length=256, strict=True)
    font_family: VectorLabelFontFamily = Field(alias="fontFamily")
    font_size: float = Field(alias="fontSize", ge=6, le=72, strict=True)
    font_weight: VectorLabelFontWeight = Field(alias="fontWeight")
    font_color: str = Field(
        alias="fontColor",
        pattern=r"^#[0-9A-Fa-f]{6}$",
        strict=True,
    )
    halo_color: str = Field(
        alias="haloColor",
        pattern=r"^#[0-9A-Fa-f]{6}$",
        strict=True,
    )
    halo_width: float = Field(alias="haloWidth", ge=0, le=10, strict=True)
    placement: VectorLabelPlacement
    minimum_zoom: int = Field(alias="minimumZoom", ge=0, le=22, strict=True)

    @field_validator("field")
    @classmethod
    def reject_control_characters(cls, value: str) -> str:
        """Reject field identities that cannot safely cross text boundaries.

        Args:
            value: Candidate authoritative attribute field identity.

        Returns:
            Unmodified field identity, including meaningful whitespace.

        Raises:
            ValueError: If the name contains a control character.
        """
        if any(ord(character) < 32 or ord(character) == 127 for character in value):
            raise ValueError("Label field cannot contain control characters")
        return value

    @field_validator("font_color", "halo_color")
    @classmethod
    def normalize_label_color(cls, value: str) -> str:
        """Normalize validated label colors for stable SLD output.

        Args:
            value: Validated six-digit CSS hex color.

        Returns:
            Lowercase color.
        """
        return value.lower()


class VectorCategoryRule(BaseModel):
    """Typed equality rule with optional legend text and symbol opacity.

    Existing rules default to their value label and full category opacity.
    Labels are presentation text and never replace attribute equality values.
    """

    model_config = ConfigDict(extra="forbid", frozen=True)

    value: VectorCategoryValue
    label: str | None = Field(default=None, min_length=1, max_length=256, strict=True)
    opacity: float = Field(default=1, ge=0, le=1, strict=True, allow_inf_nan=False)
    color: str = Field(
        pattern=r"^#[0-9A-Fa-f]{6}$",
        strict=True,
    )

    @field_validator("label")
    @classmethod
    def normalize_label(cls, value: str | None) -> str | None:
        """Validate literal legend text while allowing quoted line breaks.

        Args:
            value: Optional bounded category label.

        Returns:
            Trimmed label, or None for the established value-label default.

        Raises:
            ValueError: If text is empty or contains unsupported controls.
        """
        if value is None:
            return None
        if not value.strip() or any(
            (ord(character) < 32 and character not in "\t\n\r") or ord(character) == 127
            for character in value
        ):
            raise ValueError(
                "Category label must contain text without invalid controls"
            )
        return value.strip()

    @field_validator("color")
    @classmethod
    def normalize_color(cls, value: str) -> str:
        """Normalize one validated category color for stable SLD output.

        Args:
            value: Validated six-digit CSS hex color.

        Returns:
            Lowercase color.
        """
        return value.lower()


class VectorCategoricalStyle(BaseModel):
    """Category and fallback colors for one authoritative field.

    A field with no discovered values can use just the missing or Other color.
    With no configured colors, the style draws no feature symbols.
    """

    model_config = ConfigDict(extra="forbid", frozen=True)

    field: str = Field(min_length=1, max_length=256, strict=True)
    limit: int = Field(ge=1, le=VECTOR_CATEGORY_MAXIMUM_LIMIT, strict=True)
    rules: tuple[VectorCategoryRule, ...] = Field(
        max_length=VECTOR_CATEGORY_MAXIMUM_LIMIT,
    )
    other_color: str | None = Field(
        default=None,
        alias="otherColor",
        pattern=r"^#[0-9A-Fa-f]{6}$",
        strict=True,
    )
    missing_color: str | None = Field(
        default=None,
        alias="missingColor",
        pattern=r"^#[0-9A-Fa-f]{6}$",
        strict=True,
    )

    @field_validator("field")
    @classmethod
    def reject_field_control_characters(cls, value: str) -> str:
        """Reject field identities that cannot safely cross text boundaries.

        Args:
            value: Candidate authoritative attribute field identity.

        Returns:
            Unmodified field identity.

        Raises:
            ValueError: If the field contains a control character.
        """
        if any(ord(character) < 32 or ord(character) == 127 for character in value):
            raise ValueError("Category field cannot contain control characters")
        return value

    @field_validator("other_color", "missing_color")
    @classmethod
    def normalize_optional_color(cls, value: str | None) -> str | None:
        """Normalize optional fallback colors for stable SLD output.

        Args:
            value: Optional validated six-digit CSS hex color.

        Returns:
            Lowercase color or ``None``.
        """
        return value.lower() if value is not None else None

    @model_validator(mode="after")
    def require_unique_bounded_rules(self) -> "VectorCategoricalStyle":
        """Require typed value uniqueness and a limit covering every rule.

        Returns:
            Validated categorical style.

        Raises:
            ValueError: If values repeat with the same JSON type or the stored
                UI limit is smaller than the explicit rules.
        """
        identities = [(rule.value.kind, rule.value.value) for rule in self.rules]
        if len(set(identities)) != len(identities):
            raise ValueError("Categorical style values must be unique")
        if len(self.rules) > self.limit:
            raise ValueError("Categorical style limit cannot be below its rules")
        return self


class VectorGraduatedRule(BaseModel):
    """One validated open-ended numeric range and symbol color."""

    model_config = ConfigDict(extra="forbid", frozen=True, strict=True)

    minimum: float | None = None
    maximum: float | None = None
    color: str = Field(
        pattern=r"^#[0-9A-Fa-f]{6}$",
        strict=True,
    )

    @model_validator(mode="before")
    @classmethod
    def normalize_json_numbers(cls, candidate: object) -> object:
        """Restore finite floats after JSON removes integral decimal points.

        Args:
            candidate: Untrusted graduated-rule mapping.

        Returns:
            A shallow mapping with supplied bounds converted to floats.

        Raises:
            ValueError: If a supplied bound is not a finite JSON number.
        """
        if not isinstance(candidate, dict):
            return candidate
        normalized = dict(candidate)
        for field in ("minimum", "maximum"):
            value = normalized.get(field)
            if value is None:
                continue
            if type(value) not in {int, float} or not isfinite(value):
                raise ValueError("Graduated rule bounds must be finite")
            normalized[field] = float(value)
        return normalized

    @field_validator("color")
    @classmethod
    def normalize_color(cls, value: str) -> str:
        """Normalize one graduated color for deterministic SLD output.

        Args:
            value: Validated six-digit CSS hex color.

        Returns:
            Lowercase color.
        """
        return value.lower()

    @model_validator(mode="after")
    def require_ordered_bounds(self) -> "VectorGraduatedRule":
        """Require an increasing range when both bounds are present.

        Returns:
            Validated graduated rule.

        Raises:
            ValueError: If its lower bound is not below its upper bound.
        """
        if (
            self.minimum is not None
            and self.maximum is not None
            and self.minimum >= self.maximum
        ):
            raise ValueError("Graduated rule minimum must be below maximum")
        return self


class VectorGraduatedStyle(BaseModel):
    """Numeric range and missing-value colors for one numeric attribute.

    An empty range list draws only features with the configured missing color.
    With no missing color, the style draws no feature symbols.
    """

    model_config = ConfigDict(extra="forbid", frozen=True)

    field: str = Field(min_length=1, max_length=256, strict=True)
    method: VectorClassificationMethod
    class_count: int = Field(
        alias="classCount",
        ge=VECTOR_NUMERIC_MINIMUM_CLASS_COUNT,
        le=VECTOR_NUMERIC_MAXIMUM_CLASS_COUNT,
        strict=True,
    )
    palette: VectorSequentialPalette
    rules: tuple[VectorGraduatedRule, ...] = Field(
        max_length=VECTOR_NUMERIC_MAXIMUM_CLASS_COUNT,
    )
    missing_color: str | None = Field(
        default=None,
        alias="missingColor",
        pattern=r"^#[0-9A-Fa-f]{6}$",
        strict=True,
    )

    @field_validator("field")
    @classmethod
    def reject_field_control_characters(cls, value: str) -> str:
        """Reject field identities that cannot safely cross text boundaries.

        Args:
            value: Candidate authoritative attribute field identity.

        Returns:
            Unmodified field identity.

        Raises:
            ValueError: If the field contains a control character.
        """
        if any(ord(character) < 32 or ord(character) == 127 for character in value):
            raise ValueError("Graduated field cannot contain control characters")
        return value

    @field_validator("missing_color")
    @classmethod
    def normalize_missing_color(cls, value: str | None) -> str | None:
        """Normalize the optional missing-value color.

        Args:
            value: Optional validated six-digit CSS hex color.

        Returns:
            Lowercase color or ``None``.
        """
        return value.lower() if value is not None else None

    @model_validator(mode="after")
    def require_complete_adjacent_rules(self) -> "VectorGraduatedStyle":
        """Require populated ranges to be bounded in count and cover all values.

        Returns:
            Validated graduated style.

        Raises:
            ValueError: If rules exceed the request, leave an outer gap, or
                contain non-adjacent internal boundaries.
        """
        if not self.rules:
            return self
        if len(self.rules) > self.class_count:
            raise ValueError("Graduated rules cannot exceed requested classes")
        if self.rules[0].minimum is not None:
            raise ValueError("First graduated rule must be lower-open")
        if self.rules[-1].maximum is not None:
            raise ValueError("Last graduated rule must be upper-open")
        if any(
            current.maximum != following.minimum
            for current, following in zip(self.rules, self.rules[1:])
        ):
            raise ValueError("Graduated rules must be adjacent")
        return self


class VectorStyle(BaseModel):
    """Validated single-color, categorical, or graduated presentation."""

    model_config = ConfigDict(extra="forbid", frozen=True)

    geometry_kind: VectorGeometryKind = Field(alias="geometryKind")
    fill_color: str | None = Field(
        default=None,
        alias="fillColor",
        pattern=r"^#[0-9A-Fa-f]{6}$",
        strict=True,
    )
    fill_opacity: float | None = Field(
        default=None,
        alias="fillOpacity",
        ge=0,
        le=1,
        strict=True,
    )
    stroke_color: str = Field(
        alias="strokeColor",
        pattern=r"^#[0-9A-Fa-f]{6}$",
        strict=True,
    )
    stroke_opacity: float = Field(alias="strokeOpacity", ge=0, le=1, strict=True)
    stroke_width: float = Field(alias="strokeWidth", ge=0, le=20, strict=True)
    point_size: float | None = Field(
        default=None,
        alias="pointSize",
        ge=1,
        le=64,
        strict=True,
    )
    categorical: VectorCategoricalStyle | None = None
    graduated: VectorGraduatedStyle | None = None
    label: VectorLabelStyle | None = None

    @field_validator("fill_color", "stroke_color")
    @classmethod
    def normalize_color(cls, value: str | None) -> str | None:
        """Normalize validated CSS hex colors for stable SLD output.

        Args:
            value: Optional validated six-digit CSS hex color.

        Returns:
            Lowercase color or ``None`` when the field is not applicable.
        """
        return value.lower() if value is not None else None

    @model_validator(mode="after")
    def require_geometry_specific_controls(self) -> "VectorStyle":
        """Reject controls that do not belong to the selected geometry.

        Returns:
            Geometry-consistent style state.

        Raises:
            ValueError: If required values are absent or inapplicable values
                are supplied.
        """
        if self.categorical is not None and self.graduated is not None:
            raise ValueError("Vector styles cannot combine categories and ranges")
        if self.geometry_kind == "line":
            if any(
                value is not None
                for value in (
                    self.fill_color,
                    self.fill_opacity,
                    self.point_size,
                )
            ):
                raise ValueError("Line styles cannot include fill or point controls")
            return self
        if self.fill_color is None or self.fill_opacity is None:
            raise ValueError("Point and polygon styles require fill controls")
        if self.geometry_kind == "point" and self.point_size is None:
            raise ValueError("Point styles require pointSize")
        if self.geometry_kind == "polygon" and self.point_size is not None:
            raise ValueError("Polygon styles cannot include pointSize")
        if (
            self.label is not None
            and self.label.placement == "follow-line"
            and self.geometry_kind != "line"
        ):
            raise ValueError("Only line styles can follow line geometry")
        return self

    def validate_label_and_category_fields(self, fields: Mapping[str, str]) -> None:
        """Check labels and exact category values against the layer's attributes.

        Args:
            fields: Attribute names and declared types, excluding geometry.

        Raises:
            ValueError: If a field is absent or the categories have the wrong type.
        """
        if self.label is not None and self.label.field not in fields:
            raise ValueError(
                "the selected label field is not a "
                "known attribute of this vector layer."
            )
        if self.categorical is not None:
            categorical = self.categorical
            field_type = fields.get(categorical.field)
            category_kind = (
                category_field_kind(field_type) if field_type is not None else None
            )
            if category_kind is None:
                raise ValueError(
                    "the selected category field is "
                    "not a current scalar attribute of the authoritative "
                    "vector layer."
                )
            if any(rule.value.kind != category_kind for rule in categorical.rules):
                raise ValueError(
                    "a category value type does not "
                    "match the layer's recorded field type."
                )
