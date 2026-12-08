"""Install the landscape and optional outlet-routing GeoTIFFs in a mounted EOLab catalog."""

import argparse
import hashlib
import os
from pathlib import Path
import shutil
import tempfile
from urllib.request import Request, urlopen
from zipfile import ZipFile

CATALOG_FOLDER = Path("water/curve-number-v1")
DOWNLOAD_ROOT = "https://data.naturalcapitalalliance.stanford.edu/download/global/"
# The catalog derives each raster's identity from its relative path.
DATASETS = (
    (
        "esa-cci-2022-v2.1.1.tif",
        "esa_CCI/ESA-CCI-LULC-300m-P1Y-2022-v2.1.1.tif",
        "622a005ce66894fbaeaa35f638645093a1a93d70d885288fb6467a42ded9dda9",
    ),
    (
        "hysogs250m-undrained.tif",
        "HYSOGs250m/HYSOGs250m_Soil_Groups_reclassified.tif",
        "8003ce88847b7ea7fe89a058544da0fd2d16d26306eb1c734bc3d01c908fb51f",
    ),
)


ROUTING_FOLDER = Path("water/hydrosheds-v1-30s")
ROUTING_DATASETS = (
    (
        "hyd_glo_dir_30s.tif",
        "https://data.hydrosheds.org/file/hydrosheds-v1-dir/hyd_glo_dir_30s.zip",
        "b63ad4d1ef515ca7ab24ec205f3cf15d5c739fd672d683573ef045ce84d2fbd5",
    ),
    (
        "hyd_glo_acc_30s.tif",
        "https://data.hydrosheds.org/file/hydrosheds-v1-acc/hyd_glo_acc_30s.zip",
        "2ca0e42c744922d85d2da95805beb004344797bfd7663ba1bac72845f889a2e8",
    ),
)


def install_catalog_inputs(catalog_root: Path, *, outlet_routing: bool = False) -> None:
    """Download and verify the requested model inputs at their fixed catalog locations.

    A repeated installation verifies existing files without changing them. Each
    completed download becomes visible at its final name after verification.

    Args:
        catalog_root: Operator's existing directory mounted as the catalog scan source.
        outlet_routing: Also install both HydroSHEDS grids for outlet comparisons.

    Raises:
        NotADirectoryError: If the supplied catalog root does not exist.
        ValueError: If an existing file or a download differs from its pinned release.
        OSError: If the source cannot be downloaded or the catalog cannot be written.
    """
    if not catalog_root.is_dir():
        raise NotADirectoryError(catalog_root)
    datasets = [
        (CATALOG_FOLDER, name, DOWNLOAD_ROOT + url, digest, None)
        for name, url, digest in DATASETS
    ]
    if outlet_routing:
        datasets.extend(
            (ROUTING_FOLDER, name, url, digest, name)
            for name, url, digest in ROUTING_DATASETS
        )
    for folder, filename, url, expected_hash, archive_member in datasets:
        destination = catalog_root / folder
        destination.mkdir(parents=True, exist_ok=True)
        path = destination / filename
        if path.exists():
            with path.open("rb") as existing:
                if hashlib.file_digest(existing, "sha256").hexdigest() != expected_hash:
                    raise ValueError(
                        f"Existing {filename} differs from the published input release."
                    )
            continue
        with tempfile.NamedTemporaryFile(
            dir=destination, suffix=".part", delete=False
        ) as staging:
            partial = Path(staging.name)
        try:
            request = Request(
                url,
                headers={
                    "User-Agent": "EOLab-data-installer/1.0 (+https://github.com/springinnovate/eolab)"
                },
            )
            with (
                urlopen(request, timeout=120) as source,
                partial.open("wb") as output,
            ):
                if archive_member is None:
                    shutil.copyfileobj(source, output, length=1024 * 1024)
                else:
                    with tempfile.TemporaryFile(dir=destination) as compressed:
                        shutil.copyfileobj(source, compressed, length=1024 * 1024)
                        with (
                            ZipFile(compressed) as archive,
                            archive.open(archive_member) as raster,
                        ):
                            shutil.copyfileobj(raster, output, length=1024 * 1024)
            with partial.open("rb") as received:
                if hashlib.file_digest(received, "sha256").hexdigest() != expected_hash:
                    raise ValueError(
                        f"The download of {filename} did not match the pinned SHA-256."
                    )
            # A catalog reader may run as a different unprivileged user.
            os.chmod(partial, 0o644)
            os.link(partial, path)
        except FileExistsError:
            # Another installer has just published the same pinned bytes.
            with path.open("rb") as existing:
                if hashlib.file_digest(existing, "sha256").hexdigest() != expected_hash:
                    raise ValueError(
                        f"Another file already occupies the catalog name {filename}."
                    )
        finally:
            partial.unlink(missing_ok=True)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "catalog_root", type=Path, help="Existing catalog scan-source directory"
    )
    parser.add_argument(
        "--outlet-routing",
        action="store_true",
        help="Include global HydroSHEDS drainage directions and accumulation for selected outlets.",
    )
    options = parser.parse_args()
    install_catalog_inputs(options.catalog_root, outlet_routing=options.outlet_routing)
