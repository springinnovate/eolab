"""Measure Ecosystem Condition on a generated Wisconsin-sized prepared stack.

Run from an installed EOLab checkout:
    python scripts/benchmark_habitat_runtime.py native REPORT_DIRECTORY
    python scripts/benchmark_habitat_runtime.py submitted HTTPS_ORIGIN REQUEST_JSON

Native mode makes a 760 Ã— 760 grid at 500 m and uses the installed five-fold
recipe. Each trial uses a fresh process and attempt directory. All trials read
the same 36 generated cache tiles. The OS page cache is left in its ordinary
state. Native timings exclude fixture creation, process imports, the queue and
service publication. The report directory must be new. Temporary TIFFs are
removed after their decoded pixels, masks, grid and band order are checked.

Submitted mode runs an operator-supplied Ecosystem Condition model request on
an already configured deployment, using a fresh browser session. Use Catalog
sources available to that session. It reports admission, available server stage
timestamps, first observed ready status and completion of checksum verification.
"""

import argparse
from datetime import datetime, timezone
import hashlib
from importlib.metadata import PackageNotFoundError, distribution
import json
import multiprocessing
import os
from pathlib import Path
import platform
from statistics import median
import subprocess
from tempfile import TemporaryDirectory
import time
from typing import Any
from urllib.parse import urljoin
from uuid import uuid4
from zipfile import ZipFile

import numpy as np
import psutil
import rasterio
from rasterio.transform import from_origin
from rasterio.warp import transform_bounds
import requests
from shapely.geometry import box

from eolab_app.processing.aggregate_models import AggregateArea, RasterAggregateLimits
from eolab_app.processing.habitat_calculation import (
    HabitatSources,
    calculate_habitat,
    prepare_habitat_inputs,
)
from eolab_app.processing.habitat_earth_engine import (
    _get_habitat_model_bands,
    _get_tile_cache_directory,
    _select_tile_grids,
    load_habitat_stack,
    nearest_habitat_interpolation,
)
from eolab_app.processing.habitat_models import HabitatRequest
from eolab_app.processing.model_definitions import ModelRegistry

SIZE = 760
STEP = 500
# Globally aligned Wisconsin tile corner, EPSG:6933 (metres).
LEFT, TOP = -8_832_000, 5_376_000
CASES = ("full", "reduced", "repeat", "shifted", "dataset-off", "dataset-on")
SEED = 42


