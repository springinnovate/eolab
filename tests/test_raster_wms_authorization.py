"""Test raster-owned public WMS parameter authorization."""

import json
from pathlib import Path
from xml.etree import ElementTree

import pytest

from eolab_app.raster.wms_authorization import (
    PublishedRasterAuthorization,
    validate_raster_style_environment,
)
from eolab_app.rendering.errors import PublishedLayerRequestError
from eolab_app.rendering.models import CompositeMapLayerRequest
from tests.app_support import RASTER_STYLE_ENVIRONMENT_ERROR


@pytest.mark.parametrize(
    "environment",
    (
        "",
        "min:0;med:50;max:100;cmin:#2b83ba;cmed:#ffffbf;opacity:1;amin:1;amed:1;amax:1",
        "min:0;min:1;med:50;max:100;cmin:#2b83ba;cmed:#ffffbf;amin:1;amed:1;amax:1",
        "min:0;med:NaN;max:100;cmin:#2b83ba;cmed:#ffffbf;cmax:#d7191c;amin:1;amed:1;amax:1",
        "min:0;med:100;max:50;cmin:#2b83ba;cmed:#ffffbf;cmax:#d7191c;amin:1;amed:1;amax:1",
        "min:0;med:50;max:100;cmin:blue;cmed:#ffffbf;cmax:#d7191c;amin:1;amed:1;amax:1",
    ),
)
def test_raster_style_environment_rejects_unowned_or_unsafe_values(
    environment: str,
) -> None:
    """Keep dynamic-style substitutions within the raster-owned contract.

    Args:
        environment: Invalid untrusted WMS environment value.

    Returns:
        None.
    """
    with pytest.raises(PublishedLayerRequestError) as error:
        validate_raster_style_environment(environment)

    assert str(error.value) == RASTER_STYLE_ENVIRONMENT_ERROR


def test_raster_authorization_rejects_vector_feature_filter() -> None:
    """Keep selected-feature rendering confined to authorized vector layers."""
    authorization = PublishedRasterAuthorization()

    with pytest.raises(
        PublishedLayerRequestError,
        match="featureid is supported only for vector layers",
    ):
        authorization.validate_parameters(
            "getmap",
            {"featureid": "parcels.42"},
        )


@pytest.mark.parametrize("alpha", ["0", "0.25", "1", "1e-3"])
def test_raster_style_accepts_three_bounded_opacities(alpha: str) -> None:
    """Authorize all three native SLD opacities, independently of layer opacity.

    Args:
        alpha: Valid finite opacity represented as an ENV value.
    """
    validate_raster_style_environment(
        "min:0;med:50;max:100;cmin:#2b83ba;cmed:#ffffbf;cmax:#d7191c"
        f";amin:{alpha};amed:0.5;amax:1"
    )


@pytest.mark.parametrize("suffix", [
    "", ";vexact:0;cexact:#123456;aexact:0.5",
    ";amin:0", ";amin:0;amed:0.5", ";amin:0;amed:0.5;other:1",
    ";amin:0;amin:0.5;amax:1", ";amin:NaN;amed:0.5;amax:1",
    ";amin:0;amed:Infinity;amax:1", ";amin:0;amed:0.5;amax:-0.1",
    ";amin:0;amed:0.5;amax:1.01", ";amin:;amed:0.5;amax:1",
    ";amin:0;amed:0.5;amax:blue", ";amin:0;amed:0.5;amax:1;opacity:0.5",
    ";amin:0;amed:0.5;amax:" + "0" * 384,
    ";amin:1;amed:1;amax:1;vexact:0;cexact:#123456",
    ";amin:1;amed:1;amax:1;vexact:NaN;cexact:#123456;aexact:0",
    ";amin:1;amed:1;amax:1;vexact:-9999;cexact:red;aexact:0",
    ";amin:1;amed:1;amax:1;vexact:0;cexact:#123456;aexact:1.01",
    pytest.param(";ranges:,1,#ff00ff,1", id="range-without-gradient-opacities"),
])
def test_raster_style_rejects_incomplete_or_unsafe_opacities(suffix: str) -> None:
    """Reject gradients with missing or invalid opacities and malformed exact rules.

    Args:
        suffix: Missing or invalid gradient opacities or exact-value overrides.
    """
    with pytest.raises(PublishedLayerRequestError):
        validate_raster_style_environment(
            "min:0;med:50;max:100;cmin:#2b83ba;cmed:#ffffbf;cmax:#d7191c" + suffix
        )


