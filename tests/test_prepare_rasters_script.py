"""Exercise the preparation CLI with real rasters and repeatable batch failures."""

import json
import os
from pathlib import Path
import runpy
import shlex
import subprocess
import sys

import numpy as np
from osgeo import gdal, osr
import pytest

from eolab_app.catalog.descriptors import prepare_descriptor

SCRIPT = Path(__file__).resolve().parents[1] / "scripts" / "prepare_rasters.py"


@pytest.fixture(autouse=True)
def drafting_cli(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    """Put an offline drafting executable on PATH and return its call log.

    Args:
        tmp_path: Isolated tool and log directory for this test.
        monkeypatch: Scope the executable search and in-process script imports.

    Returns:
        Log of calls made to the stand-in through the real subprocess interface.
    """
    tools = tmp_path / "test tools"
    tools.mkdir()
    driver = (
        Path(__file__).parent / "fixtures/raster_preparation/draft_raster_metadata.py"
    )
    if os.name == "nt":
        (tools / "codex.cmd").write_text(
            f'@echo off\n"{sys.executable}" "{driver}" %*\n'
        )
    else:
        executable = tools / "codex"
        executable.write_text(
            f'#!/bin/sh\nexec {shlex.quote(sys.executable)} {shlex.quote(str(driver))} "$@"\n'
        )
        executable.chmod(0o755)
    monkeypatch.setenv("PATH", str(tools) + os.pathsep + os.environ["PATH"])
    monkeypatch.syspath_prepend(str(SCRIPT.parent))
    log = tmp_path / "draft-calls.jsonl"
    monkeypatch.setenv("DRAFT_CALL_LOG", str(log))
    return log


def write_raster(path: Path, *, epsg: int = 4326, bands: int = 1) -> None:
    """Create a raster with valid zero, declared NoData and a separate mask hole.

    Args:
        path: New GeoTIFF filename in an existing directory.
        epsg: Source coordinate system.
        bands: Number of bands, for exercising unsupported multiband input.
    """
    with osr.ExceptionMgr():
        crs = osr.SpatialReference()
        crs.ImportFromEPSG(epsg)
    values = np.full((600, 600), 7, dtype=np.int16)
    values[:100, :100] = 0
    values[200:300, 200:300] = -9999
    mask = np.full(values.shape, 255, dtype=np.uint8)
    mask[400:500, 400:500] = 0
    with (
        gdal.ExceptionMgr(),
        gdal.GetDriverByName("GTiff").Create(
            str(path), 600, 600, bands, gdal.GDT_Int16
        ) as source,
    ):
        source.SetProjection(crs.ExportToWkt())
        source.SetGeoTransform((10, 0.01, 0, 20, 0, -0.01))
        band = source.GetRasterBand(1)
        band.SetDescription("Dry biomass")
        band.SetNoDataValue(-9999)
        band.SetUnitType("kg")
        band.WriteArray(values)
        band.CreateMaskBand(gdal.GMF_PER_DATASET)
        band.GetMaskBand().WriteArray(mask)


def run_script(*arguments: str) -> subprocess.CompletedProcess[str]:
    """Run the actual script from its directory, as an administrator would.

    Args:
        arguments: Explicit filenames, globs and CLI options.

    Returns:
        Process exit status and captured output.
    """
    return subprocess.run(
        [sys.executable, str(SCRIPT), *arguments],
        cwd=SCRIPT.parent,
        capture_output=True,
        text=True,
        check=False,
    )


def test_command_help_uses_the_script_docstring(drafting_cli: Path) -> None:
    """The bare command and the Python file show the same help without drafting.

    Args:
        drafting_cli: Call log that only exists if the drafting program ran.
    """
    env = os.environ.copy()
    env["PATH"] = os.pathsep.join(
        (str(SCRIPT.parent), str(Path(sys.executable).parent), env["PATH"])
    )
    command = (
        [os.environ["COMSPEC"], "/d", "/c", "prepare_rasters"]
        if os.name == "nt"
        else ["prepare_rasters"]
    )
    result = subprocess.run(
        [*command, "--help"],
        cwd=SCRIPT.parent.parent,
        env=env,
        capture_output=True,
        text=True,
        check=False,
    )
    assert result.returncode == 0, result.stderr
    assert result.stdout == run_script("--help").stdout
    docstring = runpy.run_path(str(SCRIPT))["__doc__"]
    assert " ".join(docstring.split()) in " ".join(result.stdout.split())
    assert not drafting_cli.exists()


@pytest.mark.parametrize("epsg", [4326, 3857])
def test_prepares_single_band_cog_with_validity(tmp_path: Path, epsg: int) -> None:
    """Reproject or preserve the grid while retaining both kinds of invalid cell.

    Args:
        tmp_path: Isolated input and output directory.
        epsg: Original geographic or already projected coordinate system.
    """
    source = tmp_path / "values.tif"
    destination = tmp_path / "prepared"
    (tmp_path / "README.md").write_text("Each cell records dry mass in kilograms.")
    write_raster(source, epsg=epsg)
    result = run_script(str(source), "--destination", str(destination))
    assert result.returncode == 0, result.stderr
    output = destination / "values_cog_epsg3857.tif"
    with gdal.ExceptionMgr(), gdal.Open(str(output)) as dataset:
        assert dataset.GetSpatialRef().GetAuthorityCode(None) == "3857"
        assert dataset.GetMetadata("IMAGE_STRUCTURE")["LAYOUT"] == "COG"
        assert dataset.RasterCount == 1
        band = dataset.GetRasterBand(1)
        assert band.GetOverviewCount() > 0
        assert band.GetNoDataValue() == -9999
        assert band.GetUnitType() == "kg"
        values = band.ReadAsArray()
        validity = band.GetMaskBand().ReadAsArray()
        assert np.any((values == 0) & (validity != 0))
        assert np.any(validity == 0)
        assert not np.any((values == -9999) & (validity != 0))
        assert set(values[validity != 0]) == {0, 7}
        if epsg == 3857:
            assert not validity[200:300, 200:300].any()
            assert not validity[400:500, 400:500].any()
            assert validity[100:200, 100:200].all()
    sidecar = output.with_name(output.name + ".eolab.yaml")
    descriptor = prepare_descriptor(destination, sidecar)
    assert descriptor.primary_path == output
    assert descriptor.declaration.metadata.title == "Dry biomass"
    assert (
        descriptor.declaration.metadata.description
        == "Each cell records dry mass in kilograms."
    )
    assert descriptor.declaration.metadata.license is None
    assert set(destination.iterdir()) == {output, sidecar}


def test_globs_lists_and_existing_outputs(tmp_path: Path, drafting_cli: Path) -> None:
    """Deduplicate overlapping inputs and skip existing outputs without reading them.

    Args:
        tmp_path: Isolated input and output directory.
        drafting_cli: Log of the real subprocess calls made by the CLI.
    """
    first = tmp_path / "first [raster].tif"
    second = tmp_path / "second raster.tif"
    write_raster(first)
    write_raster(second)
    with gdal.ExceptionMgr(), gdal.Open(str(second), gdal.GA_Update) as dataset:
        dataset.GetRasterBand(1).SetDescription("Wet biomass")
    (tmp_path / "first [raster].txt").write_text("Measured after drying.")
    destination = tmp_path / "prepared"
    arguments = (
        str(first),
        str(second),
        str(tmp_path / "*.tif"),
        "-d",
        str(destination),
    )
    result = run_script(*arguments)
    assert result.returncode == 0, result.stderr
    assert "Converted: 2; skipped: 0; failed: 0" in result.stdout
    first_sidecar = destination / "first [raster]_cog_epsg3857.tif.eolab.yaml"
    second_sidecar = destination / "second raster_cog_epsg3857.tif.eolab.yaml"
    first_record = prepare_descriptor(destination, first_sidecar).declaration
    second_record = prepare_descriptor(destination, second_sidecar).declaration
    assert (first_record.metadata.title, second_record.metadata.title) == (
        "Dry biomass",
        "Wet biomass",
    )
    assert first_record.id != second_record.id
    first_sidecar.write_text(
        first_sidecar.read_text().replace("Dry biomass", "Reviewed title")
    )
    outputs = {path.name: path.read_bytes() for path in destination.iterdir()}
    first.write_text("Source is no longer readable, but its output already exists.")
    result = run_script(*arguments)
    assert result.returncode == 0, result.stderr
    assert "Converted: 0; skipped: 2; failed: 0" in result.stdout
    assert outputs == {path.name: path.read_bytes() for path in destination.iterdir()}
    (call,) = map(json.loads, drafting_cli.read_text(encoding="utf-8").splitlines())
    assert call["args"][call["args"].index("--sandbox") + 1] == "read-only"
    assert [entry["filename"] for entry in call["groups"][0]["rasters"]] == [
        first.name,
        second.name,
    ]
    assert call["groups"][0]["rasters"][0]["band"]["unit"] == "kg"
    assert (
        call["groups"][0]["rasters"][0]["first [raster].txt"]
        == "Measured after drying."
    )
    assert "first [raster].txt" not in call["groups"][0]["rasters"][1]
    assert str(tmp_path) not in str(call["groups"])


@pytest.mark.parametrize(
    "mode", ["offline", "wrong file", "duplicate", "invalid metadata"]
)
def test_retry_missing_sidecar_without_rebuilding_cog(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, mode: str
) -> None:
    """A rejected draft leaves the COG available for a later metadata-only retry.

    Args:
        tmp_path: Isolated input and destination.
        monkeypatch: Configure the first response from the drafting executable.
        mode: Process failure, mismatched response, or invalid catalog metadata.
    """
    source = tmp_path / "árbol mass.tif"
    write_raster(source)
    destination = tmp_path / "prepared"
    arguments = (str(source), "-d", str(destination), "--resampling", "average")
    with monkeypatch.context() as patch:
        patch.setenv("DRAFT_TEST_REPLY", mode)
        first = run_script(*arguments)
    assert first.returncode == 1
    assert "Sidecars could not be completed" in first.stderr
    output = destination / "árbol mass_cog_epsg3857.tif"
    assert list(destination.iterdir()) == [output]
    stamp = output.stat().st_mtime_ns
    original = output.read_bytes()
    second = run_script(*arguments)
    assert second.returncode == 0, second.stderr
    assert "Converted: 0; skipped: 1; failed: 0" in second.stdout
    assert output.read_bytes() == original
    assert output.stat().st_mtime_ns == stamp
    sidecar = prepare_descriptor(
        destination, output.with_name(output.name + ".eolab.yaml")
    )
    assert sidecar.primary_path == output


def test_missing_drafting_cli_reports_path_and_keeps_cog(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    """Report an unavailable CLI after retaining the prepared raster for retry.

    Args:
        tmp_path: Isolated input and destination directory.
        monkeypatch: Hide executables from the process search path.
        capsys: Capture the preparation command's recovery message.
    """
    source = tmp_path / "values.tif"
    write_raster(source)
    destination = tmp_path / "prepared"
    monkeypatch.setenv("PATH", str(tmp_path))
    main = runpy.run_path(str(SCRIPT))["main"]
    assert main([str(source), "-d", str(destination)]) == 1
    assert "Add the Codex CLI to PATH" in capsys.readouterr().err
    assert list(destination.iterdir()) == [destination / "values_cog_epsg3857.tif"]


def test_rejects_colliding_names_and_unmatched_glob(tmp_path: Path) -> None:
    """Report ambiguous or missing input before producing any output.

    Args:
        tmp_path: Isolated input and output directory.
    """
    (tmp_path / "one").mkdir()
    (tmp_path / "two").mkdir()
    for folder in ("one", "two"):
        write_raster(tmp_path / folder / "values.tif")
    destination = tmp_path / "prepared"
    result = run_script(str(tmp_path / "*" / "values.tif"), "-d", str(destination))
    assert result.returncode == 2
    assert "Output name collision" in result.stderr
    assert not destination.exists()
    result = run_script(str(tmp_path / "missing*.tif"), "-d", str(destination))
    assert result.returncode == 2
    assert "No files matched" in result.stderr


def test_failed_input_does_not_stop_other_files(tmp_path: Path) -> None:
    """Reject a multiband input without preventing the next raster from converting.

    Args:
        tmp_path: Isolated input and output directory.
    """
    invalid, valid = tmp_path / "multiband.tif", tmp_path / "valid.tif"
    write_raster(invalid, bands=2)
    write_raster(valid)
    destination = tmp_path / "prepared"
    result = run_script(str(invalid), str(valid), "-d", str(destination))
    assert result.returncode == 1
    assert "Expected one data band" in result.stderr
    assert "Converted: 1; skipped: 0; failed: 1" in result.stdout
    assert {path.name for path in destination.iterdir()} == {
        "valid_cog_epsg3857.tif",
        "valid_cog_epsg3857.tif.eolab.yaml",
    }


def test_partial_conversion_is_removed_and_can_be_retried(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A GDAL write failure leaves no final output that a retry could skip.

    Args:
        tmp_path: Isolated input and output directory.
        monkeypatch: Scoped GDAL failure injection.
    """
    source = tmp_path / "values.tif"
    write_raster(source)
    destination = tmp_path / "prepared"
    main = runpy.run_path(str(SCRIPT))["main"]
    translate = gdal.Translate

    def fail_cog_write(
        filename: str, source: gdal.Dataset, **options: object
    ) -> gdal.Dataset:
        """Simulate a failed COG encoder after it writes a partial file.

        Args:
            filename: Temporary output path selected by the CLI.
            source: Open raster passed to GDAL.
            **options: GDAL Translate keyword options.

        Returns:
            The normal GDAL dataset for intermediate VRTs.

        Raises:
            RuntimeError: When the final COG encoder is invoked.
        """
        if options["format"] == "COG":
            Path(filename).write_bytes(b"incomplete")
            raise RuntimeError("Simulated output write failure")
        return translate(filename, source, **options)

    with monkeypatch.context() as patch:
        patch.setattr(gdal, "Translate", fail_cog_write)
        assert main([str(source), "-d", str(destination)]) == 1
    assert not list(destination.iterdir())
    assert main([str(source), "-d", str(destination)]) == 0
    assert (destination / "values_cog_epsg3857.tif").is_file()


def test_destination_created_during_conversion_is_not_overwritten(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Keep the raster and sidecar another batch publishes before each final link.

    Args:
        tmp_path: Isolated input and output directory.
        monkeypatch: Scoped simulation of a concurrent output publication.
    """
    source = tmp_path / "values.tif"
    write_raster(source)
    destination = tmp_path / "prepared"
    output = destination / "values_cog_epsg3857.tif"
    sidecar = output.with_name(output.name + ".eolab.yaml")
    main = runpy.run_path(str(SCRIPT))["main"]
    translate = gdal.Translate

    def publish_other_output(
        filename: str, source: gdal.Dataset, **options: object
    ) -> gdal.Dataset:
        """Place another batch's final output before the COG encoder returns.

        Args:
            filename: Temporary output path selected by the CLI.
            source: Open raster passed to GDAL.
            **options: GDAL Translate keyword options.

        Returns:
            The real GDAL output dataset.
        """
        result = translate(filename, source, **options)
        if options["format"] == "COG":
            output.write_bytes(b"other completed output")
        return result

    hardlink_to = Path.hardlink_to

    def publish_other_sidecar(path: Path, target: Path) -> None:
        """Simulate a completed sidecar arriving just before the final hard link.

        Args:
            path: Raster or sidecar being published.
            target: Staged file to link into the destination.

        Raises:
            FileExistsError: When the other invocation wins the publication race.
        """
        if path == sidecar:
            path.write_bytes(b"other reviewed sidecar")
        hardlink_to(path, target)

    with monkeypatch.context() as patch:
        patch.setattr(gdal, "Translate", publish_other_output)
        patch.setattr(Path, "hardlink_to", publish_other_sidecar)
        assert main([str(source), "-d", str(destination)]) == 0
    assert output.read_bytes() == b"other completed output"
    assert sidecar.read_bytes() == b"other reviewed sidecar"
    assert set(destination.iterdir()) == {output, sidecar}