def write_fixture(root: Path) -> None:
    """Write reproducible inputs spanning Wisconsin with synthetic reference sites.

    Args:
        root: Empty private benchmark directory for both reference masks and tiles.
    """
    stack = load_habitat_stack(2018, nearest_habitat_interpolation())
    bands = _get_habitat_model_bands(stack)
    area = box(LEFT, TOP - SIZE * STEP, LEFT + SIZE * STEP, TOP)
    grids = _select_tile_grids(area, stack.grid)
    if len(grids) != 36 or len(bands) != 38:
        raise ValueError("The benchmark requires the original 36-tile, 38-band stack.")
    for index, grid in enumerate(grids):
        tile = (
            _get_tile_cache_directory(
                grid, stack.grid, root / stack.raster_configuration_sha256
            )
            / "tile.tif"
        )
        tile.parent.mkdir(parents=True)
        rng = np.random.default_rng(SEED + index)
        y, x = np.indices((grid.height, grid.width))
        x += round((grid.transform.c - LEFT) / STEP)
        y += round((TOP - grid.transform.f) / STEP)
        with rasterio.open(
            tile,
            "w",
            driver="GTiff",
            width=grid.width,
            height=grid.height,
            count=len(bands),
            crs=grid.crs,
            transform=grid.transform,
            dtype="float32",
            nodata=-9999,
            tiled=True,
            interleave="band",
        ) as dst:
            for channel, band in enumerate(bands.values(), 1):
                if band.data_type == "categorical":
                    values = (x // 11 + y // 17) % 5
                else:
                    values = (
                        np.sin((x + channel * 10) / (30 + channel))
                        + np.cos((y - channel * 4) / (21 + channel))
                        + 0.15 * rng.normal(size=x.shape)
                    )
                values[2, 3] = 0
                values[5, 1] = -9999
                dst.write(values.astype("float32"), channel)
            dst.descriptions = tuple(bands)

    y, x = np.indices((SIZE, SIZE))
    for shift in (0, 1):
        mask = ((x - shift) % 54 - 26) ** 2 + (y % 63 - 31) ** 2 < 7**2
        with rasterio.open(
            root / f"reference-{shift}.tif",
            "w",
            driver="GTiff",
            count=1,
            crs=stack.grid.crs,
            transform=from_origin(LEFT, TOP, STEP, STEP),
            width=SIZE,
            height=SIZE,
            dtype="uint8",
        ) as dst:
            dst.write(mask.astype("uint8"), 1)


def raster_signature(source: rasterio.io.DatasetReader) -> dict[str, Any]:
    """Fingerprint decoded values and validity separately in source band order.

    Args:
        source: Open score, distance, or diagnostic raster.

    Returns:
        Grid metadata, band labels and pixel checksums for repeat comparisons.
    """
    values = hashlib.sha256()
    masks = hashlib.sha256()
    for band in source.indexes:
        values.update(source.read(band).tobytes())
        masks.update(source.read_masks(band).tobytes())
    return dict(
        shape=source.shape,
        crs=source.crs.to_string(),
        transform=list(source.transform),
        bands=source.descriptions,
        types=source.dtypes,
        nodata=source.nodatavals,
        values=values.hexdigest(),
        masks=masks.hexdigest(),
    )


def native_trial(root: Path, directory: Path, case: str) -> None:
    """Run one generated case through EOLab's planning and native calculation.

    Args:
        root: Generated input directory shared between trials.
        directory: Fresh worker directory also receiving the trial report.
        case: Full, reduced, shifted, repeated or dataset-toggle scenario.
    """
    methods = nearest_habitat_interpolation()
    config = load_habitat_stack(2018, methods)
    bands = list(_get_habitat_model_bands(config).values())
    predictors = [b.identifier for b in bands if b.role == "predictor"]
    responses = [b.identifier for b in bands if b.role == "response"]
    if case == "reduced":
        predictors, responses = predictors[:5], responses[:2]
    elif case == "dataset-off":
        responses = [
            b.identifier
            for b in bands
            if b.role == "response" and "landsat_ndvi" not in b.source_dataset_keys
        ]
        if len(responses) == 18:
            raise ValueError("No Landsat NDVI responses were disabled.")
    bounds = transform_bounds(
        config.grid.crs,
        "EPSG:4326",
        LEFT + 10,
        TOP - SIZE * STEP + 10,
        LEFT + SIZE * STEP - 10,
        TOP - 10,
    )
    area = AggregateArea(kind="bounds", bounds=bounds)
    recipe = ModelRegistry.load_installed().get("habitat-condition", "1.0.0")
    request = HabitatRequest.model_validate(
        dict(
            stack=dict(
                kind="earthEngine",
                year=2018,
                interpolation=methods,
                predictorBands=predictors,
                responseBands=responses,
            ),
            references=dict(
                kind="raster",
                source=dict(
                    collectionId="eolab-mounted-geotiffs", itemId="geotiff-" + "a" * 24
                ),
            ),
            habitat_mask=None,
            selectedBounds=dict(zip(("west", "south", "east", "north"), bounds)),
            preparation=dict(resampling={"reference_mask": "nearest"}),
            settings=recipe.to_document()["steps"][0]["inputs"]["settings"]["value"],
        )
    )
    shift = int(case == "shifted")
    sources = HabitatSources(
        {"reference_mask": root / f"reference-{shift}.tif"}, {}, root
    )
    start = time.perf_counter()
    prepared = prepare_habitat_inputs(sources, request, area, None)
    planned = time.perf_counter()
    artifact = calculate_habitat(sources, prepared, directory, RasterAggregateLimits())
    ended = time.perf_counter()
    finish = datetime.now(timezone.utc)
    provenance = json.loads((directory / "provenance.json").read_text())
    if (
        artifact.valid_pixels == 0
        or artifact.local_validation is not None
        or prepared.grid.width != SIZE
        or prepared.grid.height != SIZE
        or len(provenance["fit"]["validationMetrics"]) != len(responses)
    ):
        raise ValueError(
            "The generated fitted outputs do not cover the expected grid, folds or responses."
        )
    signatures = {}
    for path in sorted(directory.glob("*.tif")):
        with rasterio.open(path) as dataset:
            signatures[path.name] = raster_signature(dataset)
    archive = directory / "diagnostics.zip"
    with ZipFile(archive) as diagnostics:
        if len(diagnostics.namelist()) != 4:
            raise ValueError("Expected four diagnostic rasters.")
        for name in diagnostics.namelist():
            with rasterio.open(f"zip://{archive.as_posix()}!{name}") as dataset:
                signatures[name] = raster_signature(dataset)

    stages = json.loads((directory / "stage-progress.json").read_text())["stages"]
    durations = {}
    for stage in stages:
        stage_end = (
            datetime.fromisoformat(stage["endedAt"]) if stage["endedAt"] else finish
        )
        seconds = (
            stage_end - datetime.fromisoformat(stage["startedAt"])
        ).total_seconds()
        durations[stage["phase"]] = durations.get(stage["phase"], 0.0) + seconds
    report = dict(
        case=case,
        seconds=ended - start,
        planningSeconds=planned - start,
        stageSeconds=durations,
        grid=[SIZE, SIZE],
        validPixels=artifact.valid_pixels,
        variables=provenance["variables"],
        samples=provenance["fit"]["responseCoverage"],
        outputBytes=artifact.size + sum(f.size for f in artifact.additional_outputs),
        rasters=signatures,
    )
    (directory / "measurement.json").write_text(json.dumps(report, allow_nan=False))


def benchmark_native(output: Path, trials: int, storage: str) -> None:
    """Generate a stack, interleave isolated runs and check all outputs by case.

    Args:
        output: New directory for JSON measurements on the benchmark filesystem.
        trials: At least two runs of each case, including independent repeats.
        storage: Operator's description of storage hosting the benchmark files.
    """
    if trials < 2:
        raise ValueError("Use at least two trials to compare independent calculations.")
    output.mkdir(parents=True)
    checkout = Path(__file__).resolve().parents[1]
    revision = subprocess.check_output(
        ["git", "rev-parse", "HEAD"], cwd=checkout, text=True
    ).strip()
    try:
        package = distribution("nhi-terrestrial-integrity-modeling")
        origin = json.loads(package.read_text("direct_url.json") or "{}")
        installed = {
            "version": package.version,
            "archiveSha256": origin.get("archive_info", {})
            .get("hashes", {})
            .get("sha256"),
            "vcsRevision": origin.get("vcs_info", {}).get("commit_id"),
        }
    except PackageNotFoundError:
        installed = {"version": None, "archiveSha256": None, "vcsRevision": None}
    report = dict(
        eolabRevision=revision,
        installedRunner=installed,
        runnerPin=(checkout / "deployment/application-habitat-requirements.txt")
        .read_text()
        .strip(),
        data="Generated Wisconsin-sized observations and reference sites",
        seed=SEED,
        storage=storage,
        cpu=platform.processor(),
        platform=platform.platform(),
        logicalCpus=psutil.cpu_count(),
        threads={
            k: os.environ.get(k)
            for k in (
                "OPENBLAS_NUM_THREADS",
                "OMP_NUM_THREADS",
                "MKL_NUM_THREADS",
                "GDAL_NUM_THREADS",
            )
        },
        cache="Same generated source tiles, new native process and attempt per case; OS cache uncontrolled.",
        omitted=["HTTP admission", "queue wait", "server publication"],
        runs=[],
    )
    fingerprints = {}
    with TemporaryDirectory(dir=output) as fixture:
        root = Path(fixture)
        write_fixture(root)
        for trial in range(trials):
            for case in CASES:
                with TemporaryDirectory(dir=output) as attempt:
                    directory = Path(attempt)
                    process = multiprocessing.get_context("spawn").Process(
                        target=native_trial, args=(root, directory, case)
                    )
                    process.start()
                    worker = psutil.Process(process.pid)
                    peak_rss = 0
                    while process.is_alive():
                        try:
                            peak_rss = max(peak_rss, worker.memory_info().rss)
                        except psutil.NoSuchProcess:
                            break
                        process.join(0.1)
                    process.join()
                    if process.exitcode:
                        raise RuntimeError(
                            f"{case} trial {trial + 1} exited with {process.exitcode}"
                        )
                    run = json.loads((directory / "measurement.json").read_text())
                key = "full" if case in ("repeat", "dataset-on") else case
                evidence = (run["variables"], run["rasters"])
                if fingerprints.setdefault(key, evidence) != evidence:
                    raise ValueError(
                        f"Raster values, masks, grid or variable ordering changed for {case}."
                    )
                run.update(trial=trial + 1, sampledPeakRssBytes=peak_rss)
                report["runs"].append(run)
                (output / "benchmark.json").write_text(json.dumps(report, indent=2))
                print(
                    f"{case} trial {trial + 1}: {run['seconds']:.2f} seconds",
                    flush=True,
                )
    report["medianSeconds"] = {
        case: median(r["seconds"] for r in report["runs"] if r["case"] == case)
        for case in CASES
    }
    (output / "benchmark.json").write_text(json.dumps(report, indent=2))


def benchmark_submitted(origin: str, request_file: Path) -> None:
    """Time a normal submission and verify its published files with the same session.

    Args:
        origin: Configured EOLab HTTPS origin.
        request_file: JSON model submission with authorized Catalog input references.
    """
    request = json.loads(request_file.read_text(encoding="utf-8"))
    if request["model"]["id"] != "habitat-condition":
        raise ValueError("Supply an Ecosystem Condition submission.")
    request["requestId"] = uuid4().hex
    with requests.Session() as session:
        start = time.monotonic()
        response = session.post(
            urljoin(origin, "/api/processing/model-runs"),
            json=request,
            headers={"X-EOLab-Processing": "1"},
            timeout=120,
        )
        response.raise_for_status()
        admitted = time.monotonic()
        job = response.json()
        while job["status"] in ("queued", "running", "cancelling"):
            time.sleep(1)
            response = session.get(
                urljoin(origin, f"/api/processing/jobs/{job['jobId']}"), timeout=60
            )
            response.raise_for_status()
            job = response.json()
        if job["status"] != "ready" or job["artifacts"]["availability"] != "available":
            raise RuntimeError(
                f"Benchmark run {job['jobId']} ended with {job['status']}"
            )
        ready = time.monotonic()
        stages = job["progress"].get("stages", [])
        queue_to_first_stage = (
            (
                datetime.fromisoformat(stages[0]["startedAt"])
                - datetime.fromisoformat(job["createdAt"])
            ).total_seconds()
            if stages
            else None
        )
        for file in job["artifacts"]["files"]:
            digest, length = hashlib.sha256(), 0
            with session.get(
                urljoin(origin, file["url"]), stream=True, timeout=120
            ) as download:
                download.raise_for_status()
                for chunk in download.iter_content(1024 * 1024):
                    length += len(chunk)
                    digest.update(chunk)
            if length != file["bytes"] or digest.hexdigest() != file["sha256"]:
                raise ValueError(
                    f"Downloaded {file['name']} did not match the published manifest."
                )
        print(
            json.dumps(
                dict(
                    jobId=job["jobId"],
                    data="Operator-supplied deployment inputs",
                    admissionSeconds=admitted - start,
                    observedReadySeconds=ready - start,
                    verifiedSeconds=time.monotonic() - start,
                    progress=job.get("progress"),
                    createdAt=job.get("createdAt"),
                    createdToFirstWorkerStageSeconds=queue_to_first_stage,
                    outputBytes=sum(f["bytes"] for f in job["artifacts"]["files"]),
                ),
                indent=2,
            )
        )


if __name__ == "__main__":
    parser = argparse.ArgumentParser(
        description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter
    )
    modes = parser.add_subparsers(dest="mode", required=True)
    native = modes.add_parser("native", help="Generate and run the 36-tile fixture.")
    native.add_argument("directory", type=Path)
    native.add_argument("--trials", type=int, default=2)
    native.add_argument(
        "--storage", default="unspecified", help="Describe the benchmark disk."
    )
    submitted = modes.add_parser(
        "submitted", help="Measure a run on an operator-configured deployment."
    )
    submitted.add_argument("origin")
    submitted.add_argument("request", type=Path)
    arguments = parser.parse_args()
    if arguments.mode == "native":
        benchmark_native(arguments.directory, arguments.trials, arguments.storage)
    else:
        benchmark_submitted(arguments.origin, arguments.request)