@pytest.mark.parametrize("suffix", [
    ";ranges:", ";ranges:,,#ff00ff,1", ";ranges:1,0,#ff00ff,1",
    ";ranges:NaN,100,#ff00ff,1", ";ranges:0,Infinity,#ff00ff,1",
    ";ranges:,1,magenta,1", ";ranges:100,,#ff00ff,NaN", ";ranges:100,,#ff00ff,-0.1",
    ";ranges:0,1,#ff00ff,1|", ";ranges:0,1,#ff00ff,1;ranges:2,3,#ff00ff,1",
    ";ranges:" + "|".join(["0,1,#ff00ff,1"] * 17),
])
def test_raster_style_rejects_invalid_ranges(suffix: str) -> None:
    """Reject invalid range assignments on an otherwise valid gradient.

    Args:
        suffix: Malformed range override assignments.
    """
    with pytest.raises(PublishedLayerRequestError):
        validate_raster_style_environment(
            "min:0;med:50;max:100;cmin:#2b83ba;cmed:#ffffbf;cmax:#d7191c"
            ";amin:1;amed:1;amax:1" + suffix
        )


def test_ordered_raster_stops_validate_values_colors_opacity_and_rules() -> None:
    """Reject invalid structured gradients at both WMS and composite boundaries."""
    owner = PublishedRasterAuthorization()
    first = {"value": -1, "color": "#0088ff", "opacity": 0.1}
    last = {"value": 1, "color": "#ff8800", "opacity": 1}
    rule = {"minimum": 0, "maximum": None, "color": "#ff8800", "opacity": 1}
    style = {"mode": "continuous", "stops": [first, last]}
    invalid = [
        {"stops": [first]},
        {"stops": [last, first]},
        {"stops": [first, {**last, "value": -1.0}]},
        {"stops": [{**first, "value": "-1"}, last]},
        {"stops": [{**first, "value": float("inf")}, last]},
        {"stops": [first, {**last, "color": "orange"}]},
        {"stops": [first, {**last, "opacity": True}]},
        {"stops": [first, {**last, "opacity": 1.01}]},
        {"stops": [first, {**last, "path": "unowned"}]},
        {"valueOverride": None},
        {"valueOverride": {**last, "value": float("nan")}},
        {"rangeOverrides": [{**rule, "minimum": None}]},
        {"rangeOverrides": [{**rule, "maximum": -1}]},
        {"rangeOverrides": [rule] * 17},
        {"stops": [{**last, "value": i} for i in range(1600)]},
    ]
    for changes in invalid:
        definition = style | changes
        with pytest.raises(PublishedLayerRequestError):
            owner.build_composite_sld(
                "eolab:depth", "dynamic-raster", None, definition, 1
            )
        with pytest.raises(PublishedLayerRequestError):
            owner.prepare_query(
                "getmap",
                [("layers", "eolab:depth"), ("raster_style", json.dumps(definition))],
            )


def test_deployed_raster_sld_defaults_to_opaque_stops_without_a_custom_ramp() -> None:
    """Use opaque stops for the named style when the client sends no environment."""
    document = ElementTree.parse(Path(__file__).parents[1] / "geoserver/dynamic-raster.sld")
    entries = document.findall(".//{http://www.opengis.net/sld}ColorMapEntry")
    assert [entry.attrib["opacity"] for entry in entries] == [
        "${env('amin',1.0)}", "${env('amed',1.0)}", "${env('amax',1.0)}"
    ]
    assert document.findtext(".//{http://www.opengis.net/sld}Opacity") == "1.0"


