"""Protect vector visualization ownership and dependency direction."""

from pathlib import Path

from architecture_imports import imported_modules

VECTOR_SOURCE = Path("src/eolab_app/vector")
MAP_LAYER_SOURCE = Path("frontend/src/map-layers")


def test_vector_domain_does_not_depend_on_raster_processing_or_http_delivery() -> None:
    """Keep ordinary vector sources independent of sibling features and HTTP delivery."""
    imports = {
        module
        for source_path in VECTOR_SOURCE.glob("*.py")
        for module in imported_modules(source_path)
    }

    assert not any(
        module == "eolab_app.raster"
        or module.startswith("eolab_app.raster.")
        or module == "eolab_app.processing"
        or module.startswith("eolab_app.processing.")
        or module == "eolab_app.planning"
        or module.startswith("eolab_app.planning.")
        or module == "eolab_app.routes"
        or module.startswith("eolab_app.routes.")
        or module == "fastapi"
        or module.startswith("fastapi.")
        for module in imports
    )


def test_map_layer_client_contract_has_no_feature_imports() -> None:
    """Keep the shared browser lifecycle unaware of raster/vector modules."""
    source_text = "\n".join(
        source_path.read_text(encoding="utf-8")
        for source_path in MAP_LAYER_SOURCE.glob("*.js")
    )

    assert "../raster/" not in source_text
    assert "../vector/" not in source_text
