"""Validate per-field inspector labels and number formats for Catalog and saved views."""

from typing import Annotated, Literal, Self

from pydantic import BaseModel, ConfigDict, Field, StringConstraints, model_validator


class FeatureFieldFormat(BaseModel):
    """Set a vector field's inspector label and optional numeric display.

    Attributes:
        displayName: Trimmed label of at most 160 characters on one line.
            Omit to use the original field name.
        format: Number or currency display. Omit to keep the default value display.
        decimals: Exact decimal places, or the format's default precision when omitted.
        unit: Text to append to the formatted value.
        currency: Three-letter currency code, required for currency display.
    """

    model_config = ConfigDict(extra="forbid", strict=True, allow_inf_nan=False)

    displayName: (
        Annotated[
            str,
            StringConstraints(
                min_length=1, max_length=160, pattern=r"^[^\x00-\x1f\x7f]+$"
            ),
        ]
        | None
    ) = None
    format: Literal["number", "currency"] | None = None
    decimals: Annotated[int, Field(ge=0, le=20)] | None = None
    unit: (
        Annotated[
            str, StringConstraints(min_length=1, max_length=64, pattern=r"^[^\r\n]+$")
        ]
        | None
    ) = None
    currency: Annotated[str, StringConstraints(pattern=r"^[A-Z]{3}$")] | None = None

    @model_validator(mode="after")
    def validate_display_options(self) -> Self:
        """Validate optional labels and require a format for numeric display options.

        Returns:
            This field's label and options for displaying the original value.
        Raises:
            ValueError: If settings are empty, null, untrimmed, or combine numeric
                display options without the required number or currency format.
        """
        for name in self.model_fields_set:
            if getattr(self, name) is None:
                raise ValueError("Omit unused field display options.")
        if (
            self.displayName is not None
            and self.displayName != self.displayName.strip()
        ):
            raise ValueError("A field display name must contain trimmed text.")
        if self.format is None:
            if self.displayName is None:
                raise ValueError("Provide a display name or number format.")
            if self.model_fields_set & {"decimals", "unit", "currency"}:
                raise ValueError("Numeric display options require a number format.")
        if self.unit is not None and self.unit != self.unit.strip():
            raise ValueError("A field display unit must contain trimmed text.")
        if (self.format == "currency") != (self.currency is not None):
            raise ValueError("A currency code is required only for currency display.")
        return self