def test_exact_raster_rule_uses_the_same_color_maps_for_tiles_and_composites() -> None:
    """Use the native gradient, exact-value mask and replacement without changing sampling."""
    owner = PublishedRasterAuthorization()
    env = ("min:0;med:1;max:2;cmin:#101010;cmed:#0000ff;cmax:#00ff00;amin:0.4;amed:1;amax:0.8"
           ";vexact:-9999.5;cexact:#ff0000;aexact:0.5")
    query = {"layers": "eolab:depth", "styles": "dynamic-raster", "env": env, "tiled": "true"}
    owner.validate_parameters("getmap", query)
    direct = dict(owner.prepare_query("getmap", list(query.items())))
    assert "env" not in direct and "tiled" not in direct
    assert "interpolations" not in direct
    assert owner.composite_interpolation(None) is None
    assert direct["sld_body"] == owner.build_composite_sld("eolab:depth", "dynamic-raster", env, None, 1).decode()
    composite = owner.build_composite_sld("eolab:depth", "dynamic-raster", env, None, 0.5)
    fixture = Path(__file__).parents[1] / "geoserver/reader-assessment/src/test/resources/raster-value-override.sld"
    assert ElementTree.canonicalize(fixture.read_text(), strip_text=True, rewrite_prefixes=True) == (
        ElementTree.canonicalize(composite, strip_text=True, rewrite_prefixes=True)
    )
    hidden = owner.build_composite_sld("eolab:depth", "dynamic-raster", env.replace("aexact:0.5", "aexact:0"), None, 1)
    passes = ElementTree.fromstring(hidden).findall(".//{*}ColorMap")
    assert [entry.get("type") for entry in passes] == ["ramp"]
    with pytest.raises(PublishedLayerRequestError, match="requires GetMap"):
        owner.validate_parameters("getfeatureinfo", query)


@pytest.mark.parametrize("exact", ["", ";vexact:-9999.5;cexact:#ff0000;aexact:0"])
def test_raster_ranges_use_the_same_native_style_for_tiles_and_composites(exact: str) -> None:
    """Match the painted-pixel fixture for open-ended and overlapping bounded rules.

    Args:
        exact: Optional exact-value exception within the first range.
    """
    owner = PublishedRasterAuthorization()
    ramp = "min:0;med:50;max:100;cmin:#101010;cmed:#0000ff;cmax:#00ff00;amin:0.4;amed:1;amax:0.8"
    ranges = ";ranges:,1,#000000,1|100,,#ff00ff,1|25.25,30.5,#ff0000,0.5|30.5,40,#00ff00,0"
    env = ramp + exact + ranges
    query = {"layers": "eolab:depth", "styles": "dynamic-raster", "env": env, "tiled": "true"}
    owner.validate_parameters("getmap", query)
    direct = dict(owner.prepare_query("getmap", list(query.items())))
    assert "env" not in direct and "interpolations" not in direct and "tiled" not in direct
    assert direct["sld_body"] == owner.build_composite_sld("eolab:depth", "dynamic-raster", env, None, 1).decode()
    with pytest.raises(PublishedLayerRequestError, match="requires GetMap"):
        owner.validate_parameters("getfeatureinfo", query)
    if exact:
        composite = owner.build_composite_sld("eolab:depth", "dynamic-raster", env, None, 0.5)
        fixture = Path(__file__).parents[1] / "geoserver/reader-assessment/src/test/resources/raster-range-overrides.sld"
        assert ElementTree.canonicalize(fixture.read_text(), strip_text=True, rewrite_prefixes=True) == (
            ElementTree.canonicalize(composite, strip_text=True, rewrite_prefixes=True)
        )


