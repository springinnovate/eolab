"""Match training inputs across separately authorized copies of the same drawing."""

from typing import Any

from eolab_app.processing.aggregate_models import AggregateArea
from eolab_app.processing.habitat_calculation import (
    HabitatSources,
    prepare_habitat_inputs,
)
from eolab_app.processing.habitat_fit import habitat_fit_request_key
from eolab_app.processing.model_definitions import ModelRegistry
from eolab_app.processing.model_runs import build_model_calculation_request

from test_habitat_preparation_selection_admission import _request


def test_fit_key_identifies_recaptured_drawings_even_inside_spatial_predicates() -> (
    None
):
    """Keep the fit for identical captured contents and refit for changed inputs."""
    registry = ModelRegistry.load_installed()

    def key(area: dict[str, Any], references: dict[str, Any]) -> str:
        """Identify a validated Habitat recipe on a fixed, already resolved grid.

        Args:
            area: Submitted area descriptor or captured feature selection.
            references: Submitted reference sites with their original filter.

        Returns:
            The owner-scoped lookup's scientific request component.
        """
        bound, _ = build_model_calculation_request(
            _request(registry, area=area, references=references), registry
        )
        prepared = prepare_habitat_inputs(
            HabitatSources({}, {}),
            bound,
            AggregateArea(kind="bounds", bounds=(-90, 40, -89.9, 40.1)),
            None,
        )
        result = habitat_fit_request_key(prepared, {})
        assert result is not None
        return result

    def drawing(identifier: str, checksum: str) -> dict[str, str]:
        """Build a Processing input reference from fixture identifiers and content.

        Args:
            identifier: A hexadecimal digit distinguishing independent captures.
            checksum: A hexadecimal digit distinguishing their admitted contents.

        Returns:
            A private capture ID and checksum in the public request format.
        """
        return {"id": identifier * 32, "sha256": checksum * 64}

    def selection(identifier: str, content: str, operand: str) -> dict[str, Any]:
        """Choose captured features intersecting another staged drawing.

        Args:
            identifier: A hexadecimal digit for the two independent staging IDs.
            content: A hexadecimal digit identifying the selected feature data.
            operand: A hexadecimal digit identifying the intersecting drawing.

        Returns:
            The captured source and its nested spatial filter.
        """
        return {
            "kind": "capturedVector",
            "layerName": "features",
            "reference": drawing(identifier, content),
            "filter": {
                "rules": [
                    {
                        "operator": "intersects",
                        "layerId": "11111111-1111-1111-1111-111111111111",
                        "source": {
                            "kind": "drawing",
                            "polygonArea": drawing(identifier, operand),
                        },
                    }
                ]
            },
        }

    def captured_key(
        identifier: str, area: str = "1", reference: str = "2", operand: str = "3"
    ) -> str:
        """Identify a request associating the captured AOI and reference filters.

        Args:
            identifier: A digit for newly issued staging IDs.
            area: A digit identifying AOI feature contents.
            reference: A digit identifying reference-site feature contents.
            operand: A digit identifying the nested intersection polygon.

        Returns:
            Key used before the full prepared training input check.
        """
        return key(
            {
                "kind": "catalogSelection",
                "selection": selection(identifier, area, operand),
            },
            {"kind": "vector", "selection": selection(identifier, reference, operand)},
        )

    original = captured_key("a")
    assert captured_key("b") == original
    assert captured_key("a", area="9") != original
    assert captured_key("a", reference="9") != original
    assert captured_key("a", operand="9") != original
    polygon_keys = [
        key(
            {"kind": "polygonArea", "reference": drawing(identifier, "1")},
            {"kind": "polygonArea", "reference": drawing(identifier, "2")},
        )
        for identifier in ("a", "b")
    ]
    assert polygon_keys[0] == polygon_keys[1]
