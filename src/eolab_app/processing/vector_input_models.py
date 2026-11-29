"""Capture original vector selections and the attributes chosen for model inputs."""

from hashlib import sha256
from typing import Annotated, Any
from uuid import uuid4

from pydantic import BaseModel, ConfigDict, Field

from eolab_app.catalog_selection import (
    CapturedVectorSelection,
    DrawingSelection,
    ModelVectorSelection,
    SavedDrawingReference,
)
from eolab_app.polygon_areas import PolygonAreaReference
from eolab_app.processing.models import JobInputReference, ProcessingError


def private_vector_input(
    selection: ModelVectorSelection | DrawingSelection,
) -> JobInputReference | None:
    """Identify the private input this source needs for execution and duplication.

    Args:
        selection: A model vector or a polygon view referenced by its predicate.

    Returns:
        An input ID with its checksum and document format,
        or None when another source authority supplies this selection.
    """
    if isinstance(selection, CapturedVectorSelection):
        return JobInputReference(
            selection.reference.id, selection.reference.sha256, "application/geo+json"
        )
    if isinstance(selection, DrawingSelection) and isinstance(
        selection.polygonArea, PolygonAreaReference
    ):
        return JobInputReference(
            selection.polygonArea.id,
            selection.polygonArea.sha256,
            "application/json",
        )
    return None


def model_vector_input_references(inputs: dict[str, Any]) -> dict[str, JobInputReference]:
    """Collect private sources in a validated invocation or queued calculation.

    Args:
        inputs: Saved model choices or the effective calculation sent to a worker.

    Returns:
        Distinct feature and boundary documents used by active selections.

    Raises:
        ProcessingError: One ID was used for different private documents.
    """
    references: dict[str, JobInputReference] = {}

    def visit(node: dict[str, Any]) -> None:
        """Read selection references and nested active predicates.

        Args:
            node: One object in the validated invocation or calculation.
        """
        if node.get("enabled") is False and "rules" in node:
            return
        match node:
            case {"kind": "capturedVector", "reference": {"id": identifier, "sha256": checksum}}:
                reference = JobInputReference(identifier, checksum, "application/geo+json")
            case {"kind": "drawing", "polygonArea": {"id": identifier, "sha256": checksum}}:
                reference = JobInputReference(identifier, checksum, "application/json")
            case _:
                reference = None
        if reference is not None and references.setdefault(reference.id, reference) != reference:
            raise ProcessingError("invalid_model_inputs", "A drawing ID identifies different inputs.")
        for child in node.values():
            if isinstance(child, dict):
                visit(child)
            elif isinstance(child, list):
                for member in child:
                    if isinstance(member, dict):
                        visit(member)

    visit(inputs)
    return references


def bind_saved_drawing_filters(
    inputs: dict[str, Any],
) -> dict[str, SavedDrawingReference]:
    """Give inline editor revisions private input IDs before saving a model invocation.

    Args:
        inputs: Detached model inputs. Active drawing conditions are updated in place.

    Returns:
        The original revision and feature IDs to read once for each new input.
        A resubmitted invocation that already has private IDs needs no editor reads.

    Raises:
        ProcessingError: If an inline saved drawing revision is invalid.
    """
    references: dict[SavedDrawingReference, PolygonAreaReference] = {}

    def visit(value: Any) -> None:
        """Replace saved drawing references in active predicates of this input subtree.

        Args:
            value: Detached JSON node from the submitted model inputs.
        """
        if isinstance(value, list):
            for member in value:
                visit(member)
        if not isinstance(value, dict) or (
            value.get("enabled") is False and "rules" in value
        ):
            return
        source = value.get("source")
        if (
            value.get("operator") == "intersects"
            and isinstance(source, dict)
            and source.get("kind") == "drawing"
        ):
            area = source.get("polygonArea")
            if isinstance(area, dict) and "drawingLayerId" in area:
                try:
                    saved = SavedDrawingReference.model_validate(area)
                except ValueError as error:
                    raise ProcessingError(
                        "invalid_model_inputs", "Choose a valid saved drawing revision."
                    ) from error
                if saved not in references:
                    references[saved] = PolygonAreaReference(
                        id=uuid4().hex,
                        sha256=sha256(saved.model_dump_json().encode()).hexdigest(),
                    )
                source["polygonArea"] = references[saved].model_dump()
        for child in value.values():
            visit(child)

    visit(inputs)
    return {reference.id: saved for saved, reference in references.items()}


class VectorFieldSelectionRow(BaseModel):
    """Capture one row's attribute names and recipe-defined choice values.

    The model invocation validates the exact role names and allowed choices
    against the captured recipe. Source attribute types remain the responsibility
    of the operation or reader that opens the selected source.

    Attributes:
        fields: Source attributes keyed by the row's configured picker roles.
        parameters: String values keyed by the row's configured choice parameters.
    """

    model_config = ConfigDict(extra="forbid", frozen=True)
    fields: dict[
        Annotated[str, Field(strict=True, pattern=r"^[a-z][a-z0-9_-]{0,63}$")],
        Annotated[str, Field(strict=True, min_length=1, max_length=256)],
    ]
    parameters: dict[
        Annotated[str, Field(strict=True, pattern=r"^[a-z][a-z0-9_-]{0,63}$")],
        Annotated[str, Field(strict=True, min_length=1, max_length=128)],
    ]


class VectorFieldSelection(BaseModel):
    """An original source and attribute names keyed by a recipe's field roles.

    The recipe defines the role names and picker labels; operations decide what
    those roles mean. For example, ``fields={"weight": "population"}`` binds the
    source's population attribute to a configured weight role. Empty fields and
    omitted rows select only the source. Original field types are checked by the
    source reader or operation when it opens the source, without an admission scan.

    Attributes:
        selection: Path-free vector source and its captured predicate.
        fields: Source attributes chosen for exactly the recipe's configured roles.
        rows: Ordered attribute and choice selections when the recipe enables rows.
            Omitted for ordinary inputs; configured inputs require at least one row.
    """

    model_config = ConfigDict(extra="forbid", frozen=True)
    selection: ModelVectorSelection
    fields: dict[
        Annotated[str, Field(strict=True, pattern=r"^[a-z][a-z0-9_-]{0,63}$")],
        Annotated[str, Field(strict=True, min_length=1, max_length=256)],
    ]
    rows: Annotated[tuple[VectorFieldSelectionRow, ...], Field(min_length=1)] | None = (
        Field(default=None, exclude_if=lambda value: value is None)
    )