@pytest.mark.parametrize("mid,high", [("0.0", "2"), ("2", "2"), ("-0", "0.0")])
def test_tied_stops_use_the_same_color_map_for_tiles_and_composites(mid: str, high: str) -> None:
    """Render repeated quantities with the same native style from both map entry points.

    Args:
        mid: Middle stop, including equivalent numeric spellings.
        high: Upper stop for a two-value ramp or a three-way tie.
    """
    owner = PublishedRasterAuthorization()
    env = f"min:0;med:{mid};max:{high};cmin:#000000;cmed:#ff0000;cmax:#ffffff;amin:0.2;amed:0.5;amax:1"
    query = {"layers": "eolab:depth", "styles": "dynamic-raster", "env": env, "tiled": "true"}
    owner.validate_parameters("getmap", query)
    direct = dict(owner.prepare_query("getmap", list(query.items())))
    assert "env" not in direct and "tiled" not in direct
    assert direct["sld_body"] == owner.build_composite_sld("eolab:depth", "dynamic-raster", env, None, 1).decode()
    color_map = ElementTree.fromstring(direct["sld_body"]).find(".//{*}ColorMap")
    legend_query = [("layer", "eolab:depth"), ("style", "dynamic-raster"), ("env", env)]
    assert dict(owner.prepare_query("getlegendgraphic", legend_query))["sld_body"] == direct["sld_body"]
    if float(high) > 0:
        fixture_name = "raster-tied-endpoints.sld"
        assert color_map.get("type") == "ramp"
        assert [(float(entry.get("quantity")), entry.get("color"), float(entry.get("opacity"))) for entry in color_map] == [
            (0, "#000000", 0.2), (2, "#ffffff", 1),
        ]
    else:
        fixture_name = "raster-tied-value.sld"
        assert color_map.get("type") == "values"
        assert {entry.get("color") for entry in color_map} == {"#000000", "#ff0000", "#ffffff"}
    fixture = Path(__file__).parents[1] / "geoserver/reader-assessment/src/test/resources" / fixture_name
    assert ElementTree.canonicalize(fixture.read_text(), strip_text=True, rewrite_prefixes=True) == (
        ElementTree.canonicalize(direct["sld_body"], strip_text=True, rewrite_prefixes=True)
    )


@pytest.mark.parametrize("flat", [False, True])
def test_composite_plan_accepts_sixteen_full_precision_color_ranges(flat: bool) -> None:
    """Carry all user rules before the three fallback colors when stops coincide.

    Args:
        flat: Use a three-way tie with an explicit override for the tied value.
    """
    ranges = "|".join(f"{index + 0.123456789012345},{index + 0.5},#ff00ff,0.75" for index in range(16))
    stops = "min:0;med:0;max:0" if flat else "min:0;med:50;max:100"
    exact = ";vexact:0;cexact:#123456;aexact:0" if flat else ""
    env = f"{stops};cmin:#101010;cmed:#0000ff;cmax:#00ff00;amin:1;amed:1;amax:1{exact};ranges:{ranges}"
    layer = CompositeMapLayerRequest(
        layerName="eolab:depth", styleName="dynamic-raster", opacity=1, styleEnvironment=env
    )
    document = PublishedRasterAuthorization().build_composite_sld(
        layer.layer_name, layer.style_name, layer.style_environment, layer.style_definition, layer.opacity
    )
    colors = ElementTree.fromstring(document).findall(".//{*}ColorMap[@type='values']/{*}ColorMapEntry")
    assert [entry.get("quantity") for entry in colors] == [str(i) for i in range(1, 21 if flat else 17)]
    if flat:
        assert colors[0].get("color") == "#123456" and float(colors[0].get("opacity")) == 0
        assert [entry.get("label") for entry in colors[-3:]] == ["0", "Below 0", "Above 0"]
